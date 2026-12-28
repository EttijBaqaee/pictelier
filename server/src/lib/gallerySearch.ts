import { setImmediate as yieldTurn } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import type { AppDatabase, TaskListQueryInput, TaskSearchRow } from './db.js'
import { buildTaskSearchText, normalizeSearchText, searchableFromRow, type AuthRoleForSearch } from './taskSearchText.js'
import { decryptText } from './crypto.js'

type Filters = Omit<TaskListQueryInput, 'limit' | 'offset'>
const marker = '\ufdd0'

// Connection-local derived data. Nothing is added to backups or to the .25 schema.
// Keep codes out of the index: expand them only for the current authorized query.
export class GallerySearch {
  private initialized = false
  private trigram = false
  private cache = new Map<string, string[]>()
  constructor(private db: AppDatabase, private secret: string) {}

  private init() {
    const sql = this.db.sqlite
    sql.exec(`
      CREATE TEMP TABLE search_dirty(id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE search_docs(id TEXT UNIQUE NOT NULL, admin TEXT NOT NULL, user TEXT NOT NULL);
      INSERT INTO search_dirty SELECT id FROM tasks;
      CREATE TEMP TRIGGER search_insert AFTER INSERT ON main.tasks BEGIN INSERT OR IGNORE INTO search_dirty VALUES (new.id); END;
      CREATE TEMP TRIGGER search_delete AFTER DELETE ON main.tasks BEGIN INSERT OR IGNORE INTO search_dirty VALUES (old.id); END;
      CREATE TEMP TRIGGER search_edit AFTER UPDATE ON main.tasks WHEN
        old.status IS NOT new.status OR old.current_step IS NOT new.current_step OR old.params_json IS NOT new.params_json OR
        old.is_favorite IS NOT new.is_favorite OR old.is_archived IS NOT new.is_archived OR old.prompt IS NOT new.prompt OR
        old.provider_profile_id IS NOT new.provider_profile_id OR old.owner_usage_code_id IS NOT new.owner_usage_code_id OR
        old.provider_profile_model IS NOT new.provider_profile_model OR old.owner_kind IS NOT new.owner_kind OR
        old.task_type IS NOT new.task_type OR old.created_at IS NOT new.created_at
        BEGIN INSERT OR IGNORE INTO search_dirty VALUES (new.id); END;
      CREATE TEMP TRIGGER search_media_add AFTER INSERT ON main.task_images BEGIN INSERT OR IGNORE INTO search_dirty VALUES (new.task_id); END;
      CREATE TEMP TRIGGER search_media_remove AFTER DELETE ON main.task_images BEGIN INSERT OR IGNORE INTO search_dirty VALUES (old.task_id); END;
      CREATE TEMP TRIGGER search_media_edit AFTER UPDATE ON main.task_images BEGIN INSERT OR IGNORE INTO search_dirty VALUES (old.task_id),(new.task_id); END;
      CREATE TEMP TRIGGER search_provider AFTER UPDATE OF name,remark_name ON main.provider_profiles BEGIN
        INSERT OR IGNORE INTO search_dirty SELECT id FROM tasks WHERE provider_profile_id = new.id; END;
      CREATE TEMP TRIGGER search_owner AFTER UPDATE OF name,code_encrypted ON main.usage_codes BEGIN
        INSERT OR IGNORE INTO search_dirty SELECT id FROM tasks WHERE owner_usage_code_id = new.id; END;
      CREATE TEMP TRIGGER search_owner_delete AFTER DELETE ON main.usage_codes BEGIN
        INSERT OR IGNORE INTO search_dirty SELECT id FROM tasks WHERE owner_usage_code_id = old.id; END;
    `)
    try {
      sql.exec(`CREATE VIRTUAL TABLE temp.search_tri USING fts5(id UNINDEXED,admin,user,
        content='search_docs',content_rowid='rowid',tokenize='trigram case_sensitive 1')`)
      this.trigram = true
    } catch { /* SQLite without trigram: use the same normalized documents. */ }
    this.initialized = true
  }

  private refreshBatch(ids: string[]) {
    const sql = this.db.sqlite
    const marks = ids.map(() => '?').join(',')
    const rows = sql.prepare(`SELECT t.id,t.prompt,t.task_type taskType,t.status,t.current_step currentStep,t.params_json paramsJson,
      t.provider_profile_id providerProfileId,t.provider_profile_model providerProfileModel,t.owner_kind ownerKind,
      CASE t.owner_kind WHEN 'admin' THEN '管理员' WHEN 'usage_code' THEN coalesce(u.name, '已删除使用码') ELSE '历史任务' END ownerLabel,
      u.id codeId,p.name,p.remark_name remarkName FROM tasks t LEFT JOIN usage_codes u ON t.owner_usage_code_id=u.id
      LEFT JOIN provider_profiles p ON p.id=t.provider_profile_id WHERE t.id IN (${marks})`).all(...ids) as
      Array<TaskSearchRow & { codeId: string | null; name: string | null; remarkName: string | null }>
    const grouped = new Map<string, ReturnType<AppDatabase['listTaskImages']>>()
    for (const image of this.db.listTaskImagesForTasks(ids)) {
      const group = grouped.get(image.taskId) ?? []
      group.push(image)
      grouped.set(image.taskId, group)
    }
    if (this.trigram) sql.prepare(`DELETE FROM search_tri WHERE rowid IN (SELECT rowid FROM search_docs WHERE id IN (${marks}))`).run(...ids)
    sql.prepare(`DELETE FROM search_docs WHERE id IN (${marks})`).run(...ids)
    const insert = sql.prepare('INSERT INTO search_docs(id,admin,user) VALUES (?,?,?)')
    const index = this.trigram ? sql.prepare('INSERT INTO search_tri(rowid,id,admin,user) VALUES (?,?,?,?)') : null
    for (const row of rows) {
      const document = (role: AuthRoleForSearch) => normalizeSearchText(buildTaskSearchText(searchableFromRow(
        { ...row, ownerUsageCodeCode: row.codeId ? marker : null }, grouped.get(row.id) ?? [],
        row.name == null ? null : { name: row.name, remarkName: row.remarkName }, role,
      ), role))
      const admin = document('admin'), user = document('user')
      const rid = insert.run(row.id, admin, user).lastInsertRowid
      index?.run(rid, row.id, admin, user)
    }
    sql.prepare(`DELETE FROM search_dirty WHERE id IN (${marks})`).run(...ids)
  }

  async ids(filters: Filters, role: AuthRoleForSearch, query: string, tags: string[], mode: 'include' | 'exclude', cancelled: () => boolean) {
    if (!this.initialized) this.init()
    const sql = this.db.sqlite
    const dirty = sql.prepare('SELECT id FROM search_dirty LIMIT 200')
    while (!cancelled()) {
      const rows = dirty.all() as { id: string }[]
      if (!rows.length) break
      this.cache.clear()
      sql.transaction(() => this.refreshBatch(rows.map(r => r.id)))()
      await yieldTurn()
    }
    if (cancelled()) return []
    const key = createHash('sha256').update(JSON.stringify([filters, role, query, tags, mode])).digest('hex')
    const cached = this.cache.get(key)
    if (cached) return cached
    const { whereSql, params } = this.db.buildTaskListWhereClause(filters)
    const conditions = [whereSql ? whereSql.replace(/^\s*WHERE\s+/i, '') : '1']
    const codes = new Map<string, string>()
    const allowed = filters.ownerUsageCodeIds
    const codeRows = sql.prepare(`SELECT id, code_encrypted secret FROM usage_codes ${allowed ? `WHERE id IN (${allowed.map(() => '?').join(',')})` : ''}`)
      .all(...(allowed ?? [])) as Array<{id: string; secret: string}>
    for (const row of codeRows) {
      try { codes.set(row.id, normalizeSearchText(decryptText(row.secret, this.secret))) } catch { /* deleted key */ }
    }
    const column = role === 'admin' ? 'admin' : 'user'
    const term = (raw: string, exclude: boolean) => {
      const q = normalizeSearchText(raw.trim())
      if (!q) { if (exclude) conditions.push('0'); return }
      const matches = [...codes].filter(([, code]) => code.includes(q)).map(([id]) => id)
      // Whitespace may span two terms including a dynamic code. Verify those
      // against the expanded document without persisting decrypted values.
      let clause: string
      if (/\s/.test(q) || q.includes(marker)) {
        clause = `instr(replace(d.${column},'${marker}',coalesce((SELECT value FROM json_each(?) WHERE key=tasks.owner_usage_code_id),'')), ?) > 0`
        params.push(JSON.stringify(Object.fromEntries(codes)))
        params.push(q)
      } else {
        if (this.trigram && Array.from(q).length >= 3 && !q.includes('\0')) {
          clause = `tasks.id IN (SELECT id FROM search_tri WHERE search_tri MATCH ?)`
          params.push(`${column} : "${q.replaceAll('"','""')}"`)
        } else {
          clause = `instr(d.${column}, ?) > 0`
          params.push(q)
        }
        if (matches.length) {
          clause += ` OR coalesce(tasks.owner_usage_code_id,'') IN (SELECT value FROM json_each(?))`
          params.push(JSON.stringify(matches))
        }
      }
      conditions.push(`${exclude ? 'NOT ' : ''}(${clause})`)
    }
    term(query, false)
    for (const tag of tags) term(tag, mode === 'exclude')
    const rows = sql.prepare(`SELECT tasks.id FROM tasks JOIN search_docs d ON d.id=tasks.id
      WHERE ${conditions.join(' AND ')} ORDER BY tasks.created_at DESC,tasks.id DESC`).all(...params) as {id:string}[]
    const ids = rows.map(row => row.id)
    if (ids.length <= 100_000) {
      if (this.cache.size >= 4) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, ids)
    }
    return ids
  }
}
