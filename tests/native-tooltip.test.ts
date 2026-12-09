import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { keepControlName, type TipNameHost } from '../src/renderer/src/lib/native-tooltip'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/** The three attributes the guard touches, and the visible text it reads. */
function host(
  attributes: Record<string, string>,
  textContent: string | null = null
): TipNameHost & { textContent: string | null } {
  const store = new Map(Object.entries(attributes))
  return {
    textContent,
    getAttribute: (name: string) => store.get(name) ?? null,
    setAttribute: (name: string, value: string) => void store.set(name, value),
    removeAttribute: (name: string) => void store.delete(name)
  }
}

test('a control whose only name is its title keeps the name when the title is lifted', () => {
  const button = host({ title: 'Toggle sidebar' })
  keepControlName(button)
  assert.equal(button.getAttribute('aria-label'), 'Toggle sidebar')

  // An existing label is the control's own name; the title must not overwrite it.
  const labelled = host({ title: 'Hide the tools panel', 'aria-label': 'Hide the tools panel' })
  keepControlName(labelled)
  assert.equal(labelled.getAttribute('aria-label'), 'Hide the tools panel')

  // A control with visible words is already named by them.
  const worded = host({ title: 'Settings (Ctrl + ,)' }, 'Settings')
  keepControlName(worded)
  assert.equal(worded.getAttribute('aria-label'), null)

  // Nothing to lift, nothing to name.
  const bare = host({})
  keepControlName(bare)
  assert.equal(bare.getAttribute('aria-label'), null)
})

test('the app installs the guard and the guard answers only under a resting pointer', () => {
  const app = read('src/renderer/src/App.tsx')
  const guard = read('src/renderer/src/lib/native-tooltip.ts')
  assert.match(
    app,
    /useEffect\(\(\) => installNativeTooltipDisarm\(window\), \[\]\)/,
    'the native tooltip guard is not installed'
  )
  // A pointer position is the guard's whole state: outside the window it does
  // nothing, which is what keeps the markup at rest exactly as components wrote it.
  assert.match(guard, /let resting: \{ x: number; y: number \} \| null = null/)
  assert.match(guard, /if \(!resting\) return/, 'the guard runs without a resting pointer')
  // It watches the two doors a hover does not cover: a subtree that mounts under
  // the pointer, and a title React writes on a re-render.
  assert.match(guard, /observer\.observe\(doc\.documentElement, \{\s*childList: true,\s*subtree: true,\s*attributes: true,\s*attributeFilter: \['title'\]\s*\}\)/)
  // The OS bubble answers for an element, not a hover: the element under the
  // resting point is what is disarmed.
  assert.match(guard, /document\.elementFromPoint\(x, y\)/)
  assert.match(guard, /suppressNativeTitle\(el\)/, 'the title is not lifted off the element')
  // An SVG `<title>` is a tooltip too (a Mermaid diagram carries one).
  assert.match(guard, /disarmSvgTitle/, 'the SVG title is left for the OS bubble')
  assert.match(guard, /title\.remove\(\)/)
  // The pointer leaves the window with no related target; a blur clears too.
  assert.match(guard, /if \(!event\.relatedTarget\) clear\(\)/)
  assert.match(guard, /win\.addEventListener\('blur', clear\)/)
  // One frame at most per burst: the check costs a layout.
  assert.match(guard, /if \(frame !== 0\) return/)
})
