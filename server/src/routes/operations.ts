import crypto from 'node:crypto'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAdmin } from '../lib/auth.js'
import { paused, receiving } from '../lib/submissions.js'
import { appendManagementOperationLog, getBackupJobState, storageLock } from '../lib/maintenance.js'
import { planSchema, planStorage, executeStorage, storageStats, type StorageOptions } from '../lib/storagePlan.js'

type Pending = { token: string; expires: number; options: StorageOptions; digest: string }
const digest = (items: unknown) => crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex')

export function registerOperations(app: FastifyInstance, lan: (r: FastifyRequest, p: FastifyReply) => void, exporting: () => boolean) {
  const plans = new Map<string, Pending>()
  const admin = async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await requireAdmin(app, request, reply)
    lan(request, reply)
    reply.header('Cache-Control', 'no-store')
    return auth.sessionId
  }
  const status = () => {
    const { runningCount, pendingCount } = app.taskWorker.getSnapshot()
    const counts = app.db.sqlite.prepare(`SELECT COUNT(*) active, COALESCE(SUM(status='downloading'),0) downloading
      FROM tasks WHERE status IN ('queued','submitted','processing','downloading')`).get() as { active: number; downloading: number }
    const stopped = paused(app)
    const busy = storageLock.active || !!storageLock.recoveries || exporting() || getBackupJobState(app).active
    return { paused: stopped, busy, uploading: receiving.size, running: Math.max(0, runningCount - counts.downloading),
      queued: pendingCount, downloading: counts.downloading,
      ready: stopped && !busy && !counts.active && !runningCount && !pendingCount && !receiving.size }
  }
  app.get('/api/admin/operations', async (request, reply) => {
    await admin(request, reply)
    return status()
  })
  app.put('/api/admin/operations', async (request, reply) => {
    await admin(request, reply)
    const body = z.object({ paused: z.boolean() }).strict().parse(request.body)
    app.db.setAppSetting('pause_submissions', body.paused)
    appendManagementOperationLog(app, { operation: 'drain', status: 'completed', createdAt: new Date().toISOString(),
      title: body.paused ? '暂停接收新任务' : '已恢复接收任务', detail: '不影响已入队的任务和图库访问' })
    return status()
  })
  app.get('/api/admin/storage', async (request, reply) => {
    await admin(request, reply)
    return storageStats(app)
  })
  app.post('/api/admin/storage/preview', async (request, reply) => {
    const session = await admin(request, reply)
    const options = planSchema.parse(request.body)
    const items = await planStorage(app, options)
    const token = crypto.randomUUID()
    for (const [key, entry] of plans) if (Date.now() >= entry.expires) plans.delete(key)
    plans.set(session, { token, options, digest: digest(items), expires: Date.now() + 300000 })
    return { token, names: items.map(i => i.name), bytes: options.action === 'thumbnails' ? 0 :
      items.reduce((sum, item) => sum + item.files.reduce((n, f) => n + (f.links === 1 ? f.size : 0), 0), 0) }
  })
  app.post('/api/admin/storage/confirm', async (request, reply) => {
    const session = await admin(request, reply)
    const { token } = z.object({ token: z.string().uuid() }).strict().parse(request.body)
    const plan = plans.get(session)
    if (!plan || token !== plan.token || Date.now() >= plan.expires) return reply.code(409).send({ message: '预览已失效，请重新检查' })
    if (!status().ready) return reply.code(409).send({ message: '请先暂停接收新任务并等待队列清空' })
    plans.delete(session)
    storageLock.active = true
    const log = (detail: string, failed = false) => appendManagementOperationLog(app, { operation: 'storage',
      title: `存储管理 · ${plan.options.action}`, detail, status: failed ? 'failed' : 'completed', createdAt: new Date().toISOString() })
    try {
      const items = await planStorage(app, plan.options)
      if (digest(items) !== plan.digest) return reply.code(409).send({ message: '候选项发生变化，请重新预览' })
      const result = await executeStorage(app, plan.options.action, items)
      log(`已处理 ${result.completed} 项，跳过 ${result.skipped} 项，释放 ${result.released} 字节`, !!result.skipped)
      return result
    } catch (error) { log('操作中断，请重新预览后核对', true); throw error }
    finally { storageLock.active = false }
  })
}
