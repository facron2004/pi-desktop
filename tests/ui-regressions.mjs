/** Run after npm run build; exercises the real renderer with isolated app data. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = process.env.PI_DESKTOP_UI_OUTPUT
  ? path.resolve(process.env.PI_DESKTOP_UI_OUTPUT)
  : path.join(root, 'output', 'playwright', 'ui-regressions')

/**
 * The viewport these checks measure in.
 *
 * Several checks are geometry: the question card against the box it rests on, a
 * chip against the bar it sits in. Those numbers are only stable if the window
 * is, and a CI runner's desktop is smaller than a reader's — the app clamps its
 * default size to the work area, so a run there measured a 456px question card
 * where a reader's window gives it its 560px reading width. Pinning the size
 * makes this suite measure one layout everywhere; `PI_DESKTOP_UI_SIZE`
 * overrides it when a different window is what someone means to check.
 */
const UI_SIZE = process.env.PI_DESKTOP_UI_SIZE ?? '1480x940'
mkdirSync(output, { recursive: true })
const profile = mkdtempSync(path.join(output, 'profile-'))
const markerFile = path.join(profile, 'terminal-requests.txt')
const workspace = path.join(profile, 'workspace')
mkdirSync(workspace)
writeFileSync(path.join(workspace, 'note.txt'), 'hello from the workspace\n')
writeFileSync(path.join(workspace, 'old-only-result.txt'), 'old query result\n')
writeFileSync(path.join(workspace, 'new-only-result.txt'), 'new query result\n')
const nestedWorkspace = path.join(workspace, 'nested-project')
mkdirSync(nestedWorkspace)
writeFileSync(path.join(nestedWorkspace, 'nested-only.txt'), 'nested workspace file\n')
writeFileSync(path.join(nestedWorkspace, 'index.html'), '<!doctype html>\n')
writeFileSync(path.join(nestedWorkspace, 'main.py'), 'print("hello")\n')
writeFileSync(path.join(nestedWorkspace, 'main.rs'), 'fn main() {}\n')
writeFileSync(path.join(nestedWorkspace, 'build.mjs'), 'export {}\n')
writeFileSync(path.join(nestedWorkspace, 'types.gql'), 'query { name }\n')
// A Markdown file so the viewer's preview toggle has a document to render.
writeFileSync(path.join(nestedWorkspace, 'guide.md'), '# Guide\n\nA markdown fixture.\n')
// A 1×1 PNG so the Canvas picture strip has something real to list.
writeFileSync(
  path.join(workspace, 'shot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
)
writeFileSync(
  path.join(workspace, 'shot-two.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
)
// A listed picture whose bytes are not an image: the Canvas strip must fall
// back to its broken-picture mark instead of showing a dead image.
writeFileSync(path.join(workspace, 'broken.png'), 'not a picture\n')
const agent = path.join(profile, 'home', '.pi', 'agent')
mkdirSync(agent, { recursive: true })
const searchFixtureDir = path.join(agent, 'sessions', `--${workspace.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`)
mkdirSync(searchFixtureDir, { recursive: true })
const archivedFixtureFile = path.join(searchFixtureDir, 'archive-search-archived.jsonl')
const savedGoal = {
  text: 'Check the saved objective\n  Keep the original indentation',
  status: 'blocked',
  summary: 'The verification file is missing.\n  Attach the original fixture, then resume.'
}
for (const scope of ['active', 'archived']) {
  const timestamp = new Date(Date.now() - (scope === 'archived' ? 60_000 : 0))
  const name = `Archive scope fixture ${scope}`
  const file = path.join(searchFixtureDir, `archive-search-${scope}.jsonl`)
  const records = [
    { type: 'session', version: 3, id: `archive-search-${scope}`, cwd: workspace, timestamp: timestamp.toISOString() },
    { type: 'session_info', id: 'session-name', parentId: null, name },
    { type: 'message', id: 'prompt', parentId: 'session-name', message: { role: 'user', content: `${name} text`, timestamp: +timestamp } }
  ]
  if (scope === 'active') records.push({
    type: 'custom', id: 'saved-goal', parentId: 'prompt', timestamp: timestamp.toISOString(),
    customType: 'pi-desktop-mode', data: { mode: 'goal', goal: savedGoal }
  })
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
  utimesSync(file, timestamp, timestamp)
}
const requests = []
const questionFixture = {
  prompts: {
    normal: 'UI_QUESTION_NORMAL Arrange the report',
    plan: 'UI_QUESTION_PLAN Plan the report',
    cancel: 'UI_QUESTION_CANCEL Continue the report',
    custom: 'UI_QUESTION_CUSTOM Answer in my own words'
  },
  question: 'Which report should I prepare?',
  // The first choice carries the model's own recommendation, exactly as the
  // ask tool's instructions tell it to write one: the card must tag that row
  // and show the choice without the marker.
  options: ['Summary only (Recommended)', 'Summary and verification'],
  choices: ['Summary only', 'Summary and verification'],
  recommended: 'Recommended choice',
  prematureFile: 'should-wait-for-an-answer.txt',
  reply: 'Report choice applied',
  customAnswer: 'A one-page summary with the failing cases first',
  customReply: 'Custom answer applied'
}
const questionRequests = { normal: 0, plan: 0, cancel: 0, custom: 0 }
const planFixture = {
  original: 'UI_PLAN_REVIEW Draft a verification plan',
  revision: 'UI_PLAN_REVIEW Revise the verification plan',
  plan: '# Verification plan\n\n' + Array.from({ length: 40 }, (_, index) => `- [ ] Check section ${index + 1}`).join('\n'),
  revisedPlan: '# Revised verification plan\n\n- [ ] Write the result\n- [ ] Verify the file',
  file: 'plan-implementation.txt',
  result: 'Implemented after plan approval'
}
const planRequests = { original: 0, revision: 0, implementation: 0 }
const goalFixture = {
  original: 'UI_GOAL_FLOW Original objective',
  revised: 'UI_GOAL_FLOW Revised  objective\n  Verify both branches',
  started: 'Working on the original objective',
  automatic: 'Verified the revised objective in the automatic round',
  nextStep: 'Checking the next part of the objective',
  once: 'UI_GOAL_ONCE Verify the one-time goal',
  summary: 'Updated objective verified',
  saved: savedGoal
}
const thinkingFixture = {
  prompt: 'Check the thinking disclosure',
  first: 'Read the fixture before answering.\n  Keep the original line break.',
  second: 'The read confirms the fixture.\n\nA later step keeps its own paragraph.',
  reply: 'The fixture has been checked.'
}
const backgroundFixture = {
  prompt: 'UI_TASK_RAIL_COMMAND',
  tool: process.platform === 'win32' ? 'powershell' : 'bash',
  command: process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5'
}
const fixture = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  try {
    const payload = JSON.parse(body)
    const user = payload.messages?.findLast((message) => message.role === 'user')
    const prompt = JSON.stringify(user?.content)
    requests.push({ path: req.url, model: payload.model, prompt: prompt?.slice(0, 100) })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'ui-subagent', object: 'chat.completion.chunk', created: 1, model: payload.model,
      choices: [{ index: 0, delta, finish_reason }]
    })}\n\n`)
    const finish = (text) => {
      send({ role: 'assistant', content: text })
      send({}, 'stop')
      res.end('data: [DONE]\n\n')
    }
    const callTools = (calls) => {
      send({ role: 'assistant', tool_calls: calls.map(({ id, name, args }, index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) }
      })) })
      send({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
    }
    const callTool = (id, name, args) => callTools([{ id, name, args }])
    const holdResponse = (text, duration) => {
      send({ role: 'assistant', content: text })
      const timer = setTimeout(() => {
        send({}, 'stop')
        res.end('data: [DONE]\n\n')
      }, duration)
      res.once('close', () => clearTimeout(timer))
    }
    const userHistory = (payload.messages ?? []).filter((message) => message.role === 'user')
      .map(({ content }) => Array.isArray(content) ? content.map((part) => part.text).join('\n') : content)
      .join('\n')
    const latestUserText = Array.isArray(user?.content) ? user.content.map((part) => part.text).join('\n') : user?.content
    const planRound = userHistory.includes(planFixture.revision) ? 'revision'
      : userHistory.includes(planFixture.original) ? 'original' : undefined
    const questionRound = Object.keys(questionFixture.prompts).find((round) =>
      userHistory.includes(questionFixture.prompts[round]))
    if (questionRound) {
      const activeTools = new Set(payload.tools?.map((tool) => tool.function.name))
      assert.ok(activeTools.has('desktop_ask_user'), 'The model did not receive the question tool')
      if (questionRound === 'plan') assert.equal(activeTools.has('write'), false)
      if (++questionRequests[questionRound] === 1) {
        const args = { question: questionFixture.question, options: questionFixture.options }
        if (questionRound === 'normal') {
          callTools([
            { id: 'ui-premature-write', name: 'write', args: { path: questionFixture.prematureFile, content: 'Premature work' } },
            { id: 'ui-ask', name: 'desktop_ask_user', args },
            { id: 'ui-ask-duplicate', name: 'desktop_ask_user', args }
          ])
        } else callTool('ui-ask', 'desktop_ask_user', args)
      } else if (questionRound === 'custom') {
        assert.ok(payload.messages.some((message) => message.role === 'tool' &&
          JSON.stringify(message.content).includes(`The user answered: ${questionFixture.customAnswer}`)),
          'Pi continued without the answer the reader typed')
        finish(questionFixture.customReply)
      } else {
        assert.ok(payload.messages.some((message) => message.role === 'tool' &&
          JSON.stringify(message.content).includes(`The user selected: ${questionFixture.options[1]}`)), 'Pi continued without the selected answer')
        finish(questionFixture.reply)
      }
    } else if (planRound) {
      const tools = new Set(payload.tools?.map((tool) => tool.function.name))
      if (tools.has('exit_plan_mode')) {
        assert.equal(tools.has('write'), false, 'Planning exposed the write tool')
        assert.equal(userHistory.split('Plan Mode is active.').length - 1, 1, 'The request repeated its planning guidance')
        if (++planRequests[planRound] === 1) {
          const markdown = planRound === 'revision' ? planFixture.revisedPlan : planFixture.plan
          send({ role: 'assistant', content: markdown })
          callTool(`ui-plan-${planRound}`, 'exit_plan_mode', { plan: markdown })
        } else finish('Unexpected planning request')
      } else {
        assert.equal(planRound, 'revision', 'Pi left Plan Mode before approval')
        assert.doesNotMatch(userHistory, /Plan Mode is active\./)
        assert.ok(tools.has('write'), 'Approval did not restore the write tool')
        if (++planRequests.implementation === 1) {
          callTool('ui-plan-write', 'write', { path: planFixture.file, content: planFixture.result })
        } else finish(planFixture.result)
      }
    } else if (latestUserText === thinkingFixture.prompt) {
      const readFinished = payload.messages.some((message) => message.role === 'tool')
      if (readFinished) {
        send({ role: 'assistant', reasoning_content: thinkingFixture.second })
        finish(thinkingFixture.reply)
      } else {
        send({ role: 'assistant', reasoning_content: thinkingFixture.first })
        const timer = setTimeout(() => callTool('ui-thinking-read', 'read', { path: 'note.txt' }), 3000)
        res.once('close', () => clearTimeout(timer))
      }
    } else if (userHistory.includes(goalFixture.once)) {
      const results = payload.messages.filter(message => message.role === 'tool')
      const method = { name: 'Check the note header', check: 'The first line matches the document' }
      if (!results.length) callTool('ui-once-source', 'read', { path: 'note.txt' })
      else if (results.length === 1) {
        callTool('ui-once-pending', 'desktop_goal_finish', {
          status: 'progress', summary: 'Found the header', method: { ...method, outcome: 'pending' }
        })
      } else if (results.length === 2) {
        assert.equal(userHistory.split('Verify the pending method').length - 1, 1)
        assert.ok(userHistory.includes(method.check), 'The verification lost its success criterion')
        callTool('ui-once-check', 'read', { path: 'note.txt', limit: 1 })
      } else {
        assert.equal(results.length, 3, 'One-time completion requested another round')
        callTool('ui-once-goal', 'desktop_goal_finish', {
          status: 'complete', summary: goalFixture.summary, method: { ...method, outcome: 'effective' }
        })
      }
    } else if (userHistory.includes(goalFixture.original)) {
      const finished = payload.messages.some((message) => message.role === 'tool' && JSON.stringify(message.content).includes(goalFixture.summary))
      if (finished) {
        assert.ok(userHistory.includes('Goal records: ') && userHistory.includes('Inspect the remaining branch'),
          'The next request lost the progress record or the unresolved issue')
        const repeated = payload.messages.some((message) =>
          message.role === 'tool' && JSON.stringify(message.content).includes('No new result verified.'))
        const third = 'The second branch still needs verification.'
        if (!repeated) callTool('ui-repeat-goal', 'desktop_goal_finish', { status: 'complete', summary: goalFixture.summary })
        else if (!payload.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes(third))) {
          assert.equal(userHistory.split('Progress has stalled').length - 1, 1, 'A repeat after an empty round needs one diagnosis')
          assert.ok(!userHistory.includes('Goal review for this round'), 'Editing or pausing advanced the review')
          finish(third)
        } else {
          assert.equal(userHistory.split('Progress has stalled').length - 1, 1, 'Review or resume lost the stall diagnosis')
          assert.equal(userHistory.split('Goal review for this round').length - 1, 1, 'Expected one review after three rounds')
          assert.ok(userHistory.includes('Goal: ' + goalFixture.revised), 'The review lost the revised goal')
          holdResponse(goalFixture.nextStep, 20_000)
        }
      } else if (userHistory.includes('Goal Mode is still active.')) {
        assert.ok(userHistory.includes('Goal: ' + goalFixture.revised), 'The automatic round used a stale objective')
        holdResponse(goalFixture.automatic, 20_000)
      } else if (userHistory.includes('Continue toward the active goal.')) {
        assert.ok(userHistory.includes('Goal: ' + goalFixture.revised), 'The resumed round used a stale objective')
        callTool('ui-finish-goal', 'desktop_goal_finish', {
          status: 'progress', summary: goalFixture.summary, remaining: ['Inspect the remaining branch'],
          next: 'Check the uncovered case', verify: 'Both branches pass'
        })
      } else {
        assert.ok(userHistory.includes('Goal: ' + goalFixture.original), 'The first request omitted the goal')
        holdResponse(goalFixture.started, 5_000)
      }
    } else if (latestUserText === backgroundFixture.prompt && !payload.messages.some((message) => message.role === 'tool')) {
      callTool('ui-background-command', backgroundFixture.tool, { command: backgroundFixture.command })
    } else if (prompt?.includes('UI_TREE_CHILD')) {
      setTimeout(() => finish('Child task verified'), 1500)
    } else if (prompt?.includes('UI_TREE_PARENT') && !payload.messages.some((message) => message.role === 'tool')) {
      callTool('ui-live-agents', 'subagent', { tasks: [{ task: 'UI_TREE_CHILD inspect' }, { task: 'UI_TREE_CHILD verify' }] })
    } else finish('All delegated work verified')
  } catch (error) {
    if (!res.headersSent) res.writeHead(500)
    res.end(String(error))
  }
})
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve))
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
  api: 'openai-completions', baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`, apiKey: 'local-test',
  models: [{ id: 'sidebar-test', contextWindow: 32000, maxTokens: 1024, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
} } }))
writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  model: 'fixture/sidebar-test', thinkingLevel: 'off', permissionMode: 'full', trustProject: false, desktopNotifications: false,
  archivedSessions: [process.platform === 'win32' ? archivedFixtureFile.replaceAll('\\', '/').toLowerCase() : archivedFixtureFile]
}))

async function checkRenderer(markerFile, nestedWorkspace, workspace, goalFixture, thinkingFixture, backgroundFixture, planFixture, questionFixture) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const setInputValue = (input, value) => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  // A paused animation frame or a paint throttled by an occluded window shows
  // up here first, so the wait is generous and the failure says where focus was.
  const until = async (read, message, timeout = 15000) => {
    const deadline = performance.now() + timeout
    while (performance.now() < deadline) {
      const value = read()
      if (value) return value
      await pause(25)
    }
    const state = window.__piDesktopStore.getState()
    const tools = Object.values(state.threads).flatMap((thread) => thread.items.filter((item) => item.kind === 'tool').map((item) => ({
      name: item.toolName, status: item.status, result: item.result?.slice(0, 200), details: item.details
    })))
    const active = document.activeElement
    const focus = active instanceof HTMLElement
      ? `${active.tagName.toLowerCase()}${active.className ? `.${String(active.className).trim().split(/\s+/).join('.')}` : ''}`
      : String(active)
    const modals = document.querySelectorAll('[aria-modal="true"]').length
    const visible = document.visibilityState
    throw new Error(`${message}: ${JSON.stringify({ error: state.error, phase: state.run.phase, focus, modals, visible, tools })}`)
  }
  /**
   * A box read once the element's entrance animation has stopped.
   *
   * The hover card pops in from a slightly smaller scale, so a measurement taken
   * the frame it appears reads 244px where the card settles at 248px. The checks
   * below are about the settled card; on a loaded runner the animation is still
   * running when `until` returns, which is what made this measurement fail once in
   * a while on nothing. Wait until two animation frames agree on the rounded size
   * (and give up after a second: a card that never settles is a real failure, and
   * the checks then report the number they read).
   */
  const settleBox = async (element, timeout = 1000) => {
    // An element that mounts with an entrance animation reports that
    // animation's first frame — `pop` starts at `scale(0.985)`, so a 248px card
    // measures 244px — and on a loaded machine two consecutive samples can both
    // land there, which made this return a size taken mid-animation. Wait for
    // the element's own finite animations; an endless one (a breathing dot) is
    // filtered out rather than waited on.
    const animations = typeof element.getAnimations === 'function'
      ? element.getAnimations({ subtree: false }).filter((animation) => {
          const timing = animation.effect?.getComputedTiming?.()
          return !timing || Number.isFinite(timing.endTime)
        })
      : []
    if (animations.length > 0) {
      await Promise.race([
        Promise.all(animations.map((animation) => animation.finished.catch(() => undefined))),
        new Promise((resolve) => setTimeout(resolve, timeout))
      ])
    }
    const started = performance.now()
    let previous = -1
    while (performance.now() - started < timeout) {
      const box = element.getBoundingClientRect()
      const width = Math.round(box.width)
      if (width === previous) return box
      previous = width
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }
    return element.getBoundingClientRect()
  }

  const store = window.__piDesktopStore
  await store.getState().updateSettings({ language: 'en', terminalShell: 'cmd' })
  const passed = []
  const railSection = (title) => [...document.querySelectorAll('.task-panel__section')].find((section) =>
    section.querySelector('.task-panel__section-title')?.textContent === title
  )
  // A docked tool panel narrows the main stage and the app folds the task rail to
  // protect the reading column; a folded rail unmounts its panel after a moment,
  // so a section is read after opening the rail through its own toggle, exactly
  // as the reader does.
  const taskRailToggles = () => [...document.querySelectorAll('button[aria-label]')].filter(
    (node) => /task status/i.test(node.getAttribute('aria-label') ?? '') && node.getBoundingClientRect().width > 0
  )
  const ensureTaskRailOpen = async () => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (document.querySelector('.task-panel')) return true
      const toggle = taskRailToggles()[0]
      if (!toggle) {
        await pause(50)
        continue
      }
      toggle.click()
      await pause(50)
    }
    return Boolean(document.querySelector('.task-panel'))
  }

  await until(() => !document.getElementById('startup-screen'), 'The startup screen did not leave after bootstrap')
  // The transcript is painted once per animation frame, and Chromium stops
  // those frames for a hidden window. The harness disables backgrounding for
  // its own window (app-main.ts); if that ever stops working, say so here
  // instead of letting an unrelated check time out minutes later.
  check(document.visibilityState === 'visible', `The harness window is ${document.visibilityState}: painting is paused`)
  check(!document.getElementById('root').inert, 'The interface stayed inert after startup')
  check(!document.getElementById('root').hasAttribute('aria-hidden'), 'The interface stayed hidden from assistive technology')
  passed.push('the startup screen reveals the interactive interface after bootstrap')

  // A surface a screen reader can describe: every control carries a name, every
  // field a label, and every ARIA reference resolves. A dangling `aria-controls`
  // is what the sidebar search button had while its dialog was closed.
  const a11yProbe = () => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return false
      const style = getComputedStyle(el)
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05
    }
    const nameOf = (el) => [
      el.getAttribute('aria-label'),
      el.getAttribute('aria-labelledby'),
      el.getAttribute('title'),
      el.textContent
    ].filter((value) => typeof value === 'string' && value.trim().length > 0).join(' ')
    const labelOf = (el) => {
      const id = el.getAttribute('id')
      const explicit = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null
      if (explicit && explicit.textContent.trim()) return true
      const wrapping = el.closest('label')
      if (wrapping && wrapping.textContent.trim()) return true
      return Boolean(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'))
    }
    const unnamed = [...document.querySelectorAll('button, [role="button"], a[href]')]
      .filter((el) => visible(el) && !nameOf(el).trim())
      .map((el) => el.className || el.tagName)
    const unlabeled = [...document.querySelectorAll('input, textarea, select')]
      .filter((el) => visible(el) && el.type !== 'hidden' && !labelOf(el))
      .map((el) => el.className || el.tagName)
    const broken = []
    for (const attr of ['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-activedescendant']) {
      for (const el of document.querySelectorAll('[' + attr + ']')) {
        for (const id of (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean)) {
          if (!document.getElementById(id)) broken.push(attr + '=' + id)
        }
      }
    }
    const counts = new Map()
    for (const el of document.querySelectorAll('[id]')) {
      const id = el.getAttribute('id')
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    const duplicateIds = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id)
    return { unnamed, unlabeled, broken, duplicateIds }
  }
  const mainA11y = a11yProbe()
  check(mainA11y.unnamed.length === 0, `Controls with no accessible name: ${mainA11y.unnamed.join(', ')}`)
  check(mainA11y.unlabeled.length === 0, `Fields with no label: ${mainA11y.unlabeled.join(', ')}`)
  check(mainA11y.broken.length === 0, `Dangling ARIA references: ${mainA11y.broken.join(', ')}`)
  check(mainA11y.duplicateIds.length === 0, `Duplicate ids: ${mainA11y.duplicateIds.join(', ')}`)
  const searchToggle = document.querySelector('.sidebar__head-btn')
  check(searchToggle, 'The sidebar has no search button to probe')
  check(
    !searchToggle.hasAttribute('aria-controls'),
    'The closed search dialog is still referenced by the search button'
  )
  searchToggle.click()
  const searchDialog = await until(
    () => document.getElementById('conversation-search-dialog'),
    'The conversation search dialog did not open'
  )
  check(
    searchToggle.getAttribute('aria-controls') === 'conversation-search-dialog',
    'The open search dialog is not referenced by its button'
  )
  check(searchDialog.getAttribute('role') === 'dialog', 'The conversation search surface is not a dialog')
  // A combobox names the widget it actually pops. This one only pops the
  // recents listbox, so a closed dialog leaves nothing to name.
  const searchCombo = searchDialog.querySelector('input[role="combobox"]')
  check(searchCombo, 'The conversation search field is not a combobox')
  check(
    !searchCombo.hasAttribute('aria-controls') ||
      Boolean(document.getElementById(searchCombo.getAttribute('aria-controls'))),
    'The search field controls an element that does not exist'
  )
  const searchControls = searchCombo.getAttribute('aria-controls')
  if (searchControls) {
    check(
      searchControls.split(/\s+/).every((id) => document.getElementById(id)?.getAttribute('role') === 'listbox'),
      'The search combobox controls something that is not its listbox popup'
    )
  }
  searchToggle.click()
  await pause(200)
  check(
    !document.getElementById('conversation-search-dialog'),
    'The conversation search dialog did not close'
  )
  // Closing from the button that opened it must hand the keyboard back; a raw
  // state toggle leaves focus on <body> and the next Tab starts over.
  await until(
    () => document.activeElement === searchToggle,
    'Closing the conversation search left the keyboard on the page'
  )
  passed.push('every control is named and every ARIA reference resolves')

  // Emoji have to draw, and there are two roads to that. The OS font registry
  // can point at nothing even when the emoji file exists — that is the machine
  // the bridge and the FontFace were written for. But the app asks first
  // (`lib/emoji-probe.ts`): when the system's own fallback draws an emoji it
  // skips a 10 MB read, a 10 MB bridge copy and a font parse at launch, so the
  // face is deliberately absent there. Asserting the face alone asserted the
  // one road the app stopped taking, and failed on every machine whose emoji
  // already work — this check asked CI for a 10 MB parse it had just optimised
  // away.
  const emojiFaceRegistered = () =>
    [...document.fonts].some((face) =>
      face.family.replace(/['"]/g, '') === 'Pi Desktop Emoji')
  const emojiFaceLoaded = () =>
    [...document.fonts].some((face) =>
      face.family.replace(/['"]/g, '') === 'Pi Desktop Emoji' && face.status === 'loaded')
  // The same canvas probe the app takes, with the same generic family. A
  // registered FontFace is not part of Chromium's fallback list, so this answer
  // is about the system and the face above cannot satisfy it.
  const systemDrawsEmoji = () => {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 48
      canvas.height = 48
      const context = canvas.getContext('2d')
      if (!context) return false
      const draw = (codepoint) => {
        context.clearRect(0, 0, canvas.width, canvas.height)
        context.font = '32px sans-serif'
        context.fillStyle = '#000'
        context.fillText(String.fromCodePoint(codepoint), 4, 34)
        return canvas.toDataURL()
      }
      const emoji = draw(0x1f600)
      // Identical bitmaps mean the box: the codepoint no font has is this
      // machine's tofu, and the emoji drew it.
      return emoji !== '' && emoji !== draw(0x10ffff)
    } catch {
      return false
    }
  }
  if (systemDrawsEmoji()) {
    check(
      !emojiFaceRegistered(),
      'Pi Desktop Emoji font face was registered even though the system already draws emoji'
    )
  } else {
    await until(
      () => emojiFaceLoaded(),
      'Emoji would draw as tofu: the system has no glyph and no face was registered',
      15000
    )
  }
  passed.push('emoji draw, from the system font or from the face the app registers without duplicate load')

  // The mark follows a live theme switch: its fills are stylesheet classes
  // rather than presentation attributes, because an attribute naming a custom
  // property is resolved once on some Chromium builds and then ignores the
  // change. Read the sidebar copy — the one readers see — and keep asserting
  // the attribute while polling, because the app writes `data-theme` from the
  // stored settings on its own schedule and a startup burst can put it back
  // under the test between two reads.
  const markRects = () => {
    const inSidebar = [...document.querySelectorAll('.sidebar .pi-logo rect')]
    return inSidebar.length > 0 ? inSidebar : [...document.querySelectorAll('.pi-logo rect')]
  }
  check(markRects().length > 0, 'The Pi mark is missing from the sidebar')
  const blueFill = () => getComputedStyle(markRects()[0]).fill
  const originalTheme = document.documentElement.dataset.theme
  const themedBlue = (theme) =>
    until(
      () => {
        document.documentElement.dataset.theme = theme
        const fill = blueFill()
        return fill === (theme === 'dark' ? 'rgb(63, 111, 224)' : 'rgb(0, 32, 144)') ? fill : null
      },
      `The Pi mark did not use the ${theme} theme's blue: ` +
        `fill=${blueFill()} theme=${document.documentElement.dataset.theme} original=${originalTheme}`
    )
  const darkLogoBlue = await themedBlue('dark')
  const lightLogoBlue = await themedBlue('light')
  if (originalTheme) document.documentElement.dataset.theme = originalTheme
  else delete document.documentElement.dataset.theme
  check(
    darkLogoBlue === 'rgb(63, 111, 224)' && lightLogoBlue === 'rgb(0, 32, 144)',
    `The Pi mark did not use its theme-specific blue: dark=${darkLogoBlue}, light=${lightLogoBlue}`
  )
  passed.push('the Pi mark uses the light and dark theme colours')

  // App messages float below the title bar in the upper part of the window,
  // not inside the composer and not in the middle of the conversation: a
  // confirmation must never push the box the user is typing in, and it must
  // not sit on top of the answer being read.
  const composerBeforeToast = document.querySelector('.composer')?.getBoundingClientRect()
  check(composerBeforeToast, 'The composer is missing while checking the app toast')
  store.getState().showToast('Toast placement check')
  const appToast = await until(() => document.querySelector('.app-toast'), 'The app toast did not render')
  // The card fades in while rising a few pixels, so the settled position is
  // what the placement means — measure once the animation has finished rather
  // than on its first frame.
  const appToastBox = await until(() => {
    const box = document.querySelector('.app-toast')?.getBoundingClientRect()
    if (!box || box.width === 0) return undefined
    const dx = Math.abs(box.left + box.width / 2 - innerWidth / 2)
    return dx <= 2 && box.top > 0 && box.top < innerHeight / 3 ? box : undefined
  }, 'The app toast is not in the upper part of the window')
  check(appToast.closest('.composer') === null, 'The app toast is rendered inside the composer')
  check(appToastBox.width > 0 && appToastBox.height > 0, 'The app toast has no size')
  // Centred across, under the bar: an edge-anchored card read as something
  // sliding in from the side, and the middle of the window covered the answer.
  check(
    appToastBox.top >= 0 && appToastBox.right <= innerWidth + 1,
    'The app toast runs outside the window'
  )
  const composerAfterToast = document.querySelector('.composer').getBoundingClientRect()
  check(
    Math.abs(composerAfterToast.top - composerBeforeToast.top) <= 1 &&
      Math.abs(composerAfterToast.height - composerBeforeToast.height) <= 1,
    'The app toast moved the composer'
  )
  appToast.querySelector('.app-toast__close')?.click()
  await until(() => !document.querySelector('.app-toast'), 'The app toast did not dismiss')
  passed.push('app messages appear in the upper part of the window without moving the composer')

  const visibleToolPanel = () => document.querySelector('.tool-panel:not([hidden])')
  // A page opens the way the panel does it: the `+` creates a new tab, and its
  // start page turns that tab into the chosen page. A page already open is only
  // focused, never added twice.
  const openToolPage = async (view, label) => {
    if (!visibleToolPanel()) {
      const toggle = [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === 'Show tools panel')
      toggle?.click()
    }
    await until(() => visibleToolPanel()?.querySelector('.tool-panel__new-tab'), 'The workspace panel did not open')
    const tab = [...document.querySelectorAll('.tool-panel__tab')].find((node) => node.textContent?.includes(label))
    if (tab) {
      tab.click()
      return
    }
    document.querySelector('.tool-panel__new-tab').click()
    const card = await until(
      () => document.querySelector(`.tool-start .tool-menu__card[data-tool="${view}"]`),
      `The new-tab page has no ${label} card`
    )
    card.click()
  }

  const modes = []
  const childStates = []
  const offMode = window.pi.runtime.onEvent(({ event }) => {
    if (event.type === 'extension_ui_request' && event.method === 'setStatus' && event.statusKey === 'pi-desktop-mode') {
      modes.push(event.statusText)
    }
    if (event.type === 'tool_execution_update' && event.toolName === 'subagent') {
      childStates.push(event.partialResult?.details?.results?.map((result) => result.status) ?? [])
    }
  })
  try {
    for (const mode of ['plan', 'goal', 'swarm', 'default']) {
      await store.getState().setAgentMode(mode)
      const state = store.getState()
      const sessionKey = state.activeSessionFile ?? state.draftId
      const runtimeIsLive = sessionKey ? await window.pi.runtime.has(sessionKey) : false
      check(!state.error, `Pi rejected ${mode}: ${state.error} (session=${sessionKey}, runtimeLive=${runtimeIsLive})`)
      check(state.status.phase === 'ready' && state.agentMode === mode && modes.at(-1) === mode, `Pi did not confirm ${mode}`)
    }
    passed.push('task modes round-trip through the bundled Pi CLI')

    await store.getState().updateSettings({ permissionMode: 'ask' })
    // Each round asks the same question with the same options, so a dialog left
    // over from the previous round satisfies every content check below — and its
    // list is not the one that will take focus. Hold this round's own dialog:
    // the wait refuses a node it already saw.
    let previousDialog = null
    for (const [round, mode] of [['normal', 'default'], ['custom', 'default'], ['plan', 'plan'], ['cancel', 'goal']]) {
      if (store.getState().agentMode !== mode) await store.getState().setAgentMode(mode)
      await store.getState().send(questionFixture.prompts[round], [])
      const choice = await until(() => {
        const dialog = document.querySelector('.modal--prompt')
        return dialog && dialog !== previousDialog ? dialog : null
      }, 'The user question did not open')
      previousDialog = choice
      const options = choice.querySelector('[role="listbox"]')
      check(options && choice.querySelector('.modal__title').textContent === questionFixture.question,
        'The user question was replaced by a different dialog')
      // Each row is a number chip plus its label, so the choice's text lives in
      // the label element rather than in the row's whole text.
      const optionLabels = [...options.querySelectorAll('[role="option"]')]
        .map((option) => (option.querySelector('.modal__option-label')?.textContent ?? option.textContent).trim())
      check(optionLabels.join('|') === questionFixture.choices.join('|'),
        'The dialog did not show the model’s choices without their recommendation markers')
      // A question is answered from the box it is about, so it docks on the
      // composer instead of covering the window: the transcript above it stays
      // readable, and nothing dims the app behind it. The card's own entry
      // animation scales it, so wait for those animations rather than for a
      // guessed pause — a scaled rectangle is not centred on anything, and a
      // busy machine (this suite runs beside other Electron instances) used to
      // be measured halfway through the dock.
      await until(() => {
        const animations = choice.getAnimations?.({ subtree: true }) ?? []
        return animations.every((animation) =>
          animation.playState === 'finished' || animation.playState === 'idle'
        )
      }, 4000)
      await pause(40)
      const composerEl = document.querySelector('.composer')
      const composerBox = composerEl.getBoundingClientRect()
      const cardBox = choice.getBoundingClientRect()
      check(Boolean(choice.closest('.composer-ask')) && Boolean(choice.closest('.main__body')),
        'The question did not dock on the composer')
      check(!document.querySelector('.modal-layer'), 'A docked question still laid a full-window layer over the app')
      check(!choice.hasAttribute('aria-modal'), 'A docked question still announces itself as a modal')
      check(!choice.querySelector('.modal__context'), 'The docked question repeated the conversation name it rests on')
      check([...options.querySelectorAll('[role="option"] .modal__option-mark')]
        .map((mark) => mark.textContent.trim()).join('|') ===
        questionFixture.options.map((_, index) => String(index + 1)).join('|'),
        'The question options are no longer numbered')
      // The choice the model advised opens picked and wears a tag saying so:
      // answering is one key away, and the recommendation is not read as part
      // of the choice's own sentence.
      const advisedRows = [...options.querySelectorAll('[role="option"]')].filter((row) =>
        row.querySelector('.modal__option-rec'))
      check(advisedRows.length === 1, `The question tagged ${advisedRows.length} rows as recommended`)
      check(advisedRows[0]?.querySelector('.modal__option-rec')?.textContent.trim() === questionFixture.recommended,
        'The advised row does not say it is the recommendation')
      check(advisedRows[0]?.getAttribute('aria-selected') === 'true' &&
        advisedRows[0]?.querySelector('.modal__option-label')?.textContent.trim() === questionFixture.choices[0],
        'The question did not open on the advised choice')
      check(Boolean(choice.querySelector('.modal__answer-input')), 'The question lost its own-words answer line')
      // The question is the input's top half, Codex's bottom pane: the pane ends
      // where the box begins, shares its width and sits on its axis. There is no
      // gap and no inset — the two halves are one sheet.
      check(Math.abs(cardBox.bottom - composerBox.top) <= 1,
        `The question pane is not flush on the input box (${cardBox.bottom} vs ${composerBox.top})`)
      const cardWidth = choice.offsetWidth
      check(Math.abs(cardWidth - composerEl.offsetWidth) <= 1,
        `The question pane is not the input box's width (${cardWidth} of ${composerEl.offsetWidth})`)
      check(Math.abs(cardBox.left - composerBox.left) <= 1,
        `The question pane is not on the input box's axis (${cardBox.left} vs ${composerBox.left})`)
      check(store.getState().run.phase === 'waiting_approval', 'Pi did not pause while waiting for an answer')
      if (round === 'cancel') {
        const cancel = [...choice.querySelectorAll('.modal__foot button')].find((button) => button.textContent.trim() === 'Cancel')
        cancel.click()
        await until(() => !choice.isConnected && !store.getState().isStreaming, 'Cancelling the question did not settle the run')
        check(document.querySelector('.goal-bar[data-status="blocked"]'), 'The cancelled question did not pause the goal')
      } else if (round === 'custom') {
        // The reader may answer in their own words instead of picking a row:
        // typing clears the choice, and 发送 sends the text as the answer.
        const field = choice.querySelector('.modal__answer-input')
        check(field, 'The question has no own-words answer line')
        setInputValue(field, questionFixture.customAnswer)
        await pause(80)
        check(!options.querySelector('[role="option"][aria-selected="true"]'),
          'Typing an answer left an option selected')
        const send = [...choice.querySelectorAll('.modal__foot button')].find((button) => button.textContent.trim() === 'Send')
        check(send && !send.disabled, 'The typed answer did not enable Send')
        send.click()
        await until(() => !choice.isConnected && !store.getState().isStreaming && store.getState().items.some((item) =>
          item.kind === 'assistant' && item.blocks.some((block) => block.type === 'text' && block.text.includes(questionFixture.customReply))
        ), 'The answer typed by the reader did not resume the requesting conversation')
        check(store.getState().items.some((item) => item.kind === 'tool' && item.toolName === 'desktop_ask_user' &&
          item.details?.answer === questionFixture.customAnswer && item.details?.custom === true),
          'The conversation did not record the answer the reader typed')
      } else {
        // Re-read the list on every poll: a re-render hands focus to the node
        // that is on screen now, which is not always the one captured above.
        const focusedOptions = await until(() => {
          const dialog = document.querySelector('.modal--prompt')
          const list = dialog?.querySelector('[role="listbox"]')
          return list && document.activeElement === list ? list : null
        }, 'The choice list did not receive keyboard focus')
        focusedOptions.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
        await until(() => focusedOptions.querySelector('[aria-selected="true"] .modal__option-label')?.textContent.trim() ===
          questionFixture.choices[1], 'Keyboard navigation did not select the second option')
        focusedOptions.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await until(() => !choice.isConnected && !store.getState().isStreaming && store.getState().items.some((item) =>
          item.kind === 'assistant' && item.blocks.some((block) => block.type === 'text' && block.text.includes(questionFixture.reply))
        ), 'The selected answer did not resume the requesting conversation')
        check(store.getState().items.some((item) => item.kind === 'tool' && item.toolName === 'desktop_ask_user' &&
          item.details?.answer === questionFixture.options[1]), 'The conversation did not record the selected option')
        // The row that asked the question carries the decision as well: the
        // answer is half of the exchange, and a row that stops at the question
        // makes the reader open the card to learn what was decided. A settled
        // turn folds its whole process, so the row is mounted again by opening
        // the fold — the same path a reader takes to re-read it.
        const answeredRow = await until(() => {
          const chip = document.querySelector('.tool-link__answer')
          if (chip) return chip
          const fold = document.querySelector('.run-outcome[aria-expanded="false"]') ??
            document.querySelector('.process__head[aria-expanded="false"]')
          fold?.click()
          return null
        }, 'The question row did not carry its answer')
        check(answeredRow.textContent.includes(questionFixture.choices[1]),
          `The question row did not summarise the answer (${answeredRow.textContent})`)
        check(Boolean(answeredRow.querySelector('.tool-link__answer-mark')),
          'The answer is not marked apart from the question it answers')
      }
      check(store.getState().agentMode === mode, 'The question changed the conversation’s mode')
      await store.getState().newChat()
    }
    await store.getState().updateSettings({ permissionMode: 'full' })
    passed.push('user questions dock on the composer, take a picked or typed answer, and settle cleanly when cancelled')

    await store.getState().setAgentMode('plan')
    await store.getState().send(planFixture.original, [])
    const planReview = () => document.querySelector('.modal--plan-review')
    await until(planReview, 'Pi did not open the plan review')
    // Re-read on every poll, like the question dialog above: focus lands on the
    // node that is on screen, and a re-render can hand the review a new one.
    const planBody = await until(() => {
      const body = planReview()?.querySelector('.modal__plan')
      return body && document.activeElement === body ? body : null
    }, 'The plan document did not receive keyboard focus')
    check(planBody.scrollHeight > planBody.clientHeight && planBody.textContent.includes('Check section 40'), 'The long plan did not scroll inside the review')
    const reviewDialog = planBody.closest('.modal--plan-review')
    const footer = reviewDialog.querySelector('.modal__foot').getBoundingClientRect()
    check(footer.top >= planBody.getBoundingClientRect().bottom - 1 && footer.bottom <= innerHeight, 'The review actions fell outside the window')
    planBody.scrollTop = planBody.scrollHeight
    check(planBody.scrollTop > 0, 'The plan content cannot be scrolled')
    const action = (label) => [...planReview().querySelectorAll('.modal__foot button')].find((button) => button.textContent.trim() === label)
    action('Keep planning').click()
    await until(() => !planReview() && !store.getState().isStreaming, 'Continuing planning did not settle the turn')
    check(store.getState().agentMode === 'plan', 'Continuing planning left Plan Mode')
    await until(() => document.activeElement === document.querySelector('.composer__input'), 'Revision focus did not return to the composer')

    await store.getState().send(planFixture.revision, [])
    await until(() => planReview()?.querySelector('.modal__plan')?.textContent.includes('Revised verification plan'), 'The revised plan was not submitted for review')
    check(planReview().querySelector('.modal__plan').scrollTop === 0, 'The revised plan inherited the previous scroll position')
    action('Start implementation').click()
    await until(() => !store.getState().isStreaming && store.getState().items.some((item) =>
      item.kind === 'tool' && item.toolCallId === 'ui-plan-write' && item.status === 'ok'
    ), 'Pi did not implement the approved revision')
    check(store.getState().agentMode === 'default', 'Approval did not leave Plan Mode')
    passed.push('plan review supports reading, revision and explicit approval through the bundled Pi CLI')
    await store.getState().newChat()

    const goalButton = (title) => document.querySelector(`.goal-bar__actions button[title="${title}"]`)
    const goalReplyIncludes = (text, start = 0) => store.getState().items.slice(start).some((item) =>
      item.kind === 'assistant' && item.blocks.some((block) => block.type === 'text' && block.text.includes(text))
    )
    // The mode chip only exists while a task mode is on, so it must grow to the
    // right of the permission control instead of pushing 完全访问 sideways.
    //
    // Measured **inside the bar**, not against the window: the composer is
    // centred and capped at `--content-w`, so a narrow window that widens it —
    // the task rail folding, a scrollbar coming or going — moves the whole box
    // and every control in it without moving anything within the bar. The bug
    // this guards against is the chip being placed *before* the permission
    // control, which moves it inside the bar by the chip's own width.
    const barLeft = () => document.querySelector('.composer__bar')?.getBoundingClientRect().left ?? NaN
    const pickerOffset = () => {
      const picker = document.querySelector('.permission-picker')?.getBoundingClientRect()
      return picker ? picker.left - barLeft() : NaN
    }
    const composerWidth = () => Math.round(document.querySelector('.composer')?.getBoundingClientRect().width ?? 0)
    const permissionBeforeMode = document.querySelector('.permission-picker')?.getBoundingClientRect()
    check(permissionBeforeMode, 'The permission control is missing while checking the composer bar')
    const offsetBeforeMode = pickerOffset()
    const composerWidthBefore = composerWidth()
    await store.getState().setAgentMode('goal')
    const modeChipBox = await until(
      () => document.querySelector('.composer__mode')?.getBoundingClientRect(),
      'The goal mode chip did not render'
    )
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const permissionAfterMode = document.querySelector('.permission-picker')?.getBoundingClientRect()
    check(
      permissionAfterMode &&
        Math.abs(pickerOffset() - offsetBeforeMode) <= 1,
      `Picking a mode moved the permission control inside the bar: before=${offsetBeforeMode} after=${pickerOffset()} ` +
        `composer=${composerWidthBefore}->${composerWidth()} inner=${innerWidth}`
    )
    check(
      modeChipBox.left >= permissionAfterMode.right - 0.5,
      'The mode chip sits in front of the permission control instead of after it'
    )
    await store.getState().send(goalFixture.original, [])
    await until(() => goalReplyIncludes(goalFixture.started), 'The first goal request did not reach the model')
    await until(() => document.querySelector('.goal-bar'), 'The goal bar did not appear for a live goal')
    // The bar states the goal, its run state and how to pause, edit or clear it,
    // so the composer must not repeat "Goal Mode" underneath it.
    check(
      !document.querySelector('.composer__mode'),
      'The composer still wears the goal mode chip while the goal bar already says it'
    )
    // The actions row is the run control and the bin; the objective itself is
    // the editor, the way the conversation title is, and nothing opens a panel.
    await until(() => store.getState().isStreaming &&
      [...document.querySelectorAll('.goal-bar__actions button')].map((button) => button.getAttribute('title')).join('|') ===
        'Pause|Delete', 'A running goal does not offer exactly pause and delete in its actions row')
    check(Boolean(document.querySelector('button.goal-bar__objective')),
      'The running goal has no pressable objective to edit')
    check(!document.querySelector('.goal-bar__details-trigger, .goal-details'), 'The goal bar still opens a details panel')
    // A live goal is a line, not a gray bubble. The pill is the surface for the
    // states that ask for attention (paused, blocked); while the round is going
    // the bar rides the composer's own background, so the reader sees the words
    // and controls instead of a card floating over the conversation.
    const liveInner = document.querySelector('.goal-bar[data-status="active"] .goal-bar__inner')
    const liveSurface = liveInner ? getComputedStyle(liveInner) : null
    // The gray pill is what must be gone, and the edge holds still: the bar is
    // a line, and its live state is words — the mark, the status word and the
    // ticking clock — never a breathing surface.
    check(
      liveSurface?.backgroundColor === 'rgba(0, 0, 0, 0)',
      `A live goal still paints its gray bubble (${liveSurface?.backgroundColor})`
    )
    check(liveSurface?.animationName === 'none',
      `The live goal bar still animates (${liveSurface?.animationName})`)
    // ...but the edge stays: a bar with neither fill nor outline read as a
    // missing element rather than as a line above the composer. The used width
    // can be fractional under display scaling, so it is "any width, any ink".
    const liveBorderWidth = Number.parseFloat(liveSurface?.borderTopWidth ?? '0')
    check(
      liveBorderWidth > 0 && liveSurface?.borderTopColor !== 'rgba(0, 0, 0, 0)',
      `The live goal bar lost its edge (${liveSurface?.borderTopWidth}/${liveSurface?.borderTopColor})`
    )
    // The run's clock lives on that line now, and it is a reading: it ticks
    // while the round is going instead of hiding behind a popover.
    const goalElapsed = await until(() => {
      const reading = document.querySelector('.goal-bar__elapsed')
      return reading && /\d/.test(reading.textContent) ? reading : null
    }, 'A running goal has no run duration on its bar')
    check(goalElapsed.getAttribute('title') === 'Run duration', 'The goal bar duration is unnamed')
    // The objective is the editor, and the field saves the way the title's
    // does: leaving it confirms. The revised goal keeps its line break, which
    // is the one thing the title's field cannot carry.
    document.querySelector('button.goal-bar__objective').click()
    const goalEditor = await until(() => document.querySelector('.goal-bar__input'), 'Goal editor did not open while running')
    check(document.activeElement === goalEditor, 'Opening the goal editor did not move focus into it')
    check(goalEditor.value === goalFixture.original, 'The goal editor did not start from the objective')
    setInputValue(goalEditor, goalFixture.revised)
    goalEditor.blur()
    await until(() => document.querySelector('.goal-bar__objective')?.textContent === goalFixture.revised, 'Pi did not confirm the exact multiline edit')
    await until(() => goalReplyIncludes(goalFixture.automatic), 'The edited objective did not reach the automatic round', 15000)
    goalButton('Pause').click()
    await until(() => !store.getState().isStreaming && document.querySelector('.goal-bar[data-status="paused"]'), 'Pausing did not settle the goal')
    // A settled round keeps its reading: the bar still says how long the round
    // that stopped took, rather than blanking the clock with the run.
    check(/\d/.test(document.querySelector('.goal-bar__elapsed')?.textContent ?? ''),
      'The paused bar lost the duration of the round it stopped')
    await until(() => goalButton('Resume') && !goalButton('Resume').disabled, 'Resume stayed disabled after pause')
    goalButton('Resume').click()
    await until(() => goalReplyIncludes(goalFixture.nextStep), 'A milestone stopped the continuous goal')
    check(store.getState().isStreaming && goalButton('Pause') && !document.querySelector('.goal-done'),
      'A model report ended the goal before the user did')
    check(store.getState().items.some((item) => item.kind === 'tool' && item.toolName === 'desktop_goal_finish' &&
      item.details?.status === 'unchanged'), 'A repeated completion was counted as a new milestone')
    // Exercise both stop paths inside the next request. A previous copy of
    // the same response must not count as evidence that Resume reached Pi.
    for (const stop of ['message', 'button']) {
      if (stop === 'message') await store.getState().send('停', [])
      else (await until(() => document.querySelector('button.composer__send--stop'), 'Missing Stop button')).click()
      await until(() => !store.getState().isStreaming && document.querySelector('.goal-bar[data-status="paused"]'),
        `The ${stop} did not pause the continuous goal`)
      check(!store.getState().items.some((item) => item.kind === 'user' && item.pending), 'Stop left a pending prompt')
      const start = store.getState().items.length
      await store.getState().send('/goal resume', [])
      await until(() => store.getState().isStreaming && goalReplyIncludes(goalFixture.nextStep, start),
        `The goal did not resume after stopping via ${stop}`)
    }
    await store.getState().runTaskCommand('/desktop-goal complete ' + goalFixture.summary)
    // A finished goal leaves the composer for the end of the transcript: the
    // bar was a header for work that is over, so the closing row carries the
    // objective — one line, and nothing else printed under it.
    const goalDone = await until(() => {
      const row = document.querySelector('.goal-done')
      return row && !store.getState().isStreaming ? row : null
    }, 'The finished goal did not become a closing row')
    check(!document.querySelector('.goal-bar'), 'A finished goal kept its bar above the composer')
    check(goalDone.querySelector('.goal-done__objective')?.textContent === goalFixture.revised,
      'The completed row lost the objective')
    // The completion summary is not written out: a paragraph block under the
    // last answer read as a second answer. It stays reachable as the tooltip.
    check(!goalDone.querySelector('.goal-done__summary'), 'The completed row printed its summary as a block')
    check(!(goalDone.textContent ?? '').includes(goalFixture.summary), 'The completed row wrote the summary out')
    check(goalDone.getAttribute('title')?.includes(goalFixture.summary) === true,
      'The completed row lost the completion summary entirely')
    check(Math.round(goalDone.getBoundingClientRect().height) <= 40,
      `The completed row is not one line: ${Math.round(goalDone.getBoundingClientRect().height)}px`)
    check(goalDone.querySelectorAll('button').length === 0,
      'The completed row grew a control back')
    const threadInner = document.querySelector('.thread__inner')
    check(threadInner?.contains(goalDone), 'The completed row did not sit at the end of the conversation')
    await until(() => [...document.querySelectorAll('.run-outcome__label')].some((label) => label.textContent.includes('Elapsed')), 'The manually resumed round did not have its elapsed summary')
    check(
      ![...document.querySelectorAll('.run-outcome__label')].some((label) =>
        /Continued automatically|Resumed goal/.test(label.textContent || '')
      ),
      'A Goal Mode round still wears a continuation slogan'
    )

    const goalFile = store.getState().activeSessionFile
    const originalPrompt = await until(() => store.getState().forkTargets.find(({ text }) => text === goalFixture.original), 'Pi did not offer the original goal prompt for editing')
    // Editing a completed goal is not offered any more, so the rewind is made
    // from the request that created it; the restored branch brings the live
    // objective back, which is what the bar has to agree with.
    await store.getState().editMessageFrom(originalPrompt.entryId, goalFixture.original)
    await until(() => document.querySelector('.goal-bar__objective')?.textContent === goalFixture.original, 'Rewinding kept the goal or edit draft from the branch that was left')
    check(store.getState().activeSessionFile === goalFile && store.getState().agentMode === 'goal', 'Rewinding failed to restore Goal Mode in the same conversation')
    await store.getState().setAgentMode('plan')
    goalButton('Delete').click()
    await until(() => !document.querySelector('.goal-bar'), 'The retained goal did not clear')
    check(store.getState().agentMode === 'plan', 'Clearing the goal left Plan Mode')
    passed.push('the bundled Pi CLI edits, continues, pauses, resumes and rewinds a goal')

    const cold = await until(() => store.getState().sessions.find(({ name }) => name === 'Archive scope fixture active'), 'The saved goal fixture was missing')
    // Skip speculative prewarming here so this exercises the verified disk read.
    await store.getState().selectSession({ ...cold, messageCount: 0 })
    const blockedBar = await until(() => document.querySelector('.goal-bar[data-status="blocked"]'), 'The saved blocker did not render')
    check(!(await window.pi.runtime.has(cold.file)), 'Reading a blocked goal started a Pi process')
    // A blocker's reason is part of the bar's own line now: "Blocked" with no
    // reason would be a dead end, and there is no panel to open.
    check(blockedBar.querySelector('.goal-bar__objective')?.textContent === goalFixture.saved.text,
      'The blocked bar lost the saved objective')
    const reason = blockedBar.querySelector('.goal-bar__summary')
    check(reason?.textContent?.includes(goalFixture.saved.summary),
      'The blocked bar lost its blocker')
    check(reason.getAttribute('title') === goalFixture.saved.summary, 'The blocked bar lost the full blocker text')
    check(!blockedBar.querySelector('.goal-bar__details-trigger, .goal-details'), 'The blocked bar still opens a details panel')
    const barRect = blockedBar.getBoundingClientRect()
    const composerRect = document.querySelector('.composer').getBoundingClientRect()
    check(Math.abs(barRect.left - composerRect.left) <= 1 && Math.abs(barRect.right - composerRect.right) <= 1 && barRect.bottom < composerRect.top,
      'The goal bar does not share the composer column and keep a gap')
    check(barRect.left >= 0 && barRect.right <= innerWidth, 'The goal bar does not fit in the window')
    // Resume is the only door out of a blocker: `blocked` is a condition the
    // extension's own resume clears, so the control cannot be disabled here —
    // that left the one state that needs a way forward without one.
    const blockedResume = blockedBar.querySelector('.goal-bar__actions button[title="Resume"]')
    check(blockedResume && !blockedResume.disabled, 'A blocked goal offered no working Resume control')
    // The blocker keeps its own colour and reason, but the bar is the same
    // line as everywhere else: no second rounded surface stacked on the
    // composer.
    const blockedInner = blockedBar.querySelector('.goal-bar__inner')
    check(
      blockedInner && getComputedStyle(blockedInner).backgroundColor === 'rgba(0, 0, 0, 0)',
      'The blocked bar still paints its gray bubble'
    )
    // The edge is part of the line, not of the fill.
    const blockedStyle = blockedInner ? getComputedStyle(blockedInner) : null
    check(
      Number.parseFloat(blockedStyle?.borderTopWidth ?? '0') > 0 &&
        blockedStyle?.borderTopColor !== 'rgba(0, 0, 0, 0)',
      'The blocked bar lost its edge'
    )
    // This fixture holds one prompt and nothing after it, so it has no round to
    // measure: the bar must not invent one. The settled reading is covered by
    // the paused round above, and the transcript fallback by
    // `output/audit/check-goal-bar.mjs` on a transcript that has a round.
    check(!blockedBar.querySelector('.goal-bar__elapsed'), 'A goal with no round showed an invented duration')
    passed.push('cold goals show their full blocker in the bar itself, without starting Pi')

    // Deleting a running goal is allowed: the bar goes at once, the turn in
    // flight is left alone, and no automatic round follows it.
    await store.getState().newChat()
    await store.getState().setAgentMode('goal')
    await store.getState().send(goalFixture.original, [])
    await until(() => document.querySelector('.goal-bar') && store.getState().isStreaming,
      'A second running goal did not appear')
    goalButton('Delete').click()
    await until(() => !document.querySelector('.goal-bar'), 'Deleting a running goal kept its bar')
    check(store.getState().isStreaming, 'Deleting a running goal stopped the turn as well')
    await until(() => !store.getState().isStreaming, 'The run did not settle after its goal was deleted')
    check(!document.querySelector('.goal-bar'), 'The deleted goal came back after the run settled')
    passed.push('a running goal can be deleted: the turn finishes, the bar is gone and no round follows')

    await store.getState().newChat()
    await store.getState().send('/goal --once ' + goalFixture.once, [])
    await until(() => !store.getState().isStreaming &&
      document.querySelector('.goal-done__objective')?.textContent === goalFixture.once,
      'A one-time goal did not finish automatically')
    passed.push('one-time goals end on completion through the composer')

    await store.getState().newChat()
    await store.getState().send(thinkingFixture.prompt, [])
    // A stretch with no prose keeps one thought row in front of its one tool
    // group: the rounds between the two thoughts are silent, so the thoughts
    // merge instead of alternating read and thought rows down the column.
    const thinkingRows = () => [...document.querySelectorAll('.thinking')]
    const thinkingHead = () => document.querySelector('.thinking__head')
    const thinkingSteps = (row) =>
      [...row.querySelectorAll('.thinking__body .thinking__text')].map((node) => node.textContent)
    const liveThinking = await until(thinkingHead, 'Readable streamed thinking has no disclosure')
    check(
      liveThinking.textContent.trim() === 'Thinking content' &&
        liveThinking.firstElementChild?.classList.contains('thinking__icon') &&
        liveThinking.lastElementChild?.classList.contains('caret'),
      'The thinking header does not lead with its brain glyph and end with its caret'
    )
    // The leading glyph is the brain, not a bare disclosure arrow; the caret
    // stays after the label for the open state. The breathing dot that used to
    // sit here was retired.
    check(!liveThinking.querySelector('.live-dot'), 'The streaming thinking row grew a live dot back')
    check(liveThinking.getAttribute('aria-expanded') === 'false' && !document.querySelector('.thinking__body'),
      'The thinking body was visible by default')
    liveThinking.click()
    await until(() => document.querySelector('.thinking__body')?.textContent.includes(thinkingFixture.first),
      'The disclosure did not show the live thinking')
    await until(() => !store.getState().isStreaming, 'The thinking run did not settle')
    // A settled turn folds its whole process, so the rows leave the screen
    // with it; the run summary brings them back.
    check(!document.querySelector('.thinking__head'), 'A settled turn kept its thinking row on screen')
    const thinkingSummary = await until(() => document.querySelector('.run-outcome'), 'The settled turn has no run summary')
    thinkingSummary.click()
    const reopenedThinkingRow = await until(thinkingHead, 'Reopening the run summary did not restore the thought row')
    check(!reopenedThinkingRow.querySelector('.live-dot'), 'A settled thinking row grew a live dot')
    check(thinkingRows().length === 1, 'One silent stretch rendered more than one thought row')
    // The row was opened while the turn was live, and that place is remembered
    // across the fold; open it if it is not.
    if (reopenedThinkingRow.getAttribute('aria-expanded') === 'false') reopenedThinkingRow.click()
    await until(() => {
      const row = thinkingRows()[0]
      return Boolean(row?.querySelector('.thinking__body')) &&
        thinkingSteps(row).join('\n\n') === [thinkingFixture.first, thinkingFixture.second].join('\n\n')
    }, 'The merged thought row did not keep every thought of the stretch in order')
    // The merged row belongs to the work it produced. The group's own rows are
    // folded behind it here, so the group is the anchor.
    const thinkingTool = document.querySelector('.assistant__body .process')
    check(Boolean(thinkingTool), 'The thinking fixture lost its tool group')
    check(
      (thinkingRows()[0].compareDocumentPosition(thinkingTool) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      'The thought row did not stay in front of the work it belongs to'
    )
    // The thought row and the tool row beside it share one 16px glyph slot
    // and one label column; a bare Brain svg without that slot drifted both
    // columns two pixels left of the command row.
    const thoughtHead = thinkingRows()[0].querySelector('.thinking__head')
    const processHead = thinkingTool.querySelector('.process__head')
    const thoughtIcon = thoughtHead?.querySelector('.thinking__icon')?.getBoundingClientRect()
    const processIcon = processHead?.querySelector('.process__icon')?.getBoundingClientRect()
    const thoughtLabel = thoughtHead?.querySelector('.thinking__title')?.getBoundingClientRect()
    const processLabel = processHead?.querySelector('.process__label')?.getBoundingClientRect()
    check(
      Boolean(thoughtIcon && processIcon && thoughtLabel && processLabel) &&
        Math.abs(
          (thoughtIcon.left + thoughtIcon.width / 2) - (processIcon.left + processIcon.width / 2)
        ) <= 0.5 &&
        Math.abs(thoughtLabel.left - processLabel.left) <= 0.5,
      'The thought row and the tool row do not share their icon centre and label column'
    )
    // Blank lines inside one thought are paragraph steps: the gap between them
    // is the paragraph spacing, not the blank line a pre-wrapped "\n\n" used to
    // reserve.
    const stepNodes = [...thinkingRows()[0].querySelectorAll('.thinking__body .thinking__text')]
    const stepGap = (() => {
      if (stepNodes.length < 3) return null
      const first = stepNodes[1].getBoundingClientRect()
      const second = stepNodes[2].getBoundingClientRect()
      return Math.round(second.top - first.bottom)
    })()
    check(stepNodes.length === 3 && stepGap !== null && stepGap >= 0 && stepGap <= 14,
      `Thinking steps are spaced like blank lines, not paragraphs (gap ${stepGap}px)`)
    const stepLineHeight = stepNodes[0]
      ? Number.parseFloat(getComputedStyle(stepNodes[0]).lineHeight)
      : 0
    check(stepGap !== null && stepLineHeight > 0 && stepGap < stepLineHeight,
      `Thinking steps are farther apart than their own line height (${stepGap}px vs ${stepLineHeight}px)`)
    const thinkingFile = await until(() => store.getState().activeSessionFile, 'Pi did not assign the thinking session a file')
    await window.pi.runtime.stop(thinkingFile)
    await store.getState().newChat()
    store.setState((state) => {
      const threads = { ...state.threads }
      delete threads[thinkingFile]
      return { threads }
    })
    await store.getState().selectSession({
      id: 'thinking-replay', file: thinkingFile, cwd: workspace,
      preview: thinkingFixture.prompt, updatedAt: Date.now(), messageCount: 0
    })
    const replaySummary = await until(() => document.querySelector('.run-outcome'), 'The replayed turn has no run summary')
    replaySummary.click()
    const replayRow = await until(thinkingHead, 'Replayed thinking has no disclosure')
    check(
      replayRow.getAttribute('aria-expanded') === 'false' && !document.querySelector('.thinking__body'),
      'Replayed thinking did not start folded'
    )
    check(thinkingRows().length === 1, 'A replayed silent stretch rendered more than one thought row')
    const replayTool = document.querySelector('.assistant__body .process')
    check(
      Boolean(replayTool) &&
        (thinkingRows()[0].compareDocumentPosition(replayTool) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      'The replayed thought row did not stay in front of the work it belongs to'
    )
    replayRow.click()
    await until(() => {
      const row = thinkingRows()[0]
      return Boolean(row?.querySelector('.thinking__body')) &&
        thinkingSteps(row).join('\n\n') === [thinkingFixture.first, thinkingFixture.second].join('\n\n')
    }, 'Replayed thinking lost a fragment')
    passed.push('a silent stretch keeps one thought row in front of its tools, through live tool calls and replay')

  // The transcript is a scroll region a keyboard reader can enter: Tab reaches
  // it before its rows, and PageDown then scrolls the conversation.
  const threadRegion = document.querySelector('.main__body .thread')
  check(threadRegion, 'The conversation did not render a transcript region')
  check(threadRegion.getAttribute('role') === 'region', 'The transcript is not a labelled region')
  check(threadRegion.tabIndex === 0, 'The transcript cannot take keyboard focus for scrolling')
  threadRegion.focus()
  await until(() => document.activeElement === threadRegion, 'The transcript did not take focus')
  passed.push('the transcript is a focusable scroll region')

  // An error notice is a flag, not a report: two lines, no actions beside it.
  const longError = 'UI long provider failure ' + 'x'.repeat(600)
  store.setState({ error: longError })
  const errorBanner = await until(
    () => document.querySelector('.thread-error-banner'),
    'The thread error banner did not render'
  )
  check(!errorBanner.querySelector('.thread-error-banner__copy'), 'The error banner still carries a copy action')
  check(!errorBanner.querySelector('.thread-error-banner__ask-side'), 'The error banner still offers a Side Chat diagnosis')
  // Recovery is not a report: the banner's only controls are the two doors a
  // failure leaves a reader — restart this conversation's Pi, or dismiss it.
  const bannerActions = [...errorBanner.querySelectorAll('.thread-error-banner__actions button')].map(
    (button) => (button.textContent ?? '').trim() || (button.getAttribute('aria-label') ?? '')
  )
  const outsideActions = errorBanner.querySelectorAll('button').length - bannerActions.length
  check(outsideActions === 0, 'The error banner grew an action outside its recovery pair')
  check(
    bannerActions.length <= 2 && bannerActions.every((label) => label === 'Try again' || label === 'Dismiss'),
    `The error banner carries an action that is not recovery (${bannerActions.join(', ')})`
  )
  check(bannerActions.includes('Dismiss'), 'The error banner cannot be dismissed')
  const bannerText = errorBanner.querySelector('.thread-error-banner__text')
  check(
    Number.parseFloat(getComputedStyle(bannerText).webkitLineClamp) === 2,
    'The thread error banner is not clamped to two lines'
  )
  check(bannerText.getBoundingClientRect().height <= Number.parseFloat(getComputedStyle(bannerText).lineHeight) * 2 + 1,
    'The thread error banner painted more than two lines')
  check(bannerText.getAttribute('title') === longError, 'The clamped banner lost its full text')
  // A failure is a margin rule, not a card: no fill, a 2px danger gutter, no
  // radius, and the message stays in reading ink.
  const bannerPaint = getComputedStyle(errorBanner)
  check(bannerPaint.backgroundColor === 'rgba(0, 0, 0, 0)', 'The thread error banner still paints a fill')
  check(Number.parseFloat(bannerPaint.borderLeftWidth) === 2, 'The thread error banner lost its 2px rule')
  check(bannerPaint.borderTopLeftRadius === '0px', 'The thread error banner kept a card radius')
  const bannerIcon = errorBanner.querySelector('.thread-error-banner__icon')
  check(Boolean(bannerIcon), 'The thread error banner lost its non-color mark')
  check(bannerIcon?.getAttribute('aria-hidden') === 'true', 'The banner mark is not decorative')
  check(getComputedStyle(bannerText).color !== bannerPaint.borderLeftColor,
    'The banner message still wears the danger ink')
  const bannerRetry = errorBanner.querySelector('.thread-error-banner__retry')
  if (bannerRetry) {
    check(getComputedStyle(bannerRetry).backgroundColor === 'rgba(0, 0, 0, 0)',
      'Try again still reads as a filled button')
  }
  store.getState().dismissSessionError()
  await until(() => !document.querySelector('.thread-error-banner'), 'The thread error banner did not clear')
  passed.push('an error is a two-line flag: clamped, and carrying no actions')

    await store.getState().newChat()
    await store.getState().send(backgroundFixture.prompt, [])
    const liveCommand = await until(() => store.getState().items.find((item) =>
      item.toolCallId === 'ui-background-command' && item.status === 'running'
    ), 'Pi did not start the shell command')
    await until(() => railSection('Background tasks')?.querySelector('.task-panel__task-label')?.textContent === backgroundFixture.command,
      'The quiet shell command did not appear by name while running')
    check(Date.now() - liveCommand.startedAt >= 2000, 'A shell command appeared during its grace period')
    // The live row says it is still going through its elapsed clock and its
    // breathing lamp; the section head carries no running count.
    check(
      !(railSection('Background tasks')?.querySelector('.task-panel__section-meta')?.textContent ?? '').includes('running'),
      'The retired running count is back in the header'
    )
    // The row is the li that carries the status; the button inside it is the
    // disclosure, so the click and the aria attributes live on the button.
    const liveRow = railSection('Background tasks')?.querySelector(
      '.task-panel__task[data-status="running"] .task-panel__task-action'
    )
    check(Boolean(liveRow), 'The live command is not a running task row')
    check(Boolean(liveRow.querySelector('.task-panel__task-time')), 'A running task has no elapsed clock')
    check(!liveRow.querySelector('.task-panel__task-word'), 'The rail row grew a second state word beside the lamp')
    check(
      (liveRow.getAttribute('aria-label') ?? '').includes('Running'),
      'The live row does not read its state to assistive technology'
    )
    check(!liveRow.querySelector('.task-panel__dot'), 'The retired live dot is back')
    // The live list scrolls inside a bounded window instead of growing with the run.
    const commandList = railSection('Background tasks')?.querySelector('.task-panel__list--commands')
    check(Boolean(commandList), 'The commands list is not the bounded one')
    check(
      Number.parseFloat(getComputedStyle(commandList).maxHeight) <= 180,
      'The commands list has no bounded height'
    )
    // The status is one traffic-light lamp: amber while it runs, green once it
    // completed, red on failure, grey when stopped. The token probe resolves
    // the theme's own colour, so this holds in either theme.
    const tokenColor = (token) => {
      const probe = document.createElement('span')
      probe.style.color = `var(${token})`
      document.body.append(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value
    }
    const signalColor = (node) => {
      const signal = node?.querySelector('.status-signal')
      return signal ? getComputedStyle(signal).color : ''
    }
    check(Boolean(liveRow.querySelector('.status-signal')), 'A running task has no status signal')
    check(
      signalColor(liveRow) === tokenColor('--status-warning'),
      `A running task is not the amber signal (${signalColor(liveRow)} vs ${tokenColor('--status-warning')})`
    )
    // Clicking the row opens the command in the right tool panel: the exact
    // command under Input and the tool's newest output under Output. The rail
    // folds while the panel is open; closing the panel brings it back.
    liveRow.click()
    const taskPage = await until(
      () => visibleToolPanel()?.querySelector('.tool-panel__body[data-view="commands"] .commands'),
      'Clicking a command did not open the Commands page in the tool panel'
    )
    check(
      (taskPage.querySelector('.commands__command')?.textContent ?? '').includes(backgroundFixture.command),
      'The Commands page lost the full command (the input)'
    )
    const sectionTitles = [...taskPage.querySelectorAll('.commands__section-title')].map((node) => node.textContent)
    check(sectionTitles.join('|') === 'Input|Output', `The Commands page sections are ${sectionTitles.join('|')}`)
    check(!(taskPage.textContent ?? '').includes('Show in conversation'), 'The retired Show in conversation control is back')
    check(Boolean(taskPage.querySelector('.status-signal')), 'The Commands page has no status signal')
    check(
      Boolean(taskPage.querySelector('.commands__actions')?.textContent?.includes('Stop the run')),
      'The Commands page has no honest run-level stop'
    )
    const hidePanelButton = [...document.querySelectorAll('button')].find(
      (node) => node.getAttribute('aria-label') === 'Hide tools panel'
    )
    check(Boolean(hidePanelButton), 'The tool panel cannot be closed after opening a task')
    hidePanelButton.click()
    await until(() => !visibleToolPanel(), 'The tool panel did not close after the Commands page')
    await ensureTaskRailOpen()
    await until(() => railSection('Background tasks'), 'The task rail did not return after the panel closed')
    // A finished task keeps its row for half a minute and wears how it ended;
    // the transcript, not this section, is the permanent record.
    const settledRow = await until(() => {
      const row = railSection('Background tasks')?.querySelector('.task-panel__task[data-status="ok"]')
      return row?.querySelector('.task-panel__task-label')?.textContent === backgroundFixture.command ? row : undefined
    }, 'Finishing the real shell command did not settle its row')
    check(Boolean(settledRow.querySelector('.task-panel__task-state')), 'A finished command has no state mark')
    check(Boolean(settledRow.querySelector('.task-panel__task-time')), 'A finished command has no duration')
    check(
      signalColor(settledRow) === tokenColor('--status-success'),
      `A completed task is not the green signal (${signalColor(settledRow)} vs ${tokenColor('--status-success')})`
    )
    check(
      (settledRow.querySelector('.task-panel__task-action')?.getAttribute('aria-label') ?? '').includes('Completed'),
      'A finished command does not read its ending'
    )
    check(
      store.getState().items.some((item) => item.toolCallId === 'ui-background-command' && item.status === 'ok'),
      'The finished command left the conversation'
    )
    passed.push('a background task wears a traffic-light signal, opens its input and output in the Commands page, and keeps its ending for a moment')

    await store.getState().newChat()
    await store.getState().send('UI_TREE_PARENT delegate the two independent checks', [])
    // A child is the conversation's second level: the rail lists its tasks, a
    // row opens that child in the conversation area, and the title bar becomes
    // `conversation › child` — pressing the conversation name returns. The
    // right panel carries no subagent page any more.
    const railTasks = () => [...(railSection('Subagents')?.querySelectorAll('.task-panel__task') ?? [])]
    await until(() => railTasks().length === 2, 'Real child processes did not appear in the task rail', 45000)
    // `data-status` is the row's own contract (the styles and the completion
    // check below read it); the visible summary line only exists once the child
    // has reported something.
    check(
      railTasks().every((row) => row.getAttribute('data-status')),
      'A subagent rail row did not carry its status'
    )
    const avatarSources = (rows) => [...rows].map((row) => row.querySelector('img.subagent-avatar')?.src)
    const railAvatars = avatarSources(railTasks())
    check(railAvatars.every(Boolean) && new Set(railAvatars).size === 2, 'A batch of subagents did not have distinct avatars')
    const firstChildLabel = (railTasks()[0].querySelector('.task-panel__task-label')?.textContent ?? '').trim()
    railTasks()[0].querySelector('.task-panel__task-line').click()
    const childStage = await until(
      () => document.querySelector('.main__body .subagent-conversation'),
      'A rail row did not open the child in the conversation area'
    )
    check(
      !childStage.querySelector('.subagent-conversation__identity'),
      'The conversation area repeated the child identity the title bar carries'
    )
    check(document.querySelector('.thread') === null, 'The conversation stayed mounted under its child')
    const crumbs = await until(
      () => document.querySelector('.titlebar__crumbs'),
      'The title bar did not turn into the child breadcrumb'
    )
    check(
      (crumbs.querySelector('.titlebar__crumb-current')?.textContent ?? '').includes(firstChildLabel),
      'The title bar did not name the open child'
    )
    check(
      crumbs.querySelector('.titlebar__crumb-parent')?.tagName === 'BUTTON' &&
        !crumbs.querySelector('.titlebar__crumb-parent svg'),
      'The conversation crumb is not a plain title: it carries a back icon'
    )
    crumbs.querySelector('.titlebar__crumb-parent').click()
    await until(
      () => document.querySelector('.thread') && !document.querySelector('.subagent-conversation'),
      'The conversation name did not return to the thread'
    )
    check(document.querySelector('.titlebar__crumbs') === null, 'The child breadcrumb stayed after returning')
    passed.push('a subagent rail row opens the child in the conversation area, and the conversation name returns')
    await until(
      () => railTasks().length === 2 && railTasks().every((row) => row.getAttribute('data-status') === 'completed'),
      'Real child completion did not reach the task rail',
      45000
    )
    check(
      avatarSources(railTasks()).join('|') === railAvatars.join('|'),
      'Completing a subagent changed its avatar'
    )
    check(childStates.some((states) => states.includes('running')), 'Pi did not publish child startup progress')
    await until(() => Object.values(store.getState().threads).every((thread) => !thread.isStreaming), 'Parent did not settle')
    passed.push('real Pi subagents stay visible under their conversation in the task rail')

  } finally {
    offMode()
    const workspacePath = store.getState().workspace?.path ?? store.getState().status.cwd
    if (workspacePath) await window.pi.runtime.stopCwd(workspacePath)
    await store.getState().newChat()
  }

  if (store.getState().info.platform === 'win32') {
    const outputs = new Map()
    const off = window.pi.terminal.onData(({ id, data }) => outputs.set(id, (outputs.get(id) ?? '') + data))
    const executions = () => [...outputs.values()].map((value) => (value.match(/PI_UI_HANDOFF_347/g) ?? []).length)
    const command = `echo PI_UI_HANDOFF_347 & echo execution>>"${markerFile}"`
    try {
      window.dispatchEvent(new Event('pi:toggle-terminal'))
      const add = await until(() => document.querySelector('.terminal__new'), 'Terminal did not open')
      await until(() => outputs.size === 1, 'First shell did not start')
      add.click()
      await until(() => outputs.size === 2, 'Second shell did not start')
      const tabs = document.querySelectorAll('.terminal__tab-main')
      // The terminal tabs are one tablist: a single Tab stop and the arrows.
      const terminalTabs = [...document.querySelectorAll('.terminal__tab-main')]
      check(
        terminalTabs.filter((tab) => tab.tabIndex === 0).length === 1,
        'The terminal tab strip has more than one Tab stop'
      )
      const activeTerminalTab = terminalTabs.find((tab) => tab.tabIndex === 0)
      const otherTerminalTab = terminalTabs.find((tab) => tab !== activeTerminalTab)
      activeTerminalTab.focus()
      activeTerminalTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await until(
        () => document.activeElement === otherTerminalTab,
        'ArrowRight did not move to the other terminal tab'
      )
      check(
        otherTerminalTab.getAttribute('aria-selected') === 'true',
        'The arrow keys did not activate the terminal tab'
      )
      passed.push('the terminal tabs form one keyboard tablist')
      tabs[0].click()
      await pause(50)
      window.dispatchEvent(new CustomEvent('pi:terminal-run', { detail: { command } }))
      await until(() => executions().some((count) => count >= 2), 'Handed-over command did not execute')
      await pause(100)
      tabs[1].click()
      await pause(400)
      check(executions().filter((count) => count > 0).length === 1, 'Switching terminal tabs replayed a command')
      window.dispatchEvent(new CustomEvent('pi:terminal-run', { detail: { command } }))
      await until(() => executions().every((count) => count >= 2), 'A second explicit request did not execute')
      await pause(100)
      tabs[0].click()
      await pause(400)
      passed.push('terminal requests run once in their target tab')

      // A terminal belongs to the project it was opened in. Switching projects
      // is a view change, so it must not restart (and thereby kill) the shells —
      // a build or an ssh session has to survive browsing another folder. The
      // workspace path is moved directly here so this check owns only the view
      // change, not the process work a real project switch also does.
      const shellIds = [...outputs.keys()]
      check(shellIds.length === 2, 'The terminal test lost track of its shells')
      const workspaceBefore = store.getState().workspace
      store.setState({ workspace: { ...workspaceBefore, path: nestedWorkspace } })
      await pause(300)
      check([...outputs.keys()].join(',') === shellIds.join(','), 'Changing the project restarted the terminal')
      window.dispatchEvent(new CustomEvent('pi:terminal-run', {
        detail: { command: 'echo scoped>terminal-scope-marker.txt & echo PI_UI_SCOPED_HANDOFF_586' }
      }))
      await until(() => [...outputs].some(([id, value]) =>
        !shellIds.includes(id) && (value.match(/PI_UI_SCOPED_HANDOFF_586/g) ?? []).length >= 2
      ), 'The hand-off did not open a shell in the new project')
      const allShellIds = [...outputs.keys()]
      store.setState({ workspace: workspaceBefore })
      await pause(300)
      check([...outputs.keys()].join(',') === allShellIds.join(','), 'Changing the project back restarted the terminal')
      passed.push('terminal hand-offs follow the selected project while existing terminals survive')

      const terminalText = () => document.querySelector('.terminal__pane[data-active="true"] .xterm-rows')?.textContent ?? ''
      document.querySelector('.terminal__tab-main').click()
      await until(() => terminalText().includes('PI_UI_HANDOFF_347'), 'Existing terminal output was not visible before changing settings')
      try {
        await store.getState().updateSettings({ terminalShell: 'powershell' })
        window.dispatchEvent(new CustomEvent('pi:terminal-run', {
          detail: { command: 'echo PI_UI_SHELL_STAYS_847' }
        }))
        await until(() => (outputs.get(shellIds[0])?.match(/PI_UI_SHELL_STAYS_847/g) ?? []).length >= 2,
          'Changing the default shell replaced the existing CMD process', 8000)
        await until(() => terminalText().includes('PI_UI_SHELL_STAYS_847'), 'The existing CMD stopped painting output')
        check(terminalText().includes('PI_UI_HANDOFF_347'), 'Changing the default shell cleared the existing terminal output')
        check([...outputs.keys()].join(',') === allShellIds.join(','), 'Changing the default shell restarted a background terminal')

        document.querySelector('.terminal__new').click()
        await until(() => document.querySelector('.terminal__tab[data-active="true"] .terminal__tab-label')?.textContent === 'PowerShell',
          'A new terminal ignored the updated default shell')
        passed.push('the default shell applies to new tabs while open terminals keep their process and output')
      } finally {
        await store.getState().updateSettings({ terminalShell: 'cmd' })
      }

      document.querySelector('.terminal__tab-main').click()
      window.dispatchEvent(new CustomEvent('pi:terminal-run', { detail: { command: 'exit 0' } }))
      await until(() => document.querySelector('.terminal__pane[data-active="true"] .terminal__notice-title')?.textContent === 'The shell has exited',
        'The original CMD did not exit')
      const beforeReplacement = new Set(outputs.keys())
      const markers = ['PI_UI_REPLACE_SHELL_A_481', 'PI_UI_REPLACE_SHELL_B_481']
      for (const marker of markers) {
        window.dispatchEvent(new CustomEvent('pi:terminal-run', { detail: { command: `echo ${marker}` } }))
      }
      const replacement = await until(() => [...outputs].find(([id, output]) =>
        !beforeReplacement.has(id) && markers.every((marker) => (output.split(marker).length - 1) === 2)
      ), 'Commands handed off to an exited terminal did not run once each in a replacement', 8000)
      check([...outputs.keys()].filter((id) => !beforeReplacement.has(id)).join(',') === replacement[0],
        'A single terminal hand-off batch opened multiple replacements')
      check(replacement[1].indexOf(markers[0]) < replacement[1].indexOf(markers[1]),
        'The replacement received the two hand-offs out of order')
      check(document.querySelectorAll('.terminal__tab-main').length === beforeReplacement.size + 1,
        'Opening the replacement discarded the exited tab')
      document.querySelector('.terminal__tab-main').click()
      await until(() => terminalText().includes('PI_UI_HANDOFF_347'), 'The exited terminal lost its previous output')
      passed.push('rapid terminal hand-offs queue in order and replace an exited shell without discarding its tab')

      // A background tab's close button is a Tab stop of its own: the button
      // goes away with the tab, so the tab that takes its place has to take the
      // keyboard too instead of leaving it on the document.
      const terminalTabButtons = [...document.querySelectorAll('.terminal__tab-main')]
      const activeTabButton = document.querySelector('.terminal__tab[data-active="true"] .terminal__tab-main')
      const backgroundTabButton = terminalTabButtons.find((tab) => tab !== activeTabButton)
      check(
        Boolean(backgroundTabButton) && terminalTabButtons.length >= 2,
        'The terminal focus check needs a background tab'
      )
      const backgroundIndex = terminalTabButtons.indexOf(backgroundTabButton)
      const backgroundClose = backgroundTabButton.parentElement.querySelector('.terminal__tab-close')
      backgroundClose.focus()
      backgroundClose.click()
      const landedOn = await until(() => {
        const active = document.activeElement
        return active instanceof HTMLElement && active.getAttribute('role') === 'tab' ? active : null
      }, 'Closing a background terminal tab left the keyboard outside the strip')
      check(landedOn.closest('.terminal__tabstrip'), 'The keyboard landed outside the terminal tab strip')
      const remainingTabs = [...document.querySelectorAll('.terminal__tab-main')]
      check(
        landedOn === remainingTabs[Math.min(backgroundIndex, remainingTabs.length - 1)],
        'The keyboard did not land on the terminal tab that took the closed one\'s place'
      )
      passed.push('closing a background terminal tab keeps the keyboard in the strip')

      // The strip scrolls sideways and hides its scrollbar. A tab opened past
      // its right edge must follow into view — the pane switched, so a strip
      // that did not move would look like nothing happened — and the `+` that
      // opens tabs must stay reachable at the strip's edge.
      for (let index = 0; index < 3; index += 1) {
        document.querySelector('.terminal__tabstrip .terminal__new').click()
        await pause(140)
      }
      await pause(300)
      const tabStrip = document.querySelector('.terminal__tabstrip')
      check(
        tabStrip.scrollWidth > tabStrip.clientWidth + 1,
        'The terminal strip did not overflow, so the visibility check proves nothing'
      )
      const stripBox = tabStrip.getBoundingClientRect()
      const shownTab = tabStrip
        .querySelector('[role="tab"][aria-selected="true"]')
        .getBoundingClientRect()
      const plusBox = tabStrip.querySelector('.terminal__new').getBoundingClientRect()
      check(
        shownTab.left >= stripBox.left - 1 && shownTab.right <= stripBox.right + 1,
        `The active terminal tab stayed scrolled out of its strip: ${JSON.stringify({ tab: shownTab.right, strip: stripBox.right })}`
      )
      check(
        plusBox.left >= stripBox.left - 1 && plusBox.right <= stripBox.right + 1,
        'The new-terminal button scrolled out of its strip'
      )
      check(
        shownTab.right <= plusBox.left + 1,
        'The new-terminal button covers the active tab instead of sitting beside it'
      )
      passed.push('the terminal strip keeps the active tab and its new-tab button in view')
    } finally {
      off()
      const panel = visibleToolPanel()
      if (panel) {
        const terminal = panel.querySelector('.terminal')
        document.querySelector('.shell__panel-toggle button').click()
        await until(() => !visibleToolPanel(), 'The terminal panel did not fold')
        if (terminal) {
          check(terminal.isConnected && terminal.getClientRects().length === 0, 'Folding the panel did not preserve the hidden terminal')
        }
      }
    }
  }

  const calls = []
  const goal = (text) => [{ key: 'pi-desktop-goal', text: JSON.stringify({ text, status: 'active' }) }]
  const runTaskCommand = store.getState().runTaskCommand
  let acceptGoalEdit = false
  store.setState({
    activeSessionFile: 'ui-goal-A',
    uiStatuses: goal('Goal A'),
    agentMode: 'goal',
    isStreaming: false,
    runTaskCommand: async (command) => {
      calls.push({ owner: store.getState().activeSessionFile, command })
      await pause(50)
      if (acceptGoalEdit) store.setState({ uiStatuses: goal(command.slice('/desktop-goal edit '.length)) })
      return store.getState().uiStatuses[0]?.text
    }
  })
  const resume = await until(() => document.querySelector('.goal-bar__actions button[title="Resume"]'), 'An idle active goal did not offer Resume')
  check(!resume.disabled, 'An idle active goal could not resume')
  await until(() => document.querySelector('.goal-bar__objective'), 'Goal did not render')
  // The objective is the editor, exactly as it is in the title bar: pressing
  // the text turns it into the field.
  const firstObjective = await until(() => {
    const button = document.querySelector('button.goal-bar__objective')
    return button && !button.disabled ? button : null
  }, 'An idle active goal had no pressable objective')
  check(firstObjective.getAttribute('title') === 'Goal A (Click to edit)', 'The objective does not say it is the editor')
  firstObjective.click()
  await until(() => document.querySelector('.goal-bar__input'), 'Goal editor did not open')
  store.setState({ activeSessionFile: 'ui-goal-B', uiStatuses: goal('Goal B') })
  await pause(50)
  check(!document.querySelector('.goal-bar__input'), 'Goal editor retained a different conversation draft')
  const secondObjective = await until(() => {
    const button = document.querySelector('button.goal-bar__objective')
    return button && !button.disabled ? button : null
  }, 'Goal B had no pressable objective')
  secondObjective.click()
  const input = await until(() => document.querySelector('.goal-bar__input'), 'Second goal editor did not open')
  check(input.value === 'Goal B', 'Second goal editor used the first conversation text')
  const updatedGoal = 'Goal B revised\n  Keep indentation'
  setInputValue(input, updatedGoal)
  const pressEnter = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  // Enter saves, as it does in the title. The field holds still while the
  // command is out, so a second Enter cannot send the edit twice.
  pressEnter()
  await until(() => input.readOnly, 'Goal save accepted a second submission while pending')
  await until(() => calls.length === 1, 'Goal was not saved')
  check(calls[0].owner === 'ui-goal-B' && calls[0].command === '/desktop-goal edit ' + updatedGoal, 'Goal saved to the wrong conversation')
  await until(() => !input.readOnly, 'Goal save did not become retryable')
  check(input.isConnected && input.value === updatedGoal, 'An unconfirmed save discarded the goal draft')
  // The retry is a second press of Enter in the same field; the bar's status
  // word is the one that said Saving….
  acceptGoalEdit = true
  pressEnter()
  await until(() => !document.querySelector('.goal-bar__input'), 'The confirmed save did not close the goal editor')
  store.setState({ runTaskCommand })
  passed.push('idle goals offer Resume and goal drafts stay in their conversation until Pi confirms the save')

  await store.getState().newChat()
  localStorage.removeItem('pi-desktop.plan-strip')
  store.setState({
    activeSessionFile: undefined,
    draftId: 'draft:ui-status-plan',
    items: [{
      id: 'ui-plan', kind: 'assistant', streaming: false, timestamp: 1, order: 1,
      blocks: [{ type: 'text', text: '- [ ] Inspect the extension status\n- [ ] Restore the conversation controls' }]
    }],
    uiStatuses: [{ key: 'fixture-extension', text: 'Extension ready' }],
    uiWidgets: []
  })
  // The plan lives in the task rail; extension statuses belong to their own
  // surfaces, not to a permanent strip above the composer.
  await until(
    () => document.querySelector('.task-panel__check')?.textContent.includes('Inspect the extension status'),
    'Plan progress did not render in the task rail'
  )
  check(!document.querySelector('.status-strip, .plan-strip'), 'A status or plan strip returned above the composer')
  // A desk page owns the content row: the tools panel closes with it, and the
  // corner toggle is not drawn over the page's own header.
  if (!visibleToolPanel()) {
    document.querySelector('.shell__panel-toggle button').click()
    await until(visibleToolPanel, 'The tools panel did not open')
  }
  document.querySelector('.sidebar__plugin-entry button').click()
  await until(() => document.querySelector('.desk-page'), 'Plugins desk page did not open')
  await until(
    () => !visibleToolPanel(),
    'The tools panel stayed open over the desk page'
  )
  check(
    !document.querySelector('.goal-bar, .widget, .task-rail, .shell__panel-toggle'),
    'Conversation controls remained underneath the desk page'
  )
  document.querySelector('.sidebar__plugin-entry button').click()
  await until(() => !document.querySelector('.desk-page'), 'Plugins desk page did not close')
  await until(
    () => document.querySelector('.task-panel__check')?.textContent.includes('Inspect the extension status'),
    'Plan progress did not return with the conversation'
  )
  check(document.querySelector('.shell__panel-toggle'), 'The tools-panel toggle did not come back with the conversation')
  check(!document.querySelector('.status-strip, .plan-strip'), 'A status or plan strip returned with the conversation')

  const todo = {
    id: 'ui-todo', kind: 'tool', toolCallId: 'ui-todo', toolName: 'desktop_todo', status: 'ok', timestamp: 2, order: 2,
    args: { items: [
      { text: 'Inspect the report', status: 'completed' },
      { text: 'Run the tests', status: 'in_progress' }
    ] }
  }
  const todoProgress = () => railSection('Progress')
  const unconfirmed = () => todoProgress()?.querySelector('.task-panel__empty')?.textContent === 'Some steps are still unconfirmed'
  store.setState({ items: [todo], isStreaming: true })
  await until(() => todoProgress()?.querySelector('.task-panel__check[data-active]'), 'The running todo lost its active step')
  check(!unconfirmed(), 'An active run showed the unconfirmed progress notice')

  const finalReport = {
    id: 'ui-todo-final', kind: 'assistant', streaming: false, stopReason: 'stop', timestamp: 3, order: 3,
    blocks: [{ type: 'text', text: 'The report is ready.' }]
  }
  store.setState({ items: [todo, finalReport], isStreaming: false })
  await until(unconfirmed, 'A settled run did not explain its remaining todo steps')
  check(todoProgress()?.querySelector('.task-panel__count')?.textContent === '1/2', 'Plain final prose changed the todo count')
  check(!todoProgress()?.querySelector('.task-panel__check[data-active]'), 'A settled todo still looked active')

  store.setState({ items: [todo, {
    ...finalReport,
    blocks: [{ type: 'text', text: '- [x] Inspect the report\n- [x] Run the tests' }]
  }] })
  await until(() => todoProgress()?.querySelector('.task-panel__count')?.textContent === '2/2', 'The final checklist did not fill in progress')
  check(!unconfirmed(), 'The complete todo still showed the unconfirmed progress notice')
  passed.push('plan progress stays in the task rail, explains missing updates and recovers confirmed steps')

  await store.getState().newChat()
  const baseThread = store.getState().threads[store.getState().draftId]
  const owner = store.getState().draftId
  const results = [
    { task: 'Inspect repository', status: 'running', activity: 'Running a tool', toolName: 'read', startedAt: Date.now() },
    { task: 'Verify changes', status: 'queued' },
    { task: 'Review documentation and verify migration notes in the working directory', status: 'completed', output: 'Reviewed' }
  ]
  const delegation = {
    id: 'ui-agents', kind: 'tool', toolCallId: 'ui-agents', toolName: 'subagent',
    args: { tasks: results.map((result) => ({ task: result.task })) },
    status: 'running', details: { mode: 'parallel', results }, timestamp: 2, order: 2
  }
  store.setState((state) => ({
    items: [delegation],
    uiStatuses: [],
    threads: {
      ...state.threads,
      [owner]: { ...baseThread, isStreaming: true, items: [delegation], piState: { isStreaming: true, isCompacting: false, sessionName: 'Primary task A' } }
    }
  }))
  const railTasks = () => [...(railSection('Subagents')?.querySelectorAll('.task-panel__task') ?? [])]
  await until(() => railTasks().length === 3, 'The subagent rail rows did not render')
  check(railTasks().some((row) => row.getAttribute('data-status') === 'running') &&
    railTasks().some((row) => row.getAttribute('data-status') === 'queued'), 'Subagent states are missing')
  // Long labels clip inside the rail instead of widening it.
  const railBox = railSection('Subagents')?.getBoundingClientRect()
  check(
    railTasks().every((row) => row.getBoundingClientRect().right <= (railBox?.right ?? 0) + 1),
    'Long task labels overflowed the task rail'
  )
  // Stop lives on the open child's meta line now: the rail is the index and the
  // conversation area is the reading surface.
  const originalCancelSubagentTask = store.getState().cancelSubagentTask
  const cancelledTasks = []
  store.setState({ cancelSubagentTask: async (taskId, sessionKey) => cancelledTasks.push({ taskId, sessionKey }) })
  railTasks().find((row) => row.getAttribute('data-status') === 'running')
    ?.querySelector('.task-panel__task-line')?.click()
  const runningStage = await until(
    () => document.querySelector('.main__body .subagent-conversation'),
    'The running child did not open in the conversation area'
  )
  const stop = await until(
    () => runningStage.querySelector('.subagent-conversation__stop'),
    'The open child did not offer Stop'
  )
  stop.click()
  check(
    cancelledTasks.length === 1 && cancelledTasks[0].taskId && cancelledTasks[0].sessionKey === owner,
    'The stop control did not cancel its task in the owning conversation'
  )
  store.setState({ cancelSubagentTask: originalCancelSubagentTask })
  document.querySelector('.titlebar__crumb-parent').click()
  await until(() => document.querySelector('.thread'), 'The running child did not return to its conversation')
  const finalResults = [
    { ...results[0], status: 'completed', output: 'Inspected', finishedAt: Date.now() },
    { ...results[1], status: 'failed', errorMessage: 'Fixture verification failed' },
    { ...results[2], status: 'aborted' }
  ]
  const finalDelegation = { ...delegation, status: 'ok', details: { mode: 'parallel', results: finalResults } }
  store.setState((state) => ({
    items: [finalDelegation],
    threads: { ...state.threads, [owner]: {
      ...state.threads[owner], isStreaming: false, items: [finalDelegation]
    } }
  }))
  await until(() => railTasks().some((row) => row.getAttribute('data-status') === 'failed'),
    'Task states did not update in the rail')
  check(railTasks().some((row) => row.getAttribute('data-status') === 'completed') &&
    railTasks().some((row) => row.getAttribute('data-status') === 'aborted'), 'Final child states were lost')
  railTasks().find((row) => row.getAttribute('data-status') === 'failed')
    ?.querySelector('.task-panel__task-line')?.click()
  await until(
    () => document.querySelector('.main__body .subagent-conversation')?.textContent.includes('Fixture verification failed'),
    'The child stage did not show the failure'
  )
  document.querySelector('.titlebar__crumb-parent').click()
  await until(() => document.querySelector('.thread'), 'The failed child did not return to its conversation')
  passed.push('subagents keep their states and results under their conversation, and the open child offers Stop')

  const content = Array.from({ length: 10000 }, (_, index) => `line ${index}`).join('\n')
  const write = (id, name, text, order) => ({
    id, kind: 'tool', toolCallId: id, toolName: 'write', args: { path: name, content: text }, status: 'ok', timestamp: order, order
  })
  store.setState({
    activeSessionFile: undefined,
    draftId: 'draft:ui-preview',
    uiStatuses: [],
    items: [
      { id: 'ui-user', kind: 'user', text: 'Write generated files', images: [], timestamp: 1, order: 1 },
      write('ui-large', 'large-generated.txt', content, 2),
      write('ui-small', 'small.txt', 'small', 3)
    ]
  })
  // The change summary is a turn's closing statement, so the previews below it
  // only exist once the run has settled.
  store.setState((state) => ({ run: { ...state.run, phase: 'idle', settled: true } }))
  const fileChanges = await until(() => document.querySelector('.file-changes'), 'The file change card did not render')
  const head = fileChanges.querySelector('.file-changes__head')
  check(head?.querySelector('.file-changes__count')?.textContent === 'Edited 2 files', 'The card header lost its file count')
  check(head.querySelector('.file-changes__review') && head.querySelector('.file-changes__undo'), 'File actions moved outside the card header')
  const row = await until(() => fileChanges.querySelector('.file-changes__list .file-change'), 'The card did not show its files directly')
  const hover = (node) => node.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  // The card re-renders as the turn settles, which replaces the row node; a
  // mouseover dispatched on the old node never reaches the new one and the
  // deliberate hover delay never starts. Re-hover whichever row is on screen,
  // at most every ~500 ms so the delay can elapse.
  const fileRowNames = () => [...document.querySelectorAll('.file-changes__list .file-change')]
    .map((row) => ({ row, name: row.querySelector('.file-change__name')?.textContent?.trim() ?? '' }))
  // Pick the row by name, not by index: a row can be replaced between the query
  // and the hover, and an index says nothing about which file it now is.
  const hoverFileMatching = async (matches, read, message) => {
    const deadline = performance.now() + 15000
    let polls = 0
    while (performance.now() < deadline) {
      const value = read()
      if (value) return value
      const target = fileRowNames().find((entry) => matches(entry.name))?.row
      if (target && polls++ % 20 === 0) hover(target)
      await pause(25)
    }
    throw new Error(message)
  }
  hover(row)
  await pause(100)
  check(!document.querySelector('.file-change__preview'), 'File preview opened during a brief hover')
  row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: head }))
  await pause(450)
  check(!document.querySelector('.file-change__preview'), 'Leaving the file row did not cancel its preview')

  hover(row)
  await pause(100)
  fileChanges.dispatchEvent(new Event('scroll'))
  await pause(450)
  check(!document.querySelector('.file-change__preview'), 'Scrolling did not cancel the pending file preview')

  await hoverFileMatching(() => true, () => document.querySelector('.file-change__preview-line'), 'File preview did not open')
  const firstFileName = document.querySelector('.file-change__preview-name')?.textContent?.trim() ?? ''
  check(document.querySelectorAll('.file-change__preview-line').length === 200, 'Large preview rendered more than one page')
  const next = document.querySelector('.file-change__preview-pages button[aria-label="Next page"]')
  check(next && !next.disabled, 'Preview has no next-page control')
  next.click()
  await until(() => document.querySelector('.file-change__preview-text')?.textContent === 'line 200', 'Preview did not advance')
  check(document.querySelectorAll('.file-change__preview-line').length === 200, 'Second preview page exceeded the limit')
  // Switching files is what the hover does; that paging was reset is proved by
  // the next step, which returns to the first file (left on page 2) and requires
  // its first line. Asserting the second file's text here only repeated the
  // hover timing and flaked at it.
  await hoverFileMatching((name) => Boolean(name) && name !== firstFileName,
    () => {
      const shown = document.querySelector('.file-change__preview-name')?.textContent?.trim() ?? ''
      return shown && shown !== firstFileName ? true : null
    },
    'Hovering another file did not switch the preview')
  await hoverFileMatching((name) => name === firstFileName,
    () => document.querySelector('.file-change__preview-text')?.textContent === 'line 0' ? true : null,
    'Returning to the file did not reset paging')
  passed.push('file previews wait for a deliberate hover and page by 200 lines')

  // Finished tool groups stay beside their commentary. The group and the
  // individual tool remember their expansions across a view switch.
  const beforeStream = store.getState()
  await store.getState().newChat()
  const streamItems = [
    { id: 'stream-user', kind: 'user', text: 'Inspect the stream', images: [], timestamp: 1, order: 1 },
    { id: 'stream-progress', kind: 'assistant', streaming: false, timestamp: 2, order: 2, blocks: [
      { type: 'text', text: 'STREAM_PROGRESS checking the renderer' },
      { type: 'toolCall', id: 'stream-read', name: 'read', argsText: '{}', args: { path: 'note.txt' } }
    ] },
    { id: 'stream-tool', kind: 'tool', toolCallId: 'stream-read', toolName: 'read',
      args: { path: 'note.txt' }, status: 'ok', result: 'STREAM_TOOL_RESULT', timestamp: 3, order: 3 },
    { id: 'stream-reply', kind: 'assistant', streaming: false, stopReason: 'stop', timestamp: 4, order: 4,
      blocks: [{ type: 'text', text: 'STREAM_FINAL the renderer is ready' }] }
  ]
  const streamRun = { phase: 'idle', turns: 2, settled: true, outcome: 'completed', durationMs: 9000 }
  const showStream = (draftId, items = streamItems, run = streamRun, extra = {}) => store.setState((state) => ({
    draftId, activeSessionFile: undefined, items, run, isStreaming: !run.settled,
    error: undefined, retry: undefined, transport: 'connected',
    settings: { ...state.settings, autoFoldProcess: true, toolCallSummary: true, ...extra },
    threads: { ...state.threads, [draftId]: { ...baseThread, items, run, isStreaming: !run.settled } }
  }))
  showStream('draft:stream-a')
  await until(() => document.querySelector('.run-outcome[data-foldable="true"]'), 'The stream has no process fold')
  const streamBody = () => document.querySelector('.assistant__body')
  // The turn's head (elapsed summary, failure reason, folded caption) is a row
  // of the answer body, emitted after the reader's leading messages.
  const streamTurn = () => document.querySelector('.turn')
  const foldedActivity = () => streamTurn().querySelector('.turn-activity')
  // A settled turn is folded: the reader sees the answer and the run summary,
  // not the tool rows that produced it.
  await until(() => streamBody()?.textContent.includes('STREAM_FINAL'), 'The final reply is missing from the folded turn')
  check(!streamBody().querySelector('.process__head'), 'A settled turn left its tool summary open')
  check(!streamBody().querySelector('.tool-link'), 'A settled turn left its tool row open')
  check(!streamBody().textContent.includes('STREAM_PROGRESS'), 'A settled turn kept its progress commentary visible')
  // The reader reads their own words first: the elapsed summary and the folded
  // caption sit under the prompt and head the answer.
  const promptRow = streamTurn().querySelector('.user-msg')
  const summaryRow = streamTurn().querySelector('.run-outcome')
  const finalAnswer = Array.from(streamTurn().querySelectorAll('.assistant__text'))
    .find((node) => node.textContent?.includes('STREAM_FINAL'))
  check(Boolean(promptRow && summaryRow && finalAnswer), 'The turn lost its prompt, summary or answer')
  check(
    promptRow.getBoundingClientRect().bottom <= summaryRow.getBoundingClientRect().top,
    'The run summary still sits above the prompt'
  )
  check(
    summaryRow.getBoundingClientRect().bottom <= finalAnswer.getBoundingClientRect().top,
    'The run summary does not head the answer'
  )
  const captionRow = foldedActivity()?.getBoundingClientRect()
  check(Boolean(captionRow), 'The folded caption did not render under the summary')
  check(
    captionRow.top >= summaryRow.getBoundingClientRect().bottom - 1 &&
      captionRow.bottom <= finalAnswer.getBoundingClientRect().top,
    'The folded caption is not between the summary and the answer'
  )
  // The prompt's hover actions hang below its bubble. The head must keep more
  // clearance than that row is tall, or its buttons cover the summary's
  // duration and chevron at a narrow reading width.
  const promptActions = streamTurn().querySelector('.user-msg__actions')
  check(
    Boolean(promptActions) &&
      summaryRow.getBoundingClientRect().top - promptRow.getBoundingClientRect().bottom >=
        promptActions.getBoundingClientRect().height - 1,
    'The prompt action row can reach the run summary'
  )
  // An interjection is the reader's own row inside the turn, and the head
  // waits behind it: the summary must never split the reader's messages.
  showStream('draft:stream-steer', [
    { id: 'steer-user', kind: 'user', text: 'STEER_PROMPT', images: [], timestamp: 1, order: 1 },
    { id: 'steer-midway', kind: 'user', text: 'STEER_MIDWAY', images: [], timestamp: 2, order: 2, steering: true },
    { id: 'steer-reply', kind: 'assistant', streaming: false, stopReason: 'stop', timestamp: 3, order: 3,
      blocks: [{ type: 'text', text: 'STEER_ANSWER' }] }
  ], { ...streamRun, durationMs: 500 })
  await until(() => streamBody()?.textContent.includes('STEER_ANSWER'), 'The steering fixture did not render')
  const steerBubbles = streamTurn().querySelectorAll('.user-msg')
  const steerSummary = streamTurn().querySelector('.run-outcome')
  const steerAnswer = Array.from(streamTurn().querySelectorAll('.assistant__text'))
    .find((node) => node.textContent?.includes('STEER_ANSWER'))
  check(steerBubbles.length === 2, `The steering fixture rendered ${steerBubbles.length} reader rows`)
  check(Boolean(steerSummary && steerAnswer), 'The steering fixture lost its summary or answer')
  check(
    steerBubbles[0].getBoundingClientRect().bottom <= steerBubbles[1].getBoundingClientRect().top,
    'The reader messages are out of order'
  )
  check(
    steerBubbles[1].getBoundingClientRect().bottom <= steerSummary.getBoundingClientRect().top,
    'The run summary still sits between the reader messages'
  )
  check(
    steerSummary.getBoundingClientRect().bottom <= steerAnswer.getBoundingClientRect().top,
    'The run summary does not head the answer after an interjection'
  )
  showStream('draft:stream-a')
  await until(() => streamBody()?.textContent.includes('STREAM_FINAL'), 'The settled stream did not come back after the steering check')
  passed.push('the run summary sits under the reader messages and heads the answer')
  document.querySelector('.run-outcome').click()
  const readGroup = await until(() => streamBody().querySelector('.process__head'), 'The finished tool summary is missing')
  check(readGroup.getAttribute('aria-expanded') === 'false', 'The finished tool group opened by default')
  check(streamBody().textContent.includes('STREAM_PROGRESS'), 'The tool summary lost its commentary')
  check(streamBody().textContent.includes('STREAM_FINAL'), 'The tool summary hid the final reply')
  check(!streamBody().querySelector('.tool-link'), 'The finished tool row leaked below its summary')
  readGroup.click()
  await until(() => streamBody().querySelector('.tool-link'), 'Expanding the group did not reveal the tool')
  document.querySelector('.tool-link__toggle').click()
  await until(() => streamBody().textContent.includes('STREAM_TOOL_RESULT'), 'The tool result did not expand')
  showStream('draft:stream-b')
  await until(() => !streamBody().querySelector('.process__head'), 'A different conversation inherited the expansion')
  showStream('draft:stream-a')
  await until(() => streamBody().textContent.includes('STREAM_TOOL_RESULT'), 'The process/tool fold was forgotten on return')
  document.querySelector('.run-outcome').click()
  await until(() => !streamBody().textContent.includes('STREAM_PROGRESS'), 'The process did not fold again')

  // The inline row of a failed answer follows the banner's rule: two lines of
  // error, nothing beside them.
  const longProviderError = 'UI long provider failure ' + 'x'.repeat(600)
  showStream('draft:stream-long-error', [
    streamItems[0],
    { ...streamItems[3], stopReason: 'error', error: longProviderError, blocks: [] }
  ], { phase: 'idle', turns: 0, settled: true })
  const longNotice = await until(() => streamTurn().querySelector('.turn__head > .notice[data-level="error"]'),
    'The long provider error has no notice')
  check(!longNotice.querySelector('.notice__copy'), 'The error notice still carries a copy action')
  check(!longNotice.querySelector('.notice__ask-side'), 'The error notice still offers a Side Chat diagnosis')
  check(longNotice.querySelectorAll('button').length === 0, 'The error notice grew actions beside its text')
  const noticeText = longNotice.querySelector('.notice__text')
  check(Number.parseFloat(getComputedStyle(noticeText).webkitLineClamp) === 2,
    'The error notice is not clamped to two lines')
  check(noticeText.getBoundingClientRect().height <= Number.parseFloat(getComputedStyle(noticeText).lineHeight) * 2 + 1,
    'The error notice painted more than two lines')
  check(longNotice.getAttribute('title') === longProviderError, 'The clamped notice lost its full text')
  // The reason under a failed answer is the same margin rule as the banner:
  // full column, no fill, no radius, and reading ink rather than danger ink.
  const noticePaint = getComputedStyle(longNotice)
  check(noticePaint.backgroundColor === 'rgba(0, 0, 0, 0)', 'The inline error notice still paints a fill')
  check(Number.parseFloat(noticePaint.borderLeftWidth) === 2, 'The inline error notice lost its 2px rule')
  check(Number.parseFloat(noticePaint.borderTopWidth) === 0, 'The inline error notice grew a full frame')
  check(noticePaint.borderTopLeftRadius === '0px', 'The inline error notice kept a card radius')
  check(Math.abs(longNotice.getBoundingClientRect().width - streamTurn().clientWidth) <= 1,
    'The inline error notice does not span the reading column')
  check(getComputedStyle(noticeText).color !== noticePaint.borderLeftColor,
    'The failure reason still wears the danger ink')
  // Back to the settled stream the next checks read.
  showStream('draft:stream-a')
  await until(() => streamBody().textContent.includes('STREAM_FINAL'), 'The settled stream did not come back')

  // A retry's notice sits at the point where it happened. Notices used to be
  // drawn after the turn's whole body, so "Retry succeeded" stayed at the
  // bottom of a live turn, below every answer that arrived after it.
  showStream('draft:stream-retry', [
    streamItems[0],
    streamItems[1],
    streamItems[2],
    { id: 'stream-retry', kind: 'notice', level: 'error', text: 'Retry succeeded',
      source: 'retry', timestamp: 5, order: 5 },
    { ...streamItems[3], id: 'stream-retry-answer', order: 6,
      blocks: [{ type: 'text', text: 'STREAM_FINAL_AFTER_RETRY' }] }
  ], { phase: 'generating', turns: 2, settled: false })
  const retryNotice = await until(
    () => streamBody().querySelector('.notice--retry'),
    'The retry notice did not render')
  const retryAnswer = await until(
    () => Array.from(streamBody().querySelectorAll('.assistant__text'))
      .find((node) => node.textContent?.includes('STREAM_FINAL_AFTER_RETRY')) ?? null,
    'The answer after the retry did not render')
  check(
    Boolean(retryNotice.compareDocumentPosition(retryAnswer) & Node.DOCUMENT_POSITION_FOLLOWING),
    'The retry notice stayed below the answer that followed it')
  // A retry notice is a progress line, not a failure row: the failure rule
  // must not stretch it to the column or put the danger gutter on it. Its
  // computed display is `flex` because it is a flex item (inline-flex is
  // blockified), so the honest check is that it still hugs its text.
  check(
    getComputedStyle(retryNotice).alignSelf === 'flex-start' &&
      retryNotice.getBoundingClientRect().width < streamBody().clientWidth - 1,
    'A retry notice became a full-width failure row'
  )
  showStream('draft:stream-a')
  // The retry answer's text contains "STREAM_FINAL" too, so the wait has to be
  // for the retry's own copy to be gone, not for that word to appear.
  await until(
    () => !document.querySelector('.notice--retry') &&
      Boolean(streamBody()?.textContent.includes('STREAM_FINAL the renderer is ready')),
    'The settled stream did not come back after the retry check')

  // The copy/edit row must sit flush under the bubble and above the run
  // summary: a visual gap used to drop the hover state before the pointer
  // reached the buttons, so neither action could be clicked.
  const userActions = await until(
    () => document.querySelector('.user-msg__actions'),
    'The message actions did not render'
  )
  const userBubble = document.querySelector('.user-msg__bubble')
  // The prompt is Codex's compact message: a neutral fixed-gray bubble, no
  // border, a uniform 16px radius, an 18px line box and a 456px cap.
  const bubbleStyle = getComputedStyle(userBubble)
  const bubbleToken = getComputedStyle(document.documentElement).getPropertyValue('--bubble-surface').trim()
  const bubbleHex = bubbleToken.replace('#', '')
  const bubbleRgb = `rgb(${Number.parseInt(bubbleHex.slice(0, 2), 16)}, ${Number.parseInt(bubbleHex.slice(2, 4), 16)}, ${Number.parseInt(bubbleHex.slice(4, 6), 16)})`
  check(bubbleStyle.borderTopWidth === '0px', 'The user bubble grew a border')
  check(bubbleStyle.borderRadius === '16px', `The user bubble radius is ${bubbleStyle.borderRadius}`)
  check(bubbleStyle.backgroundColor === bubbleRgb, `The user bubble is not the neutral surface (${bubbleStyle.backgroundColor} vs ${bubbleRgb})`)
  check(userBubble.getBoundingClientRect().width <= 457, 'The user bubble exceeded Codex\'s 456px cap')
  const bubbleText = userBubble.querySelector('.md')
  check(bubbleText && getComputedStyle(bubbleText).lineHeight === '18px', 'The user bubble line box is not Codex\'s 18px')
  const actionBox = userActions.getBoundingClientRect()
  check(
    Math.abs(actionBox.top - userBubble.getBoundingClientRect().bottom) <= 1,
    'A gap separates the message actions from the bubble'
  )
  userActions.style.opacity = '1'
  userActions.style.pointerEvents = 'auto'
  const copyButton = userActions.querySelector('button')
  check(!copyButton.hasAttribute('title'), 'The message action still draws a native title bubble')
  check(
    copyButton.hasAttribute('aria-label'),
    'The message action has no accessible name for the hover tip'
  )
  check(
    !copyButton.hasAttribute('data-pi-tip-ignore'),
    'The message action is still opted out of the hover tip'
  )
  const copyBox = copyButton.getBoundingClientRect()
  const copyHit = document.elementFromPoint(copyBox.left + copyBox.width / 2, copyBox.top + copyBox.height / 2)
  check(
    copyHit === copyButton || copyButton.contains(copyHit),
    'The message action is covered by the run below it'
  )
  const hoverBridge = document.elementFromPoint(actionBox.right - 4, actionBox.top + 1)
  check(
    hoverBridge === userActions || userActions.contains(hoverBridge),
    'The message action row has no hover bridge'
  )
  userActions.style.opacity = ''
  userActions.style.pointerEvents = ''
  passed.push('message copy and edit actions stay reachable under the bubble')

  // A prompt carries its own moment, and nothing repeats it above: the row's
  // clock (dated for an older turn) is the transcript's marker. A stamp over the
  // row printed the same moment a second time, one date above another.
  const stampNow = Date.now()
  showStream('draft:stamp', [
    { ...streamItems[0], id: 'stamp-user', timestamp: stampNow },
    { ...streamItems[3], id: 'stamp-reply', timestamp: stampNow + 500, blocks: [{ type: 'text', text: 'STAMP_OK' }] }
  ], { ...streamRun, durationMs: 500 })
  await until(() => streamBody()?.textContent.includes('STAMP_OK'), 'The prompt-moment fixture did not render')
  check(
    document.querySelector('.turn__stamp') === null,
    'A date stamp above the prompt came back: the prompt row already prints that moment'
  )
  const promptTime = await until(
    () => document.querySelector('.user-msg__time'),
    'The prompt row has no clock'
  )
  check(
    promptTime.textContent.trim().length > 0,
    'The prompt row clock is empty'
  )
  check(
    promptTime.closest('.user-msg') !== null,
    'The clock does not sit on the prompt it belongs to'
  )
  showStream('draft:stream-a')
  await until(() => streamBody()?.textContent.includes('STREAM_FINAL'), 'The settled stream did not return after the moment audit')
  passed.push('a prompt carries its own moment, with no date repeated above it')

  // A reply has its own copy control, and it copies the answer's Markdown —
  // not the painted text and not the progress commentary above the tool calls.
  const replyCopy = await until(
    () => document.querySelector('.assistant__copy'),
    'The reply has no copy control'
  )
  check(replyCopy.getAttribute('aria-label') === 'Copy this answer', 'The reply copy control has no name')
  check(
    !replyCopy.hasAttribute('title'),
    'The reply copy control draws a native title bubble instead of the hover tip'
  )
  check(
    Math.round(replyCopy.getBoundingClientRect().width) === 20,
    'The reply copy control does not keep its 20px line'
  )
  // The reply row used to carry an "Ask Side Chat" door. Nothing stages a side
  // chat for the reader any more, so the row holds the copy control and its meta.
  check(
    !document.querySelector('.assistant__ask-side'),
    'The reply row still offers to open Side Chat'
  )
  const clipboardBefore = navigator.clipboard
  let copiedReply = ''
  const clipboardStub = {
    writeText: async (text) => { copiedReply = text },
    readText: async () => copiedReply
  }
  try {
    Object.defineProperty(navigator, 'clipboard', { value: clipboardStub, configurable: true })
  } catch {
    navigator.clipboard.writeText = clipboardStub.writeText
  }
  replyCopy.click()
  await until(() => copiedReply, 'Clicking the reply copy control wrote nothing')
  check(
    copiedReply === 'STREAM_FINAL the renderer is ready',
    `The reply copy carried the wrong text: ${JSON.stringify(copiedReply)}`
  )
  await until(
    () => document.querySelector('.assistant__copy')?.getAttribute('aria-label') === 'Copied',
    'The reply copy control did not acknowledge the copy'
  )
  try {
    Object.defineProperty(navigator, 'clipboard', { value: clipboardBefore, configurable: true })
  } catch {
    /* the browser kept its own clipboard; nothing to put back */
  }
  passed.push('a reply can be copied as Markdown from its own row')

  // A representative answer keeps Codex's reading rhythm: 1.5 leading inside
  // a paragraph, a full em between blocks, ruled tables without a frame, and
  // inline code as a soft chip rather than a bordered badge.
  const outputStyleReply = [
    '# Output style audit',
    '',
    'A compact answer mixes **bold text**, `inlineCode()`, [an external link](https://example.com), and `src/renderer/src/components/Markdown.tsx:42`.',
    '',
    '## Nested structure',
    '',
    '- First item',
    '  - Nested child',
    '- Second item',
    '',
    '| Name | Purpose |',
    '| --- | --- |',
    '| Markdown | Render the reply |',
    '',
    // A prose first column is what exposed the old rule: `width: 100%` plus a
    // pinned first column gave that sentence nearly the whole width and stacked
    // the short column one character per line.
    '| 改动 | 收益 | 升幅 |',
    '| --- | --- | ---: |',
    '| competitorDailyChangeUniqueIndex 收进已有的 runStoreMigrationOnce（唯一索引持久存在，去重纯属冗余） | 启动 1190ms → 1370ms | 15% |',
    '',
    '```ts',
    "const answer = 'a deliberately long line that should scroll inside the code block instead of widening the conversation'",
    '```'
  ].join('\n')
  showStream('draft:output-style', [
    streamItems[0],
    { ...streamItems[3], id: 'style-reply', blocks: [{ type: 'text', text: outputStyleReply }] }
  ], streamRun)
  const outputText = await until(
    () => document.querySelector('.assistant__text table') ? document.querySelector('.assistant__text') : null,
    'The Markdown style fixture did not render'
  )
  const outputBox = outputText.getBoundingClientRect()
  check(outputBox.width <= 740, `The reply reading column grew to ${Math.round(outputBox.width)}px`)
  const outputParagraph = outputText.querySelector('.md p')
  check(
    getComputedStyle(outputParagraph).lineHeight === '21px',
    `The reply line box is ${getComputedStyle(outputParagraph).lineHeight}, not Codex's 21px`
  )
  check(
    getComputedStyle(outputParagraph).marginBottom === '14px',
    `The reply paragraph gap is ${getComputedStyle(outputParagraph).marginBottom}, not one em`
  )
  const nestedList = outputText.querySelector('li ul')
  check(nestedList, 'The nested list fixture is missing')
  check(
    Number.parseFloat(getComputedStyle(nestedList).marginBottom) <= 6,
    'A nested list kept a paragraph-sized tail before the next item'
  )
  const table = outputText.querySelector('table')
  const tableStyle = getComputedStyle(table)
  check(tableStyle.borderRadius === '0px', 'The reply table grew a rounded frame')
  check(tableStyle.borderTopWidth === '0px', 'The reply table grew an outer box')
  check(tableStyle.borderCollapse === 'separate', 'The reply table returned to the heavy grid')
  const firstCell = table.querySelector('td')
  check(
    getComputedStyle(firstCell).paddingLeft === '0px' &&
      getComputedStyle(firstCell).paddingRight === '16px',
    'The reply table cells do not sit on the reading column with an open column gap'
  )
  check(
    getComputedStyle(table.querySelector('th')).backgroundColor === 'rgba(0, 0, 0, 0)',
    'The reply table header grew a filled bar'
  )
  // A table takes the width of its data, not of the column, and its short column
  // keeps enough room to read: the old pinned first column starved it.
  const tableBox = table.getBoundingClientRect()
  check(
    tableBox.width < outputBox.width - 24,
    `The reply table stretched across the column (${Math.round(tableBox.width)} of ${Math.round(outputBox.width)})`
  )
  const proseTable = [...outputText.querySelectorAll('table')].pop()
  const proseColumns = [...proseTable.querySelectorAll('th')]
    .map((cell) => Math.round(cell.getBoundingClientRect().width))
  check(
    proseColumns.length === 3 && proseColumns[1] >= 48,
    `A prose table starved its second column (${proseColumns.join('/')}px)`
  )
  // The right-aligned column keeps the alignment the Markdown author wrote.
  check(
    getComputedStyle(proseTable.querySelectorAll('th')[2]).textAlign === 'right',
    'A right-aligned Markdown column rendered left-aligned'
  )
  check(
    proseTable.getBoundingClientRect().width <= outputBox.width + 1,
    'A prose table overflowed the reading column'
  )
  const inlineCode = outputText.querySelector('p code')
  check(
    inlineCode &&
      getComputedStyle(inlineCode).paddingLeft === '6px' &&
      getComputedStyle(inlineCode).borderTopWidth === '0px',
    'Inline code grew back into a bordered badge'
  )
  // An inline file reference is a Codex link, not a mono code mark: the shared
  // language tile, the file's name with its line, an always-on underline and
  // the whole path in the tooltip.
  const fileRef = outputText.querySelector('.md-file-link')
  check(Boolean(fileRef), 'A file reference did not render as an inline link')
  check(
    fileRef?.textContent.includes('Markdown.tsx (line 42)'),
    `The file reference label is not Codex-shaped (${fileRef?.textContent})`
  )
  check(
    fileRef?.title.includes('src/renderer/src/components/Markdown.tsx:42'),
    'The file reference lost its full path tooltip'
  )
  check(
    Boolean(fileRef?.querySelector('.file-icon svg')),
    'The file reference lost its language badge'
  )
  const refLabel = fileRef?.querySelector('.md-file-link__label')
  check(
    refLabel && getComputedStyle(refLabel).textDecorationLine.includes('underline'),
    'The file reference is not underlined at rest'
  )
  check(
    fileRef && getComputedStyle(fileRef).fontSize === getComputedStyle(outputParagraph).fontSize,
    'The file reference does not read at the reply size'
  )
  // An ordinary web link is the sentence's ink with a dotted underline, not an
  // accent badge with an outbound icon.
  const inlineLink = [...outputText.querySelectorAll('.md a')]
    .find((node) => node.href.startsWith('https://example.com'))
  check(Boolean(inlineLink), 'The fixture external link did not render')
  check(
    getComputedStyle(inlineLink).color === getComputedStyle(outputParagraph).color,
    'An inline link is not the reply ink'
  )
  check(
    getComputedStyle(inlineLink).textDecorationStyle === 'dotted',
    'An inline link lost its dotted underline'
  )
  check(!inlineLink.querySelector('svg'), 'An inline link still carries an outbound icon')
  const codeBlock = outputText.querySelector('.code-block')
  check(codeBlock && codeBlock.getBoundingClientRect().width <= outputBox.width + 1, 'A code block widened the reply')
  // Codex's fenced block is a lifted sheet, not a header-bar panel: the
  // toolbar floats over the code, rests invisible, and the code keeps a right
  // gutter for it.
  const codeBlockStyle = getComputedStyle(codeBlock)
  const codeToken = getComputedStyle(document.documentElement).getPropertyValue('--code-block-surface').trim()
  const codeHex = codeToken.replace('#', '')
  const codeRgb = `rgb(${Number.parseInt(codeHex.slice(0, 2), 16)}, ${Number.parseInt(codeHex.slice(2, 4), 16)}, ${Number.parseInt(codeHex.slice(4, 6), 16)})`
  check(codeBlockStyle.position === 'relative', 'The code block does not anchor its floating toolbar')
  check(codeBlockStyle.backgroundColor === codeRgb, `The code block is not the lifted sheet (${codeBlockStyle.backgroundColor} vs ${codeRgb})`)
  const codeToolbar = await until(() => codeBlock.querySelector('.code-block__bar'), 'The code block has no floating toolbar')
  check(getComputedStyle(codeToolbar).position === 'absolute', 'The code toolbar still takes a header row')
  check(getComputedStyle(codeToolbar).opacity === '0', 'The floating code toolbar is painted at rest')
  const codePre = codeBlock.querySelector('pre')
  check(
    codePre &&
      getComputedStyle(codePre).paddingLeft === '16px' &&
      getComputedStyle(codePre).paddingRight === '40px',
    'The code does not reserve the floating toolbar\'s gutter'
  )
  codeToolbar.querySelector('button')?.focus()
  await until(() => getComputedStyle(codeToolbar).opacity === '1', 'Focusing the code toolbar did not reveal it')
  codeToolbar.querySelector('button')?.blur()
  check(document.documentElement.scrollWidth <= innerWidth + 1, 'The Markdown fixture overflowed the window')

  // A fence past twenty lines is folded: the reply keeps one reading column,
  // the footer names the whole fence and opens it on request, and the code's
  // own sideways scroll survives the cap.
  const tallCode = Array.from({ length: 30 }, (_, index) => `const line${index + 1} = ${index + 1}`)
  const tallReply = ['A long fence:', '', '```ts', ...tallCode, '```'].join('\n')
  showStream('draft:code-fold', [
    streamItems[0],
    { ...streamItems[3], id: 'fold-reply', blocks: [{ type: 'text', text: tallReply }] }
  ])
  const foldBlock = await until(
    () => document.querySelector('.code-block[data-folded="true"]'),
    'A long code block was not folded'
  )
  const foldColumn = foldBlock.closest('.assistant__text')?.getBoundingClientRect()
  check(
    !foldColumn || foldBlock.getBoundingClientRect().width <= foldColumn.width + 1,
    'The folded code block widened the reply'
  )
  // Highlighting lands after the first paint and replaces the plain fallback
  // `pre`; wait for it so the measured node is the one that stays on screen.
  const foldPre = await until(
    () => foldBlock.querySelector('.shiki-host pre'),
    'The folded code block did not finish highlighting'
  )
  const foldStyle = getComputedStyle(foldPre)
  check(foldStyle.maxHeight !== 'none', 'The folded code block has no height cap')
  check(foldPre.scrollHeight > foldPre.clientHeight + 1, 'The folded code block laid out every line')
  // The pre is border-box: the cap has to include its vertical padding, or the
  // twentieth line is cut through its glyphs.
  const capHeight =
    Number.parseFloat(foldStyle.lineHeight) * 20 +
    Number.parseFloat(foldStyle.paddingTop) +
    Number.parseFloat(foldStyle.paddingBottom)
  check(
    Math.abs(foldPre.clientHeight - capHeight) <= 1,
    `The folded code block is ${foldPre.clientHeight}px tall, not ${capHeight}px for twenty lines`
  )
  const foldButton = foldBlock.querySelector('.code-block__more')
  check(
    foldButton &&
      foldButton.getAttribute('aria-expanded') === 'false' &&
      foldButton.textContent?.includes('30'),
    'The folded code block has no named Show all control'
  )
  foldButton?.click()
  await until(
    () => !document.querySelector('.code-block[data-folded="true"]'),
    'Show all did not open the code block'
  )
  const expandedPre = await until(
    () => document.querySelector('.code-block .shiki-host pre'),
    'The expanded code block lost its code'
  )
  check(
    expandedPre && expandedPre.scrollHeight <= expandedPre.clientHeight + 1,
    'The expanded code block still clipped its lines'
  )
  const collapseButton = document.querySelector('.code-block__more')
  check(
    collapseButton?.getAttribute('aria-expanded') === 'true' &&
      collapseButton.textContent?.trim() === 'Show less',
    'The expanded code block lost its collapse control'
  )
  check(document.documentElement.scrollWidth <= innerWidth + 1, 'The folded fixture overflowed the window')
  passed.push('a long reply fence folds after twenty lines and opens on request')

  showStream('draft:stream-a')
  await until(() => streamBody()?.textContent.includes('STREAM_FINAL'), 'The settled stream did not return after the style audit')
  passed.push('assistant Markdown keeps the Codex rhythm, ruled tables and chip-like inline code')

  // The File menu carries the Markdown export beside the HTML one, so the
  // capability is not launcher-only.
  const fileMenu = [...document.querySelectorAll('.app-menu__trigger')]
    .find((node) => node.textContent?.trim() === 'File')
  fileMenu?.click()
  const fileItems = await until(() => {
    const menu = document.querySelector('[role="menu"][aria-label="File"]')
    return menu ? [...menu.querySelectorAll('[role="menuitem"]')] : null
  }, 'The File menu did not open')
  const markdownExport = fileItems.find((node) => node.textContent?.includes('Export as Markdown'))
  check(Boolean(markdownExport), 'The File menu has no Markdown export')
  check(markdownExport && !markdownExport.disabled, 'The Markdown export is disabled with a conversation on screen')
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(
    () => !document.querySelector('[role="menu"][aria-label="File"]'),
    'The File menu did not close'
  )
  passed.push('the File menu offers the Markdown export beside the HTML one')

  // Settings has sixteen pages; the search field finds a page by a setting's
  // name and says which setting matched. Escape clears the field before it
  // closes the page, so a typed filter is not the only way out.
  const settingsButton = [...document.querySelectorAll('.sidebar__foot-btn')]
    .find((node) => node.textContent?.trim() === 'Settings')
  settingsButton?.click()
  const settingsNav = await until(() => document.querySelector('.settings-nav'), 'The settings page did not open')
  // Settings takes the whole window: the shell's left column (and the tools
  // panel) are not drawn beside it, and the page fills the content row.
  check(!document.querySelector('.sidebar'), 'The sidebar stayed beside the settings page')
  const settingsWidth = document.querySelector('.settings-screen')?.getBoundingClientRect().width ?? 0
  check(
    settingsWidth >= innerWidth - 40,
    `The settings page does not fill the window: ${Math.round(settingsWidth)} of ${innerWidth}`
  )
  const settingsSearch = settingsNav.querySelector('.settings-nav__search input')
  check(Boolean(settingsSearch), 'The settings navigation has no search field')
  // The pane reads as a preferences window: a way back to the app, the search,
  // then the sections under group headings — and the page's rows on cards.
  check(
    document.querySelector('.settings-back')?.textContent?.trim() === 'Back to app',
    'The settings pane has no back control to the app'
  )
  // A way back is a link, not a pill: the row may be the hit area, but nothing
  // painted behind it makes it read as a selected card.
  const backSurface = getComputedStyle(document.querySelector('.settings-back')).backgroundColor
  check(
    backSurface === 'rgba(0, 0, 0, 0)',
    `The back control paints a surface: ${backSurface}`
  )
  check(
    document.querySelectorAll('.settings-nav__group-label').length >= 4,
    'The settings sections are still one flat list'
  )
  check(
    document.querySelector('.settings-main__title')?.textContent?.trim() === 'General',
    'The settings page does not title the section it shows'
  )
  // The page below the pane is a lazy chunk: the nav is up before the first
  // group's card is mounted, so this waits for the card rather than assuming
  // the two arrived in the same frame.
  await until(
    () => document.querySelectorAll('.settings-group__card').length >= 2,
    'The settings page does not draw its rows on cards'
  )
  const setSettingsField = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setSettingsField.call(settingsSearch, 'auto-generate title')
  settingsSearch.dispatchEvent(new Event('input', { bubbles: true }))
  await until(
    () => document.querySelectorAll('.settings-nav > button').length === 1,
    'Searching a setting did not narrow the navigation'
  )
  const settingHit = document.querySelector('.settings-nav > button')
  check(settingHit.textContent.includes('Agent and conversation'), 'The setting search did not find its page')
  check(settingHit.textContent.includes('Auto-generate title'), 'The search result does not name the setting it matched')
  check(
    document.querySelector('.settings-nav .sr-only')?.textContent?.includes('1'),
    'The settings search did not announce its result count'
  )
  // ArrowDown walks from the field into the results; ArrowUp returns.
  settingsSearch.focus()
  settingsSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(
    () => document.activeElement === settingHit,
    'ArrowDown did not enter the settings results'
  )
  settingHit.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(
    () => document.activeElement === settingsSearch,
    'ArrowUp did not return to the search field'
  )
  settingHit.click()
  await until(
    () => document.querySelector('.settings-content')?.textContent?.includes('Auto-generate title'),
    'Clicking a search result did not open the page'
  )
  check(settingsSearch.value === '', 'Choosing a result left the query behind')
  const markedSetting = await until(
    () => [...document.querySelectorAll('.settings-hit')].find((node) => node.textContent?.trim() === 'Auto-generate title'),
    'Opening a search result did not mark the setting it named'
  )
  await until(() => {
    const box = markedSetting.getBoundingClientRect()
    const view = document.querySelector('.settings-content')?.getBoundingClientRect()
    return Boolean(view && box.top >= view.top - 1 && box.bottom <= view.bottom + 1)
  }, 'The matched setting was not scrolled into view', 4000)
  // Ctrl+F reaches the settings search while the dialog owns the keyboard.
  document.querySelector('.settings-content').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })
  )
  await until(() => document.activeElement === settingsSearch, 'Ctrl+F did not focus the settings search')
  await until(
    () => !document.querySelector('.settings-hit'),
    'The matched setting kept its highlight after the flash',
    4000
  )
  settingsSearch.focus()
  setSettingsField.call(settingsSearch, 'font')
  settingsSearch.dispatchEvent(new Event('input', { bubbles: true }))
  await until(
    () => document.querySelectorAll('.settings-nav > button').length === 1,
    'The second search did not narrow the navigation'
  )
  // Enter takes the top result.
  settingsSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(
    () => document.querySelector('.settings-content')?.textContent?.includes('Font'),
    'Enter did not open the top search result'
  )
  check(settingsSearch.value === '', 'Enter left the query behind')
  // At the minimum window height the page list scrolls. Its search field must
  // keep the control height and stay at the top of the list; flex-shrink used
  // to squeeze the field to 21px of its 28.
  const settingsScreen = document.querySelector('.settings-screen')
  const settingsNavEl = document.querySelector('.settings-nav')
  const searchFieldBox = () => document.querySelector('.settings-nav__search').getBoundingClientRect()
  settingsScreen.style.height = '420px'
  const searchTopBefore = searchFieldBox().top
  check(
    Math.round(searchFieldBox().height) >= 27,
    `The settings search field shrank to ${Math.round(searchFieldBox().height)}px at the minimum height`
  )
  settingsNavEl.scrollTop = settingsNavEl.scrollHeight
  await pause(160)
  // "Stays at the top" is the property, not "keeps the exact pixel": a sticky
  // field pins to the scrollport's top edge, which is a few pixels above where
  // it rests while the list is still at scroll 0, and the padding/fractional
  // rounding differs between display scales. Being inside the top band is what
  // the reader gets; a field that scrolled away is nowhere near it.
  const navTop = Math.round(settingsNavEl.getBoundingClientRect().top)
  const searchTopAfter = Math.round(searchFieldBox().top)
  check(
    searchTopAfter >= navTop - 1 && searchTopAfter <= navTop + 48,
    `The settings search scrolled away with the page list: before=${Math.round(searchTopBefore)} ` +
      `after=${searchTopAfter} navTop=${navTop} scrollTop=${Math.round(settingsNavEl.scrollTop)}`
  )
  settingsScreen.style.height = ''
  await pause(80)
  // …and Escape still clears a filter before closing.
  settingsSearch.focus()
  setSettingsField.call(settingsSearch, 'font')
  settingsSearch.dispatchEvent(new Event('input', { bubbles: true }))
  await until(
    () => document.querySelectorAll('.settings-nav > button').length === 1,
    'The third search did not narrow the navigation'
  )
  settingsSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(
    () => settingsSearch.value === '' && Boolean(document.querySelector('.settings-nav')),
    'Escape did not clear the field before closing the dialog'
  )
  settingsSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(
    () => !document.querySelector('.settings-nav'),
    'The second Escape did not close the settings page'
  )
  // …and the sidebar it replaced comes back with the conversation.
  await until(() => document.querySelector('.sidebar'), 'The sidebar did not come back after settings closed')
  passed.push('settings search finds a page by a setting name, and Escape clears it first')

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
  const streamSearch = await until(() => document.querySelector('.thread-search input'), 'Conversation search did not open')
  const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setInput.call(streamSearch, 'STREAM_PROGRESS')
  streamSearch.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => streamBody().textContent.includes('STREAM_PROGRESS'), 'A search hit stayed hidden in the process')
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => !streamBody().textContent.includes('STREAM_PROGRESS'), 'Closing search lost the manual fold')

  // A folded history opens to the beginning in one action. The chain walks a
  // page per frame, so a long conversation fills in instead of freezing the
  // window while hundreds of turns mount together.
  const historyBefore = {
    draftId: store.getState().draftId,
    activeSessionFile: store.getState().activeSessionFile,
    items: store.getState().items,
    run: store.getState().run,
    isStreaming: store.getState().isStreaming
  }
  const longItems = []
  for (let index = 0; index < 60; index += 1) {
    longItems.push({
      id: `long-user-${index}`,
      kind: 'user',
      text: `Long question ${index}`,
      images: [],
      timestamp: index * 2 + 1,
      order: index * 2 + 1
    })
    longItems.push({
      id: `long-reply-${index}`,
      kind: 'assistant',
      streaming: false,
      timestamp: index * 2 + 2,
      order: index * 2 + 2,
      blocks: [{ type: 'text', text: `Long answer ${index}` }]
    })
  }
  store.setState({
    draftId: 'draft:long-history',
    activeSessionFile: undefined,
    items: longItems,
    isStreaming: false,
    run: { phase: 'idle', turns: 60, settled: true, outcome: 'completed' },
    error: undefined,
    retry: undefined
  })
  const loadAll = await until(
    () => [...document.querySelectorAll('.thread__history button')].find((node) => node.textContent?.trim() === 'Load all'),
    'The folded history has no load-all control'
  )
  loadAll.click()
  await until(
    () => document.querySelector('.thread')?.textContent?.includes('Long question 0'),
    'Load all did not reach the beginning of the history',
    20000
  )
  check(!document.querySelector('.thread__history'), 'The history row stayed after the whole history loaded')
  const longTurns = document.querySelectorAll('.turn').length
  check(longTurns === 60, `Load all rendered ${longTurns} of 60 turns`)

  // The two matches sit far apart within one text block, in a turn that must
  // first be unfolded. The interjection is the third match in that same turn.
  const matchQuery = 'SEARCH_ANCHOR'
  const searchItems = [
    longItems[0],
    {
      ...longItems[1],
      blocks: [{ type: 'text', text: [
        `First ${matchQuery}`,
        ...Array.from({ length: 40 }, (_, index) => `Long answer paragraph ${index}`),
        `Second ${matchQuery}`
      ].join('\n\n') }]
    },
    { ...longItems[0], id: 'long-steer', text: `Interjection ${matchQuery}`, order: 3, steering: true },
    ...longItems.slice(2)
  ]
  store.setState({ draftId: 'draft:search-history', items: searchItems })
  await until(() => document.querySelector('.thread__history'), 'The search fixture did not collapse old turns')
  const searchTaskRail = document.querySelector('.main__stage > .task-rail')
  const taskRailVisibility = searchTaskRail ? getComputedStyle(searchTaskRail).visibility : undefined
  window.dispatchEvent(new Event('pi:search-conversation'))
  const historySearch = await until(() => document.querySelector('.thread-search input'), 'History search did not open')
  setInputValue(historySearch, matchQuery)
  await until(() => document.querySelector('.thread-search__next:enabled'), 'History search found no matches')
  const activeMatchIsVisible = (prefix) => {
    const mark = document.querySelector('mark.thread-search-current')
    if (!mark?.parentElement?.textContent?.startsWith(prefix)) return false
    const markBox = mark.getBoundingClientRect()
    const visibleNode = document.elementFromPoint(markBox.x + markBox.width / 2, markBox.y + markBox.height / 2)
    return markBox.top >= document.querySelector('.thread-search').getBoundingClientRect().bottom &&
      markBox.bottom <= document.querySelector('.thread').getBoundingClientRect().bottom && mark.contains(visibleNode)
  }
  const pressSearchEnter = (shiftKey = false) =>
    historySearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true }))
  pressSearchEnter()
  await until(() => activeMatchIsVisible('First'), 'Enter did not reveal the first match in folded history')
  pressSearchEnter()
  await until(() => activeMatchIsVisible('Second'), 'Enter did not move to the next occurrence in the same reply')
  pressSearchEnter(true)
  await until(() => activeMatchIsVisible('First'), 'Shift+Enter did not return to the previous occurrence')
  const resultsToggle = document.querySelector('.thread-search__toggle')
  const toggleBox = resultsToggle.getBoundingClientRect()
  check(resultsToggle.contains(document.elementFromPoint(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2)),
    'The task rail covered the search controls')
  resultsToggle.click()
  const steerHit = await until(
    () => [...document.querySelectorAll('.thread-search__hit')].find((hit) => hit.textContent.includes('Interjection')),
    'Search did not include the interjection'
  )
  steerHit.click()
  await until(() => activeMatchIsVisible('Interjection'), 'Selecting the interjection did not reveal its bubble')
  historySearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => !document.querySelector('.thread-search, mark.thread-search-current'), 'Closing search left a selected match')
  check(!searchTaskRail || getComputedStyle(searchTaskRail).visibility === taskRailVisibility,
    'Closing search did not restore the task rail')
  passed.push('conversation search reveals repeated matches and interjections in folded history')
  store.setState(historyBefore)
  passed.push('a folded history opens to the beginning in one action')

  const waitDraft = 'draft:stream-model-wait'
  const waitItems = [{ ...streamItems[0], id: 'model-wait-user' }]
  const waitSummary = () => document.querySelector('[data-turn="model-wait-user"] .run-outcome[data-running="true"]')
  // A queued send has no run id yet, so no turn owns it: the previous answer
  // keeps its own reading and the preparation line is the conversation's
  // standalone status, exactly as on a new chat.
  showStream(waitDraft, waitItems, { phase: 'queued', turns: 0, settled: false })
  await until(
    () => document.querySelector('.run-status')?.textContent.includes('Preparing request…'),
    'The queued request has no preparation status'
  )
  check(!waitSummary(), 'The queued request painted a live summary on a turn it does not own')

  const modelStartedAt = performance.now()
  const waitingRun = {
    phase: 'working', runId: 'model-wait-run', turns: 1, settled: false,
    startedAt: Date.now() - 13_000, startedMonotonicAt: modelStartedAt - 13_000,
    modelTurnStartedAt: modelStartedAt
  }
  // The run starts, the prompt record carries its run id, and the live
  // summary moves into the turn that owns it.
  const waitRunItems = waitItems.map((item) => ({ ...item, runId: 'model-wait-run' }))
  showStream(waitDraft, waitRunItems, waitingRun)
  await until(() => waitSummary()?.textContent.startsWith('Waiting for model response…'), 'A fresh model turn inherited the total run wait')

  const slowRun = { ...waitingRun, modelTurnStartedAt: performance.now() - 8_000 }
  showStream(waitDraft, waitRunItems, slowRun)
  await until(() => waitSummary()?.textContent.includes('Still waiting for model response…'), 'The waiting status did not update on its own during model silence')
  check(waitSummary()?.querySelector('.run-outcome__meta') && !document.querySelector('.run-status'), 'Model waiting did not share the existing elapsed row')

  showStream(waitDraft, waitRunItems, { ...slowRun, messageGenerationStartedAt: performance.now() })
  await until(() => waitSummary()?.textContent.startsWith('Working'), 'The waiting status stayed after the model started streaming a block')

  showStream(waitDraft, waitRunItems, { ...slowRun, phase: 'retrying' })
  store.setState({ retry: { attempt: 1, maxAttempts: 3, delayMs: 60_000, retryAt: Date.now() + 60_000 } })
  await until(() => document.querySelector('.run-status[data-phase="retrying"]'), 'The retry status did not appear')
  // A live status line says its state in words; it carries no icon of its own,
  // so a breathing dot cannot come back beside the retry label.
  check(
    Boolean(document.querySelector('.run-status[data-phase="retrying"] .run-status__label')),
    'The retry status lost its label'
  )
  check(
    !document.querySelector('.run-status[data-phase="retrying"] .live-dot'),
    'The retry status grew a live dot back'
  )
  check(waitSummary() && !waitSummary().textContent.toLowerCase().includes('waiting for model response'), 'The model wait status conflicted with a retry')
  passed.push('the live summary shows request preparation and model waiting until the first output or retry')

  // The wait label answers an empty screen. Once the turn has text (or a tool
  // row), a wait for the *next* block — after a tool, say — must not print the
  // label back on top of an answer the reader can already read.
  store.setState({ retry: undefined })
  const waitWithOutput = () => document.querySelector('.run-outcome[data-running="true"]')
  showStream(waitDraft, streamItems.slice(0, 2).map((item) => ({ ...item, runId: 'model-wait-run' })), { ...waitingRun, turns: 2, roundTurns: 2 })
  await until(
    () => waitWithOutput() && !waitWithOutput().textContent.toLowerCase().includes('waiting for model response'),
    'The model wait label outlived the turn first output'
  )
  check(
    waitWithOutput().textContent.includes('Working'),
    'A turn with output lost its running status instead of reading as work in progress'
  )
  passed.push('the wait label only describes a turn that has not produced anything yet')

  showStream('draft:stream-live', streamItems.slice(0, 3), {
    phase: 'working', turns: 1, settled: false, startedAt: Date.now() - 2000
  })
  await until(() => document.querySelector('.run-outcome[data-running="true"]'), 'Live elapsed summary did not render')
  check(document.querySelector('.run-outcome').textContent.includes('Working'), 'Live elapsed summary claimed the run was finished')
  // The live summary is words — its label and its clock — with no glyph
  // breathing beside them; the breathing dot and the halo behind a running
  // row's icon were retired together, because a page that moves in three
  // places reads as a busy app rather than a working one.
  check(
    !document.querySelector('.run-outcome[data-running="true"] .live-dot'),
    'The live run summary grew a breathing dot back'
  )
  check(streamBody().textContent.includes('STREAM_PROGRESS'), 'The live partial progress disappeared')
  check(!document.querySelector('.run-status'), 'A routine working status repeated below the live output')
  // The round button is the one stop control. A draft turns it into Send, and
  // nothing pops up under the box while the reader is typing; Escape remains
  // the stop key with a draft. Clearing the box brings Stop back.
  const liveInput = document.querySelector('.main__body .composer__input')
  liveInput.focus()
  await until(() => document.querySelector('.main__body .composer__send--stop'), 'An empty live composer cannot stop the run')
  setInputValue(liveInput, 'One more detail')
  await until(
    () => document.querySelector('.main__body .composer__send[aria-label="Send message"]:enabled'),
    'Entering a draft did not enable Send'
  )
  check(
    !document.querySelector('.main__body [aria-label="Stop the current run (Esc)"]'),
    'The composer shows a stop control while typing'
  )
  setInputValue(liveInput, '')
  await until(() => document.querySelector('.main__body .composer__send--stop'), 'Clearing the draft did not restore Stop')
  passed.push('the round button is the only stop control, and a draft turns it into Send')
  const processBox = document.querySelector('.process').getBoundingClientRect()
  const progressBox = document.querySelector('.assistant__text').getBoundingClientRect()
  check(Math.abs(processBox.left - progressBox.left) <= 1, 'The process does not share the reply column')
  store.setState((state) => ({ run: { ...state.run, phase: 'generating' } }))
  await pause(50)
  check(!document.querySelector('.run-status'), 'A writing status repeated below the live output')
  showStream('draft:stream-stopped', streamItems.slice(0, 3), {
    phase: 'idle', turns: 1, settled: true, outcome: 'aborted'
  })
  await until(() => document.querySelector('.run-outcome[data-outcome="aborted"]'), 'Stopped summary did not render')
  check(streamBody().textContent.includes('STREAM_PROGRESS'), 'Stopping lost the partial progress')

  // The command's own row carries its running state; there is no second
  // activity line beneath the output, with either tool-summary setting.
  showStream('draft:stream-command', [
    { id: 'cmd-user', kind: 'user', text: 'Run the check', images: [], timestamp: 1, order: 1 },
    { id: 'cmd-tool', kind: 'tool', toolCallId: 'cmd-tool', toolName: 'bash',
      args: { command: 'cd /e/Program/Coffee && grep -ril pressure' }, status: 'running', timestamp: 2, order: 2 }
  ], { phase: 'tool_running', turns: 1, settled: false, startedAt: Date.now() - 3000 }, { toolCallSummary: false })
  const commandRow = await until(
    () => document.querySelector('.tool--link[data-status="running"] .tool-link'),
    'A live command row did not render'
  )
  check(!commandRow.querySelector('.spinner'), 'A running command row still renders a spinner instead of pulsing text')
  check(
    getComputedStyle(commandRow.querySelector('.tool-link__verb')).animationName === 'stream-running-pulse',
    'The command row lost its running pulse state'
  )
  // The running row's cue is its icon's accent ink — a still mark. There is no
  // halo behind it, and the icon itself must not pulse with the text, or the
  // row would flicker twice in one rhythm.
  const commandIcon = commandRow.querySelector('.tool-link__icon')
  const commandIconStyles = getComputedStyle(commandIcon)
  const commandHalo = getComputedStyle(commandIcon, '::before')
  const accentInk = (() => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--accent)'
    commandIcon.appendChild(probe)
    const value = getComputedStyle(probe).color
    probe.remove()
    return value
  })()
  check(
    commandIconStyles.animationName === 'none',
    'A running row pulses its icon with the text instead of leaving the ink still'
  )
  check(commandHalo.content === 'none', 'A running row grew a halo back behind its icon')
  check(commandIconStyles.color === accentInk, 'A running row lost its accent ink')
  check(!document.querySelector('.run-status'), 'A tool status repeated below the live output')

  showStream('draft:stream-replay', streamItems, { phase: 'idle', turns: 0, settled: true })
  await until(() => document.querySelector('.run-outcome[data-foldable="true"]'), 'Replayed turn lost its process fold without saved timing')
  check(Boolean(document.querySelector('.run-outcome__meta')), 'Replayed turn lost its worked-for duration')
  check(!document.querySelector('.run-outcome .live-dot'), 'A settled run summary grew a live dot')
  // A replayed turn is folded like a live one that just settled: the reply
  // stays on screen, the commentary and the tool summaries wait behind the fold.
  check(streamBody().textContent.includes('STREAM_FINAL'), 'Replayed turn lost its reply')
  check(!streamBody().textContent.includes('STREAM_PROGRESS'), 'Replayed turn kept its commentary open')
  document.querySelector('.run-outcome').click()
  await until(() => streamBody().textContent.includes('STREAM_PROGRESS'), 'Reopening the replayed run lost its commentary')
  check(streamBody().querySelector('.process__head[aria-expanded="false"]'), 'Replayed tool group did not start folded')

  showStream('draft:stream-thinking-only', [
    streamItems[0],
    { ...streamItems[3], blocks: [
      { type: 'thinking', text: 'Thinking even without tools' },
      { type: 'text', text: 'STREAM_THINKING_ONLY the answer stays' }
    ] }
  ])
  // Wait for this turn's own reply. The previous conversation already has a
  // foldable summary, so a bare ".run-outcome" check can pass against it and
  // then read that conversation's open process.
  await until(
    () => streamBody()?.textContent.includes('STREAM_THINKING_ONLY')
      ? document.querySelector('.run-outcome[data-foldable="true"]')
      : null,
    'Thinking-only turn has no process fold'
  )
  check(!streamBody().querySelector('.thinking__head'), 'A finished response left its thinking disclosure on screen')
  document.querySelector('.run-outcome').click()
  await until(() => streamBody().querySelector('.thinking__head[aria-expanded="false"]'),
    'A finished response without tools lost its thinking disclosure')

  // The live edit and command share one row below the next commentary. Its
  // expansion and the edit diff survive the transition to a finished turn.
  const editArgs = { path: 'note.txt', edits: [{ oldText: 'before the change', newText: 'STREAM_EDIT_DIFF' }] }
  const commandArgs = { command: 'npm run check' }
  const commandTool = { id: 'group-command', kind: 'tool', toolCallId: 'group-cmd', toolName: 'bash',
    args: commandArgs, status: 'running', timestamp: 6, order: 6 }
  const groupItems = [
    ...streamItems.slice(0, 3),
    { ...streamItems[1], id: 'group-progress', timestamp: 4, order: 4, blocks: [
      { type: 'text', text: 'STREAM_EDIT_PROGRESS updating the workspace' },
      { type: 'toolCall', id: 'group-edit', name: 'edit', argsText: '{}', args: editArgs },
      { type: 'toolCall', id: 'group-cmd', name: 'bash', argsText: '{}', args: commandArgs }
    ] },
    { id: 'group-edit-row', kind: 'tool', toolCallId: 'group-edit', toolName: 'edit',
      args: editArgs, status: 'ok', timestamp: 5, order: 5 },
    commandTool
  ]
  showStream('draft:stream-summary', groupItems, {
    phase: 'working', turns: 1, settled: false, startedAt: Date.now() - 2000
  })
  const liveSummary = await until(
    () => document.querySelector('.process[data-live] .process__head'),
    'A live tool summary did not render'
  )
  check(!document.querySelector('.run-status'), 'Gathered tool calls left a duplicate working status')
  check(streamBody().querySelectorAll('.process__head').length === 2, 'Commentary did not split the tool groups')
  check(liveSummary.closest('.process').previousElementSibling.textContent.includes('STREAM_EDIT_PROGRESS'), 'The tool group moved away from its commentary')
  check(!streamBody().querySelector('.tool-link'), 'A live tool row leaked below its summary')
  liveSummary.click()
  const editToggle = await until(() => streamBody().querySelector('.tool--link[data-tone="edit"] .tool-link__toggle'), 'Opening the group did not reveal the edit')
  editToggle.click()
  const editDiff = () => streamBody().querySelector('.tool--link[data-tone="edit"] .tool__body')
  await until(() => editDiff()?.textContent.includes('STREAM_EDIT_DIFF'), 'The edit diff did not expand')
  showStream('draft:stream-summary', [
    ...groupItems.slice(0, -1),
    { ...commandTool, status: 'ok', result: 'STREAM_COMMAND_OUTPUT' },
    { ...streamItems[3], timestamp: 7, order: 7 }
  ])
  const settledSummary = await until(
    () => document.querySelector('.run-outcome[data-foldable="true"]'),
    'The settled edit and command have no process fold'
  )
  check(!streamBody().querySelector('.process__head'), 'The settled edit and command left their summary open')
  // A folded turn keeps one verb-phrase caption, Codex's "Edited files · Ran
  // commands", so the answer still says what the agent did. It is a caption,
  // not a second disclosure: the run summary's own control owns the toggle.
  check(
    foldedActivity()?.textContent.includes('Edited file · Ran command'),
    'A folded turn lost its one-line activity caption'
  )
  check(!foldedActivity()?.closest('button'), 'The activity caption is a second disclosure')
  settledSummary.click()
  await until(() => !foldedActivity(), 'Opening the process left the folded activity caption behind')
  const mixedSummary = await until(
    () => [...streamBody().querySelectorAll('.process__head')].find((head) => head.textContent.includes('Edited file · Ran command')),
    'The finished edit and command did not share one action summary'
  )
  check(mixedSummary.getAttribute('aria-expanded') === 'true' && editDiff()?.textContent.includes('STREAM_EDIT_DIFF'), 'The edit diff did not survive the fold')
  streamBody().querySelector('.tool--link[data-tone="command"] .tool-link__toggle').click()
  await until(() => streamBody().textContent.includes('STREAM_COMMAND_OUTPUT'), 'The command output did not expand')
  mixedSummary.click()
  await until(() => !streamBody().querySelector('.tool-link'), 'Refolding left a command or edit visible')
  // Folding the group is not folding the turn: the run summary still owns the
  // turn's disclosure, so the caption stays away until that control closes it.
  check(!foldedActivity(), 'The caption returned while the turn process was still open')
  document.querySelector('.run-outcome').click()
  await until(() => !streamBody().querySelector('.process__head'), 'The run summary did not fold the process again')
  await until(() => foldedActivity(), 'Refolding lost the activity caption')

  // Reopening a failed run keeps its reason in the conversation and its tool
  // output in the fold, with the first expansion showing the group summaries.
  const stopReason = '429: The model request rate limit was reached'
  const toolError = 'EISDIR: expected a file path'
  showStream('draft:stream-failed', [
    ...streamItems.slice(0, 2),
    { ...streamItems[2], status: 'error', result: toolError },
    { ...streamItems[3], stopReason: 'error', error: stopReason, blocks: [] }
  ], { phase: 'idle', turns: 0, settled: true, durationMs: 3200 }, { toolCallSummary: true })
  const failedRun = await until(() => document.querySelector('.run-outcome[data-outcome="failed"]'), 'The failed run has no summary')
  check(failedRun.getAttribute('aria-expanded') === 'false', 'The failed run did not start folded')
  // The failed state word is the one alarm even when a duration follows it;
  // the duration itself stays a quiet meta reading.
  check(failedRun.hasAttribute('data-has-duration'), 'The failed summary lost its duration reading')
  const dangerProbe = document.createElement('span')
  dangerProbe.style.color = 'var(--status-danger)'
  document.body.appendChild(dangerProbe)
  const dangerInk = getComputedStyle(dangerProbe).color
  dangerProbe.remove()
  // The summary may mount while its run is still settling, and the colour
  // transition below it runs for 120ms. Read the settled paint, not the first
  // frame of the transition.
  let failedInk = ''
  let failedRunning = null
  for (let attempt = 0; attempt < 40 && failedInk !== dangerInk; attempt += 1) {
    failedInk = getComputedStyle(failedRun).color
    failedRunning = failedRun.getAttribute('data-running')
    if (failedInk !== dangerInk) await pause(100)
  }
  check(failedInk === dangerInk,
    `The failed summary greys its state word beside a duration (${failedInk} vs ${dangerInk}; running=${failedRunning}; foldable=${failedRun.getAttribute('data-foldable')})`)
  const failureNotice = () => streamTurn().querySelector('.turn__head > .notice[data-level="error"]')
  check(failedRun.nextElementSibling === failureNotice() && failureNotice()?.textContent.includes('Model rate limit reached'), 'The run summary lost its rate limit notice')
  check(failureNotice()?.title === stopReason, 'The original provider error is unavailable')
  check(!streamBody().querySelector('.tool-link'), 'A failed run opened all of its tool calls')
  failedRun.click()
  const failedGroup = await until(() => streamBody().querySelector('.process__head'), 'The failed tool group did not appear')
  check(failedGroup.textContent.includes('1 failed call'), 'The group lost its failure count')
  check(!streamBody().querySelector('.tool-link'), 'Opening a failed run expanded every tool group')
  failedGroup.click()
  const failedTarget = await until(() => streamBody().querySelector('.tool-link__target'), 'The failed tool row did not appear')
  check(failedTarget.textContent.includes(toolError), 'The failed read has no inline error reason')
  failedTarget.click()
  await until(() => streamBody().querySelector('.tool__error')?.textContent.includes(toolError), 'The failed read did not open its output')
  failedRun.click()
  await until(() => !streamBody().querySelector('.process__head'), 'The failed run cannot be folded again')
  check(failureNotice()?.title === stopReason, 'Refolding hid the failure reason')

  showStream('draft:stream-error-only', [
    { ...streamItems[0], id: 'error-only-user' },
    { ...streamItems[3], stopReason: 'error', error: stopReason, blocks: [] },
    { id: 'duplicate-error', kind: 'notice', level: 'error', text: `Provider failed: ${stopReason}`, timestamp: 5, order: 5 }
  ], { phase: 'idle', turns: 0, settled: true })
  const errorOnlyRun = await until(
    () => document.querySelector('[data-turn="error-only-user"] .run-outcome[data-outcome="failed"]'),
    'The error-only run did not render'
  )
  check(errorOnlyRun.disabled && !errorOnlyRun.hasAttribute('aria-expanded'), 'The failed summary offers an empty execution fold')
  check(failureNotice()?.title === stopReason, 'The error-only run lost its provider failure reason')

  showStream('draft:stream-empty-error', [
    { ...streamItems[0], id: 'empty-error-user' },
    { ...streamItems[3], stopReason: 'error', error: ' ', blocks: [] }
  ], { phase: 'idle', turns: 0, settled: true })
  await until(() => document.querySelector('[data-turn="empty-error-user"] .notice[data-level="error"]'), 'The blank provider error lost its failure notice')
  check(failureNotice()?.textContent.includes('This run failed.'), 'A blank provider error produced a blank failure notice')

  showStream('draft:stream-goal-rounds', [
    { ...streamItems[0], id: 'goal-u1', order: 0, timestamp: 1_000_000 },
    {
      id: 'goal-t1',
      kind: 'tool',
      toolCallId: 'goal-call-1',
      toolName: 'edit',
      args: { path: 'src/scorer.py', oldText: 'a', newText: 'b' },
      status: 'ok',
      order: 1,
      timestamp: 1_002_000,
      startedAt: 1_002_000,
      finishedAt: 1_004_000,
    },
    {
      ...streamItems[3],
      id: 'goal-a1',
      blocks: [{ type: 'text', text: 'Round 1 improvements applied.' }],
      streaming: false,
      stopReason: 'stop',
      error: undefined,
      model: 'claude-sonnet-4',
      usage: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      order: 2,
      timestamp: 1_008_000,
    },
    { id: 'goal-rb1', kind: 'roundBreak', entryId: 'goal-entry-rb1', order: 3, timestamp: 1_010_000 },
    {
      ...streamItems[3],
      id: 'goal-a2',
      blocks: [{ type: 'text', text: 'Round 2 running...' }],
      streaming: true,
      stopReason: undefined,
      error: undefined,
      model: undefined,
      usage: undefined,
      order: 4,
      timestamp: 1_012_000,
    },
  ], {
    phase: 'generating',
    turns: 1,
    roundTurns: 0,
    settled: false,
    startedAt: Date.now() - 3_000,
  })
  await until(() => document.querySelector('[data-turn="goal-u1"] .run-outcome'), 'Completed Goal Mode round did not render RunSummary')
  const round1 = document.querySelector('[data-turn="goal-u1"]')
  const round2 = document.querySelector('[data-turn="goal-rb1"]')
  check(round1 && !round1.querySelector('.run-outcome[data-running="true"]'), 'Completed Goal Mode round stayed marked as running')
  check(round1?.querySelector('.file-changes'), 'Completed Goal Mode round did not render edited files summary')
  check(round1?.querySelector('.assistant__footer .assistant__usage'), 'Completed Goal Mode round did not render token usage footer')
  check(round2?.querySelector('.run-outcome[data-running="true"]'), 'Active Goal Mode round did not render its live RunSummary')
  check(!round2?.querySelector('.file-changes'), 'Active Goal Mode round prematurely rendered FileChangeSummary')
  check(!round2?.querySelector('.assistant__footer'), 'Active Goal Mode round prematurely rendered assistant footer')

  store.setState(beforeStream)
  passed.push('tool activity stays inline, groups edits with commands, and preserves expansion and search')

  // The task rail beside the conversation, with a command and subagents in separate sections.
  await store.getState().newChat()
  // A chat with nothing sent has no conversation for the rail to answer. The
  // rail and its title-bar door belong to the conversation, so they appear
  // with its first item — not for the project the chat happens to be opened in.
  // The reported bug was exactly that: a new chat wore the rail and its
  // conversation empty states ("this conversation has no checklist yet").
  await until(() => document.querySelector('.welcome'), 'A new chat did not draw the welcome screen')
  const fixtureProjectRegistered = store.getState().settings.workspaces.some(
    (entry) => entry.id === store.getState().workspace?.id
  )
  check(fixtureProjectRegistered, 'The fixture project is not registered; the rail absence check would be vacuous')
  check(!document.querySelector('.task-rail'), 'A new chat drew the task rail')
  check(!document.querySelector('.titlebar__task'), 'A new chat drew the task-status door')
  passed.push('a new chat with no conversation draws no task rail and no task-status door')
  const railItems = [
    { id: 'rail-user', kind: 'user', text: 'Ship the panel', images: [], timestamp: 1, order: 1 },
    {
      id: 'rail-assistant',
      kind: 'assistant',
      blocks: [{ type: 'text', text: '- [x] Read the reference\n- [x] Rewrite the panel\n- [ ] Verify the build' }],
      streaming: false,
      timestamp: 2,
      order: 2
    },
    {
      id: 'rail-write',
      kind: 'tool',
      toolCallId: 'rail-write',
      toolName: 'write',
      args: { path: 'audit/shot.png', content: 'x' },
      status: 'ok',
      timestamp: 3,
      order: 3
    },
    {
      id: 'rail-write2',
      kind: 'tool',
      toolCallId: 'rail-write2',
      toolName: 'write',
      args: { path: 'audit/hover-check.mjs', content: 'x' },
      status: 'ok',
      timestamp: 4,
      order: 4
    },
    {
      id: 'rail-write3',
      kind: 'tool',
      toolCallId: 'rail-write3',
      toolName: 'write',
      args: { path: 'note.md', content: 'x' },
      status: 'ok',
      timestamp: 5,
      order: 5
    },
    {
      id: 'rail-write4',
      kind: 'tool',
      toolCallId: 'rail-write4',
      toolName: 'write',
      // The shape that read as a misaligned row: a folder with one file in it,
      // beside files that stand at the root of the project.
      args: { path: 'docs/status.md', content: 'x' },
      status: 'ok',
      timestamp: 6,
      order: 6
    },
    {
      id: 'rail-write5',
      kind: 'tool',
      toolCallId: 'rail-write5',
      toolName: 'write',
      // Two files that share a name: the one case where a row has to say which
      // folder it came from.
      args: { path: 'server/store.js', content: 'x' },
      status: 'ok',
      timestamp: 7,
      order: 7
    },
    {
      id: 'rail-write6',
      kind: 'tool',
      toolCallId: 'rail-write6',
      toolName: 'write',
      args: { path: 'web/store.js', content: 'x' },
      status: 'ok',
      timestamp: 8,
      order: 8
    },
    {
      id: 'rail-sub',
      kind: 'tool',
      toolCallId: 'rail-sub',
      toolName: 'subagent',
      args: { tasks: [
        { task: 'Run the full verification gate and report the output', label: 'Run the gate' },
        { task: 'Inspect startup' },
        { task: 'Review screenshots' }
      ] },
      status: 'running',
      details: { mode: 'parallel', results: [
        { status: 'running' },
        { status: 'completed' },
        { status: 'failed' }
      ] },
      timestamp: 9,
      order: 9
    },
    {
      id: 'rail-bash',
      kind: 'tool',
      toolCallId: 'rail-bash',
      toolName: 'bash',
      args: { command: 'npm run build' },
      status: 'running',
      startedAt: Date.now() - 3000,
      timestamp: 10,
      order: 10
    },
    {
      id: 'rail-grep',
      kind: 'tool',
      toolCallId: 'rail-grep',
      toolName: 'grep',
      args: { pattern: 'TODO' },
      status: 'running',
      startedAt: Date.now() - 3000,
      timestamp: 11,
      order: 11
    }
  ]
  // The fixture's running command sits in a live run: the registry reads a
  // running tool in a settled run as "No result recorded", which is the right
  // answer for a real conversation but not the shape this fixture injects.
  const setRailItems = (items, draftId = 'draft:task-rail') => store.setState((state) => ({
    activeSessionFile: undefined, draftId, items, uiStatuses: [],
    activeToolsRevision: state.activeToolsRevision + 1,
    run: { ...state.run, settled: false },
    threads: {
      ...state.threads,
      [draftId]: { ...baseThread, items, run: { ...baseThread.run, settled: false } }
    }
  }))
  setRailItems(railItems)
  // A docked tool panel narrows the main stage, and the app folds the task rail
  // to protect the reading column. Open it from its toggle before asserting.
  if (!railSection('Environment info')) {
    // The rail toggle renders only after the injected items paint; wait for it
    // instead of querying once, which found nothing while React was still folding.
    const railToggle = await until(
      () => [...document.querySelectorAll('button[aria-label]')].find(
        (node) => /task status/i.test(node.getAttribute('aria-label') ?? '') &&
          node.getBoundingClientRect().width > 0
      ),
      'The task rail toggle never appeared'
    )
    railToggle.click()
  }
  await until(() => railSection('Environment info'), 'The task rail did not open from its toggle')
  for (const title of ['Environment info', 'Background tasks', 'Subagents', 'Progress', 'Deliverables']) {
    await until(() => railSection(title), `The task rail is missing the ${title} section`)
  }
  // A folder outside Git has nothing to review or commit: the environment
  // section keeps its "No Git repository" subtitle and drops the Git rows.
  const gitBefore = store.getState().git
  const noRepoGit = {
    isRepo: false, detached: false, ahead: 0, behind: 0, files: [], staged: 0, unstaged: 0, clean: true
  }
  store.setState({ git: noRepoGit })
  await until(
    () => document.querySelector('.task-panel__section-subtitle')?.textContent === 'No Git repository',
    'The task rail did not read the non-repo status'
  )
  check(!document.querySelector('.task-panel__rows'), 'A non-repo folder still shows the Git rows')
  await ensureTaskRailOpen()
  // The two right-hand title-bar controls are one cluster: the task-status door
  // wears the corner toggle's 30px box and stands on the toggle's line. The
  // filled chip used to sit 2px lower than the toggle it is read beside.
  const taskDoor = taskRailToggles()[0]
  const cornerToggleBtn = document.querySelector('.shell__panel-toggle__btn')
  if (taskDoor && cornerToggleBtn) {
    const doorBox = taskDoor.getBoundingClientRect()
    const toggleBox = cornerToggleBtn.getBoundingClientRect()
    check(
      Math.abs(doorBox.height - toggleBox.height) <= 0.5,
      `The task-status door is ${doorBox.height}px tall beside a ${toggleBox.height}px corner toggle`
    )
    check(
      Math.abs(doorBox.top + doorBox.height / 2 - (toggleBox.top + toggleBox.height / 2)) <= 1,
      'The task-status door does not stand on the corner toggle’s line'
    )
  }
  const environmentSection = railSection('Environment info')
  const environmentToggle = environmentSection?.querySelector('.task-panel__section-toggle')
  environmentToggle?.click()
  await until(
    () => railSection('Environment info')?.querySelector('.task-panel__section-toggle')?.getAttribute('aria-expanded') === 'false',
    'The environment section did not fold shut',
    5000
  )
  // The body collapses with a 180 ms grid-template-rows transition. Assert the
  // end state and let the frame land, instead of assuming 250 ms is always
  // enough on a loaded machine (that assumption flaked once).
  await until(() => {
    const section = railSection('Environment info')
    // The rail folds itself on a narrow stage, and a folded rail unmounts its
    // panel (on a CI runner's small desktop this is where the run lands): no
    // section means nothing is occupying space for the subtitle to push.
    if (!section) return true
    const head = section.querySelector('.task-panel__section-head')?.getBoundingClientRect().height
    return Boolean(head !== undefined && section.getBoundingClientRect().height <= head + 1)
  }, 'The non-repo subtitle still occupies space after folding the environment section', 5000)
  railSection('Environment info')?.querySelector('.task-panel__section-toggle')?.click()
  await pause(250)
  const workspacePath = store.getState().workspace?.path
  check(typeof workspacePath === 'string' && workspacePath.length > 0, 'The active workspace path is missing')
  // Scoped to the environment section: a conversation that ran subagents carries
  // their rows in the rail too, and counting the whole rail made this check
  // depend on what the transcript happened to hold.
  const environmentRows = () => [...(railSection('Environment info')?.querySelectorAll('.task-panel__row') ?? [])]
  // The rail folds itself when a docked panel leaves the stage narrow, and a
  // folded rail unmounts its panel after a moment — so its sections are read
  // after opening it through its own toggle.
  await ensureTaskRailOpen()
  const prKey = `${workspacePath}\u0000main`
  // The watcher's window-focus path forces a probe regardless of the reading's
  // age; silence its action for this block so a host focus event cannot answer
  // with the machine's own `gh` and replace the reading painted below.
  const originalRefreshPullRequest = store.getState().refreshPullRequest
  store.setState({ refreshPullRequest: async () => {} })
  store.setState({
    git: { ...noRepoGit, isRepo: true, root: workspacePath, branch: 'main', head: 'abcdef123456' },
    // A fresh "no pull request" reading under this branch's key answers the
    // watcher's effect without a real `gh` probe, so this check does not depend
    // on the host's GitHub CLI, account or network. The readings below are
    // painted by the check itself.
    pullRequest: { status: 'none', readAt: Date.now() },
    pullRequestReadAt: Date.now(),
    pullRequestKey: prKey
  })
  let gitRowsOk = false
  for (let attempt = 0; attempt < 120 && !gitRowsOk; attempt += 1) {
    await pause(30)
    gitRowsOk = environmentRows().length === 3
  }
  check(
    gitRowsOk,
    `The Git rows did not return for a repository: rows ${JSON.stringify(environmentRows().map((row) => row.querySelector('.task-panel__row-label')?.textContent))} / sections ${JSON.stringify([...document.querySelectorAll('.task-panel__section-title')].map((node) => node.textContent))} / rail ${document.querySelector('.task-rail')?.getAttribute('class') ?? 'none'} / panels ${document.querySelectorAll('.task-panel').length} / body ${document.body.className}`
  )
  check(
    environmentRows().map((row) => row.querySelector('.task-panel__row-label')?.textContent).join('|') ===
      'Changes|Commit or Push|Change graph',
    'The repository environment rows changed'
  )
  // The branch lives in the Environment list during a conversation (the
  // composer's project/branch row exists only while the chat is empty), so the
  // pull request is a row of that list. Paint the branch and the reading in one
  // commit: a late `refreshGit` from the rail's mount must not replace the fake
  // branch, and the fresh reading keeps the watcher's real `gh` probe away.
  const prReading = (state, extra = {}) => ({
    status: 'found',
    readAt: Date.now(),
    pullRequest: {
      number: 42,
      title: 'Show the pull request a branch belongs to',
      state,
      isDraft: false,
      url: 'https://github.com/example/repo/pull/42',
      headBranch: 'main',
      ...extra
    }
  })
  const prGit = { ...noRepoGit, isRepo: true, root: workspacePath, branch: 'main', head: 'abcdef123456' }
  const prRow = () => railSection('Environment info')?.querySelector('.task-panel__pr')
  const paintPullRequest = (reading, key = prKey) => store.setState({
    git: prGit,
    gitReadAt: Date.now(),
    pullRequest: reading,
    pullRequestReadAt: Date.now(),
    pullRequestKey: key
  })

  // A probe the watcher sent before this block silenced it may still be in
  // flight, and its answer lands in the store after a painted reading — the
  // row then follows that answer instead of the one this check wrote. Paint
  // the reading until the row shows it: the store's contract is that the
  // newest answer is what the row wears, and a re-painted reading is newest.
  const paintUntil = async (reading, state, message) => {
    const deadline = performance.now() + 15000
    while (performance.now() < deadline) {
      paintPullRequest(reading)
      if (prRow()?.getAttribute('data-state') === state) return
      await pause(100)
    }
    throw new Error(message)
  }
  const paintUntilNoRow = async (reading, message, key = prKey) => {
    const deadline = performance.now() + 15000
    while (performance.now() < deadline) {
      paintPullRequest(reading, key)
      if (!prRow()) return
      await pause(100)
    }
    throw new Error(message)
  }

  await paintUntil(prReading('open'), 'open', 'The pull-request row did not appear in the environment list')
  const openRow = prRow()
  check(openRow?.getAttribute('data-state') === 'open', 'The pull-request row does not wear its open state')
  check(openRow?.querySelector('.task-panel__row-label')?.textContent === 'Pull request', 'The pull-request row has no label')
  check(openRow?.querySelector('.task-panel__pr-number')?.textContent === '#42', 'The pull-request row does not name its number')
  // The state is the glyph's: the row paints the octicon in the state's own
  // ink, and the word lives only in the row's accessible name — never as a
  // second word beside the number.
  check(openRow?.querySelector('svg.task-panel__row-icon') !== null, 'The pull-request row does not draw its state glyph')
  check(openRow?.querySelector('.task-panel__pr-state') === null, 'The pull-request row still prints a state word')
  check(environmentRows().length === 4, 'The pull-request row did not join the environment rows')

  // `paintUntil` only returns once the row wears the new `data-state`, so each
  // reading is checked by the glyph it repaints and by the word staying gone.
  await paintUntil(prReading('merged'), 'merged', 'The pull-request row did not follow the reading to merged')
  check(prRow()?.querySelector('svg.task-panel__row-icon') !== null, 'The merged pull request lost its state glyph')
  check(prRow()?.querySelector('.task-panel__pr-state') === null, 'The merged pull request printed a state word')

  await paintUntil(prReading('closed'), 'closed', 'The pull-request row did not follow the reading to closed')
  check(prRow()?.querySelector('.task-panel__pr-state') === null, 'The closed pull request printed a state word')

  // A draft is open on GitHub; it reads as a draft until it is closed.
  await paintUntil(
    prReading('open', { isDraft: true }),
    'draft',
    'The pull-request row did not read an open draft as a draft'
  )
  check(prRow()?.getAttribute('data-state') === 'draft', 'The draft pull request does not wear its state')
  check(prRow()?.querySelector('.task-panel__pr-state') === null, 'The draft pull request printed a state word')

  // Nothing honest to print: no pull request, an unavailable probe, and a
  // reading that belongs to another branch all paint no row.
  await paintUntilNoRow({ status: 'none', readAt: Date.now() }, 'A branch without a pull request grew a row')
  await paintUntilNoRow(
    { status: 'unavailable', reason: 'gh-missing', readAt: Date.now() },
    'An unavailable reading grew a row'
  )
  await paintUntilNoRow(
    prReading('open'),
    'Another branch’s pull request was painted',
    'another-branch\u0000main'
  )

  // Clearing the reading hides the row, and the watcher's action is handed
  // back with a fresh `none` reading under the restored branch's key: the
  // restore itself re-runs the watcher's effect, and that call must be
  // answered by a reading rather than by a real `gh` probe of the fixture.
  store.setState({
    git: gitBefore,
    pullRequest: { status: 'none', readAt: Date.now() },
    pullRequestReadAt: Date.now(),
    pullRequestKey: `${workspacePath}\u0000${gitBefore?.branch ?? ''}`,
    refreshPullRequest: originalRefreshPullRequest
  })
  await until(() => !prRow(), 'The pull-request row stayed after its reading was gone')
  // The background list is the rail's original glance: this conversation's
  // agent shell work only.
  const commandRows = [
    ...railSection('Background tasks').querySelectorAll('.task-panel__list--commands .task-panel__task')
  ]
  check(
    commandRows.length === 1 &&
      commandRows[0].querySelector('.task-panel__task-label')?.textContent === 'npm run build',
    'The background section did not show just the running command'
  )
  const taskRows = [...railSection('Subagents').querySelectorAll('.task-panel__task')]
  check(
    taskRows.map((row) => row.querySelector('.task-panel__task-label')?.textContent).join('|') ===
      'Run the gate|Inspect startup|Review screenshots',
    'The subagent list has tool commands or is missing task titles'
  )
  check(
    taskRows.map((row) => row.dataset.status).join('|') === 'running|completed|failed',
    'The subagent list lost the task outcomes'
  )
  // A task row reads left to right: the shell's glyph in its 20px tile, the
  // command, the traffic signal, then the clock — the same tile the rows below
  // already wear.
  check(
    commandRows.every((row) => {
      const tile = row.querySelector('.task-panel__tile--command')
      const label = row.querySelector('.task-panel__task-label')
      const signal = row.querySelector('.status-signal')
      const time = row.querySelector('.task-panel__task-time')
      if (!tile || !label || !signal || !time) return false
      const tileBox = tile.getBoundingClientRect()
      const signalBox = signal.getBoundingClientRect()
      return (
        Math.round(tileBox.width) === 20 &&
        Math.round(signalBox.width) === 9 &&
        tileBox.right <= label.getBoundingClientRect().left &&
        label.getBoundingClientRect().right <= signalBox.left &&
        signalBox.right <= time.getBoundingClientRect().left
      )
    }),
    'A background task row did not lead with its glyph tile, its signal and its clock'
  )
  // A subagent row wears the same 20px tile a deliverable wears, at the start
  // of the row — its state is the tile's colour, not a dot at the far edge.
  check(
    taskRows.every((row) => {
      const tile = row.querySelector('.task-panel__tile--subagent')
      const label = row.querySelector('.task-panel__task-label')
      if (!tile || !label) return false
      const tileBox = tile.getBoundingClientRect()
      return Math.round(tileBox.width) === 20 && tileBox.right <= label.getBoundingClientRect().left
    }),
    'A subagent row did not lead with its 20px state tile'
  )
  const railAvatars = taskRows.map((row) => row.querySelector('img.subagent-avatar'))
  await until(() => railAvatars.every((avatar) => avatar?.complete && avatar.naturalWidth > 0), 'The task rail avatars did not load')
  check(new Set(railAvatars.map((avatar) => avatar.src)).size === taskRows.length, 'The task rail repeated an avatar within a batch')
  check(document.querySelectorAll('.task-panel__check').length === 3, 'The plan checklist is missing a step')
  check(document.querySelectorAll('.task-panel__check[data-done]').length === 2, 'A finished step is not marked as done')
  check(document.querySelectorAll('.task-panel__folder').length === 0, 'The deliverables still draw folder rows')
  check(document.querySelectorAll('.task-panel__file').length === 6, 'The deliverables files are missing')
  // The deliverables are a list of files, not a directory tree: no folder rows,
  // no indent, no path on the row. Every row is one tile slot plus one name, so
  // every name starts on the same column and every row is the same height.
  const left = (node) => Math.round(node.getBoundingClientRect().left)
  const fileRows = [...document.querySelectorAll('.task-panel__file')]
  const rowNamed = (name) =>
    fileRows.find((row) => row.querySelector('.task-panel__file-name')?.textContent === name)
  check(fileRows.length === 6, 'A deliverables row is missing')
  const column = left(fileRows[0].querySelector('.task-panel__file-name'))
  for (const row of fileRows) {
    check(
      left(row.querySelector('.task-panel__file-name')) === column,
      `${row.querySelector('.task-panel__file-name').textContent} is not on the deliverables column`
    )
    check(row.querySelector('.task-panel__tile').getBoundingClientRect().width === 20, 'A deliverable lost its tile slot')
    check(Math.round(row.getBoundingClientRect().height) === 28, 'Deliverables rows are not the same height')
  }
  // The path is not shown — except where two files share a name and the row has
  // to say which one it is.
  const dirHint = (name) => rowNamed(name)?.querySelector('.task-panel__file-dir')?.textContent ?? ''
  const serverStore = fileRows.filter((row) => row.querySelector('.task-panel__file-name')?.textContent === 'store.js')
  check(serverStore.length === 2, 'The two files that share a name are not both listed')
  check(
    serverStore.map((row) => row.querySelector('.task-panel__file-dir')?.textContent).join('|') === 'server/|web/',
    'Files sharing a name do not say which folder each one is in'
  )
  check(dirHint('status.md') === '', 'A deliverable shows its path')
  check(dirHint('note.md') === '', 'A file at the project root claims a folder')
  const statusTitle = rowNamed('status.md')?.getAttribute('title')
  check(statusTitle === 'docs/status.md',
    `The row lost the path its tooltip carries (saw ${JSON.stringify(statusTitle)}, rows ${JSON.stringify(fileRows.map((row) => row.querySelector('.task-panel__file-name')?.textContent))})`)
  // What a turn changed is its closing statement: the summary waits for the run
  // to settle, while the tool rows above already show every edit as it happens.
  store.setState((state) => ({ run: { ...state.run, phase: 'tool_running', settled: false } }))
  await pause(150)
  check(!document.querySelector('.file-changes'), 'The file-change summary appeared while the run was still going')
  store.setState((state) => ({ run: { ...state.run, phase: 'idle', settled: true } }))
  await until(() => document.querySelector('.file-changes'), 'The file-change summary did not appear once the run settled')
  // State attributes land on a commit, not on a fixed delay: poll them so a
  // busy frame cannot fail a fold that did happen.
  const progressState = () => [...document.querySelectorAll('.task-panel__section')]
    .find((node) => node.querySelector('.task-panel__section-title')?.textContent === 'Progress')
    ?.querySelector('.task-panel__section-body')?.getAttribute('data-open') ?? null
  const progressToggle = () => [...document.querySelectorAll('.task-panel__section')]
    .find((node) => node.querySelector('.task-panel__section-title')?.textContent === 'Progress')
    ?.querySelector('.task-panel__section-toggle')
  progressToggle().click()
  await until(() => progressState() === null, 'The section did not fold shut', 5000)
  progressToggle().click()
  await until(() => progressState() !== null, 'The section did not fold open again', 5000)
  passed.push('the task rail separates background commands and subagents beside environment, plan and deliverables')

  // The workspace panel follows MCode's page strip: fixed-width tabs, an add
  // menu, a start page when nothing is open, a maximized state, and the file
  // tree beside the preview on the Files page.
  const panelToggle = () => [...document.querySelectorAll('button')].find((node) =>
    node.getAttribute('aria-label') === 'Show tools panel' || node.getAttribute('aria-label') === 'Hide tools panel')
  if (!visibleToolPanel()) panelToggle()?.click()
  await until(visibleToolPanel, 'Workspace panel did not open')
  while (true) {
    const pageTab = [...document.querySelectorAll('.tool-panel__tab-shell')].find(
      (tab) => !tab.querySelector('.tool-panel__tab-label')?.textContent?.includes('New tab')
    )
    if (!pageTab) break
    const closeButton = pageTab.querySelector('.tool-panel__tab-close')
    // Close from the keyboard, the way a Tab stop on that button does: the
    // button that is removed is the one holding the focus.
    closeButton.focus()
    closeButton.click()
    await pause(30)
  }
  // Closing the last page folds the panel away. It stays mounted (its tabs and
  // pages survive a later open) but must not keep covering the conversation.
  const panelIsFolded = () => !visibleToolPanel()
  if (panelIsFolded() || document.querySelector('.tool-panel--closing')) {
    await until(panelIsFolded, 'The last page did not close the panel')
    panelToggle()?.click()
  }
  await until(() => document.querySelector('.tool-start'), 'The panel start page did not render')
  const startTools = [...document.querySelectorAll('.tool-start .tool-menu__card')]
    .map((node) => node.dataset.tool)
  check(
    ['side-chat', 'context', 'files', 'browser', 'terminal', 'changes', 'review', 'swarm', 'canvas']
      .every((tool) => startTools.includes(tool)),
    'The start page does not list every page'
  )
  // The Subagents page retired: a child opens in the conversation area now, so
  // the start page must not offer a page that no longer exists.
  check(!startTools.includes('subagents'), 'The removed Subagents page is still on the start page')
  check(!startTools.includes('images'), 'The removed Images page is still on the start page')
  const filesCard = [...document.querySelectorAll('.tool-start .tool-menu__card')].find((node) => node.textContent?.includes('Files'))
  check(filesCard, 'The start page has no Files entry')
  check(
    Boolean(document.querySelector('.tool-start .tool-menu__card[data-tool="review"]')),
    'The start page has no Review entry, so the review page has no door'
  )
  check(
    Boolean(document.querySelector('.tool-start .tool-menu__card[data-tool="canvas"]')),
    'The start page has no Canvas entry'
  )
  filesCard.click()
  await until(() => document.querySelector('.file-workspace'), 'Files page did not render')
  const firstTab = document.querySelector('.tool-panel__tab-shell')
  // A tab sits at its 160px cap, and a subpixel layout can land a hair over
  // it (160.000 06 on the CI runner): the check is the size, not the float.
  const tabWidth = Math.round(firstTab?.getBoundingClientRect().width ?? 0)
  check(tabWidth >= 120 && tabWidth <= 160, `A page tab is not MCode-sized: ${tabWidth}`)
  check(firstTab?.getBoundingClientRect().height === 30, 'A page tab is not 30px high')
  check(document.querySelector('.tool-panel__tabs')?.getBoundingClientRect().height === 46, 'The panel header is not 46px high')
  // The corner controls share a box and a centre line. The shell toggle uses
  // the same medium radius as the sidebar toggle.
  const corner = ['.tool-panel__new-tab', '.tool-panel__action', '.shell__panel-toggle button']
    .map((selector) => document.querySelector(selector))
  check(corner.every(Boolean), 'A corner control is missing')
  const cornerBoxes = corner.map((node) => {
    const box = node.getBoundingClientRect()
    return {
      size: `${Math.round(box.width)}x${Math.round(box.height)}`,
      centre: Math.round((box.y + box.height / 2) * 10) / 10,
      radius: getComputedStyle(node).borderRadius
    }
  })
  check(
    new Set(cornerBoxes.map((box) => box.size)).size === 1,
    `The corner controls are not one size: ${JSON.stringify(cornerBoxes)}`
  )
  const radii = getComputedStyle(document.documentElement)
  const smallRadius = radii.getPropertyValue('--r-sm').trim()
  const mediumRadius = radii.getPropertyValue('--r-md').trim()
  check(
    cornerBoxes[0].radius === smallRadius && cornerBoxes[1].radius === smallRadius && cornerBoxes[2].radius === mediumRadius,
    `The corner controls use the wrong radii: ${JSON.stringify(cornerBoxes)}`
  )
  const cornerLines = cornerBoxes.map((box) => box.centre)
  const panelLines = cornerLines.slice(0, 2)
  // The fixed shell toggle band matches the panel's 46px header.
  check(
    Math.max(...panelLines) - Math.min(...panelLines) <= 0.5,
    `The panel corner controls are not on one line: ${JSON.stringify(cornerLines)}`
  )
  check(
    Math.abs(cornerLines[2] - panelLines[0]) <= 0.6,
    `The shell toggle is not on the panel header's centre line: ${JSON.stringify(cornerLines)}`
  )
  check(![...document.querySelectorAll('.tool-panel__tab')].some((node) => node.textContent?.trim() === 'Tools'), 'The old permanent Tools tab is still there')
  const workspaceFile = await until(() => [...document.querySelectorAll('.tree__item')].find((node) => node.textContent?.includes('note.txt')), 'Workspace file did not appear in the tree')
  workspaceFile.click()
  await until(() => document.querySelector('.file-workspace .viewer'), 'The file preview did not open beside the tree')
  check(document.querySelector('.file-workspace__tree'), 'Opening a file removed the file tree')
  // The session rail hangs at the conversation's left edge, above the thread at
  // the popover layer so its tooltip can cross into it. The maximized panel owns
  // the whole work area, so the rail must be covered by it instead of printing
  // its ticks over the panel's edge.
  // The rail's turns are seeded on a fresh draft: switching away first drains
  // any pending paint from the fixture conversation, so nothing can replace the
  // seeded items while the rail checks run.
  await store.getState().newChat()
  const seededRailItems = Array.from({ length: 3 }, (_, index) => [
    {
      id: `ui-rail-user-${index}`,
      kind: 'user',
      text: `Seeded turn ${index + 1}`,
      images: [],
      timestamp: 10 + index * 2,
      order: 10 + index * 2
    },
    {
      id: `ui-rail-assistant-${index}`,
      kind: 'assistant',
      blocks: [{ type: 'text', text: `Seeded answer ${index + 1}` }],
      streaming: false,
      timestamp: 11 + index * 2,
      order: 11 + index * 2
    }
  ]).flat()
  // A late paint from the fixture can replace `items`; seed until the rail is
  // on screen rather than assert against a frame that has already been rebuilt.
  await until(() => {
    if (document.querySelector('.session-rail')) return true
    store.setState({ items: seededRailItems })
    return false
  }, 'The session rail did not render for the maximize check')
  check(
    getComputedStyle(document.querySelector('.session-rail')).visibility === 'visible',
    'The session rail is hidden before the panel is maximized'
  )
  document.querySelector('.tool-panel__action').click()
  await until(() => document.querySelector('.tool-panel--maximized'), 'The panel did not maximize')
  await pause(50)
  // The maximized panel covers the conversation, so nothing behind it may keep
  // the keyboard or a click.
  check(document.querySelector('.main__body')?.inert, 'The maximized panel left the conversation interactive behind it')
  const hiddenRailMarker = document.querySelector('[data-rail-marker]')
  hiddenRailMarker.focus()
  check(
    document.activeElement !== hiddenRailMarker,
    'The maximized panel left a covered control focusable'
  )
  const railTickBox = document.querySelector('.session-rail__tick').getBoundingClientRect()
  check(
    !document.elementFromPoint(
      railTickBox.x + railTickBox.width / 2,
      railTickBox.y + railTickBox.height / 2
    )?.closest('.session-rail'),
    'The maximized panel leaves the session rail painted over its edge'
  )
  // Maximizing must not outrank the controls that undo it. The fixed panel once
  // sat above the shell's corner toggle and above its own menus, so every way
  // out of the state was covered by the state.
  const cornerToggle = document.querySelector('.shell__panel-toggle button')
  const cornerBox = cornerToggle.getBoundingClientRect()
  check(
    Boolean(document.elementFromPoint(
      cornerBox.x + cornerBox.width / 2, cornerBox.y + cornerBox.height / 2
    )?.closest('.shell__panel-toggle')),
    'The maximized panel covers the shell toggle, leaving no way out'
  )
  // The panel's own menus ride above it too: the tab context menu is portalled
  // with the popover level, and a maximized panel used to swallow it.
  const tabForMenu = document.querySelector('.tool-panel__tab-shell')
  const menuBox = tabForMenu.getBoundingClientRect()
  tabForMenu.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, clientX: menuBox.x + menuBox.width / 2, clientY: menuBox.y + menuBox.height / 2
  }))
  const menuItem = await until(
    () => document.querySelector('.tool-tab-menu__item'),
    'The tab menu did not open while the panel was maximized'
  )
  const itemBox = menuItem.getBoundingClientRect()
  check(
    Boolean(document.elementFromPoint(itemBox.x + itemBox.width / 2, itemBox.y + itemBox.height / 2)?.closest('.tool-tab-menu')),
    'The maximized panel covers the tab menu'
  )
  const pressEscape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  pressEscape()
  await until(() => !document.querySelector('.tool-tab-menu'), 'Escape did not close the tab menu')
  check(document.querySelector('.tool-panel--maximized'), 'Escape left the menu and the maximized state at once')
  pressEscape()
  await until(() => !document.querySelector('.tool-panel--maximized'), 'Escape did not restore the maximized panel')
  document.querySelector('.tool-panel__action').click()
  await until(() => document.querySelector('.tool-panel--maximized'), 'The panel did not maximize again')
  document.querySelector('.tool-panel__action').click()
  await until(() => !document.querySelector('.tool-panel--maximized'), 'The panel did not restore')
  // The restore is a width transition: the class drops when the panel starts
  // moving back and the covered column is released when the width lands. The
  // invariant is that it *is* released, not that it happens in the same frame.
  await until(
    () => !document.querySelector('.main__body')?.inert,
    'Restoring the panel left the conversation inert'
  )
  await until(() => {
    if (document.querySelector('.session-rail')) return true
    store.setState({ items: seededRailItems })
    return false
  }, 'The session rail did not return after restoring the panel')
  check(
    getComputedStyle(document.querySelector('.session-rail')).visibility === 'visible',
    'The session rail stayed hidden after restoring the panel'
  )
  // The rail is one keyboard column: Up/Down walk its turn ticks.
  const railMarkers = [...document.querySelectorAll('[data-rail-marker]')]
  check(railMarkers.length >= 2, 'The session rail exposed fewer than two turn ticks')
  const railTabStops = railMarkers.filter((marker) => marker.tabIndex >= 0)
  check(
    railTabStops.length === 1,
    `The session rail exposed ${railTabStops.length} Tab stops instead of one`
  )
  railMarkers[0].focus()
  railMarkers[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(() => document.activeElement === railMarkers[1], 'ArrowDown did not move to the next rail tick')
  check(
    railMarkers[1].tabIndex === 0 && railMarkers[0].tabIndex === -1,
    'The rail Tab stop did not follow the arrow keys'
  )
  railMarkers[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(() => document.activeElement === railMarkers[0], 'ArrowUp did not move back to the previous rail tick')
  passed.push('the session rail walks with the arrow keys')
  passed.push('the maximized panel keeps its own escape routes on top of it')
  passed.push('the workspace panel uses MCode page tabs, start page, maximize and the file split view')

  // The retired Images page left Canvas as the one picture surface. Opening a
  // picture through the inspector request (the artifact/deliverable door) lands
  // in Canvas with that picture imported.
  await openToolPage('canvas', 'Canvas')
  await until(() => document.querySelector('.image-canvas'), 'The Canvas page did not open')
  window.dispatchEvent(new CustomEvent('pi:open-inspector', {
    detail: { tab: 'canvas', image: `${workspace}/shot.png` }
  }))
  const canvasItems = () => document.querySelectorAll('.image-canvas [data-picture]').length
  await until(() => canvasItems() === 1, 'Opening a picture did not import it into the Canvas')
  const imageThumbs = await until(() => {
    const thumbs = [...document.querySelectorAll('.image-canvas .image-viewer__thumb')]
    return thumbs.length >= 2 ? thumbs : null
  }, 'The Canvas picture strip listed fewer than two pictures')
  check(
    imageThumbs.filter((thumb) => thumb.tabIndex === 0).length === 1,
    'The Canvas picture strip has more than one Tab stop'
  )
  const imageStrip = document.querySelector('.image-canvas .image-viewer__strip')
  check(
    imageStrip?.getAttribute('role') === 'group' &&
      (imageStrip.getAttribute('aria-label') ?? '').includes('Add to canvas'),
    'The Canvas picture strip is not a named Add-to-canvas group'
  )
  const brokenThumb = imageThumbs.find((thumb) => thumb.title?.includes('broken.png'))
  check(Boolean(brokenThumb), 'The Canvas picture strip did not list the broken fixture')
  // The strip is one keyboard column: arrows move focus and the roving Tab stop.
  const activeThumbIndex = imageThumbs.findIndex((thumb) => thumb.tabIndex === 0)
  const nextIndex = activeThumbIndex + 1 < imageThumbs.length ? activeThumbIndex + 1 : activeThumbIndex - 1
  const activeThumb = imageThumbs[activeThumbIndex]
  const nextThumb = imageThumbs[nextIndex]
  const forward = nextIndex > activeThumbIndex ? 'ArrowRight' : 'ArrowLeft'
  activeThumb.focus()
  activeThumb.dispatchEvent(new KeyboardEvent('keydown', { key: forward, bubbles: true }))
  await until(() => document.activeElement === nextThumb, 'The arrows did not move to the next picture')
  passed.push('the canvas picture strip walks with the arrow keys')
  const secondPicture = await until(
    () => [...document.querySelectorAll('.image-canvas .image-viewer__thumb')]
      .find((thumb) => thumb.title?.endsWith('shot-two.png')),
    'The canvas did not list project pictures'
  )
  secondPicture.click()
  await until(() => canvasItems() === 2, 'A second picture replaced the first')
  document.querySelector('.image-canvas button[aria-label="Undo"]').click()
  await until(() => canvasItems() === 1, 'Undo did not remove the last picture')
  document.querySelector('.image-canvas button[aria-label="Redo"]').click()
  await until(() => canvasItems() === 2, 'Redo did not restore the picture')
  const canvasStage = document.querySelector('.image-canvas__stage')
  const addCanvasNote = async (tool, text) => {
    document.querySelector(`.image-canvas button[aria-label="${tool}"]`).click()
    const rect = canvasStage.getBoundingClientRect()
    await pause(50)
    canvasStage.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, clientX: rect.x + 42, clientY: rect.y + 52
    }))
    const editor = await until(() => document.querySelector('.canvas-note textarea'), 'No editor for ' + tool)
    setInputValue(editor, text)
    const save = await until(() => document.querySelector('.canvas-note .btn--primary:enabled'), 'Cannot save ' + tool)
    save.click()
    await until(() => !document.querySelector('.canvas-note'), 'The editor did not close')
  }
  await addCanvasNote('Add text', 'A + B = 0')
  check(document.querySelector('.image-canvas__text')?.textContent === 'A + B = 0', 'The canvas lost text')
  await addCanvasNote('Add comment', 'Review here')
  document.querySelector('.image-canvas__comment').click()
  await until(() => document.querySelector('.canvas-note p')?.textContent === 'Review here', 'The pin lost its comment')
  document.querySelector('.canvas-note button[aria-label="Close"]').click()
  const canvasTransfer = new DataTransfer()
  canvasTransfer.setData('application/x-pi-file', workspace + '/note.txt')
  canvasStage.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: canvasTransfer }))
  await until(() => document.querySelector('.image-canvas__file strong')?.textContent === 'note.txt', 'No file card after drop')
  canvasStage.focus()
  canvasStage.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }))
  await until(() => document.querySelectorAll('.image-canvas [data-item][data-selected="true"]').length === 5,
    'Select all missed a canvas object')
  document.querySelector('.image-canvas button[aria-label="Send to AI"]').click()
  const canvasReview = await until(() => document.querySelector('.canvas-send'), 'Missing canvas selection preview')
  check(canvasReview.querySelectorAll('input:checked').length === 5, 'The send preview lost a selected object')
  check(canvasReview.textContent.includes('Review here') && canvasReview.textContent.includes('A + B = 0') &&
    canvasReview.textContent.includes('note.txt'), 'The send preview lost comments, text or files')
  canvasReview.querySelector('input:checked').click()
  await until(() => canvasReview.querySelectorAll('input:checked').length === 4, 'Cannot exclude a canvas object')
  canvasReview.querySelector('button[aria-label="Close"]').click()
  await until(() => !document.querySelector('.canvas-send'), 'The selection preview did not close')
  document.querySelector('.tool-panel__tab[data-active] + .tool-panel__tab-close')?.click()
  await until(() => !document.querySelector('.image-canvas'), 'Closing the Canvas did not close it')
  passed.push('the canvas adds pictures, text, comments and files and supports undo and redo')

  // Return to the conversation the way the app itself does when a prompt is
  // sent or another chat is opened.
  document.querySelector('.tool-panel__tab[data-active] + .tool-panel__tab-close')?.click()
  if (store.getState().deskPage) store.setState({ deskPage: null })
  await until(() => !visibleToolPanel(), 'Closing the panel pages did not return to the conversation')

  // The jump controls float centred on the composer's own axis, directly above
  // the box. They are placed by `.scroll-jumps`, and a stray `}` in the
  // stylesheet once swallowed that whole rule and left the container
  // `position: static`, parked at the top of the thread. Probe the rule with a
  // throwaway element so the check does not depend on where the reader is.
  const frame = await until(() => document.querySelector('.thread-frame'), 'No conversation thread to measure')
  const composer = await until(() => document.querySelector('.composer'), 'No composer to align the jump controls with')
  const probe = document.createElement('div')
  probe.className = 'scroll-jumps'
  frame.appendChild(probe)
  try {
    const style = getComputedStyle(probe)
    const box = probe.getBoundingClientRect()
    const area = frame.getBoundingClientRect()
    const input = composer.getBoundingClientRect()
    check(style.position === 'absolute', `The jump controls are not positioned: ${style.position}`)
    const centre = (box.left + box.right) / 2
    const inputCentre = (input.left + input.right) / 2
    check(Math.abs(centre - inputCentre) <= 1, `The jump controls are not centred on the composer: ${centre} vs ${inputCentre}`)
    check(box.bottom <= area.bottom && input.top >= box.bottom, `The jump controls are not above the composer: bottom ${box.bottom}, composer top ${input.top}`)
    check(style.pointerEvents === 'none', 'The jump band must not swallow clicks across the column')
  } finally {
    probe.remove()
  }
  passed.push('the scroll-to-top and scroll-to-bottom controls float centred above the composer')
  // A conversation's mark hangs in the row's indent, out of the flow: a row that
  // is running must not slide its title right of a row that has nothing to say,
  // and every title starts on the project's own text column.
  await until(() => document.querySelector('.session-item'), 'The sidebar has no conversation rows to measure')
  const sessionRows = [...document.querySelectorAll('.session-item')]
  const titleColumn = (row) => Math.round(row.querySelector('.session-item__title')?.getBoundingClientRect().x ?? -1)
  const idleColumns = new Set(sessionRows.map(titleColumn))
  check(idleColumns.size === 1, `Conversation titles do not share a column: ${[...idleColumns].join(', ')}`)
  const runningMark = document.createElement('span')
  runningMark.className = 'session-item__status'
  const unreadMark = document.createElement('span')
  unreadMark.className = 'session-item__dot'
  const alertMark = document.createElement('span')
  alertMark.className = 'session-item__alert'
  sessionRows[0].querySelector('.session-item__main').appendChild(runningMark)
  sessionRows[0].querySelector('.session-item__main').appendChild(alertMark)
  sessionRows[1]?.querySelector('.session-item__main')?.appendChild(unreadMark)
  try {
    const markedColumns = new Set(sessionRows.map(titleColumn))
    check(
      markedColumns.size === 1 && markedColumns.values().next().value === idleColumns.values().next().value,
      `A mark moved a conversation title: ${[...markedColumns].join(', ')}`
    )
    const icon = document.querySelector('.project__icon').getBoundingClientRect()
    const markBox = runningMark.getBoundingClientRect()
    const dotBox = unreadMark.getBoundingClientRect()
    const alertBox = alertMark.getBoundingClientRect()
    check(
      Math.abs(markBox.x + markBox.width / 2 - (icon.x + icon.width / 2)) <= 1,
      'The running mark is not centred in the project icon column'
    )
    check(
      Math.round(markBox.x) === Math.round(dotBox.x) && Math.round(markBox.width) === Math.round(dotBox.width),
      'The spinner and the dot do not share one slot'
    )
    check(
      Math.round(markBox.x) === Math.round(alertBox.x) && Math.round(markBox.width) === Math.round(alertBox.width),
      'The failure glyph does not share the mark slot'
    )
  } finally {
    runningMark.remove()
    unreadMark.remove()
    alertMark.remove()
  }
  passed.push('a conversation mark hangs in the indent without moving the title')

  setRailItems([], 'draft:other-task-rail')
  await until(() => !railSection('Background tasks') && !railSection('Subagents'),
    'Switching conversations kept the previous conversation tasks')
  setRailItems(railItems)
  // The rail folds itself whenever the docked panel leaves the stage narrow,
  // and a folded rail unmounts its panel after a moment — so a press on its
  // toggle is what brings the sections back when the reader returns.
  await ensureTaskRailOpen()
  let railSections = []
  let railRestored = false
  for (let attempt = 0; attempt < 120 && !railRestored; attempt += 1) {
    await pause(30)
    railSections = [...document.querySelectorAll('.task-panel__section-title')].map((node) => node.textContent)
    railRestored = railSections.includes('Background tasks')
  }
  check(
    railRestored,
    `Returning to the conversation did not restore the running command: sections ${JSON.stringify(railSections)} / toggles ${JSON.stringify(taskRailToggles().map((node) => node.getAttribute('aria-label')))} / panels ${document.querySelectorAll('.task-panel').length} / rail ${document.querySelector('.task-rail')?.getAttribute('data-open') ?? 'none'} / crumb ${document.querySelector('.titlebar__crumb-current')?.textContent ?? 'none'} / items ${store.getState().items?.length}`
  )
  const subagentButton = await until(
    () => railSection('Subagents')?.querySelector('.task-panel__task[data-status="running"] button'),
    'Returning to the conversation did not restore the running subagent'
  )
  subagentButton.click()
  await until(() => document.querySelector('.titlebar__crumb-current .titlebar__title-text')?.textContent === 'Run the gate',
    'The subagent row did not open its own task')
  check(store.getState().draftId === 'draft:task-rail', 'Opening a subagent switched the parent conversation')
  const completedRailItems = railItems.map((item) => item.id === 'rail-sub' ? {
    ...item,
    status: 'ok',
    details: {
      ...item.details,
      results: item.details.results.map((result, index) => index === 0
        ? { status: 'completed', output: 'The verification gate passed.' }
        : result)
    }
  } : item)
  setRailItems(completedRailItems)
  await until(() => document.querySelector('.subagent-conversation__body')?.textContent.includes('The verification gate passed.'),
    'The open task did not receive the finished output')
  await until(() => [...railSection('Subagents').querySelectorAll('.task-panel__task[data-status="completed"]')].some(
    (row) => row.querySelector('.task-panel__task-label')?.textContent === 'Run the gate'
  ), 'The completed subagent disappeared or kept its running status')
  document.querySelector('.titlebar__crumb-parent').click()
  await until(() => !document.querySelector('.subagent-conversation'), 'The subagent detail did not return to its conversation')
  passed.push('the task rail follows the conversation and subagent rows open live details and retain their outcome')

  await openToolPage('files', 'Files')
  const fileSearch = await until(
    () => document.querySelector('.tree__search input[aria-label="Find files"]'),
    'The Files page did not render its search field'
  )
  const flatFileNames = () => [...document.querySelectorAll('.tree__item--flat .tree__name')].map((node) => node.textContent)
  setInputValue(fileSearch, 'old-only')
  await until(() => flatFileNames().includes('old-only-result.txt'), 'The first file search did not find its fixture')
  setInputValue(fileSearch, 'new-only')
  await pause(20)
  check(document.querySelector('.tree__results-head')?.textContent === 'Searching…', 'The updated file search did not show its pending state')
  check(!flatFileNames().includes('old-only-result.txt'), 'The previous file search results stayed visible under a new query')
  await until(() => flatFileNames().includes('new-only-result.txt'), 'The updated file search did not find its fixture')

  // Enter in the file search opens the top result; the arrows walk the flat
  // results and return to the field.
  fileSearch.focus()
  fileSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  const firstFileResult = await until(
    () => document.querySelector('[data-tree-result]'),
    'The file search rendered no keyboard-visible result'
  )
  await until(() => document.activeElement === firstFileResult, 'ArrowDown did not enter the file search results')
  firstFileResult.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(() => document.activeElement === fileSearch, 'ArrowUp did not return to the file search field')
  fileSearch.focus()
  fileSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(
    () => document.querySelector('.file-workspace')?.textContent?.includes('new query result'),
    'Enter in the file search did not open the top result'
  )
  passed.push('the file search opens its top result with Enter')
  // The opened file occupies the preview; the Files page's empty state is what
  // the full-text-search check below expects, so put it back through the same
  // door the app uses for "show the Changes/Files page".
  window.dispatchEvent(new CustomEvent('pi:open-inspector', { detail: { tab: 'files' } }))
  await until(
    () => document.querySelector('.file-workspace__text-search'),
    'The Files page did not return to its empty preview'
  )
  passed.push('file search clears stale matches while the next query is running')

  setInputValue(fileSearch, '')
  const nestedFolder = await until(
    () => [...document.querySelectorAll('.tree__item')].find((node) => node.querySelector('.tree__name')?.textContent === 'nested-project'),
    'The nested project folder did not appear in the parent tree'
  )
  nestedFolder.click()
  await until(
    () => [...document.querySelectorAll('.tree__item .tree__name')].some((node) => node.textContent === 'nested-only.txt'),
    'The nested folder did not load before switching projects'
  )

  // The tree proper is one keyboard column: Right opens or enters, Left closes
  // or climbs, and Down/Up walk the visible rows.
  nestedFolder.focus()
  nestedFolder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  await until(() => nestedFolder.getAttribute('aria-expanded') === 'false', 'ArrowLeft did not close the folder')
  nestedFolder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  await until(
    () => nestedFolder.getAttribute('aria-expanded') === 'true' && document.querySelector('[data-tree-row][data-depth="1"]'),
    'ArrowRight did not reopen the folder'
  )
  nestedFolder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  const firstChild = await until(
    () => document.querySelector('[data-tree-row][data-depth="1"]'),
    'ArrowDown did not enter the folder'
  )
  await until(() => document.activeElement === firstChild, 'ArrowDown did not focus the first child row')
  firstChild.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  await until(() => document.activeElement === nestedFolder, 'ArrowLeft on a child did not return to its folder')
  passed.push('the file tree walks with the arrow keys')

  await store.getState().switchProject(nestedWorkspace)
  await until(
    () => store.getState().workspace?.path === nestedWorkspace,
    'The nested project did not become the active workspace'
  )
  await until(
    () => [...document.querySelectorAll('.tree__item .tree__name')].some((node) => node.textContent === 'nested-only.txt'),
    'The file tree did not reload when a previously expanded folder became the workspace root'
  )
  passed.push('the file tree reloads a folder when it becomes the active workspace root')

  // The project tree uses the reference editor's row design: every file
  // carries a type tile, every row is the same height, and a nested level
  // keeps a single name column so the hierarchy reads as one ladder. The old
  // Files/Text segmented control is replaced by the two file indexes.
  check(
    document.querySelectorAll('.file-workspace__tree-head .segmented').length === 0,
    'The old Files/Text switcher is still present'
  )
  const treeTabs = [...document.querySelectorAll('.tree__index-row')].map((node) => node.textContent?.trim() ?? '')
  check(treeTabs.some((label) => label.includes('Changed files')), 'The changed-files index is missing')
  check(treeTabs.some((label) => label.includes('All files')), 'The all-files index is missing')
  check(treeTabs.length === 2, `The tree has ${treeTabs.length} indexes, expected 2`)
  const treeRows = [...document.querySelectorAll('.file-workspace .tree__item')]
  check(treeRows.length > 0, 'The project tree rendered no rows')
  const treeFileRow = treeRows.find((node) => node.dataset.kind === 'file')
  check(treeFileRow, 'The project tree rendered no file row')
  check(treeFileRow.querySelector('.tree__file-icon'), 'A file row lost its type icon')
  check(
    !treeFileRow.querySelector('.tree__badge'),
    'The file row still wears a text badge instead of an icon'
  )
  const treeHeights = new Set(treeRows.map((node) => Math.round(node.getBoundingClientRect().height)))
  check(treeHeights.size === 1, `The tree rows have different heights: ${[...treeHeights].join(', ')}`)
  const nameColumns = new Set(
    treeRows
      .filter((node) => node.dataset.kind === 'file')
      .map((node) => Math.round(node.querySelector('.tree__name').getBoundingClientRect().left))
  )
  check(nameColumns.size === 1, `File names sit on ${nameColumns.size} columns: ${[...nameColumns].join(', ')}`)
  for (const [name, tone] of [
    ['index.html', 'html'], ['main.py', 'python'], ['main.rs', 'rust'], ['build.mjs', 'js'], ['types.gql', 'code']
  ]) {
    const row = treeRows.find((node) => node.querySelector('.tree__name')?.textContent === name)
    const icon = row?.querySelector('.file-icon')
    check(icon?.getAttribute('data-tone') === tone, `${name} did not show its language mark`)
    check(
      Boolean(icon?.querySelector('.file-icon__glyph path, .file-icon__glyph text')),
      `${name} drew no language glyph`
    )
  }
  // The tree toggle lives in the panel header (a folder button), not in the
  // tree's own filter row: it stays in the same corner either way.
  const treeToggle = [...document.querySelectorAll('.tool-panel__action')].find(
    (node) => node.getAttribute('aria-label') === 'Hide file tree' || node.getAttribute('aria-label') === 'Show file tree'
  )
  check(treeToggle, 'The panel header lost its file-tree toggle')
  check(!document.querySelector('.tree__search-fold'), 'The old filter-row toggle is still present')
  treeToggle.click()
  await until(
    () => document.querySelector('.file-workspace')?.dataset.tree === 'closed',
    'The tree toggle did not fold the tree away',
    5000
  )
  const showTree = [...document.querySelectorAll('.tool-panel__action')].find(
    (node) => node.getAttribute('aria-label') === 'Show file tree'
  )
  check(showTree, 'The panel header lost its way to bring the tree back')
  showTree.click()
  await until(
    () => document.querySelector('.file-workspace')?.dataset.tree === 'open',
    'The tree toggle did not bring the tree back'
  )
  // Full-text search moved off the tree header into the preview pane; the
  // entry point must still exist now that the Files/Text switcher is gone.
  const textSearchButton = document.querySelector('.file-workspace__text-search')
  check(textSearchButton, 'The preview pane lost its full-text search entry')
  textSearchButton.click()
  const textSearch = await until(() => document.querySelector('.text-search'), 'Full-text search did not open in the preview pane')
  // Enter opens the top hit, and the arrows walk the hit list.
  const textSearchInput = textSearch.querySelector('input')
  setInput.call(textSearchInput, 'nested')
  textSearchInput.dispatchEvent(new Event('input', { bubbles: true }))
  const firstTextHit = await until(
    () => document.querySelector('[data-text-search-hit]'),
    'Full-text search found no fixture hit'
  )
  textSearchInput.focus()
  textSearchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(() => document.activeElement === firstTextHit, 'ArrowDown did not enter the text search hits')
  firstTextHit.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(() => document.activeElement === textSearchInput, 'ArrowUp did not return to the text search field')
  textSearchInput.focus()
  textSearchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(
    () => !document.querySelector('.text-search') &&
      document.querySelector('.file-workspace')?.textContent?.includes('nested workspace file'),
    'Enter did not open the top full-text hit'
  )
  passed.push('the full-text search opens its top hit with Enter')
  document.querySelector('.text-search .icon-btn[title]')?.click()
  await pause(120)
  const pythonRow = [...document.querySelectorAll('.tree__item')]
    .find((node) => node.querySelector('.tree__name')?.textContent === 'main.py')
  pythonRow.click()
  await until(
    () =>
      document.querySelector(
        '.viewer__crumb-path .file-icon[data-tone="python"] .file-icon__glyph path'
      ),
    'The file preview did not show the same Python icon as the tree'
  )
  passed.push('the project tree and file preview share language icons, with evenly spaced tree rows')

  // The viewer bar reads the file on the left and ends with the door out of
  // the app: the size follows the name (not the line count), and the open
  // split is the bar's last control, flush with its right edge.
  const viewerBar = await until(() => document.querySelector('.viewer__bar'), 'The file viewer bar did not render')
  const viewerMeta = viewerBar.querySelector('.viewer__meta')
  const viewerName = viewerBar.querySelector('.viewer__crumb-name')?.getBoundingClientRect()
  const metaBox = viewerMeta?.getBoundingClientRect()
  check(
    /^\d+(\.\d+)? (B|kB|MB|GB|TB)$/.test(viewerMeta?.textContent?.trim() ?? ''),
    'The file bar still prints a line count beside the size'
  )
  check(Boolean(metaBox && viewerName) && metaBox.left >= viewerName.right - 1, 'The size is not printed after the file’s name')
  const splitControl = viewerBar.querySelector('.viewer__open')
  check(splitControl, 'The file bar lost its open split control')
  check(
    splitControl?.querySelectorAll(':scope > button').length === 2,
    'The open split does not have its two segments'
  )
  const primaryLast = viewerBar.querySelector('.viewer__primary')?.lastElementChild
  check(
    Boolean(primaryLast?.closest('.popover-wrap')?.querySelector('.viewer__open')),
    'The open split is not the bar’s last action'
  )
  const barPaddingRight = parseFloat(getComputedStyle(viewerBar).paddingRight)
  check(
    Math.abs(splitControl.getBoundingClientRect().right - (viewerBar.getBoundingClientRect().right - barPaddingRight)) <= 2,
    'The open split does not sit at the bar’s right edge'
  )
  const splitStyle = getComputedStyle(splitControl)
  // The window's device scale turns a 1px CSS border into a fractional
  // computed width (0.667 at 150%), so the pill is judged by having a frame
  // and a radius, not by the number one.
  check(
    parseFloat(splitStyle.borderTopWidth) > 0 && parseFloat(splitStyle.borderTopLeftRadius) > 0,
    'The open split lost its framed pill'
  )
  // A Markdown document carries the eye: filled while it renders, and the
  // source view puts it back to the bar's ink.
  const guideRow = [...document.querySelectorAll('.tree__item')]
    .find((node) => node.querySelector('.tree__name')?.textContent === 'guide.md')
  check(guideRow, 'The markdown fixture is not in the tree')
  guideRow.click()
  const previewToggle = await until(
    () => document.querySelector('.viewer__preview-toggle'),
    'The file bar has no preview toggle for a Markdown document'
  )
  check(previewToggle.getAttribute('aria-pressed') === 'true', 'The Markdown document did not open in preview')
  const previewBg = getComputedStyle(previewToggle).backgroundColor
  check(previewBg !== 'rgba(0, 0, 0, 0)' && previewBg !== 'transparent', 'The preview toggle lost its active mark')
  // The file change replaced the viewer's subtree (a read of the new file
  // starts with "Loading…"), so the bar is a new node, not the one captured
  // for main.py.
  const guideBar = await until(
    () => document.querySelector('.viewer__bar:has(.viewer__preview-toggle)'),
    'The Markdown document did not get its own bar'
  )
  const cluster = [...guideBar.querySelectorAll('.viewer__primary > *')]
  check(
    cluster.length === 4 &&
      cluster[0].classList.contains('viewer__preview-toggle') &&
      cluster[3].classList.contains('popover-wrap'),
    'The primary cluster is not eye, refresh, copy, open'
  )
  previewToggle.click()
  await until(
    () => document.querySelector('.viewer__preview-toggle')?.getAttribute('aria-pressed') === 'false',
    'The preview toggle did not switch the document to its source'
  )
  await pause(240)
  check(
    getComputedStyle(document.querySelector('.viewer__preview-toggle')).backgroundColor === 'rgba(0, 0, 0, 0)',
    'The source view still paints the preview toggle as active'
  )
  passed.push('the file bar ends with the open split and the document carries its preview toggle')

  // The usage caption is one evenly spaced, vertically centred line: all three
  // controls share a height and a centre line, and the ring no longer towers
  // over the digits. Mixing baselines with a taller icon once made the middle
  // of the line read as a ragged gap.
  store.setState((state) => ({
    items: [
      { id: 'usage-u', kind: 'user', text: 'hello', images: [], timestamp: 1, order: 1 },
      {
        id: 'usage-a', kind: 'assistant', streaming: false, stopReason: 'stop', timestamp: 2, order: 2,
        blocks: [{ type: 'text', text: 'done' }],
        usage: { input: 300, output: 120, cacheRead: 700, cacheWrite: 0, totalTokens: 1120 }
      }
    ],
    stats: {
      userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2,
      tokens: { input: 300, output: 120, cacheRead: 700, cacheWrite: 0, total: 1120 }, cost: 0,
      contextUsage: { tokens: 18400, contextWindow: 200000, percent: 9 }
    },
    run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
    isStreaming: false,
    settings: { ...state.settings, showContextUsage: true }
  }))
  const usageBar = await until(() => document.querySelector('.usage-bar'), 'The usage line did not render')
  const usageBoxes = [...usageBar.children].map((node) => node.getBoundingClientRect())
  const usageHeights = new Set(usageBoxes.map((box) => Math.round(box.height)))
  const usageCentres = new Set(usageBoxes.map((box) => Math.round(box.top + box.height / 2)))
  check(usageHeights.size === 1, `Usage controls do not share a height: ${[...usageHeights].join(', ')}`)
  check(usageCentres.size === 1, `Usage controls are not vertically centred: ${[...usageCentres].join(', ')}`)
  const usageComposer = document.querySelector('.composer')?.getBoundingClientRect()
  const usageBarBox = usageBar.getBoundingClientRect()
  const usageCentre = (usageBarBox.left + usageBarBox.right) / 2
  check(
    usageComposer && Math.abs(usageCentre - (usageComposer.left + usageComposer.right) / 2) <= 1,
    'The usage line is not centred on the composer'
  )
  const ringSvg = usageBar.querySelector('.context-ring__svg')?.getBoundingClientRect()
  const usageLabel = usageBar.querySelector('.context-ring__label')?.getBoundingClientRect()
  check(
    ringSvg && usageLabel &&
      Math.abs((ringSvg.top + ringSvg.height / 2) - (usageLabel.top + usageLabel.height / 2)) <= 2,
    'The context ring is not centred with its percentage label'
  )
  passed.push('the usage line shares one height and centre on the composer axis')

  // The line is a report on a turn, not a live readout: while a run is going —
  // including when the reader has interjected into it — no figure is printed.
  // The ring is a live gauge rather than a report, so it keeps drawing.
  // The line is a running summary, not a finished-turn report: the readings
  // stay while a run is going, so a reader comparing a long turn does not lose
  // the numbers they were watching. The ring stays as the live window gauge.
  store.setState({ isStreaming: true, run: { phase: 'working', turns: 1, settled: false } })
  await until(
    () => document.querySelectorAll('.usage-bar__control').length === 2,
    'The usage readings disappeared while a run was live'
  )
  const liveBar = document.querySelector('.usage-bar')
  check(Boolean(liveBar), 'The usage line vanished entirely while a run was live')
  check(
    Boolean(liveBar.querySelector('.context-ring__svg')),
    'The context ring went away with the live-run readings'
  )
  store.setState({ isStreaming: false, run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' } })
  await until(
    () => document.querySelectorAll('.usage-bar__control').length === 2,
    'The readings disappeared when the run settled'
  )
  passed.push('the usage readings stay while a run is live, and the context ring stays with them')

  // The line is held open before its first reading: a turn waiting for its
  // first token used to sit on the window's floor and jump up by the line's
  // height the moment the bar appeared. The conversation reserves the line
  // from the moment it has a prompt, and the bar takes the placeholder's place
  // without moving the composer.
  store.setState({
    items: [{ id: 'usage-wait-u', kind: 'user', text: 'hello', images: [], timestamp: 3, order: 3 }],
    stats: undefined,
    isStreaming: true,
    run: { phase: 'queued', turns: 0, settled: false }
  })
  const mainStack = () => document.querySelector('.main__body > .composer-wrap')
  const waitingSlot = await until(
    () => mainStack()?.querySelector('.usage-placeholder'),
    'The usage line did not hold its place while the first answer was pending'
  )
  check(waitingSlot.children.length === 0, 'The reserved line is not an empty placeholder')
  check(
    !mainStack()?.querySelector('.usage-bar'),
    'The usage bar rendered before the conversation had an answer'
  )
  const waitingComposer = mainStack()?.querySelector('.composer')?.getBoundingClientRect()
  check(Boolean(waitingComposer), 'The composer is not on screen while the first answer is pending')
  store.setState({
    items: [
      { id: 'usage-wait-u', kind: 'user', text: 'hello', images: [], timestamp: 3, order: 3 },
      {
        id: 'usage-wait-a', kind: 'assistant', streaming: false, stopReason: 'stop', timestamp: 4, order: 4,
        blocks: [{ type: 'text', text: 'done' }],
        usage: { input: 300, output: 120, cacheRead: 700, cacheWrite: 0, totalTokens: 1120 }
      }
    ],
    stats: {
      userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2,
      tokens: { input: 300, output: 120, cacheRead: 700, cacheWrite: 0, total: 1120 }, cost: 0,
      contextUsage: { tokens: 18400, contextWindow: 200000, percent: 9 }
    },
    isStreaming: false,
    run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' }
  })
  await until(
    () => mainStack()?.querySelector('.usage-bar'),
    'The usage bar did not take the reserved line'
  )
  const answeredComposer = mainStack()?.querySelector('.composer')?.getBoundingClientRect()
  check(
    waitingComposer && answeredComposer && Math.abs(answeredComposer.top - waitingComposer.top) <= 0.5,
    'The composer moved when the usage bar replaced its placeholder'
  )
  check(
    !mainStack()?.querySelector('.usage-placeholder'),
    'The placeholder stayed beside the real usage bar'
  )
  passed.push('the usage line is reserved before its first reading, so the composer does not move')

  // The context bar is one bar: its filled part is the window reading, and the
  // fill is split into the category colours the legend names. It used to be a
  // single accent fill, so the three legend rows were the only place the split
  // existed. A second composition strip was tried and retired — it repeated the
  // same reading under itself.
  const contextFixture = {
    contextBreakdown: {
      systemPrompt: 100000,
      toolDefinitions: 150000,
      conversationMessages: 250000,
      source: 'request',
      total: 500000
    },
    stats: {
      contextUsage: { tokens: 500000, contextWindow: 1000000, percent: 50 }
    }
  }
  store.setState((state) => ({
    ...contextFixture,
    stats: { ...state.stats, ...contextFixture.stats }
  }))
  const contextGauge = document.querySelector('.context-ring')
  check(contextGauge?.tagName === 'BUTTON', 'The status gauge is not a control')
  contextGauge.click()
  await until(
    () => document.querySelector('.context-popover .ctx__bar'),
    'The status gauge did not open the context breakdown'
  )
  contextGauge.click()
  await until(
    () => !document.querySelector('.context-popover'),
    'The context breakdown stayed open'
  )
  await openToolPage('context', 'Session context')
  await until(() => document.querySelector('.session-context .ctx__bar'), 'The context page did not open')
  await pause(600)
  await until(
    () => !document.querySelector('.ctx__hint'),
    'The context panel was still reading Pi statistics',
    // readSessionStats' own RPC deadline is 20 s; the wait must outlast it.
    25000
  )
  store.setState((state) => ({
    ...contextFixture,
    stats: { ...state.stats, ...contextFixture.stats }
  }))
  await until(
    () => document.querySelector('.ctx__percent')?.textContent === '50%',
    'The context panel did not print the 50% fixture reading'
  )
  // The fill's width transition (`--dur-base`) has to finish before it is
  // measured, or the ratio is read mid-animation.
  await pause(250)
  const ctxBar = document.querySelector('.ctx__bar')
  const ctxFill = ctxBar?.querySelector('.ctx__fill')
  const barBox = ctxBar?.getBoundingClientRect()
  const fillBox = ctxFill?.getBoundingClientRect()
  check(Boolean(barBox && fillBox), 'The context bar lost its fill')
  check(
    Math.abs(fillBox.width / barBox.width - 0.5) < 0.01,
    'The fill no longer measures the reading against the window'
  )
  check(!document.querySelector('.ctx__composition'), 'The retired second composition bar is back')
  const segments = [...ctxFill.querySelectorAll('.ctx__segment')]
  check(segments.length === 3, `The fill draws ${segments.length} segments, not one per category`)
  const shares = segments.map((segment) => segment.getBoundingClientRect().width / fillBox.width)
  const expectedShares = [0.2, 0.3, 0.5]
  check(
    shares.every((share, index) => Math.abs(share - expectedShares[index]) < 0.02),
    `The fill segments do not match the token shares: ${shares.join(', ')}`
  )
  const segmentColors = segments.map((segment) => getComputedStyle(segment).backgroundColor)
  check(new Set(segmentColors).size === 3, `The fill is one colour again: ${segmentColors.join(', ')}`)
  const swatchColors = [...document.querySelectorAll('.ctx__swatch')].map(
    (swatch) => getComputedStyle(swatch).backgroundColor
  )
  check(
    segmentColors.every((color, index) => color === swatchColors[index]),
    'A fill segment does not wear the colour of the legend row it explains'
  )
  // A split that describes only the prompt scaffolding must not paint the
  // unknown remainder as a category: the fill falls back to the gauge's own
  // ink and draws no segments at all.
  store.setState((state) => ({
    contextBreakdown: {
      systemPrompt: 4000,
      toolDefinitions: 6000,
      conversationMessages: null,
      source: 'request',
      total: 10000
    },
    stats: {
      ...state.stats,
      contextUsage: { tokens: 30000, contextWindow: 1000000, percent: 3 }
    }
  }))
  await until(
    () => document.querySelector('.ctx__percent')?.textContent === '3%',
    'The context panel did not print the partial-split fixture reading'
  )
  await pause(250)
  const partialFill = document.querySelector('.ctx__fill')
  check(
    partialFill && partialFill.querySelectorAll('.ctx__segment').length === 0,
    'An incomplete split painted the unknown remainder as a category'
  )
  document.querySelector('.shell__panel-toggle button').click()
  await until(() => !document.querySelector('.session-context'), 'The context panel did not close')
  passed.push('the context bar splits its fill into the legend colours')

  // Queued prompts are not a read-only list: while the run keeps going, the
  // reader can take them back to the editor or discard them. A queue that can
  // only be emptied by stopping the turn makes the reader throw work away.
  const queueBefore = store.getState().queue
  store.setState({
    queue: {
      steering: ['UI_QUEUED_STEER_610'],
      followUp: ['UI_QUEUED_FOLLOW_UP_610', 'UI_QUEUED_FOLLOW_UP_611']
    }
  })
  await until(
    () => document.querySelectorAll('.composer__queue-item').length === 2,
    'Queued prompts did not render'
  )
  // A steering message is already in the agent's hands: it belongs in the
  // conversation, not parked above the box next to the follow-ups.
  const queueText = document.querySelector('.composer__queue')?.textContent ?? ''
  check(
    queueText.includes('UI_QUEUED_FOLLOW_UP_610') && queueText.includes('UI_QUEUED_FOLLOW_UP_611'),
    'A queued follow-up did not render'
  )
  check(
    !queueText.includes('UI_QUEUED_STEER_610'),
    'An interjection was parked in the queue card instead of the conversation'
  )
  const queueActions = [...document.querySelectorAll('.composer__queue-action')]
  check(queueActions.length === 2, 'The queued prompts have no recall or discard control')
  check(
    queueActions[0]?.getAttribute('title') === 'Recall queued messages to editor',
    'The recall control does not say what it does'
  )
  check(
    queueActions[1]?.getAttribute('title') === 'Clear queued messages',
    'The discard control does not say what it does'
  )
  // The icon sits on the first row's own 20px line, so it does not inflate the
  // row it belongs to.
  const queueRowBox = document.querySelector('.composer__queue-item')?.getBoundingClientRect()
  const queueActionBox = queueActions[1]?.getBoundingClientRect()
  check(
    queueRowBox && queueRowBox.height <= 24,
    `The queue controls made their row taller than its text (${queueRowBox?.height}px)`
  )
  check(
    queueActionBox && queueActionBox.height <= 20,
    `The queue controls are larger than their 20px line (${queueActionBox?.height}px)`
  )
  queueActions[1].click()
  const discardBody = await until(
    () => document.querySelector('.modal-layer .confirm__body'),
    'Discarding the queue asked nothing'
  )
  check(
    discardBody.textContent === 'They will not be sent and will not return to the editor.',
    'The discard confirmation does not say the prompts are lost'
  )
  const cancelDiscard = [...document.querySelectorAll('.modal-layer .modal__foot .btn')]
    .find((button) => !button.classList.contains('btn--danger'))
  cancelDiscard?.click()
  await until(() => !document.querySelector('.modal-layer'), 'Cancelling the discard left the dialog open')
  store.setState({ queue: queueBefore })
  passed.push('queued prompts can be taken back or discarded without stopping the run')


  // A sidebar row explains itself in a card, not in the native tooltip. The
  // conversation card mirrors the reference: title, clock time, project.
  const hoveredSession = await until(
    () => [...document.querySelectorAll('.session-item')].find((row) =>
      row.querySelector('.session-item__title')?.textContent?.trim()
    ),
    'No conversation row rendered for the hover card'
  )
  const hoveredMain = hoveredSession.querySelector('.session-item__main')
  check(!hoveredMain.getAttribute('title'), 'A conversation row still uses the native title tooltip')
  // `focusin` is what React's `onFocus` is delegated from; a bare `focus`
  // event does not bubble and never reaches the handler.
  hoveredMain.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  const sessionTip = await until(() => document.querySelector('.sidebar-tip'), 'The conversation hover card did not open')
  // The card pops in with a short scale animation; measure it at rest.
  await pause(260)
  check(sessionTip.classList.contains('sidebar-tip--conversation'), 'The conversation card lost its compact variant')
  const sessionIcons = [...sessionTip.querySelectorAll('.sidebar-tip__row')].map((node) => node.dataset.icon)
  check(
    sessionIcons.join(',') === 'clock,folder',
    `The conversation card has the wrong metadata rows: ${sessionIcons.join(', ')}`
  )
  const sessionValues = [...sessionTip.querySelectorAll('.sidebar-tip__value')].map((node) => node.textContent?.trim() ?? '')
  check(
    sessionValues.length === 2 && sessionValues.every(Boolean),
    `The conversation card is missing a value: ${sessionValues.join(', ')}`
  )
  check(
    /^\d{4}-\d{1,2}-\d{1,2} \d{2}:\d{2}$/.test(sessionValues[0] ?? ''),
    `The conversation card has the wrong timestamp: ${sessionValues[0]}`
  )
  check(
    sessionValues[1] && !/\.jsonl$/i.test(sessionValues[1]) && !/[\\/]\.pi[\\/]agent[\\/]sessions[\\/]/i.test(sessionValues[1]),
    `The conversation card points at the transcript file: ${sessionValues[1]}`
  )
  const sessionTipBox = await settleBox(sessionTip)
  const hoveredBox = hoveredSession.getBoundingClientRect()
  check(sessionTipBox.width > 0 && sessionTipBox.height > 0, 'The conversation hover card has no size')
  // A fixed, compact card: it must not grow with the title or with whatever the
  // row happens to say, and it stays narrower than the sidebar it sits beside.
  check(
    Math.round(sessionTipBox.width) === 248,
    `The conversation card is not a fixed 248px wide: ${Math.round(sessionTipBox.width)}px`
  )
  check(
    sessionTipBox.height <= 90,
    `The conversation card grew to ${Math.round(sessionTipBox.height)}px tall`
  )
  check(
    sessionTipBox.left >= hoveredBox.right - 1 || sessionTipBox.right <= hoveredBox.left + 1,
    'The conversation hover card covers the row it describes'
  )
  check(
    sessionTipBox.right <= innerWidth + 1 && sessionTipBox.bottom <= innerHeight + 1,
    'The conversation hover card runs outside the window'
  )
  hoveredMain.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await pause(200)

  const hoveredProject = await until(
    () => document.querySelector('.project__main'),
    'No project row rendered for the hover card'
  )
  check(!hoveredProject.getAttribute('title'), 'A project row still uses the native title tooltip')
  hoveredProject.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  const projectTip = await until(
    () => document.querySelector('.sidebar-tip'),
    'The project hover card did not open'
  )
  const projectLabels = [...projectTip.querySelectorAll('.sidebar-tip__label')].map((node) => node.textContent)
  check(
    ['Created', 'Conversations', 'Path'].every((label) => projectLabels.includes(label)),
    `The project card is missing a row: ${projectLabels.join(', ')}`
  )
  const projectPath = [...projectTip.querySelectorAll('.sidebar-tip__value')]
    .find((node) => node.dataset.path === 'true')
  check(
    projectPath && projectPath.scrollWidth <= projectPath.clientWidth + 1,
    'The project card clips its path instead of wrapping it'
  )
  hoveredProject.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await pause(200)
  passed.push('sidebar rows explain themselves in a card instead of a native tooltip')

  // Image generation lives in the composer: `/image` loads the reference tile,
  // the blue mode label and the compact model/parameter chips in place.
  await store.getState().send('/image a lighthouse at dusk', [])
  const imageMode = await until(
    () => document.querySelector('.composer__image-context'),
    'The /image command did not open the composer image controls'
  )
  check(imageMode.querySelector('.composer__image-ref-add'), 'The image reference tile is missing')
  const imageChips = [...document.querySelectorAll('.composer__image-chip')]
  check(imageChips.length === 2, `Expected a model and a parameter chip, got ${imageChips.length}`)
  await until(
    () => document.querySelector('.composer__input')?.value === 'a lighthouse at dusk',
    'The /image command did not fill the composer prompt'
  )
  // The mode chip sits above the input row, not beside the text: the textarea
  // keeps the full row width and the same five-line cap as a normal prompt, so
  // a long prompt does not start scrolled with its first line clipped.
  const imageBadgeBox = imageMode.querySelector('.composer__image-badge')?.getBoundingClientRect()
  const imageInput = document.querySelector('.composer__input')
  const imageInputBox = imageInput?.getBoundingClientRect()
  const imageRowBox = document.querySelector('.composer__input-row')?.getBoundingClientRect()
  check(Boolean(imageBadgeBox && imageInputBox && imageRowBox), 'The image mode chip or input box is missing')
  check(
    imageBadgeBox.bottom <= imageInputBox.top + 1,
    `The image mode chip still sits inside the input row (badge bottom ${Math.round(imageBadgeBox.bottom)} vs input top ${Math.round(imageInputBox.top)})`
  )
  check(
    imageInputBox.width >= imageRowBox.width - 28,
    `Image mode narrows the prompt column (${Math.round(imageInputBox.width)} of ${Math.round(imageRowBox.width)})`
  )
  check(
    imageChips.every((chip) => chip.querySelector('.pill__caret')),
    'An image chip is missing its dropdown caret'
  )
  imageChips[1].click()
  const paramsPanel = await until(
    () => document.querySelector('.image-params'),
    'The image parameter popover did not open'
  )
  check(
    paramsPanel.querySelectorAll('.image-params__ratio').length === 6,
    'The ratio grid is missing options'
  )
  check(
    paramsPanel.querySelectorAll('.image-params__segments').length === 2,
    'The quality and count segments are missing'
  )
  const paramsPanelBox = document.querySelector('.popover.image-params-popover')?.getBoundingClientRect()
  check(
    paramsPanelBox && paramsPanelBox.width >= 460,
    `The image parameter popover is clipped to ${Math.round(paramsPanelBox?.width ?? 0)}px`
  )
  const clippedSegment = [...paramsPanel.querySelectorAll('.image-params__segments button')]
    .find((button) => button.scrollWidth > button.clientWidth + 1)
  check(!clippedSegment, `An image parameter segment is clipped: ${clippedSegment?.textContent}`)
  imageChips[1].click()
  passed.push('the /image command loads the image controls in the composer')

  // A settled generate_image result is the picture itself: it stands on the
  // reading column with no tool row introducing it, and no card of its own.
  // Its picture can still be handed back to the composer as a reference.
  const imageItems = [
    { id: 'img-user', kind: 'user', text: 'Draw a lighthouse', images: [], timestamp: 1, order: 1 },
    {
      id: 'img-assistant', kind: 'assistant', streaming: false, timestamp: 2, order: 2,
      blocks: [{
        type: 'toolCall', id: 'img-call', name: 'generate_image', argsText: '{}',
        args: { prompt: 'a lighthouse at dusk', model: 'codex/gpt-image-2', size: '1536x1024' }
      }]
    },
    {
      id: 'img-tool', kind: 'tool', toolCallId: 'img-call', toolName: 'generate_image',
      args: { prompt: 'a lighthouse at dusk', model: 'codex/gpt-image-2', size: '1536x1024' },
      status: 'ok', result: 'Generated 1 image(s)',
      details: { paths: [`${workspace}/shot.png`], model: 'codex/gpt-image-2' }, timestamp: 3, order: 3
    }
  ]
  showStream('draft:ui-image', imageItems, {
    phase: 'idle', turns: 1, settled: true, outcome: 'completed'
  })
  const inlineImage = await until(
    () => document.querySelector('.assistant__body .tool__images[data-standalone] img'),
    'The generated picture did not render standalone'
  )
  check(
    !document.querySelector('.tool[data-tone="image"]'),
    'A settled generate_image still draws a tool row above the picture'
  )
  check(
    inlineImage.getAttribute('src')?.startsWith('data:image/png;base64,'),
    'The inline picture is not drawn from the verified image bridge'
  )
  const useRefBtn = inlineImage.closest('.tool__image-item')?.querySelector('.tool__image-action')
  check(useRefBtn, 'The generated picture has no Use as reference action')
  useRefBtn.click()
  await until(
    () => document.querySelector('.composer__image-ref img'),
    'Clicking Use as reference did not attach the generated picture in the composer'
  )
  passed.push('a generated picture renders standalone and can be reused as a reference')

  // The preview's close control must clear the native caption buttons; the
  // header used to sit high enough that the window buttons covered it.
  const previewCanvas = document.createElement('canvas')
  previewCanvas.width = 1535
  previewCanvas.height = 1024
  const previewContext = previewCanvas.getContext('2d')
  previewContext.fillStyle = '#6b8e23'
  previewContext.fillRect(0, 0, previewCanvas.width, previewCanvas.height)
  const previewData = previewCanvas.toDataURL('image/png').split(',')[1]
  showStream('draft:lightbox', [
    {
      id: 'lightbox-user', kind: 'user', text: 'Preview', timestamp: 1, order: 1,
      images: [{ data: previewData, mimeType: 'image/png' }]
    }
  ], { phase: 'idle', turns: 1, settled: true, outcome: 'completed' })
  const previewTrigger = await until(
    () => document.querySelector('.user-msg__images .lightbox-trigger'),
    'The message image did not render'
  )
  // The picture is the picture. An icon standing in for the attachment told the
  // reader nothing about what they had sent, so the bubble draws a real <img>
  // inside a bounded thumbnail: wide enough to recognise, small enough that it
  // cannot push the prompt off the screen.
  const previewImage = await until(
    () => {
      const image = previewTrigger.querySelector('img')
      return image && image.naturalWidth > 0 ? image : null
    },
    'The message attachment was drawn as a mark instead of the picture'
  )
  const previewImageBox = previewImage.getBoundingClientRect()
  check(
    previewImageBox.width > 40 && previewImageBox.width <= 424 && previewImageBox.height <= 220,
    `The message thumbnail is not the bounded picture: ${previewImageBox.width}x${previewImageBox.height}`
  )
  check(
    previewTrigger.querySelector('svg') === null,
    'The message attachment fell back to the picture mark'
  )
  previewTrigger.click()
  await until(() => document.querySelector('.lightbox'), 'The image preview did not open')
  const previewClose = document.querySelector('.lightbox__btn--icon')
  const previewCloseBox = previewClose.getBoundingClientRect()
  const titlebarHeight =
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--titlebar-h')) || 36
  check(
    previewCloseBox.top >= titlebarHeight,
    `The preview close control starts under the caption buttons: ${previewCloseBox.top}`
  )
  previewClose.click()
  await until(
    () => !document.querySelector('.lightbox'),
    'The preview close control did not close the preview'
  )
  passed.push('the image preview close control clears the caption buttons and closes')

  const archiveQuery = 'Archive scope fixture'
  const activeTitle = `${archiveQuery} active`
  const archivedTitle = `${archiveQuery} archived`
  async function setArchiveFilter(label, mode) {
    document.querySelector('button[aria-label="View options"]').click()
    const option = await until(() => [...document.querySelectorAll('.view-option-menu [role="menuitemradio"]')]
      .find((node) => node.textContent.trim() === label), `Archive filter option ${label} is missing`)
    option.click()
    await until(() => store.getState().settings.sidebarArchiveFilter === mode, `Archive filter did not switch to ${mode}`)
  }
  async function checkArchiveSearch(mode, expected) {
    document.querySelector('button[aria-label="Search projects and conversations"]').click()
    const dialog = await until(() => document.getElementById('conversation-search-dialog'), 'The conversation search did not open')
    const titles = (selector) => [...dialog.querySelectorAll(selector)].map((node) => node.textContent.trim()).sort().join(',')
    setInputValue(dialog.querySelector('input'), archiveQuery)
    await until(() => titles('section[aria-label="Search conversations"] .search-dialog__result-title') === expected, `Title search ignored the ${mode} archive filter`)
    await until(() => titles('.session-search__title') === expected, `Full-text search ignored the ${mode} archive filter`)
    dialog.querySelector('button[aria-label="Close"]').click()
    await until(() => !dialog.isConnected, 'The conversation search did not close')
  }
  for (const [label, mode, expected] of [
    ['Hide archived', 'hidden', activeTitle],
    ['All conversations (show archived)', 'all', [activeTitle, archivedTitle].join(',')],
    ['Archived only', 'archived', archivedTitle]
  ]) {
    await setArchiveFilter(label, mode)
    await checkArchiveSearch(mode, expected)
  }
  // The flat column has no project rows at all, so an archived conversation has
  // nothing around it to say which folder it came from. It leaves the column and
  // comes back under its own project instead.
  // The menu re-renders and a menu item captured a moment ago can be gone by the
  // time a click is dispatched. Re-open and re-query instead of trusting nodes.
  const setGroupBy = async (label, mode) => {
    const deadline = performance.now() + 15000
    while (performance.now() < deadline) {
      if (store.getState().settings.sidebarGroupBy === mode) return
      if (!document.querySelector('.view-option-menu [role="menuitemradio"]')) {
        document.querySelector('button[aria-label="View options"]')?.click()
      }
      const option = [...document.querySelectorAll('.view-option-menu [role="menuitemradio"]')]
        .find((node) => node.textContent.trim() === label)
      if (option) option.click()
      else await pause(50)
      await pause(50)
    }
    throw new Error(`Grouping did not switch to ${mode}`)
  }
  const archivedGroups = () => [...document.querySelectorAll('.sidebar__archive-group')].map((node) => ({
    name: node.querySelector('.sidebar__archive-group-name')?.textContent.trim() ?? '',
    titles: [...node.querySelectorAll('.session-item__title')].map((title) => title.textContent.trim())
  }))
  await setGroupBy('Single list', 'flat')
  const grouped = await until(() => {
    const list = archivedGroups()
    return list.some((group) => group.titles.includes(archivedTitle)) ? list : null
  }, 'The archived conversation was not grouped under its project')
  check(grouped.every((group) => group.name.length > 0), 'An archived group lost its project name')
  // The archived block lives inside the same project section, so the column is
  // the section's own direct session list — the groups are further down.
  const flatColumnTitles = [...document.querySelectorAll('.sidebar__projects > .session-list .session-item__title')]
    .map((node) => node.textContent.trim())
  check(!flatColumnTitles.includes(archivedTitle), 'An archived conversation stayed in the flat column')

  // The「对话」head is a fold control: it hides the list it names and stays on
  // screen itself, because the caret is the only way back. The whole row is the
  // trigger — the label button is the accessible control, not the hit area.
  const sectionHead = () => document.querySelector('.sidebar__projects .sidebar__section-head[data-fold="true"]')
  const sectionToggle = () => document.querySelector('.sidebar__projects .sidebar__section-fold')
  await until(() => sectionToggle(), 'The chat section head has no fold control')
  check(sectionToggle().getAttribute('aria-expanded') === 'true', 'The chat section started folded')
  const visibleRows = () => [...document.querySelectorAll('.sidebar__projects .session-item')]
    .filter((row) => row.getClientRects().length > 0).length
  check(visibleRows() > 0, 'The chat section listed no rows to fold')
  // Re-query the toggle on every step: a fold re-renders the head.
  sectionToggle()?.click()
  await until(() => sectionToggle()?.getAttribute('aria-expanded') === 'false',
    'Folding the chat section did not collapse it')
  await until(() => visibleRows() === 0, 'The folded chat section still draws its rows')
  check(sectionToggle()?.getClientRects().length > 0, 'Folding the chat section hid the caret that unfolds it')
  sectionToggle()?.click()
  await until(() => sectionToggle()?.getAttribute('aria-expanded') === 'true',
    'Unfolding the chat section did not restore it')
  await until(() => visibleRows() > 0, 'The unfolded chat section drew no rows')
  // The row is the trigger, not just the four characters of its name: a click
  // on the head itself folds it, and the folded head still shows its caret.
  const headBox = sectionHead().getBoundingClientRect()
  const labelBox = sectionToggle().getBoundingClientRect()
  check(
    Math.round(headBox.width) > Math.round(labelBox.width) + 20,
    `The chat section folds from its label only (${Math.round(labelBox.width)}px of ${Math.round(headBox.width)}px)`
  )
  sectionHead().click()
  await until(() => sectionToggle()?.getAttribute('aria-expanded') === 'false',
    'Clicking the chat section row did not fold it')
  check(sectionToggle()?.getClientRects().length > 0, 'The row click folded the caret away with the list')
  sectionHead().click()
  await until(() => sectionToggle()?.getAttribute('aria-expanded') === 'true',
    'Clicking the chat section row again did not unfold it')
  await until(() => visibleRows() > 0, 'The row click unfolded no rows')
  // The right end of the head opens a conversation without a trip to the foot.
  // The click itself is not pressed here: it replaces the conversation on screen,
  // and the checks behind this one measure view state that belongs to it. The
  // wiring is pinned by `tests/sidebar-fold-head.test.ts`, and "a new chat puts
  // the caret in the composer" below drives the same store action for real.
  const newChatAction = [...sectionHead().querySelectorAll('.sidebar__section-actions button')]
    .find((node) => node.getAttribute('aria-label') === 'New chat')
  check(Boolean(newChatAction), 'The chat section head has no New chat at its right end')
  const newChatBox = newChatAction.getBoundingClientRect()
  check(
    headBox.right - newChatBox.right <= 12 && newChatBox.left > headBox.left + headBox.width / 2,
    'The head New chat does not sit at the right end'
  )
  check(
    newChatAction.offsetParent !== null && newChatBox.width >= 16 && newChatBox.height >= 16,
    'The head New chat is on screen but has no box to click'
  )
  passed.push('the chat section head folds its list from the whole row, and starts a chat from its right end')

  await setGroupBy('By workspace', 'workspace')
  passed.push('the flat column groups archived conversations under their project')

  const limitedHits = await window.pi.sessions.search(archiveQuery, 1)
  check(limitedHits.length === 1 && limitedHits[0].name === archivedTitle, 'A newer active hit used the archived search result limit')
  const archivedRow = () => [...document.querySelectorAll('.session-item')].find(
    (row) => row.querySelector('.session-item__title')?.textContent.trim() === archivedTitle
  )
  await until(() => archivedRow(), 'The archived conversation was not listed')
  // The row and its action menu are replaced by a re-render; open the menu from
  // whichever row is on screen and re-read the item before clicking it.
  const restore = await until(() => {
    const item = [...document.querySelectorAll('.session-actions-menu [role="menuitem"]')]
      .find((node) => node.textContent.trim() === 'Restore')
    if (item) return item
    if (!document.querySelector('.session-actions-menu')) archivedRow()?.querySelector('.session-item__more')?.click()
    return null
  }, 'The archived conversation has no Restore action')
  restore.click()
  await until(() => store.getState().settings.archivedSessions?.length === 0, 'Restore did not remove the archive status')
  // A restored row leaves the archived list; the awaited value is the title, not
  // the element captured before the click.
  await until(() => !archivedRow(), 'Restoring a conversation left it in the archived list')
  await setArchiveFilter('Hide archived', 'hidden')
  await checkArchiveSearch('restored', [activeTitle, archivedTitle].join(','))
  passed.push('title and text search honor the archive filter, and the sidebar restores archived conversations')

  // Leave the environment section folded in the harness screenshot so the
  // collapsed state remains visible for visual review.
  const finalEnvironmentToggle = [...document.querySelectorAll('.task-panel__section')]
    .find((node) => node.querySelector('.task-panel__section-title')?.textContent === 'Environment info')
    ?.querySelector('.task-panel__section-toggle')
  if (finalEnvironmentToggle?.getAttribute('aria-expanded') !== 'false') finalEnvironmentToggle?.click()
  await pause(250)
  check(finalEnvironmentToggle?.getAttribute('aria-expanded') === 'false', 'The final environment screenshot is not folded')

  // A model pick must leave the picker at once: the switch itself can wait on
  // a busy Pi, and an open menu that stays put while it waits reads as a freeze.
  store.setState({
    models: [
      { provider: 'fixture', id: 'sidebar-test', name: 'Fixture model', contextWindow: 32000 },
      { provider: 'fixture', id: 'second-model', name: 'Second model', contextWindow: 32000 }
    ],
    catalogModels: [],
    disabledModelSpecs: []
  })
  const modelChip = await until(() => document.querySelector('.model-chip'), 'The model chip is missing')
  modelChip.click()
  // The chip opens the effort card first; its model row turns the card into the list.
  const modelListButton = await until(() => document.querySelector('.effort-card__model-btn'), 'The effort card has no way to the model list')
  modelListButton.click()
  await until(() => document.querySelectorAll('.model-picker__row').length >= 2, 'The model picker did not list both models')
  const otherModel = [...document.querySelectorAll('.model-picker__row')].find((row) => !row.querySelector('.model-picker__check'))
  check(otherModel, 'The second model is not selectable')
  otherModel.click()
  await until(() => !document.querySelector('.model-picker-container'), 'Picking a model left the picker open')
  passed.push('picking a model closes the picker without waiting on Pi')

  // Side chat is a parallel conversation, not a second chat UI: its header is
  // its own, and its transcript and composer are the main chat's components
  // rendered in the side scope.
  await openToolPage('side-chat', 'Side chat')
  await until(() => document.querySelector('.side-chat'), 'The Side chat panel did not render')
  check(Boolean(document.querySelector('.side-chat__head')), 'The Side chat panel has no header')
  check(
    Boolean(document.querySelector('.side-chat .composer-wrap')),
    'Side chat does not render the main conversation composer'
  )
  check(
    Boolean(document.querySelector('.side-chat .thread-frame')) ||
      Boolean(document.querySelector('.side-chat .side-empty')),
    'Side chat renders neither the main transcript nor its empty state'
  )
  check(
    !document.querySelector('.side-chat__readonly'),
    'Side chat must not be presented as read-only'
  )
  // The panel no longer starts a prompt for the reader: its empty state says
  // what it is for and leaves the box to them, and its header keeps only Clear.
  check(
    document.querySelectorAll('.side-chat .side-empty button').length === 0,
    'Side chat still offers a starter that sends a prepared prompt'
  )
  check(
    document.querySelectorAll('.side-chat__head button').length === 1,
    'The side chat header offers more than its clear control'
  )
  passed.push('side chat opens as its own working panel, built from the main chat')
  // A side-chat draft belongs to the side session: hiding the pane and bringing
  // it back must keep the text, or half a question disappears with the panel.
  // The slot's binding lives in main and is resolved when the panel becomes
  // active. Typing before the key exists would save the draft under a key that
  // is about to be replaced, which is a race in the harness, not in the app:
  // the invariant under test is that a draft typed into a resolved side chat is
  // saved under that side session.
  await until(
    () => Boolean(store.getState().sideSessionKey),
    'The side session never resolved'
  )
  const sideDraftBox = document.querySelector('.side-chat .composer__input')
  check(sideDraftBox, 'The side composer has no input to type into')
  const sideDraftText = 'a side question not sent yet'
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(sideDraftBox, sideDraftText)
  sideDraftBox.dispatchEvent(new Event('input', { bubbles: true }))
  await pause(500)
  const sideDraftKey = store.getState().sideSessionKey
  const sideDraftState = store.getState()
  check(
    Boolean(sideDraftKey) && sideDraftState.drafts[sideDraftKey]?.text === sideDraftText,
    `The side draft was not saved under its side session (key=${String(sideDraftKey)}, value=${String(sideDraftKey ? sideDraftState.drafts[sideDraftKey]?.text : undefined)}, drafts=${JSON.stringify(Object.entries(sideDraftState.drafts).map(([key, draft]) => [key, draft?.text ?? '']))}, sideChatOpen=${String(sideDraftState.sideChatOpen)}, deskPage=${String(sideDraftState.deskPage)})`
  )
  // Attachments are part of the same draft object: a chip and a picture must
  // come back with the text when the pane is hidden and shown again.
  store.getState().updateDraft(sideDraftKey, (draft) => ({
    ...draft,
    files: [{ id: 'side-draft-file', path: 'C:/workspace/side-draft.md', name: 'side-draft.md' }],
    images: [{
      id: 'side-draft-image',
      type: 'image',
      name: 'side-draft.png',
      bytes: 3,
      data: 'YWJj',
      mimeType: 'image/png'
    }]
  }))
  await until(
    () => document.querySelector('.side-chat .composer__file-name')?.textContent === 'side-draft.md',
    'The side draft file chip did not render'
  )
  check(
    document.querySelectorAll('.side-chat .composer__attachment').length === 1,
    'The side draft image did not render'
  )
  await openToolPage('files', 'Files')
  await pause(200)
  await openToolPage('side-chat', 'Side chat')
  const sideBackBox = await until(
    () => document.querySelector('.side-chat .composer__input'),
    'The side composer did not come back with its panel'
  )
  await pause(300)
  check(
    sideBackBox.value === sideDraftText,
    'The side draft did not come back with its panel'
  )
  check(
    document.querySelector('.side-chat .composer__file-name')?.textContent === 'side-draft.md',
    'The side draft file chip did not come back with its panel'
  )
  check(
    document.querySelectorAll('.side-chat .composer__attachment').length === 1,
    'The side draft image did not come back with its panel'
  )
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(sideBackBox, '')
  sideBackBox.dispatchEvent(new Event('input', { bubbles: true }))
  store.getState().updateDraft(sideDraftKey, { files: [], images: [] })
  await pause(300)
  passed.push('a side-chat draft comes back with its panel')
  await store.getState().updateSettings({ model: 'fixture/sidebar-test', provider: 'fixture' })
  store.setState({ models: [], catalogModels: [] })
  // The Swarm page: the team header (live pill, situation, readings, filters,
  // a failed-worker alert), one lane per worker with its hand-over blocks, the
  // selected worker's dossier, and a dispatch that opens the child
  // conversation. Injected through the store because the fake provider does
  // not run a real team.
  const swarmNow = Date.now()
  const swarmItem = {
    id: 'swarm-assign-1', kind: 'tool', toolCallId: 'swarm-assign-1', toolName: 'swarm_task',
    args: { name: 'math-reason', task: 'expand the math direction' },
    status: 'ok', result: 'dispatched', timestamp: swarmNow - 80_000,
    startedAt: swarmNow - 80_000, finishedAt: swarmNow - 70_000, order: 1
  }
  store.setState((state) => ({
    activeSessionFile: undefined,
    draftId: 'draft:swarm-check',
    items: [swarmItem],
    activeToolsRevision: state.activeToolsRevision + 1,
    uiStatuses: [{ key: 'pi-desktop-swarm', text: JSON.stringify([
      { name: 'math-reason', status: 'working', task: 'expand the math direction', progressText: 'writing 12 more questions', tokens: 1200, startedAt: swarmNow - 90_000 },
      { name: 'code', status: 'idle', task: 'add boundary cases', output: 'added 8 cases', tokens: 800, queued: 1, startedAt: swarmNow - 200_000, finishedAt: swarmNow - 10_000 },
      { name: 'know-safety', status: 'failed', task: 'expand knowledge', errorMessage: 'exit 1', startedAt: swarmNow - 500_000, finishedAt: swarmNow - 400_000 }
    ]) }]
  }))
  await openToolPage('swarm', 'Swarm')
  const situation = await until(() => document.querySelector('.swarm__situation'), 'The Swarm page has no situation line')
  check(/\b2\b/.test(situation.textContent ?? ''), 'The situation line did not count the workers that are working')
  const workerNames = await until(() => {
    const names = [...document.querySelectorAll('.swarm__worker-name')].map((node) => node.textContent?.trim())
    return names.length === 3 ? names : null
  }, 'The Swarm worker list did not render')
  check(workerNames.includes('know-safety') && workerNames.includes('math-reason'), 'The worker list lost a worker')
  check(document.querySelector('.swarm__live')?.textContent?.includes('Live'), 'The team header did not read Live')
  const readingLabels = [...document.querySelectorAll('.swarm__reading dt')].map((node) => node.textContent?.trim())
  check(readingLabels.includes('Done') && readingLabels.includes('Tokens') && readingLabels.includes('Elapsed'),
    'The team readings lost a reading')
  check(document.querySelectorAll('.swarm__worker-facts').length === 3, 'A lane has no facts column')
  const alert = await until(() => document.querySelector('.swarm__alert'), 'The failed worker has no alert')
  check((alert.textContent ?? '').includes('know-safety'), 'The alert does not name the failed worker')
  const laneBlock = await until(() => document.querySelector('.swarm__task'), 'A lane did not list its hand-over')
  check((laneBlock.getAttribute('aria-label') ?? '').includes('expand the math direction'), 'The hand-over block lost its task')
  const failedFilter = [...document.querySelectorAll('.swarm__filter')].find((node) => node.textContent?.startsWith('Failed'))
  failedFilter?.click()
  await until(() => document.querySelectorAll('.swarm__worker').length === 1, 'The worker filter did not narrow the list')
  document.querySelector('.swarm__worker-toggle')?.click()
  await until(() => document.querySelector('.swarm__worker-error'), 'The failed worker did not show its error')
  ;[...document.querySelectorAll('.swarm__filter')].find((node) => node.textContent?.startsWith('All'))?.click()
  await until(() => document.querySelectorAll('.swarm__worker').length === 3, 'Clearing the worker filter did not restore the roster')
  ;[...document.querySelectorAll('.swarm__worker-toggle')].find((node) => node.textContent?.includes('math-reason'))?.click()
  const turn = await until(
    () => [...document.querySelectorAll('.swarm__turn')].find((node) => node.textContent?.includes('expand the math direction')) ?? null,
    'The selected worker did not list its turn'
  )
  turn.click()
  await until(() => document.querySelector('.subagent-conversation'), 'The turn did not open its conversation')
  document.querySelector('.subagent-conversation__back')?.click()
  await until(() => !document.querySelector('.subagent-conversation') && document.querySelector('.swarm__turn'),
    'Leaving the turn did not return to that worker')
  passed.push('the Swarm page shows the roster, the selected worker and opens a turn')
  store.setState({ uiStatuses: [], items: [] })
  // A Chinese interface must not keep English inside it. The map translates
  // both the app's own labels and the plain-text messages the main process
  // sends, and the toast is where a reader meets the latter. Switch, look, and
  // The sidebar is one keyboard column: the arrows walk its rows, and the top
  // of the column hands focus to the search button above it.
  const sidebarRows = () => [...document.querySelectorAll('.sidebar [data-sidebar-row]')]
    .filter((row) => row.getClientRects().length > 0)
  const firstRow = sidebarRows()[0]
  const secondRow = sidebarRows()[1]
  check(Boolean(firstRow && secondRow), 'The sidebar exposed fewer than two rows to the keyboard')
  firstRow.focus()
  firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(() => document.activeElement === secondRow, 'ArrowDown did not move to the next sidebar row')
  secondRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(() => document.activeElement === firstRow, 'ArrowUp did not move back to the previous sidebar row')
  firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(
    () => document.activeElement === document.querySelector('.sidebar__head-btn'),
    'ArrowUp at the top of the sidebar did not reach the search button'
  )
  passed.push('the sidebar list walks with the arrow keys')

  // The project icon picker is a two-dimensional grid: one Tab stop, arrows
  // move one cell, and Escape closes it without picking anything.
  const projectIconControl = document.querySelector('.project__icon-control')
  check(projectIconControl, 'The project row has no icon control')
  projectIconControl.click()
  await until(() => document.querySelector('.project-icon-picker'), 'The icon picker did not open')
  const iconOptions = [...document.querySelectorAll('.project-icon-picker__option')]
  check(iconOptions.length > 2, 'The icon picker listed too few emoji')
  check(
    iconOptions.filter((option) => option.tabIndex === 0).length === 1,
    'The icon grid has more than one Tab stop'
  )
  iconOptions[0].focus()
  const iconGridColumns = getComputedStyle(document.querySelector('.project-icon-picker__grid'))
    .gridTemplateColumns.split(/\s+/).filter(Boolean).length
  iconOptions[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(
    () => document.activeElement === iconOptions[iconGridColumns],
    'ArrowDown did not move one row in the icon grid'
  )
  iconOptions[iconGridColumns].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(
    () => document.activeElement === iconOptions[0],
    'ArrowUp did not return to the first row in the icon grid'
  )
  iconOptions[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  await until(
    () => document.activeElement === iconOptions[1],
    'ArrowRight did not move one emoji in the icon grid'
  )
  iconOptions[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  await until(
    () => document.activeElement === iconOptions[0],
    'ArrowLeft did not return one emoji in the icon grid'
  )
  iconOptions[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => !document.querySelector('.project-icon-picker'), 'Escape did not close the icon picker')
  passed.push('the project icon picker walks its emoji grid with the arrows')

  // A single-line field keeps the keyboard for itself: the app-wide chords that
  // change the view (Ctrl+N here) must not fire while a project is being
  // renamed, or the typed name goes with them.
  // The conversation search listens on the window only while a transcript is
  // on screen, so open one first: without it there is nothing to steal focus.
  const conversationRow = document.querySelector('.session-item__main')
  check(conversationRow, 'The sidebar has no conversation to open for the field check')
  conversationRow.click()
  await until(() => document.querySelector('.thread'), 'The conversation did not open for the field check')
  const projectActions = [...document.querySelectorAll('button')].find(
    (node) => node.getAttribute('aria-label') === 'Project actions'
  )
  check(projectActions, 'The project row has no actions menu')
  projectActions.click()
  const renameItem = await until(
    () => [...document.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent?.trim() === 'Rename'
    ),
    'The project actions menu has no Rename item'
  )
  renameItem.click()
  const renameField = await until(
    () => document.querySelector('.project__rename-input'),
    'The project rename field did not open'
  )
  renameField.focus()
  const draftBeforeChord = store.getState().activeSessionFile ?? store.getState().draftId
  renameField.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true })
  )
  await pause(250)
  check(
    document.querySelector('.project__rename-input') === renameField,
    'An app-wide shortcut tore down the field that was being edited'
  )
  check(
    (store.getState().activeSessionFile ?? store.getState().draftId) === draftBeforeChord,
    'Ctrl+N started a new chat while a project name was being edited'
  )
  // `Ctrl+F` opens the conversation search from a window listener; a field
  // being typed in must keep that chord, or the rename loses its focus.
  renameField.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
  )
  await pause(250)
  check(!document.querySelector('.thread-search'), 'Ctrl+F opened the conversation search from a rename field')
  check(
    document.querySelector('.project__rename-input') === renameField,
    'Ctrl+F tore down the field that was being edited'
  )
  // The turn jumps are Alt+Up/Down, from another window listener: a field keeps
  // those too, or reading away from the caret is one keystroke.
  const turnChord = new KeyboardEvent('keydown', {
    key: 'ArrowDown',
    altKey: true,
    bubbles: true,
    cancelable: true
  })
  renameField.dispatchEvent(turnChord)
  await pause(150)
  check(!turnChord.defaultPrevented, 'Alt+ArrowDown jumped the conversation from a rename field')
  renameField.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await until(() => !document.querySelector('.project__rename-input'), 'Escape did not cancel the project rename')
  // The other side: in the composer the jump is part of reading while you
  // write, so the app still answers the chord there.
  const composerBox = document.querySelector('.composer__input')
  check(composerBox, 'The composer box is not on screen for the turn-jump check')
  composerBox.focus()
  const composerJump = new KeyboardEvent('keydown', {
    key: 'ArrowDown',
    altKey: true,
    bubbles: true,
    cancelable: true
  })
  composerBox.dispatchEvent(composerJump)
  await pause(150)
  check(composerJump.defaultPrevented, 'The composer stopped answering the turn-jump chord')
  passed.push('an app-wide shortcut stays out of a field being typed in')

  // Opening a conversation from search or a shortcut reveals its row: a folded
  // project opens and the column follows the selection.
  const activeBeforeReveal = store.getState().activeSessionFile ?? store.getState().draftId
  const sessionByLowerFile = new Map(
    store.getState().sessions.map((session) => [session.file.toLowerCase(), session])
  )
  const revealTarget = [...document.querySelectorAll('.project[data-expanded="true"]')]
    .map((project) => {
      const row = [...project.querySelectorAll('.session-item')].find((item) => {
        const file = item.getAttribute('data-session-file')
        const session = file ? sessionByLowerFile.get(file.toLowerCase()) : undefined
        return Boolean(session && session.file !== activeBeforeReveal)
      })
      return row
        ? {
            project,
            row,
            file: row.getAttribute('data-session-file'),
            session: sessionByLowerFile.get(row.getAttribute('data-session-file').toLowerCase())
          }
        : null
    })
    .find(Boolean)
  check(Boolean(revealTarget), 'No expanded project listed a selectable conversation to reveal')
  const revealPath = revealTarget.project.getAttribute('data-path')
  const revealFile = revealTarget.file
  revealTarget.project.querySelector('.project__main')?.click()
  await until(
    () => [...document.querySelectorAll('.project')]
      .find((project) => project.getAttribute('data-path') === revealPath)
      ?.getAttribute('data-expanded') === 'false',
    'The project row did not fold'
  )
  await store.getState().selectSession(revealTarget.session)
  const revealProject = () => [...document.querySelectorAll('.project')]
    .find((project) => project.getAttribute('data-path') === revealPath)
  await until(
    () => revealProject()?.getAttribute('data-expanded') === 'true',
    'Opening a conversation did not reveal its project'
  )
  const revealedRow = () => [...revealProject().querySelectorAll('.session-item')]
    .find((item) => item.getAttribute('data-session-file') === revealFile)
  await until(() => revealedRow()?.getClientRects().length > 0, 'The opened conversation row stayed hidden')
  passed.push('opening a conversation reveals its row in the sidebar')

  // The search dialog is keyboard-complete: ArrowDown moves into the results,
  // ArrowUp returns to the field, and Enter takes the top result.
  const searchTrigger = [...document.querySelectorAll('.sidebar__head-btn')]
    .find((button) => button.getAttribute('aria-label') === 'Search projects and conversations')
  searchTrigger?.click()
  const searchField = await until(
    () => document.querySelector('.search-dialog input'),
    'The search dialog did not open'
  )
  setInput.call(searchField, 'workspace')
  searchField.dispatchEvent(new Event('input', { bubbles: true }))
  const firstResult = await until(
    () => document.querySelector('[data-search-result]'),
    'The search dialog found no result for the workspace'
  )
  searchField.focus()
  searchField.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(() => document.activeElement === firstResult, 'ArrowDown did not enter the search results')
  firstResult.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(() => document.activeElement === searchField, 'ArrowUp did not return to the search field')
  searchField.focus()
  searchField.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => !document.querySelector('.search-dialog'), 'Enter did not open the top search result')
  passed.push('the conversation search opens its top result with Enter')

  // A toast that names an exported file also offers to open it.
  store.getState().showToast('Exported notes.md', 'info', undefined, 'C:/tmp/notes.md')
  const openAction = await until(
    () => [...document.querySelectorAll('.app-toast__action')].find((button) => button.textContent?.trim() === 'Open'),
    'An exported-file toast has no Open action'
  )
  check(openAction, 'An exported-file toast has no Open action')
  check(
    openAction.getAttribute('aria-label') === 'Open the exported file',
    'The Open action has no descriptive accessible label'
  )
  store.getState().clearToast()
  passed.push('a file toast offers to open what it names')

  // switch back so the harness screenshot stays in English for visual review.
  await store.getState().updateSettings({ language: 'zh-CN' })
  const chineseLabel = await until(() => {
    const button = document.querySelector('.btn-new-chat')
    return button?.textContent?.includes('新聊天') ? button : null
  }, 'The Chinese interface did not load')
  check(chineseLabel, 'The new-chat button kept its English label in the Chinese interface')
  store.getState().showToast('Nothing is staged. Stage a file or include unstaged changes.', 'error')
  await until(
    () => document.querySelector('.app-toast__text')?.textContent === '没有已暂存的更改。请先暂存文件，或勾选包含未暂存更改。',
    'A main-process message stayed English in the Chinese interface'
  )
  // A supervisor guard is the other half: it is thrown from the main process,
  // painted by the toast, and has no literal `t()` call behind it.
  store.getState().showToast('Pi is not running for this conversation.', 'error')
  await until(
    () => document.querySelector('.app-toast__text')?.textContent === '这个对话的 Pi 进程没有在运行。',
    'A supervisor message stayed English in the Chinese interface'
  )
  store.getState().clearToast()
  await store.getState().updateSettings({ language: 'en' })
  await until(() => document.querySelector('.btn-new-chat')?.textContent?.includes('New chat'), 'The English interface did not return')
  passed.push('the Chinese interface translates labels and the messages the main process sends')

  // The scheduled task list is a master-detail keyboard column: the arrows walk
  // the rows and select each one, exactly like a click.
  const workspaceId = store.getState().settings.activeWorkspaceId ?? store.getState().workspace?.id
  check(workspaceId, 'No active workspace for the scheduled task check')
  const scheduleAt = Date.now() + 24 * 60 * 60 * 1000
  const createdTasks = []
  for (const title of ['UI scheduled alpha', 'UI scheduled beta']) {
    const list = await window.pi.scheduledTasks.create({
      title,
      prompt: `Prompt for ${title}`,
      workspaceId,
      schedule: { kind: 'once', at: scheduleAt }
    })
    createdTasks.push(list.find((task) => task.title === title))
  }
  check(createdTasks.every(Boolean), 'The scheduled task fixtures were not created')
  // The foot button carries its chord in the tooltip, so find it by the row it
  // lives in rather than by an exact title.
  const scheduledTrigger = document.querySelector('.sidebar__scheduled-entry button')
  scheduledTrigger?.click()
  await until(
    () => document.querySelectorAll('.scheduled-task').length === 2,
    'The scheduled page did not list both tasks'
  )
  // The New task control is one dropdown with two doors: the form, and a chat
  // where Pi fills the task in. Opening it must not open either by itself.
  document.querySelector('.scheduled-tasks__new')?.click()
  const menuItems = await until(
    () => {
      const items = [...document.querySelectorAll('.popover [role="menuitem"]')]
      return items.length >= 2 ? items : null
    },
    'The New task menu did not open'
  )
  const conversationDoor = menuItems.find((item) => item.textContent?.includes('Create in conversation'))
  check(Boolean(conversationDoor), 'The New task menu has no conversation door')
  const directDoor = menuItems.find((item) => item.textContent?.includes('Create directly'))
  check(Boolean(directDoor), 'The New task menu has no direct door')
  check(
    !document.querySelector('.scheduled-detail'),
    'Opening the New task menu opened a form before a choice was made'
  )
  directDoor.click()
  // The form starts at its name field, not on the item that opened it.
  const taskTitleInput = await until(
    () => document.querySelector('.scheduled-detail__field input'),
    'The new task form did not open'
  )
  await until(
    () => document.activeElement === taskTitleInput,
    'The new task form did not focus its name field'
  )
  passed.push('a new scheduled task starts at its name')
  // A textarea that is not the composer keeps the app-wide chords too: Ctrl+N
  // while writing a task prompt used to leave the page and start a new chat.
  const taskPrompt = document.querySelector('.scheduled-tasks__prompt')
  check(taskPrompt, 'The new task form has no prompt field')
  taskPrompt.focus()
  const draftBeforePromptChord = store.getState().activeSessionFile ?? store.getState().draftId
  taskPrompt.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true })
  )
  await pause(250)
  check(
    Boolean(document.querySelector('.scheduled-tasks__prompt')),
    'Ctrl+N tore down the scheduled task form'
  )
  check(Boolean(document.querySelector('.scheduled-tasks__new')), 'Ctrl+N left the scheduled page')
  check(
    (store.getState().activeSessionFile ?? store.getState().draftId) === draftBeforePromptChord,
    'Ctrl+N started a new chat while a task prompt was being written'
  )
  passed.push('an app-wide shortcut stays out of a task prompt')
  ;[...document.querySelectorAll('.scheduled-detail__icon')]
    .find((button) => button.getAttribute('aria-label') === 'Close details')?.click()
  await until(() => !document.querySelector('.scheduled-detail'), 'The new task form did not close')
  const scheduledRows = [...document.querySelectorAll('.scheduled-task')]
  scheduledRows[0].focus()
  scheduledRows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(
    () => document.activeElement === scheduledRows[1] &&
      scheduledRows[1].getAttribute('data-selected') === 'true',
    'ArrowDown did not select the next scheduled task'
  )
  scheduledRows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await until(
    () => document.activeElement === scheduledRows[0] &&
      scheduledRows[0].getAttribute('data-selected') === 'true',
    'ArrowUp did not select the previous scheduled task'
  )
  passed.push('the scheduled task list walks with the arrow keys')
  // A controlled `type="search"` field does not clear itself on Escape: the
  // browser's native cancel never reaches React's state, so the old value is
  // painted straight back and the key looks inert.
  const scheduledSearch = document.querySelector('.scheduled-tasks__search-field input')
  check(scheduledSearch, 'The scheduled page lost its search field')
  scheduledSearch.focus()
  setInputValue(scheduledSearch, 'zz')
  await until(() => scheduledSearch.value === 'zz', 'The scheduled search did not take the typed text')
  scheduledSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => scheduledSearch.value === '', 'Escape did not clear the scheduled search')
  passed.push('Escape clears the scheduled search instead of doing nothing')
  for (const task of createdTasks) {
    if (task) await window.pi.scheduledTasks.remove(task.id)
  }
  scheduledTrigger?.click()
  await until(() => !document.querySelector('.scheduled-tasks'), 'The scheduled page did not close')

  // A new chat is a box to type in: creating one puts the caret there.
  document.querySelector('.sidebar__head-btn')?.focus()
  await store.getState().newChat()
  const composerInput = await until(
    () => document.querySelector('.main__body .composer__input'),
    'The new chat did not render its composer'
  )
  await until(
    () => document.activeElement === composerInput,
    'A new chat left the caret outside the composer'
  )
  passed.push('a new chat puts the caret in the composer')

  // An empty page offers the action that fills it, instead of naming a state
  // the reader cannot leave from there.
  const savedWorkspace = store.getState().workspace
  store.setState({ workspace: undefined })
  await openToolPage('files', 'Files')
  const openFromFiles = await until(
    () => document.querySelector('.drawer__empty .btn'),
    'The file page lost its open-project action'
  )
  check(
    openFromFiles.textContent?.includes('Open project'),
    'The file page empty action has no label'
  )
  store.setState({ workspace: savedWorkspace })
  passed.push('empty pages offer the action that fills them')

  // The first-run project list offers the way to its first project. The whole
  // view is emptied here (live rows included), then restored.
  const sidebarState = {
    items: store.getState().items,
    threads: store.getState().threads,
    draftId: store.getState().draftId,
    activeSessionFile: store.getState().activeSessionFile,
    sessions: store.getState().sessions,
    workspace: store.getState().workspace,
    settings: store.getState().settings
  }
  store.setState({
    items: [],
    threads: {},
    draftId: undefined,
    activeSessionFile: undefined,
    sessions: [],
    workspace: undefined,
    settings: {
      ...sidebarState.settings,
      workspaces: [],
      projectOrder: [],
      sidebarGroupBy: 'workspace'
    }
  })
  const sidebarEmptyAction = await until(
    () => document.querySelector('.sidebar__empty .sidebar__empty-action'),
    'The empty project list lost its open-project action'
  )
  check(
    sidebarEmptyAction.textContent?.includes('Open project'),
    'The empty project list action has no label'
  )
  store.setState(sidebarState)
  passed.push('the first-run project list offers the door')

  // A failed startup must not leave only Dismiss.
  await store.getState().newChat()
  store.setState({ error: 'UI bootstrap retry line' })
  const welcomeRetry = await until(
    () => document.querySelector('.welcome__error .btn'),
    'The welcome error lost its retry action'
  )
  check(
    welcomeRetry.textContent?.includes('Try again'),
    'The welcome retry action has no label'
  )
  store.getState().dismissError()
  await until(() => !document.querySelector('.welcome__error'), 'The welcome error did not dismiss')
  passed.push('a failed startup offers to be tried again')

  // Tab-strip focus, last: closing the panel's pages folds the task rail and
  // leaves the interface in a state no other check expects, so this runs after
  // everything else has been asserted.
  if (!visibleToolPanel()) document.querySelector('.shell__panel-toggle button').click()
  await until(visibleToolPanel, 'The tools panel did not open for the tab-focus check')
  const openPage = async (label) => {
    if (!document.querySelector('.tool-start')) {
      document.querySelector('.tool-panel__new-tab').click()
      await until(() => document.querySelector('.tool-start'), `A new page tab did not show the start page (${label})`)
    }
    const card = [...document.querySelectorAll('.tool-start .tool-menu__card')].find(
      (node) => node.textContent?.includes(label)
    )
    check(card, `The start page has no ${label} entry`)
    card.click()
    await pause(80)
  }
  await openPage('Canvas')
  await openPage('Files')
  const pageShell = (label) => [...document.querySelectorAll('.tool-panel__tab-shell')].find(
    (shell) => shell.querySelector('.tool-panel__tab-label')?.textContent?.includes(label)
  )
  check(pageShell('Canvas') && pageShell('Files'), 'The two page tabs are not both in the strip')
  // The close button of a background page is its own Tab stop: it goes away
  // with the tab, so the tab that takes its place has to take the keyboard.
  const tabButtonsBefore = [...document.querySelectorAll('.tool-panel__tab')]
  const backgroundIndex = tabButtonsBefore.indexOf(pageShell('Canvas').querySelector('.tool-panel__tab'))
  const backgroundClose = pageShell('Canvas').querySelector('.tool-panel__tab-close')
  backgroundClose.focus()
  backgroundClose.click()
  const landedTab = await until(() => {
    const active = document.activeElement
    return active instanceof HTMLElement && active.getAttribute('role') === 'tab' ? active : null
  }, 'Closing a background page tab left the keyboard outside the strip')
  check(landedTab.closest('.tool-panel__tab-scroll'), 'The keyboard landed outside the panel tab strip')
  const tabButtonsAfter = [...document.querySelectorAll('.tool-panel__tab')]
  check(
    landedTab === tabButtonsAfter[Math.min(backgroundIndex, tabButtonsAfter.length - 1)],
    'The keyboard did not land on the page tab that took the closed one\'s place'
  )
  // The page strip hides its scrollbar too. Pages added past its edge must
  // follow into view — the body switched — and the `+` must stay reachable.
  for (let index = 0; index < 3; index += 1) {
    document.querySelector('.tool-panel__tab-scroll .tool-panel__new-tab').click()
    await pause(80)
  }
  await pause(200)
  const pageStrip = document.querySelector('.tool-panel__tab-scroll')
  const pageTabs = [...pageStrip.querySelectorAll('[role="tab"]')]
  const activePage = pageStrip.querySelector('[role="tab"][aria-selected="true"]')
  check(
    activePage === pageTabs.at(-1),
    'The new page tab was not selected: the active page snapped back to an older blank tab, so the + looked like it did nothing'
  )
  check(
    pageStrip.scrollWidth > pageStrip.clientWidth + 1,
    'The page strip did not overflow, so the visibility check proves nothing'
  )
  const pageStripBox = pageStrip.getBoundingClientRect()
  const shownPage = activePage.getBoundingClientRect()
  const pagePlus = pageStrip.querySelector('.tool-panel__new-tab').getBoundingClientRect()
  check(
    shownPage.left >= pageStripBox.left - 1 && shownPage.right <= pageStripBox.right + 1,
    `The active page tab stayed scrolled out of its strip: ${JSON.stringify({ tab: shownPage.right, strip: pageStripBox.right })}`
  )
  check(
    pagePlus.left >= pageStripBox.left - 1 && pagePlus.right <= pageStripBox.right + 1,
    'The new-page button scrolled out of its strip'
  )
  check(
    shownPage.right <= pagePlus.left + 1,
    'The new-page button covers the active page tab instead of sitting beside it'
  )
  passed.push('the page strip selects the page just opened and keeps it in view')
  // Closing the last page removes every control in the panel and folds it; the
  // corner toggle is the door back in, so it takes the keyboard.
  for (let guard = 0; guard < 12 && visibleToolPanel(); guard += 1) {
    const closeButton =
      document.querySelector('.tool-panel__tab-shell[data-active="true"] .tool-panel__tab-close') ??
      document.querySelector('.tool-panel__tab-shell .tool-panel__tab-close')
    if (!closeButton) break
    closeButton.focus()
    closeButton.click()
    await pause(40)
  }
  await until(() => !visibleToolPanel(), 'Closing the last page did not fold the panel')
  const focusAfterFold = await until(() => {
    const active = document.activeElement
    return active instanceof HTMLElement && active.closest('.shell__panel-toggle') ? active : null
  }, 'Closing the last page left the keyboard on the document instead of the corner toggle')
  check(
    focusAfterFold === document.querySelector('.shell__panel-toggle button'),
    'The keyboard did not return to the panel toggle'
  )
  passed.push('closing a tab keeps the keyboard in its strip, and closing the last page returns it to the panel toggle')

  // The command palette is long — 21 app commands before any skill or extension
  // adds one — and it only honoured Up/Down. Home/End jump, the page keys move
  // by the rows the list shows, and the focus stays in the box.
  const paletteInput = await until(
    () => document.querySelector('.composer__input'),
    'The composer input is missing'
  )
  // A programmatic value leaves the caret at 0, which is not where a typing
  // reader's caret is; the box reads the caret from the event it gets.
  const typeIntoBox = (value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      .set.call(paletteInput, value)
    paletteInput.setSelectionRange(value.length, value.length)
    paletteInput.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const pressInBox = (key) =>
    paletteInput.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  // The composer closes its palette whenever the conversation key changes under
  // it — a draft becomes a session file the moment Pi writes one, and that rekey
  // arrives on its own schedule. Typing the slash just before it lands made the
  // palette vanish between the open and the End key, which read as "End did not
  // reach the last command". Wait for the key to stay put, and walk the palette
  // again from the top if it moves anyway.
  const conversationKey = () => {
    const state = store.getState()
    return state.activeSessionFile ?? state.draftId ?? ''
  }
  const keyIsSteady = async (steps = 16) => {
    let current = conversationKey()
    for (let step = 0; step < steps; step += 1) {
      await pause(200)
      const next = conversationKey()
      if (next === current) return true
      current = next
    }
    return false
  }
  const paletteState = () => {
    const open = document.querySelector('.palette')
    const rows = open ? [...open.querySelectorAll('[role="option"]')] : []
    const active = open?.querySelector('[role="option"][data-active="true"]') ?? null
    return {
      open: Boolean(open),
      rows: rows.length,
      activeIndex: rows.indexOf(active),
      key: conversationKey(),
      value: paletteInput.value
    }
  }
  const walkPalette = async () => {
    typeIntoBox('')
    await pause(30)
    paletteInput.focus()
    typeIntoBox('/')
    const palette = await until(() => document.querySelector('.palette'), 'The command palette did not open')
    const paletteOptions = () => [...palette.querySelectorAll('[role="option"]')]
    const activePalette = () => palette.querySelector('[role="option"][data-active="true"]')
    const stillOpen = () => Boolean(document.querySelector('.palette')) && palette.isConnected
    check(paletteOptions().length > 4, 'The palette has too few commands to walk')
    pressInBox('End')
    await until(
      () => stillOpen() && activePalette() === paletteOptions().at(-1),
      `End did not reach the last command ${JSON.stringify(paletteState())}`
    )
    check(
      document.activeElement === paletteInput,
      'Walking the palette took the focus out of the input box'
    )
    pressInBox('Home')
    await until(
      () => stillOpen() && activePalette() === paletteOptions()[0],
      `Home did not return to the first command ${JSON.stringify(paletteState())}`
    )
    pressInBox('PageDown')
    await until(
      () => stillOpen() && activePalette() !== paletteOptions()[0],
      `PageDown did not move down a page ${JSON.stringify(paletteState())}`
    )
    pressInBox('PageUp')
    await until(
      () => stillOpen() && activePalette() === paletteOptions()[0],
      `PageUp did not come back a page ${JSON.stringify(paletteState())}`
    )
    pressInBox('ArrowUp')
    await until(
      () => stillOpen() && activePalette() === paletteOptions().at(-1),
      `ArrowUp did not wrap to the last command ${JSON.stringify(paletteState())}`
    )
    pressInBox('Escape')
    await until(() => !document.querySelector('.palette'), 'Escape did not close the palette')
  }
  await keyIsSteady()
  let paletteWalked = false
  for (let attempt = 1; attempt <= 3 && !paletteWalked; attempt += 1) {
    try {
      await walkPalette()
      paletteWalked = true
    } catch (error) {
      if (attempt === 3) throw error
      await keyIsSteady()
    }
  }

  // The rows are not Tab stops: the box is the combobox and names the active
  // row with `aria-activedescendant`. Shift+Tab leaves the box instead of
  // accepting the row it happens to point at; plain Tab still accepts it.
  // The palette only re-derives from a changed text, so the field goes empty
  // before the slash goes back in.
  typeIntoBox('')
  await pause(40)
  typeIntoBox('/')
  const reopenedPalette = await until(
    () => document.querySelector('.palette'),
    'The palette did not reopen'
  )
  check(
    [...reopenedPalette.querySelectorAll('[role="option"]')].every((option) => option.tabIndex === -1),
    'A palette row is a Tab stop of its own'
  )
  paletteInput.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })
  )
  await until(() => !document.querySelector('.palette'), 'Shift+Tab did not leave the palette')
  check(
    paletteInput.value === '/',
    `Shift+Tab accepted the highlighted command instead of leaving: ${JSON.stringify(paletteInput.value)}`
  )

  // A partial name, not a whole one: a complete `/compact` is recognized on
  // input and becomes a command chip before the palette can offer it.
  typeIntoBox('/comp')
  await until(() => document.querySelector('.palette'), 'The filtered palette did not open')
  // The box is the combobox and names the list it controls and the option it
  // highlights; the rows themselves are not Tab stops.
  const composerCombo = document.querySelector('.composer__input')
  const composerPalette = document.querySelector('.palette[role="listbox"]')
  check(
    composerPalette && composerCombo.getAttribute('aria-controls') === composerPalette.id,
    'The composer does not name the command list it controls'
  )
  const composerActiveId = composerCombo.getAttribute('aria-activedescendant')
  const composerActive = composerActiveId ? document.getElementById(composerActiveId) : null
  check(
    composerActive &&
      composerActive.getAttribute('role') === 'option' &&
      composerPalette.contains(composerActive),
    'The composer active command is not an option in its list'
  )
  paletteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  const commandChip = await until(
    () => document.querySelector('.composer__command'),
    'Tab did not accept the highlighted command'
  )
  check(
    (commandChip.textContent ?? '').toLowerCase().includes('compact'),
    'Tab accepted a different command'
  )
  await until(() => !document.querySelector('.palette'), 'Accepting a command left the palette open')
  // The first Backspace selects the chip and the second removes it; the two
  // presses are separate events, so the state between them has to commit.
  pressInBox('Backspace')
  await pause(60)
  pressInBox('Backspace')
  await until(() => !document.querySelector('.composer__command'), 'The command chip did not clear')
  typeIntoBox('')
  check(
    composerCombo.getAttribute('aria-expanded') === 'false',
    'The composer stayed expanded after its list closed'
  )
  check(
    !composerCombo.hasAttribute('aria-controls') && !composerCombo.hasAttribute('aria-activedescendant'),
    'The composer still names a list or an option that is closed'
  )

  passed.push('the command palette walks with Home, End and the page keys, and Shift+Tab leaves the box')

  // The launcher's shortcut hints are 12px text. On the highlighted row the
  // tertiary token measured 3.84:1, so the active row steps up to secondary;
  // this measures the rendered colours rather than trusting the token table.
  window.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true })
  )
  const launcher = await until(() => document.querySelector('.launcher'), 'The command palette did not open')
  await pause(250)
  const activeHint =
    launcher.querySelector('.launcher__item[data-active="true"] .launcher__hint') ??
    launcher.querySelector('.launcher__hint')
  check(activeHint, 'The launcher shows no shortcut hint to measure')
  check(
    activeHint.closest('.launcher__item')?.getAttribute('data-active') === 'true',
    'The launcher hint is not on the row the keyboard is on'
  )
  const parseRgb = (value) => {
    const parts = (value.match(/rgba?\(([^)]+)\)/) ?? ['', ''])[1]
      .split(',')
      .map((part) => Number(part.trim()))
    return parts.length >= 3 && parts.every((part) => !Number.isNaN(part))
      ? { r: parts[0], g: parts[1], b: parts[2] }
      : null
  }
  const relativeLuminance = ({ r, g, b }) => {
    const channel = (value) => {
      const v = value / 255
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
  }
  const contrastRatio = (fg, bg) => {
    const a = relativeLuminance(fg)
    const b = relativeLuminance(bg)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }
  const hintFg = parseRgb(getComputedStyle(activeHint).color)
  const hintBg = parseRgb(getComputedStyle(activeHint.closest('.launcher__item')).backgroundColor)
  check(hintFg && hintBg, 'The launcher hint colours could not be read')
  const hintRatio = hintFg && hintBg ? contrastRatio(hintFg, hintBg) : 0
  check(hintRatio >= 4.5, 'The highlighted launcher hint reads ' + hintRatio.toFixed(2) + ':1')
  // The launcher is one combobox over one listbox: the listbox is named, every
  // option says whether it is selected, and the active descendant is an option
  // inside that same listbox.
  const launcherList = launcher.querySelector('[role="listbox"]')
  check(launcherList, 'The launcher does not expose a listbox')
  check(
    Boolean(launcherList.getAttribute('aria-label') || launcherList.getAttribute('aria-labelledby')),
    'The launcher listbox has no accessible name'
  )
  const launcherOptions = [...launcherList.querySelectorAll('[role="option"]')]
  check(launcherOptions.length > 0, 'The launcher listbox has no options')
  check(
    launcherOptions.every((option) => option.hasAttribute('aria-selected')),
    'A launcher option does not say whether it is selected'
  )
  const launcherField = launcher.querySelector('[role="combobox"]')
  const launcherActiveId = launcherField?.getAttribute('aria-activedescendant')
  if (launcherActiveId) {
    const activeOption = document.getElementById(launcherActiveId)
    check(
      activeOption && launcherList.contains(activeOption) && activeOption.getAttribute('role') === 'option',
      'The launcher active descendant is not an option in its listbox'
    )
  }
  document.activeElement?.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  )
  await until(() => !document.querySelector('.launcher'), 'Escape did not close the command palette')
  passed.push('the launcher keeps its shortcut hints readable on the highlighted row')

  // A draft belongs to its conversation, not to the window: switching away and
  // back has to bring the text into the box again.
  const draftTargets = store.getState().sessions
    .filter((session) => session.messageCount > 0)
    .slice(0, 2)
  check(draftTargets.length === 2, 'Two conversations are needed for the draft switch check')
  const openDraftBox = async (session) => {
    await store.getState().selectSession(session)
    return until(
      () => document.querySelector('.composer__input'),
      'The composer did not render after switching conversations'
    )
  }
  const setDraft = (box, value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, value)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const draftText = 'draft kept by its conversation'
  const draftBox = await openDraftBox(draftTargets[0])
  setDraft(draftBox, draftText)
  await pause(250)
  // Attachments belong to the draft too: a chip and a picture have to come back
  // with the text, or a draft silently loses half of what was attached.
  const draftKeyNow = store.getState().draftId ?? store.getState().activeSessionFile
  store.getState().updateDraft(draftKeyNow, (draft) => ({
    ...draft,
    files: [{ id: 'draft-file', path: 'C:/workspace/draft-file.md', name: 'draft-file.md' }],
    images: [{
      id: 'draft-image',
      type: 'image',
      name: 'draft.png',
      bytes: 3,
      data: 'YWJj',
      mimeType: 'image/png'
    }]
  }))
  await until(
    () => document.querySelector('.composer__file-name')?.textContent === 'draft-file.md',
    'The draft file chip did not render'
  )
  check(
    document.querySelectorAll('.composer__attachment').length === 1,
    'The draft image did not render'
  )
  await openDraftBox(draftTargets[1])
  await pause(250)
  check(
    document.querySelector('.composer__input')?.value !== draftText,
    'The draft followed the reader into another conversation'
  )
  await openDraftBox(draftTargets[0])
  const restoredDraftBox = await until(
    () => {
      const box = document.querySelector('.composer__input')
      return box && box.value === draftText ? box : null
    },
    'The draft did not come back with its conversation'
  )
  await until(
    () => document.querySelector('.composer__file-name')?.textContent === 'draft-file.md',
    'The draft file chip did not come back with its conversation'
  )
  check(
    document.querySelectorAll('.composer__attachment').length === 1,
    'The draft image did not come back with its conversation'
  )
  setDraft(restoredDraftBox, '')
  store.getState().updateDraft(draftKeyNow, { files: [], images: [] })
  await pause(250)
  passed.push('a draft belongs to its conversation and comes back with it')

  // The `@` list did not search at all when no project is open; the old line
  // blamed the file name anyway.
  const workspaceBeforeMention = store.getState().workspace
  store.setState({ workspace: undefined })
  await pause(80)
  // A workspace change can remount the box, so this block types into whichever
  // input is on screen rather than the node captured above.
  const liveComposerInput = () => document.querySelector('.composer__input')
  const typeMention = (value) => {
    const input = liveComposerInput()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value)
    input.setSelectionRange(value.length, value.length)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  typeMention('@')
  const mentionList = await until(() => document.querySelector('.mention'), 'The file list did not open')
  const mentionEmpty = await until(
    () => mentionList.querySelector('.mention__empty'),
    'The projectless file list has no explanation'
  )
  check(
    (mentionEmpty.textContent ?? '').includes('Open a project'),
    `The projectless @ list blames the file name: ${JSON.stringify(mentionEmpty.textContent)}`
  )
  store.setState({ workspace: workspaceBeforeMention })
  await pause(80)
  // The @ list is the second popup of the composer's combobox: it must name the
  // list it controls and the file it highlights, and both must live in the DOM.
  typeMention('@no')
  const mentionPopup = await until(
    () => document.querySelector('.mention[role="listbox"]'),
    'The @ list did not reopen with a project'
  )
  await until(
    () => document.querySelector('.mention [role="option"]'),
    'The @ list did not find a file to highlight'
  )
  const mentionCombo = document.querySelector('.composer__input')
  check(
    mentionCombo.getAttribute('aria-controls') === mentionPopup.id,
    'The composer does not name the file list it controls'
  )
  const mentionActiveId = mentionCombo.getAttribute('aria-activedescendant')
  const mentionActive = mentionActiveId ? document.getElementById(mentionActiveId) : null
  check(
    mentionActive &&
      mentionActive.getAttribute('role') === 'option' &&
      mentionPopup.contains(mentionActive),
    'The composer active file is not an option in its list'
  )
  // A query over the search limit never ran either; the line says so instead of
  // reporting an empty result.
  typeMention('@' + 'x'.repeat(520))
  const longQueryEmpty = await until(
    () => document.querySelector('.mention__empty'),
    'The over-long query has no explanation'
  )
  check(
    (longQueryEmpty.textContent ?? '').includes('too long'),
    `The over-long @ query blames the file name: ${JSON.stringify(longQueryEmpty.textContent)}`
  )
  typeMention('')
  passed.push('the @ list names why it has no rows instead of blaming the file name')

  return passed
}

const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (key.startsWith('PI_DESKTOP_')) delete env[key]
}
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
Object.assign(env, {
  PI_DESKTOP_SCREENSHOT: path.join(output, 'renderer.png'),
  PI_DESKTOP_USER_DATA: profile,
  PI_DESKTOP_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: path.join(agent, 'sessions'),
  PI_DESKTOP_UI_SIZE: UI_SIZE,
  PI_DESKTOP_SCREENSHOT_DELAY: '1000',
  PI_DESKTOP_EVAL_DELAY: '100',
  PI_DESKTOP_RPC_TRACE: '0',
  PI_DESKTOP_EVAL: `(${checkRenderer.toString()})(${JSON.stringify(markerFile)}, ${JSON.stringify(nestedWorkspace)}, ${JSON.stringify(workspace)}, ${JSON.stringify(goalFixture)}, ${JSON.stringify(thinkingFixture)}, ${JSON.stringify(backgroundFixture)}, ${JSON.stringify(planFixture)}, ${JSON.stringify(questionFixture)})`
})
try {
  console.log(`Measuring the renderer in a ${UI_SIZE} window.`)
  const { stdout, stderr } = await promisify(execFile)(require('electron'), [root], {
    cwd: root, env, windowsHide: true, timeout: 180000, maxBuffer: 2 * 1024 * 1024
  })
  const rendererErrors = stdout.split(/\r?\n/).filter((line) => line.includes('[pi-desktop] renderer error:'))
  assert.deepEqual(rendererErrors, [], `Renderer console errors:\n${rendererErrors.join('\n')}`)
  assert.doesNotMatch(`${stdout}\n${stderr}`, /Ancestor with aria-hidden: <aside\.tool-panel>/, 'Closing the tools panel hid an element while its terminal was focused')
  const match = /\[pi-desktop\] eval result: (.+)/.exec(stdout)
  assert.ok(match, `Renderer regressions failed:\n${stdout}\n${stderr}\nRequests: ${JSON.stringify(requests)}`)
  const passed = JSON.parse(match[1])
  if (passed.length !== (process.platform === 'win32' ? 97 : 91)) {
    console.log(`PASSED_COUNT ${passed.length} ${JSON.stringify(passed)}`)
  }
  // 97 on Windows / 91 elsewhere, including the one-time goal check.
  // The Images page retired in favour of Canvas: its strip-walk and retry
  // checks are gone and Canvas keeps the picture-strip keyboard walk.
  // The Subagents page retired from the side panel
  // (a child now opens in the conversation area), so the catalog check it carried
  // is gone and the remaining rail checks above are the same ones. The composer
  // adds one platform-neutral check: the round button is the only stop control.
  // The context bar adds the one that its fill is split into the legend colours.
  // The new-chat rail adds one: a chat with nothing sent draws neither the rail
  // nor its title-bar door, while a conversation with an item draws both.
  // The conversation search adds two more: it walks repeated matches and an
  // interjection in a folded history.
  // The long code fence adds one: it folds after twenty lines and opens on request.
  // The turn head adds one: the run summary sits under the prompt and heads the
  // answer.
  // The file viewer's bar adds one: the size follows the name and the open
  // split is the bar's last control, with the document's preview toggle.
  // Windows adds the seven terminal checks, which the ConPTY-only block below
  // runs (`process.platform` is not available in the renderer).
  assert.equal(passed.length, process.platform === 'win32' ? 97 : 91)
  assert.deepEqual(questionRequests, { normal: 2, plan: 2, cancel: 1, custom: 2 })
  assert.equal(existsSync(path.join(workspace, questionFixture.prematureFile)), false, 'Pi wrote a file from the question batch')
  assert.deepEqual(planRequests, { original: 1, revision: 1, implementation: 2 })
  assert.equal(readFileSync(path.join(workspace, planFixture.file), 'utf8'), planFixture.result)
  if (process.platform === 'win32') {
    // ConPTY may redraw old output on resize; the file counts actual executions.
    assert.equal(readFileSync(markerFile, 'utf8').trim().split(/\r?\n/).length, 2, 'Terminal replayed a request')
    assert.equal(readFileSync(path.join(nestedWorkspace, 'terminal-scope-marker.txt'), 'utf8').trim(), 'scoped')
    assert.equal(existsSync(path.join(workspace, 'terminal-scope-marker.txt')), false, 'The previous project received a terminal command')
  }
  for (const name of passed) console.log(`PASS ${name}`)
} finally {
  fixture.closeAllConnections()
  await new Promise((resolve) => fixture.close(resolve))
  assert.equal(path.dirname(profile), output)
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (error) {
    // A file the app still holds must not replace the result of the run with a
    // cleanup error: the profile is a throwaway folder under output/.
    console.warn(`[ui-regressions] could not remove the throwaway profile: ${error.message}`)
  }
}
