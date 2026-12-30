import { appFetch } from './appUrl'
export type AuthRole = 'admin' | 'user'

export interface MaintenanceStatus {
  sync?: {
    slot: number; peer: string; trigger: 'manual' | 'scheduled' | 'reserved' | 'manual-wait'; stage: string
    files: number; bytes: number; retries: number; committed?: boolean; confirmed?: boolean; cooldown?: boolean
    plan?: { allFiles: number; allBytes: number; neededFiles: number; neededBytes: number; reusedFiles: number; skippedFiles: number }
  }
  readyTasks?: number
  saving?: boolean
  syncId?: string
  includeUsers?: boolean
  jobId?: string
  canStop?: boolean
  stopping?: boolean
  active: boolean
  operation:
    | 'backup_export'
    | 'backup_scan'
    | 'backup_merge'
    | 'instance_sync_send'
    | 'instance_sync_receive'
    | 'backup_import'
    | 'usage_code_media_export'
    | 'remote_reset_usage_code'
    | 'remote_reset_admin'
    | 'remote_reset_tasks'
    | 'remote_reset_all'
    | null
  phase: 'idle' | 'preparing' | 'running' | 'completed' | 'failed' | 'cancelled'
  message: string
  progressPercent: number
  startedAt: string | null
  finishedAt: string | null
  totalFiles: number
  processedFiles: number
  totalBytes: number
  processedBytes: number
  waitingRunningTasks: number
  waitingPendingTasks: number
  filename: string | null
  filePath: string | null
  error: string | null
}

export interface AuthUsageCode {
  id: string
  /** 普通用户侧显示的是使用码本身，不是管理员备注名。 */
  name: string
  userTier: 'free' | 'paid'
  allowedProviderProfileIds: string[] | null
  imageQuota: number | null
  usedImageCredits: number
  remainingImageCredits: number | null
  providerImageQuotas: Record<string, number> | null
  providerUsedImageCredits: Record<string, number> | null
  providerRemainingImageCredits: Record<string, number> | null
  videoQuota: number | null
  usedVideoCredits: number
  remainingVideoCredits: number | null
  providerVideoQuotas: Record<string, number> | null
  providerUsedVideoCredits: Record<string, number> | null
  providerRemainingVideoCredits: Record<string, number> | null
  outputImageCount: number
  outputVideoCount: number
}

/** 旧码在已授权节点之间共享余额；分节点额度缺项时不可用。 */
export function availableCredits(code: AuthUsageCode, providerId: string | null | undefined, video: boolean) {
  if (providerId && code.allowedProviderProfileIds && !code.allowedProviderProfileIds.includes(providerId)) return 0
  if (providerId && (video ? code.providerVideoQuotas : code.providerImageQuotas)) {
    const remaining = video ? code.providerRemainingVideoCredits : code.providerRemainingImageCredits
    return remaining?.[providerId] ?? 0
  }
  return (video ? code.remainingVideoCredits : code.remainingImageCredits) ?? 0
}

export interface AuthStatus {
  authenticated: boolean
  cacheIdentity?: string | null
  role: AuthRole | null
  distributionEnabled: boolean
  syncPrivacyNotice?: boolean
  syncActive?: boolean
  syncSourcePaused?: boolean
  unreadSyncMessages?: number
  userSyncWindows?: { start: string; end: string }[] | null
  submissionsPaused?: boolean
  adminConfigured: boolean
  maintenance: MaintenanceStatus
  user: AuthUsageCode | null
  usageCodes: AuthUsageCode[]
}

async function readResponseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try {
      const payload = await response.json() as { message?: string }
      if (payload.message) message = payload.message
    } catch {
      /* ignore */
    }
    throw new Error(message)
  }

  return response.json() as Promise<T>
}

export async function fetchAuthStatus() {
  const response = await appFetch('/api/auth/status', { cache: 'no-store' })
  return readResponseJson<AuthStatus>(response)
}

export async function loginAdmin(password: string) {
  const response = await appFetch('/api/auth/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: password.replace(/\s/gu, '') }),
  })
  return readResponseJson<AuthStatus>(response)
}

export async function loginWithCode(code: string) {
  const response = await appFetch('/api/auth/code/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.replace(/\s/gu, '') }),
  })
  return readResponseJson<AuthStatus>(response)
}

export async function addSessionUsageCode(code: string) {
  const response = await appFetch('/api/auth/code/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.replace(/\s/gu, '') }),
  })
  return readResponseJson<AuthStatus>(response)
}

export async function logoutAuth() {
  const response = await appFetch('/api/auth/logout', { method: 'POST' })
  return readResponseJson<{ ok: true }>(response)
}
