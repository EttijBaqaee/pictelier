import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { AppDatabase } from './lib/db.js'
import { decryptText } from './lib/crypto.js'
import { pauseForStartupFailure, type StartupFailureKind, type StartupIssue, type StartupPageOptions } from './startupConfiguration.js'

const safeReasons: Record<string, StartupIssue> = {
  EACCES: { zh: '数据库文件或目录访问被拒绝', en: 'Access to the database file or directory was denied.' },
  EPERM: { zh: '没有操作数据库文件或目录的权限', en: 'Permission to access the database file or directory was denied.' },
  ENOENT: { zh: '数据库文件或数据目录不存在', en: 'The database file or data directory does not exist.' },
  EISDIR: { zh: '数据库路径指向了目录', en: 'The database path points to a directory.' },
  ENOSPC: { zh: '磁盘可用空间不足', en: 'There is insufficient disk space.' },
  SQLITE_CANTOPEN: { zh: '无法打开数据库文件，请检查挂载和目录权限', en: 'The database file cannot be opened; check its mount and directory permissions.' },
  SQLITE_NOTADB: { zh: '数据库文件不是有效的 SQLite 数据库', en: 'The database file is not a valid SQLite database.' },
  SQLITE_CORRUPT: { zh: '数据库文件已损坏', en: 'The database file is corrupt.' },
  SQLITE_BUSY: { zh: '数据库正被其他进程占用', en: 'The database is busy in another process.' },
  SQLITE_LOCKED: { zh: '数据库已被锁定', en: 'The database is locked.' },
  SQLITE_READONLY: { zh: '数据库无法写入', en: 'The database is read-only.' },
  SQLITE_FULL: { zh: '数据库或磁盘空间已满', en: 'The database or disk is full.' },
  SQLITE_IOERR: { zh: '数据库磁盘读写失败', en: 'Database disk input/output failed.' },
  SQLITE_ERROR: { zh: '数据库结构或查询无法执行', en: 'The database schema or query could not be used.' },
}

// Never echo SQLite messages: they can contain paths, SQL, or stored values.
function describeFailure(error: unknown): StartupIssue {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  const knownReason = Object.hasOwn(safeReasons, code) ? safeReasons[code] : undefined
  const reason = knownReason ?? (error instanceof SyntaxError
    ? { zh: '已保存的数据格式无效', en: 'Stored data has an invalid format.' }
    : { zh: '该启动检查未能完成，请检查数据目录及数据库状态', en: 'The startup check could not finish; check the data directory and database state.' })
  const suffix = knownReason ? ` (${code})` : ''
  return { zh: reason.zh + suffix, en: reason.en + suffix }
}

export async function initializeStartupDatabase(options: StartupPageOptions & { dbPath: string; appSecret: string }): Promise<AppDatabase> {
  let stage: Exclude<StartupFailureKind, 'configuration'> = 'database_open'
  let probe: Database.Database | undefined
  let database: AppDatabase | undefined
  try {
    fs.mkdirSync(path.dirname(options.dbPath), { recursive: true })
    const exists = fs.existsSync(options.dbPath)
    // Existing files are checked read-only, before WAL setup or migrations.
    // A new installation creates its empty database through the same checks.
    probe = new Database(options.dbPath, { readonly: exists, fileMustExist: exists, timeout: 5_000 })
    stage = 'database_check'
    const result = probe.pragma('quick_check(1)') as Array<{ quick_check: string }>
    if (result.length !== 1 || result[0].quick_check !== 'ok') {
      throw Object.assign(new Error('Database integrity verification failed'), { code: 'SQLITE_CORRUPT' })
    }

    // Verify every saved secret before migrations or task recovery can modify
    // existing data. Older schemas may not yet have the encrypted-code column.
    for (const [table, column] of [['provider_profiles', 'api_key_encrypted'], ['usage_codes', 'code_encrypted']] as const) {
      stage = 'database_query'
      const columns = probe.pragma(`table_info(${table})`) as Array<{ name: string }>
      if (!columns.some((item) => item.name === column)) continue
      const rows = probe.prepare(`SELECT ${column} AS payload FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> ''`).iterate() as Iterable<{ payload: string }>
      for (const row of rows) {
        stage = 'secret_decrypt'
        decryptText(row.payload, options.appSecret)
        stage = 'database_query'
      }
    }
    probe.close()
    probe = undefined

    stage = 'database_init'
    database = new AppDatabase(options.dbPath)
    stage = 'database_query'
    // Exercise actual startup and task-search queries without altering data or
    // scanning the entire task archive. New installations may return no rows.
    database.getDistributionSettings()
    database.getDefaultProviderProfile()
    database.listActiveTasks()
    const query = { includeUsageCodeTasksForAdmin: true, limit: 1, offset: 0 }
    database.listTaskPage(query)
    const tasks = database.listTaskPageLight(query)
    database.listTaskImagesForTasks([tasks[0]?.id ?? 'startup-read-check'])
    return database
  } catch (error) {
    if (probe?.open) probe.close()
    if (database?.sqlite.open) database.sqlite.close()
    const issue = stage === 'secret_decrypt'
      ? { zh: '无法解密已保存的供应商密钥或使用码，可能是 APP_SECRET 不匹配或加密数据损坏', en: 'Stored provider keys or access codes could not be decrypted. APP_SECRET may not match, or encrypted data may be damaged.' }
      : describeFailure(error)
    return await pauseForStartupFailure([issue], options, stage)
  }
}
