import { accessSync, constants, lstatSync, realpathSync, statfsSync } from 'node:fs'
import path from 'node:path'

// This page is available before login. Inspect only known names, never list the
// directory, follow links, read configuration contents or open a SQLite handle.
type State = 'present' | 'empty' | 'missing' | 'blocked' | 'link' | 'wrong' | 'unknown'
type Probe = { state: State; bytes?: number; modified?: string; read?: boolean; write?: boolean }
const labels: Record<State, [string, string]> = {
  present: ['存在', 'Present'], empty: ['空文件', 'Empty file'], missing: ['未找到', 'Not found'],
  blocked: ['权限不足', 'Access denied'], link: ['链接，未跟随', 'Link skipped'],
  wrong: ['类型不符', 'Wrong type'], unknown: ['无法检查', 'Unavailable'],
}
function probe(file: string, folder = false): Probe {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink() || realpathSync(file) !== file) return { state: 'link' }
    if (folder ? !stat.isDirectory() : !stat.isFile()) return { state: 'wrong' }
    const can = (mode: number) => {
      try { accessSync(file, mode | (folder ? constants.X_OK : 0)); return true } catch { return false }
    }
    return { state: !folder && !stat.size ? 'empty' : 'present', read: can(constants.R_OK), write: can(constants.W_OK),
      ...(!folder && { bytes: stat.size, modified: stat.mtime.toISOString().slice(0,19).replace('T',' ') }) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { state: code === 'ENOENT' ? 'missing' : code === 'EACCES' || code === 'EPERM' ? 'blocked' : 'unknown' }
  }
}

function size(bytes: number) {
  const index = Math.min(5, Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)))
  return `${Number((bytes / 1024 ** index).toFixed(2))} ${['B','KiB','MiB','GiB','TiB','PiB'][index]}`
}
const pair = (zh: string, en: string) => `${zh}<span class="en" lang="en">${en}</span>`
function row(name: string, description: string, item: Probe, optional = false) {
  const label = labels[item.state]
  const bad = !optional && (item.state !== 'present' || !item.read || !item.write)
  const rights = item.read === undefined ? '' : [item.read ? 'R' : '–', item.write ? 'W' : '–'].join('')
  const amount = item.bytes === undefined ? '' : `<b title="${item.bytes} B">${size(item.bytes)}</b>`
  return `<div class="file${bad ? ' warn' : ''}"><dt>${pair(name,description)}</dt><dd>${pair(label[0],label[1])}</dd><dd>${amount} <code>${rights}</code>${item.modified ? `<small>${item.modified} UTC</small>` : ''}</dd></div>`
}

export function startupDiagnostics(dataDir: string) {
  const folder = probe(dataDir, true)
  const child = (name: string, directory = false): Probe => folder.state === 'present'
    ? probe(path.join(dataDir,name), directory) : { state: folder.state === 'wrong' ? 'unknown' : folder.state }
  const db = child('app.db'), wal = child('app.db-wal'), shm = child('app.db-shm')
  const config = probe(path.resolve('.env'))
  let disk = '—'
  if (folder.state === 'present') {
    try {
      const stats = statfsSync(dataDir)
      disk = `${size(stats.bavail * stats.bsize)} / ${size(stats.blocks * stats.bsize)}`
    } catch { /* Missing statfs support is not a second startup failure. */ }
  }
  const hint = db.state === 'missing' ? pair('全新安装可能尚未建库。若是升级，请先核对原数据卷是否挂载，勿直接创建空库。',
    'A fresh install may not have a database yet. For upgrades, verify the original mount before creating any database.')
    : db.state === 'empty' ? pair('主库为 0 字节。如果此前有数据，请先核对挂载和备份。','The database is empty. If this is unexpected, check the mount and backup first.')
      : pair('应用设置保存在主库中。备份时保留整个数据目录，不要单独删除日志文件。',
        'Settings live in the database. Back up the whole directory and keep the sidecar files.')
  const vars = ['APP_SECRET','ADMIN_PASSWORD'].map(name => {
    const value = process.env[name]
    const valid = !!value && value.length >= 8 && !/\s/u.test(value)
    return `<div class="variable"><code>${name}</code><span class="${valid ? '' : 'warn'}">${!value ? '未设置 · Missing' : valid ? '已设置 · Set' : '格式错误 · Invalid'}</span></div>`
  }).join('')
  return `<section class="diagnostics" aria-label="启动诊断"><div class="heading"><h2>启动诊断 <span lang="en">Diagnostics</span></h2><a href="">刷新检查 · Refresh</a></div>
    <dl>${row('数据目录','Data directory',folder)}${row('app.db','SQLite · 数据与设置',db)}
    <div class="disk"><dt>${pair('可用 / 总空间','Free / total')}</dt><dd>${disk}</dd></div></dl>
    <p class="hint">${hint}</p>
    <details><summary>日志、目录和部署配置 · Files &amp; configuration</summary>
    <dl>${row('app.db-wal','WAL · 写入日志',wal,true)}${row('app.db-shm','SHM · 共享内存',shm,true)}${row('媒体目录','Media',child('media',true),true)}${row('备份目录','Backups',child('backups',true),true)}${row('.env','Working directory · 工作目录',config,true)}</dl>
    <div class="variables">${vars}</div>
    <p class="hint">${pair('编排可直接注入环境变量，容器内看不到 .env 并不表示未配置。WAL 和 SHM 按需生成。',
      'Compose can inject variables without a visible .env file. WAL and SHM files are optional.')}</p></details>
    <small class="stamp">${pair('R 可读 · W 可写 · 文件时间为最后修改时间。仅检查元数据，不验证内容。',
      'R read · W write · Last modified in UTC. Metadata only, not a content check.')}</small>
    <small class="stamp">检查时间 · Checked ${new Date().toISOString().slice(0,19).replace('T',' ')} UTC</small></section>`
}

export const diagnosticsCss = `
.card{max-width:660px}.diagnostics{margin:20px 0;border-block:1px solid var(--border);padding:16px 0;font-size:13px}.heading,.disk,.variable{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}.heading h2{font-size:15px;margin:0}.heading h2 span{font-size:12px;font-weight:400;color:var(--muted)}.heading a{color:var(--blue);font-size:12px;text-decoration:none}.diagnostics dl{margin:8px 0}.file,.disk{border-bottom:1px solid var(--border);padding:9px 0}.file{display:grid;align-items:center;grid-template-columns:minmax(106px,1fr) minmax(80px,.7fr) minmax(166px,1fr);gap:6px}.diagnostics dd{margin:0}.diagnostics dd:last-child{text-align:right;font-variant-numeric:tabular-nums}.file code{color:var(--muted);font-size:11px}.file small,.file .en,.disk .en{font-size:11px}.diagnostics .warn,.file.warn dd:nth-child(2){color:var(--warning-text)}.hint{padding:9px 12px;border-radius:10px;background:var(--soft);font-size:12px}.diagnostics summary{cursor:pointer;font-weight:500;color:var(--blue);margin:12px 0}.variables{margin:12px 0}.variable{padding:3px 0;font-size:12px}.stamp{margin-top:10px;font-size:11px}.instructions{border:0;padding:0}.status code{font-size:11px}.card{overflow-wrap:anywhere}
@media(max-width:480px){main{padding:14px 10px}.card{padding:16px}.file{grid-template-columns:minmax(100px,1fr) 1fr;gap:2px}.file dd:nth-child(2){text-align:right}.file dd:last-child{grid-column:1/-1;display:flex;align-items:center;gap:6px;text-align:left;flex-wrap:wrap}.file small{margin-left:auto;font-size:10px}.diagnostics summary{font-size:12px}.status code{display:block}}`
