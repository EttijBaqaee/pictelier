import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomInt, randomUUID, sign, verify } from 'node:crypto'
import type { TLSSocket } from 'node:tls'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { decryptText, encryptText } from './crypto.js'
import { allowedAt, defaultSchedule, nextOpening, scheduleSchema, WindowClosed, type SyncSchedule } from './syncSchedule.js'

export const protocol = 'Pictelier-Sync/2'
export const peer = '/api/instance-sync/v2/channel'
export const marker = 'x-pictelier-sync'
export const controlType = 'application/vnd.pictelier.sync-v2+json'
export const transferType = 'application/vnd.pictelier.sync-v2+binary'
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.replace(/[0oO1iIlLq9g47]/g, '')
export const codeSchema = z.string().length(16).regex(new RegExp(`^[${alphabet}]+$`))
export const receiverConfig = z.object({
  slot: z.number().int().min(1).max(3), address: z.string().trim().min(1).max(2048),
  enabled: z.boolean(),
}).strict()
export const slotConfig = receiverConfig.extend({ includeUsers: z.boolean() })
export const sessionSchema = z.object({ syncId: z.string().uuid(), lease: z.string().uuid() }).strict()
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const grantSchema = z.object({ id: z.string().uuid(), secret: digest, source: digest, receiver: digest, config: slotConfig, schedule: scheduleSchema,
  scopeBySource: z.literal(true).optional() }).strict()
// Pre-release grants had a receiver-defined interval and no source policy.
// Never upgrade one to unrestricted access. Retire it on the next pairing.
const legacyGrant = grantSchema.omit({ schedule: true }).extend({ config: slotConfig.extend({ intervalHours: z.number() }) })
export type Grant = z.infer<typeof grantSchema>
export type ReceiverConfig = z.infer<typeof receiverConfig>
export type Config = z.infer<typeof slotConfig>
export type Context = Pick<FastifyInstance, 'db' | 'config'>
type Authorization = { id: string; encrypted: string; issuedAt: number; lastUsedAt: number | null }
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
// Old receivers could select user works themselves. Only admin-only grants
// can be used without proof that the source explicitly granted this scope.
export function readGrant(raw: unknown) {
  if (legacyGrant.safeParse(raw).success) return null
  const grant = grantSchema.parse(raw)
  return grant.config.includeUsers && !grant.scopeBySource ? null : grant
}
export function sameReceiver(a: ReceiverConfig, b: ReceiverConfig) {
  return a.slot === b.slot && a.address === b.address && a.enabled === b.enabled
}
export function sameConfig(a: Config, b: Config) {
  return sameReceiver(a, b) && a.includeUsers === b.includeUsers
}
export function pairKey(code: string) {
  return Buffer.from(hkdfSync('sha256', code, protocol, 'one-time pairing', 32))
}
export function grantSecret(socket: TLSSocket) {
  return socket.exportKeyingMaterial(32, 'EXPORTER-Pictelier-Sync-2-grant', Buffer.alloc(0)).toString('hex')
}
const proofSchema = z.object({ key: z.string().length(60), signature: z.string().length(88) }).strict()
const helloSchema = z.object({ config: slotConfig, proof: proofSchema }).strict()
const pairHello = helloSchema.extend({ config: receiverConfig })
export const answerSchema = z.object({ id: z.string().uuid(), proof: proofSchema, schedule: scheduleSchema }).strict()
export const pairAnswer = answerSchema.extend({ includeUsers: z.boolean() })
// TLS exporter binds both signatures to this particular connection. A copied
// public key or a signature from a previous session is not a login credential.
export function channelProof(socket: TLSSocket, config: ReceiverConfig & { includeUsers?: boolean }, ticket: string) {
  const binding = socket.exportKeyingMaterial(32, 'EXPORTER-Pictelier-Sync-2-identity', Buffer.alloc(0)).toString('hex')
  function message(role: 'source' | 'receiver', id?: string, receiver?: string, schedule?: SyncSchedule) {
    return Buffer.from(JSON.stringify([protocol, binding, ticket, role, id, receiver, config.slot,
      config.address, config.includeUsers, config.enabled, schedule]))
  }
  return {
    sign(local: ReturnType<typeof identity>, id?: string, receiver?: string, schedule?: SyncSchedule) {
      const signature = sign(null, message(id ? 'source' : 'receiver', id, receiver, schedule), local.privateKey)
      return { key: local.publicKey, signature: signature.toString('base64') }
    },
    verify(proof: z.infer<typeof proofSchema>, id?: string, receiver?: string, schedule?: SyncSchedule) {
      const der = Buffer.from(proof.key, 'base64')
      const key = createPublicKey({ key: der, type: 'spki', format: 'der' })
      if (key.asymmetricKeyType !== 'ed25519' || !key.export({ type: 'spki', format: 'der' }).equals(der)
        || !verify(null, message(id ? 'source' : 'receiver', id, receiver, schedule), key, Buffer.from(proof.signature, 'base64'))) throw invalid(rejected)
      return fingerprint(der)
    },
  }
}

export type Ticket = { name: string; key: Buffer; pendingId?: string }
export function createPairing(app: Context, now = () => performance.now(), wall = () => Date.now()) {
  let pending: { id: string; key: Buffer; deadline: number; expiry: number; attempts: number; owner: string; schedule: SyncSchedule; includeUsers: boolean } | undefined
  const issued: number[] = []
  const grants = () => app.db.getAppSetting<Authorization[]>(grantsKey) ?? []
  function unpack(record: Authorization) {
    const raw: unknown = JSON.parse(decryptText(record.encrypted, app.config.appSecret))
    const grant = readGrant(raw)
    if (!grant) return null
    if (grant.id !== record.id) throw invalid(rejected)
    return grant
  }
  function current() {
    if (pending && (now() >= pending.deadline || wall() >= pending.expiry)) pending = undefined
    return pending
  }
  function issue(input: SyncSchedule = defaultSchedule, includeUsers = false) {
    const schedule = scheduleSchema.parse(input)
    const owner = identity(app).fingerprint
    while (issued.length && issued[0] <= now() - lifetime) issued.shift()
    if (issued.length >= 30) throw Object.assign(new Error('生成过于频繁，请稍后再试'), { statusCode: 429 })
    const code = Array.from({ length: 16 }, () => alphabet[randomInt(alphabet.length)]).join('')
    const key = pairKey(code)
    issued.push(now())
    pending = { id: randomUUID(), key, deadline: now() + lifetime, expiry: wall() + lifetime, attempts: 5, owner, schedule, includeUsers }
    return { id: pending.id, code, validForMs: lifetime }
  }
  // Reserve attempts at the TLS handshake, not at the HTTP layer. Only a
  // completed handshake may subsequently claim the matching, still-live code.
  function ticket(name: string): Ticket | null {
    if (name === 'pair') {
      const entry = current()
      if (!entry || entry.attempts <= 0) return null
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
    const { config, proof } = hello
    const local = identity(app)
    const channel = channelProof(socket, config, item.name)
    const receiver = channel.verify(proof)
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
      app.db.setAppSetting(grantsKey, [...keep, { id: grant.id, encrypted, issuedAt: wall(), lastUsedAt: null }])
    } else {
      const record = records.find(r => r.id === item.name)
      const saved = record && unpack(record)
      if (!saved) throw invalid(rejected)
      grant = saved
      if (grant.source !== local.fingerprint || grant.receiver !== receiver || !sameConfig(grant.config, hello.config)) throw invalid(rejected)
    }
    // Sign the granted scope, not the scope-free pairing request.
    const answerProof = channelProof(socket, grant.config, item.name).sign(local, grant.id, receiver, grant.schedule)
    return { grant, answer: { id: grant.id, schedule: grant.schedule, proof: answerProof,
      ...(item.pendingId ? { includeUsers: grant.config.includeUsers } : {}) } }
  }
  function use(grant: Grant) {
    const records = grants(), record = records.find(g => g.id === grant.id)
    const saved = record && unpack(record)
    if (!record || !saved || saved.secret !== grant.secret || !sameConfig(saved.config, grant.config) || identity(app).fingerprint !== grant.source) throw invalid(rejected)
    const now = wall()
    if (!allowedAt(saved.schedule, now)) throw new WindowClosed(nextOpening(saved.schedule, now) - now)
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
        const { config, receiver, schedule } = grant
        return [{ id: record.id, fingerprint: maskedFingerprint(receiver), slot: config.slot, includeUsers: config.includeUsers,
          enabled: config.enabled, schedule, issuedAt: record.issuedAt, lastUsedAt: record.lastUsedAt }]
      }) }
  }
  function revoke(id: string) {
    if (current()?.id === id) { pending = undefined; return true }
    const saved = grants(), remaining = saved.filter(g => g.id !== id)
    if (remaining.length === saved.length) return false
    app.db.setAppSetting(grantsKey, remaining)
    return true
  }
  return { issue, ticket, failed, authorize, use, list, revoke }
}
