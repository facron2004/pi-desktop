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

/**
 * The text a caught value becomes on screen.
 *
 * One rule for every `catch`: an Error contributes its message, anything else
 * its string form, and the transport wrapper is peeled either way. A surface
 * that shows `cause.message` directly prints the channel the failure travelled
 * through.
 */
export function errorText(cause: unknown): string {
  return unwrapIpcError(cause instanceof Error ? cause.message : String(cause))
}

/**
 * The same conversion, with a translated fallback when the caught value is not
 * an Error (or carries no message): settings pages use this for "Could not …".
 */
export function errorTextOr(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? errorText(cause) : fallback
}
