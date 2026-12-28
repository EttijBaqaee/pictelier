import { useEffect, useRef, useState } from 'react'
import { issueSyncCode, revokeSyncGrant, syncGrants, type SyncGrants, type SyncSchedule } from '../lib/backendBackup'
import Switch from './Switch'
import { copyTextToClipboard } from '../lib/clipboard'
import { t } from '../lib/i18n'
import { useStore } from '../store'

const muted = 'text-xs leading-5 text-gray-500 dark:text-gray-400'
const button = 'min-h-10 rounded-xl border px-3 py-2 text-sm font-medium transition disabled:opacity-50'
const danger = `${button} border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/20`
const neutral = `${button} border-gray-200 bg-white text-gray-700 hover:bg-gray-100 dark:border-white/15 dark:bg-white/5 dark:text-gray-200 dark:hover:bg-white/10`
const date = (ms: number) => new Date(ms).toLocaleString()
const field = 'block min-w-0 w-full rounded-lg border border-gray-200 bg-white px-2 py-2 text-sm tabular-nums dark:border-white/15 dark:bg-gray-800'

export function ScheduleSummary({ plan, enabled }: { plan: SyncSchedule; enabled: boolean }) {
  const cadence = plan.mode === 'hours' ? t('每 {0} 小时', plan.intervalHours) : plan.mode === 'daily'
    ? t('每天 {0}', plan.time) : t('每 {0} 天 {1}', plan.intervalDays, plan.time)
  return <p className={muted}>
    {enabled ? cadence + (plan.mode !== 'hours' && plan.jitter ? ' ±2 min' : '') : t('仅手动同步')}
    {' · '}{plan.window ? t('允许 {0} 至 {1}', plan.window.start, plan.window.end) : t('全天允许')} · UTC+8
  </p>
}

function shortFingerprint(value: string) {
  // Also mask replies from a server that has not yet been upgraded.
  return /^[a-f0-9]{8}(?:…|[a-f0-9]{48})[a-f0-9]{8}$/.test(value) ? `${value.slice(0, 8)}…${value.slice(-8)}` : '…'
}

export function Fingerprint({ label, value }: { label: string; value: string }) {
  return <p className={`min-w-0 py-1 ${muted}`}>{label} <span className="font-mono">{shortFingerprint(value)}</span></p>
}

export default function SyncGrantPanel({ disabled }: { disabled: boolean }) {
  const [data, setData] = useState<SyncGrants>()
  const [issued, setIssued] = useState<{ id: string; code: string }>()
  const [until, setUntil] = useState(0)
  const [seconds, setSeconds] = useState(0)
  const [busy, setBusy] = useState(false)
  const [includeUsers, setUsers] = useState(false)
  const [mode, setMode] = useState<SyncSchedule['mode']>('daily')
  const [hours, setHours] = useState('24')
  const [days, setDays] = useState('2')
  const [time, setTime] = useState('03:00')
  const [jitter, setJitter] = useState(false)
  const [limited, setLimited] = useState(false)
  const [start, setStart] = useState('01:00')
  const [end, setEnd] = useState('06:00')
  const schedule: SyncSchedule = mode === 'hours' ? { mode, intervalHours: Number(hours) }
    : mode === 'days' ? { mode, time, jitter, intervalDays: Number(days) } : { mode, time, jitter }
  if (limited) schedule.window = { start, end }
  const invalid = limited && (!start || !end || start === end) ? t('请设置不同的开始和结束时间')
    : mode === 'hours' && (!Number.isInteger(+hours) || +hours < 1 || +hours > 8760) ? t('请输入 1 至 8760 之间的整数小时')
    : mode === 'days' && (!Number.isInteger(+days) || +days < 1 || +days > 365) ? t('请输入 1 至 365 之间的整数天数')
    : mode !== 'hours' && !time ? t('请选择同步时间') : ''
  const [error, setError] = useState('')
  const version = useRef(0)
  const confirm = useStore(s => s.setConfirmDialog)
  const toast = useStore(s => s.showToast)
  async function refresh() {
    const seq = ++version.current, at = Date.now()
    try {
      const status = await syncGrants()
      if (version.current !== seq) return
      setData(status)
      setIssued(previous => previous?.id === status.pending?.id ? previous : undefined)
      setUntil(status.pending ? at + status.pending.remainingMs : 0)
      setError('')
    } catch (err) { if (seq === version.current) setError(err instanceof Error ? t(err.message) : t('读取失败')) }
  }
  useEffect(() => {
    if (busy) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), data?.pending ? 1500 : 15000)
    return () => { version.current++; window.clearInterval(timer) }
  }, [busy, Boolean(data?.pending), disabled])
  useEffect(() => {
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000))
      setSeconds(left)
      if (!left) setIssued(undefined)
    }
    tick()
    if (until) {
      const timer = window.setInterval(tick, 200)
      return () => window.clearInterval(timer)
    }
  }, [until])
  async function change(id?: string) {
    setError(''); setBusy(true); version.current++
    try {
      if (id) {
        await revokeSyncGrant({ id })
        if (id === data?.pending?.id) { setIssued(undefined); setUntil(0) }
        toast(t('已撤销'), 'success')
      } else {
        const at = Date.now(), result = await issueSyncCode(schedule, includeUsers)
        setUntil(at + result.validForMs)
        setIssued(result)
        setData(previous => previous && { ...previous, pending: { id: result.id, remainingMs: result.validForMs, schedule, includeUsers } })
      }
    } catch (err) { toast(err instanceof Error ? t(err.message) : t('操作失败'), 'error') }
    finally { setBusy(false) }
  }
  const pending = seconds > 0 ? data?.pending : null
  return <fieldset disabled={disabled || busy} className="min-w-0 space-y-3 pb-4">
    <div>
      {data?.sourceEnabled ? <p className={muted}>{t('只把配对码交给可信的接收端。区分大小写，30 秒内仅可使用一次，重新生成会使旧码失效。')}</p>
        : data && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/10 dark:text-amber-200">
          <p className="mb-1 text-sm font-medium">{t('被同步端未启用')}</p>
          {t('如需允许其他实例从本机同步，请在编排中设置 ALLOW_SYNC_SOURCE=yes 并重建容器。主动接收作品不受影响。')}
        </div>}
      {data && <Fingerprint label={t('本机指纹')} value={data.fingerprint} />}
    </div>
    {data?.sourceEnabled && <div className="space-y-3 rounded-xl border border-gray-200/80 p-3 dark:border-white/10">
      <div className="flex items-start justify-between gap-3 border-b border-gray-100 pb-3 dark:border-white/10">
        <div><div className="font-medium">{t('同时同步使用码用户作品')}</div>
          <p className={includeUsers ? 'mt-1 text-xs leading-5 text-amber-700 dark:text-amber-300' : muted}>{includeUsers
            ? t('将发送对应使用码、提示词、参考图和生成结果。请只授权可信的接收端。') : t('仅管理员作品')}</p>
        </div>
        <Switch checked={includeUsers} onChange={setUsers} label={t('同时同步使用码用户作品')} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1"><span className="font-medium">{t('自动同步预设')}</span><span className={muted}>{t('北京时间（UTC+8）')}</span></div>
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-white/[0.06]">
        {(['hours', 'daily', 'days'] as const).map(id => <button key={id} type="button" aria-pressed={mode === id} onClick={() => setMode(id)}
          className={`min-h-9 rounded-lg px-1 py-1 text-xs font-medium ${mode === id ? 'bg-white text-blue-600 shadow-sm dark:bg-gray-700 dark:text-blue-300' : 'text-gray-500 dark:text-gray-400'}`}>
          {id === 'hours' ? t('每 N 小时') : id === 'daily' ? t('每天') : t('每 N 天')}
        </button>)}
      </div>
      <div className={`grid gap-2 ${mode === 'days' ? 'grid-cols-2' : 'grid-cols-1'}`}>
        {mode !== 'daily' && <label className="min-w-0 space-y-1"><span className={muted}>{mode === 'hours' ? t('间隔小时数') : t('间隔天数')}</span>
          <input type="number" inputMode="numeric" min={1} max={mode === 'hours' ? 8760 : 365} step={1} className={field}
            value={mode === 'hours' ? hours : days} onChange={e => (mode === 'hours' ? setHours : setDays)(e.target.value)} /></label>}
        {mode !== 'hours' && <label className="min-w-0 space-y-1"><span className={muted}>{t('同步时间')}</span>
          <input type="time" className={field} value={time} onChange={e => setTime(e.target.value)} /></label>}
      </div>
      {mode !== 'hours' && <div className="flex items-center justify-between gap-2">{t('±2 分钟随机窗口')}<Switch checked={jitter} onChange={setJitter} label={t('±2 分钟随机窗口')} /></div>}
      <div className="flex items-center justify-between gap-2 border-t border-gray-100 pt-3 dark:border-white/10">{t('限制允许同步时段')}<Switch checked={limited} onChange={setLimited} label={t('限制允许同步时段')} /></div>
      {limited && <div className="grid grid-cols-2 gap-2">
        <label className="min-w-0 space-y-1"><span className={muted}>{t('开始时间')}</span><input type="time" className={field} value={start} onChange={e => setStart(e.target.value)} /></label>
        <label className="min-w-0 space-y-1"><span className={muted}>{t('结束时间')}</span><input type="time" className={field} value={end} onChange={e => setEnd(e.target.value)} /></label>
      </div>}
      <p className={muted}>{limited ? t('可跨午夜，不含结束时刻。时段外的手动和自动同步会预约到下次开放。') : t('未限制时段，全天允许同步。')}</p>
      <p className={muted}>{t('范围和时间仅对新生成的配对码生效。更改已有授权需重新配对。')}</p>
      {invalid && <p role="alert" className="text-xs text-red-500">{invalid}</p>}
    </div>}
    {pending && <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-400/25 dark:bg-blue-500/10">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-700 dark:text-blue-300">
        {t('一次性配对码')}<span className="tabular-nums">{t('剩余 {0} 秒', seconds)}</span>
      </div>
      <p className="text-xs font-medium">{t('本码授权：{0}', pending.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品'))}</p>
      <ScheduleSummary plan={pending.schedule} enabled />
      {issued?.id === pending.id ? <>
        <code className="block text-center font-mono text-lg font-semibold tracking-wide select-all sm:text-xl">{issued.code}</code>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={neutral} onClick={() => void copyTextToClipboard(issued.code).then(() => toast(t('配对码已复制'), 'success'), () => toast(t('复制失败，请手动选择配对码'), 'error'))}>{t('复制配对码')}</button>
          <button type="button" className={danger} onClick={() => void change(pending.id)}>{t('立即作废')}</button>
        </div>
      </> : <button type="button" className={`${danger} w-full`} onClick={() => void change(pending.id)}>{t('作废已生成的配对码')}</button>}
    </div>}
    {data?.sourceEnabled && <button type="button" disabled={Boolean(invalid)} className={`${button} w-full border-blue-500 bg-blue-500 text-white hover:bg-blue-600`} onClick={() => void change()}>{pending ? t('重新生成配对码') : t('生成配对码')}</button>}
    <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-white/10">
      <div className="flex items-center justify-between gap-2 font-medium">{t('已授权的接收端')}<button type="button" className={`${neutral} min-h-8! py-1! text-xs!`} onClick={() => void refresh()}>{t('刷新')}</button></div>
      {data?.grants.length === 0 && <p className={muted}>{t('暂无同步授权')}</p>}
      {data?.grants.map(g => <div key={g.id} className="space-y-1 rounded-xl border border-gray-200/80 p-3 dark:border-white/10">
        <div className="flex flex-wrap items-center justify-between gap-1 font-medium"><span>{t('槽位 {0}', g.slot)}</span>
          <ScheduleSummary plan={g.schedule} enabled={g.enabled} /></div>
        <Fingerprint label={t('接收端指纹')} value={g.fingerprint} />
        <p className={muted}>{g.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品')}</p>
        <p className={muted}>{t('授权时间：{0}', date(g.issuedAt))}<br />{g.lastUsedAt ? t('最近连接：{0}', date(g.lastUsedAt)) : t('尚未连接')}</p>
        <button type="button" className={`${danger} mt-2 w-full`} onClick={() => confirm({ title: t('撤销同步授权'), tone: 'danger', confirmText: t('确认撤销'),
          message: t('撤销指纹 {0} 的槽位 {1}？手动和定时同步都将停止，已入库的作品不受影响。', shortFingerprint(g.fingerprint), g.slot), action: () => void change(g.id) })}>{t('撤销授权')}</button>
      </div>)}
    </div>
    {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
  </fieldset>
}
