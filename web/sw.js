const titles = { completed: '任务已完成', failed: '任务执行失败', waiting: '任务等待回答', approval: '任务等待审批' }
const english = { completed: 'Task completed', failed: 'Task failed', waiting: 'Input needed', approval: 'Approval needed' }
// The asset build prefixes this file with cacheName and the exact static URLs in shell.
const languageKey = '/.modex-language'

self.addEventListener('message', event => {
  if (event.data?.type !== 'language') return
  const locale = event.data.locale === 'zh-CN' ? 'zh-CN' : 'en'
  event.waitUntil(caches.open(cacheName).then(cache => cache.put(languageKey, new Response(locale))))
})

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName)
  await cache.addAll(shell)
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
    if (!page && Date.now() < offlineUntil) {
      const cached = await caches.match(url.pathname, { cacheName })
      if (cached) return cached
    }
    let response
    try {
      response = await fetch(request, { signal: AbortSignal.timeout(page ? 2200 : 5000) })
      if (page) offlineUntil = 0
    } catch (error) {
      if (page) offlineUntil = Date.now() + 30000
      const cached = await caches.match(url.pathname, { cacheName })
      if (cached) return cached
      if (error.name === 'TimeoutError') return fetch(request)
      throw error
    }
    if (response.ok && response.type === 'basic') {
      const copy = response.clone()
      event.waitUntil(caches.open(cacheName).then(cache => cache.put(url.pathname, copy)).catch(() => {}))
    }
    return response
  })())
})
self.addEventListener('push', event => {
  const { kind, threadId } = event.data.json()
  if (!titles[kind] || typeof threadId !== 'string') return
  event.waitUntil((async () => {
    const saved = await caches.match(languageKey, { cacheName }).catch(() => undefined)
    const en = await saved?.text() !== 'zh-CN'
    await self.registration.showNotification('Modex · ' + (en ? english : titles)[kind], {
      body: en ? 'Tap to open chat' : '点按查看会话', tag: threadId, data: { threadId }
    })
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const { threadId } = event.notification.data
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const target = windows.find(client => new URL(client.url).pathname === '/')
    if (!target) return self.clients.openWindow('/#thread=' + encodeURIComponent(threadId))
    target.postMessage({ threadId })
    return target.focus()
  })())
})
