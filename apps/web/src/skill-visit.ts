/** Select the restricted carrier before booting the stock Harness web application. */
export async function enterSkillVisit(visit: string): Promise<void> {
  const sites = document.querySelector<HTMLMetaElement>('meta[name="ontology-skill-visit"]')?.dataset.sites?.split(' ').filter(Boolean) ?? []
  if (sites.length && window.parent !== window) {
    const ancestors = Array.from(location.ancestorOrigins ?? [])
    if (!ancestors.length && window.parent !== window.top) throw new Error('Unverified embedding website')
    for (const origin of ancestors.length ? ancestors : [document.referrer]) {
      const url = new URL(origin)
      const host = url.hostname.toLowerCase().replace(/\.$/u, '')
      const port = url.port || (url.protocol === 'https:' ? '443' : '80')
      if (!['http:', 'https:'].includes(url.protocol) || (!sites.includes(host) && !sites.includes(host + ':' + port))) throw new Error('Unavailable on this website')
    }
  }
  const root = new URL('api/ontology-skill/v1/visit/', document.baseURI)
  const fetchVisit = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.delete('authorization')
    headers.set('x-ontology-visit', visit)
    return originalFetch(new URL(path, root), { ...init, method: 'POST', headers, credentials: 'omit', redirect: 'error' })
  }
  const originalFetch = window.fetch.bind(window)
  // A fragment survives reloads without sending the key in navigation URLs or referrers.
  const readKey = () => new URLSearchParams(location.hash.slice(1)).get('sk')
  const skKey = readKey()
  window.addEventListener('hashchange', () => {
    if (readKey() !== skKey) location.reload()
  })
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) void fetchVisit('close', { keepalive: true }).catch(() => undefined)
  })
  const start = await fetchVisit('start', skKey === null ? undefined : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skKey }),
  })
  if (start.status === 401) throw new Error('Invalid embed key', { cause: 'invalid-embed-key' })
  if (!start.ok) throw new Error('此 Skill 已停用或当前网站无权嵌入。')
  const { sessionId, name, model } = await start.json() as { sessionId: string; name: string; model: string }
  document.title = name
  const host = window as Window & {
    __DSH_BROWSER_SESSION_TRANSPORT__?: unknown
    __ONTOLOGY_SKILL_VISIT__?: { sessionId: string; model: string }
    __DSH_TRANSPORT__?: { fetch: typeof fetch; createWebSocket: () => WebSocket }
    __DSH_FILE_UPLOAD__?: { fetch: (url: string | URL, init: RequestInit) => Promise<Response> }
  }
  delete host.__DSH_BROWSER_SESSION_TRANSPORT__
  host.__ONTOLOGY_SKILL_VISIT__ = { sessionId, model }
  host.__DSH_TRANSPORT__ = {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
      if (url.href === new URL('plugins/events', document.baseURI).href && init?.method === 'GET') {
        return originalFetch(url, { ...init, credentials: 'omit', redirect: 'error' })
      }
      if (url.origin !== root.origin || init?.method !== 'POST' || !init.body) return Promise.resolve(new Response(null, { status: 403 }))
      return fetchVisit('rpc', init)
    },
    createWebSocket() {
      const url = new URL('stream', root)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return new WebSocket(url, 'skill.' + visit)
    },
  }
  host.__DSH_FILE_UPLOAD__ = { fetch: (url, init) => fetchVisit('upload' + new URL(url, document.baseURI).search, init) }
  // Other plugins may use raw HTTP. A shared page can load assets but cannot reuse the workbench's API identity.
  const sourceUrl = new URL('source', root).href
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
    if (url.href === sourceUrl && init?.method === 'POST') return fetchVisit('source', init)
    if (url.pathname.includes('/api/')) return Promise.resolve(new Response(null, { status: 403 }))
    return originalFetch(input, init)
  }
}
