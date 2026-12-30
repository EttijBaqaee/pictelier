import fs from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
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

export async function* sendMedia(files: Media[], root: string, signal: AbortSignal, progress: Progress) {
  let processedBytes = 0, processedFiles = 0
  for (const item of files) {
    signal.throwIfAborted()
    const file = path.resolve(root, item.filePath)
    if (!file.startsWith(path.resolve(root) + path.sep) || await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error('来源媒体路径无效')
    let remaining = item.bytes
    for await (const chunk of createReadStream(file, { signal })) {
      remaining -= chunk.length
      if (remaining < 0) throw new Error('来源媒体长度不符')
      yield chunk
    }
    if (remaining) throw new Error('来源媒体长度不符')
    processedBytes += item.bytes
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
    }, 30_000).unref()
    try {
      const next = await reader.read()
      if (stalled) throw new Error('同步数据流超时，已取消本次同步')
      return next
    } finally { clearTimeout(timer) }
  }
  let chunk: Uint8Array = new Uint8Array()
  async function* take(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('传输长度无效')
    while (bytes) {
      signal.throwIfAborted()
      if (!chunk.length) {
        const next = await readChunk()
        if (next.done) throw new Error('来源数据传输不完整')
        chunk = next.value
      }
      const piece = chunk.subarray(0, bytes)
      chunk = chunk.subarray(piece.length)
      bytes -= piece.length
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

export async function readManifest(response: Response, signal: AbortSignal) {
  const { buffer, end, close } = await openStream(response, signal)
  try {
    const length = (await buffer(4)).readUInt32BE()
    if (!length || length > maxManifest) throw new Error('来源清单大小无效')
    const manifest: unknown = JSON.parse((await buffer(length)).toString('utf8'))
    await end()
    return manifest
  } catch {
    throw new Error('无法读取来源清单，传输可能已中断')
  } finally { await close() }
}

export type DeltaTransfer = {
  manifest: unknown
  requestMedia: (indexes: number[]) => Promise<Response>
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
    for (let i = 0; i < files.length;) {
      const batch: number[] = [], repeats: Media[] = []
      const queued = new Set<string>()
      let bytes = 0
      const limit = Math.min(i + 128, files.length)
      for (; i < limit && bytes < 8 * 1024 * 1024; i++) {
        active.throwIfAborted()
        const file = files[i]
        if (!paths.has(file.filePath)) continue
        if (queued.has(signature(file))) { repeats.push(file); continue }
        if (await reuse(file)) { complete(file, true); continue }
        queued.add(signature(file))
        bytes += file.bytes
        batch.push(i)
      }
      if (!batch.length) continue
      const stream = await openStream(await transfer.requestMedia(batch), active)
      try {
        for (const index of batch) {
          const file = files[index]
          await extractMedia(Readable.from(stream.take(file.bytes)), target(file), file, active)
          verified.set(signature(file), target(file))
          complete(file, false)
        }
        await stream.end()
      } finally { await stream.close() }
      for (const file of repeats) {
        active.throwIfAborted()
        if (!await reuse(file)) throw new Error('无法复用已接收的媒体')
        complete(file, true)
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (!transfer.save.aborted) throw error
  }
}
