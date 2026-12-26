/** Run after npm run build. No prompts leave the isolated renderer. */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const electron = createRequire(import.meta.url)('electron')
const profile = mkdtempSync(path.join(tmpdir(), 'pi-input-'))
const workspace = path.join(profile, 'workspace')
const agent = path.join(profile, 'agent')

async function probe() {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
  const store = window.__piDesktopStore
  const box = document.querySelector('.composer__input')
  const key = store.getState().draftId
  const draft = () => store.getState().drafts[key]
  if (!box || !key) throw new Error('No writable draft')
  const replace = (value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, value)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const median = (samples) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]
  const results = []
  box.focus()
  for (const lines of [2, 1001, 10001]) {
    const text = '检查日志\n' + 'worker 12 | task finished in 35 ms\n'.repeat(lines - 2) + '请分析'
    replace(text)
    await frame()
    await frame()
    const insert = []
    const erase = []
    const frames = []
    for (let i = 0; i < 15; i++) {
      for (const op of ['insertText', 'delete']) {
        const start = performance.now()
        document.execCommand(op, false, op === 'insertText' ? '字' : '')
        const ms = performance.now() - start
        await frame()
        if (i > 1) {
          frames.push(performance.now() - start)
          ;(op === 'insertText' ? insert : erase).push(ms)
        }
        const expected = op === 'insertText' ? text + '字' : text
        if (box.value !== expected || draft()?.text !== expected) throw new Error('Lost edit in ' + op)
      }
    }
    if (lines > 5 && (box.scrollHeight - box.clientHeight - box.scrollTop > 2 ||
        box.clientHeight > Math.ceil(parseFloat(getComputedStyle(box).maxHeight)))) {
      throw new Error('Long draft no longer capped or caret scrolled out of view')
    }
    results.push({ lines, characters: text.length, insertMs: median(insert), deleteMs: median(erase),
      toFrameMs: median(frames), height: box.clientHeight })
  }
  await new Promise((resolve) => setTimeout(resolve, 600))
  const saved = JSON.parse(localStorage.getItem('pi-desktop.composer-drafts.v1'))
  if (saved?.drafts[key]?.text !== box.value) throw new Error('Saved draft is stale')
  if (box.defaultValue.length) throw new Error('Typing copied the draft to defaultValue')
  // A replacement inside a long draft must leave the caret at that edit.
  box.setSelectionRange(1, 3)
  document.execCommand('insertText', false, '中')
  await frame()
  if (box.selectionStart !== 2 || box.selectionEnd !== 2 || box.value !== draft()?.text ||
      !box.value.startsWith('检中志')) throw new Error('Selection replacement moved the caret')
  store.getState().clearDraft(key)
  await frame()
  if (box.value) throw new Error('Clearing a draft left stale text')
  store.setState({ commands: [{ source: 'app', name: 'image' }] })
  await frame()
  replace('/image off')
  await frame()
  if (box.value || draft()?.text) throw new Error('An empty command left its token in the box')
  store.getState().updateDraft(key, { text: '', history: ['历史草稿'] })
  await frame()
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await frame()
  if (box.value !== '历史草稿' || draft()?.text !== box.value) throw new Error('History did not restore')
  const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })
  box.dispatchEvent(composingEnter)
  await frame()
  if (box.value !== '历史草稿' || store.getState().isStreaming) throw new Error('IME Enter submitted the draft')
  replace('正文\n@"C:/test folder/文档.txt"\n结尾')
  await frame()
  await frame()
  if (box.value !== '正文\n结尾' || draft()?.files?.[0]?.path !== 'C:/test folder/文档.txt') {
    throw new Error('Pasted file was not lifted')
  }
  replace('短句')
  await frame()
  if (box.clientHeight >= results[2].height) throw new Error('Box failed to shrink')
  const other = 'draft:input-check'
  store.getState().updateDraft(other, { text: '另一条草稿' })
  store.setState({ draftId: other })
  await frame()
  if (document.querySelector('.composer__input')?.value !== '另一条草稿') throw new Error('Draft switch failed')
  store.setState({ draftId: key })
  await frame()
  if (document.querySelector('.composer__input')?.value !== '短句') throw new Error('Original draft lost')
  return results
}

try {
  mkdirSync(workspace)
  mkdirSync(agent)
  const { stdout, stderr } = await promisify(execFile)(electron, [root], {
    cwd: root,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      PI_DESKTOP_PROMPT: undefined,
      PI_DESKTOP_DEV: '1',
      PI_DESKTOP_USER_DATA: profile,
      PI_DESKTOP_WORKSPACE: workspace,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: path.join(agent, 'sessions'),
      PI_DESKTOP_SCREENSHOT: path.join(profile, 'input.png'),
      PI_DESKTOP_SCREENSHOT_DELAY: '3000',
      PI_DESKTOP_EVAL: `(${probe.toString()})()`
    },
    windowsHide: true,
    timeout: 120000
  })
  const match = /\[pi-desktop\] eval result: (.*)/.exec(stdout)
  if (!match) throw new Error((stdout + stderr).slice(-1500))
  console.log(match[1])
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
