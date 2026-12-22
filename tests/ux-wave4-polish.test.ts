import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const read = (file: string): string => readFileSync(path.resolve(process.cwd(), file), 'utf8')

function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  const linear = (c: number): number => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexLuminance(fgHex)
  const l2 = hexLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function tokenHex(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`))
  assert.ok(match, `missing hex token ${name}`)
  return match[1]
}

test('TurnArtifacts transitions corrupt images to failed with sr-only notice', () => {
  const artifacts = read('src/renderer/src/components/conversation/TurnArtifacts.tsx')
  assert.match(artifacts, /onError=\{\(\) => setFailed\(true\)\}/)
  assert.match(artifacts, /draggable=\{Boolean\(src && !failed\)\}/)
  assert.match(artifacts, /data-state=\{src && !failed \? 'ready' : failed \? 'failed' : 'loading'\}/)
  assert.match(artifacts, /<span className="sr-only">\{t\('This image could not be loaded\.'\)\}<\/span>/)
})

test('remote light-theme status and accent tokens satisfy WCAG AA >= 4.5:1', () => {
  const tokens = read('src/remote/src/styles/tokens.css')
  const lightStart = tokens.indexOf('@media (prefers-color-scheme: light)')
  assert.ok(lightStart >= 0, 'light-mode block missing in remote tokens.css')
  const lightBlock = tokens.slice(lightStart, tokens.indexOf('}', lightStart))

  const bg = tokenHex(lightBlock, '--m-bg')
  const elev = tokenHex(lightBlock, '--m-bg-elev')
  const sunken = tokenHex(lightBlock, '--m-bg-sunken')
  const ok = tokenHex(lightBlock, '--m-ok')
  const warn = tokenHex(lightBlock, '--m-warn')
  const danger = tokenHex(lightBlock, '--m-danger')
  const accent = tokenHex(lightBlock, '--m-accent')
  const accentSoft = tokenHex(lightBlock, '--m-accent-soft')

  for (const [label, fg, surface] of [
    ['ok on white', ok, elev],
    ['ok on bg', ok, bg],
    ['warn on white', warn, elev],
    ['warn on bg', warn, bg],
    ['danger on white', danger, elev],
    ['danger on bg', danger, bg],
    ['danger on sunken', danger, sunken],
    ['accent on accent-soft', accent, accentSoft],
    ['accent on white', accent, elev]
  ] as const) {
    assert.ok(
      contrastRatio(fg, surface) >= 4.5,
      `${label} (${fg} on ${surface}) contrast ${contrastRatio(fg, surface).toFixed(2)}:1 < 4.5:1`
    )
  }
})

test('remote Toast keeps persistent polite/assertive live regions and top-layer manual popover', () => {
  const toast = read('src/remote/src/components/Toast.tsx')
  assert.match(toast, /role="status" aria-live="polite" aria-atomic="true"/)
  assert.match(toast, /role="alert" aria-live="assertive" aria-atomic="true"/)
  assert.match(toast, /popover="manual"/)
  assert.match(toast, /element\.showPopover\?\.\(\)/)
  assert.doesNotMatch(toast, /setTimeout\(/)
})

test('remote ConnectionBanner retries active conversation and PairView exposes status/alert roles', () => {
  const banner = read('src/remote/src/components/ConnectionBanner.tsx')
  assert.match(banner, /if \(route\.view === 'conversation'\)[\s\S]{0,120}?reloadConversation\(route\.workspaceId, route\.sessionId\)/)

  const pair = read('src/remote/src/views/PairView.tsx')
  assert.match(pair, /role=\{pairing \? 'status' : pairError \? 'alert' : undefined\}/)
})

test('remote viewport tracks offsetTop, sheets guard locked/unmount, and lightbox uses native dialog', () => {
  const viewport = read('src/remote/src/lib/viewport.ts')
  assert.match(viewport, /viewport\.offsetTop/)
  assert.match(viewport, /'--m-viewport-top'/)

  const sheet = read('src/remote/src/components/Sheet.tsx')
  assert.match(sheet, /unmountingRef\.current = true/)
  assert.match(sheet, /if \(!unmountingRef\.current && !locked\) onClose\(\)/)
  assert.match(sheet, /disabled=\{locked\}/)
  assert.match(sheet, /if \(event\.target === ref\.current && !locked\) onClose\(\)/)

  const messageItem = read('src/remote/src/components/message/MessageItem.tsx')
  assert.match(messageItem, /<dialog[\s\S]{0,160}?className="m-lightbox"/)
  assert.match(messageItem, /closeRef\.current\?\.focus\(\{ preventScroll: true \}\)/)
})

test('remote markdown routes fenced blocks through CodeBlock, preserves GFM alignment, and enlarges attachment remove target', () => {
  const markdown = read('src/remote/src/lib/markdown.tsx')
  assert.match(markdown, /pre\(\{ children \}\)[\s\S]{0,600}?return <CodeBlock code=\{code\} language=\{language\} \/>/)

  const css = read('src/remote/src/styles/conversation.css')
  assert.match(css, /\.m-composer__attachment-remove::after\s*\{[\s\S]{0,120}?inset:\s*-10px/)
  assert.match(css, /:where\(\.m-md th:not\(\[align\]\), \.m-md td:not\(\[align\]\)\)\s*\{\s*text-align:\s*left/)
  assert.doesNotMatch(css, /\.m-conv__error\s*\{[^}]*-webkit-line-clamp:\s*3/)

  const api = read('src/remote/src/lib/api.ts')
  assert.match(api, /const SERVER_ERROR_MESSAGES:\s*Record<string, string>/)
})
