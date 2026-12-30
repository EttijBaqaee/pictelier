import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { decryptText, encryptText } from './crypto.js'
import { sourceHomeUrl } from './instanceTransfer.js'
import { appendManagementOperationLog, getBackupJobState, storageLock } from './maintenance.js'
import { allowedAt, AutoBlocked, busyDeadline, nextOpening, nextSchedule, policySchema, SourceBusy, utcSchedule, WindowClosed, type SyncPolicy } from './syncSchedule.js'
import { channelIssue, notifySyncIssue, policyNotice, resolveSyncIssue } from './syncInbox.js'
import { codeSchema, cooldownUntil, identity, invalid, maskedFingerprint, readGrant, receiverConfig, rejected, sameConfig, sameReceiver, slotConfig, SyncCooldown, type ReceiverConfig, type Context, type Grant } from './syncPairing.js'

const key = 'instance_sync_slots'
// The original slot config is part of the signed v2 grant. Keep it intact even
// when a .28 peer reconnects; only scheduling and the local admin UI use plan.
const localPlan = receiverConfig.pick({ enabled: true, interval: true }).strict()
  .refine(plan => plan.enabled === Boolean(plan.interval))
const reservationSchema = z.object({ id: z.string().uuid(), at: z.number(), busyUntil: z.number().optional() })
const stored = slotConfig.extend({ version: z.literal(2).optional(), credential: z.string().optional(),
  sourceVersion: z.string().optional(), channelUnavailable: z.boolean().optional(),
  plan: localPlan.optional(), policy: policySchema.optional(),
  latest: z.object({ id: z.string(), at: z.number(), trigger: z.string(), message: z.string(), status: z.string() }).optional(),
  reservation: reservationSchema.optional(),
  manualWait: reservationSchema.extend({ busyUntil: z.number(), manual: z.literal(true) }).optional(),
  fingerprint: z.string().optional(), paused: z.boolean().optional(), nextAt: z.number().nullable(), lastAt: z.number().nullable(),
  result: z.enum(['running', 'completed', 'partial', 'failed', 'unconfirmed', 'discarded', 'skipped']).nullable() }).strip()
const saveSlot = receiverConfig.extend({ code: codeSchema })
const savePlan = receiverConfig.extend({ planRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const clearSlot = z.object({ slot: slotConfig.shape.slot, clear: z.literal(true) }).strict()
type Slot = z.infer<typeof stored>
function effective(slot: Slot): ReceiverConfig {
  const { enabled, interval } = slot.plan ?? slot
  return { slot: slot.slot, address: slot.address, enabled, interval }
}
function revision(slot: Slot, grant: Grant) {
  // A stale tab cannot silently edit a replacement grant, even at the same URL.
  return createHash('sha256').update(JSON.stringify([grant.id, effective(slot), !!slot.channelUnavailable, slot.policy?.revision])).digest('hex')
}
type Pair = (config: ReceiverConfig, code: string) => Promise<Grant & { sourceVersion?: string; channelUnavailable?: boolean; sourcePolicy?: SyncPolicy }>
const updating = new WeakSet<Context['db']>()
export const pairingInProgress = (app: Context) => updating.has(app.db)

function read(app: Context) {
  return z.array(stored).max(3).parse(app.db.getAppSetting(key) ?? [])
}
// A v1 credential decrypts to an admin password. Discard it without opening it.
export function retireOldCredentials(app: Context) {
  const slots = read(app)
  let changed = false
  for (const slot of slots) {
    if (slot.version !== 2 && (slot.credential || slot.nextAt !== null)) {
      delete slot.credential
      slot.nextAt = null
      changed = true
    } else if (slot.version === 2 && !slot.paused && slot.credential && !grantFor(app, slot)) {
      invalidate(app, slot)
      changed = true
    }
  }
  if (changed) app.db.setAppSetting(key, slots)
}
function grantFor(app: Context, slot: Slot) {
  if (slot.version !== 2 || !slot.credential || slot.paused) return null
  try {
    const grant = readGrant(JSON.parse(decryptText(slot.credential, app.config.appSecret)))
    if (grant && sameConfig(grant.config, slot) && grant.source === slot.fingerprint && identity(app).fingerprint === grant.receiver) return grant
  } catch { /* Never substitute a new identity or a legacy credential. */ }
  return null
}
export function slotList(app: Context, now = Date.now()) {
  return read(app).map(slot => {
    const { credential: _, version: _v, fingerprint, reservation, manualWait, plan: _p, policy, ...visible } = slot
    const grant = grantFor(app, slot)
    const until = grant ? cooldownUntil(app, grant.source, now) : undefined
    const opening = (at: number) => nextOpening(policy?.schedule ?? grant!.schedule, Math.max(at, until ?? at))
    const waiting = manualWait ?? reservation
    let visibleOrder = waiting
    if (grant && waiting && until && waiting.at < until) {
      const retry = manualWait ? until : opening(until)
      visibleOrder = { ...waiting, at: Math.min(retry, waiting.busyUntil ?? Infinity) }
    }
    return { ...visible, ...effective(slot), fingerprint: fingerprint ? maskedFingerprint(fingerprint) : undefined,
      cooldownUntil: until, reservation: grant ? visibleOrder : undefined, planRevision: grant ? revision(slot, grant) : undefined,
      paired: Boolean(grant), schedule: grant && (policy?.schedule ?? grant.schedule), automatic: policy?.automatic ?? true,
      scheduleUtc: grant && utcSchedule(policy?.schedule ?? grant.schedule),
      nextAt: grant && slot.nextAt !== null ? opening(slot.nextAt) : null }
  })
}
export async function updateSlot(app: Context, body: unknown, pair: Pair, now = () => Date.now()) {
  if (pairingInProgress(app)) throw invalid('正在配对，请稍后再试')
  const parsed = z.union([saveSlot, savePlan, clearSlot]).safeParse(body)
  if (!parsed.success && body && typeof body === 'object' && 'planRevision' in body) throw invalid('请选择有效同步间隔，最短 15 分钟')
  if (!parsed.success) throw invalid('请填写来源地址和 16 位配对码')
  const input = parsed.data
  const slots = read(app)
  let paired: { grant: Grant; failed: boolean } | undefined
  let other = slots.filter(s => s.slot !== input.slot)
  if (!('clear' in input)) {
    if (input.enabled !== Boolean(input.interval)) throw invalid('请选择有效同步间隔，最短 15 分钟')
    const url = sourceHomeUrl(input.address).href
    if (input.enabled && other.some(s => effective(s).enabled && grantFor(app, s) && sourceHomeUrl(s.address).href === url)) throw invalid('该来源已在其他槽位启用定时同步')
    if ('planRevision' in input) {
      const slot = slots.find(s => s.slot === input.slot)
      if (!slot) throw invalid('请先完成配对')
      const grant = grantFor(app, slot)
      if (!grant) throw invalid(rejected)
      if (input.enabled && slot.policy?.automatic === false) throw new AutoBlocked()
      if (slot.address !== input.address || input.planRevision !== revision(slot, grant)) throw invalid('槽位或计划已变更，请刷新后重试')
      if (!sameReceiver(effective(slot), input)) {
        slot.plan = { enabled: input.enabled, interval: input.interval }
        slot.nextAt = nextSchedule(input.interval, now())
        if (input.enabled) delete slot.channelUnavailable
        delete slot.reservation
        app.db.setAppSetting(key, slots)
      }
      return slotList(app, now())
    }
    const { code, ...config } = input
    updating.add(app.db)
    try {
      const { sourceVersion, channelUnavailable, sourcePolicy, ...grant } = await pair(config, code)
      if (!sameReceiver(grant.config, config) || !grant.scopeBySource || grant.receiver !== identity(app).fingerprint) throw invalid(rejected)
      const credential = encryptText(JSON.stringify(grant), app.config.appSecret)
      // Reservations in other slots may have been cancelled while pairing.
      other = read(app).filter(s => s.slot !== input.slot)
      const slot: Slot = { ...grant.config, version: 2, sourceVersion, credential, fingerprint: grant.source, paused: false, policy: sourcePolicy,
        nextAt: nextSchedule(config.interval, now()), lastAt: null, result: null }
      if (channelUnavailable) disableSchedule(slot)
      other.push(slot)
      paired = { grant, failed: !!channelUnavailable }
    } finally { updating.delete(app.db) }
  }
  app.db.setAppSetting(key, other.sort((a, b) => a.slot - b.slot))
  if (paired) channelIssue(app, paired.grant, 'channel-receiver', paired.failed)
  resolveSyncIssue(app, input.slot)
  return slotList(app, now())
}
// Never edit the signed grant. Clearing all queued attempts prevents the
// scheduler from restoring a failed reservation after we switch off the plan.
function disableSchedule(slot: Slot) {
  slot.plan = { enabled: false }
  slot.channelUnavailable = true
  slot.nextAt = null
  delete slot.reservation
  delete slot.manualWait
}
export function channelResult(app: Context, grant: Grant, failed: boolean) {
  const slots = read(app), slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id) return
  if (failed) {
    disableSchedule(slot)
    slot.lastAt = Date.now()
    slot.result = 'failed'
    app.db.setAppSetting(key, slots)
  } else if (slot.channelUnavailable) {
    delete slot.channelUnavailable
    app.db.setAppSetting(key, slots)
  }
  channelIssue(app, grant, 'channel-receiver', failed)
}
export function rememberVersion(app: Context, grant: Grant, version: string) {
  const slots = read(app), slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || slot.sourceVersion === version || grantFor(app, slot)?.id !== grant.id) return
  slot.sourceVersion = version
  app.db.setAppSetting(key, slots)
}
export function rememberResult(app: Context, grant: Grant, latest: NonNullable<Slot['latest']>) {
  const slots = read(app), slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id) return
  slot.latest = latest
  app.db.setAppSetting(key, slots)
}

export function policyCandidates(app: Context) {
  return read(app).flatMap(slot => {
    const grant = grantFor(app, slot)
    return grant && !slot.channelUnavailable ? [grant] : []
  })
}

export function acceptPolicy(app: FastifyInstance, grant: Grant, policy?: SyncPolicy, now = Date.now()) {
  if (!policy) return
  const slots = read(app), slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id || (slot.policy?.revision ?? -1) >= policy.revision) return
  const previous = slot.policy
  slot.policy = policy
  // If disable + enable both happened offline, don't resurrect an old plan.
  if (!policy.automatic || policy.disabledRevision > (previous?.disabledRevision ?? 0)) {
    slot.plan = { enabled: false }
    slot.nextAt = null
    delete slot.reservation
  } else if (slot.reservation) {
    const at = nextOpening(policy.schedule, now)
    if (slot.reservation.busyUntil && slot.reservation.busyUntil <= at) skip(slot, now)
    else slot.reservation.at = at
  }
  app.db.setAppSetting(key, slots)
  if (policy.revision > 0) {
    policyNotice(app, slot.slot)
    const { start, end } = utcSchedule(policy.schedule).window
    appendManagementOperationLog(app, { operation: 'instance_sync_receive', status: 'completed', createdAt: new Date(now).toISOString(),
      title: '来源端已修改同步策略', detail: `本机接收槽位 ${slot.slot} · ${maskedFingerprint(grant.source)} · ${start}–${end} UTC · ${policy.automatic ? '允许自动同步' : '仅手动同步'}` })
  }
}
export function manualInput(app: Context, body: unknown) {
  if (pairingInProgress(app)) throw invalid('正在配对，请稍后再试')
  const parsed = receiverConfig.safeParse(body)
  if (!parsed.success) throw invalid('同步槽位参数无效')
  const slot = read(app).find(s => s.slot === parsed.data.slot)
  if (!slot) throw invalid('请先完成配对')
  if (!sameReceiver(effective(slot), parsed.data)) throw invalid('槽位或计划已变更，请刷新后重试')
  const grant = grantFor(app, slot)
  if (!grant) throw invalid(rejected)
  return grant
}
function invalidate(app: Context, slot: Slot) {
  slot.paused = true
  slot.nextAt = null
  delete slot.reservation
  delete slot.manualWait
  notifySyncIssue(app, slot.slot, 'grant')
}
export function pauseSlot(app: Context, grant: Grant) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot && s.fingerprint === grant.source && sameConfig(grant.config, s))
  if (slot) {
    try {
      const saved: { id?: string } | null = slot.credential ? JSON.parse(decryptText(slot.credential, app.config.appSecret)) : null
      if (saved?.id !== grant.id) return
    } catch { return }
    invalidate(app, slot)
    app.db.setAppSetting(key, slots)
  }
}

// Fold all work due by the next opening into one cancellable request. Advancing
// a covered occurrence now prevents cancellation from immediately recreating it.
function reserve(slot: Slot, at: number) {
  slot.reservation = { id: slot.reservation?.id ?? randomUUID(), at }
  const plan = effective(slot)
  if (plan.enabled && slot.nextAt !== null && slot.nextAt <= at) {
    slot.nextAt = nextSchedule(plan.interval, at)
  }
  return slot.reservation
}

export function manualWait(app: Context, grant: Grant, now = Date.now()) {
  const slot = read(app).find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id) throw invalid(rejected)
  const until = cooldownUntil(app, grant.source, now)
  if (until) throw new SyncCooldown(until - now)
  return slot.manualWait
}

export function cancelReservation(app: Context, id: string) {
  const slots = read(app)
  const slot = slots.find(s => s.reservation?.id === id || s.manualWait?.id === id)
  if (!slot) throw Object.assign(new Error('预约已撤销或已开始执行'), { statusCode: 409 })
  if (slot.manualWait?.id === id) delete slot.manualWait
  else delete slot.reservation
  app.db.setAppSetting(key, slots)
}

function skip(slot: Slot, now: number, manual = false) {
  if (manual) delete slot.manualWait
  else delete slot.reservation
  slot.lastAt = now
  slot.result = 'skipped'
}

// A busy retry is the same occurrence, not a new timer. Keep both its id and
// its original cutoff. A manual retry is independent of the automatic clock.
export function waitForIdle(app: Context, grant: Grant, now = Date.now(), orderId?: string, manual = true) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id || (manual ? slot.manualWait : slot.reservation)?.id !== orderId) return
  if (manual) {
    const busyUntil = slot.manualWait?.busyUntil ?? now + 30 * 60_000
    if (busyUntil <= now) skip(slot, now, true)
    else slot.manualWait = { manual: true, id: orderId ?? randomUUID(), at: Math.min(now + 20_000, busyUntil), busyUntil }
    app.db.setAppSetting(key, slots)
    return slot.manualWait
  }
  if (slot.nextAt !== null && slot.nextAt <= now && !slot.reservation?.busyUntil) {
    // A late poll must not extend the cycle; skip old periods in one step.
    const period = nextSchedule(effective(slot).interval, 0)
    slot.nextAt = period ? slot.nextAt + (Math.floor((now - slot.nextAt) / period) + 1) * period : null
  }
  const busyUntil = slot.reservation?.busyUntil ?? busyDeadline(slot.policy?.schedule ?? grant.schedule, now, slot.nextAt)
  if (busyUntil <= now) skip(slot, now)
  else slot.reservation = { id: orderId ?? randomUUID(), at: Math.min(now + 20_000, busyUntil), busyUntil }
  app.db.setAppSetting(key, slots)
  return slot.reservation
}

// Claim a probe in memory, but leave a waiting order cancellable and durable
// until the source actually admits the transfer. Re-read after each await.
const probing = new WeakSet<Context['db']>()
export async function runDueSlot(app: FastifyInstance, run: (grant: Grant, begin: () => void, check: () => void, manual: boolean, reserved: boolean) => Promise<{ partial: boolean; confirmed: boolean; discarded: boolean }>, at?: number) {
  if (probing.has(app.db) || getBackupJobState(app).active || storageLock.active || pairingInProgress(app)) return
  const clock = () => at ?? Date.now()
  const now = clock()
  const slots = read(app)
  const scheduledAt = (s: Slot) => s.reservation?.at ?? (effective(s).enabled ? s.nextAt : null) ?? Infinity
  function when(s: Slot) {
    const due = Math.min(s.manualWait?.at ?? Infinity, scheduledAt(s))
    if (due > now || !s.fingerprint) return due
    const until = cooldownUntil(app, s.fingerprint, now)
    if (!until) return due
    // Waiting orders can expire while cooling down. Never extend their cutoff.
    return Math.min(until, s.manualWait?.busyUntil ?? Infinity, s.reservation?.busyUntil ?? Infinity)
  }
  const due = slots.filter(s => !s.paused && s.version === 2 && when(s) <= now)
    .sort((a, b) => when(a) - when(b))[0]
  if (!due) return
  const grant = grantFor(app, due)
  if (!grant) {
    invalidate(app, due)
    app.db.setAppSetting(key, slots)
    return
  }
  const manual = due.manualWait && due.manualWait.busyUntil <= now ? true
    : due.reservation?.busyUntil && due.reservation.busyUntil <= now ? false
    : Boolean(due.manualWait && due.manualWait.at <= scheduledAt(due))
  const keyOfOrder = manual ? 'manualWait' : 'reservation'
  const order = due[keyOfOrder]
  const schedule = due.policy?.schedule ?? grant.schedule
  if (order?.busyUntil && (order.busyUntil <= now || (!manual && !allowedAt(schedule, now)))) {
    skip(due, now, manual)
    app.db.setAppSetting(key, slots)
    return
  }
  if (!manual && !allowedAt(schedule, now)) {
    reserve(due, nextOpening(schedule, now))
    app.db.setAppSetting(key, slots)
    return
  }
  let started: number | undefined
  function matching(current: Slot[]) {
    return current.find(s => s.slot === due!.slot && s.credential === due!.credential && (started !== undefined
      ? s.lastAt === started : !s.paused && s[keyOfOrder]?.id === order?.id && (manual || sameReceiver(effective(s), effective(due!)))))
  }
  const check = () => {
    const current = read(app), slot = matching(current), time = clock()
    if (!slot) throw invalid('预约已撤销或已开始执行')
    if (order?.busyUntil && time >= order.busyUntil) throw new SourceBusy()
    return { current, slot, time }
  }
  const begin = () => {
    const { current, slot, time } = check()
    started = time
    delete slot[keyOfOrder]
    if (!manual) slot.nextAt = nextSchedule(effective(slot).interval, time)
    slot.lastAt = time
    slot.result = 'running'
    app.db.setAppSetting(key, current)
  }
  probing.add(app.db)
  try {
    const outcome = await run(grant, begin, check, manual, Boolean(order))
    if (started === undefined) begin()
    due.result = outcome.discarded ? 'discarded' : !outcome.confirmed ? 'unconfirmed' : outcome.partial ? 'partial' : 'completed'
  } catch (error) {
    const current = read(app), slot = matching(current)
    if (!slot) return
    const time = clock()
    if (error instanceof SyncCooldown && started === undefined) return // Deadline persisted by the channel; keep this occurrence.
    if (error instanceof SourceBusy && started === undefined) {
      waitForIdle(app, grant, time, order?.id, manual)
      return
    }
    if (!manual && error instanceof WindowClosed) {
      if (order?.busyUntil) skip(slot, time)
      else reserve(slot, time + error.waitMs)
    } else {
      delete slot[keyOfOrder]
      slot.lastAt = started ?? time
      slot.result = 'failed'
      if (!manual && started === undefined) slot.nextAt = nextSchedule(effective(slot).interval, time)
    }
    app.db.setAppSetting(key, current)
    return
  } finally { probing.delete(app.db) }
  const current = read(app)
  const same = matching(current)
  if (same) {
    same.result = due.result
    app.db.setAppSetting(key, current)
  }
}
