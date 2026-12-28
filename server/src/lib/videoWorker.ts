import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'
import { decryptText } from './crypto.js'
import type { AppDatabase, ProviderProfileRecord, TaskRecord, TaskImageRecord } from './db.js'
import { downloadVideoOutput, generateVideoPoster, hashFile, pollVideoGeneration, submitVideoGeneration, type VideoTaskParams } from './videoApi.js'
import { normalizeProviderErrorMessage } from './providerImageExtract.js'
import { isUncertain } from './requestPool.js'

interface VideoContext {
  db: AppDatabase
  config: { appSecret: string; mediaDir: string; outputsDir: string; thumbsDir: string }
  inactive: () => boolean
  emit: (event: { status: string; step: string; percent: number; message: string }) => boolean
}

export async function validMedia(file: string, record: Pick<TaskImageRecord, 'bytes' | 'sha256'>) {
  try { return (await fs.stat(file)).size === record.bytes && await hashFile(file) === record.sha256 }
  catch { return false }
}

export async function ensureVideoPoster(ctx: Pick<VideoContext, 'db' | 'config' | 'inactive'>, video: TaskImageRecord) {
  const { db, config, inactive } = ctx
  const taskId = video.taskId
  const old = db.listTaskImages(taskId).find(row => {
    if (row.kind !== 'thumb') return false
    try { return JSON.parse(row.metadataJson ?? '{}').videoId === video.id } catch { return false }
  })
  if (old && await validMedia(path.join(config.mediaDir, old.filePath), old)) return
  if (inactive()) return
  const poster = await generateVideoPoster(path.join(config.mediaDir, video.filePath), path.join(config.thumbsDir, taskId))
  if (inactive()) return
  db.sqlite.transaction(() => {
    if (old) db.sqlite.prepare('DELETE FROM task_images WHERE id = ?').run(old.id)
    if (!db.addTaskImage({ ...poster, id: crypto.randomUUID(), taskId, kind: 'thumb',
      filePath: path.join('thumbs', taskId, poster.fileName), metadataJson: JSON.stringify({ videoId: video.id }) })) throw new Error('视频封面记录失败')
  }).immediate()
}

export async function processVideo(ctx: VideoContext, task: TaskRecord, profile?: ProviderProfileRecord) {
  const { db, config, inactive, emit } = ctx
  if (inactive()) return
  const id = task.id
  let requestId = task.upstreamRequestId?.trim()
  let submitted = task.status !== 'queued' || !!requestId
  let rejected = false
  let committed = false
  try {
    const files = db.listTaskImages(id)
    let video = files.find(row => row.kind === 'video_output')
    if (video) {
      submitted = true
      if (!await validMedia(path.join(config.mediaDir, video.filePath), video)) {
        if (!requestId) throw new Error('原视频校验失败，且无上游任务 ID')
        video = undefined
      }
    }
    if (!video) {
      if (submitted && !requestId) throw new Error('视频已提交但未取得上游 ID，未重新提交，请核对上游记录')
      if (!profile || profile.apiMode !== 'videos') throw new Error('视频配置不可用')
      const provider = { ...profile, model: task.providerProfileModel?.trim() || profile.model }
      const apiKey = decryptText(provider.apiKeyEncrypted, config.appSecret)
      if (!requestId) {
        if (!emit({ status: 'submitted', step: 'submitted', percent: 10, message: '正在提交视频任务' })) return
        const params = JSON.parse(task.paramsJson) as VideoTaskParams
        requestId = await submitVideoGeneration({ prompt: task.prompt, params, provider,
          inputImages: files.filter(f => ['input','video_input'].includes(f.kind)).map(f => ({
            filePath: path.join(config.mediaDir, f.filePath), mimeType: f.mimeType,
          })) }, apiKey)
        if (inactive()) return
        submitted = true
        db.updateTaskProgress({ id, status: 'processing', currentStep: 'processing', progressPercent: 15, upstreamRequestId: requestId })
      }
      const deadline = Date.now() + Math.max(30, provider.timeoutSeconds) * 1000
      while (!inactive()) {
        if (Date.now() >= deadline) throw new Error('视频生成超时')
        const result = await pollVideoGeneration(provider, apiKey, requestId)
        if (inactive()) return
        if (result.status === 'failed') { rejected = true; throw new Error(result.error?.message || '视频生成失败') }
        if (result.status !== 'done') {
          const percent = Math.max(15, Math.min(95, Number(result.progress) || 15))
          emit({ status: 'processing', step: 'processing', percent, message: `视频生成中 ${percent}%` })
          await new Promise(resolve => setTimeout(resolve, 5000))
          continue
        }
        if (result.video?.respect_moderation === false || !result.video?.url) throw new Error('视频未通过审核或未返回下载地址')
        if (!emit({ status: 'downloading', step: 'downloading', percent: 96, message: '正在保存视频' })) return
        db.updateTaskProgress({ id, status: 'downloading', currentStep: 'downloading', progressPercent: 96,
          upstreamUsageJson: result.usage ? JSON.stringify(result.usage) : null })
        const written = await downloadVideoOutput(path.join(config.outputsDir, id), result.video.url, result.video.duration, provider.timeoutSeconds)
        if (inactive()) { await fs.rm(path.join(config.outputsDir, id, written.fileName), { force: true }); return }
        const old = files.find(f => f.kind === 'video_output')
        const videoId = old?.id ?? crypto.randomUUID()
        db.sqlite.transaction(() => {
          if (old) db.sqlite.prepare('DELETE FROM task_images WHERE id = ?').run(old.id)
          if (!db.addTaskImage({ ...written, id: videoId, taskId: id, kind: 'video_output',
            filePath: path.join('outputs', id, written.fileName) })) throw new Error('视频记录失败')
        }).immediate()
        video = db.listTaskImages(id).find(f => f.id === videoId)
        break
      }
    }
    if (inactive() || !video) return
    committed = true
    await ensureVideoPoster(ctx, video).catch(error => console.warn('视频封面待修复', error))
    db.sqlite.transaction(() => {
      if (inactive() || !['queued','submitted','processing','downloading'].includes(db.getTask(id)?.status ?? '')) return
      if (task.ownerKind === 'usage_code' && task.ownerUsageCodeId) {
        db.recordUsageCodeOutputVideos({ usageCodeId: task.ownerUsageCodeId, count: 1 })
        db.insertUsageCodeActivityLog({ usageCodeId: task.ownerUsageCodeId, taskId: id, actorKind: 'user',
          eventType: 'video_task_succeeded', message: '使用码用户生成视频 1 个' })
      }
      emit({ status: 'succeeded', step: 'succeeded', percent: 100, message: '视频生成完成' })
    }).immediate()
  } catch (error) {
    if (inactive()) return
    const uncertain = committed || (!rejected && (submitted || isUncertain(error)))
    emit({ status: 'failed', step: uncertain ? 'interrupted' : 'failed', percent: 60,
      message: normalizeProviderErrorMessage(error) + (uncertain ? '；未重复提交，费用待核对' : '') })
  }
}
