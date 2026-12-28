import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { planArchive, type ArchivePart } from './archiveWriter.js'
import { hashFile } from './videoApi.js'

type Media = { filePath: string; bytes: number; sha256: string }
const indexSchema = z.object({
  kind: z.literal('admin_split_backup_index'), version: z.literal(1), incremental: z.literal(true),
  backupId: z.string(),
  parts: z.array(z.object({ name: z.string(), bytes: z.number(), sha256: z.string(), fileCount: z.number() })),
  files: z.array(z.object({ partName: z.string(), filePath: z.string(), bytes: z.number(), sha256: z.string() })),
})

async function lastIndex(root: string, signal: AbortSignal) {
  const dirs = (await fs.readdir(root, { withFileTypes: true }))
    .filter(d => d.isDirectory() && /^pictelier-full-backup-\d{13}$/.test(d.name)).map(d => d.name).sort().reverse()
  for (const id of dirs) {
    signal.throwIfAborted()
    const file = path.join(root, id, `${id}.index.json`)
    try {
      if (!(await fs.lstat(file)).isFile()) continue
      const index = indexSchema.parse(JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal })))
      if (index.backupId === id) return index
    } catch { signal.throwIfAborted() } // An incomplete snapshot is never a prerequisite.
  }
}

// A dedicated first volume keeps changed settings and timestamps from
// invalidating any media. Preserve old part boundaries when new tasks arrive.
export async function planIncremental<T extends Media>(root: string, id: string, files: T[],
  textFiles: { name: string; content: string }[], signal: AbortSignal) {
  const parts: ArchivePart<T>[] = []
  const pending = new Map(files.map(file => [file.filePath, file]))
  if (pending.size !== files.length) throw new Error('媒体路径重复，请核对任务数据')
  let totalBytes = 0
  let totalFiles = 0
  function add(batch: T[], prior?: ArchivePart<T>['prior']) {
    const texts = parts.length ? [] : textFiles
    const name = `${id}.part-${String(parts.length + 1).padStart(3, '0')}.zip`
    parts.push({ name, files: batch, textFiles: texts, beforeFiles: totalFiles, beforeBytes: totalBytes, prior })
    totalFiles += batch.length + texts.length
    for (const text of texts) totalBytes += Buffer.byteLength(text.content)
    for (const file of batch) totalBytes += file.bytes
  }
  add([])
  const old = await lastIndex(root, signal)
  if (old) {
    const groups = new Map<string, Media[]>()
    for (const file of old.files) {
      const group = groups.get(file.partName) ?? []
      group.push(file)
      groups.set(file.partName, group)
    }
    for (const [i, part] of old.parts.entries()) {
      if (!i || part.name !== `${old.backupId}.part-${String(i + 1).padStart(3, '0')}.zip`) continue
      const group = groups.get(part.name)
      if (!group || group.length !== part.fileCount || new Set(group.map(f => f.filePath)).size !== group.length) continue
      if (!group.every(f => {
        const next = pending.get(f.filePath)
        return next && /^[a-f0-9]{64}$/.test(f.sha256) && f.sha256 === next.sha256 && f.bytes === next.bytes
      })) continue
      add(group.map(f => pending.get(f.filePath)!), { path: path.join(root, old.backupId, part.name), bytes: part.bytes, sha256: part.sha256 })
      for (const file of group) pending.delete(file.filePath)
    }
  }
  const remaining = [...pending.values()]
  // Bound rewrite amplification for edits/deletions, also for many tiny files.
  for (let start = 0; start < remaining.length; start += 1024) {
    const batch = remaining.slice(start, start + 1024)
    const { splitPlan } = planArchive(id, batch, [], 256 * 1024 * 1024)
    if (splitPlan) for (const part of splitPlan.parts) add(part.files)
    else add(batch)
  }
  return { totalBytes, totalFiles, splitPlan: { parts, totalBytes, totalFiles } }
}

// Link only regular, immutable content. Verify the linked inode itself. No
// hard-link support or a stale/corrupt source simply falls back to writing it.
export async function reuseVerifiedFile(source: string, target: string, expected: { bytes: number; sha256?: string }, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!expected.sha256 || !/^[a-f0-9]{64}$/i.test(expected.sha256)) return false
  let linked = false
  try {
    const stat = await fs.lstat(source)
    if (!stat.isFile() || stat.size !== expected.bytes || await fs.realpath(source) !== path.resolve(source)) return false
    await fs.link(source, target)
    linked = true
    if ((await fs.lstat(target)).isFile() && await hashFile(target, signal) === expected.sha256.toLowerCase()) return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error
  }
  if (linked) await fs.unlink(target)
  signal.throwIfAborted()
  return false
}
