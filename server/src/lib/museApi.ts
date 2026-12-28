import { createHmac } from 'node:crypto'
import sharp from 'sharp'
import type { ProviderProfileRecord, TaskRecord } from './db.js'
import type { ExecuteImageTaskOptions, GeneratedImageResult, TaskExecutionPayload } from './imageApi.js'
import { detectImageMime } from './imageOutput.js'
import { outgoingReferenceMime, readOutgoingReference, withOutgoingReferenceRequest } from './outgoingReferenceImages.js'
import { fetchWithProviderProxy } from './upstreamFetch.js'
import { musePromptError, MUSE_VIDEO_RATIOS, MUSE_VIDEO_DURATIONS } from './museProtocol.js'
import type { VideoGenerationPayload, VideoPollResult } from './videoApi.js'

export function museSafetyId(secret: string, task: Pick<TaskRecord, 'ownerKind' | 'ownerUsageCodeId'>) {
  return createHmac('sha256', secret).update(`muse:${task.ownerKind}:${task.ownerUsageCodeId ?? ''}`).digest('hex')
}

function museUrl(provider: ProviderProfileRecord, path: string) {
  const base = provider.baseUrl.trim().replace(/\/+$/, '')
  return `${base.endsWith('/v1') ? base : base + '/v1'}/${path}`
}

async function museRequest(provider: ProviderProfileRecord, apiKey: string, path: string, body?: object) {
  return fetchWithProviderProxy(provider, museUrl(provider, path), {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Cache-Control': 'no-store',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    // Never replay a billable POST to a redirect target.
    redirect: body ? 'error' : 'follow',
  }, provider.timeoutSeconds)
}

type MuseError = { code?: string; message?: string }

export async function museReferenceError(provider: ProviderProfileRecord, files: Array<{mimetype: string; bytes: number; absolutePath: string}>) {
  const video = provider.apiMode === 'muse_videos'
  for (const file of files) {
    if (!file.bytes || file.bytes > 50_000_000) return 'Muse 单张参考图须非空且不能超过 50 MB'
    const mime = outgoingReferenceMime(file.mimetype, video ? 'original' : provider.referenceImageMode ?? 'original')
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon'].includes(mime)) {
      return 'Muse 参考图格式不支持，请转换为 PNG、JPEG、GIF 或 WebP'
    }
    if (video) {
      const meta = await sharp(file.absolutePath).metadata().catch(() => null)
      const height = meta?.pageHeight ?? meta?.height
      if (!meta?.width || !height || Math.min(meta.width, height) < 16 || Math.max(meta.width, height) > 16384) {
        return 'Muse 视频参考图无法读取，或宽高超出 16–16,384 像素范围'
      }
    }
  }
  return null
}

async function checkResponse(response: Response) {
  if (response.ok) return
  const json = await response.json().catch(() => null) as { error?: MuseError } | null
  const details = [json?.error?.code, json?.error?.message].filter(Boolean).join(': ')
  throw new Error(`Muse HTTP ${response.status}${details ? ': ' + details : ''}`)
}

async function submitWithReferences(payload: TaskExecutionPayload | VideoGenerationPayload, apiKey: string, path: string,
  fields: Record<string, unknown>, options?: ExecuteImageTaskOptions) {
  const { provider, inputImages, prompt } = payload
  const video = provider.apiMode === 'muse_videos'
  const error = musePromptError(prompt, inputImages.length, video)
  if (error) throw new Error(error)
  const usePublic = !video && provider.publicReferenceEnabled
  return withOutgoingReferenceRequest(usePublic ? [] : inputImages, async () => {
    const references: { image_url: string }[] = []
    for (const image of inputImages) {
      if (usePublic) {
        if (!options?.publicReferenceImageUrl) throw new Error('公网参考图链接生成器不可用')
        references.push({ image_url: await options.publicReferenceImageUrl(image) })
      } else {
        const { buffer, mimeType } = await readOutgoingReference(image, video ? 'original' : provider.referenceImageMode)
        if (buffer.length > 50_000_000) throw new Error('Muse 单张参考图不能超过 50 MB')
        references.push({ image_url: `data:${mimeType};base64,${buffer.toString('base64')}` })
      }
    }
    if (references.length) fields[video ? 'reference_images' : 'images'] = references
    return museRequest(provider, apiKey, path, fields)
  })
}

export async function callMuseImages(payload: TaskExecutionPayload, apiKey: string, options: ExecuteImageTaskOptions) {
  const { provider, params, prompt } = payload
  const response = await submitWithReferences(payload, apiKey, payload.inputImages.length ? 'images/edits' : 'images/generations', {
    model: provider.model, prompt, size: params.size, n: params.n,
    response_format: 'b64_json', output_format: params.output_format,
    safety_identifier: options.safetyIdentifier,
  }, options)
  await checkResponse(response)
  const result = await response.json().catch(() => null) as { data?: { b64_json?: string; error?: MuseError }[]; error?: MuseError } | null
  if (!result) throw new Error('Muse 图片响应不完整，提交状态未知')
  if (result.error) throw new Error(result.error.message || result.error.code || 'Muse 图片生成失败')
  const outputs: GeneratedImageResult[] = []
  for (const item of Array.isArray(result.data) ? result.data : []) {
    if (outputs.length >= params.n) break
    if (typeof item?.b64_json !== 'string') continue
    const buffer = Buffer.from(item.b64_json, 'base64')
    const mimeType = detectImageMime(buffer, '')
    if (['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) outputs.push({ buffer, mimeType })
  }
  if (!outputs.length) throw new Error(result.data?.[0]?.error?.message || 'Muse 未返回有效的图片数据')
  return outputs
}

export async function submitMuseVideo(payload: VideoGenerationPayload, apiKey: string) {
  const { provider, prompt, params } = payload
  const ratio = params.aspect_ratio ?? '16:9'
  if (!MUSE_VIDEO_RATIOS.some(r => r === ratio) || params.resolution !== '720p' || !MUSE_VIDEO_DURATIONS.includes(params.duration)) {
    throw new Error('Muse 视频仅支持 720p、4–30 秒整数时长及指定画幅')
  }
  const response = await submitWithReferences(payload, apiKey, 'videos', {
    model: provider.model, prompt, ratio, duration: params.duration, resolution: '720p',
    safety_identifier: payload.safetyIdentifier,
  })
  await checkResponse(response)
  const result = await response.json().catch(() => null) as { id?: string; error?: MuseError } | null
  if (result?.error) throw new Error(result.error.message || result.error.code || 'Muse 视频生成失败')
  if (typeof result?.id !== 'string' || !result.id.trim()) throw new Error('Muse 未返回视频 ID，提交状态未知')
  return result.id.trim()
}

export async function pollMuseVideo(provider: ProviderProfileRecord, apiKey: string, id: string, newlySubmitted: boolean): Promise<VideoPollResult> {
  const response = await museRequest(provider, apiKey, `videos/${encodeURIComponent(id)}`)
  // A newly created job can take a short time to become visible to GET.
  if ((newlySubmitted && response.status === 404) || [429, 502, 503, 504].includes(response.status)) {
    await response.body?.cancel()
    return { status: 'queued', progress: 0 }
  }
  await checkResponse(response)
  const result = await response.json() as VideoPollResult & { seconds?: string; id?: string }
  if (result.id && result.id !== id) throw new Error('Muse 返回的视频 ID 不匹配')
  if (result.status === 'completed') return {
    status: 'done', progress: 100, usage: result.usage,
    video: { duration: Number(result.seconds) || undefined },
  }
  if (!['queued', 'in_progress', 'failed'].includes(result.status)) throw new Error('Muse 返回未知视频状态')
  return result
}

export async function fetchMuseVideoContent(provider: ProviderProfileRecord, apiKey: string, id: string) {
  const response = await museRequest(provider, apiKey, `videos/${encodeURIComponent(id)}/content`)
  await checkResponse(response)
  if (response.status !== 200 || /^(text\/|application\/json)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    throw new Error('Muse 视频下载响应无效')
  }
  return response
}
