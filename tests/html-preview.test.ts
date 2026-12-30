import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  createHtmlPreviewStore,
  HTML_PREVIEW_SCHEME,
  htmlPreviewResponse,
  htmlPreviewToken,
  htmlPreviewUrl,
  installHtmlPreviewProtocol,
  registerHtmlPreviewScheme
} from '../src/main/html-preview'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The Files viewer's HTML preview is a document of the app's own scheme.
 *
 * It used to be an `<iframe srcdoc>` frame, and that frame could never run the
 * page: `srcdoc` is a local-scheme document, so it inherits the embedding
 * page's CSP, and the app shell's policy is `script-src 'self'`. The page
 * painted and its script was blocked, which is exactly the reading "it works in
 * Chrome" was contrasted with. These tests hold the replacement — the scheme,
 * the store behind it, and the wiring that puts the frame on that address.
 */
test('a registered document is served from an address of its own', async () => {
  const store = createHtmlPreviewStore()
  const content = '<!doctype html><script>window.ran = true</script><p>page</p>'
  const address = store.register({ path: 'E:/demo/one.html', content })

  assert.equal(address, htmlPreviewUrl(htmlPreviewToken(address) ?? ''))
  assert.match(address, /^pi-preview:\/\/preview\/[0-9a-f-]{36}\/$/)

  const token = htmlPreviewToken(address)
  assert.ok(token, 'the address names no document')
  assert.equal(store.find(token)?.content, content)

  const response = htmlPreviewResponse(store, address)
  assert.equal(response.status, 200)
  // A page, read the way the viewer read the file, and never cached: a refresh
  // registers a new address, and a stale copy of an edited page is a preview of
  // something that is not there any more.
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(await response.text(), content)
})

test('the scheme answers for the registered document only, never for a second file', () => {
  const store = createHtmlPreviewStore()
  const token = htmlPreviewToken(store.register({ path: 'a.html', content: 'a' })) ?? ''

  assert.equal(htmlPreviewResponse(store, `pi-preview://preview/${token}/`).status, 200)
  assert.equal(htmlPreviewResponse(store, `pi-preview://preview/${token}/index.html`).status, 200)

  // A relative URL inside the page resolves under the document's folder; it is
  // refused by name, so a preview cannot be talked into reading a neighbour.
  assert.equal(htmlPreviewResponse(store, `pi-preview://preview/${token}/secret.png`).status, 404)
  assert.equal(htmlPreviewResponse(store, `pi-preview://preview/${token}/nested/page.html`).status, 404)
  // Another host, another scheme, another token: none of them is this document.
  assert.equal(htmlPreviewResponse(store, `pi-preview://elsewhere/${token}/`).status, 404)
  assert.equal(htmlPreviewResponse(store, `https://preview/${token}/`).status, 404)
  assert.equal(htmlPreviewResponse(store, 'pi-preview://preview/not-a-token/').status, 404)
  assert.equal(htmlPreviewResponse(store, 'not an address at all').status, 404)
  assert.equal(htmlPreviewToken('about:blank'), null)
})

test('the store forgets the oldest document, and a stale address says so', () => {
  const store = createHtmlPreviewStore(2)
  const first = store.register({ path: 'a.html', content: 'a' })
  const second = store.register({ path: 'b.html', content: 'b' })
  assert.equal(store.size, 2)

  const third = store.register({ path: 'c.html', content: 'c' })
  assert.equal(store.size, 2, 'the store grew past its bound')
  assert.equal(htmlPreviewResponse(store, first).status, 404)
  assert.equal(htmlPreviewResponse(store, second).status, 200)
  assert.equal(htmlPreviewResponse(store, third).status, 200)

  store.reset()
  assert.equal(store.size, 0)
  assert.equal(htmlPreviewResponse(store, third).status, 404)
})

test('the scheme is declared privileged and answers from the one store', () => {
  const declared: Array<{ scheme?: string; privileges?: Record<string, unknown> }> = []
  registerHtmlPreviewScheme({
    registerSchemesAsPrivileged: (schemes: unknown) => {
      declared.push(...(schemes as typeof declared))
    }
  } as never)
  assert.equal(declared.length, 1)
  assert.equal(declared[0].scheme, HTML_PREVIEW_SCHEME)
  // `standard` is what gives the document a real origin and a path that a
  // relative URL resolves in; a frame of an unprivileged scheme is refused.
  assert.equal(declared[0].privileges?.standard, true)
  assert.equal(declared[0].privileges?.secure, true)

  const handlers: Array<{ scheme: string; handler: (request: { url: string }) => unknown }> = []
  const store = createHtmlPreviewStore()
  installHtmlPreviewProtocol(store, {
    handle: (scheme: string, handler: unknown) => {
      handlers.push({ scheme, handler: handler as (typeof handlers)[number]['handler'] })
    }
  } as never)
  assert.equal(handlers.length, 1)
  assert.equal(handlers[0].scheme, HTML_PREVIEW_SCHEME)

  const address = store.register({ path: 'a.html', content: '<p>served</p>' })
  const response = handlers[0].handler({ url: address }) as Response
  assert.equal(response.status, 200)
})

test('the viewer previews an HTML file from that scheme, not from a srcdoc frame', () => {
  const viewer = read('src/renderer/src/components/FileViewer.tsx')
  const csp = read('src/renderer/index.html')
  const main = read('src/main/app-main.ts')
  const ipc = read('src/main/ipc.ts')
  const preload = read('src/preload/index.ts')
  const types = read('src/shared/types.ts')

  // The premise of the fix: the app's own policy is strict, so a frame that
  // inherits it can never run a previewed page's inline script.
  assert.match(csp, /script-src 'self';/)
  // …and the app's policy allows the frame to load a document of the scheme.
  assert.match(csp, /frame-src [^;]*pi-preview:/)

  // The address is asked for as the file is read, and the frame takes it.
  assert.match(viewer, /window\.pi\.fs\s*\.previewUrl\(content\.path\)/)
  assert.match(viewer, /src=\{preview\.url\}/)
  // The frame is still a sandboxed opaque origin: scripts run, the app is out
  // of reach.
  assert.match(viewer, /sandbox="allow-scripts allow-forms"/)
  assert.doesNotMatch(viewer, /allow-same-origin/)

  // Main declares the scheme before `app` is ready (later is refused) and
  // answers it on the app session.
  assert.match(main, /^registerHtmlPreviewScheme\(protocol\)$/m)
  assert.match(main, /installHtmlPreviewProtocol\(htmlPreviews, session\.defaultSession\.protocol\)/)
  assert.ok(
    main.indexOf('registerHtmlPreviewScheme(protocol)') < main.indexOf('async function start()'),
    'the scheme is declared after the app is ready, where Electron refuses it'
  )

  // The document is read through the viewer's own gate, and only a page.
  assert.match(ipc, /ipcMain\.handle\('fs:previewUrl', async \(_event, file: unknown\)/)
  assert.match(ipc, /readFileForViewerResult\(context, file\)/)
  assert.match(ipc, /result\.file\.language !== 'html'/)
  assert.match(preload, /previewUrl: \(file: string\): Promise<string \| null>/)
  assert.match(types, /previewUrl\(file: string\): Promise<string \| null>/)
})
