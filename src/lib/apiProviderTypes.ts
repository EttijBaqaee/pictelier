import type { ApiMode } from '../types'
import type { BackendProviderProfile } from './backendSettings'

export type ApiProviderType = 'openai' | 'xai' | 'google' | 'bytedance' | 'muse' | 'other'

export const API_PROVIDER_TYPES: Array<{ label: string; value: ApiProviderType }> = [
  { label: 'OpenAI 兼容接口', value: 'openai' },
  { label: 'xAI', value: 'xai' },
  { label: '谷歌 / Google', value: 'google' },
  { label: '字节跳动/BytePlus', value: 'bytedance' },
  { label: 'Meta Muse', value: 'muse' },
  { label: '其他协议', value: 'other' },
]

export const PROVIDER_API_OPTIONS: Record<ApiProviderType, Array<{ label: string; value: ApiMode }>> = {
  openai: [
    { label: 'Images API (/v1/images)', value: 'images' },
    { label: 'Responses API (/v1/responses)', value: 'responses' },
    { label: 'Completions API (/v1/chat/completions)', value: 'completions' },
  ],
  xai: [
    { label: 'Images API (/v1/images)', value: 'images' },
    { label: 'Videos API (/v1/videos)', value: 'videos' },
  ],
  google: [{ label: 'Gemini API (/v1beta)', value: 'gemini' }],
  bytedance: [{ label: 'Images API (/v1/images)', value: 'ark_images' }],
  muse: [
    { label: 'Muse Images (/v1/images)', value: 'muse_images' },
    { label: 'Muse Videos (/v1/videos)', value: 'muse_videos' },
  ],
  other: [
    { label: 'Venice Images (/image/*)', value: 'venice_images' },
    { label: 'WaveSpeed API (/api/v3)', value: 'wavespeed' },
    { label: 'Kie AI Jobs (/api/v1/jobs)', value: 'kie' },
  ],
}

export function getApiProviderType(profile: Pick<BackendProviderProfile, 'apiMode' | 'grokApiCompat'>): ApiProviderType {
  if (profile.apiMode === 'gemini') return 'google'
  if (profile.apiMode === 'ark_images') return 'bytedance'
  if (profile.apiMode === 'muse_images' || profile.apiMode === 'muse_videos') return 'muse'
  if (profile.apiMode === 'videos') return 'xai'
  if (PROVIDER_API_OPTIONS.other.some(option => option.value === profile.apiMode)) return 'other'
  return profile.grokApiCompat && (profile.apiMode === 'images' || profile.apiMode === 'responses') ? 'xai' : 'openai'
}
