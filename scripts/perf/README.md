# The performance instruments

Every number in [`docs/performance-baseline.md`](../../docs/performance-baseline.md)
was measured by one of these. They live in the repository because an instrument
nobody can run is not an instrument.

    npm run perf            # the gate: the checks that are deterministic enough
                            # for a shared machine (CI runs this on every push)
    npm run perf:launch     # the launch measurements (needs `npm run build` first)

| instrument | what it measures | how it is judged |
| --- | --- | --- |
| `run.mjs` | the gate: runs the checks below and fails when one goes past its budget | the exit code |
| `entry-graph.mjs` | the renderers' **static** import graph — what the first screen waits for | the heavy libraries must be reached dynamically |
| `store-update.mjs` | one store update, by transcript length | ns per item, at the longest transcript |
| `session-selectors.mjs` | renderer lookups and tray refreshes for 6,000 sessions, plus child progress with 40 and 2,000 task deliverables | zero file field reads for two indexed lookups, at most 24 for the tray, zero deliverable rebuilds over nine batches of 64 updates per size and identical rows |
| `task-registry.mjs` | the command registry over 300 loaded conversations, then one thread changed | unchanged conversations reuse their record arrays (0 rebuilds), one changed thread rebuilds one, Recent is 3, and the page index is bounded at 500 |
| `extension-writes.mjs` | writing the six per-process extension files before Pi starts | ms for 168 KB |
| `first-chat-startup.mjs` | first-conversation startup through the real `runtime:ensure` IPC handler and `SessionSupervisor` against the bundled Pi CLI and all 11 desktop extensions: cold spawn vs claiming the startup standby, plus the same claim over a memory-rich 200-entry store | spawns during `ensure` (0), live `get_state` verification, median standby latency, cold-vs-standby speedup, and the memory-rich claim staying under 2 ms (the summary cache) |
| `storage-walk.mjs` | the storage page's measurement over a profile-shaped fixture (a 300-file package in the CLI tree) | the file stats in flight at the peak (the bounded pool; a serial walk peaks at 1), and that every area counts exactly the bytes and files it was given |
| `computer-use.mjs` | the same window-list action in three fresh processes and through one warm helper, followed by five screenshots | helper starts, median window-list speedup, screenshot latency and JPEG output |
| `draft-parse.mjs` | parsing the composer draft snapshot | ms for 2.9 MB |
| `composer-scan.mjs` | counting hard line breaks and finding the mention at the caret in a 350k-character draft | per-call time and checksum for the previous and current implementations |
| `composer-input.mjs` | desktop text insertion, deletion and delay to the next animation frame after `npm run build` | reports timing and verifies draft recovery, selection, history, IME Enter, commands, file tokens and switching drafts |
| `format-clock.mjs` | the clock beside every prompt, the transcript's other date formats, and a settings page's rows | us per call, the formatters a cold run builds (a revert to `toLocale*` builds none), the ratio against one formatter per value, and that every reading still matches the spec call |
| `memory-store.mjs` | one settled turn's memory bookkeeping on a full store (a learning record, 300 memories, 200 rollout notes), including the common turn whose extraction found nothing and the turn as the service runs it | the file reads and folder listings per turn (a count), the files written and folders created (1 file and 0 folders for an empty commit), the bytes of the record the store writes (205 KB compact against 289 KB pretty-printed), the record reads and writes of a committing turn (0 and 0: its mark is one line of `revisions.log`, with `settledMarked` proving it landed), and ms per call |
| `settings-write.mjs` | a burst of conversation switches, the flush after it, and the per-switch settings patch the burst replaced (a realistic 16 KB settings file: 24 projects, pinned sessions, provider presets) | the settings file's writes and renames per path (0 for the burst against 24, one for the flush), whether every switch reached the file, and ms per path |
| `subagent-projection.mjs` | one child update of the desktop's subagent stage, and a run of them (240 rows / 60 turns) | the rows and turns that keep their objects (239 of 240 and 59 of 60), and the turns one update rebuilds (1, against 60 before) |
| `subagent-rpc.mjs` | four interleaved child streams with repeated tool output, 72 MiB in total | compares full parsing, subagent transcripts and Swarm activity, checks tool IDs and final answers, and reports median reader time over three runs |
| `swarm-dispatch.mjs` | one bundled Pi lead and two workers reading a local fixture with approval and a loopback model | compares separate setup with inline creation. Use `--folder` to test a plain directory without Git. Use `--batch` for serial, parallel and batched dispatch, or `--backlog` to compare two parallel queues against work sharing. Add `--balanced` to the latter for equal task times. Use `--approval-wait` to delay the first approval and count other approvals during the wait |
| `swarm-width.mjs [width]` | generated Swarm extension with simulated Pi workers, 40 ms per job, four jobs per worker on average | measures full batch completion, peak parallel turns, status writes and throughput, checking all reports in order. Defaults to eight simulated workers |
| `swarm-dispatch.mjs --memory --electron` | two real workers and 24 approved reads under Electron as Node | tracks sampled worker RSS, total CPU, request bytes and completion time. Add `--pressure` to exercise the low-memory path without filling RAM and `--release` to verify idle worker exit |
| `swarm-dispatch.mjs --groups --pressure --electron` | two Pi workers read 24 different files through the same approval path | compares one check per turn with groups of up to four backlog checks. Checks file markers, individual reports, concurrent requests and process exit |
| `swarm-lookup.mjs` | 100 to 50,000 tool rows, one in ten a Swarm assignment | measures index creation, switching tasks and repeated title lookups of a selected task on the same snapshot |
| `subagent-output.mjs` | extracting final text from eight oversized, already decoded replies | compares the character walk with a UTF-16 boundary check, verifies exact output equality and reports median time across seven samples. Excludes model calls, transport and serialization |
| `remote-render.mjs` | the phone client's markdown cost, through its own `Markdown` component: a first paint, the re-render after a reconnect, and a corpus drawn through both pipelines with the phone's components | ms for 400 messages, the parses of the re-render (0), whether the HTML is identical, and the corpus documents that differ from react-markdown |
| `main-fastpaths.mjs` | main-process batch secret-store checking (2,400 files), `MemoryService.generate` O(limit) early pruning (600 sessions), zero-`where.exe` editor/icon resolution + persisted disk caches, persisted system font cache, and stat-validated `getAggregatedUsage` / `listSessions` delta / `searchSessions` (>512 small files + candidate cache + `toolResult` prefilter) across 1,000 settled sessions | batch speedup, `pathMisses <= 8`, 0 warm icon PATH scans and extractions, 0 warm font OS scans, 1,000 cached search texts with 0 repeat reads, and warm usage/search speedups |
| `pi-git-fastpaths.mjs` | 4-tier skill command catalog (disk/cache vs RPC), replenishable standby 2nd new chat, pull-request disk precheck on non-git/no-remote repos, cached standalone `win-desktop.exe` Computer Use boot, Side Chat `inspectChanges` fast paths, `git-diff-tree.ts` Buffer[] chunk framing, and `context-breakdown.ts` known-total skip | 0 spawns on disk/cache skill lookups and 2nd standby chat, PR precheck under 50 ms, 0 extra reads on commit patch open, and chunk-framing / context-breakdown speedups |
| `renderer-fastpaths.mjs` | Launcher session/project selection (6,000 sessions), Sidebar attention/archive/live-overlay selectors, bounded structural `sameJsonBounded` (500 KB), O(R log S) `collectSegmentHighlightSlices` (15k segments × 500 matches), incremental `sessionMetrics` (400 turns), and `parseAnsi`/`stripAnsi` (380 KB) | 0 warm file-field reads in sidebar attention, exact equivalence assertions, and speedup ratios across all legs |
| `streaming-markdown.mjs` | a streamed answer: the split shape against a whole-answer re-parse | the ratio between the two |
| `markdown-cache.mjs` | a settled answer's parse: the first paint, the remount, and `react-markdown` rendering the same 400 answers again | the parses each pass costs (400 cold, **0** on the remount, 400 through `react-markdown`), the trees the cache keeps, and the ms each pass takes |
| `session-read.mjs` | reading a conversation off disk | ms for 1 / 8 / 24 MB |
| `search-index.mjs` | the sidebar's content search over a library | ms for a hit and for a miss, and the files a later query reads |
| `mirror-stream.mjs` | the main process's live answer while it streams | the ratio against joining the answer on every delta |
| `session-list.mjs` | the global conversation list the sidebar refreshes after every turn (a walk, and the refresh that names the file it changed), what a cold listing asks the filesystem, the paths it formats and the folder checks it resolves, the index a launch reads back, the phone's project listing against the walk it replaces, the home screen's projects in one listing, and a library larger than the caches' old bounds | the files a listing after a turn reads again, the conversations a refresh reads and reuses, the opens and path resolutions of a cold listing, the path formats and folder `realpath`s of a cold and a warm listing (a handful of folder paths, none a conversation), the conversations a launch parses with an index, the conversations a project listing reads and reuses (0 against 120), the listings the home screen runs (1 against 24), and the files and paths a second listing of 6 000 conversations reads again |
| `usage-index.mjs` | the Usage page's totals, and the per-file index a launch reads back | the conversations a launch opens, the paths it resolves, and whether its totals are the cold read's |
| `search-index-launch.mjs` | a launch's content search over conversations that have an extracted-text sidecar, and the warm that builds them | the conversations it scans, the sidecars the next query opens, the first query after a warm, and whether its hits are the direct scan's |
| `hydrate-payload.mjs` | a reopened conversation's bridge copy, and the full tool output a row can fetch back | every long result, screenshot and subagent transcript previewed, the payload ratio, and whether the fetched text is the recorded one |
| `launch-ipc.mjs` | a launch's main-process handlers (`PI_DESKTOP_IPC_TRACE=1`), on a two-file fixture repository of its own in the temp directory | the per-channel totals and the timeline, that no update check runs in the launch window, and the launch's own work under a loose ceiling | (needs `npm run build`) |
| `turn-ipc.mjs` | one turn through the store on the built app (`PI_DESKTOP_IPC_TRACE=1`), marked with `app.traceMark`, on a two-file fixture repository of its own in the temp directory | the handlers each turn starts, and that a text-only repeat turn reads no git | (needs `npm run build`) |
| `tool-output-batch.mjs` | rows that open together asking for their full output | one scan for the batch against one per row, and whether every text is the recorded one |
| `change-graph.mjs` | what the change graph's read asks git, and what it costs against a topological read | the whole-history order flags it passes (none), the git commands in flight at once, and the ratio |
| `commit-read.mjs` | the **spawned** road of a commit read, twice (`PI_DESKTOP_GIT_CHILDREN=off`): what a machine without the warm children still pays | the git processes each read starts (2 once, 1 for a file inside it, 0 after) and that both readings are identical |
| `commit-open.mjs` | a commit open on the warm `diff-tree` child, a second commit, a re-open, a file inside it, and the review child the ± counts read warms | **0** processes for a commit (one child, 6–8 ms warm), 0 for a file inside it and its patch, the patch and rows identical to git's own reads, and the first file view after the counts read starting nothing |
| `git-nonrepo.mjs` | six git reads in a folder outside every repository, then the same reads in a repository and in that folder after a `git init` | the processes each read starts: **0** outside a repository (14 before, 1.49 s), more than 0 in one with at most 2 for its branch menu (1 now; 5 before the disk reads), and more than 0 again after the init |
| `branch-menu.mjs` | the branch menu: the first open, a re-open, an edit between them, a branch created between them, and a linked worktree | **1** process on the first open (5 before any of this, 3 after the disk reads; the worktree list and the branch are disk reads), **0** on a re-open and **0** after an edit, with the list kept by a refs signature and no row carrying a changed-file count, and the porcelain list back once a linked worktree exists (2 for two worktrees) |
| `git-objects.mjs` | a review's file diffs and the two sides of a file in a commit, through the warm `cat-file` child (`src/main/git-objects.ts`) | one child for the review and **0** `git` processes a read, every byte equal to `git show`'s, a commit file diff **1** process (4 before), and a stopped child replaced on the next read |
| `file-diff.mjs` | one changed file's diff, twice, then after an edit and after a stage | the git processes each read starts, and that a kept reading is identical |
| `file-search.mjs` | the `@` menu: one walk, then five keystrokes | how many walks the keystrokes cost (zero after the kept one) and what a forgotten list does |
| `remote-stream.mjs` | the phone's own markdown component over a growing answer | ms per answer size |
| `remote-cache.mjs` | the phone's transcript cache over a 60-frame burst | one write per burst (a count), and at least 20x cheaper than writing every frame |
| `boot-window.mjs` | launch to usable input, Pi start request and Pi readiness across repeated launches | time from workspace restore to Pi start request, in ms and relative to renderer script time |
| `long-session.mjs` | opening, switching and restoring a 400-turn conversation | transcript and rail node counts, edge positions, navigation during restore and keyboard layout reads in the `ui` CI job |
| `session-scan.mjs` | whether the conversation index scan delays the warm | reported; a gap is a regression |
| `memory-curve.mjs` | the renderer's heap across several conversations | reported |
| `extension-cost.mjs` | Pi's start-up with and without the app's extensions | reported; the share is too noisy to gate |
| `acl-cost.mjs` | the private-data-folder check | reported |

Two rules the instruments follow:

- **One launch is not a number.** The launch measurements start the app
  several times and read the median of the warm ones; the first launch is the
  cold one (a fresh profile, a fresh file cache, Defender looking at every file
  the app writes).
- **A budget is a ceiling, not a target.** Each one sits three to five times
  above the measured baseline, so a busy runner does not fail the build, but a
  real regression does. A check that cannot fail is worth nothing, so the gate
  was made to fail on purpose: a static `import 'mermaid'` in the renderer's
  entry turns `entry-graph` red, and a budget tightened to zero turns the
  others red.
