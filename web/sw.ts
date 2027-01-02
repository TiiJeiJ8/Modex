export {}
declare const self: ServiceWorkerGlobalScope
declare const cacheName: string
declare const shell: readonly string[]

const titles: Readonly<Record<string, string>> = { completed: '任务已完成', failed: '任务执行失败', waiting: '任务等待回答', approval: '任务等待审批' }
const english: Readonly<Record<string, string>> = { completed: 'Task completed', failed: 'Task failed', waiting: 'Input needed', approval: 'Approval needed' }
// The asset build prefixes this file with cacheName and the exact static URLs in shell.
const languageKey = '/.modex-language'

self.addEventListener('message', event => {
  const data: unknown = event.data
  if (typeof data !== 'object' || data === null || !('type' in data) || data.type !== 'language') return
  const locale = 'locale' in data && data.locale === 'zh-CN' ? 'zh-CN' : 'en'
  event.waitUntil(caches.open(cacheName).then(cache => cache.put(languageKey, new Response(locale))))
})

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName)
  await cache.addAll(shell.map(path => new Request(path, { cache: 'reload' })))
  await self.skipWaiting()
})()))
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith('modex-shell-') && name !== cacheName) await caches.delete(name)
  }
  await self.clients.claim()
})()))
// With Wi-Fi up and the PC offline, each level of the module graph would wait
// for another network timeout. Use the installed shell after a failed navigation.
let offlineUntil = 0
self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.search || request.headers.has('Range') || !shell.includes(url.pathname)) return
  event.respondWith((async () => {
    const page = request.mode === 'navigate'
    const fallback = () => caches.match(url.pathname, { cacheName }).catch(() => undefined)
    if (!page && Date.now() < offlineUntil) {
      const cached = await fallback()
      if (cached) return cached
    }
    const timeout = page ? 2200 : 5000
    let timer: ReturnType<typeof setTimeout> | undefined
    let signal: AbortSignal
    if (typeof AbortSignal.timeout === 'function') signal = AbortSignal.timeout(timeout)
    else {
      const controller = new AbortController()
      timer = setTimeout(() => controller.abort(), timeout)
      signal = controller.signal
    }
    try {
      const response = await fetch(request, { signal })
      if (page) offlineUntil = response.ok ? 0 : Date.now() + 30000
      // Only installation writes the versioned shell. Never mix releases in the offline copy.
      if (!response.ok) return (await fallback()) || response
      return response
    } catch (error) {
      if (page) offlineUntil = Date.now() + 30000
      const cached = await fallback()
      if (cached) return cached
      if (signal.aborted) return fetch(request)
      throw error
    } finally {
      clearTimeout(timer)
    }
  })())
})
self.addEventListener('push', event => {
  let data: unknown
  try { data = event.data?.json() } catch { return }
  if (typeof data !== 'object' || data === null || !('kind' in data) || typeof data.kind !== 'string' ||
      !Object.prototype.hasOwnProperty.call(titles, data.kind) || !('threadId' in data) || typeof data.threadId !== 'string') return
  const { kind, threadId } = data
  event.waitUntil((async () => {
    const saved = await caches.match(languageKey, { cacheName }).catch(() => undefined)
    const en = await saved?.text() !== 'zh-CN'
    const options: NotificationOptions & { renotify: boolean } = {
      body: en ? 'Tap to open chat' : '点按查看会话', icon: '/icons/modex-192.png',
      badge: '/icons/modex-192.png', tag: threadId, renotify: true, data: { threadId }
    }
    await self.registration.showNotification('Modex · ' + (en ? english : titles)[kind], options)
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const data: unknown = event.notification.data
  if (typeof data !== 'object' || data === null || !('threadId' in data) || typeof data.threadId !== 'string') return
  const { threadId } = data
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const target = windows.find(client => new URL(client.url).pathname === '/')
    if (!target) return self.clients.openWindow('/#thread=' + encodeURIComponent(threadId))
    target.postMessage({ threadId })
    return target.focus()
  })())
})
