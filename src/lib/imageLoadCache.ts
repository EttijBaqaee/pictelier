type ImageLoadCacheEntry = {
  displaySrc: string
  ownsObjectUrl: boolean
}

const imageLoadCache = new Map<string, ImageLoadCacheEntry>()
const imageLoadCacheById = new Map<string, ImageLoadCacheEntry>()
const MAX_IMAGE_LOAD_CACHE_SIZE = 64
const MAX_BLOB_BYTES = 64 * 1024 * 1024
const sizes = new Map<string, number>()
export function getBufferedImageBytes() {
  let total = 0
  for (const bytes of sizes.values()) total += bytes
  return total
}

export function budgetImageUrl(url: string, bytes: number) {
  sizes.set(url, bytes)
  let used = getBufferedImageBytes()
  for (const [src, size] of sizes) {
    if (used <= MAX_BLOB_BYTES) break
    for (const cache of [imageLoadCache, imageLoadCacheById]) {
      for (const [key, item] of cache) if (item.displaySrc === src) cache.delete(key)
    }
    used -= size
    sizes.delete(src)
    releaseUnreferencedObjectUrl({ displaySrc: src, ownsObjectUrl: true })
  }
}
const displayedObjectUrls = new Map<string, number>()

export function retainLoadedImageObjectUrl(src: string) {
  displayedObjectUrls.set(src, (displayedObjectUrls.get(src) ?? 0) + 1)
}

export function releaseLoadedImageObjectUrl(src: string) {
  const count = (displayedObjectUrls.get(src) ?? 1) - 1
  if (count > 0) displayedObjectUrls.set(src, count)
  else {
    displayedObjectUrls.delete(src)
    releaseUnreferencedObjectUrl({ displaySrc: src, ownsObjectUrl: true })
  }
}

export function clearLoadedImageCache() {
  const urls = new Set([...imageLoadCache.values(), ...imageLoadCacheById.values()]
    .filter((entry) => entry.ownsObjectUrl).map((entry) => entry.displaySrc).concat([...displayedObjectUrls.keys()]))
  imageLoadCache.clear()
  imageLoadCacheById.clear()
  sizes.clear()
  displayedObjectUrls.clear()
  for (const url of urls) URL.revokeObjectURL(url)
}

function releaseUnreferencedObjectUrl(entry: ImageLoadCacheEntry | undefined) {
  if (!entry?.ownsObjectUrl || !entry.displaySrc.startsWith('blob:') || displayedObjectUrls.has(entry.displaySrc)) return
  // A URL may be shared by its source URL and image ID, including two viewers.
  if ([...imageLoadCache.values(), ...imageLoadCacheById.values()]
    .some((current) => current.displaySrc === entry.displaySrc)) return
  sizes.delete(entry.displaySrc)
  URL.revokeObjectURL(entry.displaySrc)
}

function touchCacheEntry(cache: Map<string, ImageLoadCacheEntry>, key: string, entry: ImageLoadCacheEntry) {
  const bytes = sizes.get(entry.displaySrc)
  if (bytes !== undefined) {
    sizes.delete(entry.displaySrc)
    sizes.set(entry.displaySrc, bytes)
  }
  cache.delete(key)
  cache.set(key, entry)
}

function evictCacheIfNeeded(cache: Map<string, ImageLoadCacheEntry>) {
  while (cache.size > MAX_IMAGE_LOAD_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value
    if (!oldestKey) break
    const entry = cache.get(oldestKey)
    cache.delete(oldestKey)
    releaseUnreferencedObjectUrl(entry)
  }
}

function setCacheEntry(
  cache: Map<string, ImageLoadCacheEntry>,
  key: string,
  displaySrc: string,
  ownsObjectUrl: boolean,
) {
  if (!key || !displaySrc) return
  const existing = cache.get(key)
  touchCacheEntry(cache, key, { displaySrc, ownsObjectUrl })
  if (existing?.displaySrc !== displaySrc) releaseUnreferencedObjectUrl(existing)
  evictCacheIfNeeded(cache)
}

export function peekCachedLoadedImageSrc(src: string) {
  if (!src) return null
  return imageLoadCache.get(src)?.displaySrc ?? null
}

export function getCachedLoadedImageSrc(src: string) {
  if (!src) return null
  const entry = imageLoadCache.get(src)
  if (!entry) return null
  touchCacheEntry(imageLoadCache, src, entry)
  return entry.displaySrc
}

export function setCachedLoadedImageSrc(src: string, displaySrc: string, ownsObjectUrl: boolean) {
  setCacheEntry(imageLoadCache, src, displaySrc, ownsObjectUrl)
}

export function peekCachedLoadedImageById(imageId: string) {
  if (!imageId) return null
  return imageLoadCacheById.get(imageId)?.displaySrc ?? null
}

export function getCachedLoadedImageById(imageId: string) {
  if (!imageId) return null
  const entry = imageLoadCacheById.get(imageId)
  if (!entry) return null
  touchCacheEntry(imageLoadCacheById, imageId, entry)
  return entry.displaySrc
}

export function setCachedLoadedImageById(imageId: string, displaySrc: string, ownsObjectUrl: boolean) {
  setCacheEntry(imageLoadCacheById, imageId, displaySrc, ownsObjectUrl)
}

export function releaseCachedLoadedImageSrc(src: string) {
  const entry = imageLoadCache.get(src)
  if (!entry) return
  imageLoadCache.delete(src)
  releaseUnreferencedObjectUrl(entry)
}

export function releaseCachedLoadedImageById(imageId: string) {
  const entry = imageLoadCacheById.get(imageId)
  if (!entry) return
  imageLoadCacheById.delete(imageId)
  releaseUnreferencedObjectUrl(entry)
}
