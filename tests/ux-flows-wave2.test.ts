import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

test('Finding 1: CommitDialog and TaskPanel allow pushing clean repos, guard mid-flight close, render clean-tree errors, and scope drafts by repo', () => {
  const taskPanel = read('src/renderer/src/components/TaskPanel.tsx')
  const commitDialog = read('src/renderer/src/components/CommitDialog.tsx')

  assert.doesNotMatch(taskPanel, /disabled=\{Boolean\(git\.clean\)\}/, 'TaskPanel must not lock out Commit or Push on clean trees')
  assert.match(taskPanel, /refreshing \|\| gitReadAt === 0/, 'the first unread status must not say Git is unavailable')
  assert.match(taskPanel, /onOpenCommit=\{\(hash\) => setCommitHash\(hash\)\}/, 'TaskPanel must wire onOpenCommit to CommitDetailDialog')
  assert.match(taskPanel, /<CommitDetailDialog hash=\{commitHash\}/, 'TaskPanel must render CommitDetailDialog')

  assert.match(commitDialog, /function draftStorageKey\(root: string\)/, 'CommitDialog must scope draft key by repository root')
  assert.match(commitDialog, /!git \? \([\s\S]{0,120}?t\('Reading Git status'\)/, 'an unread tree must not be called a non-repository')
  assert.match(commitDialog, /useDialogFocus\(dialogRef, requestClose\)/, 'CommitDialog must guard Escape via requestClose')
  assert.match(commitDialog, /onMouseDown=\{requestClose\}/, 'CommitDialog must guard backdrop close while busy')
  assert.match(commitDialog, /disabled=\{busy\} onClick=\{requestClose\}/, 'CommitDialog Cancel must be disabled while busy')
  assert.match(commitDialog, /if \(result\.ok\) onClose\(\)\s*else setError\(result\.error \?\? t\('Could not push branch'\)\)/, 'CommitDialog push must surface !result.ok inline')

  const filesBranchEnd = commitDialog.indexOf('{error ? <p className="commit__error"')
  const filesBranchStart = commitDialog.indexOf('{!pendingPush && files.length > 0 ? (')
  let depth = 0
  let filesBranchClose = -1
  for (let i = filesBranchStart; i < commitDialog.length && filesBranchStart > 0; i += 1) {
    const ch = commitDialog[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        filesBranchClose = i
        break
      }
    }
  }
  assert.ok(filesBranchStart > 0 && filesBranchClose > filesBranchStart && filesBranchEnd > filesBranchClose, 'commit__error must render outside the files.length > 0 branch')
  const historyIdx = commitDialog.indexOf('className="commit__history"')
  assert.ok(historyIdx > filesBranchClose, 'commit__history must render outside the files.length > 0 branch')
})

test('Finding 2: CreateResourceDialog guards Escape/inputs while busy and ResourceManager fixes subagent prefix, error scoping, and load races', () => {
  const resource = read('src/renderer/src/components/ResourceManager.tsx')

  assert.match(resource, /useDialogFocus\(dialogRef, requestClose\)/, 'CreateResourceDialog must pass busy-guarded requestClose to useDialogFocus')
  assert.match(resource, /value=\{name\}[\s\S]{0,120}?disabled=\{busy\}/, 'custom Name input must be disabled while busy')
  assert.match(resource, /value=\{description\}[\s\S]{0,120}?disabled=\{busy\}/, 'custom Description textarea must be disabled while busy')
  assert.match(resource, /!settings\.subagentModel\.includes\('\/'\)/, 'ResourceManager must not double-prefix provider on subagentModel')
  assert.match(resource, /\(filter === 'plugin' \|\| filter === 'skill'\) && packagesError/, 'packagesError must be scoped to plugin/skill tabs')
  assert.match(resource, /filter === 'mcp' && mcpError/, 'mcpError must be scoped to MCP tab')
  assert.match(resource, /filter === 'mcp' && mcpConfig\?\.errors\.length/, 'mcpConfig errors must be scoped to MCP tab')
  assert.match(resource, /if \(!mountedRef\.current \|\| seq !== requestSeqRef\.current\) return/, 'ResourceManager load must guard stale/unmounted responses')
  assert.equal((resource.match(/setBusy\(\{ key, action: 'update' \}\)/g) ?? []).length, 2, 'enabling a row must not look like a removal')
  assert.equal((resource.match(/setBusy\(\{ key, action: 'remove' \}\)/g) ?? []).length, 2)
  assert.equal((resource.match(/t\(removing \? 'Removing…' : 'Remove'\)/g) ?? []).length, 4, 'each trash control names the removal on both its label and its title')
  assert.match(resource, /updating \? t\('Updating…'\)/, 'a switch in flight must say it is updating')
})

test('Finding 3: Marketplace opens real GitHub URLs, clears stale tab cards, ignores stale refresh, and keeps two sections', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')

  assert.match(marketplace, /const target = entry\.repo \? `https:\/\/github\.com\/\$\{entry\.repo\}` : entry\.url/, 'openGithub must open github.com when entry.repo is set')
  assert.match(
    marketplace,
    /const switchKind = \(next: MarketplaceKind\) => \{[\s\S]{0,160}?setKind\(next\)[\s\S]{0,80}?setCategory\(null\)/,
    'switchKind only changes the section; the shelf is already local'
  )
  assert.doesNotMatch(marketplace, /piCatalog|setSnapshot\(EMPTY_SNAPSHOT\)/, 'the shop must not read the Pi community catalog')
  assert.match(marketplace, /officialMarketplaceEntries\(\)/, 'curated upstream packages are part of the shelf')
  assert.match(marketplace, /Promise<'ok' \| 'error' \| 'stale'>/, 'refresh must distinguish a stale shelf read from an error')
  assert.match(marketplace, /if \(outcome === 'ok'\) showToast\('success', t\('Marketplace updated'\)\)\s*else if \(outcome === 'error'\) showToast\('error', t\('Could not refresh the marketplace'\)\)/, 'refresh must not toast an error on stale requests')
  // The shop keeps two sections and one search row: themes and prompt
  // templates are files the agent reads, and the sort control and Mine filter
  // are gone from the page.
  assert.match(
    marketplace,
    /const MARKETPLACE_TABS: \{ kind: MarketplaceKind; label: string; icon: typeof Package \}\[\] = \[/,
    'the shop must define its sections'
  )
  assert.match(
    marketplace,
    /\{ kind: 'plugin', label: 'Plugins', icon: Package \},\s*\{ kind: 'skill', label: 'Skills', icon: Sparkles \}/,
    'only plugins and skills are sections'
  )
  assert.doesNotMatch(marketplace, /SORT_OPTIONS|mineOnly|setSort\(/, 'the removed sort and Mine controls are back')
  assert.match(marketplace, /aria-label=\{t\(refreshing \? 'Refreshing…' : 'Refresh'\)\}/, 'the shop refresh must say it is refreshing')
  // An installed entry's action is Use (it opens nothing here, so no ellipsis),
  // and it leaves the shop for a conversation whose composer wears the entry's
  // chip; the card body opens a details sheet.
  assert.match(
    marketplace,
    /installed \? t\('Use'\) : t\('Install'\)/,
    'installed entries must offer Use'
  )
  assert.match(
    marketplace,
    /attachComposerUse\(use\)/,
    'Use must hand the plugin or skill to the new conversation as a chip'
  )
  assert.doesNotMatch(
    marketplace,
    /insertIntoComposer\(reference/,
    'Use must not type a reference into the box'
  )
  assert.match(
    marketplace,
    /await store\.newChat\(\)/,
    'Use must open a conversation'
  )
  assert.match(marketplace, /onClick=\{\(\) => onOpen\(entry\)\}/, 'a card must open its details')
  assert.match(
    marketplace,
    /className="modal modal--marketplace-detail"/,
    'the details sheet needs its own surface'
  )
  assert.match(
    marketplace,
    /entry\.tags\.length > 0[\s\S]{0,160}?marketplace-detail__tags/,
    'the details sheet must show the tags'
  )
})

test('Finding 4: SwarmPanel attaches ResizeObserver after spawn, stops WorkerDetail Escape propagation, explains disabled mode button, and fixes dark contrast', () => {
  const swarm = read('src/renderer/src/components/SwarmPanel.tsx')
  const css = read('src/renderer/src/styles/swarm-panel.css')

  assert.match(swarm, /const hasData = workers\.length > 0 \|\| snapshot\.assignments\.length > 0/, 'SwarmPanel must track hasData for ResizeObserver attachment')
  assert.match(swarm, /if \(node\.clientWidth === 0\) return/, 'ResizeObserver must ignore hidden zero-width measurements')
  assert.match(swarm, /\}, \[hasData\]\)/, 'ResizeObserver effect must depend on hasData')
  assert.match(swarm, /if \(event\.key !== 'Escape'\) return\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)/, 'WorkerDetail Escape must call stopPropagation')
  assert.match(swarm, /title=\{!swarmMode && isStreaming \? t\('Stop the current run before changing modes'\) : undefined\}/, 'Disabled Use Swarm Mode button must explain why')
  assert.match(swarm, /t\(stoppingThis \? 'Stopping…' : 'Stop'\)/, 'a worker stop must name the stop in flight')
  assert.match(swarm, /stoppingName === '\*' \? 'Stopping…' : 'Stop all'/, 'Stop all must stay itself while one worker stops')
  assert.match(css, /\.swarm__filter\[aria-pressed='true'\] > span\s*\{\s*color:\s*var\(--text-secondary\);/, 'Active filter count must use --text-secondary for dark WCAG contrast')

  // The console: one shared lamp, lanes that carry their hand-overs, a split
  // board when the panel is maximized, and Escape owned only by what is open.
  assert.match(swarm, /import \{ StatusSignal \} from '\.\/StatusSignal'/, 'a lane must wear the shared status signal')
  assert.doesNotMatch(swarm, /Loader2|swarm__mark/, 'the Swarm page must not keep its own spinner or breathing dot')
  assert.match(swarm, /className="swarm__lane-blocks"/, 'each lane must list the hand-overs it was given')
  assert.match(swarm, /className="swarm__reader"[\s\S]{0,500}?onKeyDown=\{leaveReader\}/, 'the assignment reader must own Escape inside itself')
  assert.match(css, /repeat\(auto-fill, minmax\(132px, 1fr\)\)/, 'dispatch blocks must wrap inside the lane')
  assert.match(css, /@container \(min-width: 880px\)/, 'the maximized panel must split the board and the inspector')
  assert.match(
    css,
    /@container \(min-width: 880px\)[\s\S]*?\.swarm__identity\s*\{[^}]*flex-direction:\s*column/,
    'the status column must stack the role under the name'
  )
  assert.match(css, /\.swarm__progress > span\[data-tone='completed'\]/, 'the composition bar must paint the completed share')

  // Console upgrades: stable clientKey across draft->file promotion, isolated 1 Hz
  // ElapsedTick + memoized LaneRow/WorkerInspector, CommitDetailDialog via lazyDoor,
  // detailsTruncated hydration, useId() unique landmarks, light-theme surface
  // separation, forced-colors fallback, hover contrast lift, and Swarm status preservation.
  assert.match(swarm, /const clientKey = useAppStore\(\(state\) => state\.clientKey\)/, 'SwarmPanel must key SwarmSession by stable clientKey')
  assert.match(swarm, /const CommitDetailDialog = lazyDoor\(/, 'SwarmPanel must lazy-load CommitDetailDialog via lazyDoor')
  assert.match(swarm, /const ElapsedTick = memo\(/, 'SwarmPanel must isolate 1 Hz ticks inside ElapsedTick')
  assert.match(swarm, /const LaneRow = memo\(/, 'LaneRow must be memoized')
  assert.match(swarm, /const WorkerInspector = memo\(/, 'WorkerInspector must be memoized')
  assert.match(swarm, /parent\?\.detailsTruncated \|\| parent\?\.resultTruncated/, 'SwarmPanel must hydrate truncated details as well as truncated results')
  assert.match(swarm, /className="swarm__lanes" aria-label=\{t\('Workers'\)\}/, 'worker list must carry a stable accessible label')
  assert.doesNotMatch(swarm, /id="swarm-worker-detail"|id="swarm-detail-name"/, 'SwarmPanel must use useId() instead of hardcoded landmark IDs')
  assert.match(swarm, /t\(narrow \? 'Back' : 'Close'\)/, 'wide split inspector must say Close instead of Back')
  assert.match(swarm, /className="swarm__search-input"/, 'SwarmPanel must expose a cross-lane search input')
  assert.match(swarm, /className="swarm__backlog"/, 'SwarmPanel must render unclaimed shared backlog items')
  assert.match(swarm, /Swarm Mode is off\. Workers are idle\./, 'idle Swarm-Mode-off notice must not claim workers are still finishing')
  assert.match(swarm, /onStopWorker=\{stop\}/, 'LaneRow must receive a stable stop callback to preserve memo')
  assert.match(swarm, /onStop=\{stop\}\s+onDisband=\{disband\}/, 'WorkerInspector must receive stable stop/disband callbacks to preserve memo')
  assert.match(swarm, /const canDisband = live && isLiveWorker && !lane\.retired && !busy/, 'Disband must require live roster membership')
  assert.match(swarm, /worker\.worktree\.replace\(\/\[\\\\\/\]\+\$\/, ''\)/, 'unmerged worktree Files changed clicks must open the worktree copy')
  assert.match(swarm, /if \(filter !== 'all' && filter !== 'active'\) return \[\]/, 'backlog must respect worker status filters')
  assert.match(swarm, /live && \(team\?\.mode === 'folder' \|\| laneWorkers\.some\(\(worker\) => worker\.sharedFolder\)\)/, 'shared-folder direct-edit warning must stay visible with team envelope')
  assert.match(css, /:root\[data-theme='light'\] \.swarm__task\s*\{\s*background:\s*var\(--surface-chrome\);/, 'light-theme task cards must separate from white canvas')
  assert.match(css, /:root\[data-theme='light'\] \.swarm__inspector,\s*:root\[data-theme='light'\] \.swarm__inspector-head\s*\{\s*background:\s*var\(--surface-chrome\);/, 'light-theme inspector must separate from white canvas')
  assert.match(css, /\.swarm__worker\[data-selected\] \.swarm__lane-activity:not\(\[data-status='failed'\]\):not\(\[data-status='warn'\]\)/, 'selected lane must preserve amber warning activity color')
  assert.match(css, /\.swarm__worker\[data-selected\] \.swarm__pill\[data-tone='danger'\]\s*\{\s*background:\s*var\(--surface-canvas\);/, 'selected-lane danger pill must clear dark AA contrast')
  assert.match(css, /\.swarm__chips li code\s*\{[^}]*overflow-wrap:\s*anywhere;/, 'long path chips must wrap instead of causing horizontal overflow')
  assert.match(css, /\.swarm__filter:hover > span\s*\{\s*color:\s*var\(--text-secondary\);/, 'filter counts must clear dark hover contrast')
  assert.match(css, /\.swarm__task:hover \.swarm__task-meta\s*\{\s*color:\s*var\(--text-secondary\);/, 'dark hover task meta must lift contrast to --text-secondary')
  assert.match(css, /\.swarm__turn:hover \.swarm__turn-open\s*\{\s*color:\s*var\(--text-secondary\);/, 'dark hover turn open label must lift contrast to --text-secondary')
  assert.match(css, /\.swarm__board > \.swarm__notice\s*\{\s*padding:/, 'empty-filter notice inside board must have padding')
  assert.match(css, /@media \(forced-colors: active\)\s*\{\s*\.swarm__progress/, 'progress bar must retain visibility in forced-colors mode')
  assert.match(css, /\.swarm__task\[data-status='dispatched'\]/, 'dispatched tasks must have an explicit border tone')

  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /key === GOAL_STATUS_KEY \|\| key === SWARM_STATUS_KEY/, 'setStatus must preserve whitespace in SWARM_STATUS_KEY JSON')
  assert.match(store, /disbandSwarmWorker:\s*\(name:\s*string,\s*sessionKey\?:\s*string\)\s*=>\s*Promise<boolean>/, 'disbandSwarmWorker must report success boolean')
  assert.match(store, /async disbandSwarmWorker\(name, sessionKey\)/, 'store must expose disbandSwarmWorker action')
  assert.equal(translate('Open the swarm page', 'zh-CN'), '打开蜂群页')
  for (const key of [
    'Integrate swarm',
    'Disband team',
    'Open Swarm',
    'Swarm team',
    'Waiting for approval',
    'Shared backlog',
    'Reveal worktree',
    'Latest merge',
    'Team alerts',
    'Ask lead',
    'Resolve conflict',
    'Disband',
    'Revert worker',
    'Show {count} earlier',
    'Search workers or tasks',
    'Unmerged',
    'Recent tools',
    'Files changed',
    'No workers or tasks match this search'
  ]) {
    assert.notEqual(translate(key, 'zh-CN'), key, `${key} must have a zh-CN translation`)
  }
})

test('Finding 5: SubagentConversation renders errors after turns, ticks timer, offers Stop, and the subagent stage survives draft rekey', () => {
  const conv = read('src/renderer/src/components/SubagentConversation.tsx')
  const stage = read('src/renderer/src/components/SubagentStage.tsx')
  const css = read('src/renderer/src/styles/subagent-conversation.css')

  assert.match(conv, /window\.setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/, 'SubagentConversation must tick elapsed duration every 1s while active')
  assert.match(conv, /stopping \? t\('Stopping…'\) : t\('Stop'\)/, 'a subagent stop must name the stop in flight')
  assert.match(conv, /disabled=\{stopping\}/, 'a second press must not send another cancel')
  assert.match(conv, /active \? t\('Waiting for output…'\) : t\('No output yet'\)/, 'Empty non-running tasks must not claim Waiting for output')
  assert.match(conv, /\{task\.errorMessage \? \(\s*<div className="subagent-conversation__error" role="alert">/, 'SubagentConversation must always render task.errorMessage regardless of turns.length')
  // The stage is the conversation area's reading of a child now; it resolves
  // the task the same way the removed panel did, including the draft→file
  // rekey fallback and the Stop wiring.
  assert.match(stage, /if \(!isDirectActive && !state\.threads\[selection\.sessionKey\]\) \{\s*const fallbackTask = findSubagentTask\(state\.items, selection\.taskId\)/, 'SubagentStage must fall back to state.items after draft->file rekey')
  assert.match(stage, /onCancel=\{/, 'SubagentStage must wire onCancel to SubagentConversation')
  assert.equal(/useAppStore\(\s*\(?state\)?\s*=>\s*state\.threads\s*\)/.test(stage), false, 'SubagentStage must not subscribe directly to state.threads')
  assert.match(css, /\.subagent-conversation__error\b/, 'subagent-conversation.css must style inline error alert')
  assert.match(css, /\.subagent-conversation__stop\b/, 'subagent-conversation.css must style header stop control')
})

test('the preset form lets the reader name the provider and adjust its endpoint', () => {
  const editor = read('src/renderer/src/components/models/ProviderEditor.tsx')
  const hook = read('src/renderer/src/hooks/useProviders.ts')

  // The row the reader picked supplies the format and models even after the
  // address is edited, so the selection cannot be derived from `baseUrl`.
  assert.match(editor, /const \[presetId, setPresetId\] = useState\(''\)/)
  assert.match(editor, /const selectedPreset = presetRows\.find\(row => row\.key === presetId\)\?\.preset/)
  assert.match(editor, /setPresetId\(value\)/)
  assert.match(editor, /setMode\('custom'\); setPresetId\(''\); clearPreset\(\)/)

  // The name the pane head shows, the address the requests use, and the
  // prefilled models all sit in the collapsed Custom settings at the bottom.
  const start = editor.indexOf('<details className="provider-custom-settings">')
  assert.ok(start >= 0, 'the preset details are not folded under Custom settings')
  const fields = editor.slice(start, editor.indexOf('</details>', start))
  assert.match(fields, /t\('Custom settings'\)/)
  assert.match(fields, /t\('Provider name'\)/)
  assert.match(fields, /t\('API format'\)/)
  assert.match(fields, /Base URL/)
  assert.match(fields, /change\(\{ name: event\.target\.value \}\)/)
  assert.match(fields, /change\(\{ api: value as ProviderApi \}\)/)
  assert.match(fields, /change\(\{ baseUrl: event\.target\.value \}\)/)
  assert.match(fields, /provider-custom-settings__models">\{modelList\}/)

  // A slow catalog read still fills a preset's models when only the address
  // changed; leaving the preset is what invalidates it.
  assert.doesNotMatch(hook, /sameBaseUrl/)
})

test('Finding 6: Models settings remove a model from its row, support provider reload/retry & remove guard, and AgentSettings preserves uncatalogued saved models', () => {
  const list = read('src/renderer/src/components/models/ModelList.tsx')
  const settings = read('src/renderer/src/components/models/ModelsSettings.tsx')
  const editor = read('src/renderer/src/components/models/ProviderEditor.tsx')
  const parameters = read('src/renderer/src/components/models/ModelParameters.tsx')
  const hook = read('src/renderer/src/hooks/useProviders.ts')
  const agent = read('src/renderer/src/components/settings/AgentSettings.tsx')
  const css = read('src/renderer/src/styles/providers.css')

  assert.match(list, /data-default=\{isDefault \|\| undefined\}/, 'ModelList row must carry data-default attribute')
  // The page stopped restating the app's default: the badges on the provider
  // row, the detail head and the model row are gone, and the default model is
  // simply the one whose details offer no "Use as default".
  assert.doesNotMatch(list, /provider-models__default-badge|provider-models__default-note/, 'the model list must not tag the default model')
  assert.doesNotMatch(settings, /provider-row__badge/, 'the provider rail must not tag the default provider')
  assert.doesNotMatch(settings, /provider-detail__badge">\{t\('Default'\)\}/, 'the detail head must not restate the default')
  // Removal is a control on the row itself, beside the switch; opening the
  // parameters first was the only door out of the list.
  assert.match(list, /className="icon-btn provider-models__row-remove"/, 'a custom model row must carry its own remove control')
  assert.match(
    list,
    /aria-label=\{`\$\{t\('Remove model'\)\}: \$\{model\.id \|\| t\('New model'\)\}`\}/,
    'the row remove control must name the model it removes'
  )
  assert.match(list, /onClick=\{\(\) => requestRemove\(model\)\}/, 'the row remove control must run the same guard as the details action')
  assert.match(hook, /const reload = useCallback\(/, 'useProviders must expose reload()')
  assert.match(hook, /const \[removingId, setRemovingId\]/, 'useProviders must guard concurrent provider removals')
  assert.match(hook, /if \(busy === 'save'\) return/, 'useProviders cancel must not drop an in-flight save')
  assert.match(settings, /!controller\.loading && !controller\.loadError && !controller\.providers\.length/, 'ModelsSettings must suppress first-run empty state on loadError')
  assert.match(settings, /onClick=\{\(\) => void controller\.reload\(\)\}[\s\S]{0,60}?t\('Try again'\)/, 'ModelsSettings must offer Try again on loadError')
  assert.match(settings, /aria-label=\{`\$\{t\(removing \? 'Deleting…' : 'Edit provider'\)\}: \$\{provider\.name\}`\}/, 'the provider row must name who it edits, and the one being removed must say so')
  assert.match(settings, /aria-label=\{`\$\{t\(controller\.removingId === editingProvider\.id \? 'Deleting…' : 'Delete provider'\)\}: \$\{editingProvider\.name\}`\}/, 'Delete button must name the provider, and say when that removal is in flight')
  assert.match(editor, /disabled=\{busy === 'save'\}[\s\S]{0,160}?t\('Cancel'\)/, 'ProviderEditor Cancel must disable during save')
  // A catalog fetch and a save both take long enough that the idle verb would
  // read as a press that never landed.
  assert.match(list, /aria-busy=\{fetching \|\| undefined\}[\s\S]{0,180}?fetching \? t\('Fetching…'\) : t\('Fetch model list'\)/)
  assert.match(editor, /aria-busy=\{busy === 'save' \|\| undefined\}[\s\S]{0,180}?busy === 'save' \? t\('Saving…'\) : t\('Save and use'\)/)
  assert.match(editor, /aria-busy=\{busy === 'probe' \|\| undefined\}[\s\S]{0,220}?busy === 'probe' \? t\('Testing…'\) : t\('Test connection'\)/)
  // The page is a master-detail workbench: the list never goes away while a
  // provider is edited, and the form's body scrolls inside a card whose footer
  // keeps Cancel/Save on its floor.
  assert.match(settings, /className="provider-workbench"/, 'ModelsSettings must draw the workbench card')
  assert.match(settings, /className="provider-rail" role="group" aria-label=\{t\('Providers'\)\}/, 'the provider list must stay in the card')
  assert.match(settings, /className="provider-detail"/, 'the editor must sit in the detail pane')
  assert.match(
    css,
    /\.provider-workbench \{[^}]*grid-template-columns: minmax\(200px, 264px\) minmax\(0, 1fr\);/,
    'the workbench must be the two-pane grid'
  )
  assert.match(editor, /className="provider-editor__body"/, 'the form body must scroll on its own')
  assert.match(editor, /className="provider-editor__footer"[\s\S]{0,400}?t\('Cancel'\)/, 'the footer must hold Cancel')
  assert.match(agent, /value=\{defaultModel \? modelSpec\(defaultModel\) : \(settings\.model \?\? ''\)\}/, 'AgentSettings must preserve uncatalogued saved default model')
  assert.match(agent, /value=\{subagentModel \? modelSpec\(subagentModel\) : \(settings\.subagentModel \?\? ''\)\}/, 'AgentSettings must preserve uncatalogued saved subagent model')
  assert.match(
    css,
    /\.provider-models\[data-external='false'\] \.provider-models__columns,\s*\.provider-models\[data-external='false'\] \.provider-models__row \{\s*grid-template-columns: var\(--ctl-md\) minmax\(0, 1fr\) minmax\(0, 1\.15fr\) 36px var\(--ctl-md\);/,
    'a custom model row must reserve its remove column'
  )
  assert.match(css, /\.provider-models__row-remove:hover:not\(:disabled\)[\s\S]{0,80}?color: var\(--status-danger\);/, 'the row remove control turns dangerous under the pointer')
  assert.doesNotMatch(css, /provider-models__default-badge|provider-models__default-note/, 'providers.css must not keep the retired Default rules')
  // The model's detail fields are read in groups, and a field that follows Pi
  // says so once — not with a "Not supplied" tag on every label.
  assert.match(parameters, /className="provider-parameter-group" role="group" aria-labelledby=\{limitsId\}/, 'the token limits must form a named group')
  assert.match(parameters, /className="provider-parameter-group" role="group" aria-labelledby=\{capabilitiesId\}/, 'the capabilities must form a named group')
  assert.match(parameters, /const value = model\.sources\?\.\[field\][\s\S]{0,120}?return value \?/, 'a field with no source must not repeat a "Not supplied" tag')
  // The capabilities read as setting rows: name and source on the left, the
  // choices themselves on the right — a segmented control, not a dropdown.
  assert.match(parameters, /className="provider-choice"/, 'a capability must read as one row')
  assert.match(
    parameters,
    /className="segmented segmented--tight provider-choice__control" role="group" aria-label=\{t\(label\)\}/,
    'a capability must show its choices inline'
  )
  assert.match(parameters, /data-active=\{active\} aria-pressed=\{active\}/, 'the chosen capability must be marked on its segment')
  assert.match(css, /\.provider-choice__control \{[\s\S]{0,120}?margin-left: auto;/, "the capability control must hold the row's right edge")
  assert.match(parameters, /className="provider-price-details__chevron"/, 'the price fold needs a visible disclosure chevron')
  assert.match(css, /\.provider-parameter-group__grid \{[\s\S]{0,120}?grid-template-columns: minmax\(0, 1fr\);/, 'the parameter grid starts as one column')
  assert.match(css, /@container \(min-width: 24rem\) \{\s*\.provider-parameter-group__grid \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/, 'two parameter columns must follow the pane width, not the window')
  assert.match(css, /\.provider-choice__control button:disabled \{\s*opacity: 0\.45;/, 'a locked capability control must read as disabled')
  // Removing a configured model asks first, and lands the keyboard on the row
  // that takes its place; a blank row goes without a question.
  assert.match(list, /if \(model\.id\.trim\(\)\) setPendingRemove\(model\)\s*else removeNow\(model\)/, 'only a named model asks before it is removed')
  assert.match(list, /className="btn btn--sm btn--danger provider-models__remove"/, 'removal is the details row\'s one danger action')
  assert.match(list, /title=\{t\('Remove this model\?'\)\}/, 'the removal dialog must name what it removes')
  assert.match(css, /\.provider-models__detail-actions \{[\s\S]{0,240}?border-top: 1px solid var\(--border-soft\);/, 'the actions row must sit behind its own rule')
})

test('Finding 7: ReviewView handles filter Escape/ArrowDown, keys DiffView by file, guards stage/revert, and FileViewer resets find on Markdown preview', () => {
  const review = read('src/renderer/src/components/ReviewView.tsx')
  const viewer = read('src/renderer/src/components/FileViewer.tsx')

  assert.match(review, /if \(event\.key === 'Escape'\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*if \(filter\) setFilter\(''\)\s*else setFilterOpen\(false\)/, 'Review filter must consume Escape without un-maximizing ToolPanel')
  assert.match(review, /if \(event\.key === 'ArrowDown'\) \{[\s\S]{0,160}?\[data-change-file\]/, 'Review filter must move focus to first file on ArrowDown')
  assert.match(review, /<DiffView\s+key=\{file\.path\}/, 'ReviewView must key DiffView by file.path to prevent cross-file gap leaks')
  assert.match(review, /const \[reverting, setReverting\] = useState\(false\)/, 'ReviewView must guard revert with reverting state')
  assert.match(review, /if \(stageBusy\) return\s*setStageAction\(file\.staged \? 'unstage' : 'stage'\)/, 'ReviewView toggleStage must name the git write')
  assert.match(review, /stageAction === 'unstage'/)
  assert.match(review, /copying\s*\?\s*'Copying…'/)
  assert.match(review, /refreshing\s*\?\s*'Refreshing…'/)
  assert.match(review, /if \(savingDiff\) return/)
  assert.match(review, /savingDiff \? t\('Updating…'\)/)
  const changes = read('src/renderer/src/components/InspectorPanel.tsx')
  assert.match(changes, /if \(savingDiff\) return/)
  assert.match(changes, /savingDiff \? t\('Updating…'\)/)
  assert.match(changes, /!git[\s\S]{0,80}?t\('Reading Git status'\)/, 'an unread tree must not say that nothing changed')
  assert.match(viewer, /if \(\(content\?\.language === 'markdown' \|\| content\?\.language === 'html'\) && !sourceMode\) resetFind\(\)/, 'FileViewer must reset find state when switching a rendered document to preview')
  assert.match(viewer, /if \(sourceMode\) resetFind\(\)\s*setSourceMode\(\(value\) => !value\)/, 'FileViewer toggle must immediately reset find when leaving source mode')
})

test('Finding 8: Lightbox scopes Use as reference to conversation surface, shows image load errors, and guards Save dialogs', () => {
  const lightbox = read('src/renderer/src/components/Lightbox.tsx')
  const css = read('src/renderer/src/styles/lightbox.css')

  assert.match(lightbox, /const \{ surface \} = useConversationScope\(\)/, 'Lightbox must read surface from useConversationScope')
  assert.match(lightbox, /const imageTarget = surface === 'side' \? 'side' : 'main'/, 'Lightbox must derive scoped imageTarget')
  assert.match(lightbox, /target: imageTarget,/, 'Lightbox pi:enter-image-mode must include scoped target')
  assert.match(lightbox, /onError=\{\(\) => \{[\s\S]{0,80}?setLoadError\(true\)/, 'Lightbox must handle broken image onError')
  assert.match(lightbox, /className="lightbox__error" role="alert"/, 'Lightbox must render accessible load error fallback')
  assert.match(lightbox, /if \(!inline \|\| saving\) return/, 'Lightbox save must guard concurrent calls')
  assert.match(lightbox, /disabled=\{saving\}/, 'Lightbox Save button must disable while saving')
  assert.match(lightbox, /\{saving \? t\('Saving…'\) : saved \? t\('Saved'\) : t\('Save'\)\}/, 'Lightbox Save must say it is saving')
  assert.match(lightbox, /window\.clearTimeout\(savedTimerRef\.current\)/, 'Lightbox must clean up saved timer on unmount')
  assert.match(css, /\.lightbox__error\b/, 'lightbox.css must style the error fallback')
})

test('Finding 9: MemorySettings and McpDialog offer Try again on load errors, translate error messages, and guard concurrent mutations', () => {
  const memory = read('src/renderer/src/components/MemorySettings.tsx')
  const mcp = read('src/renderer/src/components/McpDialog.tsx')

  assert.match(memory, /const loadMemories = useCallback\(/, 'MemorySettings must extract loadMemories')
  assert.match(memory, /loadError && !state \? \([\s\S]{0,360}?t\('Try again'\)/, 'MemorySettings must show error + Try again instead of empty state when load fails')
  assert.match(memory, /disabled=\{learning \|\| clearing \|\| deletingId !== null \|\| state\?\.generating === true\}/, 'MemorySettings delete must disable during clearing or active delete')
  assert.match(memory, /aria-label=\{`\$\{t\(deletingId === entry\.id \? 'Deleting…' : 'Delete memory'\)\}: \$\{memoryPreview\(entry\.text\)\}`\}/, 'MemorySettings delete button must name the memory, and the row in flight must say it is deleting')
  assert.match(memory, /t\(errorText\(error\)\)/, 'MemorySettings must translate error messages via t()')
  assert.match(memory, /if \(savingKey\) return/)
  assert.match(memory, /saveChoice\('use'/)
  assert.match(memory, /saveChoice\('learn'/)
  assert.match(memory, /saveChoice\('model'/)
  assert.match(memory, /savingKey === 'use' \? t\('Updating…'\)/)

  assert.match(mcp, /if \(!mountedRef\.current \|\| seq !== requestSeqRef\.current\) return/, 'McpDialog load must guard request sequence and unmount')
  assert.match(mcp, /disabled=\{state === 'loading'\}/, 'McpDialog Refresh must disable while loading')
  assert.match(mcp, /aria-label=\{t\(state === 'loading' \? 'Refreshing…' : 'Refresh'\)\}/, 'McpDialog Refresh must say it is refreshing')
  assert.match(mcp, /Could not read the MCP configuration\.[\s\S]{0,160}?t\('Try again'\)/, 'McpDialog error state must include inline Try again')
})

test('Finding 10: CommitDetailDialog, CommitHistoryDialog, SessionTreeDialog, and UsagePanel fix stale diffs, nav/retry, fork guards, and scoped stats', () => {
  const detail = read('src/renderer/src/components/CommitDetailDialog.tsx')
  const history = read('src/renderer/src/components/CommitHistoryDialog.tsx')
  const tree = read('src/renderer/src/components/SessionTreeDialog.tsx')
  const usagePanel = read('src/renderer/src/components/UsagePanel.tsx')
  const usageBar = read('src/renderer/src/components/UsageBar.tsx')

  assert.match(detail, /const refresh = useCallback\(async \(\) => \{\s*setDiffs\(\{\}\)/, 'CommitDetailDialog refresh must clear cached diffs')
  assert.match(detail, /onClick=\{\(\) => void refresh\(\)\}/, 'CommitDetailDialog header Refresh must call refresh()')
  assert.match(detail, /aria-label=\{t\(state === 'loading' \? 'Refreshing…' : 'Refresh'\)\}/, 'CommitDetailDialog refresh must say it is refreshing')
  assert.match(detail, /aria-label=\{t\(copyingPatch \? 'Copying…' : 'Copy the patch'\)\}/, 'CommitDetailDialog copy must say it is copying')
  assert.match(tree, /aria-label=\{t\(state\.status === 'loading' \? 'Refreshing…' : 'Refresh the session tree'\)\}/, 'the session tree refresh must say it is refreshing')

  // The read must carry the root it was opened for; the window is the dialog's
  // own state now (it grows a page per press), so only the root is pinned here.
  assert.match(history, /window\.pi\.git\.changeGraph\([A-Za-z_$][\w$]*, expectedRoot\)/, 'CommitHistoryDialog must pass expectedRoot to git.changeGraph')
  assert.match(history, /The recent commits could not be read\.[\s\S]{0,180}?t\('Try again'\)/, 'CommitHistoryDialog must render inline Try again on error')
  assert.match(history, /!git \? \([\s\S]{0,160}?t\('Reading Git status'\)/)
  assert.match(history, /showToast\(t\('The clipboard is not available'\), 'error'\)/, 'CommitHistoryDialog must toast clipboard errors')
  assert.match(history, /copied === key \? <Check size=\{12\} \/> : <Copy size=\{12\} \/>/, 'CommitHistoryDialog must swap Copy icon to Check on copy')
  assert.match(history, /data-commit-row=\{commit\.fullHash\}/, 'CommitHistoryDialog rows must carry data-commit-row')
  // Virtualized rows navigate by commit index across the full (or filtered) list,
  // including rows that are not mounted, and focus the destination without clicking it.
  const historyKeyStart = history.indexOf('const onListKeyDown = ')
  assert(historyKeyStart >= 0, 'CommitHistoryDialog must support arrow navigation')
  const historyKeyEnd = history.indexOf('\n  }\n', historyKeyStart)
  const historyKeys = history.slice(historyKeyStart, historyKeyEnd < 0 ? undefined : historyKeyEnd)
  assert.match(historyKeys, /const currentHash = target\.dataset\.commitRow\s*const currentIndex = (?:commits|visibleCommits)\.findIndex\(\(entry\) => entry\.fullHash === currentHash\)/, 'CommitHistoryDialog navigation must start from the focused commit in the full list')
  assert.match(historyKeys, /next = rowIndexAfterKey\(event\.key, currentIndex, (?:commits|visibleCommits)\.length\)/, 'CommitHistoryDialog must support arrow navigation')
  assert.match(historyKeys, /commitGraphScrollTopForRow\(next, list\.scrollTop, viewportHeight\)/, 'CommitHistoryDialog arrow navigation must scroll offscreen commits into view')
  assert.match(historyKeys, /mountedRow\.focus\(\{ preventScroll: true \}\)[\s\S]*pendingFocusHashRef\.current = nextCommit\.fullHash/, 'CommitHistoryDialog arrow navigation must focus mounted and deferred rows')
  assert.doesNotMatch(historyKeys, /\.click\(\)/, 'CommitHistoryDialog arrow navigation must not click a row')
  assert.match(history, /onKeyDown=\{onListKeyDown\}/, 'CommitHistoryDialog must attach its arrow navigation to the commit list')
  assert.match(history, /useLayoutEffect\(\(\) => \{\s*const hash = pendingFocusHashRef\.current\s*if \(!hash\) return\s*const row = rowsRef\.current\?\.querySelector<HTMLElement>\([\s\S]{0,160}?\n\s*if \(!row\) return\s*pendingFocusHashRef\.current = null\s*row\.focus\(\{ preventScroll: true \}\)/, 'CommitHistoryDialog must focus the destination after virtualized rows mount')
  assert.doesNotMatch(history, /rows\[next\]\.click\(\)/, 'CommitHistoryDialog arrow navigation must move focus only')
  // The change graph is a table with lanes and ref chips, not a one-line log
  // list: the graph column is laid out from the commits, a chip names its kind,
  // and the selected row answers on the strip below instead of a second dialog.
  assert.match(history, /layoutCommitGraph\((?:commits|visibleCommits) \?\? \[\]\)/, 'CommitHistoryDialog must draw the lane layout')
  assert.match(history, /data-kind=\{ref\.kind\}/, 'each ref chip must carry its kind')
  assert.match(history, /setDetailHash\(selectedCommit\.hash\)/, 'the detail strip must open the commit its row names')
  assert.match(history, /insertIntoComposer\(`commit \$\{selectedCommit\.hash\}/, 'Add to context must insert a commit reference into the composer')
  assert.doesNotMatch(history, /commit-history-float/, 'the change graph no longer renders the old float list')

  assert.match(
    tree,
    /row\.hasChildren \? \(\s*<button[\s\S]{0,400}?aria-expanded=\{row\.childrenOpen\}/,
    'SessionTreeDialog branch chevrons must declare aria-expanded'
  )
  assert.match(
    tree,
    /session-tree__chevron session-tree__chevron--leaf" aria-hidden="true"/,
    'a leaf row must draw a decorative slot instead of a disabled button'
  )
  assert.match(tree, /const busyForking = forking !== null/, 'SessionTreeDialog must track busyForking across all rows')
  assert.match(tree, /useDialogFocus\(dialogRef, requestClose\)/, 'SessionTreeDialog must guard Escape while forking')
  assert.match(tree, /disabled=\{state\.status === 'loading' \|\| busyForking\}/, 'SessionTreeDialog Refresh must disable while forking')
  assert.match(tree, /isForking=\{busyForking\}/, 'SessionTreeDialog must disable all rows Fork buttons while forking')
  assert.match(tree, /forkingThis=\{forking === row\.id\}/, 'only the chosen row names the fork in flight')
  assert.match(tree, /forkingThis \? 'Forking…' : 'Fork from this prompt'/)

  assert.doesNotMatch(usagePanel, /useAppStore\(\(state\) => state\.stats\)/, 'UsagePanel must not read Main stats directly from useAppStore')
  assert.match(usagePanel, /useSessionViewSlice\(\)/, 'UsagePanel must fall back to scoped session slice')
  assert.match(usageBar, /<UsagePanel metrics=\{metrics\} hasLiveStats=\{Boolean\(stats\?\.tokens\.total\)\} \/>/, 'UsageBar must pass scoped hasLiveStats to UsagePanel')
})

test('Wave 2 new i18n keys resolve to Chinese readings', () => {
  const keys = [
    'This image could not be loaded.',
    'No installed packages on the loaded pages.',
    '“Mine” only filters the pages loaded so far. Open Manage to see all installed packages.'
  ]
  for (const key of keys) {
    const zh = translate(key, 'zh-CN')
    assert.notEqual(zh, key, `${key} has no zh-CN translation`)
    assert.ok(zh.length > 0, `${key} translated to empty string`)
  }
})
