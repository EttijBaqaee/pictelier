import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomInt, randomUUID, scryptSync, sign, verify } from 'node:crypto'
import type { TLSSocket } from 'node:tls'
import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { decryptText, encryptText } from './crypto.js'
import { allowedAt, AutoBlocked, intervalSchema, nextOpening, policySchema, scheduleSchema, SourceBusy, WindowClosed, type SyncSchedule } from './syncSchedule.js'

export const protocol = 'Pictelier-Sync/2'
const versionSchema = z.string().max(48).regex(/^\d+(?:\.\d+){2,3}(?:-[\w.-]+)?$/)
export const syncVersion = versionSchema.parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version)
export class SourcePaused extends Error {
  readonly statusCode = 409
  constructor() { super('来源端已暂停被同步，请在恢复后重试') }
}
export class SourceSyncDisabled extends Error {
  readonly statusCode = 409
  constructor() { super('被同步端已关闭同步功能，请在重新启用后重试') }
}
export const pauseKey = 'instance_sync_source_paused'
export const sourcePaused = (app: Context) => app.db.getAppSetting<boolean>(pauseKey) === true
export const marker = 'x-pictelier-sync'
export const controlType = 'application/vnd.pictelier.sync-v2+json'
export const transferType = 'application/vnd.pictelier.sync-v2+binary'
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.replace(/[0oO1iIlLq9g47]/g, '')
export const codeSchema = z.string().length(16).regex(new RegExp(`^[${alphabet}]+$`))
export const receiverConfig = z.object({
  slot: z.number().int().min(1).max(3), address: z.string().trim().min(1).max(2048),
  enabled: z.boolean(), interval: intervalSchema.optional(),
}).strict()
export const slotConfig = receiverConfig.extend({ includeUsers: z.boolean() })
export const sessionSchema = z.object({ syncId: z.string().uuid(), lease: z.string().uuid() }).strict()
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const grantSchema = z.object({ id: z.string().uuid(), secret: digest, source: digest, receiver: digest, config: slotConfig, schedule: scheduleSchema,
  scopeBySource: z.literal(true), policy: policySchema.optional() }).strict()
export type Grant = z.infer<typeof grantSchema>
export type ReceiverConfig = z.infer<typeof receiverConfig>
export type Config = z.infer<typeof slotConfig>
export type Context = Pick<FastifyInstance, 'db' | 'config'>
// A pair can occupy multiple slots and can be re-authorized. Keep the deadline
// outside the grants and slot records; never include it in a portable backup.
const cooldownKey = 'instance_sync_cooldowns'
const cooldownMs = 15 * 60_000
export class SyncCooldown extends Error {
  readonly statusCode = 429
  readonly waitMs: number
  constructor(waitMs: number) {
    super('手动同步后请至少间隔 15 分钟再同步')
    this.waitMs = Number.isSafeInteger(waitMs) && waitMs > 0 ? Math.min(waitMs, cooldownMs) : cooldownMs
  }
}
export function cooldownUntil(app: Context, peer: string, now = Date.now()) {
  const until = app.db.getAppSetting<Record<string, number>>(cooldownKey)?.[peer]
  return until && until > now ? until : undefined
}
export function recordCooldown(app: Context, peer: string, now = Date.now(), waitMs = cooldownMs) {
  const saved = app.db.getAppSetting<Record<string, number>>(cooldownKey) ?? {}
  for (const [key, value] of Object.entries(saved)) if (value <= now) delete saved[key]
  saved[peer] = Math.max(saved[peer] ?? 0, now + waitMs)
  app.db.setAppSetting(cooldownKey, saved)
}
type Authorization = { id: string; encrypted: string; issuedAt: number; lastUsedAt: number | null; receiverVersion?: string }
const grantsKey = 'instance_sync_grants'
const identityKey = 'instance_sync_identity'
const lifetime = 30_000
export const rejected = '授权已失效或身份指纹不匹配，已暂停同步，请核对后重新配对'
export const invalidCode = '配对码无效、已使用或已过期，请重新生成'
export const identityError = '无法读取本机同步身份，请检查原数据目录和 APP_SECRET'
export function invalid(message: string) { return Object.assign(new Error(message), { statusCode: 400 }) }

// Keep the installation key independent of the container, hostname, version and admin credentials.
export function identity(app: Context) {
  try {
    const key = app.db.getAppSetting<string>(identityKey)
    if (key === null && (app.db.getAppSetting<Authorization[]>(grantsKey)?.length ||
      app.db.getAppSetting<{ version?: number }[]>('instance_sync_slots')?.some(s => s.version === 2))) throw invalid(identityError)
    const privateKey = key === null ? generateKeyPairSync('ed25519').privateKey
      : createPrivateKey(decryptText(key, app.config.appSecret))
    if (privateKey.asymmetricKeyType !== 'ed25519') throw invalid(identityError)
    if (key === null) app.db.setAppSetting(identityKey, encryptText(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), app.config.appSecret))
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
    return { privateKey, publicKey: publicKey.toString('base64'), fingerprint: fingerprint(publicKey) }
  } catch { throw invalid(identityError) }
}
function fingerprint(der: Buffer) { return createHash('sha256').update(der).digest('hex') }
export function maskedFingerprint(value: string) {
  return digest.safeParse(value).success ? `${value.slice(0, 8)}…${value.slice(-8)}` : '…'
}
// Never infer a new window or a receiver interval from a previous grant.
export function readGrant(raw: unknown) {
  const parsed = grantSchema.safeParse(raw)
  if (!parsed.success || parsed.data.config.enabled !== Boolean(parsed.data.config.interval)) return null
  return parsed.data
}

function unpackGrant(app: Context, record: Authorization) {
  const grant = readGrant(JSON.parse(decryptText(record.encrypted, app.config.appSecret)))
  if (grant && grant.id !== record.id) throw invalid(rejected)
  return grant
}

// Auth status is polled frequently. Only re-open the grants when their sealed
// contents change. Never forward grant identifiers, credentials or peer data.
type SyncWindow = SyncSchedule['window']
const publicWindows = new WeakMap<Context['db'], { records: Authorization[]; windows: SyncWindow[] }>()
export function userSyncWindows(app: Context) {
  try {
    const records = app.db.getAppSetting<Authorization[]>(grantsKey) ?? []
    const cached = publicWindows.get(app.db)
    if (cached && cached.records.length === records.length && records.every((r, i) =>
      r.id === cached.records[i].id && r.encrypted === cached.records[i].encrypted)) return cached.windows
    const unique = new Map<string, SyncWindow>()
    const local = records.length ? identity(app).fingerprint : null
    for (const record of records) {
      const grant = unpackGrant(app, record)
      if (!grant?.config.includeUsers || grant.source !== local) continue
      // Show each grant's scheduled hours; paired manual transfers can start at any time.
      if (grant.policy?.automatic === false) continue
      const { start, end } = (grant.policy?.schedule ?? grant.schedule).window
      unique.set(`${start}-${end}`, { start, end })
    }
    const windows = [...unique.values()].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end))
    publicWindows.set(app.db, { records, windows })
    return windows
  } catch {
    // Do not fail login or present an unreadable policy as no authorization.
    return null
  }
}
export function sameReceiver(a: ReceiverConfig, b: ReceiverConfig) {
  return a.slot === b.slot && a.address === b.address && a.enabled === b.enabled && JSON.stringify(a.interval) === JSON.stringify(b.interval)
}
export function sameConfig(a: Config, b: Config) {
  return sameReceiver(a, b) && a.includeUsers === b.includeUsers
}
export function pairKey(code: string, salt: string) {
  if (!/^[0-9a-f]{32}$/.test(salt)) throw invalid(invalidCode)
  // Only the issuer and the receiver that was given the code derive this
  // key. The TLS handshake proves possession without sending a bearer hash.
  return scryptSync(code, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 })
}
export function grantSecret(socket: TLSSocket) {
  return socket.exportKeyingMaterial(32, 'EXPORTER-Pictelier-Sync-2-grant', Buffer.alloc(0)).toString('hex')
}
const proofSchema = z.object({ key: z.string().length(60), signature: z.string().length(88) }).strict()
const helloSchema = z.object({ config: slotConfig, proof: proofSchema, appVersion: versionSchema }).strict()
const pairHello = helloSchema.extend({ config: receiverConfig })
export const answerSchema = z.object({ id: z.string().uuid(), proof: proofSchema, schedule: scheduleSchema, appVersion: versionSchema }).strict()
export const pairAnswer = answerSchema.extend({ includeUsers: z.boolean() })
// TLS exporter binds both signatures to this particular connection. A copied
// public key or a signature from a previous session is not a login credential.
export function channelProof(socket: TLSSocket, config: ReceiverConfig & { includeUsers?: boolean }, ticket: string) {
  const binding = socket.exportKeyingMaterial(32, 'EXPORTER-Pictelier-Sync-2-identity', Buffer.alloc(0)).toString('hex')
  function message(role: 'source' | 'receiver', id?: string, receiver?: string, schedule?: SyncSchedule, appVersion = syncVersion) {
    return Buffer.from(JSON.stringify([protocol, binding, ticket, role, id, receiver, config.slot,
      config.address, config.includeUsers, config.enabled, config.interval, schedule, appVersion]))
  }
  return {
    sign(local: ReturnType<typeof identity>, id?: string, receiver?: string, schedule?: SyncSchedule, appVersion = syncVersion) {
      const signature = sign(null, message(id ? 'source' : 'receiver', id, receiver, schedule, appVersion), local.privateKey)
      return { key: local.publicKey, signature: signature.toString('base64') }
    },
    verify(proof: z.infer<typeof proofSchema>, id?: string, receiver?: string, schedule?: SyncSchedule, appVersion = syncVersion) {
      const der = Buffer.from(proof.key, 'base64')
      const key = createPublicKey({ key: der, type: 'spki', format: 'der' })
      if (key.asymmetricKeyType !== 'ed25519' || !key.export({ type: 'spki', format: 'der' }).equals(der)
        || !verify(null, message(id ? 'source' : 'receiver', id, receiver, schedule, appVersion), key, Buffer.from(proof.signature, 'base64'))) throw invalid(rejected)
      return fingerprint(der)
    },
  }
}

export type Ticket = { name: string; key: Buffer; pendingId?: string }
export function createPairing(app: Context, now = () => performance.now(), wall = () => Date.now()) {
  let pending: { id: string; salt: string; key: Buffer; deadline: number; expiry: number; attempts: number; owner: string; schedule: SyncSchedule; includeUsers: boolean } | undefined
  const issued: number[] = []
  const grants = () => app.db.getAppSetting<Authorization[]>(grantsKey) ?? []
  const unpack = (record: Authorization) => unpackGrant(app, record)
  function current() {
    if (pending && (now() >= pending.deadline || wall() >= pending.expiry)) pending = undefined
    return pending
  }
  function issue(input: SyncSchedule, includeUsers = false) {
    const schedule = scheduleSchema.parse(input)
    const owner = identity(app).fingerprint
    while (issued.length && issued[0] <= now() - lifetime) issued.shift()
    if (issued.length >= 30) throw Object.assign(new Error('生成过于频繁，请稍后再试'), { statusCode: 429 })
    const code = Array.from({ length: 16 }, () => alphabet[randomInt(alphabet.length)]).join('')
    const salt = randomBytes(16).toString('hex')
    const key = pairKey(code, salt)
    issued.push(now())
    pending = { id: randomUUID(), salt, key, deadline: now() + lifetime, expiry: wall() + lifetime, attempts: 5, owner, schedule, includeUsers }
    return { id: pending.id, code, validForMs: lifetime }
  }
  // Reserve attempts at the TLS handshake, not at the HTTP layer. Only a
  // completed handshake may subsequently claim the matching, still-live code.
  function challenge() { return current()?.salt ?? randomBytes(16).toString('hex') }
  function ticket(name: string, salt?: string): Ticket | null {
    if (name === 'pair') {
      const entry = current()
      if (!entry || entry.salt !== salt || entry.attempts <= 0) return null
      entry.attempts--
      return { name, key: entry.key, pendingId: entry.id }
    }
    if (!z.string().uuid().safeParse(name).success) return null
    const record = grants().find(g => g.id === name)
    const grant = record && unpack(record)
    return grant ? { name, key: Buffer.from(grant.secret, 'hex') } : null
  }
  function failed(item: Ticket) {
    if (pending && pending.id === item.pendingId && !pending.attempts) pending = undefined
  }
  function authorize(item: Ticket, socket: TLSSocket, body: unknown) {
    const hello = item.pendingId ? { ...pairHello.parse(body), pairing: true as const }
      : { ...helloSchema.parse(body), pairing: false as const }
    const { config, proof, appVersion } = hello
    if (config.enabled !== Boolean(config.interval)) throw invalid(rejected)
    const local = identity(app)
    const channel = channelProof(socket, config, item.name)
    const receiver = channel.verify(proof, undefined, undefined, undefined, appVersion)
    if (local.fingerprint === receiver) throw invalid('不能与本实例配对')
    const records = grants()
    let grant: Grant
    if (hello.pairing) {
      const entry = current()
      if (!entry || entry.id !== item.pendingId || entry.owner !== local.fingerprint) throw invalid(invalidCode)
      const keep = records.filter(record => {
        const old = unpack(record)
        return old && (old.receiver !== receiver || old.config.slot !== config.slot)
      })
      grant = { id: randomUUID(), config: { ...config, includeUsers: entry.includeUsers }, scopeBySource: true,
        schedule: entry.schedule, source: local.fingerprint, receiver, secret: grantSecret(socket) }
      const encrypted = encryptText(JSON.stringify(grant), app.config.appSecret)
      if (current() !== entry) throw invalid(invalidCode)
      pending = undefined
      app.db.setAppSetting(grantsKey, [...keep, { id: grant.id, encrypted, issuedAt: wall(), lastUsedAt: null, receiverVersion: hello.appVersion }])
    } else {
      const record = records.find(r => r.id === item.name)
      const saved = record && unpack(record)
      if (!saved) throw invalid(rejected)
      grant = saved
      if (grant.source !== local.fingerprint || grant.receiver !== receiver || !sameConfig(grant.config, hello.config)) throw invalid(rejected)
      if (record && record.receiverVersion !== hello.appVersion) {
        record.receiverVersion = hello.appVersion
        app.db.setAppSetting(grantsKey, records)
      }
    }
    // Sign the granted scope, not the scope-free pairing request.
    const answerProof = channelProof(socket, grant.config, item.name).sign(local, grant.id, receiver, grant.schedule, syncVersion)
    return { grant, answer: { id: grant.id, schedule: grant.schedule, proof: answerProof, appVersion: syncVersion,
      ...(item.pendingId ? { includeUsers: grant.config.includeUsers } : {}) } }
  }
  const policy = (grant: Grant) => grant.policy ?? { schedule: grant.schedule, automatic: true, revision: 0, disabledRevision: 0 }
  function changePolicy(id: string, revision: number, schedule: SyncSchedule, automatic: boolean) {
    const records = grants(), record = records.find(item => item.id === id)
    const grant = record && unpack(record)
    if (!grant || !record || grant.source !== identity(app).fingerprint) throw invalid('授权记录无效')
    const current = policy(grant)
    if (revision !== current.revision) throw invalid('授权策略已变更，请刷新后重试')
    if (automatic === current.automatic && JSON.stringify(schedule) === JSON.stringify(current.schedule)) return
    grant.policy = policySchema.parse({ schedule, automatic, revision: revision + 1,
      disabledRevision: automatic ? current.disabledRevision : revision + 1 })
    record.encrypted = encryptText(JSON.stringify(grant), app.config.appSecret)
    app.db.setAppSetting(grantsKey, records)
    return grant
  }
  function use(grant: Grant, hasTasks: () => boolean, manual = false) {
    const records = grants(), record = records.find(g => g.id === grant.id)
    const saved = record && unpack(record)
    if (!record || !saved || saved.secret !== grant.secret || !sameConfig(saved.config, grant.config) || identity(app).fingerprint !== grant.source) throw invalid(rejected)
    const now = wall()
    if (sourcePaused(app)) throw new SourcePaused()
    const until = cooldownUntil(app, saved.receiver, now)
    if (until) throw new SyncCooldown(until - now)
    const current = policy(saved)
    if (!manual && !current.automatic) throw new AutoBlocked()
    if (!manual && !allowedAt(current.schedule, now)) throw new WindowClosed(nextOpening(current.schedule, now) - now)
    if (hasTasks()) throw new SourceBusy()
    record.lastUsedAt = now
    app.db.setAppSetting(grantsKey, records)
  }
  function list() {
    const local = identity(app).fingerprint, entry = current()
    return { fingerprint: maskedFingerprint(local), pending: entry ? { id: entry.id, schedule: entry.schedule, includeUsers: entry.includeUsers,
      remainingMs: Math.max(0, Math.min(entry.deadline - now(), entry.expiry - wall())) } : null,
      grants: grants().flatMap(record => {
        const grant = unpack(record)
        if (!grant) return []
        const { config, receiver } = grant
        const { schedule, automatic, revision } = policy(grant)
        return [{ id: record.id, receiverVersion: record.receiverVersion, fingerprint: maskedFingerprint(receiver), slot: config.slot, includeUsers: config.includeUsers,
          enabled: config.enabled, interval: config.interval, schedule, automatic, revision, issuedAt: record.issuedAt, lastUsedAt: record.lastUsedAt }]
      }) }
  }
  function revoke(id: string) {
    if (current()?.id === id) { pending = undefined; return true }
    const saved = grants(), remaining = saved.filter(g => g.id !== id)
    if (remaining.length === saved.length) return false
    app.db.setAppSetting(grantsKey, remaining)
    return true
  }
  return { issue, challenge, ticket, failed, authorize, use, list, revoke, policy, changePolicy }
}
