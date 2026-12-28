import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { decryptText, encryptText } from './crypto.js'
import { transferUrl } from './instanceTransfer.js'
import { getBackupJobState, storageLock } from './maintenance.js'
import { allowedAt, nextOpening, nextSchedule, WindowClosed } from './syncSchedule.js'
import { codeSchema, identity, invalid, maskedFingerprint, readGrant, receiverConfig, rejected, sameConfig, sameReceiver, slotConfig, type ReceiverConfig, type Context, type Grant } from './syncPairing.js'

const key = 'instance_sync_slots'
const stored = slotConfig.extend({ version: z.literal(2).optional(), credential: z.string().optional(),
  nominalAt: z.number().optional(), reservation: z.object({ id: z.string().uuid(), at: z.number() }).optional(),
  fingerprint: z.string().optional(), paused: z.boolean().optional(), nextAt: z.number().nullable(), lastAt: z.number().nullable(),
  result: z.enum(['running', 'completed', 'partial', 'failed', 'unconfirmed', 'discarded']).nullable() }).strip()
const saveSlot = receiverConfig.extend({ code: codeSchema })
const clearSlot = z.object({ slot: slotConfig.shape.slot, clear: z.literal(true) }).strict()
type Slot = z.infer<typeof stored>
type Pair = (config: ReceiverConfig, code: string) => Promise<Grant>
const updating = new WeakSet<Context['db']>()
export const pairingInProgress = (app: Context) => updating.has(app.db)

function read(app: Context) {
  return z.array(stored).max(3).parse(app.db.getAppSetting(key) ?? [])
}
// A v1 credential decrypts to an admin password. Discard it without opening it.
export function retireOldCredentials(app: Context) {
  const slots = read(app)
  if (!slots.some(s => s.version !== 2 && (s.credential || s.nextAt !== null))) return
  for (const slot of slots) if (slot.version !== 2) {
    delete slot.credential
    slot.nextAt = null
  }
  app.db.setAppSetting(key, slots)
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
    const { credential: _, version: _v, nominalAt: _n, fingerprint, reservation, ...visible } = slot
    const grant = grantFor(app, slot)
    return { ...visible, fingerprint: fingerprint ? maskedFingerprint(fingerprint) : undefined, reservation: grant ? reservation : undefined,
      paired: Boolean(grant), schedule: grant?.schedule, nextAt: grant ? slot.nextAt : null }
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
    const url = transferUrl(config.address).href
    if (config.enabled && other.some(s => s.enabled && grantFor(app, s) && transferUrl(s.address).href === url)) throw invalid('该来源已在其他槽位启用定时同步')
    updating.add(app.db)
    try {
      const grant = await pair(config, code)
      if (!sameReceiver(grant.config, config) || !grant.scopeBySource || grant.receiver !== identity(app).fingerprint) throw invalid(rejected)
      const credential = encryptText(JSON.stringify(grant), app.config.appSecret)
      // Reservations in other slots may have been cancelled while pairing.
      other = read(app).filter(s => s.slot !== input.slot)
      other.push({ ...grant.config, version: 2, credential, fingerprint: grant.source, paused: false,
        ...(config.enabled ? nextSchedule(grant.schedule, now()) : { nextAt: null }), lastAt: null, result: null })
    } finally { updating.delete(app.db) }
  }
  app.db.setAppSetting(key, other.sort((a, b) => a.slot - b.slot))
  return slotList(app)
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
export function pauseSlot(app: Context, grant: Grant) {
  const slots = read(app)
  const slot = slots.find(s => sameConfig(s, grant.config) && s.fingerprint === grant.source)
  if (slot) {
    slot.paused = true
    slot.nextAt = null
    delete slot.reservation
    app.db.setAppSetting(key, slots)
  }
}

// Fold all work due by the next opening into one cancellable request. Advancing
// a covered occurrence now prevents cancellation from immediately recreating it.
function reserve(slot: Slot, grant: Grant, at: number) {
  slot.reservation = { id: slot.reservation?.id ?? randomUUID(), at }
  if (slot.enabled && slot.nextAt !== null && slot.nextAt <= at) {
    Object.assign(slot, nextSchedule(grant.schedule, at, slot.nominalAt))
  }
  return slot.reservation
}

export function reserveIfClosed(app: Context, grant: Grant, now = Date.now(), refusal?: WindowClosed) {
  const slots = read(app)
  const slot = slots.find(s => s.slot === grant.config.slot)
  if (!slot || grantFor(app, slot)?.id !== grant.id) throw invalid(rejected)
  if (slot.reservation) return slot.reservation
  if (!refusal && allowedAt(grant.schedule, now)) return null
  const reservation = reserve(slot, grant, refusal ? now + refusal.waitMs : nextOpening(grant.schedule, now))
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

// Claim synchronously before I/O. A manual reservation does not opt the slot
// into recurring sync. Never replay a backlog after downtime.
export async function runDueSlot(app: FastifyInstance, run: (grant: Grant) => Promise<{ partial: boolean; confirmed: boolean; discarded: boolean }>, now = Date.now()) {
  if (getBackupJobState(app).active || storageLock.active || pairingInProgress(app)) return
  const slots = read(app)
  const when = (s: Slot) => s.reservation?.at ?? (s.enabled ? s.nextAt : null) ?? Infinity
  const due = slots.filter(s => !s.paused && s.version === 2 && when(s) <= now)
    .sort((a, b) => when(a) - when(b))[0]
  if (!due) return
  const grant = grantFor(app, due)
  if (!grant) {
    due.paused = true
    due.nextAt = null
    delete due.reservation
    app.db.setAppSetting(key, slots)
    return
  }
  if (!allowedAt(grant.schedule, now)) {
    reserve(due, grant, nextOpening(grant.schedule, now))
    app.db.setAppSetting(key, slots)
    return
  }
  delete due.reservation
  if (due.enabled && due.nextAt !== null && due.nextAt <= now) {
    Object.assign(due, nextSchedule(grant.schedule, now, due.nominalAt))
  }
  due.lastAt = now
  due.result = 'running'
  app.db.setAppSetting(key, slots)
  try {
    const outcome = await run(grant)
    due.result = outcome.discarded ? 'discarded' : !outcome.confirmed ? 'unconfirmed' : outcome.partial ? 'partial' : 'completed'
  } catch (error) {
    due.result = 'failed'
    if (error instanceof WindowClosed) reserveIfClosed(app, grant, Date.now(), error)
  }
  const current = read(app)
  const same = current.find(s => s.slot === due.slot && s.lastAt === now && s.credential === due.credential)
  if (same) {
    same.result = due.result
    app.db.setAppSetting(key, current)
  }
}
