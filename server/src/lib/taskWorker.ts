import { normalizeReferenceImageMode } from './referenceImageMode.js'
import type { ImageRequestParams } from './imageCapabilities.js'
import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { decryptText } from './crypto.js'
import { createPublicBlankReferenceUrl, preparePublicReferenceImageUrl } from './publicReferenceImages.js'
import { museSafetyId } from './museApi.js'
import { applyBlankReferenceTaskSnapshot } from './grokBlankReference.js'
import type { AppDatabase, ProviderProfileRecord, TaskImageRecord, TaskRecord } from './db.js'
import { isResponsesCapableModel, executeImageTask, writeOutputImage, writeOutputImageThumbnail, type GeneratedImageResult } from './imageApi.js'
import { downloadKieResultUrls, recoverKieTaskOutputs } from './kieApi.js'
import { prepareImageOutput } from './imageOutput.js'
import { buildKieUpstreamUsageJson, parseUpstreamUsageJson } from './kieFailedTaskRecover.js'
import { imageCompletionMetadata } from './upstreamImageTime.js'
import { missingOutputItems } from './outputImagePersist.js'
import { processVideo, ensureVideoPoster, validMedia } from './videoWorker.js'
import { RequestPool, isUncertain } from './requestPool.js'
import type { DistributionSettings } from './db.js'
import type { TaskEventBus } from './eventBus.js'
import { normalizeProviderErrorMessage } from './providerImageExtract.js'
import { cleanupEmptyTaskMediaDirectories } from './mediaCleanup.js'

export class TaskWorker {
  readonly pool: RequestPool
  private running = new Set<string>()
  private cancelled = new Set<string>()
  private pending: string[] = []
  private dispatchPaused = false
  private maxConcurrentTasks: number

  constructor(
    private readonly db: AppDatabase,
    private readonly taskEvents: TaskEventBus,
    private readonly config: {
      appSecret: string
      mediaDir: string
      referenceBasePath?: string
      outputsDir: string
      thumbsDir: string
      maxConcurrentTasks: number
    },
  ) {
    this.pool = new RequestPool(db.getDistributionSettings())
    this.maxConcurrentTasks = Math.max(1, Math.floor(config.maxConcurrentTasks) || 1)
  }

  enqueue(taskId: string) {
    if (this.running.has(taskId)) return
    if (this.pending.includes(taskId)) return
    this.pending.push(taskId)
    this.drain()
  }

  configure(settings: DistributionSettings) {
    this.pool.configure(settings)
    const value = settings.maxConcurrentTasks
    this.maxConcurrentTasks = Math.max(1, Math.floor(value) || 1)
    this.drain()
  }

  setDispatchPaused(paused: boolean) {
    this.dispatchPaused = paused
    if (!paused) this.drain()
  }

  private drain() {
    while (!this.dispatchPaused && this.running.size < this.maxConcurrentTasks && this.pending.length > 0) {
      const taskId = this.pending.shift()
      if (!taskId || this.running.has(taskId)) continue
      if (this.cancelled.has(taskId) || !this.db.taskExists(taskId)) {
        this.cancelled.delete(taskId)
        continue
      }

      this.start(taskId)
    }
  }

  private start(taskId: string) {
    this.running.add(taskId)
    this.cancelled.delete(taskId)
    void this.process(taskId)
      .catch((error) => {
        console.error(`[TaskWorker] 未处理任务异常: ${taskId}`, error)
      })
      .finally(async () => {
        // A deleted task may still be finishing an in-flight write. Retry the
        // empty-directory cleanup once the worker has stopped writing.
        if (!this.db.taskExists(taskId)) {
          await cleanupEmptyTaskMediaDirectories(this.config.mediaDir, taskId).catch((error) => {
            console.error(`[TaskWorker] 清理任务空目录失败: ${taskId}`, error)
          })
        }
        this.running.delete(taskId)
        this.cancelled.delete(taskId)
        this.drain()
      })
  }

  cancel(taskId: string) {
    if (this.running.has(taskId)) this.cancelled.add(taskId)
    this.pending = this.pending.filter((id) => id !== taskId)
  }

  getSnapshot() {
    return {
      runningCount: this.running.size,
      pendingCount: this.pending.length,
      activeTaskIds: [...this.running],
      pendingTaskIds: [...this.pending],
    }
  }

  getTaskRuntimeMeta(taskId: string) {
    const runningCount = this.running.size
    const pendingCount = this.pending.length
    if (this.running.has(taskId)) {
      return {
        runtimeStatus: 'running' as const,
        queuePosition: 0,
        queueAhead: 0,
        runningCount,
        pendingCount,
      }
    }

    const pendingIndex = this.pending.indexOf(taskId)
    if (pendingIndex >= 0) {
      return {
        runtimeStatus: 'queued' as const,
        queuePosition: pendingIndex + 1,
        queueAhead: pendingIndex,
        runningCount,
        pendingCount,
      }
    }

    return {
      runtimeStatus: 'idle' as const,
      queuePosition: null,
      queueAhead: null,
      runningCount,
      pendingCount,
    }
  }

  private isTaskInactive(taskId: string) {
    return this.cancelled.has(taskId) || !this.db.taskExists(taskId)
  }

  private emit(taskId: string, input: { status: string; step: string; percent: number; message?: string | null }) {
    if (this.isTaskInactive(taskId)) return false

    if (input.status === 'failed' && input.step !== 'interrupted') {
      this.db.refundTaskQuota(taskId, 'task_failed')
    }

    const updatedTask = this.db.updateTaskProgress({
      id: taskId,
      status: input.status,
      progressPercent: input.percent,
      currentStep: input.step,
      errorMessage: input.status === 'failed' ? input.message ?? null : null,
      finishedAt: input.status === 'succeeded' || input.status === 'failed' ? new Date().toISOString() : null,
    })
    if (!updatedTask) return false

    const event = this.db.appendTaskEvent({
      taskId,
      status: input.status,
      step: input.step,
      percent: input.percent,
      message: input.message ?? null,
    })
    if (!event) return false

    this.taskEvents.emit(taskId, event)
    return true
  }

  private finishImageTask(task: TaskRecord, count: number, recovered = false) {
    // Commit completion and usage statistics together, including restart recovery.
    this.db.sqlite.transaction(() => {
      if (this.isTaskInactive(task.id) || !['queued', 'submitted', 'processing', 'downloading'].includes(this.db.getTask(task.id)?.status ?? '')) return
      if (task.ownerKind === 'usage_code' && task.ownerUsageCodeId) {
        this.db.recordUsageCodeOutputImages({ usageCodeId: task.ownerUsageCodeId, count })
        this.db.insertUsageCodeActivityLog({
          usageCodeId: task.ownerUsageCodeId, taskId: task.id, actorKind: 'user', eventType: 'image_task_succeeded',
          message: `使用码用户生成图片 ${count} 张${recovered ? '（任务恢复）' : ''}`,
        })
      }
      this.emit(task.id, { status: 'succeeded', step: 'succeeded', percent: 100, message: `生成完成，共 ${count} 张图片` })
    }).immediate()
  }

  // Keep the legacy status alphabet for .25 readers; the finer state lives in current_step.
  private finishPartial(task: TaskRecord, count: number, requested: number, uncertain: number) {
    const pending = Math.max(0, Math.min(requested - count, uncertain))
    const refund = Math.max(0, Math.min(task.reservedImageCredits, requested) - count - pending)
    const message = `已保存 ${count}/${requested} 张；退回 ${refund} 次；${pending} 次待核对`
    this.db.sqlite.transaction(() => {
      if (this.isTaskInactive(task.id) || !['queued','submitted','processing','downloading'].includes(this.db.getTask(task.id)?.status ?? '')) return
      if (task.ownerKind === 'usage_code' && task.ownerUsageCodeId) {
        if (refund) this.db.refundUsageCreditsForTask({ usageCodeId: task.ownerUsageCodeId, taskId: task.id,
          providerProfileId: task.providerProfileId, credits: refund, reason: 'partial_failure' })
        this.db.recordUsageCodeOutputImages({ usageCodeId: task.ownerUsageCodeId, count })
        this.db.insertUsageCodeActivityLog({ usageCodeId: task.ownerUsageCodeId, taskId: task.id,
          actorKind: 'system', eventType: 'image_task_partial', message })
      }
      this.db.sqlite.prepare(`UPDATE tasks SET upstream_usage_json = json_set(
        CASE WHEN json_valid(upstream_usage_json) THEN upstream_usage_json ELSE '{}' END,
        '$.settlement', json(?)) WHERE id = ?`).run(JSON.stringify({ requested, saved: count, refund, pending }), task.id)
      this.emit(task.id, { status: count ? 'succeeded' : 'failed', step: count ? 'partial' : 'interrupted', percent: 100, message })
    }).immediate()
  }

  private finishInterruptedImageTask(task: TaskRecord, count: number, reason: string) {
    this.db.sqlite.transaction(() => {
      const latest = this.db.getTask(task.id)
      if (this.isTaskInactive(task.id) || !latest || !['queued', 'submitted', 'processing', 'downloading'].includes(latest.status)) return
      if (task.ownerKind === 'usage_code' && task.ownerUsageCodeId) {
        this.db.recordUsageCodeOutputImages({ usageCodeId: task.ownerUsageCodeId, count })
        this.db.insertUsageCodeActivityLog({
          usageCodeId: task.ownerUsageCodeId, taskId: task.id, actorKind: 'system', eventType: 'image_task_interrupted',
          message: `任务重启中断，保留已保存图片 ${count} 张；上游费用未确认，保留已扣次数`,
        })
      }
      this.emit(task.id, {
        status: 'failed', step: 'interrupted', percent: Math.min(95, Math.max(5, latest.progressPercent)),
        message: `${reason} 已保留 ${count} 张有效图片。为避免重复生成和扣费，未重新提交上游；使用码已扣次数暂不返还，请核对上游记录后再决定是否重新提交。`,
      })
    }).immediate()
  }

  async repairThumbnail(record: TaskImageRecord) {
    const { taskId } = record
    const file = path.join(this.config.mediaDir, record.filePath)
    if (!await validMedia(file, record) || this.isTaskInactive(taskId)) return false
    if (record.kind === 'video_output') {
      await ensureVideoPoster({ db: this.db, config: this.config, inactive: () => this.isTaskInactive(taskId) }, record)
    } else if (record.kind === 'output') {
      if (!await this.ensureOutputThumbnail(taskId, record, { buffer: await fs.readFile(file), mimeType: record.mimeType })) return false
    } else return false
    this.taskEvents.emitTaskChanged(taskId)
    return true
  }

  private async ensureOutputThumbnail(taskId: string, record: TaskImageRecord, image: GeneratedImageResult) {
    const thumbnailRecord = this.db.listTaskImages(taskId).find((candidate) => {
      if (candidate.kind !== 'thumb') return false
      try { return JSON.parse(candidate.metadataJson ?? '{}').imageId === record.id } catch { return false }
    })
    if (thumbnailRecord) {
      const buffer = await fs.readFile(path.join(this.config.mediaDir, thumbnailRecord.filePath)).catch(() => null)
      if (buffer && buffer.length === thumbnailRecord.bytes && crypto.createHash('sha256').update(buffer).digest('hex') === thumbnailRecord.sha256) return true
    }
    if (this.isTaskInactive(taskId)) return false
    const thumbnail = await writeOutputImageThumbnail(path.join(this.config.thumbsDir, taskId), record.id, image)
    if (this.isTaskInactive(taskId)) return false
    this.db.sqlite.transaction(() => {
      if (thumbnailRecord) this.db.sqlite.prepare('DELETE FROM task_images WHERE id = ?').run(thumbnailRecord.id)
      if (!this.db.addTaskImage({
        id: crypto.randomUUID(), taskId, kind: 'thumb', filePath: path.join('thumbs', taskId, thumbnail.fileName),
        mimeType: thumbnail.mimeType, bytes: thumbnail.bytes, sha256: thumbnail.sha256,
        width: thumbnail.width, height: thumbnail.height, metadataJson: JSON.stringify({ imageId: record.id }),
      })) throw new Error('恢复缩略图失败')
    }).immediate()
    return true
  }

  private async persistOutputImage(taskId: string, image: GeneratedImageResult) {
    if (this.isTaskInactive(taskId)) return false
    const outputImageId = crypto.randomUUID()
    const written = await writeOutputImage(path.join(this.config.outputsDir, taskId), outputImageId, image)
    if (this.isTaskInactive(taskId)) return false
    const saved = this.db.addTaskImage({
      id: outputImageId, taskId, kind: 'output', filePath: path.join('outputs', taskId, written.fileName),
      mimeType: written.mimeType, bytes: written.bytes, sha256: written.sha256,
      width: written.width, height: written.height, metadataJson: imageCompletionMetadata(image.upstreamCompletedAt),
    })
    if (!saved) return false
    const record = this.db.listTaskImages(taskId).find((item) => item.id === outputImageId)
    if (!record) return false
    // The original is already committed. Poster failure is repairable and must
    // not change the result of this or any other request in the batch.
    await this.ensureOutputThumbnail(taskId, record, image).catch(error => console.warn('图片缩略图待修复', error))
    return true
  }

  private async recoverInterruptedImageTask(task: TaskRecord, provider: ProviderProfileRecord | undefined, expectedCount: number) {
    const outputs = this.db.listTaskImages(task.id).filter((image) => image.kind === 'output')
    const savedHashes: string[] = []
    let validCount = 0
    let invalidCount = 0
    let thumbnailFailed = false
    let reason = '服务重启时任务已提交，上游剩余请求的结果和费用无法确认。'
    try {
      for (const record of outputs) {
        if (this.isTaskInactive(task.id)) return
        const buffer = await fs.readFile(path.join(this.config.mediaDir, record.filePath)).catch(() => null)
        if (!buffer || buffer.length !== record.bytes || crypto.createHash('sha256').update(buffer).digest('hex') !== record.sha256) {
          invalidCount += 1
          continue
        }
        validCount += 1
        savedHashes.push(record.sha256)
        try {
          if (!await this.ensureOutputThumbnail(task.id, record, { buffer, mimeType: record.mimeType })) return
        } catch { thumbnailFailed = true }
      }
      if (invalidCount || thumbnailFailed) {
        reason = `服务重启后发现 ${invalidCount} 张原图缺失或损坏${thumbnailFailed ? '，部分缩略图恢复失败' : ''}，未重新生成。`
      } else {
        if (validCount >= expectedCount) {
          this.finishImageTask(task, validCount, true)
          return
        }
        const usage = parseUpstreamUsageJson(task.upstreamUsageJson)
        const upstreamTaskId = (task.upstreamRequestId || usage.kieTaskId || '').trim()
        if (provider?.apiMode === 'kie' && (upstreamTaskId || usage.kieResultUrls?.length)) {
          if (!this.emit(task.id, { status: 'downloading', step: 'recovering', percent: 82, message: '服务重启，正在取回原上游任务的图片，不重新生成' })) return
          const apiKey = decryptText(provider.apiKeyEncrypted, this.config.appSecret)
          const images = upstreamTaskId
            ? await recoverKieTaskOutputs(provider, apiKey, upstreamTaskId, upstreamTaskId === usage.kieTaskId ? usage.upstreamCompletedAt : undefined)
            : await downloadKieResultUrls(usage.kieResultUrls!, usage.upstreamCompletedAt)
          const missing = missingOutputItems(images.map(image => prepareImageOutput(image)), savedHashes,
            image => crypto.createHash('sha256').update(image.buffer).digest('hex'))
          for (const image of missing) {
            if (this.isTaskInactive(task.id)) return
            if (validCount >= expectedCount) break
            // Count the output once committed, even if thumbnail creation fails.
            const before = this.db.listTaskImages(task.id).filter((item) => item.kind === 'output').length
            try {
              if (!await this.persistOutputImage(task.id, image)) return
            } finally {
              const after = this.db.listTaskImages(task.id).filter((item) => item.kind === 'output').length
              validCount += after - before
            }
          }
          if (validCount >= expectedCount) {
            this.finishImageTask(task, validCount, true)
            return
          }
          reason = '已取回原上游任务结果，但图片数量仍不足；未新建生成请求。'
        }
      }
    } catch (error) {
      reason = `服务重启后恢复原结果失败：${normalizeProviderErrorMessage(error)}。`
    }
    if (validCount >= expectedCount && !invalidCount) return this.finishImageTask(task, validCount, true)
    // Older versions have no dispatch counter. Keep all unknown amounts on hold
    // in that case. A .26 counter is advanced before each billable request.
    let pending = expectedCount - validCount
    let hasCounter = false
    try {
      const progress = JSON.parse(task.upstreamUsageJson ?? '{}')?.dispatch
      if (progress && Number.isInteger(progress.started) && Number.isInteger(progress.rejected)
        && progress.started <= expectedCount && progress.rejected >= 0 && progress.started >= progress.rejected + validCount) {
        hasCounter = true
        pending = progress.started - progress.rejected - validCount
      }
    } catch { /* .25 task with non-JSON usage information */ }
    if (validCount || (hasCounter && pending > 0)) this.finishPartial(task, validCount, expectedCount, pending)
    else if (hasCounter) this.emit(task.id, { status: 'failed', step: 'failed', percent: 100, message: '重启前没有未结算的请求，额度已退回' })
    else this.finishInterruptedImageTask(task, validCount, reason)
  }

  private async process(taskId: string) {
    const task = this.db.getTask(taskId)
    if (!task || !['queued', 'submitted', 'processing', 'downloading'].includes(task.status)) return

    const providerId = task.providerProfileId
    if (task.taskType !== 'video' && (task.status !== 'queued' || this.db.listTaskImages(taskId).some((image) => image.kind === 'output'))) {
      const params = JSON.parse(task.paramsJson) as ImageRequestParams
      await this.pool.run(providerId || taskId, () => this.recoverInterruptedImageTask(task,
        providerId ? this.db.getProviderProfile(providerId) : undefined, Math.max(1, Number(params.n) || 1)))
      return
    }
    if (task.taskType === 'video') {
      const profile = providerId ? this.db.getProviderProfile(providerId) : undefined
      await this.pool.run(providerId || taskId, () => processVideo({
        db: this.db, config: this.config, inactive: () => this.isTaskInactive(taskId),
        emit: (event) => this.emit(taskId, event),
      }, task, profile))
      return
    }
    if (!providerId) {
      this.emit(taskId, { status: 'failed', step: 'config', percent: 5, message: '缺少默认 provider 配置' })
      return
    }

    const provider = this.db.getProviderProfile(providerId)
    if (!provider) {
      this.emit(taskId, { status: 'failed', step: 'config', percent: 5, message: 'provider 配置不存在' })
      return
    }

    let runtimeProvider = provider
    let apiKey = ''
    const requested = Math.max(1, Math.min(16, Number(JSON.parse(task.paramsJson).n) || 1))

    try {
      const params = JSON.parse(task.paramsJson) as ImageRequestParams & {
        grok_add_blank_reference_for_single_image?: boolean
      }
      const inputImages = this.db.listTaskImages(taskId).filter((image) => image.kind === 'input')
      const maskImage = this.db.listTaskImages(taskId).find((image) => image.kind === 'mask') ?? null
      apiKey = decryptText(provider.apiKeyEncrypted, this.config.appSecret)

      const dispatch = { started: 0, rejected: 0 }
      const recordDispatch = this.db.sqlite.prepare(`UPDATE tasks SET upstream_usage_json = json_set(
        CASE WHEN json_valid(upstream_usage_json) THEN upstream_usage_json ELSE '{}' END,
        '$.dispatch', json(?)) WHERE id = ?`)
      recordDispatch.run(JSON.stringify(dispatch), taskId)
      if (!this.emit(taskId, { status: 'submitted', step: 'submitted', percent: 35, message: '准备提交到上游接口' })) return
      if (!this.emit(taskId, { status: 'processing', step: 'processing', percent: 60, message: '正在生成图片' })) return

      let writes = Promise.resolve()
      let saved = 0
      // 任务创建时记录的模型优先于配置当前默认模型
      runtimeProvider = task.providerProfileModel?.trim()
        ? { ...provider, model: task.providerProfileModel.trim() }
        : provider

      // Use the reference options captured when the task was created.
      runtimeProvider = {
        ...runtimeProvider,
        referenceImageMode: normalizeReferenceImageMode(params.reference_image_mode),
      }
      runtimeProvider = applyBlankReferenceTaskSnapshot(runtimeProvider, params)
      const serial = ['kie', 'wavespeed', 'responses'].includes(provider.apiMode) ||
        (provider.apiMode === 'images' && isResponsesCapableModel(runtimeProvider.model))
      // The dispatch counters represent billable images, not POST requests.
      const perRequest = provider.apiMode === 'muse_images' ? requested : 1
      const generate = () => executeImageTask(
        this.db,
        {
          prompt: task.prompt,
          params: { ...params, n: perRequest },
          provider: runtimeProvider,
          inputImages: inputImages.map((image) => ({
            filePath: path.join(this.config.mediaDir, image.filePath),
            mimeType: image.mimeType,
          })),
          maskImage: maskImage
            ? {
                filePath: path.join(this.config.mediaDir, maskImage.filePath),
                mimeType: maskImage.mimeType,
              }
            : null,
        },
        apiKey,
        {
          safetyIdentifier: provider.apiMode === 'muse_images' ? museSafetyId(this.config.appSecret, task) : undefined,
          publicBlankReferenceUrl: () => createPublicBlankReferenceUrl(
            { appSecret: this.config.appSecret, referenceBasePath: this.config.referenceBasePath ?? '' }, runtimeProvider,
          ),
          publicReferenceImageUrl: (image, matchReferenceUrl) => preparePublicReferenceImageUrl(
            { appSecret: this.config.appSecret, referenceBasePath: this.config.referenceBasePath ?? '', mediaDir: this.config.mediaDir }, runtimeProvider,
            path.relative(this.config.mediaDir, image.filePath).split(path.sep).join('/'),
            { mode: runtimeProvider.referenceImageMode, mimeType: image.mimeType, mask: image.filePath === (maskImage ? path.join(this.config.mediaDir, maskImage.filePath) : ''), matchReferenceUrl },
          ),
          onUpstreamRequestId: (requestId) => {
            this.db.updateTaskProgress({
              id: taskId,
              status: 'processing',
              progressPercent: 60,
              currentStep: 'processing',
              upstreamRequestId: requestId,
              upstreamUsageJson: buildKieUpstreamUsageJson({
                kieTaskId: requestId,
                previousJson: this.db.getTask(taskId)?.upstreamUsageJson,
              }),
            })
          },
          onUpstreamMeta: (meta) => {
            const latest = this.db.getTask(taskId)
            this.db.updateTaskProgress({
              id: taskId,
              status: meta.resultUrls?.length ? 'downloading' : 'processing',
              progressPercent: meta.resultUrls?.length ? 82 : 60,
              currentStep: meta.resultUrls?.length ? 'downloading' : 'processing',
              upstreamRequestId: meta.requestId || latest?.upstreamRequestId || null,
              upstreamUsageJson: buildKieUpstreamUsageJson({
                kieTaskId: meta.requestId || latest?.upstreamRequestId || null,
                kieResultUrls: meta.resultUrls || null,
                upstreamCompletedAt: meta.upstreamCompletedAt,
                previousJson: latest?.upstreamUsageJson,
              }),
            })
          },
        },
      )
      const result = await this.pool.batches(providerId, requested / perRequest, serial, () => this.isTaskInactive(taskId), async () => {
        dispatch.started += perRequest
        // The previous serial Kie result is already committed. Do not recover
        // it again if the next POST is interrupted before returning its ID.
        if (provider.apiMode === 'kie') {
          this.db.sqlite.prepare('UPDATE tasks SET upstream_request_id=NULL, upstream_usage_json=? WHERE id=?')
            .run(JSON.stringify({dispatch}), taskId)
        } else recordDispatch.run(JSON.stringify(dispatch), taskId)
        const images = await generate().catch(error => {
          if (!isUncertain(error) && !(provider.apiMode === 'kie' && this.db.getTask(taskId)?.upstreamRequestId)) {
            dispatch.rejected += perRequest
            recordDispatch.run(JSON.stringify(dispatch), taskId)
          }
          throw error
        })
        if (!images.length) throw new Error('接口未返回图片')
        // Keep writes ordered without retaining all successful response buffers.
        const batch = writes.then(async () => {
          for (const image of images) {
            if (this.isTaskInactive(taskId)) return
            if (!await this.persistOutputImage(taskId, image)) throw new Error('输出图片保存失败')
            saved++
          }
          this.emit(taskId, { status: 'downloading', step: 'downloading',
            percent: Math.min(95, 60 + Math.floor(saved / requested * 35)), message: `已保存 ${saved}/${requested} 张图片` })
        })
        writes = batch.catch(() => {})
        await batch.catch(error => { throw new Error('输出图片保存失败', { cause: error }) })
      })
      if (this.isTaskInactive(taskId)) return
      const actual = this.db.listTaskImages(taskId).filter(image => image.kind === 'output').length
      const unknown = result.failures.filter(item => item.uncertain).length * perRequest
      if (actual > 0) {
        if (actual < requested) this.finishPartial(task, actual, requested, unknown)
        else this.finishImageTask(task, actual)
        return
      }
      if (unknown && (provider.apiMode !== 'kie' || !this.db.getTask(taskId)?.upstreamRequestId)) {
        this.finishPartial(task, 0, requested, unknown)
        return
      }
      throw result.failures[0]?.error ?? new Error('未保存任何图片')
    } catch (error) {
      if (this.isTaskInactive(taskId)) return

      const latestTask = this.db.getTask(taskId)
      const upstreamTaskId = latestTask?.upstreamRequestId?.trim() || ''
      const existingOutputs = this.db.listTaskImages(taskId).filter((image) => image.kind === 'output')
      if (existingOutputs.length) {
        this.finishPartial(task, existingOutputs.length, requested, requested)
        return
      }
      if (upstreamTaskId && provider.apiMode === 'kie') {
        try {
          if (!this.emit(taskId, {
            status: 'processing',
            step: 'recovering',
            percent: 70,
            message: '上游可能已出图，正在按任务 ID 重新拉取',
          })) return

          const usage = parseUpstreamUsageJson(latestTask?.upstreamUsageJson)
          const recoveredImages = await this.pool.run(providerId, () => recoverKieTaskOutputs(
            runtimeProvider, apiKey, upstreamTaskId,
            upstreamTaskId === usage.kieTaskId ? usage.upstreamCompletedAt : undefined,
          ))
          if (this.isTaskInactive(taskId)) return

          if (!this.emit(taskId, {
            status: 'downloading',
            step: 'downloading',
            percent: 90,
            message: recoveredImages.length > 1
              ? `正在保存恢复的输出图片（${recoveredImages.length} 张）`
              : '正在保存恢复的输出图片',
          })) return

          for (const image of recoveredImages) {
            if (!await this.persistOutputImage(taskId, image)) throw new Error('输出图片保存失败')
          }
          if (recoveredImages.length < requested) this.finishPartial(task, recoveredImages.length, requested, 0)
          else this.finishImageTask(task, recoveredImages.length, true)
          return
        } catch (recoverError) {
          if (this.isTaskInactive(taskId)) return
          const saved = this.db.listTaskImages(taskId).filter(image => image.kind === 'output').length
          if (saved || isUncertain(error) || isUncertain(recoverError)) this.finishPartial(task, saved, requested, 1)
          else this.emit(taskId, { status: 'failed', step: 'failed', percent: 60,
            message: normalizeProviderErrorMessage(recoverError, normalizeProviderErrorMessage(error)) })
          return
        }
      }

      this.emit(taskId, {
        status: 'failed',
        step: 'failed',
        percent: 60,
        message: normalizeProviderErrorMessage(error),
      })
    }
  }
}
