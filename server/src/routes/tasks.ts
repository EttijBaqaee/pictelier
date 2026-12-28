import { normalizeReferenceImageMode } from '../lib/referenceImageMode.js'
import { isMuseApi, isVideoApi } from '../lib/providerModes.js'
import { MUSE_VIDEO_RATIOS, musePromptError } from '../lib/museProtocol.js'
import { museReferenceError } from '../lib/museApi.js'
import { imageExtensionError } from '../lib/imageCapabilities.js'
import { validateMarkup } from '../lib/imageOutput.js'
import { cleanupEmptyTaskMediaDirectories } from '../lib/mediaCleanup.js'
import { Submission, paused } from '../lib/submissions.js'
import { getBackupJobState, storageLock } from '../lib/maintenance.js'
import path from 'node:path'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { buildAuthStatus, canAccessTask, getAllowedProviderProfileIds, requireAuth, requireAdmin } from '../lib/auth.js'
import { serializeTaskRecord, loadSerializedTask, resolveProviderModelLabel, getMultiModelImageCapabilityError, getReferenceImageLimitError } from '../lib/taskDto.js'
import type { TaskListEventRecord } from '../lib/eventBus.js'
import { recoverKieNetworkFailedTasks } from '../lib/kieFailedTaskRecover.js'
import { GallerySearch } from '../lib/gallerySearch.js'
import { shouldAddBlankReference } from '../lib/grokBlankReference.js'
const taskParamsSchema = z.object({
  size: z.string().default('auto'),
  size_tier: z.enum(['1K', '2K', '4K', '8K']).optional(),
  quality: z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']).default('auto'),
  output_format: z.enum(['png', 'jpeg', 'webp', 'svg', 'gif']).default('png'),
  output_compression: z.number().int().min(0).max(100).nullable().default(null),
  moderation: z.enum(['auto', 'low']).default('auto'),
  n: z.number().int().positive().max(16).default(1),
  ark: z.object({ quality: z.enum(['standard', 'fast']).optional() }).optional(),
  complexity: z.enum(['low', 'medium', 'high']).optional(),
  annotation_mode: z.literal('markup').optional(),
  frame_count: z.number().int().min(2).max(64).optional(),
  frame_duration_ms: z.number().int().min(20).max(2000).optional(),
  svg: z.object({ model: z.string().trim().min(1).max(256), reasoning: z.object({ effort: z.enum(['none','minimal','low','medium','high','xhigh','max']).optional() }).optional() }).optional(),
})

const museVideoParamsSchema = z.object({
  aspect_ratio: z.enum(MUSE_VIDEO_RATIOS).default('16:9'),
  resolution: z.literal('720p').default('720p'),
  duration: z.number().int().min(4).max(30).default(10),
})

const videoParamsSchema = z.object({
  aspect_ratio: z.enum(['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']).default('auto'),
  resolution: z.enum(['480p', '720p', '1080p']).default('480p'),
  duration: z.union([z.literal(6), z.literal(10), z.literal(15)]).default(6),
})

function clampVideoParamsToProvider(
  params: z.infer<typeof videoParamsSchema>,
  provider: {
    grokApiCompat?: number | boolean
    videoMaxResolution?: '480p' | '720p' | '1080p'
    videoResolutionOptions?: Array<'480p' | '720p' | '1080p'>
    videoMaxDuration?: 6 | 10 | 15
    videoDurationOptions?: Array<6 | 10 | 15>
  },
) {
  const advancedEnabled = Boolean(provider.grokApiCompat)
  const allowedResolutions: Array<'480p' | '720p' | '1080p'> = advancedEnabled
    ? (provider.videoResolutionOptions?.length ? provider.videoResolutionOptions : provider.videoMaxResolution === '1080p' ? ['480p', '720p', '1080p'] : provider.videoMaxResolution === '720p' ? ['480p', '720p'] : ['480p'])
    : ['480p']
  const resolution: '480p' | '720p' | '1080p' = allowedResolutions.includes(params.resolution)
    ? params.resolution
    : allowedResolutions[allowedResolutions.length - 1]
  const allowedDurations: Array<6 | 10 | 15> = advancedEnabled
    ? (provider.videoDurationOptions?.length ? provider.videoDurationOptions : provider.videoMaxDuration === 15 ? [6, 10, 15] : provider.videoMaxDuration === 10 ? [6, 10] : [6])
    : [6]
  const duration: 6 | 10 | 15 = allowedDurations.includes(params.duration)
    ? params.duration
    : allowedDurations[allowedDurations.length - 1]
  return {
    ...params,
    resolution,
    duration,
  }
}

const taskFlagsSchema = z.object({
  isFavorite: z.boolean().optional(),
  isArchived: z.boolean().optional(),
}).refine((value) => value.isFavorite !== undefined || value.isArchived !== undefined, {
  message: '至少需要更新一个任务状态',
})

const taskListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  query: z.string().optional(),
  searchTag: z.union([z.string(), z.array(z.string())]).optional(),
  searchTagMode: z.enum(['include', 'exclude']).default('include'),
  status: z.enum(['all', 'running', 'done', 'error']).default('all'),
  taskType: z.enum(['all', 'image', 'video']).default('all'),
  favorite: z.union([z.literal('1'), z.literal('true')]).optional(),
  archived: z.union([z.literal('1'), z.literal('true')]).optional(),
  showUsageCodeTasksForAdmin: z.union([z.literal('1'), z.literal('true')]).optional(),
})

function formatSseEvent(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function resolveAbsoluteMediaPath(app: Parameters<FastifyPluginAsync>[0], relativePath: string) {
  return path.join(app.config.mediaDir, relativePath)
}

export const taskRoutes: FastifyPluginAsync = async (app) => {
  const search = new GallerySearch(app.db, app.config.appSecret)
  // Process-local: a restart releases the lock and invalidates old tokens.
  // Covers every session, including gaps between batches. Abandoned idle leases expire.
  let failedCleanup: { token: string; sessionId: string; running: boolean; expiresAt: number } | null = null
  const cleanupLeaseMs = 120_000
  const cleanupBusy = (reply: Parameters<typeof requireAuth>[2]) => reply.code(409).send({ message: '已有失败任务清理正在进行，请稍后再试' })
  const expireCleanupLease = () => {
    if (failedCleanup && !failedCleanup.running && failedCleanup.expiresAt <= Date.now()) failedCleanup = null
  }
  const attachRuntimeMeta = <T extends Record<string, unknown>>(task: T, taskId: string) => {
    const runtime = app.taskWorker.getTaskRuntimeMeta(taskId)
    return {
      ...task,
      queueRuntimeStatus: runtime.runtimeStatus,
      queuePosition: runtime.queuePosition,
      queueAhead: runtime.queueAhead,
      runningTaskCount: runtime.runningCount,
      pendingTaskCount: runtime.pendingCount,
    }
  }

  const serializeTask = (
    task: ReturnType<typeof app.db.getTask> extends infer T ? Exclude<T, undefined> : never,
    adminView: boolean,
  ) => {
    const providerProfile = task.providerProfileId ? app.db.getProviderProfile(task.providerProfileId) : null
    return attachRuntimeMeta(serializeTaskRecord(task, app.db.listTaskImages(task.id), {
      appSecret: app.config.appSecret,
      adminView,
      providerProfile,
    }), task.id)
  }

  const serializeTaskList = (
    tasks: Array<ReturnType<typeof app.db.listTaskPage>[number]>,
    adminView: boolean,
  ) => {
    if (tasks.length === 0) return []
    const taskIds = tasks.map((task) => task.id)
    const images = app.db.listTaskImagesForTasks(taskIds)
    const imagesByTaskId = new Map<string, typeof images>()
    for (const image of images) {
      const current = imagesByTaskId.get(image.taskId) ?? []
      current.push(image)
      imagesByTaskId.set(image.taskId, current)
    }
    const providerIds = Array.from(new Set(tasks.map((task) => task.providerProfileId).filter((value): value is string => Boolean(value))))
    const providerMap = new Map(
      providerIds.map((providerId) => [providerId, app.db.getProviderProfile(providerId) ?? null] as const),
    )
    return tasks.map((task) => attachRuntimeMeta(serializeTaskRecord(task, imagesByTaskId.get(task.id) ?? [], {
      appSecret: app.config.appSecret,
      adminView,
      providerProfile: task.providerProfileId ? providerMap.get(task.providerProfileId) ?? null : null,
    }), task.id))
  }

  app.post('/api/tasks', { bodyLimit: app.config.uploadTotalBytes + 2 * 1024 * 1024 }, async (request, reply) => {
    const auth = await requireAuth(app, request, reply)

    const key = request.headers['idempotency-key']
    if (key !== undefined && (typeof key !== 'string' || !/^[\w.:-]{8,128}$/.test(key))) return reply.code(400).send({ message: '提交标识格式无效' })
    if (getBackupJobState(app).active || (paused(app) && !key)) return reply.code(503).send({ message: '服务器维护中，暂不接收新任务' })
    const submission = new Submission(app)
    const taskId = submission.id
    try {
      let prompt = ''
      let providerProfileId = ''
      let selectedUsageCodeId: string | null = null
      let taskType: 'image' | 'video' = 'image'
      let parsedParams = taskParamsSchema.parse({})
      let videoParams: unknown = {}
      let parsedVideoParams: z.infer<typeof videoParamsSchema> | z.infer<typeof museVideoParamsSchema> = videoParamsSchema.parse({})
      const pendingFiles: Awaited<ReturnType<Submission['stream']>>[] = []
      for await (const part of request.parts({ limits: {
        fileSize: app.config.uploadFileBytes, files: 32, fields: 16,
        parts: 48, fieldSize: 1024 * 1024, fieldNameSize: 100,
      } })) {
        if (part.type === 'field') {
          if (part.valueTruncated || part.fieldnameTruncated) throw Object.assign(new Error('上传字段超出限制'), { statusCode: 413 })
          if (part.fieldname === 'prompt') {
            prompt = String(part.value ?? '').trim()
          }
          if (part.fieldname === 'params') {
            try {
              parsedParams = taskParamsSchema.parse(JSON.parse(String(part.value ?? '{}')))
            } catch {
              throw Object.assign(new Error('图片参数无效'), { statusCode: 400 })
            }
          }
          if (part.fieldname === 'taskType') {
            taskType = String(part.value ?? '').trim() === 'video' ? 'video' : 'image'
          }
          if (part.fieldname === 'videoParams') {
            try {
              videoParams = JSON.parse(String(part.value ?? '{}'))
            } catch {
              videoParams = null
            }
          }
          if (part.fieldname === 'providerProfileId') {
            const value = String(part.value ?? '').trim()
            if (value) providerProfileId = value
          }
          if (part.fieldname === 'usageCodeId') {
            const value = String(part.value ?? '').trim()
            if (value) selectedUsageCodeId = value
          }
          continue
        }

        pendingFiles.push(await submission.stream(part))
      }

      if (!prompt) {
        reply.code(400)
        return { message: '提示词不能为空' }
      }

      if (!providerProfileId) {
        const defaultProfile = app.db.getDefaultProviderProfile()
        if (!defaultProfile) {
          reply.code(400)
          return { message: '后端尚未配置默认 provider profile' }
        }
        providerProfileId = defaultProfile.id
      }

      const providerProfile = app.db.getProviderProfile(providerProfileId)
      if (!providerProfile) {
        reply.code(400)
        return { message: 'API 配置不存在' }
      }
      if (taskType === 'video' && !isVideoApi(providerProfile.apiMode)) {
        reply.code(400)
        return { message: '请选择视频 API 配置' }
      }
      if (taskType === 'image' && isVideoApi(providerProfile.apiMode)) {
        reply.code(400)
        return { message: '请选择图片 API 配置' }
      }
      if (providerProfile.apiMode === 'muse_videos') {
        const parsed = museVideoParamsSchema.safeParse(videoParams)
        if (!parsed.success) return reply.code(400).send({ message: 'Muse 视频仅支持 720p、4–30 秒整数时长及指定画幅' })
        parsedVideoParams = parsed.data
      } else if (taskType === 'video') {
        parsedVideoParams = clampVideoParamsToProvider(videoParamsSchema.safeParse(videoParams).data ?? videoParamsSchema.parse({}), providerProfile)
      }
      if (auth.role === 'user') {
        const allowedProviderProfileIds = getAllowedProviderProfileIds(auth)
        if (allowedProviderProfileIds && !allowedProviderProfileIds.includes(providerProfile.id)) {
          reply.code(403)
          return { message: '当前使用码无权调用该 API 配置' }
        }
      }

      let reservedImageCredits = 0
      if (auth.role === 'user') {
        selectedUsageCodeId = selectedUsageCodeId || auth.usageCodeIds[0] || null
        if (!selectedUsageCodeId || !auth.usageCodeIds.includes(selectedUsageCodeId)) {
          reply.code(403)
          return { message: '使用码不可用' }
        }
        const selectedUsageCode = auth.usageCodes.find((code) => code.id === selectedUsageCodeId)
        if (selectedUsageCode?.allowedProviderProfileIds != null && !selectedUsageCode.allowedProviderProfileIds.includes(providerProfile.id)) {
          reply.code(403)
          return { message: '当前使用码无权调用该 API 配置' }
        }
        reservedImageCredits = taskType === 'video' ? 1 : parsedParams.n
      }

      const inputImageCount = pendingFiles.filter((file) => file.fieldname !== 'mask' && file.fieldname !== 'markup').length
      if (taskType === 'image') {
        const capabilityError = getMultiModelImageCapabilityError(providerProfile, inputImageCount)
        if (capabilityError) {
          reply.code(400)
          return { message: capabilityError }
        }
      } else {
        const limitError = getReferenceImageLimitError(providerProfile, inputImageCount)
        if (limitError) {
          reply.code(400)
          return { message: limitError }
        }
      }
      const providerProfileModel = resolveProviderModelLabel(providerProfile, {
        taskType,
        inputImageCount,
      })
      const addBlankReference = shouldAddBlankReference(providerProfile, taskType, inputImageCount)
      const annotations = pendingFiles.filter(file => file.fieldname === 'mask' || file.fieldname === 'markup')
      if (annotations.length > 1 || (taskType === 'video' && annotations.length)) return reply.code(400).send({ message: '每个图片任务只能使用一个遮罩或标注层' })
      if (taskType === 'image') {
        const markup = annotations[0]?.fieldname === 'markup'
        if (markup !== (parsedParams.annotation_mode === 'markup')) return reply.code(400).send({ message: '标注附件与编辑模式不一致' })
        const error = imageExtensionError(parsedParams, { ...providerProfile, model: providerProfileModel }, inputImageCount, annotations.length > 0)
        if (error) return reply.code(400).send({ message: error })
        if (markup) {
          if (annotations[0].bytes > 50 * 1024 * 1024 || !inputImageCount) return reply.code(400).send({ message: '标注层需要原图且不能超过 50 MB' })
          try { await validateMarkup(await fs.readFile(annotations[0].absolutePath), pendingFiles.find(file => file.fieldname !== 'markup' && file.fieldname !== 'mask')!.absolutePath) }
          catch (error) { return reply.code(400).send({ message: error instanceof Error ? error.message : '标注层无效' }) }
        }
      }

      if (isMuseApi(providerProfile.apiMode)) {
        const error = musePromptError(prompt, inputImageCount, taskType === 'video')
          ?? await museReferenceError(providerProfile, pendingFiles)
        if (error) return reply.code(400).send({ message: error })
      }
      const images = pendingFiles.map((file): Parameters<typeof app.db.addTaskImage>[0] => ({
        id: file.fileId, taskId, filePath: file.filePath, mimeType: file.mimetype, bytes: file.bytes, sha256: file.sha256,
        kind: ['mask', 'markup'].includes(file.fieldname) ? 'mask' : taskType === 'video' ? 'video_input' : 'input',
      }))
      let event: ReturnType<typeof app.db.appendTaskEvent> = null
      let resolvedId: string
      try {
        const owner = auth.role === 'admin' ? 'admin' : `code:${selectedUsageCodeId}`
        resolvedId = submission.commit(owner, key, [taskType, prompt, providerProfileId, parsedParams, parsedVideoParams,
          pendingFiles.map(f => [f.fieldname, f.mimetype, f.sha256])], () => {
          ;({ event } = app.db.createTaskWithAttachments({
            id: taskId, prompt, taskType,
            paramsJson: JSON.stringify(taskType === 'video' ? parsedVideoParams : {
              ...parsedParams,
              size_tier: providerProfile.apiMode === 'gemini' ? parsedParams.size_tier : undefined,
              reference_image_mode: normalizeReferenceImageMode(providerProfile.referenceImageMode),
              ...(addBlankReference ? { grok_add_blank_reference_for_single_image: true } : {}),
            }),
            providerProfileId: providerProfile.id, providerProfileModel,
            ownerUsageCodeId: auth.role === 'user' ? selectedUsageCodeId : null,
            ownerKind: auth.role === 'user' ? 'usage_code' : 'admin', reservedImageCredits,
          }, images, taskType === 'video'
            ? '视频任务已创建，等待执行'
            : images.some((image) => image.kind === 'mask') ? '任务已创建，等待带遮罩处理' : '任务已创建，等待执行'))
        })
      } catch (error) {
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 403) {
          reply.code(403)
          const message = error instanceof Error ? error.message : '使用码额度不足'
          return { message: message.includes('当前端点') ? `${providerProfile.name} 额度不足。${message}` : message }
        }
        throw error
      }
      if (resolvedId === taskId) {
        if (event) app.taskEvents.emit(taskId, event)
        app.taskWorker.enqueue(taskId)
      }
      reply.code(resolvedId === taskId ? 201 : 200)
      return {
        replayed: resolvedId !== taskId,
        task: loadSerializedTask(app.db, resolvedId, {
          appSecret: app.config.appSecret,
          adminView: auth.role === 'admin',
        }),
        event,
        auth: buildAuthStatus(app, await requireAuth(app, request, reply)),
      }
    } finally { await submission.close() }
  })

  app.get('/api/tasks', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const query = taskListQuerySchema.parse(request.query)
    const searchTags = Array.isArray(query.searchTag)
      ? query.searchTag
      : query.searchTag ? [query.searchTag] : []
    const hasTextSearch = Boolean(query.query?.trim() || searchTags.length)
    const includeUsageCodeTasksForAdmin = auth.role !== 'admin'
      ? true
      : hasTextSearch ? true : Boolean(query.showUsageCodeTasksForAdmin)
    const baseInput = {
      ownerUsageCodeIds: auth.role === 'user' ? auth.usageCodeIds : undefined,
      includeUsageCodeTasksForAdmin,
      status: query.status,
      taskType: query.taskType,
      favorite: Boolean(query.favorite),
      archived: Boolean(query.archived),
    }

    let total = 0
    let items: ReturnType<typeof serializeTaskList> = []
    if (hasTextSearch) {
      const ids = await search.ids(baseInput, auth.role, query.query ?? '', searchTags, query.searchTagMode,
        () => request.raw.aborted || reply.raw.destroyed)
      total = ids.length
      const start = (query.page - 1) * query.pageSize
      const pageIds = ids.slice(start, start + query.pageSize)
      if (pageIds.length > 0) {
        const fullRows = app.db.listTaskPageByIds(pageIds)
        const rowById = new Map(fullRows.map((task) => [task.id, task] as const))
        const orderedRows = pageIds
          .map((id) => rowById.get(id))
          .filter((task): task is NonNullable<typeof task> => Boolean(task))
        items = serializeTaskList(orderedRows, auth.role === 'admin')
      }
    } else {
      total = app.db.countTaskPage(baseInput)
      const start = (query.page - 1) * query.pageSize
      const rawTasks = app.db.listTaskPage({
        ...baseInput,
        limit: query.pageSize,
        offset: start,
      })
      items = serializeTaskList(rawTasks, auth.role === 'admin')
    }

    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    }
  })

  app.get('/api/tasks/:taskId', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const params = z.object({ taskId: z.string().uuid() }).parse(request.params)
    const taskRecord = app.db.getTask(params.taskId)
    if (!taskRecord || !canAccessTask(auth, taskRecord)) {
      reply.code(404)
      return { message: '任务不存在' }
    }
    const task = loadSerializedTask(app.db, params.taskId, {
      appSecret: app.config.appSecret,
      adminView: auth.role === 'admin',
    })

    return {
      task,
      events: app.db.listTaskEvents(params.taskId),
    }
  })

  app.patch('/api/tasks/:taskId', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const params = z.object({ taskId: z.string().uuid() }).parse(request.params)
    const body = taskFlagsSchema.parse(request.body)
    const current = app.db.getTask(params.taskId)
    if (!current || !canAccessTask(auth, current)) {
      reply.code(404)
      return { message: '任务不存在' }
    }
    const task = app.db.updateTaskFlags({
      id: params.taskId,
      isFavorite: body.isFavorite,
      isArchived: body.isArchived,
    })

    if (!task) {
      reply.code(404)
      return { message: '任务不存在' }
    }

    const serializedTask = serializeTask(task, auth.role === 'admin')
    app.taskEvents.emitTaskChanged(task.id)
    return { task: serializedTask }
  })

  app.get('/api/tasks/events', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    })

    reply.raw.write(formatSseEvent('snapshot', { connectedAt: new Date().toISOString() }))

    const heartbeat = setInterval(() => {
      reply.raw.write(': keep-alive\n\n')
    }, 15000)

    const unsubscribe = app.taskEvents.subscribeAll((event: TaskListEventRecord) => {
      if (event.type === 'delete') {
        if (auth.role === 'user' && (!event.ownerUsageCodeId || !auth.usageCodeIds.includes(event.ownerUsageCodeId))) return
        reply.raw.write(formatSseEvent('task', event))
        return
      }

      const taskRecord = app.db.getTask(event.taskId)
      if (!taskRecord || !canAccessTask(auth, taskRecord)) {
        if (auth.role === 'user') return
        reply.raw.write(formatSseEvent('task', {
          type: 'delete',
          taskId: event.taskId,
        } satisfies TaskListEventRecord))
        return
      }
      const task = serializeTask(taskRecord, auth.role === 'admin')

      reply.raw.write(formatSseEvent('task', {
        type: 'upsert',
        task,
      }))
    })

    const stopMaintenance = app.taskEvents.onMaintenance(change => {
      if (!reply.raw.writableEnded) reply.raw.write(formatSseEvent('maintenance', { change }))
      if (change === 'restored' && auth.role === 'user') reply.raw.end()
    })
    reply.raw.on('close', () => {
      stopMaintenance()
      clearInterval(heartbeat)
      unsubscribe()
    })
  })

  app.get('/api/tasks/failed', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const query = z.object({ showUsageCodeTasksForAdmin: z.enum(['1', 'true']).optional() }).parse(request.query)
    return app.db.listFailedTaskIds({
      ownerUsageCodeIds: auth.role === 'user' ? auth.usageCodeIds : undefined,
      includeUsageCodeTasksForAdmin: auth.role === 'user' || Boolean(query.showUsageCodeTasksForAdmin),
    })
  })

  app.post('/api/tasks/failed/clear/start', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    expireCleanupLease()
    if (failedCleanup) return cleanupBusy(reply)
    const token = crypto.randomUUID()
    failedCleanup = { token, sessionId: auth.sessionId, running: false, expiresAt: Date.now() + cleanupLeaseMs }
    return { cleanupToken: token }
  })

  app.post('/api/tasks/failed/clear/finish', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const body = z.object({ cleanupToken: z.string().uuid() }).strict().parse(request.body)
    expireCleanupLease()
    if (!failedCleanup) return { ok: true }
    if (failedCleanup.sessionId !== auth.sessionId || failedCleanup.token !== body.cleanupToken || failedCleanup.running) return cleanupBusy(reply)
    failedCleanup = null
    return { ok: true }
  })

  app.post('/api/tasks/failed/clear', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const body = z.object({
      taskIds: z.array(z.string().uuid()).min(1).max(200),
      showUsageCodeTasksForAdmin: z.boolean().default(false),
      cleanupToken: z.string().uuid().optional(),
    }).strict().parse(request.body)
    expireCleanupLease()
    if (failedCleanup && (failedCleanup.running || failedCleanup.sessionId !== auth.sessionId || failedCleanup.token !== body.cleanupToken)) return cleanupBusy(reply)
    if (!failedCleanup && body.cleanupToken) return reply.code(409).send({ message: '清理操作已过期，请重新确认' })
    const oneShot = !failedCleanup
    const lease = failedCleanup ?? { token: crypto.randomUUID(), sessionId: auth.sessionId, running: false, expiresAt: Date.now() + cleanupLeaseMs }
    failedCleanup = lease
    lease.running = true
    const deletedTaskIds: string[] = []
    try {
      for (const taskId of new Set(body.taskIds)) {
        const deleted = app.db.sqlite.transaction(() => {
          const task = app.db.getTaskCleanupAccess(taskId)
          if (!task || task.status !== 'failed' || !canAccessTask(auth, task)) return null
          if (auth.role === 'admin' && !body.showUsageCodeTasksForAdmin && task.ownerKind === 'usage_code') return null
          const attachments = app.db.listTaskImages(taskId)
          if (attachments.some(image => image.kind === 'output' || image.kind === 'video_output')) return null
          app.db.refundTaskQuota(taskId, 'task_deleted')
          if (auth.role === 'user' && task.ownerUsageCodeId) {
            app.db.insertUsageCodeActivityLog({
              usageCodeId: task.ownerUsageCodeId, taskId, actorKind: 'user', eventType: 'task_deleted',
              message: `使用码用户清除失败任务 ${taskId}`,
            })
          }
          return app.db.deleteFailedTask(taskId)
            ? { images: attachments, owner: { ownerKind: task.ownerKind, ownerUsageCodeId: task.ownerUsageCodeId } }
            : null
        }).immediate()
        if (!deleted) continue
        deletedTaskIds.push(taskId)
        app.taskWorker.cancel(taskId)
        app.taskEvents.emitDeleted(taskId, deleted.owner)
        for (const image of deleted.images) {
          // Shared file paths and hard links belonging to other tasks stay intact.
          if (app.db.getTaskImageByFilePath(image.filePath.replace(/\\/g, '/'))) continue
          await fs.rm(resolveAbsoluteMediaPath(app, image.filePath), { force: true }).catch((error) => {
            request.log.warn({ err: error, taskId }, '清理失败任务附件失败')
          })
        }
        await cleanupEmptyTaskMediaDirectories(app.config.mediaDir, taskId).catch((error) => {
          request.log.warn({ err: error, taskId }, '清理失败任务空目录失败')
        })
      }
      return { deletedTaskIds }
    } finally {
      lease.running = false
      lease.expiresAt = Date.now() + cleanupLeaseMs
      if (oneShot && failedCleanup === lease) failedCleanup = null
    }
  })

  app.delete('/api/tasks/:taskId', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const params = z.object({ taskId: z.string().uuid() }).parse(request.params)
    const task = app.db.getTask(params.taskId)
    if (!task || !canAccessTask(auth, task)) {
      reply.code(404)
      return { message: '任务不存在' }
    }

    const images = app.db.listTaskImages(params.taskId)
    if (auth.role === 'user' && task.ownerUsageCodeId) {
      const outputImageCount = images.filter((image) => image.kind === 'output').length
      const outputVideoCount = images.filter((image) => image.kind === 'video_output').length
      app.db.insertUsageCodeActivityLog({
        usageCodeId: task.ownerUsageCodeId,
        taskId: params.taskId,
        actorKind: 'user',
        eventType: 'task_deleted',
        message: `使用码用户删除任务 ${params.taskId}，清理图片 ${outputImageCount} 张，视频 ${outputVideoCount} 个`,
      })
    }
    app.taskWorker.cancel(params.taskId)
    // Deleting an in-flight request does not undo the upstream charge.
    // Refund only tasks that have not been submitted or have already failed/canceled.
    if ((task.status === 'queued' || task.status === 'failed' || task.status === 'canceled')
      && !images.some(image => image.kind === 'output' || image.kind === 'video_output')) {
      app.db.refundTaskQuota(params.taskId, 'task_deleted')
    }
    app.db.deleteTask(params.taskId)
    app.taskEvents.emitDeleted(params.taskId, {
      ownerUsageCodeId: task.ownerUsageCodeId,
      ownerKind: task.ownerKind,
    })
    for (const image of images) {
      try {
        if (app.db.getTaskImageByFilePath(image.filePath.replace(/\\/g, '/'))) continue
        await fs.rm(resolveAbsoluteMediaPath(app, image.filePath), { force: true })
      } catch {
        /* ignore */
      }
    }

    await cleanupEmptyTaskMediaDirectories(app.config.mediaDir, params.taskId).catch((error) => {
      request.log.warn({ err: error, taskId: params.taskId }, '清理任务空目录失败')
    })

    return { ok: true }
  })

  app.get('/api/tasks/:taskId/events', async (request, reply) => {
    const auth = await requireAuth(app, request, reply)
    const params = z.object({ taskId: z.string().uuid() }).parse(request.params)
    const taskRecord = app.db.getTask(params.taskId)
    if (!taskRecord || !canAccessTask(auth, taskRecord)) {
      reply.code(404)
      return { message: '任务不存在' }
    }
    const task = serializeTask(taskRecord, auth.role === 'admin')

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    })

    for (const event of app.db.listTaskEvents(params.taskId)) {
      reply.raw.write(formatSseEvent('progress', event))
    }
    reply.raw.write(formatSseEvent('snapshot', { task }))

    const heartbeat = setInterval(() => {
      reply.raw.write(': keep-alive\n\n')
    }, 15000)

    const unsubscribe = app.taskEvents.subscribe(params.taskId, (event) => {
      reply.raw.write(formatSseEvent('progress', event))
      const latestTask = loadSerializedTask(app.db, params.taskId, {
        appSecret: app.config.appSecret,
        adminView: auth.role === 'admin',
      })
      if (latestTask) {
        reply.raw.write(formatSseEvent('snapshot', { task: latestTask }))
      }
    })

    const stopMaintenance = app.taskEvents.onMaintenance(change => {
      if (change === 'restored') reply.raw.end()
    })
    reply.raw.on('close', () => {
      stopMaintenance()
      clearInterval(heartbeat)
      unsubscribe()
    })
  })


  app.post('/api/tasks/recover-kie-failed', async (request, reply) => {
    const auth = await requireAdmin(app, request, reply)
    if (!auth) return

    const bodySchema = z.object({
      taskIds: z.array(z.string().min(1)).max(200).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      upstreamTaskIdByLocalId: z.record(z.string(), z.string()).optional(),
    }).default({})
    const body = bodySchema.parse(request.body ?? {})

    storageLock.recoveries++
    const result = await recoverKieNetworkFailedTasks({
      pool: app.taskWorker.pool,
      db: app.db,
      taskEvents: app.taskEvents,
      appSecret: app.config.appSecret,
      mediaDir: app.config.mediaDir,
      outputsDir: app.config.outputsDir,
      thumbsDir: app.config.thumbsDir,
      limit: body.limit,
      taskIds: body.taskIds,
      upstreamTaskIdByLocalId: body.upstreamTaskIdByLocalId,
    }).finally(() => { storageLock.recoveries-- })
    return result
  })

}
