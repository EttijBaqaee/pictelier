import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ServerHttp2Stream } from 'node:http2'
import { pipeline } from 'node:stream/promises'
import { SyncBandwidth, uploadSchema } from '../lib/syncBandwidth.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAdmin } from '../lib/auth.js'
import { receiving } from '../lib/submissions.js'
import { acceptPolicy, cancelReservation, channelResult, manualInput, manualWait, pairingInProgress, pauseSlot, policyCandidates, rememberVersion, retireOldCredentials, runDueSlot, slotList, updateSlot, waitForIdle } from '../lib/syncSlots.js'
import { details, finishStatus, progress, reason } from '../lib/syncStatus.js'
import { deleteSyncMessages, markSyncRead, notifySyncIssue, resolveSyncIssue, syncInbox } from '../lib/syncInbox.js'
import { controlType, createPairing, invalid, marker, maskedFingerprint, pauseKey, protocol, recordCooldown, rejected, sessionSchema, SourcePaused, SourceSyncDisabled, SyncCooldown, type Grant } from '../lib/syncPairing.js'
import { AdmissionBusy, ChannelUnavailable, checkSource, connectChannel, registerChannel, sourceUnavailable, syncPaths, transportLost, type SyncGateway } from '../lib/syncChannel.js'
import { AutoBlocked, SourceBusy, WindowClosed, adminSchedule, utcSchedule } from '../lib/syncSchedule.js'
import { encodeManifest, MediaReadError, MediaTruncated, readManifest, sendMedia, transferType, type DeltaTransfer, type WirePlan } from '../lib/instanceTransfer.js'
import { appendManagementOperationLog, backupSignal, getBackupJobState, patchBackupJobState,
  DiscardCleanupError, DiscardSync, incrementalSaveSignal, requestBackupStop, sealBackup, storageLock, waitForBackupBoundary, withBackupLock } from '../lib/maintenance.js'

// Only a previously paired, authenticated channel may open a transfer. Legacy
// requests without a trigger are always subject to the scheduled window.
const openSchema = sessionSchema.extend({ manual: z.literal(true).optional(), reserved: z.boolean().optional() }).strict()
function supportsManual(version: string) {
  const [major, minor, patch, build = 0] = version.split('-')[0].split('.').map(Number)
  if (major !== 0) return major > 0
  if (minor !== 3) return minor > 3
  return patch > 66 || (patch === 66 && build >= 29)
}
const count = z.number().int().nonnegative()
const snapshotSchema = sessionSchema.extend({ failureCodes: z.literal(true).optional() }).strict()
const planSchema = z.object({ allFiles: count, allBytes: count, neededFiles: count, neededBytes: count, reusedFiles: count, skippedFiles: count }).strict()
const controlSchema = sessionSchema.extend({ action: z.enum(['heartbeat', 'plan', 'prepare', 'prepare-partial', 'commit', 'cancel']),
  completed: z.object({ files: count, bytes: count, offset: count, retries: count }).strict().optional(),
  ready: count.optional(), plan: planSchema.optional(), cause: z.enum(['discard','force','failed','lost']).optional() }).strict()
const batchSchema = sessionSchema.extend({ indexes: z.array(count).min(1).max(128), retry: z.boolean().optional(), offset: count.optional() }).strict()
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
  snapshot: (includeUsers: boolean, diagnostics: boolean) => Parameters<typeof encodeManifest>[0]
  merge: (snapshot: DeltaTransfer, includeUsers: boolean, beforeCommit: () => Promise<void>) => Promise<{ importedTasks: number; importedImages: number; skippedTasks: number }>
}

function conflict() { return Object.assign(new Error('同步会话已过期或阶段不匹配'), { statusCode: 409 }) }

// A lease authorizes one snapshot. Retry can only repeat an exact suffix of
// the immediately preceding batch, at most twice, before the prepare barrier.
function sourceSession(app: FastifyInstance, session: Session, hooks: Hook, grant: Grant, manual: boolean, reserved: boolean, bandwidth: SyncBandwidth) {
  const { includeUsers } = grant.config
  const signal = backupSignal(app)
  patchBackupJobState(app, { includeUsers, sync: details(grant, true, manual, reserved), message: '等待同步接收端就绪' })
  progress(app, { stage: '等待接收端' })
  let phase: Phase = 'locked'
  let outcome: Outcome | undefined
  let resolve!: () => void
  const closed = new Promise<void>(done => { resolve = done })
  let streaming: Promise<void> | undefined
  let images: Parameters<typeof sendMedia>[0] = []
  let last = -1, partial = false
  let batch: AbortController | undefined
  let readFailure: MediaReadError | undefined
  let failure = '', cancelledBy = '发送端管理员已中止发送', uncertain = false
  let previous: number[] = [], retries = 0, sentBytes = 0, sentFiles = 0
  const timeout = setTimeout(() => close('expired'), 90_000).unref()
  function close(result: Outcome) {
    if (outcome) return
    outcome = result
    uncertain = phase === 'prepared' && result === 'expired'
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
  async function stream(reply: ServerHttp2Stream, resume: boolean, diagnostics: boolean) {
    await waitForBackupBoundary(app, receiving)
    signal.throwIfAborted()
    const manifest = hooks.snapshot(includeUsers, diagnostics)
    progress(app, { stage: resume ? '恢复增量同步' : '发送清单' })
    const totalBytes = manifest.taskImages.reduce((sum, item) => sum + item.bytes, 0)
    images = manifest.taskImages
    patchBackupJobState(app, { phase: 'running', message: resume ? '恢复增量同步' : '两端已锁定，正在发送快照', totalFiles: images.length, totalBytes })
    const buffers = encodeManifest(manifest)
    if (resume) {
      // Fresh authorization, lock and snapshot. Hash the exact JSON bytes that
      // a full /snapshot would send, without retransmitting the entire catalog.
      const digest = createHash('sha256').update(buffers[1]).digest('hex')
      phase = 'sent'
      reply.respond({ ':status': 200, 'content-type': controlType, 'cache-control': 'no-store', [marker]: protocol })
      reply.end(JSON.stringify({ digest }))
      return
    }
    reply.respond({ ':status': 200, 'content-type': transferType, 'cache-control': 'no-store', [marker]: protocol })
    await pipeline(bandwidth.pace(buffers, signal), reply, { signal })
    signal.throwIfAborted()
    phase = 'sent'
    progress(app, { stage: '比对清单' }, '等待接收端比对清单')
  }
  async function media(input: z.infer<typeof batchSchema>, reply: ServerHttp2Stream) {
    check(input)
    if (phase === 'streaming') { await streaming?.catch(() => undefined); check(input) }
    const indexes = input.indexes
    const start = input.offset ?? 0
    if (start && (!images[indexes[0]] || start >= images[indexes[0]].bytes)) throw conflict()
    if (readFailure) throw readFailure
    if (input.retry) {
      const offset = previous.length - indexes.length
      if ((phase !== 'sent' && phase !== 'interrupted') || failure || retries >= 2 || offset < 0 || indexes.some((n, i) => n !== previous[i + offset])) throw conflict()
      retries++
      const sync = getBackupJobState(app).sync!
      progress(app, { retries: sync.retries + 1 })
      sentFiles -= indexes.length
      sentBytes -= indexes.reduce((sum, i) => sum + images[i].bytes, 0)
    } else {
      if (phase !== 'sent' || indexes.some((n, i) => n >= images.length || n <= (i ? indexes[i - 1] : last))) throw conflict()
      retries = 0
    }
    previous = indexes
    last = indexes.at(-1)!
    const files = indexes.map(n => images[n])
    const controller = batch = new AbortController()
    const active = AbortSignal.any([signal, controller.signal])
    phase = 'streaming'
    reply.respond({ ':status': 200, 'content-type': transferType, 'cache-control': 'no-store', [marker]: protocol })
    const baseFiles = sentFiles, baseBytes = sentBytes
    sentFiles += indexes.length
    sentBytes += files.reduce((sum, file) => sum + file.bytes, 0)
    progress(app, { stage: '发送媒体', files: baseFiles, bytes: baseBytes + start }, '正在发送增量媒体')
    const media = sendMedia(files, app.config.mediaDir, active, p => {
      progress(app, { files: baseFiles + p.processedFiles, bytes: baseBytes + p.processedBytes })
    }, indexes, start)
    streaming = pipeline(bandwidth.pace(media, active), reply, { signal: active })
    try {
      await streaming
      if (!outcome) phase = 'sent'
    } catch (error) {
      // Cancelling the in-flight body may race prepare-partial. No ordinary
      // commit is allowed after a truncated stream, even with a valid lease.
      if (!active.aborted && error instanceof MediaReadError) { readFailure = error; failure = error.message }
      if (!active.aborted && !failure) cancelledBy = reason(error, '媒体发送流被中断')
      if (!outcome) phase = 'interrupted'
    } finally { batch = undefined }
  }
  return {
    media,
    interrupt(revoked = false) {
      if (outcome) return
      if (phase === 'prepared') {
        if (!revoked) close('expired')
        return
      }
      if (revoked) cancelledBy = '发送端管理员已撤销授权并中止发送'
      else failure ||= '同步连接断开，发送未完成'
      close('cancelled')
    },
    async wait() {
      await closed
      await streaming?.catch(() => undefined)
      signal.removeEventListener('abort', stopped)
      const committed = outcome === 'committed', cooldown = manual && (committed || uncertain)
      if (cooldown) try { recordCooldown(app, grant.receiver) } catch { app.log.warn('发送端冷却记录写入失败') }
      progress(app, { committed, confirmed: uncertain ? false : undefined, cooldown, ...(committed ? { confirmed: true } : {}) })
      if (committed) finishStatus(app, 'completed', partial ? '接收端已增量保存并停止' : '跨实例同步完成，接收端已确认')
      else if (failure || outcome === 'expired') finishStatus(app, 'failed', failure || '同步连接超时，未收到提交确认，请核对接收端记录')
      else finishStatus(app, 'cancelled', cancelledBy)
    },
    async snapshot(input: z.infer<typeof snapshotSchema>, reply: ServerHttp2Stream, resume: boolean) {
      check(input)
      if (phase !== 'locked') throw conflict()
      phase = 'streaming'
      streaming = stream(reply, resume, input.failureCodes === true)
      try { await streaming } catch (error) {
        if (!signal.aborted) failure = reason(error, '发送同步清单失败')
        close('cancelled')
        if (!reply.headersSent) throw conflict()
      }
    },
    async control(input: z.infer<typeof controlSchema>) {
      check(input)
      timeout.refresh()
      if (input.ready !== undefined) patchBackupJobState(app, { readyTasks: input.ready })
      if (input.action === 'heartbeat') return
      if (input.action === 'plan') {
        if (phase === 'streaming' && last < 0) { await streaming; check(input) }
        const plan = input.plan
        if (!plan || phase !== 'sent' || last >= 0 || plan.allFiles !== images.length || plan.allBytes !== images.reduce((sum, i) => sum + i.bytes, 0)
          || plan.neededBytes > plan.allBytes || plan.neededFiles + plan.reusedFiles + plan.skippedFiles !== plan.allFiles) throw conflict()
        const base = input.completed
        if (base) {
          // Display counters only. They never authorize a file, skip a hash,
          // change the snapshot's scope or advance the prepare barrier.
          if (base.files > plan.neededFiles || base.bytes + base.offset > plan.neededBytes || (base.files === plan.neededFiles && base.offset)) throw conflict()
          sentFiles = base.files
          sentBytes = base.bytes
        }
        progress(app, { plan, stage: '等待媒体请求', files: sentFiles, bytes: sentBytes + (base?.offset ?? 0), retries: base?.retries ?? 0 })
        return
      }
      if (input.action === 'cancel') {
        if (input.cause === 'failed' || input.cause === 'lost') failure ||= input.cause === 'lost' ? '接收端报告心跳失联' : phase === 'interrupted' ? cancelledBy : '接收端处理失败，请核对接收端记录'
        else cancelledBy = input.cause === 'discard' ? '接收端已丢弃本次下载' : input.cause === 'force' ? '接收端管理员已中止同步' : '接收端取消了本次传输'
        return close('cancelled')
      }
      if ((input.action === 'prepare-partial' || input.action === 'prepare') && batch) {
        if (input.action === 'prepare-partial') batch.abort()
        await streaming?.catch(() => undefined)
        check(input)
      }
      if ((input.action === 'prepare' && phase === 'sent') || (input.action === 'prepare-partial' && (phase === 'interrupted' || phase === 'sent'))) {
        sealBackup(app)
        partial = input.action === 'prepare-partial'
        phase = 'prepared'
        progress(app, { stage: '等待提交确认' }, '接收端正在提交，等待最终确认')
        return
      }
      if (input.action === 'commit' && phase === 'prepared') return close('committed')
      throw conflict()
    },
  }
}

type Channel = Awaited<ReturnType<typeof connectChannel>>
async function pull(app: FastifyInstance, hooks: Hook, grant: Grant, session: Session, channel: Channel, manual: boolean, reserved: boolean) {
  const input = grant.config
  const { syncId } = session
  const lost = new AbortController()
  const local = backupSignal(app)
  const save = incrementalSaveSignal(app)
  const signal = AbortSignal.any([local, lost.signal])
  let committed = false, cancelled = false, checking = false, missed = 0, ready = 0
  const enhanced = Boolean(channel.policy)
  const first = channel
  const canResume = enhanced && channel.resume
  const snapshotRequest = () => first.failureCodes ? { ...session, failureCodes: true } : session
  let admitted = true, preparing = false, retries = 0, reconnects = 0, verified = 0, digest = ''
  let verifiedBytes = 0, receivedBytes = 0, checkpoint = 0
  let plan: WirePlan | undefined
  let heartbeat: NodeJS.Timeout | undefined
  const call = (name: string, data: object, timeout = 15_000, final = false) => channel.call(name, data,
    final ? AbortSignal.timeout(timeout) : name === 'media' ? AbortSignal.any([signal, save]) : signal, timeout)
  const fetchSnapshot = async () => {
    let hash = ''
    const value = await readManifest(await call('snapshot', snapshotRequest(), 285_000), signal, h => { hash = h })
    if (digest && hash !== digest) throw invalid('重连后来源清单已变化，已停止同步，请重新发起')
    digest = hash
    return value
  }
  const sendPlan = (value: WirePlan) => call('control', { ...session, action: 'plan', plan: value, ready,
    ...(canResume && retries ? { completed: { files: verified, bytes: verifiedBytes, offset: receivedBytes - verifiedBytes, retries } } : {}) })
  async function reopen(active: AbortSignal) {
    // A proxy may outlive its downstream socket. The old source lease has a
    // 90 s heartbeat TTL. Wait only during recovery, never evict another job.
    const deadline = performance.now() + 105_000
    for (let polls = 0; ; polls++) {
      active.throwIfAborted()
      try { return await connectChannel(app, input, grant, active, 'resume') }
      catch (error) {
        if (!(error instanceof AdmissionBusy)) throw error
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw invalid('等待来源释放上次连接超时，请核对来源端同步和维护状态')
        progress(app, { stage: '等待来源释放连接' }, '连接中断，等待来源端释放旧连接或结束维护，已校验文件将保留')
        await delay(Math.min(remaining, 1000 * Math.min(8, 2 ** polls)), undefined, { signal: active })
      }
    }
  }
  // A dead tunnel cannot serve a suffix retry. Authenticate both hops again,
  // acquire a fresh lease, then pin every index to the original snapshot. Never
  // retry a denial, a disk/hash error, or anything past the prepare barrier.
  async function reconnect(cause: unknown, ordinal?: number) {
    const active = AbortSignal.any([signal, save])
    active.throwIfAborted()
    if (!enhanced || preparing || !(transportLost(cause) || cause instanceof MediaTruncated || cause instanceof ChannelUnavailable)) throw cause
    const backoffs = [750, 2000, 5000]
    while (reconnects < backoffs.length) {
      active.throwIfAborted()
      const backoff = backoffs[reconnects++]
      admitted = false
      channel.close()
      progress(app, { stage: '重新连接', retries: ++retries }, plan ? '连接中断，保留进度并重新连接' : '正在重新连接')
      await delay(backoff, undefined, { signal: active })
      try {
        channel = await reopen(active)
        acceptPolicy(app, grant, channel.policy)
        if (!channel.policy || channel.sourceVersion !== first.sourceVersion || channel.resume !== first.resume || channel.failureCodes !== first.failureCodes) throw invalid('重连后来源版本或同步能力已变化')
        if (!manual && !channel.policy.automatic) throw new AutoBlocked()
        session = { syncId, lease: randomUUID() }
        await channel.call('session', { ...session, ...(manual ? { manual: true } : {}), ...(reserved ? { reserved: true } : {}) }, active)
        admitted = true
        missed = 0
        let fresh: unknown
        if (digest && canResume) {
          progress(app, { stage: '恢复增量同步' }, '恢复增量同步')
          const result = await (await channel.call('resume', snapshotRequest(), active, 285_000)).json()
          if (result?.digest !== digest) throw invalid('重连后来源清单已变化，已停止同步，请重新发起')
        } else {
          progress(app, { stage: '重新核对清单' }, '已重新连接，正在核对来源清单')
          fresh = await fetchSnapshot()
        }
        if (plan) await sendPlan(plan)
        progress(app, { stage: plan ? '接收媒体' : '比对清单' }, plan ? '正在接收并校验来源媒体' : '正在比对清单与本机媒体')
        return fresh
      } catch (error) {
        if (!(transportLost(error) || error instanceof MediaTruncated || error instanceof ChannelUnavailable)) throw error
      }
    }
    throw invalid(`同步连接中断，连续重连 ${reconnects} 次仍无校验进展${ordinal ? ` · 清单第 ${ordinal} 项` : ''}`)
  }
  try {
    patchBackupJobState(app, { sync: details(grant, false, manual, reserved), includeUsers: input.includeUsers, message: '已暂停接单和派发，等待在途操作结束' })
    progress(app, { stage: '等待在途操作' })
    heartbeat = setInterval(async () => {
      if (!admitted || checking || committed || signal.aborted) return
      const peer = channel
      checking = true
      try {
        await call('control', { ...session, action: 'heartbeat', ...(enhanced ? { ready } : {}) }, enhanced ? 12_000 : 6000)
        if (peer === channel) missed = 0
      } catch (error) {
        if (peer === channel && admitted && !committed && !signal.aborted && ++missed >= 3) {
          if (enhanced && !preparing && transportLost(error)) { missed = 0; peer.close() }
          else lost.abort()
        }
      }
      finally { checking = false }
    }, 4000).unref()
    await waitForBackupBoundary(app, receiving, signal)
    progress(app, { stage: '接收清单' }, '两端已锁定，等待来源快照')
    const manifest = await fetchSnapshot().catch(error => reconnect(error))
    progress(app, { stage: '比对清单' }, '正在比对清单与本机媒体')
    const snapshot: DeltaTransfer = {
      manifest, save, ready: new Set(), canRetry: enhanced, canResume,
      notify: readyTasks => { ready = readyTasks; patchBackupJobState(app, { readyTasks }) },
      announce: async value => {
        plan = value
        progress(app, { plan, stage: '接收媒体' }, '正在接收并校验来源媒体')
        if (enhanced) await sendPlan(plan).catch(error => reconnect(error))
      },
      wire: (files, bytes, retry) => {
        receivedBytes = bytes
        // Old peers can re-send a prefix; only count resumable forward progress.
        if (files > verified || (canResume && bytes - checkpoint >= 256 * 1024)) {
          checkpoint = bytes; reconnects = 0
        }
        if (files > verified) { verified = files; verifiedBytes = bytes }
        if (retry) retries++
        progress(app, { files, bytes, retries })
      },
      renew: async ordinal => { await reconnect(new MediaTruncated('同批媒体多次截断'), ordinal) },
      requestMedia: async (indexes, retry, offset) => {
        for (;;) {
          try { return await call('media', { ...session, indexes, ...(retry ? { retry } : {}), ...(offset ? { offset } : {}) }, 45_000) }
          catch (error) {
            await reconnect(error, indexes[0] + 1)
            retry = false // new lease: this is its first batch, not an old suffix
          }
        }
      },
    }
    const result = await hooks.merge(snapshot, input.includeUsers, async () => {
      signal.throwIfAborted()
      if (channel.disconnected() && !save.aborted) await reconnect(new MediaTruncated('提交前连接中断'))
      preparing = true
      sealBackup(app)
      progress(app, { stage: '合并入库' })
      await call('control', { ...session, action: save.aborted ? 'prepare-partial' : 'prepare', ...(enhanced ? { ready } : {}) })
      signal.throwIfAborted()
    })
    committed = true
    if (manual) try { recordCooldown(app, grant.source) } catch { app.log.warn('接收端冷却记录写入失败') }
    const confirmed = await call('control', { ...session, action: 'commit' }, 12_000, true).then(() => true, () => false)
    progress(app, { stage: '提交确认', committed, confirmed, cooldown: manual })
    finishStatus(app, 'completed', confirmed ? save.aborted ? '已增量保存并停止' : '跨实例同步已完成' : '本机已合并，来源确认未收到，请核对双方记录', grant)
    return { ...result, confirmed, syncId, partial: save.aborted, discarded: false }
  } catch (error) {
    if (local.reason instanceof DiscardSync) {
      if (error instanceof DiscardCleanupError) {
        finishStatus(app, 'failed', reason(error), grant)
        throw Object.assign(error, { statusCode: 500 })
      }
      clearInterval(heartbeat)
      const confirmed = await call('control', { ...session, action: 'cancel', ...(enhanced ? { cause: 'discard' } : {}) }, 4000, true).then(() => true, () => false)
      cancelled = true
      finishStatus(app, 'cancelled', confirmed ? '已丢弃本次下载' : '本次下载已丢弃，未收到发送端取消回执', grant)
      return { ok: true, discarded: true, confirmed, syncId, partial: false, importedTasks: 0, importedImages: 0, skippedTasks: 0 }
    }
    const message = local.aborted ? '跨实例同步已停止（接收端管理员中止）' : lost.signal.aborted ? '连续三次心跳失败，与来源失联，已取消同步' : reason(error)
    finishStatus(app, local.aborted ? 'cancelled' : 'failed', message, grant)
    throw Object.assign(new Error(message), { statusCode: local.aborted ? 409 : 400 })
  } finally {
    clearInterval(heartbeat)
    const cause = local.aborted ? 'force' : lost.signal.aborted ? 'lost' : 'failed'
    if (admitted && !committed && !cancelled) await call('control', { ...session, action: 'cancel', ...(enhanced ? { cause } : {}) }, 4000, true).catch(() => undefined)
    if (channel !== first) channel.close()
  }
}

export function registerInstanceSync(app: FastifyInstance, syncGateway: SyncGateway, hooks: Hook) {
  retireOldCredentials(app)
  const pairing = createPairing(app)
  const bandwidth = new SyncBandwidth(app.db)
  let connecting = false
  const available = () => !connecting && !hooks.busy() && !pairingInProgress(app) && !storageLock.active && !getBackupJobState(app).active
  function hasTasks() {
    const { runningCount, pendingCount } = app.taskWorker.getSnapshot()
    return Boolean(runningCount || pendingCount || receiving.size || storageLock.recoveries || app.db.sqlite.prepare(
      "SELECT 1 FROM tasks WHERE status IN ('queued','submitted','processing','downloading') LIMIT 1").get())
  }
  let sending: { grantId: string; interrupt: () => void } | undefined
  // A deliberate source stop must survive the old channel disappearing before
  // its 410 can arrive. Only the stopped ID is barred, not a new manual sync.
  const stopped = new Set<string>()
  registerChannel(syncGateway, pairing, hooks.requireLan, available, (grant, socket) => {
    // Exactly one transfer per authenticated channel. A lease from a different
    // connection is never sufficient to obtain a snapshot or any media.
    let active: ReturnType<typeof sourceSession> | undefined, done: Promise<void> | undefined
    socket.once('close', () => active?.interrupt())
    return async (path, data, stream) => {
      if (path === '/session') {
        if (done || !available()) throw conflict()
        const { manual = false, reserved = false, ...session } = openSchema.parse(data)
        if (stopped.has(session.syncId)) throw Object.assign(new Error('发送端已停止'), { statusCode: 410 })
        // Check and lock synchronously. Locking first would freeze the queue
        // that the receiver needs to drain before it can start syncing.
        pairing.use(grant, hasTasks, manual)
        done = withBackupLock(app, 'instance_sync_send', async () => {
          active = sourceSession(app, session, hooks, grant, manual, reserved, bandwidth)
          const current = active
          sending = { grantId: grant.id, interrupt: () => current.interrupt(true) }
          try { await active.wait() } finally {
            active = undefined; sending = undefined
          }
        }, hooks.busy(), session.syncId).catch(() => { app.log.warn('发送端同步会话异常终止') })
        return
      }
      if (!active) {
        if (done && getBackupJobState(app).phase === 'cancelled') throw Object.assign(new Error('发送端已停止'), { statusCode: 410 })
        throw conflict()
      }
      if (path === '/snapshot' || path === '/resume') return active.snapshot(snapshotSchema.parse(data), stream, path === '/resume')
      if (path === '/media') return active.media(batchSchema.parse(data), stream)
      if (path !== '/control') throw conflict()
      const input = controlSchema.parse(data)
      await active.control(input)
      if (input.action === 'commit' || input.action === 'cancel') await done
    }
  })
  async function start(input: Grant, begin: () => void, check: (() => void) | undefined, manual: boolean, reserved = false) {
    if (!available()) throw conflict()
    connecting = true
    const session = { syncId: randomUUID(), lease: randomUUID() }
    const startedAt = new Date().toISOString()
    let admitted = false
    let channel: Channel | undefined
    try {
      // Do not pause local generation while probing a busy source. A closed
      // channel releases any remote lease if local admission loses a race.
      const signal = AbortSignal.timeout(82_000)
      const peer = await connectChannel(app, input.config, input, signal)
      channel = peer
      channelResult(app, input, false)
      rememberVersion(app, input, peer.sourceVersion)
      acceptPolicy(app, input, peer.policy)
      if (!manual && peer.policy?.automatic === false) throw new AutoBlocked()
      check?.()
      // Older sources reject extra fields as an authentication failure. Use
      // the version from the verified hello, never the cached display value.
      await peer.call('session', { ...session, ...(manual && supportsManual(peer.sourceVersion) ? { manual: true } : {}),
        ...(peer.policy && reserved ? { reserved: true } : {}) }, signal)
      resolveSyncIssue(app, input.config.slot)
      return await withBackupLock(app, 'instance_sync_receive', async () => {
        begin()
        admitted = true
        return await pull(app, hooks, input, session, peer, manual, reserved)
      }, hooks.busy(), session.syncId)
    } catch (error) {
      if (!admitted && !(error instanceof SourceBusy || error instanceof WindowClosed || error instanceof AutoBlocked || error instanceof SyncCooldown)) {
        finishStatus(app, 'failed', reason(error), input, { startedAt, syncId: session.syncId, sync: details(input, false, manual, reserved) })
      }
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
  let nextPolicyRead = Date.now() + 15_000, cursor = 0
  const timer = setInterval(async () => {
    if (running || connecting || hooks.busy()) return
    running = true
    try {
      await runDueSlot(app, start)
      if (Date.now() < nextPolicyRead || !available()) return
      nextPolicyRead = Date.now() + 30_000
      const candidates = policyCandidates(app)
      if (!candidates.length) return
      const grant = candidates[cursor++ % candidates.length]
      // Poll even disabled plans so an administrator learns of a later change.
      // This read must never start a lease, re-enable scheduling or mark an outage.
      try {
        const peer = await connectChannel(app, grant.config, grant, AbortSignal.timeout(12_000), true)
        peer.close()
        if (available()) acceptPolicy(app, grant, peer.policy)
      } catch { /* offline or old source: re-check on the next real attempt */ }
    }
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
  app.post('/api/admin/instance-sync/inbox/delete', { bodyLimit: 4096 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(50), readOnly: z.boolean() }).strict().safeParse(request.body)
    if (!parsed.success || (!parsed.data.readOnly && parsed.data.ids.length !== 1)) throw invalid('站内信参数无效')
    deleteSyncMessages(app, parsed.data.ids, parsed.data.readOnly)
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
    const { pending, grants, fingerprint } = pairing.list()
    return reply.header('Cache-Control', 'no-store').send({ sourceEnabled: app.config.allowSyncSource, uploadMiB: bandwidth.uploadMiB, ...syncPaths(app.config), fingerprint,
      pending: pending && { ...pending, scheduleUtc: utcSchedule(pending.schedule) },
      grants: grants.map(g => ({ ...g, scheduleUtc: utcSchedule(g.schedule) })) })
  })
  app.post('/api/admin/instance-sync/upload-limit', { bodyLimit: 128 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!app.config.allowSyncSource) throw new SourceSyncDisabled()
    const input = uploadSchema.safeParse(request.body)
    if (!input.success) throw invalid('请输入 0.001 至 1024 MiB/s，或填 0 不限速')
    bandwidth.set(input.data.uploadMiB)
    appendManagementOperationLog(app, { operation: 'instance_sync_send', status: 'completed', createdAt: new Date().toISOString(),
      title: '已更新同步总上传限速', detail: bandwidth.uploadMiB ? `${bandwidth.uploadMiB} MiB/s` : '不限速' })
    return reply.header('Cache-Control', 'no-store').send({ uploadMiB: bandwidth.uploadMiB })
  })
  app.post('/api/admin/instance-sync/policy', { bodyLimit: 1024 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!app.config.allowSyncSource) throw new SourceSyncDisabled()
    const input = z.object({ id: z.string().uuid(), revision: count, schedule: adminSchedule, automatic: z.boolean() }).strict().parse(request.body)
    const grant = pairing.changePolicy(input.id, input.revision, input.schedule, input.automatic)
    if (grant) {
      const { start, end } = utcSchedule(input.schedule).window
      appendManagementOperationLog(app, { operation: 'instance_sync_send', status: 'completed', createdAt: new Date().toISOString(),
        title: '已修改接收端同步策略', detail: `对方接收槽位 ${grant.config.slot} · ${maskedFingerprint(grant.receiver)} · ${start}–${end} UTC · ${input.automatic ? '允许自动同步' : '仅手动同步'}` })
    }
    return reply.header('Cache-Control', 'no-store').send({ ok: true })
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
    const input = z.object({ schedule: adminSchedule, includeUsers: z.boolean().default(false) }).strict().safeParse(request.body)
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
  app.post('/api/admin/instance-sync/refresh-policy', { bodyLimit: 8192 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!available()) throw conflict()
    // Match the stored pairing and plan, never probe a draft address. A policy
    // read does not acquire a remote lease, sync files or start a cooldown.
    const grant = manualInput(app, request.body)
    connecting = true
    try {
      const peer = await connectChannel(app, grant.config, grant, AbortSignal.timeout(12_000), true)
      peer.close()
      if (!peer.policy) throw invalid('发送端不支持刷新时段，请升级发送端')
      if (hooks.busy() || storageLock.active || getBackupJobState(app).active) throw conflict()
      acceptPolicy(app, grant, peer.policy)
      return reply.header('Cache-Control', 'no-store').send(slotList(app))
    } finally { connecting = false }
  })
  app.post('/api/admin/instance-sync/slots', { bodyLimit: 32768 }, async (request, reply) => {
    await requireAdmin(app, request, reply)
    hooks.requireLan(request, reply)
    if (!available()) throw conflict()
    return reply.header('Cache-Control', 'no-store').send(await updateSlot(app, request.body, async (config, code) => {
      const channel = await connectChannel(app, config, code, AbortSignal.timeout(82_000))
      channel.close()
      return { ...channel.grant, sourcePolicy: channel.policy, sourceVersion: channel.sourceVersion, channelUnavailable: channel.channelUnavailable }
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
    if (sending) {
      stopped.add(syncId)
      setTimeout(() => stopped.delete(syncId), 15 * 60_000).unref()
    }
    return reply.code(202).send({ stopping: true })
  })
}
