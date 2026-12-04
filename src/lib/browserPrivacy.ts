import type { StateStorage } from 'zustand/middleware'
import { getAppBasePath } from './appUrl'

export const PRIVATE_OWNER_KEY = `pictelier-private-owner:${getAppBasePath()}`
export const PRIVATE_CACHE_NAMESPACE = `gpt-image-playground-private-${encodeURIComponent(getAppBasePath())}`
let identity: string | null = null
let epoch = 0

export function getPrivateCacheIdentity() { return identity }
export function getPrivateCacheEpoch() { return epoch }
export function isPrivateCacheEpoch(current: number) { return current === epoch && identity !== null }
export function setPrivateCacheIdentity(next: string | null) {
  if (identity !== next) { identity = next; epoch++ }
}

// Apply on both reads and writes, including storage created by older releases.
function sanitizeStorage(value: string) {
  const parsed = JSON.parse(value)
  if (parsed?.state?.settings) {
    parsed.state.settings.apiKey = ''
    parsed.state.settings.proxyUrl = ''
  }
  if (parsed?.state?.dismissedCodexCliPrompts) {
    parsed.state.dismissedCodexCliPrompts = parsed.state.dismissedCodexCliPrompts
      .filter((key: unknown) => typeof key === 'string' && !key.includes('\n'))
  }
  // Server is authoritative for task ownership; never restore task details before login.
  if (parsed?.state) parsed.state.tasks = []
  return JSON.stringify(parsed)
}

export const privateStateStorage: StateStorage = {
  getItem(name) {
    const saved = localStorage.getItem(name)
    if (!saved) return null
    try {
      const sanitized = sanitizeStorage(saved)
      if (saved !== sanitized) localStorage.setItem(name, sanitized)
      return sanitized
    } catch { localStorage.removeItem(name); return null }
  },
  setItem(name, value) { localStorage.setItem(name, sanitizeStorage(value)) },
  removeItem(name) { localStorage.removeItem(name) },
}
