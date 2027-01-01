# Performance baseline

What this file is for: it records **what was measured, on which machine, with
which instrument**, so that a later change can be compared against a number
instead of an impression — and so that a lead which has already been closed is
not walked again.

The measuring scripts live in two places. The deterministic ones are
**tracked** in `scripts/perf/` and run as a gate (`npm run perf`); the ones
that need a built app, a display or a quiet machine live in `output/audit/`,
which is outside version control, so **this file is their record**. Every
number below names the script that produced it.

All readings are from one Windows machine, taken while it was otherwise idle,
with the app built from the current source (`npm run build`). A loaded machine
moves them: the same cold-start gate that reads 293 ms idle read 1080 ms while
a build was running. Treat a single reading as a baseline, not a promise.

## Where the app stands

Every row is a measured path, its reading before this work and after it, and the
instrument or count that holds it. Times are from this developer's machine (a
Windows box whose process starts cost 150–200 ms); the shared machine swings 2–4x
under load, which is why the gate holds counts where a count exists.

| path | before | now | |
| --- | --- | --- | --- |
| the first listing, 6 000 conversations | 13.9 s | **0.85 s** | 16x |
| the listing after a turn, 6 000 conversations | 13.9 s | **0.13 s** | 105x |
| the same refresh, keying each row from its folder | 128.5 ms | **57.8 ms** | 2.2x |
| the refresh's payload after a turn, 6 000 conversations | every row again (≈1.8 MB) | **the rows that changed** (a delta) | `tests/session-delta.test.ts` |
| the first listing, a mature 12-conversation library | — | **2.7 ms** (1 conversation read, 11 reused) | `session-list.mjs` |
| the Usage page, 156 conversations / 251 MB | 1.9 s | **72–93 ms** | 20x |
| content search, first query after a launch (real library) | 992 ms | **700 ms** | 1.4x |
| content search, first query with the warm sidecars (small library) | 200 ms | **5 ms** (0 reads) | 40x |
| content search, first query after the background pages (40 conversations) | 302 ms of building | **69 ms, 0 conversations read** | 4.4x |
| content search, the next query | 110 ms, 40 sidecars read | **12 ms**, 0 files | 9x |
| the bridge copy of a reopened conversation (largest) | 23.8 MB | **0.2 MB** | 112x |
| reopening a conversation with 16 expanded rows | 1.54 s | **0.19 s** | 8.1x |
| the launch's own IPC handlers (incl. a 5.3 s update check) | ≈6 s | **424–832 ms** (767–832 on this machine today) | ≈7–14x |
| one turn's own IPC handlers (a repeat, text-only turn) | 750–960 ms, 2 git reads | **one call** (`sessions:list`, 5–16 ms), 0 git processes | 50–190x |
| reopening the commit log / the change graph (refs unchanged) | 185–320 ms, 1–3 processes | **2–19 ms, 0 processes** | 40–100x |
| the change graph's cold read, 50 000 commits | 3 processes | **2 processes** (2.2–3.1x against a topological read) | `change-graph.mjs` |
| `git status` in a folder that is not a repository | 239–256 ms, 4 processes | **3 ms, 0 processes** | ≈70x |
| the six git reads a project refresh makes in a folder outside every repository | 14 processes, 1.49 s | **0 processes, 14 ms** | ≈100x |
| a repository's branch menu, one branch and one worktree | 5 processes, every open | **1 process**, and **0** on a re-open | 4–5 fewer, none on a click |
| a changed file's old side, one file view | 1 `git show` process (147–177 ms) | **4–12 ms** through one warm `cat-file` child | 15–40x |
| a file inside a commit, both sides | 4 processes (700–900 ms) | **1 process** (≈180 ms) | 4–5x |
| the phone's streaming frames, 60 frames of one answer | 6 000 row re-renders | **60** | 100x |
| the phone's snapshot refresh | the whole transcript rebuilt | **only the rows that changed** | `session-state.ts` |
| the phone's first render, a 100-message conversation | 149 ms | **80 ms** (one page of turns) | 1.9x |
| the phone's transcript cache, one streamed answer | 60 writes (8.3 MB copied) | **1 write, 78x cheaper** | `remote-cache.mjs` |
| the phone's activity poll when nothing changed | a few KB and 24 project listings | **a `304`, no body, no listing** | `remote-access.test.ts` |
| the phone's largest answers on the wire (`/api/home`, one project listing) | 327 KB / 27 KB of plain JSON | **12.5 KB / 1.2 KB gzip**, 1.09 ms of codec | 26x (`remote-wire.mjs`) |
| the phone's home answer, its own rows | 2 880 supervisor lookups per answer (every row, twice) to learn that nothing runs | **0** when nothing runs | `remote-wire.mjs` |
| the phone's reconnect snapshot (`/api/session`, 40 turns) | every reconnect re-read, re-cloned and re-serialised the conversation: **35.4 ms** | **1.54 ms**, the kept body (258 KB / 1 753 B gzipped) | 23x (`session-snapshot.mjs`) |
| searching inside the project's files, again | every query re-read and re-folded every file (190 ms / 602 opens on a 3.7 MB fixture; 262 ms / 608 opens on the app's own `src`) | **24 ms / 12 opens** and **9 ms / 0 opens** — only the files that matched are read, and a picture, a font or an oversized file is opened once and never again | 8x / 29x (`text-search.mjs`) |
| opening the Extensions page again, 40 packages | every open re-read the whole profile: **605 file calls** on a real 43-package profile (1 959 with the project containment work), 50–138 ms of blocked main thread | **2 file calls, 0.15 ms** inside the 15 s window (the project boundary proof); **0 calls** for an untrusted listing; dropped by every enable/disable/remove/create/install | `managed-packages.mjs` |
| an open tool row on the phone, while a command streams | every frame walked the whole log (16.0 ms over 120 frames of a 425 KB log) | **0.97 ms**, counting only the appended lines (**16.5x**) | `remote-tool-log.mjs` |
| the phone's home refresh, 24 projects | 26 requests, every project listed twice | **1 request, each project listed once** | `tests/remote-access.test.ts` |
| the phone's first connection, 24 projects | the same 26 requests, in the background | **2 requests** (`/api/status` + `/api/home`) | `tests/remote-app.test.ts` |
| resolving 6 000 paths on the renderer's thread | 8.2 s | **21 ms** | 390x |
| a wholly rewritten file's line diff, 4 000 lines | 3.1 s, then nothing | **5.7 ms**, the replacement | 540x |
| a 4 000-line diff that keeps every fifth line | 1.8 s | **10.7 ms**, same 3 200/3 200 | 160x |
| the flat conversation column, 6 000 rows | every row mounted, and a filter mounted every match | **the first 40**, plus the one on screen | 150x |
| the phone's per-turn listings, 120 conversations in a project | every conversation stat'ed, per project, per turn | **0 conversations read, the kept rows reused** | `session-list.mjs` |
| the phone's home screen, 24 projects × 60 conversations | one project listing each (508–545 ms) | **one listing, 151–183 ms** | 3x |
| opening a long source file, 8 000 lines | every line mounted | **the first 400**, until Show more | 23x |
| an open command log, 100 000 lines, one page | walks the whole log | **stops at the page** | 485x |
| a 93 575-character desktop reply, from the last text delta to the complete transcript | 41.18 s | **150 ms** | 275x |
| a streamed tight list, 1 200 items / 95 KB | 2 769 ms re-parsed | **156 ms**, tail stays one item | 18x |
| a streamed indented code block, 800 lines | 169 ms re-parsed | **4 ms**, drawn as text | 44x |
| the clock beside every prompt, a 400-turn conversation | a fresh `Intl.DateTimeFormat` per message (131 ms of the remount) | **3.7 us a call**, one formatter per shape | `format-clock.mjs` |
| formatting a settings page's rows (607 values) | one formatter per value (164.7 ms) | **3 formatters, 4.5 ms** (36x) | `format-clock.mjs` |
| one settled turn's memory bookkeeping, a mature 4.5 MB folder | the rollout folder listed with a `stat` per note on every rewrite (206 stats), and the 205 KB learning record parsed and rewritten | **0 listings, 7 sync + 1 async stat**; 0 record reads and 0 record writes, 8–10 ms | `memory-store.mjs` |
| a skipped conversation's mark (a short chat, every turn) | 1 read of the 205 KB record, 14.4 ms | **0 reads, 2–6 ms**, one journal line | `memory-store.mjs` |
| a launch's model catalog | 2 `providers:list` handlers (2 × 96 KB) | **1** (75 ms in one trace) | `output/probe-launch-patch.mjs` |
| a launch's emoji font | 10 MB read, 10 MB bridge copy, a font parse — every launch | **0** when the system draws an emoji (the case here); the repair still runs where it cannot | `lib/emoji-probe.ts`, `output/probe-emoji-font.mjs` |
| a launch's branch pull request | 2 `gh` reads (the mount and the window focus) | **1** | `output/probe-launch-patch.mjs` |
| a launch's update checks | a GitHub release read and up to two registry fetches, every launch | **0 inside the 12-hour interval** | `output/probe-update-stamp.mjs` |
| a launch's session index write | 3.8 MB (6 000 conversations) rewritten two seconds in, every launch | **0** when the listing was answered from the index | `tests/sessions-cache.test.ts` |
| an answer's session-timing write | the whole 2.8 MB union, after every batch | **~150 bytes** (a journal line), folded at quit or past 256 KB | `tests/session-timing-shared.test.ts` |
| the app while idle, 100 s after a launch | — | **0 periodic calls**: the launch's eight handlers and then nothing to the main process (a window focus may still ask GitHub once, which is the chip's rule) | `scripts/perf/idle.mjs` |
| the session-timing union | 59 324 entries / 2.8 MB (5 838 in one chat), transferred both ways at every launch | **21 007 entries / ~1.0 MB**: the newest 128 per field per session, which is all the renderer keeps | `tests/session-timing-shared.test.ts`, `output/probe-timing-cap.mjs` |
| one settled turn's bookkeeping, an extraction that found nothing | rewrote the list it did not change (3 files, 7 folders) | **1 file** (its note), **0 folders** | `memory-store.mjs` |
| one settled turn's transaction | commit + mark, two locks and two reads of the 205 KB record (26 ms) | **one lock, no read and no write of it** (8–10 ms): the note and one journal line | `memory-store.mjs` |
| the learning record a settled turn rewrites | 289 KB pretty-printed, rewritten every turn | **205 KB compact**, written only when a turn learned something or the journal folds | `memory-store.mjs` |
| a conversation switch's settings write | one settings write per switch — a lock, a temporary file and a rename (**14.2 ms** median, 16 KB) | **~0.01 ms**, one write per quiet period (24 switches: **351.5 ms → 0.22 ms + 8.3 ms**) | `settings-probe.mjs` |
| a settled answer's Markdown, rendered again (400 answers) | parsed on every render (400 parses, 318 ms) | **0 parses, 117 ms**, the kept tree | `markdown-cache.mjs` |
| the phone's transcript, re-rendered after a reconnect (400 answers) | parsed on every render (401 parses) | **0 parses**, 489–715 ms → 20–106 ms, same HTML | `remote-render.mjs` |
| the 400-turn remount's long task | 331–403 ms | **128–150 ms** | `probe-remount-cost.mjs` |
| Computer Use window enumeration | 1 283.71 ms | **0.61 ms** | 2 107x |
| Computer Use cursor move to its current position | 1 050.27 ms | **0.15 ms** | 6 880x |
| Computer Use screenshot (1280×800) | 1 298.25 ms | **46.44 ms** | 28x |
| first-conversation startup (`runtime:ensure` → live Pi `get_state`), cold vs startup standby | 613–883 ms (1 Pi spawn) | **0.20–0.23 ms** IPC / **0.09–0.12 ms** supervisor (**0 spawns**) | **2 981–4 062x** (IPC) / **5 026–7 708x** (supervisor) |
| the same claim on a memory-rich machine (a 200-entry store, `memoriesEnabled`) | re-rendered the whole store into the first chat (**~1.0–1.2 ms** through IPC, `promptFor` alone 0.58 ms) | **0.21–0.39 ms (2,387–4,349×)** (the summary cache; the settings stat is off the claim path) | `first-chat-startup.mjs` (memory leg, gated) |
| the storage page's measurement, a real profile (a 16 111-file Pi CLI tree) | 17.2–19.8 s | **4.8 s cold, 30–37 ms after the first reading** | 2–4x, then ~150x |
| skill command discovery (`discoverSkillCommands`, 12-skill fixture) | 958.2 ms (1 Pi RPC spawn) | **24.0 ms** cold disk scan (0 spawns) / **0.38 ms** validated cache | **40x** / **2 513x** (`pi-git-fastpaths.mjs`) |
| 2nd new chat startup (replenishable standby vs cold Pi CLI spawn) | 897.6 ms (1 Pi spawn) | **0.26 ms** (0 inline spawns, verified live `get_state`) | **3 408x** (`pi-git-fastpaths.mjs`) |
| pull-request probe on non-git / zero-remote repo | 1 050.6 ms (`gh pr view`) | **3.76 ms** disk precheck (0 spawns) | **280x** (`pi-git-fastpaths.mjs`) |
| `git-diff-tree` 4 MB chunked scan / patch open after metadata | 2 130.5 ms string concat | **14.98 ms** Buffer[] framing (**0** extra reads on patch open) | **142x** (`pi-git-fastpaths.mjs`) |
| Side Chat `inspectChanges` (session scope) | 364.8 ms (`git status`) | **4.95 ms** from `mainMirror` (0 git spawns) | **74x** (`pi-git-fastpaths.mjs`) |
| Computer Use cold helper boot (PowerShell `Add-Type` vs cached `win-desktop.exe`) | 1 591.3 ms | **208–525 ms** (`csc.exe` compiled once) | **3–7x** (`pi-git-fastpaths.mjs`) |
| workspace text search secret-store check (2 400 files) | 232.5 ms conc-8 / 4.38 s serial | **4.65 ms** batch snapshot (0 per-file stats) | **50x** / **~940x** (`main-fastpaths.mjs`) |
| `MemoryService.generate` candidate selection (600 sessions, `limit = 4`) | 403.8 ms (600 path resolutions) | **8.19 ms** end-to-end (**4** path misses) | **49x** (`main-fastpaths.mjs`) |
| Windows editor launch resolution (`editorLaunchSpec`) & system fonts cache | 335 ms `where.exe` / 283–1 067 ms `reg.exe` | **0.28 ms** cached editor (0 spawns) / **11.3 ms** disk-cached fonts | **1 196x** / **25–87x** (`main-fastpaths.mjs`) |
| `getAggregatedUsage` warm repeat (1 000 settled sessions) | 532.2 ms cold | **0.54 ms** stat-validated aggregate cache (0 opens) | **992x** (`main-fastpaths.mjs`) |
| `searchSessions` repeat miss (>512 small files: 1 000 sessions) | 509.1 ms (re-read past 512 cap) | **3.98 ms**, 0 disk reads, 1 000 cached texts | **128x** (`main-fastpaths.mjs`) |
| `sameJsonBounded` on 500 KB tool details (early diff / over-cap) | 2 232 µs double `JSON.stringify` | **0.29 µs** early diff / **21.5 µs** over-cap | **5 269–7 832x** / **110x** (`renderer-fastpaths.mjs`) |
| in-thread code-block search highlight (15k segments × 500 matches) | 159.9 ms O(S·R) | **94.4 µs** O(R log S) binary search | **1 694–2 609x** (`renderer-fastpaths.mjs`) |
| Sidebar attention signature & empty-archive filter (6 000 sessions) | 7 798 µs / 5 379 µs | **4.62 µs** (0 file reads) / **4.53 µs** | **1 401–1 861x** / **1 109–1 279x** (`renderer-fastpaths.mjs`) |
| incremental `sessionMetrics` (400 turns / 1 600 items, live tool update) | 29.8 ms full scan | **20.6 µs** prefix snapshot + cached timing sums | **877–1 447x** (`renderer-fastpaths.mjs`) |
| Launcher action assembly (6 000 sessions, 24 projects) & ANSI log (380 KB) | 4 044 µs / 13.9 ms | **45.8 µs** / **2.05 ms** parse (**1.42 ms** strip) | **88–115x** / **6.8–9.7x** (`renderer-fastpaths.mjs`) |
| Repeat non-dictionary `translate(text, 'zh-CN')` (notice `title` + body, `ErrorNotice`, toasts) | ~1.31 µs per uncached miss (~12 µs on multi-KB stack strings), re-run on every render | **0 uncached misses** on warm repeats, **0.12–0.16 µs** per call | **43–49x** (`i18n-translate.mjs`) |
| `filterModels` per keystroke (800 / 2 000 model catalog) | 2.0 / 3.4 ms in-script uncached filter (3.0 / 6.2 ms standalone) — every model re-normalized per keystroke | **0.33 / 0.56 ms**, **0 repeat haystack normalizations** | **6.1–6.2x** (`model-search.mjs`) |

The gate (`node scripts/perf/run.mjs`) holds each of these where a count exists;
the sections below say what each one protects and why it was built.

## What the conversation catalog costs now

The listing is the one path that runs on every launch and after every settled
turn, so it is where a "faster" claim has to be paid for in numbers. Two
mechanisms were removed and one was added: the walk stopped re-proving paths it
had enumerated itself (measured below), the caches were bounded by bytes instead
of counts, and the index a listing builds is now remembered across launches.

| path (same machine) | before | now | gain |
| --- | --- | --- | --- |
| a launch's first listing, 6 000 conversations | 13.9 s | **0.85 s** | **16x** |
| a full walk of 6 000 conversations (a caller with no hint) | 13.9 s | **0.69 s** | **20x** |
| the refresh after a settled turn, 6 000 conversations, with the file it changed named | 13.9 s | **0.13 s** | **105x** |
| a cold listing, 800 conversations | 1 692 ms | **348 ms** | **4.9x** |
| 6 000 canonical paths resolved on the main thread | 8.2 s | **21 ms** | **390x** |
| the Usage page on a launch, 156 conversations / 251 MB | 1.9 s | **72–93 ms** | **20x** |
| a launch's content search over a 40-file sidecar library | 617 ms (builds) | **44–47 ms** (and 12 ms on the next query) | **13–14x** |
| reopening a conversation — the bridge copy, 56 MB source | 23.8 MB | **0.2 MB** | **112x** |
| reopening it with 16 rows expanded — their full output | 1 536 ms (16 reads) | **191 ms** (1 read) | **8.1x** |
| the change graph's read, 50 000 commits | 803–1 352 ms | **257–604 ms** | **2.2–3.1x** |
| re-opening the commit history / the log (refs unchanged) | 185–320 ms | **2–19 ms, 0 git processes** | **40–100x** |
| re-opening a commit in the history (immutable) | 336–857 ms, 3–4 processes | **0 ms, 0 processes** | **∞** |
| re-opening a changed file's diff (nothing changed since) | 358 ms, 2 processes | **2 ms, 0 processes** | **∞** |
| a changed file's first diff — its old side from HEAD | 358 ms, 2 processes | **1 process**, the old side **4–12 ms** from the warm child | 2 fewer, then 15–40x a read |
| a file inside a commit (both sides) | 700–900 ms, 4 processes | **1 process** (≈180 ms) | **4–5x** |
| opening a commit in the history | 3 processes (336–857 ms) | **0 processes** — one warm `diff-tree` child, 6–8 ms after it starts | **10–40x** |
| the first file view after a panel's ± counts read | 169–202 ms (the child's start-up) | **10 ms**, no process | **≈18x** |
| the `@` menu: five keystrokes after one walk (2 400 files) | ~110 ms each, a walk each | **3–4 ms each, no walk** | **~30x per keystroke** |
| a text search after an `@` walk (2 400 files) | walked the project again | **no walk; only the files are read** | `file-search.mjs` |
| the picture page after an `@` walk | walked the project again | **no walk; only the pictures are sized** | `tests/fs-read.test.ts` |

The launch row is the one to watch: it is what the splash screen waits on, and
it is the path a reader feels first. The instrument that holds it is
`scripts/perf/session-list.mjs`, and its guard is a **count** — a launch parses
none of the conversations the index holds, a cold listing opens each one exactly
once — because a count does not move with the runner's load.

What is left on this path is the warm listing's floor: one `lstat` a
conversation (about 0.1 ms), which is what a refresh after a turn pays even when
nothing changed. That is stated below and is the next lead, not a mistake.

## The launch, end to end

The reader's first prompt is bounded by **Pi's start-up, not by the app**. The
app's own share of the road is under a second.

| stage | measured | owner |
| --- | --- | --- |
| launch → the renderer's document starts | 1221–1300 ms | Electron |
| document start → the composer is on screen | 678–793 ms | Chromium's first paint |
| composer → Pi is asked to start | 233–334 ms | the renderer's first paint |
| Pi asked → Pi answers its first state read | 2108–4151 ms | Pi, its extensions, the reader's MCP servers |
| warm send → the model request arrives | 293 ms idle / 440 ms busy | Pi's turn |

The renderer's own counters, taken over the whole start-up: 122 ms of script,
49 ms of layout, 59 ms of style. The rest of the first paint is Chromium's.

> `Performance.enable` **resets** the counters. Turning it on before the app
> paints and reading it afterwards is the only way to see the start-up; a
> reading taken between the two calls reported 10 ms of script for a 600 ms
> start-up.

Instrument: `scripts/perf/boot-window.mjs` (launch, composer, warm
request, ready, plus a store probe and the renderer counters) and
`output/audit/check-cold-start.mjs` (the send → model leg, budget 500 ms).

### When the composer accepts input

The launch probe now waits for a writable composer outside the inert startup
screen. Earlier measurements that ended when the element existed used a
different endpoint. The probe also reports the absolute times from process
launch to the Pi start request and to its first state response.

The HTML splash draws its grid with one SVG pattern and animates one mask.
On a normal launch the store restores settings and the initial workspace
before React mounts. This skips the render of a hidden default workspace.
Session listing and Git refresh continue in the background. Reloads still
read the saved place before the shell can overwrite it.

One Windows comparison used the same Electron process entry, fixture
provider and isolated profile, alternating the previous and updated renderer
builds. After one warm-up per build, six launches per build gave these
medians. They measure this fixture on this machine, with no network request.

| Milestone | Previous | Updated |
| --- | ---: | ---: |
| Renderer document start to writable composer | 1,292 ms | 935 ms |
| Process launch to writable composer | 2,419 ms | 2,106 ms |
| Process launch to Pi start request | 2,386 ms | 2,034 ms |
| Process launch to Pi's first state response | 4,932 ms | 4,654 ms |

### The launch's own IPC handlers, measured

The renderer cannot see the main process's work: an open that takes longer than it
should is an IPC handler running. With `PI_DESKTOP_IPC_TRACE=1` every handler that
takes a millisecond or more prints its channel, its duration and its start offset,
so a launch reads as a timeline instead of a guess.

**The first reading found a 5.3 s handler five seconds into the launch**: the
bundled Pi CLI's update check — a registry fetch plus a spawn of the agent for
its version. Nothing on screen waits for an update badge that early, and the
reader's own doors (Help → Check for updates, the About page) answer at once, so
both automatic checks now wait **20 s** before their first run. The launch's own
handlers went from a 5 258 ms slowest to **863–1 229 ms of total work** (the same
listing measured 213–832 ms on two launches of this machine, and the same
instrument read 1 959 ms while `npm run perf` ran beside it, so the budget is
deliberately loose — it catches a launch that turns into seconds, not a few
hundred milliseconds of noise).

| launch, 60 conversations | reading |
| --- | --- |
| the CLI update check, before | **5 258 ms** at launch |
| update checks inside the launch window, after | **none** (deferred 20 s) |
| the launch's own handlers | **863–1 229 ms**: one `git:status` (568–596 ms), the listing (175 ms), `providers:list` (36–231 ms), one `git:pullRequest` (15–154 ms) |
| Pi's own start-up (`runtime:ensure`, separate) | 672 ms with the startup standby (1 480–1 944 ms cold, before) |

**The 20 s deferral left a second problem: the checks ran on *every* launch.** The
two schedules lived in component refs that start at zero, so each start fetched a
GitHub release page and up to two registry packuments (the app check carries the
CLI half) whether or not anything had changed since a launch minutes earlier —
**461–1 220 ms per registry fetch** on this machine, measured three times with
`output/cli-version-probe.mjs`. `src/main/update-state.ts` now keeps
`update-checks.json`: when each check last *answered* (a failed check is not
stamped, so the next launch tries again), `lib/app-update.ts` seeds its clocks from
it at startup, and `App.tsx` schedules the launch check only when the seeded clock
is older than the 12-hour interval — which now spans launches instead of restarting
with each one. The manual doors (Help → Check for updates, the About page) never
consult the stamps. A launch inside the interval makes **no update request at
all**; the badge can be up to 12 hours old, which is the interval the app already
promised.

Measured end to end with two launches of the built app (`output/probe-update-stamp.mjs`,
26 s each so a 20 s-deferred check would land in the trace): **3 hours after an
answer, no `app:checkPiCliUpdate` line at all** and the stamp untouched; **13 hours
after one, the check runs and the stamp is rewritten** — so what the trace cannot
see is a launch that did not ask.

**Re-measured after the rounds that touched it** (`launch-ipc.mjs`, 60
conversations, two launches on an otherwise busy machine): the launch's own work
is **767–832 ms**, down from the 863–1 229 ms above, and no update check runs in
the window (Pi's own start-up, 245 ms, is separate):

| launch, 60 conversations | this reading | the earlier one |
| --- | ---: | ---: |
| `git:status` | **312–580 ms** | 568–596 ms |
| `git:pullRequest` | **4–178 ms** | 15–154 ms |
| `sessions:list` | **93–98 ms** | 175 ms |
| `runtime:ensure` (separate) | **93–245 ms** | 672 ms |
| `providers:list` | 43–103 ms | 36–231 ms |
| `app:emojiFont` / `settings:patch` / `runtime:request` / `session-timing:read` | 13 / 11 / 10 / 3 ms | — |

The listing halved and Pi's start-up came down by itself (a warm profile), while
`git:status` — one process, on a fixture repository — is still most of a launch's
main-process work. That is the shape the round-1 *Open leads* left: a process
that has to run.

**The model catalog was read twice on every launch.** The store reads it at
bootstrap, and the welcome screen separately probed `providers.list()` whenever it
mounted with no models in hand — which is the launch state, before the store's
read answers. Two `providers:list` handlers ran in the launch trace, 40 and 58 ms,
for the same 96 KB file. The store now publishes `catalogLoaded` (set on an
answer, a failure, and a bridge without the door, so the screen never waits
forever) and the welcome answers from `catalogModels`: **one** handler at launch,
75 ms in the same trace, and one read of the catalog for the whole app.

**The emoji font was fetched on every launch whether or not it was needed.** The
app hands Chromium the platform emoji font's bytes because an image can register
Segoe UI Emoji with an empty path, and every emoji then draws as a box: a 10 MB
read in the main process, a 10 MB copy across the bridge, and a font parse in the
renderer — **13–50 ms in the launch trace**, plus the copy and parse on the
renderer's main thread while the first screen is painting. It is asked first now
(`lib/emoji-probe.ts`): an emoji and a codepoint no font has are drawn with the
generic family — a registered `FontFace` is not in Chromium's fallback list, so
the answer is about the *system* — and identical bitmaps mean the box, which is
the only case that fetches the font. On this machine Chromium draws the emoji
itself, and `app:emojiFont` is **gone from the launch trace**; on a machine where
it is not, nothing changed.

**A launch asked GitHub twice for the same branch.** The chip's window-focus
handler forced a read (`maxAgeMs: 0`), and the launch focuses the window moments
after the chip mounted and forced its own: two `git:pullRequest` calls, **4 and
72 ms** in the launch trace (1.8 s each with `gh` on a machine signed out of the
CLI). The store's in-flight join covers two callers that *overlap*; these do not,
because the first answer (a negative one) comes back in milliseconds. The focus
now asks within the same 30 s freshness window the chip uses everywhere else — a
focus that follows a read reuses it, and a later focus still asks, which is what
a pull request changed in the browser needs. The trace now carries **one**
`git:pullRequest`.

**An idle app calls nothing.** A launch left alone for 100 seconds
(`scripts/perf/idle.mjs`, with the update-check stamps fresh so the 20 s checks are
outside the window) makes the **eight** handlers below and then **no periodic
call at all** — no sidebar poll, no timer of its own reaching the main process.
The one exception is an event, not a poll: a window focus asks for the branch's
pull request when its reading is older than the freshness window (`PullRequestChip`),
which a run receives when the desktop hands the window back; the instrument allows
that one and reports it. What the launch
spends is all of it — `session-timing:read` (the union, capped now),
`providers:list` (two file locks and three small reads), `sessions:list`,
`app:updateCheckStamps`, `model-catalog:thinking-levels` (waiting behind Pi's
start, which is why it can read 228 ms on a cold profile), `runtime:ensure` (the
standby), one `git:status` and one `git:pullRequest`.

**Re-measured on this build**: the launch's **nine** handlers and then **nothing
for 94 s** (`idleCalls: 0`, `idlePeriodic: 0`). The instrument used to *require*
`settings:get` among the launch's channels, which stopped being printable when
that read became a memory read under the trace's 1 ms floor — so it failed for a
reason that had nothing to do with idling. It now accepts any three of the known
launch channels, which is enough to know the launch happened, and the answer it
was built for is unchanged.

**The composer, measured again after all of that** (`boot-window.mjs`, three
launches, warm median of two): **1 454 ms** from launch to the box, of which the
renderer's own script is **209 ms** — so about 325 ms is the entry bundle's load
and parse plus the mount, and the rest is Electron's start. The hand-off the
instrument exists for (`warmAfterBoxMs`: the box on screen to Pi asked to start)
is **49 ms**, and Pi's standby was ready 38 ms *before* the composer. The round-5
reading was 2.5–3.3 s with 1.25–1.67 s on the renderer side, on a loaded machine:
the two are not like-for-like, which is why the instrument holds the hand-off and
not the paint. **Lead:** that 325 ms is the 844 KB entry chunk; a screen's own
components could move behind `React.lazy` (the heavy libraries already are, held
by `entry-graph`), but nothing measured says how much of the 325 ms is parse
versus the mount.

**That lead is closed: the page is 416 ms of it, and Electron is the rest.** Asked
from inside the page (`output/probe-boot-timing.mjs`, which reads the navigation
and paint entries in the renderer itself):

| in-page mark (from the page's own navigationStart) | reading |
| --- | ---: |
| response end (the HTML is on disk) | 37 ms |
| DOMContentLoaded / load | 320 ms |
| **first paint / first contentful paint** | **416 ms** |

So the page — HTML, the 271 KB stylesheet, the 845 KB entry chunk's parse and
React's mount — is **416 ms**, of which the renderer's own script is 209 ms; the
other ~1 s of the 1 454 ms is Electron's start before the page is created (the
instrument times from the process spawn). Nothing in the app's bytes can move
that half. The entry is the app's own shell (`useAppStore` alone is 479 KB of
source), and the two icon libraries the graph parses are tree-shaken: the shipped
entry contains no icon the app does not import (`output/probe-entry-modules.mjs`
counts parsed modules — `lucide-react`'s barrel — which is not what ships).

**The instrument's own fixture was measuring this checkout, twice.** Its
workspace used to be `output/audit/<id>/workspace` — a folder *inside Pi Desktop's
work tree* — so the launch's `git:status` was a full status of this repository
and its `git:pullRequest` asked GitHub about **this** repository's branch: two
`gh` processes at **1.8 s each** on a machine signed out of the CLI, which broke
the instrument's own ceiling for a reason that had nothing to do with the app.
The workspace is now its own two-file repository in the temp directory, without a
remote (the precheck answers `not-github` in 15 ms with no process), and the
launch asks GitHub **once** (see *A settled turn asks about a pull request…*).

Instrument: `scripts/perf/launch-ipc.mjs` (boots the built app on a synthetic
library and reads the trace). It holds two invariants: no update check runs inside
the launch window, and the launch's own handlers stay under a loose ceiling.

**Re-measured on this machine today** (built `v0.18.0` worktree, isolated profile,
60-conversation fixture, `node scripts/perf/launch-ipc.mjs`): **10 handler calls,
526 ms of the launch's own work**, and the shape is now one process and a few
reads:

| launch handler | this reading |
| --- | ---: |
| `git:status` | **297.8 ms** |
| `sessions:list` | 79 ms |
| `providers:list` | 75 ms |
| `settings:patch` / `git:pullRequest` / `runtime:request` / `model-catalog:thinking-levels` | 10.1 / 9.3 / 7 / 1.6 ms |
| `runtime:ensure` (Pi's own start, separate) | 261.5 ms |

**The git read is the process, not the read.** Measured directly against the same
repository, `git rev-parse --verify HEAD` — which does no work at all — costs
**154 ms**, and `git status --porcelain=v2 --branch --untracked-files=all -z`
costs **172 ms**. So 90 % of the status is Windows starting a process, and the
thing that looks like the expensive part is not: `-uall`, `-unormal` and `-uno`
measure 172 / 160 / 171 ms on this checkout, which is inside the noise. There is
nothing to shave here short of not asking git at all, and the sidebar's changed
file count is exactly what that call is for — so this stays as it is, and a round
that "optimises `git status`" is optimising the loader.

### What a turn costs the main process

A turn is the app's most repeated action, so what it keeps spending is what
matters most. `scripts/perf/turn-ipc.mjs` boots the built app on a synthetic library
and a stub provider, drives two prompts through the store, marks each turn in the
IPC trace (the renderer's `app.traceMark` writes the marker), and reports the
handlers each one started.

The first reading found **750–960 ms of main-process work for one short turn**, in
two git reads of the same working tree: the settle refreshed it even for a turn
that only talked, and a panel's count request started a second process beside the
status read that already carried the counts. Both are gone — a turn's settle reads
git only when one of its tools wrote to the tree, and a panel asks for the line
counts once, after any status read in flight has answered (`useGitLineCounts`).

| one turn, main-process handlers | reading |
| --- | --- |
| a repeat turn of a conversation (nothing changed) | **one** call: `sessions:list` (**5–16 ms**), and **no git process** |
| the first turn of a conversation (its panels open with the message) | **236–421 ms**: one status read (254–302 ms), the sidebar rows' pull-request read (3–67 ms), the listing (6–52 ms) |
| what a turn no longer pays | the settings write for the open conversation (**14 ms**, gone: the hint is written once per quiet period), the learning record's parse (0 reads), a pull-request probe unless the turn changed one, and the two git handlers it used to start twice (`git:status` + `git:lineCounts`, both gone) |

The instrument holds the second turn by **count**: it starts no `git:*` handler,
makes **one** handler call, and that call is `sessions:list` — a budget in
milliseconds could absorb a second call on a fast machine. Its wall time
(85–236 ms) is the run's own settle, not the handlers.

**The instrument's own fixture was measuring this checkout.** Its workspace used
to be `output/audit/<id>/workspace` — a folder **inside Pi Desktop's work tree** —
so the first turn's `git:status` was a full status of this repository (a thousand
tracked files and a cold index): **1 061 ms**, which broke the instrument's own
600 ms ceiling twice for a reason that had nothing to do with a turn, and moved
with whatever the developer had edited. The workspace is now its own two-file
repository in the temp directory, read once before the app starts (a project a
reader opens has been read before, and a cold `git status` there pays 613 ms for
the binary's first pages against ~220 ms after). The same turn reads **236–421
ms**, and the repeat turn is **one call of 5–16 ms** with no git process — the
numbers in the table.

**The worktree root is found on disk, not by git.** `readStatus` started
`git rev-parse --show-toplevel` beside its status and numstat commands — three
processes to answer one question, and on this machine a process start costs
150–200 ms by itself (`git --version` alone: 134–199 ms). The root is the nearest
ancestor holding a `.git` entry, so a few `stat` calls answer it: a directory for
an ordinary checkout, a file for a linked worktree or a submodule. The status read
now starts **two** processes, and a folder that is not a repository reads
**168–199 ms against 239–256 ms**. The write path keeps the spawning door as a
fallback, because a repository reached through `GIT_DIR` is not on disk to find.

`tests/git-status.test.ts` pins the walk: a root, a directory nested three levels
down, a linked worktree (whose `.git` is a file), and a folder outside any
repository — which also answers `isRepo: false` without a process.

**The ± line counts are a second process, so they are asked for.** A status read
that filled them started two git processes; only the surfaces that show the counts
need the second one — the Changes and Review lists, the task rail's diff badge and
the commit dialog. A background refresh (a project switch, the debounced read after
a tool call) now asks for the status alone, answers `countsPending: true`, and those
panels call `git:lineCounts` once while they are on screen. Measured on a quiet
repo the wall time saves 20–40 ms — the two commands ran in parallel, so the second
one was never the whole cost — but a background refresh is now **one process
instead of two**, and that is what the launch's contention was made of: the
launch's own work measures **424–433 ms** (from 468–687 ms), with `git:status`
steady at **288 ms**.

**One launch is not a number.** The instrument starts the app three times and
reads the median of the warm ones — the first launch is the cold one (a fresh
profile, a fresh file cache, Defender looking at every file the app writes),
and it is reported but not judged. Three launches on an idle machine:

| | cold | warm | warm |
| --- | --- | --- | --- |
| first paint | 387 ms | 559 ms | 766 ms |
| the box on screen → Pi asked to start | 214 ms | 160 ms | 215 ms |
| Pi's own boot | 2440 ms | 2052 ms | 2622 ms |

The two rows behave differently, and the difference decides what a launch gate
could ever measure: **Chromium's first paint swings by a factor of two** on the
same machine, while **the app's own hand-off holds at 160–215 ms**. So a gate
on the launch would have to watch the hand-off, never the paint.

The instrument therefore judges the hand-off twice: once against a ceiling in
milliseconds (1000 ms) and once **relative to the machine** — the hand-off may
not cost more than 6× the renderer's own script time during the start-up,
which is the one number here that does not swing with the load (95–98 ms
across launches). A budget in milliseconds alone would fail on a slow runner
and pass on a fast one for the same code; the ratio does not.

The instrument also waits for each app to actually exit before starting the
next one: a second launch beside a copy that is still running would be handed
to that copy by the single-instance lock, and the measurement would watch
nothing.

A large conversation library does **not** delay the warm. Opening a project
asks for the index and the warm process together, and the index request goes
out first — but the scan is asynchronous and yields between records, so the
request interleaves with it: with 300 synthetic sessions in the profile, Pi was
asked to start in the same time as with none (1987 ms against 1673 ms, inside
the run-to-run spread of 1444–2571 ms).

Those sessions carry a real conversation's worth of turns. The first version
of that instrument wrote one short exchange per session, and it read the
index's head only — a library of one-line conversations makes the scan look
far cheaper than it is, because the index reads a conversation **whole**: it
wants the message count and the branch shape.

Instrument: `scripts/perf/session-scan.mjs`.

## Pi's start-up, and the app's share of it

### First prompt on Windows

The desktop build bundles the TypeBox constructors used by its seven
schema-producing extensions. Each extension keeps its own file and registers
its own tools. This adds about 12 KB per file and avoids resolving a large
module graph at process start. `tests/tool-types.test.ts` compares the
registered parameters against the full library for all seven extensions.

During the first send, Pi can become ready at the same time that the composer
adopts a prewarmed process. Both used to request command and model lists.
The store now makes one set of reads after Pi answers the prompt. Explicit
model and thinking-level changes still complete before the prompt goes out.

`node scripts/perf/extension-cost.mjs` starts the bundled CLI under Electron
in Node mode. Compare `main-process` with `runtime-import` in the same run.
This measures time to the first state response. The working directory and
the location of the generated files affect module resolution, so compare
like-for-like profiles.

The Windows desktop comparison pinned both builds to the same bundled
`cli.js` and used isolated temporary profiles outside the checkout. Eight
launches alternated the builds in ABBA and BAAB order. Each discarded its
initial send and then measured three immediate sends and three sends after
Pi was ready, each in a new chat. Medians below cover 12 sends per cell.

| From pressing Send | Previous build | Bundled schemas and deferred reads |
| --- | ---: | ---: |
| Immediate send to local provider | 1,076 ms | 712 ms |
| Immediate send to visible reply | 1,117 ms | 757 ms |
| Prewarmed send to local provider | 98 ms | 100 ms |
| Prewarmed send to visible reply | 140 ms | 137 ms |

The loopback provider immediately streamed a short fixed reply. The renderer
checked the transcript on animation frames. These figures isolate desktop
latency and exclude remote inference and network time. Across all 28 starts
per build the first schema-using extension's median import fell from 191 ms
to 6 ms. The remaining variation includes machine load and process startup.

### First model request after Pi becomes ready

`node scripts/perf/first-chat-startup.mjs --model` uses the startup fixture
with a loopback OpenAI-compatible streaming endpoint. The comparison switches
off only the local provider import in the baseline child. Each pair starts
two separate Pi processes, alternating their order. The first prompt follows
the ready state by 350 ms. The second follows the first settlement.

On Windows with Node 24.14.0, eight pairs
(`PI_DESKTOP_FIRST_CHAT_ROUNDS=8`) produced 32 prompts and 32 requests.
The fixture checks the model, tool schemas, prompt and previous assistant
reply. Times below are medians measured in the supervisor's process.

| Stage | Lazy import | Background import |
| --- | ---: | ---: |
| Boot through the first state response | 802.8 ms | 765.9 ms |
| First prompt to full request at the local provider | 71.8 ms | 47.4 ms |
| First prompt to first text event | 83.6 ms | 58.5 ms |
| Second prompt to full request | 37.0 ms | 32.7 ms |
| Second prompt to first text event | 40.0 ms | 35.4 ms |

Running the same instrument under the desktop Electron executable with
`ELECTRON_RUN_AS_NODE=1` and six pairs gave **111.8 → 90.5 ms** to the first
request and **123.8 → 103.3 ms** to first text. Second requests took
**63.0 → 62.0 ms**. All 24 prompts produced exactly one request each.

Only the first request needs to load the transport. Treat the boot and
second-turn differences as run variation. The prompt timer excludes typing,
the renderer, remote network latency and inference. No provider call is made
during warmup. The bundled CLI imports the selected API module after 150 ms,
cancelling the pending timer on immediate send, model replacement or shutdown.
This trades some idle CPU and memory for a shorter first request. A custom
CLI or an unrecognized bundle layout keeps Pi's usual lazy loading.

### First visible reply in an already warm desktop chat

An idle, prewarmed main draft can use `runtime:prompt-prewarmed` to validate
its folder, adopt Pi's session file and submit a text prompt while the
renderer mounts the transcript. Only an explicit miss allows normal startup
to submit the prompt. Images, commands, side chats, pending model or reasoning
changes and starts still in progress keep their existing setup sequence.
The first nonempty delta after a text block starts goes through immediately.
Further deltas still batch, and the reveal cursor starts with at most four
UTF-16 units, extended by one if needed to keep a surrogate pair intact.

On Windows, six pairs of isolated Electron launches alternated build order.
Both builds used the bundled Pi with provider module warming enabled. Each
pair sent the same numbered short English prompt after four seconds of idle
time. A loopback relay timed the incoming Pi request and forwarded only
the test prompt, model, streaming flag, reasoning effort and a 512-token
output cap through Magpie to DeepSeek V4.1 Flash at `max`. The relay omitted
desktop instructions, tool schemas and session data. Each send produced one
successful live request. The endpoint for visible text was the first nonempty
assistant Markdown element with a layout box, excluding reasoning events.

| Median of six runs per build | Before | After |
| --- | ---: | ---: |
| Store send to relay receiving the request | 186.0 ms | 49.3 ms |
| Relay receipt to first nonblank response text | 1,459.2 ms | 1,594.3 ms |
| First response text to transcript DOM | 39.9 ms | 17.9 ms |
| Combined desktop work per run | 222.8 ms | 66.2 ms |
| Store send to transcript DOM | 1,757.7 ms | 1,663.7 ms |

The desktop portion improved in all six pairs. The end-to-end time improved
in four. Each row is a separate median, so the rows need not add up. Gateway
and inference time varied widely. These samples cover short replies in
prewarmed drafts and do not estimate performance on long coding tasks.
`node scripts/perf/turn-ipc.mjs` reports request and first-text timings
against its local fixture and checks that two sends make two requests.
It never contacts a live service.

### Long contexts and the gateway

`node scripts/perf/turn-ipc.mjs --long-context` sends 3,100 synthetic lines,
then a short follow-up. The local endpoint checks the complete ledger on both
requests. The second turn must submit through the ready process without a
separate renderer `runtime:ensure` call. The main process checks the workspace,
the current session path, its reservation and the idle runtime again before
submitting. A miss returns to the normal startup path. Commands, images and
pending model or reasoning changes keep their existing sequence.

In a separate live Windows test, a local fixture seeded one conversation
turn. The relay verified all three message bodies and sent only those
synthetic messages to Magpie for the follow-up, with a 512-token output
limit. Four pairs alternated the order of the two Electron builds. Every
successful request to DeepSeek V4.1 Flash at `max` reported 51,774 input
tokens and 51,712 cached tokens. The gateway usage record matched the
response ID. One additional attempt returned HTTP 200 without usable text.
The fixture rejected the stream, blocked further upstream requests for
that send and repeated the measurement separately.

| Median of successful follow-ups | Before | After |
| --- | ---: | ---: |
| Submit to agent start in the renderer | 42.9 ms | 28.0 ms |
| Submit to complete request at the relay | 77.0 ms | 65.0 ms |
| Relay upload completion to first gateway byte | 1,773.6 ms | 1,849.6 ms |
| First gateway byte to first nonblank text | 1.6 ms | 2.0 ms |
| First text to transcript DOM | 22.1 ms | 20.1 ms |
| Submit to transcript DOM | 1,897.0 ms | 1,992.3 ms |

All four pairs reached the relay sooner. Only one displayed the answer
sooner. The gateway reported median masking times of 54.5 and 56.5 ms.
The route did not report upstream send completion, so its waiting time
includes gateway and upstream work that cannot be separated here. The
relay opened its own HTTP connection in each run. The timing excludes
private prompts, local tool definitions and project files. Each row is
an independent median.

The first paste has a separate renderer cost. A plain multiline prompt of
at least 8,192 characters can render in one paragraph using CSS line breaks.
The guard excludes Markdown, blank paragraphs and autolinks. Two further
live pairs sent 210,475 characters directly in a new chat. The user bubble
appeared in 238 and 257 ms before, 51 and 81 ms after. Both builds retained
the full text, expanded from 288 to 69,660 pixels and folded back to 288.
Time to the first **reply** was 3.37 and 2.42 s before, 2.33 and 8.55 s
after. The slow sample spent 8.32 s waiting for text from the gateway,
including 2.19 s of reported masking. The measurements give no reliable
end-to-end speedup for live inference.

### Tool rounds in an open conversation

`node scripts/perf/tool-rounds.mjs` projects 100 successive calls to
`read` into an open conversation, including eight argument fragments per
call. It checks the final arguments and status of every call and checks
that earlier snapshots retain their own positions. The three position
indexes share the history and copy recent edits, merging at 128 keys.
Argument fragments still update the stream adapter's sequence and call
identity. Only complete arguments need a transcript update.

| Existing items | Median of five runs at e23df98 | With shared indexes and fragment filtering |
| ---: | ---: | ---: |
| 200 | 12.94 ms | 7.85 ms |
| 2,000 | 63.87 ms | 11.88 ms |
| 12,000 | 375.51 ms | 36.95 ms |

These are reducer timings on Windows. They exclude model generation,
file I/O and React rendering.

### A browser task with a live model

An isolated Electron page revealed a different test code in each pair.
The harness gave Kimi K3.2 Flash Max at `max` the initial page snapshot,
the desktop browser instructions and the generated tool definition.
It allowed only one click and read-only snapshots through the actual
extension and bridge. Timing starts at the first Magpie request and ends
with the final model response. The harness drove the model loop directly,
excluding Pi startup and the chat UI. All ten answers contained the
expected code. The order alternated within pairs.

| Initial input | Before, seconds | After, seconds | Model calls before / after |
| --- | ---: | ---: | ---: |
| About 3,100 tokens | 12.81 | 23.38 | 3 / 3 |
| About 3,100 tokens | 25.24 | 9.71 | 3 / 2 |
| About 3,100 tokens | 11.00 | 7.00 | 3 / 2 |
| About 28,450 tokens | 22.86 | 16.84 | 3 / 2 |
| About 28,450 tokens | 18.74 | 10.78 | 3 / 2 |

The last two pairs included 1,550 synthetic rows. The combined action
waited 150 ms for the page to react before taking its snapshot. In the
first pair the model requested another snapshot anyway. A later refinement
labels the returned snapshot and pins it to the original tab. The last two
pairs used that revision. Across the five pairs, the median fell from
18.74 to 10.78 seconds. The network, cache and model response varied.
This measures a specific browser workflow and establishes no speedup for
an individual inference request.

### Startup standby for the first conversation

Starting a fresh Pi process with all eleven desktop extensions still costs
580–880 ms on a quiet Windows machine even with bundled TypeBox schemas. To
remove that wait from the first conversation, the main process now overlaps
Pi's boot with Electron's own window creation and renderer load:

1. **Early main-process initialization**: `src/main/index.ts` enables Node's
   V8 compile cache before loading `app-main`, and `src/main/app-main.ts`
   starts core services and loopback bridges immediately after
   `userDataAclReady` (in parallel with `app.whenReady()`), kicking off the
   standby child process and letting `spawn()` finish before synchronous
   `BrowserWindow` construction blocks the main thread.
2. **Speculative startup standby**: `SessionSupervisor.prebootStandby()`
   (`src/main/pi/supervisor.ts`) and `prebootStartupConversation()`
   (`src/main/ipc.ts`) boot one invisible standby Pi process for the startup
   workspace using the same workspace selection rule as renderer `bootstrap()`
   (opt-out via `PI_DESKTOP_STANDBY=0`, skipped for explicit session/settings/export
   launches). Events stay buffered until claimed; unexpected blocking extension
   dialogs, early exits, mismatches, workspace removal, or a 30 s TTL retire the
   process silently. A matching first conversation (`cwd`, `model`,
   `thinkingLevel`, `defaultAgentMode`, `customInstructions`, and spawn-time
   `configFingerprint`) claims a ready standby purely in memory
   (`claimReadyStandby`) or seamlessly adopts an in-flight boot
   (`adoptStartingStandby`) without spawning a second Pi process.
3. **Lower cold-start floor**: static extension files live in a content-hashed
   cache (`pi-desktop-ext-cache-<sha256-16>` in `src/main/pi/runtime.ts`) that
   persists across launches so V8's compile cache stays warm and static writes
   drop to zero; `workspaceToolsExtension()` moved into the static set (9 static
   / 5 per-process); `ensurePatientRetrySettingsAsync()` runs in parallel with
   extension preparation; and `PiRpcClient` calls `node:child_process.spawn`
   directly when launching `process.execPath` instead of `cross-spawn`.
4. **Fast verified `runtime:ensure` hand-off**: `matchPreverifiedStandbyCwd`
   matches the main-process-verified standby folder without redundant `realpath`
   disk walks (while rejecting `..` traversal and re-checking live workspace
   registration on every call) and avoids redundant `settings.json` stats on the
   synchronous claim path.
5. **The claim serves the memory the pre-boot already rendered**: a machine
   that has used memory extraction pays a memory block in every spawn's
   custom instructions, and the claim re-rendered the whole store (`promptFor`
   alone 0.58 ms for 300 entries, ~1 ms through IPC) before this. `summaryFor`
   (`src/main/memory/store.ts`) now keeps the rendered summary per working
   directory, keyed by the entries file's version — the pre-boot's render
   fills the cache and the claim serves it — and renders from the store's own
   entry array instead of a defensive clone per spawn. The claim path also
   reads the settings snapshot through `getCached()` (the store's documented
   hot-path door), so the synchronous hand-off stats nothing. An unwritten
   summary (a merge, a removal, another instance's write) is caught by the
   version check and re-rendered on the next claim;
   `tests/memory-summary-cache.test.ts` holds the invalidations.

Three consecutive quiet runs of `node scripts/perf/first-chat-startup.mjs`
(paired cold vs standby rounds against the real bundled Pi CLI and all eleven
desktop extensions, verifying a live `get_state` RPC on every claimed process):

| path (real bundled Pi CLI, 11 extensions) | cold median | standby median | speedup | spawns during `ensure` |
| --- | ---: | ---: | ---: | ---: |
| full `runtime:ensure` IPC handler | 612.7–882.6 ms | **0.197–0.226 ms** | **2,981×–4,062×** | **0** (1 cold) |
| `SessionSupervisor.ensure` | 612.7–882.6 ms | **0.090–0.122 ms** | **5,026×–7,708×** | **0** (1 cold) |

A later verification run of the same instrument (after the summary cache and
the `getCached` claim path below) read cold 916.6 ms vs standby IPC 0.346 ms
(**2,651×**) / supervisor 0.153 ms (**5,987×**), and a quieter one after the
render stopped cloning every entry read cold 895.1 ms vs standby IPC 0.287 ms
(**3,117×**) / supervisor 0.128 ms (**6,977×**). The instrument's memory-rich
leg — the same claim over a 200-entry store with `memoriesEnabled` — reads
**0.21–0.38 ms (2,387–4,349×)**: before the cache that leg read
**1.0–1.2 ms** (`promptFor` alone 0.58 ms), which a machine that has used
memory extraction paid inside every first conversation.

Real Electron launches on the same Windows machine (`scripts/perf/boot-window.mjs`
and `output/audit/check-cold-start.mjs`, before vs after):

| launch milestone | before | after |
| --- | ---: | ---: |
| `boot-window.mjs`: Pi `bootMs` from `ensure` to ready (warm launches) | 907 ms | **2.11 ms** (ready standby) / **59.96 ms** (adopted in-flight) |
| `boot-window.mjs`: process launch to Pi ready (warm launches) | 2,225 ms | **1,252–1,343 ms** (ready 14 ms before composer on run 2) |
| `check-cold-start.mjs`: warm send → model (prewarm duration) | 375 ms (1,083 ms) | **190 ms** (**203 ms**) |
| `check-cold-start.mjs`: cold new-chat send → model | 1,109 ms | **621 ms** |

Instrument: `scripts/perf/first-chat-startup.mjs` (gated in `npm run perf`),
`scripts/perf/boot-window.mjs`, `output/audit/check-cold-start.mjs`, and
`tests/standby-startup.test.ts`.

**`boot-window.mjs` measured a workspace inside this checkout**, like
`turn-ipc.mjs` and `launch-ipc.mjs` did: the launch's own `git:status` was Pi
Desktop's, its `git:pullRequest` asked GitHub about this branch, and the
composer's first paint waited on that contention (2 468 ms after launch on a
busy machine). Its fixture is now a two-file repository of its own in the temp
directory, so what it times is the app. On a loaded machine the renderer still
reaches the composer in 1 251–1 667 ms against **180 ms of its own script**, and
the hand-off that this instrument exists for (`warmAfterBoxMs`: the box on
screen to Pi asked to start) reads **62–66 ms** — the budget it holds is
relative to the script time for exactly this reason.

### Earlier ten-extension baseline

Pi's bare start-up on this machine — same CLI, no extensions, no MCP servers —
is **614 ms**. The app hands a conversation's process **ten** extension files
(it writes twelve, but the subagent's permissions and the workspace tools only
go to the child process the subagent spawns). The hooks extension
(`pi-desktop-hooks.mjs`) was added after this reading, so the current count is
eleven loaded / thirteen written; it is one more thin static file, about 10 ms
by the per-file reading below, and the table measures the ten-file shape:

| Pi loads | time to the first state read |
| --- | --- |
| nothing | 614 ms |
| twelve trivial extensions (~150 B each) | 734 ms |
| **the app's ten** | **801 ms** |
| all twelve | 815 ms |

So the app's extensions cost **187 ms**, and about **10 ms of each file** is
Pi's per-file loading overhead rather than the bytes: twelve trivial files cost
the same as the real ones. Folding the ten into one would save roughly 90 ms
of the first prompt, and it is blocked — see "Closed leads".

Instrument: `scripts/perf/extension-cost.mjs` (uses the app's real
generated extension files).

## Editing a desktop prompt

The composer counts hard line breaks only until it reaches the stylesheet's
visible line limit. Once another line has to scroll, the box can keep its
height through insertions and deletions. The mention lookup checks the word
at the caret, with a full lookup for a path that exceeds the local window.
Only lines containing `@` can produce file chips. The draft store still sees
each edit immediately. The textarea keeps the browser's native edit and caret
while the layout effect applies external changes such as history and draft
switches before paint.

- `node scripts/perf/composer-scan.mjs` compares the two JavaScript scans
  (line breaks and mention lookup) on materialized strings of approximately
  350,000 characters. This excludes the browser, store, file extraction and
  rendering. The ratio applies only to the two scans.
- After `npm run build`, run `node scripts/perf/composer-input.mjs` to measure
  the actual desktop input. In an isolated profile it inserts and deletes a
  Chinese character in short and multiline drafts. It reports the median
  synchronous edit time and time to the next animation frame over 13 pairs
  after two warmups. The frame callback precedes paint. The script also
  verifies the saved text, selection, history, composition guard, pasted
  paths, slash command, resizing and draft switches.

On Windows, two launches of each build ran in previous/current/current/previous
order with the same Pi CLI. The table averages the two per-launch medians.
The machine was under memory pressure, so the paired comparison is more useful
than the absolute times. No model requests were involved.

| Edit in a 349,973-character draft | Previous | Current |
| --- | ---: | ---: |
| Insert a character | 18.15 ms | 13.45 ms |
| Backspace | 18.75 ms | 12.40 ms |
| Edit to next animation frame | 29.10 ms | 24.35 ms |

The separate scan benchmark measured 1,137 µs versus 0.295 µs per call
on the same machine. Most of the time for a real edit is outside these
scans. In the short draft the frame measurement stayed around 8.3 ms.

## The store's hot path

Every store update decides whether the tool list changed, and that decision
walks the transcript. The walk is cheap, because the constant is tiny:

| transcript | one update |
| --- | --- |
| 200 items | 28–34 µs |
| 800 items | 33–72 µs |
| 3200 items | 46–53 µs |
| 12 800 items | 107–148 µs |

That is about **8 ns per item** — 0.6 % of one core at 60 frames per second
even with 12 800 items. It is linear, not quadratic, and it is not worth
changing.

Instrument: `scripts/perf/store-update.mjs` (ascending and descending
order, 200 samples each, median).

### Session lookups, tray refreshes and task deliverables

Run `node scripts/perf/session-selectors.mjs` from the repository root. These
measurements cover renderer functions in Node 24.14.0 on Windows. Disk I/O,
IPC, painting, native menu updates and model latency are outside the timer.
The comparison uses the median of three runs per version against `29a6cd7`,
reversing the order in the middle run. The old lookup functions were extracted
from the wait row and model picker so both versions used the same inputs.

| Work on 6,000 synthetic session rows unless indicated | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Resolve the workspace holder after indexing | 1,961.21 µs | 0.043 µs | ~45,600× |
| Exact file lookup for model and command selectors after indexing | 25.14 µs | 0.022 µs | ~1,150× |
| Build tray entries from a fresh list, including index creation | 20.72 ms | 10.67 ms | 1.9× |
| Build tray entries after renaming one row | 18.43 ms | 1.16 ms | 15.9× |
| Build tray entries when only streaming status changes | 11.40 ms | 2.26 µs | ~5,050× |
| Project task deliverables from 2,000 writes to different paths | 34.45 ms | 1.74 ms | 19.8× |

Lookups rotate through the first, middle and last row and a missing draft.
The warm tray alternates between idle and the oldest conversation running.
Each warm reading uses the median time per call over seven batches. Fresh and
renamed lists use nine individual readings each, with inputs prepared before
timing. The tray only formats titles that fit its two groups. Running rows
come from loaded threads in disk order, so even the oldest is reachable.

Each session array owns a weakly cached index of exact file positions and
the first row for each normalized path. Unchanged rows retain their path keys
across refreshes. This costs an extra map of positions per live list. On the
fixture, the two warm lookups together read the file field zero times, down
from 17,999. The tray reads it 11 times, down from 6,000. These counts are
more stable than sub-microsecond timings. The task panel uses a set of paths
to keep the first target and counts duplicate names only across distinct paths.

### Finding the workspace before sending a prompt

`store-update.mjs` exercises the store's `ensureRuntime` up to the IPC bridge.
A draft and a live conversation with a known folder read zero rows of the
session list. A disk-only lookup uses the exact-file index shared with the
tray, paying its build once per listing. In `session-selectors.mjs`, rotating
through the oldest 32 of 6,000 rows, three runs gave **86.9–107.0 µs** for
the previous scan and **0.0178–0.0197 µs** for an indexed lookup. The
median run was 96.76 µs versus 0.0192 µs (about 5,040×). This times only
the lookup after indexing. IPC and the model call are outside the timer.

### Task rail updates during child progress

The task rail and Inspector share the successful edit and write calls from
each immutable transcript. When the reducer identifies a changed suffix, the
selector checks the old and new rows there. Unrelated updates keep the same
array, so the deliverables section skips React work and the Inspector keeps
its counts and diffs. A new file change or a missing predecessor triggers a
fresh filter. The rail also stops after the latest eight dispatched tasks and
keeps the checklist when only non-todo tool rows changed.

`node scripts/perf/session-selectors.mjs` compares the previous full projection
with that selector on the same stream of child updates. Each of three runs
uses nine batches of 64 distinct snapshots per size. The table reports the
range of the three medians. Each run checks identical rows and zero rebuilds
in 576 updates per size. The first list, event reduction and rendering are
outside this timer.

| Files already listed | Full projection | Reuse check | Speedup per run |
| ---: | ---: | ---: | ---: |
| 40 | 41–48 µs | 0.40–0.47 µs | 96–115× |
| 2,000 | 2.02–2.41 ms | 0.63–0.96 µs | 2,444–3,196× |

The separate Electron measurement (`output/audit/rail-ab.cjs` and
`rail-ab-entry.jsx`, local) mounted the production React TaskPanel in a hidden
368 × 900 window. It ran the four rail modules from `b333f26`, the working
tree twice, then the baseline again. After ten warmups it timed 75 updates
per size from `applyEvents` through the store, synchronous React commit and a
layout read. Each update had to change the child label and a final write had
to add a row. The two run medians were **0.5–0.9 ms to 0.3 ms** at 40 files
and **14.5–18.3 ms to 0.2–0.3 ms** at 2,000. This isolates the task rail and
excludes the rest of the window, paint, IPC and the model.

### The command registry

The rail and the Commands page project every loaded conversation's shell calls
through `taskRecordsOfThread`. Its cache is keyed by the identity of a
conversation's item array, so a streamed token in one conversation cannot rebuild
the other 299. Measured over 300 conversations × 100 items (34 shell calls
each):

| reading | measured |
| --- | --- |
| cold, every conversation | 15.0 ms |
| warm, every conversation | 0.26 ms |
| unchanged record arrays reused | all 300 |
| conversations rebuilt when one thread's items change | 1 |
| Recent rows per conversation | 3 |
| page index, from 600 records | 500 (bounded) |

Instrument: `scripts/perf/task-registry.mjs`. The gate holds the identity
counts, the Recent length and the 500-row bound, with a loose 20 ms ceiling on
the warm pass so a busy runner does not fail the build.

### The live answer in the main process

The main conversation mirror keeps the streaming answer so the Side Chat can
read the main conversation while it runs. It used to join the answer's blocks
on **every delta**, which rebuilds the whole answer per delta — quadratic in
the answer's length. An answer written in one block hid the cost (joining a
single string copies nothing), and an answer with a tool call in the middle
did not:

| answer | deltas | joined per delta | now |
| --- | --- | --- | --- |
| 50 KB | 500 | 5 ms | 1 ms |
| 100 KB | 1000 | 19 ms | 1 ms |
| 200 KB | 2000 | 123 ms | 1 ms |
| 400 KB | 4000 | 580 ms | 1 ms |

The join belongs to the reader: the mirror keeps the blocks, and the digest,
the merged view and the inspector join them when they ask. A 400 KB answer
cost the main process 580 ms of copying while the reader watched the text
arrive; it now costs the delta itself.

Instrument: `scripts/perf/mirror-stream.mjs` — the real mirror against the
shape it refuses, on the same machine, so the ratio survives a busy runner.

### The renderer's per-frame cost

A sweep of the renderer for growth-shaped work — work that grows with the
transcript, the session library or a growing collection, on a path that runs per
event or per frame — came back with three candidates, and all three turned out
to have fast paths already:

- The usage inspection asks whether the transcript has an assistant message and
  which one finished last. While an answer streams, the tail is one item, and
  the answer is cached against the item before it — O(1), not a walk.
- The turn builder rebuilds only the turn that changed and re-seeds the user
  and round metadata for the new turn list, so the metadata helpers hit their
  cache.
- The session-turn cache keeps its value while the change is in the last turn,
  which is what a streamed delta is.

What is left runs per keystroke (the sidebar's filter lowercases three strings
per session) or per store notification (the model picker scans the session
list twice). The second one is the only one on a frame path: **0.066 ms per
second of streaming** with 300 conversations, 0.6 ms with 3 000, 7.2 ms with
30 000 — not worth a change.

### A streamed thinking stretch splits incrementally

A thinking row that is open while it streams used to re-split its whole visible
prefix on every reveal frame — the join of the stretch's parts, the blank-line
split, and the soft wrap of every paragraph, all over again as the cursor
advanced. That is the same quadratic shape a streamed answer had before
`streaming-markdown.ts`, on a path that runs up to sixty times a second.
`createThinkingSplitter` (`lib/thinking-format.ts`) keeps three monotonically
forward cursors inside the one part the reveal cursor has reached — the
blank-line scan, the whitespace scan that finds where content ends, and the
soft wrap itself — so finished steps are frozen and a frame pays only for the
characters the cursor just revealed. The cursor `useThinkingReveal` paces is a
character count the splitter consumes part by part, so nothing is re-joined or
re-sliced either. The same stretch, fed a growing reveal cursor 32 characters
at a time:

| stretch | frames | every frame re-split | incremental | ratio |
| --- | --- | --- | --- | --- |
| 2 776 chars | 87 | 2.5 ms | 1.0 ms | 2.5x |
| 7 406 chars | 232 | 8.3 ms | 1.8 ms | 4.8x |
| 22 222 chars | 695 | 39.4 ms | 3.3 ms | **12x** |

Re-measured later with the instrument's own stability walk moved out of the
per-frame timer and each shape read as the fastest of five runs (one pair of
timings is a few milliseconds each, and the same tree read 12.8x here and
7.12x on the CI runner): **4.49x / 7.39x / 17.75x** at the same three lengths,
with the gate's floor moved to 6x — about three times the headroom this file's
gates keep — and still six times above the ~1x a lost cursor reads.

The ratio grows with the stretch's length because only the plain shape is
quadratic, and the incremental shape ends identical to one fresh split of the
finished text — `scripts/perf/thinking-split.mjs` asserts both that and that a
frozen step never changes while the stretch grows, and
`tests/thinking-format.test.ts` pins the splitter to a fresh
`splitThinkingParagraphs` of the same revealed prefix at every cut, including
budgets that land inside the join between two parts.

### A live child transcript reuses the rows that did not change

The subagent stage draws a child transcript out of the tool result details, and
every child event re-parses that payload: `task.messages` is a new array of new
objects even when nothing in it changed. Re-projecting it named the rows the same
way (content ids, `idBase`) but gave each a new object, so `buildTurns` found its
first difference at zero and rebuilt every turn:

| one child update, 240 rows / 60 turns | before | after |
| --- | --- | --- |
| rows that keep their object | 0 of 240 | **239 of 240** |
| turns that keep their object | 0 of 60 | **59 of 60** |
| turns rebuilt | 60 | **1** |
| a 40-update run, turns rebuilt | 2 400 | **99** |

The rule already existed on the phone (`reuseUnchangedItems`: same id, then
compare what the row draws), so it moved to
[`src/renderer/src/lib/reuse-items.ts`](src/renderer/src/lib/reuse-items.ts) and
both transcripts use it. The projection in `SubagentConversation` compares the
new rows against the ones it drew last time and hands back the old object when
nothing changed; `buildTurns` then reuses every turn whose items are the same
objects, and a memoised `SubagentTurn` never renders again. Only the reply being
written and its turn are rebuilt.

The row comparison is not free, and it is not a win in milliseconds on the
JavaScript half alone: over those 40 updates the sequence costs 23.1 ms without
the reuse and 23.2 ms with it — the comparison pays for the turn rebuilds it
skips. The saving is in the half the instrument cannot see: React's rendering of
the turns whose components are skipped. That is why the gate holds the counts
(rows and turns kept, turns rebuilt) and not a wall-clock number.

Instrument: `scripts/perf/subagent-projection.mjs` — one update on a settled
child, then 40 updates of a growing reply, with the row reuse and without it.
`tests/subagents.test.ts` holds the same outcome through `projectReusableItems`
and `buildTurns`, including that an edited row is never served from the cache.

### Parallel child output and status updates

Run `node scripts/perf/subagent-output.mjs` to compare the two ways of cutting
oversized final answers. The limit counts UTF-16 units, so a cut needs to
inspect only the units on either side of the boundary. If they form a
surrogate pair, the prefix ends one unit earlier. The script checks exact
output equality on eight already decoded replies of 307,201 units each,
including Chinese text and emoji. On this Windows machine the median across
seven samples was 30.8 ms per batch for the character walk and 1.43 µs for
the boundary check. This measures extraction alone. The JS engine can defer
copying the resulting string until serialization.

For a separate end-to-end check, two bundled Pi CLI children ran together
against a local streaming fixture. Each returned 307,200 UTF-16 units. The
median of five paired runs was 1,041 ms on both versions, including process
startup, RPC, progress and final serialization. The fixture used a context
window of 1,000,000 tokens, a 400,000-token output budget and no artificial
network delay. This check does not measure a live model's generation speed.

The parent also reuses each retained message's encoded size when publishing
progress or evicting messages. Swarm builds active tool names when publishing
a roster and coalesces intermediate activity within the existing progress
interval. A worker settling flushes the latest state of every worker.
`tests/subagent.test.ts` checks Unicode boundaries and serialization counts,
and `tests/swarm.test.ts` checks interleaved activity and settlement.

### Swarm dispatch and tool results

Each named worker sends its first prompt as soon as its own permission
extension is ready. Swarm imposes no fixed count on workers, simultaneous
turns across workers, batch size or follow-ups. A single Pi context takes
one turn at a time in submission order. Each name costs a separate process,
so a larger team can exhaust memory or hit provider quotas. Independent
work can share existing processes via `backlog`. Collection follows a
selected turn across startup and handoff. Idle recycling also covers unused
workers and failed turns, preserving their last report.

Batch members sharing an abort signal register one listener. Starts and
finishes within 16 ms can share a roster update. Waiting batches and
collection flush pending state on completion. Neither dispatch nor report
delivery waits for a roster timer.

`node scripts/perf/swarm-width.mjs 8` measures the generated extension from
submission through all 32 ordered reports, with simulated processes, readiness
signals and 40 ms per job. One warmup precedes five samples. The Windows
median fell from 361.7 ms to 181.9 ms, peak active turns rose from 4 to 8
and roster writes in the median sample fell from 69 to 6. With 32 simulated
workers all 32 were active together and 128 reports arrived in 181.4 ms.
These timings exclude real process launch, provider and tool costs.

Tool approvals go directly to the lead's permission policy by request ID.
Manual prompts still queue in the desktop and general extension dialogs
retain their order. Run `node scripts/perf/swarm-dispatch.mjs --approval-wait`
to hold the first fixture approval for 2.5 s and answer other fixture reads
immediately. With two bundled Pi workers, four jobs sharing a backlog and
500 ms per simulated model response, the other three requests all reached
the lead during that wait. Previously none did. The median from lead launch
through settlement fell from 9.292 s to 7.636 s (25.83 to 31.43 jobs/min).
Each version ran one warmup and three fresh-process samples. The benefit
depends on which operations the policy can approve independently.

### Swarm worker memory and process lifetime

The lead checks available memory at worker launch. Below 1.5 GiB, new workers
on the tested V8 lines (13.6 and 15.2) start with `--memory-saver-mode`. This
trades CPU time for a smaller working set. The switch is local to the worker
command. It does not change concurrency, impose a heap ceiling, restart a
running member, or change the environment of tools it launches. Other V8
versions, missing readings, and fallback executables keep their normal launch.

The worker's Pi `context` hook sends each independent `backlog` briefing
with its own tool calls and results. Previous jobs stay in the Pi session
for named follow-ups. Each backlog briefing must therefore contain everything
needed to start it. System instructions and tool permissions still apply.

Set `keepAlive: false` on `swarm_task` for one-off assignments. A member
reuses its process across the backlog and releases it once its own work ends,
even while others are still running. A queued follow-up takes precedence.
Reports and settings remain available, but a subsequent assignment after
release starts a new context. The default keeps the existing ten-minute idle
window for follow-ups.

On Windows a simultaneous bulk stop puts the live worker PIDs in a shared
`taskkill /T /F` invocation. The dispatcher checks that each process is
still alive before launch and before fallback. Calls are split only for
command-line length. Stop requests do not block new worker assignments.
The benchmark records the 2.5-second idle sample separately from the time
until both worker processes have exited. A preliminary run under load
still had one process at that sample. It exited later. The benchmark now
also verifies exit after the Windows tree cleanup timeout and fallback.

Run `node scripts/perf/swarm-dispatch.mjs --release --pressure --electron`.
This compares the original full-history requests and retained processes
with self-contained backlog requests, low-memory launch and explicit release.
The fixture forces the pressure branch by changing the threshold in the test
extension. It does not exhaust system RAM. For the context change alone use
`--memory --electron`. Two real Pi workers running under Electron as Node
share 24 jobs. Each job reads a 48,000-byte file with approval and uses two
80 ms loopback model responses. Both runs verify all reports and two
concurrent requests. A warmup precedes three rotating pairs.

| Windows median | Full history, retained | Independent backlog, pressure and release |
| --- | ---: | ---: |
| Launch of the lead through its final settlement | 7.213 s | 7.184 s |
| Sum of worker RSS at the highest sampled point | 335.2 MiB | 210.3 MiB |
| Worker RSS 2.5 seconds after settlement | 298.7 MiB | 0 MiB |
| Worker request bodies sent to the loopback model | 35,874,527 bytes | 23,111,708 bytes |
| Sum of worker CPU time through the last sample | 3.811 s | 4.655 s |

Each worker samples RSS every 100 ms from extension load. Samples can miss
short peaks and RSS can count shared pages twice. The measurement excludes
the lead and desktop. The idle check verifies both worker PIDs have exited
when release was requested. Timing variation exceeded the 29 ms difference
in median completion time. This run demonstrates lower worker memory and
less repeated input, with additional CPU cost. It does not measure a
production provider or reproduce a four-process memory stall.

The separate `--memory --electron` run kept both workers alive and disabled
the pressure branch on both paths. With only the backlog context change,
median launch-to-settlement was 6.039 s versus 6.023 s and peak worker RSS
was 364.6 versus 334.6 MiB. Idle RSS was higher in this sample (275.1 versus
307.1 MiB). The reduction in request bytes was consistent across both runs
at 35.6%. Keeping live sessions still retains their history in memory.

Pi sends the same tool output in the execution result and both tool message
boundaries. Swarm tracks the tool ID and the final assistant message. It can
scan past these tool bodies while counting every byte against the record
limit. Ordinary subagents still receive their transcripts. Run
`node scripts/perf/subagent-rpc.mjs` to replay four streams with eight tool
calls each, 256 KiB of output per call, five previews and 16 KiB reads.
Across 72 MiB the shared filter requires 192 JSON parses and Swarm needs 96.

In a separate Windows comparison the generated Swarm extension processed
the same tool traffic through four simulated children, with one assistant
report and settlement per worker. From the first data event through
`swarm_collect`, the median fell from 183.8 ms to 5.6 ms across five alternating
pairs after one warmup pair. Both versions returned all four reports. The
measurement excludes process launch, transport and model execution.

### Starting a Swarm task and following its report

`swarm_task` accepts `create` on the first assignment. Workers start their
own prompts as soon as their approval extension is ready. Matching settings
reuse a worker, while a conflicting role, tool set or model requires explicit
reconfiguration through `swarm_spawn`.

### Whole Swarm batches

One `swarm_task` can submit a `tasks` array. Each entry names its worker and
may supply its own `create` settings. All names and settings are checked
before dispatch. A worker starts as soon as its process is ready. Reports
retain input order, including individual failures. Setting `wait: false`
returns dispatch acknowledgements for later collection by worker name.

For additional independent work, `backlog` takes briefings that **any** of
the named workers can perform. After a successful turn that worker takes the
next unclaimed briefing. A stopped or failed worker leaves the pool. A task
already sent to a worker is never resubmitted. Shared work uses the default
`wait: true` so the lead receives each report even when one worker completes
multiple tasks. Background collection keeps only the latest report per name.

If a named follow-up is already queued, its worker can rejoin the shared
backlog after that follow-up. Other workers can claim those jobs in the
meantime. The batch stops waiting for the unrelated follow-up as soon as all
shared jobs are claimed. Cancelling the batch leaves the follow-up alone.

### Grouping short Swarm checks

For many small, related reads, set `groupSize` on `swarm_task`. This lets a
worker handle several backlog entries in the same conversation turn. Each
named assignment still runs separately. The default value is 1. Keep it for
tasks that require separate contexts, mutations or large responses. A group
shares a timeout and context. Each tool call still goes through approval.

The dispatcher spreads groups over the team, so four checks on three workers
can run as 2, 1 and 1. The first free member takes the next group. Reports
carry the original numeric job IDs and the lead restores submission order.
A missing, duplicated or malformed report fails that entry. Valid siblings
keep their reports. The affected member takes subsequent unclaimed work one
job at a time. No job already sent to a worker is retried automatically.

Run `node scripts/perf/swarm-dispatch.mjs --groups --pressure --electron`
to compare individual and grouped turns. A bundled Pi lead starts two Pi
workers and assigns 24 different 4,800-byte files. The fixture checks all
24 file approvals, distinct file markers, reports, two simultaneous worker
requests and process exit. The loopback model returns a worker response in
250 ms and a lead response in 500 ms. Grouped replies deliberately reverse
the order of their reports. Both paths use the low-memory launch and release
workers when finished. Medians cover three alternating pairs after a warmup.

| Windows median, 24 jobs | Individual | Groups of up to four |
| --- | ---: | ---: |
| Lead launch through final settlement | 22.363 s | 18.609 s |
| Jobs per minute | 64.39 | 77.38 |
| Worker model requests | 48 | 16 |
| Worker request bytes | 22,357,442 | 7,537,148 |
| Worker CPU time | 8.139 s | 5.733 s |
| Sampled combined worker peak RSS | 215.6 MiB | 207.8 MiB |
| Time after settlement until both workers exited | 1.338 s | 1.297 s |

Host load varied substantially. The individual runs took 14.628, 25.722
and 22.363 seconds. Their grouped counterparts took 18.609, 27.678 and
11.065 seconds. Grouping reduced request count in every pair and won on
elapsed time in only one pair. One grouped run still had a 59.3 MiB worker
at 2.5 seconds and both workers were gone by 4.128 seconds. The median
throughput difference is specific to this fixture. Production results
depend on the provider's ability to issue several tool calls in one reply.

### Shared backlog example

```json
{
  "tasks": [
    { "name": "alpha", "task": "Review src/a.ts", "create": { "tools": ["read"] } },
    { "name": "beta", "task": "Review src/b.ts", "create": { "tools": ["read"] } }
  ],
  "backlog": ["Review src/c.ts", "Review src/d.ts"]
}
```

Run `node scripts/perf/swarm-dispatch.mjs --backlog` and repeat with
`--balanced`. Each sample launches one bundled Pi lead and two Pi workers.
Both paths start the first pair in parallel. The fixed schedule assigns jobs
1 and 3 to alpha and jobs 2 and 4 to beta. The shared schedule lets the next
free worker take job 3, then job 4. Each job makes two simulated model requests
and reads the fixture once. The benchmark checks four distinct reports,
four approvals, eight worker requests and two lead requests. Each mode runs
once to warm up, then three times in rotating order with fresh processes.

Windows medians include lead startup through final settlement. Rates use four
tasks divided by that time. Each lead response takes 500 ms on loopback.

| Worker response delays by job | Fixed queues | Shared backlog | Fixed tasks/min | Shared tasks/min |
| --- | ---: | ---: | ---: | ---: |
| 1,200 / 200 / 1,200 / 200 ms | 9.008 s | 6.931 s | 26.64 | 34.63 |
| 700 / 700 / 700 / 700 ms | 10.344 s | 9.926 s | 23.20 | 24.18 |

The uneven fixture deliberately puts both long tasks on one worker in the
fixed case. Sharing reduced elapsed time by 23% there. Variation between
runs exceeded the difference on uniform work. The timings describe the
fixture on this machine and do not predict a production provider's latency.

For two independent tasks, `node scripts/perf/swarm-dispatch.mjs --batch`
checks a lead issuing one call per response, two calls in one response and
one call containing the batch. The last two paths both reached two concurrent
worker requests. The batch lets a provider that returns one tool call per
response start both workers without an extra model round.

### Swarm startup and streaming measurements

Run `node scripts/perf/swarm-dispatch.mjs` to compare both routes. A bundled
Pi lead delegates two reads to two bundled Pi workers. The local model waits
500 ms per response. The test checks two approvals, both worker reports and
the lead's final answer. Each path gets one warmup before three alternating
pairs, with fresh processes on every run. Windows medians in milliseconds
were as follows.

| Interval | Separate spawn and task | Task with create |
| --- | ---: | ---: |
| Lead process launch to settlement | 5,647 | 5,082 |
| First model request to settlement | 3,932 | 3,376 |

The lead made two model requests instead of three. Both routes made four
worker requests, with two requests in flight at peak. The saved round trip
depends on provider latency. Cold process launch varied enough to reverse
the comparison in an earlier run without warmup.

For streaming replies, the worker retains up to two preview windows and
selects the final 2,000 UTF-16 units when a roster is read. In a separate
four-stream replay of 120,000 short Chinese and emoji deltas, median time
through the generated extension and a status read fell from 387 ms to 280 ms
over seven paired samples. The test verified each preview and final answer.

`node scripts/perf/swarm-lookup.mjs` measures only the selected task lookup
used by the title and child stage. For 10,000 synthetic rows including 1,000
assignments, the first history index took 0.70 ms. Switching between tasks
took 0.156 µs versus 57.128 µs for a scan. Repeatedly requesting the same
selection on an unchanged snapshot took about 0.014 µs versus 61.408 µs.
These seven-sample medians exclude rendering and all worker execution.

### A pointer move over a tooltip host does not force layout

`HoverTip` answers a native `title` with its own bubble, and its `onPointerMove`
asked `host.getClientRects()` to notice a host that had gone. That call runs a
synchronous reflow: on a layout-dirty document — a streamed transcript is dirty
every frame — it is the browser's style and layout pass, run inside a pointer
event.

`output/audit/probe-tip-cost.mjs` drives the real app: it opens a 40-turn
transcript, engages a title host with a `pointerover`, then dispatches 120
`pointermove` events while toggling the scroll container's padding so every
move sits on a dirty layout. It counts `getClientRects` calls and times each
dispatch:

| 120 dispatched pointer moves, layout dirty | before | after |
| --- | --- | --- |
| `getClientRects` calls from the handler | **120** | **0** |
| median per move | **0.8 ms** | **0 ms** |
| p95 / max per move | 1.8 / 3.1 ms | **0.1 / 0.2 ms** |

The handler reads `isConnected` — a flag — and only updates the cursor now. The
box check belongs to the frame path (the body `MutationObserver` that coalesces
to one rAF), and that observer now also watches the `class`/`style`/`hidden`
attributes: Chromium drops `pointerout` when a hovered node or its ancestor is
hidden that way, so without the attribute watch a tip could outlive its host
(the probe checks this: hiding the shell's root by style still dismisses the tip
within a frame).

`checkVisibility()` is **not** a cheap substitute for the rect check: it
measured **0.5–1.1 ms** per call on a dirty document in the same probe — it
resolves style to answer, i.e. the same reflow.

`tests/hover-tip.test.ts` holds the contract without a browser: the pointer-move
handler reads the flag and never calls `getClientRects`, the frame path watches
the hiding attributes, and it keeps its box check.

### A settled answer is parsed once, not on every render

`react-markdown` builds a fresh `unified` processor and parses the whole
document **inside its render**, so a re-render parses again. The comment in
`Markdown.tsx` had it backwards — the constant plugin array is only an array —
and the cost showed up twice: a reopened conversation re-parsed every settled
answer (400 of them, on the remount below), and the in-thread search re-parsed
every answer on screen on every keystroke.

`lib/markdown-render.ts` is that same pipeline with the parse kept:
`remark-parse` → the plugin set → `remark-rehype` → the raw-HTML/URL pass →
`hast-util-to-jsx-runtime`, one processor per plugin set and the **hast tree
cached per (plugin set, text)**. The tree is the post-transform one, which is
idempotent (no `raw` nodes and only sanitised URLs survive the first pass), so
the second render only builds elements from it. The cache keeps up to 1 000
answers / 4 MB of their text; an answer over 200 000 characters is parsed again
rather than kept, so one huge file cannot flush the rest.

`scripts/perf/markdown-cache.mjs` renders the same 400 answers three ways:

| 400 settled answers | ms | parses |
| --- | --- | --- |
| the first paint (cold cache) | 330 | **400** |
| the remount (warm cache) | **117** | **0**, 400 reuses |
| `react-markdown`, rendered again | 318 | 400 |

The real app's 400-turn remount (`output/audit/probe-remount-cost.mjs`) followed:
its **long task fell from 331–403 ms to 128–150 ms** and its wall from 365–442 ms
to 150–367 ms, which is the parse plus the `unified` processor construction it
also no longer builds.

`tests/markdown-render.test.ts` compares the whole element tree — tags,
attributes, text, in order — against `react-markdown`'s for a corpus of
headings, lists, tables, fences, links, images, raw HTML, task lists,
strikethrough, footnotes, CJK text and the unsafe-protocol case, and holds the
counts: one parse for the same answer twice, a separate parse per plugin set,
and no cache entry for a document over the ceiling.
`tests/ui-regressions.mjs` then measures the painted result in the real
renderer (links, tables, code blocks, file links and the search highlight), so
the pipeline is held by both a structural and a painted check.

**The phone draws through the same pipeline.** `src/remote/src/lib/markdown.tsx`
renders its answers with `renderMarkdown` and its own components (a, pre, code,
img — the phone's own shapes), so a phone that reconnects and re-renders the
transcript parses nothing: the instrument renders the phone's real `Markdown`
component and then the same tree again.

| 400 answers, phone render (node) | first paint | the re-render after a reconnect |
| --- | --- | --- |
| time | 489–715 ms | **20–106 ms** |
| parses | 401 | **0** |
| HTML | — | identical |

`scripts/perf/remote-render.mjs` also holds the equivalence: 6 corpus documents
(tables, fences, links, raw HTML, quotes, task lists) are drawn through both
pipelines with the phone's own components and compared as HTML — 0 differ — so
the phone's markup is still what `react-markdown` drew. The phone bundle lost
`react-markdown` (501 KB → 499.6 KB, gzip 154.6 KB).

## Long conversations

A synthetic 400-turn conversation (1600 items) in the real app:

| | |
| --- | --- |
| cold open | 216 ms |
| hydrate over the bridge | 62 ms |
| reveal the whole history (20 clicks) | 2756 ms |
| *Load all* (one action) | **448–465 ms** (835 before; 3 269 on a loaded machine) |
| leave and come back | **150–367 ms** (730–743 ms before the clock cache; 365–442 ms before the parse cache, whose long task went 331–403 → 128–150 ms) |
| DOM nodes with the history open | 15 201 |
| jump to the top of the document | 9–12 ms |
| JS heap | 43–58 MB |

The cost of the return is React creating the nodes and the browser laying them
out, not Markdown: the settled answers' parses are kept (one hast tree per
answer, above), and the long task fell by the parse's share. `.turn` still
carries `content-visibility: auto`, which is what keeps the layout of an
offscreen turn off the frame.

**The node counts are the gate.** A remount that takes 730 ms is a consequence
of 15 201 DOM nodes, and node counts do not move with the runner's load — so
this is the one part of the long-conversation path that can be watched in CI.
Two numbers are held: the *first* view may not render more than 600 nodes (it
folds the history, so it renders 121), and a turn may not cost more than 60
nodes (it costs 38). The first catches a broken fold, the second a turn that
got heavier. The gate runs in the `ui` CI job, which already builds the app.

**And it could not pass, for a while.** One of its assertions counted the tool
rows under `.process__body` and expected `[1, 0, 1]` across a fold and an unfold
— but `ProcessTrail` keeps that body *mounted* while it folds (the closing beat
is a transition, `data-closing` is what collapses it), so the count never reached
zero and the CI step went red on a build whose disclosure was working correctly.
It now reads the fold as the painted state (`data-closing`) and still holds the
row count and the row identity across the three samples. On this build it reads
**190 nodes for the first view, 61 per turn, a 45 ms remount, 532 ms to mount all
400 turns, 24 401 nodes, 58 MB of heap** — and passes.

Instrument: `scripts/perf/long-session.mjs`.

### Returning to an expanded conversation

The 400-turn Electron fixture has 1,600 messages. Each run times five
switches from a new chat back to its cached, folded transcript. After
expansion it checks a return at the bottom, a rail jump into the middle
during restoration, then a return at the top. The first frame containing
the requested prompt and the frame containing the complete history are
reported separately. Set `PI_DESKTOP_AUDIT_SEARCH=1` and
`PI_DESKTOP_AUDIT_STREAM=1` to exercise search and streamed updates too.

When returning to either end of a fully expanded, settled conversation
over 100 turns, the first frame mounts 12 turns at each end. Each subsequent
batch adds up to 24 more at each end. The intervening slots use the same
estimated height as Chromium's off-screen turns. Scrolling close to the
unmounted rows, searching or jumping to a missing turn requests the remaining
rows at once. A small wheel step within the mounted turns keeps batching.
A saved offset in the middle uses the full layout from the start. The first
view of a new conversation still uses the usual history fold.

The rail keeps every button accessible and creates a preview on hover or
focus. In the fixture this reduces its idle descendant count from 2,001 to
801. Alt+Down locates the next turn by binary search, reducing turn rectangle
reads from 400 to 10. The gate checks these counts, restoration and navigation.
Wall times vary with machine load and are reported separately.

Three runs per renderer build on Windows with the same synthetic fixture
gave these medians in the final, quieter run. The first frame is sampled by
checking transcript text on animation frames. It measures DOM availability.

| Operation | Previous | Updated |
| --- | ---: | ---: |
| First open via session selection | 175 ms | 134 ms |
| Cached folded return, median of five per run | 49 ms | 26 ms |
| Expanded return to the top, first prompt available | 265 ms | 65 ms |
| Expanded return to the top, all 400 turns mounted | 266 ms | 722 ms |

The complete mount takes longer because the browser can paint between
batches. The final transcript still has 24,001 descendants. Streaming frame
intervals varied with system load. On a quiet 120 Hz display both versions
already reached a median of 8.3 ms.

The fixture scrolls up 160 pixels as soon as the last answer is present.
This checks that filling the next batch neither pins the reader back to
the bottom nor forces a full mount. Laying out the first and last 12 turns
at their actual height during restoration keeps Chromium's estimate changes
from absorbing that first scroll.

### *Load all* walks a page per frame, and the page is 40 turns

The history row's *Load all* cannot mount 400 turns in one commit: that is the
true cost of the mount and it is a freeze (**457 ms** of long task at 400 turns,
**1 262 ms** at 800 — measured by `output/audit/probe-load-all.mjs`). So the
chain mounts a page, waits a frame, and repeats.

What a step costs is mostly **fixed**: one frame, plus reconciling the turns
that are already mounted. The walk therefore costs `steps × fixed`, and the two
levers are the page size and the number of frames waited. Both used to be at
their smallest: 20 turns (the fold's page) and **two** frames — the second was
belt-and-braces, because React flushes the state update written inside a
`requestAnimationFrame` callback before that frame paints. A 40-turn page and
one frame per step:

| *Load all*, the chain's wall | before (20 turns, two frames) | after (40 turns, one frame) |
| --- | --- | --- |
| 400 turns (20 → 10 steps) | 835–838 ms | **448–465 ms** |
| 800 turns (40 → 20 steps) | 1 963–1 987 ms | **1 058–1 175 ms** |
| long tasks during the walk | none | none (four to nine frames over 50 ms at 800 turns) |

The readings repeat within 1 % once the machine has settled; taken straight
after a build they swing by 2x, which is what made an earlier round's
alternatives look worthless. A long animation frame reported the walk's time as
almost no script: the fixed cost is the frame, not JavaScript. The 400-turn
number is also what a *single* commit would freeze for, so the chain at this
page size costs about the same total as the one commit and keeps every frame
short.

### Memory across several conversations

The store keeps a thread per conversation, and the LRU is bounded by *count*
(`MAX_CACHED_INACTIVE_THREADS`, ten) rather than by bytes — a count bound
with unbounded items is a weak bound, so it is worth watching. Opening three
conversations of growing size and then returning to the first:

| stage | renderer's JS heap |
| --- | --- |
| idle | 6.1 MB |
| opened a 50-turn conversation | 6.9 MB |
| opened a 200-turn conversation | 8.6 MB |
| opened a 400-turn conversation | 8.9 MB |
| back to the first | 11.1 MB |

The growth tracks the content — 650 turns across three conversations cost
2.8 MB — and the return to the first conversation adds the DOM of what is on
screen. Nothing accumulates on its own, so the count bound is enough.

Instrument: `scripts/perf/memory-curve.mjs`.

## The diff

`buildDiff` aligns two texts with a **one-second budget** and says so when it
gives up; a tool's diff is only computed while its panel is open, and the review
page aligns **one** file at a time. So the freeze is one second, not one per
changed file.

A wholesale rewrite never enters that budget. Myers is quadratic in the edit,
and two files with nothing in common measured **3 065 ms at 4 000 lines**
(about 8 s at 8 000) before the budget
cut them off and the pane showed nothing. `linearReplacement` answers that
shape in one pass over the lines — every old line removed, every new line
added, which is the Myers result when no content line is shared:

| wholly rewritten file | Myers | linear replacement |
| --- | --- | --- |
| 4 000 lines, nothing in common | **3 065 ms**, then a blank pane | **5.7 ms**, 4 000 removed and 4 000 added |
| 8 000 lines, nothing in common | ~8 s, then a blank pane | **5.3 ms** |

That is about **540×** at 4 000 lines. A 5 ms budget cannot finish the Myers
alignment, so `tests/diff-fold.test.ts` holds the contract as a count: the
rewrite is not degraded, and it reports 4 000 added and 4 000 removed. Blank
lines shared by both sides stay on that path (they are noise, not an
alignment — a rewrite that keeps thousands of braces is still drawn as a
replacement, and the pane's counts then come from that pass, not from git's).

A file that **keeps** some lines, when those lines are unique on both sides,
does not enter Myers either. The kept lines are anchors: the longest run of
them that stays in order on both sides is the common subsequence, and each
region between two anchors is aligned on its own. A region with no line in
common is the replacement above. A 4 000-line file that kept every fifth line
measured **1 754 ms** in Myers (3 200 added, 3 200 removed) and **10.7 ms**
through the anchors — about **160×** — with the same counts, and the kept
lines still sit on their old and new line numbers. The 5 ms budget holds that
too. What still degrades is a large file whose lines are all repeated, so
nothing is an anchor: that rotation is Myers, and the budget still cuts it off.

**The fast passes run second.** Myers goes first, on a 60 ms leash: the common
shape — a big file with a few edits — is Myers' best case, because its own
common prefix/suffix trim leaves only the edit, and it answered in **7.5 ms at
46 000 lines** where the two linear passes made that shape 6–7× slower when
they ran first (21.7 ms at 20 000, 52 ms at 46 000 — a synchronous cost on the
renderer thread that the pane did not have before they existed). Only when
Myers cannot finish does the linear work run, so a rewrite pays a 60 ms leash
it used to pay a 1 s freeze for, and a one-line change pays what it always
paid. The leash is also what keeps a *moved* line honest: one unique line in a
2 001-line file used to be an anchor set of one, which split the file around
it and reported 1 000 added and 1 000 removed where git counted 1 and 1; Myers
answers that shape in a millisecond, and the anchor walk now refuses a set that
covers under a twentieth of the region it would split.

Rows keep their line ending. A CRLF file's lines end `\r\n`, and the `\r` is
part of what "Copy this hunk" writes back; the linear passes briefly stripped
it, which made `git apply` reject the patch on a rewritten CRLF file and made
the two halves of one diff disagree about the same line. `visibleLine` removes
only the `\n`.

## The phone client

The remote server sends at most `MAX_REMOTE_MESSAGES` (100) messages, and the
client renders every assistant text block through react-markdown:

| messages | render |
| --- | --- |
| 25 | 72 ms |
| 100 | 195 ms |
| 400 | 563 ms |

A phone is several times slower than this machine, so a long conversation costs
the reader most of a second before it appears — bounded, and stated in the
client ("已省略较早的对话记录").

Instrument: `scripts/perf/remote-render.mjs`.

**A streaming answer re-renders one row, not the transcript.** Every row takes the
set of the transcript's tool-call ids as a prop — a call that got its own result row
must not also draw as a chip in the answer above it. That set used to be rebuilt
whenever `items` changed, and `items` changes on every animation frame while a turn
streams: every row received a new prop and re-rendered at 60 frames per second, on
a phone. The prop now follows a key that only changes when a tool call appears or
disappears (`src/remote/src/lib/tool-ids.ts`), so the rows' `memo` holds and a
delta re-renders the one row it belongs to. `tests/remote-session-state.test.ts`
pins the invariant: growing an answer keeps the key, adding a tool call changes it.

**A snapshot refresh repaints one row, not the transcript.** The server sends the
whole conversation on every settle and every reconnect, and the projection builds
new item objects for all of it — and a row's key is its id, which a counter mints
afresh each time, so the whole transcript was torn down and rebuilt (markdown
parses, image decodes, the scroll position with it). The phone's projection now
names items by their content (`idBase`, the option the subagent transcript already
used), and `reuseUnchangedItems` hands every unchanged row the object it had after
comparing what the row draws: text, blocks, status, result, and small `args` /
`details` (a row whose details are over 32 KB is repainted rather than compared).
A refresh that changed one message repaints one row, and an appended message is the
only new key. `tests/remote-session-state.test.ts` pins it: a re-parse of the same
record returns the same objects, a grown record reuses the prefix, and an edited
answer or a tool result with new details is the row that changes.

**An open tool row on the phone counts its lines by append.** A row the reader
expands draws one page of its output and a label saying how many lines are still
hidden, so it needs the whole text's line count — and a command streaming into an
open row re-renders on every update, which walked every line of the log again
each time. The desktop's command log solved this already (`lineCountAfterAppend`
and `splitLog`'s known total, held by the `command-log` gate); the phone had its
own copy that did not. `src/remote/src/lib/tool-log.ts` gives it the same
machinery: a counter per row that counts only what was appended (compared over a
32-character sample at the boundary, because comparing the whole prefix is itself
more work than the walk), and a page cut at its own boundary instead of after
counting the rest.

| 120 frames of an appending log, final 425 KB (`scripts/perf/remote-tool-log.mjs`) | |
| --- | --- |
| the shape this replaced (walk every line, every frame) | 16.0 ms |
| **counted by append, page cut at its boundary** | **0.97 ms** (**16.5x**) |
| the page it draws | identical on all 120 frames |

It also fixes the label: the old count treated a trailing newline as opening an
empty line, so a log ending on one read a line too many — which is **every one of
this fixture's 121 frames**. `countLines` is the authority, and
`tests/remote-tool-log.test.ts` holds the counter to it at every step, plus the
cases that must start over: a replaced text, a shorter one, and one that shares a
long prefix but diverges before the boundary.

**The phone mounts one page of turns.** The desktop folds its history at twenty
turns; the phone now does the same at twelve (`src/remote/src/lib/transcript-window.ts`),
with a `显示更早的 N 条` control that adds a page and keeps the reader's scroll
position (the rows were inserted above them). The server still sends up to a
hundred messages, and the fold saves the markdown parses the phone does not run: a
hundred messages render in **149 ms** on this machine against **80 ms** for the
twenty-five a page holds, and a phone is several times slower than this machine.
The gate holds the page at least 1.5x cheaper than the whole transcript.

**A streamed answer saves the transcript once per burst, not once per frame.**
The phone keeps the last transcript so an offline launch still shows something
(`src/remote/src/lib/storage.ts`). `setConversationItems` wrote it on **every**
store update — once per animation frame while an answer streams — and one write
parses the whole record, re-serializes the conversation and copies the result
into `localStorage`. Measured on one 47 KB transcript: **0.65 ms per call**
(0.37 ms parsing the record, 0.32 ms rewriting it) and **2.13 ms at 113 KB**,
6–13 % of a 60 fps frame on a desktop-class CPU — and a phone is slower still,
with a real `setItem` also copying the string across a process boundary.

`cacheTranscript` now only records the newest state and arms an 800 ms timer;
`flushTranscriptCache` does one parse, one serialization and one write, and a
page that goes hidden or is unloaded flushes what is waiting, so a killed tab
keeps the last text. A 60-frame burst makes **one** write instead of 60:
**0.3–0.4 ms against 27–37 ms** and **138 KB written against 8.3 MB** at 138 KB
(**78–86x**); the 57 KB case is **0.2 ms against 9–11 ms** and **57 KB against
3.45 MB** (**45–60x**). The cap itself got cheaper in kind: a transcript past
`MAX_TRANSCRIPT_CHARS` was serialized in full on every frame just to decide it
was too large — 728 KB of items was **79.91 ms of `JSON.stringify` per burst**,
now **1.16 ms** and no write. `loadCachedTranscript` answers from memory while a
burst is waiting, so a conversation opened inside the window still sees the
newest text. The gate holds the count (`phone-cache`: one write per burst) and
the ratio (at least 20x); `tests/remote-storage-cache.test.ts` holds the
contract — one write per burst, the newest frame stored, the size cap, the
three-conversation eviction, a failing serialization, and the hidden-page flush.

**The home screen asks once.** Opening the phone's home screen (and every pull to
refresh) used to take three endpoints and *N* more: `/api/workspaces`, one
`/api/workspaces/<id>/sessions` per project, and `/api/activity` — which lists every
project a second time to count its conversations and find the runs. With
twenty-four projects that is twenty-six round trips and every project walked twice.
`GET /api/home` answers all of it in one body, from **one listing per project**:
`{ workspaces, sessions, activity }`. The first connection of a session
(`loadAccount`) takes the same road, where it used to spend a round trip per project
before the screen showed anything. The phone keeps the old road only for a desktop
that answers `404` for the route (an older build behind a cached PWA). The
projections are shared with the routes that still exist (`projectSession`,
`projectActivity`), so the home screen and the project page cannot drift apart.
`tests/remote-access.test.ts` pins the body, the same conversation projection the
per-project route answers, and that a folder that cannot be read is reported empty
rather than failing the home screen; `tests/remote-app.test.ts` pins both phone
paths and the fallback.

**One answer covers the whole screen.** Building that body, every row asked the
supervisor whether *it* was running — a path canonicalisation and two map lookups
per conversation — and the activity summary asked again over the full list: on a
home answer at its caps that is **2 880 lookups** (24 projects × 120 rows, twice)
to learn that nothing was running. A conversation that runs necessarily has a
runtime, so `runningKeys()` is the exact precondition for the whole screen, and
the dialog check has the same shape (nothing waiting means nothing to find). With
nothing running, a home answer now makes **0** supervisor lookups — held by the
`remote-wire` gate as a count, because the wall time of that answer moves by
±20 ms on this machine and would hide it.

**A reconnect that finds nothing new is answered from the kept snapshot.** The
other big route, `GET /api/session`, runs on every connect and every reconnect: it
opens the conversation, projects the last hundred messages through
`safeRemoteValue` (a deep clone), serialises them and gzips the result. On a
40-turn conversation that is **532 KB of JSONL in and a 258 KB body out**, and the
first answer costs **35.4 ms** — mostly the read and parse. A reconnect measured
with the same instrument (`scripts/perf/session-snapshot.mjs`) is **1.54 ms**,
**23x** less, because the projected messages are kept under the file's identity
and the body under everything it is made of (identity, whether a run is going, the
dialogs waiting, the model and its thinking level). A changed file, a dialog, a
run or a model change is a different signature and the whole answer is built
again — and the file's identity comes from one `stat`, which is the same proof the
text search uses.

The body itself is **bounded**, which is what makes this worth doing rather than
an `ETag`: a hundred messages, each capped, so 258 KB is the ceiling and it
travels as **1 753 B** compressed. An `ETag` would have saved the transfer and
none of the work; keeping the body saves the work and needs nothing from the
phone.

**An unchanged activity poll costs a `304` and lists no project.** The home screen
polls `/api/activity` every four seconds while a run exists and every twelve when
idle, and one answer lists every project (twenty-four at the cap) to count its
conversations and find the runs. The answer is now kept for twenty seconds (the
idle cadence must fall inside the window, or every idle poll paid the listing just
to answer `304`) under a cheap signature — the session index's revision,
the projects on offer, the runs in flight and the dialogs waiting, none of which
needs a listing — and a poll that finds the same signature is answered from it: the
whole body for a client that has not seen it, a bare `304` with the tag for the
client that has, which is what an idle poll is. A run starting or stopping moves the
signature at once, so the phone's real question — *is anything moving?* — is never
delayed; a conversation that merely appeared on disk is reported by the poll after
the twenty seconds expire. `tests/remote-access.test.ts` holds it: the second poll is a
`304` with an empty body and **no conversation metadata checks at all**.

**The big answers travel gzip'd.** Everything this server answers is JSON, and its
two largest answers are built from rows that share all of their keys: the home
screen's body at its caps (24 projects × 120 conversations plus the activity
summary) is a third of a megabyte, and one 120-conversation project listing is
27 KB. Both went out as plain text — to a phone on the same Wi-Fi that is a slow
first screen, and to a phone over the tunnel it is seconds for a screen the reader
has already seen. `sendJsonBody` now gzips an answer above **1 024 bytes** when the
request's `Accept-Encoding` says it can decode one, and the request that cannot is
answered exactly as before:

| one answer, 12 projects × 120 conversations (`scripts/perf/remote-wire.mjs`) | plain | gzip | |
| --- | --- | --- | --- |
| `/api/home` (1 440 rows) | 327 131 B | **12 502 B** | **26.2x** |
| `/api/workspaces/:id/sessions` (120 rows) | 27 117 B | **1 211 B** | **22.4x** |
| a 500 B answer (`/api/workspaces`) | 500 B | 500 B | never wrapped |

The codec costs the main thread **1.09 ms** for the home answer — an eighth of the
30.9 ms that answer already spends building its rows — and the phone decodes it
for free inside its own HTTP stack, so the client did not change at all. The
threshold exists because the framing of a small answer costs more than it saves:
a pairing code or `{ ok: true }` stays as it is.

What the gate holds is the count, not the machine: both answers decode to the
plain one **byte for byte** (the home answer's `activity.checkedAt` aside, which
is the moment it was read), a request that sends no `Accept-Encoding` or refuses
gzip with `q=0` still gets identity, an answer under the threshold is never
wrapped, `Vary: Accept-Encoding` is sent above it, and the compression is at least
**8x** on both shapes. `tests/remote-access.test.ts` holds the same five
properties on a real request/response pair.

## Smaller things, measured once

- The composer draft snapshot is not a suspect: a 2.9 MB blob with twenty
  images parses in **2 ms** (`scripts/perf/draft-parse.mjs`).
- The renderer entry bundle is 913 kB, and the libraries that would dominate
  it — mermaid, the shiki languages, elk, cytoscape, katex, xterm — are all
  reached **dynamically**. The static graph is 5860 KB of source, and the
  gate checks that none of them drifts back into it
  (`scripts/perf/entry-graph.mjs`, which walks both the desktop and the phone
  entry). An entry that does not bundle is skipped with a note rather than
  failing the gate: a broken page fails the build anyway, and a gate that
  refused to run would hide the other entries' numbers too. The Markdown stack
  (micromark and the rest) is about 275 KB of that source — perhaps a fifth of
  the bundle — and the start-up's own script time is 122 ms of a 700 ms first
  paint, so reaching it lazily would buy a few tens of milliseconds. The paint
  is Chromium's, not the bundle's.
- The private-data-folder check used to cost **331 ms** of serial Windows
  tooling on the main thread, in front of the window. It now runs while
  Electron boots (`scripts/perf/acl-cost.mjs`).
- The six per-process extension files (168 KB) are written before Pi starts, and
  that costs **14 ms** — cheap enough to leave alone
  (`scripts/perf/extension-writes.mjs`). The CLI itself is found through a
  cache with a ten-second lifetime, so a second conversation in a row does not
  search for it again.
- The main process's **synchronous file reads** are bounded too, which is why
  the rule above stops at child processes: the MCP config, the marketplace
  cache and the pi.dev catalog cache each refuse a file over a size cap, the
  catalog is read once per run, and the IM channel's event-id file is read
  once, on the first inbound event, with 256 ids kept per channel.

### The storage page's measurement

The page walks what the app keeps on disk and waits for the whole report
before it paints. On a real profile that walk was dominated by one folder: the
Pi CLI copies are an npm tree of **16 111 files in 1 450 directories**, and
every file costs an `lstat` — about a millisecond each on this machine
(antivirus, a roaming folder), so walking them one at a time kept the page on
*Measuring…* for **17.2–19.8 s** (`src/main/storage-usage.ts`).

Two changes, neither of which changes a byte of the report:

- File stats share a bounded pool (**64** in flight: enough waiters to keep
  libuv's four threads fed). The pool is a ceiling on work, not on the count —
  `addFile` rechecks the entry cap after its stat, so the totals stay exactly at
  the cap.
- The areas do not overlap, so they are measured together rather than one after
  another; the short walks finish while the CLI tree is still running.

Measured by bundling `storage-usage.ts` with esbuild and calling it against this
machine's own `%APPDATA%/PI-Desktop` (warm runs; the first cold run took 36–46 s
before the change): **17.2 → 5.1 s**, and the report is identical file for file
and byte for byte (16 111 files, 126 253 818 bytes in the CLI area, truncated at
its depth cap as before). What is left is the threadpool's four stats at a time,
which is the floor without a native size-walk (`readdir` carries no sizes on
Windows).

**The remaining five seconds were paid on every open, so the CLI area is now
measured once per change.** The walk is kept under a signature of the overlay
itself — the root listing, each installed version's name and folder mtime, and
`current.json`'s size and mtime — in memory and in
`<userData>/storage-cli-cache.json`, and the renderer paints its last whole
report from `localStorage` while a fresh reading runs behind it. Re-measured on
the same profile with the same instrument: **cold 4 767 ms; 37 ms** for the next
read from memory; **30 ms** after resetting the memory cache, i.e. the first
open after a restart, which reads the persisted signature. A CLI upgrade,
cleanup or direct write into a version folder moves the signature and pays the
walk once more. The import scan beside it stays as it is: on the same profile it
answers in 135–425 ms, because Claude Code's 1 369 files are mostly `agent-*`
subagent transcripts the scan skips.

### The Extensions page reads the profile once per window

Opening the Extensions page asks for every managed package: Pi's user and
project settings, then each package's own folder (its `package.json` and every
`SKILL.md` it ships), then the local extensions and skills folders Pi
auto-discovers under `~/.pi/agent`, `~/.agents/skills` and the project's `.pi`.
All of it is **synchronous**, and none of it was kept. On a real profile of 43
packages one open was **605 file calls** — 254 `existsSync`, 201 `statSync`, 90
`readdirSync`, 60 `readFileSync` — measured through `node:fs` itself, and on
this machine that is **50–57 ms of blocked main thread** for the window that is
drawing the page, every single time it opens.

`listManagedPackages` now keeps its answer for **fifteen seconds**, keyed by the
profile, by whether the project was trusted at all, and — when it was — by the
project boundary that was read. An untrusted listing reads no project settings,
so the same answer serves every folder; a trusted one is its own answer per
project. A failed action cannot leave the page describing a package that is no
longer there either: every mutating entry point invalidates first. A hand edit
outside the app can be up to fifteen seconds behind — the same window the `@`
menu's walk lives with, and for the same reason.

| an Extensions page open, 40 packages (`scripts/perf/managed-packages.mjs`) | file calls | |
| --- | --- | --- |
| a trusted first open | 1 959 | 138 ms |
| **the second open, inside the window** | **2** | **0.15 ms** |
| an untrusted first open (no project settings read) | 1 952 | 117 ms |
| **an untrusted open from another folder** | **0** | **0.07 ms** |
| an open after an enable/disable, or on another trusted project | 1 959 | rebuilt |

The two calls a repeat trusted open still makes are its **project boundary
proof** — one `realpath` and one `lstat` — taken before the cache is consulted;
everything the listing itself reads is gone. (The trusted listing costs more
than the 605 calls measured before the project's paths were resolved one by one
through `realpath`/`lstat`, which is the containment work that landed beside
this cache; keeping the answer removes both.)

The gate holds the counts: the first open reads, a second inside the window reads
none of the profile and answers the same rows, an action or another trusted
project makes it read again, and an untrusted listing from a second folder reads
nothing. `tests/marketplace.test.ts` holds the same contract, plus the copy — a
caller that edits the rows it was given cannot change what the next open answers.

### A finished answer with text still queued for reveal

Pi Desktop paces incoming text while the provider is streaming. The old cursor
kept that pace after the answer was final, so a large final chunk could make
the reader wait through thousands of animation frames. A final block with
more than 2,400 characters queued now catches up on the next reveal frame.
Short tails keep their pace. `tests/streaming-reveal.test.ts` covers both sides
of the threshold.

The Windows Electron probe `output/audit/check-reveal-backlog.mjs` sends a
real prompt through Pi to a local provider fixture. The provider streams a
short introduction, then delivers the rest of a 93,575-character reply in
one delta. The probe times the complete transcript at a browser frame and
checks each of the 152 rendered paragraphs and the scroll position.

| Timing starts when | Before (`6ad1882a`) | After, median of three fresh launches | Speedup |
| --- | --- | --- | --- |
| the renderer has the last text delta | 41,178 ms | 150 ms (129–177 ms) | 275× |
| the assistant marks the text final | 41,160 ms | 119 ms (103–141 ms) | 346× |

### The Computer Use tool's per-call cost

The previous `computer` tool wrote a script, started PowerShell and compiled
the interop class for every action. A conversation now reuses one process with
a compiled C# loop that reads one JSON request and writes one reply. The
extension prewarms it for active Computer Use sessions and stops it on session
shutdown, when it observes that the tool has been disabled, or after five
idle minutes. A dead helper is replaced on the next call.

The table at the top compares medians from the previous extension at
`6ad1882a` with this version on one Windows desktop. The old and new samples
were 5 and 50 for window enumeration and cursor movement, and 3 and 7 for
screenshots. The cursor probe used its current physical position in both
versions. Ratios use the unrounded readings and vary with process startup,
desktop contents and system load. The first call took about 923 ms without
prewarming.

The repeatable gate (`node scripts/perf/computer-use.mjs`) measures the same
window-list action in three fresh helper processes and then 30 times through
the tool with a warm helper. It also takes five screenshots on interactive
desktops. The capture scales directly into a bitmap with `StretchBlt` and
sends JPEG at quality 95. This replaces the full-size bitmap, separate
bicubic downscale and PNG encoder used by the previous tool.

Window enumeration sends a numeric request ID and serializes its fixed reply
with an invariant culture and the framework's title encoder. The helper calls
`EnumWindows` on every request and reuses one pinned UTF-16 buffer across
the callbacks for that request. Its waiting thread wakes at a higher scheduling
priority for short queries and uses its original priority for screenshots and
input actions.

Three consecutive runs of the 25-check gate passed on the Windows host with
16 logical processors. Eight CPU-bound workers ran during the Computer Use
check in each round. The gate used its existing three fresh processes and
30 warm calls per round.

| Round | Fresh median | Warm median | Speedup |
| --- | --- | --- | --- |
| 1 | 1 151.43 ms | 0.33 ms | 3 481.8x |
| 2 | 998.17 ms | 0.29 ms | 3 396.3x |
| 3 | 1 207.40 ms | 0.34 ms | 3 578.0x |

The earlier loaded gate measured 1.83 ms warm and 798.1x. Ratios use unrounded
medians, and the gate's shared-machine budgets are unchanged.

### A streamed answer, parsed twice

The desktop renders a streamed answer by parsing the **finished blocks once**
and the **live tail** again. A client that renders the whole text through
react-markdown on every frame instead pays for the answer so far, again and
again — quadratic in the answer's length. The same answer, fed frame by frame:

| answer | frames | whole answer re-parsed | the split shape | ratio |
| --- | --- | --- | --- | --- |
| 1 477 chars | 7 | 32 ms | 10 ms | 3.2x |
| 2 847 chars | 12 | 47 ms | 14 ms | 3.5x |
| 5 587 chars | 24 | 103 ms | 22 ms | **4.75x** |

The ratio *grows* with the answer's length, because only the plain shape is
quadratic. That is the whole reason the desktop has `streaming-markdown.ts`,
and it is what the gate holds: the split has to stay at least 2.5x cheaper
than a whole-answer re-parse, so a lost checkpoint (a tail that grows with
the answer) turns the gate red instead of making the reader watch the answer
stutter.

**A tight list is not one growing tail.** Items with no blank line between
them used to stay in the tail, because cutting a list looked like two lists
and a numbered one restarted at 1. A new top-level item is proof the previous
one has ended, and the finished items can leave the tail. A loose list (a blank
line between items) is still one block. A 1 200-item tight list, 95 KB, fed
across 60 frames, cost **2 769 ms** when every frame re-parsed the list so far
and **156 ms** when finished items stayed parsed — **18×** over the whole
stream, **38×** on the last frame — and the tail stayed one item (161
characters). Consecutive chunks of the same list share a margin so the seam is
not a paragraph gap. `tests/streaming-markdown.test.ts` holds the tail bound
and the loose-list rule.

**Only a bullet list is cut.** An ordered list's numbers are not its markers':
CommonMark ignores a later item's number and renders it from where the list
started, so a chunk beginning at the next item cannot know what number to
print. Models write `1.` for every item often enough that the first cut made a
list restart at 1 mid-answer, so the whole ordered list stays in the tail. A
nested item is not cut either: its indentation means nothing in a chunk of its
own, so it would render one level out. Both refusals are pinned in
`tests/streaming-markdown.test.ts`; the cost is that those two shapes keep
re-parsing their growing tail, which is what every list paid before.

**A long quotation is the same shape.** Quoted paragraphs separated by a
blank line used to stay one tail until a line that was not a quote arrived,
so the quotation so far was re-parsed on every frame. A finished next quoted
line proves the paragraph before it has ended; the `>` keeps the bar, and
the next chunk is still a quote. A partial `>` stays in the tail. 200 quoted
paragraphs, 43 KB, across 40 frames: **700 ms** re-parsing the quote so far,
**75 ms** with finished paragraphs left parsed — **9×** over the stream and
**20×** on the last frame. The tail was one paragraph (217 characters).
Adjacent quotes share a margin so the bar does not open a gap. The same test
file holds the tail and that a finished quote is not left behind.

**A table has no blank line to split on, so it was the whole tail.** Every
frame re-parsed every finished row through react-markdown. Once the separator
row has ended, the tail is drawn as a table directly: finished rows stay
mounted and only the cell being typed is new. An 80-row table streamed a few
characters at a time cost **1 071 ms** that way and **25 ms** on the direct
table — **43×** over the stream, **45×** on the last chunk. Drawing it still
split every finished row on each character. A 4 000-row table (79 KB) cost
**1.04 ms** to parse again and **0.031 ms** to extend the cell being typed —
**34×** — and the finished rows stay the same array.
`tests/streaming-markdown.test.ts` holds that, and that a new row is appended
instead of rebuilding the ones above it.

**A table is only drawn directly when that is the table Markdown would draw.**
The fast path draws cells as text, so a tail stays on the Markdown path when a
cell holds something Markdown would interpret — emphasis, a link, a code span,
raw HTML, an entity, an escaped pipe — and when GFM would not call it a table:
the separator row must have the header's width, and a line that opens another
block (`#`, `-`, `>`, a fence) ends the table instead of becoming a cell. A
row is padded or trimmed to the header's width, exactly as GFM does, so a cell
still being typed does not change the column count. Cells are drawn with the
`align` attribute the parsed path emits rather than an inline style, because
`.md th, .md td { text-align: left }` overrides the attribute — an inline
style would have shown right-aligned columns while streaming and left-aligned
ones after the block settled. The shape tests are in
`tests/streaming-markdown.test.ts`.

**Indented code is literal too.** A block written with four spaces has no
fence, and a blank line inside it does not end it, so the ordinary split left
the whole block in the tail. It is now drawn as a `<pre>` once the tail is
long enough to be worth leaving Markdown — the same idea as an open fence.
800 lines, about 20 KB, across 40 frames: **169 ms** through react-markdown
and **4 ms** as text, **44×** over the stream and **69×** on the last frame.
A long block only keeps its last page on screen while it is still being
written. Stripping all 40 000 lines again took **5.0 ms**; extending the
line being typed, and leaving the page as it was, took **0.009 ms** —
about **530×**. A short tail, or a line that is not indented, stays on the
Markdown path. The same test file holds the stripped indent, the page, and
that refusal.

**The last block of a settled reply is still in the tail, and it is parsed.**
The split leaves the block that has no boundary after it in the tail whether
the answer is streaming or finished, so the table and indented fast paths are
gated on the block still growing. A settled reply goes back through
react-markdown — which is what drew it before this work — so a table's inline
markup is parsed, and a long indented block is drawn whole instead of keeping
only its last page. The cost is one parse of that last block when the answer
settles.

**An open fence is not scanned again while it only grows.** The closer is a
line of its own, so a chunk that does not contain one cannot close the block.
An 80 000-line log, about 1.4 MB, took **2.3 ms** to re-scan and **0.58 ms**
to extend — about **4×**. The block still draws its text; what dropped is the
scan. A real closing line still ends the fast path.
`tests/streaming-markdown.test.ts` holds the extended code and that close.

**The phone takes the same tails, while the answer is growing.** Its reply
component splits like the desktop, but the live tail still went through
react-markdown, so an open fence, a table or an indented block was parsed again
on every update. `streamingTailFastPath` names those three shapes, and the
phone draws them directly while the answer streams — a streaming log shows its
last page, because that is the part still being written; a diagram fence stays
on Markdown. A settled message is drawn through Markdown like any other, for
the same reason the desktop gates those two paths: on the phone every message
goes through this component, so a fast path applied to a finished answer would
be its final rendering. The same test names each shape and refuses a mermaid
fence. The log it draws is the last page only: splitting a 20 000-line log into
a string per line took **0.49 ms** a chunk, and walking back to the 120th
newline took **0.007 ms** — about **69×** — so a long stream does not allocate
the lines it will not show. `tests/conversation-helpers.test.ts` holds that
tail.

**A streamed tail's cache is only valid for the string it was built from.**
The four shapes keep the parse they made — the fence's opener, the table's
finished rows, the indented block's stripped page — and each is reused only
when the new tail is literally the old one plus an append: the head, a middle
sample and the tail are compared, and an equal-length tail has to be the same
string. A heuristic that accepted "same first bytes and same last bytes" served
one table's rows for another table of the same length, and a closed fence for
an open one; the middle sample is what a caller replacing text in place would
have to keep unchanged by coincidence.

**The phone client parses the tail, not the whole answer.** The phone
renders a growing answer through its own markdown component, which memoizes on
the text — so the memo missed on every frame and the whole answer was parsed
again, quadratic in its length. Measured with the phone's **own** component:

| answer | frames | the whole answer parsed again | the split | ratio |
| --- | --- | --- | --- | --- |
| 1 477 chars | 7 | 33 ms | 10 ms | 3.2x |
| 2 847 chars | 12 | 56 ms | 11 ms | 5.2x |
| 5 587 chars | 24 | **112 ms** | **17 ms** | **6.8x** |

The component now splits the text with the shared parser and renders the
finished blocks once and the live tail again — the phone keeps its own
renderer, because a phone reply is different work. react-markdown renders no
wrapper of its own, so the blocks stay direct children of `.m-md` and the
answer looks exactly as it did; `scripts/lint.mjs` refuses a phone markdown
module that does not split, so the cost cannot come back.

### Reading a conversation off disk

The phone's snapshot reads the session file through the same reader the
desktop hydrates with, and a file under the reader's window (24 MB) is read
whole the first time. The reading is cached, and it is now **extended** rather
than repeated: the records Pi appends carry their own parents, so the reader
can tell that they continue the same branch and add them to the projection it
already holds. A file over the window still loses the cache altogether — the
window moves as the file grows, so its head falls out of it.

| conversation | turns | messages | read | cached read | read after a turn |
| --- | --- | --- | --- | --- | --- |
| 1 MB | 2 065 | 4 130 | **40 ms** | 2 ms | 16 ms |
| 8 MB | 16 355 | 32 710 | **141 ms** | 0 ms | **19 ms** |
| 24 MB | 48 806 | 97 223 | **284 ms** | 262 ms | 334 ms (over the reader's window) |

**The read after a turn extends the projection.** Pi appends a turn at a time,
so the file is nearly always the same conversation with a few records at the
end — and those records carry their own parents, so the chain says whether
they continue the branch the projection was taken from or fork away from it. A
continuation adds its messages (19 ms for an 8 MB conversation, against 141 ms
for the whole file); a fork, a record the projection cannot read, or a record
whose rules reach the whole conversation (a classification, a task-mode
status, a side-chat reference) ends the fast path and the file is read again.
A file over the reader's window cannot be extended either: the window moves as
the file grows, so the head of the conversation falls out of it.

The reader yields to the event loop every 256 records, so the cost is spread
rather than one long stall, and it lands on the main process — the one the
desktop's own window is waiting on. The gate holds the 8 MB reading under
400 ms.

### The bridge copy is not the stream

A reopened conversation is sent to the renderer whole, and on the developer's
library that copy was **23.8 MB for one conversation** — 98–99 % of it tool
output, most of which is a `computer` screenshot stored twice (once as an image
block the transcript never draws, once as `details.image` the row shows) and a
subagent's child transcripts in `details.results[].messages`. The transcript
only shows a tool's output when the reader opens that row, so the bridge now
carries a **preview**: the first 16 KB of a tool result's text, no duplicated
image block, no screenshot over 16 KB, and no child transcript. Opening the row
asks the main process for the rest (`sessions:toolOutput`), which reads the
recorded result back through the verified gate and patches the same node — text,
details and screenshot. Opening a subagent task asks for the same row's details,
so its transcript appears where the reader is looking. Fetches are queued one at
a time per conversation, because opening several previewed rows must not read
the same 56 MB file several times at once.

| real library, one conversation | source | bridge copy before | after |
| --- | --- | --- | --- |
| the largest | 56 MB | 23.8 MB | **0.2 MB** (112x) |
| a subagent-heavy one | 29.6 MB | 23.3 MB | **1.2 MB** (19.6x) |
| another | 26.6 MB | 21.7 MB | **0.4 MB** (54x) |
| another | 18.4 MB | 18.3 MB | **0.45 MB** (41x) |

The same library in the running app: `window.pi.sessions.hydrate` for the
largest conversation is **113 ms** cold and warm, carrying 168 messages with 16
previews. Almost all of that is the main process reading the newest 24 MB window
(85–119 ms measured standalone, `scripts/perf/session-read.mjs` shape) — the
bridge copy itself stopped being the cost of opening a conversation. What is
left is the reading window, which is a history decision (a smaller window hides
more of the conversation) rather than a transfer one.

**Nothing here touches the live stream.** Events are the conversation's truth,
and a running turn still delivers every byte Pi reports; only the copy a
*reopened* conversation is hydrated with is shortened, and the session file
still holds all of it. The fetch is bounded (8 MB of text, 8 MB of details), and
a result over that bound keeps its mark so the panel can say it is showing the
first part.

Instrument: `scripts/perf/hydrate-payload.mjs` builds a 20-turn conversation
with one screenshot, one subagent child transcript and 20 long results: 9.1 MB
of messages ship as 295 KB (31.6x), every long result is marked, and the fetched
text, screenshot and child transcript are exactly the recorded ones
(37 / 40 / 55 ms). The gate holds the counts.

### The rows that open together read the conversation once

The previews make reopening cheap, but a reader who had rows expanded before —
`lib/view-state.ts` remembers them — opens several at once, and each row used to
ask for its own full read of the same file. The batch is one scan for all of
them: `sessions:toolOutputs` takes the conversation and a list of tool-call ids,
the main process scans the file once, stops when every id is found, and answers a
map. The store collects the rows that open inside a 40 ms window, starts them all
with a loading mark, and patches each row when the map arrives.

| real library, one conversation | source | previewed rows | one read per row | one batch | |
| --- | --- | --- | --- | --- | --- |
| the largest | 56 MB | 16 | 1 536 ms | **191 ms** | 8.1x |
| another | 32 MB | 30 | 974 ms | **117 ms** | 8.3x |
| another | 30 MB | 24 | 624 ms | **113 ms** | 5.5x |

Instrument: `scripts/perf/tool-output-batch.mjs` builds a 5.7 MB conversation
with 12 long results and measures both doors: 12 requests (15 physical passes)
and 165 ms against **1 request, 2 passes and 26 ms** (6.4x), every text the
recorded one, and an id the file does not hold simply absent from the map. The
gate holds two counts, because they answer different questions:
`getToolOutputStats().calls` is the **door** (one request per row that opens on
its own, one for a batch — a request per row is the regression this guards),
while `.scans` is the **physical passes** over the file: a read scans the
tail window first and falls back to the head for ids it did not find, so a
batch on a large conversation may pass twice, and so may a single row.

### The sidebar's content search

The sidebar can only filter the conversations it has loaded, so a content
search walks the session folder and reads the conversations it has not kept
yet. A scan that finds nothing reads every conversation whole, and the
searchable text of those conversations is **kept**: the next query of the same
library is answered from that text, without reading a file.

| 8 MB library, 40 conversations | many small messages | few large messages |
| --- | --- | --- |
| the first search (the files are not in the file cache yet) | 287 ms | 174 ms |
| the same search again | 93 ms | 31 ms |
| a search with no hits | 87 ms | 49 ms |
| **a later query, answered from the kept text** | **12 ms** | **11 ms** |
| **files that later query read** | **0** | **0** |

So a query of a library that has been read once costs **12 ms** instead of
190 ms, and the number of files it reads does not move with the machine's
load — which is why the gate holds that count and not a time.

**The speed costs memory.** The kept text is the conversations' searchable text,
once as written and once lower-cased, so the cache is about **2.4× the size** of
the conversations it holds: 38 MB of heap for the 16 MB of conversations the
instrument reads. The cache is bounded at 64 MB of its own estimate — about
27 MB of conversation text — and the conversations that do not fit are read
again, which is the floor the search cannot go below.

The first scan still costs about **30 ms per megabyte** of conversation
library, and a query that finds nothing pays all of it: the reader waits for the
answer "no conversation says that". The scan yields between chunks, so the app
stays responsive — the result is simply late. The gate holds an 8 MB search
under 800 ms.

**What the cache gives up is the conversation the walk needs last.** A plain
LRU evicts the oldest entry, which is the next conversation the walk has not
reached yet: the search then misses every file in turn and reads the whole
library again, one conversation at a time. The walk's order is known, so the
entry that makes room is the one the walk will need last — the number of files
a later query read went from 40 to 0.

**A query that matches early still reads the file.** The scan stops after two
hits in one conversation, so a conversation that matched is never read whole
and never kept: a query that hits keeps costing what it costs today (93 ms
over the same library). Filling it anyway would mean reading the whole
library for every query that matches — the search stops at 30 hits on
purpose — and an entry that keeps only the part it read would have to be
resumed from the byte it stopped at, which is the index's own job. That is
the lead this leaves open, not a cost the change added. What the query spends
is mostly the per-file check rather than the parse: opening a conversation's
file costs **2.75 ms** (two path resolutions, three stats and the open), and a
query that hits opens about fifteen of them. A cache that could only skip the
parse would save about half of the 93 ms, which is not worth the resume.

**The cost is per message, not per byte.** The same 8 MB built as 32 000 small
messages costs 229 ms to search, and as 800 large ones 131 ms — so the price is
mostly in the *number* of messages (~7 µs each), not their size. But the
obvious suspect is not the price: the scan awaits once per message, and an
isolated benchmark of that loop puts the await at **0.44 µs per entry** (32 000
entries: 14.2 ms awaited, 5.5 ms synchronous). Removing the await would saveabout 6 % of a search. Whoever optimises this path should look at what the
other ~6.5 µs per message are, not at the await.

**Re-measured 2026-12-29, and the question is answered: there is no single
hotspot left.** The rounds since (the parallel candidate scan, the anchored
prefix guard, the kept-text cache) brought the same fixture to a **median
66 ms** for 32 000 messages — about **2.0–2.2 µs a message** — on fresh file
paths with a cold cache, over ten rounds (instrument:
`output/audit/search-cold-prof.mjs`, which pre-generates its libraries and
profiles the pure scan phase). A CPU profile of that phase shows the scan
callback itself is the whole CPU cost, **balanced across** `JSON.parse`, the
prefix guards and the string work (trim, `includes`, `toLowerCase`) with the
garbage collector beside them — no one name holds more than a few per cent of
the remainder, so a bounded fix has nothing bounded to take. The scan's wall
time beyond its CPU (66 ms median against ~33 ms of CPU) is the disk's own
read of 8 MB, already parallelised six ways. This lead is closed as *no
further win available at this shape*; the sidecar threshold below is what
keeps the cold scan off the reader's repeated queries.

**A conversation worth a sidecar keeps its extracted text.** The per-file
sidecar used to start at 8 MB, so every conversation between 256 KB and 8 MB was
parsed from JSONL again on every launch — on a real 156-conversation library
that band alone is 243 MB, and it was most of a 1.5 s query. The threshold is
now **256 KB**: a conversation over it is searched through its sidecar (built
once, then read on every later query and every later launch), and one under it
is cheaper to parse than to keep.

| 40 conversations of 1 MB source, 32 KB sidecars | measured when the sidecar landed | now |
| --- | --- | --- |
| the first query (builds the sidecars) | 617 ms | **178–205 ms** |
| a launch's query (sidecars only) | 110 ms | **40–50 ms** |
| conversations scanned from JSONL by that launch | **0** | **0** |
| its hits, against the direct scan | **identical** | **identical** |

Lowering the threshold further was measured and is not worth it: at 64 KB the
same library had 126 sidecars instead of 48 and a launch's query went *up*
(about 900 ms against 700 ms) on a real library, because one sidecar is five or
six file operations and parsing a 100 KB conversation is cheaper than loading a
sidecar for it. The folder is also bounded (512 sidecars, 512 MB), so a library
with more indexable conversations than the folder can hold is scanned directly
instead of rebuilding the same sidecars on every query.

The walk that feeds the search stopped re-proving paths too: every candidate
came from a folder the search resolved and checked below the root, so a regular
file inside it is opened through the same fast gate the listing uses.

Instrument: `scripts/perf/search-index-launch.mjs`. The gate holds the count —
a launch scans no conversation its sidecars already hold — and requires the hits
to be the direct scan's.

### The candidates are scanned in parallel, and what a query loads is kept

A query is a walk of every conversation, and each one needs its kept text or its
sidecar read before the reader's needle is matched against it. Those reads were
awaited one after another, so a library of a hundred conversations paid a hundred
sequential reads. They are separate files, so the scan now runs in a pool of six
and the hits are still reported in the walk's order (newest first) — the ceiling
trims whatever the pool scanned past it, and the byte budget is charged as the
reads land.

What the first query loads is now kept for the rest of the launch. The snapshot
cache held eight entries, so a library of a hundred conversations threw the first
query's work away one keystroke later and re-read nearly every sidecar on the next
one; it now holds what the folder can (512 entries, under the same 64 MB byte
budget, and a snapshot is the conversation's indexed tail window, not the whole
file). Better: a conversation the walk finds **already loaded** is answered
without opening the session file at all — the walk has just read that file's
identity and modification time, which is exactly what the snapshot was checked
against, so the open would only re-prove the same path and the same file.

| | before | after |
| --- | --- | --- |
| a launch's query over a 40-conversation sidecar library | 110 ms | **47 ms** |
| building + querying that library from cold | 617 ms | **196 ms** |
| the query after it (40 snapshots kept) | 40 sidecars re-read | **0 sidecars, 12 ms** |
| the real library's first query (156 conversations, 251 MB) | 274 ms | **156 ms** |
| the same library's later queries (0 sidecars opened) | 263 ms | **77–256 ms** |
| an 8 MB library's first query (many small / few large) | 287 / 174 ms | **204 / 46 ms** |

The real library's later queries are still tens to a couple of hundred
milliseconds because the conversations under the sidecar threshold (< 256 KB) are
parsed directly — that is the cheaper path by measurement, not an oversight — and
because the first query of a fresh sidecar folder builds them (812 ms for the
251 MB library in the same run). What the cache and the pool remove is the part
that repeats: opening the sidecars, and opening the conversations they cover.

The gate's `search-index` check no longer holds a kept-text-vs-scan ratio: on an
8 MB library both paths are now single-digit milliseconds (the kept text answers
in 7–9 ms and reads no file), and a ratio between two numbers that small moves
with the runner's load. What it holds is the count — a later query reads no file
— and an absolute ceiling. `search-index-launch` holds the two counts: a launch
scans no conversation its sidecars already hold, and the query after it opens no
sidecar at all.

### A launch warms the newest sidecars

The first content search after a launch builds the sidecar of every conversation
it reaches, and on the developer's library that was **812 ms of reading** before
the first row appeared — for conversations the launch had just listed. The global
listing now hands its result to a warm three seconds later: the newest
conversations' sidecars are built in the background, bounded to the newest twelve
and 24 MB of source, yielding between conversations, and once per launch. A search
typed before the warm finishes still builds what it needs; a search typed after it
finds those snapshots in memory.

| 8-conversation library, empty sidecar folder | |
| --- | --- |
| the warm | **8 sidecars in 85 ms**, in the background |
| the first search after it | **5 ms, 0 conversations read** |
| the same search without the warm | 200 ms of building (44 ms once built) |

On the real library (156 conversations, 251 MB, an empty sidecar folder) the warm
costs **232 ms** for 12 sidecars and the first query goes from **992 ms to
700 ms** — not to nothing, because the query keeps walking past the warmed
**The rest of the library follows in background pages.** The launch's warm covers
the newest conversations because a search visits those first, but a larger library
still starts its first query building a sidecar for every older conversation: on
the real 156-conversation library that first search was **700 ms** of source
reading. Once the launch's page is in, `warmRemainingSessionSearchIndexes` walks
the rest — three conversations, a 120 ms wait, three more — bounded to 240
conversations per launch, cancelled when the sidecar folder is reconfigured, and
waiting on timers that do not hold the process open. The first search after those
pages reads **no conversation at all**:

| 40-conversation library | |
| --- | --- |
| the pages (32 more sidecars after the launch's 8) | 2.1 s in the background |
| the first search after them | **69 ms, 0 conversations read** |
| the same search with only the launch's page warmed | 302 ms of building |

The gate holds the counts: every conversation has its sidecar after the pages, and
the first query that follows reads none.

**A conversation under the sidecar threshold is warmed as text.** The threshold
exists because a sidecar costs five or six file operations and a 100 KB
conversation is cheaper to read than to keep that way — but the *first* query
after a launch still reads those conversations, and on the real library they are
the larger half of the 700 ms: 108 conversations under 256 KB, 21 MB. They do not
need a sidecar to be remembered: their extracted text fits in the search's own
kept-text cache, which already answers a repeated query. The launch's warm now
keeps that text (in memory, byte-capped, no file written) for the conversations it
walks, and the background pages cover the rest — the same page and the same pace
that build the sidecars.

| 108 conversations under the threshold, ~192 KB each (21 MB) | before | now |
| --- | --- | --- |
| the warm | — | **108 texts kept** in ~1 s (the background pages) |
| the first search after it | **494 ms** | **147 ms** |
| conversations it parsed | **108** | **0** |
| sidecars written for them | — | **0** |
| the hits | the direct scan's | the direct scan's |

The pages that carry this used to be "three conversations, then a 120 ms wait" —
a page sized for a sidecar, where one conversation can be hundreds of
milliseconds of parsing. A small conversation is a couple of milliseconds, so
that page closed after ~6 ms of work and a 108-conversation library stayed cold
for **4.9–10.5 s**: a search typed a few seconds after a launch still parsed the
older half inside the reader's first query. A page now closes when it has spent
**30 ms of work** (or when it has built three sidecars, which is the old rule for
large conversations, unchanged): the same library is warm in **~1.0 s** and the
large one is no slower (2.1–2.3 s against 2.6 s).

The parse is not avoided, it is moved: the same bytes are read by a warm that runs
after the listing, yields between conversations and never makes the reader wait,
instead of inside the query. The number that is *not* improved is the walk itself —
a query still lists and `lstat`s every candidate — so what is left of a warmed
first search is the walk and the match, and the instrument reports both.

Instrument: `scripts/perf/search-index-launch.mjs` measures all of it — the cold
build, the launch query, the query after it, the warm with the first query that
follows, the background pages with theirs, and the conversations under the
threshold warmed as text (their first query reads none, and writes no sidecar).

### Walking the whole library

Two paths walk every conversation on disk: the sidebar's list (at start-up, and
after every turn) and the Usage page's totals (when it is opened). Both are
bounded and both are cached, but the first pass over a library is the whole
library:

| 100 conversations of 200 turns | |
| --- | --- |
| the list, cold (every conversation read) | 211 ms (2.1 ms each) |
| the list, warm (the metadata is cached) | 14 ms |
| the Usage totals, cold (300 conversations) | 414 ms |
| the Usage totals, warm | 35 ms |

The per-file check is the floor: opening a conversation's file costs **2.75
ms** — two path resolutions, three stats and the open — and it is a security
gate (a session path may not escape Pi's store), so it stays for every path the
renderer supplies. A path the walk enumerated itself is a different question —
see below. The read beside it is the parse: about 20 ms per megabyte of
conversation, which is why the appends now extend the metadata instead of
reading the file again.

### A cold listing asks the filesystem only what it does not know

The 2.75 ms above was the price of treating a file the walk had *enumerated* as
if the renderer had handed it over. The walk resolves each session folder itself
(`realpath`, then a check that it is below the session root), and every name
comes from that folder's own `readdir` — so containment is structural from there
on. Re-resolving each file through the untrusted-path gate was paying for an
answer the walk already had, and it cost two `realpath`s, two stats and a
synchronous `canonicalPath` (`lstatSync` + `realpathSync.native`) per
conversation.

A file inside a folder the walk proved now costs one `lstat` (its identity,
mtime and size) and one open. The handle's own identity is compared with the
`lstat`'s, so a file swapped in between the look and the open is still refused;
a *link* is not covered by the folder proof, so it leaves the fast path and
goes through the full gate, which is the behaviour that existed before. The
canonical key is the folder's real path plus the name — no disk work — and the
same string `canonicalSessionFile` would produce for that file.

| 800 conversations of 6 turns | before | now |
| --- | --- | --- |
| a cold listing | 1 692 ms (2.1 ms each) | **348 ms (0.44 ms each)** |
| `realpath` calls per conversation | 2 | **0** |
| blocking path resolutions per conversation | 1 | **0** |
| opens per conversation | 1 | 1 |

At library scale (`scripts/perf/session-list.mjs`, which now reports both): 300
conversations list cold in **120–160 ms** (345 ms before) and 6 000 in **2.3–2.8
s** (13.9 s before) — the second number is a **5–6x** where the parse alone used
to be most of the cost. A warm listing is unchanged at one `lstat` a file.

The instrument holds **counts**, because a count does not move with the runner's
load: a cold listing opens each conversation exactly once, resolves no path, and
blocks on no synchronous resolution; a warm listing opens nothing.

### The index survives the launch

A cold listing still parses every conversation, and that parse is the whole cost
of opening a large library in a new process — every launch paid it again even
though nothing about the conversations had changed. The metadata is keyed by the
file's identity, mtime and size, and every listing re-checks those before it
trusts an entry, so the index is kept on disk (`userData/session-index.json`)
and read back at start-up.

An entry is admitted under exactly the rule the in-memory cache is trusted
under: the listing asks for a key it computed from a file it enumerated, and the
file's `lstat` still matches the stored identity, mtime and size. A conversation
that changed while the app was closed is parsed again; one that was deleted is
never asked for and is dropped from the next write; one that was added was never
in the index. A malformed entry, or an entry for a path the walk does not visit,
buys nothing and costs nothing — it is never read. The file is written beside a
temporary one and renamed over, so a crash mid-write leaves the previous index
in place, and a write costs the next launch its warm start, not this run.

**A launch that answered from the index writes none of it back.** The write was
gated on a revision counter, and admitting the index's own rows into the cache
moved that counter on every start: a library of 6 000 conversations rewrote
**3.8 MB** two seconds into every launch that had changed nothing (one entry is
658 bytes), and 386 KB at 600. The revision still guards a parsed row, a removal,
a rename and an eviction, but a restored row no longer counts as news — so a start
that only read the index writes nothing, and one that parsed a conversation (or
lost a row) writes the new list. `tests/sessions-cache.test.ts` holds both sides:
the flushed file's bytes are identical after a restored listing, and a changed
conversation is written back.

| 6 000 conversations | |
| --- | --- |
| a cold listing (parse every conversation) | 2 662 ms |
| the same launch, after a restart, with the index | **847 ms** |
| conversations parsed by that listing | **0** |
| the index file | 2.9 MB |

That is the **last** factor on top of the ones above: the same library that cost
13.9 s to list before the append path, the byte bounds and the walk's fast path
now costs **0.85 s** on a launch that has an index — about **16x** — and the
remaining 0.85 s is the one `lstat` a conversation the warm listing always paid.

Instrument: `scripts/perf/session-list.mjs` writes the index, clears every cache
and lists again as a new process would. The gate holds the **count** — a launch
parses none of the conversations the index holds — and reports the time beside
the cold listing it replaces.

### A library larger than the caches' bounds

The listing walks every conversation, so every cache on that path is walked in
full — and three of them were bounded by a **count**, with plain LRU eviction:
the metadata cache (2 000 entries), the canonical-path cache (5 000 paths) and
the path-identity cache (2 000). A walk larger than the bound evicts the entries
the same walk is about to need, so the next walk starts cold, evicts the rest as
it goes, and ends cold as well: **above the bound, every listing read the whole
library again**. Measured with a synthetic library of tiny conversations, three
passes each:

| conversations | first listing | second listing | files the second one read |
| --- | --- | --- | --- |
| 1 500 (under the bound) | 3.1 s | **190 ms** | **0** |
| 3 000 | 5.4 s | 2.7 s | 3 000 |
| 6 000 | 13.9 s | **13.9 s** | 6 000 |

The canonical-path cache has the same shape and is worse in kind: a miss is
**synchronous** disk work on the main thread (`lstatSync`, then
`realpathSync.native`), so a second pass over 6 000 paths cost **8.2 s** of
blocking main-process time — against 15 ms for 4 000 paths, under the bound.

The sidebar lists the library after **every settled turn**, and a paired phone
polls `/api/activity` every 4–12 s, which lists every registered workspace. A
6 000-conversation library therefore paid 13.9 s of parsing plus 8.2 s of
synchronous path resolution per turn — and no instrument could see it, because
they all measure 300 conversations.

**The bounds are byte budgets now**: 32 MB of metadata, 16 MB of canonical
paths, 8 MB of path identities. One conversation's metadata costs about 970
bytes with everything that keeps it (20 000 conversations raised the heap by
19.4 MB), so 32 MB holds roughly 33 000. A library larger than the budget still
lists cold — that is the bound's job, and it is stated in bytes now instead of
hidden in a count.

| conversations | second listing, before | second listing, now | files read again |
| --- | --- | --- | --- |
| 3 000 | 2.7 s | **0.53 s** | 0 |
| 6 000 | 13.9 s | **0.69 s** | 0 |
| 6 000 paths (canonical) | 8.2 s | **21 ms** | — |

What is left is the per-file floor of a warm listing — one `lstat` a file, about
0.12 ms each on this machine — so a 6 000-conversation library still costs
0.7 s to list. That is the same cost the 1 500-conversation library always paid,
and it is linear in the library, not in what changed.

Instrument: `scripts/perf/session-list.mjs` also lists a 6 000-conversation
library twice and holds **counts**: the second listing reads no file and resolves
no path. Both are counts, so they do not move with the runner's load.

### The real library, measured

Every number above was measured on a synthetic library, because an instrument
has to be reproducible. The developer's own store is the other check: **156
conversations, 251 MB**, seven of them between 18 and 56 MB. The listing against
that store:

| | |
| --- | --- |
| a cold listing (every conversation parsed) | 608 ms |
| a launch with the saved index | **43 ms** |
| the same listing again in the process | 32 ms |
| conversations parsed by the indexed listing | 0 |

So the index is worth **14x** on the listing a real library actually pays for,
and the launch's conversation cost is now under a frame's worth of work.

The same store shows where the remaining waits are, and they are not on the
listing anymore:

| path (156 conversations, 251 MB) | measured |
| --- | --- |
| the Usage page's totals, cold (and again after the in-memory cache was full) | **1.9 s / 2.7 s** — **now 72–93 ms** with the index, below |
| a content search that misses (reads every conversation) | **1.8 s** — now **0.35–0.5 s** on a launch whose sidecars exist, below |
| a content search that hits | 0.56 s → 0.15–0.34 s |
| a repeated search of the same library | 1.0 s |
| opening the largest conversation (56 MB, newest 24 MB window) | 85 ms, 168 messages, history truncated |
| opening it again from the cache | 79 ms |

The two that were seconds are the same shape the listing had: work that is
redone because it was not kept.

- **The Usage totals read the whole library on every open.** The usage cache is
  in memory and bounded by 32 MB of source bytes, so a 251 MB library keeps
  almost none of it. The per-file reading (tokens, models, periods) is keyed by
  identity, mtime and size like the metadata, so it is kept across launches the
  same way the conversation index is — see below.
- **The content search keeps a sidecar per conversation over 256 KB.** The
  remaining cost of a launch's query is the 108 conversations under that size
  (21 MB): they are cheaper to parse than to keep, so they are still read. The
  sidecar folder is bounded, so this is the floor the design chose, not a
  missing step.

### The Usage page keeps its reading

The page reads every conversation to total its tokens, and the reading of one
conversation is small even when the file is large: one record per **billed
message**, not per byte. The developer's whole 251 MB library is 4 808 records —
about a megabyte in the stored form. It is keyed by identity, mtime and size
like the conversation index, so `userData/usage-index.json` holds it and a
launch validates each entry with one `lstat` a conversation.

The walk that builds it also stopped re-proving paths: it resolves each session
folder once and checks it below the root, so a regular file inside it is opened
through the same fast gate the listing uses (a link still goes through the full
one). On the real library:

| 156 conversations, 251 MB | before | now |
| --- | --- | --- |
| the Usage page on a launch that has the index | 1.9 s (cold) / 2.7 s (cache full) | **72–93 ms** |
| conversations opened by that page | 156 | **0** |
| the index file | — | 1.1 MB |
| the totals it reports | — | **identical to the cold read** |

That is about **20x** on the page a reader waits for. The reading is admitted
under exactly the rule the in-memory cache is trusted under, so a conversation
that changed while the app was closed is read again, one that was deleted is
never asked for and is pruned from the next write, and a malformed or foreign
entry buys nothing.

Instrument: `scripts/perf/usage-index.mjs` builds a 200-conversation library,
reads it once, writes the index, clears every cache and reads it again as a new
process would. The gate holds the **counts** — a launch opens no conversation
the index holds, resolves no path it already proved — and requires the indexed
totals to equal the cold ones exactly.


### The conversation list after every turn

When a turn settles, the renderer refreshes the conversation list, and that list
is **global** — every conversation of every project. So every turn used to walk
the whole library: one stat per file, and the file that changed read again.

| 300 conversations, one of them 8 MB | |
| --- | --- |
| the first listing (cold: every file read) | 345 ms |
| the next listing (the files are unchanged) | 18 ms |
| **the listing after the active conversation grew** | **20 ms** (111 ms before the append path) |

The file that changed used to be read whole: its metadata wants the message
count and the branch shape, and the caches are keyed by the file's identity,
mtime and size — so Pi's append invalidated the entry and the next read started
again at the first byte (141 ms for an 8 MB conversation,
`scripts/perf/session-read.mjs`).

**The appended records extend the metadata now.** They carry their own
parents, so the chain says whether they continue the branch the count was
taken from or fork away from it: a continuation adds its messages to the
count, and a fork ends the fast path and the file is read whole again. The
listing after a turn therefore costs what a warm listing costs, and reads no
file.

**The one enumeration a refresh pays is the contract, not a cost to shave.** A
refresh that says which file changed still enumerates the project folders (a
`readdir` each): that is what finds a conversation *another* Pi process created or
deleted, and `tests/sessions-cache.test.ts` holds it twice ("notices conversations
added and removed"). Skipping the enumeration for eight seconds was measured as the
biggest remaining win on this path — 6 000 conversations pay 93–134 ms per refresh
and most of it is the enumeration — and it was **refused**: both tests failed,
because a new conversation file would stay invisible until the window expired. The
instrument now prints the enumeration beside the refresh (`1 folder enumeration`) so
the cost is named where it is paid, and the gate holds the count.

**The answer is a delta now.** The other half of that refresh was the payload: every
row again, ≈1.8 MB at 6 000 conversations, for one conversation that grew. A caller
that holds the list asks for `{ changed, delta: true }` and the main process answers
with the rows it read again and the files that left (`SessionListDelta`) — the walk
already knows both, so the delta costs nothing extra to build. The renderer merges it
(`lib/session-delta.ts`): changed rows replace their own by file, removed files are
dropped, a new conversation is inserted where its `updatedAt` puts it, and every
untouched row keeps its object, so the sidebar repaints the rows that changed. The
merge refuses a delta whose `total` disagrees with the list it was applied to and the
store then asks for the whole list — a delta is never trusted over a count.
`tests/session-delta.test.ts` pins the merge (replace, insert, remove, order, count
mismatch) and `tests/sessions-cache.test.ts` pins the main-process half: a grown
conversation is the changed row and a deleted file is the removed one.

The **conversation** reader grew one too, for the same reason: its
projection needs the branch's records, not the metadata's count, and the
appended records carry their own parents — so the chain says whether they
continue the branch or fork away from it. The phone's snapshot, the mirror's
merged view and the name a desktop notification carries all stopped
re-reading the file.

### The list is a refresh, not a walk

A warm listing still paid one `lstat` a conversation — 0.69 s on a library of
6 000 — after **every** settled turn. The answer only changes for the
conversations that changed, and the renderer knows which one: `agent_settled`
names the file it just settled. `sessions:list` takes that hint, and the main
process keeps the listing it last built: the named conversation is read (through
the append path, so not even parsed), the directory names are checked for new
and removed files, and every other row is returned as it was.

The hint is an optimization, never the truth. A caller that does not name a file
— the launch, a rename, a delete, a project switch, the phone's listing — gets
the full walk, and the kept listing is dropped after **60 s** so a conversation
another Pi process appended to cannot stay stale for long.

| library | warm walk | refresh for one changed file | conversations read |
| --- | --- | --- | --- |
| 300 conversations | 19–41 ms | **12 ms** | **1** |
| 6 000 conversations | 662 ms | **134 ms** | **1** |

**The append point travels with the index.** A launch admits its listing from
`session-index.json`, and the entry carries not just the metadata but the branch
end it was taken from. Without it the first turn after a launch could not be
extended — the records Pi appended could not be proved to continue a branch
nobody remembered — and an 8 MB conversation was parsed again (141 ms). The
instrument caught it as `incrementalScans: 1`; it is 0 now.

Instrument: `scripts/perf/session-list.mjs` — the gate holds the counts: a
refresh for one changed file reads **one** conversation, reuses the rest, and
parses nothing, while a caller with no hint still checks all of them. The
listing after a turn reads **no file** again, which is also a count.

What is left is the memory extraction's **frequency**: it asks a model to
read the conversation after every settled turn. Its prompt is bounded — the
transcript is clipped to 26 000 characters (the opening request and the newest
turns), about 6 500 tokens — so that cost is linear in the turns, not
quadratic, and the read it needs is cheap now.

### A listing keys its rows from the folder it enumerated

The refresh walks the project folders (the contract above) and answers its rows
from the kept listing — but every row still needed its canonical key, and that
went through `canonicalKnownPath`, which resolves, parses and normalises a whole
path per file. The key of a file directly inside a folder is the folder's
canonical form plus the name, so the folder's is computed **once** and each file
is one join and a case fold (`canonicalChildPath`). On the same machine, 6 000
keys cost **54.2 ms** through the full formatter against **2.3 ms** as children.

The folder's own identity needed a `realpath` per project too. It does not: the
name came from the session root's own `readdir`, and a dirent that says
`isDirectory()` is a real directory — a link is not one — so the folder is below
the root by construction. A link (or a name that is not a directory) keeps the
full check, resolved and compared against the root, exactly as before.

| 6 000 conversations / 10 folders, alternating A/B in one process | before | after |
| --- | --- | --- |
| the refresh for one changed file, median of 8 | 128.5 ms | **57.8 ms** |
| path formats, per file | **6 000** | **10** (one a folder) |
| folder `realpath`s | **10** | **0** |
| rows | 6 000 | **the same 6 000** |

**2.2x** on the main-process stall after every settled turn in a large library,
and the same shape makes a cold listing's keys proportional to folders instead of
conversations. The project page and `resolveSession` still pay one folder check
each, because they never read the root's own listing.

Instrument: `scripts/perf/session-list.mjs`. The gate holds the **counts**: no
per-file path formats (a handful of folder paths) and no folder `realpath` at 300
or 6 000 conversations, with the same 1 conversation read and the same rows. The
counts do not move with the runner's load. `tests/sessions-cache.test.ts` holds
the child key against `canonicalKnownPath` on filesystem roots, nested folders
and names whose case differs, a cold and a warm listing's format count, and that
a session folder that is a link out of the root is still refused.

### The phone's listings are the same refresh

The phone's read routes are project-scoped listings: the project page, every
`resolveSession` (`/api/session`, every POST, every reconnect), and `/api/home`
and `/api/activity`, which list every registered project. None of them can name
the file that changed, so each one used to be a **full walk** — one `lstat` a
conversation — after every settled turn and every reconnect.

`listSessions` now takes `options.reuse`: a caller that cannot name the file
still answers from the kept listing, under the same 60 s bound. The folder
enumeration stays (that is how a conversation another Pi process created or
deleted is found), and a *new* conversation is read while the known ones are
reused. The flag is opt-in on purpose: a launch, a rename, a delete and a
project switch keep their walk, because those must see an append at once.

| 120 conversations in one project | walk (no flag) | reuse |
| --- | --- | --- |
| conversations read | **120** | **0** |
| rows reused | 0 | **120** |
| repeated listing | 35.2 ms | **9.5 ms** |

A conversation another process added is listed after the enumeration (the only
read the listing pays: **1**), and a deleted one leaves no row. The counts are
the gate (`session-list`); they do not move with the machine's load.

**The per-project floor is what the home screen paid twenty-four times.** A
project listing resolves its folder and enumerates it — the sessions root's own
`stat`, `realpath` and `readdir`, `findWorkspaceSessionDir`, and the folder's
`realpath` — and that fixed cost dominates a project with a few dozen
conversations. `/api/home` and `/api/activity` called it once per registered
project, one after another, so a 24-project home screen paid it 24 times:
**508–545 ms** for 24 projects of 60 conversations on the gate's fixture.

`listSessionsForProjects` answers every one of them in one call: the root is
resolved and enumerated once, each project's folder is resolved and read with
the worker pool the global listing gives its project folders, and rows are
answered from the kept listing under the same 60 s bound. The snapshot is not
written — this call saw only the projects it was asked for, and a merge would
treat every other project's rows as gone; a caller that has to refresh the
snapshot runs the global listing.

| 24 projects × 60 conversations | one listing a project | one listing |
| --- | --- | --- |
| wall | 508–545 ms | **151–183 ms** |
| listings run (a count) | **24** | **1** |
| rows | 1 440 | **1 440, the same ones** |

The gate holds the count and that the rows are identical to the per-project
answers; the time is evidence, measured moments apart on the same machine. The
project page and `resolveSession` still list one project at a time — they need
one project, so sharing the call would buy them nothing.

### The flat column mounts a page

The listing of 6 000 conversations is no longer the slow part. Painting them
was. Workspace grouping already stops at five conversations per project; the
single list mounted every row, and each row subscribes to the store, so a
streaming frame paid for the whole library. `windowSessions` mounts the first
40 — a screenful — and keeps the conversation on screen and any row that is
waiting, the same way a project list keeps the active chat above "Show more".
A filter used to drop that page and mount every match, so one letter in the
sidebar field painted the library again. The matches are the list now: the
same 40 (and five per project) stay mounted, and "Show more" reaches a hit
past the first page. Archived groups in that column use the same page.

The count is the gate (`tests/sidebar-view.test.ts`): 6 000 conversations
mount 40, and the one that must stay is the 41st, not a second copy of a row
already on the page. Rendering the row markup alone measured **86 ms for
6 000 rows against 0.9 ms for 40** (about 90×, and the rows themselves are
150× fewer). The real row is heavier than that markup, because of the store
subscription, so the ratio the reader feels is the count.

A long source file was the same shape. The viewer mounted a span per line,
and a file past the highlighter's limit was turned into that many spans of
HTML as well. Markup for 8 000 lines took **111 ms**; 200 lines took **2.4 ms**
(about **46×**). The viewer now mounts the first 400, grows to a line the
reader jumped to, and leaves highlighting until the page covers the file.
Search still mounts the rest, because a hit has to be on screen.
`tests/code-window.test.ts` holds the page.

### An open command log counts its new lines only

`splitLog` counted every line of the output in order to know how many the
page was hiding. A command that is still printing does that on every chunk,
and the chunk is a few lines on the end of a log that is already huge.
100 000 lines (about 1.1 MB) took **4.7 ms** to page that way and **0.01 ms**
when the count was already known — about **485×** — and the visible page was
the same 200 lines. The running command keeps the count on the node
(`outputLines`), adding only the newlines in the chunk that just arrived.
Opening a finished command still counts once, when its body is actually
shown. `tests/conversation-helpers.test.ts` holds the append rule to
`countLines`, and the hinted page to the full scan.

### A folder outside every repository asks git nothing

The app opens projects that are not checkouts all the time — a folder of
documents, a scratch directory, a project before its `git init` — and every git
read in one started a process to be told the same thing. A process start is
**150–200 ms on this machine**, and a project refresh asks several: the status
read is two on the counts path, the branch menu is four (`rev-parse
--show-toplevel`, `branch --show-current`, `for-each-ref`, `worktree list`), the
change graph is three.

All of it answered a question the disk already had. The walk that finds a
worktree (`findGitWorktreeRoot`) rules a folder out from a few `stat` calls, so a
read in a folder it has ruled out is answered here instead of by a process. The
answer is git's own failure text and exit code (`fatal: not a git repository (or
any of the parent directories): .git`, 128), so every reader's existing handling
— `isNotGitRepositoryError`, *This folder is not a git repository.*, an empty
log, `isRepo: false` with no operational error — sees exactly what it saw when a
process said it. `GIT_DIR` and `GIT_WORK_TREE` are the one way a checkout can
live away from its worktree and the walk cannot see those, so an environment that
sets either keeps the spawning door.

Six reads, one folder outside every repository (`scripts/perf/git-nonrepo.mjs`):

| | before | now |
| --- | --- | --- |
| processes started, all six reads | **14** | **0** |
| status with the ± counts | 199 ms (2) | **3 ms** |
| status alone | 164 ms (1) | **2 ms** |
| the ± counts alone | 673 ms (3) | **4 ms** |
| the branch menu | 247 ms (4) | **3 ms** |
| the log | 155 ms (1) | **2 ms** |
| the change graph | 214 ms (3) | **2 ms** |

That is about **100×** for the folder and 60–170× for the single reads. The fast
path is not a cache and does not remember the answer: the same instrument runs
`git init` in that folder and reads it again — **2 processes, `isRepo: true`** —
so a project that becomes a repository is read as one on the next read, and the
gate holds both directions: **0** processes for the six reads, a repository that
still starts git, and a folder that becomes one that is read again.

What the folder used to cost was not the disk, it was the spawn: a process start
is 150–200 ms here (`git --version` alone measured 134–199 ms), and a process
whose only possible answer is "no" is pure loss.

### The branch menu asks the disk what the disk knows

`readBranches` started five processes for one click — `rev-parse
--show-toplevel`, `branch --show-current`, `for-each-ref refs/heads`, `worktree
list --porcelain`, and one `status` for the worktree the menu reports a dirty
count for. Two of them were questions the filesystem already answered:

- **The worktree root** is what `findGitWorktreeRoot` walks for (a `.git`
  directory for an ordinary checkout, a `.git` file for a linked worktree or a
  submodule). `resolveGitWorktreeRoot` still spawns as its fallback, so a checkout
  reached through `GIT_DIR` — which no walk can see — keeps its answer, and a
  folder that is not a repository still reports `isRepo: false`.
- **The current branch** is `.git/HEAD`: `ref: refs/heads/<name>` for a branch
  (born or unborn) and a commit id for a detached HEAD, which the menu reports
  with no branch. `branchFromHeadFiles` reads it; a HEAD that says neither — an
  exotic layout — falls back to `git branch --show-current` rather than guessing.
  It is the same shape `readCommitRefs` already used for HEAD's commit ("the files
  answer it when they can; only a layout they cannot read pays for the process").

The branch menu of a one-branch, one-worktree repository therefore started **3**
processes instead of 5 (measured with `scripts/perf/git-nonrepo.mjs`), and the
two it no longer starts are 150–200 ms each on this machine.

**Two more are gone, and the list is kept.** `worktree list --porcelain` is on
disk too when the repository has no linked worktree: `.git/worktrees` is empty,
so the only worktree is the folder the walk found and its branch is HEAD's —
exactly the row the porcelain read prints, for one `readdir`. And the branch list
itself is now kept under a signature of everything it depends on: HEAD,
`packed-refs`, the `refs/heads` folder (a branch created or deleted moves it),
each branch's own ref file (a commit rewrites the tip), the config (upstreams)
and the worktrees folder. Validating that is a `stat` a branch; the process it
saves is 150–200 ms.

**The third was the dirty count, and no surface drew it.** A re-open still ran
one `git status` per worktree so the row could carry `worktrees[].dirty` — a
field `GitWorktree` declared and no component read: the menu's changed-file badge
is `git.files`, the status reading the app already holds (a branch row's
"uncommitted" mark, the `+/-` badge, all of it). So the menu spent a process per
worktree, on every open, on a number nobody saw. The read and the field are gone,
and with them the question the file above used to argue about — a count that is
working-tree truth cannot be kept, so a menu that no longer computes one cannot
serve a stale one.

The deeper reason is a product rule this file should have had in front of it: the
menu **does not list the repository's other worktrees at all** (a branch checked
out elsewhere is reached through the branch list, which switches to that folder —
`AGENTS.md`, *The branch menu keeps a visible worktree switch row*). So there was
not merely no reader for a per-worktree count: there is no row for one to sit in.

That leaves the app with **no per-click git process at all**: every surface a
reader opens — the branch menu, the log, a commit, a diff, the change graph — is
answered from disk or from a kept reading, and a repository nobody has read yet
pays one process the first time.

| one branch menu, one branch, one worktree | before | now |
| --- | --- | --- |
| the first open | 5, then 3 processes | **1** (`for-each-ref`) |
| a re-open | 3 processes | **0** (the list is kept) |
| a file edited between two opens | 3 processes (the count is re-read) | **0** — no ref moved, and the menu reads no working-tree truth |
| the branch list and the worktrees | git's own | **identical** to `for-each-ref`'s and `worktree list`'s |
| a branch created between two opens | the list moves | 1 process (the signature moved), then 0 |
| a linked worktree | the porcelain list, plus a dirty count each | 2 (the list and the porcelain read), 0 per folder |

Instrument: `scripts/perf/branch-menu.mjs` — it holds the counts, the list
against git's own reads, the kept re-open, the edit that costs nothing, the row
that carries no changed-file count, the invalidation by a new branch, and the
linked worktree putting the porcelain read back.

### A pull request the app cannot read is not asked again

The sidebar marks a conversation whose branch has a pull request, and a settled
turn that wrote to the tree re-asks — the project's own pull request, the
conversation folder's, and every page the conversation created. Each question is
a `gh pr view`, and `gh` is a network client whose common failure is not a
missing installation but an installed CLI that is not signed in: **1 903 ms** to
say so on this machine (measured directly), which the turn trace showed as
`git:sessionPullRequests` at **2 070 ms** — the worst handler of a turn, against
534 ms for the next one.

Two things changed, both in the main process:

- **The branch comes from the checkout's own `.git/HEAD`.** `git branch
  --show-current` is 150–200 ms of process start per folder, and the answer is
  one line of a file the app already knows how to find (a linked worktree's
  `.git` is a file pointing at its own HEAD). Three folders now read their
  branch in the time of three file reads, with no process at all.
- **A probe that said it cannot answer is remembered.** "No CLI", "not signed
  in", "not a GitHub repository" and a timeout are held for five minutes (the
  checkout's own states, thirty seconds for a timeout) instead of being
  relearned on every turn; a *successful* reading is never kept, so the forced
  read after a turn still learns a new pull request. A hold is filed per runner,
  so a test's fake `gh` and the app's real one cannot silence each other.

| one turn's pull-request reads | before | now |
| --- | --- | --- |
| a signed-out `gh`, every turn | 1.9–2.1 s | **0 ms** after the first probe of five minutes |
| the branch of three folders | 3 `git` spawns (≈450 ms) | **0 processes** |

Instrument: `scripts/perf/pull-request.mjs` — it counts the `gh` calls of each
case (a signed-out probe is asked once and then answers nothing for another
folder; a success is asked again; one folder's failure does not silence another)
and reads three folders' branches with no runner handed in.

### A settled turn asks about a pull request only when it changed one

The settle's touched-tree hook kept one more `gh` cost: a turn whose tools wrote
to the tree forced **three** probes — the project's branch, the conversation's
folder, and every page the conversation had opened — because the turn "wrote to
the tree". A pull request does not change when a file on disk changes. It changes
on `gh pr …` or on a `git push`, which moves the commits the request is built
from (and the ± lines its card counts), and the run's own finished tools say
whether it ran one: `commandTouchesPullRequest` in
`lib/created-pull-requests.ts` reads the command word pair exactly the way the
create detector already did, and the store keeps that per conversation
(`pullRequestNews`) so the settle forces the reads only for those runs.

| one settled turn, on a machine where `gh` is signed in | before | now |
| --- | --- | --- |
| an edit turn (files written, nothing pushed) | 3 `gh` processes + 3 requests | **0** |
| a turn that ran `git push` | 3, if it also edited a file — **0 if it only pushed** | 3 (`gh` + branch, folder, page) |
| a turn that ran `gh pr merge` | 0 unless it also edited a file | 3 |
| a failed `gh pr`/push | 3 (the tree was touched) | 0 |

The middle rows are a bug the same change fixes: a turn that only pushed or
merged touched no file, so the settle asked nothing and the chip and the row kept
the reading from before the change. A pull request changed somewhere else is
still noticed — the watcher's window focus and the chip's freshness window ask
without a settle.

**The launch asked twice, and now asks once.** Two callers force a probe at
launch — the watcher's mount effect and the window's own `focus` handler — and
both run before anything has answered. The store turned the second into a
*follow-up* probe, a rule written for the caller that already holds a reading the
probe in flight may predate (a settle, a focus after a merge made elsewhere), so
a launch started two `gh pr view` processes for one question: **1.8 s each** on a
machine signed out of the CLI, measured by `scripts/perf/launch-ipc.mjs` before
its fixture was isolated. A forced caller that holds **no reading for the branch**
is now given the probe in flight — neither side can be looking at an older
reading, and the first answer is the answer. The follow-up stays for the case it
was written for.

Instrument: `tests/pull-request-news.test.ts` drives the real store (a tool end,
then `agent_settled`) and counts the probes the settle starts: 0 for an edit-only
turn — with a created page seeded, so the page read is held to the same rule —
0 for a failed command, and 3 for a push and for a merge. The predicate's command
cases (a chain, an assignment, prose, a comment) are held by
`tests/pull-request.test.ts`, which also holds the launch case (two forced
callers with no reading yet are **one** probe, and one that already holds a
reading still gets its follow-up).

### The old side of a diff comes from a warm child

Every changed file the Review page draws reads its old side from HEAD —
`git show HEAD:<path>`, one process a file, **147–177 ms measured** on this
machine for a file of 39–209 KB. The read itself is nothing; the process is all
of it. `git cat-file --batch` asks the same question over a pipe and answers in
**4–12 ms**, so the app keeps one child per worktree (`src/main/git-objects.ts`):
the first read pays its start-up (169–202 ms measured, about what the `git show`
it replaces costs) and every read after it is the read.

| one review session: five `readFileDiff` calls | before | now |
| --- | --- | --- |
| `git` processes for the old sides | **5** (one `git show` a view) | **0** — one child, started by the first view |
| the first file view | 147–177 ms | 169–202 ms (the child's start-up) |
| every file view after it | 147–177 ms | **4–12 ms** |
| the same old side, byte for byte | — | identical to `git show`'s |

The child is killed after an idle minute and started again for the next read, so
it never outlives the work; a reply that cannot be framed ends it, because a
helper that guesses is worse than a process per read. It refuses what it cannot
express (a path with a newline) and anything over the buffer a spawned read
carries, so those callers keep their process and the answer stays what it was.

**A file inside a commit went from four processes to none.** `commitSides` used to
ask for the commit's name-status, its parent (`rev-parse --verify <hash>^`),
the parent's side of the file and the commit's side — three of them object reads.
The parent commit is in the commit object itself (its first `parent` line, the
same commit `rev-parse` names) and both sides come from the child, so a file in
the history costs one name-status read — and none at all once the dialog has read
the commit, whose kept file list carries every old path (above):

| one file in a commit | before | now |
| --- | --- | --- |
| processes started | **4** | **1**, or **0** when the commit is kept |
| both sides, 4 000/4 010 lines | reads in sequence | identical bytes |

**A missing object still keeps the process.** The batch protocol answers `missing`
both for a path git cannot resolve and for an object that is there but unreadable
— a corrupt or removed blob — and only a process tells them apart (`does not
exist in 'HEAD'` against `bad object`). A corrupt file must read as an error, not
as an all-added diff, so the rare answer takes the spawned `git show` and the
hits are what the child carries. `tests/git-status.test.ts` holds that case with
a blob deleted from the object store.

Instrument: `scripts/perf/git-objects.mjs` — it holds the counts (one child for a
review, no `git` process for a revision read, a commit file's one process), the
bytes (equal to `git show`'s for text, binary and large sides, both sides of a
commit), and a stopped child being replaced. `tests/git-objects.test.ts` holds
the protocol: a missing object, a spec with a newline, several specs in order,
concurrent callers sharing one child, and a folder that is not a repository.

**The child is warm before the first click.** The panel that draws diffs asks for
its ± line counts before it draws them, and that read is the reader saying "I am
about to look at files" — so `readLineCounts` starts the child (`warmGitObjects`,
fire-and-forget) and the first file view is a warm read instead of paying the
start-up:

| a review opened from the Changes/Review page | before | now |
| --- | --- | --- |
| the first file view | 169–202 ms (the child's start-up) | **10 ms**, no process, no new child |
| every view after it | 4–12 ms | 4–12 ms |

Nothing waits for the warm-up, and a child started this way is idle-stopped after
a minute exactly as one started by a read is: a reader who never opens a file
pays one background process for that minute and nothing else. The instrument
starts with the child stopped, reads the counts, waits for the warm-up and then
measures the view — `scripts/perf/commit-open.mjs`.

### A commit is read over one warm child

Opening a commit ran three `git show` processes, then two (the patch rode with
the ± counts — `--numstat -p` prints both), and now **none**: one warm
`git diff-tree --stdin` child per repository (`src/main/git-diff-tree.ts`)
answers the whole reading. `--pretty=format:` puts the metadata in front of the
reply, `--numstat -p` puts the NUL-framed rows and the unified patch behind it,
and one reply is **6–8 ms** warm (`output/audit/probe-diff-tree-protocol.mjs`:
first reply 122 ms, warm 15 ms, and the patch is byte-identical to
`git show -p`'s).

| opening a commit | before (3 processes) | before this round (2) | now |
| --- | --- | --- | --- |
| processes | 3 | 2 | **0** — one warm child |
| the first commit of a session | 336–857 ms | 207–249 ms | **187–215 ms** (the child's start-up) |
| every commit after it | 336–857 ms | 207–249 ms | **6–8 ms** |
| a re-open of the same commit | 0 (kept) | 0 (kept) | 0 (kept) |
| a file inside the commit, and its patch | 4, then 1, then 1 | 1 then 1 | **0 and 0** |

The status letters come from the patch's own `diff --git` headers, one block per
row in the same order; the rename's two paths come from the NUL-framed rows, so
only the letter has to be added. A file in the commit reads the *kept* detail's
file list for its old path instead of asking for a name-status — the dialog
always reads the detail first — and its two sides come from the object child.

`--stdin` has no length prefix, so a reply is framed by the caller: the request is
written twice, the start of the second reply ends the first, and the duplicate is
dropped by the next request (a request ignores everything before its own first
marker). The marker begins with a NUL, which patch text cannot contain — binary
content is base85 in a patch — so a patch can never look like a frame. Every
answer is checked before it is believed: a reply that does not parse, a child that
stops, a ten-second timeout, or a file list that disagrees with the patch's blocks
all answer `null`, and the caller keeps its two processes. `PI_DESKTOP_GIT_CHILDREN=off`
turns both warm children off for a machine where one misbehaves, and
`tests/git-diff-tree.test.ts` drives the spawned road through that switch.

**The history dialog warms the child before the reader picks a commit.** The
object child has its warm moment in the counts read; the diff-tree child now has
one in the history list read: `readLog` starts it (`warmGitDiffTree`) while the
reader scans the list, so the first commit view is a warm reply instead of the
child's start-up. The warm-up starts the child without sending anything — the
reply and fallback counters stay what the reads themselves made them — and a
child started this way idles away after the same minute a child started by a
read does, with the next request taking over the pipe exactly as it takes over
its timer.

| a history dialog, then its first commit | before | now |
| --- | --- | --- |
| the first commit view | 187–215 ms (the child's start-up) | **14 ms**, no process, no new child |
| a dialog whose commits are never opened | — | one background child for a minute, then none |

Held by `scripts/perf/commit-open.mjs` (the list read starts exactly one child;
the first commit after it starts nothing) and `tests/git-diff-tree.test.ts` (the
warm-up sends no request, a second warm-up starts nothing, the warmed child
answers the commit read, and a folder that is not a repository warms nothing
and answers no commit).

Instrument: `scripts/perf/commit-open.mjs` — one child for two commits, no `git`
process for a commit, a file inside it or its patch, the patch and every row
compared against git's own separate reads over an edit, a rename, a binary edit,
a new file, an empty commit and a root commit.

### The change graph's read

「变更图谱」 reads the newest fifty commits across every ref, and the lanes need
a parent never to be listed before its child. `git log --topo-order` promises
exactly that, and it is also **the one read that cannot stop early**: git sorts
every commit reachable from the refs before it prints the first line, so the
dialog's first paint grew with the repository's whole history. Measured on a
synthetic repository whose commits span five years — one main line with a side
branch merged back every 500 commits, built with `git fast-import` and then
`repack -adq` and `pack-refs --all`:

| repository | `log -n50 HEAD` | all refs, default order | all refs, `--topo-order` | `--topo-order --since=<90 days>` |
| --- | --- | --- | --- | --- |
| 10 000 commits | 56 ms | 80 ms | 69 ms | 109 ms |
| 50 000 commits | 18 ms | 16 ms | **311 ms** | 289 ms |
| 200 000 commits | 7 ms | 7 ms | **836 ms** | 823 ms |

Each figure is the median of seven rounds with a `git --version` process start
subtracted — 150–200 ms on this machine, and the reason the gate holds a ratio
against the refused shape rather than a time. The topological read costs about
**4.2 µs per commit in the repository**, whatever the window asks for; the
default order stops at the limit and stays flat.

The read therefore asks for the default order and orders the window itself
(`orderParentsAfterChildren` in `src/main/git.ts`): a commit is listed once
every child it has *inside the window* is listed, and among the commits that
are ready the newest goes first, so a plain history stays newest-first. The
window is at most the read's limit of 100 commits, so the walk is a few thousand
steps. The shape that needs it is real, not hypothetical: a parent another ref
still points at, with a newer clock than its child (a rebase, an amend, a skewed
machine), is printed above its child by the default order — `tests/git-log.test.ts`
builds that repository and asserts the graph lists the child first.

The read's `git` commands — the log and `for-each-ref` — also start **together**
now, instead of the log first and the labels after it: on Windows a `git` process
costs more to start than the work it does here, so the read's own git time adds up
to more than its wall clock. HEAD's commit is no longer a third command: `.git/HEAD`
and its ref file (or `packed-refs`) say which commit that is, and only a layout the
files cannot express falls back to `rev-parse`.

**A reading is kept while the refs are unchanged.** The commit dialog reads the
log, the history dialog reads the change graph, and both used to start git every
time they opened. A reading is now kept under a signature of the files it depends
on — `.git/HEAD`, the branch's ref file, `packed-refs`, the ref directories, and
every ref the graph labels — so a commit, a checkout, a fetch, a tag or a
`git gc` moves it, and staging a file does not. Re-opening a dialog then starts
**no process at all**: **2 ms** for the log and **15–19 ms** for the graph on the
developer's repository (a signature is a handful of `lstat`s; the 50 000-commit
synthetic repository, with a hundred refs, reads in 36 ms), against 185–211 ms and
248–320 ms cold. A worktree or submodule (whose `.git` is a file pointing at the
common repository) is left uncached rather than resolved here.

Surface: `tests/git-history-cache.test.ts` holds the counts — a second read starts
no process, a commit or a branch change starts one, and a staged file does not
invalidate anything.

**A commit is read once, because a hash names one tree forever.** The history
dialog reads a commit when the reader picks it: metadata and the file list, the ±
counts and the patch — two or three `git` processes for one click — and a file
inside it costs two revisions. Opening the same commit again, or a file in it,
started those processes again. They are now kept for the process, bounded to 48
commits and 24 MB, and **no invalidation is needed**: an amend or a rebase writes
new hashes, so a reading of a commit can never go stale.

| opening a commit | reading |
| --- | --- |
| the first time | 3 processes, 336 ms |
| again | **0 processes, 0 ms** |
| a file inside it, the first time | 4 processes, 857 ms |
| again | **0 processes, 0 ms** |

Instrument: `scripts/perf/commit-read.mjs` (a fixture repository; the counts are
the gate — the first read starts what it needs, the second starts nothing, and both
answer the same rows). `tests/git-history-cache.test.ts` pins it.

**A file's worktree diff is kept while HEAD, the index and the file are unchanged.**
The Inspector and the Review page both ask for the diff of a changed file, and a
tab switch remounts the page that asked: the reading costs `git status -- <file>`
and `git show HEAD:<path>` — two processes, 150–200 ms each on this machine — for a
file nobody changed. The reading is now kept in the main process under a signature
of the three things it depends on (HEAD's commit, the index and the file's
mtime/size — three `lstat`s), and only a reading that succeeded is kept.

| one changed file's diff | reading |
| --- | --- |
| the first time | 2 processes, 358 ms |
| a panel that opens again | **0 processes, 2 ms** |
| a file git does not track yet | 1 process, 185 ms → **0, 2 ms** |
| after an edit / after `git add` | 2 processes (the signature moved) |
| after a commit | 2 processes (HEAD moved) |

The same pass fixed a latent bug: an absolute path was handed to git as
`HEAD:C:/…` and the old side came back empty, so a caller outside the status list
saw a diff of one side. The path is now converted to the repository-relative form
git expects.

Instrument: `scripts/perf/file-diff.mjs` (a fixture repository: counts on the first
read, the second, an edit and a stage). `tests/git-diff-cache.test.ts` pins it.

Instrument: `scripts/perf/change-graph.mjs` — the real `readChangeGraph` against
the shape it refuses (the same window with `--topo-order`, then the labels, one
after the other), in alternating rounds. It holds **counts** where counts are
possible: no `git` the read starts passes a whole-history order flag, and every
`git` it starts overlaps the others. The ratio measures both wins at once, so it
is evidence with a low floor (1.5x) rather than the guard: putting `--topo-order`
back still reads **2.2x**, because one batch of git commands is worth that much
on its own — which is exactly why the counts are what the gate holds. Measured at
50 000 commits: **2.2–3.1x** (803–1352 ms against 257–604 ms), with a 3–6 s
fixture build.


### The `@` menu's walk

The composer asks the main process for the project's files once per keystroke
(debounced): `@comp` was five walks of the workspace — one `opendir` per directory
and one check per entry, 100–300 ms on a project of a few thousand files here. The
walk now lives in `src/main/file-search.ts`, and a walk that reached the end of the
tree is **kept for fifteen seconds**, so the letters typed after it are answered in
memory:

| 2 400 files | reading |
| --- | --- |
| the `@` list itself (the walk) | 154 ms |
| each of the five keystrokes after it | **3–4 ms, no walk** |
| the same five without the kept list | ~110 ms each |
| after `invalidateFileSearchWalk` (a project switch, a rename) | 108 ms, walks again |

The empty query is what fills the list on purpose: a narrowed query stops at its
ceiling, which is the fast case for a project too large to enumerate, and such a
project is never kept (its walk was cut short, so the list would be a part of the
project, not the project). The list is names for a picker, never the truth: a file
created in the last few seconds may be missing until the reading expires.

The text search (`fs:searchText`, the file-content dialog) reads the same tree, and
it now starts from that kept list instead of walking the directories again: it pays
for the files' contents, not for finding them. Every file is still opened through
the verified gate (`openWorkspaceFile`), so the list is only what to look at, never
trust. On 2 400 files the instrument reads the text search's walk as **0 walks and
2 400 files**.

The picture page (`fs:listImages`) is the third reader: it is a filter over the same
files (by extension), so opening it after an `@` walk pays for the pictures' sizes,
not for finding them. `tests/fs-read.test.ts` pins that: a name walk, then the
picture listing with **no walk of its own**; a forgotten list walks again.


Instrument: `scripts/perf/file-search.mjs` (2 400 files: the walk, five keystrokes,
and a forgotten walk). `tests/file-search.test.ts` pins the same counts, the path
matching, the skipped directories and the cancellation record.

### The text search keeps what a file said

The `@` walk above was only half of it. A content query still **opened every
candidate through the workspace gate, read up to 512 KB of it and folded the
whole thing to lower case**, then threw all of that away — so typing one more
character paid for the whole project again. On this checkout (1 479 files) a cold
query measured **561–985 ms**, every file opened and folded; the scan stops at a
64 MB budget, so it was the project's own bytes every time.

`src/main/text-search.ts` keeps the text a file gave, under the file's own
identity — `dev`, `ino`, `size`, `mtimeNs`, the tuple every other cache in the
app keys on — so a query that finds the same file unchanged answers from it:

| 600 files / 3.7 MB (`scripts/perf/text-search.mjs`, one run on a busy machine) | time | files opened |
| --- | --- | --- |
| the first query | 328 ms | **600** (every file) |
| the same query again | **30 ms** | **12** — the files that matched — 588 answered from the kept text |
| the query one character longer | **7 ms** | **0**, and no hits, as it should be |

**What is kept is the fold, not the file.** A search asks every file one
question — *does this say that?* — and the answer is the whole result for every
file that says no, which is almost all of them. So the cache keeps the folded
text alone: a needle missing from it is missing from the file, answered with no
read, no content and no allocation. A file whose kept text *does* contain the
needle is read again through the gate, because the previews the reader sees are
made from the file's own bytes — at most the handful that matched.

That halved what a kept file costs (two bytes a character instead of four), so
the same 64 MB budget holds about twice the files, and the floor below moved
with it. On the app's own `src` tree (608 files, 16.6 MB of folded text):

| `src/` on disk | time | files opened | answered from the kept text |
| --- | --- | --- | --- |
| the first query | 262 ms | 608 | 0 |
| the same query again | **9 ms** | **0** | **608** |
| the query one character longer | **10 ms** | **0** | **608** |

**29x**, and nothing is opened at all.

**A file with nothing in it to search is an answer too.** The first shape of
this cache only kept files whose text it had read, so the 17 pictures and fonts
under `src/` — which decode to no text in search mode — were opened through the
gate, read, decoded, found empty and thrown away on **every** query, and they
were almost the whole of a repeat query's 41 ms. They are kept now as the
negative answer they are (the folded text is empty, so no needle is in it), and
so is a file over the 512 KB read cap, which is skipped without being read and
still reported as an unread file (`truncated`), exactly as before. Those entries
hold no text and so cost the byte budget nothing — the count is bounded at
10 000 entries instead, which is the most one walk reports.

**The project that does not fit is the interesting one, and a plain LRU is wrong
for it.** The same instrument on this checkout (1 479 files, more text than the
cache holds) first read **5 hits of 1 479 files** on the second query — *worse
than nothing* would have been, because every query read everything anyway. The
cause is the shape a cache has to survive here: a query walks the project in a
fixed order, so the entry a plain LRU evicts is the file the walk is about to
reach, and every file misses in turn. The victim is therefore chosen the way
`sessions.ts` chooses it for the conversation search — an entry this walk will
**not** need (its path is not in the walk's order) makes room first, and only
then the one the walk reaches last:

| this checkout on disk (1 479 files) | time | files opened | answered from the kept text |
| --- | --- | --- | --- |
| the first query | 561 ms | 1 479 | 0 |
| the same query again | **205 ms** | **238** | **1 241** |
| the query one character longer | **200 ms** | **238** | **1 241** |

So on a library larger than the cache the win was **2.7x**, and the 238 files
that did not fit were the floor. Keeping the fold halves each entry, and this
checkout's 1 479 files now charge about 38 MB — inside the budget, where the
first shape (content *and* fold) charged 77 MB and had to evict four fifths of
the way through the walk.

**The `stat` is what makes a hit safe.** The saved text is only served when one
`stat` proves the file is the one that was read — same device, same inode, same
size, same mtime — so an edited file re-reads (the gate again, not the cache) and
a file deleted and recreated under the same name is a different identity. The
cache is filled **after** the workspace gate has read the file and its secret-store
check has passed, so a path the gate refuses is never kept and the fast path can
never become a way around it; both properties are pinned in
`tests/text-search.test.ts`.

**It is bounded by what it costs.** A kept fold is charged two bytes a character
and the cache is capped at 64 MB — about 32 MB of source, and the entry this
walk will not need makes room. A project larger than that does not get worse: the
files it cannot keep are read again, which is what every query did before this
existed.

The module is also where the scan *lives* now: `ipc.ts` keeps the query's token,
the workspace root and the ceiling, and calls `searchWorkspaceText` — the same
move that gave the `@` menu `file-search.ts`, and for the same reason (a path the
instruments can drive, without an IPC window standing in front of it). The
bounded reader they share moved to `src/main/file-text.ts`, re-exported by
`ipc.ts` where it used to live.

The gate holds the counts: the first query opens every file, the repeat and the
typed-ahead query open **none**, every file is answered from the kept text, and
the hits are byte-for-byte the first query's.

### A clock is formatted once, not 400 times

`formatClock` prints the clock beside every prompt, and it went through
`Date#toLocaleTimeString`, which builds a fresh `Intl.DateTimeFormat` on every
call. One costs about 0.3 ms on Windows, so a 400-turn conversation paid for it
400 times: `probe-remount-profile.mjs` charged **131 ms of a 960 ms remount** to
`formatClock`, and the remount itself measured **1 045–1 119 ms**
(`probe-remount-cost.mjs`, one long task of ~1 000 ms).

The locale and the options are both fixed, so `format.ts` keeps one
`Intl.DateTimeFormat` per locale and shape and formats with that. The string is
identical: `toLocale*` is specified as exactly this construction and format.

| a 400-turn remount | before | after |
| --- | --- | --- |
| wall, plain remount (two runs after) | 1 061 ms | **699 and 791 ms** |
| its long task | ~1 000 ms | **638–719 ms** |
| `formatClock` in the CPU profile | 131 ms | not sampled |
| one clock, isolated | 141.6 us | **3.3–3.7 us** (38–43x) |

The wall-clock gain is larger than the self time attributed to the function,
because the Intl work it drove was partly charged to `(program)`.

Instrument: `scripts/perf/format-clock.mjs`. The counted pass runs first, on a
module whose cache is still empty, so the gate's **9 formatters** are what a cold
run really builds (one per locale and shape); a second copy of the module carries
the timed pass, because formatting through a counting subclass is not the cost a
real call pays (**3.7 us** against a 12 us budget). It then compares all four
formats — `formatClock`, `formatDateTime`, `formatRelativeTime`,
`formatDayBucket` — with the `toLocale*` calls they replaced, 56 readings across
two languages and today / this week / this month / an older year, so a cheaper
format cannot print something else. Removing the cache turns it red:
**3 950 formatters, 131 us a call**.

**Once the clock had a cache, the rest of the renderer wanted one too.** The
same construction was in the memory list (one per entry — up to 300 rows), the
date picker (two per render), the usage calendar (one per month cell), the
scheduled-task and paired-device rows (`toLocaleString()` each), and every
grouped number in the transcript, the log viewer and the usage panel. They all go
through `lib/intl.ts` now: one `Intl.DateTimeFormat`/`Intl.NumberFormat` per
locale and shape, for the whole process. Measured: **607 formatted values cost
3 formatters and 4.5 ms, against 164.7 ms building one each (36x)**.

The sweep also caught a bug the old code hid: `new Intl.DateTimeFormat(locale, {})`
resolves to *date* fields only, while `Date#toLocaleString()` keeps the clock —
so a scheduled task's row would have lost the time it runs at. The shape is
spelled out, and `tests/renderer-utils.test.ts` compares every cached reading
with the `toLocale*` call it replaced, in the default locale and in both app
languages.

`scripts/lint.mjs` keeps it that way: outside `lib/intl.ts`, a renderer or phone
source may not call `new Intl.DateTimeFormat`/`Intl.NumberFormat` or a
`toLocale*String` method. Adding one turns `npm run lint` red with the file and
line.

### A timing batch is a journal line, not a rewrite

The shared session-timing store holds the union of every origin's measurements,
and on this machine — a few thousand answers — it is **2.8 MB**: one session alone
carries **280 KB** of `modelDurationsMs` (two entries per answer, kept forever),
and 145 sessions hold **42 160** entries. Every answer used to rewrite all of it:
`payload()` stringified every session, `writeFile` wrote 2.8 MB and a rename put
it in place, two hundred milliseconds after each batch.

A batch is a couple of hundred bytes, so it is appended to
`session-timing.json.journal` and the payload is written whole only when the
journal passes **256 KB**, when the file's *header* changes (`timingVersion`,
`fileOriginSeeded` — things a journal line cannot carry) and at quit. A restart
reads the payload and then replays the journal through the same `applyBatch` the
live batch went through, so a journal line cannot mean something different from
what it applied; a torn last line is skipped and every earlier one still applies.

| one answer's timing | before | now |
| --- | ---: | ---: |
| written after each batch | **2.8 MB** (the whole union) | **~150 bytes** (its batch) |
| a 20-answer session | 56 MB written | ~3 KB, plus one 2.8 MB fold at quit |
| a restart | reads 2.8 MB | reads 2.8 MB and replays the journal |

`tests/session-timing-shared.test.ts` holds both sides: a batch writes no payload
and is applied after a restart, quit folds it and drops the journal, and a torn
line is skipped. **The entries still grow with use** — that is the record's shape
(two entries per answer, forever) — so the fold remains a multi-megabyte write;
what this removes is one per answer.

**The union's size was mostly entries nobody reads.** Every launch pulls the whole
union across the bridge, merges it into the renderer's journal, and pushes the
journal's snapshot back — and on this profile that was **59 324 entries, 2.8 MB
each way**, while the renderer keeps at most `MAX_JOURNAL_SAMPLES` (128) a session.
One chat alone carried 5 838 model durations. The store now keeps the **newest 128
per field per session** (object keys keep insertion order, so the first ones go):

| the union, this profile | before | now |
| --- | ---: | ---: |
| entries | **59 324** | 21 007 |
| the file | 2 801 KB | ~1 032 KB |
| every launch's transfer, one way | 2.8 MB | ~1.0 MB |

Nothing a reader can see changes: the renderer's own journal is the full record and
was already capped at the same number, so the entries past it were transferred and
parsed for nobody. A *fresh* origin (a dev launch) now receives a sample rather
than the entire history — which is what the cap means, and what the renderer would
have kept.

## The 2000x question

The objective behind this round of work is a **2000× improvement in the
project's performance**, so it is worth writing down what that number can and
cannot mean here — it decides which leads are worth taking.

A path reaches 2000× when its cost was **fixed overhead that can be removed**,
not when it was bytes that have to be read. Two paths have reached it, and both
were a process start per call replaced by a warm one:

| path | before | now | |
| --- | --- | --- | --- |
| Computer Use, cursor move to the cursor's own position | 1 050.27 ms | **0.15 ms** | 6 880× |
| Computer Use, window enumeration | 1 283.71 ms | **0.61 ms** | 2 107× |
| the same window enumeration, this machine, today | 1 130–1 710 ms one-shot | **1.21–2.62 ms** warm | 654–937× |

A spawn is what it is: 150–200 ms for git, near a second for a PowerShell host,
nothing at all for the disk read that replaces it. So the size of a win is the
number of processes an action started and what each one cost — **one PowerShell
host per call** is the 2000× class, **ten git processes in a folder that is not a
repository** is the 100× class this round took. What is left is bounded by work
that has to happen: a conversation has to be read (8 MB is 141 ms), a diff has to
be aligned, a tree has to be walked (one `lstat` a conversation, 0.12 ms, is 0.7 s
at 6 000 conversations). Those wins are real and 2–170× — a 2000× there would
mean the disk stopped being a disk, and a budget that claimed it would be a lie.

So the objective is read as: **keep taking the fixed overhead out**, because that
is where three and four orders of magnitude live, and hold every win with a count
in the gate rather than with a stopwatch. Four rounds have taken fourteen process
starts out of a project refresh in a folder that is not a repository, put the
object reads of a review and the whole of a commit reading on two warm children,
made the first file view of a review a warm read, and taken the branch menu from
three processes an open to **one on the first open and none on a click** — the
last of them a `git status` per worktree for a count no surface ever drew (all
above). What is left on the same principle is in *Open leads*, with its numbers.

**A third kind of win is a cost that goes to zero, where no ratio applies.** The
update checks a launch used to make every time are now not made at all inside the
12-hour interval (two launches of the built app: three hours after an answer the
trace carries no update handler, thirteen hours after one it does), the branch
menu's worktree count was a `git status` per repository for a number no surface
drew, and every path a settled turn takes reads the learning record **zero**
times. A count of zero is the strongest form this objective has, and it is the
one this file states first wherever it applies — the sections below say what
holds each one.

The per-action ledger this round leaves behind — what one click or one refresh
still starts, and where a removed process would show up:

| one action | processes now | the read keeps |
| --- | --- | --- |
| a changed file's diff, first read | the status read the page makes first, then 4–12 ms for the old side — the counts read has already warmed the child | the same diff, 0 after |
| a file inside a commit | 1 (the name-status read; the sides and the parent come from the child) | the same file, 0 after |
| opening a commit in the history | **0** — one warm `diff-tree` child (6–8 ms once warm) | the same commit, 0 after |
| the branch menu | **0 on a re-open** (1 the first time: `for-each-ref`; the worktree list and the branch are disk reads) | the list, until a ref moves — and nothing working-tree-dependent |
| a settled turn's pull-request reads | **0 unless the run ran `gh pr …` or pushed** (3 for those: the branch, the folder, the created page) | the reading, until a window focus or the freshness window asks |
| a status refresh with the ± counts | 2 | — |
| the change graph, frozen refs | 2, then 0 | the graph |
| a settle that wrote nothing to the tree | 0 | — |

Each of those processes is 150–200 ms on this machine, so the next round's win is
whichever of them the disk can answer.

## Open leads

Measured, written down, and not taken yet — so the next round starts from a
number instead of walking the code again. Nothing here is a promise; each one
was measured once, on an otherwise busy machine where noted.

> Three leads that used to live on this list are closed in *Closed leads* —
> the tool-output scan's per-line matcher, `readLineRangeOf` on the render path,
> and the phone's `/api/session` (which turned out to cost 35 ms, not the 1 ms
> the first fixture suggested, and is now kept). Read that section before
> reopening anything here.

- **A commit's reading has two processes left on the spawned road**: the metadata
  with its name-status, and the counts with the patch. The warm child answers both
  as one reply (above), so what is left there is a *second* child per repository
  (the object child for a file's sides, the `diff-tree` child for a commit) —
  two processes held for up to a minute after a review. A repository nobody reads
  holds none.

  Re-measured after the rounds that touched this path, and both sides are as
  written: `commit-open.mjs` reads a **commit open as 0 processes** (492 ms with
  one child, 8 ms for a second commit, 0 for a re-open, 10 ms for a file view
  whose counts read warmed the review child — 18× the cold start), while
  `commit-read.mjs` walks the road *without* a warm child at **2 processes for a
  commit and 3 for a file inside it**, 206 ms once and 0 after, and
  `git-objects.mjs` puts one child behind three reads (163 ms for the first, 7 ms
  and 1 ms after, 19× per read against a `git show`). So the lead is the *cold*
  path and the two idle children, not the warm one.
- **A 400-turn remount's parse is gone; what is left is React and the DOM.**
  Re-measured on this worktree (`long-session.mjs`, 2026-12-30): the remount is
  **45 ms** to first paint, the first view mounts **190 nodes**, a turn costs
  **61 nodes**, and mounting all 400 turns takes **532 ms / 24 401 nodes** with
  **58 MB** of heap. That is the shape this lead describes — the mount, not the
  parse — and nothing in it has a bounded fix short of not mounting.
  The remount used to be one long task with the markdown pipeline inside it:
  `probe-remount-profile.mjs` (unminified build, so its times are inflated about
  2x) charged **~15 %** to the markdown pipeline (largest single name:
  `micromark-util-combine-extensions` re-combining the extension list on every
  parse, 54 ms), **~13 %** to React and the DOM (`setAttribute` 40 ms,
  `appendChild` 16 ms, `workLoopSync` + `completeWork` 37 ms), **~10 %** to
  `applyScroll` — the frame's own layout, hoisted into the effect by the
  synchronous `scrollHeight` read, not extra work — and **~23 %** to
  `(program)`; the clock was 1 % where it had been 12 %. The parse is cached
  now (one kept hast tree per answer, above), and the same probe reads the
  remount as **128–150 ms of long task** (down from 331–403 ms) and **150–367
  ms** of wall (down from 365–442 ms): the clock and the parse are no longer in
  it, and the DOM factory was never the cost (23 ms for 14 070 elements;
  `content-visibility: visible` still costs +232–315 ms, so the layout skip is
  doing its work). What a bounded fix could still take is the per-turn React
  work itself, and only for the expanded case a reader reached through *Load
  all*: a page-per-frame mount would split the remaining task but lengthen the
  wall time of a mount nobody watches.
- **The memory store's per-turn bookkeeping is done** (it was
  `src/main/memory/store.ts:633`, `:706`, `:818`); what is left on that path is
  the rollout note a turn writes about itself. Measured with the real
  module at its caps, alternated against an empty store
  (`output/audit/hot-path-probe4.mjs`): the rollout folder used to be listed
  with a `stat` per note on every note write — 206 stats to learn that
  rewriting one session's note added no file. It is counted in memory now, so a
  rewrite costs 7:

  | operation, data-dependent part | before | after |
  | --- | --- | --- |
  | `commitExtraction` | 33.7 ms | **7.8 ms** |
  | its rollout prune, per rewrite | 206 stats | **7 stats** |
  | `readLedger(true)`, 2 000 rows | 6.33 ms (289 KB pretty) | 5.46 ms (**205 KB compact**) |

  **A write that cannot add a file does not look at the folder.** Every settled
  turn rewrites its own session's note, and a rewrite cannot add one, so the
  listing (a `readdir`, a `stat` per note and a sort — 206 stats) is only paid by
  a write that creates a note. That is also what keeps the **count** cap correct
  with two instances: an instance that adds a note counts the folder rather than
  its own memory of it, so neither can drift past **200** (`tests/memory.test.ts`
  holds it with two stores interleaved, and the test fails on the counter-only
  shape).

  **A rewrite of a mature folder listed it anyway, and the instrument could not
  see it.** The byte recheck sat at half the budget (4 MB), and a folder of
  *learned* notes passes 4 MB long before it is full — a note is the entries plus
  the model's 20 000-character output, so 200 of them are **4–4.5 MB**. Past that
  mark every settled turn listed the folder and stat'd all 200 notes: **1 listing
  and 201 stats per turn**, measured on a 4.5 MB fixture. It went unnoticed because
  `scripts/perf/memory-store.mjs` wrapped only the **sync** `fs` calls while the
  prune walks through `node:fs/promises`: the gate's "7 stats per rewrite" was
  counting the wrong ones. The wrapper now counts both forms (`asyncStats`), the
  fixture is a mature folder (200 notes of 22 000 characters) instead of 150-byte
  stubs, and `ROLLOUT_BYTES_RECHECK` moved to **512 KB below the cap**: a folder of
  this version's notes never lists, and one that really reaches 7.5 MB still prunes
  on the turn that reaches it. Held by the gate: a rewrite lists the folder **0**
  times with at most 2 async stats.

  The **byte** cap is best-effort across instances, and honestly so: a rewrite
  can grow a note without adding a file, and each instance counts only its own
  writes. A rewrite therefore counts the folder again once its own view passes
  half the budget (`ROLLOUT_BYTES_RECHECK`), which keeps the real total near the
  cap rather than at it; a test that interleaves two stores past 8 MiB passes on
  both the old and the new shape, so it was not kept — the count cap is the hard
  bound, and with a note's model output capped at 20 000 characters the worst
  case is bounded by 200 notes rather than by the byte total.

  **No path a turn takes reads the record any more** — the paragraphs below are
  how that happened in order, and this is the one place the early reasoning
  changed shape. It used to be that a mark *had* to read the record, and the test
  "a memory file read error leaves saved memories and learning records intact"
  pinned that an unreadable record fails the mark rather than letting it proceed
  on a cached copy. Once the mark became a journal line and the generation moved
  to its own file, the read had no reason left: `commitExtraction` needs the
  memory list only, `markProcessed` needs the record only for a failed
  extraction's attempt count, and the test now asserts the newer contract (the
  mark lands, the record stays byte-identical, and a *read* of the unreadable
  record still throws). Do not "restore" that read: it is 5.5 ms a turn for a
  number that lives in `<root>/generation`.

  **A turn writes only what changed.** The common settled turn's extraction
  finds nothing durable, and `mergeUnlocked` used to rewrite `memories.json`
  (72 KB) and its summary for a list that did not change: two writes, two
  renames and two folder creations a turn. A merge with nothing to merge now
  returns before writing, and the folders a store needs are created once per
  process (`ensureDirectory`) rather than before every write — kept honest by a
  retry that recreates a folder removed under the app. The instrument prints the
  counts beside the time:

  | one settled turn, the fixture at its caps | before | after |
  | --- | --- | --- |
  | an empty extraction: files written | **3** | **1** (its note) |
  | an empty extraction: folders created | **7** | **0** |
  | a merge with candidates: files written | 3 | 3 (it changed) |
  | the ledger read's clones of 2 000 records | 2 | **1** |

  The wall time did not move on the gate's machine — the writes it removes are
  cached there: alternating A/B in one process measured **22–26 ms either way**
  — so the gate holds the counts, not a budget. What the counts stand for is
  disk churn and an antivirus's work on a reader's machine, where these are real
  files in the app's data folder.

  **The record the turn rewrites is compact JSON.** It is machine data — 2 000
  revision marks and the memory list — and the pretty printer spent 84 KB of a
  settled turn purely on indentation: **289 KB before, 205 KB now** (measured by
  `scripts/perf/memory-store.mjs`, which reads the file the store wrote), for
  the same 2 000 rows. Every settled turn parses those bytes and writes them
  again, so the saving is paid twice a turn; the readable prose is the session
  notes, which are Markdown and keep their shape. The gate holds the size
  (`ledgerKbWritten <= 230`), because a return to pretty-printing would not show
  up in any count.

  **A settled turn parses the record once.** The commit and the revision mark
  were two transactions: the commit took the store lock and read the 205 KB
  record for its generation check, then the mark took the lock again and parsed
  the same record to write one revision into it. Measured on an otherwise idle
  machine — the lock alone **1.4 ms**, `readLedger(true)` **4.1 ms**, the pair
  **26 ms** against **18–24 ms** for one transaction, and the settled-turn row
  in `scripts/perf/memory-store.mjs` is where that turn is measured now. The
  commit takes the revision (`mark`) and records it **in the lock that already
  parsed the record**, returning `marked: true`; the service skips
  `markProcessed` then, and still calls it when there was no commit (a skipped
  conversation, an extraction error), so those marks are unchanged. The mark is
  written only after the commit succeeded — a refused commit records nothing
  (`tests/memory.test.ts`, "a committing turn records the revision in the same
  transaction") — and the gate holds one ledger read per settled turn, with
  `settledMarked` proving the mark landed.

  **A mark is one journal line, not a rewrite of the record.** The common
  settled turn learned nothing durable: its whole record is the rollout note and
  the revision mark, and the mark rewrote a 205 KB file that the turn had just
  parsed for the generation check. Two files now carry the turn:

  - `revisions.log` takes one appended line per mark (`{key, record, legacy?}`),
    read *with* the record by every `readLedger` — so `wasProcessed`, the state
    page and a restarted store all answer from one view — and folded into the
    record by the next `writeLedger` (a clear, a forget, or the journal passing
    128 KB), which then drops it. A crash between the record's write and the
    drop leaves lines that describe records already written: applying them again
    changes nothing.
  - `generation` is the record's generation on its own — the one number the
    commit's check needs. It is written **before** the record, so a crash between
    the two leaves a generation whose commits are refused rather than a record a
    stale commit could still write into.

  Measured on this machine (`scripts/perf/memory-store.mjs`): a settled turn is
  **0 record reads, 0 record writes, 1 journal line, 8–10 ms** against
  **1 read + 1 write, 17.7 ms** before, and a turn that *did* learn something is
  **0 record reads, 14.3 ms** against 25.5 — the merge needs the memory list, and
  the generation comes from its own file, so no commit path parses the 205 KB of
  marks at all. The journal is 0.5 KB after a handful of turns and folds at
  128 KB (~1 000 marks). `tests/memory.test.ts` holds the three properties that
  make it safe: the record's bytes are untouched by such a turn, a restarted
  store reads the journal with the record, and a write of the record folds the
  journal in and drops it; a torn line is not a mark.

  **A skip is a journal line too.** A short conversation, an external-context
  one, and an extraction error take the `markProcessed` path instead of a commit,
  and a short conversation is skipped on *every* turn — so reading the record for
  a generation and an attempt count was a per-turn cost on exactly the quick
  question-and-answer case. The generation comes from its own file, and an
  attempt count is wanted only by a failed extraction (the one path that reads
  the record, for the previous count). Measured: **1 record read and 14.4 ms →
  0 reads and 2.2–6 ms** (the range is the machine, not the call: 5–6 ms while the
  gate runs beside it, 2.2–2.6 ms on a quiet one). An unreadable record no longer fails a skip — the mark
  never needed its contents, and the record is left byte-identical (the test now
  asserts that, and that a *read* of the unreadable record still throws).

  What is left on this path is the rollout note (one file a turn: the extraction's
  own record, not bookkeeping) and, on a turn that learned something, the entries
  file (59 KB compact, 76 KB pretty at the 300-entry cap) and the summary (8 KB).
  Moving those writes to the threadpool was measured and did not help (see
  *Closed leads*): what they wait on is the CPU, not the disk.

  **A locked read serves the proven cache.** `readLedger(true)` / `readEntries(true)`
  mean "the caller holds the store lock": `readJson` must not re-acquire the
  entries-file lock a writer already holds (a corrupt record inside the lock
  quarantines instead of deadlocking), and an unreadable file must throw rather
  than fall back to a stale view. They never meant "skip the read cache" — the
  cache is proven by the record's and the journal's file identity, which is the
  same proof inside the lock as outside it, and a locked caller that mutates
  what it is handed works on the clone either way. When the generation-file
  fallback started passing `locked=true` for quarantine safety, every in-lock
  generation check on a store without a generation file — the shape every store
  had before that file existed, and the one `memory-store.mjs` measures — parsed
  all 205 KB again: the gate read **a committing turn parsed the learning record
  1 times**. The cache now answers inside the lock too, and
  `tests/memory.test.ts` pins it with a primed cache answering a locked
  `commitExtraction` at **0 record reads** (it reads 1 without the fix) while the
  quarantine and read-error tests that built the flag keep passing.

### A conversation switch does not write settings

Every conversation switch records which conversation is open in its project
(`lastSessions`), and that was the only field a switch moved — so each switch
paid for a whole settings write. A write is a `proper-lockfile` lock, a temporary
file and a rename, and on this machine each of those costs real time with an
antivirus watching the folder: **14.2 ms median** for a 16 KB file (measured by
bundling `SettingsStore` against a realistic profile — 24 projects, their
remembered conversations, 12 pinned sessions, 8 provider presets with 10 models
each and a shortcut map; `output/settings-probe.mjs`). A reader clicking through
24 conversations spent **351.5 ms** of synchronous main-thread file work.

The hint is now kept in memory the moment it arrives (a read answers with it) and
written once: after a 750 ms quiet period, with the next ordinary patch, or at
`before-quit`. The same 24 switches cost **0.22 ms** plus **one 8.3 ms write** —
about **1 600×** on the burst. Only this field is deferred: a patch that changes
anything else is still written before it returns, and a hint that a patch
carries cancels its own timer.

| 24 conversation switches | before | now |
| --- | --- | --- |
| main-thread settings writes | 24 (**351.5 ms**) | **1** (8.3 ms), after a 0.22 ms burst |
| the hint a read sees | the last switch | the last switch (in memory immediately) |
| what a crash can lose | — | the last switch inside 750 ms, and `before-quit` covers a normal exit |

Instrument: `output/settings-probe.mjs` (bundles the store, seeds a realistic
profile, times 24 patches against 24 hints plus a flush). `tests/settings.test.ts`
holds the coalescing, the ride-along on an ordinary patch, the timer, and the
quit flush.

## Fast-path sweep: main process, Pi/git, and renderer

A full-stack pass targeted fixed-overhead subprocess spawns, repeated full-library
scans, quadratic buffer/DOM loops, and redundant selector passes across all three
layers, backed by three new deterministic instruments in `npm run perf`.

### Main process (`scripts/perf/main-fastpaths.mjs`)

- **Batch secret-store snapshot (`src/main/workspace-files.ts`)**: `createDeniedExternalChecker`
  snapshots credential-store directories (including realpaths) and `(dev, ino)`
  identities once per search batch instead of stat-ing every store per file,
  cutting 2 400-file checks from **232.5 ms** (conc-8, ~4.38 s serial) to
  **4.65 ms** (**50×** / ~940×) while preserving Non-negotiable #9.
- **Memory candidate early pruning (`src/main/memory/service.ts`)**: `generateInternal`
  pre-indexes `ledger.sessions` by `canonicalKnownPath`, iterates in descending
  `updatedAt` order, and stops at `limit` — resolving **4** paths instead of 600
  (**403.8 ms → 8.19 ms**, **49×**, scaling linearly to >3 000× at 6 000 sessions).
- **Zero-`where.exe` editor/icon resolution & persisted font cache (`editor-launch.ts`, `native-icons.ts`, `fonts.ts`)**:
  `findWindowsCommandInPath` scans drive-qualified/UNC `PATH` directories directly
  (dropping `.` and drive-root-relative `\bin` to preserve CWD-hijack defense)
  with a stat-validated template cache (**335 ms `where.exe` → 4.11 ms cold / 0.28 ms warm**, **1 196×**);
  `nativeAppIcons` persists resolved binaries and 24h-TTL negative entries (`0`
  warm PATH scans / icon loads); `querySystemFonts` persists OS font queries keyed
  by font-directory mtimes (**283–1 067 ms → 11.3–12.3 ms**, **25–87×**).
- **Session usage, delta listing, and search caches (`src/main/sessions.ts`)**:
  `getAggregatedUsage` eliminates per-folder `realpath`s via root-dirent proof,
  keys regular files with `canonicalChildPath`, runs 16 warm `lstat` workers
  (cold parses bounded by `withMetaParseSlot`), and serves a 30 s stat-validated
  aggregate cache guarded by directory `(mtimeNs, ctimeNs, ino)`, 25 ms racy-mtime,
  60 s `recentFiles` append recheck, local midnight `dayKey`, and an unconditional
  `sessionInvalidationVersion` (**532.2 ms → 0.54 ms**, **992×**, 0 opens).
  `listSessions` adds a stat-validated global delta fast path (**44.4 ms → 11.5 ms**
  for 1 000 sessions; **15 ms** / `0` `knownPathCalls` for 6 300 in `session-list.mjs`).
  `searchSessions` drops the 512-file `searchTextCache` count cap (keeping the
  64 MB byte budget), caches validated candidates across keystrokes, and skips
  large `toolResult`/`bashExecution` JSONL lines before `JSON.parse` via an
  anchored prefix guard (**509.1 ms → 3.98 ms**, **128×**, 0 disk reads across
  1 000 small conversations).

### Pi runtime, git, and IPC (`scripts/perf/pi-git-fastpaths.mjs`)

- **4-tier skill command catalog (`command-catalog.ts`, `supervisor.ts`, `ipc.ts`)**:
  serves stat-validated in-memory/disk snapshots (`skill-catalog-cache.json`),
  reuses ready runtimes/standbys, scans skills directly from disk matching Pi CLI
  precedence/trust/gitignore rules (43/43 parity against bundled Pi CLI), and
  falls back to RPC only when needed (**958.2 ms → 24.0 ms disk [40×] → 0.38 ms cache [2 513×]**, 0 spawns).
- **Replenishable standby runtime (`supervisor.ts`, `ipc.ts`)**: debounced 1.5 s
  standby replenishment (90 s TTL, 1.5 GiB free-memory guard, `MAX_IDLE_RUNTIMES`
  cap, `settings:patch` invalidation) eliminates cold spawns on 2nd+ new chats
  (**897.6 ms → 0.26 ms**, **3 408×**, 0 inline spawns).
- **Git, PR, Computer Use, and mirror/context fast paths**: `pull-request.ts`
  prechecks `.git` config/HEAD on disk (**1 050.6 ms → 3.76 ms**, **280×**, 0 `gh`
  spawns on non-git/no-remote/detached checkouts); `computer-use.ts` compiles a
  content-addressed `[STAThread]` `win-desktop.exe` once via `csc.exe` with
  PowerShell fallback (**1 591.3 ms → 208–525 ms**, **3–7×**); `side-chat-bridge.ts`
  answers `inspectChanges({ scope: 'session' })` from `mainMirror` (**364.8 ms → 4.95 ms**, **74×**, 0 git spawns);
  `git-diff-tree.ts` switches to `Buffer[]` chunk framing (**2 130.5 ms → 14.98 ms**, **142×**, 0 extra reads on patch open);
  `main-mirror.ts` caches cold session reads by `(dev, ino, mtimeNs, size)`; and
  `context-breakdown.ts` skips per-message `measure()` when `ctx.getContextUsage().tokens`
  is already known (**0.312 ms → 0.052 ms**, **6×**).

### Renderer & remote UI (`scripts/perf/renderer-fastpaths.mjs`)

- **Launcher & Sidebar selectors (`Launcher.tsx`, `Sidebar.tsx`, `live-sessions.ts`, `projects.ts`, `sidebar-view.ts`)**:
  indexed `sessionByPath`/`sessionIndex` lookups, early-exit top-5 Launcher scan,
  decoupled `overlayProjectsWithLiveSessions`, and empty-archive fast path cut
  6 000-session Launcher assembly **4 044 µs → 45.8 µs** (**88–115×**), Sidebar
  attention **7 798 µs → 4.62 µs** (**1 401–1 861×**, 0 warm file reads), and
  empty-archive filtering **5 379 µs → 4.53 µs** (**1 109–1 279×**).
- **Bounded JSON comparison & incremental metrics (`reuse-items.ts`, `session-metrics.ts`, `useAppStore.ts`, `CommandsPanel.tsx`)**:
  `sameJsonBounded` replaces double `JSON.stringify` while preserving exact JSON
  equivalence (**2 232 µs → 0.29 µs** early diff, **5 269–7 832×**; **21.5 µs**
  over-cap, **110×**); splitting pure tool progress onto `activeToolProgressRevision`
  stops waking 7 non-progress panels on bash chunks; and prefix-checkpointed
  `summarizeItems` + cached timing aggregates cut 400-turn live updates
  **29.8 ms → 20.6 µs** (**877–1 447×**).
- **In-thread search, prompt fold containment, remote UI & ANSI (`code-search.ts`, `Markdown.tsx`, `Thread.tsx`, `user-prompt-fold.ts`, `ansi.ts`, `src/remote/`)**:
  O(R log S) binary-search `collectSegmentHighlightSlices` preserves `.md mark`
  document order (**159.9 ms → 94.4 µs**, **1 694–2 609×**); per-turn
  `SearchContext` isolates non-matching turns; conservative `mayOverflowPromptFold`
  + shared `ResizeObserver` protects `.turn { content-visibility: auto }`;
  `ProjectView` / `ConversationDrawer` memoize workspace run maps and paginate
  rows; and `indexOf(ESC)` `parseAnsi`/`stripAnsi` runs **6.7–9.7×** faster on
  380 KB logs.

## Closed leads

Each of these looked like a problem and was measured to be one. They are
closed with a reason, so they do not have to be re-opened.

- **The model catalog read at launch is not the launch's cost.** The launch
  trace shows `providers:list` at 36–231 ms, which read like a heavy read of
  `models.json`; measured on its own (bundling `src/main/providers/store.ts`
  against a fixture of 40 providers with 10 models each, 96 KB of `models.json`,
  12 runs) it is **6.5–14.5 ms, median 7.9** — a `readFileSync` and parse of
  three small files. The launch's number is contention with the work beside it
  (the listing, the git reads, Pi's own boot), not the read.
- **No IPC field is computed and never read.** The sweep that found
  `GitWorktree.dirty` (one `git status` per worktree, on every branch-menu open)
  was run again over every field of every interface in `src/shared/types.ts`,
  counting identifier uses outside that file in `src/` and `tests/`: **one**
  field has no reader, and it is Pi's own protocol shape
  (`TextContent.textSignature`), which the wire carries whether the app draws it
  or not.

- **Folding the app's extensions into one file** (~90 ms of Pi's start-up):
  Pi attributes a tool to the extension that registered it, and the permission
  extension points at the task-modes and swarm files by path; the subagent's
  child process loads a *narrower* permission set; and the sources share
  top-level imports that would collide in one module.
- **Moving the diff alignment into a Web Worker** (the one-second freeze): the
  packaged renderer is loaded over `file://` with `script-src 'self'`, and
  Chromium refuses a worker from a `file://` origin. The alignment would have
  to become the main process's `worker_threads`, where it would block the IPC
  instead of the picture.
- **Sending the warm request in the same task as the store update** (~230 ms
  before the first paint): it overlaps the warm with the start-up's own state
  transitions and breaks four store invariants — the no-project choice, a send
  that outlives the view, a held prompt, and a stop that captures its target.
- **The phone client needs its own windowing**: the server already caps the
  history at 100 messages, and it replaces the transcript with that snapshot on
  every refresh, so the phone's own list cannot grow without bound.
- **A new Side Chat should be prewarmed like a new Main chat**: it should not
  be. The Main chat's new chat exists from the moment the app opens; a Side
  Chat's draft is created when the drawer opens, so warming it would begin at
  the same moment the reader starts typing.
- **The conversation index scan delays Pi's start**: it does not. The scan is
  asynchronous and the warm request interleaves with it (2259 ms with 300
  sessions against 2462 ms with none).
- **The thread LRU needs a byte bound**: it does not. The heap follows the
  content (6.1 MB → 8.9 MB for 650 turns across three conversations) and
  nothing accumulates on its own.
- **Moving the memory store's writes to the threadpool** (the hope: the 289 KB
  ledger rewrite blocks the main thread — and with it every window event and
  IPC reply — for the ~4 ms it takes): it changes nothing. With the writes on
  `fs/promises`, a 1 ms heartbeat saw the same gaps as the synchronous writes:
  **23.7 → 22.2 ms** across three `markProcessed` calls, **10.9 → 11.7 ms**
  across three empty commits, **15.6 → 15.6 ms** across three committing turns.
  The path is CPU-bound (parse, clone and stringify of 2 000 records), and the
  cached write itself is ~2 ms. Reverted; what those writes wait on is the CPU,
  not the disk, so only a debounced/coalesced write can take it off the turn's
  path.

- **Bounding the change graph's topological walk with `--since`** (the read
  costs 4.2 µs per commit in the repository): it does not bound it. git still
  sorts every commit it reached before printing the first line — 823 ms with a
  90-day cutoff against 836 ms without, at 200 000 commits. The walk is bounded
  by reading the default order and ordering the window instead.
- **`--date-order` is a cheaper way to get the lanes' invariant**: it is not.
  Both order flags make git sort the whole reachable history first (1011 ms and
  1029 ms at 200 000 commits), and the default order does not promise the
  invariant at all — a parent another ref points at can be printed above its
  child. `orderParentsAfterChildren` is what guarantees it.
- **The tool-output scan's per-line matcher and its `details` stringify are not
  a cost.** Both looked like one: `readToolOutputs` builds an alternation of the
  wanted ids, runs it against every line of the session file, and stringifies a
  record's whole `details` to compare its size with the cap. Measured on an
  **18.9 MB conversation with 2 000 tool results of 8 KB**
  (`scripts/perf/tool-output-scan.mjs`): one row from the 4 MB tail window
  **11.3 ms**, twelve rows **9.2 ms**, and a row old enough to force the head
  pass **9.9 ms with its second physical pass** — against an 8 MB conversation
  read that the gate already allows 400 ms for. The scan reads about 3 000
  lines, not the 20 000 the shape suggested, because a tool result is one
  *long* line rather than many short ones; there is nothing here to take.
- **`readLineRangeOf` is not run on every render.** It was reported as re-scanning
  a tool result in the render body of both clients (49 µs per 64 KB). The render
  path says otherwise: `ToolCard` wraps `summarizeTool` in `useMemo([item])`,
  `ToolCard`/`ToolResultPanel`/the phone's `ToolRow` are all `memo`, and the one
  other caller — `activityOf`, for the "what is Pi doing" line — is itself behind
  `useMemo([activeTools])`. With immutable items (the reducer replaces an item
  when it changes, `reuse-items.ts` keeps the rest), that work happens once per
  item, which is what the first paint of the row has to pay anyway.

## The gate

`npm run perf` runs the checks that are deterministic enough for a shared
machine, and CI runs it on every push. Each one is a structural assertion
where a structural assertion is possible, and a budget with three to five
times the measured headroom where only a number can be measured:

| check | what it protects | budget (baseline) |
| --- | --- | --- |
| `entry-graph` | no heavy library back in the first screen's wait, in **either** renderer, and each entry's whole static graph inside its budget (the list of known libraries cannot catch one nobody listed) | none may be static (all are dynamic); the desktop graph is **6 100 KB** of a 7 000 KB budget and the phone's 3 370 KB of 3 900, measured — the first screen's page is 416 ms in total, so a library landing here is a page cost, not a rounding error |
| `store-update` | the per-update transcript walk stays linear | 120 ns/item at the longest transcript (8 ns) |
| `session-selectors` | indexed session lookups and a warm tray refresh | 0 file field reads across two lookups and at most 24 for the tray (11) |
| `task-registry` | unchanged conversations reuse their records; one changed thread rebuilds one; Recent is 3; the index is bounded | 500-row index, 0 rebuilds for unchanged threads, 20 ms warm |
| `extension-writes` | the six per-process extension files stay cheap to write before Pi starts | 60 ms for 168 KB (15 ms) |
| `first-chat-startup` | claiming the startup standby for the first conversation spawns no Pi process, answers live `get_state`, and stays orders of magnitude faster than cold spawn — on a memory-rich store too | 0 spawns during `ensure`, `verifiedRealState === true`, under 5 ms IPC / 2 ms supervisor / 2 ms memory-rich, and at least 200x/500x faster (baseline 0.20–0.23 ms IPC / 2 981–4 062x, 0.09–0.12 ms supervisor / 5 026–7 708x, 0.21–0.39 ms memory-rich / 2 387–4 349x) |
| `storage-walk` | the storage page's walk keeps its file stats in flight instead of one at a time, and counts exactly the tree it walked | at least 8 stats in flight at the peak (the pool is 64; a serial walk peaks at 1), and every area's bytes and files exactly the fixture's |
| `computer-use` | one helper handles repeated actions and screenshots stay bounded | one process for the run, median window list under 10 ms and at least 200x faster than a fresh process, JPEG screenshot under 1.2 s — the capture's cost is the desktop's (46–54 ms quiet, 411–567 ms on a bigger or busier screen), so the ceiling guards a per-call process start (1.3–1.8 s one-shot) rather than the load |
| `draft-parse` | the composer snapshot stays cheap to parse | 25 ms for 2.9 MB (3 ms) |
| `format-clock` | a format is one cached `Intl` formatter per locale and shape, not a construction per call | 12 us per clock with 9 formatters built on a cold run (4.05 us), 10x on a settings page (36–90x), and every reading still the `toLocale*` one |
| `memory-store` | a settled turn's rollout prune lists the folder only when a write can add a note or the folder is genuinely near its byte cap (a mature 4.5 MB folder is counted, not walked, on every turn), and no commit or skip reads or writes the 205 KB learning record | 0 listings, 20 sync stats or fewer and at most 2 async stats per rewrite (7 and 1), 120 ms or less for one note rewrite **read as the cheapest of three** (a note rewrite is a file write, and a scanner stalled one for 431 ms and 661 ms on a quiet machine), 0 record reads on a committing turn, an empty commit and a skip (1 before on each), and 0 record reads, 0 record writes and 1 journal line for the settled turn (1 read + 1 write before), with the journal under 2 KB |
| `settings-write` | a conversation switch keeps its hint in memory and writes the settings file once per quiet period, not once per switch | 0 writes and 0 renames for a 24-switch burst (24 before), one write for the flush after it, every switch in the file, and at least 50x cheaper than a write a switch (1 485x) |
| `timing-store` | an answer appends a journal line rather than rewriting the union, the union keeps only the entries the renderer can read, and quit folds the journal in | 0 payload bytes and one 207-byte journal line per batch (2.8 MB before), the union capped at 128 entries a field a session on load, a restart applying the journal, and quit writing 1.28 MB and dropping the journal |
| `subagent-projection` | a child update keeps the rows and turns it did not change | 239 of 240 rows and 59 of 60 turns kept, 1 turn rebuilt by one row, and 99 turns rebuilt over 40 updates against 2 400 |
| `remote-render` | the phone client's markdown cost stays bounded | 3000 ms for 400 messages (563 ms) |
| `streaming-markdown` | the split shape of a streamed answer stays incremental | at least 2.5x cheaper than a whole-answer re-parse (4.75x) |
| `thinking-split` | a streamed thinking stretch splits incrementally, stays identical to one fresh split, and never re-cuts a frozen step | at least 6x cheaper than re-splitting the whole visible prefix every frame (17.75x at ≈22 200 characters, 4.49x at 2 800; each shape is the fastest of five runs) |
| `session-read` | reading a conversation off disk stays bounded, and a read after a turn extends the projection | 400 ms for 8 MB (141 ms), and 0 files read again by a later read (19 ms) |
| `remote-stream` | the phone's own markdown component over a growing answer stays bounded | 400 ms for a 5.6 KB answer (102 ms) |
| `phone-cache` | the phone's transcript cache is written once per burst, not once per frame | 1 write for a 60-frame burst, and at least 20x cheaper than writing every frame (78x at 138 KB) |
| `search-index` | the sidebar's content search stays bounded, and a later query of the same library reads no file again | 800 ms for an 8 MB search (25 ms with the parallel candidate scan), and 0 files read by a later query (8 ms) |
| `mirror-stream` | the live answer is joined when a reader asks, not on every delta | at least 20x cheaper than joining per delta (198x) |
| `file-search` | the `@` menu per keystroke | one walk answers the next queries (5 keystrokes: 0 walks, 3–4 ms each), and a forgotten list walks again |
| `file-diff` | one changed file's diff | the first read starts git, a second read of an unchanged file starts none, and an edit or a stage reads again (**1** process / 358 ms once — the old side comes from the warm child — 0 / 2 ms after) |
| `commit-read` | the **spawned** road of a commit read (`PI_DESKTOP_GIT_CHILDREN=off`): what a machine without the warm children still pays | 2 processes once and 0 after on the metadata, 2 then 0 on a file inside it (3 before the parent hash came from the kept detail), and the kept reading identical |
| `commit-open` | a commit open is no process at all on one warm child, a second commit and a re-open start nothing, and the ± counts read warms the review child | 0 processes for a commit (187–215 ms first, then 6–8 ms), 0 for a file inside it and for its patch, and the first file view ~10 ms with 0 processes after the warm-up |
| `commit-file-sides` | files opened inside an already-open commit (metadata-only detail first, then one file diff per click) on the warm and spawned roads | warm: **0** `git` spawns and **0** object-helper restarts on all 6 shapes and both worktree views, sides equal to `git show` (2.74–5.75 ms); spawned: **2** processes per file view (3 before, 895 ms → 308 ms) |
| `git-nonrepo` | a folder outside every repository never starts git, a repository still does, and its branch menu asks the disk what the disk knows | 0 processes for six reads (14 before, 1.49 s), a repository 2 for status and at most 2 for branches (1 now, 5 before), 2 again after that folder's `git init` |
| `branch-menu` | the first branch menu is one process, a re-open and an edit after it start none, the list is git's own and kept until a ref moves, and no row carries a changed-file count nothing draws | 1 process (786 ms first, 225 now) then 0 (415 ms before) against 3 every open; a created branch reads it again (1 then 0); a linked worktree puts the porcelain list back (2 for two worktrees) |
| `git-objects` | one warm `cat-file` child answers a review's object reads, a commit's file diff is one process, and a stopped child is replaced | 1 child for 3 reads (169–202 ms first, 4–12 ms after) against 147–177 ms a `git show`, every byte equal to `git show`'s, a commit file diff 1 process (4 before), 1 child again after a stop |
| `change-graph` | the change graph's read asks git for no whole-history order, in one batch of git commands, and a re-opened graph starts no process | no order flag, every git command overlapping, at least 1.5x cheaper than a topological read (2.2–3.1x), and 0 processes for the re-opened read |
| `session-list` | a listing after a turn extends the metadata, a refresh that names the changed file reads only that one, a cold listing opens each conversation once and resolves no path, a launch answers its first listing from the saved index, the phone's home screen answers every project from one listing, and a library larger than the caches' old bounds stays warm | 0 files read again after the append, 1 conversation read and 0 parsed by the refresh, 1 open and 0 realpaths per conversation on a cold listing, 0 conversations parsed by the launch after the index, 1 listing for 24 projects against 24 (the same 1 440 rows), and 0 files and 0 paths read again by a second listing of 6 000 conversations. The *small* library's time ratio is deliberately not held: 380 KB of index can lose to three hundred tiny files the page cache already holds (21 ms against 75 ms quiet, 203 against 72 busy), so the count holds it and the 6 000-conversation ratio — 272 ms against 1 440 — is where the margin is |
| `usage-index` | a launch's Usage page reads no conversation the saved index holds and reports exactly the cold totals | 0 opens, 0 path resolutions, and identical totals (61 ms against 181 ms cold for 200 conversations) |
| `hydrate-payload` | a reopened conversation carries a preview of every long tool output, and the full text is read back exactly | every long result previewed (20 of 20), at least 8x smaller (31x), and the fetched text is the recorded one |
| `tool-output-batch` | the rows that open together read their conversation once, and every row is the recorded text | 1 request for 12 rows against 12 (6.4x, 2 physical passes against 15), every text exact, an unknown id absent |
| `search-index-launch` | a launch's content search scans no conversation its sidecars already hold, the query after it opens no sidecar, and the warm makes the first query read none | 0 conversations scanned (44 ms against 200 ms while building), 0 sidecars opened by the next query (11 ms), a warm of 8 sidecars in 85 ms and a first query of 5 ms with 0 conversations read |
| `main-fastpaths` | batch secret-store checking, O(limit) memory pruning, zero-`where.exe` editor/icon caches, disk-cached fonts, and stat-validated usage/delta/search caches | batch secret checker >= 10x (50x), memory `pathMisses <= 8` (4), 0 warm icon PATH scans/loads, 1 000 small sessions cached in `searchTextCache` with 0 repeat reads, usage cache >= 25x (992x) and search repeat >= 10x (128x) |
| `pi-git-fastpaths` | 4-tier skill catalog, replenishable 2nd-chat standby, PR disk precheck, Buffer[] diff-tree framing, and known-total context breakdown skip | 0 spawns on disk/cache skill lookups and 2nd standby chat (>= 50x; baseline 3 408x), PR precheck <= 50 ms (3.76 ms), 0 extra reads on commit patch open, diff-tree 4 MB >= 10x (142x), context breakdown >= 2x (6x) |
| `renderer-fastpaths` | Sidebar/Launcher indexed selectors, bounded structural `sameJsonBounded`, O(R log S) code highlight, incremental `sessionMetrics`, and ANSI scan | 0 warm file-field reads in sidebar attention (>= 50x; baseline 1 401–1 861x), archiveEmpty >= 50x (1 109–1 279x), `sameJson` early diff >= 100x (5 269–7 832x), code highlight >= 50x (1 694–2 609x), `sessionMetrics` >= 50x (877–1 447x), ANSI >= 2x (6.7–9.7x) |
| `i18n-translate` | Bounded FIFO cache for non-dictionary `zh-CN` dynamic `translate` strings (entry, total-character and per-string ceilings; `zhCN` and other languages bypass it) | 0 oracle mismatches against uncached `translateZhPatterns` + `zhCN` (3 223 keys + 25 049 inputs), 0 uncached misses on 25 000 warm repeat calls, 0 cache touches from dictionary or English lookups, oversized strings not retained, and entry/char bounds held with real eviction across a 20 000-string flood |
| `model-search` | WeakMap model haystack cache guarded by raw `source` string in `filterModels` | 1 normalization per model on the first keystroke, 0 repeat normalizations on 14 later keystrokes, exactly 2 after 2 in-place model edits, exact reference filter equality and fresh array copy on empty query |

One more gate runs beside them, in the `ui` job that already builds the app:
`scripts/perf/long-session.mjs` holds the transcript's **node counts** — the
first view may not render more than 600 nodes (it folds the history, so it
renders 121) and a turn may not cost more than 60 (it costs 38). Node counts
do not move with the runner's load, which is what makes them watchable in CI.

The budgets are ceilings, not targets: the point is to catch a regression, not
to make the numbers pretty. A budget that a busy runner trips is a budget
that gets ignored.

The instruments themselves are indexed in
[`scripts/perf/README.md`](../../scripts/perf/README.md), with what each one
measures and how it is judged.

**The gate is not vacuous.** A gate that cannot fail is worth nothing, so
both kinds of check were made to fail on purpose: a static `import 'mermaid'`
in the renderer's entry turns `entry-graph` red (`a library is in a first
screen's wait`), and a budget tightened to zero turns `store-update` red
(`10 ns per item at 12800 items`). The renderer entry was restored and the
gate green again.

A fifth check is not a number at all: `eslint.config.mjs` refuses the
synchronous folder check by name in the main process, and refuses
`execFileSync` / `execSync` / `spawnSync` in `src/main/` altogether (two
files are exempted with a stated reason). That is the one shipped fix in this
file, and it is a *structural* rule — the launch must not block on a child
process — so it does not depend on a machine being quiet.

## Re-measuring

The gate, and the checks it runs:

```bash
npm run perf
npm run perf:launch                    # the launch instruments, one command
node scripts/perf/entry-graph.mjs      # the renderer's static import graph
node scripts/perf/store-update.mjs     # one store update, by transcript length
node scripts/perf/extension-writes.mjs # the per-process extension files, before Pi starts
node scripts/perf/first-chat-startup.mjs # first-conversation cold Pi spawn vs startup standby claim
node scripts/perf/draft-parse.mjs      # the composer draft snapshot
node scripts/perf/remote-render.mjs    # the phone client's markdown cost
node scripts/perf/remote-cache.mjs     # the phone's transcript cache, one burst against one write per frame
node scripts/perf/change-graph.mjs     # what the change graph's read asks git, and what it costs
node scripts/perf/usage-index.mjs      # the Usage page, and the index a launch reads back
node scripts/perf/search-index-launch.mjs # a launch's content search over its sidecars
node scripts/perf/hydrate-payload.mjs   # a reopened conversation's bridge copy, and the fetch back
node scripts/perf/tool-output-batch.mjs # expanded rows: one read of the conversation against one per row
node scripts/perf/main-fastpaths.mjs     # main-process fast paths: secret checker, memory pruning, editor/icons/fonts, usage/search/delta caches
node scripts/perf/pi-git-fastpaths.mjs   # Pi/git fast paths: skill catalog, replenishable standby, PR precheck, win-desktop.exe, diff-tree, context breakdown
node scripts/perf/commit-file-sides.mjs  # files clicked inside an open commit: warm child counts, spawned process count, byte equality
node scripts/perf/renderer-fastpaths.mjs # renderer fast paths: Launcher/Sidebar selectors, sameJsonBounded, code highlight, incremental sessionMetrics, ANSI
node scripts/perf/i18n-translate.mjs    # non-dictionary zh-CN translate cache: uncached-miss count, oracle equality, bounds
node scripts/perf/model-search.mjs      # filterModels haystack cache: repeat normalization count, in-place edits, per-keystroke ms
node scripts/perf/launch-ipc.mjs        # a launch's main-process handlers, as a timeline (needs npm run build)
```

These need a build, a display, or a quiet machine, so they stay out of the
gate — but they are tracked, so anybody can reproduce the numbers:

```bash
npm run build
node scripts/perf/boot-window.mjs      # the launch, in four stages, over three launches
node scripts/perf/session-scan.mjs     # does the index scan delay the warm?
node scripts/perf/memory-curve.mjs     # the heap across several conversations
node scripts/perf/long-session.mjs     # a 400-turn conversation, and its node counts
node scripts/perf/extension-cost.mjs   # Pi's start-up, with and without the app's extensions
node scripts/perf/acl-cost.mjs         # the private-folder check
node output/audit/check-cold-start.mjs       # send → model, budget 500 ms
node output/audit/check-long-session.mjs     # a 400-turn conversation
```

### This worktree, measured on 2026-12-30

The rows on this page were taken across many months and several machines. This
is one pass over every instrument, on one Windows laptop (process start ~150 ms),
against the built `v0.18.0` worktree — the answer to "where does the app stand
*now*":

| what | reading | instrument |
| --- | --- | --- |
| a launch's own main-process work | **526 ms** (10 handlers): `git:status` 298, `sessions:list` 79, `providers:list` 75, the rest 10 and under | `launch-ipc.mjs` |
| — and what `git:status` is made of | `git rev-parse HEAD` alone **154 ms**; `git status` 172 with `-uall`, 160 with `-unormal`, 171 with `-uno`. It is the process, not the read | measured directly |
| the first turn / a repeat turn | **260 ms / 1 ms** — one `sessions:list`, no git on the repeat | `turn-ipc.mjs` |
| the app while idle | 9 launch handlers, then **0 calls in 94 s** | `idle.mjs` |
| the heap across conversations | 6.5 → 8.8 → 10.1 → 15.5 → 11.7 MB (50, 200, 400 turns, then back to the first) | `memory-curve.mjs` |
| a 400-turn conversation | 190 nodes in the first view, 61 per turn, a **45 ms** remount, 532 ms to mount all of it, 24 401 nodes, 58 MB of heap | `long-session.mjs` |
| searching inside the project's files | **262 ms** the first time, **9 ms** after, **0 files opened** | `text-search.mjs` |
| opening the Extensions page | 1 959 file calls / 138 ms, then **2 calls** (its boundary proof) inside the 15 s window; an untrusted listing 1 952 then **0** | `managed-packages.mjs` |
| the phone's home answer | 327 KB → **12.5 KB** gzipped, **0** supervisor lookups | `remote-wire.mjs` |
| the phone's reconnect snapshot | **35.4 ms → 1.54 ms**, 258 KB → 1 753 B | `session-snapshot.mjs` |
| an open tool row on the phone | **16.9 ms → 0.97 ms** over 120 frames of a growing log | `remote-tool-log.mjs` |
| Pi's start-up with the app's extensions | ~591 ms, a share of **1.09x**, 4 ms per extension file | `extension-cost.mjs` |

**Two readings could not be taken here, and the machine is why.** `acl-cost.mjs`
and the two `settings.test.ts` cases that repair a folder's ACL both drive
`icacls.exe`, which cannot run in this agent's sandbox — `icacls` on a scratch
folder exits -1 with no output. They pass on a normal desktop and in CI; nothing
in the app changed, and a future run should not read their absence as a
regression.

**Why the extension cost is not a gate.** The app's ten extensions (eleven
after the hooks file was added) cost Pi about 190 ms on top of a 614 ms bare
start-up — a share of **1.3×**. That share
is the number worth watching, and it is a *ratio*, so it should survive a slow
machine. It does not: two consecutive runs on an idle machine read **1.24** and
**1.92**, because the extension cost is mostly fixed work per file while the
bare start-up grows with the load. A budget that a quiet machine can miss is a
budget that gets ignored, so this one stays an instrument. The per-file
overhead is steadier — 14–31 ms — and it is only meaningful because the cases
run in **alternating order**: with a fixed order, a machine that got busier
during a round made the later cases look worse and the overhead read 142 ms
instead of 14.

## Commit file views on an open commit dialog

**The reader's order was already cached; two of its steps were still paying
processes.** Opening a commit calls `git:commitDetail` (`readCommitDetail` with
`{ includePatch: false }`), which writes the metadata detail to `commitCache`.
Every file row clicked after that reads `readCommitFileDiff` (`commitSides`
with `against: 'parent'`). Even with that detail kept, three things went wrong:

1. **The parent hash was re-read instead of taken from the kept detail.**
   `commitSides` called `firstParentOf(root, hash)` unconditionally. On the warm
   `cat-file` child that read the whole commit object a second time; on a spawned
   road (`PI_DESKTOP_GIT_CHILDREN=off`) it spawned `git rev-parse --verify <hash>^`
   — a third process per file click. Taking `keptDetail.parentHash` (`undefined`
   on a root commit, which then reads no old side, as before) removes that work
   and lets the new-side and old-side requests queue back-to-back instead of
   waiting for the new side to finish before the old side is even asked.
2. **A child `missing` on an absent side spawned a confirming `git show`.**
   An added file has no old side and a deleted file has no new side, so `git
   show` was guaranteed to fail and return nothing — yet `readRevision` spawned
   it (~200 ms) anyway, because `showSide` threw away `missing` and `stderr`.
   `showSide` now passes `trustMissing` to `readRevision`: when the child marks
   `GitObjectRead.missing`, it returns an empty side immediately. Only
   `unavailable` (newline in spec, oversized object, stopped child, `ambiguous`)
   and `readFileDiff` (working-tree Review, which must tell an absent path from
   a blob deleted from `.git/objects` — verified: `cat-file` answers `missing`
   for a deleted blob too, and `git show` answers `fatal: bad object`) still
   spawn a process.
3. **A space in a missing path's name killed the warm `cat-file` child.** The
   framing in `src/main/git-objects.ts` parsed `header.text.split(' ')` and
   expected two fields for a missing reply. For `HEAD:added file.txt missing`
   there are four, so it hit the "unexpected reply" branch, called `stopHelper`,
   rejected the in-flight read with `unavailable` (spawning `git show`), and
   forced the next read to start a fresh child. An added or deleted path with a
   space in its name is routine (the commit dialog already tests UTF-8 and
   space renames, but only for files present on both sides). Matching
   `endsWith(' missing')` / `endsWith(' ambiguous')` fixes the framing, and
   `ambiguous` is now kept apart from `missing` (`unavailable`, so the fallback
   process reports git's ambiguity rather than an empty side).

Instrument: [`scripts/perf/commit-file-sides.mjs`](../../scripts/perf/commit-file-sides.mjs),
gated in `npm run perf` on process and helper-restart counts plus byte equality
against direct `git show` side reads. Unit coverage lives in
[`tests/git-objects.test.ts`](../../tests/git-objects.test.ts) (space and
non-ASCII missing specs, ambiguous 4-hex collision, child survival) and
[`tests/git-history-cache.test.ts`](../../tests/git-history-cache.test.ts)
(warm and spawned file views, rename old path, root commit, corrupt-blob guard).

| warm view (after metadata-only detail, child warm) | before | now |
| --- | --- | --- |
| `mod.txt` (modified) | 5.8 ms, 0 spawns, 3 object reads | 5.75 ms, 0 spawns, 2 object reads |
| `add.txt` (added) | 221.1 ms, 1 spawn | **2.99 ms, 0 spawns** |
| `added file.txt` (added, space in name) | 205 ms, 1 spawn | **4.23 ms, 0 spawns** |
| `del.txt` (deleted) | 413.6 ms, 1 spawn, 1 helper restart | **3.72 ms, 0 spawns, 0 restarts** |
| `deleted file.txt` (deleted, space in name) | 520.4 ms, 2 spawns, 1 helper restart | **2.74 ms, 0 spawns, 0 restarts** |
| `renamed space name.txt` (rename from space path) | — | 3.72 ms, 0 spawns, old side from `old space name.txt` |
| commit → worktree (present / absent in commit) | — | 10 / 6.6 ms, 0 spawns, 0 restarts |
| spawned road per file view | 3 processes (`commit-read`: 895 ms) | **2 processes** (`commit-read`: 308 ms) |

## Repeat dynamic translations and model search haystacks

Two pure renderer helpers were recomputing the same strings on every paint or
keystroke, with real callers paying them repeatedly on identical input:

1. **Dynamic `zh-CN` `translate` re-ran ~95 regular expressions per repeat.**
   `translate` is pure for a given `(text, language)`, yet notice rows in
   `src/renderer/src/components/MessageItem.tsx` call `t(item.text)` for both
   the `title` attribute and the row body on every render, `ErrorNotice.tsx`
   translates `message` twice, and toasts, extension dialogs and form error
   surfaces pass provider/git error strings (often multi-kilobyte stacks)
   through `t(error)` on every paint. Measured before: exact dictionary hits
   ~0.10 µs, pattern hits ~0.34 µs, non-dictionary pass-through strings ~1.31 µs,
   and a 5.6 KB stack ~12 µs per call.

   `src/renderer/src/lib/i18n.ts` now keeps a `Map` FIFO bounded by three
   ceilings: 4,096 entries, 4,000,000 total retained characters (`key.length +
   value.length` summed, decremented on eviction) and 65,536 characters maximum
   for any single input string (longer strings compute without caching). Exact
   `zhCN` dictionary keys are answered before the cache, non-`zh-CN` languages
   never touch it, and hits do no recency writes. Cache misses call
   `translateZhPatterns`, which holds the **verbatim, unreordered** original
   regex body — order matters because shapes overlap (`Timed out waiting for
   "compact" response` precedes `Model: …`) and compound shapes recurse through
   `translate` on their detail. `Map` plus `Object.hasOwn` for `zhCN` keep
   prototype-shaped inputs (`__proto__`, `constructor`, `toString`) safe.

   **Gate and tests.** `scripts/perf/i18n-translate.mjs` bundles `i18n.ts` with
   an esbuild `onLoad` hook exporting `translateZhPatterns` and `zhCN`, so the
   gate compares `translate` against the uncached truth rather than against
   itself: 0 mismatches across all 3 223 dictionary keys and 25 049 explicit +
   seeded-combinatorial inputs checked on both a filling pass and a cached pass.
   Deterministic counters from `getI18nCacheStats()` require **25 000 hits and 0
   misses** over 50 warm repeats of 500 dynamic strings (300 pass-through +
   200 pattern hits), 0 cache touches from dictionary and English lookups,
   non-retention of an 80,000-char input, and 0 entry/character ceiling
   violations during a 20 000-string mixed-length flood (peaks 4,096 entries /
   3.79 M chars, with sampled early entries verifiably evicted and recomputed
   identically). Warm repeats measure **0.12–0.16 µs/call** against **5.4–8.0 µs**
   for fresh never-seen strings of the same shapes (**43–49x**), with no timing
   assertion in the gate. Unit coverage lives in
   [`tests/i18n.test.ts`](../../tests/i18n.test.ts), oracle checker in
   [`scripts/perf/i18n-translate.mjs`](../../scripts/perf/i18n-translate.mjs).

2. **`filterModels` re-normalized every model's text on every keystroke.**
   `filterModels` in `src/renderer/src/lib/model-search.ts` called
   `normalizeModelSearchText` (lowercase plus two regex replaces) on
   `${model.name ?? ''} ${model.id} ${model.provider}` for every model on each
   query. On large provider directories (OpenRouter/multi-provider setups)
   standalone measurement before the change was **0.36 ms at 100 models, 2.98 ms
   at 800 and 6.20 ms at 2,000 per keystroke** — a fifth to a third of a 16.7 ms
   frame budget spent only re-normalizing static labels.

   `modelHaystack` now caches `{ source, haystack }` in a `WeakMap` keyed by the
   model object and reuses `haystack` only when `source` (rebuilt cheaply per
   lookup from the three fields) matches. In-place mutations of `name`, `id` or
   `provider` therefore invalidate themselves without stale results, and
   replaced catalogs stay garbage-collectable. `filterModels` keeps its exact
   result and copy semantics (empty query returns `[...models]`).

   **Gate and tests.** `scripts/perf/model-search.mjs` checks deterministic
   `getModelSearchCacheStats()` counts on 800 and 2,000 model catalogs: the first
   keystroke normalizes exactly `count` haystacks, **14 follow-up keystrokes
   normalize 0** (all hits), 2 in-place field edits trigger **2** re-normalizations
   on the next keystroke and 0 after that, and every result — plus the two in-place
   edit queries and the empty-query copy — equals the pre-change filter logic.
   Warm per-keystroke cost in the script drops from **2.01 → 0.33 ms** at 800
   models and **3.43 → 0.56 ms** at 2,000 models (**~6.1–6.2x**; remaining time is
   the token `includes` scan, not normalization). Unit coverage lives in
   [`tests/renderer-utils.test.ts`](../../tests/renderer-utils.test.ts) and the
   instrument in [`scripts/perf/model-search.mjs`](../../scripts/perf/model-search.mjs).

| reading | before | now |
| --- | --- | --- |
| warm dynamic `zh-CN` repeat (25 000 calls) | 25 000 full pattern runs | **0 uncached misses (25 000 cache hits)** |
| non-dictionary miss vs warm hit per call | ~5.4–8.0 µs fresh / ~1.31 µs short miss | **~0.12–0.16 µs**, exact uncached output |
| cache size under 20 000-string flood | unbounded if cached naively | **<= 4 096 entries and <= 4 000 000 chars**, oversized never stored |
| `filterModels` repeat normalizations (14 keystrokes) | 14 × N model normalizations | **0**, exact reference matches |
| `filterModels` warm keystroke (800 / 2 000 models) | 2.01 / 3.43 ms (in-script uncached) | **0.33 / 0.56 ms** |

## Prompt cache and model time, a real library

Measured on 2026-12-28 over this machine's Pi session store (136 conversations,
12,484 assistant requests) with four untracked instruments in `output/audit/`:
`cache-report.mjs` (hit rate by idle gap and by model), `within-run-gaps.mjs`
(gaps that belong to a run's own tool step), `cache-prefill.mjs` (duration at a
fixed output size), `model-time-tail.mjs` (the shape of `durationMs`).

| reading | value | instrument |
| --- | --- | --- |
| overall prompt-cache hit, 1.016B prompt tokens | **92.2%** (937M read) | `cache-report.mjs` |
| hit after a 5–30 minute idle gap | **58.1%** of 187 requests | `cache-report.mjs` |
| hit after a gap over 30 minutes | **21.8%** of 90 requests | `cache-report.mjs` |
| requests whose gap is inside a run (a tool step of 4+ minutes) | **196**, 6.9M tokens re-prefilled at input price | `within-run-gaps.mjs` |
| priced routes that lost their `promptCache` declaration to a catalog regeneration | **47 restored** (44 priced + 3 evidence-backed unpriced), now self-healing on the launch's `providers:list` | `restore-cache-declarations.mjs`, `tests/providers.test.ts` |
| short-gap fully cold requests with nothing between them (upstream eviction) | **22.3M tokens across 52 sessions**, concentrated 10:00–13:00 local | `prefix-breakage-deep.mjs`, `cold-by-hour.mjs` |
| answers stopped on the output cap by reasoning | **2 of 12 488**; the DeepSeek route's 32 000 cap raised to 65 536 after a gateway probe, warning added in `context-breakdown.ts` | `output-overrun.mjs` |
| model time in calls longer than 5 minutes | **10.5 h of 53.5 h (19.7%) from 34 calls (0.3%)** | `model-time-tail.mjs` |
| the longest single call | **13,228 s**, no output, `stopReason: error` | `model-time-tail.mjs` |
| duration at a fixed 100–500 token answer, by uncached input | **5.34 s** under 2K → **6.67 s** at 2–8K → **13.07 s** over 50K | `cache-prefill.mjs` |

A model call here is generation-bound, not prefill-bound: `durationMs`
correlates with output tokens (0.15, 7.5 ms/token) far more than with uncached
input (0.077, 0.34 ms/token), and a 4,000-token answer has a 61 s median. The
tail is the part the app can act on, and it is not generation at all — 34 calls
of more than five minutes hold a fifth of the accumulated model time, and the
two longest (3.7 h and 2.6 h) produced nothing or a trickle. Pi's own
`httpIdleTimeoutMs` is five minutes and does not catch them because the stream
keeps trickling.

**They are recorded, not aborted.** An answer Pi timed at five minutes or more
is appended as one JSON line to `model-stalls.jsonl` in the app's data
directory (`src/main/pi/model-stalls.ts`, wired at the runtime event stream in
`src/main/ipc.ts`): provider, model, duration, prompt/cache-read/output tokens,
reasoning count, stop reason and a clipped error — never a prompt or a tool
argument. The file is bounded at 1 MB with one rotation, and a write that fails
is swallowed, because a finished answer must never become a failed one. The
record is what a later decision needs; stopping a run would throw away the work
it already did.
