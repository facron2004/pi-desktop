import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { WebContents } from 'electron'
import { BrowserUseService } from '../src/main/browser-use'
import {
  agentActionChip,
  agentRingPlacement,
  BROWSER_AGENT_FLASH_MS,
  BROWSER_AGENT_TAIL_MS
} from '../src/renderer/src/lib/browser-agent'
import { translate } from '../src/renderer/src/lib/i18n'
import type { BrowserActivity } from '../src/shared/types'

/**
 * The Browser pane's presence hint: the agent works in the page on screen, and
 * the page changing under the reader's eyes with no sign of who changed it
 * reads as the app moving on its own. The pane breathes while the agent is
 * there and each action flashes a ring where it landed.
 *
 * Three parts are worth holding: the page's box becomes the pane's ring at the
 * zoom the pane applied; a target the page cannot describe draws no ring; and
 * only the in-app page lights this pane, because a Chrome or Edge window is a
 * window of its own.
 */

const root = process.cwd()
const read = (rel: string) => readFileSync(path.resolve(root, rel), 'utf8')

/**
 * The in-app page as the service drives it: Electron's debugger calls and no
 * real web contents. `Runtime.evaluate` answers what the page would have
 * measured, decided by the selector the step asked about.
 */
function fakeGuest(answer: (expression: string) => Record<string, unknown>): {
  guest: WebContents
} {
  let attached = false
  const guest = {
    isDestroyed: () => false,
    getTitle: () => 'Counter',
    getURL: () => 'http://127.0.0.1:5173/',
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      on: () => undefined,
      once: () => undefined,
      removeListener: () => undefined,
      sendCommand: async (method: string, params?: Record<string, unknown>) =>
        method === 'Runtime.evaluate' ? answer(String(params?.expression ?? '')) : {}
    }
  } as unknown as WebContents
  return { guest }
}

/* ------------------------------------------------------------------ *
 * The page's box, in the pane's pixels
 * ------------------------------------------------------------------ */

test('a page box becomes a pane ring at the zoom the pane applied', () => {
  assert.deepEqual(agentRingPlacement({ x: 100, y: 200, width: 120, height: 32 }, 1.25), {
    left: 125,
    top: 250,
    width: 150,
    height: 40,
    chip: 'above'
  })
  assert.deepEqual(agentRingPlacement({ x: 0, y: 0, width: 120, height: 32 }, 1), {
    left: 0,
    top: 0,
    width: 120,
    height: 32,
    chip: 'below'
  })
  // A zoom the pane could not have applied never turns the ring inside out.
  const plain = { left: 10, top: 60, width: 10, height: 10, chip: 'above' as const }
  assert.deepEqual(agentRingPlacement({ x: 10, y: 60, width: 10, height: 10 }, Number.NaN), plain)
  assert.deepEqual(agentRingPlacement({ x: 10, y: 60, width: 10, height: 10 }, 0), plain)
  assert.deepEqual(agentRingPlacement({ x: 10, y: 60, width: 10, height: 10 }, Number.POSITIVE_INFINITY), plain)
})

test('a hairline element still gets a findable ring, and a top-edge target carries its chip below', () => {
  const icon = agentRingPlacement({ x: 4, y: 40, width: 1, height: 0.5 }, 1)
  assert.equal(icon.width, 8)
  assert.equal(icon.height, 8)
  assert.equal(icon.chip, 'above')

  // Within the chip's own height the label flips under the ring instead of
  // being clipped by the pane.
  assert.equal(agentRingPlacement({ x: 4, y: 2, width: 40, height: 20 }, 1).chip, 'below')
  assert.equal(agentRingPlacement({ x: 4, y: 20, width: 40, height: 20 }, 2).chip, 'above')
})

test('a ring is a flash inside the pane’s own light, never longer than it', () => {
  assert.ok(BROWSER_AGENT_FLASH_MS > 0 && BROWSER_AGENT_FLASH_MS < BROWSER_AGENT_TAIL_MS)
})

/* ------------------------------------------------------------------ *
 * What an action is called
 * ------------------------------------------------------------------ */

test('only the element-touching actions carry a chip, and each one has a Chinese reading', () => {
  assert.equal(agentActionChip('click'), 'Pi is clicking')
  assert.equal(agentActionChip('type'), 'Pi is typing')
  assert.equal(agentActionChip('press'), 'Pi is pressing a key')
  for (const action of ['open', 'reload', 'scroll', 'snapshot', 'screenshot', 'evaluate', 'console', 'tabs', 'wait']) {
    assert.equal(agentActionChip(action), null, `${action} draws no ring, so it has no chip`)
  }
  for (const key of ['Pi is clicking', 'Pi is typing', 'Pi is pressing a key']) {
    assert.notEqual(translate(key, 'zh-CN'), key, `${key} must have a Chinese reading`)
  }
})

/* ------------------------------------------------------------------ *
 * The main process announces the action, and where it landed
 * ------------------------------------------------------------------ */

test('a click tells the panel where it landed, and the model is never told', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-hint-'))
  const activities: BrowserActivity[] = []
  const { guest } = fakeGuest((expression) => {
    if (expression.includes('#hidden')) return { result: { value: { x: 0, y: 0, width: 0, height: 0 } } }
    if (expression.includes('#missing')) {
      return { exceptionDetails: { text: 'Error: No element matches that selector.' } }
    }
    return { result: { value: { x: 40, y: 60, width: 120, height: 32 } } }
  })
  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'app', visible: false }),
    getEnabled: () => true,
    userDataDir: dir,
    findGuest: () => guest,
    onActivity: (activity) => activities.push(activity)
  })
  try {
    const clicked = await service.execute('click', { selector: '#go' })
    // The box is the panel's hint. The tool result carries the sentence only:
    // the model acts on refs from a snapshot, not on coordinates.
    assert.deepEqual(clicked.details, { action: 'click' })
    assert.equal(activities.length, 1)
    assert.equal(activities[0].action, 'click')
    assert.equal(activities[0].browser, 'in-app')
    assert.deepEqual(activities[0].target, { x: 40, y: 60, width: 120, height: 32 })
    assert.ok(Number.isFinite(activities[0].at), 'an activity carries its own moment')

    // A hidden element measures nothing: the pane lights, and no ring is drawn.
    await service.execute('click', { selector: '#hidden' })
    assert.equal(activities.length, 2)
    assert.equal(activities[1].target, undefined)

    // A step the page refused still says the agent was here.
    await assert.rejects(() => service.execute('click', { selector: '#missing' }), /No element matches/)
    assert.equal(activities.length, 3)
    assert.equal(activities[2].target, undefined)
    assert.equal(activities[2].browser, 'in-app')
  } finally {
    service.dispose()
    await service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the box is measured in the step’s own script, after the scroll it caused', () => {
  const main = read('src/main/browser-use.ts')
  // One evaluation holds the element from the scroll to the click, so the box
  // describes the element that was touched rather than its replacement.
  assert.match(
    main,
    /el\.scrollIntoView\(\{ block: 'center', inline: 'center' \}\);\s*\n\s*const target = box\(el\);\s*\n\s*el\.click\(\);/
  )
  // The service reports every action, whether it landed or not.
  assert.match(main, /onActivity\?:\s*\(activity: BrowserActivity\) => void/)
  assert.match(main, /this\.options\.onActivity\?\.\(\{/)
  assert.match(main, /this\.announce\(name, session\.browser, outcome\?\.target\)/)
})

/* ------------------------------------------------------------------ *
 * The window's own wiring
 * ------------------------------------------------------------------ */

test('the activity reaches the pane through the one bridge, and the pane drops other browsers', () => {
  const appMain = read('src/main/app-main.ts')
  assert.match(appMain, /onActivity: \(activity\) => sendToWindow\(mainWindow, 'browser:activity', activity\)/)

  const preload = read('src/preload/index.ts')
  assert.match(preload, /onActivity: \(handler: \(activity: BrowserActivity\) => void\) =>/)
  assert.match(preload, /subscribe<BrowserActivity>\('browser:activity', handler\)/)

  const view = read('src/renderer/src/components/BrowserView.tsx')
  assert.match(view, /window\.pi\?\.browser\?\.onActivity\?\.\(/)
  // Chrome and Edge are windows of their own; this pane is the in-app page only.
  assert.match(view, /if \(activity\.browser !== 'in-app'\) return/)
  assert.match(view, /setAgentLit\(true\)/)
  assert.match(view, /BROWSER_AGENT_FLASH_MS/)
  assert.match(view, /BROWSER_AGENT_TAIL_MS/)
  // An action with no target takes the last ring down instead of leaving it
  // standing over a page that changed.
  assert.match(view, /setAgentAction\(activity\.target \? activity : null\)/)
  // The ring is drawn inside the page's box, from the box the action sent.
  assert.match(
    view,
    /agentAction\?\.target \? agentRingPlacement\(agentAction\.target, zoomFactor\) : null/
  )
  assert.match(view, /className="browser-pane__agent-ring"/)
  assert.match(view, /data-chip=\{ring\.chip\}/)
  assert.match(view, /aria-hidden="true"/)
  assert.match(view, /browser-pane browser-pane--agent/)
})

test('the hint is ink over the page, never a control on it', () => {
  const css = read('src/renderer/src/styles/browser-and-images.css')
  // The pane's light is a generated layer, so it adds no markup and no stop to
  // the page's own accessibility tree.
  assert.match(css, /\.browser-pane--agent::after\s*\{[\s\S]*?pointer-events:\s*none;/)
  assert.match(css, /@keyframes browser-agent-breathe/)
  assert.match(css, /\.browser-pane__agent-ring\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?pointer-events:\s*none;/)
  assert.match(css, /@keyframes browser-agent-flash/)
  // A target at the top edge carries its chip below the ring.
  assert.match(css, /\.browser-pane__agent-ring\[data-chip='below'\] \.browser-pane__agent-chip/)
  // A ring an element scrolled out of the page would leave is clipped to the
  // page, not painted over the address bar.
  assert.match(css, /\.browser-pane__view\s*\{[\s\S]*?overflow:\s*hidden;/)
  // The marks are decoration: reducing motion keeps the appearance, drops the
  // breathing and the scale.
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.browser-pane__agent-ring\s*\{[\s\S]*?animation:\s*none;/
  )
})
