import { appFetch } from './appUrl'
import { hashDataUrl } from './db'
import type { TaskParams, TaskRecord, VideoTaskParams } from '../types'
import type { AuthStatus } from './backendAuth'
import { dataUrlToBlob, imageDataUrlToPngBlob, maskDataUrlToPngBlob } from './canvasImage'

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

export async function fetchBackendTasks(): Promise<TaskRecord[]> {
  const response = await appFetch('/api/tasks', { cache: 'no-store' })
  const payload = await readResponseJson<{ items: TaskRecord[] }>(response)
  return payload.items
}

export interface BackendTaskListResult {
  items: TaskRecord[]
  total: number
  page: number
  pageSize: number
}

export async function fetchBackendTaskPage(input: {
  signal?: AbortSignal
  page: number
  pageSize: number
  query?: string
  searchTags?: string[]
  searchTagMode?: 'include' | 'exclude'
  status?: 'all' | 'running' | 'done' | 'error'
  taskType?: 'all' | 'image' | 'video'
  favorite?: boolean
  archived?: boolean
  showUsageCodeTasksForAdmin?: boolean
}): Promise<BackendTaskListResult> {
  const params = new URLSearchParams()
  params.set('page', String(input.page))
  params.set('pageSize', String(input.pageSize))
  if (input.query?.trim()) params.set('query', input.query.trim())
  for (const tag of input.searchTags ?? []) {
    const trimmedTag = tag.trim()
    if (trimmedTag) params.append('searchTag', trimmedTag)
  }
  if (input.searchTagMode === 'exclude') params.set('searchTagMode', 'exclude')
  if (input.status && input.status !== 'all') params.set('status', input.status)
  if (input.taskType && input.taskType !== 'all') params.set('taskType', input.taskType)
  if (input.favorite) params.set('favorite', '1')
  if (input.archived) params.set('archived', '1')
  if (input.showUsageCodeTasksForAdmin) params.set('showUsageCodeTasksForAdmin', '1')
  const response = await appFetch(`/api/tasks?${params.toString()}`, { cache: 'no-store', signal: input.signal })
  return readResponseJson<BackendTaskListResult>(response)
}

export async function fetchBackendTask(taskId: string): Promise<TaskRecord> {
  const response = await appFetch(`/api/tasks/${taskId}`, { cache: 'no-store' })
  const payload = await readResponseJson<{ task: TaskRecord }>(response)
  return payload.task
}

export async function deleteBackendTask(taskId: string): Promise<void> {
  const response = await appFetch(`/api/tasks/${taskId}`, {
    method: 'DELETE',
  })
  await readResponseJson<{ ok: true }>(response)
}

export async function fetchFailedBackendTaskIds(showUsageCodeTasksForAdmin: boolean) {
  const params = showUsageCodeTasksForAdmin ? '?showUsageCodeTasksForAdmin=1' : ''
  const response = await appFetch(`/api/tasks/failed${params}`, { cache: 'no-store' })
  return readResponseJson<{ taskIds: string[]; protectedCount?: number }>(response)
}

export async function startFailedBackendCleanup(): Promise<string> {
  const response = await appFetch('/api/tasks/failed/clear/start', { method: 'POST' })
  return (await readResponseJson<{ cleanupToken: string }>(response)).cleanupToken
}

export async function finishFailedBackendCleanup(cleanupToken: string): Promise<void> {
  const response = await appFetch('/api/tasks/failed/clear/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cleanupToken }),
  })
  await readResponseJson(response)
}

export async function clearFailedBackendTasks(taskIds: string[], showUsageCodeTasksForAdmin: boolean, cleanupToken: string): Promise<string[]> {
  const response = await appFetch('/api/tasks/failed/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskIds, showUsageCodeTasksForAdmin, cleanupToken }),
  })
  return (await readResponseJson<{ deletedTaskIds: string[] }>(response)).deletedTaskIds
}

export async function updateBackendTaskFlags(
  taskId: string,
  patch: { isFavorite?: boolean; isArchived?: boolean },
): Promise<TaskRecord> {
  const response = await appFetch(`/api/tasks/${taskId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const payload = await readResponseJson<{ task: TaskRecord }>(response)
  return payload.task
}

export async function createBackendTask(input: {
  prompt: string
  params: TaskParams
  taskType?: 'image' | 'video'
  videoParams?: VideoTaskParams
  inputImageDataUrls: string[]
  maskDataUrl?: string
  providerProfileId?: string | null
  usageCodeId?: string | null
}): Promise<{ task: TaskRecord; auth?: AuthStatus }> {
  const formData = new FormData()
  formData.append('prompt', input.prompt)
  formData.append('taskType', input.taskType ?? 'image')
  formData.append('params', JSON.stringify(input.params))
  if (input.taskType === 'video' && input.videoParams) {
    formData.append('videoParams', JSON.stringify(input.videoParams))
  }
  if (input.providerProfileId) {
    formData.append('providerProfileId', input.providerProfileId)
  }
  if (input.usageCodeId) {
    formData.append('usageCodeId', input.usageCodeId)
  }

  for (let index = 0; index < input.inputImageDataUrls.length; index++) {
    const dataUrl = input.inputImageDataUrls[index]
    const blob = input.maskDataUrl && index === 0
      ? await imageDataUrlToPngBlob(dataUrl)
      : await dataUrlToBlob(dataUrl)
    const ext = blob.type.split('/')[1] || 'png'
    formData.append('input', blob, `input-${index + 1}.${ext}`)
  }

  if (input.maskDataUrl) {
    const maskBlob = await maskDataUrlToPngBlob(input.maskDataUrl)
    formData.append(input.params.annotation_mode === 'markup' ? 'markup' : 'mask', maskBlob, input.params.annotation_mode === 'markup' ? 'markup.png' : 'mask.png')
  }

  // Persist only random identifiers and a digest, not drafts, images or credentials.
  // An ambiguous response keeps the key for a deliberate retry, including a reload.
  const { inputImageDataUrls, maskDataUrl, ...fields } = input
  const hashes: string[] = []
  for (const data of inputImageDataUrls) hashes.push(await hashDataUrl(data))
  const digest = await hashDataUrl(JSON.stringify([fields, hashes, maskDataUrl && await hashDataUrl(maskDataUrl)]))
  const storageKey = `pictelier:pending:${location.pathname}:${digest}`
  let id = pending.get(storageKey)
  try { id ??= sessionStorage.getItem(storageKey) ?? undefined } catch { /* private browser */ }
  id ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  pending.set(storageKey, id)
  try { sessionStorage.setItem(storageKey, id) } catch { /* memory fallback */ }
  const forget = () => {
    pending.delete(storageKey)
    try { sessionStorage.removeItem(storageKey) } catch { /* memory fallback */ }
  }
  const response = await appFetch('/api/tasks', { method: 'POST', body: formData, headers: { 'Idempotency-Key': id } })
  if (response.status >= 400 && response.status < 500 && response.status !== 408) forget()
  const result = await readResponseJson<{ task: TaskRecord; auth?: AuthStatus }>(response)
  forget()
  return result
}

const pending = new Map<string, string>()
