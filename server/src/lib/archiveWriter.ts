import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate'

type ArchiveText = { name: string; content: string }
type ArchiveFile = { filePath: string; archivePath?: string; bytes: number; sha256?: string }
export type ArchivePart<T> = {
  name: string; files: T[]; textFiles: ArchiveText[]; beforeBytes: number; beforeFiles: number
  prior?: { path: string; bytes: number; sha256: string }
}
type Progress = { processedFiles: number; processedBytes: number; totalFiles: number; totalBytes: number }

// fflate writes classic ZIP. Keep the entry count below the ZIP64 marker,
// including the manifest or README. A media file is never split across ZIPs.
const MAX_ENTRIES = 65_534

export function planArchive<T extends ArchiveFile>(id: string, files: T[], textFiles: ArchiveText[], limit: number) {
  const parts: ArchivePart<T>[] = []
  let totalBytes = textFiles.reduce((n, file) => n + Buffer.byteLength(file.content), 0)
  let totalFiles = textFiles.length
  let beforeBytes = 0
  let beforeFiles = 0
  let start = 0

  function finish(end: number) {
    parts.push({
      name: `${id}.part-${String(parts.length + 1).padStart(3, '0')}.zip`,
      files: files.slice(start, end), textFiles: parts.length ? [] : textFiles,
      beforeBytes, beforeFiles,
    })
    beforeFiles = totalFiles
    beforeBytes = totalBytes
    start = end
  }

  for (const [index, file] of files.entries()) {
    const count = totalFiles - beforeFiles
    if (count >= MAX_ENTRIES || (count > 0 && totalBytes - beforeBytes + file.bytes > limit)) finish(index)
    totalBytes += file.bytes
    totalFiles++
  }
  if (!parts.length) return { totalBytes, totalFiles, splitPlan: null }
  finish(files.length)
  return { totalBytes, totalFiles, splitPlan: { parts, totalBytes, totalFiles } }
}

export async function writeArchive(
  outputPath: string,
  input: { files: ArchiveFile[]; textFiles: ArchiveText[]; mediaDir: string },
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => Promise<void> | void } = {},
) {
  options.signal?.throwIfAborted()
  const { files, textFiles, mediaDir } = input
  const totalFiles = files.length + textFiles.length
  if (totalFiles > MAX_ENTRIES) throw new Error('ZIP 文件数量超限，请分卷导出')
  const textBytes = textFiles.reduce((n, file) => n + Buffer.byteLength(file.content), 0)
  const totalBytes = files.reduce((n, file) => n + file.bytes, textBytes)
  const hash = createHash('sha256')
  let processedBytes = 0
  let processedFiles = 0
  let bytes = 0
  const report = () => options.onProgress?.({ processedFiles, processedBytes, totalFiles, totalBytes })

  // Only synchronous fflate entries are used. Drain each push before reading
  // more input, so the destination's backpressure also bounds the ZIP queue.
  async function* encode() {
    const chunks: Uint8Array[] = []
    let complete = false
    const zip = new Zip((error, chunk, final) => {
      if (error) throw error
      bytes += chunk.byteLength
      if (bytes >= 0xffff_ffff) throw new Error('ZIP 文件大小超限')
      hash.update(chunk)
      chunks.push(chunk)
      complete = final
    })
    for (const { name, content } of textFiles) {
      const entry = new ZipDeflate(name, { level: 6 })
      zip.add(entry)
      for (let start = 0; start < content.length;) {
        let end = Math.min(start + 65_536, content.length)
        if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--
        const chunk = Buffer.from(content.slice(start, end))
        entry.push(chunk, false)
        yield* chunks.splice(0)
        processedBytes += chunk.length
        start = end
      }
      entry.push(new Uint8Array(), true)
      yield* chunks.splice(0)
      processedFiles++
      await report()
    }
    for (const file of files) {
      const entry = new ZipPassThrough(file.archivePath ?? file.filePath)
      zip.add(entry)
      const digest = file.sha256 && /^[0-9a-f]{64}$/i.test(file.sha256) ? createHash('sha256') : null
      let read = 0
      for await (const chunk of createReadStream(path.join(mediaDir, file.filePath), { signal: options.signal })) {
        read += chunk.length
        if (read > file.bytes) throw new Error(`备份媒体大小不匹配：${file.filePath}`)
        digest?.update(chunk)
        entry.push(chunk, false)
        yield* chunks.splice(0)
        processedBytes += chunk.length
        await report()
      }
      if (read !== file.bytes) throw new Error(`备份媒体大小不匹配：${file.filePath}`)
      if (digest && digest.digest('hex') !== file.sha256?.toLowerCase()) throw new Error(`备份媒体校验失败：${file.filePath}`)
      entry.push(new Uint8Array(), true)
      yield* chunks.splice(0)
      processedFiles++
      await report()
    }
    zip.end()
    yield* chunks.splice(0)
    if (!complete) throw new Error('ZIP 文件未完整写入')
  }

  const temp = `${outputPath}.${randomUUID()}.partial`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await pipeline(encode(), handle.createWriteStream(), { signal: options.signal })
    options.signal?.throwIfAborted()
    await rename(temp, outputPath)
    return { bytes, sha256: hash.digest('hex') }
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temp, { force: true })
    throw error
  }
}
