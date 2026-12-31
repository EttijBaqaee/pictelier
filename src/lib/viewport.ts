const VIEWPORT_CONTENT = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover'

function shouldUseIosRubberBandGuard() {
  const platform = navigator.platform || ''
  const userAgent = navigator.userAgent || ''
  const hasTouch = navigator.maxTouchPoints > 0
  const isAppleMobile = /iPhone|iPad|iPod/i.test(userAgent)
    || (platform === 'MacIntel' && hasTouch)
  const isWebKit = /AppleWebKit/i.test(userAgent) && !/Chrome|Chromium|CriOS|EdgA?|OPR|SamsungBrowser/i.test(userAgent)

  return hasTouch && isAppleMobile && isWebKit
}

function isInsideLightbox(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('[data-lightbox-root]'))
}

function findScrollableAncestor(target: EventTarget | null) {
  let node = target instanceof Element ? target : null
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node)
    const overflowY = style.overflowY
    if (node instanceof HTMLElement && (overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
      return node
    }
    node = node.parentElement
  }
  return document.scrollingElement as HTMLElement | null
}

// The gallery scrolls independently of the document. Handle a deliberate pull
// here rather than depending on scroll chaining to the browser or WebView.
export function bindGalleryRefresh(gallery: HTMLElement, show: (ready: boolean | null) => void, canRefresh: () => boolean) {
  const threshold = 96
  let start: Touch | null = null
  let ready = false

  const allowed = () => gallery.scrollTop <= 0 && canRefresh() && document.body.style.overflow !== 'hidden'
    && !document.querySelector('dialog[open], [aria-modal="true"], [data-lightbox-root], .select-menu-surface')

  function cancel() {
    if (!start) return
    start = null
    ready = false
    gallery.removeEventListener('touchmove', move)
    show(null)
  }

  function begin(event: TouchEvent) {
    cancel()
    if (event.defaultPrevented || event.touches.length !== 1 || !allowed()) return
    const target = event.target
    if (!(target instanceof Element) || target.closest('input, textarea, select, [contenteditable], [role="slider"], video')) return
    const scroller = findScrollableAncestor(target)
    if (scroller !== gallery && scroller !== document.scrollingElement) return
    start = event.touches[0]
    gallery.addEventListener('touchmove', move, { passive: false })
  }

  function move(event: TouchEvent) {
    if (!start || event.defaultPrevented || event.touches.length !== 1 || gallery.scrollTop > 0) return cancel()
    const touch = event.touches[0]
    const dx = Math.abs(touch.clientX - start.clientX)
    const dy = touch.clientY - start.clientY
    if (touch.identifier !== start.identifier || dy < -5 || (dx > 8 && dx > dy * 0.7)) return cancel()
    if (dy > dx && event.cancelable) event.preventDefault()
    ready = dy >= threshold
    show(dy > 12 ? ready : null)
  }

  function end(event: TouchEvent) {
    const touch = event.changedTouches[0]
    const refresh = start && ready && !event.defaultPrevented && !event.touches.length && touch?.identifier === start.identifier
      && touch.clientY - start.clientY >= threshold
      && Math.abs(touch.clientX - start.clientX) <= (touch.clientY - start.clientY) * 0.7 && allowed()
    cancel()
    if (refresh) window.location.reload()
  }

  gallery.addEventListener('touchstart', begin, { passive: true })
  gallery.addEventListener('touchend', end)
  gallery.addEventListener('touchcancel', cancel)
  document.addEventListener('visibilitychange', cancel)
  return () => {
    cancel()
    gallery.removeEventListener('touchstart', begin)
    gallery.removeEventListener('touchend', end)
    gallery.removeEventListener('touchcancel', cancel)
    document.removeEventListener('visibilitychange', cancel)
  }
}

export function installMobileViewportGuards() {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (viewport) viewport.content = VIEWPORT_CONTENT

  const useIosRubberBandGuard = shouldUseIosRubberBandGuard()
  if (!useIosRubberBandGuard) return

  const preventPageGesture = (event: Event) => {
    if (!isInsideLightbox(event.target)) event.preventDefault()
  }

  const preventMultiTouchPageZoom = (event: TouchEvent) => {
    if (event.touches.length > 1 && !isInsideLightbox(event.target)) event.preventDefault()
  }

  const overscrollTouch = {
    startY: 0,
    scrollable: null as HTMLElement | null,
  }

  const rememberTouchStart = (event: TouchEvent) => {
    if (!useIosRubberBandGuard) return
    if (isInsideLightbox(event.target) || event.touches.length !== 1) return
    overscrollTouch.startY = event.touches[0]?.clientY ?? 0
    overscrollTouch.scrollable = findScrollableAncestor(event.target)
  }

  const preventPageRubberBand = (event: TouchEvent) => {
    if (event.defaultPrevented) return
    if (isInsideLightbox(event.target) || event.touches.length !== 1) return

    const currentY = event.touches[0]?.clientY ?? overscrollTouch.startY
    const deltaY = currentY - overscrollTouch.startY
    const scrollable = overscrollTouch.scrollable ?? findScrollableAncestor(event.target)
    if (!scrollable) return

    const maxScrollTop = Math.max(0, scrollable.scrollHeight - scrollable.clientHeight)
    const scrollTop = scrollable.scrollTop
    const pullingDownAtTop = scrollTop <= 0 && deltaY > 0
    const pullingUpAtBottom = scrollTop >= maxScrollTop - 1 && deltaY < 0

    if (pullingDownAtTop || pullingUpAtBottom) {
      event.preventDefault()
    }
  }

  document.addEventListener('gesturestart', preventPageGesture, { passive: false })
  document.addEventListener('gesturechange', preventPageGesture, { passive: false })
  document.addEventListener('touchstart', rememberTouchStart, { passive: true })
  document.addEventListener('touchmove', preventPageRubberBand, { passive: false })
  document.addEventListener('touchmove', preventMultiTouchPageZoom, { passive: false })
}
