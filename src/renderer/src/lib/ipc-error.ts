/**
 * Peel Electron's IPC rejection wrappers off a message before a reader sees it.
 *
 * `ipcRenderer.invoke` rejects with
 * `Error invoking remote method 'marketplace:piCatalog': Error: The Pi package
 * catalog answered HTTP 403.` while the same reason arrives bare from a Pi
 * event. A notice or a banner should read the reason, not the channel it
 * travelled through.
 */
const IPC_PREFIX = /^Error invoking remote method '[^']*':\s*/i
const ERROR_PREFIX = /^Error:\s*/i

/** Peel wrappers until the message stops changing. */
export function unwrapIpcError(raw: string): string {
  let text = raw.trim()
  for (let pass = 0; pass < 4; pass += 1) {
    const next = text.replace(IPC_PREFIX, '').replace(ERROR_PREFIX, '').trim()
    if (next === text) break
    text = next
  }
  return text
}
