import { useEffect, useRef, useState, forwardRef, type ImgHTMLAttributes } from 'react'
import { useTrackedImageLoad } from '../hooks/useTrackedImageLoad'
import { isInstantImageSrc } from '../lib/imageLoadProgress'

// Do not share image-ID keys between a thumbnail and its full-size original.
const CachedImage = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(function CachedImage(
  { src = '', loading, ...props }, forwardedRef,
) {
  const ref = useRef<HTMLImageElement>(null)
  const [visible, setVisible] = useState(loading !== 'lazy')
  useEffect(() => {
    if (visible || loading !== 'lazy') return
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect() }
    }, { rootMargin: '200px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible, loading])
  const instant = isInstantImageSrc(src)
  const { displaySrc } = useTrackedImageLoad(src, { enabled: !instant && (visible || loading !== 'lazy') })
  return <img {...props} ref={(node) => {
    ref.current = node
    if (typeof forwardedRef === 'function') forwardedRef(node)
    else if (forwardedRef) forwardedRef.current = node
  }} src={(instant ? src : displaySrc) || undefined} loading={loading} />
})

export default CachedImage
