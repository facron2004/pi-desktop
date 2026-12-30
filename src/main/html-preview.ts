import { randomUUID } from 'node:crypto'
import type { Protocol } from 'electron'
import type { FileContent } from '@shared/types'

/**
 * The address the Files viewer's HTML preview is served from.
 *
 * The viewer used to hand the page to an `<iframe srcdoc>` — the obvious way to
 * render a document the app already holds — and it silently did not run. A
 * `srcdoc` frame is a **local-scheme** document, so it inherits the policy of
 * the page that embedded it, and that page is the app shell
 * (`src/renderer/index.html`, `script-src 'self'`). Every inline `<script>` of
 * a previewed page was therefore blocked by the app's own CSP: the page painted,
 * its controls did nothing, and Chrome — which has no such policy — ran the same
 * file. Nothing inside the frame can relax an inherited policy, so the document
 * needs an address of its own.
 *
 * `pi-preview:` is that address. It serves exactly the documents the viewer
 * registered — a token names one, the bytes are held in memory — so a preview
 * can neither name a file the reader did not open nor bend a path into one. The
 * frame it is loaded in is still sandboxed, so the page stays an opaque origin
 * that cannot reach the app.
 *
 * A relative URL inside a previewed page resolves under the document's own
 * folder and is answered as missing: the one document is what the viewer
 * registered, which is the same reach a `srcdoc` frame had (and a thinner one
 * than the app's own scheme). A page with assets beside it uses its preview
 * text, not the sibling files.
 */
export const HTML_PREVIEW_SCHEME = 'pi-preview'

/** The scheme's one host: a document is `pi-preview://preview/<token>/`. */
const HTML_PREVIEW_HOST = 'preview'

/**
 * Documents held at once. The caller is the Files viewer, and a tab shows one
 * file, so this outlives any panel a reader can open; the oldest document goes
 * when it is reached. One document is at most the viewer's own read cap
 * (`MAX_FILE_BYTES`, 512 KB), which keeps the whole store within a few
 * megabytes.
 */
const MAX_PREVIEW_DOCUMENTS = 8

/** One document the viewer registered, and the bytes a frame is served. */
export interface HtmlPreviewDocument {
  /** The address's own name for this document. */
  token: string
  /** The file it was read from — for diagnostics, never for serving. */
  path: string
  content: string
}

export interface HtmlPreviewStore {
  /** Keep a read document and answer the address that serves it. */
  register(file: Pick<FileContent, 'path' | 'content'>): string
  /** The document an address's token names, or `null` once it is gone. */
  find(token: string): HtmlPreviewDocument | null
  /** Drop every document; the next read registers its own. */
  reset(): void
  readonly size: number
}

export function createHtmlPreviewStore(limit = MAX_PREVIEW_DOCUMENTS): HtmlPreviewStore {
  const documents = new Map<string, HtmlPreviewDocument>()
  return {
    register(file) {
      const token = randomUUID()
      documents.set(token, { token, path: file.path, content: file.content })
      // Insertion order is age: the first key is the document nobody asked for
      // again. A frame that is still open keeps its bytes only while its token
      // is in the map, so this bound is also the promise that a preview never
      // outlives a couple of page loads.
      while (documents.size > limit) {
        const oldest = documents.keys().next()
        if (oldest.done) break
        documents.delete(oldest.value)
      }
      return htmlPreviewUrl(token)
    },
    find(token) {
      return documents.get(token) ?? null
    },
    reset() {
      documents.clear()
    },
    get size() {
      return documents.size
    }
  }
}

/** The address of one registered document. */
export function htmlPreviewUrl(token: string): string {
  return `${HTML_PREVIEW_SCHEME}://${HTML_PREVIEW_HOST}/${token}/`
}

/**
 * The token a preview request names, or `null` when the address is not one this
 * scheme serves.
 *
 * Only the document itself is answered: its own folder (`/<token>/`) and the
 * one name a page's own links give it (`/<token>/index.html`). A relative asset
 * lands on a second segment and is refused by name rather than by a guess.
 */
export function htmlPreviewToken(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${HTML_PREVIEW_SCHEME}:`) return null
  if (url.hostname !== HTML_PREVIEW_HOST) return null
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length === 0) return null
  if (segments.length > 2) return null
  if (segments.length === 2 && segments[1] !== 'index.html') return null
  return segments[0]
}

/**
 * The answer for one preview request.
 *
 * `no-store` on both doors: the address changes when the file is read again
 * (a refresh registers a new token), and a cached copy of a document that was
 * just edited is the one thing a preview must never show.
 */
export function htmlPreviewResponse(store: HtmlPreviewStore, rawUrl: string): Response {
  const token = htmlPreviewToken(rawUrl)
  const document = token ? store.find(token) : null
  if (!document) {
    return new Response('This preview is no longer available.', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
    })
  }
  return new Response(document.content, {
    status: 200,
    headers: {
      // A page is bytes the reader already has; the map has them as text, which
      // is exactly how the viewer read the file.
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    }
  })
}

/**
 * Declare the scheme privileged. Electron requires this before `app` is ready,
 * or a frame loading the address is refused as an unknown scheme.
 *
 * `standard` gives the document a real origin and a path that resolves relative
 * URLs; `secure` keeps it out of Chromium's mixed-content rules; `fetch`/`cors`
 * are what a page that talks to a local API needs.
 */
export function registerHtmlPreviewScheme(target: Pick<Protocol, 'registerSchemesAsPrivileged'>): void {
  target.registerSchemesAsPrivileged([
    {
      scheme: HTML_PREVIEW_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
    }
  ])
}

/** Answer the scheme from the store the Files viewer registers into. */
export function installHtmlPreviewProtocol(store: HtmlPreviewStore, target: Pick<Protocol, 'handle'>): void {
  target.handle(HTML_PREVIEW_SCHEME, (request) => htmlPreviewResponse(store, request.url))
}

/**
 * The app's one preview store. `fs:previewUrl` fills it and the protocol
 * handler reads it, so a document lives exactly as long as the app does.
 */
export const htmlPreviews = createHtmlPreviewStore()
