/**
 * Copy helper used by markdown links.
 *
 * The renderer runs with `contextIsolation` and no shell access, so opening a
 * model-supplied URL in the OS browser is not available (and would hand the
 * model a way to launch external programs). Copying is the safe action: the URL
 * becomes text the user can paste after deciding it is trustworthy.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to the selection-based path (denied permission, no focus).
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  } catch {
    return false
  }
}
