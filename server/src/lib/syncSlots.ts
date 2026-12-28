import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { decryptText, encryptText } from './crypto.js'
import { transferUrl } from './instanceTransfer.js'
import { getBackupJobState, storageLock } from './maintenance.js'
import { allowedAt, busyDeadline, nextOpening, nextSchedule, SourceBusy, WindowClosed } from './syncSchedule.js'
import { notifySyncIssue, resolveSyncIssue } from './syncInbox.js'
import { codeSchema, identity, invalid, maskedFingerprint, readGrant, receiverConfig, rejected, sameConfig, sameReceiver, slotConfig, type ReceiverConfig, type Context, type Grant } from './syncPairing.js'

const key = 'instance_sync_slots'
const stored = slotConfig.extend({ version: z.literal(2).optional(), credential: z.string().optional(),
  sourceVersion: z.string().optional(),
  reservation: z.object({ id: z.string().uuid(), at: z.number(), busyUntil: z.number().optional() }).optional(),
  fingerprint: z.string().optional(), paused: z.boolean().optional(), nextAt: z.number().nullable(), lastAt: z.number().nullable(),
  result: z.enum(['running', 'completed', 'partial', 'failed', 'unconfirmed', 'discarded', 'skipped']).nullable() }).strip()
const saveSlot = receiverConfig.extend({ code: codeSchema })
const clearSlot = z.object({ slot: slotConfig.shape.slot, clear: z.literal(true) }).strict()
type Slot = z.infer<typeof stored>
type Pair = (config: ReceiverConfig, code: string) => Promise<Grant & { sourceVersion?: string }>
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
export function slotList(app: Context) {
  return read(app).map(slot => {
    const { credential: _, version: _v, fingerprint, reservation, ...visible } = slot
    const grant = grantFor(app, slot)
    return { ...visible, fingerprint: fingerprint ? maskedFingerprint(fingerprint) : undefined, reservation: grant ? reservation : undefined,
      paired: Boolean(grant), schedule: grant?.schedule,
      nextAt: grant && slot.nextAt !== null ? nextOpening(grant.schedule, slot.nextAt) : null }
  })
}
export async function updateSlot(app: Context, body: unknown, pair: Pair, now = () => Date.now()) {
  if (pairingInProgress(app)) throw invalid('正在配对，请稍后再试')
  const parsed = z.union([saveSlot, clearSlot]).safeParse(body)
  if (!parsed.success) throw invalid('请填写来源地址和 16 位配对码')
  const input = parsed.data
  let other = read(app).filter(s => s.slot !== input.slot)
  if (!('clear' in input)) {
    const { code, ...config } = input
    if (config.enabled !== Boolean(config.interval)) throw invalid('请选择有效同步间隔，最短 15 分钟')
    const url = transferUrl(config.address).href
    if (config.enabled && other.some(s => s.enabled && grantFor(app, s) && transferUrl(s.address).href === url)) throw invalid('该来源已在其他槽位启用定时同步')
    updating.add(app.db)
    try {
      const { sourceVersion, ...grant } = await pair(config, code)
      if (!sameReceiver(grant.config, config) || !grant.scopeBySource || grant.receiver !== identity(app).fingerprint) throw invalid(rejected)
      const credential = encryptText(JSON.stringify(grant), app.config.appSecret)
      // Reservations in other slots may have been cancelled while pairing.
      other = read(app).filter(s => s.slot !== input.slot)
      other.push({ ...grant.config, version: 2, sourceVersion, credential, fingerprint: grant.source, paused: false,
        nextAt: nextSchedule(config.interval, now()), lastAt: null, result: null })
    } finally { updating.delete(app.db) }
  }
  app.db.setAppSetting(key, other.sort((a, b) => a.slot - b.slot))
  resolveSyncIssue(app, input.slot)
  return slotList(app)
}
export function rememberVersion(app: Context, grant: Grant, version: string) {
  const slots = read(app), slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || slot.sourceVersion === version || grantFor(app, slot)?.id !== grant.id) return
  slot.sourceVersion = version
  app.db.setAppSetting(key, slots)
}
export function manualInput(app: Context, body: unknown) {
  if (pairingInProgress(app)) throw invalid('正在配对，请稍后再试')
  const parsed = receiverConfig.safeParse(body)
  if (!parsed.success) throw invalid('同步槽位参数无效')
  const slot = read(app).find(s => sameReceiver(s, parsed.data))
  if (!slot) throw invalid('配置已变更，请重新配对')
  const grant = grantFor(app, slot)
  if (!grant) throw invalid(rejected)
  return grant
}
function invalidate(app: Context, slot: Slot) {
  slot.paused = true
  slot.nextAt = null
  delete slot.reservation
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
  if (slot.enabled && slot.nextAt !== null && slot.nextAt <= at) {
    slot.nextAt = nextSchedule(slot.interval, at)
  }
  return slot.reservation
}

export function reserveIfClosed(app: Context, grant: Grant, now = Date.now(), refusal?: WindowClosed) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id) throw invalid(rejected)
  if (slot.reservation) return slot.reservation
  if (!refusal && allowedAt(grant.schedule, now)) return null
  const reservation = reserve(slot, refusal ? now + refusal.waitMs : nextOpening(grant.schedule, now))
  app.db.setAppSetting(key, slots)
  return reservation
}

export function cancelReservation(app: Context, id: string) {
  const slots = read(app)
  const slot = slots.find(s => s.reservation?.id === id)
  if (!slot) throw Object.assign(new Error('预约已撤销或已开始执行'), { statusCode: 409 })
  delete slot.reservation
  app.db.setAppSetting(key, slots)
}

function skip(slot: Slot, now: number) {
  delete slot.reservation
  slot.lastAt = now
  slot.result = 'skipped'
}

// A busy retry is the same occurrence, not a new timer. Keep both its id and
// its original cutoff. A manual request also yields to the next scheduled run.
export function waitForIdle(app: Context, grant: Grant, now = Date.now(), orderId?: string) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id || slot.reservation?.id !== orderId) return
  if (slot.nextAt !== null && slot.nextAt <= now && !slot.reservation?.busyUntil) {
    // A late poll must not extend the cycle; skip old periods in one step.
    const period = nextSchedule(slot.interval, 0)
    slot.nextAt = period ? slot.nextAt + (Math.floor((now - slot.nextAt) / period) + 1) * period : null
  }
  const busyUntil = slot.reservation?.busyUntil ?? busyDeadline(grant.schedule, now, slot.nextAt)
  if (busyUntil <= now) skip(slot, now)
  else slot.reservation = { id: orderId ?? randomUUID(), at: Math.min(now + 20_000, busyUntil), busyUntil }
  app.db.setAppSetting(key, slots)
  return slot.reservation
}

export function beginManual(app: Context, grant: Grant, now = Date.now()) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || slot.reservation || grantFor(app, slot)?.id !== grant.id) throw invalid(rejected)
  if (slot.enabled) {
    slot.nextAt = nextSchedule(slot.interval, now)
    app.db.setAppSetting(key, slots)
  }
}

// Claim a probe in memory, but leave a waiting order cancellable and durable
// until the source actually admits the transfer. Re-read after each await.
const probing = new WeakSet<Context['db']>()
export async function runDueSlot(app: FastifyInstance, run: (grant: Grant, begin: () => void, check: () => void) => Promise<{ partial: boolean; confirmed: boolean; discarded: boolean }>, at?: number) {
  if (probing.has(app.db) || getBackupJobState(app).active || storageLock.active || pairingInProgress(app)) return
  const clock = () => at ?? Date.now()
  const now = clock()
  const slots = read(app)
  const when = (s: Slot) => s.reservation?.at ?? (s.enabled ? s.nextAt : null) ?? Infinity
  const due = slots.filter(s => !s.paused && s.version === 2 && when(s) <= now)
    .sort((a, b) => when(a) - when(b))[0]
  if (!due) return
  const grant = grantFor(app, due)
  if (!grant) {
    invalidate(app, due)
    app.db.setAppSetting(key, slots)
    return
  }
  const order = due.reservation
  if (order?.busyUntil && (order.busyUntil <= now || !allowedAt(grant.schedule, now))) {
    skip(due, now)
    app.db.setAppSetting(key, slots)
    return
  }
  if (!allowedAt(grant.schedule, now)) {
    reserve(due, nextOpening(grant.schedule, now))
    app.db.setAppSetting(key, slots)
    return
  }
  let started: number | undefined
  function matching(current: Slot[]) {
    return current.find(s => s.slot === due!.slot && s.credential === due!.credential && (started !== undefined
      ? s.lastAt === started : !s.paused && s.reservation?.id === order?.id))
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
    delete slot.reservation
    slot.nextAt = nextSchedule(slot.interval, time)
    slot.lastAt = time
    slot.result = 'running'
    app.db.setAppSetting(key, current)
  }
  probing.add(app.db)
  try {
    const outcome = await run(grant, begin, check)
    if (started === undefined) begin()
    due.result = outcome.discarded ? 'discarded' : !outcome.confirmed ? 'unconfirmed' : outcome.partial ? 'partial' : 'completed'
  } catch (error) {
    if (error instanceof SourceBusy) {
      waitForIdle(app, grant, clock(), order?.id)
      return
    }
    const current = read(app), slot = matching(current)
    if (!slot) return
    const time = clock()
    if (error instanceof WindowClosed) {
      if (order?.busyUntil) skip(slot, time)
      else reserve(slot, time + error.waitMs)
    } else {
      delete slot.reservation
      slot.lastAt = started ?? time
      slot.result = 'failed'
      if (started === undefined) slot.nextAt = nextSchedule(slot.interval, time)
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
