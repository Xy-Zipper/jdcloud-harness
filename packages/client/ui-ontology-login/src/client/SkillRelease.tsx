/** Copyable integration options for one published Skill. */
import { useEffect, useState } from 'react'
import { Button, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { KnowledgeSkill, SkillDeliveryAction } from './knowledge-api.ts'
import { SkillApiKeys } from './SkillApiKeys.tsx'
import { SkillApiDocs } from './SkillApiDocs.tsx'
import css from './Knowledge.module.css'

const channels = [
  ['iframe', 'knowledgeIframe'], ['api', 'knowledgeAPI'],
] as const
type Channel = typeof channels[number][0]
type Copy = PropsLocale<'ontology.login'>

/** Present the active release's integration code and credential controls. */
export function SkillRelease({ skill, busy, issuedKey, pendingKey, keyFailure, onAction, onClearKey, t }: Copy & {
  skill: KnowledgeSkill
  busy: boolean
  issuedKey?: { id: string; value: string } | undefined
  pendingKey?: 'issue-key' | 'revoke-key' | undefined
  keyFailure?: string | undefined
  onClearKey: () => void
  onAction: (action: SkillDeliveryAction, keyId?: string, allowedSites?: string[]) => void
}) {
  const [channel, setChannel] = useState<Channel>('iframe')
  const [showKeys, setShowKeys] = useState(false)
  const [preview, setPreview] = useState<boolean>()
  const [embedKeyId, setEmbedKeyId] = useState('')
  const root = new URL('./', document.baseURI)
  const enabled = skill.delivery?.embedEnabled ?? Boolean(skill.delivery?.embedToken)
  const storedSites = JSON.stringify(skill.delivery?.allowedSites ?? [])
  const [sites, setSites] = useState(storedSites)
  const [invalidSites, setInvalidSites] = useState(false)
  useEffect(() => { setSites(storedSites) }, [storedSites])
  const keys = skill.delivery?.apiKeys ?? []
  const embedKeys = skill.delivery?.embedKeys ?? []
  const availableKeys = embedKeys.filter(key => key.value)
  const selectedKey = availableKeys.find(key => key.id === embedKeyId) ?? (availableKeys.length === 1 ? availableKeys[0] : undefined)
  const apiUrl = new URL(`api/ontology-skill/v1/skills/${skill.id}/`, root)
  // The preview and copied HTML share the selected key's conversation history.
  const iframeUrl = enabled && selectedKey?.value ? new URL('embed', apiUrl) : undefined
  if (iframeUrl && selectedKey?.value) {
    iframeUrl.searchParams.set('keyId', selectedKey.id)
    iframeUrl.hash = new URLSearchParams({ sk: selectedKey.value }).toString()
  }
  const sharedUrl = iframeUrl?.href
  useEffect(() => { setPreview(undefined) }, [sharedUrl])

  return <section className={css.skillCard} aria-label={t('knowledgeRelease')}>
    <header className={css.releaseHeader}>
      <div><h2>{t('knowledgeRelease')}</h2><span>{t('knowledgeVersion', { version: String(skill.version) })}</span></div>
    </header>
    <div className={css.skillActions} aria-label={t('knowledgeChannels')} role="group">
      {channels.map(([id, label]) => <Button key={id} size="sm" variant={channel === id ? 'primary' : 'outline'}
        aria-pressed={channel === id} disabled={busy} onClick={() => { setChannel(id) }}>{t(label)}</Button>)}
    </div>
    {channel === 'api' ? <>
      <div className={css.skillActions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setShowKeys(true) }}>{t('knowledgeManageKeys')}</Button>
        <small>{keys.length === 0 ? t('knowledgeKeyInactive') : t('knowledgeKeyCount', { count: String(keys.length) })}</small>
      </div>
      {showKeys && <SkillApiKeys keys={keys} issued={issuedKey} pending={pendingKey} failure={keyFailure} busy={busy}
        onAction={onAction} onClose={() => { setShowKeys(false); onClearKey() }} t={t} />}
      <SkillApiDocs base={apiUrl} t={t} />
    </> : <>
      <label className={css.field}>{t('knowledgeEmbedSites')}
        <textarea value={sites} rows={2} aria-invalid={invalidSites} onChange={(event) => {
          setInvalidSites(false)
          setSites(event.currentTarget.value)
        }} />
      </label>
      <p className={css.releaseHint}>{t('knowledgePublicHint')}</p>
      {invalidSites && <span role="alert">{t('knowledgeInvalidSites')}</span>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        let value: unknown
        try { value = JSON.parse(sites) } catch { value = undefined }
        if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) { setInvalidSites(true); return }
        onAction('set-embed-sites', undefined, value)
      }}>{t('knowledgeSaveSites')}</Button>
      {availableKeys.length > 0 ? <label className={css.field}>{t('knowledgeEmbedKey')}
        <select value={selectedKey?.id ?? ''} disabled={busy} onChange={(event) => { setEmbedKeyId(event.currentTarget.value) }}>
          <option value="">{t('knowledgeChooseEmbedKey')}</option>
          {availableKeys.map(key => <option key={key.id} value={key.id}>{key.value}</option>)}
        </select>
      </label> : <p className={css.releaseHint}>{t(embedKeys.length ? 'knowledgeRestoreEmbedKey' : 'knowledgeEmbedKeyRequired')}</p>}
      <div className={css.skillActions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { onAction('issue-embed-key') }}>{t('knowledgeCreateEmbedKey')}</Button>
        <Button size="sm" variant="outline" disabled={busy || (!enabled && !embedKeys.length)} onClick={() => {
          onAction(enabled ? 'disable-embed' : 'enable-embed')
        }}>{t(enabled ? 'knowledgeDisableEmbed' : 'knowledgeEnableEmbed')}</Button>
        {sharedUrl && <>
          <Button size="sm" aria-expanded={preview === true} onClick={() => { setPreview(!preview) }}>
            {t(preview ? 'knowledgeClosePreview' : 'knowledgeEmbedPreview')}
          </Button>
          <a className={css.link} href={sharedUrl} target="_blank" rel="noopener" referrerPolicy="origin">{t('knowledgeOpenShared')}</a>
        </>}
      </div>
      {sharedUrl && preview !== undefined && <div hidden={!preview}>
        <iframe className={css.embedPreview} src={sharedUrl} title={t('knowledgeEmbedTitle')} allow="clipboard-write" referrerPolicy="origin" />
      </div>}
      {sharedUrl && <CopyField label={t('knowledgeIframeCode')}
        value={`<iframe src="${sharedUrl}" title="${t('knowledgeEmbedTitle')}" allow="clipboard-write" referrerpolicy="origin" loading="lazy" style="display:block;width:100%;height:100dvh;border:0"></iframe>`}
        t={t} />}
    </>}
  </section>
}

/** Copy a snippet, endpoint, or newly issued key without exposing it to a different entry. */
function CopyField({ label, value, t }: Copy & { label: string; value: string }) {
  const { copied, onCopy } = useClipboardCopy(value)
  return <div className={css.copyField}>
    <label className={css.field}>{label}
      <textarea value={value} rows={4} spellCheck={false} readOnly onFocus={(event) => { event.currentTarget.select() }} />
    </label>
    <Button size="sm" variant="outline" onClick={onCopy} disabled={copied}>{t(copied ? 'knowledgeCopied' : 'knowledgeCopyValue')}</Button>
  </div>
}
