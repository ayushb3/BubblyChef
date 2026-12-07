/*
 * BubblyChef service worker (Kitchen Answers PRD, "Import": Android PWA).
 *
 * What it does: makes the app installable and keeps the app shell (the
 * build's hashed JS/CSS, fonts, icons, mascot art) on the phone so the app
 * opens fast. What it never does: cache a page, an API response, auth, or
 * anything from another origin (the AI service, Supabase). Pages and data
 * always come from the network; when the network is down a page navigation
 * gets the static offline page instead of the browser's dino.
 *
 * Registered only in production builds (components/pwa/ServiceWorkerRegistrar.tsx).
 * Bump VERSION to drop every old cache on the next visit.
 */

const VERSION = 'v1'
const SHELL_CACHE = `bubblychef-shell-${VERSION}`
const OFFLINE_URL = '/offline.html'
const PRECACHE = [OFFLINE_URL, '/icons/icon-192.png', '/icons/icon-512.png']
// Hashed build files pile up across deploys; keep the newest this many.
const MAX_SHELL_ENTRIES = 200

// Same-origin paths whose responses are safe to keep: content-hashed or static.
function isShellAsset(url) {
  return (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/mascot/') ||
    url.pathname === OFFLINE_URL
  )
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('bubblychef-') && k !== SHELL_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

async function trimShellCache() {
  const cache = await caches.open(SHELL_CACHE)
  const keys = await cache.keys()
  const excess = keys.length - MAX_SHELL_ENTRIES
  for (let i = 0; i < excess; i++) {
    if (!keys[i].url.endsWith(OFFLINE_URL)) await cache.delete(keys[i])
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok && response.type === 'basic') {
    const copy = response.clone()
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.put(request, copy))
      .then(trimShellCache)
      .catch(() => {})
  }
  return response
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  // Writes, auth and data are never touched: no respondWith means the browser
  // handles the request exactly as if there were no service worker.
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return

  if (request.mode === 'navigate') {
    // Network only; the offline page is the fallback, never a stale page.
    event.respondWith(
      fetch(request).catch(async () => (await caches.match(OFFLINE_URL)) || Response.error()),
    )
    return
  }

  if (isShellAsset(url)) event.respondWith(cacheFirst(request))
})
