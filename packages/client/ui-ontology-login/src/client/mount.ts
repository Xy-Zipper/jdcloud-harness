/** Ontology Remote mount and root-slot login lifecycle. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-ontology-auth-controller/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { PdfExcerptLocator } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {
  OntologyAuthStatus,
  OntologyModelingContext,
  OntologyProjectContext,
  OntologyRuntimeContext,
  OntologyRuntimeIdentity,
  OntologyRuntimeSessionTransfer,
} from '@deepseek-ai/dsh-api-ontology-auth-controller/types'
import { AccountSeat, type OntologyAccountInjected } from './AccountSeat.tsx'
import { OntologyBrandMark, OntologyBrandName } from './Brand.tsx'
import { EmbeddedSessionPage } from './EmbeddedSessionPage.tsx'
import { LoginPage, type OntologyLoginInjected } from './LoginPage.tsx'
import { en, NS, zh } from './locales.ts'
import { installModelingConversation } from './modeling.ts'
import { installKnowledgeCitations } from './knowledge-turn.tsx'
import { PublishedKnowledgeSkill } from './KnowledgeSkills.tsx'
import { installPermissionNotices } from './permission-turn.tsx'
import { installSkillNavigation, ontologySkillPanel } from './SkillNavigation.tsx'

const AUTH_LOGIN_RECORD_PREFIX = 'ontology-auth-controller/login-'
const BRAND_PRIORITY = -10
const SESSION_MESSAGE_VERSION = 1

interface RuntimeSessionMessage {
  readonly type: 'ontology/runtime-session'
  readonly version: 1
  readonly nonce: string
  readonly session: OntologyRuntimeSessionTransfer
  readonly context?: OntologyProjectContext
}

/** Match an authenticated browser view by account, project, and assistant mode. */
function authenticatedViewScope(status: OntologyAuthStatus): string | undefined {
  return status.authenticated
    ? JSON.stringify([status.baseUrl, status.user.userId, status.context?.projectId, status.context?.mode])
    : undefined
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Ontology authentication-page copy. */
    'ontology.login': import('./locales.ts').OntologyLoginKey
  }
}

/** Services required after the generated Ontology Remote namespace is mounted. */
export const uiInject = ['remote', 'remote.ontologyAuth', 'slots', 'locale', 'uiWorkspace', 'uiConversation']

/** Install Ontology occupants ahead of generic and official brand fallbacks. */
function installOntologyBrand(ctx: ClientContext): () => void {
  const disposeSidebar = ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark', priority: BRAND_PRIORITY }, OntologyBrandMark)
      yield ctx.slots.register({
        name: 'sidebar.brand.name',
        priority: BRAND_PRIORITY,
        locale: NS,
      }, OntologyBrandName)
    }))
  const disposeHero = ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
    priority: BRAND_PRIORITY,
  }, OntologyBrandMark))
  return () => {
    disposeHero()
    disposeSidebar()
  }
}

/** Import one Runtime Session only from the exact page that embedded this Harness document. */
function installRuntimeSessionBridge(
  ctx: ClientContext,
  applyStatus: (status: OntologyAuthStatus, resetSelection?: boolean) => void,
  parentOrigin: string | undefined,
): () => void {
  if (parentOrigin === undefined) return () => undefined
  let active = true
  let handledNonce: string | undefined
  const handleMessage = (event: MessageEvent<unknown>): void => {
    if (!active || event.source !== window.parent || event.origin !== parentOrigin) return
    const message = readRuntimeSessionMessage(event.data)
    if (message === undefined || message.nonce === handledNonce) return
    handledNonce = message.nonce
    const session = message.context === undefined
      ? message.session
      : { ...message.session, context: message.context }
    void ctx.remote.ontologyAuth.importSession(session).then((result) => {
      if (!active) return
      const context = result.ok && result.value.authenticated ? result.value.context : undefined
      const accepted = result.ok && (message.context === undefined
        || (context?.projectId === message.context.projectId && context.mode === message.context.mode))
      if (accepted) {
        applyStatus(result.value, result.value.preserveSelection !== true)
      }
      window.parent.postMessage({
        type: 'ontology/runtime-session-result',
        version: SESSION_MESSAGE_VERSION,
        nonce: message.nonce,
        ok: accepted,
        ...(accepted && context !== undefined
          ? { projectId: context.projectId, mode: context.mode }
          : {}),
      }, parentOrigin)
    })
  }
  window.addEventListener('message', handleMessage)
  window.parent.postMessage({
    type: 'ontology/runtime-session-ready',
    version: SESSION_MESSAGE_VERSION,
  }, parentOrigin)
  return () => {
    active = false
    window.removeEventListener('message', handleMessage)
  }
}

/** Resolve the exact embedding origin used by the Runtime Session bridge. */
function resolveParentOrigin(): string | undefined {
  if (window.parent === window || document.referrer === '') return undefined
  try {
    return new URL(document.referrer).origin
  } catch {
    return undefined
  }
}

/** Validate the token-bearing payload at the browser message boundary. */
function readRuntimeSessionMessage(value: unknown): RuntimeSessionMessage | undefined {
  if (!isRecord(value)
    || value.type !== 'ontology/runtime-session'
    || value.version !== SESSION_MESSAGE_VERSION) return undefined
  const nonce = nonEmptyString(value.nonce)
  const session = readRuntimeSession(value.session)
  const context = value.context === undefined ? undefined : readModelingContext(value.context)
  if (nonce === undefined || session === undefined
    || (value.context !== undefined && context === undefined)) return undefined
  return {
    type: 'ontology/runtime-session', version: SESSION_MESSAGE_VERSION, nonce, session,
    ...(context === undefined ? {} : { context }),
  }
}

/** Validate the management page's selected Project before importing it into the Host. */
function readModelingContext(value: unknown): OntologyProjectContext | undefined {
  if (!isRecord(value) || (value.mode !== 'modeling' && value.mode !== 'runtime')) return undefined
  const projectId = nonEmptyString(value.projectId)
  const projectName = nonEmptyString(value.projectName)
  return projectId === undefined || projectName === undefined
    ? undefined
    : { projectId, projectName, mode: value.mode }
}

/** Validate Runtime tokens and identity without retaining the incoming message object. */
function readRuntimeSession(value: unknown): OntologyRuntimeSessionTransfer | undefined {
  if (!isRecord(value)) return undefined
  const accessToken = nonEmptyString(value.accessToken)
  const accessTokenExpiresAt = timestamp(value.accessTokenExpiresAt)
  const refreshToken = nonEmptyString(value.refreshToken)
  const refreshTokenExpiresAt = timestamp(value.refreshTokenExpiresAt)
  const user = readRuntimeIdentity(value.user)
  if (accessToken === undefined || accessTokenExpiresAt === undefined
    || refreshToken === undefined || refreshTokenExpiresAt === undefined || user === undefined) return undefined
  return { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt, user }
}

/** Validate the identity snapshot paired with transferred Runtime tokens. */
function readRuntimeIdentity(value: unknown): OntologyRuntimeIdentity | undefined {
  if (!isRecord(value)) return undefined
  const userId = nonEmptyString(value.userId)
  const username = nonEmptyString(value.username)
  const displayName = nonEmptyString(value.displayName)
  const accountType = value.accountType
  const authorizationVersion = nonEmptyString(value.authorizationVersion)
  if (userId === undefined || username === undefined || displayName === undefined
    || (accountType !== 'admin' && accountType !== 'member') || authorizationVersion === undefined) return undefined
  return { userId, username, displayName, accountType, authorizationVersion }
}

/** Identify one non-array message record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read one required non-empty string. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read one required RFC 3339-compatible timestamp. */
function timestamp(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  return text !== undefined && Number.isFinite(Date.parse(text)) ? text : undefined
}

/**
 * Install the guarded root and react to current-browser credential changes.
 * @param ctx - Client context carrying Remote, slot, locale, and Workspace services.
 */
export function installOntologyLoginUi(ctx: ClientContext): void {
  const parameters = new URLSearchParams(window.location.search)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-ontology-login: dictionaries')
  // The document preview plugin loads its PDF worker only when a citation needs text lookup.
  const locatePage: PdfExcerptLocator = async (data, prose, signal, position) => ctx.get('pdfExcerptLocator')?.(data, prose, signal, position)
  const visitor = (window as Window & { __ONTOLOGY_SKILL_VISIT__?: {
    readonly sessionId: string
    readonly model: string
  } }).__ONTOLOGY_SKILL_VISIT__
  if (visitor !== undefined) {
    // Let the normal AppFrame, Chat, native composer and workspace navigation own this page.
    installKnowledgeCitations(ctx, false, locatePage, true)
    installPermissionNotices(ctx)
    ctx.effect(() => installOntologyBrand(ctx))
    ctx.inject(['sidebarRightTabs'], (scope) => {
      // A published conversation cannot open terminal tabs through the guide or a shortcut.
      scope.effect(() => scope.sidebarRightTabs.registerAvailabilityFilter(kind => kind !== 'terminal'))
    })
    ctx.slots.inject('conversation.input.model', () => ctx.slots.register({
      name: 'conversation.input.model', priority: -100,
      inject: () => ({ modelName: visitor.model }),
    }, ({ modelName }: { modelName: string }) => modelName))
    ctx.inject(['sessions'], (scope) => {
      let opened: string | undefined
      const select = () => {
        const id = scope.sessions.list.getSnapshot().ids.find(id => id === visitor.sessionId)
        if (id !== undefined && opened !== id) { opened = id; scope.uiWorkspace.openSession(id) }
      }
      scope.effect(() => scope.sessions.list.subscribe(select))
      select()
    })
    return
  }
  let active = true
  let disposeGate: (() => void) | undefined
  let disposeAccount: (() => void) | undefined
  let disposeSkillNavigation: (() => void) | undefined
  let accountSignature: string | undefined
  let viewScope: string | undefined
  let disposeModeling: (() => void) | undefined
  let disposeSkill: (() => void) | undefined
  let skillOwner: string | undefined
  let modelingKey: string | undefined
  const skillProject = createSnapshotStore<OntologyRuntimeContext | undefined>(undefined)
  const embedded = window.parent !== window
  const parentOrigin = resolveParentOrigin()
  const skillParameter = parameters.get('knowledgeSkill')
  const knowledgeSkill = skillParameter === null ? undefined : /^ks_[a-zA-Z0-9-]+$/u.test(skillParameter) ? skillParameter : 'ks_invalid'
  const modeling = embedded && knowledgeSkill === undefined && parameters.get('ontologyEmbed') === '1'
  const resetIdentityView = (): void => {
    // Token rotation preserves an open modeling Session; a new identity or Project prepares its own selection.
    if (active && (!modeling || modelingKey === undefined)) ctx.uiWorkspace.clearSelection()
  }

  const hideGate = (): void => {
    disposeGate?.()
    disposeGate = undefined
  }

  const hideAccount = (): void => {
    disposeSkillNavigation?.()
    disposeSkillNavigation = undefined
    disposeAccount?.()
    disposeAccount = undefined
    accountSignature = undefined
  }

  const hideModeling = (): void => {
    disposeModeling?.()
    disposeModeling = undefined
    modelingKey = undefined
  }

  const showModeling = (
    status: Extract<OntologyAuthStatus, { readonly authenticated: true }>,
    context: OntologyModelingContext,
    origin: string,
  ): void => {
    const key = `${status.user.userId}\0${context.projectId}`
    if (modelingKey === key) return
    hideModeling()
    ctx.uiWorkspace.clearSelection()
    modelingKey = key
    const fiber = ctx.inject(['sessions', 'workspaces'], modelingCtx =>
      installModelingConversation(modelingCtx, context, origin))
    disposeModeling = () => { void fiber.dispose() }
  }

  const showAccount = (status: Extract<OntologyAuthStatus, { readonly authenticated: true }>): void => {
    if (!active) return
    const signature = JSON.stringify([status.baseUrl, status.user])
    // Keep the current Skill page across matching authentication notifications.
    if (accountSignature === signature) return
    hideAccount()
    accountSignature = signature
    const injected: OntologyAccountInjected = {
      status,
      logout: async () => {
        const result = await ctx.remote.ontologyAuth.logout()
        if (!result.ok) return { ok: false, error: result.error.message }
        applyStatus(result.value, true)
        return { ok: true }
      },
    }
    disposeAccount = ctx.slots.inject('sidebar.account', () => ctx.slots.register({
      name: 'sidebar.account',
      locale: NS,
      inject: () => injected,
    }, AccountSeat))
    disposeSkillNavigation = installSkillNavigation(ctx, status.user.accountType === 'admin', skillProject)
  }

  const hideSkill = (): void => {
    disposeSkill?.()
    disposeSkill = undefined
    skillOwner = undefined
  }

  const showSkill = (id: string, owner: string): void => {
    if (skillOwner === owner) return
    hideSkill()
    skillOwner = owner
    disposeSkill = ctx.slots.register({
      name: 'root', priority: -100, locale: NS,
      inject: () => ({
        id,
        locatePage,
        logout: async () => {
          const result = await ctx.remote.ontologyAuth.logout()
          if (!result.ok) throw new Error(result.error.message)
          applyStatus(result.value, true)
        },
      }),
    }, PublishedKnowledgeSkill)
  }

  const applyStatus = (status: OntologyAuthStatus, resetSelection = false): void => {
    if (!active) return
    skillProject.set(status.authenticated && status.context?.mode === 'runtime' ? status.context : undefined)
    // Replacing a token in the same scope preserves the workspace's saved conversation.
    const nextScope = authenticatedViewScope(status)
    if (resetSelection || (viewScope !== undefined && viewScope !== nextScope)) {
      const layout = ctx.get('layout')
      // The validated project scope changes while the same administrator continues editing Skills.
      const keepSkills = status.authenticated && accountSignature === JSON.stringify([status.baseUrl, status.user])
        && layout?.panelInfo.getSnapshot().activePanelId === ontologySkillPanel
      resetIdentityView()
      if (keepSkills) layout.selectPanel(ontologySkillPanel)
    }
    viewScope = nextScope
    if (status.authenticated) {
      if (knowledgeSkill !== undefined) {
        hideGate()
        hideAccount()
        hideModeling()
        showSkill(knowledgeSkill, status.user.userId)
        return
      }
      if (modeling && (parentOrigin === undefined || status.context?.mode !== 'modeling')) {
        hideAccount()
        hideModeling()
        showGate()
        return
      }
      hideGate()
      if (modeling && parentOrigin !== undefined && status.context?.mode === 'modeling') {
        hideAccount()
        showModeling(status, status.context, parentOrigin)
      } else {
        hideModeling()
        showAccount(status)
      }
      return
    }
    hideSkill()
    hideModeling()
    if (modeling) ctx.uiWorkspace.clearSelection()
    hideAccount()
    showGate()
  }

  const showGate = (): void => {
    if (!active || disposeGate !== undefined) return
    const registration = {
      name: 'root' as const,
      priority: -100,
      locale: NS,
    } as const
    if (embedded && knowledgeSkill === undefined) {
      disposeGate = ctx.slots.register(registration, EmbeddedSessionPage)
      return
    }
    const injected: OntologyLoginInjected = {
      initialize: async () => {
        const result = await ctx.remote.ontologyAuth.status()
        if (!result.ok) return { ok: false, error: result.error.message }
        if (active) applyStatus(result.value)
        return { ok: true, authenticated: result.value.authenticated }
      },
      login: async (request) => {
        const result = await ctx.remote.ontologyAuth.login(request)
        if (!result.ok) return { ok: false, error: result.error.message }
        if (!active) return { ok: true }
        applyStatus(result.value, true)
        return { ok: true }
      },
    }
    disposeGate = ctx.slots.register({
      ...registration,
      inject: () => injected,
    }, LoginPage)
  }

  const refresh = async (): Promise<void> => {
    // Wait for the verified parent handshake on a newly loaded embedded page.
    const scope = viewScope
    if (!active || (embedded && knowledgeSkill === undefined && scope === undefined)) return
    const result = await ctx.remote.ontologyAuth.status()
    if (result.ok && viewScope === scope) applyStatus(result.value, scope === undefined)
  }

  ctx.effect(() => installOntologyBrand(ctx), 'ui-ontology-login: Ontology brand')
  installKnowledgeCitations(ctx, modeling, locatePage)
  if (!modeling && knowledgeSkill === undefined) installPermissionNotices(ctx, parentOrigin)
  ctx.effect(() => {
    const offRecord = ctx.remote.$on('credentials/record-updated', (key) => {
      // Resource ownership grants share the controller namespace but do not
      // change the current browser login or invalidate its selected Session.
      if (!active || !String(key).startsWith(AUTH_LOGIN_RECORD_PREFIX)) return
      void refresh()
    })
    showGate()
    return () => {
      active = false
      offRecord()
      hideGate()
      hideAccount()
      hideModeling()
      hideSkill()
    }
  }, 'ui-ontology-login: authentication gate')
  ctx.effect(
    () => installRuntimeSessionBridge(ctx, applyStatus, parentOrigin),
    'ui-ontology-login: embedded Runtime Session bridge',
  )
}
