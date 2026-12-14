import { prepareImageOutput } from './imageOutput.js'

export function buildGeminiUrl(baseUrl: string, model: string) {
  const url = new URL(baseUrl.trim())
  const modelId = model.trim().replace(/^models\//, '')
  if (!modelId || modelId === '.' || modelId === '..') throw new Error('请填写 Gemini 模型 ID')
  const base = url.pathname.replace(/\/+$/, '').replace(/\/models(?:\/[^/]+:generateContent)?$/, '')
  const versioned = /\/v1(?:beta|alpha)?$/.test(base) ? base : base + '/v1beta'
  url.pathname = versioned + '/models/' + encodeURIComponent(modelId) + ':generateContent'
  url.search = ''
  url.hash = ''
  return url.toString()
}

type GeminiPart = {
  thought?: boolean
  inlineData?: { mimeType?: string; data?: string }
  inline_data?: { mime_type?: string; data?: string }
}
type GeminiResponse = {
  error?: { message?: string }
  promptFeedback?: { blockReason?: string }
  candidates?: Array<{ finishReason?: string; content?: { parts?: GeminiPart[] } }>
}

export async function parseGeminiImages(response: Response) {
  const data = await response.json() as GeminiResponse
  if (data.error) throw new Error(data.error.message || 'Gemini API 请求失败')
  const images = []
  for (const candidate of data.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought) continue
      const mimeType = part.inlineData?.mimeType ?? part.inline_data?.mime_type
      const encoded = part.inlineData?.data ?? part.inline_data?.data
      if (!encoded || !mimeType?.startsWith('image/')) continue
      images.push(prepareImageOutput({ buffer: Buffer.from(encoded, 'base64'), mimeType }))
    }
  }
  if (!images.length) {
    const reason = data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason
    throw new Error('Gemini 未返回图片' + (reason ? ' (' + reason + ')' : ''))
  }
  return images
}
