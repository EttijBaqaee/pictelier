import sharp from 'sharp'

let blankPng: Promise<Buffer> | undefined

// Keep the .25 wire and backup keys, but share the decision across image protocols.
export function shouldAddBlankReference(
  provider: {
    apiMode?: string
    grokAddBlankReferenceForSingleImage?: number | boolean
  },
  taskType: 'image' | 'video',
  inputImageCount: number,
) {
  return taskType === 'image'
    && inputImageCount === 1
    && ['images', 'responses', 'completions', 'gemini', 'ark_images'].includes(provider.apiMode ?? '')
    && (provider.grokAddBlankReferenceForSingleImage === 1 || provider.grokAddBlankReferenceForSingleImage === true)
}

export function applyBlankReferenceTaskSnapshot<T extends object>(
  provider: T,
  taskParams: { grok_add_blank_reference_for_single_image?: unknown },
) {
  return {
    ...provider,
    grokAddBlankReferenceForSingleImage: taskParams.grok_add_blank_reference_for_single_image === true ? 1 : 0,
  }
}

export function getBlankReferencePng() {
  blankPng ??= sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer()
  return blankPng
}

export async function blankReferenceUrl(publicMode: boolean, publicUrl?: () => string) {
  if (!publicMode) return `data:image/png;base64,${(await getBlankReferencePng()).toString('base64')}`
  if (!publicUrl) throw new Error('公网空白参考图链接生成器不可用')
  return publicUrl()
}
