import { useEffect, useRef, useState } from 'react'
import { getPrivateCacheEpoch, isPrivateCacheEpoch } from '../lib/browserPrivacy'
import { measureImageCache, measureVideoCache } from '../lib/db'
import { getBufferedImageBytes } from '../lib/imageLoadCache'
import { formatByteSize } from '../lib/imageLoadProgress'
import { t } from '../lib/i18n'
import { clearAllData, useStore } from '../store'

// An unavailable measurement is different from an empty cache or a pending read.
type Reading = number | null | undefined
type Usage = { images?: number | null; videos?: number | null; site?: number | null; quota?: number | null; buffered?: number }

function showBytes(bytes: Reading) {
  if (bytes === undefined) return '…'
  return bytes === null ? t('无法获取') : formatByteSize(bytes)
}

export default function BrowserCachePanel({ buttonLabel }: { buttonLabel: string }) {
  const [usage, setUsage] = useState<Usage>({})
  const [refresh, setRefresh] = useState(0)
  const [clearing, setClearing] = useState(false)
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const pending = useRef<AbortController | null>(null)
  const epoch = getPrivateCacheEpoch()

  useEffect(() => {
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    const update = (patch: Usage) => {
      if (!signal.aborted && isPrivateCacheEpoch(epoch)) setUsage(previous => ({ ...previous, ...patch }))
    }
    setConfirmation(null)
    setUsage({ buffered: getBufferedImageBytes() })
    async function readSiteUsage() {
      try {
        const { usage, quota } = await navigator.storage.estimate()
        update({ site: usage ?? null, quota: quota ?? null })
      } catch { update({ site: null, quota: null }) }
    }
    const timer = setTimeout(() => {
      if (signal.aborted || !isPrivateCacheEpoch(epoch)) return
      controller.abort()
      setUsage(prev => ({ ...prev, images: prev.images ?? null, videos: prev.videos ?? null, site: prev.site ?? null }))
    }, 30000)
    void Promise.allSettled([
      measureImageCache(signal).then(images => update({ images }), () => update({ images: null })),
      measureVideoCache(signal).then(videos => update({ videos }), () => update({ videos: null })),
      readSiteUsage(),
    ]).then(() => clearTimeout(timer))
    return () => { controller.abort(); clearTimeout(timer) }
  }, [epoch, refresh])

  const { images, videos, site, quota, buffered } = usage
  const busy = images === undefined || videos === undefined || site === undefined
  const empty = images === 0 && videos === 0
  const phrase = t('清除')
  const canClear = !clearing && !busy && !empty && confirmation === phrase

  const clear = async () => {
    if (!isPrivateCacheEpoch(epoch) || !canClear) return
    pending.current?.abort()
    setClearing(true)
    try {
      await clearAllData({ silent: true })
      if (isPrivateCacheEpoch(epoch)) useStore.getState().showToast(t('本地缓存已清除'), 'success')
    } catch {
      if (isPrivateCacheEpoch(epoch)) useStore.getState().showToast(t('本地缓存未完全清除，请刷新后重试'), 'error')
    } finally {
      setClearing(false)
      setRefresh(n => n + 1)
    }
  }
  const requestClear = () => {
    if (!canClear || !isPrivateCacheEpoch(epoch)) return
    // Never leave the control armed after cancelling or dismissing the dialog.
    setConfirmation(null)
    useStore.getState().setConfirmDialog({
      title: buttonLabel,
      message: t('将清除当前浏览器中的媒体缓存和参考图草稿，并重置本地设置。不会删除服务器上的任务、媒体或使用码额度。'),
      confirmText: t('确认清除'), tone: 'warning', action: () => { void clear() },
    })
  }
  const media = images === undefined || videos === undefined ? t('统计中…')
    : images === null && videos === null ? t('无法获取')
      : images === null || videos === null ? t('已统计 {0}', showBytes(images ?? videos))
        : showBytes(images + videos)

  return (
    <section aria-label={t('浏览器本地缓存')} className="space-y-3 rounded-xl border border-gray-200/80 bg-white/60 p-3 text-xs text-gray-600 dark:border-white/10 dark:bg-white/[0.03] dark:text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100">{t('浏览器本地缓存')}</h3>
        <button type="button" disabled={busy || clearing} onClick={() => setRefresh(n => n + 1)}
          className="rounded-lg px-2 py-1 text-blue-600 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-blue-500/15">{t('刷新')}</button>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <span>{t('当前登录的媒体缓存')}</span>
        <strong aria-live="polite" className="text-lg font-semibold tabular-nums text-gray-900 dark:text-gray-100">{media}</strong>
      </div>
      <dl className="grid grid-cols-2 gap-2">
        {([[t('图片与缩略图'), images], [t('视频缓存'), videos]] as const).map(([label, value]) => (
          <div key={label} className="rounded-lg bg-gray-100/70 px-3 py-2 dark:bg-white/[0.05]">
            <dt>{label}</dt><dd className="mt-1 font-medium tabular-nums text-gray-900 dark:text-gray-100">{showBytes(value)}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-1 border-t border-gray-200/70 pt-2 dark:border-white/10">
        <div className="flex flex-wrap justify-between gap-1">
          <span>{quota != null ? t('站点已用 / 配额（估算）') : t('站点已用（估算）')}</span>
          <span className="tabular-nums">{showBytes(site)}{quota != null && ` / ${showBytes(quota)}`}</span>
        </div>
        <div className="flex flex-wrap justify-between gap-1"><span>{t('本页图片暂存')}</span><span className="tabular-nums">{showBytes(buffered)}</span></div>
      </div>
      <p className="leading-5 text-gray-500 dark:text-gray-400">{t('站点用量还包括其他数据，清理后不一定归零。本页暂存的图片不计入媒体缓存总量。')}</p>
      {clearing ? <p role="status">{t('清理进行中...')}</p> : !busy && !empty && (
        <div className="border-t border-gray-200/70 pt-1 dark:border-white/10">
          <button type="button" aria-expanded={confirmation !== null}
            onClick={() => setConfirmation(value => value === null ? '' : null)}
            className="flex items-center gap-1 py-1.5 text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
              className={`h-3.5 w-3.5 ${confirmation !== null ? 'rotate-90' : ''}`}><path d="m6 3 5 5-5 5" /></svg>
            {t('管理缓存')}
          </button>
          {confirmation !== null && (
            <div className="space-y-3 pt-2">
              <p className="leading-5 text-amber-700 dark:text-amber-300">{t('建议保留缓存。清除缓存会显著拖慢预览速度。仅在空间不足或缓存异常时清理。')}</p>
              <label className="block">
                {t('如需清除，请输入“{0}”', phrase)}
                <input type="text" value={confirmation} onChange={event => setConfirmation(event.target.value)}
                  autoComplete="off" autoCapitalize="off" spellCheck={false}
                  onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation() } }}
                  className="mt-1.5 block w-full rounded-lg border border-gray-200 bg-transparent px-3 py-2 text-base focus:border-blue-400 dark:border-white/15" />
              </label>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className="rounded-lg px-3 py-2 hover:bg-gray-100 dark:hover:bg-white/10" onClick={() => setConfirmation(null)}>{t('取消')}</button>
                <button type="button" disabled={!canClear} onClick={requestClear}
                  className="rounded-lg border border-red-300/60 px-3 py-2 text-red-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-red-400/40 dark:text-red-300">{buttonLabel}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
