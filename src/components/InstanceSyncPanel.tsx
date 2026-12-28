import { useEffect, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { mergeFromInstance, syncSlots, type SyncSlot } from '../lib/backendBackup'
import { refreshAuthStatus, useStore } from '../store'
import Switch from './Switch'
import SyncGrantPanel, { Fingerprint, ScheduleSummary } from './SyncGrantPanel'
import { ReservationList, syncDate } from './SyncReservations'

const field = 'mt-1.5 block w-full rounded-xl border border-gray-200/80 bg-gray-50/60 px-3 py-2 text-sm text-gray-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/15 dark:border-white/10 dark:bg-white/[0.04] dark:text-gray-100'
const muted = 'text-xs leading-5 text-gray-500 dark:text-gray-400'
const status = { running: '执行中', completed: '已完成', failed: '未完成', partial: '已增量保存并停止', unconfirmed: '待核对', discarded: '已丢弃本次下载' }

export default function InstanceSyncPanel({ disabled, onRunning }: { disabled: boolean; onRunning: (running: boolean) => void }) {
  const [open, setOpen] = useState(false)
  const [sender, setSender] = useState(false)
  const [slots, setSlots] = useState<SyncSlot[] | null>(null)
  const [slot, setSlot] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [address, setAddress] = useState('')
  const [includeUsers, setUsers] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const code = useRef<HTMLInputElement>(null)
  const [renew, setRenew] = useState(false)
  const saved = slots?.find(s => s.slot === slot)
  const config = { slot, address: address.trim(), includeUsers, enabled }
  const canReuse = !renew && saved?.paired && saved.address === config.address && saved.enabled === enabled
    && saved.includeUsers === includeUsers
  const showToast = useStore(s => s.showToast)
  const confirm = useStore(s => s.setConfirmDialog)

  function editing() {
    if (saved?.paired) setRenew(true)
    setError('')
  }

  function select(id: number, list: SyncSlot[]) {
    const entry = list.find(s => s.slot === id)
    if (code.current) code.current.value = ''
    setRenew(false)
    setSlot(id)
    setAddress(entry?.address ?? '')
    setUsers(entry?.includeUsers ?? false)
    setEnabled(entry?.enabled ?? false)
    setError('')
  }
  useEffect(() => {
    if (!open || sender) return
    let alive = true
    setSlots(null)
    setError('')
    void syncSlots().then(list => {
      if (!alive) return
      setSlots(list)
      select(1, list)
    }).catch(err => { if (alive) setError(t(err.message)) })
    return () => { alive = false }
  }, [open, sender])
  const active = useStore(s => s.authStatus?.maintenance?.active)
  useEffect(() => {
    if (!open || sender || active || !slots || busy) return
    let alive = true
    const next = Math.min(...slots.map(s => s.reservation?.at ?? s.nextAt ?? Infinity))
    const timer = window.setTimeout(() => {
      void syncSlots().then(list => { if (alive) setSlots(list) }).catch(() => undefined)
    }, Math.min(15000, Math.max(5000, next - Date.now() + 1000)))
    return () => { alive = false; window.clearTimeout(timer) }
  }, [open, sender, active, slots, busy])

  function valid() {
    if (address.trim() && (canReuse || /^(?!.*[0oO1iIlLq9g47])[a-zA-Z0-9]{16}$/.test(code.current?.value.trim() ?? ''))) return true
    setError(t('请填写来源地址和 16 位配对码'))
    return false
  }
  async function save(clear = false, sync = false) {
    if (!clear && !valid()) return
    const value = code.current?.value.trim() ?? ''
    if (code.current) code.current.value = ''
    setError('')
    setBusy(true)
    try {
      if (clear || !canReuse) {
        const list = await syncSlots(clear ? { slot, clear: true } : { ...config, code: value })
        setSlots(list)
        select(slot, list)
        if (!sync) showToast(clear ? t('槽位已清空') : t('已配对并保存槽位'), 'success')
      }
      if (!sync) return
      onRunning(true)
      const result = await mergeFromInstance(config)
      if ('reservation' in result) {
        showToast(t('已预约同步：{0}', syncDate(result.reservation.at)), 'success')
        return
      }
      await refreshAuthStatus()
      if (result.discarded) {
        showToast(result.confirmed ? t('已丢弃本次下载') : t('本次下载已丢弃，未收到发送端取消回执'), 'info')
        return
      }
      showToast(!result.confirmed ? t('本机已合并，来源确认未收到，请核对双方记录') : result.partial
        ? t('已增量保存 {0} 件作品，其余留待下次同步', result.importedTasks)
        : t('合并完成：新增 {0} 条任务、{1} 个媒体，跳过 {2} 条任务', result.importedTasks, result.importedImages, result.skippedTasks ?? 0), result.confirmed ? 'success' : 'info')
    } catch (err) { setError(err instanceof Error ? t(err.message) : t('保存失败')) }
    finally {
      if (sync) {
        onRunning(false)
        void syncSlots().then(setSlots).catch(() => undefined)
        void refreshAuthStatus({ silent: true })
      }
      setBusy(false)
    }
  }
  function start() {
    if (!valid()) return
    const scope = includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品')
    confirm({ title: canReuse ? t('从其他实例合并') : t('配对并同步'), confirmText: t('开始同步'),
      message: (canReuse ? '' : t('配对成功后会保存当前槽位和定时设置。')) + t('从 {0} 同步：{1}。双方将暂停接单和派发，不覆盖本机作品。', config.address, scope) + '\n' + t('若不在允许时段，将预约到下次开放。执行前可随时撤销。'),
      action: () => void save(false, true),
    })
  }
  return <details onToggle={e => { if (e.target === e.currentTarget) setOpen(e.currentTarget.open) }} className="group rounded-xl border border-gray-200/70 bg-white/40 px-4 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.02] dark:text-gray-100">
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-3 font-medium [&::-webkit-details-marker]:hidden">
      {t('跨实例同步')}<span className="flex items-center gap-2 text-xs font-normal text-gray-400">
        Pictelier-Sync/2<span className="mb-1 h-2 w-2 rotate-45 border-r-[1.5px] border-b-[1.5px] transition-transform group-open:mt-2 group-open:-rotate-[135deg]" />
      </span>
    </summary>
    {open && <div className="mb-3 grid grid-cols-2 gap-2">
      {[false, true].map(source => <button type="button" key={String(source)} aria-pressed={sender === source} disabled={busy} onClick={() => setSender(source)}
        className={`min-h-10 rounded-xl border px-2 py-2 text-sm font-medium transition ${sender === source ? 'border-blue-400 bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300' : 'border-gray-200 bg-white hover:bg-gray-100 dark:border-white/15 dark:bg-white/5 dark:hover:bg-white/10'}`}>
        {source ? t('发码与授权') : t('接收作品')}</button>)}
    </div>}
    {open && sender && <SyncGrantPanel disabled={disabled} />}
    {open && !sender && slots && <ReservationList slots={slots} onChange={setSlots} />}
    {open && !sender && slots && <fieldset disabled={disabled || busy} className="min-w-0 space-y-3 pb-4">
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-white/[0.06]">
        {[1, 2, 3].map(id => <button type="button" key={id} aria-label={t('槽位 {0}', id)} aria-pressed={id === slot} onClick={() => { if (id !== slot) select(id, slots) }}
          className={`rounded-lg px-1 py-2 text-xs font-medium transition sm:text-sm ${id === slot ? 'bg-white text-blue-500 shadow-sm dark:bg-gray-700 dark:text-blue-300' : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-white'}`}>
          {t('槽位 {0}', id)}{slots.some(s => s.slot === id && s.enabled && s.paired) && <span aria-label={t('定时同步')} className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-blue-500 align-middle" />}
        </button>)}
      </div>
      <label className="block font-medium">{t('来源实例地址')}
        <input type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2048} value={address} onChange={e => { editing(); setAddress(e.target.value) }} placeholder="https://example.com/pictelier" className={field} />
      </label>
      {saved?.fingerprint && <Fingerprint label={canReuse ? t('已配对 · 来源指纹') : t('原来源指纹')} value={saved.fingerprint} />}
      {!canReuse && <div>
        <label className="block font-medium">{t('一次性配对码')}
          <input type="text" ref={code} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" maxLength={16} className={`${field} font-mono`} placeholder={t('16 位，区分大小写')} onChange={() => setError('')} />
        </label>
        <p className={`mt-1.5 ${muted}`}>{t('在来源实例的「发码与授权」生成配对码，30 秒内完成配对。内网可填 http://IP:端口。')}</p>
        {saved && <p className="mt-1.5 text-xs leading-5 text-amber-700 dark:text-amber-300">{saved.paused ? t('授权已失效或身份指纹不匹配，已暂停同步，请核对后重新配对') : !saved.paired ? t('此槽位尚未配对，定时同步已暂停') : t('重新配对成功前，原配置仍然生效。')}</p>}
      </div>}
      <div className="flex items-start justify-between gap-3 pt-1">
        <div><div className="font-medium">{t('同时同步使用码用户作品')}</div>
          <p className={`mt-1 ${muted}`}>{includeUsers ? t('保留作品原归属。只导入有作品的使用码，默认停用且未授权节点。') : t('仅管理员作品')}</p>
        </div>
        <Switch checked={includeUsers} onChange={value => { editing(); setUsers(value) }} label={t('同时同步使用码用户作品')} />
      </div>
      <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-white/[0.08]">
        <div className="flex items-center justify-between gap-2 font-medium">{t('定时同步')}<Switch checked={enabled} onChange={value => { editing(); setEnabled(value) }} label={t('定时同步')} /></div>
        <p className={muted}>{t('时间由被同步端在「发码与授权」设置。')}</p>
        {saved?.schedule && canReuse && <ScheduleSummary plan={saved.schedule} enabled={enabled} />}
        {saved?.nextAt && canReuse && <p className={muted}>{t('下次计划：{0}', syncDate(saved.nextAt))}</p>}
        {saved?.lastAt && saved.result && <p className={muted}>{t('上次定时或预约同步：{0} · {1}', syncDate(saved.lastAt), t(status[saved.result]))}</p>}
      </div>
      <div className="grid grid-cols-2 gap-3 pt-1">
        <button type="button" onClick={() => canReuse ? setRenew(true) : void save()} className="rounded-xl border border-gray-200/80 bg-gray-50/60 py-2.5 text-gray-700 transition hover:bg-gray-100 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.04] dark:text-gray-200">{canReuse ? t('重新配对') : t('配对并保存')}</button>
        <button type="button" disabled={Boolean(canReuse && saved?.reservation)} onClick={start} className="rounded-xl bg-blue-500 py-2.5 font-medium text-white transition hover:bg-blue-600 disabled:opacity-60">{canReuse ? saved?.reservation ? t('已预约') : t('立即同步') : t('配对并同步')}</button>
      </div>
      {saved && <div className="flex flex-wrap justify-end gap-2">
        {!canReuse && <button type="button" className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs hover:bg-gray-100 dark:border-white/15 dark:bg-white/5" onClick={() => select(slot, slots)}>{t('恢复已保存配置')}</button>}
        <button type="button" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 hover:bg-red-100 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-300" onClick={() => confirm({ title: t('清空槽位'), message: t('移除本机地址、授权和定时计划，不删除作品。如需撤销对端授权，请在来源实例操作。'), tone: 'danger', confirmText: t('确认清空'), action: () => void save(true) })}>{t('清空槽位')}</button></div>}
    </fieldset>}
    {open && !sender && !slots && !error && <p className={`pb-3 ${muted}`}>{t('读取中...')}</p>}
    {!sender && error && <p className="break-words pb-3 text-xs text-red-500" role="alert">{error}</p>}
  </details>
}
