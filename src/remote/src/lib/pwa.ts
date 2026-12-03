/**
 * The service worker is an upgrade, never a requirement.
 *
 * Registration needs a secure context, and the phone normally opens this page
 * over plain HTTP on the local network — where the browser refuses workers
 * outright. That must not be an error the reader has to see: on HTTP the page
 * is simply a page, and the moment the desktop is reached over HTTPS (or over
 * localhost while developing) the same build becomes an installable app with an
 * offline shell.
 */
import { canUseServiceWorker } from './mobile'

export const SERVICE_WORKER_PATH = '/sw.js'

export async function registerServiceWorker(): Promise<boolean> {
  if (!canUseServiceWorker()) return false
  try {
    const registration = await navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: '/' })
    // A new worker takes over only after the old one lets go; asking here keeps
    // a refresh from pairing a new bundle with a stale shell.
    void registration.update().catch(() => {})
    return true
  } catch {
    return false
  }
}
