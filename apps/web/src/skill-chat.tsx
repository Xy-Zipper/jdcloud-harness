/** Route the old entry point to the native conversation after validating its SK Key. */
async function openPublishedSkill(): Promise<void> {
  const key = new URLSearchParams(location.hash.slice(1)).get('sk')
  if (key === null || !/^sk_[A-Z2-7]{26,77}$/u.test(key)) throw new Error()
  const info = await fetch(new URL('embed', location.href), {
    credentials: 'omit', redirect: 'error', headers: { authorization: 'Bearer ' + key },
  })
  if (!info.ok) throw new Error()
  const { id } = await info.json() as { id: string }
  if (!/^ks_[a-zA-Z0-9-]{1,80}$/u.test(id)) throw new Error()
  const url = new URL('skills/' + id + '/embed', location.href)
  url.hash = new URLSearchParams({ sk: key }).toString()
  location.replace(url)
}
void openPublishedSkill().catch(() => {
  const message = document.createElement('p')
  message.setAttribute('role', 'alert')
  message.textContent = navigator.language.startsWith('zh') ? '请从 Skill 管理重新复制嵌入地址。' : 'Copy the current embed URL from Skill management.'
  document.body.replaceChildren(message)
})
