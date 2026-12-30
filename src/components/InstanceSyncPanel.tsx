import { useEffect, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { checkSyncConnection, mergeFromInstance, refreshSyncPolicy, syncChannelError, syncChannelRecovery, syncSlots, type SyncConfig, type SyncInterval, type SyncSlot, type SyncSlotUpdate } from '../lib/backendBackup'
import { refreshAuthStatus, useStore } from '../store'
import Switch from './Switch'
import SyncGrantPanel, { cadence, Fingerprint } from './SyncGrantPanel'
import { localHours, localZone } from '../lib/syncTime'
import { ReservationList, syncDate } from './SyncReservations'

const field = 'mt-1.5 block w-full rounded-xl border border-gray-200/80 bg-gray-50/60 px-3 py-2 text-sm text-gray-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/15 dark:border-white/10 dark:bg-white/[0.04] dark:text-gray-100'
const muted = 'text-xs leading-5 text-gray-500 dark:text-gray-400'
const status = { running: '执行中', completed: '已完成', failed: '未完成', partial: '已增量保存并停止', unconfirmed: '待核对', discarded: '已丢弃本次下载', skipped: '等待已截止，已跳过本次同步' }

function sameInterval(saved?: SyncInterval, draft?: SyncInterval) {
  if (draft?.unit === 'days') return saved?.unit === 'days' && saved.days === draft.days
  if (draft?.unit === 'hours') return saved?.unit === 'hours' && saved.minutes === draft.minutes
  return !saved
}

function savedConfig({ slot, address, enabled, interval }: SyncSlot): SyncConfig {
  return { slot, address, enabled, interval: enabled ? interval : undefined }
}

// Keyed by slot and address so a previous check can never describe a new input.
function ConnectionCheck({ address }: { address: string }) {
  const [result, setResult] = useState<boolean | { error: string } | 'checking'>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function check() {
    if (!address.trim() || request.current) return
    const controller = new AbortController()
    request.current = controller
    setResult('checking')
    try {
      const status = await checkSyncConnection(address.trim(), controller.signal)
      if (!controller.signal.aborted) setResult(status)
    } catch (err) {
      if (!controller.signal.aborted) setResult({ error: err instanceof Error ? err.message : '读取失败' })
    } finally { request.current = null }
  }

  return <div className="flex flex-wrap items-center gap-2">
    <button type="button" disabled={!address.trim() || result === 'checking'} onClick={() => void check()}
      className="min-h-9 rounded-xl border border-gray-200 px-3 py-2 text-xs font-medium hover:bg-gray-100 disabled:opacity-50 dark:border-white/15 dark:hover:bg-white/10">{t('检查连接')}</button>
    <p role="status" className={`min-w-0 flex-1 basis-40 break-words ${muted}`}>
      {result === undefined ? t('只检查主页的同步开关，无需配对码，不保存地址。') : result === 'checking' ? t('正在检查连接…')
        : typeof result === 'object' ? <span className="text-red-600 dark:text-red-400">{t('连接失败：{0}', t(result.error))}</span>
        : result ? <span className="text-green-700 dark:text-green-300">{t('主页可达，被同步端已开启同步。')}</span>
        : <span className="text-amber-700 dark:text-amber-300">{t('主页可达，被同步端已关闭同步。')}</span>}
    </p>
  </div>
}

type PlanFields = {
  planRevision: string | undefined
  enabled: boolean
  unit: SyncInterval['unit']
  hours: string
  mins: string
  days: string
}

function planFields(saved?: SyncSlot): PlanFields {
  const interval = saved?.interval
  const minutes = interval?.unit === 'hours' ? interval.minutes : 60
  return {
    planRevision: saved?.planRevision, enabled: saved?.enabled ?? false, unit: interval?.unit ?? 'hours',
    hours: String(Math.floor(minutes / 60)), mins: String(minutes % 60), days: String(interval?.unit === 'days' ? interval.days : 1),
  }
}

export default function InstanceSyncPanel({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const [sender, setSender] = useState(false)
  const [slots, setSlots] = useState<SyncSlot[] | null>(null)
  const [slot, setSlot] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [address, setAddress] = useState('')
  const [draft, setDraft] = useState<PlanFields | null>(null)
  const code = useRef<HTMLInputElement>(null)
  const [renew, setRenew] = useState(false)
  const saved = slots?.find(s => s.slot === slot)
  const sourcePlan = saved?.scheduleUtc ?? saved?.schedule
  const hoursFromSource = sourcePlan?.window && localHours(sourcePlan)
  const [readingPolicy, setReadingPolicy] = useState(false)
  // Discard the old plan once on automatic shutdown, not on every poll while offline.
  useEffect(() => {
    if (saved?.channelUnavailable || saved?.automatic === false) setDraft(null)
  }, [slot, saved?.channelUnavailable, saved?.automatic, saved?.planRevision])
  // Polling can refresh a saved slot, but must never advance an edit's original revision.
  const plan = draft ?? planFields(saved)
  const { enabled, unit, hours, mins, days, planRevision } = plan
  const total = Number(hours) * 60 + Number(mins)
  const interval: SyncInterval | undefined = !enabled ? undefined : unit === 'days' ? { unit, days: Number(days) } : { unit, minutes: total }
  const invalid = !enabled ? '' : unit === 'days'
    ? (/^\d+$/.test(days) && +days >= 1 && +days <= 365 ? '' : t('请输入 1 至 365 之间的整数天数'))
    : /^\d+$/.test(hours) && /^\d+$/.test(mins) && +mins < 60 && total >= 15 && total <= 525600 ? '' : t('间隔须为 15 分钟至 8760 小时，分钟请填 0–59。')
  const canReuse = !renew && saved?.paired && !saved.paused && saved.address === address.trim()
  const cooldownUntil = saved?.cooldownUntil ?? 0
  const coolingDown = cooldownUntil > Date.now()
  const manualBlocked = saved?.reservation?.manual || coolingDown
  const planChanged = canReuse && (saved.enabled !== enabled || !sameInterval(saved.interval, interval))
  const stalePlan = canReuse && planRevision !== saved.planRevision
  const canSavePlan = planChanged && !invalid && !stalePlan && Boolean(planRevision) && saved.automatic !== false
  const scope = canReuse ? (saved.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品')) : t('以来源端签发的配对码为准，可能包含使用码及用户作品')
  const showToast = useStore(s => s.showToast)
  const confirm = useStore(s => s.setConfirmDialog)

  function editPlan(changes: Partial<Omit<PlanFields, 'planRevision'>>) {
    setDraft({ ...plan, ...changes })
    setError('')
  }

  function select(id: number, list: SyncSlot[]) {
    const entry = list.find(s => s.slot === id)
    if (code.current) code.current.value = ''
    setRenew(false)
    setSlot(id)
    setAddress(entry?.address ?? '')
    setDraft(null)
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
      select(slot, list)
    }).catch(err => { if (alive) setError(t(err.message)) })
    return () => { alive = false }
  }, [open, sender])
  const active = useStore(s => s.authStatus?.maintenance?.active)
  useEffect(() => {
    if (!open || sender || active || !slots || busy) return
    let alive = true
    const next = Math.min(...slots.map(s => Math.min(s.reservation?.at ?? s.nextAt ?? Infinity, s.cooldownUntil ?? Infinity)))
    const timer = window.setTimeout(() => {
      void syncSlots().then(list => { if (alive) setSlots(list) }).catch(() => undefined)
    }, Math.min(15000, Math.max(5000, next - Date.now() + 1000)))
    return () => { alive = false; window.clearTimeout(timer) }
  }, [open, sender, active, slots, busy])

  async function refreshHours() {
    if (disabled || busy || !canReuse) return
    setBusy(true); setReadingPolicy(true); setError('')
    try {
      setSlots(await refreshSyncPolicy(savedConfig(saved)))
      showToast(t('已刷新发送端时段'), 'success')
    } catch (err) {
      showToast(t('未能刷新，仍显示上次获取的时段。') + ' ' + (err instanceof Error ? t(err.message) : ''), 'error')
    } finally { setReadingPolicy(false); setBusy(false) }
  }

  async function save(action: 'pair' | 'plan' | 'clear') {
    if (busy || disabled) return
    let update: SyncSlotUpdate
    if (action === 'clear') update = { slot, clear: true }
    else if (action === 'plan') {
      if (!canReuse || !canSavePlan || !planRevision) return
      update = { slot, address: saved.address, enabled, interval, planRevision }
    } else {
      if (canReuse) return
      const value = code.current?.value.trim() ?? ''
      if (!address.trim() || !/^(?!.*[0oO1iIlLq9g47])[a-zA-Z0-9]{16}$/.test(value)) {
        setError(t('请填写被同步端主页地址和 16 位配对码'))
        return
      }
      if (code.current) code.current.value = ''
      const config = saved?.address === address.trim() ? savedConfig(saved) : { slot, address: address.trim(), enabled: false }
      update = { ...config, code: value }
    }
    setError('')
    setBusy(true)
    try {
      const list = await syncSlots(update)
      setSlots(list)
      select(slot, list)
      if (action === 'pair' && list.some(s => s.slot === slot && s.channelUnavailable)) {
        showToast(t('配对已保存，但无法访问同步服务。定时同步已关闭。'), 'info')
        void refreshAuthStatus({ silent: true })
        return
      }
      showToast(action === 'clear' ? t('槽位已清空') : action === 'plan' ? t('定时计划已保存') : t('已配对并保存槽位'), 'success')
    } catch (err) {
      setError(err instanceof Error ? t(err.message) : t('保存失败'))
      if (action === 'plan') await syncSlots().then(setSlots).catch(() => undefined)
    } finally { setBusy(false) }
  }

  async function syncNow(entry: SyncSlot) {
    setError('')
    setBusy(true)
    try {
      const result = await mergeFromInstance(savedConfig(entry))
      if ('reservation' in result) {
        showToast(result.reservation.busyUntil ? t('来源端有任务，最晚等到 {0}', syncDate(result.reservation.busyUntil))
          : t('已预约同步：{0}', syncDate(result.reservation.at)), 'info')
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
    } catch (err) {
      if (err instanceof Error && err.message === syncChannelError) {
        setDraft(null)
        showToast(t(syncChannelError), 'error')
      } else setError(err instanceof Error ? t(err.message) : t('同步失败，请核对两端状态'))
    } finally {
      void refreshAuthStatus({ silent: true })
      await syncSlots().then(setSlots).catch(() => undefined)
      setBusy(false)
    }
  }
  function start() {
    if (!canReuse || manualBlocked || busy || disabled) return
    confirm({ title: t('手动同步'), confirmText: t('开始同步'),
      message: t('从 {0} 同步：{1}。双方将暂停接单和派发，不覆盖本机作品。', saved.address, scope)
        + (planChanged || invalid ? '\n' + t('手动同步不会保存正在编辑的定时计划。') : ''),
      action: () => void syncNow(saved),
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
    {open && !sender && slots && <ReservationList slots={slots} onChange={setSlots} disabled={busy} onBusy={setBusy} />}
    {open && !sender && slots && <fieldset disabled={disabled || busy} className="min-w-0 space-y-3 pb-4">
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-white/[0.06]">
        {[1, 2, 3].map(id => <button type="button" key={id} aria-label={t('槽位 {0}', id)} aria-pressed={id === slot} onClick={() => { if (id !== slot) select(id, slots) }}
          className={`rounded-lg px-1 py-2 text-xs font-medium transition sm:text-sm ${id === slot ? 'bg-white text-blue-500 shadow-sm dark:bg-gray-700 dark:text-blue-300' : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-white'}`}>
          {t('槽位 {0}', id)}{slots.some(s => s.slot === id && s.enabled && s.paired && !s.paused) && <span aria-label={t('定时同步')} className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-blue-500 align-middle" />}
          {slots.some(s => s.slot === id && s.latest?.status === 'failed') && <span className="ml-1 text-red-600 dark:text-red-400">{t('失败')}</span>}
        </button>)}
      </div>
      {canReuse && <section aria-live="polite" className="space-y-1 rounded-xl border border-blue-400/25 bg-blue-500/5 px-3 py-2.5 text-blue-900 dark:text-blue-100">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h4 className="text-sm font-medium">{t('发送端允许的定时同步时段')}</h4>
          <button type="button" className="rounded-lg px-2 py-1 text-xs font-medium text-blue-600 hover:bg-blue-500/10 disabled:opacity-50 dark:text-blue-300" onClick={() => void refreshHours()}>{readingPolicy ? t('读取中...') : t('刷新时段')}</button>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <strong className="select-text text-base font-semibold tabular-nums">{hoursFromSource?.start && hoursFromSource.end
            ? `${hoursFromSource.start} – ${hoursFromSource.start > hoursFromSource.end ? t('次日 {0}', hoursFromSource.end) : hoursFromSource.end}`
            : t('暂时无法读取同步时段，请稍后再试。')}</strong>
          <span className="text-xs">{localZone()}</span>
        </div>
        <p className="text-xs leading-5">{saved.automatic === false ? t('发送端已关闭自动同步，以上时段暂不生效。') : t('仅限制定时任务的开始时间，不含结束时刻。手动同步不受此限制。')}</p>
        <div className="mt-2 space-y-1 border-t border-blue-400/20 pt-2">
          <p className="font-medium">{t('本机当前生效：{0}', cadence(saved.enabled && saved.automatic !== false ? saved.interval : undefined))}</p>
          {saved.enabled && saved.automatic !== false && !!saved.nextAt && <p className="text-xs">{t('下次计划：{0}', syncDate(saved.nextAt))}</p>}
        </div>
      </section>}
      {canReuse && <>
      <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-white/[0.08]">
        <div className="flex items-center justify-between gap-2 font-medium">{t('本机定时同步')}<Switch disabled={saved.automatic === false} checked={enabled && saved.automatic !== false} onChange={value => editPlan({ enabled: value })} label={t('本机定时同步')} /></div>
        {saved.automatic === false && <p className={muted}>{t('被同步端已禁止自动同步，仅允许手动同步')}</p>}
        {(planChanged || invalid) && <p className="text-sm font-medium text-amber-700 dark:text-amber-300" role="status">{t('待保存：{0}', invalid ? t('请检查间隔') : enabled ? cadence(interval) : t('关闭定时同步'))}</p>}
        {enabled && saved.automatic !== false && <>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-white/[0.06]">
            {(['hours', 'days'] as const).map(id => <button type="button" key={id} aria-pressed={unit === id} onClick={() => { if (unit !== id) editPlan({ unit: id }) }}
              className={`rounded-lg px-1 py-2 text-xs font-medium ${unit === id ? 'bg-white text-blue-600 shadow-sm dark:bg-gray-700 dark:text-blue-300' : 'text-gray-500 dark:text-gray-400'}`}>
              {id === 'hours' ? t('按小时和分钟') : t('按天数')}
            </button>)}
          </div>
          {unit === 'days' ? <label className={`block ${muted}`}>{t('间隔天数')}
            <input type="number" inputMode="numeric" min={1} max={365} step={1} className={field} value={days} onChange={e => editPlan({ days: e.target.value })} /></label>
            : <div className={`grid grid-cols-2 gap-2 ${muted}`}>
              <label>{t('间隔小时数')}<input type="number" inputMode="numeric" min={0} max={8760} step={1} className={field} value={hours} onChange={e => editPlan({ hours: e.target.value })} /></label>
              <label>{t('分钟')}<input type="number" inputMode="numeric" min={0} max={59} step={1} className={field} value={mins} onChange={e => editPlan({ mins: e.target.value })} /></label>
            </div>}
          <details className={muted}><summary className="cursor-pointer">{t('最短间隔 15 分钟。定时同步只在来源端允许的时段内开始。')}</summary>
            <p>{t('来源端有任务时先等待，满 30 分钟、到下一周期或时段结束时跳过本次，以最早者为准。')}</p>
            <p>{t('每日按 UTC 固定，夏令时切换后本地时刻会变化。')}</p>
          </details>
          {invalid && <p role="alert" className="text-xs text-red-500">{invalid}</p>}
        </>}
        {stalePlan && <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">{t('计划已在别处修改，请恢复已保存配置后再编辑。')}</p>}
        {canSavePlan && saved.reservation && <p className="text-xs leading-5 text-amber-700 dark:text-amber-300">{t('保存新计划会撤销此槽位的旧定时预约，不影响等待中的手动同步。')}</p>}
        {(planChanged || invalid || stalePlan) && <div className="grid grid-cols-2 gap-2">
          <button type="button" className="rounded-xl border border-gray-200 px-2 py-2 dark:border-white/15" onClick={() => select(slot, slots)}>{stalePlan ? t('恢复已保存配置') : t('取消修改')}</button>
          <button type="button" disabled={!canSavePlan} onClick={() => void save('plan')} className="rounded-xl bg-blue-500 px-2 py-2 font-medium text-white hover:bg-blue-600 disabled:opacity-50">{t('保存计划')}</button>
        </div>}
        {!!saved.lastAt && saved.result && <p className={muted}>{t('上次定时或预约同步：{0} · {1}', syncDate(saved.lastAt), t(status[saved.result]))}</p>}
      </div>
      <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-white/[0.08]">
        <button type="button" disabled={manualBlocked} onClick={start} className="w-full rounded-xl bg-blue-500 py-2.5 font-medium text-white transition hover:bg-blue-600 disabled:opacity-60">{saved.reservation?.manual ? t('手动同步等待中') : t('手动同步')}</button>
        {coolingDown && <p role="status" className="text-xs font-medium tabular-nums text-blue-700 dark:text-blue-300">{t('下次可手动同步：{0}', syncDate(cooldownUntil, true))}</p>}
        <p className={muted}>{t('双方均需升级至 0.3.66.30 或更高版本。手动同步不受时段限制，来源端忙时最多等待 30 分钟。')}</p>
        <p className={muted}>{t('手动同步成功、增量保存成功或提交待确认后冷却 15 分钟。失败、中止或丢弃不新增冷却。')}</p>
      </div>
      </>}
      {saved?.latest && <div className={`select-text break-words rounded-lg px-3 py-2 text-xs leading-5 ${saved.latest.status === 'failed' ? 'bg-red-500/10 text-red-700 dark:text-red-300' : 'bg-gray-500/5'}`}>
        <p>{t('槽位 {0}', saved.slot)} · {syncDate(saved.latest.at, true)} · {t(saved.latest.trigger === 'manual' ? '手动同步' : saved.latest.trigger === 'manual-wait' ? '手动等待' : saved.latest.trigger === 'reserved' ? '自动预约' : '定时同步')}</p>
        <p>{t(saved.latest.message)}</p><code>{saved.latest.id}</code>
      </div>}
      <div className="space-y-1.5">
        <label className="block font-medium">{t('被同步端主页地址')}
          <input type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2048} value={address} onChange={e => { setError(''); setAddress(e.target.value) }} placeholder="https://example.com/web/" className={field} />
        </label>
        <p className={muted}>{t('保留主页路径（APP_BASE_PATH），不要添加来源 API 前缀、/api 或 /syncserver。')}</p>
        <p className={muted}>{t('配对成功后自动获取同步路径。每次手动或定时同步前，服务端会先验证授权再获取路径。仅更改同步前缀无需重新配对。')}</p>
        <ConnectionCheck key={`${slot}:${address}`} address={address} />
      </div>
      {saved?.fingerprint && <Fingerprint label={canReuse ? t('已配对 · 来源指纹') : t('原来源指纹')} value={saved.fingerprint} />}
      {saved?.sourceVersion && <p className={muted}>{t('来源端版本：{0}', saved.sourceVersion)}</p>}
      {canReuse && saved.channelUnavailable && <div role="alert" className="space-y-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/10 dark:text-amber-200">
        <p>{t(syncChannelError)}</p>
        <p className="font-medium">{t(syncChannelRecovery)}</p>
      </div>}
      {!canReuse && <div>
        <label className="block font-medium">{t('一次性配对码')}
          <input type="text" ref={code} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" maxLength={16} className={`${field} font-mono`} placeholder={t('16 位，区分大小写')} onChange={() => setError('')} />
        </label>
        <p className={`mt-1.5 ${muted}`}>{t('在被同步端的「发码与授权」生成配对码，30 秒内完成配对。')}</p>
        {saved && <p className="mt-1.5 text-xs leading-5 text-amber-700 dark:text-amber-300">{saved.paused ? t('授权已失效或身份指纹不匹配，已暂停同步，请核对后重新配对') : !saved.paired ? t('此槽位尚未配对，定时同步已暂停') : t('重新配对成功前，原配置仍然生效。')}</p>}
      </div>}
      <div className="space-y-1 pt-1">
        <p className="font-medium">{t('来源端授权范围')}</p>
        <p className={muted}>{scope}</p>
        {canReuse && saved.includeUsers && <p className={muted}>{t('保留作品原归属。只导入有作品的使用码，默认停用且未授权节点。')}</p>}
      </div>
      {!canReuse && <div className="space-y-2">
        <p className={muted}>{t('配对成功后，可手动同步或设置定时计划。')}</p>
        <button type="button" onClick={() => void save('pair')} className="w-full rounded-xl bg-blue-500 py-2.5 font-medium text-white transition hover:bg-blue-600 disabled:opacity-60">{t('配对并保存')}</button>
      </div>}
      {saved && <div className="flex flex-wrap justify-end gap-2">
        {!canReuse && <button type="button" className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs hover:bg-gray-100 dark:border-white/15 dark:bg-white/5" onClick={() => select(slot, slots)}>{t('恢复已保存配置')}</button>}
        {canReuse && <button type="button" className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs hover:bg-gray-100 dark:border-white/15 dark:bg-white/5" onClick={() => { setError(''); setRenew(true) }}>{t('重新配对')}</button>}
        <button type="button" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 hover:bg-red-100 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-300" onClick={() => confirm({ title: t('清空槽位'), message: t('移除本机地址、授权和定时计划，不删除作品。如需撤销对端授权，请在来源实例操作。'), tone: 'danger', confirmText: t('确认清空'), action: () => void save('clear') })}>{t('清空槽位')}</button></div>}
    </fieldset>}
    {open && !sender && !slots && !error && <p className={`pb-3 ${muted}`}>{t('读取中...')}</p>}
    {!sender && error && <p className="break-words pb-3 text-xs text-red-500" role="alert">{error}</p>}
  </details>
}
