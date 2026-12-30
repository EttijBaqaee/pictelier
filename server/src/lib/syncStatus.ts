import type { FastifyInstance } from 'fastify'
import { appendManagementOperationLog, getBackupJobState, getDefaultBackupJobState, patchBackupJobState, setBackupJobState,
  type BackupJobState } from './maintenance.js'
import { maskedFingerprint, type Grant } from './syncPairing.js'
import { rememberResult } from './syncSlots.js'

type Details = NonNullable<BackupJobState['sync']>
type Result = 'completed' | 'failed' | 'cancelled'
const triggers = { manual: '手动', scheduled: '定时', reserved: '自动预约', 'manual-wait': '手动等待' }
export function details(grant: Grant, sending: boolean, manual: boolean, reserved: boolean): Details {
  return { slot: grant.config.slot, peer: maskedFingerprint(sending ? grant.receiver : grant.source),
    trigger: manual ? reserved ? 'manual-wait' : 'manual' : reserved ? 'reserved' : 'scheduled',
    files: 0, bytes: 0, retries: 0, stage: '连接与认证' }
}

export function progress(app: FastifyInstance, patch: Partial<Details>, message?: string) {
  const state = getBackupJobState(app)
  if (!state.active || !state.sync) return
  patchBackupJobState(app, { sync: { ...state.sync, ...patch }, ...(message ? { message } : {}) })
}

// Do not include paths, URLs, exception stacks, tokens or the remote payload.
export function reason(error: unknown, fallback = '跨实例同步失败') {
  if (!(error instanceof Error)) return fallback
  const code = (error as NodeJS.ErrnoException).code
  if (code && /^[A-Z0-9_]{2,64}$/.test(code)) return `${fallback} · ${code}`
  if (/^(?:备份媒体校验失败|备份媒体大小不匹配)/.test(error.message)) return error.message.split('：')[0]
  if (/^[\u4e00-\u9fff][^\\/:\n\r]{0,200}$/.test(error.message)) return error.message
  if (error.name === 'TimeoutError') return '同步连接或应答超时'
  return fallback
}

export function finishStatus(app: FastifyInstance, phase: Result, message: string, receiverGrant?: Grant,
  attempt?: { startedAt: string; syncId: string; sync: Details }) {
  const state: BackupJobState = attempt ? { ...getDefaultBackupJobState(), ...attempt, operation: 'instance_sync_receive',
    includeUsers: receiverGrant?.config.includeUsers } : getBackupJobState(app)
  const { operation, startedAt, syncId, sync, readyTasks, includeUsers } = state
  if (!sync || !syncId || !operation) return
  const finishedAt = new Date().toISOString()
  const status: BackupJobState = { ...getDefaultBackupJobState(), startedAt, finishedAt, operation, syncId, includeUsers, phase, message,
    sync, readyTasks, processedFiles: sync.files, processedBytes: sync.bytes, totalFiles: sync.plan?.neededFiles ?? 0,
    totalBytes: sync.plan?.neededBytes ?? 0, error: phase === 'failed' ? message : null,
    progressPercent: phase === 'completed' && sync.confirmed ? 100 : Math.min(99, state.progressPercent) }
  const elapsed = startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : 0
  const detail = [`Pictelier-Sync/2`, syncId, operation === 'instance_sync_send' ? '发送端' : '接收端',
    `${operation === 'instance_sync_send' ? '对方接收槽位' : '本机接收槽位'} ${sync.slot}`, triggers[sync.trigger], sync.peer, includeUsers ? '含使用码作品' : '仅管理员作品',
    `${startedAt} → ${finishedAt} (${elapsed} ms)`, sync.stage, `${sync.files}/${status.totalFiles} 文件`,
    `${sync.bytes}/${status.totalBytes} B`, ...(operation === 'instance_sync_receive' ? [`已校验 ${readyTasks ?? 0} 件`] : []), `重试 ${sync.retries} 次`,
    sync.committed ? sync.confirmed ? '已入库并确认' : '已入库，待确认' : sync.confirmed === false ? '入库状态待核对' : '未入库',
    sync.cooldown ? '手动冷却 15 分钟，冷却后可重试' : '本次未新增冷却，条件允许时可重试',
    ...(sync.plan ? [`清单 ${sync.plan.allFiles} · 复用 ${sync.plan.reusedFiles} · 跳过 ${sync.plan.skippedFiles}`] : [])].join(' · ')
  try {
    if (!attempt || !getBackupJobState(app).active) setBackupJobState(app, status)
    appendManagementOperationLog(app, { operation, status: phase, createdAt: finishedAt, title: message, detail })
    if (receiverGrant) rememberResult(app, receiverGrant, { id: syncId, at: Date.parse(finishedAt), trigger: sync.trigger, message, status: phase })
  } catch { app.log.warn('同步状态记录失败') }
}
