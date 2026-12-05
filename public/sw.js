const SCRIPT_PARAMS = new URL(self.location.href).searchParams
const VERSION = SCRIPT_PARAMS.get('v') || 'dev'
const CACHE_PREFIX = 'pictelier-public-v2'
const BASE_PATH = new URL(self.registration.scope).pathname.replace(/\/$/, '')
const CACHE_NAME = `${CACHE_PREFIX}-${encodeURIComponent(BASE_PATH)}-${VERSION}-icons-v1`
const API_BASE_PATH = SCRIPT_PARAMS.get('api') ?? BASE_PATH
const MEDIA_BASE_PATH = SCRIPT_PARAMS.get('media') ?? BASE_PATH
const HEALTH_BASE_PATH = SCRIPT_PARAMS.get('health') ?? BASE_PATH
const ASSETS_BASE_PATH = SCRIPT_PARAMS.get('assets') ?? BASE_PATH
const PUBLIC_FILES = ['manifest.webmanifest', 'pwa-icon.svg', 'favicon.ico', 'apple-touch-icon.png', 'pwa-icon-192.png', 'pwa-icon-512.png', 'pwa-icon-maskable-512.png']
const APP_SHELL = PUBLIC_FILES.map((name) => `./${name}`)

function isProtected(url) {
  return url.pathname === `${API_BASE_PATH}/api` || url.pathname.startsWith(`${API_BASE_PATH}/api/`)
    || url.pathname.startsWith(`${MEDIA_BASE_PATH}/media/`)
    || url.pathname.includes('/references/')
    || url.pathname === `${HEALTH_BASE_PATH}/health`
}
function isPublicAsset(url) {
  return url.pathname.startsWith(`${ASSETS_BASE_PATH}/assets/`)
    || PUBLIC_FILES.some((name) => url.pathname === `${BASE_PATH}/${name}`)
}
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)))
  self.skipWaiting()
})
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) =>
    /^gpt-image-playground-(?!videos|private-)/.test(key)
    || (key.startsWith(`${CACHE_PREFIX}-${encodeURIComponent(BASE_PATH)}-`) && key !== CACHE_NAME),
  ).map((key) => caches.delete(key)))).then(() => self.clients.claim()))
})
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting()
})
self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (isProtected(url)) {
    event.respondWith(fetch(request, { cache: 'no-store' }))
    return
  }
  const isShell = request.mode === 'navigate' && (url.pathname === BASE_PATH || url.pathname === `${BASE_PATH}/` || url.pathname === `${BASE_PATH}/index.html`)
  if (!isShell && !isPublicAsset(url)) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    if (!isShell) {
      const cached = await cache.match(request)
      if (cached) return cached
    }
    try {
      const response = await fetch(request)
      if (response.ok && response.type !== 'opaque' && !response.headers.get('cache-control')?.includes('no-store')) {
        event.waitUntil(cache.put(request, response.clone()).catch(() => {}))
      }
      return response
    } catch (error) {
      const cached = await cache.match(request)
      if (cached) return cached
      throw error
    }
  })())
})
