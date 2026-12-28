import { useEffect, useRef, useState } from 'react'
import { getPrivateCacheEpoch, isPrivateCacheEpoch } from '../lib/browserPrivacy'
import {
  retainLoadedImageObjectUrl,
  budgetImageUrl,
  releaseLoadedImageObjectUrl,
  getCachedLoadedImageById,
  getCachedLoadedImageSrc,
  peekCachedLoadedImageById,
  peekCachedLoadedImageSrc,
  setCachedLoadedImageById,
  setCachedLoadedImageSrc,
} from '../lib/imageLoadCache'
import {
  createInitialImageLoadProgress,
  decodeImageUrl,
  fetchMediaWithProgress,
  isInstantImageSrc,
  type ImageLoadProgress,
} from '../lib/imageLoadProgress'

function createDoneProgress(expectedBytes: number | null): ImageLoadProgress {
  return {
    stage: 'done',
    loadedBytes: expectedBytes ?? 0,
    totalBytes: expectedBytes,
    percent: 100,
    expectedBytes,
  }
}

function resolveInitialDisplaySrc(src: string, imageId?: string) {
  if (imageId) {
    const cachedById = getCachedLoadedImageById(imageId)
    if (cachedById) return cachedById
  }
  if (src) {
    const cachedBySrc = getCachedLoadedImageSrc(src)
    if (cachedBySrc) return cachedBySrc
  }
  return ''
}

export function useTrackedImageLoad(
  src: string,
  options?: {
    imageId?: string
    expectedBytes?: number | null
    enabled?: boolean
  },
) {
  const imageId = options?.imageId ?? ''
  const expectedBytes = options?.expectedBytes ?? null
  const enabled = options?.enabled ?? true
  const initialDisplaySrc = enabled ? resolveInitialDisplaySrc(src, imageId) : ''
  const [displaySrc, setDisplaySrc] = useState(initialDisplaySrc)
  const [progress, setProgress] = useState<ImageLoadProgress>(
    initialDisplaySrc ? createDoneProgress(expectedBytes) : createInitialImageLoadProgress(),
  )
  const objectUrlRef = useRef<string | null>(null)
  const ownsObjectUrlRef = useRef(false)

  useEffect(() => {
    const epoch = getPrivateCacheEpoch()
    const cleanupOwnedObjectUrl = () => {
      if (objectUrlRef.current && ownsObjectUrlRef.current) releaseLoadedImageObjectUrl(objectUrlRef.current)
      objectUrlRef.current = null
      ownsObjectUrlRef.current = false
    }
    const holdObjectUrl = (value: string, owned: boolean) => {
      cleanupOwnedObjectUrl()
      if (!owned) return
      objectUrlRef.current = value
      ownsObjectUrlRef.current = true
      retainLoadedImageObjectUrl(value)
    }

    const finish = (nextDisplaySrc: string, ownsObjectUrl: boolean, bytes?: number) => {
      if (!isPrivateCacheEpoch(epoch)) {
        if (ownsObjectUrl) URL.revokeObjectURL(nextDisplaySrc)
        return
      }
      // Concurrent viewers of the same URL must share the retained object URL.
      // Replacing it would revoke an address still displayed by another card.
      const retained = src ? peekCachedLoadedImageSrc(src) : null
      if (retained && retained !== nextDisplaySrc) {
        if (ownsObjectUrl) URL.revokeObjectURL(nextDisplaySrc)
        nextDisplaySrc = retained
        ownsObjectUrl = retained.startsWith('blob:')
      }
      holdObjectUrl(nextDisplaySrc, ownsObjectUrl)
      if (src) setCachedLoadedImageSrc(src, nextDisplaySrc, ownsObjectUrl)
      if (imageId) setCachedLoadedImageById(imageId, nextDisplaySrc, ownsObjectUrl)
      if (ownsObjectUrl && bytes !== undefined) budgetImageUrl(nextDisplaySrc, bytes)
      setDisplaySrc(nextDisplaySrc)
      setProgress(createDoneProgress(expectedBytes))
    }

    if (!enabled) {
      cleanupOwnedObjectUrl()
      setDisplaySrc('')
      setProgress(createInitialImageLoadProgress())
      return
    }

    if (imageId) {
      const cachedById = getCachedLoadedImageById(imageId)
      if (cachedById) {
        holdObjectUrl(cachedById, cachedById.startsWith('blob:'))
        setDisplaySrc(cachedById)
        setProgress(createDoneProgress(expectedBytes))
        return cleanupOwnedObjectUrl
      }
    }

    if (!src) {
      cleanupOwnedObjectUrl()
      setDisplaySrc('')
      setProgress({
        stage: 'preparing',
        loadedBytes: 0,
        totalBytes: expectedBytes,
        percent: null,
        expectedBytes,
      })
      return
    }

    const cachedBySrc = getCachedLoadedImageSrc(src)
    if (cachedBySrc) {
      holdObjectUrl(cachedBySrc, cachedBySrc.startsWith('blob:'))
      if (imageId) setCachedLoadedImageById(imageId, cachedBySrc, cachedBySrc.startsWith('blob:'))
      setDisplaySrc(cachedBySrc)
      setProgress(createDoneProgress(expectedBytes))
      return cleanupOwnedObjectUrl
    }

    const abortController = new AbortController()
    let cancelled = false

    const run = async () => {
      cleanupOwnedObjectUrl()

      if (isInstantImageSrc(src)) {
        try {
          await decodeImageUrl(src)
          if (!cancelled) finish(src, false)
        } catch {
          if (!cancelled) {
            setProgress({
              stage: 'error',
              loadedBytes: 0,
              totalBytes: expectedBytes,
              percent: null,
              expectedBytes,
            })
          }
        }
        return
      }

      setProgress({
        stage: 'downloading',
        loadedBytes: 0,
        totalBytes: expectedBytes,
        percent: 0,
        expectedBytes,
      })

      try {
        for (const mode of ['image', 'repair'] as const) {
          const result = await fetchMediaWithProgress(src, update => {
            if (!cancelled) setProgress(update)
          }, abortController.signal, expectedBytes, mode)
          if (cancelled || !isPrivateCacheEpoch(epoch)) return
          const objectUrl = URL.createObjectURL(result.blob)
          try {
            await decodeImageUrl(objectUrl)
          } catch (error) {
            URL.revokeObjectURL(objectUrl)
            if (cancelled || !isPrivateCacheEpoch(epoch)) return
            if (mode === 'image' && result.fromCache) continue
            throw error
          }
          if (cancelled || !isPrivateCacheEpoch(epoch)) { URL.revokeObjectURL(objectUrl); return }
          result.saveDecodedImage()
          finish(objectUrl, true, result.blob.size)
          return
        }
      } catch (error) {
        if (cancelled || abortController.signal.aborted || !isPrivateCacheEpoch(epoch)) return
        // A cross-origin image can be displayable without CORS. Never re-fetch
        // a failed same-origin download via <img> or loop on a corrupt response.
        if (error instanceof TypeError && new URL(src, location.href).origin !== location.origin) {
          try {
            await decodeImageUrl(src)
            if (!cancelled) finish(src, false)
            return
          } catch { /* surface the original load failure */ }
        }
        if (!cancelled) setProgress({ stage: 'error', loadedBytes: 0, totalBytes: expectedBytes, percent: null, expectedBytes })
      }
    }

    void run()

    return () => {
      cancelled = true
      abortController.abort()
      cleanupOwnedObjectUrl()
    }
  }, [src, imageId, expectedBytes, enabled])

  const isLoading = progress.stage === 'preparing'
    || progress.stage === 'downloading'
    || progress.stage === 'decoding'

  const showLoadingOverlay = progress.stage === 'preparing' || progress.stage === 'downloading'

  return {
    displaySrc,
    isLoading,
    showLoadingOverlay,
    progress,
    isError: progress.stage === 'error',
  }
}
