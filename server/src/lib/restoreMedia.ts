import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, renameSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import path from 'node:path'

export class MediaRollbackError extends AggregateError {}

type MediaEntry = { filePath: string; bytes: number; sha256?: string }

export function groupBackupParts(manifest: MediaEntry[], parts: { name: string }[], files: (MediaEntry & { partName: string })[]) {
  const groups = new Map<string, MediaEntry[]>()
  for (const { name } of parts) {
    if (!/^[^/\\]+\.zip$/i.test(name) || groups.has(name)) throw new Error('备份分包名称无效或重复')
    groups.set(name, [])
  }
  const pending = new Map(manifest.map(item => [item.filePath, item]))
  for (const file of files) {
    const group = groups.get(file.partName)
    const item = pending.get(file.filePath)
    if (!group || !item || file.bytes !== item.bytes || file.sha256 !== item.sha256) {
      throw new Error(`分包索引与媒体清单不一致：${file.filePath}`)
    }
    group.push(item)
    pending.delete(file.filePath)
  }
  if (pending.size) throw new Error('分包索引缺少媒体文件')
  return groups
}

export async function extractMedia(source: Readable, destination: string, expected: MediaEntry, signal?: AbortSignal) {
  const digest = expected.sha256 && /^[0-9a-f]{64}$/i.test(expected.sha256) ? createHash('sha256') : null
  let bytes = 0
  // A stream can fail before createWriteStream has even opened the file. Own
  // the exclusive handle first and await its close before exposing a failure
  // to suffix cleanup, including a cut before the first byte of this file.
  const handle = await open(destination, 'wx')
  try {
    await pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length
        if (bytes > expected.bytes) throw new Error(`备份媒体大小不匹配：${expected.filePath}`)
        digest?.update(chunk)
        yield chunk
      }
    }, handle.createWriteStream(), { signal })
  } finally { await handle.close() }
  if (bytes !== expected.bytes) throw new Error(`备份媒体大小不匹配：${expected.filePath}`)
  if (digest && digest.digest('hex') !== expected.sha256?.toLowerCase()) {
    throw new Error(`备份媒体校验失败：${expected.filePath}`)
  }
}

// Keep the previous tree in the caller's fresh workspace until SQLite commits.
// Only metadata operations are synchronous here: don't yield to other requests
// between exposing the staged tree and committing (or rolling back) the DB.
export function commitRestoredMedia(mediaDir: string, staging: string, previous: string, commit: () => void) {
  const moves: Array<[string, string]> = []
  function move(from: string, to: string) {
    renameSync(from, to)
    moves.push([from, to])
  }
  function moveEntries(from: string, to: string) {
    for (const name of readdirSync(from)) move(path.join(from, name), path.join(to, name))
  }
  try {
    let keepRoot = false
    try {
      move(mediaDir, previous)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        // A mounted root can be immovable. Never copy over live files: move
        // each child independently, recording every completed operation.
        keepRoot = true
        mkdirSync(previous)
        moveEntries(mediaDir, previous)
      } else if (code !== 'ENOENT') throw error
    }
    if (keepRoot) moveEntries(staging, mediaDir)
    else move(staging, mediaDir)
    commit()
  } catch (error) {
    const failures = []
    for (const [from, to] of moves.reverse()) {
      try { renameSync(to, from) } catch (failure) { failures.push(failure) }
    }
    if (failures.length) {
      throw new MediaRollbackError([error, ...failures], `媒体回滚未完成，请保留并检查恢复目录：${path.dirname(previous)}`)
    }
    throw error
  }
}
