import type { AppDatabase, MediaStatsRecord, TaskImageRecord, TaskReceipt, TaskRecord } from './db.js'

type BackupTask = Pick<TaskRecord,
  'id' | 'prompt' | 'taskType' | 'status' | 'progressPercent' | 'currentStep' | 'paramsJson' |
  'errorMessage' | 'providerProfileId' | 'providerProfileModel' | 'upstreamRequestId' | 'upstreamUsageJson' |
  'ownerUsageCodeId' | 'ownerKind' | 'reservedImageCredits' | 'createdAt' | 'updatedAt' | 'finishedAt'>
  & { isFavorite: boolean; isArchived: boolean }

// A backup is not a page of the gallery. Never limit it or fetch the per-owner
// statistics (and credentials) used by the admin task detail view.
export function readBackupTasks(db: AppDatabase, scope: 'all' | 'admin' | 'with_users' = 'all') {
  const filter = scope === 'all' ? '' : `WHERE status IN ('succeeded','failed') AND (${scope === 'admin'
    ? "owner_kind = 'admin' AND owner_usage_code_id IS NULL"
    : "(owner_kind = 'admin' AND owner_usage_code_id IS NULL) OR (owner_kind = 'usage_code' AND owner_usage_code_id IN (SELECT id FROM usage_codes))"})`
  const rows = db.sqlite.prepare(`
    SELECT id, prompt, task_type AS taskType, status, progress_percent AS progressPercent,
      current_step AS currentStep, params_json AS paramsJson, error_message AS errorMessage,
      provider_profile_id AS providerProfileId, provider_profile_model AS providerProfileModel,
      upstream_request_id AS upstreamRequestId, upstream_usage_json AS upstreamUsageJson,
      owner_usage_code_id AS ownerUsageCodeId, owner_kind AS ownerKind,
      reserved_image_credits AS reservedImageCredits, created_at AS createdAt, updated_at AS updatedAt,
      finished_at AS finishedAt, is_favorite AS isFavorite, is_archived AS isArchived,
      o.source_id AS sourceId, o.original_id AS originalId
    FROM tasks LEFT JOIN sync_origins o ON o.task_id = tasks.id ${filter} ORDER BY created_at DESC, id DESC
  `).iterate() as Iterable<Omit<BackupTask, 'isFavorite' | 'isArchived'> & {
    isFavorite: number; isArchived: number; sourceId: string | null; originalId: string | null
  }>
  const tasks = Array.from(rows, ({ sourceId, originalId, ...task }) => ({
    ...task, isFavorite: Boolean(task.isFavorite), isArchived: Boolean(task.isArchived),
    origin: sourceId && originalId ? { sourceId, originalId } : undefined,
  }))
  const taskImages = db.sqlite.prepare(`
    SELECT i.id, i.task_id AS taskId, i.kind, i.file_path AS filePath, i.mime_type AS mimeType,
      i.width, i.height, i.bytes, i.sha256, i.metadata_json AS metadataJson,
      i.sort_order AS sortOrder, i.created_at AS createdAt
    FROM tasks t JOIN task_images i ON i.task_id = t.id
    ${filter}
    ORDER BY t.created_at DESC, t.id DESC, i.sort_order, i.created_at, i.rowid
  `).all() as TaskImageRecord[]
  // Deleting a usage code keeps its history, but not a replayable identity.
  const taskReceipts = scope !== 'all' ? [] : db.sqlite.prepare(`
    SELECT s.task_id AS taskId, s.submission_id AS submissionId, s.fingerprint
    FROM task_submissions s JOIN tasks t ON t.id = s.task_id
    WHERE (t.owner_kind = 'admin' AND s.owner = 'admin')
      OR (t.owner_kind = 'usage_code' AND s.owner = 'code:' || t.owner_usage_code_id)
  `).all() as TaskReceipt[]
  return { tasks, taskImages, taskReceipts }
}

// A foreign replacement keeps the local installation identity, so even tasks
// native to the exporting installation need an explicit origin on this host.
export function taskOrigins(tasks: { id: string; origin?: { sourceId: string; originalId: string } }[], foreignSource?: string) {
  const origins = new Map<string, { sourceId: string; originalId: string }>()
  for (const { id, origin } of tasks) {
    if (origin) origins.set(id, origin)
    else if (foreignSource) origins.set(id, { sourceId: foreignSource, originalId: id })
  }
  return origins
}

export type UsageOutput = Pick<TaskImageRecord, 'taskId' | 'filePath' | 'mimeType' | 'bytes'>
  & { prompt: string; kind: 'output' | 'video_output' }

// An empty session must select nothing. IN also handles duplicate memberships
// without duplicating files. The estimate and the export use identical scope.
const usageOutputs = `
  FROM tasks t JOIN task_images i ON i.task_id = t.id
  WHERE t.owner_kind = 'usage_code'
    AND t.owner_usage_code_id IN (SELECT value FROM json_each(?))
    AND i.kind IN ('output', 'video_output')`

export function summarizeUsageOutputs(db: AppDatabase, ids: string[]) {
  return db.sqlite.prepare(`
    SELECT COUNT(*) FILTER (WHERE i.kind = 'output') AS imageCount,
      COUNT(*) FILTER (WHERE i.kind = 'video_output') AS videoCount,
      COALESCE(SUM(i.bytes), 0) AS totalBytes
    ${usageOutputs}
  `).get(JSON.stringify(ids)) as MediaStatsRecord
}

export function iterateUsageOutputs(db: AppDatabase, ids: string[]) {
  return db.sqlite.prepare(`
    SELECT t.id AS taskId, t.prompt, i.kind, i.file_path AS filePath, i.mime_type AS mimeType, i.bytes
    ${usageOutputs}
    ORDER BY t.created_at DESC, t.id DESC, i.sort_order, i.created_at, i.rowid
  `).iterate(JSON.stringify(ids)) as Iterable<UsageOutput>
}
