import { useRef, useState } from 'react'
import { syncChannelError, syncChannelRecovery, syncMessages, type SyncMessage } from '../lib/backendBackup'
import { t } from '../lib/i18n'
import { syncDate } from '../lib/syncTime'
import { refreshAuthStatus } from '../store'

function messageText(reason: SyncMessage['reason']) {
  switch (reason) {
    case 'policy': return t('来源端已修改同步策略，请查看该槽位的允许时段和自动同步权限。')
    case 'channel-source': return t('接收端已通过主页验证，但无法访问本机同步服务。接收端已自动关闭此槽位的定时同步。请检查本机同步路径和反向代理。')
    case 'channel-receiver': return `${t(syncChannelError)} ${t(syncChannelRecovery)}`
    case 'grant': return t('来源端已停用或撤销此配对授权，已暂停此槽位。请核对来源端配置，重新发码并配对。')
    case 'source-disabled': return t('被同步端已关闭同步功能。授权和定时计划保留，重新启用后可重试。')
    case 'paused': return t('来源端已暂停被同步。授权保留，恢复后可手动重试或等待下次定时同步。')
    default: return t('无法连接来源端。请核对被同步端开关、地址、版本和网络。定时计划保留。')
  }
}

export default function SyncInbox({ unread }: { unread: number }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [items, setItems] = useState<SyncMessage[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const unreadIds = items.filter(item => !item.read).map(item => item.id)
  const title = unread ? t('管理员站内信，{0} 条未读', unread) : t('管理员站内信')
  async function load(ids?: string[]) {
    setBusy(true); setError('')
    try {
      setItems(await syncMessages(ids))
      if (ids) await refreshAuthStatus({ silent: true })
    } catch { setError(t('操作失败')) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" title={title} aria-label={title} onClick={() => { dialog.current?.showModal(); if (!busy) void load() }}
      className="relative rounded-lg p-2 text-gray-600 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-900">
      <svg aria-hidden="true" className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="3" /><path d="m3 6 9 7 9-7" /></svg>
      {unread > 0 && <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-red-500 ring-2 ring-white dark:ring-gray-900" />}
    </button>
    <dialog ref={dialog} aria-labelledby="sync-inbox-title" onKeyDownCapture={e => e.stopPropagation()}
      className="m-auto max-h-[80dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl bg-white p-5 text-sm text-gray-800 shadow-2xl backdrop:bg-black/35 dark:bg-gray-900 dark:text-gray-100">
      <div className="flex items-center justify-between gap-2">
        <h2 id="sync-inbox-title" className="text-base font-semibold">{t('管理员站内信')}</h2>
        <button type="button" onClick={() => dialog.current?.close()} className="rounded-lg px-2 py-1 hover:bg-gray-100 dark:hover:bg-white/10">{t('关闭')}</button>
      </div>
      <div className="my-3 flex flex-wrap gap-4 text-xs text-blue-600 dark:text-blue-300">
        <button type="button" disabled={busy} onClick={() => void load()}>{t('刷新')}</button>
        {unreadIds.length > 0 && <button type="button" disabled={busy} onClick={() => void load(unreadIds)}>{t('全部标为已读')}</button>}
      </div>
      {error && <p role="alert" className="text-red-500">{error}</p>}
      {!items.length && !error && <p className="py-6 text-center text-gray-500">{busy ? t('读取中...') : t('暂无站内信')}</p>}
      {items.map(item => <article key={item.id} className="space-y-1.5 border-t border-gray-200 py-3 dark:border-white/10">
        <div className="flex flex-wrap justify-between gap-1 font-medium">
          <h3>{t('跨实例同步')} · {item.reason === 'channel-source' ? t('对方接收槽位 {0}', item.slot) : t('本机接收槽位 {0}', item.slot)}</h3>
          {!item.read && <button type="button" disabled={busy} className="text-xs text-blue-600 dark:text-blue-300" onClick={() => void load([item.id])}>{t('标为已读')}</button>}
        </div>
        <p className="text-xs leading-5">{messageText(item.reason)}</p>
        <p className="text-xs text-gray-500 dark:text-gray-400">{syncDate(item.createdAt, true)}{item.resolved && ` · ${t('已处理')}`}</p>
      </article>)}
    </dialog>
  </>
}
