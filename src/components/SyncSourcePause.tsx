import { useState } from 'react'
import { setSourcePaused } from '../lib/backendBackup'
import { t } from '../lib/i18n'
import { refreshAuthStatus, useStore } from '../store'

export default function SyncSourcePause() {
  const paused = useStore(s => s.authStatus?.syncSourcePaused)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (paused === undefined) return null
  async function toggle() {
    setBusy(true); setError('')
    try {
      await setSourcePaused(!paused)
      await refreshAuthStatus()
    } catch (err) { setError(err instanceof Error ? t(err.message) : t('操作失败')) }
    finally { setBusy(false) }
  }
  return <div className="my-3 rounded-xl border border-gray-200/80 p-3 dark:border-white/10">
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
      <span className={paused ? 'text-amber-700 dark:text-amber-300' : ''}>{paused ? t('已暂停被同步') : t('允许发起新同步')}</span>
      <button type="button" disabled={busy} onClick={() => void toggle()} className="rounded-lg border border-blue-300 px-3 py-2 text-xs text-blue-700 disabled:opacity-50 dark:border-blue-400/40 dark:text-blue-300">{paused ? t('恢复被同步') : t('暂停被同步')}</button>
    </div>
    <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-gray-400">{t('只阻止新的同步，不中断正在进行的传输，也不撤销授权。')}</p>
    {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
  </div>
}
