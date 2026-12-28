import { compatibleImageDraft, resolveImageCapabilities, imageExtensionError } from '../server/src/lib/imageCapabilities'
import { PROVIDER_MODES, isMuseApi } from '../server/src/lib/providerModes'
import { musePromptError } from '../server/src/lib/museProtocol'
import { replaceImageMentionsForMuse } from './lib/promptImageMentions'
import { t } from './lib/i18n'
import { appUrl } from './lib/appUrl'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type {
  AppSettings,
  TaskParams,
  InputImage,
  MaskDraft,
  TaskRecord,
  ThemeMode,
  VideoTaskParams,
} from './types'
import { DEFAULT_SETTINGS, DEFAULT_PARAMS, DEFAULT_VIDEO_PARAMS } from './types'
import {
  CURRENT_THUMBNAIL_VERSION,
  createAndStoreImageThumbnail,
  createAndStoreVideoThumbnail,
  deleteCachedVideo,
  getCachedVideoBlob,
  getImage,
  isReadableImageData,
  getStoredFreshImageThumbnail,
  deleteImage,
  clearImages,
  clearOtherPrivateCaches,
  putCachedVideoBlob,
  storeImage,
  putImage,
} from './lib/db'
import { fetchBackendRuntimeSettings } from './lib/backendSettings'
import { fetchAuthStatus, logoutAuth, type AuthStatus } from './lib/backendAuth'
import { createBackendTask, deleteBackendTask, clearFailedBackendTasks, startFailedBackendCleanup, finishFailedBackendCleanup, fetchBackendTaskPage, updateBackendTaskFlags } from './lib/backendTasks'
import { validateMaskMatchesImage } from './lib/canvasImage'
import { orderInputImagesForMask, validateMaskTarget } from './lib/mask'
import { remapImageMentionsForOrder, replaceImageMentionsForApi, replaceImageMentionsForVideoApi } from './lib/promptImageMentions'
import { formatInputImageCompressionMessage, prepareInputImageDataUrl } from './lib/inputImagePreprocess'
import { normalizeImageSize } from './lib/size'
import { clearAnnouncementLocalState } from './lib/announcement'
import { matchesTaskFilters, type SearchTagMode } from './lib/taskSearch'
import {
  buildTaskListRequestKey,
  canApplyTaskListResult,
  clampTaskPage,
  isSameTaskListRequestKey,
  type TaskListRequestKey,
} from './lib/taskListRequest'
import { fetchMediaWithProgress } from './lib/imageLoadProgress'
import { markVideoLoadDone, setVideoLoadProgress } from './lib/videoLoadState'
import { clearVideoLoadState } from './lib/videoLoadState'
import { clearLoadedImageCache } from './lib/imageLoadCache'
import { clearAnnouncementImageCache } from './lib/announcementImageCache'
import { PRIVATE_OWNER_KEY, privateStateStorage, getPrivateCacheIdentity, getPrivateCacheEpoch, isPrivateCacheEpoch, setPrivateCacheIdentity } from './lib/browserPrivacy'

// ===== Image cache =====
// 内存缓存，id → dataUrl，避免每次从 IndexedDB 读取

const imageCache = new Map<string, string>()
let inputImageImportEpoch = 0
const videoUrlCache = new Map<string, { url: string; blob: Blob; fromDisk: boolean; confirmed: boolean }>()
const thumbnailCache = new Map<string, { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number }>()
const thumbnailSubscribers = new Map<string, Set<(thumbnail: { dataUrl: string; width?: number; height?: number }) => void>>()
const thumbnailBackfillIds = new Set<string>()
const thumbnailBackfillRunningIds = new Set<string>()
const videoLoadPromises = new Map<string, Promise<string | undefined>>()
let taskListEventSource: EventSource | null = null
let taskStreamInitialized = false
let taskRefreshLifecycleInitialized = false
let thumbnailBackfillScheduled = false
let taskRefreshTimer: number | null = null
let authRefreshTimer: number | null = null
// 任务列表请求世代号，避免乱序响应覆盖新结果
let taskListRequestSeq = 0
let taskListInFlightSeq: number | null = null
let taskListController: AbortController | null = null
let reconnectTimer: number | null = null
let refreshAfterFlight = false
let taskListLastAppliedSeq = 0
let taskListLastSuccessAt: number | null = null
let taskListLastRequestKey: TaskListRequestKey | null = null
const MAX_IMAGE_CACHE_ENTRIES = 8
const MAX_THUMBNAIL_CACHE_ENTRIES = 80
const MAX_VIDEO_CACHE_ENTRIES = 3

function getEmptyMaintenanceStatus(): AuthStatus['maintenance'] {
  return {
    active: false,
    operation: null,
    phase: 'idle',
    message: '',
    progressPercent: 0,
    startedAt: null,
    finishedAt: null,
    totalFiles: 0,
    processedFiles: 0,
    totalBytes: 0,
    processedBytes: 0,
    waitingRunningTasks: 0,
    waitingPendingTasks: 0,
    filename: null,
    filePath: null,
    error: null,
  }
}

function stripInputImageDataUrls(inputImages: InputImage[]) {
  return inputImages.map((image) => ({
    id: image.id,
    dataUrl: '',
  }))
}

function stripMaskDraftDataUrl(maskDraft: MaskDraft | null) {
  if (!maskDraft) return null
  return null
}

function sortTasksForDisplay(tasks: TaskRecord[]) {
  return [...tasks].sort((a, b) => b.createdAt - a.createdAt)
}

function mergeLocalTaskFlags(serverTasks: TaskRecord[]) {
  return serverTasks
}

function getAutoLoadedCompletedImageIds(prevTasks: TaskRecord[], nextTasks: TaskRecord[]) {
  const prevById = new Map(prevTasks.map((task) => [task.id, task]))
  const imageIds: string[] = []

  for (const task of nextTasks) {
    const prevTask = prevById.get(task.id)
    if (prevTask?.status !== 'running' || task.status !== 'done') continue
    imageIds.push(...task.outputImages)
  }

  return imageIds
}

export function getCachedImage(id: string): string | undefined {
  const dataUrl = imageCache.get(id)
  if (dataUrl) {
    imageCache.delete(id)
    imageCache.set(id, dataUrl)
  }
  return dataUrl
}

function cacheImage(id: string, dataUrl: string) {
  imageCache.delete(id)
  imageCache.set(id, dataUrl)
  while (imageCache.size > MAX_IMAGE_CACHE_ENTRIES) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey == null) break
    imageCache.delete(oldestKey)
  }
}

export async function ensureImageCached(id: string, restoringDraft = false): Promise<string | undefined> {
  const epoch = getPrivateCacheEpoch()
  if (!getPrivateCacheIdentity()) return undefined
  if (imageCache.has(id)) return imageCache.get(id)
  const rec = await getImage(id).catch(error => {
    if (restoringDraft) throw error
    return undefined
  })
  if (!isPrivateCacheEpoch(epoch)) return undefined
  if (rec && await isReadableImageData(rec.dataUrl) && isPrivateCacheEpoch(epoch)) {
    cacheImage(id, rec.dataUrl)
    return rec.dataUrl
  }
  if (rec && restoringDraft) throw new Error('Unreadable draft image')
  return undefined
}

function revokeCachedVideoUrl(id: string) {
  const entry = videoUrlCache.get(id)
  if (!entry) return
  URL.revokeObjectURL(entry.url)
  videoUrlCache.delete(id)
}

function cacheVideoUrl(id: string, blob: Blob, fromDisk: boolean) {
  const url = URL.createObjectURL(blob)
  revokeCachedVideoUrl(id)
  videoUrlCache.set(id, { url, blob, fromDisk, confirmed: false })
  while (videoUrlCache.size > MAX_VIDEO_CACHE_ENTRIES) {
    const oldestKey = videoUrlCache.keys().next().value
    if (oldestKey == null || oldestKey === id) break
    revokeCachedVideoUrl(oldestKey)
  }
  return url
}

function toPlayableVideoBlob(blob: Blob) {
  if (blob.type.startsWith('video/')) return blob
  return new Blob([blob], { type: 'video/mp4' })
}

async function maybeStoreVideoThumbnail(videoId: string, blob: Blob) {
  const epoch = getPrivateCacheEpoch()
  const thumbnail = await getStoredFreshImageThumbnail(videoId)
  if (thumbnail?.thumbnailDataUrl || !isPrivateCacheEpoch(epoch)) return
  try {
    const generatedThumbnail = await createAndStoreVideoThumbnail(videoId, blob)
    if (!isPrivateCacheEpoch(epoch)) return
    cacheThumbnail(videoId, {
      dataUrl: generatedThumbnail.thumbnailDataUrl,
      width: generatedThumbnail.width,
      height: generatedThumbnail.height,
      thumbnailVersion: generatedThumbnail.thumbnailVersion,
    })
    notifyImageThumbnail(videoId, {
      dataUrl: generatedThumbnail.thumbnailDataUrl,
      width: generatedThumbnail.width,
      height: generatedThumbnail.height,
    })
  } catch {
    /* 视频首帧生成失败时保留占位，不影响播放 */
  }
}

export function getCachedVideoUrl(id: string): string | undefined {
  const entry = videoUrlCache.get(id)
  if (entry) {
    videoUrlCache.delete(id)
    videoUrlCache.set(id, entry)
  }
  return entry?.url
}

export function confirmPlayableVideo(id: string, src: string) {
  const entry = videoUrlCache.get(id)
  if (!entry || src !== entry.url || entry.confirmed) return
  entry.confirmed = true
  if (!entry.fromDisk) void putCachedVideoBlob(id, entry.blob).catch(() => undefined)
  void maybeStoreVideoThumbnail(id, entry.blob)
}

export function rejectBrokenVideo(id: string, src: string) {
  const entry = videoUrlCache.get(id)
  if (!entry || src !== entry.url) return false
  revokeCachedVideoUrl(id)
  if (entry.fromDisk || entry.confirmed) void deleteCachedVideo(id).catch(() => undefined)
  // A broken freshly downloaded file (or unsupported codec) must not retry.
  return entry.fromDisk
}

export async function ensureVideoCached(id: string, expectedBytes?: number | null): Promise<string | undefined> {
  const epoch = getPrivateCacheEpoch()
  if (!getPrivateCacheIdentity()) return undefined
  const cachedObjectUrl = getCachedVideoUrl(id)
  if (cachedObjectUrl) return cachedObjectUrl

  const cachedBlob = await getCachedVideoBlob(id, expectedBytes)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  if (!cachedBlob) return undefined
  return getCachedVideoUrl(id) ?? cacheVideoUrl(id, cachedBlob, true)
}

export function primeImageCache(images: Array<{ id: string; dataUrl: string }>) {
  for (const img of images) {
    cacheImage(img.id, img.dataUrl)
  }
}

function cacheThumbnail(id: string, thumbnail: { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number }) {
  if (thumbnail.thumbnailVersion !== CURRENT_THUMBNAIL_VERSION) return
  thumbnailCache.delete(id)
  thumbnailCache.set(id, thumbnail)
  while (thumbnailCache.size > MAX_THUMBNAIL_CACHE_ENTRIES) {
    const oldestKey = thumbnailCache.keys().next().value
    if (oldestKey == null) break
    thumbnailCache.delete(oldestKey)
  }
}

function getCachedThumbnail(id: string) {
  const thumbnail = thumbnailCache.get(id)
  if (thumbnail?.thumbnailVersion === CURRENT_THUMBNAIL_VERSION) {
    thumbnailCache.delete(id)
    thumbnailCache.set(id, thumbnail)
    return thumbnail
  }
  if (thumbnail) thumbnailCache.delete(id)
  return undefined
}

export async function ensureImageThumbnailCached(id: string): Promise<{ dataUrl: string; width?: number; height?: number } | undefined> {
  const epoch = getPrivateCacheEpoch()
  if (!getPrivateCacheIdentity()) return undefined
  const cached = getCachedThumbnail(id)
  if (cached) return cached

  const rec = await getStoredFreshImageThumbnail(id)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  if (!rec?.thumbnailDataUrl) {
    scheduleThumbnailBackfill(id)
    return undefined
  }

  const thumbnail = {
    dataUrl: rec.thumbnailDataUrl,
    width: rec.width,
    height: rec.height,
    thumbnailVersion: rec.thumbnailVersion,
  }
  cacheThumbnail(id, thumbnail)
  return thumbnail
}

export async function ensureMediaThumbnailCached(id: string): Promise<{ dataUrl: string; width?: number; height?: number } | undefined> {
  const epoch = getPrivateCacheEpoch()
  if (!getPrivateCacheIdentity()) return undefined
  const cached = getCachedThumbnail(id)
  if (cached) return cached

  const rec = await getStoredFreshImageThumbnail(id)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  if (!rec?.thumbnailDataUrl) return undefined

  const thumbnail = {
    dataUrl: rec.thumbnailDataUrl,
    width: rec.width,
    height: rec.height,
    thumbnailVersion: rec.thumbnailVersion,
  }
  cacheThumbnail(id, thumbnail)
  return thumbnail
}

export function subscribeImageThumbnail(id: string, callback: (thumbnail: { dataUrl: string; width?: number; height?: number }) => void) {
  let subscribers = thumbnailSubscribers.get(id)
  if (!subscribers) {
    subscribers = new Set()
    thumbnailSubscribers.set(id, subscribers)
  }
  subscribers.add(callback)
  return () => {
    subscribers?.delete(callback)
    if (subscribers?.size === 0) thumbnailSubscribers.delete(id)
  }
}

export function subscribeMediaThumbnail(id: string, callback: (thumbnail: { dataUrl: string; width?: number; height?: number }) => void) {
  return subscribeImageThumbnail(id, callback)
}

function notifyImageThumbnail(id: string, thumbnail: { dataUrl: string; width?: number; height?: number }) {
  thumbnailSubscribers.get(id)?.forEach((callback) => callback(thumbnail))
}

function scheduleThumbnailBackfill(id: string) {
  if (getCachedThumbnail(id) || thumbnailBackfillRunningIds.has(id)) return
  thumbnailBackfillIds.add(id)
  if (thumbnailBackfillScheduled) return
  thumbnailBackfillScheduled = true

  const run = () => {
    thumbnailBackfillScheduled = false
    void processNextThumbnailBackfill()
  }

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 1500 })
  } else {
    setTimeout(run, 250)
  }
}

async function processNextThumbnailBackfill() {
  const id = thumbnailBackfillIds.values().next().value
  if (!id) return
  thumbnailBackfillIds.delete(id)
  thumbnailBackfillRunningIds.add(id)

  try {
    const dataUrl = await ensureImageCached(id)
    if (!dataUrl) return
    const thumbnail = await createAndStoreImageThumbnail(id, dataUrl)
    cacheThumbnail(id, {
      dataUrl: thumbnail.thumbnailDataUrl,
      width: thumbnail.width,
      height: thumbnail.height,
      thumbnailVersion: thumbnail.thumbnailVersion,
    })
    notifyImageThumbnail(id, {
      dataUrl: thumbnail.thumbnailDataUrl,
      width: thumbnail.width,
      height: thumbnail.height,
    })
  } catch {
    /* 缩略图生成失败时保留占位，不影响主流程 */
  } finally {
    thumbnailBackfillRunningIds.delete(id)
    const nextId = thumbnailBackfillIds.values().next().value
    if (nextId) scheduleThumbnailBackfill(nextId)
  }
}

// ===== Store 类型 =====

interface AppState {
  // 鉴权
  authStatus: AuthStatus | null
  authInitialized: boolean
  setAuthStatus: (status: AuthStatus | null) => void
  setAuthInitialized: (value: boolean) => void

  // 设置
  settings: AppSettings
  setSettings: (s: Partial<AppSettings>) => void
  dismissedCodexCliPrompts: string[]
  dismissCodexCliPrompt: (key: string) => void
  themeMode: ThemeMode
  setThemeMode: (mode: ThemeMode) => void

  // 输入
  prompt: string
  setPrompt: (p: string) => void
  inputImages: InputImage[]
  pendingInputImages: number
  isSubmittingTask: boolean
  addInputImage: (img: InputImage) => void
  removeInputImage: (idx: number) => void
  moveInputImage: (fromIdx: number, toIdx: number) => void
  moveInputImageById: (imageId: string, targetId: string) => void
  clearInputImages: () => void
  setInputImages: (imgs: InputImage[], options?: { equivalentImageIds?: Record<string, string> }) => void
  replaceInputImage: (currentId: string, nextImage: InputImage, options?: { equivalentImageIds?: Record<string, string> }) => void
  maskDraft: MaskDraft | null
  setMaskDraft: (draft: MaskDraft | null) => void
  clearMaskDraft: () => void
  maskEditorImageId: string | null
  setMaskEditorImageId: (id: string | null) => void

  // 参数
  taskMode: 'image' | 'video'
  setTaskMode: (mode: 'image' | 'video') => void
  videoAspectRatio: VideoTaskParams['aspect_ratio']
  setVideoAspectRatio: (ratio: VideoTaskParams['aspect_ratio']) => void
  videoResolution: VideoTaskParams['resolution']
  setVideoResolution: (resolution: VideoTaskParams['resolution']) => void
  videoDuration: VideoTaskParams['duration']
  setVideoDuration: (duration: VideoTaskParams['duration']) => void
  params: TaskParams
  setParams: (p: Partial<TaskParams>) => void

  // 任务列表
  tasks: TaskRecord[]
  setTasks: (t: TaskRecord[]) => void
  visibleTaskIds: string[]
  setVisibleTaskIds: (ids: string[]) => void
  taskPage: number
  setTaskPage: (page: number) => void
  taskPageSize: number
  setTaskPageSize: (pageSize: number) => void
  taskTotal: number
  taskPageDirty: boolean
  setTaskPaginationMeta: (input: { page?: number; pageSize?: number; total?: number }) => void
  isRefreshingTasks: boolean
  setIsRefreshingTasks: (value: boolean) => void

  // 搜索和筛选
  searchQuery: string
  setSearchQuery: (q: string) => void
  searchTags: string[]
  searchTagMode: SearchTagMode
  addSearchTag: (tag: string) => void
  removeSearchTag: (tag: string) => void
  clearSearchTags: () => void
  setSearchTagMode: (mode: SearchTagMode) => void
  filterStatus: 'all' | 'running' | 'done' | 'error'
  setFilterStatus: (status: AppState['filterStatus']) => void
  filterTaskType: 'all' | 'image' | 'video'
  setFilterTaskType: (taskType: AppState['filterTaskType']) => void
  filterFavorite: boolean
  setFilterFavorite: (f: boolean) => void
  filterArchived: boolean
  setFilterArchived: (f: boolean) => void
  showUsageCodeTasksForAdmin: boolean
  setShowUsageCodeTasksForAdmin: (value: boolean) => void
  blurLoadedImages: boolean
  setBlurLoadedImages: (value: boolean) => void
  taskImageBlurOverrides: Record<string, boolean>
  toggleTaskImageBlur: (taskId: string) => void
  loadedTaskImageIds: string[]
  markTaskImageLoaded: (imageId: string) => void

  // 多选
  selectedTaskIds: string[]
  setSelectedTaskIds: (ids: string[] | ((prev: string[]) => string[])) => void
  toggleTaskSelection: (id: string, force?: boolean) => void
  clearSelection: () => void

  // UI
  detailTaskId: string | null
  setDetailTaskId: (id: string | null) => void
  lightboxImageId: string | null
  lightboxImageList: string[]
  lightboxStartEditor: boolean
  setLightboxImageId: (id: string | null, list?: string[]) => void
  setLightboxStartEditor: (v: boolean) => void
  showSettings: boolean
  setShowSettings: (v: boolean) => void

  // Toast
  toast: { message: string; type: 'info' | 'success' | 'error' } | null
  showToast: (message: string, type?: 'info' | 'success' | 'error') => void

  // Confirm dialog
  confirmDialog: {
    title: string
    message: string
    confirmText?: string
    messageAlign?: 'left' | 'center'
    warning?: string
    tone?: 'danger' | 'warning'
    action: () => void
    cancelAction?: () => void
  } | null
  setConfirmDialog: (d: AppState['confirmDialog']) => void
}

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Auth
      authStatus: null,
      authInitialized: false,
      setAuthStatus: (authStatus) => set({ authStatus }),
      setAuthInitialized: (authInitialized) => set({ authInitialized }),

      // Settings
      settings: { ...DEFAULT_SETTINGS },
      setSettings: (s) => set((st) => ({
        settings: {
          ...st.settings,
          ...s,
          apiMode:
            s.apiMode && PROVIDER_MODES.includes(s.apiMode)
              ? s.apiMode
              : st.settings.apiMode ?? DEFAULT_SETTINGS.apiMode,
          codexCli: s.codexCli ?? st.settings.codexCli ?? DEFAULT_SETTINGS.codexCli,
          imageExtensions: 'imageExtensions' in s ? s.imageExtensions : st.settings.imageExtensions,
          grokApiCompat: s.grokApiCompat ?? st.settings.grokApiCompat ?? DEFAULT_SETTINGS.grokApiCompat,
          responseFormatB64Json:
            s.responseFormatB64Json ?? st.settings.responseFormatB64Json ?? DEFAULT_SETTINGS.responseFormatB64Json,
          videoMaxResolution:
            s.videoMaxResolution ?? st.settings.videoMaxResolution ?? DEFAULT_SETTINGS.videoMaxResolution,
          videoResolutionOptions:
            s.videoResolutionOptions ?? st.settings.videoResolutionOptions ?? DEFAULT_SETTINGS.videoResolutionOptions,
          videoMaxDuration:
            s.videoMaxDuration ?? st.settings.videoMaxDuration ?? DEFAULT_SETTINGS.videoMaxDuration,
          videoDurationOptions:
            s.videoDurationOptions ?? st.settings.videoDurationOptions ?? DEFAULT_SETTINGS.videoDurationOptions,
          clearInputAfterSubmit:
            s.clearInputAfterSubmit ?? st.settings.clearInputAfterSubmit ?? DEFAULT_SETTINGS.clearInputAfterSubmit,
          persistInputOnRestart:
            s.persistInputOnRestart ?? st.settings.persistInputOnRestart ?? DEFAULT_SETTINGS.persistInputOnRestart,
          reuseTaskApiProfileTemporarily:
            s.reuseTaskApiProfileTemporarily ?? st.settings.reuseTaskApiProfileTemporarily ?? DEFAULT_SETTINGS.reuseTaskApiProfileTemporarily,
          alwaysShowRetryButton:
            s.alwaysShowRetryButton ?? st.settings.alwaysShowRetryButton ?? DEFAULT_SETTINGS.alwaysShowRetryButton,
          showUsageCodeAliasOnTaskCard:
            s.showUsageCodeAliasOnTaskCard ?? st.settings.showUsageCodeAliasOnTaskCard ?? DEFAULT_SETTINGS.showUsageCodeAliasOnTaskCard,
          apiKeyMasked:
            s.apiKeyMasked === undefined
              ? st.settings.apiKeyMasked ?? DEFAULT_SETTINGS.apiKeyMasked
              : s.apiKeyMasked,
          apiKeyConfigured:
            s.apiKeyConfigured === undefined
              ? st.settings.apiKeyConfigured ?? DEFAULT_SETTINGS.apiKeyConfigured
              : s.apiKeyConfigured,
          providerProfileId:
            s.providerProfileId === undefined
              ? st.settings.providerProfileId ?? DEFAULT_SETTINGS.providerProfileId
              : s.providerProfileId,
          updatedAt: Date.now(),
        },
      })),
      dismissedCodexCliPrompts: [],
      dismissCodexCliPrompt: (key) => set((st) => ({
        dismissedCodexCliPrompts: st.dismissedCodexCliPrompts.includes(key)
          ? st.dismissedCodexCliPrompts
          : [...st.dismissedCodexCliPrompts, key],
      })),
      themeMode: 'system',
      setThemeMode: (themeMode) => set({ themeMode }),

      // Input
      prompt: '',
      setPrompt: (prompt) => set({ prompt }),
      inputImages: [],
      pendingInputImages: 0,
      isSubmittingTask: false,
      addInputImage: (img) =>
        set((s) => {
          if (s.isSubmittingTask) return s
          if (s.inputImages.some((i) => i.id === img.id || (img.dataUrl && i.dataUrl === img.dataUrl))) return s
          return { inputImages: [...s.inputImages, img] }
        }),
      removeInputImage: (idx) =>
        set((s) => {
          if (s.isSubmittingTask) return s
          const removed = s.inputImages[idx]
          const nextImages = s.inputImages.filter((_, i) => i !== idx)
          const shouldClearMask = removed?.id === s.maskDraft?.targetImageId
          return {
            inputImages: nextImages,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, nextImages),
            ...(shouldClearMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      moveInputImage: (fromIdx, toIdx) =>
        set((s) => {
          if (
            s.isSubmittingTask ||
            fromIdx === toIdx ||
            fromIdx < 0 ||
            toIdx < 0 ||
            fromIdx >= s.inputImages.length ||
            toIdx >= s.inputImages.length
          ) {
            return s
          }
          if (
            s.maskDraft &&
            s.inputImages[0]?.id === s.maskDraft.targetImageId &&
            fromIdx !== 0 &&
            toIdx === 0
          ) {
            return s
          }

          const nextImages = [...s.inputImages]
          const [moved] = nextImages.splice(fromIdx, 1)
          if (!moved) return s
          nextImages.splice(toIdx, 0, moved)
          return {
            inputImages: nextImages,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, nextImages),
          }
        }),
      // Resolve IDs at commit time: uploading/restoring can change array indices
      // between touchstart and touchend (or before React commits a render).
      moveInputImageById: (imageId, targetId) => {
        const state = get()
        if (state.maskDraft?.targetImageId === imageId) return
        state.moveInputImage(
          state.inputImages.findIndex((image) => image.id === imageId),
          state.inputImages.findIndex((image) => image.id === targetId),
        )
      },
      clearInputImages: () =>
        set((s) => {
          if (s.isSubmittingTask) return s
          inputImageImportEpoch++
          for (const img of s.inputImages) imageCache.delete(img.id)
          return {
            inputImages: [],
            pendingInputImages: 0,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, []),
            maskDraft: null,
            maskEditorImageId: null,
          }
        }),
      setInputImages: (imgs, options) =>
        set((s) => {
          if (s.isSubmittingTask) return s
          inputImageImportEpoch++
          const shouldClearMask =
            Boolean(s.maskDraft) && !imgs.some((img) => img.id === s.maskDraft?.targetImageId)
          return {
            inputImages: imgs,
            pendingInputImages: 0,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, imgs, options?.equivalentImageIds),
            ...(shouldClearMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      replaceInputImage: (currentId, nextImage, options) =>
        set((s) => {
          if (s.isSubmittingTask) return s
          const shouldClearMask = s.maskDraft?.targetImageId === currentId
          const nextImages = s.inputImages.map((img) => (img.id === currentId ? nextImage : img))
          return {
            inputImages: nextImages,
            prompt: remapImageMentionsForOrder(
              s.prompt,
              s.inputImages,
              nextImages,
              options?.equivalentImageIds ?? { [currentId]: nextImage.id },
            ),
            ...(shouldClearMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      maskDraft: null,
      setMaskDraft: (maskDraft) =>
        set((s) => {
          if (s.isSubmittingTask) return s
          if (!maskDraft) return { maskDraft: null }
          const target = validateMaskTarget(s.inputImages, maskDraft.targetImageId)
          if (s.inputImages[0]?.id === target.id) {
            return { maskDraft }
          }
          const nextImages = orderInputImagesForMask(s.inputImages, maskDraft.targetImageId)
          return {
            inputImages: nextImages,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, nextImages),
            maskDraft,
          }
        }),
      clearMaskDraft: () => set({ maskDraft: null }),
      maskEditorImageId: null,
      setMaskEditorImageId: (maskEditorImageId) => set({ maskEditorImageId }),

      // Params
      taskMode: 'image',
      setTaskMode: (taskMode) => set((s) => ({
        taskMode,
        ...(taskMode === 'video' ? { maskDraft: null, maskEditorImageId: null } : {}),
      })),
      videoAspectRatio: DEFAULT_VIDEO_PARAMS.aspect_ratio,
      setVideoAspectRatio: (videoAspectRatio) => set({ videoAspectRatio }),
      videoResolution: DEFAULT_VIDEO_PARAMS.resolution,
      setVideoResolution: (videoResolution) => set({ videoResolution }),
      videoDuration: DEFAULT_VIDEO_PARAMS.duration,
      setVideoDuration: (videoDuration) => set({ videoDuration }),
      params: { ...DEFAULT_PARAMS },
      setParams: (p) => set((s) => ({ params: { ...s.params, ...p } })),

      // Tasks
      tasks: [],
      setTasks: (tasks) => set((state) => {
        const autoLoadedImageIds = getAutoLoadedCompletedImageIds(state.tasks, tasks)
        if (!autoLoadedImageIds.length) return { tasks }

        const loadedTaskImageIds = [...state.loadedTaskImageIds]
        for (const imageId of autoLoadedImageIds) {
          if (!loadedTaskImageIds.includes(imageId)) loadedTaskImageIds.push(imageId)
        }

        return { tasks, loadedTaskImageIds }
      }),
      visibleTaskIds: [],
      setVisibleTaskIds: (visibleTaskIds) => set({ visibleTaskIds }),
      taskPage: 1,
      setTaskPage: (taskPage) => set({ taskPage: Math.max(1, Math.floor(taskPage) || 1) }),
      taskPageSize: 50,
      setTaskPageSize: (pageSize) =>
        set((state) => {
          const nextPageSize = Math.max(1, Math.floor(pageSize) || 50)
          if (nextPageSize === state.taskPageSize) return state
          const firstItemIndex = Math.max(0, (state.taskPage - 1) * state.taskPageSize)
          return {
            taskPageSize: nextPageSize,
            taskPage: Math.floor(firstItemIndex / nextPageSize) + 1,
          }
        }),
      taskTotal: 0,
      taskPageDirty: false,
      setTaskPaginationMeta: ({ page, pageSize, total }) => set((state) => ({
        taskPage: page == null ? state.taskPage : Math.max(1, Math.floor(page) || 1),
        taskPageSize: pageSize == null ? state.taskPageSize : Math.max(1, Math.floor(pageSize) || 50),
        taskTotal: total == null ? state.taskTotal : Math.max(0, Math.floor(total) || 0),
      })),
      isRefreshingTasks: false,
      setIsRefreshingTasks: (isRefreshingTasks) => set({ isRefreshingTasks }),

      // Search & Filter
      searchQuery: '',
      setSearchQuery: (searchQuery) => set({ searchQuery }),
      searchTags: [],
      searchTagMode: 'include',
      addSearchTag: (tag) =>
        set((state) => {
          const nextTag = tag.trim()
          if (!nextTag || state.searchTags.some((item) => item.toLowerCase() === nextTag.toLowerCase())) {
            return {}
          }
          return { searchTags: [...state.searchTags, nextTag] }
        }),
      removeSearchTag: (tag) =>
        set((state) => ({ searchTags: state.searchTags.filter((item) => item !== tag) })),
      clearSearchTags: () => set({ searchTags: [] }),
      setSearchTagMode: (searchTagMode) =>
        set((state) => {
          if (state.searchTagMode === searchTagMode) return state
          return {
            searchTagMode,
            searchTags: state.searchTags,
          }
        }),
      filterStatus: 'all',
      setFilterStatus: (filterStatus) => set({ filterStatus }),
      filterTaskType: 'all',
      setFilterTaskType: (filterTaskType) => set({ filterTaskType }),
      filterFavorite: false,
      setFilterFavorite: (filterFavorite) => set({ filterFavorite }),
      filterArchived: false,
      setFilterArchived: (filterArchived) => set({ filterArchived }),
      showUsageCodeTasksForAdmin: false,
      setShowUsageCodeTasksForAdmin: (showUsageCodeTasksForAdmin) => set({ showUsageCodeTasksForAdmin }),
      blurLoadedImages: false,
      setBlurLoadedImages: (blurLoadedImages) => set({ blurLoadedImages, taskImageBlurOverrides: {} }),
      taskImageBlurOverrides: {},
      toggleTaskImageBlur: (taskId) => set((s) => ({
        taskImageBlurOverrides: {
          ...s.taskImageBlurOverrides,
          [taskId]: !(s.taskImageBlurOverrides[taskId] ?? s.blurLoadedImages),
        },
      })),
      loadedTaskImageIds: [],
      markTaskImageLoaded: (imageId) =>
        set((s) => (
          s.loadedTaskImageIds.includes(imageId)
            ? s
            : { loadedTaskImageIds: [...s.loadedTaskImageIds, imageId] }
        )),

      // Selection
      selectedTaskIds: [],
      setSelectedTaskIds: (updater) => set((s) => ({
        selectedTaskIds: typeof updater === 'function' ? updater(s.selectedTaskIds) : updater
      })),
      toggleTaskSelection: (id, force) => set((s) => {
        const isSelected = s.selectedTaskIds.includes(id)
        const shouldSelect = force !== undefined ? force : !isSelected
        if (shouldSelect === isSelected) return s
        return {
          selectedTaskIds: shouldSelect
            ? [...s.selectedTaskIds, id]
            : s.selectedTaskIds.filter((x) => x !== id)
        }
      }),
      clearSelection: () => set({ selectedTaskIds: [] }),

      // UI
      detailTaskId: null,
      setDetailTaskId: (detailTaskId) => set({ detailTaskId }),
      lightboxImageId: null,
      lightboxImageList: [],
      lightboxStartEditor: false,
      setLightboxImageId: (lightboxImageId, list) =>
        set({ lightboxImageId, lightboxImageList: list ?? (lightboxImageId ? [lightboxImageId] : []) }),
      setLightboxStartEditor: (lightboxStartEditor) => set({ lightboxStartEditor }),
      showSettings: false,
      setShowSettings: (showSettings) => set({ showSettings }),

      // Toast
      toast: null,
      showToast: (message, type = 'info') => {
        set({ toast: { message, type } })
        setTimeout(() => {
          set((s) => (s.toast?.message === message ? { toast: null } : s))
        }, 3000)
      },

      // Confirm
      confirmDialog: null,
      setConfirmDialog: (confirmDialog) => set({ confirmDialog }),
    }),
    {
      name: 'gpt-image-playground',
      storage: createJSONStorage(() => privateStateStorage),
      partialize: (state) => ({
        settings: state.settings,
        taskMode: state.taskMode,
        videoAspectRatio: state.videoAspectRatio,
        videoResolution: state.videoResolution,
        videoDuration: state.videoDuration,
        params: state.params,
        tasks: [],
        ...(state.settings.persistInputOnRestart
          ? {
              prompt: state.prompt,
              inputImages: stripInputImageDataUrls(state.inputImages),
              maskDraft: stripMaskDraftDataUrl(state.maskDraft),
            }
          : {}),
        dismissedCodexCliPrompts: state.dismissedCodexCliPrompts,
        themeMode: state.themeMode,
        showUsageCodeTasksForAdmin: state.showUsageCodeTasksForAdmin,
        blurLoadedImages: state.blurLoadedImages,
        taskImageBlurOverrides: state.taskImageBlurOverrides,
        loadedTaskImageIds: state.loadedTaskImageIds,
      }),
    },
  ),
)

// ===== Actions =====

let uid = 0

function genId(): string {
  return Date.now().toString(36) + (++uid).toString(36) + Math.random().toString(36).slice(2, 6)
}

export function getCodexCliPromptKey(settings: AppSettings): string {
  return JSON.stringify([settings.providerProfileId, settings.baseUrl, settings.model])
}

let privacyTransition = Promise.resolve()
let privacyInitialized = false
let authRequest = 0
let appliedAuthRequest = 0

async function applyAuthStatus(status: AuthStatus, request = ++authRequest) {
  // Serialize StrictMode initialization and auth refreshes before restoring drafts.
  privacyTransition = privacyTransition.catch(() => undefined).then(async () => {
    if (request < appliedAuthRequest) return
    appliedAuthRequest = request
    const next = status.authenticated ? status.cacheIdentity ?? null : null
    const previous = localStorage.getItem(PRIVATE_OWNER_KEY)
    const changed = !privacyInitialized || previous !== next || getPrivateCacheIdentity() !== next
    const preserveDraft = next !== null && previous === next && getPrivateCacheIdentity() === null
    if (changed) {
      setPrivateCacheIdentity(next)
      inputImageImportEpoch++
      taskListRequestSeq++
      taskListInFlightSeq = null
      taskListLastRequestKey = null
      closeTaskListEventSource()
      taskStreamInitialized = false
      imageCache.clear()
      thumbnailCache.clear()
      thumbnailSubscribers.clear()
      thumbnailBackfillIds.clear()
      thumbnailBackfillRunningIds.clear()
      videoLoadPromises.clear()
      for (const id of Array.from(videoUrlCache.keys())) revokeCachedVideoUrl(id)
      clearLoadedImageCache()
      clearVideoLoadState()
      clearAnnouncementImageCache()
      if (!preserveDraft) clearAnnouncementLocalState()
      useStore.setState((state) => ({
        tasks: [], selectedTaskIds: [], detailTaskId: null, lightboxImageId: null,
        lightboxImageList: [], lightboxStartEditor: false, showSettings: false,
        maskEditorImageId: null, pendingInputImages: 0, loadedTaskImageIds: [],
        taskPage: 1, taskTotal: 0, isRefreshingTasks: false,
        confirmDialog: null, taskImageBlurOverrides: {}, settings: { ...state.settings, apiKey: '', proxyUrl: '',
          ...(!preserveDraft ? { providerProfileId: null } : {}) },
        ...(!preserveDraft ? { prompt: '', inputImages: [], maskDraft: null } : {}),
      }))
      if (next) localStorage.setItem(PRIVATE_OWNER_KEY, next)
      else localStorage.removeItem(PRIVATE_OWNER_KEY)
      await clearOtherPrivateCaches(next)
      privacyInitialized = true
    }
    useStore.getState().setAuthStatus(status)
  })
  return privacyTransition
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== PRIVATE_OWNER_KEY || event.newValue === getPrivateCacheIdentity()) return
    // The cookie changed in another tab. Hide private UI immediately, then verify it.
    useStore.getState().setAuthStatus(null)
    void initStore()
  })
}

export function showCodexCliPrompt(force = false, reason = t("接口返回的提示词已被改写")) {
  const state = useStore.getState()
  const settings = state.settings
  const promptKey = getCodexCliPromptKey(settings)
  if (!force && (settings.codexCli || state.dismissedCodexCliPrompts.includes(promptKey))) return

  state.setConfirmDialog({
    title: t("检测到 Codex CLI API"),
    message: t("{0}，当前 API 来源很可能是 Codex CLI。\n\n是否开启 Codex CLI 兼容模式？开启后会禁用在此处无效的质量参数，并在 Images API 多图生成时使用并发请求，解决该 API 数量参数无效的问题。同时，提示词文本开头会加入简短的不改写要求，避免模型重写提示词，偏离原意。", reason),
    confirmText: t("开启"),
    action: () => {
      const state = useStore.getState()
      state.dismissCodexCliPrompt(promptKey)
      state.setSettings({ codexCli: true })
    },
    cancelAction: () => useStore.getState().dismissCodexCliPrompt(promptKey),
  })
}

export async function restorePersistedInputDrafts() {
  const epoch = getPrivateCacheEpoch()
  const pendingImages = useStore.getState().inputImages.filter((image) => !image.dataUrl)
  // Never write a captured array back after awaiting storage. The user may
  // already have reordered, removed, replaced, or added images in the meantime.
  await Promise.all(pendingImages.map(async (pendingImage) => {
    let dataUrl: string | undefined
    try {
      dataUrl = await ensureImageCached(pendingImage.id, true)
    } catch {
      if (!isPrivateCacheEpoch(epoch) || !useStore.getState().inputImages.includes(pendingImage)) return
      try { dataUrl = await ensureImageCached(pendingImage.id, true) } catch {
        if (isPrivateCacheEpoch(epoch)) useStore.getState().showToast(t('参考图草稿暂时无法读取，已保留。请稍后刷新或重新选择图片。'), 'info')
        return
      }
    }
    if (!isPrivateCacheEpoch(epoch)) return
    useStore.setState((state) => {
      if (!state.inputImages.includes(pendingImage)) return state
      const nextImages = state.inputImages.flatMap((image) => {
        if (image !== pendingImage) return [image]
        return dataUrl ? [{ ...image, dataUrl }] : []
      })
      const removedMask = !dataUrl && state.maskDraft?.targetImageId === pendingImage.id
      return {
        inputImages: nextImages,
        prompt: remapImageMentionsForOrder(state.prompt, state.inputImages, nextImages),
        ...(removedMask ? { maskDraft: null, maskEditorImageId: null } : {}),
      }
    })
  }))

  if (isPrivateCacheEpoch(epoch) && !useStore.getState().inputImages.some(image => !image.dataUrl)
    && useStore.getState().maskDraft && !useStore.getState().maskDraft?.maskDataUrl) {
    useStore.getState().clearMaskDraft()
  }
}

/** 初始化：从 IndexedDB 加载任务和图片缓存，清理孤立图片 */
export async function initStore() {
  const request = ++authRequest
  let authStatus: AuthStatus | null = null
  try {
    authStatus = await fetchAuthStatus()
    await applyAuthStatus(authStatus, request)
    if (request < appliedAuthRequest) return
  } catch (err) {
    if (request < appliedAuthRequest) return
    authStatus = null
    useStore.getState().setAuthStatus({
      authenticated: false,
      role: null,
      distributionEnabled: false,
      adminConfigured: false,
      maintenance: getEmptyMaintenanceStatus(),
      user: null,
      usageCodes: [],
    })
    useStore.getState().showToast(
      t("读取登录状态失败：{0}", err instanceof Error ? err.message : String(err)),
      'error',
    )
    // A network error does not establish that the saved session expired.
    // Keep its caches hidden until the server can verify the login again.
    return
  } finally {
    useStore.getState().setAuthInitialized(true)
  }

  if (!authStatus?.authenticated) {
    return
  }

  const epoch = getPrivateCacheEpoch()
  try {
    const runtimeSettings = await fetchBackendRuntimeSettings()
    if (!isPrivateCacheEpoch(epoch)) return
    if (runtimeSettings) {
      const currentSettings = useStore.getState().settings
      useStore.getState().setSettings({
        baseUrl: runtimeSettings.baseUrl,
        apiKey: runtimeSettings.apiKey,
        apiKeyMasked: runtimeSettings.apiKeyMasked ?? null,
        apiKeyConfigured: runtimeSettings.apiKeyConfigured,
        providerProfileId: currentSettings.providerProfileId ?? runtimeSettings.id ?? null,
        model: runtimeSettings.model,
        apiMode: runtimeSettings.apiMode,
        timeout: runtimeSettings.timeoutSeconds,
        codexCli: runtimeSettings.codexCli,
        referenceImageMode: runtimeSettings.referenceImageMode,
        xaiImage2kEnabled: runtimeSettings.xaiImage2kEnabled,
        imageExtensions: runtimeSettings.imageExtensions,
        grokApiCompat: runtimeSettings.grokApiCompat,
        responseFormatB64Json: runtimeSettings.responseFormatB64Json,
        clearInputAfterSubmit: runtimeSettings.clearInputAfterSubmit,
        persistInputOnRestart: runtimeSettings.persistInputOnRestart,
        reuseTaskApiProfileTemporarily: runtimeSettings.reuseTaskApiProfileTemporarily,
        alwaysShowRetryButton: runtimeSettings.alwaysShowRetryButton,
        showUsageCodeAliasOnTaskCard: runtimeSettings.showUsageCodeAliasOnTaskCard,
      })
    }
  } catch (err) {
    useStore.getState().showToast(
      t("读取后端运行设置失败：{0}", err instanceof Error ? err.message : String(err)),
      'error',
    )
  }

  try {
    await refreshTasksFromServer({ silent: true })
  } catch (err) {
    useStore.getState().showToast(
      t("读取后端任务失败：{0}", err instanceof Error ? err.message : String(err)),
      'error',
    )
  }

  if (!isPrivateCacheEpoch(epoch)) return
  await restorePersistedInputDrafts()
  if (isPrivateCacheEpoch(epoch)) setupTaskStreams()
}

export async function refreshAuthStatus(options: { silent?: boolean } = {}) {
  const request = ++authRequest
  const previous = useStore.getState().authStatus
  try {
    const status = await fetchAuthStatus()
    await applyAuthStatus(status, request)
    if (request < appliedAuthRequest) return
    if (status.authenticated && (!previous?.authenticated || status.cacheIdentity !== previous.cacheIdentity)) await initStore()
    if (!status.authenticated) {
      closeTaskListEventSource()
      taskStreamInitialized = false
      useStore.getState().setTasks([])
    }
  } catch (err) {
    if (!options.silent) {
      useStore.getState().showToast(
        t("刷新登录状态失败：{0}", err instanceof Error ? err.message : String(err)),
        'error',
      )
    }
  }
}

export async function logout() {
  try { await logoutAuth() } catch (error) {
    useStore.getState().showToast(error instanceof Error ? error.message : String(error), 'error')
    return
  }
  closeTaskListEventSource()
  taskStreamInitialized = false
  useStore.getState().setTasks([])
  useStore.getState().setDetailTaskId(null)
  const request = ++authRequest
  try {
    const status = await fetchAuthStatus()
    await applyAuthStatus(status, request)
  } catch {
    if (request < appliedAuthRequest) return
    useStore.getState().setAuthStatus({
      authenticated: false,
      role: null,
      distributionEnabled: false,
      adminConfigured: true,
      maintenance: getEmptyMaintenanceStatus(),
      user: null,
      usageCodes: [],
    })
    await applyAuthStatus(useStore.getState().authStatus!)
  }
}

/** 提交新任务 */
export async function submitTask(options: { allowFullMask?: boolean; usageCodeId?: string | null } = {}) {
  const state = useStore.getState()
  if (state.isSubmittingTask) return
  if (!state.authStatus?.authenticated || state.authStatus.submissionsPaused) return
  if (state.pendingInputImages > 0 || state.inputImages.some((image) => !image.dataUrl)) {
    state.showToast(t("参考图仍在读取或处理，请等待完成后再提交"), 'info')
    return
  }
  useStore.setState({ isSubmittingTask: true })
  try {
    await submitTaskSnapshot(options)
  } finally {
    useStore.setState({ isSubmittingTask: false })
  }
}

async function submitTaskSnapshot(options: { allowFullMask?: boolean; usageCodeId?: string | null }) {
  const epoch = getPrivateCacheEpoch()
  const { settings, prompt, inputImages, maskDraft, params, taskMode, videoAspectRatio, videoResolution, videoDuration, showToast, setConfirmDialog } =
    useStore.getState()

  if (!settings.providerProfileId) {
    showToast(taskMode === 'video' ? t("请先在设置中完成视频 API 配置") : t("请先在设置中完成图片 API 配置"), 'error')
    useStore.getState().setShowSettings(true)
    return
  }

  if (!prompt.trim()) {
    showToast(t("请输入提示词"), 'error')
    return
  }

  if (taskMode === 'image' && (settings.apiMode === 'venice_images' || settings.apiMode === 'wavespeed' || settings.apiMode === 'kie') && inputImages.length > 3) {
    const providerLabel = settings.apiMode === 'wavespeed' ? 'WaveSpeed' : settings.apiMode === 'kie' ? 'Kie' : 'Venice'
    showToast(t("当前 {0} 最多支持 3 张参考图", providerLabel), 'error')
    return
  }

  let orderedInputImages = inputImages
  let maskImageId: string | null = null
  let maskTargetImageId: string | null = null

  if (taskMode === 'image' && maskDraft) {
    try {
      orderedInputImages = orderInputImagesForMask(inputImages, maskDraft.targetImageId)
      const coverage = maskDraft.kind === 'markup' ? 'partial' : await validateMaskMatchesImage(maskDraft.maskDataUrl, orderedInputImages[0].dataUrl)
      if (coverage === 'full' && !options.allowFullMask) {
        setConfirmDialog({
          title: t("确认编辑整张图片？"),
          message: t("当前遮罩覆盖了整张图片，提交后可能会重绘全部内容。是否继续？"),
          confirmText: t("继续提交"),
          tone: 'warning',
          action: () => {
            void submitTask({ allowFullMask: true, usageCodeId: options.usageCodeId })
          },
        })
        return
      }
      maskImageId = await storeImage(maskDraft.maskDataUrl, 'mask')
      cacheImage(maskImageId, maskDraft.maskDataUrl)
      maskTargetImageId = maskDraft.targetImageId
    } catch (err) {
      if (!inputImages.some((img) => img.id === maskDraft.targetImageId)) {
        useStore.getState().clearMaskDraft()
      }
      showToast(err instanceof Error ? err.message : String(err), 'error')
      return
    }
  }

  // 持久化输入图片到 IndexedDB（此前只在内存缓存中）
  for (const img of orderedInputImages) {
    await storeImage(img.dataUrl)
  }

  const normalizedParams = {
    ...compatibleImageDraft(params, resolveImageCapabilities(settings), inputImages.length > 0, settings),
    annotation_mode: taskMode === 'image' && maskDraft?.kind === 'markup' ? 'markup' as const : undefined,
    size_tier: settings.apiMode === 'gemini' ? params.size_tier : undefined,
    size: settings.apiMode === 'ark_images' || settings.apiMode === 'muse_images' ? (params.size.trim() || 'auto') : (normalizeImageSize(params.size) || DEFAULT_PARAMS.size),
    ...(settings.codexCli ? { quality: DEFAULT_PARAMS.quality } : {}),
  }
  if (normalizedParams.size !== params.size || normalizedParams.quality !== params.quality) {
    useStore.getState().setParams({ size: normalizedParams.size, quality: normalizedParams.quality })
  }

  if (taskMode === 'image') {
    const error = imageExtensionError(normalizedParams, settings, inputImages.length, Boolean(maskDraft))
    if (error) { showToast(t(error), 'error'); return }
  }

  try {
    const inputDataUrls: string[] = []
    for (const img of orderedInputImages) {
      const prepared = maskDraft && img.id === maskDraft.targetImageId ? { dataUrl: img.dataUrl } : await prepareInputImageDataUrl(img.dataUrl)
      inputDataUrls.push(prepared.dataUrl)
    }
    const requestPrompt = isMuseApi(settings.apiMode) ? replaceImageMentionsForMuse(prompt.trim())
      : taskMode === 'video' ? replaceImageMentionsForVideoApi(prompt.trim(), orderedInputImages.length)
      : replaceImageMentionsForApi(prompt.trim(), orderedInputImages.length)
    if (isMuseApi(settings.apiMode)) {
      const error = musePromptError(requestPrompt, orderedInputImages.length, taskMode === 'video')
      if (error) { showToast(t(error), 'error'); return }
    }
    if (!isPrivateCacheEpoch(epoch) || useStore.getState().authStatus?.submissionsPaused) return
    const result = await createBackendTask({
      prompt: requestPrompt,
      params: normalizedParams,
      taskType: taskMode,
      videoParams: taskMode === 'video'
        ? {
            aspect_ratio: orderedInputImages.length > 0 && settings.apiMode !== 'muse_videos' ? 'auto' : videoAspectRatio,
            resolution: videoResolution,
            duration: videoDuration,
          }
        : undefined,
      inputImageDataUrls: inputDataUrls,
      maskDataUrl: taskMode === 'image' ? maskDraft?.maskDataUrl : undefined,
      providerProfileId: settings.providerProfileId,
      usageCodeId: options.usageCodeId,
    })
    const task = result.task
    if (!isPrivateCacheEpoch(epoch)) return
    await cacheSubmittedTaskImages(task, orderedInputImages.map((image, index) => ({ ...image, dataUrl: inputDataUrls[index] })), taskMode === 'image' ? maskDraft?.maskDataUrl : undefined)
    if (!isPrivateCacheEpoch(epoch)) return
    if (result.auth) scheduleAuthRefresh(0)

    if (useStore.getState().taskPage === 1) scheduleTaskRefresh(0)
    else useStore.setState({ taskPageDirty: true })
    useStore.getState().showToast(t("任务已提交到后端队列"), 'success')
    if (settings.clearInputAfterSubmit) {
      useStore.setState({ isSubmittingTask: false })
      useStore.getState().setPrompt('')
      useStore.getState().clearInputImages()
    } else {
      useStore.getState().clearMaskDraft()
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error')
  }
}

export function updateTaskInStore(taskId: string, patch: Partial<TaskRecord>) {
  const { tasks, setTasks, showToast } = useStore.getState()
  const normalizedPatch = {
    ...patch,
    ...(patch.isFavorite === true ? { isArchived: false } : {}),
    ...(patch.isArchived === true ? { isFavorite: false } : {}),
  }
  const updated = tasks.map((t) =>
    t.id === taskId ? { ...t, ...normalizedPatch, updatedAt: Date.now() } : t,
  )
  setTasks(sortTasksForDisplay(updated))

  if ('isFavorite' in normalizedPatch || 'isArchived' in normalizedPatch) {
    void updateBackendTaskFlags(taskId, {
      ...('isFavorite' in normalizedPatch ? { isFavorite: normalizedPatch.isFavorite } : {}),
      ...('isArchived' in normalizedPatch ? { isArchived: normalizedPatch.isArchived } : {}),
    }).catch((err) => {
      showToast(t("同步任务状态失败：{0}", err instanceof Error ? err.message : String(err)), 'error')
      void refreshTasksFromServer({ silent: true })
    })
  }
}

/** 复用配置 */
export async function reuseConfig(task: TaskRecord) {
  if (useStore.getState().isSubmittingTask) return
  // A new reuse replaces the draft. Cancel older imports/reuse requests, but
  // keep the current draft intact until every reference and mask is ready.
  inputImageImportEpoch++
  useStore.setState({ pendingInputImages: 0 })
  try {
    await trackInputImageOperation(async (epoch) => {
      const imgs: InputImage[] = []
      const inputIds: Record<string, string> = {}
      for (const imgId of task.inputImageIds) {
        const dataUrl = await loadTaskImageDataUrl(task, imgId)
        if (!dataUrl) throw new Error(t("参考图不存在，无法复用配置"))
        // Task IDs belong to the server; draft IDs identify image content.
        // Preserve the bytes, especially for a reference paired with a mask.
        const contentId = await storeImage(dataUrl)
        // Keep explicit repeated references in older tasks in their original
        // positions; do not change the meaning of numbered prompt references.
        const id = imgs.some((image) => image.id === contentId) ? imgId : contentId
        cacheImage(id, dataUrl)
        inputIds[imgId] = id
        imgs.push({ id, dataUrl })
        if (epoch !== inputImageImportEpoch) return
      }
      const maskTargetId = task.maskTargetImageId ?? (task.maskImageId ? task.inputImageIds[0] : null)
      let maskDraft: MaskDraft | null = null
      if (maskTargetId && task.maskImageId && inputIds[maskTargetId]) {
        const maskDataUrl = await loadTaskImageDataUrl(task, task.maskImageId)
        if (!maskDataUrl) throw new Error(t("遮罩不存在，无法复用配置"))
        maskDraft = {
          ...(task.params && 'annotation_mode' in task.params && task.params.annotation_mode === 'markup' ? { kind: 'markup' as const } : {}),
          targetImageId: inputIds[maskTargetId], maskDataUrl, updatedAt: Date.now(),
        }
      }
      if (epoch !== inputImageImportEpoch) return
      const state = useStore.getState()
      state.setInputImages(imgs)
      state.clearMaskDraft()
      if (maskDraft) state.setMaskDraft(maskDraft)
      if (task.taskType === 'video') {
        state.setTaskMode('video')
        state.setVideoAspectRatio((task.params as VideoTaskParams).aspect_ratio ?? DEFAULT_VIDEO_PARAMS.aspect_ratio)
      } else {
        state.setTaskMode('image')
        useStore.setState({ params: { ...DEFAULT_PARAMS, ...task.params as TaskParams } })
      }
      state.setPrompt(task.prompt)
      state.showToast(t("已复用配置到输入框"), 'success')
    })
  } catch (error) {
    useStore.getState().showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/** 编辑输出：将输出图加入输入 */
export async function editOutputs(task: TaskRecord) {
  if (!task.outputImages?.length || useStore.getState().isSubmittingTask) return
  try {
    await trackInputImageOperation(async (epoch) => {
      useStore.getState().clearMaskDraft()
      let added = 0
      for (const imgId of task.outputImages) {
        const dataUrl = await loadTaskImageDataUrl(task, imgId)
        if (!dataUrl) throw new Error(t("参考图不存在，无法复用配置"))
        const image = await storePreparedInputImage(dataUrl)
        if (epoch !== inputImageImportEpoch) return
        const before = useStore.getState().inputImages.length
        useStore.getState().addInputImage(image)
        added += useStore.getState().inputImages.length - before
      }
      useStore.getState().showToast(t("已添加 {0} 张输出图到输入", added), 'success')
    })
  } catch (error) {
    useStore.getState().showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/** 删除多条任务 */
export async function removeMultipleTasks(taskIds: string[]) {
  const { tasks, setTasks, inputImages, showToast, clearSelection, selectedTaskIds } = useStore.getState()
  
  if (!taskIds.length) return

  const toDelete = new Set(taskIds)
  const remaining = tasks.filter(t => !toDelete.has(t.id))

  // 收集所有被删除任务的关联图片
  const deletedImageIds = new Set<string>()
  for (const t of tasks) {
    if (toDelete.has(t.id)) {
      for (const id of t.inputImageIds || []) deletedImageIds.add(id)
      if (t.maskImageId) deletedImageIds.add(t.maskImageId)
      for (const id of t.outputImages || []) deletedImageIds.add(id)
      for (const id of t.outputVideos || []) deletedImageIds.add(id)
    }
  }

  setTasks(remaining)
  for (const id of taskIds) {
    try {
      await deleteBackendTask(id)
    } catch {
      /* ignore */
    }
  }

  // 找出其他任务仍引用的图片
  const stillUsed = new Set<string>()
  for (const t of remaining) {
    for (const id of t.inputImageIds || []) stillUsed.add(id)
    if (t.maskImageId) stillUsed.add(t.maskImageId)
    for (const id of t.outputImages || []) stillUsed.add(id)
    for (const id of t.outputVideos || []) stillUsed.add(id)
  }
  for (const img of inputImages) stillUsed.add(img.id)

  // 删除孤立图片
  for (const imgId of deletedImageIds) {
    if (!stillUsed.has(imgId)) {
      await deleteImage(imgId)
      imageCache.delete(imgId)
      revokeCachedVideoUrl(imgId)
      thumbnailCache.delete(imgId)
    }
  }

  // 如果删除的任务在选中列表中，则移除
  const newSelection = selectedTaskIds.filter(id => !toDelete.has(id))
  if (newSelection.length !== selectedTaskIds.length) {
    useStore.getState().setSelectedTaskIds(newSelection)
  }

  showToast(t("已删除 {0} 条记录", taskIds.length), 'success')
}

/** Only remove IDs the server actually deleted; never optimistically remove tasks. */
export async function clearFailedTasks(taskIds: string[], showUsageCodeTasksForAdmin: boolean) {
  let deletedCount = 0
  let processedCount = 0
  let cleanupToken: string | null = null
  try {
    cleanupToken = await startFailedBackendCleanup()
    for (let offset = 0; offset < taskIds.length; offset += 200) {
      const batch = taskIds.slice(offset, offset + 200)
      const includeUsageCodes = showUsageCodeTasksForAdmin && useStore.getState().showUsageCodeTasksForAdmin
      const deleted = await clearFailedBackendTasks(batch, includeUsageCodes, cleanupToken)
      deletedCount += deleted.length
      processedCount += batch.length
      for (const id of deleted) {
        removeTaskFromStore(id)
      }
    }
    const skipped = processedCount - deletedCount
    useStore.getState().showToast(skipped
      ? t("已清除 {0} 条失败任务，跳过 {1} 条状态已变化或不可访问的任务", deletedCount, skipped)
      : t("已清除 {0} 条失败任务", deletedCount), 'success')
  } catch (error) {
    useStore.getState().showToast(t("清除中断，已清除 {0} 条失败任务：{1}", deletedCount, error instanceof Error ? error.message : String(error)), 'error')
  } finally {
    if (cleanupToken) await finishFailedBackendCleanup(cleanupToken).catch(() => {})
    await refreshTasksFromServer({ force: true })
    await refreshAuthStatus({ silent: true })
  }
}

/** 删除单条任务 */
export async function removeTask(task: TaskRecord) {
  const { tasks, setTasks, inputImages, showToast } = useStore.getState()

  // 收集此任务关联的图片
  const taskImageIds = new Set([
    ...(task.inputImageIds || []),
    ...(task.maskImageId ? [task.maskImageId] : []),
    ...(task.outputImages || []),
    ...(task.outputVideos || []),
  ])

  // 从列表移除
  const remaining = tasks.filter((t) => t.id !== task.id)
  setTasks(remaining)
  try {
    await deleteBackendTask(task.id)
  } catch {
    /* ignore */
  }

  // 找出其他任务仍引用的图片
  const stillUsed = new Set<string>()
  for (const t of remaining) {
    for (const id of t.inputImageIds || []) stillUsed.add(id)
    if (t.maskImageId) stillUsed.add(t.maskImageId)
    for (const id of t.outputImages || []) stillUsed.add(id)
    for (const id of t.outputVideos || []) stillUsed.add(id)
  }
  for (const img of inputImages) stillUsed.add(img.id)

  // 删除孤立图片
  for (const imgId of taskImageIds) {
    if (!stillUsed.has(imgId)) {
      await deleteImage(imgId)
      imageCache.delete(imgId)
      revokeCachedVideoUrl(imgId)
      thumbnailCache.delete(imgId)
    }
  }

  showToast(t("记录已删除"), 'success')
}

/** 清空所有数据（含配置重置） */
export async function clearAllData(options: { silent?: boolean } = {}) {
  await clearImages()
  imageCache.clear()
  thumbnailCache.clear()
  clearAnnouncementLocalState()
  for (const videoId of Array.from(videoUrlCache.keys())) {
    revokeCachedVideoUrl(videoId)
  }
  const { setTasks, clearInputImages, clearMaskDraft, setSettings, setParams, showToast } = useStore.getState()
  setTasks([])
  clearInputImages()
  useStore.setState({ dismissedCodexCliPrompts: [] })
  clearMaskDraft()
  setSettings({ ...DEFAULT_SETTINGS })
  setParams({ ...DEFAULT_PARAMS })
  if (!options.silent) {
    showToast(t("所有数据已清空"), 'success')
  }
}

export async function clearLocalTaskCache(options: { silent?: boolean } = {}) {
  for (const videoId of Array.from(videoUrlCache.keys())) {
    revokeCachedVideoUrl(videoId)
  }
  const {
    setTasks,
    clearSelection,
    setDetailTaskId,
    setLightboxImageId,
    setLightboxStartEditor,
    showToast,
  } = useStore.getState()

  setTasks([])
  clearSelection()
  setDetailTaskId(null)
  setLightboxImageId(null, [])
  setLightboxStartEditor(false)

  if (!options.silent) {
    showToast(t("本地任务缓存已清空"), 'success')
  }
}

async function storePreparedInputImage(
  dataUrl: string,
  options?: { notifyCompression?: boolean },
): Promise<{ id: string; dataUrl: string }> {
  const epoch = getPrivateCacheEpoch()
  const prepared = await prepareInputImageDataUrl(dataUrl)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  // Older persisted drafts may still carry a server ID. Keep their identity
  // when adding the same bytes, so callers receive the ID actually in use.
  const existing = useStore.getState().inputImages.find((image) => image.dataUrl === prepared.dataUrl)
  const id = existing?.id ?? await storeImage(prepared.dataUrl)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  cacheImage(id, prepared.dataUrl)
  if (options?.notifyCompression !== false) {
    const message = formatInputImageCompressionMessage(prepared)
    if (message) useStore.getState().showToast(message, 'info')
  }
  return { id, dataUrl: prepared.dataUrl }
}

/** Track the whole batch, including unread files, so submit cannot omit them. */
export async function addImagesFromFiles(files: File[]): Promise<void> {
  const images = files.filter((file) => file.type.startsWith('image/'))
  if (!images.length || useStore.getState().isSubmittingTask) return
  useStore.setState((state) => ({ pendingInputImages: state.pendingInputImages + images.length }))
  const epoch = inputImageImportEpoch
  let remaining = images.length
  try {
    for (const file of images) {
      const dataUrl = await fileToDataUrl(file)
      if (epoch !== inputImageImportEpoch) break
      const image = await storePreparedInputImage(dataUrl)
      if (epoch !== inputImageImportEpoch) break
      useStore.getState().addInputImage(image)
      remaining--
      useStore.setState((state) => ({ pendingInputImages: state.pendingInputImages - 1 }))
    }
  } finally {
    if (epoch === inputImageImportEpoch) {
      useStore.setState((state) => ({ pendingInputImages: state.pendingInputImages - remaining }))
    }
  }
}

/** 添加图片到输入（文件读取、处理并持久化）。 */
export async function addImageFromFile(file: File): Promise<void> {
  await addImagesFromFiles([file])
}

export async function replaceInputImageWithDataUrl(currentId: string, dataUrl: string): Promise<string> {
  return trackInputImageOperation(async (epoch) => {
    const { id, dataUrl: preparedDataUrl } = await storePreparedInputImage(dataUrl, { notifyCompression: false })
    if (epoch !== inputImageImportEpoch) return id
    useStore.getState().replaceInputImage(
      currentId,
      { id, dataUrl: preparedDataUrl },
      { equivalentImageIds: { [currentId]: id } },
    )
    return id
  })
}

export async function addInputImageWithDataUrl(dataUrl: string): Promise<string> {
  return trackInputImageOperation(async (epoch) => {
    const { id, dataUrl: preparedDataUrl } = await storePreparedInputImage(dataUrl, { notifyCompression: false })
    const state = useStore.getState()
    if (epoch === inputImageImportEpoch && !state.inputImages.some((image) => image.id === id)) {
      state.addInputImage({ id, dataUrl: preparedDataUrl })
    }
    return id
  })
}

/** 添加图片到输入（右键菜单）—— 支持 data/blob/http URL */
export async function addImageFromUrl(src: string): Promise<void> {
  await trackInputImageOperation(async (epoch) => {
    const res = await fetch(src)
    if (!res.ok) throw new Error(t("图片下载失败：HTTP {0}", res.status))
    const blob = await res.blob()
    if (!blob.type.startsWith('image/')) throw new Error(t("不是有效的图片"))
    const dataUrl = await blobToDataUrl(blob)
    const { id, dataUrl: preparedDataUrl } = await storePreparedInputImage(dataUrl)
    if (epoch === inputImageImportEpoch) useStore.getState().addInputImage({ id, dataUrl: preparedDataUrl })
  })
}

async function trackInputImageOperation<T>(operation: (epoch: number) => Promise<T>): Promise<T> {
  if (useStore.getState().isSubmittingTask) throw new Error(t("参考图正在上传，请等待提交完成"))
  const epoch = inputImageImportEpoch
  useStore.setState((state) => ({ pendingInputImages: state.pendingInputImages + 1 }))
  try {
    return await operation(epoch)
  } finally {
    if (epoch === inputImageImportEpoch) {
      useStore.setState((state) => ({ pendingInputImages: state.pendingInputImages - 1 }))
    }
  }
}

async function loadTaskImageDataUrl(task: TaskRecord, imageId: string): Promise<string | undefined> {
  const cached = await ensureImageCached(imageId)
  if (cached) return cached

  const remoteUrl = task.imageUrlsById?.[imageId]
  if (!remoteUrl) return undefined

  return cacheTaskImageForEditing(imageId, remoteUrl)
}

async function loadTaskVideoUrl(task: TaskRecord, videoId: string): Promise<string | undefined> {
  const cached = await ensureVideoCached(videoId)
  if (cached) return cached

  const remoteUrl = task.mediaUrlsById?.[videoId] || task.imageUrlsById?.[videoId]
  if (!remoteUrl) return undefined

  return cacheTaskVideoForPlayback(videoId, remoteUrl, task.imageBytesById?.[videoId])
}

async function cacheSubmittedTaskImages(
  task: TaskRecord,
  inputImages: InputImage[],
  maskDataUrl?: string,
) {
  const epoch = getPrivateCacheEpoch()
  for (let index = 0; index < task.inputImageIds.length; index += 1) {
    if (!isPrivateCacheEpoch(epoch)) return
    const imageId = task.inputImageIds[index]
    const inputImage = inputImages[index]
    if (!imageId || !inputImage?.dataUrl) continue
    cacheImage(imageId, inputImage.dataUrl)
    await putImage({
      id: imageId,
      dataUrl: inputImage.dataUrl,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: 'upload',
    })
  }

  if (task.maskImageId && maskDataUrl) {
    if (!isPrivateCacheEpoch(epoch)) return
    cacheImage(task.maskImageId, maskDataUrl)
    await putImage({
      id: task.maskImageId,
      dataUrl: maskDataUrl,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: 'mask',
    })
  }
}

export async function ensureTaskImageAvailable(imageId: string): Promise<string | undefined> {
  const cached = await ensureImageCached(imageId)
  if (cached) return cached

  const task = useStore.getState().tasks.find((item) =>
    item.inputImageIds.includes(imageId) ||
    item.outputImages.includes(imageId) ||
    item.maskImageId === imageId,
  )
  if (!task) return undefined
  return loadTaskImageDataUrl(task, imageId)
}

export async function ensureTaskImageThumbnailAvailable(
  imageId: string,
  remoteUrl: string,
): Promise<{ dataUrl: string; width?: number; height?: number } | undefined> {
  const epoch = getPrivateCacheEpoch()
  const cached = await ensureImageThumbnailCached(imageId)
  if (cached) return cached

  const original = await ensureImageCached(imageId)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  const dataUrl = original ?? await cacheTaskImageForEditing(imageId, remoteUrl)
  if (!dataUrl) return undefined
  if (!isPrivateCacheEpoch(epoch)) return undefined
  const generatedThumbnail = await createAndStoreImageThumbnail(imageId, dataUrl)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  const thumbnail = {
    dataUrl: generatedThumbnail.thumbnailDataUrl,
    width: generatedThumbnail.width,
    height: generatedThumbnail.height,
    thumbnailVersion: generatedThumbnail.thumbnailVersion,
  }
  cacheThumbnail(imageId, thumbnail)
  notifyImageThumbnail(imageId, {
    dataUrl: generatedThumbnail.thumbnailDataUrl,
    width: generatedThumbnail.width,
    height: generatedThumbnail.height,
  })
  return thumbnail
}

export async function ensureTaskVideoAvailable(videoId: string): Promise<string | undefined> {
  const cached = await ensureVideoCached(videoId)
  if (cached) return cached

  const task = useStore.getState().tasks.find((item) => item.outputVideos?.includes(videoId))
  if (!task) return undefined
  return loadTaskVideoUrl(task, videoId)
}

export async function cacheTaskImageForEditing(
  imageId: string,
  remoteUrl: string,
  imageElement?: HTMLImageElement | null,
): Promise<string | undefined> {
  const epoch = getPrivateCacheEpoch()
  const cached = await ensureImageCached(imageId)
  if (cached) return cached

  let dataUrl: string | undefined

  if (imageElement && imageElement.complete && imageElement.naturalWidth > 0 && imageElement.naturalHeight > 0) {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = imageElement.naturalWidth
      canvas.height = imageElement.naturalHeight
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(imageElement, 0, 0)
        dataUrl = canvas.toDataURL('image/png')
      }
    } catch {
      dataUrl = undefined
    }
  }

  if (!dataUrl) {
    for (const mode of ['image', 'repair'] as const) {
      if (!isPrivateCacheEpoch(epoch)) return undefined
      const result = await fetchMediaWithProgress(remoteUrl, () => {}, undefined, null, mode)
      if (!result.blob.type.startsWith('image/')) throw new Error(t("不是有效的图片"))
      const candidate = await blobToDataUrl(result.blob)
      if (await isReadableImageData(candidate)) { dataUrl = candidate; break }
      if (!result.fromCache) throw new Error(t('图片解码失败'))
    }
  }

  if (!dataUrl || !isPrivateCacheEpoch(epoch)) return undefined
  cacheImage(imageId, dataUrl)
  await putImage({
    id: imageId,
    dataUrl,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    source: 'generated',
  }).catch(() => undefined)
  if (!isPrivateCacheEpoch(epoch)) return undefined
  scheduleThumbnailBackfill(imageId)
  return dataUrl
}

export async function cacheTaskVideoForPlayback(
  videoId: string,
  remoteUrl: string,
  expectedBytes: number | null = null,
  repair = false,
): Promise<string | undefined> {
  // Large or unknown files are already playable over HTTP Range. Avoid a
  // second full transfer, Blob copy and CacheStorage write in parallel.
  if (!expectedBytes || expectedBytes > 24 * 1024 * 1024) return remoteUrl
  const epoch = getPrivateCacheEpoch()
  const loading = videoLoadPromises.get(videoId)
  if (loading) return loading

  const loadPromise = (async () => {
    if (!isPrivateCacheEpoch(epoch)) return undefined
    const cached = repair ? undefined : await ensureVideoCached(videoId, expectedBytes)
    if (!isPrivateCacheEpoch(epoch)) return undefined
    if (cached) {
      markVideoLoadDone(videoId, expectedBytes)
      return cached
    }
    setVideoLoadProgress(videoId, {
      stage: 'downloading',
      loadedBytes: 0,
      totalBytes: expectedBytes,
      percent: expectedBytes ? 0 : null,
      expectedBytes,
    })
    const result = await fetchMediaWithProgress(
      remoteUrl,
      (progress) => { if (isPrivateCacheEpoch(epoch)) setVideoLoadProgress(videoId, progress) },
      undefined,
      expectedBytes,
      'video',
    )
    if (!isPrivateCacheEpoch(epoch)) return undefined
    const blob = toPlayableVideoBlob(result.blob)
    if (blob.size !== expectedBytes) throw new Error(t('加载失败'))
    const objectUrl = cacheVideoUrl(videoId, blob, false)
    markVideoLoadDone(videoId, blob.size)
    return objectUrl
  })().catch((error) => {
    if (!isPrivateCacheEpoch(epoch)) return undefined
    setVideoLoadProgress(videoId, {
      stage: 'error',
      loadedBytes: 0,
      totalBytes: expectedBytes,
      percent: null,
      expectedBytes,
    })
    throw error
  })

  videoLoadPromises.set(videoId, loadPromise)

  try {
    return await loadPromise
  } finally {
    if (videoLoadPromises.get(videoId) === loadPromise) videoLoadPromises.delete(videoId)
  }
}

function upsertTaskFromServer(task: TaskRecord) {
  const state = useStore.getState()
  const exists = state.tasks.some((item) => item.id === task.id)
  const shouldDisplay = matchesTaskFilters(task, {
    filterStatus: state.filterStatus,
    filterTaskType: state.filterTaskType,
    filterFavorite: state.filterFavorite,
    filterArchived: state.filterArchived,
    role: state.authStatus?.role,
    showUsageCodeTasksForAdmin: state.showUsageCodeTasksForAdmin,
    query: '',
    tags: state.searchTags,
    tagMode: state.searchTagMode,
  })

  if (!shouldDisplay) {
    if (exists) { removeTaskFromStore(task.id); scheduleTaskRefresh() }
    return
  }
  if (!exists) {
    if (state.taskPage === 1) scheduleTaskRefresh()
    else if (!state.taskPageDirty) useStore.setState({ taskPageDirty: true })
    return
  }
  state.setTasks(state.tasks.map(current => current.id === task.id ? task : current))
}

function scheduleTaskRefresh(delay = 400) {
  if (typeof window === 'undefined') return
  if (taskListInFlightSeq !== null) { refreshAfterFlight = true; return }
  if (taskRefreshTimer != null) {
    if (delay) return
    window.clearTimeout(taskRefreshTimer)
  }
  taskRefreshTimer = window.setTimeout(() => {
    taskRefreshTimer = null
    void refreshTasksFromServer({ silent: true })
  }, delay)
}

function scheduleAuthRefresh(delay = 400) {
  if (typeof window === 'undefined') return
  if (authRefreshTimer != null) {
    window.clearTimeout(authRefreshTimer)
  }
  authRefreshTimer = window.setTimeout(() => {
    authRefreshTimer = null
    void refreshAuthStatus({ silent: true })
  }, delay)
}

function closeTaskListEventSource() {
  taskListController?.abort()
  taskListController = null
  if (reconnectTimer != null) window.clearTimeout(reconnectTimer)
  if (taskRefreshTimer != null) window.clearTimeout(taskRefreshTimer)
  if (authRefreshTimer != null) window.clearTimeout(authRefreshTimer)
  taskRefreshTimer = authRefreshTimer = reconnectTimer = null
  refreshAfterFlight = false
  taskListEventSource?.close()
  taskListEventSource = null
}

function removeTaskFromStore(taskId: string) {
  const state = useStore.getState()
  const nextTasks = state.tasks.filter((task) => task.id !== taskId)
  if (nextTasks.length !== state.tasks.length) {
    state.setTasks(sortTasksForDisplay(nextTasks))
  }
  if (state.selectedTaskIds.includes(taskId)) {
    state.setSelectedTaskIds((prev) => prev.filter((id) => id !== taskId))
  }
  if (state.detailTaskId === taskId) {
    state.setDetailTaskId(null)
  }
}

export async function refreshTasksFromServer(options: {
  silent?: boolean
  force?: boolean
} = {}) {
  const state = useStore.getState()
  const requestKey = buildTaskListRequestKey({
    page: state.taskPage,
    pageSize: state.taskPageSize,
    searchTags: state.searchTags,
    searchTagMode: state.searchTagMode,
    status: state.filterStatus,
    taskType: state.filterTaskType,
    favorite: state.filterFavorite,
    archived: state.filterArchived,
    showUsageCodeTasksForAdmin: state.showUsageCodeTasksForAdmin,
  })

  // 相同筛选条件且已有进行中请求时，默认直接复用
  if (
    !options.force
    && taskListInFlightSeq != null
    && taskListLastRequestKey
    && isSameTaskListRequestKey(taskListLastRequestKey, requestKey)
  ) {
    return
  }

  const epoch = getPrivateCacheEpoch()
  const responseSeq = ++taskListRequestSeq
  taskListController?.abort()
  const controller = new AbortController()
  taskListController = controller
  useStore.setState({ taskPageDirty: false })
  taskListInFlightSeq = responseSeq
  taskListLastRequestKey = requestKey
  state.setIsRefreshingTasks(true)

  try {
    const taskPageResult = await fetchBackendTaskPage({
      signal: controller.signal,
      page: requestKey.page,
      pageSize: requestKey.pageSize,
      searchTags: requestKey.searchTags,
      searchTagMode: requestKey.searchTagMode,
      status: requestKey.status,
      taskType: requestKey.taskType,
      favorite: requestKey.favorite,
      archived: requestKey.archived,
      showUsageCodeTasksForAdmin: requestKey.showUsageCodeTasksForAdmin,
    })

    if (!isPrivateCacheEpoch(epoch)) return
    if (controller.signal.aborted) return
    const latest = useStore.getState()
    const currentKey = buildTaskListRequestKey({
      page: latest.taskPage,
      pageSize: latest.taskPageSize,
      searchTags: latest.searchTags,
      searchTagMode: latest.searchTagMode,
      status: latest.filterStatus,
      taskType: latest.filterTaskType,
      favorite: latest.filterFavorite,
      archived: latest.filterArchived,
      showUsageCodeTasksForAdmin: latest.showUsageCodeTasksForAdmin,
    })

    if (!canApplyTaskListResult({
      responseSeq,
      lastAppliedSeq: taskListLastAppliedSeq,
      inFlightSeq: taskListInFlightSeq,
      requestKey,
      currentKey,
    })) {
      return
    }

    const mergedTasks = mergeLocalTaskFlags(taskPageResult.items)
    // 页码只按当前 state 做边界收敛，禁止用服务端 page 回写
    const nextPage = clampTaskPage({
      page: latest.taskPage,
      total: taskPageResult.total,
      pageSize: latest.taskPageSize,
    })

    latest.setTaskPaginationMeta({
      page: nextPage,
      pageSize: latest.taskPageSize,
      total: taskPageResult.total,
    })
    useStore.getState().setTasks(sortTasksForDisplay(mergedTasks))
    taskListLastAppliedSeq = responseSeq
    taskListLastSuccessAt = Date.now()
  } catch (err) {
    if (controller.signal.aborted) return
    if (!options.silent) {
      useStore.getState().showToast(
        t("刷新后端任务失败：{0}", err instanceof Error ? err.message : String(err)),
        'error',
      )
    }
  } finally {
    if (taskListInFlightSeq === responseSeq) {
      taskListInFlightSeq = null
      taskListController = null
      useStore.getState().setIsRefreshingTasks(false)
      if (refreshAfterFlight) { refreshAfterFlight = false; scheduleTaskRefresh() }
    }
  }
}

function setupGlobalTaskListStream() {
  if (taskListEventSource || typeof window === 'undefined') return

  const source = new EventSource(appUrl('/api/tasks/events'))
  source.addEventListener('maintenance', () => {
    if (source === taskListEventSource) void refreshAuthStatus({ silent: true })
  })
  source.addEventListener('snapshot', () => {
    scheduleTaskRefresh(0)
  })
  source.addEventListener('task', (event) => {
    if (source !== taskListEventSource) return
    const payload = JSON.parse((event as MessageEvent<string>).data) as
      | { type: 'delete'; taskId: string }
      | { type: 'upsert'; task: TaskRecord }

    if (payload.type === 'delete') {
      const state = useStore.getState()
      if (state.tasks.some(task => task.id === payload.taskId)) {
        removeTaskFromStore(payload.taskId)
        scheduleTaskRefresh()
      } else if (state.taskPage === 1) scheduleTaskRefresh()
      else useStore.setState({ taskPageDirty: true })
      return
    }

    const previousTask = useStore.getState().tasks.find((item) => item.id === payload.task.id) ?? null
    upsertTaskFromServer(payload.task)

    const state = useStore.getState()
    if (previousTask && previousTask.status !== payload.task.status &&
      (state.filterStatus !== 'all' || state.searchTags.length)) scheduleTaskRefresh()
    if (previousTask && taskListInFlightSeq !== null) refreshAfterFlight = true

    if (payload.task.status !== 'running') {
      scheduleAuthRefresh()
    }
  })
  source.onerror = () => {
    if (source !== taskListEventSource) return
    source.close()
    taskListEventSource = null
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null
      if (!taskStreamInitialized) return
      setupGlobalTaskListStream()
    }, 1500)
  }

  taskListEventSource = source
}

function setupTaskRefreshLifecycle() {
  if (taskRefreshLifecycleInitialized || typeof window === 'undefined') return
  taskRefreshLifecycleInitialized = true

  const handleResume = () => {
    if (taskListLastSuccessAt && Date.now() - taskListLastSuccessAt < 1500) return
    void refreshTasksFromServer({ silent: true })
  }

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      handleResume()
    }
  }

  window.addEventListener('focus', handleResume)
  window.addEventListener('pageshow', handleResume)
  window.addEventListener('online', handleResume)
  document.addEventListener('visibilitychange', handleVisibilityChange)
}

function setupTaskStreams() {
  if (taskStreamInitialized || typeof window === 'undefined') return
  taskStreamInitialized = true

  setupGlobalTaskListStream()
  setupTaskRefreshLifecycle()
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}
