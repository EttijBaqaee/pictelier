import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { WirePlan } from './instanceTransfer.js'

export type BackupPhase = 'idle' | 'preparing' | 'running' | 'completed' | 'failed' | 'cancelled'
export type MaintenanceOperation =
  | 'backup_export'
  | 'backup_import'
  | 'backup_scan'
  | 'backup_merge'
  | 'instance_sync_send'
  | 'instance_sync_receive'
  | 'usage_code_media_export'
  | 'remote_reset_usage_code'
  | 'remote_reset_admin'
  | 'remote_reset_tasks'
  | 'remote_reset_all'
  | null

export interface BackupJobState {
  sync?: {
    slot: number; peer: string; trigger: 'manual' | 'scheduled' | 'reserved' | 'manual-wait'; stage: string
    plan?: WirePlan; files: number; bytes: number; retries: number; committed?: boolean; confirmed?: boolean; cooldown?: boolean
  }
  readyTasks?: number
  saving?: boolean
  syncId?: string
  includeUsers?: boolean
  jobId?: string
  canStop?: boolean
  stopping?: boolean
  active: boolean
  operation: MaintenanceOperation
  phase: BackupPhase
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

export const storageLock = { active: false, recoveries: 0 }

export interface ManagementOperationLog {
  id: string
  operation: Exclude<MaintenanceOperation, null> | 'storage' | 'drain'
  status: 'completed' | 'failed' | 'cancelled'
  title: string
  detail: string
  createdAt: string
}

const BACKUP_JOB_STATE_KEY = 'backup_job_state'
const MANAGEMENT_OPERATION_LOGS_KEY = 'management_operation_logs'
const USAGE_CODE_MEDIA_EXPORT_STATE_KEY_PREFIX = 'usage_code_media_export_state:'

// The lock belongs to this server's database, never to a browser or a login.
// Replacing app_settings during restore cannot drop it or import a stale lock.
type LiveJob = { state: BackupJobState; id: string; controller: AbortController; save?: AbortController; sealed: boolean }
const live = new WeakMap<FastifyInstance['db'], LiveJob>()
const writers = new WeakMap<FastifyInstance['db'], Set<object>>()

export function trackWrite(app: FastifyInstance, request: object, response: NodeJS.EventEmitter) {
  const pending = writers.get(app.db) ?? new Set<object>()
  writers.set(app.db, pending)
  pending.add(request)
  response.once('close', () => pending.delete(request))
}

export function backupSettingIsPortable(key: string) {
  return key !== BACKUP_JOB_STATE_KEY && key !== 'pause_submissions' && key !== 'restore_generation' && key !== 'backup_source_id'
    && !key.startsWith('instance_sync_')
    && !key.startsWith(USAGE_CODE_MEDIA_EXPORT_STATE_KEY_PREFIX)
}

export function recoverInterruptedMaintenance(app: FastifyInstance) {
  const previous = getBackupJobState(app)
  if (previous.active) patchBackupJobState(app, {
    active: false, phase: 'failed', error: '服务重启，维护操作已中断，请核对后重试',
    message: '维护已中断', finishedAt: new Date().toISOString(),
  })
}

export function withBackupLock<T>(app: FastifyInstance, operation: 'backup_export' | 'backup_import' | 'backup_scan' | 'backup_merge' | 'instance_sync_send' | 'instance_sync_receive',
  work: () => Promise<T>, otherJobActive = false, syncId?: string): Promise<T> {
  // Claim synchronously after authentication, before touching any archive.
  // Competing requests fail here, including requests already past preHandler.
  if (otherJobActive || storageLock.active || getBackupJobState(app).active) {
    throw Object.assign(new Error('已有维护操作正在执行，请等待完成后再试'), { statusCode: 409 })
  }
  if (operation === 'backup_import' && app.taskWorker.getSnapshot().pendingCount) {
    throw Object.assign(new Error('当前仍有排队任务。请先暂停接单，等待队列清空后再恢复，避免覆盖排队任务。'), { statusCode: 409 })
  }
  const state: BackupJobState = {
    ...getDefaultBackupJobState(), active: true, operation, phase: 'preparing', syncId,
    startedAt: new Date().toISOString(), progressPercent: 5,
    message: operation === 'backup_scan' ? '正在读取备份列表' : '已暂停接单和派发，等待在途操作结束',
  }
  live.set(app.db, { state, id: crypto.randomUUID(), controller: new AbortController(), sealed: operation === 'backup_scan',
    save: operation === 'instance_sync_receive' ? new AbortController() : undefined })
  app.taskWorker.setDispatchPaused(true)
  return (async () => {
    try {
      app.taskEvents.notifyMaintenance('start')
      return await work()
    } finally {
      live.delete(app.db)
      app.taskWorker.setDispatchPaused(false)
      app.taskEvents.notifyMaintenance('end')
    }
  })()
}

export function backupSignal(app: FastifyInstance) {
  const job = live.get(app.db)
  if (!job) throw new Error('没有正在执行的备份操作')
  return job.controller.signal
}

// Once media/SQLite are being switched, a late stop must not undo a commit.
export function sealBackup(app: FastifyInstance) {
  const job = live.get(app.db)
  if (!job) throw new Error('没有正在执行的备份操作')
  job.controller.signal.throwIfAborted()
  job.sealed = true
}

export function incrementalSaveSignal(app: FastifyInstance) {
  const save = live.get(app.db)?.save
  if (!save) throw new Error('仅接收端可以增量保存')
  return save.signal
}

export class DiscardSync extends Error {}
export class DiscardCleanupError extends Error {}

export function requestBackupStop(app: FastifyInstance, id: string, syncId?: string, mode: 'force' | 'save' | 'discard' = 'force') {
  const job = live.get(app.db)
  if (!job || job.id !== id || job.sealed || job.state.syncId !== syncId || job.save?.signal.aborted || job.controller.signal.aborted) {
    throw Object.assign(new Error('操作已结束或正在最终切换，无法停止'), { statusCode: 409 })
  }
  if (mode === 'save') {
    if (!job.save || !job.state.readyTasks) throw Object.assign(new Error('暂无可保存的完整作品'), { statusCode: 409 })
    job.save.abort()
  } else if (mode === 'discard') {
    if (!syncId || job.state.operation !== 'instance_sync_receive') throw Object.assign(new Error('仅接收端可以丢弃本次下载'), { statusCode: 409 })
    job.controller.abort(new DiscardSync('正在丢弃本次下载'))
  } else {
    job.controller.abort(Object.assign(new Error('管理员已强行停止本次操作'), { statusCode: 409 }))
  }
  app.taskEvents.notifyMaintenance('stopping')
}

export async function waitForBackupBoundary(app: FastifyInstance, uploads: ReadonlySet<string>, signal = backupSignal(app)) {
  // A paused queue must NOT be drained: only operations already writing data
  // must settle. New admissions are rejected at the request and commit gates.
  const deadline = Date.now() + 240_000
  for (;;) {
    signal.throwIfAborted()
    const { runningCount, pendingCount } = app.taskWorker.getSnapshot()
    const writing = (writers.get(app.db)?.size ?? 0) > 0 || uploads.size > 0 || storageLock.recoveries > 0
    if (!runningCount && !writing) return
    if (Date.now() >= deadline) throw new Error('等待在途操作超时，维护已取消，请稍后重试')
    patchBackupJobState(app, { phase: 'preparing', waitingRunningTasks: runningCount,
      waitingPendingTasks: pendingCount, message: '已暂停接单和派发，等待在途操作结束' })
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

export function getDefaultBackupJobState(): BackupJobState {
  return {
    active: false,
    operation: null,
    phase: 'idle',
    message: '',
    progressPercent: 0,
    startedAt: null,
    finishedAt: null,
    totalFiles: 0,
    processedFiles: 0,
    totalBytes: 0,
    processedBytes: 0,
    waitingRunningTasks: 0,
    waitingPendingTasks: 0,
    filename: null,
    filePath: null,
    error: null,
  }
}

function normalizeBackupJobState(stored: Partial<BackupJobState> | null | undefined) {
  return {
    ...getDefaultBackupJobState(),
    ...stored,
    active: Boolean(stored?.active),
    phase: stored?.phase ?? 'idle',
    message: stored?.message?.trim() ?? '',
    progressPercent: Math.max(0, Math.min(100, Math.floor(Number(stored?.progressPercent) || 0))),
    totalFiles: Math.max(0, Math.floor(Number(stored?.totalFiles) || 0)),
    processedFiles: Math.max(0, Math.floor(Number(stored?.processedFiles) || 0)),
    totalBytes: Math.max(0, Math.floor(Number(stored?.totalBytes) || 0)),
    processedBytes: Math.max(0, Math.floor(Number(stored?.processedBytes) || 0)),
    waitingRunningTasks: Math.max(0, Math.floor(Number(stored?.waitingRunningTasks) || 0)),
    waitingPendingTasks: Math.max(0, Math.floor(Number(stored?.waitingPendingTasks) || 0)),
    filename: stored?.filename?.trim() ?? null,
    filePath: stored?.filePath?.trim() ?? null,
    error: stored?.error?.trim() ?? null,
  }
}

export function getBackupJobState(app: FastifyInstance): BackupJobState {
  const current = live.get(app.db)
  if (current) {
    const stopping = current.controller.signal.aborted
    const saving = current.save?.signal.aborted
    const discarding = current.controller.signal.reason instanceof DiscardSync
    return { ...current.state, jobId: current.id, stopping, saving, canStop: !saving && !stopping && !current.sealed,
      message: discarding ? '正在丢弃本次下载' : saving ? '正在增量保存已校验的作品' : stopping ? '正在停止并清理临时文件' : current.state.message }
  }
  const stored = app.db.getAppSetting<Partial<BackupJobState>>(BACKUP_JOB_STATE_KEY)
  return normalizeBackupJobState(stored)
}

export function setBackupJobState(app: FastifyInstance, state: BackupJobState) {
  const job = live.get(app.db)
  if (state.active && job) {
    job.state = state
    return
  }
  app.db.setAppSetting(BACKUP_JOB_STATE_KEY, state)
}

export function patchBackupJobState(app: FastifyInstance, patch: Partial<BackupJobState>) {
  const nextState = {
    ...getBackupJobState(app),
    ...patch,
  }
  // Restore jobs count reused files and use phase weights. For a sync the
  // denominator is the negotiated wire delta, never a backup phase or index.
  const sync = nextState.sync
  if (sync && nextState.active) {
    const total = sync.plan?.neededBytes ?? 0
    nextState.progressPercent = total ? Math.min(99, Math.floor(sync.bytes * 100 / total)) : 0
    if (sync.plan) {
      nextState.totalFiles = sync.plan.neededFiles
      nextState.totalBytes = total
      nextState.processedFiles = sync.files
      nextState.processedBytes = sync.bytes
    }
  }
  setBackupJobState(app, nextState)
  return nextState
}

export function getUsageCodeMediaExportStateKey(usageCodeIds: string[]) {
  const normalized = [...usageCodeIds].filter(Boolean).sort().join(',')
  const digest = crypto.createHash('sha256').update(normalized).digest('hex')
  return `${USAGE_CODE_MEDIA_EXPORT_STATE_KEY_PREFIX}${digest}`
}

export function getUsageCodeMediaExportState(app: FastifyInstance, usageCodeIds: string[]): BackupJobState {
  const stored = app.db.getAppSetting<Partial<BackupJobState>>(getUsageCodeMediaExportStateKey(usageCodeIds))
  return normalizeBackupJobState(stored)
}

export function setUsageCodeMediaExportState(app: FastifyInstance, usageCodeIds: string[], state: BackupJobState) {
  app.db.setAppSetting(getUsageCodeMediaExportStateKey(usageCodeIds), state)
}

export function patchUsageCodeMediaExportState(app: FastifyInstance, usageCodeIds: string[], patch: Partial<BackupJobState>) {
  const nextState = {
    ...getUsageCodeMediaExportState(app, usageCodeIds),
    ...patch,
  }
  setUsageCodeMediaExportState(app, usageCodeIds, nextState)
  return nextState
}

export function getMaintenanceMessage() {
  return '管理员正在维护服务器，请稍等几分钟'
}

export function listManagementOperationLogs(app: FastifyInstance, limit = 20) {
  const items = app.db.getAppSetting<ManagementOperationLog[]>(MANAGEMENT_OPERATION_LOGS_KEY)
  if (!Array.isArray(items)) return []
  return items
    .filter((item): item is ManagementOperationLog =>
      Boolean(item && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.createdAt === 'string'),
    )
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit)
}

export function appendManagementOperationLog(app: FastifyInstance, input: Omit<ManagementOperationLog, 'id'>) {
  const nextItem: ManagementOperationLog = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    ...input,
  }
  const existing = listManagementOperationLogs(app, 100)
  app.db.setAppSetting(MANAGEMENT_OPERATION_LOGS_KEY, [nextItem, ...existing].slice(0, 100))
  return nextItem
}
