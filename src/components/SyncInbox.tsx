import { useRef, useState } from 'react'
import { syncChannelError, syncChannelRecovery, syncMessages, type InboxChange, type SyncMessage } from '../lib/backendBackup'
import { t } from '../lib/i18n'
import { syncDate } from '../lib/syncTime'
import { refreshAuthStatus } from '../store'

function messageText(reason: SyncMessage['reason']) {
  switch (reason) {
    case 'policy': return t('来源端已修改同步策略，请查看该槽位的允许时段和自动同步权限。')
    case 'channel-source': return t('接收端已通过主页验证，但未能连接本机同步服务。请检查网络、同步路径和反向代理。')
    case 'channel-receiver': return `${t(syncChannelError)} ${t(syncChannelRecovery)}`
    case 'grant': return t('来源端已停用或撤销此配对授权，已暂停此槽位。请核对来源端配置，重新发码并配对。')
    case 'source-disabled': return t('被同步端已关闭同步功能。授权和定时计划保留，重新启用后可重试。')
    case 'paused': return t('来源端已暂停被同步。授权保留，恢复后可手动重试或等待下次定时同步。')
    default: return t('无法连接来源端。请核对被同步端开关、地址、版本和网络。定时计划保留。')
  }
}

export default function SyncInbox({ unread }: { unread: number }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const confirm = useRef<HTMLDialogElement>(null)
  const [deletion, setDeletion] = useState<{ ids: string[]; readOnly: boolean }>()
  const [items, setItems] = useState<SyncMessage[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const unreadIds = items.filter(item => !item.read).map(item => item.id)
  const readIds = items.filter(item => item.read).map(item => item.id)
  const title = unread ? t('管理员站内信，{0} 条未读', unread) : t('管理员站内信')
  function askDelete(ids: string[], readOnly: boolean) {
    setDeletion({ ids, readOnly })
    confirm.current?.showModal()
  }
  async function load(change?: InboxChange) {
    setBusy(true); setError('')
    try {
      setItems(await syncMessages(change))
      if (change) await refreshAuthStatus({ silent: true })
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
      <div className="my-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-blue-600 dark:text-blue-300 [&>button]:min-h-9 [&>button:disabled]:opacity-40">
        <button type="button" disabled={busy} onClick={() => void load()}>{t('刷新')}</button>
        <button type="button" disabled={busy || !unreadIds.length} onClick={() => void load({ ids: unreadIds })}>{t('全部标为已读')}</button>
        <button type="button" className="text-red-600 dark:text-red-400" disabled={busy || !readIds.length} onClick={() => askDelete(readIds, true)}>{t('删除全部已读')}</button>
      </div>
      {error && <p role="alert" className="text-red-500">{error}</p>}
      {!items.length && !error && <p className="py-6 text-center text-gray-500">{busy ? t('读取中...') : t('暂无站内信')}</p>}
      {items.map(item => <article key={item.id} className="space-y-1.5 border-t border-gray-200 py-3 dark:border-white/10">
        <div className="flex items-center gap-1 font-medium">
          <h3 className="min-w-0 flex-1">{t('跨实例同步')} · {item.reason === 'channel-source' ? t('对方接收槽位 {0}', item.slot) : t('本机接收槽位 {0}', item.slot)}</h3>
          {!item.read && <button type="button" disabled={busy} className="min-h-9 shrink-0 text-xs text-blue-600 dark:text-blue-300" onClick={() => void load({ ids: [item.id] })}>{t('标为已读')}</button>}
          <button type="button" disabled={busy} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-red-50 hover:text-red-600 dark:text-gray-400 dark:hover:bg-red-900/30 dark:hover:text-red-400" title={t('删除站内信')} aria-label={t('删除站内信')} onClick={() => askDelete([item.id], false)}>
            <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7" /></svg>
          </button>
        </div>
        <p className="text-xs leading-5">{messageText(item.reason)}</p>
        <p className="text-xs text-gray-500 dark:text-gray-400">{syncDate(item.createdAt, true)}{item.resolved && ` · ${t('已处理')}`}</p>
      </article>)}
    </dialog>
    <dialog ref={confirm} aria-labelledby="sync-delete-title" onKeyDownCapture={e => e.stopPropagation()} onClose={() => setDeletion(undefined)}
      className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl bg-white p-5 text-sm text-gray-800 shadow-2xl backdrop:bg-black/35 dark:bg-gray-900 dark:text-gray-100">
      <h2 id="sync-delete-title" className="text-base font-semibold">{deletion?.readOnly ? t('删除全部已读') : t('删除站内信')}</h2>
      <p className="my-4">{deletion?.readOnly ? t('删除当前已读的 {0} 封站内信？未读消息将保留。', deletion.ids.length) : t('确定删除这封站内信？')}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="rounded-lg px-3 py-2 hover:bg-gray-100 dark:hover:bg-white/10" onClick={() => confirm.current?.close()}>{t('取消')}</button>
        <button type="button" className="rounded-lg bg-red-600 px-3 py-2 text-white" disabled={busy || !deletion} onClick={() => { confirm.current?.close(); if (deletion) void load(deletion) }}>{t('确认删除')}</button>
      </div>
    </dialog>
  </>
}
