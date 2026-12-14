import type { UsageCodeRecord } from './db.js'

/** Legacy codes share one finite budget. A provider map takes precedence, including zero limits. */
export function usageBalance(code: UsageCodeRecord, kind: 'image' | 'video') {
  const video = kind === 'video'
  const quotas = video ? code.providerVideoQuotas : code.providerImageQuotas
  const used = video ? code.providerUsedVideoCredits : code.providerUsedImageCredits
  const legacyLimit = video ? code.videoQuota : code.imageQuota
  const totalUsed = video ? code.usedVideoCredits : code.usedImageCredits
  const allowed = code.allowedProviderProfileIds == null ? null : new Set(code.allowedProviderProfileIds)
  const byProvider: Record<string, number> = {}
  let remaining = 0
  if (quotas == null) {
    remaining = allowed?.size === 0 ? 0 : Math.max(0, (legacyLimit ?? 0) - totalUsed)
  } else {
    for (const [id, limit] of Object.entries(quotas)) {
      const available = Math.max(0, limit - (used?.[id] ?? 0))
      byProvider[id] = available
      if (!allowed || allowed.has(id)) remaining += available
    }
  }
  function remainingFor(id: string) {
    if (allowed && !allowed.has(id)) return 0
    if (quotas == null) return remaining
    return Object.hasOwn(byProvider, id) ? byProvider[id] : 0
  }
  return { remaining, byProvider, remainingFor }
}
