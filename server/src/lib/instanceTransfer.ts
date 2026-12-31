import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { extractMedia } from './restoreMedia.js'
import { reuseVerifiedFile } from './incrementalBackup.js'
import type { AppDatabase } from './db.js'
import { invalid, transferType } from './syncPairing.js'

export { transferType }
const maxManifest = 256 * 1024 * 1024
type Media = { bytes: number; sha256: string; filePath: string; taskId: string }
type Progress = (progress: { processedFiles: number; processedBytes: number; currentFilePath: string | null; message: string }) => void

// Keep the signed grant address intact. Only the discovery request and the
// duplicate-schedule comparison need the canonical homepage URL.
export function sourceHomeUrl(value: string) {
  let url: URL
  try { url = new URL(value.includes('://') ? value : `https://${value}`) } catch { throw invalid('来源地址无效') }
  if (!['http:', 'https:'].includes(url.protocol) || /[\s\\?#@]/.test(value) || url.username || url.password || !/^\/[A-Za-z0-9_./~-]*$/.test(url.pathname)) throw invalid('请输入不含凭据和查询参数的实例地址')
  url.pathname = url.pathname.replace(/\/+$/, '') + '/'
  return url
}

export function encodeManifest(manifest: { taskImages: Media[] }) {
  const json = Buffer.from(JSON.stringify(manifest))
  if (json.length > maxManifest) throw new Error('直连清单过大，请使用分卷备份')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(json.length)
  return [size, json]
}

const readFailures = { missing: '来源媒体文件缺失', access: '来源媒体读取权限不足', size: '来源媒体长度不符',
  path: '来源媒体路径无效', read: '来源媒体读取失败' }
export class MediaReadError extends Error {
  constructor(message: string, readonly kind: keyof typeof readFailures = 'read', readonly ordinal = 0) { super(message) }
  static fromWire(kind: unknown, ordinal: number) {
    const text = typeof kind === 'string' && Object.hasOwn(readFailures, kind) ? readFailures[kind as keyof typeof readFailures] : readFailures.read
    return new MediaReadError(Number.isSafeInteger(ordinal) && ordinal > 0 ? `${text} · 清单第 ${ordinal} 项` : text)
  }
}
export class MediaTruncated extends Error {}
export type WirePlan = { allFiles: number; allBytes: number; neededFiles: number; neededBytes: number; reusedFiles: number; skippedFiles: number }
export async function* sendMedia(files: Media[], root: string, signal: AbortSignal, progress: Progress, indexes?: number[], offset = 0) {
  let processedBytes = offset, processedFiles = 0
  for (const item of files) {
    signal.throwIfAborted()
    const file = path.resolve(root, item.filePath)
    const ordinal = (indexes?.[processedFiles] ?? processedFiles) + 1
    try {
      if (!file.startsWith(path.resolve(root) + path.sep) || await fs.realpath(file) !== file) throw new MediaReadError('来源媒体路径无效', 'path')
      const stat = await fs.lstat(file)
      if (!stat.isFile()) throw new MediaReadError('来源媒体不是普通文件', 'path')
      if (stat.size !== item.bytes) throw new MediaReadError(`来源媒体长度不符（清单 ${item.bytes} B，实际 ${stat.size} B）`, 'size')
      const start = processedFiles === 0 ? offset : 0
      let remaining = item.bytes - start
      for await (const chunk of createReadStream(file, { start, signal, highWaterMark: 128 * 1024 })) {
        remaining -= chunk.length
        if (remaining < 0) throw new MediaReadError('来源媒体长度不符', 'size')
        yield chunk
        processedBytes += chunk.length
        progress({ processedFiles, processedBytes, currentFilePath: null, message: '正在发送增量媒体' })
      }
      if (remaining) throw new MediaReadError('来源媒体长度不符', 'size')
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as NodeJS.ErrnoException)?.code
      const kind = error instanceof MediaReadError ? error.kind : code === 'ENOENT' ? 'missing'
        : code === 'EACCES' || code === 'EPERM' ? 'access' : 'read'
      const reason = error instanceof MediaReadError ? error.message : readFailures[kind]
      throw new MediaReadError(`${reason} · 清单第 ${ordinal} 项${code && /^[A-Z0-9_]+$/.test(code) ? ` · ${code}` : ''}`, kind, ordinal)
    }
    progress({ processedFiles: ++processedFiles, processedBytes, currentFilePath: null, message: '正在向其他实例传输数据' })
  }
}

async function openStream(response: Response, signal: AbortSignal) {
  if (!response.body || response.headers.get('content-type')?.split(';')[0] !== transferType) {
    await response.body?.cancel()
    throw new Error('来源同步协议不匹配')
  }
  const reader = response.body.getReader()
  // Control heartbeats may still succeed when a proxy stalls the data stream.
  // Bound each wait for network data, not the duration of a healthy transfer.
  async function readChunk() {
    let stalled = false
    const timer = setTimeout(() => {
      stalled = true
      void reader.cancel().catch(() => undefined)
    }, 75_000).unref()
    try {
      const next = await reader.read()
      if (stalled) throw new MediaTruncated('同步数据流超时')
      return next
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof MediaTruncated) throw error
      throw new MediaTruncated('来源媒体流连接中断')
    } finally { clearTimeout(timer) }
  }
  let chunk: Uint8Array = new Uint8Array()
  async function* take(bytes: number, report?: (bytes: number) => void) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('传输长度无效')
    while (bytes) {
      signal.throwIfAborted()
      if (!chunk.length) {
        const next = await readChunk()
        if (next.done) throw new MediaTruncated(`来源数据传输不完整，缺少 ${bytes} B`)
        chunk = next.value
      }
      const piece = chunk.subarray(0, bytes)
      chunk = chunk.subarray(piece.length)
      bytes -= piece.length
      report?.(piece.length)
      yield piece
    }
  }
  async function buffer(length: number) {
    const result = Buffer.alloc(length)
    let offset = 0
    for await (const piece of take(length)) {
      result.set(piece, offset)
      offset += piece.length
    }
    return result
  }
  async function end() {
    if (chunk.length || !(await readChunk()).done) throw new Error('来源传输存在多余数据')
  }
  return { take, buffer, end, close: () => reader.cancel().catch(() => undefined) }
}

export async function readManifest(response: Response, signal: AbortSignal, digest?: (value: string) => void) {
  const { buffer, end, close } = await openStream(response, signal)
  try {
    const length = (await buffer(4)).readUInt32BE()
    if (!length || length > maxManifest) throw new Error('来源清单大小无效')
    const raw = await buffer(length)
    await end()
    const manifest: unknown = JSON.parse(raw.toString('utf8'))
    digest?.(createHash('sha256').update(raw).digest('hex'))
    return manifest
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof MediaTruncated) throw error
    throw new Error('无法读取来源清单，传输可能已中断')
  } finally { await close() }
}

export type DeltaTransfer = {
  manifest: unknown
  requestMedia: (indexes: number[], retry?: boolean, offset?: number) => Promise<Response>
  renew?: (ordinal: number) => Promise<void>
  announce?: (plan: WirePlan) => Promise<void>
  wire?: (files: number, bytes: number, retry: number) => void
  canRetry?: boolean
  canResume?: boolean
  save: AbortSignal
  ready: Set<string>
  notify: (count: number) => void
}

// Only fresh task paths are present in paths. Reuse one verified inode per
// digest, but never share a database row, URL or owner between references.
export async function stageDelta(db: AppDatabase, mediaDir: string, transfer: DeltaTransfer, files: Media[],
  paths: Map<string, string>, root: string, progress: Progress, signal: AbortSignal) {
  const pending = new Map<string, number>()
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.filePath) || !/^[a-f0-9]{64}$/i.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error('来源媒体路径或摘要无效')
    seen.add(file.filePath)
    if (paths.has(file.filePath)) pending.set(file.taskId, (pending.get(file.taskId) ?? 0) + 1)
  }
  const known = db.sqlite.prepare('SELECT file_path AS path FROM task_images WHERE sha256 = ? AND bytes = ?')
  const verified = new Map<string, string>()
  let processedBytes = 0, processedFiles = 0
  const active = AbortSignal.any([signal, transfer.save])
  const signature = (item: Media) => `${item.sha256.toLowerCase()}:${item.bytes}`
  const target = (item: Media) => path.join(root, paths.get(item.filePath)!)
  function complete(file: Media, reused: boolean) {
    const n = pending.get(file.taskId)! - 1
    pending.set(file.taskId, n)
    if (!n) {
      transfer.ready.add(file.taskId)
      transfer.notify(transfer.ready.size)
    }
    processedBytes += file.bytes
    progress({ processedFiles: ++processedFiles, processedBytes, currentFilePath: null,
      message: reused ? '正在复用已校验的本机媒体' : '正在接收并校验来源媒体' })
  }
  async function reuse(file: Media) {
    const dest = target(file)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    const prior = verified.get(signature(file))
    if (prior) {
      try { await fs.link(prior, dest) } catch (err) {
        if (!['EXDEV','EPERM','EMLINK','ENOTSUP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
        await fs.copyFile(prior, dest, constants.COPYFILE_EXCL)
      }
      return true
    }
    for (const row of known.all(file.sha256.toLowerCase(), file.bytes) as Array<{ path: string }>) {
      const source = path.resolve(mediaDir, row.path)
      if (!source.startsWith(path.resolve(mediaDir) + path.sep)) continue
      if (!await reuseVerifiedFile(source, dest, file, active)) continue
      verified.set(signature(file), dest)
      return true
    }
    return false
  }
  try {
    const needed: number[] = [], repeats = new Map<string, Media[]>()
    let neededBytes = 0, allBytes = 0, skippedFiles = 0
    for (const [index, file] of files.entries()) {
      active.throwIfAborted()
      allBytes += file.bytes
      if (!paths.has(file.filePath)) { skippedFiles++; continue }
      const key = signature(file), duplicates = repeats.get(key)
      if (duplicates) { duplicates.push(file); continue }
      if (await reuse(file)) { complete(file, true); continue }
      repeats.set(key, [])
      neededBytes += file.bytes
      needed.push(index)
    }
    active.throwIfAborted()
    await transfer.announce?.({ allFiles: files.length, allBytes, neededFiles: needed.length, neededBytes,
      skippedFiles, reusedFiles: files.length - skippedFiles - needed.length })
    let done = 0, bytes = 0
    while (done < needed.length) {
      let end = done, size = 0
      while (end < needed.length && end - done < 128 && size < 8 * 1024 * 1024) size += files[needed[end++]].bytes
      // Only a suffix of the last batch is eligible for bounded replay. Never
      // re-read or replace verified files, nor retry a failed hash or disk write.
      let attempt = 0, lastFailure = -1, consecutive = 0, checkpoint = 0
      const open = async (offset: number) => openStream(await transfer.requestMedia(needed.slice(done, end), attempt > 0, offset), active)
      let stream = await open(0)
      async function retry(error: MediaTruncated, offset: number) {
        active.throwIfAborted()
        await stream.close()
        // Count consecutive stalls, not every cut of a progressing large file.
        if (lastFailure !== done || offset - checkpoint >= 256 * 1024) {
          checkpoint = offset; lastFailure = done; consecutive = 0
        }
        if (!transfer.canRetry || ++consecutive >= 3 || (attempt >= 2 && !transfer.renew)) throw new MediaTruncated(`${error.message} · 清单第 ${needed[done] + 1} 项`)
        if (attempt >= 2) {
          await transfer.renew!(needed[done] + 1)
          attempt = 0
        } else {
          await delay(300 * ++attempt, undefined, { signal: active })
          transfer.wire?.(done, bytes + offset, attempt)
        }
        stream = await open(offset)
      }
      try {
        while (done < end) {
          active.throwIfAborted()
          const file = files[needed[done]]
          // Keep the exclusive writer and its rolling SHA-256 alive across
          // network cuts. A byte offset is never a verified file or a task.
          async function* chunks() {
            let current = 0
            for (;;) {
              try {
                yield* stream.take(file.bytes - current, n => {
                  current += n
                  transfer.wire?.(done, bytes + current, 0)
                })
                return
              } catch (error) {
                if (!transfer.canResume || !(error instanceof MediaTruncated)) throw error
                await retry(error, current)
              }
            }
          }
          try { await extractMedia(Readable.from(chunks(), { objectMode: false }), target(file), file, active) }
          catch (error) {
            active.throwIfAborted()
            if (transfer.canResume || !transfer.canRetry || !(error instanceof MediaTruncated)) throw error
            // Legacy peers can replay only whole files, after the writer closed.
            const partial = path.resolve(target(file))
            if (!partial.startsWith(path.resolve(root) + path.sep)) throw error
            await fs.rm(partial, { force: true })
            await retry(error, 0)
            continue
          }
          verified.set(signature(file), target(file))
          bytes += file.bytes
          done++
          transfer.wire?.(done, bytes, 0)
          complete(file, false)
          for (const duplicate of repeats.get(signature(file))!) {
            active.throwIfAborted()
            if (!await reuse(duplicate)) throw new Error('无法复用已接收的媒体')
            complete(duplicate, true)
          }
        }
        try { await stream.end() } catch (error) {
          active.throwIfAborted()
          if (!(error instanceof MediaTruncated) || !transfer.canRetry || !transfer.renew) throw error
          // All file lengths and hashes matched. Re-pin before continuing or
          // preparing; extra data and digest mismatches still fail closed.
          await transfer.renew(needed[end - 1] + 1)
        }
      } finally { await stream.close() }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (!transfer.save.aborted) throw error
  }
}
