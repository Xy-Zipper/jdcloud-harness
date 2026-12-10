/** Standalone password form for a published Skill visit. */

import css from './skill-sign-in.module.css'

const zh = {
  title: '登录 Skill', instructions: '使用你的 Ontology 账号登录。', username: '账号', password: '密码',
  submit: '登录', pending: '正在登录…', invalid: '账号或密码错误。', forbidden: '当前账号无权访问此 Skill 所属项目。',
  limited: '登录尝试过多，请稍后重试。', unavailable: '暂时无法登录，请稍后重试。',
}
const en: typeof zh = {
  title: 'Sign in to Skill', instructions: 'Use your Ontology account to sign in.', username: 'Username', password: 'Password',
  submit: 'Sign in', pending: 'Signing in…', invalid: 'The username or password is incorrect.', forbidden: 'Your account cannot access this Skill’s project.',
  limited: 'Too many sign-in attempts. Try again shortly.', unavailable: 'Sign-in is temporarily unavailable. Try again shortly.',
}

function requireFormPart<T>(part: T | null | undefined): T {
  if (part === null || part === undefined) throw new Error('The Skill sign-in form is incomplete')
  return part
}

/**
 * Keep credentials in the form and the private visit request until sign-in succeeds.
 * @param root - Web app root replaced by the form until the guest transport is ready.
 * @param skillName - Display name from the verified release.
 * @param submit - Send credentials to the current visit's startup route.
 * @returns The successful visit response, which contains only session and display fields.
 */
export function signInToSkill(root: HTMLElement, skillName: string,
  submit: (credentials: { username: string; password: string }) => Promise<Response>): Promise<Response> {
  const copy = navigator.language.startsWith('zh') ? zh : en
  document.title = skillName || copy.title
  const page = document.createElement('main')
  page.className = requireFormPart(css.page)
  page.innerHTML = `<form class="${css.card}" aria-labelledby="skill-sign-in-title">
    <h1 id="skill-sign-in-title"></h1><p class="${css.hint}"></p>
    <label><span></span><input name="username" autocomplete="username" required maxlength="128"></label>
    <label><span></span><input name="password" type="password" autocomplete="current-password" required></label>
    <p role="alert" class="${css.error}" hidden></p><button type="submit"></button>
  </form>`
  const form = requireFormPart(page.querySelector('form'))
  const username = requireFormPart(form.querySelector<HTMLInputElement>('[name="username"]'))
  const password = requireFormPart(form.querySelector<HTMLInputElement>('[name="password"]'))
  const error = requireFormPart(form.querySelector('[role="alert"]'))
  const button = requireFormPart(form.querySelector('button'))
  const [userLabel, passwordLabel] = form.querySelectorAll('label span')
  requireFormPart(form.querySelector('h1')).textContent = skillName || copy.title
  requireFormPart(form.querySelector(`.${css.hint}`)).textContent = copy.instructions
  requireFormPart(userLabel).textContent = copy.username
  requireFormPart(passwordLabel).textContent = copy.password
  button.textContent = copy.submit
  root.replaceChildren(page)

  return new Promise<Response>((resolve) => {
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      if (button.disabled) return
      button.disabled = true
      button.textContent = copy.pending
      error.setAttribute('hidden', '')
      const showError = (message: string) => {
        error.textContent = message
        error.removeAttribute('hidden')
        button.disabled = false
        button.textContent = copy.submit
        password.focus()
      }
      const request = submit({ username: username.value.trim(), password: password.value })
      password.value = ''
      void request.then((response) => {
        if (response.ok) {
          root.replaceChildren()
          resolve(response)
        } else {
          showError(response.status === 401 || response.status === 400 ? copy.invalid : response.status === 403 ? copy.forbidden
            : response.status === 429 ? copy.limited : copy.unavailable)
        }
      }, () => { showError(copy.unavailable) })
    })
  })
}
