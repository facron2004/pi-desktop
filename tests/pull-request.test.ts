import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyPullRequestFailure,
  GH_PR_ARGS,
  GH_PR_COUNT_ARGS,
  GH_TIMEOUT_MS,
  ghEnvironment,
  isNoPullRequestError,
  parsePullRequestJson,
  precheckCheckoutForPr,
  readPullRequest,
  readPullRequestsByUrl,
  readSessionPullRequests,
  resetPullRequestProbeHolds
} from '../src/main/pull-request'
import {
  createdPullRequestViews,
  pullRequestKeyOf,
  pullRequestRepoOf,
  pullRequestStateOf,
  sessionPullRequestKey
} from '../src/renderer/src/lib/pull-request'
import { itemsFromMessages } from '../src/renderer/src/lib/thread'
import {
  commandTouchesPullRequest,
  commandCreatesPullRequest,
  CREATED_PULL_REQUESTS_STORAGE_KEY,
  createdPullRequestNumberOf,
  createdPullRequestOf,
  createdPullRequestsInItems,
  mergeCreatedPullRequests,
  loadCreatedPullRequests,
  pullRequestNewsFromTool,
  saveCreatedPullRequests
} from '../src/renderer/src/lib/created-pull-requests'
import type {
  GitPullRequestReading,
  GitSessionPullRequestReading,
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
  assert.match(main, /import \{[\s\S]*readPullRequest[\s\S]*\} from '\.\/pull-request'/)
  assert.match(main, /ipcMain\.handle\('git:pullRequest'/)
  assert.match(main, /readPullRequest\(\s*gitWorkspaceRoot\(context, expectedRoot\)/)
  // The sidebar's per-folder read is gated on the registered folders, not on
  // the active project: a row names its own folder.
  assert.match(main, /ipcMain\.handle\('git:sessionPullRequests'/)
  assert.match(main, /sessionFolderRoot\(context, entry\)/)
  // The card is a glance: there is no second read for a pull request's body.
  assert.doesNotMatch(main, /git:pullRequestDetail/)

  const bridge = read('src', 'preload', 'index.ts')
  assert.match(bridge, /ipcRenderer\.invoke\('git:pullRequest', expectedRoot, branch\)/)
  assert.match(bridge, /ipcRenderer\.invoke\('git:sessionPullRequests', cwds\)/)
  assert.doesNotMatch(bridge, /pullRequestDetail/)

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
  // The task rail's Environment list does not carry the branch's pull request:
  // the reading lives only in the composer's branch row.
  const panel = read('src', 'renderer', 'src', 'components', 'TaskPanel.tsx')
  assert.doesNotMatch(panel, /useVisiblePullRequest\(/)
  assert.doesNotMatch(panel, /pullRequestStateLabel\(pullRequestState, t\)/)
  assert.doesNotMatch(panel, /const branchPr =/)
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

test('a forced read with no reading yet joins the first probe instead of following it', async () => {
  // The launch: the watcher asks on mount and the window's own focus asks at
  // the same moment, before anything has answered. Both are asking for the first
  // reading, so one probe answers both — a follow-up there was a second `gh`
  // process (1.8 s on a signed-out machine) for the question already in flight.
  const calls: { root: string; branch: string }[] = []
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
            return {
              status: 'found',
              readAt: Date.now(),
              pullRequest: {
                number: 9,
                title: 'The first answer',
                state: 'open',
                isDraft: false,
                url: 'https://github.com/example/repo/pull/9',
                headBranch: 'main'
              }
            }
          }
        }
      },
      addEventListener() {},
      removeEventListener() {},
      location: { search: '' },
      matchMedia: () => ({ matches: false })
    }
  })
  const { useAppStore } = await import('../src/renderer/src/store/useAppStore')
  const workspace = { path: 'C:/fixture/fresh', name: 'fresh' } as Workspace
  const git = { isRepo: true, branch: 'main', root: 'C:/fixture/fresh', head: 'abcdef0' } as GitStatus
  useAppStore.setState({
    workspace,
    git,
    pullRequest: undefined,
    pullRequestReadAt: 0,
    pullRequestKey: undefined
  })

  gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  const mount = useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  await new Promise<void>((resolve) => setImmediate(resolve))
  const focus = useAppStore.getState().refreshPullRequest({ maxAgeMs: 0 })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1, 'a focus during the first probe started a second gh process')
  gate = undefined
  openGate?.()
  await Promise.all([mount, focus])
  assert.equal(calls.length, 1, 'the launch probe was followed by a second one for the same question')
  assert.equal(useAppStore.getState().pullRequest?.status, 'found')
})

test('a folder that joins a batch already in flight gets one follow-up probe', async () => {
  const calls: string[][] = []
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
          sessionPullRequests: async (cwds: string[]): Promise<GitSessionPullRequestReading[]> => {
            calls.push(cwds)
            if (gate) await gate
            return cwds.map((cwd) => ({ cwd, branch: 'main', status: 'none' }))
          }
        }
      },
      addEventListener() {},
      removeEventListener() {},
      location: { search: '' },
      matchMedia: () => ({ matches: false })
    }
  })
  const { useAppStore } = await import('../src/renderer/src/store/useAppStore')
  useAppStore.setState({ sessionPullRequests: {}, sessionPullRequestsReadAt: 0 })

  // The first row's probe is in flight when the second row mounts. Its folder
  // is not in that probe, so it must be asked for once more rather than only
  // remembered: a joined caller is a request, not a note.
  gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  const first = useAppStore.getState().refreshSessionPullRequests(['C:/fixture/a'])
  await new Promise<void>((resolve) => setImmediate(resolve))
  const second = useAppStore.getState().refreshSessionPullRequests(['C:/fixture/b'])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1, 'the folder that joined started a second probe while one was in flight')
  gate = undefined
  openGate?.()
  await Promise.all([first, second])
  assert.equal(calls.length, 2, 'the folder that joined the batch was never asked for')
  assert.deepEqual(calls[1], ['C:/fixture/b'])
  assert.ok(
    useAppStore.getState().sessionPullRequests[sessionPullRequestKey('C:/fixture/b')],
    'the joined folder kept no reading'
  )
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
    assert.match(i18n, new RegExp(`${key}:\\s+'${value}'`), `${key} has no Chinese reading`)
  }
  const css = read('src', 'renderer', 'src', 'styles', 'global.css')
  assert.match(css, /\.composer__top-selectors \.pr-chip \{/)
  assert.match(css, /\.pr-chip\[data-state='open'\] \.pr-chip__icon \{\s*color: var\(--pr-open\);/)
  assert.match(css, /\.pr-chip\[data-state='merged'\] \.pr-chip__icon \{\s*color: var\(--pr-merged\);/)
  assert.match(css, /\.pr-chip\[data-state='closed'\] \.pr-chip__icon \{\s*color: var\(--pr-closed\);/)
  assert.match(css, /\.pr-chip\[data-state='draft'\] \.pr-chip__icon \{\s*color: var\(--pr-draft\);/)
  // The chip is one fixed 24px glyph, so a long project/branch name has
  // nothing left to squeeze: the row wraps instead of crushing it.
  assert.match(css, /\.composer__top-selectors \{[^}]*flex-wrap: wrap;/)
  assert.match(css, /\.composer__top-selectors \.pr-chip \{[^}]*flex: 0 0 24px;/)
  // The state is the glyph's alone. The number and the state word are gone
  // from the chip, so neither keeps a rule that would style nothing.
  assert.doesNotMatch(css, /\.pr-chip__state\b/)
  assert.doesNotMatch(css, /\.pr-chip__number\b/)
  // The welcome row never renders the chip; its selectors would be dead.
  assert.doesNotMatch(css, /\.welcome__top-selectors \.pr-chip/)
  // The rail's created-PR rows keep their state ink and number rules. The
  // branch PR row retired from the rail, and its selectors stay gone.
  const panelCss = read('src', 'renderer', 'src', 'styles', 'task-panel.css')
  assert.match(panelCss, /\.task-panel__pr\[data-state='open'\] \.task-panel__row-icon \{\s*color: var\(--pr-open\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='merged'\] \.task-panel__row-icon \{\s*color: var\(--pr-merged\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='closed'\] \.task-panel__row-icon \{\s*color: var\(--pr-closed\);/)
  assert.match(panelCss, /\.task-panel__pr\[data-state='draft'\] \.task-panel__row-icon \{\s*color: var\(--pr-draft\);/)
  assert.match(panelCss, /\.task-panel__pr-number \{[^}]*color: var\(--text-secondary\);/)
  assert.doesNotMatch(panelCss, /\.task-panel__pr-state\b/)
})

/* ------------------------------------------------------------------ *
 * The card: the pull request's own fields, and the lines it changes
 * ------------------------------------------------------------------ */

test('the card\'s probe asks for the lines changed, and the parser keeps them', async () => {
  const calls: string[][] = []
  const reading = await readPullRequest(process.cwd(), 'feature', async (args) => {
    calls.push([...args])
    return {
      stdout: JSON.stringify({
        number: 42,
        title: 'Show the pull request a row belongs to',
        state: 'MERGED',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/42',
        headRefName: 'feature',
        additions: 12,
        deletions: 3
      })
    }
  }, { counts: true })
  assert.equal(reading.status, 'found')
  assert.equal(reading.pullRequest?.state, 'merged')
  assert.equal(reading.pullRequest?.additions, 12)
  assert.equal(reading.pullRequest?.deletions, 3)
  // The counts ride the sidebar's own query; the chip keeps the lean one.
  assert.deepEqual(calls[0], [...GH_PR_COUNT_ARGS])
  assert.doesNotMatch(GH_PR_ARGS.join(','), /additions/)
})

test('a lean reading reports no line count, rather than a change of zero', async () => {
  const reading = await readPullRequest(process.cwd(), 'feature', async () => ({
    stdout: JSON.stringify({
      number: 7,
      title: 'Lean',
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/example/repo/pull/7',
      headRefName: 'feature'
    })
  }))
  assert.equal(reading.status, 'found')
  assert.equal('additions' in (reading.pullRequest ?? {}), false)
  assert.equal('deletions' in (reading.pullRequest ?? {}), false)
})

test('the sidebar reads one probe per folder and the branch its checkout has', async () => {
  const ghCalls: { cwd: string }[] = []
  const gitCalls: { cwd: string }[] = []
  const runGh = async (_args: string[], options: { cwd: string }) => {
    ghCalls.push({ cwd: options.cwd })
    if (options.cwd.endsWith('src')) {
      throw Object.assign(new Error('no pull requests found for branch "x"'), {
        stderr: 'no pull requests found for branch "x"'
      })
    }
    return {
      stdout: JSON.stringify({
        number: 7,
        title: 'Found',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/7',
        headRefName: 'main'
      })
    }
  }
  const runGit = async (_args: string[], options: { cwd: string }) => {
    gitCalls.push({ cwd: options.cwd })
    return { stdout: 'main\n' }
  }
  const sub = path.join(process.cwd(), 'src')
  const readings = await readSessionPullRequests([process.cwd(), process.cwd(), sub], runGh, runGit)
  // The same folder twice is one probe; two folders are two.
  assert.equal(readings.length, 2)
  assert.equal(gitCalls.length, 2)
  assert.equal(ghCalls.length, 2)
  assert.equal(readings[0].status, 'found')
  assert.equal(readings[0].branch, 'main')
  assert.equal(readings[1].status, 'none')

  // A missing folder is a reading, not a throw.
  const missing = await readSessionPullRequests([path.join(process.cwd(), '.missing-pr-folder')], runGh, runGit)
  assert.equal(missing.length, 1)
  assert.equal(missing[0].status, 'unavailable')
})

test('a created pull request is read from its own page, in any folder', async () => {
  const calls: { args: string[]; cwd: string }[] = []
  const runGh = async (args: string[], options: { cwd: string }) => {
    calls.push({ args: [...args], cwd: options.cwd })
    return {
      stdout: JSON.stringify({
        number: 2875,
        title: "README: how to run a package's own tests",
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/magpie-community/plugins/pull/2875',
        headRefName: 'docs/run-package-tests'
      })
    }
  }
  const page = 'https://github.com/magpie-community/plugins/pull/2875'
  const readings = await readPullRequestsByUrl(
    [page, page, 'not a page', 'https://github.com/magpie-community/plugins/issues/7'],
    process.cwd(),
    runGh
  )
  // The same page twice is one probe, and a page that is not a pull request
  // is not asked at all.
  assert.equal(readings.length, 1)
  assert.equal(readings[0].url, page)
  assert.equal(readings[0].reading.status, 'found')
  assert.equal(readings[0].reading.pullRequest?.number, 2875)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(0, 3), ['pr', 'view', page])
  assert.match(calls[0].args.join(' '), /additions,deletions/)
  // The working folder only has to exist; it is not the pull request's repo.
  assert.equal(calls[0].cwd, process.cwd())

  assert.deepEqual(await readPullRequestsByUrl(['nope'], process.cwd(), runGh), [])
})

test('the sidebar mark and the card are wired, and the store reads per folder', () => {
  const sidebar = read('src', 'renderer', 'src', 'components', 'Sidebar.tsx')
  assert.match(sidebar, /import \{ SidebarPullRequestCard \} from '\.\/SidebarPullRequestCard'/)
  // The row carries the state alone: one glyph, tinted by the state, and no
  // number — the number and the state's word live in the card.
  assert.match(sidebar, /className="session-item__pr"/)
  assert.match(sidebar, /data-state=\{pullRequestState\}/)
  assert.doesNotMatch(sidebar, /session-item__pr-number/)
  assert.match(sidebar, /aria-label=\{pullRequestStateLabel\(pullRequestState, t\)\}/)
  // The row and the card wear one drawing of the state.
  assert.match(sidebar, /<PullRequestStateGlyph state=\{pullRequestState\} \/>/)
  const chip = read('src', 'renderer', 'src', 'components', 'PullRequestChip.tsx')
  assert.match(chip, /export function PullRequestStateGlyph/)
  // Each state glyph is imported from its own module: the barrel pulls every
  // Octicon into the entry chunk, and only these four are ever drawn here.
  assert.match(chip, /from '@primer\/octicons-react\//)
  for (const glyph of ['GitPullRequestIcon', 'GitMergeIcon', 'GitPullRequestClosedIcon', 'GitPullRequestDraftIcon']) {
    assert.match(chip, new RegExp(`from '@primer/octicons-react/${glyph}'`), `${glyph} is not imported from its own module`)
    assert.match(chip, new RegExp(`return <${glyph} `), `${glyph} is not the state's drawing`)
  }
  // The rich card is the tip when the row's folder has a pull request.
  assert.match(sidebar, /variant="pull-request"/)
  assert.match(sidebar, /<SidebarPullRequestCard/)
  // The card is the pull request, not the conversation: no conversation
  // metadata rows sit above it (the ordinary card keeps its rows).
  assert.match(sidebar, /rows=\{\[\]\}[\s\S]{0,80}variant="pull-request"/)
  // Each mounted row asks for its own folder, not the project on screen; only
  // the rows on screen are probed, and the store dedupes the folder.
  assert.match(sidebar, /refreshSessionPullRequests\(\[cwd\]\)/)

  const card = read('src', 'renderer', 'src', 'components', 'SidebarPullRequestCard.tsx')
  assert.match(card, /window\.pi\.shell\.openExternal\(pullRequest\.url\)/)
  // The card is a glance, not a report: the description and the diffs are not
  // in it, and it reads nothing beyond the reading the sidebar already holds.
  assert.doesNotMatch(card, /<Markdown|<DiffView|patchToDiffBlocks|readPullRequestDetail|pullRequestDetails/)
  // The card names the pull request the way its own page does: the title, then
  // the state glyph, `owner/repo`, `#N` and the lines changed at the right.
  // The state is the glyph's alone, so the word and its dot are gone; the
  // glyph carries the word as its accessible name.
  assert.match(card, /className="sidebar-pr__title">\{pullRequest\.title/)
  assert.match(card, /className="sidebar-pr__meta">/)
  assert.match(card, /<PullRequestStateGlyph state=\{state\} \/>/)
  assert.match(card, /className="sidebar-pr__state" data-state=\{state\} role="img" aria-label=\{stateLabel\}/)
  assert.doesNotMatch(card, /sidebar-pr__state-word/)
  assert.doesNotMatch(card, /sidebar-pr__dot/)
  assert.match(card, /pullRequestRepoOf\(pullRequest\.url\)/)
  assert.match(card, /className="sidebar-pr__lines"/)
  assert.match(card, /sidebar-pr__add">\+[\s\S]*sidebar-pr__del">−/)
  // The repository comes from the pull request's own page, never guessed at.
  assert.equal(pullRequestRepoOf('https://github.com/facron2004/pi-desktop/pull/2'), 'facron2004/pi-desktop')
  assert.equal(pullRequestRepoOf('https://ghe.example.com/team/repo/pull/7'), 'team/repo')
  assert.equal(pullRequestRepoOf('https://github.com/facron2004/pi-desktop/issues/2'), undefined)
  assert.equal(pullRequestRepoOf('not a url'), undefined)
  for (const retired of [
    'sidebar-pr__checks',
    'sidebar-pr__stats',
    'sidebar-pr__labels',
    'sidebar-pr__author',
    'sidebar-pr__branch',
    'sidebar-pr__file-status',
    'sidebar-pr__file-counts',
    'sidebar-pr__file-diff',
    'sidebar-pr__body-wrap'
  ]) {
    assert.doesNotMatch(card, new RegExp(retired), `${retired} should not be on the card`)
    assert.doesNotMatch(
      read('src', 'renderer', 'src', 'styles', 'sidebar-pull-request.css'),
      new RegExp(`\\.${retired}`),
      `${retired} should not have a rule`
    )
  }
  // The file count's rule is gone too (its sibling `__files-list` stays).
  assert.doesNotMatch(
    read('src', 'renderer', 'src', 'styles', 'sidebar-pull-request.css'),
    /\.sidebar-pr__files\s*\{/
  )

  const store = read('src', 'renderer', 'src', 'store', 'useAppStore.ts')
  assert.match(store, /sessionPullRequests: Record<string, GitSessionPullRequestReading>/)
  assert.match(store, /refreshSessionPullRequests: \(cwds: string\[\], options\?: \{ maxAgeMs\?: number \}\) => Promise<void>/)
  assert.match(store, /bridge\.sessionPullRequests\(asked\)/)
  assert.match(store, /refreshCreatedPullRequests: \(urls: string\[\], options\?: \{ maxAgeMs\?: number \}\) => Promise<void>/)
  assert.match(store, /bridge\.pullRequestsByUrl\(batch\)/)
  // A settled turn that wrote to the tree re-reads its own folder's pull
  // request, so a `gh pr create` or a merge lands on the row at once.
  assert.match(store, /refreshSessionPullRequests\(\[settledCwd\], \{ maxAgeMs: 0 \}\)/)

  // The per-folder identity is the normalised path, shared with the sidebar.
  assert.equal(sessionPullRequestKey('C:\\Work\\Repo\\'), sessionPullRequestKey('c:/work/repo'))
  assert.notEqual(sessionPullRequestKey('C:/one'), sessionPullRequestKey('C:/two'))

  // The hover hook exposes the card's node so a pointer on the card counts as
  // on the row, and the card sets its own stylesheet.
  const tip = read('src', 'renderer', 'src', 'components', 'SidebarTip.tsx')
  assert.match(tip, /cardRef: RefObject<HTMLElement \| null>/)
  assert.match(tip, /card\.contains\(pointerNode\)/)
  // The card sits a gap from its row, so the crossing counts as on-card.
  assert.match(tip, /rectContainsPoint\(card\.getBoundingClientRect\(\), pointerRef\.current, CARD_GAP_TOLERANCE\)/)
  assert.match(tip, /sidebar-tip--pull-request/)
  const css = read('src', 'renderer', 'src', 'styles', 'sidebar-pull-request.css')
  assert.match(css, /\.sidebar-tip--pull-request \{[^}]*pointer-events: auto;/)
  // The card keeps the conversation card's compact shape: a narrow raised sheet.
  assert.match(css, /\.sidebar-tip--pull-request \{[^}]*width: calc\(300px \* var\(--font-scale, 1\)\);/)
  assert.match(css, /\.sidebar-tip--pull-request \{[^}]*background: var\(--surface-raised\);/)
  assert.match(css, /\.session-item__pr\[data-state='open'\] \{\s*color: var\(--pr-open\);/)
  assert.match(css, /\.session-item__pr\[data-state='merged'\] \{\s*color: var\(--pr-merged\);/)
  assert.match(css, /\.session-item__pr\[data-state='closed'\] \{\s*color: var\(--pr-closed\);/)

  // The card's words are translated.
  const i18n = read('src', 'renderer', 'src', 'lib', 'i18n.ts')
  for (const [key, value] of [
    ["'Open on GitHub'", '在 GitHub 打开']
  ] as const) {
    assert.match(i18n, new RegExp(`${key}:\\s+'${value}'`), `${key} has no Chinese reading`)
  }
  // The shared types carry the readings, including a created pull request's
  // own page (a conversation can open one in another repository).
  const types = read('src', 'shared', 'types.ts')
  assert.match(types, /export interface GitSessionPullRequestReading/)
  assert.match(types, /sessionPullRequests\(cwds: string\[\]\): Promise<GitSessionPullRequestReading\[\]>/)
  assert.match(types, /export interface GitPullRequestUrlReading/)
  assert.match(types, /pullRequestsByUrl\(urls: string\[\]\): Promise<GitPullRequestUrlReading\[\]>/)
  assert.match(types, /additions\?: number/)
})

test('a running row keeps its pull-request mark in the same column as an idle one', () => {
  const css = read('src', 'renderer', 'src', 'styles', 'global.css')
  const tokens = read('src', 'renderer', 'src', 'styles', 'tokens.css')
  // The stop control is only present while a run is live, but its room is not:
  // a running row and an idle one must end their title and PR mark on the same
  // column. The slot is the 20px stop control, the 1px gap and the 24px more
  // button, reserved on every row.
  assert.match(tokens, /--sidebar-session-action-slot: 45px;/)
  assert.match(css, /\.session-item__stop \{[^}]*width: 20px;/)
  assert.match(css, /\.session-item__more \{[^}]*width: 24px;/)
  const actions = /\.session-item__actions \{([^}]*)\}/.exec(css)?.[1]
  assert.ok(actions, 'the conversation action slot has no rule')
  assert.match(actions, /min-width: var\(--sidebar-session-action-slot\);/)
  assert.match(actions, /justify-content: flex-end;/)
  // Touch surfaces enlarge both controls; the slot follows them so the row
  // still keeps one column there (26px + 1px + 30px = 57px).
  assert.match(
    css,
    /@media \(hover: none\) \{[\s\S]*?\.session-item__actions \{[^}]*min-width: 57px;/
  )
})

test('only the conversation that opened a pull request carries its mark', () => {
  // A pull request belongs to a branch, and every conversation in the folder
  // shares it; the attribution is what tells the row that made it apart.
  assert.equal(
    createdPullRequestNumberOf('https://github.com/facron2004/pi-desktop/pull/2\n'),
    2
  )
  assert.equal(
    createdPullRequestNumberOf('Opening https://github.com/o/r/pull/9 in draft mode\nhttps://github.com/o/r/pull/9'),
    9
  )
  assert.equal(createdPullRequestNumberOf(''), undefined)
  assert.equal(createdPullRequestNumberOf('no link here'), undefined)
  assert.equal(createdPullRequestNumberOf('https://github.com/o/r/issues/3'), undefined)
  // The page is kept beside the number: a run can open the pull request in a
  // repository other than its own folder, and the row reads the page itself.
  assert.deepEqual(createdPullRequestOf('https://github.com/o/r/pull/9\n'), {
    number: 9,
    url: 'https://github.com/o/r/pull/9'
  })

  // The command word pair, in a shell tool's own argument.
  assert.equal(commandCreatesPullRequest('bash', { command: 'gh pr create --fill' }), true)
  assert.equal(commandCreatesPullRequest('powershell', { command: 'gh pr create --draft' }), true)
  assert.equal(commandCreatesPullRequest('bash', { command: 'gh pr view' }), false)
  // The command's own words: a chain or a leading assignment still counts,
  // because `gh` runs inside the same shell command.
  assert.equal(commandCreatesPullRequest('bash', { command: 'cd repo && gh pr create -f' }), true)
  assert.equal(commandCreatesPullRequest('read', { command: 'gh pr create' }), false)
  assert.equal(commandCreatesPullRequest('bash', { command: 'echo "gh pr create"' }), false)
  assert.equal(commandCreatesPullRequest('bash', { command: '# gh pr create' }), false)
  assert.equal(commandCreatesPullRequest('bash', { command: 'GH_REPO=me/r gh pr create --fill' }), true)

  // Which completed tools make the branch's pull request reading stale: the
  // pull request's own commands and a push, and nothing else.
  assert.equal(commandTouchesPullRequest('bash', { command: 'gh pr merge 42 --squash' }), true)
  assert.equal(commandTouchesPullRequest('bash', { command: 'gh pr close 42' }), true)
  assert.equal(commandTouchesPullRequest('bash', { command: 'gh pr create --fill' }), true)
  assert.equal(commandTouchesPullRequest('bash', { command: 'gh pr view 42' }), true)
  assert.equal(commandTouchesPullRequest('bash', { command: 'npm run build && git push' }), true)
  assert.equal(commandTouchesPullRequest('powershell', { command: 'git push origin main' }), true)
  assert.equal(commandTouchesPullRequest('bash', { command: 'git commit -m "x"' }), false)
  assert.equal(commandTouchesPullRequest('bash', { command: 'git pull' }), false)
  assert.equal(commandTouchesPullRequest('edit', { path: 'a.md' }), false)
  assert.equal(commandTouchesPullRequest('bash', { command: 'echo "gh pr merge"' }), false)
  assert.equal(commandTouchesPullRequest('bash', { command: '# git push' }), false)
  // A completed tool carries the guards: a failure changed nothing.
  assert.equal(
    pullRequestNewsFromTool({ kind: 'tool', toolName: 'bash', status: 'ok', args: { command: 'git push' } }),
    true
  )
  assert.equal(
    pullRequestNewsFromTool({
      kind: 'tool',
      toolName: 'bash',
      status: 'ok',
      isError: true,
      args: { command: 'git push' }
    }),
    false
  )
  assert.equal(
    pullRequestNewsFromTool({
      kind: 'tool',
      toolName: 'bash',
      status: 'ok',
      exitCode: 1,
      args: { command: 'git push' }
    }),
    false
  )

  // A transcript written before the index kept pages still answers: the
  // create's own output names the page, and the real projection carries both
  // the command and its result through hydration.
  assert.deepEqual(
    createdPullRequestsInItems([
      {
        kind: 'tool',
        toolName: 'bash',
        status: 'ok',
        args: { command: 'cd repo && gh pr create -f' },
        result: 'https://github.com/o/r/pull/9\n'
      },
      {
        kind: 'tool',
        toolName: 'bash',
        status: 'ok',
        args: { command: 'gh pr view' },
        result: 'https://github.com/o/r/pull/7'
      },
      { kind: 'user' }
    ]),
    [{ number: 9, url: 'https://github.com/o/r/pull/9' }]
  )
  assert.deepEqual(
    createdPullRequestsInItems(itemsFromMessages([
      { role: 'user', content: 'open the PR', timestamp: 1 },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'bash',
            arguments: { command: 'cd repo && gh pr create -f' }
          }
        ],
        timestamp: 2
      },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'https://github.com/o/r/pull/9\n' }],
        isError: false,
        timestamp: 3
      }
    ] as never)),
    [{ number: 9, url: 'https://github.com/o/r/pull/9' }]
  )

  // The index is bounded and refuses junk, the way the notices store does.
  const store: Record<string, string> = {}
  const storage = {
    getItem: (key: string): string | null => store[key] ?? null,
    setItem: (key: string, value: string): void => {
      store[key] = value
    }
  }
  saveCreatedPullRequests({
    'C:/a.jsonl': [
      { number: 2, url: 'https://github.com/o/r/pull/2' },
      { number: 2 },
      { number: 5 }
    ]
  }, storage)
  assert.deepEqual(loadCreatedPullRequests(storage), {
    'C:/a.jsonl': [
      { number: 2, url: 'https://github.com/o/r/pull/2' },
      { number: 5 }
    ]
  })
  // A record written before pages were kept still loads, as bare numbers.
  store[CREATED_PULL_REQUESTS_STORAGE_KEY] = JSON.stringify({ 'C:/a.jsonl': [2, 5] })
  assert.deepEqual(loadCreatedPullRequests(storage), {
    'C:/a.jsonl': [{ number: 2 }, { number: 5 }]
  })
  store[CREATED_PULL_REQUESTS_STORAGE_KEY] = 'not json'
  assert.deepEqual(loadCreatedPullRequests(storage), {})

  const sidebar = read('src', 'renderer', 'src', 'components', 'Sidebar.tsx')
  // The row reads its own conversation's attribution, not the folder's reading.
  assert.match(sidebar, /useCreatedPullRequests\(session\.file, session\.cwd, !!tip\.tip\)/)
  assert.match(sidebar, /updatedAt=\{session\.updatedAt\}/)
  assert.match(sidebar, /pullRequests\.map\(\(pr\) => <SidebarPullRequestCard/)
  const watcher = read('src', 'renderer', 'src', 'components', 'PullRequestChip.tsx')
  assert.match(watcher, /state\.createdPullRequests\[file\]/)
  // Every page is read before the card opens, newest first; the old row-only
  // prefetch left a multi-PR hover card with only its newest page filled in.
  assert.match(watcher, /\[\.\.\.created\]\.reverse\(\)\.flatMap/)
  assert.doesNotMatch(watcher, /slice\(-1\)/)
  assert.match(watcher, /createdPullRequestViews\(created, readings, branch\)/)
  assert.match(watcher, /window\.setInterval\(refresh, SESSION_PULL_REQUESTS_FRESH_MS\)/)

  const appStore = read('src', 'renderer', 'src', 'store', 'useAppStore.ts')
  assert.match(appStore, /createdPullRequests: loadCreatedPullRequests\(\)/)
  assert.match(appStore, /createdPullRequestFromTool\(item\)/)
  assert.match(appStore, /rememberCreatedPullRequest\(ownerKey, created, realSet \?\? set, realGet \?\? get\)/)
  assert.match(appStore, /refreshCreatedPullRequests\(\[created\.url\], \{ maxAgeMs: 0 \}\)/)
  // A session written before pages were kept fills them in when it is opened.
  assert.match(appStore, /backfillCreatedPullRequests\(file, next\.items, set, get, result\.originalSession === true\)/)
  // A draft gaining its file keeps what it opened, and a deleted conversation
  // takes its attribution with it.
  assert.match(appStore, /createdPullRequests\[to\] = mergeCreatedPullRequests\(/)
  assert.match(appStore, /delete createdPullRequests\[key\]/)
})

test('a probe that cannot answer is asked once, and a checkout reads its branch from HEAD', async (t) => {
  const base = realpathSync(os.tmpdir())
  const repo = mkdtempSync(path.join(base, 'pi-pr-probe-repo-'))
  const other = mkdtempSync(path.join(base, 'pi-pr-probe-other-'))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  })
  const run = (...args: string[]): void => {
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  }
  run('init', '-q', '-b', 'main')
  run('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one')

  const answered = (calls: string[]) => async (args: string[]) => {
    calls.push(args.join(' '))
    return {
      stdout: JSON.stringify({
        number: 3,
        title: 'A pull request',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/3',
        headRefName: 'main',
        ...(args.some((arg) => arg.includes('additions')) ? { additions: 2, deletions: 1 } : {})
      })
    }
  }

  // No runner is handed in: the branch comes from the checkout's own `.git/HEAD`,
  // which is the only road left when no process may be started.
  const branchCalls: string[] = []
  const reading = await readSessionPullRequests([repo], answered(branchCalls))
  assert.equal(reading[0]?.branch, 'main', 'the checkout branch was not read from HEAD')
  assert.equal(reading[0]?.status, 'found')
  assert.equal(reading[0]?.pullRequest?.additions, 2)

  // A probe that cannot answer is remembered: one `gh` call for the folder and
  // for every other folder (the machine's state is one answer).
  const refused: string[] = []
  const signedOut = async (args: string[]) => {
    refused.push(args.join(' '))
    const error: Error & { code?: number; stderr?: string } = new Error('gh: not signed in')
    error.code = 1
    error.stderr = 'To get started with GitHub CLI, please run: gh auth login'
    throw error
  }
  const first = await readPullRequest(repo, 'main', signedOut)
  assert.equal(first.reason, 'not-authenticated')
  assert.equal(refused.length, 1)
  const second = await readPullRequest(repo, 'main', signedOut)
  assert.equal(second.reason, 'not-authenticated')
  assert.equal(refused.length, 1, 'a held probe was asked again')
  await readPullRequest(other, '', signedOut)
  assert.equal(refused.length, 1, 'another folder asked a machine that cannot answer')

  // A reading that succeeded is not kept: the next read probes again, which is
  // how a newly created pull request is noticed.
  const fresh: string[] = []
  await readPullRequest(repo, 'main', answered(fresh))
  await readPullRequest(repo, 'main', answered(fresh))
  assert.equal(fresh.length, 2, 'a successful reading was served from a cache')

  // One folder's own failure does not silence another folder.
  const mixed: string[] = []
  const failingFor = async (args: string[], options: { cwd: string }) => {
    mixed.push(options.cwd)
    if (options.cwd.toLowerCase() === other.toLowerCase()) {
      const error: Error & { code?: number; stderr?: string } = new Error('gh: not a git repository')
      error.code = 1
      error.stderr = 'none of the defined remotes is a GitHub remote'
      throw error
    }
    return answered([])(args)
  }
  const notGithub = await readPullRequest(other, '', failingFor)
  assert.equal(notGithub.reason, 'not-github')
  const stillWorks = await readPullRequest(repo, 'main', failingFor)
  assert.equal(stillWorks.status, 'found', 'a held folder silenced another one')
})

test('disk precheck skips gh for non-git, zero-remote and detached checkouts, and stays fresh on change', async (t) => {
  const base = realpathSync(os.tmpdir())
  const plain = mkdtempSync(path.join(base, 'pi-pr-precheck-plain-'))
  const repo = mkdtempSync(path.join(base, 'pi-pr-precheck-repo-'))
  t.after(() => {
    resetPullRequestProbeHolds()
    rmSync(plain, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })
  resetPullRequestProbeHolds()

  // Non-git folder: precheck refuses immediately without invoking gh.
  const plainPre = await precheckCheckoutForPr(plain)
  assert.deepEqual(plainPre, { eligible: false, status: 'unavailable', reason: 'not-github' })
  const plainRead = await readPullRequest(plain, '')
  assert.equal(plainRead.status, 'unavailable')
  assert.equal(plainRead.reason, 'not-github')

  // Git repo with zero remotes: precheck refuses without invoking gh.
  const run = (...args: string[]): void => {
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  }
  run('init', '-q', '-b', 'main')
  run('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init')
  const noRemotePre = await precheckCheckoutForPr(repo)
  assert.deepEqual(noRemotePre, { eligible: false, status: 'unavailable', reason: 'not-github' })
  const noRemoteRead = await readPullRequest(repo, 'main')
  assert.equal(noRemoteRead.status, 'unavailable')
  assert.equal(noRemoteRead.reason, 'not-github')

  // Adding a remote immediately makes the checkout eligible (zero stale negative hold).
  run('remote', 'add', 'origin', 'https://github.com/example/repo.git')
  const withRemotePre = await precheckCheckoutForPr(repo)
  assert.equal(withRemotePre.eligible, true)
  if (withRemotePre.eligible) assert.equal(withRemotePre.branch, 'main')

  // Detached HEAD short-circuits to status: 'none' on both single and session reads.
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  run('checkout', '-q', '--detach', sha)
  const detachedPre = await precheckCheckoutForPr(repo)
  assert.deepEqual(detachedPre, { eligible: false, status: 'none' })
  const detachedRead = await readPullRequest(repo, '')
  assert.equal(detachedRead.status, 'none')
  const detachedSession = await readSessionPullRequests([repo])
  assert.equal(detachedSession.length, 1)
  assert.equal(detachedSession[0]?.status, 'none')
  assert.equal(detachedSession[0]?.branch, undefined)
})

test('a lean pull-request read joins an in-flight counts read for the same branch', async (t) => {
  const base = realpathSync(os.tmpdir())
  const repo = mkdtempSync(path.join(base, 'pi-pr-coalesce-'))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const calls: string[][] = []
  const fakeGh = async (args: string[]) => {
    calls.push(args)
    await gate
    return {
      stdout: JSON.stringify({
        number: 11,
        title: 'Coalesced PR',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/11',
        headRefName: 'feature/coalesce',
        additions: 14,
        deletions: 3
      })
    }
  }

  const withCounts = readPullRequest(repo, 'feature/coalesce', fakeGh, { counts: true })
  const lean = readPullRequest(repo, 'feature/coalesce', fakeGh, { counts: false })
  release()
  const [countsResult, leanResult] = await Promise.all([withCounts, lean])
  assert.equal(calls.length, 1, 'lean read started a second gh call while counts read was in flight')
  assert.equal(countsResult.status, 'found')
  assert.equal(leanResult.status, 'found')
  assert.equal(countsResult.pullRequest?.additions, 14)
  assert.equal(leanResult.pullRequest?.number, 11)
})

test('a page stays linked without inventing a GitHub state and same-number PRs stay distinct across repositories', () => {
  const a = { number: 7, url: 'https://github.com/me/a/pull/7' }
  const b = { number: 7, url: 'https://github.com/me/b/pull/7' }
  const entries = mergeCreatedPullRequests([{ number: 7 }], [a, b, a])
  assert.deepEqual(entries, [a, b])
  const branch: GitPullRequestReading = {
    status: 'found', readAt: 1, pullRequest: { ...a, title: 'First', isDraft: false, state: 'merged' }
  }
  assert.deepEqual(createdPullRequestViews(entries, { [a.url]: branch }, branch).map(pr => [pr.url, pr.state]),
    [[b.url, undefined], [a.url, 'merged']])
  assert.equal(createdPullRequestViews([b], { [b.url]: branch })[0].state, undefined)
  assert.equal(createdPullRequestViews([{ number: 7 }], {}, branch)[0].state, 'merged')
  assert.deepEqual(createdPullRequestViews([{ number: 9 }], {}, branch), [])
  // Host casing or a trailing slash is the same page; one reading must fill
  // the row instead of dropping back to a bare repository link.
  assert.equal(
    createdPullRequestViews([{ number: 7, url: 'https://GitHub.com/me/a/pull/7/' }], { [a.url]: branch })[0]?.state,
    'merged'
  )
  assert.deepEqual(createdPullRequestsInItems([
    { kind: 'tool', toolName: 'bash', args: { command: 'gh pr create' }, result: a.url, status: 'ok', exitCode: 1 }
  ]), [])
})

test('readPullRequestsByUrl keys holds by hostname, limits machine holds to gh-missing, and releases on success', async () => {
  // 1. An unauthenticated or non-GitHub URL on host A must NOT poison `'machine'` (checkouts)
  //    or block a URL on host B (`github.com`) in the same batch.
  const calls: string[][] = []
  let failHostA = true
  const runGh = async (args: string[]) => {
    calls.push([...args])
    const targetUrl = args[2]?.startsWith('http') ? args[2] : ''
    if (targetUrl.includes('ghe.unauth.invalid') && failHostA) {
      throw Object.assign(new Error('not logged in'), {
        stderr: 'To get started with GitHub CLI, please run: gh auth login'
      })
    }
    if (targetUrl.includes('gitlab.invalid')) {
      throw Object.assign(new Error('not github'), {
        stderr: 'none of the defined remotes is a GitHub remote'
      })
    }
    return {
      stdout: JSON.stringify({
        number: 55,
        title: 'Healthy PR',
        state: 'OPEN',
        isDraft: false,
        url: targetUrl || 'https://github.com/org/repo/pull/55',
        headRefName: 'main'
      })
    }
  }

  const batch = await readPullRequestsByUrl(
    [
      'https://ghe.unauth.invalid/org/repo/pull/1',
      'https://gitlab.invalid/org/repo/pull/2',
      'https://github.com/org/repo/pull/55'
    ],
    process.cwd(),
    runGh
  )
  assert.equal(batch[0]?.reading.status, 'unavailable')
  assert.equal(batch[0]?.reading.reason, 'not-authenticated')
  assert.equal(batch[1]?.reading.status, 'unavailable')
  assert.equal(batch[1]?.reading.reason, 'not-github')
  assert.equal(batch[2]?.reading.status, 'found', 'other hosts must not be poisoned by a failed URL host')
  assert.equal(batch[2]?.reading.pullRequest?.number, 55)

  // Local checkout probe on the same runner must NOT be blocked by the unauthenticated URL host.
  const checkoutReading = await readPullRequest(process.cwd(), 'main', runGh)
  assert.equal(checkoutReading.status, 'found', 'URL auth failure must not set a global machine hold')

  // Host A stays held while unauthenticated, and clearing holds + succeeding releases it cleanly.
  const callsBeforeRepeat = calls.length
  const heldAgain = await readPullRequestsByUrl(['https://ghe.unauth.invalid/org/repo/pull/9'], process.cwd(), runGh)
  assert.equal(heldAgain[0]?.reading.reason, 'not-authenticated')
  assert.equal(calls.length, callsBeforeRepeat, 'same failing host should stay held')

  resetPullRequestProbeHolds(runGh)
  failHostA = false
  const recovered = await readPullRequestsByUrl(['https://ghe.unauth.invalid/org/repo/pull/9'], process.cwd(), runGh)
  assert.equal(recovered[0]?.reading.status, 'found')

  // 2. `gh-missing` (ENOENT) DOES set a machine-wide hold across hosts and checkouts.
  let missingCalls = 0
  const missingGh = async () => {
    missingCalls += 1
    throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
  }
  const firstMissing = await readPullRequestsByUrl(['https://host1.example/a/b/pull/1'], process.cwd(), missingGh)
  assert.equal(firstMissing[0]?.reading.reason, 'gh-missing')
  const secondMissing = await readPullRequestsByUrl(['https://host2.example/a/b/pull/2'], process.cwd(), missingGh)
  assert.equal(secondMissing[0]?.reading.reason, 'gh-missing')
  const checkoutMissing = await readPullRequest(process.cwd(), 'main', missingGh)
  assert.equal(checkoutMissing.reason, 'gh-missing')
  assert.equal(missingCalls, 1, 'gh-missing must set a machine-wide hold')
})

test('a single unreadable pull request page does not hold every page on its host', async () => {
  const bad = 'https://github.com/owner/repo/pull/1'
  const good = 'https://github.com/owner/repo/pull/2'
  let calls = 0
  const runGh = async (args: string[]) => {
    calls += 1
    if (args[2] === bad) throw Object.assign(new Error('timed out'), { killed: true })
    return {
      stdout: JSON.stringify({
        number: 2,
        title: 'Healthy neighbour',
        state: 'OPEN',
        isDraft: false,
        url: good,
        headRefName: 'main'
      })
    }
  }
  const [failed] = await readPullRequestsByUrl([bad], process.cwd(), runGh)
  assert.equal(failed.reading.status, 'unavailable')
  assert.equal(failed.reading.reason, 'error')
  const afterFailure = calls
  const [healthy] = await readPullRequestsByUrl([good], process.cwd(), runGh)
  assert.equal(healthy.reading.status, 'found')
  assert.equal(calls, afterFailure + 1, 'another page on the same host is still asked')
  const [held] = await readPullRequestsByUrl([bad], process.cwd(), runGh)
  assert.equal(held.reading.status, 'unavailable')
  assert.equal(calls, afterFailure + 1, 'the failed page itself stays held for the transient window')
})
