/** New-conversation cards for Host-confirmed writable JDCloud menus. */

import type { JdcloudWritableMenu } from '@deepseek-ai/dsh-api-jdcloud-auth-controller/types'
import { IconBranchOutlineRegular, IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useEffect, useRef, useState } from 'react'
import type { WritableMenuPickerInjected } from './types.ts'
import { NS } from './locales.ts'
import './iconfont.css'
import css from './LowcodeActionPicker.module.css'

/** Full props for the writable-menu cards in the input dock. */
export type LowcodeActionPickerProps =
  PropsRuntime<'conversation.input.dock'>
  & InjectFace<WritableMenuPickerInjected>
  & PropsLocale<typeof NS>

/** Render the menu-owned icon format, falling back to the current type glyph. */
function MenuIcon({ menu, baseUrl }: { menu: JdcloudWritableMenu; baseUrl: string }) {
  const icon = menu.icon?.trim()
  const iconClasses = icon?.split(/\s+/)
  if (iconClasses !== undefined
    && iconClasses.length > 1
    && iconClasses[0] === 'iconfont'
    && iconClasses.slice(1).every(className => className.startsWith('icon-'))) {
    return <i className={iconClasses.join(' ')} />
  }
  if (icon?.startsWith('/')) {
    return <img className={css.iconImage} src={`${baseUrl}${icon}`} alt="" />
  }
  return menu.type === 3 ? <IconDataOutlineRegular size={20} /> : <IconBranchOutlineRegular size={20} />
}

/** Show one single-select menu panel only while the current Session is blank. */
export function LowcodeActionPicker({
  sessionId,
  session,
  input,
  useWritableMenus,
  selectMenu,
  t,
}: LowcodeActionPickerProps) {
  const menuState = useWritableMenus(state => state)
  const selected = input.occurrences.some(occurrence => occurrence.source === 'jdcloud-lowcode-function')
  const [pendingSessionId, setPendingSessionId] = useState<typeof sessionId>()
  const selectionLock = useRef<typeof sessionId | undefined>(undefined)

  // The optimistic state closes the panel in the click frame; the inserted chip owns the lasting selection.
  useEffect(() => {
    if (!selected) return
    selectionLock.current = undefined
    setPendingSessionId(undefined)
  }, [selected])

  if (!session.blank
    || session.promptAttempted
    || session.subagent !== null
    || selected
    || pendingSessionId === sessionId
    || menuState.phase !== 'ready'
    || menuState.menus.length === 0) return null

  return (
    <section className={css.panel} aria-label={t('panelAria')} data-jdcloud-lowcode-actions="">
      <div className={css.list}>
        {menuState.menus.map(menu => (
          <button
            key={menu.menuId}
            type="button"
            className={css.card}
            title={menu.path}
            onClick={() => {
              if (selectionLock.current === sessionId) return
              selectionLock.current = sessionId
              setPendingSessionId(sessionId)
              if (selectMenu(menu, input.draftRev)) return
              selectionLock.current = undefined
              setPendingSessionId(undefined)
            }}
          >
            <span className={css.icon} aria-hidden="true">
              <MenuIcon menu={menu} baseUrl={menuState.baseUrl} />
            </span>
            <span className={css.content}>
              <span className={css.name}>{menu.fullName}</span>
              <span className={css.path}>{menu.path}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

/** Menu type retained by the component's public test surface. */
export type { JdcloudWritableMenu }
