import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent } from 'react'
import type {
  SkillEntry,
  SkillInstallContent,
  SkillInstallInvalidReason,
  SkillInstallScope,
  SkillManagedEntry,
  SkillManagedScope,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  Button,
  Checkbox,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSkillOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  Modal,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SkillKey } from './locales.ts'
import { NS } from './locales.ts'
import { readSkillUpload, selectDroppedSkills, selectSkillDirectories, selectZipFiles } from './skill-upload-selection.ts'
import type { SkillUpload, UploadSelection } from './skill-upload-selection.ts'
import css from './SkillPicker.module.css'

/** Browser-safe result of installing one workspace skill. */
export type SkillInstallOutcome =
  | { readonly ok: true; readonly skill: SkillEntry }
  | {
    readonly ok: false
    readonly error: {
      readonly code: string
      readonly reason?: SkillInstallInvalidReason
    }
  }

/** Browser-safe result of deleting one account-managed Skill. */
export type SkillDeleteOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: { readonly code: string } }

/** Catalog metadata and account-authorized install targets returned by the Host. */
export interface SkillPickerCatalog {
  readonly skills: readonly SkillEntry[]
  readonly installScopes: readonly SkillInstallScope[]
  readonly managedSkills: readonly SkillManagedEntry[]
}

/** Business operations injected by the ui-skill slot registration. */
export interface SkillPickerInjected {
  /** Whether the addressed Session supports direct human skill invocation. */
  readonly available: boolean
  /** Load the user-invocable catalog for the current Session. */
  readonly loadCatalog: () => Promise<SkillPickerCatalog>
  /** Install one complete Skill folder in an authorized persistent target. */
  readonly installSkill: (
    scope: SkillInstallScope,
    content: SkillInstallContent,
  ) => Promise<SkillInstallOutcome>
  /** Delete one personal Skill, or one built-in Skill for an administrator. */
  readonly deleteSkill: (scope: SkillManagedScope, name: string) => Promise<SkillDeleteOutcome>
}

/** Complete props supplied by the Conversation slot, ui-skill, and locale registry. */
export type SkillPickerProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<SkillPickerInjected>
  & PropsLocale<typeof NS>

/** Props supplied by the root settings section. */
export type SkillSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & InjectFace<SkillPickerInjected>
  & PropsLocale<typeof NS>

/** Props used by the visual skill picker independently of Slot runtime metadata. */
export type SkillPickerViewProps = SkillPickerInjected & {
  readonly t: SkillPickerProps['t']
} & (
  | {
    readonly surface?: 'composer'
    readonly inputActions: SkillPickerProps['inputActions']
  }
  | {
    readonly surface: 'settings'
    readonly inputActions?: never
  }
)

function mergeSkill(catalog: readonly SkillEntry[], installed: SkillEntry): readonly SkillEntry[] {
  return [...catalog.filter(skill => skill.name !== installed.name), installed]
    .sort((left, right) => left.name.localeCompare(right.name))
}

function invalidReasonKey(reason: SkillInstallInvalidReason | undefined): SkillKey {
  switch (reason) {
    case 'content-too-large': return 'error.contentTooLarge'
    case 'description': return 'error.description'
    case 'empty-folder': return 'error.emptyFolder'
    case 'file-too-large': return 'error.fileTooLarge'
    case 'folder-too-large': return 'error.folderTooLarge'
    case 'frontmatter': return 'error.frontmatter'
    case 'invalid-archive': return 'error.invalidArchive'
    case 'invalid-file-content': return 'error.invalidFileContent'
    case 'invalid-file-path': return 'error.invalidFilePath'
    case 'missing-skill-file': return 'error.missingSkillFile'
    case 'name': return 'error.name'
    case 'path': return 'error.path'
    case 'project-cwd': return 'error.projectCwd'
    case 'skill-file-not-text': return 'error.skillFileNotText'
    case 'too-many-files': return 'error.tooManyFiles'
    case 'user-invocable': return 'error.userInvocable'
    case undefined: return 'error.invalid'
  }
}

interface QueuedUpload {
  readonly id: number
  readonly package: SkillUpload
  readonly checked: boolean
}

function UploadCheckbox({ entry, disabled, onChange }: {
  readonly entry: QueuedUpload
  readonly disabled: boolean
  readonly onChange: (id: number, checked: boolean) => void
}) {
  const choose = useCallback((checked: boolean) => { onChange(entry.id, checked) }, [entry.id, onChange])
  return <Checkbox checked={entry.checked} onChange={choose} label={entry.package.name} disabled={disabled} />
}

function installError(outcome: Extract<SkillInstallOutcome, { readonly ok: false }>, t: SkillPickerProps['t']): string {
  if (outcome.error.code === 'skill/already-exists') return t('error.exists')
  if (outcome.error.code === 'skill/invalid') return t(invalidReasonKey(outcome.error.reason))
  if (outcome.error.code === 'skill/forbidden') return t('error.forbidden')
  if (outcome.error.code === 'session/not-found') return t('error.sessionUnavailable')
  return t('error.installFailed')
}

function ManagedSkillRow({ skill, disabled, onDelete, t }: {
  readonly skill: SkillManagedEntry
  readonly disabled: boolean
  readonly onDelete: (skill: SkillManagedEntry) => void
  readonly t: SkillPickerProps['t']
}) {
  const requestDelete = useCallback(() => { onDelete(skill) }, [onDelete, skill])
  return (
    <div className={css.managedSkill}>
      <span className={css.managedSkillCopy}>
        <strong>{skill.name}</strong>
        <span>{skill.description}</span>
      </span>
      <Button
        variant="toolbar"
        size="sm"
        className={css.deleteButton}
        aria-label={t('manager.deleteButton', { name: skill.name })}
        icon={<IconTrashOutlineRegular size={14} />}
        onClick={requestDelete}
        disabled={disabled}
      />
    </div>
  )
}

/** Composer skill button, searchable picker, and account-aware skill manager. */
export function SkillPickerView({
  available,
  deleteSkill,
  inputActions,
  installSkill,
  loadCatalog,
  surface = 'composer',
  t,
}: SkillPickerViewProps) {
  const [open, setOpen] = useState(false)
  const [managerOpen, setManagerOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [catalog, setCatalog] = useState<readonly SkillEntry[]>([])
  const [installScopes, setInstallScopes] = useState<readonly SkillInstallScope[]>([])
  const [managedSkills, setManagedSkills] = useState<readonly SkillManagedEntry[]>([])
  const [installScope, setInstallScope] = useState<SkillInstallScope | null>(null)
  const [loading, setLoading] = useState(false)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [uploads, setUploads] = useState<readonly QueuedUpload[]>([])
  const [readingDrop, setReadingDrop] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const dropOperation = useRef<AbortController | undefined>(undefined)
  const uploadId = useRef(0)
  const [managerError, setManagerError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<SkillManagedEntry | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const zipInputRef = useRef<HTMLInputElement | null>(null)
  const installedHeadingId = useId()
  const uploadCountId = useId()
  const insertionRef = useRef<ReturnType<SkillPickerProps['inputActions']['captureInsertion']> | null>(null)
  const anchorName = `--skill-picker-${useId().replaceAll(':', '')}`
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  useEffect(() => () => { dropOperation.current?.abort() }, [])

  useEffect(() => {
    if (surface === 'composer' && !open) return
    let current = true
    setLoading(true)
    setPickerError(null)
    void loadCatalog().then((value) => {
      if (!current) return
      setCatalog(value.skills)
      setInstallScopes(value.installScopes)
      setManagedSkills(value.managedSkills)
      setInstallScope(selected => selected !== null && value.installScopes.includes(selected)
        ? selected
        : value.installScopes[0] ?? null)
      setLoading(false)
    }, () => {
      if (!current) return
      setLoading(false)
      setPickerError(t('picker.loadFailed'))
    })
    return () => { current = false }
  }, [loadCatalog, open, surface, t])

  useEffect(() => {
    if (surface !== 'composer' || !open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open, surface])

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filtered = useMemo(
    () => normalizedQuery === ''
      ? catalog
      : catalog.filter(skill => `${skill.name}\n${skill.description}`.toLocaleLowerCase().includes(normalizedQuery)),
    [catalog, normalizedQuery],
  )
  const selectedCount = uploads.filter(upload => upload.checked).length
  const busy = saving || deleting || readingDrop
  const visibleManagedSkills = installScope === null || installScope === 'project'
    ? []
    : managedSkills.filter(skill => skill.scope === installScope)

  const toggle = (): void => {
    if (inputActions === undefined) return
    if (!open) {
      insertionRef.current = inputActions.captureInsertion()
      setQuery('')
      setStatus(null)
    }
    setOpen(!open)
  }

  const pick = (skill: SkillEntry): void => {
    if (inputActions === undefined) return
    const span = insertionRef.current ?? inputActions.captureInsertion()
    if (!inputActions.insertText(`/${skill.name} `, span)) {
      setPickerError(t('picker.insertFailed'))
      return
    }
    setOpen(false)
  }

  const openManager = useCallback((): void => {
    if (installScopes.length === 0) return
    setOpen(false)
    setManagerError(null)
    setManagerOpen(true)
  }, [installScopes.length])

  const resetManager = useCallback((): void => {
    setManagerOpen(false)
    setDragActive(false)
    setUploads([])
    setManagerError(null)
    setDeleteTarget(null)
    setDeleteError(null)
  }, [])

  const closeManager = useCallback((): void => {
    if (!busy) resetManager()
  }, [busy, resetManager])

  const clearUploads = useCallback((): void => {
    setUploads([])
    setManagerError(null)
  }, [])

  const addSelection = useCallback(({ packages, issues }: UploadSelection): void => {
    const added = packages.map(item => ({ id: uploadId.current++, package: item, checked: true }))
    if (added.length > 0) setUploads(current => [...current, ...added])
    setManagerError(issues.length === 0 ? null : issues.map(issue => issue.name === undefined
      ? t(issue.key)
      : t('manager.importFailure', { name: issue.name, reason: t(issue.key) })).join('\n'))
  }, [t])

  const selectFolder = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    if (!busy && files.length > 0) addSelection(selectSkillDirectories(files))
  }

  const selectArchives = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    if (!busy && files.length > 0) addSelection(selectZipFiles(files))
  }

  const markUpload = useCallback((id: number, checked: boolean): void => {
    setUploads(current => current.map(entry => entry.id === id ? { ...entry, checked } : entry))
  }, [])

  const markAllUploads = useCallback((checked: boolean): void => {
    setUploads(current => current.map(entry => ({ ...entry, checked })))
  }, [])

  const onDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
    setDragActive(!busy)
  }, [busy])

  const onDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDragActive(false)
  }, [])

  const onDrop = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    setDragActive(false)
    if (busy || dropOperation.current !== undefined) return
    const controller = new AbortController()
    dropOperation.current = controller
    setReadingDrop(true)
    void selectDroppedSkills(event.dataTransfer, controller.signal).then((result) => {
      if (!controller.signal.aborted) addSelection(result)
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      console.error('[ui-skill] dropped files could not be read:', error)
      setManagerError(t('manager.readFailed'))
    }).finally(() => {
      dropOperation.current = undefined
      if (!controller.signal.aborted) setReadingDrop(false)
    })
  }, [addSelection, busy, t])

  const save = useCallback(async (): Promise<void> => {
    const checked = uploads.filter(entry => entry.checked)
    if (busy || installScope === null || checked.length === 0) return
    setSaving(true)
    setManagerError(null)
    const failed = new Set<number>()
    const failures: string[] = []
    const installed: SkillEntry[] = []
    for (const { id, package: selection } of checked) {
      let content: SkillInstallContent
      try {
        content = await readSkillUpload(selection)
      } catch (error: unknown) {
        console.error('[ui-skill] skill package could not be read:', error)
        failed.add(id)
        failures.push(t('manager.importFailure', { name: selection.name, reason: t('manager.readFailed') }))
        continue
      }
      let outcome: SkillInstallOutcome
      try {
        outcome = await installSkill(installScope, content)
      } catch (error: unknown) {
        console.error('[ui-skill] skill installation adapter failed:', error)
        outcome = { ok: false, error: { code: 'transport/failure' } }
      }
      if (!outcome.ok) {
        failed.add(id)
        failures.push(t('manager.importFailure', { name: selection.name, reason: installError(outcome, t) }))
        continue
      }
      installed.push(outcome.skill)
    }

    setCatalog(current => installed.reduce(mergeSkill, current))
    if (installScope !== 'project') {
      const scope = installScope
      setManagedSkills((current) => {
        const replacements = new Map(installed.map(skill => [skill.name, { ...skill, scope }]))
        return [
          ...current.filter(skill => skill.scope !== scope || !replacements.has(skill.name)),
          ...replacements.values(),
        ].sort((left, right) => left.name.localeCompare(right.name))
      })
    }
    const first = installed[0]
    if (first !== undefined) {
      setStatus(installed.length === 1
        ? t('manager.success', { name: first.name })
        : t('manager.batchSuccess', { count: String(installed.length) }))
    }
    if (failed.size > 0) {
      setUploads(uploads.filter(entry => !entry.checked || failed.has(entry.id)))
      setManagerError(failures.join('\n'))
    } else {
      resetManager()
    }
    setSaving(false)
  }, [busy, installScope, installSkill, resetManager, t, uploads])

  const closeDelete = useCallback((): void => {
    if (deleting) return
    setDeleteTarget(null)
    setDeleteError(null)
  }, [deleting])

  const confirmDelete = useCallback((): void => {
    if (deleteTarget === null || deleting) return
    setDeleting(true)
    setDeleteError(null)
    void deleteSkill(deleteTarget.scope, deleteTarget.name).then((outcome) => {
      if (!outcome.ok) {
        setDeleting(false)
        setDeleteError(t('error.deleteFailed'))
        return
      }
      setManagedSkills(current => current.filter(skill => (
        skill.name !== deleteTarget.name || skill.scope !== deleteTarget.scope
      )))
      setCatalog(current => current.filter(skill => skill.name !== deleteTarget.name))
      setStatus(t('manager.deleteSuccess', { name: deleteTarget.name }))
      setDeleting(false)
      setDeleteTarget(null)
    }, (error: unknown) => {
      // Preserve unexpected adapter failures for operators while keeping UI copy localized.
      console.error('[ui-skill] skill deletion adapter failed:', error)
      setDeleting(false)
      setDeleteError(t('error.deleteFailed'))
    })
  }, [deleteSkill, deleteTarget, deleting, t])

  const requestDelete = useCallback((skill: SkillManagedEntry): void => {
    setDeleteError(null)
    setDeleteTarget(skill)
  }, [])
  const chooseFolder = useCallback(() => { folderInputRef.current?.click() }, [])
  const chooseArchives = useCallback(() => { zipInputRef.current?.click() }, [])
  const changeQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuery(event.target.value) }, [])

  if (!available) {
    if (surface === 'composer') return null
    return <section className={css.settingsSection}>
      <h2>{t('settings.title')}</h2>
      <p>{t('settings.description')}</p>
      <p className={css.settingsNotice}>{t('settings.sessionRequired')}</p>
    </section>
  }

  const manager = managerOpen ? (
    <Modal
      open
      onClose={closeManager}
      title={t('manager.title')}
      description={t('manager.description')}
      closeLabel={t('manager.close')}
      className={css.manager ?? ''}
      contentClassName={css.managerContent ?? ''}
      footer={(
        <>
          <Button variant="outline" onClick={closeManager} disabled={busy}>{t('manager.cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={installScope === null || selectedCount === 0 || busy}>
            {saving ? t('manager.saving') : t('manager.save')}
          </Button>
        </>
      )}
    >
      <div className={css.importPanel}>
        <div className={css.scopeField}>
          <span className={css.scopeLabel}>{t('manager.scope')}</span>
          <div className={css.scopeOptions} role="tablist" aria-label={t('manager.scope')}>
            {installScopes.map(scope => (
              <button
                key={scope}
                type="button"
                role="tab"
                className={scope === installScope ? css.scopeActive : css.scopeOption}
                aria-selected={scope === installScope}
                disabled={busy}
                onClick={() => { setInstallScope(scope) }}
              >
                {t(`manager.scope.${scope}`)}
              </button>
            ))}
          </div>
          {installScope !== null && <span className={css.scopeHint}>{t(`manager.scopeHint.${installScope}`)}</span>}
        </div>
        {installScope !== 'project' && (
          <section className={css.managedSection} aria-labelledby={installedHeadingId}>
            <h3 id={installedHeadingId}>{t('manager.installed')}</h3>
            <div className={css.managedList} tabIndex={visibleManagedSkills.length > 0 ? 0 : undefined}>
              {visibleManagedSkills.length === 0 && (
                <p className={css.managedEmpty}>{t('manager.installedEmpty')}</p>
              )}
              {visibleManagedSkills.map(skill => (
                <ManagedSkillRow key={`${skill.scope}:${skill.name}`} skill={skill} onDelete={requestDelete} disabled={busy} t={t} />
              ))}
            </div>
          </section>
        )}
        <input
          ref={folderInputRef}
          type="file"
          multiple
          hidden
          {...{ webkitdirectory: '' }}
          onChange={selectFolder}
        />
        <input ref={zipInputRef} type="file" accept=".zip" multiple hidden onChange={selectArchives} />
        <div
          className={css.dropHint}
          data-drag-active={dragActive || undefined}
          data-has-packages={uploads.length > 0 || undefined}
          onDragEnter={onDragOver}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {uploads.length === 0 && (
            <>
              <IconSkillOutlineRegular size={24} />
              <strong>{t('manager.importPrompt')}</strong>
              <span>{t('manager.importHint')}</span>
            </>
          )}
          <div className={css.uploadActions}>
            <Button variant="outline" size="sm" disabled={busy} onClick={chooseFolder}>{t('manager.chooseFolder')}</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={chooseArchives}>{t('manager.chooseArchives')}</Button>
            {uploads.length > 0 && (
              <Button variant="outline" size="sm" disabled={busy} onClick={clearUploads}>{t('manager.clearSelection')}</Button>
            )}
          </div>
          {readingDrop && <span role="status">{t('manager.readingPackages')}</span>}
          {uploads.length > 0 && (
            <div className={css.uploadSelection}>
              <div className={css.uploadToolbar}>
                <span id={uploadCountId} role="status">{t('manager.selectedPackages', { count: String(selectedCount) })}</span>
                {uploads.length > 1 && (
                  <Checkbox
                    checked={selectedCount === uploads.length}
                    indeterminate={selectedCount > 0 && selectedCount < uploads.length}
                    onChange={markAllUploads}
                    label={t('manager.selectAllPackages')}
                    disabled={busy}
                  />
                )}
              </div>
              <div className={css.uploadQueue} role="group" aria-labelledby={uploadCountId}>
                {uploads.map(entry => <UploadCheckbox key={entry.id} entry={entry} onChange={markUpload} disabled={busy} />)}
              </div>
            </div>
          )}
        </div>
        {managerError !== null && <p className={css.managerError} role="alert">{managerError}</p>}
      </div>
    </Modal>
  ) : null

  const deleteConfirmation = deleteTarget === null ? null : (
    <Modal
      open
      onClose={closeDelete}
      title={t('manager.deleteTitle')}
      description={t(`manager.deleteDescription.${deleteTarget.scope}`, { name: deleteTarget.name })}
      closeLabel={t('manager.deleteClose')}
      className={css.deleteDialog ?? ''}
      footer={(
        <>
          <Button variant="outline" onClick={closeDelete} disabled={deleting}>
            {t('manager.deleteCancel')}
          </Button>
          <Button
            variant="primary"
            className={css.deleteConfirm}
            onClick={confirmDelete}
            disabled={deleting}
          >
            {deleting ? t('manager.deleting') : t('manager.deleteConfirm')}
          </Button>
        </>
      )}
    >
      {deleteError !== null && <p className={css.managerError} role="alert">{deleteError}</p>}
    </Modal>
  )

  if (surface === 'settings') {
    return <section className={css.settingsSection}>
      <h2>{t('settings.title')}</h2>
      <p>{t('settings.description')}</p>
      {loading && <p className={css.settingsNotice}>{t('settings.loading')}</p>}
      {!loading && pickerError !== null && <p className={css.managerError} role="alert">{t('settings.loadFailed')}</p>}
      {!loading && pickerError === null && installScopes.length === 0 && (
        <p className={css.settingsNotice}>{t('settings.sessionRequired')}</p>
      )}
      {!loading && pickerError === null && installScopes.length > 0 && (
        <Button variant="primary" onClick={openManager}>
          {t('picker.manage')}
        </Button>
      )}
      {status !== null && <p className={css.settingsSuccess} role="status">{status}</p>}
      {manager}
      {deleteConfirmation}
    </section>
  }

  return (
    <span ref={rootRef} className={css.root} style={{ anchorName }}>
      <Tooltip label={t('picker.button')} side="top" delayMs={300} disabled={open}>
        <button
          type="button"
          className={css.trigger}
          aria-label={t('picker.button')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={toggle}
        >
          <IconSkillOutlineRegular size={16} />
        </button>
      </Tooltip>
      {open && (
        <div
          ref={panelRef}
          className={css.panel}
          style={{ positionAnchor: anchorName }}
          role="dialog"
          aria-label={t('picker.title')}
        >
          <div className={css.panelHeader}>
            <h2>{t('picker.title')}</h2>
            <Input
              className={css.search ?? ''}
              icon={<IconSearchOutlineRegular size={16} />}
              value={query}
              autoFocus
              aria-label={t('picker.search')}
              placeholder={t('picker.search')}
              onChange={changeQuery}
            />
          </div>
          <div className={css.list} role="listbox" aria-label={t('picker.results')}>
            {loading && <div className={css.empty}>{t('picker.loading')}</div>}
            {!loading && pickerError !== null && <div className={css.error} role="alert">{pickerError}</div>}
            {!loading && pickerError === null && filtered.length === 0 && (
              <div className={css.empty}>
                <IconSkillOutlineRegular size={24} />
                <span>{t('picker.empty')}</span>
              </div>
            )}
            {!loading && pickerError === null && filtered.map(skill => (
              <button
                key={skill.name}
                type="button"
                className={css.skill}
                role="option"
                aria-selected="false"
                onClick={() => { pick(skill) }}
              >
                <span className={css.skillIcon} aria-hidden><IconSkillOutlineRegular size={16} /></span>
                <span className={css.skillCopy}>
                  <span className={css.skillName}>{skill.name}</span>
                  <span className={css.skillDescription}>{skill.description}</span>
                </span>
                {!skill.modelInvocable && <span className={css.badge}>{t('menu.userOnly')}</span>}
              </button>
            ))}
          </div>
          <div className={css.panelFooter}>
            <span className={css.status} role="status">{status}</span>
            {installScopes.length > 0 && (
              <button type="button" className={css.manage} onClick={openManager}>
                <IconPlusOutlineRegular size={14} />
                {t('picker.manage')}
              </button>
            )}
          </div>
        </div>
      )}
      {manager}
      {deleteConfirmation}
    </span>
  )
}

/** Slot-facing adapter that keeps framework standard props outside the visual component. */
export function SkillPicker(props: SkillPickerProps) {
  return <SkillPickerView
    available={props.available}
    inputActions={props.inputActions}
    deleteSkill={props.deleteSkill}
    installSkill={props.installSkill}
    loadCatalog={props.loadCatalog}
    t={props.t}
  />
}

/** Settings-page adapter that reuses the account-aware manager without composer controls. */
export function SkillSettingsSection(props: SkillSettingsSectionProps) {
  return <SkillPickerView
    surface="settings"
    available={props.available}
    deleteSkill={props.deleteSkill}
    installSkill={props.installSkill}
    loadCatalog={props.loadCatalog}
    t={props.t}
  />
}
