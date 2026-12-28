import type { FastifyInstance } from 'fastify'
import type { MultipartFile } from '@fastify/multipart'
import path from 'node:path'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import { cleanupEmptyTaskMediaDirectories } from './mediaCleanup.js'
import { deduplicateInputImageFile } from './inputImageStorage.js'
import { getBackupJobState } from './maintenance.js'

const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif' }
const error = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })
export const paused = (app: FastifyInstance) => app.db.getAppSetting<boolean>('pause_submissions') === true
export const receiving = new Set<string>()

// A fresh random directory per attempt, including concurrent retries. Files have
// no public DB record until the task, its reservation and the receipt all commit.
export class Submission {
  readonly id = crypto.randomUUID()
  private readonly paths: string[] = []
  private bytes = 0
  private committed = false
  constructor(private readonly app: FastifyInstance) { receiving.add(this.id) }

  async stream(part: MultipartFile) {
    const { app, id } = this
    const fieldname = part.fieldname
    const mimetype = part.mimetype || 'application/octet-stream'
    const folder = ['mask','markup'].includes(fieldname) ? 'masks' : 'uploads'
    const fileId = crypto.randomUUID()
    const filePath = path.join(folder, id, fileId + (extensions[mimetype] ?? '.bin'))
    const absolutePath = path.join(app.config.mediaDir, filePath)
    await fs.mkdir(path.dirname(absolutePath), { recursive: true })
    const handle = await fs.open(absolutePath, 'wx')
    this.paths.push(absolutePath)
    const hash = crypto.createHash('sha256')
    let bytes = 0
    try {
      for await (const chunk of part.file) {
        bytes += chunk.length
        this.bytes += chunk.length
        if (this.bytes > app.config.uploadTotalBytes) throw error(413, '附件总大小超出限制')
        hash.update(chunk)
        await handle.writeFile(chunk)
      }
      if (part.file.truncated) throw error(413, '单个附件超出限制')
    } finally { await handle.close() }
    const sha256 = hash.digest('hex')
    if (folder === 'uploads') await deduplicateInputImageFile(app.db, app.config.mediaDir, filePath, { sha256, bytes })
      .catch(err => app.log.warn({ err, taskId: id }, '输入图文件去重未完成，保留独立文件'))
    return { fieldname, mimetype, absolutePath, filePath, fileId, sha256, bytes }
  }

  commit(owner: string, key: string | undefined, data: unknown, create: () => void) {
    const { app, id } = this
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex')
    const result = app.db.sqlite.transaction(() => {
      if (getBackupJobState(app).active) throw error(503, '服务器维护中，暂不接收新任务')
      if (key) {
        const previous = app.db.sqlite.prepare('SELECT task_id, fingerprint FROM task_submissions WHERE owner = ? AND submission_id = ?')
          .get(owner, key) as { task_id: string; fingerprint: string } | undefined
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw error(409, '提交标识已用于不同内容')
          return previous.task_id
        }
      }
      if (paused(app)) throw error(503, '服务器维护中，暂不接收新任务')
      create()
      if (key) app.db.sqlite.prepare('INSERT INTO task_submissions(owner,submission_id,fingerprint,task_id) VALUES (?,?,?,?)')
        .run(owner, key, fingerprint, id)
      return id
    }).immediate()
    this.committed = result === id
    return result
  }

  async close() {
    try {
      if (this.committed) return
      for (const file of this.paths) await fs.rm(file, { force: true }).catch(err => this.app.log.warn({ err }, '未完成的附件清理失败'))
      await cleanupEmptyTaskMediaDirectories(this.app.config.mediaDir, this.id).catch(err => this.app.log.warn({ err }, '清理空目录失败'))
    } finally { receiving.delete(this.id) }
  }
}
