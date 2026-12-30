import path from 'node:path'
import { z } from 'zod'
import { pauseForStartupFailure } from './startupConfiguration.js'

// Check raw credentials before schema parsing or opening the database. Changing
// APP_SECRET silently would make existing encrypted data unreadable.
const configurationErrors = (['APP_SECRET', 'ADMIN_PASSWORD'] as const)
  .flatMap((name) => {
    const value = process.env[name]
    if (!value) return [{ en: `${name} is not set or is empty`, zh: `${name} 未设置或为空` }]
    const errors: { en: string; zh: string }[] = []
    if (/\s/u.test(value)) {
      errors.push({ en: `${name} contains whitespace`, zh: `${name} 含有空白字符` })
    }
    if (value.length < 8) {
      errors.push({ en: `${name} must contain at least 8 characters`, zh: `${name} 长度不足 8 个字符` })
    }
    return errors
  })

// Report all prefix errors before opening SQLite. If the homepage is invalid,
// the diagnostic listener must still be reachable at the root path.
const prefixNames = ['APP_BASE_PATH', 'ASSETS_BASE_PATH', 'API_BASE_PATH', 'MEDIA_BASE_PATH', 'HEALTH_BASE_PATH', 'REFERENCE_BASE_PATH', 'SYNCSERVER_BASE_PATH'] as const
let diagnosticBasePath = ''
for (const name of prefixNames) {
  const value = process.env[name] ?? ''
  try {
    const prefix = normalizeBasePath(value, name)
    if (name === 'APP_BASE_PATH') diagnosticBasePath = prefix
  } catch {
    configurationErrors.push(/\s/u.test(value)
      ? { en: `${name} contains whitespace`, zh: `${name} 含有空白字符` }
      : { en: `${name} contains an invalid path segment`, zh: `${name} 含有无效路径段` })
  }
}

if (configurationErrors.length) {
  await pauseForStartupFailure(configurationErrors, {
    host: process.env.HOST ?? '0.0.0.0',
    port: Number(process.env.PORT ?? 8787),
    dataDir: path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data')),
    basePath: diagnosticBasePath,
    webDistDir: path.resolve(process.env.WEB_DIST_DIR ?? path.join(process.cwd(), '..', 'dist')),
  })
}

const envSchema = z.object({
  APP_BASE_PATH: z.string().default(''),
  ASSETS_BASE_PATH: z.string().optional(),
  API_BASE_PATH: z.string().optional(),
  MEDIA_BASE_PATH: z.string().optional(),
  REFERENCE_BASE_PATH: z.string().optional(),
  HEALTH_BASE_PATH: z.string().optional(),
  SYNCSERVER_BASE_PATH: z.string().optional(),
  TRUSTED_PROXIES: z.string().default(''),
  ALLOW_SYNC_SOURCE: z.string().optional(),
  UPLOAD_MAX_FILE_MB: z.coerce.number().int().min(1).max(1024).default(32),
  UPLOAD_MAX_TOTAL_MB: z.coerce.number().int().min(1).max(2048).default(128),
  PORT: z.coerce.number().int().positive().default(8787),
  HOST: z.string().default('0.0.0.0'),
  DATA_DIR: z.string().optional(),
  WEB_DIST_DIR: z.string().optional(),
  APP_SECRET: z.string().min(8),
  ADMIN_PASSWORD: z.string().min(8),
  CORS_ORIGIN: z.string().default('*'),
  ACCESS_LOG_VERBOSE: z.coerce.boolean().default(false),
  ACCESS_LOG_MEDIA_ONLY: z.coerce.boolean().default(false),
  VERSION_CHECK_REPO_OWNER: z.string().default('EttijBaqaee'),
  VERSION_CHECK_REPO_NAME: z.string().default('pictelier'),
})

const parsed = envSchema.parse(process.env)
const dataDir = parsed.DATA_DIR
  ? path.resolve(parsed.DATA_DIR)
  : path.resolve(process.cwd(), 'data')
const webDistDir = parsed.WEB_DIST_DIR
  ? path.resolve(parsed.WEB_DIST_DIR)
  : path.resolve(process.cwd(), '..', 'dist')

export function normalizeBasePath(value: string, name = 'APP_BASE_PATH') {
  if (/\s/u.test(value)) throw new Error(`${name} 含有空白字符`)
  const normalized = value.replace(/^\/+|\/+$/g, '')
  if (!normalized) return ''
  if (!normalized.split('/').every((part) => /^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error(`${name} 只允许字母、数字、下划线、短横线和路径分隔符`)
  }
  return `/${normalized}`
}

export function resolveBasePaths(env: {
  APP_BASE_PATH?: string
  ASSETS_BASE_PATH?: string
  API_BASE_PATH?: string
  MEDIA_BASE_PATH?: string
  REFERENCE_BASE_PATH?: string
  HEALTH_BASE_PATH?: string
  SYNCSERVER_BASE_PATH?: string
}) {
  const homepage = env.APP_BASE_PATH ?? ''
  return {
    basePath: normalizeBasePath(homepage),
    assetsBasePath: normalizeBasePath(env.ASSETS_BASE_PATH || homepage, 'ASSETS_BASE_PATH'),
    apiBasePath: normalizeBasePath(env.API_BASE_PATH ?? '', 'API_BASE_PATH'),
    mediaBasePath: normalizeBasePath(env.MEDIA_BASE_PATH ?? '', 'MEDIA_BASE_PATH'),
    referenceBasePath: normalizeBasePath(env.REFERENCE_BASE_PATH ?? '', 'REFERENCE_BASE_PATH'),
    healthBasePath: normalizeBasePath(env.HEALTH_BASE_PATH ?? '', 'HEALTH_BASE_PATH'),
    syncServerBasePath: normalizeBasePath(env.SYNCSERVER_BASE_PATH ?? '', 'SYNCSERVER_BASE_PATH'),
  }
}

const trustedProxies = parsed.TRUSTED_PROXIES.split(',').map((value) => value.trim()).filter(Boolean)
if (trustedProxies.some((value) => ['true', '*', '0.0.0.0/0', '::/0'].includes(value.toLowerCase()))) {
  throw new Error('TRUSTED_PROXIES 必须指定可信代理 IP 或受限 CIDR，不能信任所有来源')
}

export const appConfig = {
  ...resolveBasePaths(parsed),
  trustedProxies: trustedProxies.length ? trustedProxies : false as false,
  allowSyncSource: parsed.ALLOW_SYNC_SOURCE === 'yes',
  uploadFileBytes: parsed.UPLOAD_MAX_FILE_MB * 1024 * 1024,
  uploadTotalBytes: parsed.UPLOAD_MAX_TOTAL_MB * 1024 * 1024,
  port: parsed.PORT,
  host: parsed.HOST,
  dataDir,
  webDistDir,
  dbPath: path.join(dataDir, 'app.db'),
  backupsDir: path.join(dataDir, 'backups'),
  backupImportsDir: path.join(dataDir, 'backups', 'imports'),
  mediaDir: path.join(dataDir, 'media'),
  uploadsDir: path.join(dataDir, 'media', 'uploads'),
  masksDir: path.join(dataDir, 'media', 'masks'),
  outputsDir: path.join(dataDir, 'media', 'outputs'),
  thumbsDir: path.join(dataDir, 'media', 'thumbs'),
  appSecret: parsed.APP_SECRET,
  adminPassword: parsed.ADMIN_PASSWORD,
  corsOrigin: parsed.CORS_ORIGIN,
  accessLogVerbose: parsed.ACCESS_LOG_VERBOSE,
  accessLogMediaOnly: parsed.ACCESS_LOG_MEDIA_ONLY,
  versionCheckRepoOwner: parsed.VERSION_CHECK_REPO_OWNER,
  versionCheckRepoName: parsed.VERSION_CHECK_REPO_NAME,
}
