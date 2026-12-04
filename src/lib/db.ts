import { t } from './i18n'
import type { TaskRecord, StoredImage, StoredImageThumbnail } from '../types'
import { PRIVATE_CACHE_NAMESPACE, getPrivateCacheIdentity, getPrivateCacheEpoch, isPrivateCacheEpoch } from './browserPrivacy'

const DB_NAME = 'gpt-image-playground'
const DB_VERSION = 4
const STORE_TASKS = 'tasks'
const STORE_IMAGES = 'images'
const STORE_THUMBNAILS = 'thumbnails'
const STORE_MEDIA = 'media'
const VIDEO_CACHE_NAME = 'gpt-image-playground-videos-v1'
const THUMBNAIL_MAX_SIZE = 720
const THUMBNAIL_QUALITY = 0.9
const THUMBNAIL_VERSION = 1

export const CURRENT_THUMBNAIL_VERSION = THUMBNAIL_VERSION

function openDB(): Promise<IDBDatabase> {
  const identity = getPrivateCacheIdentity()
  if (!identity) return Promise.reject(new Error('Not authenticated'))
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${PRIVATE_CACHE_NAMESPACE}-session-${identity}`, DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'url' })
      }
      if (!db.objectStoreNames.contains(STORE_TASKS)) {
        db.createObjectStore(STORE_TASKS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_IMAGES)) {
        db.createObjectStore(STORE_IMAGES, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_THUMBNAILS)) {
        db.createObjectStore(STORE_THUMBNAILS, { keyPath: 'id' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function dbTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const epoch = getPrivateCacheEpoch()
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        if (!isPrivateCacheEpoch(epoch)) { db.close(); reject(new Error('Login changed')); return }
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = fn(store)
        let result: T
        req.onsuccess = () => { result = req.result }
        tx.oncomplete = () => { db.close(); resolve(result) }
        tx.onabort = tx.onerror = () => { db.close(); reject(tx.error) }
      }),
  )
}

// ===== Tasks =====

export function getAllTasks(): Promise<TaskRecord[]> {
  return dbTransaction(STORE_TASKS, 'readonly', (s) => s.getAll())
}

export function putTask(task: TaskRecord): Promise<IDBValidKey> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.put(task))
}

export function deleteTask(id: string): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.delete(id))
}

export function clearTasks(): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.clear())
}

// ===== Images =====

export function getImage(id: string): Promise<StoredImage | undefined> {
  return dbTransaction(STORE_IMAGES, 'readonly', (s) => s.get(id))
}

export function getStoredImageThumbnail(id: string): Promise<StoredImageThumbnail | undefined> {
  return dbTransaction(STORE_THUMBNAILS, 'readonly', (s) => s.get(id))
}

export async function getStoredFreshImageThumbnail(id: string): Promise<StoredImageThumbnail | undefined> {
  const thumbnail = await getStoredImageThumbnail(id)
  return thumbnail?.thumbnailVersion === THUMBNAIL_VERSION ? thumbnail : undefined
}

export function putImageThumbnail(thumbnail: StoredImageThumbnail): Promise<IDBValidKey> {
  return dbTransaction(STORE_THUMBNAILS, 'readwrite', (s) => s.put(thumbnail))
}

export function getAllImages(): Promise<StoredImage[]> {
  return dbTransaction(STORE_IMAGES, 'readonly', (s) => s.getAll())
}

export function putImage(image: StoredImage): Promise<IDBValidKey> {
  return dbTransaction(STORE_IMAGES, 'readwrite', (s) => s.put(image))
}

export function deleteImage(id: string): Promise<undefined> {
  const epoch = getPrivateCacheEpoch()
  return openDB().then(
    async (db) => {
      if (!isPrivateCacheEpoch(epoch)) { db.close(); throw new Error('Login changed') }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS], 'readwrite')
        tx.objectStore(STORE_IMAGES).delete(id)
        tx.objectStore(STORE_THUMBNAILS).delete(id)
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = tx.onerror = () => { db.close(); reject(tx.error) }
      })
      if (isPrivateCacheEpoch(epoch)) await deleteCachedVideo(id)
      return undefined
    },
  )
}

export function clearImages(): Promise<undefined> {
  const epoch = getPrivateCacheEpoch()
  return openDB().then(
    async (db) => {
      if (!isPrivateCacheEpoch(epoch)) { db.close(); throw new Error('Login changed') }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS, STORE_MEDIA], 'readwrite')
        tx.objectStore(STORE_MEDIA).clear()
        tx.objectStore(STORE_IMAGES).clear()
        tx.objectStore(STORE_THUMBNAILS).clear()
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = tx.onerror = () => { db.close(); reject(tx.error) }
      })
      if (isPrivateCacheEpoch(epoch)) await clearCachedVideos()
      return undefined
    },
  )
}

// Original encoded bytes, scoped to the verified login session. No Canvas conversion.
// As before, persistent cache capacity is managed by the browser's storage quota.
interface CachedMedia { url: string; blob: Blob }

export async function getCachedMediaBlob(url: string): Promise<Blob | undefined> {
  const epoch = getPrivateCacheEpoch()
  const record = await dbTransaction<CachedMedia | undefined>(STORE_MEDIA, 'readonly', (store) => store.get(url))
  return isPrivateCacheEpoch(epoch) ? record?.blob : undefined
}

export async function putCachedMediaBlob(url: string, blob: Blob): Promise<void> {
  await dbTransaction(STORE_MEDIA, 'readwrite', (store) => store.put({ url, blob } satisfies CachedMedia))
}

// ===== Image hashing & dedup =====

export async function hashDataUrl(dataUrl: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    return hashDataUrlFallback(dataUrl)
  }

  const data = new TextEncoder().encode(dataUrl)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function hashDataUrlFallback(dataUrl: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193

  for (let i = 0; i < dataUrl.length; i++) {
    const code = dataUrl.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code
    h2 = Math.imul(h2, 0x27d4eb2d)
  }

  return `fallback-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * 存储图片，若已存在（按 hash 去重）则跳过。
 * 返回 image id。
 */
export async function storeImage(dataUrl: string, source: NonNullable<StoredImage['source']> = 'upload'): Promise<string> {
  const epoch = getPrivateCacheEpoch()
  const id = await hashDataUrl(dataUrl)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  const existing = await getImage(id)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  if (!existing) {
    const now = Date.now()
    const thumbnail = await safeCreateImageThumbnail(dataUrl)
    if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
    await putImage({
      id,
      dataUrl,
      createdAt: now,
      updatedAt: now,
      source,
      width: thumbnail.width,
      height: thumbnail.height,
    })
    if (thumbnail.thumbnailDataUrl) {
      if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
      await putImageThumbnail({
        id,
        thumbnailDataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
        thumbnailVersion: THUMBNAIL_VERSION,
      })
    }
  } else if ((await getStoredImageThumbnail(id))?.thumbnailVersion !== THUMBNAIL_VERSION) {
    const thumbnail = await safeCreateImageThumbnail(existing.dataUrl)
    if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
    if (thumbnail.width && thumbnail.height && (existing.width !== thumbnail.width || existing.height !== thumbnail.height)) {
      await putImage({ ...existing, width: thumbnail.width, height: thumbnail.height, updatedAt: Date.now() })
    }
    if (thumbnail.thumbnailDataUrl) {
      if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
      await putImageThumbnail({
        id,
        thumbnailDataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
        thumbnailVersion: THUMBNAIL_VERSION,
      })
    }
  }
  return id
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(t("图片加载失败")))
    image.src = dataUrl
  })
}

async function createImageThumbnail(dataUrl: string): Promise<Omit<StoredImageThumbnail, 'id'>> {
  const image = await loadImage(dataUrl)
  const width = image.naturalWidth
  const height = image.naturalHeight
  if (width <= 0 || height <= 0) throw new Error(t("图片尺寸无效"))

  const scale = Math.min(1, THUMBNAIL_MAX_SIZE / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error(t("当前浏览器不支持 Canvas"))
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)

  return {
    thumbnailDataUrl: canvas.toDataURL('image/webp', THUMBNAIL_QUALITY),
    width,
    height,
    thumbnailVersion: THUMBNAIL_VERSION,
  }
}

export async function createAndStoreImageThumbnail(id: string, dataUrl: string) {
  const epoch = getPrivateCacheEpoch()
  const thumbnail = await createImageThumbnail(dataUrl)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  const record: StoredImageThumbnail = {
    id,
    thumbnailDataUrl: thumbnail.thumbnailDataUrl,
    width: thumbnail.width,
    height: thumbnail.height,
    thumbnailVersion: THUMBNAIL_VERSION,
  }
  await putImageThumbnail(record)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  const image = await getImage(id)
  if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
  if (image && thumbnail.width && thumbnail.height) {
    await putImage({ ...image, width: thumbnail.width, height: thumbnail.height, updatedAt: Date.now() })
  }
  return record
}

async function safeCreateImageThumbnail(dataUrl: string): Promise<Partial<Omit<StoredImageThumbnail, 'id'>>> {
  try {
    return await createImageThumbnail(dataUrl)
  } catch {
    return {}
  }
}

function getVideoCacheRequest(id: string) {
  return new Request(`https://gpt-image-playground.local/video-cache/${encodeURIComponent(id)}`)
}

async function openVideoCache() {
  const identity = getPrivateCacheIdentity()
  if (typeof caches === 'undefined' || !identity) return null
  return caches.open(`${PRIVATE_CACHE_NAMESPACE}-videos-${identity}`)
}

export async function getCachedVideoBlob(id: string): Promise<Blob | undefined> {
  const epoch = getPrivateCacheEpoch()
  const cache = await openVideoCache()
  if (!cache || !isPrivateCacheEpoch(epoch)) return undefined
  const response = await cache.match(getVideoCacheRequest(id))
  if (!response?.ok || !isPrivateCacheEpoch(epoch)) return undefined
  const blob = await response.blob()
  return isPrivateCacheEpoch(epoch) ? blob : undefined
}

export async function putCachedVideoBlob(id: string, blob: Blob): Promise<void> {
  const epoch = getPrivateCacheEpoch()
  const identity = getPrivateCacheIdentity()
  const cache = await openVideoCache()
  if (!cache) return
  if (!isPrivateCacheEpoch(epoch)) {
    await caches.delete(`${PRIVATE_CACHE_NAMESPACE}-videos-${identity}`)
    return
  }
  await cache.put(
    getVideoCacheRequest(id),
    new Response(blob, {
      headers: {
        'content-type': blob.type || 'video/mp4',
        'cache-control': 'private, max-age=31536000',
      },
    }),
  )
  if (!isPrivateCacheEpoch(epoch)) await caches.delete(`${PRIVATE_CACHE_NAMESPACE}-videos-${identity}`)
}

export async function deleteCachedVideo(id: string): Promise<void> {
  const cache = await openVideoCache()
  if (!cache) return
  await cache.delete(getVideoCacheRequest(id))
}

export async function clearCachedVideos(): Promise<void> {
  if (typeof caches === 'undefined') return
  const identity = getPrivateCacheIdentity()
  if (identity) await caches.delete(`${PRIVATE_CACHE_NAMESPACE}-videos-${identity}`)
}

export async function clearOtherPrivateCaches(keepIdentity: string | null) {
  const databases = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [{ name: DB_NAME }]
  await Promise.all(databases.filter(({ name }) => name && (name === DB_NAME || name.startsWith(`${PRIVATE_CACHE_NAMESPACE}-session-`))
    && name !== `${PRIVATE_CACHE_NAMESPACE}-session-${keepIdentity}`).map(({ name }) => new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name!)
      const timer = window.setTimeout(() => reject(new Error('Private cache cleanup timed out')), 10000)
      req.onsuccess = () => { window.clearTimeout(timer); resolve() }
      req.onerror = () => { window.clearTimeout(timer); reject(req.error) }
      req.onblocked = () => { window.clearTimeout(timer); reject(new Error('Close other Pictelier tabs to clear old private caches')) }
    })))
  if (typeof caches !== 'undefined') {
    const names = await caches.keys()
    await Promise.all(names.filter((name) => (name === VIDEO_CACHE_NAME || name.startsWith(`${PRIVATE_CACHE_NAMESPACE}-videos-`))
      && name !== `${PRIVATE_CACHE_NAMESPACE}-videos-${keepIdentity}`).map((name) => caches.delete(name)))
  }
}

function loadVideoFrame(url: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    video.preload = 'auto'
    video.muted = true
    video.playsInline = true
    video.crossOrigin = 'anonymous'
    video.style.position = 'fixed'
    video.style.left = '-9999px'
    video.style.top = '0'
    video.style.width = '1px'
    video.style.height = '1px'
    const timeoutId = window.setTimeout(() => {
      dispose()
      reject(new Error(t("视频缩略图生成超时")))
    }, 8000)

    const cleanupEvents = () => {
      video.onloadedmetadata = null
      video.onloadeddata = null
      video.onseeked = null
      video.onerror = null
    }
    const dispose = () => {
      cleanupEvents()
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
    }

    const resolveWithFrame = () => {
      window.clearTimeout(timeoutId)
      cleanupEvents()
      resolve(video)
    }
    const seekToFirstFrame = () => {
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return
      const targetTime = Math.min(0.1, Math.max(0, (video.duration || 1) - 0.01))
      if (Math.abs(video.currentTime - targetTime) < 0.001) {
        resolveWithFrame()
        return
      }
      try {
        video.currentTime = targetTime
      } catch {
        resolveWithFrame()
      }
    }

    video.onloadedmetadata = seekToFirstFrame
    video.onerror = () => {
      window.clearTimeout(timeoutId)
      dispose()
      reject(new Error(t("视频加载失败")))
    }
    video.onseeked = resolveWithFrame
    video.onloadeddata = () => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        seekToFirstFrame()
      }
    }
    document.body.appendChild(video)
    video.src = url
    video.load()
  })
}

export async function createAndStoreVideoThumbnail(id: string, blob: Blob) {
  const epoch = getPrivateCacheEpoch()
  const objectUrl = URL.createObjectURL(blob)
  try {
    const video = await loadVideoFrame(objectUrl)
    try {
      const width = video.videoWidth
      const height = video.videoHeight
      if (width <= 0 || height <= 0) {
        throw new Error(t("视频尺寸无效"))
      }

      const scale = Math.min(1, THUMBNAIL_MAX_SIZE / Math.max(width, height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(t("当前浏览器不支持 Canvas"))
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)

      const record: StoredImageThumbnail = {
        id,
        thumbnailDataUrl: canvas.toDataURL('image/webp', THUMBNAIL_QUALITY),
        width,
        height,
        thumbnailVersion: THUMBNAIL_VERSION,
      }
      if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
      await putImageThumbnail(record)
      return record
    } finally {
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
    }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
