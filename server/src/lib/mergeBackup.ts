import { createHash } from 'node:crypto'
import path from 'node:path'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync } from 'node:fs'
import type { AppDatabase } from './db.js'
import { MediaRollbackError } from './restoreMedia.js'

type Payload = Parameters<AppDatabase['replaceFullBackup']>[0]
const folders = { input: 'uploads', video_input: 'uploads', output: 'outputs', video_output: 'outputs', mask: 'masks', thumb: 'thumbs' }

// A stable namespace per installation prevents even an identically named
// foreign task, image or usage code from taking over a local record.
export function planMerge(db: AppDatabase, source: Payload, sourceId?: string, relayed?: Map<string, { sourceId: string; originalId: string }>) {
  const local = db.getAppSetting<string>('backup_source_id')
  if (sourceId && local === sourceId) throw new Error('不能将本实例的备份合并回自身，请选择其他实例')
  const key = (kind: string, id: string) => {
    const h = createHash('sha256').update(JSON.stringify([sourceId ?? 'legacy-v2', kind, id])).digest('hex')
    return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`
  }
  const owner = (id: string) => key('code', id)
  const task = (id: string) => key('task', id)
  const image = (id: string) => key('media', id)
  const codes = new Set(source.usageCodes.map(c => c.id))
  if (codes.size !== source.usageCodes.length || new Set(source.tasks.map(t => t.id)).size !== source.tasks.length
    || new Set(source.taskImages.map(i => i.id)).size !== source.taskImages.length) throw new Error('来源清单含重复编号')
  const exists = db.sqlite.prepare('SELECT 1 FROM tasks WHERE id = ?')
  const imported = db.sqlite.prepare('SELECT 1 FROM sync_origins WHERE source_id=? AND original_id=?')
  const origins = new Map<string, { sourceId: string; originalId: string }>()
  const incoming = new Set<string>()
  const candidates = source.tasks.filter(t => {
    if (!['succeeded', 'failed'].includes(t.status) || exists.get(task(t.id))) return false
    if (!sourceId) return true
    const origin = relayed?.get(t.id) ?? { sourceId, originalId: t.id }
    const tag = JSON.stringify([origin.sourceId, origin.originalId])
    if (origin.sourceId === local || incoming.has(tag) || imported.get(origin.sourceId, origin.originalId)) return false
    incoming.add(tag)
    origins.set(task(t.id), origin)
    return true
  })
  const used = new Set(candidates.filter(t => t.ownerKind === 'usage_code').map(t => t.ownerUsageCodeId))
  const usageCodes = source.usageCodes.filter(c => used.has(c.id)).flatMap(c => {
    const id = owner(c.id)
    const current = db.getUsageCode(id)
    if (current && current.codeHash === c.codeHash) return []
    if (current || db.getUsageCodeByHash(c.codeHash)) throw new Error('来源使用码与本机冲突，已取消合并，请先处理重复使用码')
    return [{ ...c, id, isEnabled: 0,
      allowedProviderProfileIds: [], providerImageQuotas: null, providerVideoQuotas: null,
      providerUsedImageCredits: null, providerUsedVideoCredits: null }]
  })
  const fresh = new Set<string>()
  const tasks = candidates.flatMap(t => {
    const id = task(t.id)
    if (t.ownerKind === 'usage_code' ? !t.ownerUsageCodeId || !codes.has(t.ownerUsageCodeId) : t.ownerUsageCodeId != null) {
      throw new Error('来源作品归属不完整或不一致，未执行合并')
    }
    fresh.add(t.id)
    return [{ ...t, id, currentStep: t.status === 'failed' ? 'interrupted' : t.currentStep,
      ownerUsageCodeId: t.ownerUsageCodeId ? owner(t.ownerUsageCodeId) : null,
      providerProfileId: null, providerProfileModel: null, upstreamRequestId: null, upstreamUsageJson: null,
      paramsJson: portableParams(t.paramsJson), errorMessage: null, reservedImageCredits: 0 }]
  })
  const paths = new Map<string, string>()
  const taskImages = source.taskImages.filter(i => fresh.has(i.taskId)).map(i => {
    const id = image(i.id), taskId = task(i.taskId)
    const ext = path.extname(i.filePath).toLowerCase()
    const filePath = `${folders[i.kind]}/${taskId}/${id}${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.bin'}`
    if (paths.has(i.filePath)) throw new Error('备份媒体路径重复')
    paths.set(i.filePath, filePath)
    let metadataJson = portableMetadata(i.metadataJson)
    if (metadataJson && i.kind === 'thumb') {
      const metadata = JSON.parse(metadataJson)
      for (const k of ['imageId', 'videoId']) if (typeof metadata?.[k] === 'string') metadata[k] = image(metadata[k])
      metadataJson = JSON.stringify(metadata)
    }
    return { ...i, id, taskId, filePath, metadataJson }
  })
  const payload: Payload = {
    providerProfiles: [], usageCodes, appSettings: [], tasks, taskImages,
    taskEvents: [], taskReceipts: [], usageQuotaEvents: [], usageCodeActivityLogs: [],
  }
  function retainComplete(ready: Set<string>) {
    const keep = new Set(Array.from(ready, task))
    payload.tasks = payload.tasks.filter(t => keep.has(t.id))
    payload.taskImages = payload.taskImages.filter(i => keep.has(i.taskId))
    const owners = new Set(payload.tasks.map(t => t.ownerUsageCodeId))
    payload.usageCodes = payload.usageCodes.filter(c => owners.has(c.id))
  }
  return { payload, paths, origins, retainComplete, skippedTasks: source.tasks.length - tasks.length }
}

function pickScalars(json: string, keys: string[]) {
  try {
    const value = JSON.parse(json)
    return JSON.stringify(Object.fromEntries(keys.filter(k => ['number','string','boolean'].includes(typeof value?.[k])).map(k => [k, value[k]])))
  } catch { return '{}' }
}
export const portableParams = (json: string) => pickScalars(json, ['size', 'size_tier', 'quality', 'background', 'output_format', 'output_compression', 'n', 'frame_count', 'frame_duration_ms', 'aspect_ratio', 'resolution', 'duration'])
export const portableMetadata = (json?: string | null) => json ? pickScalars(json, ['imageId', 'videoId', 'duration']) : null

export function commitMergedMedia(mediaDir: string, staging: string, payload: Payload, commit: () => void) {
  const dirs = new Set(payload.taskImages.map(i => path.dirname(i.filePath)))
  const moves: [string, string][] = []
  try {
    for (const rel of dirs) {
      const from = path.join(staging, rel), to = path.join(mediaDir, rel)
      const root = path.dirname(to)
      mkdirSync(root, { recursive: true })
      if (realpathSync(root) !== path.resolve(root) || !lstatSync(from).isDirectory() || existsSync(to)) throw new Error('合并媒体路径冲突')
      renameSync(from, to)
      moves.push([from, to])
    }
    commit()
  } catch (error) {
    const failures = []
    for (const [from, to] of moves.reverse()) {
      try { renameSync(to, from) } catch (e) { failures.push(e) }
    }
    if (failures.length) throw new MediaRollbackError([error, ...failures], '合并回滚未完成，请保留并检查恢复目录')
    throw error
  }
}
