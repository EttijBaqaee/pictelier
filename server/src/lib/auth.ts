import { usageBalance } from './usageBalance.js'
import crypto from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { UsageCodeRecord } from './db.js'
import { decryptText } from './crypto.js'
import { getBackupJobState, getDefaultBackupJobState, getUsageCodeMediaExportState } from './maintenance.js'
import { sourcePaused, userSyncWindows } from './syncPairing.js'
import { syncInbox } from './syncInbox.js'

const SESSION_COOKIE = 'gip_session'
const SESSION_TTL_DAYS = 30

export interface AuthContext {
  role: 'admin' | 'user'
  sessionId: string
  usageCodeId: string | null
  usageCode: UsageCodeRecord | null
  usageCodeIds: string[]
  usageCodes: UsageCodeRecord[]
}

export function getAllowedProviderProfileIds(auth: AuthContext) {
  if (auth.role === 'admin') return null
  if (auth.usageCodes.some((code) => code.allowedProviderProfileIds == null)) return null
  const ids = new Set<string>()
  for (const code of auth.usageCodes) {
    for (const id of code.allowedProviderProfileIds ?? []) {
      ids.add(id)
    }
  }
  return ids.size ? Array.from(ids) : []
}

export function hashSecret(value: string, secret: string) {
  return crypto.createHmac('sha256', secret).update(value).digest('hex')
}

export function createPlainUsageCode() {
  return crypto.randomBytes(9).toString('base64url').toUpperCase()
}

export function createSessionToken() {
  return crypto.randomBytes(32).toString('base64url')
}

function parseCookies(header: string | undefined) {
  const cookies = new Map<string, string>()
  if (!header) return cookies

  for (const part of header.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=')
    if (!rawName) continue
    try {
      cookies.set(rawName, decodeURIComponent(rawValue.join('=')))
    } catch (error) {
      if (!(error instanceof URIError)) throw error
      // Ignore a malformed entry without dropping unrelated valid cookies.
    }
  }

  return cookies
}

export function getSessionToken(request: FastifyRequest) {
  return parseCookies(request.headers.cookie).get(SESSION_COOKIE) ?? null
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date) {
  reply.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_DAYS * 24 * 60 * 60}; Expires=${expiresAt.toUTCString()}`,
  )
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  )
}

export function createSession(app: FastifyInstance, input: {
  role: 'admin' | 'user'
  usageCodeId: string | null
}) {
  const token = createSessionToken()
  const sessionId = crypto.randomUUID()
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000)
  app.db.createAuthSession({
    id: sessionId,
    tokenHash: hashSecret(token, app.config.appSecret),
    role: input.role,
    usageCodeId: input.usageCodeId,
    expiresAt: expiresAt.toISOString(),
  })

  return { token, expiresAt, sessionId }
}

export function verifyAdminPassword(app: FastifyInstance, password: string) {
  const expected = app.config.adminPassword
  if (!expected) return false

  const actualBuffer = Buffer.from(password)
  const expectedBuffer = Buffer.from(expected)
  if (actualBuffer.length !== expectedBuffer.length) return false
  return crypto.timingSafeEqual(actualBuffer, expectedBuffer)
}

function getUsageCodeDisplayValue(code: UsageCodeRecord, appSecret: string) {
  if (!code.codeEncrypted) return '无法恢复'
  try {
    return decryptText(code.codeEncrypted, appSecret)
  } catch {
    return '无法恢复'
  }
}

export function serializeUsageQuota(code: UsageCodeRecord, appSecret: string) {
  const { remaining: remainingImageCredits, byProvider: providerRemainingImageCredits } = usageBalance(code, 'image')
  const { remaining: remainingVideoCredits, byProvider: providerRemainingVideoCredits } = usageBalance(code, 'video')
  return {
    id: code.id,
    name: getUsageCodeDisplayValue(code, appSecret),
    userTier: code.userTier,
    allowedProviderProfileIds: code.allowedProviderProfileIds ?? null,
    imageQuota: code.imageQuota,
    usedImageCredits: code.usedImageCredits,
    remainingImageCredits,
    providerImageQuotas: code.providerImageQuotas ?? null,
    providerUsedImageCredits: code.providerUsedImageCredits ?? null,
    providerRemainingImageCredits,
    videoQuota: code.videoQuota,
    usedVideoCredits: code.usedVideoCredits,
    remainingVideoCredits,
    providerVideoQuotas: code.providerVideoQuotas ?? null,
    providerUsedVideoCredits: code.providerUsedVideoCredits ?? null,
    providerRemainingVideoCredits,
    outputImageCount: code.outputImageCount,
    outputVideoCount: code.outputVideoCount,
  }
}

export function serializeUsageCodeList(codes: UsageCodeRecord[], appSecret: string) {
  return codes.map((code) => serializeUsageQuota(code, appSecret))
}

function serializeAggregatedUser(codes: ReturnType<typeof serializeUsageCodeList>) {
  if (codes.length === 0) return null
  function quotaTotal(quotas: Record<string, number> | null, shared: number | null) {
    return quotas ? Object.values(quotas).reduce((sum, limit) => sum + limit, 0) : shared ?? 0
  }
  const imageQuota = codes.reduce((sum, code) => sum + quotaTotal(code.providerImageQuotas, code.imageQuota), 0)
  const usedImageCredits = codes.reduce((sum, code) => sum + code.usedImageCredits, 0)
  const remainingImageCredits = codes.reduce((sum, code) => sum + code.remainingImageCredits, 0)
  const videoQuota = codes.reduce((sum, code) => sum + quotaTotal(code.providerVideoQuotas, code.videoQuota), 0)
  const usedVideoCredits = codes.reduce((sum, code) => sum + code.usedVideoCredits, 0)
  const remainingVideoCredits = codes.reduce((sum, code) => sum + code.remainingVideoCredits, 0)

  return {
    id: codes[0]?.id ?? '',
    name: codes.length === 1 && codes[0] ? codes[0].name : `${codes.length} 个使用码`,
    userTier: codes.some((code) => code.userTier === 'paid') ? 'paid' : 'free',
    allowedProviderProfileIds: null,
    imageQuota,
    usedImageCredits,
    remainingImageCredits,
    providerImageQuotas: null,
    providerUsedImageCredits: null,
    providerRemainingImageCredits: null,
    videoQuota,
    usedVideoCredits,
    remainingVideoCredits,
    providerVideoQuotas: null,
    providerUsedVideoCredits: null,
    providerRemainingVideoCredits: null,
    outputImageCount: codes.reduce((sum, code) => sum + code.outputImageCount, 0),
    outputVideoCount: codes.reduce((sum, code) => sum + code.outputVideoCount, 0),
  }
}

export async function getAuthContext(app: FastifyInstance, request: FastifyRequest): Promise<AuthContext | null> {
  const token = getSessionToken(request)
  if (!token) return null

  app.db.deleteExpiredAuthSessions()
  const tokenHash = hashSecret(token, app.config.appSecret)
  const session = app.db.getAuthSessionByHash(tokenHash)
  if (!session) return null

  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    app.db.deleteAuthSessionByHash(tokenHash)
    return null
  }

  if (session.role === 'admin') {
    app.db.touchAuthSession(session.id)
    return {
      role: 'admin',
      sessionId: session.id,
      usageCodeId: null,
      usageCode: null,
      usageCodeIds: [],
      usageCodes: [],
    }
  }

  const distribution = app.db.getDistributionSettings()
  const usageCodes = app.db.listAuthSessionUsageCodes(session.id).filter((code) => Boolean(code.isEnabled))
  if (!distribution.enabled || usageCodes.length === 0) {
    app.db.deleteAuthSessionByHash(tokenHash)
    return null
  }

  app.db.touchAuthSession(session.id)
  const primaryCode = usageCodes[0] ?? null
  return {
    role: 'user',
    sessionId: session.id,
    usageCodeId: primaryCode?.id ?? null,
    usageCode: primaryCode,
    usageCodeIds: usageCodes.map((code) => code.id),
    usageCodes,
  }
}

export async function requireAuth(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
  const auth = await getAuthContext(app, request)
  if (!auth) {
    reply.code(401)
    throw new Error('请先登录')
  }
  return auth
}

export async function requireAdmin(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
  const auth = await requireAuth(app, request, reply)
  if (auth.role !== 'admin') {
    reply.code(403)
    throw new Error('需要管理员权限')
  }
  return auth
}

export function canAccessTask(auth: AuthContext, task: { ownerKind: string; ownerUsageCodeId: string | null }) {
  if (auth.role === 'admin') return true
  return task.ownerKind === 'usage_code' && Boolean(task.ownerUsageCodeId && auth.usageCodeIds.includes(task.ownerUsageCodeId))
}

export function buildAuthStatus(app: FastifyInstance, auth: AuthContext | null) {
  const distribution = app.db.getDistributionSettings()
  const globalMaintenance = getBackupJobState(app)
  const state = auth?.role === 'user' && !globalMaintenance.active
    ? getUsageCodeMediaExportState(app, auth.usageCodeIds)
    : globalMaintenance
  const maintenance = auth?.role === 'admin' || (auth && state.operation === 'usage_code_media_export')
    ? state : state.operation?.startsWith('instance_sync_')
      ? { ...getDefaultBackupJobState(), active: state.active, canStop: false }
      : { ...state, sync: undefined, syncId: undefined, includeUsers: undefined, readyTasks: undefined, saving: undefined, jobId: undefined, canStop: false, filePath: null, filename: null, error: null, message: '' }
  const generation = auth ? app.db.getAppSetting<string>('restore_generation') : null
  const usageCodes = auth?.role === 'user' ? serializeUsageCodeList(auth.usageCodes, app.config.appSecret) : []
  const syncPrivacyNotice = auth?.role === 'user' && app.config.allowSyncSource === true
  return {
    authenticated: Boolean(auth),
    cacheIdentity: auth ? hashSecret(JSON.stringify(['browser-cache-v1', auth.sessionId, auth.role, [...auth.usageCodeIds].sort(), ...(generation ? [generation] : [])]), app.config.appSecret) : null,
    role: auth?.role ?? null,
    distributionEnabled: distribution.enabled,
    syncPrivacyNotice,
    syncActive: globalMaintenance.active && !!globalMaintenance.operation?.startsWith('instance_sync_'),
    syncSourcePaused: auth?.role === 'admin' && app.config.allowSyncSource ? sourcePaused(app) : undefined,
    userSyncWindows: syncPrivacyNotice ? userSyncWindows(app) : undefined,
    unreadSyncMessages: auth?.role === 'admin' ? syncInbox(app).filter(item => !item.read).length : undefined,
    submissionsPaused: Boolean(auth && (globalMaintenance.active || app.db.getAppSetting<boolean>('pause_submissions'))),
    adminConfigured: Boolean(app.config.adminPassword),
    maintenance,
    user: serializeAggregatedUser(usageCodes),
    usageCodes,
  }
}
