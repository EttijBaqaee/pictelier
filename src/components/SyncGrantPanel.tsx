import { useEffect, useRef, useState } from 'react'
import { changeSyncPolicy, issueSyncCode, revokeSyncGrant, setSyncUploadLimit, syncGrants, type SyncGrants, type SyncInterval, type SyncSchedule } from '../lib/backendBackup'
import Switch from './Switch'
import SyncSourcePause from './SyncSourcePause'
import { copyTextToClipboard } from '../lib/clipboard'
import { t } from '../lib/i18n'
import { useStore } from '../store'

const muted = 'text-xs leading-5 text-gray-500 dark:text-gray-400'
const button = 'min-h-10 rounded-xl border px-3 py-2 text-sm font-medium transition disabled:opacity-50'
const danger = `${button} border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/20`
const neutral = `${button} border-gray-200 bg-white text-gray-700 hover:bg-gray-100 dark:border-white/15 dark:bg-white/5 dark:text-gray-200 dark:hover:bg-white/10`
const date = (ms: number) => new Date(ms).toLocaleString()
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
const field = 'block min-w-0 w-full rounded-lg border border-gray-200 bg-white px-2 py-2 text-sm tabular-nums dark:border-white/15 dark:bg-gray-800'

export function ScheduleSummary({ plan, interval, windowOnly }: { plan: SyncSchedule; interval?: SyncInterval; windowOnly?: boolean }) {
  if (!plan.window) return <p className={muted}>{t('同步时间或允许时段无效')}</p>
  const { start, end } = plan.window
  const cadence = !interval ? t('仅手动同步') : interval.unit === 'days' ? t('每 {0} 天', interval.days)
    : interval.minutes < 60 ? t('每 {0} 分钟', interval.minutes) : interval.minutes % 60 === 0 ? t('每 {0} 小时', interval.minutes / 60)
    : t('每 {0} 小时 {1} 分钟', Math.floor(interval.minutes / 60), interval.minutes % 60)
  return <p className={muted}>
    {!windowOnly && `${cadence} · `}{t('定时同步时段：{0} 至 {1}', start, start > end ? t('次日 {0}', end) : end)} · UTC+8
  </p>
}

function shortFingerprint(value: string) {
  // Also mask replies from a server that has not yet been upgraded.
  return /^[a-f0-9]{8}(?:…|[a-f0-9]{48})[a-f0-9]{8}$/.test(value) ? `${value.slice(0, 8)}…${value.slice(-8)}` : '…'
}

export function Fingerprint({ label, value }: { label: string; value: string }) {
  return <p className={`min-w-0 py-1 ${muted}`}>{label} <span className="font-mono">{shortFingerprint(value)}</span></p>
}

function PolicyEditor({ grant, refresh }: { grant: SyncGrants['grants'][number]; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState<{ start: string; end: string; revision: number }>()
  const [busy, setBusy] = useState(false)
  const toast = useStore(s => s.showToast)
  const confirm = useStore(s => s.setConfirmDialog)
  const duration = draft && (minutes(draft.end) - minutes(draft.start) + 1440) % 1440
  const toggle = grant.automatic ? t('不允许自动同步') : t('允许自动同步')
  const note = t('关闭会取消自动预约，保留手动同步和当前传输。恢复允许后，接收端需自行重新开启计划。')
  async function save(automatic: boolean, edit = false) {
    setBusy(true)
    try {
      const window = edit && draft ? { start: draft.start, end: draft.end } : grant.schedule.window
      await changeSyncPolicy(grant.id, edit && draft ? draft.revision : grant.revision, { window }, automatic)
      setDraft(undefined)
      toast(t('已更新同步策略'), 'success')
    } catch (err) { toast(err instanceof Error ? t(err.message) : t('保存失败'), 'error') }
    finally { await refresh(); setBusy(false) }
  }
  return <fieldset className="min-w-0 space-y-2 pt-2" disabled={busy}>
    <p className={muted}>{grant.automatic ? t('允许自动同步') : t('仅手动同步')}</p>
    {draft ? <>
      <div className="grid grid-cols-2 gap-2">
        <label className={muted}>{t('开始时间')}<input type="time" className={field} value={draft.start} onChange={e => setDraft({ ...draft, start: e.target.value })} /></label>
        <label className={muted}>{t('结束时间')}<input type="time" className={field} value={draft.end} onChange={e => setDraft({ ...draft, end: e.target.value })} /></label>
      </div>
      <p className={muted}>UTC+8 · {t('每段 1 分钟至 12 小时，可跨午夜，不含结束时刻。时段外的定时同步会预约到下次开放。')}</p>
      {draft.revision !== grant.revision && <p role="alert" className="text-xs text-red-500">{t('授权策略已变更，请取消后重新编辑')}</p>}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={neutral} disabled={!draft.start || !draft.end || !duration || duration > 720 || draft.revision !== grant.revision} onClick={() => void save(grant.automatic, true)}>{t('保存')}</button>
        <button type="button" className={neutral} onClick={() => setDraft(undefined)}>{t('取消')}</button>
      </div>
    </> : <div className="grid grid-cols-2 gap-2">
      <button type="button" className={neutral} onClick={() => setDraft({ ...grant.schedule.window, revision: grant.revision })}>{t('修改同步时段')}</button>
      <button type="button" className={neutral} onClick={() => confirm({ title: toggle, message: note, confirmText: toggle, action: () => void save(!grant.automatic) })}>{toggle}</button>
    </div>}
  </fieldset>
}

export default function SyncGrantPanel({ disabled }: { disabled: boolean }) {
  const [data, setData] = useState<SyncGrants>()
  const [rateDraft, setRateDraft] = useState<string | null>(null)
  const rateText = rateDraft ?? String(data?.uploadMiB ?? 5)
  const rate = Number(rateText)
  const validRate = rateText.trim() !== '' && (rate === 0 || (rate >= 0.001 && rate <= 1024))
  const [issued, setIssued] = useState<{ id: string; code: string }>()
  const [until, setUntil] = useState(0)
  const [seconds, setSeconds] = useState(0)
  const [busy, setBusy] = useState(false)
  const [includeUsers, setUsers] = useState(false)
  const [start, setStart] = useState('01:00')
  const [end, setEnd] = useState('02:00')
  const schedule: SyncSchedule = { window: { start, end } }
  const duration = (minutes(end) - minutes(start) + 1440) % 1440
  const invalid = !start || !end || !duration ? t('请设置不同的开始和结束时间')
    : duration > 720 ? t('允许同步时段不能超过 12 小时') : ''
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
  async function saveRate() {
    if (busy || !validRate) return
    setBusy(true); version.current++
    try {
      const saved = await setSyncUploadLimit(rate)
      setData(previous => previous && { ...previous, uploadMiB: saved.uploadMiB })
      setRateDraft(null)
      toast(t('已更新同步总上传限速'), 'success')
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
      {data?.homePath && data.syncServerPath && <div className={`my-2 space-y-1 rounded-xl bg-gray-100/70 p-3 dark:bg-white/5 ${muted}`}>
        <p>{t('接收端只填完整主页地址：协议、域名或 IP、端口（如需）和主页路径。')}</p>
        <p>{t('主页路径：')} <code className="select-all break-all font-semibold text-gray-800 dark:text-gray-100">{data.homePath}</code></p>
        <p>{t('同步通道（验证授权后自动获取）：')} <code className="select-all break-all">{data.syncServerPath}</code></p>
        <p>{t('反向代理需支持主页的 HEAD 请求和 HTTP/1.1 Upgrade。直接打开同步通道会返回 404。')}</p>
      </div>}
      {data?.sourceEnabled && <SyncSourcePause />}
    </div>
    {data?.sourceEnabled && <div className="space-y-2 rounded-xl border border-gray-200/80 p-3 dark:border-white/10">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="sync-total-rate" className="mr-auto font-medium">{t('同步总上传限速')}</label>
        <input id="sync-total-rate" className={`${field} max-w-28`} inputMode="decimal" type="number" min="0" max="1024" step="any"
          value={rateText} aria-invalid={!validRate} onChange={e => setRateDraft(e.target.value)} />
        <span className={muted}>MiB/s</span>
        <button type="button" className={neutral} disabled={!validRate || rate === data.uploadMiB} onClick={() => void saveRate()}>{t('保存')}</button>
      </div>
      <p className={muted}>{t('所有接收端共享。默认 5 MiB/s，0 不限速。保存后对当前传输生效，不限制网页下载。')}</p>
      {!validRate && <p role="alert" className="text-xs text-red-500">{t('请输入 0.001 至 1024 MiB/s，或填 0 不限速')}</p>}
    </div>}
    {data?.sourceEnabled && <div className="space-y-3 rounded-xl border border-gray-200/80 p-3 dark:border-white/10">
      <div className="flex items-start justify-between gap-3 border-b border-gray-100 pb-3 dark:border-white/10">
        <div><div className="font-medium">{t('同时同步使用码用户作品')}</div>
          <p className={includeUsers ? 'mt-1 text-xs leading-5 text-amber-700 dark:text-amber-300' : muted}>{includeUsers
            ? t('将发送对应使用码、提示词、参考图和生成结果。请只授权可信的接收端。') : t('仅管理员作品')}</p>
        </div>
        <Switch checked={includeUsers} onChange={setUsers} label={t('同时同步使用码用户作品')} />
      </div>
      <div className="flex items-center justify-between gap-2 [&_button:disabled]:cursor-not-allowed">
        <span>{t('限制定时同步时段')} <span className={muted}>{t('始终开启')}</span></span>
        <Switch checked disabled onChange={() => {}} label={t('限制定时同步时段')} />
      </div>
      <p className={muted}>{t('北京时间（UTC+8）')}</p>
      <div className="grid grid-cols-2 gap-2">
        <label className="min-w-0 space-y-1"><span className={muted}>{t('开始时间')}</span><input type="time" required className={field} value={start} onChange={e => setStart(e.target.value)} /></label>
        <label className="min-w-0 space-y-1"><span className={muted}>{t('结束时间')}</span><input type="time" required className={field} value={end} onChange={e => setEnd(e.target.value)} /></label>
      </div>
      <p className={muted}>{t('每段 1 分钟至 12 小时，可跨午夜，不含结束时刻。时段外的定时同步会预约到下次开放。')}</p>
      <p className="text-xs font-medium leading-5 text-amber-700 dark:text-amber-300">{t('已配对的接收端可在授权范围内手动同步，不受上述时段限制。')}</p>
      <p className={muted}>{t('更改作品范围需重新配对。已有授权的时段和自动同步权限可在下方单独修改。')}</p>
      {invalid && <p role="alert" className="text-xs text-red-500">{invalid}</p>}
    </div>}
    {pending && <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-400/25 dark:bg-blue-500/10">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-700 dark:text-blue-300">
        {t('一次性配对码')}<span className="tabular-nums">{t('剩余 {0} 秒', seconds)}</span>
      </div>
      <p className="text-xs font-medium">{t('本码授权：{0}', pending.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品'))}</p>
      <ScheduleSummary plan={pending.schedule} windowOnly />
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
          <ScheduleSummary plan={g.schedule} windowOnly /></div>
        <Fingerprint label={t('接收端指纹')} value={g.fingerprint} />
        {g.receiverVersion && <p className={muted}>{t('接收端版本：{0}', g.receiverVersion)}</p>}
        <p className={muted}>{g.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品')}</p>
        <p className={muted}>{t('授权时间：{0}', date(g.issuedAt))}<br />{g.lastUsedAt ? t('最近连接：{0}', date(g.lastUsedAt)) : t('尚未连接')}</p>
        {data.sourceEnabled && <PolicyEditor grant={g} refresh={refresh} />}
        <button type="button" className={`${danger} mt-2 w-full`} onClick={() => confirm({ title: t('撤销同步授权'), tone: 'danger', confirmText: t('确认撤销'),
          message: t('撤销指纹 {0} 的槽位 {1}？手动和定时同步都将停止，已入库的作品不受影响。', shortFingerprint(g.fingerprint), g.slot), action: () => void change(g.id) })}>{t('撤销授权')}</button>
      </div>)}
    </div>
    {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
  </fieldset>
}
