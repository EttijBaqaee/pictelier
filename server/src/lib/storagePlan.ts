import fs from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import unzipper from 'unzipper'
import { validMedia } from './videoWorker.js'
import { cleanupEmptyTaskMediaDirectories } from './mediaCleanup.js'
import { getBackupJobState } from './maintenance.js'

const day = 86400000
export const planSchema = z.object({
  action: z.enum(['orphans', 'backups', 'history', 'thumbnails']),
  days: z.number().int().min(1).max(3650).default(30),
  before: z.string().datetime().optional(),
  owner: z.string().min(1).max(128).optional(),
}).strict()
export type StorageOptions = z.infer<typeof planSchema>
type FileEntry = { file: string; size: number; stamp: string; modified: number; links: number }
type Candidate = { id: string; name: string; version?: string; files: FileEntry[]; ownerKind?: string; ownerId?: string }
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const ownedFile = /^(?:output-)?[\da-f-]+\.(?:webp|gif|jpg|jpeg|avif|png|svg|mp4|bin)$|^output-1\.mp4\.[a-f\d-]+\.part$/i
const backupName = /^pictelier-full-backup-\d{13}$/

// A newer empty directory, interrupted write or partial split export must not
// displace the most recent complete backup. Inspect metadata, not media bodies.
async function structuredBackup(id: string, group: FileEntry[]) {
  try {
    const byName = new Map(group.map(file => [path.basename(file.file), file]))
    const single = byName.get(`${id}.zip`)
    if (single && group.length === 1) {
      const archive = await unzipper.Open.file(single.file)
      return archive.files.some(entry => entry.path === 'manifest.json')
    }
    const index = byName.get(`${id}.index.json`)
    // Skip very large indexes rather than loading unbounded data in a preview.
    if (!index || index.size > 16 * 1024 * 1024 || group.length < 2) return false
    const meta = JSON.parse(await fs.readFile(index.file, 'utf8'))
    if (meta?.kind !== 'admin_split_backup_index' || meta.backupId !== id || !Array.isArray(meta.parts)
      || meta.parts.length !== group.length - 1) return false
    for (const [i, part] of meta.parts.entries()) {
      const expected = `${id}.part-${String(i + 1).padStart(3,'0')}.zip`
      const file = byName.get(expected)
      if (part.name !== expected || !file || file.size !== part.bytes) return false
      const archive = await unzipper.Open.file(file.file)
      if (!i && !archive.files.some(entry => entry.path === 'manifest.json')) return false
    }
    return true
  } catch { return false }
}

async function fileInfo(root: string, rel: string): Promise<FileEntry | null> {
  if (!rel || rel.split(/[\\/]/).some(segment => !segment || segment === '..' || segment === '.')) return null
  const file = path.resolve(root, rel)
  if (!file.startsWith(path.resolve(root) + path.sep)) return null
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || await fs.realpath(file) !== file) return null
    return { file, size: stat.size, modified: stat.mtimeMs, links: stat.nlink, stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function* files(root: string, prefix = '', depth = 0): AsyncGenerator<FileEntry> {
  const dir = path.resolve(root, prefix)
  if (await fs.realpath(dir) !== dir || depth > 5) return
  const iterator = await fs.opendir(dir)
  for await (const entry of iterator) {
    const rel = path.join(prefix, entry.name)
    if (entry.isDirectory()) yield* files(root, rel, depth + 1)
    if (entry.isFile()) {
      const item = await fileInfo(root, rel)
      if (item) yield item
    }
  }
}

export async function storageStats(app: FastifyInstance) {
  const disk = await fs.statfs(app.config.dataDir)
  const media = app.db.sqlite.prepare(`SELECT kind, COUNT(*) count, SUM(bytes) bytes FROM task_images GROUP BY kind`).all()
  const owners = app.db.sqlite.prepare(`SELECT u.id, u.name, COUNT(DISTINCT t.id) tasks, COALESCE(SUM(i.bytes),0) bytes
    FROM usage_codes u LEFT JOIN tasks t ON t.owner_usage_code_id=u.id LEFT JOIN task_images i ON t.id=i.task_id
    GROUP BY u.id ORDER BY bytes DESC`).all()
  let backups = 0
  for await (const item of files(app.config.backupsDir)) backups += item.size
  return { media, owners, backups, free: disk.bavail * disk.bsize, capacity: disk.blocks * disk.bsize }
}

export async function planStorage(app: FastifyInstance, options: StorageOptions) {
  const { mediaDir, backupsDir } = app.config
  const items: Candidate[] = []
  const before = Date.now() - options.days * day
  const limit = 200
  if (options.action === 'orphans') {
    for (const category of ['uploads','masks','outputs','thumbs']) {
      for await (const entry of files(mediaDir, category)) {
        const rel = path.relative(mediaDir, entry.file).split(path.sep).join('/')
        const [,id,name,...rest] = rel.split('/')
        if (!uuid.test(id) || !ownedFile.test(name) || rest.length || entry.modified >= before || app.db.getTaskImageByFilePath(rel)) continue
        items.push({ id: rel, name: rel, files: [entry] })
        if (items.length >= limit) return items
      }
    }
  } else if (options.action === 'backups') {
    const roots = (await fs.readdir(backupsDir, { withFileTypes: true })).filter(e => e.isDirectory() && backupName.test(e.name))
      .map(e => e.name).sort().reverse()
    let protectedNewest = false
    for (const id of roots) {
      const entries = await fs.readdir(path.join(backupsDir, id), { withFileTypes: true })
      const expected = new RegExp(`^${id}(?:\\.index\\.json|(?:\\.part-\\d+)?\\.zip)$`)
      if (!entries.length || entries.some(e => !e.isFile() || !expected.test(e.name))) continue
      const group = []
      for (const entry of entries) {
        const file = await fileInfo(backupsDir, path.join(id, entry.name))
        if (file) group.push(file)
      }
      if (group.length !== entries.length || !await structuredBackup(id, group)) continue
      if (!protectedNewest) { protectedNewest = true; continue }
      if (Number(id.slice(-13)) >= before || group.some(file => file.modified >= before) || getBackupJobState(app).filePath?.includes(id)) continue
      items.push({ id, name: id, files: group.sort((a,b) => a.file.localeCompare(b.file)) })
      if (items.length >= limit) break
    }
  } else if (options.action === 'history') {
    if (!options.before || Date.parse(options.before) > Date.now() || !options.owner) throw Object.assign(new Error('请选择过去的日期和所有者'), { statusCode: 400 })
    const owner = options.owner === 'admin' ? "owner_kind = 'admin'" : "owner_kind = 'usage_code' AND owner_usage_code_id = ?"
    const args = options.owner === 'admin' ? [] : [options.owner]
    const tasks = app.db.sqlite.prepare(`SELECT id,created_at day,updated_at version FROM tasks WHERE ${owner}
      AND created_at < ? AND is_favorite=0 AND is_archived=0 AND status IN ('succeeded','failed','canceled')
      AND current_step NOT IN ('partial','interrupted') AND NOT (status='failed' AND EXISTS (
        SELECT 1 FROM task_images WHERE task_id=tasks.id AND kind IN ('output','video_output')))
      ORDER BY created_at,id LIMIT ?`).all(...args, options.before, limit) as Array<{id:string;day:string;version:string}>
    for (const task of tasks) {
      const group: FileEntry[] = []
      for (const image of app.db.listTaskImages(task.id)) {
        const rel = image.filePath.replaceAll('\\','/')
        if (app.db.sqlite.prepare(`SELECT 1 FROM task_images WHERE replace(file_path,char(92),'/')=? AND task_id<>? LIMIT 1`).get(rel, task.id)) continue
        const file = await fileInfo(mediaDir, rel)
        if (file) group.push(file)
      }
      items.push({ id: task.id, version: task.version, name: `${task.day.slice(0,10)} · ${task.id}`, files: group,
        ownerKind: options.owner === 'admin' ? 'admin' : 'usage_code', ownerId: args[0] })
    }
  } else {
    const rows = app.db.sqlite.prepare(`SELECT DISTINCT task_id id FROM task_images WHERE kind IN ('output','video_output') ORDER BY task_id`)
      .all() as Array<{id:string}>
    for (const {id} of rows) {
      const images = app.db.listTaskImages(id)
      for (const output of images.filter(i => i.kind === 'output' || i.kind === 'video_output')) {
        const thumb = images.find(i => {
          if (i.kind !== 'thumb') return false
          try { const m = JSON.parse(i.metadataJson || '{}'); return (m.imageId ?? m.videoId) === output.id } catch { return false }
        })
        const prev = thumb && await fileInfo(mediaDir, thumb.filePath)
        if (prev && thumb && await validMedia(prev.file, thumb)) continue
        if (!uuid.test(id) || !uuid.test(output.id)) continue
        const source = await fileInfo(mediaDir, output.filePath)
        const dest = path.join(app.config.thumbsDir, id, output.kind === 'video_output' ? 'output-1.jpg' : `output-${output.id}.webp`)
        if (await fs.realpath(app.config.thumbsDir) !== app.config.thumbsDir) continue
        const parent = await fs.lstat(path.dirname(dest)).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err })
        if (parent && !parent.isDirectory()) continue
        const target = await fs.lstat(dest).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err })
        if (target && (!target.isFile() || target.nlink !== 1 || prev?.file !== dest)) continue
        if (source && await validMedia(source.file, output)) {
          items.push({ id: output.id, name: output.filePath, version: id, files: [source] })
        }
        if (items.length >= limit) return items
      }
    }
  }
  return items
}

export async function executeStorage(app: FastifyInstance, action: StorageOptions['action'], items: Candidate[]) {
  const root = action === 'backups' ? app.config.backupsDir : app.config.mediaDir
  let completed = 0, skipped = 0, released = 0
  for (const item of items) {
    try {
      if (action === 'thumbnails') {
        const record = app.db.listTaskImages(item.version!).find(f => f.id === item.id)
        if (!record || !await app.taskWorker.repairThumbnail(record)) { skipped++; continue }
      } else {
        if (action === 'history') {
          const deleted = app.db.sqlite.prepare(`DELETE FROM tasks WHERE id=? AND updated_at=? AND is_favorite=0 AND is_archived=0
            AND status IN ('succeeded','failed','canceled') AND current_step NOT IN ('partial','interrupted')`).run(item.id,item.version)
          if (!deleted.changes) { skipped++; continue }
          app.taskEvents.emitDeleted(item.id, { ownerKind: item.ownerKind!, ownerUsageCodeId: item.ownerId ?? null })
        }
        for (const entry of item.files) {
          const rel = path.relative(root, entry.file).split(path.sep).join('/')
          const now = await fileInfo(root, rel)
          if (!now || now.stamp !== entry.stamp || (action !== 'backups' && app.db.getTaskImageByFilePath(rel))) continue
          await fs.unlink(now.file)
          if (now.links === 1) released += now.size
        }
        if (action === 'backups') await fs.rmdir(path.join(root, item.id))
        if (action === 'history') await cleanupEmptyTaskMediaDirectories(root, item.id)
      }
      completed++
    } catch (err) { skipped++; app.log.warn({ err, action }, '存储操作未全部完成') }
  }
  return { completed, skipped, released }
}
