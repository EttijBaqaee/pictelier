import type { ImageRequestParams } from './imageCapabilities.js'

export function isSeedream50Pro(model: string) {
  return /seedream[-_/]5[.-]0[-_]pro(?:[-_/]|$)/i.test(model)
}

export function buildArkImagesUrl(baseUrl: string) {
  const url = new URL(baseUrl.trim())
  const base = url.pathname.replace(/\/+$/, '').replace(/\/images\/(?:generations|edits)$/, '')
  url.pathname = `${base || '/api/v3'}/images/generations`
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function arkImageRequestError(params: ImageRequestParams, model: string, hasAnnotation = false): string | null {
  if (hasAnnotation || params.annotation_mode) return 'Seedream 不支持独立遮罩或标注层，请将标记画在参考图上并在提示词中描述编辑要求'
  if (params.output_format !== 'png' && params.output_format !== 'jpeg') return 'Seedream 仅支持 PNG / JPEG 输出'
  if (params.ark?.quality === 'fast' && /seedream/i.test(model) && !isSeedream50Pro(model)) return '快速生成仅适用于 Seedream 5.0 Pro'
  return null
}

export function buildArkImageRequest(model: string, prompt: string, params: ImageRequestParams, references: string[], base64 = false) {
  return {
    model,
    prompt,
    ...(references.length ? { image: references.length === 1 ? references[0] : references } : {}),
    ...(params.size.trim() && params.size.trim().toLowerCase() !== 'auto' ? { size: params.size.trim() } : {}),
    output_format: params.output_format,
    response_format: base64 ? 'b64_json' : 'url',
    ...(params.ark?.quality ? { quality: params.ark.quality } : {}),
    watermark: false,
  }
}
