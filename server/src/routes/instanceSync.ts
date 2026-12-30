import { randomUUID } from 'node:crypto'
import type { ServerHttp2Stream } from 'node:http2'
import { pipeline } from 'node:stream/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAdmin } from '../lib/auth.js'
import { receiving } from '../lib/submissions.js'
import { cancelReservation, channelResult, manualInput, manualWait, pairingInProgress, pauseSlot, rememberVersion, retireOldCredentials, runDueSlot, slotList, updateSlot, waitForIdle } from '../lib/syncSlots.js'
import { markSyncRead, notifySyncIssue, resolveSyncIssue, syncInbox } from '../lib/syncInbox.js'
import { createPairing, invalid, marker, pauseKey, protocol, recordCooldown, rejected, sessionSchema, SourcePaused, SourceSyncDisabled, SyncCooldown, type Grant } from '../lib/syncPairing.js'
import { ChannelUnavailable, checkSource, connectChannel, registerChannel, sourceUnavailable, syncPaths, type SyncGateway } from '../lib/syncChannel.js'
import { SourceBusy, WindowClosed, scheduleSchema } from '../lib/syncSchedule.js'
import { encodeManifest, readManifest, sendMedia, transferType, type DeltaTransfer } from '../lib/instanceTransfer.js'
import { appendManagementOperationLog, backupSignal, getBackupJobState, getDefaultBackupJobState, patchBackupJobState,
  DiscardCleanupError, DiscardSync, incrementalSaveSignal, requestBackupStop, sealBackup, setBackupJobState, storageLock, waitForBackupBoundary, withBackupLock } from '../lib/maintenance.js'

// Only a previously paired, authenticated channel may open a transfer. Legacy
// requests without a trigger are always subject to the scheduled window.
const openSchema = sessionSchema.extend({ manual: z.literal(true).optional() }).strict()
function supportsManual(version: string) {
  const [major, minor, patch, build = 0] = version.split('-')[0].split('.').map(Number)
  if (major !== 0) return major > 0
  if (minor !== 3) return minor > 3
  return patch > 66 || (patch === 66 && build >= 29)
}
const controlSchema = sessionSchema.extend({ action: z.enum(['heartbeat', 'prepare', 'prepare-partial', 'commit', 'cancel']) }).strict()
const batchSchema = sessionSchema.extend({ indexes: z.array(z.number().int().nonnegative()).min(1).max(128) }).strict()
const stopIds = z.object({ jobId: z.string().uuid(), syncId: z.string().uuid() })
const stopSchema = z.union([
  stopIds.extend({ mode: z.enum(['force', 'save', 'discard']) }).strict(),
  // Older clients used a boolean and omitted it for force stop.
  stopIds.extend({ save: z.boolean().optional() }).strict().transform(({ save, ...ids }) => ({ ...ids, mode: save ? 'save' as const : 'force' as const })),
])
type Session = z.infer<typeof sessionSchema>
type Phase = 'locked' | 'streaming' | 'sent' | 'interrupted' | 'prepared' | 'closed'
type Outcome = 'committed' | 'cancelled' | 'expired'
type Hook = {
  requireLan: (request: FastifyRequest, reply: FastifyReply) => void
  busy: () => boolean
  snapshot: (includeUsers: boolean) => Parameters<typeof encodeManifest>[0]
  merge: (snapshot: DeltaTransfer, includeUsers: boolean, beforeCommit: () => Promise<void>) => Promise<{ importedTasks: number; importedImages: number; skippedTasks: number }>
}

function conflict() { return Object.assign(new Error('同步会话已过期或阶段不匹配'), { statusCode: 409 }) }

function finishStatus(app: FastifyInstance, phase: 'completed' | 'cancelled' | 'failed', message: string) {
  const { operation, startedAt, syncId, includeUsers } = getBackupJobState(app)
  const finishedAt = new Date().toISOString()
  try {
    setBackupJobState(app, { ...getDefaultBackupJobState(), startedAt, finishedAt, operation, syncId, includeUsers, phase, message,
      error: phase === 'failed' ? message : null, progressPercent: phase === 'completed' ? 100 : 0 })
    appendManagementOperationLog(app, { operation: operation!, status: phase, createdAt: finishedAt,
      title: message, detail: `${protocol} · ${syncId} · ${operation === 'instance_sync_send' ? '发送端' : '接收端'} · ${includeUsers ? '含使用码作品' : '仅管理员作品'}` })
  } catch { app.log.warn('同步状态记录失败') }
}

// A lease authorizes one frozen manifest and strictly increasing indexes into it.
function sourceSession(app: FastifyInstance, session: Session, hooks: Hook, includeUsers: boolean) {
  const signal = backupSignal(app)
  patchBackupJobState(app, { includeUsers, message: '等待同步接收端就绪' })
  let phase: Phase = 'locked'
  let outcome: Outcome | undefined
  let resolve!: () => void
  const closed = new Promise<void>(done => { resolve = done })
  let streaming: Promise<void> | undefined
  let images: Parameters<typeof sendMedia>[0] = []
  let last = -1, partial = false
  let batch: AbortController | undefined
  const timeout = setTimeout(() => close('expired'), 30_000).unref()
  function close(result: Outcome) {
    if (outcome) return
    outcome = result
    clearTimeout(timeout)
    if (phase !== 'prepared' && !signal.aborted) requestBackupStop(app, getBackupJobState(app).jobId!, session.syncId)
    phase = 'closed'
    resolve()
  }
  const stopped = () => close('cancelled')
  signal.addEventListener('abort', stopped, { once: true })
  function check(input: Session) {
    if (phase === 'closed' || input.syncId !== session.syncId || input.lease !== session.lease || signal.aborted) throw conflict()
  }
  async function stream(reply: ServerHttp2Stream) {
    await waitForBackupBoundary(app, receiving)
    signal.throwIfAborted()
    const manifest = hooks.snapshot(includeUsers)
    const totalBytes = manifest.taskImages.reduce((sum, item) => sum + item.bytes, 0)
    images = manifest.taskImages
    patchBackupJobState(app, { phase: 'running', message: '两端已锁定，正在发送快照', totalFiles: images.length, totalBytes })
    const buffers = encodeManifest(manifest)
    reply.respond({ ':status': 200, 'content-type': transferType, 'cache-control': 'no-store', [marker]: protocol })
    await pipeline(buffers, reply, { signal })
    signal.throwIfAborted()
    phase = 'sent'
    patchBackupJobState(app, { message: '等待接收端比对清单', progressPercent: 10 })
  }
  async function media(input: z.infer<typeof batchSchema>, reply: ServerHttp2Stream) {
    check(input)
    if (phase !== 'sent') throw conflict()
    const indexes = input.indexes
    if (indexes.some((n, i) => n >= images.length || n <= (i ? indexes[i - 1] : last))) throw conflict()
    last = indexes.at(-1)!
    const files = indexes.map(n => images[n])
    const controller = batch = new AbortController()
    const active = AbortSignal.any([signal, controller.signal])
    phase = 'streaming'
    reply.respond({ ':status': 200, 'content-type': transferType, 'cache-control': 'no-store', [marker]: protocol })
    const previous = getBackupJobState(app)
    streaming = pipeline(sendMedia(files, app.config.mediaDir, active, progress => {
      const count = indexes[progress.processedFiles - 1] + 1
      patchBackupJobState(app, { message: '正在发送增量媒体', processedFiles: count, processedBytes: previous.processedBytes + progress.processedBytes,
        progressPercent: 10 + Math.floor(80 * count / images.length) })
    }), reply, { signal: active })
    try {
      await streaming
      if (!outcome) phase = 'sent'
    } catch {
      // Cancelling the in-flight body may race prepare-partial. No ordinary
      // commit is allowed after a truncated stream, even with a valid lease.
      if (!outcome) phase = 'interrupted'
    } finally { batch = undefined }
  }
  return {
    media,
    interrupt() { if (phase !== 'prepared') close('cancelled') },
    async wait() {
      await closed
      await streaming?.catch(() => undefined)
      signal.removeEventListener('abort', stopped)
      if (outcome === 'committed') finishStatus(app, 'completed', partial ? '接收端已增量保存并停止' : '跨实例同步完成，接收端已确认')
      else if (outcome === 'expired') finishStatus(app, 'failed', '同步连接超时，未收到提交确认，请核对接收端记录')
      else finishStatus(app, 'cancelled', '跨实例同步已取消')
    },
    async snapshot(input: Session, reply: ServerHttp2Stream) {
      check(input)
      if (phase !== 'locked') throw conflict()
      phase = 'streaming'
      streaming = stream(reply)
      try { await streaming } catch {
        close('cancelled')
        if (!reply.headersSent) throw conflict()
      }
    },
    async control(input: z.infer<typeof controlSchema>) {
      check(input)
      timeout.refresh()
      if (input.action === 'heartbeat') return
      if (input.action === 'cancel') return close('cancelled')
      if (input.action === 'prepare-partial' && batch) {
        batch.abort()
        await streaming?.catch(() => undefined)
        check(input)
      }
      if ((input.action === 'prepare' && phase === 'sent') || (input.action === 'prepare-partial' && (phase === 'interrupted' || phase === 'sent'))) {
        sealBackup(app)
        partial = input.action === 'prepare-partial'
        phase = 'prepared'
        patchBackupJobState(app, { message: '接收端正在提交，等待最终确认', progressPercent: 97 })
        return
      }
      if (input.action === 'commit' && phase === 'prepared') return close('committed')
      throw conflict()
    },
  }
}

type Channel = Awaited<ReturnType<typeof connectChannel>>
async function pull(app: FastifyInstance, hooks: Hook, grant: Grant, session: Session, channel: Channel) {
  const input = grant.config
  const { syncId } = session
  const lost = new AbortController()
  const local = backupSignal(app)
  const save = incrementalSaveSignal(app)
  const signal = AbortSignal.any([local, lost.signal])
  let committed = false, cancelled = false, checking = false
  let heartbeat: NodeJS.Timeout | undefined
  const call = (name: string, data: object, timeout = 8000, final = false) => channel.call(name, data,
    final ? AbortSignal.timeout(timeout) : name === 'media' ? AbortSignal.any([signal, save]) : signal, timeout)
  try {
    patchBackupJobState(app, { includeUsers: input.includeUsers, message: '已暂停接单和派发，等待在途操作结束' })
    heartbeat = setInterval(async () => {
      if (checking || committed || signal.aborted) return
      checking = true
      try { await call('control', { ...session, action: 'heartbeat' }, 6000) }
      catch { lost.abort() }
      finally { checking = false }
    }, 4000).unref()
    await waitForBackupBoundary(app, receiving, signal)
    patchBackupJobState(app, { message: '两端已锁定，等待来源快照' })
    const snapshot: DeltaTransfer = {
      manifest: await readManifest(await call('snapshot', session, 285_000), signal), save, ready: new Set(),
      notify: readyTasks => patchBackupJobState(app, { readyTasks }),
      requestMedia: indexes => call('media', { ...session, indexes }, 30_000),
    }
    const result = await hooks.merge(snapshot, input.includeUsers, async () => {
      signal.throwIfAborted()
      sealBackup(app)
      await call('control', { ...session, action: save.aborted ? 'prepare-partial' : 'prepare' })
      signal.throwIfAborted()
    })
    committed = true
    const confirmed = await call('control', { ...session, action: 'commit' }, 6000, true).then(() => true, () => false)
    finishStatus(app, 'completed', confirmed ? save.aborted ? '已增量保存并停止' : '跨实例同步已完成' : '本机已合并，来源确认未收到，请核对双方记录')
    return { ...result, confirmed, syncId, partial: save.aborted, discarded: false }
  } catch (error) {
    if (local.reason instanceof DiscardSync) {
      if (error instanceof DiscardCleanupError) {
        finishStatus(app, 'failed', error.message)
        throw Object.assign(error, { statusCode: 500 })
      }
      clearInterval(heartbeat)
      const confirmed = await call('control', { ...session, action: 'cancel' }, 4000, true).then(() => true, () => false)
      cancelled = true
      finishStatus(app, 'cancelled', confirmed ? '已丢弃本次下载' : '本次下载已丢弃，未收到发送端取消回执')
      return { ok: true, discarded: true, confirmed, syncId, partial: false, importedTasks: 0, importedImages: 0, skippedTasks: 0 }
    }
    const message = local.aborted ? '跨实例同步已停止' : lost.signal.aborted ? '与来源失联，已取消同步' : error instanceof Error ? error.message : '跨实例同步失败'
    finishStatus(app, local.aborted ? 'cancelled' : 'failed', message)
    throw Object.assign(new Error(message), { statusCode: local.aborted ? 409 : 400 })
  } finally {
    clearInterval(heartbeat)
    if (!committed && !cancelled) await call('control', { ...session, action: 'cancel' }, 4000, true).catch(() => undefined)
  }
}

export function registerInstanceSync(app: FastifyInstance, syncGateway: SyncGateway, hooks: Hook) {
  retireOldCredentials(app)
  const pairing = createPairing(app)
  let connecting = false
  const available = () => !connecting && !hooks.busy() && !pairingInProgress(app) && !storageLock.active && !getBackupJobState(app).active
  function hasTasks() {
    const { runningCount, pendingCount } = app.taskWorker.getSnapshot()
    return Boolean(runningCount || pendingCount || receiving.size || storageLock.recoveries || app.db.sqlite.prepare(
      "SELECT 1 FROM tasks WHERE status IN ('queued','submitted','processing','downloading') LIMIT 1").get())
  }
  let sending: { grantId: string; interrupt: () => void } | undefined
  registerChannel(syncGateway, pairing, hooks.requireLan, available, (grant, socket) => {
    // Exactly one transfer per authenticated channel. A lease from a different
    // connection is never sufficient to obtain a snapshot or any media.
    let active: ReturnType<typeof sourceSession> | undefined, done: Promise<void> | undefined
    socket.once('close', () => active?.interrupt())
    return async (path, data, stream) => {
      if (path === '/session') {
        if (done || !available()) throw conflict()
        const { manual, ...session } = openSchema.parse(data)
        // Check and lock synchronously. Locking first would freeze the queue
        // that the receiver needs to drain before it can start syncing.
        pairing.use(grant, hasTasks, manual)
        done = withBackupLock(app, 'instance_sync_send', async () => {
          if (manual) recordCooldown(app, grant.receiver)
          active = sourceSession(app, session, hooks, grant.config.includeUsers)
          sending = { grantId: grant.id, interrupt: active.interrupt }
          try { await active.wait() } finally {
            active = undefined; sending = undefined
            if (manual) recordCooldown(app, grant.receiver)
          }
        }, hooks.busy(), session.syncId).catch(() => { app.log.warn('发送端同步会话异常终止') })
        return
      }
      if (!active) throw conflict()
      if (path === '/snapshot') return active.snapshot(sessionSchema.parse(data), stream)
      if (path === '/media') return active.media(batchSchema.parse(data), stream)
      if (path !== '/control') throw conflict()
      const input = controlSchema.parse(data)
      await active.control(input)
      if (input.action === 'commit' || input.action === 'cancel') await done
    }
  })
  async function start(input: Grant, begin: () => void, check: (() => void) | undefined, manual: boolean) {
    if (!available()) throw conflict()
    connecting = true
    const session = { syncId: randomUUID(), lease: randomUUID() }
    let channel: Channel | undefined
    try {
      // Do not pause local generation while probing a busy source. A closed
      // channel releases any remote lease if local admission loses a race.
      const signal = AbortSignal.timeout(12_000)
      const peer = await connectChannel(app, input.config, input, signal)
      channel = peer
      channelResult(app, input, false)
      rememberVersion(app, input, peer.sourceVersion)
      check?.()
      // Older sources reject extra fields as an authentication failure. Use
      // the version from the verified hello, never the cached display value.
      await peer.call('session', manual && supportsManual(peer.sourceVersion) ? { ...session, manual: true } : session, signal)
      resolveSyncIssue(app, input.config.slot)
      return await withBackupLock(app, 'instance_sync_receive', async () => {
        begin()
        // Persist at admission for interruption safety, then measure the full
        // 15 minutes from the end. Failed probes and busy replies never enter.
        if (manual) recordCooldown(app, input.source)
        try { return await pull(app, hooks, input, session, peer) }
        finally { if (manual) recordCooldown(app, input.source) }
      }, hooks.busy(), session.syncId)
    } catch (error) {
      if (error instanceof ChannelUnavailable) channelResult(app, input, true)
      else if (error instanceof Error && error.message === rejected) pauseSlot(app, input)
      else if (error instanceof SyncCooldown) recordCooldown(app, input.source, Date.now(), error.waitMs)
      else if (error instanceof SourceSyncDisabled) notifySyncIssue(app, input.config.slot, 'source-disabled')
      else if (error instanceof SourcePaused) notifySyncIssue(app, input.config.slot, 'paused')
      else if (sourceUnavailable(error)) notifySyncIssue(app, input.config.slot, 'connection')
      else if (error instanceof SourceBusy || error instanceof WindowClosed) resolveSyncIssue(app, input.config.slot)
      throw error
    } finally {
      channel?.close()
      connecting = false
    }
  }
  let running = false
  const timer = setInterval(async () => {
    if (running || connecting || hooks.busy()) return
    running = true
    try { await runDueSlot(app, start) }
    catch { app.log.warn('定时同步调度失败') }
    finally { running = false }
  }, 5_000).unref()
  app.addHook('onClose', async () => { clearInterval(timer) })
  app.get('/api/admin/instance-sync/inbox', async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    return reply.header('Cache-Control', 'no-store').send(syncInbox(app))
  })
  app.post('/api/admin/instance-sync/inbox/read', { bodyLimit: 4096 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).strict().safeParse(request.body)
    if (!parsed.success) throw invalid('站内信参数无效')
    markSyncRead(app, parsed.data.ids)
    return reply.header('Cache-Control', 'no-store').send(syncInbox(app))
  })
  app.post('/api/admin/instance-sync/source-pause', { bodyLimit: 128 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!app.config.allowSyncSource) return reply.code(403).send({ message: '被同步端未启用' })
    const parsed = z.object({ paused: z.boolean() }).strict().safeParse(request.body)
    if (!parsed.success) throw invalid('暂停状态无效')
    // This flag is consulted only by pairing.use(), never by a live lease.
    app.db.setAppSetting(pauseKey, parsed.data.paused)
    return reply.header('Cache-Control', 'no-store').send(parsed.data)
  })
  app.get('/api/admin/instance-sync/grants', async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    return reply.header('Cache-Control', 'no-store').send({ sourceEnabled: app.config.allowSyncSource, ...syncPaths(app.config), ...pairing.list() })
  })
  app.post('/api/admin/instance-sync/check', { bodyLimit: 4096 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const input = z.object({ address: z.string().trim().min(1).max(2048) }).strict().safeParse(request.body)
    if (!input.success) throw invalid('来源地址无效')
    return reply.header('Cache-Control', 'no-store').send(await checkSource(input.data.address))
  })
  app.post('/api/admin/instance-sync/issue', { bodyLimit: 256 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!app.config.allowSyncSource) return reply.code(403).send({ message: '被同步端未启用' })
    const input = z.object({ schedule: scheduleSchema, includeUsers: z.boolean().default(false) }).strict().safeParse(request.body)
    if (!input.success) throw invalid('同步时间或允许时段无效')
    if (!available()) throw conflict()
    return reply.header('Cache-Control', 'no-store').send(pairing.issue(input.data.schedule, input.data.includeUsers))
  })
  app.post('/api/admin/instance-sync/revoke', { bodyLimit: 1024 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const parsed = z.union([z.object({ id: z.string().uuid() }).strict(), stopIds.strict()]).safeParse(request.body)
    if (!parsed.success) throw invalid('授权记录无效')
    const input = parsed.data, state = getBackupJobState(app)
    const id = 'id' in input ? input.id : state.jobId === input.jobId && state.syncId === input.syncId ? sending?.grantId : undefined
    if (!id || !pairing.revoke(id)) throw invalid('授权已失效')
    if (sending?.grantId === id) sending.interrupt()
    return reply.header('Cache-Control', 'no-store').send({ revoked: true })
  })
  app.get('/api/admin/instance-sync/slots', async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    return reply.header('Cache-Control', 'no-store').send(slotList(app))
  })
  app.post('/api/admin/instance-sync/slots', { bodyLimit: 32768 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!available()) throw conflict()
    return reply.header('Cache-Control', 'no-store').send(await updateSlot(app, request.body, async (config, code) => {
      const channel = await connectChannel(app, config, code, AbortSignal.timeout(12_000))
      channel.close()
      return { ...channel.grant, sourceVersion: channel.sourceVersion, channelUnavailable: channel.channelUnavailable }
    }))
  })
  app.post('/api/admin/instance-sync/start', { bodyLimit: 32768 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const grant = manualInput(app, request.body)
    try {
      const reservation = manualWait(app, grant)
      if (reservation) return reply.code(202).send({ reservation })
      return await start(grant, () => { manualWait(app, grant) }, undefined, true)
    } catch (error) {
      if (error instanceof SyncCooldown) return reply.code(429).header('Retry-After', Math.ceil(error.waitMs / 1000)).send({ message: error.message })
      if (error instanceof SourceBusy) {
        const waiting = waitForIdle(app, grant)
        if (waiting) return reply.code(202).send({ reservation: waiting })
        throw invalid('等待已截止，已跳过本次同步')
      }
      if (error instanceof WindowClosed) throw invalid('来源端还不支持时段外手动同步，请将来源端升级至 0.3.66.29 或更高版本')
      throw error
    }
  })
  app.post('/api/admin/instance-sync/cancel-reservation', { bodyLimit: 256 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const input = z.object({ id: z.string().uuid() }).strict().parse(request.body)
    cancelReservation(app, input.id)
    return reply.header('Cache-Control', 'no-store').send({ cancelled: true })
  })
  app.post('/api/admin/instance-sync/stop', { bodyLimit: 1024 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const input = stopSchema.safeParse(request.body)
    if (!input.success) return reply.code(400).send({ message: '停止方式无效' })
    const { jobId, syncId, mode } = input.data
    requestBackupStop(app, jobId, syncId, mode)
    return reply.code(202).send({ stopping: true })
  })
}
