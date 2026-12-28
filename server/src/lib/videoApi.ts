import { fetchWithProviderProxy } from './upstreamFetch.js'
import { pollMuseVideo, submitMuseVideo } from './museApi.js'
import fs from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import type { ProviderProfileRecord } from './db.js'
import { resolveEffectiveMaxReferenceImages } from './maxReferenceImages.js'

export interface VideoTaskParams {
  aspect_ratio?: 'auto' | '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '3:2' | '2:3' | '21:9'
  resolution: '480p' | '720p' | '1080p'
  duration: number
}

export interface VideoGenerationPayload {
  safetyIdentifier?: string
  prompt: string
  params: VideoTaskParams
  provider: ProviderProfileRecord
  inputImages: Array<{ filePath: string; mimeType: string }>
}

export interface VideoPollResult {
  status: string
  progress: number
  model?: string | null
  error?: { message?: string; code?: string }
  usage?: unknown
  video?: {
    url?: string | null
    duration?: number
    respect_moderation?: boolean
  }
}

function buildApiUrl(baseUrl: string, pathPart: string) {
  return `${baseUrl.replace(/\/+$/, '')}/${pathPart.replace(/^\/+/, '')}`
}

function buildHeaders(apiKey: string) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Cache-Control': 'no-store, no-cache, max-age=0',
    Pragma: 'no-cache',
  }
}

async function readErrorMessage(response: Response) {
  let message = `HTTP ${response.status}`
  try {
    const payload = await response.json() as { error?: { message?: string }; message?: string }
    message = payload.error?.message ?? payload.message ?? message
  } catch {
    try {
      const text = await response.text()
      if (text) message = text
    } catch {
      /* ignore */
    }
  }
  return message
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutSeconds: number, provider?: { timeoutSeconds: number; proxyEnabled?: number | boolean | null; proxyUrl?: string | null }) {
  return fetchWithProviderProxy(provider ?? { timeoutSeconds }, url, init, timeoutSeconds)
}

async function fileToDataUrl(filePath: string, mimeType: string) {
  const buffer = await fs.readFile(filePath)
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

export async function submitVideoGeneration(payload: VideoGenerationPayload, apiKey: string) {
  const maxImages = resolveEffectiveMaxReferenceImages(payload.provider)
  if (payload.inputImages.length > maxImages) {
    throw new Error(`当前配置最多支持 ${maxImages} 张参考图`)
  }
  if (payload.provider.apiMode === 'muse_videos') return submitMuseVideo(payload, apiKey)
  const inputImageDataUrls = await Promise.all(
    payload.inputImages.map((image) => fileToDataUrl(image.filePath, image.mimeType)),
  )
  const body: Record<string, unknown> = {
    model: payload.provider.model,
    prompt: payload.prompt,
    duration: payload.params.duration,
    resolution: payload.params.resolution,
  }

  if (inputImageDataUrls.length === 0 && payload.params.aspect_ratio && payload.params.aspect_ratio !== 'auto') {
    body.aspect_ratio = payload.params.aspect_ratio
  }
  if (inputImageDataUrls.length === 1 && inputImageDataUrls[0]) {
    body.image = { url: inputImageDataUrls[0] }
  }
  if (inputImageDataUrls.length > 1) {
    // 多图视频走参考图模式，所有输入图都放入 reference_images。
    body.reference_images = inputImageDataUrls.map((url) => ({ url }))
  }

  const response = await fetchWithTimeout(
    buildApiUrl(payload.provider.baseUrl, 'videos/generations'),
    {
      method: 'POST',
      headers: {
        ...buildHeaders(apiKey),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    payload.provider.timeoutSeconds,
        payload.provider,
      )

  if (!response.ok) throw new Error(await readErrorMessage(response))
  const result = await response.json() as { request_id?: string }
  if (!result.request_id) throw new Error('视频接口未返回 request_id')
  return result.request_id
}

export async function pollVideoGeneration(provider: ProviderProfileRecord, apiKey: string, requestId: string, newlySubmitted = false) {
  if (provider.apiMode === 'muse_videos') return pollMuseVideo(provider, apiKey, requestId, newlySubmitted)
  const response = await fetchWithTimeout(
    buildApiUrl(provider.baseUrl, `videos/${encodeURIComponent(requestId)}`),
    {
      method: 'GET',
      headers: buildHeaders(apiKey),
    },
    provider.timeoutSeconds,
    provider,
  )
  if (!response.ok) throw new Error(await readErrorMessage(response))
  return response.json() as Promise<VideoPollResult>
}

export async function hashFile(file: string, signal?: AbortSignal) {
  const digest = crypto.createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk)
  return digest.digest('hex')
}

export async function downloadVideoOutput(outputDir: string, source: string | Response, duration?: number | null, timeoutSeconds = 300) {
  const response = typeof source === 'string'
    ? await fetchWithProviderProxy({ timeoutSeconds }, source, { headers: { 'Cache-Control': 'no-store' } })
    : source
  if (!response.ok) throw new Error(await readErrorMessage(response))
  if (!response.body) throw new Error('视频下载响应为空')
  const filename = 'output-1.mp4'
  await fs.mkdir(outputDir, { recursive: true })
  const temp = path.join(outputDir, `${filename}.${crypto.randomUUID()}.part`)
  const hash = crypto.createHash('sha256')
  // Muse promises a direct MP4 response. Validate the first box even if a
  // gateway returns a generic binary content type or splits the header.
  const header = typeof source === 'string' ? null : Buffer.alloc(12)
  let bytes = 0
  try {
    const body = response.body
    await pipeline(async function* () {
      const reader = body.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (header && bytes < header.length) {
            header.set(value.subarray(0, header.length - bytes), bytes)
            if (bytes + value.length >= header.length && header.toString('ascii', 4, 8) !== 'ftyp') throw new Error('Muse 视频不是 MP4 文件')
          }
          bytes += value.length
          hash.update(value)
          yield value
        }
      } finally { await reader.cancel().catch(() => {}) }
    }, createWriteStream(temp, { flags: 'wx' }), { signal: AbortSignal.timeout(timeoutSeconds * 1000) })
    const length = Number(response.headers.get('content-length'))
    if (!bytes || (header && bytes < header.length) || (!response.headers.has('content-encoding') && length > 0 && length !== bytes)) throw new Error('视频下载不完整')
    await fs.rename(temp, path.join(outputDir, filename))
  } finally { await fs.rm(temp, { force: true }) }
  return {
    fileName: filename,
    bytes,
    mimeType: 'video/mp4',
    sha256: hash.digest('hex'),
    metadataJson: JSON.stringify({ duration: duration ?? null }),
  }
}

function runFfmpeg(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const ffmpegPath = process.env.FFMPEG_PATH?.trim() || 'ffmpeg'
    const child = spawn(ffmpegPath, args, { windowsHide: true, timeout: 60_000 })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(stderr.trim() || `ffmpeg 退出码 ${code}`))
    })
  })
}

export async function generateVideoPoster(inputPath: string, posterDir: string) {
  const fileName = 'output-1.jpg'
  const outputPath = path.join(posterDir, fileName)
  await fs.mkdir(posterDir, { recursive: true })
  await runFfmpeg([
    '-y',
    '-ss',
    '0.1',
    '-i',
    inputPath,
    '-frames:v',
    '1',
    '-q:v',
    '3',
    outputPath,
  ])
  const buffer = await fs.readFile(outputPath)
  return {
    fileName,
    bytes: buffer.byteLength,
    mimeType: 'image/jpeg',
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  }
}
