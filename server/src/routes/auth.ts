import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  buildAuthStatus,
  clearSessionCookie,
  createSession,
  getAuthContext,
  getSessionToken,
  hashSecret,
  setSessionCookie,
  verifyAdminPassword,
} from '../lib/auth.js'
import { getBackupJobState, getMaintenanceMessage } from '../lib/maintenance.js'

const adminLoginSchema = z.object({
  password: z.string().transform((value) => value.replace(/\s/gu, '')).pipe(z.string().min(1)),
})

const codeLoginSchema = z.object({
  code: z.string().transform((value) => value.replace(/\s/gu, '')).pipe(z.string().min(1)),
})

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000
const ADMIN_LOGIN_MAX_FAILURES = 8
const USAGE_CODE_MAX_FAILURES = 12

const authRateLimitStore = new Map<string, number[]>()

function getRateLimitKey(type: 'admin-login' | 'usage-code', ip: string) {
  return `${type}:${ip}`
}

function pruneRateLimitAttempts(attempts: number[], now: number) {
  return attempts.filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS)
}

function getClientIp(request: FastifyRequest) {
  return String(request.ip ?? '').trim() || 'unknown'
}

function ensureRateLimit(type: 'admin-login' | 'usage-code', ip: string, maxFailures: number) {
  const now = Date.now()
  const key = getRateLimitKey(type, ip)
  const attempts = pruneRateLimitAttempts(authRateLimitStore.get(key) ?? [], now)
  authRateLimitStore.set(key, attempts)
  if (attempts.length < maxFailures) return
  const retryAfterSeconds = Math.max(1, Math.ceil((attempts[0] + RATE_LIMIT_WINDOW_MS - now) / 1000))
  throw new Error(`尝试次数过多，请 ${retryAfterSeconds} 秒后再试`)
}

function recordRateLimitFailure(type: 'admin-login' | 'usage-code', ip: string) {
  const now = Date.now()
  const key = getRateLimitKey(type, ip)
  const attempts = pruneRateLimitAttempts(authRateLimitStore.get(key) ?? [], now)
  attempts.push(now)
  authRateLimitStore.set(key, attempts)
}

function clearRateLimitFailures(type: 'admin-login' | 'usage-code', ip: string) {
  authRateLimitStore.delete(getRateLimitKey(type, ip))
}

function checkAdminLogin(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
  const clientIp = getClientIp(request)
  try {
    ensureRateLimit('admin-login', clientIp, ADMIN_LOGIN_MAX_FAILURES)
  } catch (error) {
    reply.code(429).send({ message: error instanceof Error ? error.message : '尝试次数过多，请稍后再试' })
    return false
  }
  const parsed = adminLoginSchema.safeParse(request.body)
  if (!parsed.success || !app.config.adminPassword) {
    reply.code(parsed.success ? 500 : 400).send({ message: parsed.success ? '服务端未配置 ADMIN_PASSWORD' : '请输入管理员密码' })
    return false
  }
  if (!verifyAdminPassword(app, parsed.data.password)) {
    recordRateLimitFailure('admin-login', clientIp)
    reply.code(401).send({ message: '管理员密码错误' })
    return false
  }
  clearRateLimitFailures('admin-login', clientIp)
  return true
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/auth/status', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const auth = await getAuthContext(app, request)
    return buildAuthStatus(app, auth)
  })

  app.post('/api/auth/admin/login', async (request, reply) => {
    if (!checkAdminLogin(app, request, reply)) return reply

    const session = createSession(app, {
      role: 'admin',
      usageCodeId: null,
    })
    setSessionCookie(reply, session.token, session.expiresAt)
    return buildAuthStatus(app, {
      role: 'admin',
      sessionId: session.sessionId,
      usageCodeId: null,
      usageCode: null,
      usageCodeIds: [],
      usageCodes: [],
    })
  })

  app.post('/api/auth/code/login', async (request, reply) => {
    const clientIp = getClientIp(request)
    try {
      ensureRateLimit('usage-code', clientIp, USAGE_CODE_MAX_FAILURES)
    } catch (error) {
      reply.code(429)
      return { message: error instanceof Error ? error.message : '尝试次数过多，请稍后再试' }
    }
    const state = getBackupJobState(app)
    if (state.active && !state.operation?.startsWith('instance_sync_')) {
      reply.code(503)
      return { message: getMaintenanceMessage() }
    }
    const distribution = app.db.getDistributionSettings()
    if (!distribution.enabled) {
      reply.code(403)
      return { message: '管理员尚未开启分发功能' }
    }

    const parsed = codeLoginSchema.safeParse(request.body)
    if (!parsed.success) {
      reply.code(400)
      return { message: '请输入使用码' }
    }
    const payload = parsed.data
    const codeHash = hashSecret(payload.code, app.config.appSecret)
    const usageCode = app.db.getUsageCodeByHash(codeHash)
    if (!usageCode || !usageCode.isEnabled) {
      recordRateLimitFailure('usage-code', clientIp)
      reply.code(401)
      return { message: '使用码无效或已停用' }
    }

    clearRateLimitFailures('usage-code', clientIp)
    app.db.markUsageCodeUsed(usageCode.id)
    const session = createSession(app, {
      role: 'user',
      usageCodeId: usageCode.id,
    })
    setSessionCookie(reply, session.token, session.expiresAt)
    return buildAuthStatus(app, {
      role: 'user',
      sessionId: session.sessionId,
      usageCodeId: usageCode.id,
      usageCode: app.db.getUsageCode(usageCode.id) ?? usageCode,
      usageCodeIds: [usageCode.id],
      usageCodes: [app.db.getUsageCode(usageCode.id) ?? usageCode],
    })
  })

  app.post('/api/auth/code/add', async (request, reply) => {
    const clientIp = getClientIp(request)
    try {
      ensureRateLimit('usage-code', clientIp, USAGE_CODE_MAX_FAILURES)
    } catch (error) {
      reply.code(429)
      return { message: error instanceof Error ? error.message : '尝试次数过多，请稍后再试' }
    }
    if (getBackupJobState(app).active) {
      reply.code(503)
      return { message: getMaintenanceMessage() }
    }
    const auth = await getAuthContext(app, request)
    if (!auth || auth.role !== 'user') {
      reply.code(401)
      return { message: '请先使用使用码登录' }
    }

    const distribution = app.db.getDistributionSettings()
    if (!distribution.enabled) {
      reply.code(403)
      return { message: '管理员尚未开启分发功能' }
    }

    const parsed = codeLoginSchema.safeParse(request.body)
    if (!parsed.success) {
      reply.code(400)
      return { message: '请输入使用码' }
    }
    const payload = parsed.data
    const codeHash = hashSecret(payload.code, app.config.appSecret)
    const usageCode = app.db.getUsageCodeByHash(codeHash)
    if (!usageCode || !usageCode.isEnabled) {
      recordRateLimitFailure('usage-code', clientIp)
      reply.code(401)
      return { message: '使用码无效或已停用' }
    }

    clearRateLimitFailures('usage-code', clientIp)
    app.db.addUsageCodeToAuthSession(auth.sessionId, usageCode.id)
    app.db.markUsageCodeUsed(usageCode.id)
    return buildAuthStatus(app, await getAuthContext(app, request))
  })

  app.post('/api/auth/logout', async (request, reply) => {
    const token = getSessionToken(request)
    if (token) {
      app.db.deleteAuthSessionByHash(hashSecret(token, app.config.appSecret))
    }
    clearSessionCookie(reply)
    return { ok: true }
  })
}
