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
const CACHE_WAIT_MS = 5000

export const CURRENT_THUMBNAIL_VERSION = THUMBNAIL_VERSION

function openDB(): Promise<IDBDatabase> {
  const identity = getPrivateCacheIdentity()
  if (!identity) return Promise.reject(new Error('Not authenticated'))
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${PRIVATE_CACHE_NAMESPACE}-session-${identity}`, DB_VERSION)
    let abandoned = false
    const stop = () => {
      abandoned = true
      window.clearTimeout(timer)
      reject(new Error('Cache database unavailable'))
    }
    const timer = window.setTimeout(stop, CACHE_WAIT_MS)
    req.onblocked = stop
    req.onupgradeneeded = (e) => {
      if (abandoned) { req.transaction?.abort(); return }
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
    req.onsuccess = () => {
      window.clearTimeout(timer)
      if (abandoned) { req.result.close(); return }
      req.result.onversionchange = () => req.result.close()
      resolve(req.result)
    }
    req.onerror = () => { window.clearTimeout(timer); reject(req.error) }
  })
}

async function dbTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const epoch = getPrivateCacheEpoch()
  const db = await openDB()
  try {
    if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const req = fn(tx.objectStore(storeName))
      let result: T
      const timer = window.setTimeout(() => {
        try { tx.abort() } catch { /* already committed */ }
        reject(new Error('Cache transaction timed out'))
      }, CACHE_WAIT_MS)
      req.onsuccess = () => { result = req.result }
      tx.oncomplete = () => { window.clearTimeout(timer); resolve(result) }
      tx.onabort = tx.onerror = () => { window.clearTimeout(timer); reject(tx.error ?? req.error) }
    })
  } finally { db.close() }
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
  const epoch = getPrivateCacheEpoch()
  const thumbnail = await getStoredImageThumbnail(id).catch(() => undefined)
  if (!isPrivateCacheEpoch(epoch) || thumbnail?.thumbnailVersion !== THUMBNAIL_VERSION) return undefined
  if (await isReadableImageData(thumbnail.thumbnailDataUrl)) return isPrivateCacheEpoch(epoch) ? thumbnail : undefined
  // Only the derived thumbnail can be discarded; never remove the user's original.
  if (isPrivateCacheEpoch(epoch)) await dbTransaction(STORE_THUMBNAILS, 'readwrite', s => s.delete(id)).catch(() => undefined)
  return undefined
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
type CachedMedia = { url: string; blob: Blob } | { url: string; bytes: ArrayBuffer; mime: string }
let storeMediaAsBytes = false

export async function getCachedMediaBlob(url: string): Promise<Blob | undefined> {
  const epoch = getPrivateCacheEpoch()
  const record = await dbTransaction<CachedMedia | undefined>(STORE_MEDIA, 'readonly', (store) => store.get(url))
  if (!record || !isPrivateCacheEpoch(epoch)) return undefined
  if ('blob' in record) return record.blob
  if (record.bytes instanceof ArrayBuffer) return new Blob([record.bytes], { type: record.mime })
  return undefined
}

export async function putCachedMediaBlob(url: string, blob: Blob): Promise<void> {
  const epoch = getPrivateCacheEpoch()
  // WebKit's ephemeral sessions can store binary data but reject IndexedDB
  // Blob records. Never retry a quota failure or copy a large file into RAM.
  if (!storeMediaAsBytes) {
    try {
      await dbTransaction(STORE_MEDIA, 'readwrite', store => store.put({ url, blob } satisfies CachedMedia))
      return
    } catch (error) {
      if (!(error instanceof DOMException) || !['UnknownError', 'DataCloneError'].includes(error.name)) throw error
    }
  }
  if (!isPrivateCacheEpoch(epoch) || blob.size > 8 * 1024 * 1024) return
  const bytes = await blob.arrayBuffer()
  if (!isPrivateCacheEpoch(epoch)) return
  await dbTransaction(STORE_MEDIA, 'readwrite', store => store.put({ url, bytes, mime: blob.type } satisfies CachedMedia))
  storeMediaAsBytes = true
}

export async function discardCachedPreview(url: string) {
  await dbTransaction(STORE_MEDIA, 'readwrite', store => store.delete(url)).catch(() => undefined)
}

// Only the three stores cleared by clearImages(). Blob.size does not decode the
// image. Data URLs are ASCII: count their stored text, not decoded pixel memory.
export async function measureImageCache(signal: AbortSignal) {
  const epoch = getPrivateCacheEpoch()
  const db = await openDB()
  let total = 0
  try {
    for (const name of [STORE_MEDIA, STORE_IMAGES, STORE_THUMBNAILS]) {
      let after: IDBValidKey | undefined
      do {
        signal.throwIfAborted()
        if (!isPrivateCacheEpoch(epoch)) throw new Error('Login changed')
        // Release the read lock between batches so browsing and clearing can continue.
        after = await new Promise<IDBValidKey | undefined>((resolve, reject) => {
          const tx = db.transaction(name, 'readonly')
          const req = tx.objectStore(name).openCursor(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true))
          let last: IDBValidKey | undefined
          let rows = 0
          tx.oncomplete = () => resolve(last)
          tx.onabort = () => reject(tx.error)
          req.onsuccess = () => {
            const cursor = req.result
            if (!cursor) return
            if (signal.aborted || !isPrivateCacheEpoch(epoch)) { tx.abort(); return }
            const row = cursor.value
            total += row.blob?.size ?? row.bytes?.byteLength ?? row.dataUrl?.length ?? row.thumbnailDataUrl?.length ?? 0
            if (++rows === 32) last = cursor.primaryKey
            else cursor.continue()
          }
        })
      } while (after !== undefined)
    }
    return total
  } finally { db.close() }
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
  if (!existing || existing.dataUrl !== dataUrl) {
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

export async function isReadableImageData(value: string) {
  if (typeof value !== 'string' || !value.startsWith('data:image/')) return false
  return loadImage(value).then(image => image.naturalWidth > 0 && image.naturalHeight > 0, () => false)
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

export async function getCachedVideoBlob(id: string, expectedBytes?: number | null): Promise<Blob | undefined> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), CACHE_WAIT_MS)
  try {
    return await Promise.race([
      readCachedVideo(id, expectedBytes, controller.signal),
      new Promise<undefined>(resolve => controller.signal.addEventListener('abort', () => resolve(undefined), { once: true })),
    ])
  } finally { window.clearTimeout(timer) }
}

async function readCachedVideo(id: string, expectedBytes: number | null | undefined, signal: AbortSignal) {
  const epoch = getPrivateCacheEpoch()
  try {
    const cache = await openVideoCache()
    if (!cache || signal.aborted || !isPrivateCacheEpoch(epoch)) return undefined
    const key = getVideoCacheRequest(id)
    const response = await cache.match(key)
    if (!response || signal.aborted || !isPrivateCacheEpoch(epoch)) return undefined
    const blob = await response.blob()
    if (signal.aborted || !isPrivateCacheEpoch(epoch)) return undefined
    const length = response.headers.get('content-length')
    if (!response.ok || !blob.size || (length !== null && Number(length) !== blob.size)
      || (expectedBytes && blob.size !== expectedBytes)) {
      await cache.delete(key)
      return undefined
    }
    return blob
  } catch {
    // CacheStorage may be disabled or fail temporarily. Never clear the bucket.
    return undefined
  }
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
        'content-length': String(blob.size),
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

export async function measureVideoCache(signal: AbortSignal) {
  const epoch = getPrivateCacheEpoch()
  const identity = getPrivateCacheIdentity()
  if (!identity || typeof caches === 'undefined') return null
  const name = `${PRIVATE_CACHE_NAMESPACE}-videos-${identity}`
  if (!await caches.has(name)) return 0
  if (!isPrivateCacheEpoch(epoch) || signal.aborted) return null
  const cache = await caches.open(name)
  let total = 0
  for (const key of await cache.keys()) {
    if (!isPrivateCacheEpoch(epoch) || signal.aborted) return null
    const response = await cache.match(key)
    if (!response) continue
    const length = response.headers.get('content-length')
    if (length !== null && /^\d+$/.test(length)) {
      total += Number(length)
      await response.body?.cancel()
      continue
    }
    // Older entries have no length header. Stream one cached body at a time,
    // without a fetch, a video decoder or buffering the complete video in RAM.
    const reader = response.body?.getReader()
    if (!reader) return null
    try {
      for (;;) {
        if (!isPrivateCacheEpoch(epoch) || signal.aborted) return null
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
      }
    } finally { await reader.cancel() }
  }
  return total
}

// Disabled storage APIs cannot be enumerated. Still clean the other backend;
// blocked deletion of an accessible previous session remains a real error.
async function listAvailable<T>(list: () => Promise<T[]>): Promise<T[]> {
  try { return await list() } catch (error) {
    if (error instanceof DOMException && error.name === 'SecurityError') return []
    throw error
  }
}

export async function clearOtherPrivateCaches(keepIdentity: string | null) {
  const databases = await listAvailable(async () => typeof indexedDB === 'undefined' ? []
    : typeof indexedDB.databases === 'function' ? indexedDB.databases() : [{ name: DB_NAME }])
  await Promise.all(databases.filter(({ name }) => name && (name === DB_NAME || name.startsWith(`${PRIVATE_CACHE_NAMESPACE}-session-`))
    && name !== `${PRIVATE_CACHE_NAMESPACE}-session-${keepIdentity}`).map(({ name }) => new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name!)
      const timer = window.setTimeout(() => reject(new Error('Private cache cleanup timed out')), 10000)
      req.onsuccess = () => { window.clearTimeout(timer); resolve() }
      req.onerror = () => { window.clearTimeout(timer); reject(req.error) }
      req.onblocked = () => { window.clearTimeout(timer); reject(new Error('Close other Pictelier tabs to clear old private caches')) }
    })))
  const names = await listAvailable(async () => typeof caches === 'undefined' ? [] : caches.keys())
  if (names.length) {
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
