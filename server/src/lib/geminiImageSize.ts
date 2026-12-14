import type { ImageRequestParams } from './imageCapabilities.js'

const ratios = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1']

export function geminiImageConfig(params: Pick<ImageRequestParams, 'size' | 'size_tier'>) {
  const size = params.size.trim()
  // An explicit tier can be requested without forcing an aspect ratio.
  if (size.toLowerCase() === 'auto') return params.size_tier ? { imageSize: params.size_tier } : undefined
  const match = size.match(/^(\d+)\s*[xX×]\s*(\d+)$/)
  if (!match) return undefined
  const width = Number(match[1]), height = Number(match[2])
  if (![width, height].every(v => Number.isSafeInteger(v) && v > 0)) return undefined
  const aspectRatio = ratios.reduce((best, ratio) => {
    const [w, h] = ratio.split(':').map(Number)
    const delta = Math.abs(Math.log(width * h / (height * w)))
    return delta < best.delta ? { ratio, delta } : best
  }, { ratio: '1:1', delta: Infinity }).ratio
  // Presets use a 1024px short edge at 1K and cap square 4K images at 2880px.
  // Keep the explicit tier when available, including for wide presets.
  const edge = Math.max(width, height)
  const imageSize = params.size_tier ?? (edge > 5600 ? '8K' : edge >= 2800 ? '4K'
    : Math.min(width, height) === 1024 && edge !== 2048 ? '1K' : edge >= 1536 ? '2K' : '1K')
  return { aspectRatio, imageSize }
}
