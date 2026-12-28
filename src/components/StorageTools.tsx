import { useCallback, useEffect, useRef, useState } from 'react'
import { appFetch } from '../lib/appUrl'
import { t } from '../lib/i18n'
import { refreshAuthStatus, refreshTasksFromServer, useStore } from '../store'

type Status = { paused: boolean; ready: boolean; uploading: number; queued: number; running: number; downloading: number; busy: boolean }
type Stats = { media: { kind: string; count: number; bytes: number }[]; free: number; capacity: number; backups: number;
  owners: { id: string; name: string; tasks: number; bytes: number }[] }
type Preview = { names: string[]; bytes: number; token: string }
type Result = { completed: number; skipped: number; released: number }
const kinds: Record<string,string> = { input: '参考图', video_input: '视频参考图', mask: '遮罩和标注', output: '生成图片', video_output: '生成视频', thumb: '缩略图' }
const actions = { orphans: '清理无关联文件', backups: '清理旧备份', history: '按日期清理作品', thumbnails: '修复缩略图及视频封面' }
const button = 'rounded-xl border border-gray-300/70 px-3 py-2 text-sm font-medium hover:bg-gray-100 disabled:opacity-45 dark:border-white/15 dark:hover:bg-white/10'
const input = 'min-w-0 max-w-full rounded-xl border border-gray-300/70 bg-white px-2 py-2 text-sm dark:border-white/15 dark:bg-gray-900'
const size = (bytes: number) => {
  const rank = Math.min(4, Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)))
  return `${Number((bytes / 1024 ** rank).toFixed(1))} ${['B','KiB','MiB','GiB','TiB'][rank]}`
}

async function api<T>(route: string, body?: unknown, method = 'POST', signal?: AbortSignal): Promise<T> {
  const response = await appFetch(`/api/admin/${route}`, { cache: 'no-store', signal, ...(body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) })
  const result = await response.json()
  if (!response.ok) throw new Error(t(result.message || `HTTP ${response.status}`))
  return result
}

export default function StorageTools() {
  const [status, setStatus] = useState<Status>()
  const [stats, setStats] = useState<Stats>()
  const [action, setAction] = useState<keyof typeof actions>('orphans')
  const [days, setDays] = useState('30')
  const [owner, setOwner] = useState('admin')
  const [before, setBefore] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const confirm = useStore(s => s.setConfirmDialog)
  const update = useCallback(async (loadStats = false, signal?: AbortSignal) => {
    const next = await api<Status>('operations', undefined, 'GET', signal)
    if (!signal?.aborted) setStatus(next)
    if (loadStats) setStats(await api<Stats>('storage', undefined, 'GET', signal))
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const poll = (initial = false) => {
      if (active.current || document.hidden) return
      void update(initial, controller.signal).catch(error => { if (!controller.signal.aborted) setMessage(error.message) })
    }
    poll(true)
    const id = window.setInterval(poll, 5000)
    return () => { controller.abort(); clearInterval(id) }
  }, [update])

  const run = async (fn: () => Promise<void>) => {
    if (active.current) return
    active.current = true
    setBusy(true); setMessage('')
    try { await fn() } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false); active.current = false }
  }
  const check = () => run(async () => {
    setPreview(undefined)
    const options = action === 'history' ? { owner, before: new Date(`${before}T00:00:00`).toISOString() }
      : action === 'thumbnails' ? {} : { days: Number(days) }
    setPreview(await api<Preview>('storage/preview', { action, ...options }))
  })
  const execute = (plan: Preview) => confirm({
    title: t(actions[action]), tone: action === 'thumbnails' ? undefined : 'danger',
    message: action === 'thumbnails' ? t('确认修复 {0} 个预览？不会重新生成原图。', plan.names.length)
      : t('将永久删除预览中的 {0} 项，预计释放 {1}。此操作无法撤销。', plan.names.length, size(plan.bytes)),
    confirmText: t('确认执行'), action: () => { void run(async () => {
      setPreview(undefined)
      const result = await api<Result>('storage/confirm', { token: plan.token })
      setMessage(t('已处理 {0} 项，跳过 {1} 项，释放 {2}。', result.completed, result.skipped, size(result.released)))
      await refreshTasksFromServer({ force: true, silent: true })
      await update(true)
    }) },
  })
  return <section className="space-y-3 rounded-2xl border border-gray-200/80 p-4 text-sm text-gray-800 dark:border-white/10 dark:text-gray-100">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{t('维护与存储')}</h3>
      {status && <button type="button" className={button} disabled={busy || status.busy} onClick={() => run(async () => {
        setStatus(await api<Status>('operations', { paused: !status.paused }, 'PUT'))
        await refreshAuthStatus({ silent: true })
      })}>{status.paused ? t('恢复接单') : t('暂停接单')}</button>}
    </div>
    {status && <div className="space-y-1 rounded-xl bg-gray-100/80 p-3 text-xs leading-5 dark:bg-white/5">
      <div className={status.ready ? 'font-semibold text-emerald-600 dark:text-emerald-400' : 'font-medium'} role="status">
        {status.ready ? t('队列已清空，可以安全升级') : status.busy ? t('维护任务进行中') : status.paused ? t('正在等待已有任务完成') : t('正常接单')}
      </div>
      {t('上传 {0} · 排队 {1} · 执行 {2} · 下载 {3}', status.uploading, status.queued, status.running, status.downloading)}
      {status.paused && <p>{t('暂停设置在重启后保留，升级完成后请手动恢复接单。')}</p>}
    </div>}
    {stats && <>
      <div className="flex items-baseline justify-between gap-2"><span>{t('可用空间')} <strong>{size(stats.free)}</strong> / {size(stats.capacity)}</span>
        <button className="text-xs text-blue-600 dark:text-blue-400" type="button" disabled={busy} onClick={() => run(() => update(true))}>{t('刷新')}</button>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700"><div className="h-full bg-blue-500" style={{ width: `${100 - 100 * stats.free / Math.max(stats.capacity,1)}%` }} /></div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
        {Object.entries(kinds).map(([key,label]) => <div key={key}><div className="text-gray-500 dark:text-gray-400">{t(label)}</div><b>{size(stats.media.find(m => m.kind === key)?.bytes ?? 0)}</b></div>)}
        <div><div className="text-gray-500 dark:text-gray-400">{t('备份文件')}</div><b>{size(stats.backups)}</b></div>
      </div>
      <details><summary className="cursor-pointer text-xs">{t('各使用码用量（逻辑大小，硬链接可能重复计算）')}</summary>
        <div className="mt-2 max-h-36 overflow-y-auto">{stats.owners.map(o => <div key={o.id} className="flex justify-between gap-3 py-1 text-xs"><span className="break-all">{o.name} · {o.id.slice(0,6)}</span><span className="shrink-0">{o.tasks} · {size(o.bytes)}</span></div>)}</div>
      </details>
      <fieldset disabled={busy} onChange={() => setPreview(undefined)} className="flex min-w-0 flex-wrap items-center gap-2 border-t border-gray-300/40 pt-3">
        <select aria-label={t('存储操作')} className={input} value={action} onChange={e => setAction(e.target.value as keyof typeof actions)}>
          {Object.entries(actions).map(([k,v]) => <option key={k} value={k}>{t(v)}</option>)}
        </select>
        {action === 'history' ? <>
          <select className={input} value={owner} onChange={e => setOwner(e.target.value)} aria-label={t('所有者')}><option value="admin">{t('管理员')}</option>
            {stats.owners.map(o => <option key={o.id} value={o.id}>{o.name} · {o.id.slice(0,6)}</option>)}
          </select>
          <label className="text-xs">{t('早于')} <input type="date" className={input} value={before} onChange={e => setBefore(e.target.value)} /></label>
          <p className="w-full text-xs">{t('排除收藏、归档、部分成功、中断及含作品的失败任务。')}</p>
        </> : action !== 'thumbnails' && <label className="text-xs"><input className={`${input} w-20`} type="number" min={1} max={3650} value={days} onChange={e => setDays(e.target.value)} /> {t('天以前')}</label>}
        {action === 'backups' && <p className="w-full text-xs">{t('保留最近一份，跳过导入目录和用户导出。')}</p>}
        <button className={button} type="button" disabled={action === 'history' ? !before : !days || +days < 1 || +days > 3650} onClick={check}>{t('预览范围')}</button>
      </fieldset>
    </>}
    {preview && <div className="space-y-2 rounded-xl bg-gray-100/80 p-3 text-xs dark:bg-white/5">
      <p>{t('本批 {0} 项（最多 200 项），预计释放 {1}', preview.names.length, size(preview.bytes))}</p>
      <ul className="max-h-32 overflow-y-auto break-all font-mono">{preview.names.map(n => <li key={n}>{n}</li>)}</ul>
      {!status?.ready && <p>{t('请先暂停接收新任务并等待队列清空')}</p>}
      <button className={button} disabled={busy || !status?.ready || !preview.names.length} type="button" onClick={() => execute(preview)}>{t('确认范围并继续')}</button>
    </div>}
    {(message || busy) && <p className="text-xs leading-5" role="status">{busy ? t('正在处理…') : message}</p>}
  </section>
}
