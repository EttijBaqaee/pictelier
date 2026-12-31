import { t, useLocale } from './lib/i18n'
import { localHours, localZone } from './lib/syncTime'
import { shortFingerprint, syncPercent } from './lib/syncDisplay'
import { useCallback, useEffect, useRef, useState } from 'react'
import { clearAllData, clearLocalTaskCache, initStore, refreshAuthStatus, refreshTasksFromServer } from './store'
import { useStore } from './store'
import type { MaintenanceStatus } from './lib/backendAuth'
import { downloadUsageCodeMediaExportFile, fetchUsageCodeMediaExportFiles, revokeSyncGrant, stopBackendBackup, type SyncStopMode } from './lib/backendBackup'
import { applyThemeMode, watchSystemTheme } from './lib/theme'
import { fetchAdminBackendReminders, fetchBackendReminders, type BackendReminderItem } from './lib/backendSettings'
import { getRemindersToShow, markRemindersShown } from './lib/announcement'
import Header from './components/Header'
import SearchBar from './components/SearchBar'
import TaskGrid from './components/TaskGrid'
import InputBar from './components/InputBar'
import DetailModal from './components/DetailModal'
import Lightbox from './components/Lightbox'
import SettingsModal from './components/SettingsModal'
import { MaintenanceReservations } from './components/SyncReservations'
import SyncSourcePause from './components/SyncSourcePause'
import ConfirmDialog from './components/ConfirmDialog'
import Toast from './components/Toast'
import MaskEditorModal from './components/MaskEditorModal'
import ImageContextMenu from './components/ImageContextMenu'
import LoginPage from './components/LoginPage'
import AnnouncementModal from './components/AnnouncementModal'
import AnnouncementListModal from './components/AnnouncementListModal'
import { preloadAnnouncementImages } from './lib/announcementImageCache'
import { bindGalleryRefresh } from './lib/viewport'

function GalleryRefresh() {
  const indicator = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState<boolean | null>(null)
  useEffect(() => {
    const gallery = indicator.current?.parentElement
    if (!gallery) return
    return bindGalleryRefresh(gallery, setReady, () => {
      const { isSubmittingTask, pendingInputImages } = useStore.getState()
      return !isSubmittingTask && pendingInputImages === 0
    })
  }, [])

  return (
    <div ref={indicator} role="status" className="pointer-events-none sticky top-0 z-50 flex h-0 items-start justify-center">
      {ready !== null && (
        <span className="glass-surface-strong mt-3 flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-gray-800 shadow-lg ring-1 ring-black/10 dark:text-gray-100 dark:ring-white/20">
          <span aria-hidden="true" className={`text-blue-500 transition-transform ${ready ? 'rotate-180' : ''}`}>↓</span>
          {ready ? t('松开刷新网页') : t('下拉刷新网页')}
        </span>
      )}
    </div>
  )
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let index = 0
  let current = value
  while (current >= 1024 && index < units.length - 1) {
    current /= 1024
    index += 1
  }
  return `${current >= 100 || index === 0 ? current.toFixed(0) : current.toFixed(1)} ${units[index]}`
}

function getMaintenanceTitle(isAdmin: boolean, operation: MaintenanceStatus['operation'], phase: string) {
  if (!isAdmin && operation !== 'usage_code_media_export') return t("管理员正在维护服务器")
  if (operation === 'instance_sync_send') return t('跨实例同步 · 发送端')
  if (operation === 'instance_sync_receive') return t('跨实例同步 · 接收端')
  if (operation === 'backup_merge') return t('正在合并备份')
  if (operation === 'backup_scan') return t('正在读取备份列表')
  if (operation === 'backup_import') return phase === 'failed' ? t("服务器恢复失败") : phase === 'completed' ? t("服务器恢复已完成") : t("服务器恢复进行中")
  if (operation === 'backup_export') return phase === 'failed' ? t("服务器备份失败") : phase === 'completed' ? t("服务器备份已完成") : t("服务器备份进行中")
  if (operation === 'usage_code_media_export') return phase === 'failed' ? t("导出失败") : phase === 'completed' ? t("导出已完成") : t("导出进行中")
  if (operation === 'remote_reset_usage_code') return phase === 'failed' ? t("使用码任务清理失败") : phase === 'completed' ? t("使用码任务清理已完成") : t("正在清理使用码任务")
  if (operation === 'remote_reset_admin') return phase === 'failed' ? t("管理员任务清理失败") : phase === 'completed' ? t("管理员任务清理已完成") : t("正在清理管理员任务")
  if (operation === 'remote_reset_all') return phase === 'failed' ? t("远端全部清空失败") : phase === 'completed' ? t("远端全部已清空") : t("正在清空远端全部")
  if (operation === 'remote_reset_tasks') return phase === 'failed' ? t("远端记录清空失败") : phase === 'completed' ? t("远端记录已清空") : t("正在清空远端记录")
  return t("服务器维护进行中")
}

function getMaintenanceStage(operation: MaintenanceStatus['operation'], phase: string) {
  if (operation?.startsWith('instance_sync_')) return t('跨实例同步')
  if (operation === 'backup_merge') return t('正在合并备份')
  if (operation === 'backup_scan') return t('正在读取备份列表')
  if (phase === 'preparing' && (operation === 'backup_import' || operation === 'backup_export')) return t('等待在途操作结束')
  if (operation === 'usage_code_media_export') return phase === 'preparing' ? t("正在整理导出文件") : t("正在生成导出文件")
  if (phase === 'preparing') return t("等待队列完成")
  if (operation === 'backup_import') return t("正在恢复备份")
  if (operation === 'backup_export') return t("正在生成备份包")
  if (operation === 'remote_reset_usage_code') return t("正在清理使用码任务")
  if (operation === 'remote_reset_admin') return t("正在清理管理员任务")
  if (operation === 'remote_reset_all') return t("正在清空远端全部")
  if (operation === 'remote_reset_tasks') return t("正在清空远端记录")
  return t("正在处理中")
}

const USAGE_CODE_EXPORT_NOTICE_SEEN_KEY = 'gpt-image-playground-usage-code-export-notice-seen'

function getSeenUsageCodeExportNoticeFinishedAt() {
  if (typeof window === 'undefined') return ''
  return window.localStorage.getItem(USAGE_CODE_EXPORT_NOTICE_SEEN_KEY) ?? ''
}

function markUsageCodeExportNoticeSeen(finishedAt: string) {
  if (typeof window === 'undefined' || !finishedAt) return
  window.localStorage.setItem(USAGE_CODE_EXPORT_NOTICE_SEEN_KEY, finishedAt)
}

function BackupStop({ jobId, syncId, receiver, ready }: { jobId: string; syncId?: string; receiver: boolean; ready: number }) {
  const [confirm, setConfirm] = useState<SyncStopMode | 'revoke' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function stop() {
    if (busy || !confirm) return
    setBusy(true)
    try {
      if (confirm === 'revoke') await revokeSyncGrant({ jobId, syncId: syncId! })
      else await stopBackendBackup(jobId, syncId, confirm)
    } catch (err) {
      setError(err instanceof Error ? t(err.message) : t('停止失败，请重试'))
      setBusy(false)
    } finally {
      await refreshAuthStatus({ silent: true })
    }
  }
  const btn = 'min-h-10 rounded-xl px-3 py-2 font-medium transition disabled:cursor-not-allowed disabled:opacity-50'
  const forceLabel = receiver ? t('紧急中断并清除本次下载') : syncId ? t('紧急中断发送') : t('强行停止')
  const description = {
    revoke: t('撤销这台接收端的当前授权并中断发送？已入库的作品不受影响，下次需要重新配对。'),
    save: t('将直接合并已校验的完整作品，未收齐的作品下次再同步。'),
    discard: t('停止同步并丢弃本次下载的全部内容？已校验但尚未入库的作品也将丢弃。以前保存的作品不受影响。'),
    force: receiver ? t('立即中断同步并清除本次下载？已校验但尚未入库的作品也会清除。以前保存的作品不受影响。')
      : syncId ? t('立即中断发送？接收端不会保存本批作品，来源文件不会被删除。')
        : t('停止所有终端正在等待的这次操作？未完成的文件将被清理，已完成的备份不受影响。'),
  }
  const confirmText = { save: t('确认保存'), discard: t('确认丢弃'), revoke: t('确认撤销'), force: receiver ? t('确认中断并清除') : syncId ? t('确认中断发送') : t('确认停止') }
  return <div className="mt-5 border-t border-gray-100 pt-4 text-sm dark:border-white/10">
    {confirm && <p role="alert" className="mb-3 leading-6 text-gray-600 dark:text-gray-300">{description[confirm]}</p>}
    {error && <p role="alert" className="mb-3 text-red-500 dark:text-red-300">{error}</p>}
    <div className="flex flex-wrap items-stretch justify-end gap-2.5">
      {confirm ? <>
        <button type="button" disabled={busy} className={`${btn} flex-1 bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-white/[0.07] dark:text-gray-200`} onClick={() => { setError(''); setConfirm(null) }}>{t('继续执行')}</button>
        <button type="button" disabled={busy} className={`${btn} flex-1 text-white ${confirm === 'save' ? 'bg-blue-500 hover:bg-blue-600' : 'bg-red-500 hover:bg-red-600'}`} onClick={stop}>
          {busy ? t('正在停止…') : confirmText[confirm]}</button>
      </> : <>
        {receiver && <>
          <button type="button" className={`${btn} flex-1 border border-gray-200 text-red-500 hover:bg-red-50 dark:border-white/10 dark:text-red-400 dark:hover:bg-red-500/10`} onClick={() => setConfirm('discard')}>{t('丢弃本次下载')}</button>
          <button type="button" disabled={!ready} className={`${btn} flex-1 bg-blue-500 text-white hover:bg-blue-600`} onClick={() => setConfirm('save')}>{t('增量保存并停止')}</button>
        </>}
        <button type="button" aria-describedby={receiver ? 'sync-force-hint' : undefined}
          className={`${btn} border ${receiver
            ? 'basis-full border-red-300 bg-red-50 text-red-700 hover:bg-red-100 active:bg-red-200 focus-visible:ring-2 focus-visible:ring-red-400 dark:border-red-400/50 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/20 dark:active:bg-red-500/30'
            : 'border-gray-200 text-gray-700 hover:bg-gray-100 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/[0.06]'}`}
          onClick={() => setConfirm('force')}>
          {forceLabel}
        </button>
        {syncId && !receiver && <button type="button" className={`${btn} border border-red-300 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-400/50 dark:bg-red-500/10 dark:text-red-300`} onClick={() => setConfirm('revoke')}>{t('撤销授权并中断发送')}</button>}
      </>}
    </div>
    {receiver && !confirm && <p id="sync-force-hint" className="mt-1.5 text-center text-xs text-gray-500 dark:text-gray-400">{t('仅在同步卡住时使用')}</p>}
  </div>
}

function SyncBar({ job, admin }: { job: MaintenanceStatus; admin: boolean }) {
  const [view, setView] = useState<'summary' | 'details' | 'compact'>('summary')
  const info = job.sync, plan = info?.plan
  const receive = job.operation === 'instance_sync_receive'
  const panel = 'my-3 rounded-xl border border-blue-500/20 bg-blue-50 px-3 py-2 text-sm text-blue-900 dark:bg-blue-950/40 dark:text-blue-100'
  if (!admin) return <p role="status" className={panel}>{t('服务器正在同步数据，暂时无法提交新任务，浏览和下载不受影响。')}</p>
  const button = 'rounded-lg px-2 py-1 font-medium hover:bg-blue-500/10 focus-visible:ring-2'
  const direction = receive ? t('正在从发送端接收作品') : t('正在向接收端发送作品')
  const peer = info && shortFingerprint(info.peer)
  const trigger = info && t(({ manual: '手动同步', 'manual-wait': '手动等待', reserved: '自动预约', scheduled: '定时同步' })[info.trigger])
  const progress = syncPercent(job.progressPercent, info?.files ?? 0, info?.bytes ?? 0, plan?.neededBytes ?? 0)
  const stage = info && plan && ['发送媒体', '接收媒体'].includes(info.stage) ? '' : t(info?.stage || job.message)
  if (view === 'compact') return <div className="mx-3 my-1 text-xs text-blue-600 dark:text-blue-300">
    <button type="button" className={button} onClick={() => setView('summary')}>{direction} {plan && progress.label} · {t('展开进度')}</button></div>
  return <section className={panel} aria-label={t('跨实例同步')}>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium">{direction}{peer && peer !== '…' && <span className="ml-1.5 font-mono text-xs" title={peer}>…{peer.slice(-8)}</span>}</span>
      {trigger && <span className="text-xs">{trigger}</span>}
      <span className="order-last min-w-0 basis-full break-words tabular-nums md:order-none md:flex-1">{stage} {info && plan && <>{progress.label} · {t('文件 {0}/{1}', info.files, plan.neededFiles)} · {formatBytes(info.bytes)} / {formatBytes(plan.neededBytes)}</>}</span>
      <button type="button" className={button} aria-expanded={view === 'details'} onClick={() => setView(view === 'details' ? 'summary' : 'details')}>{view === 'details' ? t('关闭详情') : t('查看详情')}</button>
      <button type="button" className={button} onClick={() => setView('compact')}>{t('收起')}</button>
    </div>
    {plan && <progress className="mt-1 block h-1 w-full accent-blue-500" max={100} value={progress.value} aria-valuetext={progress.label} aria-label={direction} />}
    {view === 'details' && <div className="mt-2 break-words border-t border-blue-500/20 pt-3 text-xs leading-5">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,42%)]">
        <div className="min-w-0 space-y-1">
          <p>{t('同步在后台运行，关闭页面不会停止。原有手动暂停状态将保留。')}</p>
          {info && <p>{receive ? t('发送端指纹') : t('接收端指纹')} <code>{peer}</code> · {receive ? t('本机接收槽位 {0}', info.slot) : t('对方接收槽位 {0}', info.slot)}</p>}
          {info && <p>{t(info.stage)} · {t('重试 {0} 次', info.retries)}{receive && ` · ${t('已校验 {0} 件完整作品', job.readyTasks ?? 0)}`}</p>}
          {plan && <p>{t('清单 {0} 个文件 · 需传输 {1} · 复用 {2} · 跳过 {3}', plan.allFiles, plan.neededFiles, plan.reusedFiles, plan.skippedFiles)}</p>}
          <p className="select-all break-all font-mono opacity-80">{t('同步编号')} · {job.syncId}</p>
        </div>
        <div className="sync-actions min-w-0">
          {job.canStop && job.jobId && job.syncId && <BackupStop key={job.jobId} jobId={job.jobId} syncId={job.syncId} receiver={receive} ready={job.readyTasks ?? 0} />}
          {!receive && <SyncSourcePause />}
        </div>
      </div>
      <MaintenanceReservations />
    </div>}
  </section>
}

function MaintenanceOverlay() {
  const authStatus = useStore((s) => s.authStatus)
  const toast = useStore(s => s.toast)
  const maintenance = authStatus?.maintenance
  const dialog = useRef<HTMLDialogElement>(null)
  const blocking = Boolean(maintenance?.active && !authStatus?.syncActive && !maintenance.operation?.startsWith('instance_sync_') && maintenance.operation !== 'usage_code_media_export')
  useEffect(() => {
    const element = dialog.current
    if (!blocking || !element) return
    element.showModal()
    return () => element.close()
  }, [blocking])
  if (!blocking || !maintenance) return null

  const isAdmin = authStatus?.role === 'admin'
  const isReset = maintenance.operation?.startsWith('remote_reset_')
  const receiver = maintenance.operation === 'instance_sync_receive'
  const ready = maintenance.readyTasks ?? 0
  const detailText = maintenance.phase === 'preparing'
    ? t("当前仍有执行中 {0} 个，排队中 {1} 个。", maintenance.waitingRunningTasks, maintenance.waitingPendingTasks)
    : isReset
      ? t("已处理 {0}/{1} 个步骤，{2}/{3}。", maintenance.processedFiles, maintenance.totalFiles, formatBytes(maintenance.processedBytes), formatBytes(maintenance.totalBytes))
      : t("已处理 {0}/{1} 个文件，{2}/{3}。", maintenance.processedFiles, maintenance.totalFiles, formatBytes(maintenance.processedBytes), formatBytes(maintenance.totalBytes))

  return (
    <dialog ref={dialog} aria-labelledby="maintenance-title" onCancel={event => event.preventDefault()}
      onKeyDownCapture={event => event.stopPropagation()}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-3xl bg-transparent p-0 shadow-2xl ring-1 ring-black/5 backdrop:bg-black/35 backdrop:backdrop-blur-sm dark:ring-white/10 dark:backdrop:bg-black/55">
      <div className="glass-surface-strong rounded-3xl border border-white/50 p-5 text-gray-800 sm:p-6 dark:border-white/[0.08] dark:text-gray-100">
        <h3 id="maintenance-title" tabIndex={-1} className="text-base font-semibold outline-none">
          {getMaintenanceTitle(isAdmin, maintenance.operation, maintenance.phase)}
        </h3>
        {isAdmin && toast?.message === t('已有维护操作先开始，本次备份已取消，未加入队列') && <p role="status" className="mt-3 text-sm text-amber-600 dark:text-amber-300">{toast.message}</p>}
        {isAdmin && maintenance.syncId && <p className="mt-1.5 text-sm text-gray-600 dark:text-gray-300">{maintenance.includeUsers ? t('管理员作品和使用码用户作品') : t('仅管理员作品')}</p>}
        <p className="mt-2 text-xs leading-5 text-gray-500 dark:text-gray-400">
          {maintenance.syncId ? t('双方已暂停接单和派发，同步结束后自动恢复。') : isReset ? t("写入操作已暂停。维护结束后会自动恢复。") : t('所有终端已暂停提交和派发新任务。请保持页面打开，维护结束后将自动解除等待。')}
        </p>
        {isAdmin && <div className="mt-5 flex items-start justify-between gap-3 text-sm font-medium">
          <p role="status">{maintenance.message ? t(maintenance.message) : getMaintenanceStage(maintenance.operation, maintenance.phase)}</p>
          <span className="shrink-0 tabular-nums text-blue-500 dark:text-blue-300">{maintenance.progressPercent}%</span>
        </div>}
        <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-white/10" role="progressbar" aria-labelledby="maintenance-title" aria-valuenow={isAdmin ? maintenance.progressPercent : undefined}>
          <div
            className="h-full rounded-full bg-blue-500 transition-[width] duration-300"
            style={{ width: `${isAdmin ? Math.max(4, maintenance.progressPercent) : 100}%` }}
          />
        </div>
        {isAdmin && (
          <>
            <div className="mt-2 text-xs leading-5 tabular-nums text-gray-500 dark:text-gray-400">{detailText}</div>
            {receiver && <p className="mt-3 text-sm text-gray-700 dark:text-gray-200">{t('已校验 {0} 件完整作品', ready)}</p>}
            {maintenance.syncId && <details className="mt-3 text-xs text-gray-500 dark:text-gray-400">
              <summary className="cursor-pointer">{t('同步编号')} · {maintenance.syncId.slice(0, 8)}</summary>
              <p className="mt-1.5 font-mono leading-5 break-all select-text">Pictelier-Sync/2 · {maintenance.syncId}</p>
            </details>}
          </>
        )}
        {isAdmin && maintenance.error && (
          <div className="mt-3 break-all rounded-xl border border-red-400/20 bg-red-500/10 px-3 py-2 text-xs leading-5 text-red-600 dark:text-red-300">
            {maintenance.error}
          </div>
        )}
        {isAdmin && maintenance.canStop && maintenance.jobId && <BackupStop key={maintenance.jobId} jobId={maintenance.jobId} syncId={maintenance.syncId} receiver={receiver} ready={ready} />}
        {isAdmin && maintenance.operation === 'instance_sync_send' && <SyncSourcePause />}
        {isAdmin && <MaintenanceReservations />}
      </div>
    </dialog>
  )
}

export default function App() {
  useLocale()
  const themeMode = useStore((s) => s.themeMode)
  const authStatus = useStore((s) => s.authStatus)
  const authInitialized = useStore((s) => s.authInitialized)
  const setShowSettings = useStore((s) => s.setShowSettings)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const [announcementQueue, setAnnouncementQueue] = useState<BackendReminderItem[]>([])
  const [showAnnouncementList, setShowAnnouncementList] = useState(false)
  const [announcementListItems, setAnnouncementListItems] = useState<BackendReminderItem[]>([])
  const [announcementListLoading, setAnnouncementListLoading] = useState(false)
  const [announcementListError, setAnnouncementListError] = useState<string | null>(null)
  const [selectedAnnouncement, setSelectedAnnouncement] = useState<BackendReminderItem | null>(null)
  const announcement = announcementQueue[0] ?? null
  const maintenance = authStatus?.maintenance
  const previousMaintenanceRef = useRef(authStatus?.maintenance ?? null)
  const usageCodeExportNoticePendingRef = useRef<string>('')
  const hasOverlayOpen = useStore((s) =>
    Boolean(
      s.detailTaskId
      || s.lightboxImageId
      || s.maskEditorImageId
      || s.showSettings
      || s.confirmDialog
      || announcement
      || showAnnouncementList
      || selectedAnnouncement,
    ),
  )

  const loadRecentAnnouncements = useCallback(() => {
    if (!authStatus?.authenticated) return
    setAnnouncementListLoading(true)
    setAnnouncementListError(null)
    const request = authStatus.role === 'admin' ? fetchAdminBackendReminders() : fetchBackendReminders()
    void request
      .then((items) => {
        setAnnouncementListItems(items)
        preloadAnnouncementImages(items.flatMap((item) => item.imageDataUrls?.length ? item.imageDataUrls : item.imageDataUrl ? [item.imageDataUrl] : []))
      })
      .catch((err) => {
        setAnnouncementListItems([])
        setAnnouncementListError(t("读取公告失败：{0}", err instanceof Error ? err.message : String(err)))
      })
      .finally(() => {
        setAnnouncementListLoading(false)
      })
  }, [authStatus?.authenticated, authStatus?.role])

  const openAnnouncementList = useCallback(() => {
    setShowAnnouncementList(true)
    loadRecentAnnouncements()
  }, [loadRecentAnnouncements])

  useEffect(() => {
    void (async () => {
      await initStore()
    })()
  }, [])

  useEffect(() => {
    const refresh = () => {
      void refreshAuthStatus({ silent: true })
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh()
    }, 3000)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])

  useEffect(() => {
    if (authStatus?.authenticated) return
    setShowAnnouncementList(false)
    setSelectedAnnouncement(null)
    setAnnouncementListItems([])
  }, [authStatus?.authenticated])

  useEffect(() => {
    applyThemeMode(themeMode)
    if (themeMode !== 'system') return
    return watchSystemTheme(() => applyThemeMode('system'))
  }, [themeMode])

  useEffect(() => {
    const preventPageImageDrag = (e: DragEvent) => {
      if ((e.target as HTMLElement | null)?.closest('img')) {
        e.preventDefault()
      }
    }

    document.addEventListener('dragstart', preventPageImageDrag)
    return () => document.removeEventListener('dragstart', preventPageImageDrag)
  }, [])

  useEffect(() => {
    const html = document.documentElement
    const body = document.body

    if (hasOverlayOpen) {
      html.dataset.appScrollLock = '1'
      body.dataset.appScrollLock = '1'
      html.style.overflow = 'hidden'
      body.style.overflow = 'hidden'
      return
    }

    if (html.dataset.appScrollLock === '1') {
      delete html.dataset.appScrollLock
      html.style.overflow = ''
    }
    if (body.dataset.appScrollLock === '1') {
      delete body.dataset.appScrollLock
      body.style.overflow = ''
    }
  }, [hasOverlayOpen])

  useEffect(() => {
    const previous = previousMaintenanceRef.current
    previousMaintenanceRef.current = maintenance ?? null
    if (!maintenance || !previous) return
    if (!maintenance.active && maintenance.operation === 'instance_sync_receive' && maintenance.phase === 'completed'
      && (previous.active || previous.syncId !== maintenance.syncId)) void refreshTasksFromServer({ silent: true })
    if (previous.operation === 'backup_scan') return
    if (previous.active && !maintenance.active && maintenance.phase === 'cancelled') {
      useStore.getState().showToast(t(maintenance.message || '维护已停止'), 'info')
    }
    if (previous.active && !maintenance.active && maintenance.phase === 'completed') {
      if (maintenance.operation === 'remote_reset_all') {
        void clearAllData({ silent: true })
      } else if (
        maintenance.operation === 'remote_reset_tasks'
        || maintenance.operation === 'remote_reset_usage_code'
        || maintenance.operation === 'remote_reset_admin'
      ) {
        void clearLocalTaskCache({ silent: true }).then(() => refreshTasksFromServer({ silent: true }))
      }
      const showToast = useStore.getState().showToast
      if (maintenance.operation === 'remote_reset_usage_code') {
        showToast(t("使用码任务与产物已清理完成"), 'success')
      } else if (maintenance.operation === 'remote_reset_admin') {
        showToast(t("管理员任务与产物已清理完成"), 'success')
      } else if (maintenance.operation === 'remote_reset_tasks') {
        showToast(t("远端记录已清空"), 'success')
      } else if (maintenance.operation === 'remote_reset_all') {
        showToast(t("远端全部数据已清空"), 'success')
      }
    }
    if (previous.active && !maintenance.active && maintenance.phase === 'failed' && maintenance.error) {
      useStore.getState().showToast(maintenance.error, 'error')
    }
  }, [maintenance])

  useEffect(() => {
    if (!authStatus?.authenticated || authStatus.role !== 'user') return
    if (maintenance?.operation !== 'usage_code_media_export') return
    if (maintenance.phase !== 'completed' || !maintenance.finishedAt) return
    if (usageCodeExportNoticePendingRef.current === maintenance.finishedAt) return
    if (getSeenUsageCodeExportNoticeFinishedAt() === maintenance.finishedAt) return

    usageCodeExportNoticePendingRef.current = maintenance.finishedAt

    void fetchUsageCodeMediaExportFiles()
      .then((result) => {
        const files = result.items
        if (!files.length) {
          markUsageCodeExportNoticeSeen(maintenance.finishedAt ?? '')
          return
        }

        markUsageCodeExportNoticeSeen(maintenance.finishedAt ?? '')
        const singleFile = files.length === 1 ? files[0] : null
        setConfirmDialog({
          title: t("导出文件已生成"),
          message: singleFile
            ? t("导出文件 {0} 已生成。\n\n点击“立即下载”开始保存。", singleFile.fileName)
            : t("导出文件已生成，共 {0} 个文件。\n\n点击“打开下载列表”查看并下载全部分包。", files.length),
          confirmText: singleFile ? t("立即下载") : t("打开下载列表"),
          action: () => {
            if (singleFile) {
              void downloadUsageCodeMediaExportFile(singleFile.fileName).catch((error) => {
                useStore.getState().showToast(
                  t("下载导出文件失败：{0}", error instanceof Error ? error.message : String(error)),
                  'error',
                )
              })
              return
            }
            setShowSettings(true)
          },
        })
      })
      .catch(() => {
        usageCodeExportNoticePendingRef.current = ''
      })
  }, [authStatus?.authenticated, authStatus?.role, maintenance, setConfirmDialog, setShowSettings])

  useEffect(() => {
    if (!authStatus?.authenticated || authStatus.role !== 'user') {
      setAnnouncementQueue([])
      return
    }

    let cancelled = false
    const checkReminders = () => {
      if (announcementQueue.length) return
      void fetchBackendReminders()
        .then((items) => {
          if (cancelled) return
          preloadAnnouncementImages(items.flatMap((item) => item.imageDataUrls?.length ? item.imageDataUrls : item.imageDataUrl ? [item.imageDataUrl] : []))
          const nextAnnouncements = getRemindersToShow(items)
          if (!nextAnnouncements.length) {
            setAnnouncementQueue([])
            return
          }
          markRemindersShown(nextAnnouncements)
          setAnnouncementQueue(nextAnnouncements)
        })
        .catch(() => {
          if (cancelled) return
          setAnnouncementQueue([])
        })
    }

    checkReminders()
    const timer = window.setInterval(checkReminders, 60 * 1000)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [authStatus?.authenticated, authStatus?.role, authStatus?.usageCodes, announcementQueue.length])

  if (!authInitialized) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-gray-50 text-sm text-gray-500 dark:bg-gray-950 dark:text-gray-400">
        {t("正在读取登录状态...")}</main>
    )
  }

  if (!authStatus?.authenticated) {
    return (
      <>
        <LoginPage />
        <Toast />
      </>
    )
  }

  return (
    <>
      <div className="home-workspace">
      <Header onOpenAnnouncements={openAnnouncementList} />
      <div className="home-gallery">
      <GalleryRefresh />
      <main data-home-main className="safe-area-x max-w-7xl mx-auto">
        {authStatus.syncActive && maintenance && <SyncBar key={maintenance.syncId} job={maintenance} admin={authStatus.role === 'admin'} />}
        {authStatus?.submissionsPaused && !maintenance?.active && <div role="status" className="mx-3 my-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200">{t('维护准备中：暂停接收新任务，已有任务继续运行，仍可浏览和下载。')}</div>}
        <SearchBar />
        <TaskGrid />
        {authStatus.role === 'user' && authStatus.syncPrivacyNotice && (
          <footer className="mx-3 space-y-2 border-t border-gray-200/80 py-4 text-center text-xs leading-5 text-gray-600 dark:border-white/10 dark:text-gray-300">
            <h2 className="font-medium text-gray-800 dark:text-gray-100">{t('使用码作品定时同步时段')} · {localZone()}</h2>
            {authStatus.syncSourcePaused && <p className="font-medium text-amber-700 dark:text-amber-300">{t('当前已暂停新的同步，已有授权时段保留。')}</p>}
            {authStatus.userSyncWindows == null ? <p>{t('暂时无法读取同步时段，请稍后再试。')}</p>
              : authStatus.userSyncWindows.length === 0 ? <p>{t('当前没有使用码作品的自动同步时段。已授权的手动同步仍可能进行。')}</p>
              : <>
                <ul className="flex flex-wrap justify-center gap-2 tabular-nums">
                  {authStatus.userSyncWindows.map(window => localHours({ window })).sort((a, b) => a.start.localeCompare(b.start)).map(({ start, end }) => (
                    <li key={`${start}-${end}`} className="rounded-lg bg-gray-100 px-3 py-1 font-medium dark:bg-white/10">
                      {start} – {end < start ? t('次日 {0}', end) : end}
                    </li>
                  ))}
                </ul>
                <p>{t('定时同步只能在上述时段内开始，不含结束时刻，开始后可能跨时段继续。已获授权的接收端可在时段外手动同步。')}</p>
              </>}
          </footer>
        )}
      </main>
      </div>
      <InputBar />
      </div>
      <DetailModal />
      <Lightbox />
      <SettingsModal />
      <ConfirmDialog />
      {showAnnouncementList && (
        <AnnouncementListModal
          items={announcementListItems}
          loading={announcementListLoading}
          error={announcementListError}
          onRefresh={loadRecentAnnouncements}
          onSelect={setSelectedAnnouncement}
          onClose={() => setShowAnnouncementList(false)}
        />
      )}
      {selectedAnnouncement && (
        <AnnouncementModal
          announcement={selectedAnnouncement}
          onClose={() => setSelectedAnnouncement(null)}
        />
      )}
      {announcement && !selectedAnnouncement && (
        <AnnouncementModal
          announcement={announcement}
          onClose={() => setAnnouncementQueue((prev) => prev.slice(1))}
        />
      )}
      <MaintenanceOverlay />
      <Toast />
      <MaskEditorModal />
      <ImageContextMenu />
    </>
  )
}
