import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 39: a failure is a margin rule, not a red card.
 *
 * The inline notice used to be a red-soft card with a red border, red body
 * text and the same danger glyph the run summary above already wore; the
 * conversation banner was a second, larger copy of that card. Both are now a
 * 2px --status-danger rule with reading ink, and the failed summary is the one
 * alarm. These checks hold the declarations the painted UI suite measures.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the failed answer is a 2px margin rule with reading ink, not a red card', () => {
  const errorNotice = read('src/renderer/src/components/conversation/ErrorNotice.tsx')
  const inline = errorNotice.match(/export function ErrorNotice[\s\S]*?\n}\n/)?.[0] ?? ''
  assert.ok(inline, 'the inline ErrorNotice component is missing')
  assert.match(inline, /className="notice" data-level="error" role="alert"/)
  assert.match(inline, /className="notice__text"/)
  assert.doesNotMatch(inline, /CircleAlert|notice__icon/, 'the inline reason repeats the summary glyph')
  assert.doesNotMatch(inline, /<button/, 'the inline reason grew a control')

  const globalCss = read('src/renderer/src/styles/global.css')
  const errorRule =
    globalCss.match(/\.notice\[data-level='error'\]:not\(\.notice--retry\)\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(errorRule, 'the flat error notice rule is missing')
  assert.match(errorRule, /border-left:\s*2px solid var\(--status-danger\)/)
  assert.match(errorRule, /background:\s*transparent/)
  assert.match(errorRule, /border-radius:\s*0/)
  assert.match(errorRule, /color:\s*var\(--text-secondary\)/)
  assert.doesNotMatch(errorRule, /--red-soft|--status-danger-soft/, 'the failure row is washed in red again')
  assert.match(
    globalCss,
    /\.notice\[data-level='error'\]:not\(\.notice--retry\) > \.notice__icon\s*\{[^}]*display:\s*none/
  )

  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const transcriptRule =
    streamCss.match(
      /\.assistant \.assistant__body > \.notice\[data-level='error'\]:not\(\.notice--retry\)\s*\{[^}]*\}/
    )?.[0] ?? ''
  assert.ok(transcriptRule, 'the transcript failure row rule is missing')
  assert.match(transcriptRule, /align-self:\s*stretch/, 'the failure row still hugs its text')
  assert.match(transcriptRule, /width:\s*auto/, 'the failure row still sizes to its message')
  assert.match(transcriptRule, /border-left:\s*2px solid var\(--status-danger\)/)
  assert.match(transcriptRule, /background:\s*transparent/)
  assert.doesNotMatch(transcriptRule, /--status-danger-soft/, 'the failed answer is tinted again')

  // A retry notice is a progress line, not a failure row: it keeps its own
  // quiet layout and tinted icon.
  const retryRule =
    streamCss.match(/\.notice\.notice--retry\[data-level\]\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(retryRule, /background:\s*transparent/)
  assert.match(streamCss, /\.notice--retry\[data-level='error'\] \.notice__icon\s*\{[^}]*--status-danger/)
})

test('the conversation banner is the same rule one altitude down', () => {
  const errorNotice = read('src/renderer/src/components/conversation/ErrorNotice.tsx')
  assert.match(errorNotice, /className="thread-error-banner__icon"/)
  assert.match(errorNotice, /role="alert"/)
  assert.match(errorNotice, /title=\{t\(message\)\}/)

  const globalCss = read('src/renderer/src/styles/global.css')
  const banner = globalCss.match(/\.thread-error-banner\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(banner, 'the thread banner rule is missing')
  assert.match(banner, /border-left:\s*2px solid var\(--status-danger\)/)
  assert.match(banner, /background:\s*transparent/)
  assert.match(banner, /border-radius:\s*0/)
  assert.match(banner, /color:\s*var\(--text-secondary\)/)
  assert.doesNotMatch(banner, /animation:/, 'the banner still animates in')
  assert.doesNotMatch(banner, /--red-soft|--status-danger-soft/)

  // The hairline separates the banner from the turn above it; the welcome
  // copy has nothing above it and must not draw one.
  assert.match(
    globalCss,
    /\.thread__inner > \.thread-error-banner:not\(:first-child\)\s*\{[^}]*border-top:\s*1px solid var\(--border-subtle\)/
  )
  assert.match(
    globalCss,
    /\.thread-error-banner__text\s*\{[^}]*webkit-line-clamp:\s*2/
  )
  assert.match(globalCss, /\.thread-error-banner__actions \.btn\.thread-error-banner__retry\s*\{[^}]*background:\s*transparent/)

  // The banner's layout belongs to the banner, not to the side chat's sheet.
  const sideChat = read('src/renderer/src/styles/side-chat.css')
  assert.doesNotMatch(sideChat, /\.thread-error-banner__actions/, 'the banner layout still depends on the side chat stylesheet')

  // The welcome screen renders the one component instead of a second copy.
  const welcome = read('src/renderer/src/components/Welcome.tsx')
  assert.match(welcome, /<ThreadErrorBanner/)
  assert.doesNotMatch(welcome, /thread-error-banner__text/, 'the welcome banner grew a second text row')
})

test('the sidebar failure mark is the alert drawing, not a red dot', () => {
  const indicator = read('src/renderer/src/lib/session-indicator.ts')
  assert.match(indicator, /case 'error':\s*\n\s*return 'alert'/)
  assert.match(indicator, /case 'unread':\s*\n\s*return 'dot'/)
  assert.match(indicator, /case 'needs-input':\s*\n\s*return 'badge'/)

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /const mark = sessionMark\(indicator\)/)
  assert.match(sidebar, /className="session-item__alert"/)
  assert.match(sidebar, /<CircleAlert size=\{12\} aria-hidden="true" \/>/)
  assert.match(sidebar, /projectRowIndicator === 'error' \? \(/)

  const css = read('src/renderer/src/styles/sidebar-workspace.css')
  assert.match(css, /\.session-item__status,\s*\n\.session-item__alert,\s*\n\.session-item__dot\s*\{/)
  assert.match(css, /\.session-item__alert\s*\{[^}]*--status-danger/)
  assert.doesNotMatch(css, /\.session-item__dot\[data-tone='error'\]/)
  assert.match(css, /\.project__indicator\[data-indicator='error'\]\s*\{[^}]*--status-danger/)
  assert.doesNotMatch(css, /\.project__indicator\[data-indicator='error'\]::before/)
})

test('the failed summary is the one alarm, and every failure source has one row', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const failed = streamCss.match(/\.run-outcome\[data-outcome='failed'\]\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(failed, /color:\s*var\(--status-danger\)/)
  assert.doesNotMatch(streamCss, /:not\(\[data-has-duration='true'\]\)/, 'the failed state word still greys out with a duration')
  assert.match(
    streamCss,
    /\.run-outcome\[data-outcome='failed'\] \.run-outcome__meta\s*\{[^}]*--text-tertiary/
  )
  assert.match(
    streamCss,
    /\.run-outcome\[data-outcome='failed'\]\[data-foldable='true'\]:hover\s*\{[^}]*--status-danger/
  )

  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /failureNotice \? \(\s*<ErrorNotice message=\{t\(failureNotice\.text\)\}/)
  assert.doesNotMatch(thread, /NoticeMessage/, 'the runtime failure still bypasses the failure row')

  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageItem, /className="notice__text"/)
  assert.match(messageItem, /title=\{t\(item\.text\)\}/)
  assert.match(messageItem, /aria-hidden="true"/)
})
