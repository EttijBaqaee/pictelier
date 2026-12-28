// Settings, backups and the composer share these wire identifiers.
export const PROVIDER_MODES = [
  'images', 'responses', 'completions', 'gemini', 'videos', 'venice_images',
  'wavespeed', 'kie', 'ark_images', 'muse_images', 'muse_videos',
] as const
export type ProviderApiMode = typeof PROVIDER_MODES[number]

export function isVideoApi(mode?: string | null): mode is 'videos' | 'muse_videos' {
  return mode === 'videos' || mode === 'muse_videos'
}

export function isMuseApi(mode?: string | null): mode is 'muse_images' | 'muse_videos' {
  return mode === 'muse_images' || mode === 'muse_videos'
}
