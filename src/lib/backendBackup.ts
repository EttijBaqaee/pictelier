import { t } from './i18n'
import { appFetch, appUrl } from './appUrl'
import type { MaintenanceStatus } from './backendAuth'

export interface UsageCodeMediaExportSummary {
  imageCount: number
  videoCount: number
  totalBytes: number
}

export interface UsageCodeMediaExportFile {
  fileName: string
  bytes: number
  modifiedAt: string
}

interface UsageCodeMediaExportDownloadProgress {
  loadedBytes: number
  totalBytes: number | null
}
export interface AdminBackupImportResult {
  ok: true
  skippedTasks?: number
  uploadedArchivePath: string | null
  importedTasks: number
  importedImages: number
  importedProviderProfiles?: number
  importedUsageCodes?: number
}

export interface AdminBackupImportCandidate {
  kind: 'single' | 'split'
  filePath: string
  fileName: string
  displayName?: string
  bytes: number
  modifiedAt: string
  partCount?: number
  foundPartCount?: number
  missingPartNames?: string[]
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

export async function startBackendBackupExport(incremental = false) {
  const response = await appFetch('/api/admin/data/export/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incremental }),
    cache: 'no-store',
    credentials: 'include',
  })
  if (response.status === 409 && (await response.clone().json().catch(() => null))?.code === 'BACKUP_BUSY') return null
  return readResponseJson<MaintenanceStatus>(response)
}

export type SyncStopMode = 'force' | 'save' | 'discard'

export async function stopBackendBackup(jobId: string, syncId?: string, mode: SyncStopMode = 'force') {
  return readResponseJson<{ stopping: boolean }>(await appFetch(syncId ? '/api/admin/instance-sync/stop' : '/api/admin/data/stop', {
    method: 'POST', cache: 'no-store', credentials: 'include',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(syncId ? { jobId, syncId, mode } : { jobId }),
  }))
}

export interface SyncConfig {
  slot: number
  address: string
  enabled: boolean
  interval?: SyncInterval
}
export type SyncSchedule = { timeZone?: 'UTC'; window: { start: string; end: string } }
export type SyncInterval = { unit: 'hours'; minutes: number } | { unit: 'days'; days: number }
export type SyncReservation = { id: string; at: number; busyUntil?: number; manual?: boolean }
export interface SyncSlot extends SyncConfig {
  automatic?: boolean
  latest?: { id: string; at: number; trigger: string; message: string; status: string }
  planRevision?: string
  cooldownUntil?: number
  sourceVersion?: string
  includeUsers: boolean
  paired: boolean
  schedule?: SyncSchedule
  scheduleUtc?: SyncSchedule
  reservation?: SyncReservation
  paused?: boolean
  channelUnavailable?: boolean
  fingerprint?: string
  nextAt?: number | null
  lastAt?: number | null
  result?: 'completed' | 'failed' | 'partial' | 'running' | 'unconfirmed' | 'discarded' | 'skipped' | null
}

export const syncChannelError = '主页验证已通过，但无法访问同步服务。已关闭此槽位的定时同步，请检查来源端同步路径和反向代理。'
export const syncChannelRecovery = '配对已保留。修复后请手动同步，再按需开启定时同步。'
export interface SyncMessage {
  id: string; slot: number; createdAt: number; read: boolean; resolved: boolean
  reason: 'grant' | 'connection' | 'paused' | 'source-disabled' | 'channel-source' | 'channel-receiver' | 'policy'
}
export type InboxChange = { ids: string[]; readOnly?: boolean }
export async function syncMessages(change?: InboxChange) {
  const action = !change ? '' : change.readOnly === undefined ? '/read' : '/delete'
  return readResponseJson<SyncMessage[]>(await appFetch('/api/admin/instance-sync/inbox' + action, {
    method: change ? 'POST' : 'GET', credentials: 'include', cache: 'no-store', redirect: 'error',
    headers: change ? { 'Content-Type': 'application/json' } : undefined, body: change && JSON.stringify(change),
  }))
}

export async function checkSyncConnection(address: string, signal: AbortSignal) {
  const result = await readResponseJson<{ sourceEnabled: boolean }>(await appFetch('/api/admin/instance-sync/check', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address }),
  }))
  if (typeof result?.sourceEnabled !== 'boolean') throw new Error('无效的数据格式')
  return result.sourceEnabled
}

export interface SyncGrants {
  sourceEnabled: boolean
  uploadMiB: number
  homePath: string
  syncServerPath: string
  fingerprint: string
  pending: { id: string; remainingMs: number; schedule: SyncSchedule; scheduleUtc?: SyncSchedule; includeUsers: boolean } | null
  grants: Array<Omit<SyncConfig, 'address'> & { automatic: boolean; revision: number; includeUsers: boolean; schedule: SyncSchedule; scheduleUtc?: SyncSchedule; id: string; fingerprint: string; receiverVersion?: string; issuedAt: number; lastUsedAt: number | null }>
}
export async function changeSyncPolicy(id: string, revision: number, schedule: SyncSchedule, automatic: boolean) {
  return readResponseJson<{ ok: boolean }>(await appFetch('/api/admin/instance-sync/policy', {
    method: 'POST', cache: 'no-store', credentials: 'include', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, revision, schedule, automatic }),
  }))
}
export async function setSyncUploadLimit(uploadMiB: number) {
  return readResponseJson<{ uploadMiB: number }>(await appFetch('/api/admin/instance-sync/upload-limit', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadMiB }),
  }))
}
export async function setSourcePaused(paused: boolean) {
  return readResponseJson<{ paused: boolean }>(await appFetch('/api/admin/instance-sync/source-pause', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused }),
  }))
}
export async function syncGrants() {
  return readResponseJson<SyncGrants>(await appFetch('/api/admin/instance-sync/grants', { credentials: 'include', cache: 'no-store', redirect: 'error' }))
}
export async function issueSyncCode(schedule: SyncSchedule, includeUsers: boolean) {
  return readResponseJson<{ code: string; id: string; validForMs: number }>(await appFetch('/api/admin/instance-sync/issue', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ schedule, includeUsers }),
  }))
}
export async function revokeSyncGrant(target: { id: string } | { jobId: string; syncId: string }) {
  return readResponseJson<{ revoked: boolean }>(await appFetch('/api/admin/instance-sync/revoke', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(target),
  }))
}
export type SyncSlotUpdate = (SyncConfig & ({ code: string } | { planRevision: string })) | { slot: number; clear: true }
export async function syncSlots(update?: SyncSlotUpdate) {
  return readResponseJson<SyncSlot[]>(await appFetch('/api/admin/instance-sync/slots', {
    method: update ? 'POST' : 'GET', credentials: 'include', cache: 'no-store', redirect: 'error',
    headers: update ? { 'Content-Type': 'application/json' } : undefined, body: update && JSON.stringify(update),
  }))
}

export async function refreshSyncPolicy(config: SyncConfig) {
  return readResponseJson<SyncSlot[]>(await appFetch('/api/admin/instance-sync/refresh-policy', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config),
  }))
}

export async function cancelSyncReservation(id: string) {
  return readResponseJson<{ cancelled: true }>(await appFetch('/api/admin/instance-sync/cancel-reservation', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  }))
}
export async function mergeFromInstance(config: SyncConfig) {
  return readResponseJson<{ reservation: SyncReservation } | (AdminBackupImportResult & { confirmed: boolean; partial: boolean; discarded: boolean; syncId: string })>(await appFetch('/api/admin/instance-sync/start', {
    method: 'POST', cache: 'no-store', credentials: 'include', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config),
  }))
}

export async function fetchBackendBackupExportStatus() {
  return readResponseJson<MaintenanceStatus>(await appFetch('/api/admin/data/export/status', {
    cache: 'no-store',
    credentials: 'include',
  }))
}

export async function startUsageCodeMediaExport() {
  return readResponseJson<MaintenanceStatus>(await appFetch('/api/user/data/export-media/start', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'include',
  }))
}

export async function fetchUsageCodeMediaExportFiles() {
  return readResponseJson<{ items: UsageCodeMediaExportFile[] }>(
    await appFetch('/api/user/data/export-media/files', {
      cache: 'no-store',
      credentials: 'include',
    }),
  )
}

export async function deleteUsageCodeMediaExportFiles() {
  return readResponseJson<{ ok: true }>(
    await appFetch('/api/user/data/export-media', {
      method: 'DELETE',
      cache: 'no-store',
      credentials: 'include',
    }),
  )
}

export async function markUsageCodeMediaExportDownloadCompleted(fileName: string) {
  return readResponseJson<{ ok: true }>(
    await appFetch('/api/user/data/export-media/download-complete', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName }),
    }),
  )
}

export function nativeExportDownload(fileName: string) {
  const a = document.createElement('a')
  a.href = appUrl(`/api/user/data/export-media/download/${encodeURIComponent(fileName)}`)
  a.download = fileName
  a.click()
}

export async function downloadUsageCodeMediaExportFile(
  fileName: string,
  options: {
    onProgress?: (progress: UsageCodeMediaExportDownloadProgress) => void
    signal?: AbortSignal
  } = {},
) {
  if (!options.onProgress) return nativeExportDownload(fileName)
  const response = await appFetch(`/api/user/data/export-media/download/${encodeURIComponent(fileName)}`, {
    cache: 'no-store',
    credentials: 'include',
    signal: options.signal,
  })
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

  const totalBytes = Number(response.headers.get('content-length') ?? '')
  const expectedBytes = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null
  const reader = response.body?.getReader()
  if (!reader) throw new Error(t("浏览器不支持下载流"))

  const chunks: ArrayBuffer[] = []
  let loadedBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    loadedBytes += value.byteLength
    if (loadedBytes > 32 * 1024 * 1024) {
      await reader.cancel()
      throw new Error(t('下载不完整'))
    }
    chunks.push(value.slice().buffer as ArrayBuffer)
    options.onProgress?.({
      loadedBytes,
      totalBytes: expectedBytes,
    })
  }

  options.onProgress?.({
    loadedBytes,
    totalBytes: expectedBytes,
  })

  if (expectedBytes !== null && expectedBytes !== loadedBytes) throw new Error(t('下载不完整'))
  const blob = new Blob(chunks, {
    type: response.headers.get('content-type') ?? 'application/octet-stream',
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  URL.revokeObjectURL(url)
}

export async function fetchUsageCodeMediaExportSummary() {
  return readResponseJson<UsageCodeMediaExportSummary>(
    await appFetch('/api/user/data/export-media/summary', {
      cache: 'no-store',
      credentials: 'include',
    }),
  )
}

export async function importBackendBackup(files: File[], merge = false, sourceSecret?: string) {
  const formData = new FormData()
  if (sourceSecret) formData.append('sourceSecret', sourceSecret)
  for (const file of files) {
    formData.append('archive', file, file.name)
  }

  return readResponseJson<AdminBackupImportResult>(
    await appFetch(merge ? '/api/admin/data/merge' : '/api/admin/data/import', {
      redirect: 'error',
      method: 'POST',
      credentials: 'include',
      body: formData,
    }),
  )
}

export async function fetchAdminBackupImportCandidates() {
  return readResponseJson<{ items: AdminBackupImportCandidate[] }>(
    await appFetch('/api/admin/data/import-candidates', {
      cache: 'no-store',
      credentials: 'include',
    }),
  )
}

export async function importBackendBackupFromServer(archivePath: string, merge = false, sourceSecret?: string) {
  return readResponseJson<Omit<AdminBackupImportResult, 'uploadedArchivePath'>>(
    await appFetch(merge ? '/api/admin/data/merge-from-server' : '/api/admin/data/import-from-server', {
      redirect: 'error',
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archivePath, sourceSecret }),
    }),
  )
}
