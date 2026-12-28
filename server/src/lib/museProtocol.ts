// Pure rules shared by the composer, submission validation and the worker.
export const MUSE_BASE_URL = 'https://api.meta.ai/v1'
export const MUSE_MODELS = { muse_images: 'muse-image-2.0', muse_videos: 'muse-video-2.0' } as const
export const MUSE_VIDEO_RATIOS = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'] as const
export const MUSE_VIDEO_DURATIONS = Array.from({ length: 27 }, (_, i) => i + 4)
export const MUSE_MIN_PIXELS = 262_144

export function museSizeError(size: string): string | null {
  if (size === 'auto') return null
  const match = /^(\d{1,5})x(\d{1,5})$/.exec(size)
  const w = Number(match?.[1]), h = Number(match?.[2])
  if (!w || !h || w > 4 * h || h > 4 * w) return 'Muse 图片尺寸须为 auto 或宽x高，宽高比为 1:4 至 4:1'
  // Meta rounds each dimension up for validation, not for the request.
  const pixels = Math.ceil(w / 16) * Math.ceil(h / 16) * 256
  return pixels < MUSE_MIN_PIXELS || pixels > 4_608_000 ? 'Muse 图片按 16 像素向上对齐后，总像素须为 262,144–4,608,000' : null
}

export function musePromptError(prompt: string, inputCount: number, video: boolean): string | null {
  if (video && Array.from(prompt).length > 32000) return 'Muse 视频提示词不能超过 32,000 个字符'
  const used = new Set<number>()
  let count = 0
  for (const [, index] of prompt.matchAll(/@Image(\d+)/g)) {
    const n = Number(index)
    if (n < 1 || n > inputCount) return 'Muse 参考图编号超出范围，请检查 @Image 序号'
    used.add(n)
    count++
  }
  if (!video && count + inputCount - used.size > 10) return 'Muse 图片编辑最多引用 10 次，重复引用也会计数'
  return null
}
