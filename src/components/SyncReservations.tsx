import { useEffect, useState } from 'react'
import { cancelSyncReservation, syncSlots, type SyncSlot } from '../lib/backendBackup'
import { t } from '../lib/i18n'

export const syncDate = (ms: number, showSeconds = false) => new Date(ms).toLocaleString(undefined, {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  second: showSeconds ? '2-digit' : undefined,
}) + ' UTC+8'

export function ReservationList({ slots, onChange, disabled, onBusy }: {
  slots: SyncSlot[]
  onChange: (slots: SyncSlot[]) => void
  disabled?: boolean
  onBusy?: (busy: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function cancel(id: string) {
    setBusy(true); onBusy?.(true); setError('')
    try {
      await cancelSyncReservation(id)
      onChange(slots.map(slot => slot.reservation?.id === id ? { ...slot, reservation: undefined } : slot))
    } catch (err) { setError(err instanceof Error ? t(err.message) : t('操作失败')) }
    finally {
      await syncSlots().then(onChange).catch(() => undefined)
      setBusy(false); onBusy?.(false)
    }
  }
  return <>{slots.map(({ slot, reservation }) => reservation && <div key={reservation.id} className="my-3 space-y-1 rounded-xl border border-blue-200 bg-blue-50/60 p-3 text-sm text-gray-800 dark:border-blue-400/30 dark:bg-blue-500/10 dark:text-gray-100">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="font-medium">{reservation.manual ? t('手动同步等待中 · 槽位 {0}', slot) : t('定时同步预约单 · 槽位 {0}', slot)}</span>
      <button type="button" disabled={busy || disabled} onClick={() => void cancel(reservation.id)} className="rounded-lg border border-red-300 px-2 py-1.5 text-xs font-medium text-red-600 disabled:opacity-50 dark:border-red-400/40 dark:text-red-300">{t('撤销预约单')}</button>
    </div>
    <p className="text-xs tabular-nums">{reservation.busyUntil ? t('来源端有任务，最晚等到 {0}', syncDate(reservation.busyUntil)) : syncDate(reservation.at)}</p>
    <p className="text-xs text-gray-500 dark:text-gray-400">{reservation.manual ? t('来源端空闲后自动重试。撤销本次手动同步不会取消定时预约。') : reservation.busyUntil ? t('空闲后自动重试。超时或撤销仅跳过本次。') : t('到时自动同步。撤销仅取消本单，不关闭定时同步。')}</p>
  </div>)}{error && <p role="alert" className="text-xs text-red-500">{error}</p>}</>
}

// A modal maintenance dialog otherwise hides the only cancellation control.
export function MaintenanceReservations() {
  const [slots, setSlots] = useState<SyncSlot[]>([])
  useEffect(() => {
    let active = true
    void syncSlots().then(list => { if (active) setSlots(list) }).catch(() => undefined)
    return () => { active = false }
  }, [])
  return <ReservationList slots={slots} onChange={setSlots} />
}
