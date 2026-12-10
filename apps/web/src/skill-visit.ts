interface SkillVisitState {
  readonly sessionId: string
  readonly name: string
  readonly model: string
  readonly revision: number
}

/** Select the restricted carrier before booting the stock Harness web application. */
export async function enterSkillVisit(rootElement: HTMLElement, visit: string): Promise<void> {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="ontology-skill-visit"]')
  const passwordLogin = meta?.dataset.signIn === 'true'
  if (passwordLogin && window.parent !== window) throw new Error('The standalone login must open in its own page')
  const sites = meta?.dataset.sites?.split(' ').filter(Boolean) ?? []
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
  const fetchVisit = (path: string, init?: RequestInit, revision?: number) => {
    const headers = new Headers(init?.headers)
    headers.delete('authorization')
    headers.set('x-ontology-visit', visit)
    if (revision !== undefined) headers.set('x-ontology-skill-revision', String(revision))
    return originalFetch(new URL(path, root), { ...init, method: 'POST', headers, credentials: login ? 'same-origin' : 'omit', redirect: 'error' })
  }
  const originalFetch = window.fetch.bind(window)
  const login = meta?.dataset.login === 'true'
  // Login tokens are submitted once to the visit and removed from browser history.
  const loginToken = login && !passwordLogin ? new URLSearchParams(location.hash.slice(1)).get('token') : null
  if (login && location.hash !== '') history.replaceState(null, '', location.pathname + location.search)
  // An SK Key fragment retains the existing same-key reload behavior.
  const readKey = () => new URLSearchParams(location.hash.slice(1)).get('sk')
  const skKey = login ? null : readKey()
  if (!passwordLogin) {
    window.addEventListener('hashchange', () => {
      if (login ? new URLSearchParams(location.hash.slice(1)).has('token') : readKey() !== skKey) location.reload()
    })
  }
  const lifetime = new AbortController()
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return
    lifetime.abort()
    void fetchVisit('close', { keepalive: true }).catch(() => undefined)
  })
  const startVisit = (credentials?: object) => fetchVisit('start', credentials === undefined ? undefined : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  })
  let start = await startVisit(login ? loginToken === null ? undefined : { token: loginToken } : skKey === null ? undefined : { skKey })
  if (passwordLogin && !start.ok) {
    start = await (await import('./skill-sign-in.ts')).signInToSkill(rootElement, decodeURIComponent(meta?.dataset.name ?? ''), startVisit)
  }
  if (login && (start.status === 401 || start.status === 403)) throw new Error('Skill login refused', { cause: 'invalid-skill-login' })
  if (start.status === 401) throw new Error('Invalid embed key', { cause: 'invalid-embed-key' })
  if (!start.ok) throw new Error('此 Skill 已停用或当前网站无权嵌入。')
  let state = await start.json() as SkillVisitState
  document.title = state.name
  const publish = (updated: SkillVisitState) => {
    if (updated.revision <= state.revision) return
    state = updated
    document.title = state.name
  }
  /** Do not expose the internal pre-admission response to the generic RPC transport. */
  const refreshResponse = async (response: Response): Promise<boolean> => {
    if (response.status !== 409 || response.headers.get('x-ontology-skill-refresh') !== '1') return false
    publish(await response.json() as SkillVisitState)
    return true
  }
  const requestVisit = async (path: string, init?: RequestInit): Promise<Response> => {
    const response = await fetchVisit(path, init, state.revision)
    return await refreshResponse(response) ? new Response(null, { status: 409 }) : response
  }
  const host = window as Window & {
    __DSH_BROWSER_SESSION_TRANSPORT__?: unknown
    __ONTOLOGY_SKILL_VISIT__?: { readonly sessionId: string; readonly model: string }
    __DSH_TRANSPORT__?: { fetch: typeof fetch; createWebSocket: () => Promise<WebSocket> }
    __DSH_FILE_UPLOAD__?: { fetch: (url: string | URL, init: RequestInit) => Promise<Response> }
  }
  delete host.__DSH_BROWSER_SESSION_TRANSPORT__
  host.__ONTOLOGY_SKILL_VISIT__ = {
    get sessionId() { return state.sessionId }, get model() { return state.model },
  }
  host.__DSH_TRANSPORT__ = {
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
      if (url.href === new URL('plugins/events', document.baseURI).href && init?.method === 'GET') {
        return originalFetch(url, { ...init, credentials: 'omit', redirect: 'error' })
      }
      if (url.origin !== root.origin || init?.method !== 'POST' || !init.body) return Promise.resolve(new Response(null, { status: 403 }))
      const envelope = JSON.parse(String(init.body)) as { rpcId: string; method: string }
      const response = await fetchVisit('rpc', init, state.revision)
      if (!(await refreshResponse(response))) return response
      if (envelope.method === 'session/prompt') {
        // The server refused this request before admission. Preserve its Session, request ID and attachments.
        const retried = await fetchVisit('rpc', init, state.revision)
        if (!(await refreshResponse(retried))) return retried
      }
      return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: {
        code: 'ontology/authorization-changed', message: '数据权限已更新，请在当前会话重新发送。', details: { resolution: 'retry' },
      } } })
    },
    async createWebSocket() {
      // Revalidate the visit before reconnecting its live streams.
      const update = await fetchVisit('refresh', { signal: lifetime.signal })
      if (!update.ok) throw new Error('Skill access is unavailable')
      publish(await update.json() as SkillVisitState)
      const url = new URL('stream', root)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return new WebSocket(url, 'skill.' + visit)
    },
  }
  host.__DSH_FILE_UPLOAD__ = { fetch: (url, init) => requestVisit('upload' + new URL(url, document.baseURI).search, init) }
  // Other plugins may use raw HTTP. A shared page can load assets but cannot reuse the workbench's API identity.
  const sourceUrl = new URL('source', root).href
  const sessionArchive = new URL('api/session.export', document.baseURI)
  const sessionMarkdown = new URL('api/session.markdown', document.baseURI)
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
    if (url.href === sourceUrl && init?.method === 'POST') return requestVisit('source', init)
    // Route only the two Session export reads through the verified Skill visit.
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (url.origin === root.origin && method.toUpperCase() === 'GET') {
      const format = url.pathname === sessionArchive.pathname ? 'zip' : url.pathname === sessionMarkdown.pathname ? 'markdown' : undefined
      if (format !== undefined) {
        const query = new URLSearchParams({ format, sessionId: url.searchParams.get('sessionId') ?? '' })
        const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
        return requestVisit(`export?${query}`, { signal })
      }
    }
    if (url.pathname.includes('/api/')) return Promise.resolve(new Response(null, { status: 403 }))
    return originalFetch(input, init)
  }
}
