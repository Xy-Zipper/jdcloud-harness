/** Presentation shared by the native chat and a published Skill conversation. */
import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button } from './Button.tsx'
import css from './ConversationSurface.module.css'

/** Compact conversation identity, history selector, and new-session action. */
export function ConversationHeader({
  children, className, historyLabel, newLabel, sessions, selected, disabled, onSelect, onNew,
}: {
  children: ReactNode
  className?: string | undefined
  historyLabel: string
  newLabel: string
  sessions: readonly { id: string; title: string }[]
  selected: string | undefined
  disabled: boolean
  onSelect: (id: string) => void
  onNew: () => void
}) {
  return <header className={clsx(css.header, className)}>
    <div className={css.identity}>{children}</div>
    <select className={css.history} aria-label={historyLabel} value={selected ?? ''}
      onChange={(event) => { onSelect(event.target.value) }} disabled={disabled}>
      <option value="" disabled>{historyLabel}</option>
      {sessions.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
    </select>
    <Button variant="ghost" disabled={disabled} onClick={onNew}>{newLabel}</Button>
  </header>
}

/** The modeling panel and an anonymous Skill use the same compact conversation page. */
export function CompactConversation({
  title, subtitle, className, children, ...navigation
}: ComponentPropsWithoutRef<typeof ConversationHeader> & { title: string; subtitle: string }) {
  return <main className={clsx(css.compact, className)} aria-label={title}>
    <ConversationHeader {...navigation}>
      <h1 title={title}>{title}</h1>
      <span title={subtitle}>{subtitle}</span>
    </ConversationHeader>
    {children}
  </main>
}

/** Scrollable viewport for the transcript and resident composer. */
export const ConversationScroll = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function ConversationScroll(
  { className, ...props }, ref,
) {
  return <div {...props} ref={ref} className={clsx(css.scroll, className)} data-conversation-scroll="" />
})

/** Dock the same composer below the transcript in a narrow panel or a full-page conversation. */
export const ConversationComposerSeat = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function ConversationComposerSeat(
  { className, ...props }, ref,
) {
  return <div {...props} ref={ref} className={clsx(css.seat, className)} data-composer-seat="" data-conversation-region="composer" />
})

/** Native input surface shared across editors and controls. */
export const ComposerCard = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function ComposerCard(
  { className, ...props }, ref,
) {
  return <div tabIndex={-1} {...props} ref={ref} className={clsx(css.card, className)} data-composer-card />
})

/** Native send action whose ref lets the owning tooltip anchor to the button. */
export const ComposerAction = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'> & { sending?: boolean }>(function ComposerAction(
  { className, children, sending, ...props }, ref,
) {
  return <button type="button" {...props} ref={ref} className={clsx(css.primary, className)}
    aria-busy={sending} data-sending={sending ? '' : undefined}>
    {children ?? (sending ? (
      <svg className={css.sendingSpinner} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
        <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    ) : (
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
      </svg>
    ))}
  </button>
})
