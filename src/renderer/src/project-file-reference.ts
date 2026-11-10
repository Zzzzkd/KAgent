/** UI affordance only. The main process validates existence and the project boundary on every action. */
export function projectFilePath(raw: string, root = '', explicit = false): string | null {
  if (!raw || raw.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw)) return null
  let value = raw.trim()
  if (explicit) {
    try { value = decodeURIComponent(value) } catch { return null }
  }
  value = value.replace(/\\/g, '/').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '')
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('/')) {
    const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
    const insensitive = /^[A-Za-z]:\//.test(value)
    if (!base || !(insensitive ? value.toLowerCase().startsWith(`${base.toLowerCase()}/`) : value.startsWith(`${base}/`))) return null
    value = value.slice(base.length + 1)
  }
  value = value.replace(/^\.\//, '')
  if (!value || /[:<>"|?*\u0000-\u001f\u007f]/.test(value) || value.startsWith('/')) return null
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
    || part.toLowerCase() === '.kagent-recovery'
    || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return null
  if (!explicit) {
    if (/[\s(){}\[\];=@`]/.test(value)) return null
    const name = parts.at(-1)!
    if (!/\.[a-z][a-z\d_-]{0,15}$/i.test(name) && !/^\.[\w-]+$/.test(name)
      && !/^(Dockerfile|Makefile|LICENSE|README|CHANGELOG)$/i.test(name)) return null
  }
  return value
}
