import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  classifyPullRequestFailure,
  GH_PR_ARGS,
  GH_TIMEOUT_MS,
  ghEnvironment,
  isNoPullRequestError,
  parsePullRequestJson,
  readPullRequest
} from '../src/main/pull-request'
import { pullRequestKeyOf, pullRequestStateOf } from '../src/renderer/src/lib/pull-request'
import type {
  GitPullRequestReading,
  GitStatus,
  Workspace
} from '../src/shared/types'

const root = (...parts: string[]): string => path.resolve(process.cwd(), ...parts)
const read = (...parts: string[]): string => readFileSync(root(...parts), 'utf8')

test('gh pr view JSON becomes the pull request the chip prints', () => {
  const open = parsePullRequestJson(JSON.stringify({
    number: 42,
    title: 'Show the pull request a branch belongs to',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/example/repo/pull/42',
    headRefName: 'feature/pr-chip',
    baseRefName: 'main'
  }))
  assert.deepEqual(open, {
    number: 42,
    title: 'Show the pull request a branch belongs to',
    state: 'open',
    isDraft: false,
    url: 'https://github.com/example/repo/pull/42',
    headBranch: 'feature/pr-chip',
    baseBranch: 'main'
  })

  // GitHub's own state word is the whole merged/closed distinction.
  assert.equal(
    parsePullRequestJson(JSON.stringify({ number: 7, title: 'Merged', state: 'MERGED', isDraft: false, url: 'https://github.com/example/repo/pull/7' }))?.state,
    'merged'
  )
  assert.equal(
    parsePullRequestJson(JSON.stringify({ number: 8, title: 'Closed', state: 'CLOSED', isDraft: false, url: 'https://github.com/example/repo/pull/8' }))?.state,
    'closed'
  )
  // A draft is open on GitHub; the chip reads it as a draft until it closes.
  const draft = parsePullRequestJson(JSON.stringify({
    number: 9,
    title: 'Still writing',
    state: 'OPEN',
    isDraft: true,
    url: 'https://github.com/example/repo/pull/9'
  }))
  assert.ok(draft)
  assert.equal(pullRequestStateOf(draft), 'draft')
  assert.equal(pullRequestStateOf({ state: 'closed', isDraft: true }), 'closed')
})

test('a reading the chip would have to guess at is refused', () => {
  assert.equal(parsePullRequestJson('not json'), null)
  assert.equal(parsePullRequestJson('[]'), null)
  // No number, no state, or a URL that is not an http(s) page is not a chip.
  assert.equal(parsePullRequestJson(JSON.stringify({ title: 'x', state: 'OPEN', url: 'https://github.com/e/r/pull/1' })), null)
  assert.equal(parsePullRequestJson(JSON.stringify({ number: 1, title: 'x', state: 'DRAFT', url: 'https://github.com/e/r/pull/1' })), null)
  assert.equal(parsePullRequestJson(JSON.stringify({ number: 1, title: 'x', state: 'OPEN', url: 'javascript:alert(1)' })), null)
  assert.equal(parsePullRequestJson(JSON.stringify({ number: 0, title: 'x', state: 'OPEN', url: 'https://github.com/e/r/pull/0' })), null)
})

test('the probe tells a branch with no pull request apart from a broken machine', () => {
  assert.equal(isNoPullRequestError('no pull requests found for branch "feature"'), true)
  assert.equal(isNoPullRequestError('no open pull requests'), true)
  assert.equal(isNoPullRequestError('gh: Not Found (HTTP 404)'), false)

  assert.deepEqual(
    classifyPullRequestFailure(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })),
    { reason: 'gh-missing' }
  )
  assert.deepEqual(
    classifyPullRequestFailure({
      stderr: 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.'
    }),
    { reason: 'not-authenticated' }
  )
  assert.deepEqual(
    classifyPullRequestFailure({ stderr: 'none of the defined remotes is a GitHub remote' }),
    { reason: 'not-github' }
  )
  const unknown = classifyPullRequestFailure({ stderr: 'HTTP 502: Bad Gateway' })
  assert.equal(unknown.reason, 'error')
  assert.match(unknown.error ?? '', /HTTP 502/)
  const timeout = classifyPullRequestFailure({ killed: true })
  assert.equal(timeout.reason, 'error')
  assert.match(timeout.error ?? '', /timed out/)
})

test('the probe starts gh in the workspace, with a guarded environment', async () => {
  const calls: { args: string[]; options: { cwd: string; timeout: number; env: NodeJS.ProcessEnv } }[] = []
  const reading = await readPullRequest(process.cwd(), 'main', async (args, options) => {
    calls.push({ args, options })
    return {
      stdout: JSON.stringify({
        number: 7,
        title: 'Merged on GitHub',
        state: 'MERGED',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/7',
        headRefName: 'main'
      })
    }
  })
  assert.equal(reading.status, 'found')
  assert.equal(reading.pullRequest?.state, 'merged')
  assert.deepEqual(calls[0].args, [...GH_PR_ARGS])
  assert.equal(calls[0].options.cwd, process.cwd())
  assert.equal(calls[0].options.timeout, GH_TIMEOUT_MS)
  assert.equal(calls[0].options.env.GH_PROMPT_DISABLED, '1')
  assert.equal(calls[0].options.env.GH_NO_UPDATE_NOTIFIER, '1')
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(Object.keys(calls[0].options.env).some((key) => key.toUpperCase() === 'GH_REPO'), false)
})

test('ghEnvironment removes every spelling of GH_REPO and keeps the rest', () => {
  const env = ghEnvironment({ PATH: 'C:/bin', gh_repo: 'evil/one', GH_REPO: 'evil/two', HOME: 'C:/home' })
  assert.equal(env.PATH, 'C:/bin')
  assert.equal(env.HOME, 'C:/home')
  assert.equal(Object.keys(env).some((key) => key.toUpperCase() === 'GH_REPO'), false)
  assert.equal(env.GH_PROMPT_DISABLED, '1')
})

test('the probe reads no PR, a missing CLI and a missing folder as quiet readings', async () => {
  const noPr = await readPullRequest(process.cwd(), 'no-pr-branch', async () => {
    throw Object.assign(new Error('no pull requests found for branch "no-pr-branch"'), {
      stderr: 'no pull requests found for branch "no-pr-branch"'
    })
  })
  assert.equal(noPr.status, 'none')

  const noCli = await readPullRequest(process.cwd(), 'no-cli-branch', async () => {
    throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
  })
  assert.equal(noCli.status, 'unavailable')
  assert.equal(noCli.reason, 'gh-missing')

  const missingFolder = await readPullRequest(
    path.join(process.cwd(), '.missing-project-folder'),
    'main',
    async () => {
      throw new Error('the folder check should answer first')
    }
  )
  assert.equal(missingFolder.status, 'unavailable')
  assert.match(missingFolder.error ?? '', /not available/)
})

test('a pull request for another head branch is not this branch’s reading', async () => {
  const reading = await readPullRequest(process.cwd(), 'feature/mine', async () => ({
    stdout: JSON.stringify({
      number: 9,
      title: 'Somebody else',
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/example/repo/pull/9',
      headRefName: 'feature/theirs'
    })
  }))
  assert.equal(reading.status, 'none')
})

test('an answer without a head branch cannot be shown to belong to this branch', async () => {
  const reading = await readPullRequest(process.cwd(), 'feature/mine', async () => ({
    stdout: JSON.stringify({
      number: 10,
      title: 'Unknown branch',
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/example/repo/pull/10'
    })
  }))
  assert.equal(reading.status, 'none')
})

test('a reading belongs to one workspace branch, and a draft is its own state', () => {
  assert.equal(pullRequestKeyOf('C:/project', 'main'), 'C:/project\u0000main')
  assert.notEqual(pullRequestKeyOf('C:/project', 'main'), pullRequestKeyOf('C:/project', 'feature'))
  assert.notEqual(pullRequestKeyOf('C:/one', 'main'), pullRequestKeyOf('C:/two', 'main'))
  assert.equal(pullRequestKeyOf(undefined, undefined), '\u0000')
})

test('the probe runs in the verified workspace and answers the bridge', () => {
  const main = read('src', 'main', 'ipc.ts')
  assert.match(main, /import \{ readPullRequest \} from '\.\/pull-request'/)
  assert.match(main, /ipcMain\.handle\('git:pullRequest'/)
  assert.match(main, /readPullRequest\(\s*gitWorkspaceRoot\(context, expectedRoot\)/)

  const bridge = read('src', 'preload', 'index.ts')
  assert.match(bridge, /ipcRenderer\.invoke\('git:pullRequest', expectedRoot, branch\)/)

  const types = read('src', 'shared', 'types.ts')
  assert.match(types, /export interface GitPullRequestReading/)
  assert.match(types, /pullRequest\(expectedRoot\?: string, branch\?: string\): Promise<GitPullRequestReading>/)
})

test('the chip sits beside the branch and opens the pull request it names', () => {
  const composer = read('src', 'renderer', 'src', 'components', 'Composer.tsx')
  // The chip is a child of the selector row, not a sibling after its close.
  const rowStart = composer.indexOf('<div className="composer__top-selectors">')
  const rowEnd = composer.indexOf('</div>', rowStart)
  assert.ok(rowStart >= 0 && rowEnd > rowStart, 'the composer has no top-selectors row')
  const row = composer.slice(rowStart, rowEnd)
  assert.match(row, /<BranchMenu[\s\S]*<PullRequestChip \/>/)
  const chip = read('src', 'renderer', 'src', 'components', 'PullRequestChip.tsx')
  // The state is a word and an ink, not a colour alone.
  assert.match(chip, /data-state=\{state\}/)
  assert.match(chip, /t\('open'\)/)
  assert.match(chip, /t\('merged'\)/)
  assert.match(chip, /t\('closed'\)/)
  assert.match(chip, /t\('draft'\)/)
  assert.match(chip, /window\.pi\.shell\.openExternal\(pullRequest\.url\)/)
  // A reading from another branch is not painted beside this branch's chip.
  assert.match(chip, /readingKey !== pullRequestKeyOf\(workspace\?\.path, git\.branch\)/)
  // The surfaces are quiet while there is nothing honest to say.
  assert.match(chip, /reading\?\.status === 'found' \? reading\.pullRequest : undefined/)
  assert.match(chip, /if \(!pullRequest\) return null/)
  // The watcher is mounted by the composer outside the new-chat-only branch
  // row, or a conversation with items would never refresh its reading.
  const watcherAt = composer.indexOf('<PullRequestWatcher />')
  const dialogueRowAt = composer.indexOf('{isMainSurface && !hasDialogue ? (')
  assert.ok(watcherAt >= 0, 'the composer does not mount the pull-request watcher')
  assert.ok(dialogueRowAt >= 0, 'the composer has no new-chat-only branch row')
  assert.ok(watcherAt < dialogueRowAt, 'the watcher sits inside the new-chat-only row')
  // The active conversation's surface is the Environment list, where the
  // branch itself lives; the row is the same reading.
  const panel = read('src', 'renderer', 'src', 'components', 'TaskPanel.tsx')
  assert.match(panel, /className="task-panel__row task-panel__pr"/)
  assert.match(panel, /useVisiblePullRequest\(\)/)
  assert.match(panel, /pullRequestStateLabel\(pullRequestState, t\)/)
  assert.match(panel, /window\.pi\.shell\.openExternal\(pullRequest\.url\)/)
  assert.match(panel, /<GitPullRequest/)
})

test('the store probes on a settled run and when the branch changes, and drops a stale reading', () => {
  const store = read('src', 'renderer', 'src', 'store', 'useAppStore.ts')
  assert.match(store, /refreshPullRequest: \(options\?: \{ maxAgeMs\?: number \}\) => Promise<void>/)
  assert.match(store, /const pullRequest = await window\.pi\.git\.pullRequest\(workspacePath, branch\)/)
  assert.match(store, /state\.pullRequestKey !== key/)
  assert.match(store, /pullRequest: undefined,\s*pullRequestReadAt: 0,\s*pullRequestKey: undefined/)
  // A forced read never trusts a probe that may predate the PR it is asking about,
  // and forced callers share one follow-up rather than chaining one process each.
  assert.match(store, /if \(!existing\.followUp\) \{/)
  assert.match(store, /existing\.followUp = existing\.promise\.then\(\(\) => get\(\)\.refreshPullRequest\(\{ maxAgeMs: 0 \}\)\)/)
  assert.match(store, /return existing\.followUp/)
  // A transient failure keeps the reading the branch already had.
  assert.match(store, /pullRequest\.status === 'unavailable' &&\s*pullRequest\.reason === 'error'/)
  // A settled turn may have run `gh pr create` / `gh pr merge`, including in a
  // background conversation of the same project, so that read is forced.
  assert.match(store, /void get\(\)\.refreshPullRequest\(\{ maxAgeMs: 0 \}\)/)

  const chip = read('src', 'renderer', 'src', 'components', 'PullRequestChip.tsx')
  // A mount may bypass the reading's age; a project or branch change asks
  // within the freshness window, and so does a settle, so it joins the probe
  // the store's touched-tree hook already started instead of doubling it. The
  // effect must not return while a run is live, or a mount or branch change in
  // that run would never probe.
  assert.match(chip, /before\.workspacePath !== workspacePath \|\| before\.branch !== branch \|\| before\.isRepo !== isRepo/)
  assert.match(chip, /if \(before\.streaming && !streaming\) \{[\s\S]*PULL_REQUEST_FRESH_MS/)
  assert.match(chip, /if \(before === null\) \{[\s\S]*maxAgeMs: 0/)
  assert.doesNotMatch(chip, /if \(streaming\) return/)
  assert.match(chip, /window\.addEventListener\('focus', onFocus\)/)
  // A window that regains focus is the moment a merge made elsewhere matters;
  // it must not be answered by a reading younger than the freshness window.
  assert.match(chip, /void refreshPullRequest\(\{ maxAgeMs: 0 \}\)/)
})

test('the store joins forced probes and keeps a found reading through a transient failure', async () => {
  const calls: { root: string; branch: string }[] = []
  let answer: GitPullRequestReading = {
    status: 'found',
    readAt: Date.now(),
    pullRequest: {
      number: 5,
      title: 'Kept through a failed probe',
      state: 'open',
      isDraft: false,
      url: 'https://github.com/example/repo/pull/5',
      headBranch: 'main'
    }
  }
  let gate: Promise<void> | undefined
  let openGate: (() => void) | undefined
  Object.assign(globalThis, {
    document: {
      documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
      addEventListener() {},
      removeEventListener() {}
    },
    window: {
      pi: {
        git: {
          pullRequest: async (root: string, branch: string): Promise<GitPullRequestReading> => {
            calls.push({ root, branch })
            if (gate) await gate
            return answer
          }
        }
      },
      addEventListener() {},
      removeEventListener() {},
      location: { search: '' },
      matchMedia: () => ({ matches: false })
    }
  })
  const { useAppStore, PULL_REQUEST_FRESH_MS } = await import('../src/renderer/src/store/useAppStore')
  const workspace = { path: 'C:/fixture/project', name: 'project' } as Workspace
  const git = { isRepo: true, branch: 'main', root: 'C:/fixture/project', head: 'abcdef0' } as GitStatus
  const key = pullRequestKeyOf(workspace.path, 'main')
  useAppStore.setState({
    workspace,
    git,
    pullRequest: { status: 'none', readAt: Date.now() },
    pullRequestReadAt: Date.now(),
    pullRequestKey: key
  })

  // A reading inside the freshness window answers a mount without a process.
  await useAppStore.getState().refreshPullRequest({ maxAgeMs: PULL_REQUEST_FRESH_MS })
  assert.equal(calls.length, 0)

  // Two forced callers during one probe are one question and one follow-up.
  gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  const first = useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  await new Promise<void>((resolve) => setImmediate(resolve))
  const second = useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  const third = useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1, 'a forced call started a second probe while one was in flight')
  gate = undefined
  openGate?.()
  await Promise.all([first, second, third])
  assert.equal(calls.length, 2, 'the forced callers did not share one follow-up probe')
  assert.equal(useAppStore.getState().pullRequest?.status, 'found')

  // A transient failure does not erase the pull request the branch already had.
  answer = { status: 'unavailable', reason: 'error', error: 'The GitHub CLI timed out.', readAt: Date.now() }
  await useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  assert.equal(useAppStore.getState().pullRequest?.status, 'found')

  // A durable reason (no CLI, signed out, not GitHub) still replaces it.
  answer = { status: 'unavailable', reason: 'gh-missing', readAt: Date.now() }
  await useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  assert.equal(useAppStore.getState().pullRequest?.status, 'unavailable')
})

test('the state words are translated, and the chip has its own stylesheet hooks', () => {
  const i18n = read('src', 'renderer', 'src', 'lib', 'i18n.ts')
  for (const [key, value] of [
    ["'Pull request'", '拉取请求'],
    ['open', '开放'],
    ['merged', '已合并'],
    ['closed', '已关闭'],
    ['draft', '草稿']
  ] as const) {
    assert.match(i18n, new RegExp(`${key}: '${value}'`), `${key} has no Chinese reading`)
  }
  const css = read('src', 'renderer', 'src', 'styles', 'global.css')
  assert.match(css, /\.composer__top-selectors \.pr-chip \{/)
  assert.match(css, /\.pr-chip\[data-state='open'\] \.pr-chip__icon \{\s*color: var\(--status-success\);/)
  assert.match(css, /\.pr-chip\[data-state='merged'\] \.pr-chip__icon \{\s*color: var\(--violet\);/)
  assert.match(css, /\.pr-chip\[data-state='closed'\] \.pr-chip__icon \{\s*color: var\(--status-danger\);/)
  assert.match(css, /\.pr-chip\[data-state='draft'\] \.pr-chip__icon \{\s*color: var\(--text-tertiary\);/)
  // A long project/branch name wraps the row instead of squeezing the state
  // word out of the chip (measured at 880×572 and at 125% text). The chip's
  // own cap lives on the row's rule, where the later `.session-bar__item`
  // max-width cannot override it, and the state ellipsizes inside it.
  assert.match(css, /\.composer__top-selectors \{[^}]*flex-wrap: wrap;/)
  assert.match(css, /\.composer__top-selectors \.pr-chip \{[^}]*max-width: min\(240px, 40vw\);/)
  assert.match(css, /\.pr-chip__state \{[^}]*flex: 0 1 auto;[^}]*text-overflow: ellipsis;/)
  // The welcome row never renders the chip; its selectors would be dead.
  assert.doesNotMatch(css, /\.welcome__top-selectors \.pr-chip/)
  // The rail row wears the same state ink and words; the word is secondary ink
  // so it keeps 4.5:1 on the row's hover surface too.
  const panelCss = read('src', 'renderer', 'src', 'styles', 'task-panel.css')
  assert.match(panelCss, /\.task-panel__pr\[data-state='open'\] \.task-panel__row-icon \{\s*color: var\(--status-success\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='merged'\] \.task-panel__row-icon \{\s*color: var\(--violet\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='closed'\] \.task-panel__row-icon \{\s*color: var\(--status-danger\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='draft'\] \.task-panel__row-icon \{\s*color: var\(--text-tertiary\);/)
  assert.match(panelCss, /\.task-panel__pr-state \{[^}]*color: var\(--text-secondary\);/)
})
