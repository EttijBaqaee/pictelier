import fs from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { appConfig } from './config.js'
import type { AppDatabase } from './lib/db.js'
import { initializeStartupDatabase } from './startupDatabase.js'
import { TaskEventBus } from './lib/eventBus.js'
import { getBackupJobState, getMaintenanceMessage, recoverInterruptedMaintenance, storageLock, trackWrite } from './lib/maintenance.js'
import { TaskWorker } from './lib/taskWorker.js'
import { publicReferenceRoutes } from './lib/publicReferenceImages.js'
import { recoverKieNetworkFailedTasks } from './lib/kieFailedTaskRecover.js'
import { canAccessTask, getAuthContext } from './lib/auth.js'
import { authRoutes } from './routes/auth.js'
import { metaRoutes } from './routes/meta.js'
import { settingsRoutes } from './routes/settings.js'
import { taskRoutes } from './routes/tasks.js'
import { renderWebIndexHtml } from './lib/webAssets.js'
import { createSyncGateway } from './lib/syncChannel.js'
import { cleanupDeletedTaskMediaDirectories } from './lib/mediaCleanup.js'
import { deduplicateStoredInputImages } from './lib/inputImageStorage.js'

declare module 'fastify' {
  interface FastifyInstance {
    config: typeof appConfig
    db: AppDatabase
    taskEvents: TaskEventBus
    taskWorker: TaskWorker
  }
}

const app = Fastify({
  logger: true,
  trustProxy: appConfig.trustedProxies,
  bodyLimit: 4 * 1024 * 1024 * 1024,
})

// Importing appConfig completes both credential checks first. Database checks
// must finish before media maintenance, task workers, routes, or recovery start.
app.decorate('config', appConfig)
// Browser resources stay local. The server still checks for application
// updates and contacts the providers explicitly configured by the operator.
app.addHook('onSend', async (_request, reply, payload) => {
  if (String(reply.getHeader('content-type') ?? '').startsWith('text/html')) {
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'")
    reply.header('X-DNS-Prefetch-Control', 'off')
    reply.header('Referrer-Policy', 'no-referrer')
  }
  return payload
})
if (process.env.PICTELIER_DATA_PREFLIGHT_FAILED === '1') {
  const { pauseForStartupFailure } = await import('./startupConfiguration.js')
  await pauseForStartupFailure([{
    zh: '数据目录或 SQLite 文件未通过读写及文件类型检查，未打开数据库。',
    en: 'Data directory or SQLite file access/type checks failed. No database was opened.',
  }], appConfig, 'database_open')
}
app.decorate('db', await initializeStartupDatabase(appConfig))
recoverInterruptedMaintenance(app)

for (const dir of [
  appConfig.dataDir,
  appConfig.backupsDir,
  appConfig.backupImportsDir,
  appConfig.mediaDir,
  appConfig.uploadsDir,
  appConfig.masksDir,
  appConfig.outputsDir,
  appConfig.thumbsDir,
]) {
  fs.mkdirSync(dir, { recursive: true })
}

const inputStorage = await deduplicateStoredInputImages(app.db, appConfig.mediaDir)
if (inputStorage.scanned || inputStorage.missing || inputStorage.skipped || inputStorage.recoveredTemporaryLinks) {
  app.log.info(inputStorage, '已检查历史输入图并合并重复文件')
}
try {
  const removed = await cleanupDeletedTaskMediaDirectories(appConfig.mediaDir, (taskId) => app.db.taskExists(taskId))
  if (removed) app.log.info({ removed }, '已清理已删除任务遗留的空目录')
} catch (error) {
  app.log.warn({ err: error }, '清理历史任务空目录失败')
}
app.decorate('taskEvents', new TaskEventBus())
app.decorate('taskWorker', new TaskWorker(app.db, app.taskEvents, {
  appSecret: appConfig.appSecret,
  mediaDir: appConfig.mediaDir,
  referenceBasePath: appConfig.referenceBasePath,
  outputsDir: appConfig.outputsDir,
  thumbsDir: appConfig.thumbsDir,
  maxConcurrentTasks: app.db.getDistributionSettings().maxConcurrentTasks,
}))

if (appConfig.accessLogVerbose) {
  app.addHook('onRequest', async (request) => {
    if (appConfig.accessLogMediaOnly && !request.url.startsWith(`${appConfig.mediaBasePath}/media/`)
      && !request.url.startsWith(`${appConfig.referenceBasePath}/references/`)) return

    request.log.info({
      type: 'access-request',
      method: request.method,
      url: request.url,
      ip: request.ip,
      hostname: request.hostname,
      cfConnectingIp: request.headers['cf-connecting-ip'] ?? null,
      xForwardedFor: request.headers['x-forwarded-for'] ?? null,
      xRealIp: request.headers['x-real-ip'] ?? null,
      cfRay: request.headers['cf-ray'] ?? null,
      userAgent: request.headers['user-agent'] ?? null,
      referer: request.headers.referer ?? null,
      range: request.headers.range ?? null,
      accept: request.headers.accept ?? null,
    }, '访问开始')
  })

  app.addHook('onResponse', async (request, reply) => {
    if (appConfig.accessLogMediaOnly && !request.url.startsWith(`${appConfig.mediaBasePath}/media/`)
      && !request.url.startsWith(`${appConfig.referenceBasePath}/references/`)) return

    request.log.info({
      type: 'access-response',
      method: request.method,
      url: request.url,
      ip: request.ip,
      statusCode: reply.statusCode,
      responseTimeMs: reply.elapsedTime,
      contentLength: reply.getHeader('content-length') ?? null,
    }, '访问结束')
  })
}

const backupRoutes = new Set(['import', 'import-from-server', 'merge', 'merge-from-server', 'export/start'].map(name => `${appConfig.apiBasePath}/api/admin/data/${name}`))
backupRoutes.add(`${appConfig.apiBasePath}/api/admin/instance-sync/start`)
app.addHook('preHandler', async (request, reply) => {
  const maintenance = getBackupJobState(app)
  const isReadOnlyMethod = request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS'
  const route = request.routeOptions.url ?? ''
  const syncing = maintenance.active && maintenance.operation?.startsWith('instance_sync_') && !storageLock.active
  const isMaintenanceExempt = route === `${appConfig.apiBasePath}/api/auth/admin/login`
    || (syncing && route === `${appConfig.apiBasePath}/api/auth/code/login`)
    || (syncing && maintenance.operation === 'instance_sync_send' && route === `${appConfig.apiBasePath}/api/admin/instance-sync/policy`)
    || (syncing && maintenance.operation === 'instance_sync_send' && route === `${appConfig.apiBasePath}/api/admin/instance-sync/upload-limit`)
    || route === `${appConfig.apiBasePath}/api/auth/logout`
    || route === `${appConfig.apiBasePath}/api/admin/data/stop`
    || route === `${appConfig.apiBasePath}/api/admin/instance-sync/stop`
    || route === `${appConfig.apiBasePath}/api/admin/instance-sync/cancel-reservation`
    || (route === `${appConfig.apiBasePath}/api/admin/instance-sync/source-pause` && maintenance.operation === 'instance_sync_send')
    || (route === `${appConfig.apiBasePath}/api/admin/instance-sync/revoke` && maintenance.operation === 'instance_sync_send')
  if (maintenance.active && route === `${appConfig.apiBasePath}/api/admin/data/export/start`) {
    return reply.code(409).send({ code: 'BACKUP_BUSY', message: '已有维护操作先开始，本次备份已取消，未加入队列' })
  }

  if ((maintenance.active || storageLock.active) && !isReadOnlyMethod && !isMaintenanceExempt) {
    reply.code(503).header('Retry-After', '3')
    return reply.send({ message: getMaintenanceMessage() })
  }
  if (!isReadOnlyMethod && !isMaintenanceExempt && !backupRoutes.has(route)) trackWrite(app, request, reply.raw)

  if (!request.url.startsWith(`${appConfig.mediaBasePath}/media/`)) return

  reply.header('Cache-Control', 'private, no-store')
  reply.header('Vary', 'Cookie')

  const url = new URL(request.url, 'http://local')
  const relativePath = decodeURIComponent(url.pathname.slice(`${appConfig.mediaBasePath}/media/`.length))
  const image = app.db.getTaskImageByFilePath(relativePath)
  if (!image) {
    reply.code(404)
    return reply.send({ message: '图片不存在' })
  }

  if (image.mimeType === 'image/svg+xml') {
    reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    reply.header('X-Content-Type-Options', 'nosniff')
  }
  const auth = await getAuthContext(app, request)
  if (!auth) {
    reply.code(401)
    return reply.send({ message: '请先登录' })
  }

  if (!canAccessTask(auth, image)) {
    reply.code(403)
    return reply.send({ message: '无权访问该图片' })
  }
})

const syncGateway = createSyncGateway(app)
await app.register(cors, {
  origin: appConfig.corsOrigin === '*' ? true : appConfig.corsOrigin,
})

await app.register(multipart, {
  limits: {
    fileSize: 4 * 1024 * 1024 * 1024,
    files: 32,
  },
})

await app.register(fastifyStatic, {
  root: appConfig.mediaDir,
  prefix: `${appConfig.mediaBasePath}/media/`,
  cacheControl: false,
  setHeaders: (response) => {
    response.header('Cache-Control', 'private, no-store')
    response.header('Vary', 'Cookie')
  },
})

const webIndexPath = path.join(appConfig.webDistDir, 'index.html')
const webIndexHtml = fs.existsSync(webIndexPath)
  ? renderWebIndexHtml(fs.readFileSync(webIndexPath, 'utf8'), appConfig)
  : null
if (webIndexHtml) {
  await app.register(fastifyStatic, {
    root: path.join(appConfig.webDistDir, 'assets'),
    prefix: `${appConfig.assetsBasePath}/assets/`,
    decorateReply: false,
    wildcard: false,
    index: false,
    maxAge: 31536000000,
    immutable: true,
  })

  await app.register(fastifyStatic, {
    root: appConfig.webDistDir,
    prefix: `${appConfig.basePath}/`,
    decorateReply: false,
    wildcard: false,
    globIgnore: ['**/index.html', 'assets/**', '**/assets/**'],
    index: false,
    setHeaders: (res, filePath) => {
      const filename = path.basename(filePath)
      if (filename === 'agent.md') {
        res.header('Content-Type', 'text/markdown; charset=utf-8')
        res.header('Cache-Control', 'no-cache')
        res.header('X-Content-Type-Options', 'nosniff')
        return
      }
      if (filename === 'index.html' || filename === 'sw.js' || filename === 'manifest.webmanifest') {
        res.header('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate')
        return
      }

      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.header('Cache-Control', 'public, max-age=31536000, immutable')
      }
    },
  })

  app.get(`${appConfig.basePath}/index.html`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate')
    return reply.type('text/html; charset=utf-8').send(webIndexHtml)
  })

  app.get(`${appConfig.basePath}/`, { exposeHeadRoute: false }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate')
    return reply.type('text/html; charset=utf-8').send(webIndexHtml)
  })
}

const { syncServerPath } = syncGateway
if (appConfig.basePath && appConfig.basePath !== syncServerPath) app.get(appConfig.basePath, async (_request, reply) => reply.redirect(`${appConfig.basePath}/`))

app.get(`${appConfig.healthBasePath}/health/`, async () => ({ ok: true, now: new Date().toISOString() }))

app.get(`${appConfig.healthBasePath}/health`, async () => ({
  ok: true,
  now: new Date().toISOString(),
}))

await app.register(publicReferenceRoutes)
await app.register(authRoutes, { prefix: appConfig.apiBasePath })
await app.register(settingsRoutes, { prefix: appConfig.apiBasePath, syncGateway })
await app.register(taskRoutes, { prefix: appConfig.apiBasePath })
await app.register(metaRoutes, { prefix: appConfig.apiBasePath })

if (webIndexHtml) {
  app.get(`${appConfig.basePath}/*`, async (request, reply) => {
    const accept = request.headers.accept ?? ''
    const requestPath = new URL(request.url, 'http://local').pathname
    const localPath = requestPath.slice(appConfig.basePath.length)
    const backendRoots = [
      `${appConfig.apiBasePath}/api`,
      `${appConfig.mediaBasePath}/media`,
      `${appConfig.referenceBasePath}/references`,
      `${appConfig.healthBasePath}/health`,
      syncServerPath,
      `${appConfig.assetsBasePath}/assets`,
    ]
    const isBackendPath = backendRoots.some((root) => requestPath === root || requestPath.startsWith(`${root}/`))
    if (isBackendPath || /^\/(api|media|references|health|syncserver)(\/|$)/.test(localPath) || /(?:^|\/)assets(?:\/|$)/.test(requestPath) || !accept.includes('text/html')) {
      return reply.code(404).send({ message: '未找到资源' })
    }
    reply.header('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate')
    return reply.type('text/html; charset=utf-8').send(webIndexHtml)
  })
}

for (const task of app.db.listActiveTasks()) {
  app.taskWorker.enqueue(task.id)
}

// 启动后自动重拉 Kie 网络失败任务（兼容已落库 taskId / 结果 URL 的历史失败单）
storageLock.recoveries++
void recoverKieNetworkFailedTasks({
  pool: app.taskWorker.pool,
  db: app.db,
  taskEvents: app.taskEvents,
  appSecret: appConfig.appSecret,
  mediaDir: appConfig.mediaDir,
  outputsDir: appConfig.outputsDir,
  thumbsDir: appConfig.thumbsDir,
  limit: 300,
}).then((result) => {
  app.log.info({
    type: 'kie-failed-recover',
    total: result.total,
    recovered: result.recovered,
    skipped: result.skipped,
    failed: result.failed,
    items: result.items,
  }, 'Kie 网络失败任务恢复完成')
}).catch((error) => {
  app.log.error({ err: error }, 'Kie 网络失败任务恢复异常')
}).finally(() => { storageLock.recoveries-- })

app.setErrorHandler((error, request, reply) => {
  const sync = request.url.startsWith(`${appConfig.apiBasePath}/api/admin/instance-sync/`)
  if (!sync) app.log.error(error)
  const declaredStatus = error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : 0
  const statusCode = declaredStatus >= 400 && declaredStatus <= 599 ? declaredStatus : reply.statusCode >= 400 ? reply.statusCode : 400
  if (sync && (error instanceof SyntaxError || (error instanceof Error && ('code' in error || error.name === 'ZodError')))) {
    return reply.code(statusCode).send({ message: '同步槽位参数无效' })
  }
  reply.code(statusCode).send({
    message: error instanceof Error ? error.message : '未知错误',
  })
})

await app.listen({
  port: appConfig.port,
  host: appConfig.host,
})
