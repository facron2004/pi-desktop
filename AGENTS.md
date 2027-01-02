# AGENTS.md

Rules for agents and humans working in this repository.

## What this is

Pi Desktop is an Electron GUI that drives the [Pi coding agent](https://github.com/earendil-works/pi)
over its RPC protocol. It does **not** reimplement the agent — it is a protocol client.

## Non-negotiables

1. **Never parse the Pi protocol with `readline`.** Pi's JSONL framing splits on `\n`
   only. `U+2028` and `U+2029` are valid inside JSON strings and `readline` treats them
   as line breaks, which corrupts records. Use the byte/`StringDecoder` splitter in
   [`src/main/pi/rpc-client.ts`](src/main/pi/rpc-client.ts).
2. **stdout is protocol, stderr is diagnostics.** Never write to the Pi child's stdout.
3. **Correlate commands by `id`.** Pi processes commands asynchronously; responses do
   not arrive in request order.
4. **The renderer has no Node access.** `contextIsolation: true`, `nodeIntegration: false`.
   Anything the renderer needs goes through the typed bridge in
   [`src/shared/types.ts`](src/shared/types.ts) — including `process.platform`, which
   is not available in the renderer.
5. **Events are the source of truth.** The UI is a projection of Pi's session events
   (`src/renderer/src/lib/thread.ts`). Do not duplicate state that Pi already owns.
6. **Never touch a destroyed window.** Pi keeps emitting records for a moment after
   it is asked to stop, and that can land after the window closed. Accessing
   `window.webContents` on a closed window hangs or throws "Object has been
   destroyed" and kills the main process. Always check `isDestroyed()` first —
   use the `sendToWindow` helper in `src/main/ipc.ts` instead of sending directly.
7. **Answer extension dialogs.** `select`, `confirm`, `input` and `editor` block the
   agent until the client replies with an `extension_ui_response` carrying Pi's own
   request id — mint a new id and Pi waits forever. The answer goes out through
   `runtime:respondUi`; never through `runtime:request`. A `select` is answered on
   the composer it belongs to (see [A blocking question rests on the
   box](#a-blocking-question-rests-on-the-box)); the others are modals.
   A request that carries `timeout` is resolved by Pi on its own without a
   cancel record, so the store keeps its arrival (`extensionUiReceivedAt`) and
   prunes the stale entry shortly after that deadline
   (`extensionUiExpiryTimers`, 300 ms of grace) rather than leaving a modal
   over an app Pi has moved on from. The prune never sends a late
   `respondUi`.
8. **Treat session paths from the renderer as untrusted.** Before hydrating,
   resuming, renaming or removing a session, resolve it inside
   `resolveSessionRoot()` and reject traversal, symlink escapes, non-JSONL
   paths and non-files. Hydration and cold renames consume the same verified
   `FileHandle` they opened with. A path the **walk enumerated itself** is not
   untrusted in that sense: `listSessions` resolves each session folder once and
   checks it is below the root, so a file directly inside it only needs one
   `lstat` and the handle's identity — not the full gate, which cost two
   `realpath`s and a synchronous `canonicalPath` per conversation. A **link**
   inside a folder stays on the full gate, because the folder proof is not a
   proof about what the link points at. The folder's own proof is its dirent: a
   name from the root's `readdir` that says `isDirectory()` is a real directory
   (a link is not one), so the listing enumerates it with no `stat`/`realpath`
   of its own, and its files are keyed as children of its canonical form —
   computed once with `canonicalKnownPath` — rather than by formatting every file
   path (`canonicalChildPath`). The fast path and the counts that hold it are in
   `docs/performance-baseline.md` (a listing keys its rows from the folder it
   enumerated: no per-file path format, no folder `realpath`). **One file is one
   conversation**: a link and its target share a canonical key, so a listing
   keeps one row, and the real file names it — the links are read after the real
   files, because `readdir` order would otherwise decide which name the row
   carries.
9. **Read workspace files through the verified handle.** `fs:read`, text search
   and image previews use `openWorkspaceFile()` and consume its same
   `FileHandle`; never reopen a path after checking it resolves inside the workspace.
   A file outside every registered project is the one other case, and only for
   the Files viewer: the reader named it by its own absolute path (a Pi
   extension under the user's home, a helper under the app's data folder), so
   `readFileForViewer` reads it through `openExternalFile()` — the same bounded
   text read from its own handle, with Windows device names and UNC paths
   refused. A path that belongs to a project the gate refused (a hard link, a
   link that escapes it) is never retried through that door, and a path in
   another registered project still takes the verified `openWorkspaceFile()`
   route.

## Layout

| Path | Role |
|---|---|
| `src/main/` | Electron main process: window, IPC, settings, session index |
| `src/main/pi/` | Pi integration: CLI discovery, RPC client, runtime, one-shot CLI |
| `src/main/window-state.ts` | remembers the size and place of the window |
| `src/main/side-chats.ts` | side-chat bindings: one side session per main conversation |
| `src/renderer/src/components/side-chat/` | the side chat panel: its header, empty state and reference chips (its transcript and composer are the main chat's own) |
| `src/preload/` | `contextBridge` surface — the only renderer↔main channel |
| `src/renderer/` | React UI |
| `src/renderer/src/components/Launcher.tsx` | the palette over the app (`Ctrl+Shift+P`) |
| `src/renderer/src/components/Sidebar.tsx` | the workspace panel: projects and conversations |
| `src/renderer/src/components/TaskPanel.tsx` | the task rail: environment, background tasks, subagents, progress, deliverables |
| `src/renderer/src/lib/task-registry.ts` | one record per shell command: state, lifetime, cross-conversation rows |
| `src/renderer/src/components/CommandsPanel.tsx` | the Commands page: every command's input, output and honest controls |
| `src/renderer/src/lib/session-indicator.ts` | the one mark a conversation row carries |
| `src/renderer/src/lib/project-icons.ts` | the emoji and tint a project can wear |
| `src/shared/types.ts` | Protocol and domain types shared by every layer |
| `scripts/rpc-smoke.mjs` | Spawns the bundled CLI and exercises the RPC commands |
| `scripts/rpc-ui-smoke.mjs` | Round-trips the extension UI dialogs over the wire |

## Commands

```bash
npm run dev         # run with hot reload
npm run build       # production build into out/
npm run typecheck   # must pass before committing
npm run lint        # repo conventions (scripts/lint.mjs) then ESLint
npm run dist        # installers into release/
npm test            # unit suites (tests/run.mjs), a couple of minutes
npm run test:ui     # real renderer against the built app (needs `out/`)
npm run test:e2e    # bundled CLI, a real run, stop mid-run
node scripts/rpc-smoke.mjs "C:/some/project"   # protocol smoke test
node scripts/rpc-ui-smoke.mjs                  # extension UI smoke test
```

## The two linters

**One reads bytes, the other parses the tree, and each owns what it can see.**
`scripts/lint.mjs` (`lint:repo`) is dependency-free on purpose: byte-order marks,
line endings, trailing whitespace, and the rules this file states that are visible
in a line — `readline` in the main process, stdout in `src/main/pi`, Node access in
the renderer. `eslint.config.mjs` (`lint:eslint`) is for everything that needs a
syntax tree: unused bindings, dead assignments, a rethrown error that forgets its
`cause`, a hook called from a callback. `npm run lint` runs both, in that order,
and CI runs it before typecheck. A new rule belongs in whichever half can prove it;
do not grow the shell script into a parser.

Errors fail the build; `react-hooks/exhaustive-deps` is a warning on purpose.
Adding the dependency it asks for changes behaviour, so it is a decision for
whoever touches the effect, not a gate — a warning left on screen is the point.

**The linter's own walk does not follow a directory link.** `scripts/lint.mjs`
reads with `lstat` and skips a symlink, because a test fixture that creates one
(`/.tmp-*` directories do, to prove a workspace escape is refused) left the walk
descending until `npm run lint` stopped finishing at all. A rule that cannot run
is worse than the convention it enforces.
**A name that starts with `use` is a hook to React's rules, whether it is one or
not.** `referenceGeneratedImage` in `ToolCard.tsx` dispatches `pi:enter-image-mode`
and is called from click handlers; it used to be `useGeneratedImageAsReference`,
which made the linter (correctly) refuse the call and readers look for state that
was never there. A plain helper gets a verb.

The ESLint baseline is `recommended` from ESLint and typescript-eslint, with no
type-aware rules yet: `tests/`, `scripts/` and `plugins/` belong to neither
tsconfig, so a project service spanning them would cost more than it catches.
`no-restricted-imports` refuses `readline` by name in `src/main` and `src/preload`,
so the first non-negotiable is enforced at the import, not only in prose.

## Adding a Pi capability

1. Check the upstream docs first: `packages/coding-agent/docs/rpc-commands.md` for
   commands, `json.md` for events.
2. Add the command/event to the shared types.
3. Wire it through `src/main/ipc.ts` → `src/preload/index.ts` → the store.
4. If it changes the conversation, extend the reducer in
   `src/renderer/src/lib/thread.ts` — not the components.
5. Verify with `npm run typecheck` and a real run against the bundled CLI.

## The conversation stream

The transcript is a projection of Pi's events, and the projection is a single
reducer: `lib/thread.ts`. Live events and a replayed session go through the
same code, so a reopened conversation and a running one render identically.
The raw wire shape is handled by `lib/stream-events.ts`: it normalizes every
Pi record into a typed `StreamEvent` carrying `threadId`, `runId`, `turnId`,
`sequence`, `messageId`, `toolCallId` and `status`. `applyEvent` is only the
compatibility door; the projection switch is `applyStreamEvent`. Do not add a
second event switch inside a component. Tool-call message identities are
released when `agent_settled` closes a run; the per-session sequence stays
monotonic across later runs.

What that buys, and what it costs:

- A tool call is **one node**, keyed by `toolCallId`, from the moment the
  model names it (`proposed`) through execution (`running`) to its end
  (`ok` / `error` / `aborted`). A call that never ran stays `proposed` and
  says "not run" — it did not succeed, so it must not look like it did.
- The node keeps the position of its **first appearance**, so parallel tools
  that finish out of order do not reorder the conversation. `patchTool` in
  `lib/thread.ts` is the only writer; it merges a patch rather than
  replacing, which is what stops `tool_execution_start` from wiping the
  arguments `toolcall_end` already delivered.
- A finished tool node (`ok` / `error` / `aborted`) is **terminal**: a late
  `tool_execution_start`, `tool_execution_update` or duplicated `toolcall_end`
  must not turn it back into a spinner or a proposal. Replay creates a
  `proposed` node for a tool call that never produced a `toolResult`, so
  "not run" survives reopening.
- Readable thinking is drawn at the stretch of work it belongs to, not
  collected at the top of the turn: a stretch is the run of assistant work
  between two reader-facing blocks (prose, an image, a notice, the turn's
  end), and every thought inside it joins one `ThinkingBlock` placed in front
  of that stretch's one tool group. A silent run of tool rounds therefore
  reads as one thought row and one folded group, never as an alternation of
  "read · thought · read · thought" down the column, while a turn that speaks
  between its rounds gets its thoughts at the places they were written. The
  row starts collapsed, mounts its body on demand and folds with the process,
  like the tool rows around it. Provider-redacted thinking and signatures stay
  out of the transcript. **Reasoning streams on one reveal cursor, not in dumped
  paragraphs** (`lib/thinking-format.ts` + `hooks/useThinkingReveal.ts`): while
  the row is open and streaming, `useThinkingReveal` paces the whole stretch's
  visible prefix through `advanceReveal`, so a provider handing over several
  paragraphs in one delta flows in over frames instead of landing whole; while
  collapsed its offset stays pinned to the end of the text, so opening the
  disclosure shows everything already written at once and paces only what
  arrives next. The cursor is a **character count**, and the steps come from
  `createThinkingSplitter`, an incremental `splitThinkingParagraphs`: the parts
  the cursor has passed are final, and inside the part it has reached three
  forward-only scans (the blank-line split, the whitespace that ends a block,
  the soft wrap) freeze every finished step by reference, so a frame pays for
  the characters it just revealed and never for the stretch again — the same
  shape as `streaming-markdown.ts`, and for the same reason (a per-frame
  re-split of a 22 000-character stretch cost 12x more; `scripts/perf/
  thinking-split.mjs` holds the gate). The splitter trusts its kept prefix only
  while the parts still start, middle and end the way they did; a part that
  shrank or was replaced restarts the split. Steps split on the model's own
  blank lines and render with
  `white-space: pre-wrap` (single newlines and indentation stay in both the
  layout and `textContent`); only a single paragraph past
  `THINKING_WRAP_MAX_CHARS` soft-wraps at sentence boundaries, with each cut
  chosen inside `[start + minChars, start + maxChars]` — a window whose
  characters have all already arrived — so a step that was drawn never re-wraps
  when more deltas come. Inline marks are only `` `code` ``, `**bold**` and
  `~~strike~~` (never `*italic*`, which mangles globs and `snake_case`), and
  plain segments keep their exact characters. Fenced code blocks are steps of
  their own: their blank lines and indentation are literal, they never
  soft-wrap, and an open fence continues across a part boundary (the join's
  `\n\n` stays literal code) while its separator is included exactly when the
  budget reaches it, so every prefix still matches a fresh split. Bullet and
  numbered lines of a prose step draw as lists with a hanging indent and quiet
  markers (leading indentation nests them); a fenced step draws as the app's
  code block (mono, code scale and surface, no toolbar) and an unclosed fence
  streams as code. The body uses `--text-secondary` at 1.7 leading and keeps
  its scrollbar gutter reserved while it grows, so crossing the cap never
  reflows lines already read. Collapsed, the row is only its
  head: a `Brain` glyph in the same 16px slot as a `ProcessTrail` row rather
  than a bare disclosure arrow, one label on the shared label column, and the
  state caret at the end. There is no preview text beside it; the thoughts
  appear in the `.thinking__body` only after opening. Open, the capped body
  follows the bottom only while the reader stays near it and never fights an
  upward scroll; a settled row opens at its top.
  `tests/thinking-format.test.ts` holds the helpers, the prefix-stability rule,
  the splitter's equivalence to a fresh split at every cut and the wiring.
- `tool_execution_update.partialResult` is the tool's **newest** partial
  result, not an increment. It replaces the previous one; appending it
  repeats the whole output on every update.
- `text_end` and `message_end` are the authority for content. Deltas are
  replaced by them, not added to.
- `agent_end` is not the end of the work: Pi may retry, compact or continue
  on its own. The run only settles on `agent_settled` (with `aborted`
  saying whether the user stopped it), and `markAborted` is what turns
  everything still moving into `aborted` at that moment. A process that dies
  mid-run never writes that record, so `SessionSupervisor` mints one with
  `crashed` on an unexpected exit and the store settles it as `failed`;
  otherwise the run stays open for the rest of the app's life. A stop on an
  already idle run is skipped for the same reason: Pi answers `abort` but
  publishes no settle.
- **A settle is a notification about one run, not a wall against the stream.**
  A live event that arrives after `agent_settled` reopens the run
  (`lib/run-revival.ts`; `handleEvent` asks it before projecting the event):
  the settle described a run that is no longer the one speaking, and the
  alternative was a conversation that showed "Worked for …" while Pi kept
  writing. The reopened run keeps its start clock, clears the old `outcome` /
  `durationMs` and takes `tool_running` for tool activity, `working` otherwise;
  a stop in flight (`phase === 'aborting'`) is never revived, because the
  records it already emitted are not a new run. `tests/run-revival.test.ts`
  pins the reading and the wiring.
- **A reload reattaches to the run Pi is still doing, and never restarts its
  clock.** Pi lives in the main process, so a renderer reload (the crash
  recovery's `loadRenderer()`, a dev HMR rebuild) leaves the agent working
  while the store that timed it is gone. Three rules keep that honest, and
  each one was a visible bug when it was missing: `reviveSettledRun` keeps a
  clock and never invents one (minting "now" made a 20-minute turn re-read
  "Working 12s" after every reload); `lib/run-clock.ts` records the run's wall
  clock per conversation in `sessionStorage` (it survives the reload of the
  same window and dies with the window, like the reload place), the reattach
  turns it back into a monotonic start, and it moves on a draft→file rekey and
  is cleared at the settle; and `refreshState` adopts Pi's own `isStreaming`
  for a conversation whose store run is idle (no outcome, no duration), so the
  transcript, the sidebar spinner and the stop control say a run is going from
  the moment the window is back, not from the next event that happens to
  arrive. An adopted run carries `attached` and no run id: `agent_start` and a
  steer echo must not re-mint it (that is the same run, not a prompt opening
  one), and `sessionMetrics` never pairs the turn's tokens with a window that
  began at the reattach — the 180,820 tok/s a real turn read — so it settles
  with no partial window and the line keeps Pi's per-answer durations.
  `tests/run-clock.test.ts` holds the record, the restored clock and every
  wiring; `tests/session-metrics.test.ts` holds the partial-window refusal.
- The run state lives in the store (`run`, `transport`), not in the thread:
  `runId` / `turnId` are minted by the client because Pi's protocol has
  neither, and `transport` is deliberately separate from the run phase —
  a lost connection is not a failed run.
- Text deltas are folded into the store immediately but **painted once per
  animation frame** (`scheduleItems` in `useAppStore.ts`). The store is the
  truth; the frame is the paint. `drainPending()` runs before anything that
  changes the conversation (session switch, new chat, settle) so a queued
  delta can never land in the wrong session. Adjacent text deltas in one
  pending batch are merged before the reducer, so a fast provider does not
  copy the whole transcript once per token.
  **The first delta of a block is the exception, and it is deliberate**: the
  delta that flips a run into `generating` drains its own conversation's batch
  (`needsPhase` in `handleEvent`, one owner, never the others), because the
  first words must not wait for a frame — the reveal starts from them, and a
  cold start's first paint was a whole frame late without it. Everything after
  that delta stays on the frame, or on the 100 ms hidden timer while the window
  is not visible. `tests/session-concurrency.test.ts` holds both halves (the
  first delta's own paint, then one paint per frame) and that a per-owner drain
  leaves the other conversations queued; the same rule is what
  `challenger-m2`'s 15-session flood measures.
- A long streamed text block is parsed as **finished Markdown chunks plus one
  live tail** (`lib/streaming-markdown.ts`); `StreamingText` renders a finished
  chunk once and re-parses only the tail on the next delta. All chunks share
  one outer `.md` container so block spacing still reads as a single document.
  A fence that is still open is the one tail Markdown cannot bound: no block
  boundary exists inside a fence, so a streamed log or diff would re-parse the
  whole growing block on every frame. Its content is literal, so
  `parseOpenFenceTail` reads the opener (marker length, info string,
  indentation, closing rules) and `OpenFenceBlock` draws the same code block
  `Markdown` would, straight from the text; closing the fence swaps in the
  parsed block with identical markup. Mermaid fences stay on the Markdown path
  because they become a diagram rather than a code block.
- **Three more tails have the same shape, and each one is drawn only when that
  is what Markdown would draw.** A GFM table and a four-space indented block
  have no blank line inside them either, so `parseOpenTableTail` and
  `indentedTailPage` draw them from the text (`OpenTableBlock`, a `<pre>`), and
  a tight **bullet** list is split at a top-level item so only the item being
  written is re-parsed. The refusals are the contract: an **ordered** list is
  never cut (CommonMark ignores a later item's number, so a chunk that starts at
  the next item cannot know what to print — models write `1.` for every item and
  the list restarted at 1 mid-answer), a nested item is never cut (its
  indentation means nothing in a chunk of its own), and a table stays on the
  Markdown path when a cell holds anything Markdown would interpret (emphasis,
  links, code spans, raw HTML, entities, escaped pipes) or when GFM would not
  call it a table (the separator row must have the header's width; a line that
  opens another block ends the table instead of becoming a cell; a row is padded
  or trimmed to the header's width). Cells carry the `align` attribute the
  parsed path emits, not an inline style — `.md th, .md td { text-align: left }`
  overrides the attribute, so a style would show right-aligned columns while
  streaming and left-aligned ones once the block settled.
- **A fast tail is a streaming shape, not an answer shape.** The split leaves
  the last block in the tail whether the answer is running or settled, so the
  table and indented paths are gated on the block still growing (`revealing`):
  a settled reply goes back through `Markdown`, which parses a table's inline
  markup and draws a long indented block whole instead of keeping only its last
  page. The phone gates the same way and passes `streaming` down from the
  message: every phone message goes through that component, so a fast path
  applied to a finished answer would be its final rendering.
- **A tail cache is valid for the string it was built from.** The four shapes
  keep their parse (the fence's opener, the table's finished rows, the indented
  page) and reuse it only when the new tail is strictly longer and starts with
  the old one: head, a middle sample and tail are compared, and an equal-length
  tail is re-parsed rather than trusted. "Same first bytes and same last bytes"
  once served one table's rows for another table of the same length, and a
  closed fence for an open one — the fence case is why a longer tail that opens
  or closes a fence invalidates the kept opener instead of appending to it.
- **A provider that dumps a paragraph in one delta must not paint it in one
  frame.** `StreamingText` keeps a presentation-only cursor (`useRevealedText`
  + `lib/streaming-reveal.ts`) that advances the visible prefix toward the
  store's full text. The cursor is not state the store owns — the store still
  holds the complete text. It advances with `requestAnimationFrame`, stops
  when it catches up, and finishes a short tail after `text_end`/`message_end`
  flip `streaming` false. A final block with more than 2,400 characters still
  queued displays them on the next reveal frame. `prefers-reduced-motion`
  shows the full text immediately, and a block that mounts already settled is
  a history message that is never typed out. The split and the reveal use the
  same visible prefix, so a finished block is never revealed before the text
  that would make it a block has appeared.
- **What a turn changed is its closing statement.** `FileChangeSummary` renders
  only once the turn settles — `turnChanges.length > 0 && !liveTail` in
  `Thread.tsx`. A card that counted the files while the agent was still editing
  read as work that had finished; the tool rows above already show each edit as
  it happens. The head sums the added and removed lines under the file count.
  **View changes** is the one control that opens the review, beside Undo — a
  second link under the count said the same thing. While that preview is
  loading, Undo reads *Previewing undo…* instead of sitting on the same word,
  and confirming it reads *Applying…* until the write finishes.

**A turn's artifacts are the documents and pictures it wrote, not its changed
files.** A settled turn draws `TurnArtifacts` above `FileChangeSummary`, fed by
`artifactsOfTurn`: a successful `write` whose name is a document or a picture
(`isArtifactName` — Markdown, HTML, PDF, text, CSV, office documents, images),
never source the run wrote and never an edited document (a change to an
existing file is the change card's row). **A generated picture is not one of
them**: the transcript draws the picture itself, so listing its file again as
an artifact only repeated the answer — `artifactsOfTurn` leaves
`generate_image` out, and `changedFilePaths` does the same for the rail's
deliverables. This is deliberately **not** the rail's deliverables list — that
one is every file the conversation produced (`deliverablesOfTurn`) — and not
the change card, which lists what the turn wrote or edited. Each artifact is a
card of its own — the list carries no section head, no label and no count
above it: a preview frame, the name and `FORMAT · size`, then the
`ArrowUpRight` that names the door. The frame holds
the artifact itself — a picture fitted whole with `object-fit: contain`, or the
top of a document's own rendering (`turn-artifacts__page`: Markdown typeset at
its own size and scaled into the frame, other text as lines), inert so a link
inside the preview is never a control inside the row's button; a spinner shows
while it reads and a broken-image or file-type mark if it cannot. The size is
`fs:fileSize` — the same workspace/external doors as the Files read, answering
`stats.size` without the bytes, so a 400 MB PDF costs a stat rather than a
read. A press opens the file in the right panel (`openProducedFile`) — a
picture in Canvas with that picture imported, a document in the Files viewer
where Markdown is rendered — and the card is a glance, not a second viewer.
`tests/file-change-summary.test.ts` holds the filter, the cards, the opener and
the placement; `tests/task-panel.test.ts` holds the projection, the name set
and the generated-picture exclusion, and `tests/fs-read.test.ts` the size door.

**Undo is a preview of the whole turn, not a per-file checkout.** The turn card
used to revert each file with `git checkout HEAD --`, which discarded the
reader's own edits in the same file and said nothing until it had already
written. The task-modes extension now records undo evidence beside the tool
result: before a top-level built-in `edit`/`write` runs it reads the file
through a bounded, `realpath`-checked handle, and on success it re-reads the
file and attaches `details.desktopUndo = { path, before, after, editPatch? }`
(an `edit` must reproduce `after` from `before` with its own patch; a `write`
must equal the content it was given). Recording skips symlinks, hard links,
`.git` paths, non-UTF-8 files, overlapping edits and a missing record, and is
bounded to 128 KB per file and 768 KB per turn. `git:undoTurn` (`undoTurn` in
`src/main/git.ts`) is a read-only preview first: each file's recorded
after→current delta and after→before inverse are merged in the coordinate space
of Pi's result, so the turn is reverted while earlier and later non-overlapping
edits stay; a new file is removed, CRLF is preserved and the index is not
touched. Any overlap, a created file whose content moved, or a discontinuous
record makes the whole turn a conflict — nothing is written. The confirmation
carries the per-file diffs, reads *Applying…* while it writes, and a stale
revision refuses with a prompt to preview again. `ConfirmDialog`'s
`confirmBusy`/`confirmDisabled`/nullable `confirmLabel` and its children slot
exist for this dialog and for the hunk/file revert confirmations, which keep
their question up reading *Reverting…* until git answers. `tests/turn-undo.test.ts`
drives preview, merge, conflict, stale, deletion, CRLF, nested-workspace and
payload limits against real repositories; `tests/file-change-summary.test.ts`
holds the card's single View changes control and the busy labels.

Tool rows are compact by design: icon, verb, object, state, duration — 32–40
pixels. A compact row begins with that glyph and carries **no disclosure caret
in front of it**: the row and its target are the disclosure, and a leading 13px
chevron pushed every line one mark right of the work it named. Everything else
(arguments, output, diff) is behind the row's own toggle. The
registry is `lib/tool-renderers.ts`; an unknown tool still gets a card,
because an MCP server or a project extension is a normal outcome, not a
reason to drop a call from the stream.

**A command row's two faces share one baseline, and its glyph shares their
line.** The verb ("Ran command") is the UI face and the command is the mono
one, both 13px on the same 18.57px line box. The verb sits on the row's
baseline (`.tool-link__verb`), but the target was centre-aligned, and a
centred mono box lands its baseline about 1.7px lower — the mono face's ascent
is smaller — so the command name hung below the words that introduce it.
`.tool-link__target` therefore takes `align-self: baseline` too, and the whole
row (verb, command, duration) reads on one line. The row's 24px control then
became the trap: a baseline group hugs the top of its line, so the text sat
2.7px above the control's centre while the leading glyph — centred in the same
line — sat low against it, its bottom on the baseline. `.tool-link__toggle`
therefore spends the leftover height as symmetric `padding-block`, leaving the
line box as its content, and the glyph centres with the text. Measured with
`output/audit/check-command-baseline.mjs` (baselines within 0.5px, glyph and
verb centres within 0.5px); `tests/ux-visual-wave2.test.ts` holds both
declarations.

**A reopened conversation's bridge copy is not the stream.** A tool result's
recorded output is most of a conversation's bytes — on the real library 98–99 %
of a 23 MB hydration payload, including a `computer` screenshot stored twice and
a subagent's child transcripts in `details.results[].messages` — and the
transcript shows it only when the reader opens the row. Hydration therefore
carries a preview: the first 16 KB of a tool result's text, no duplicated image
block, no screenshot over 16 KB, and no child transcript.
`ToolResultPanel` fetches the rest through `sessions:toolOutputs` when the row is
opened (not only when "show more" is pressed — a screenshot-only row has no such
control), and the subagent stage asks for the same row when the reader opens a
task; the store patches the same item (`result`, `details`) so the row fills in
where it stands. **Rows that open together share one read**: the store collects
the ids of a conversation for 40 ms and sends them as one batch, because the
rows' text lives in the same file and a read per row made a reopened
conversation with several expanded rows pay for each one (16 rows on the largest
real conversation: 1.5 s of reads against 191 ms). `getToolOutputStats()` counts
the two things separately: `calls` is the request (one per row, one per batch —
the regression the gate refuses) and `scans` the physical passes over the file,
which is one for a tail-window hit and two when the read falls back to the head
for an id it did not find. **Live events are never
shortened**: the stream is the conversation's truth, and this is only the copy a
*reopened* conversation is given. `markTruncatedToolOutputs` in
`lib/thread.ts` carries the mark; `scripts/perf/hydrate-payload.mjs` and
`scripts/perf/tool-output-batch.mjs` hold the counts in the gate.

**A diff shows many lines, but its line links are one keyboard column.** When
`onOpenLine` is set — an edit tool card, and the Inspector's change preview —
every line number is a link to the file. A Tab stop on each of them made an
80-line edit cost 160 presses of Tab before the reader reached the next control;
`output/audit/check-diff-tabs.mjs` measures it (160 gutters, 160 tabbable, the
arrow keys do nothing). Only the first line of each block is in the Tab order;
Up/Down/Home/End walk that block through `lib/row-nav.ts`, Enter or Space still
opens the file, and the roving stop moves on the DOM node so a stream update does
not reset the reader's place. In split mode a row shows two line numbers, and
only the **new** side belongs to the column — the old side is click-only, because
the line it names no longer exists — so Down moves one row at a time instead of
stopping twice per row. The same audit now reads one tabbable gutter,
`arrowMoved: true`, and a split step that lands on the next row (`arrowSameRow:
false`).

**A diff fits its column; a sideways scrollbar is not how a long line is read.**
The block used to size to its widest line (`width: max-content`), so one long
line made the whole diff that wide — and the diff's own horizontal scrollbar
sat at the bottom of the file, thousands of rows below where the reader was, so
reaching the start of a line meant scrolling to the end of the diff first. The
number column stays where it is and the code column wraps instead (`pre-wrap` +
`break-word`, with `min-width: 0` on the row and the code so an unbreakable
token cannot hold the row open). Split mode shares the width the same way
(`minmax(0, 1fr)` per side, each side's code wrapping) instead of keeping two
280px columns behind a sideways scroll. `tests/ux-core-wave3.test.ts` holds both
modes.

**A hunk's floating actions belong to the hunk, not to the whole block.**
`.diff__hunk-actions` rests at opacity 0 and is revealed by hovering the block
or by focusing one of its own buttons (`:focus-within` on the actions). It
used to reveal on `:focus-within` of the whole block, so merely focusing a line
link flashed a copy/revert bar over the first line the reader was walking.
Measured with `output/audit/check-hunk-focus.mjs`: rest 0, line-link focus 0,
copy-button focus 1. `tests/diff-fold.test.ts` holds the selector to the
actions themselves and refuses the block-wide one. Confirming a hunk revert,
or a whole-file revert on the Review page, keeps that question up until the
write finishes: the button reads *Reverting…*, and Cancel, Escape and the
backdrop do not dismiss it while the write is in flight.

**A failed diff read offers a retry, and the retry forgets the failure.** A
diff is cached under the signature it was read from, so a failure was sticky:
selecting the same file again — or coming back to it — showed the same notice
without asking git, and the only way out was the header's whole-tree refresh.
The error state (and a `diff.error` reported by git for that file) carries a
`Try again` button that drops that one cache entry, and the read effect asks
again under the same tree reading; the header's Refresh still re-reads
everything. The working-tree error's own retry stays on screen while that
refresh runs, and the button reads *Retrying…* until the new reading arrives.
`tests/diff-fold.test.ts` pins the button, the entry drop and the
prop that wires them.

**The Review page is a panel tab of its own.** The embedded Inspector draws
`embedded ? null` where its header would be, so the drawer tabs (Changes, Files,
Review) are not on screen inside the side panel — a drawer tab with no panel
view is therefore unreachable. Review was in that state: the page existed, its
hunk actions and retry had tests, and nothing could open it. It is now
`{ view: 'review' }` in the panel's tool list, and `App` maps that view to
`initialTab="review"` and renders the Inspector for it. A folder that is not a
git repository still opens the page and says what it needs. Staging or
unstaging closes the menu that started it, so the More actions button reads
*Staging…* or *Unstaging…* until git answers. Refreshing the tree and copying
a patch use the same button, reading *Refreshing…* or *Copying…*. The layout
button, on Review and on the Changes pane, stays on the current arrangement
and reads *Updating…* until the settings file answers. Pinned in
`tests/diff-fold.test.ts`; `output/audit/check-diff-retry.mjs` opens the page
under a repository and finds both changed files and a painted diff.

**A drawer tab must have a panel view, and must not duplicate one.** The same
rule retired the Inspector's **Browser** and **Images** tabs: both rendered the
very components the panel already shows as pages of their own, so inside the
panel they were a second, unreachable copy of the same screens. The drawer now
carries only Changes, Files and Review; everything else is the panel's page.
The standalone Images page has since retired too: Canvas is the one picture
surface, `ProjectPictures.tsx` keeps the project strip it shares, and a
produced picture opens Canvas through `{ tab: 'canvas', image }` and is
imported there. The Images page, its View-menu row and the `open-images` chord
are gone. `tests/diff-fold.test.ts` holds the tab union to those three;
`tests/tab-focus.test.ts` holds the stylesheet imports.

**A page that did not load says which page and why, and offers a retry.** The
Browser pane used to print only "That page did not load": no URL, no reason,
no control. `did-fail-load` now carries `validatedURL` and `errorDescription`
(the `ERR_` prefix is dropped so the code reads as something to search for), the
note lists both beside a `Try again` that reloads the view, and a rejected
`loadURL` keeps the event's reason instead of overwriting it. A failed
**subframe** (`isMainFrame === false`) and a superseded navigation
(`errorCode === -3`) are not page failures and are ignored. Measured with
`output/audit/check-browser-failure.mjs` against `http://127.0.0.1:1/`: the line
reads `UNSAFE_PORT http://127.0.0.1:1/` and the retry fires a second failed
load.

**An empty browser says what the bar is for.** The view starts at `about:blank`
with an address bar and nothing else, which read as a page that had failed
silently. A status hint (`browser-pane__hint`, `pointer-events: none` so it
cannot swallow a click meant for the page) says *Type an address above to open a
page.*, and it goes away the moment a page loads — or a failure takes its place.
Measured with `output/audit/check-browser-hint.mjs` against a page served on a
local port: `hintShownAtStart: true`, that text, `hintGoneAfterLoad: true` with
`loadedUrl` equal to the served page, and after a refused port
`failureNoteShown: true` with `hintAfterFailure: false`.
`tests/diff-fold.test.ts` holds the markup and the `!loaded && !failure` guard.

**The browser bar carries a browser's small vocabulary.** `resolveBrowserInput`
(`BrowserView.tsx`) turns what a reader types into an address: a bare host, a
`:port` shorthand, localhost or an IPv4 literal gain `http://`, while a query or
hash stays attached; an address that cannot be made safe is refused instead of
navigating the guest to nothing. Zoom in/out/reset (`Ctrl`+`=`, `-`, `0`, and
the bar's controls), stop loading while a page is in flight, and copy the URL
are the rest of it. A `target="_blank"` link or `window.open` on an allowed
http(s) URL opens **in the same view** instead of being denied into silence,
and a focused guest forwards the app's chords (Ctrl+L to the address bar, Ctrl+R
reload, Ctrl+B sidebar, Ctrl+` terminal, Ctrl+, settings, Ctrl+Shift+P palette,
zoom keys) to the shell through `pi.browser.onShortcut`, so a page under the
pointer cannot trap the keyboard.
`tests/ux-term-browser-wave4.test.ts` and `tests/webview-policy.test.ts` hold
the resolver, the popup rule and the shortcut table.

**An HTML preview is a document of its own, not a `srcdoc` frame.** The Files
viewer renders `.html` as a page, and it used to hand the text to an
`<iframe srcdoc>`. That frame could never run the page: `srcdoc` is a
**local-scheme** document, so it inherits the policy of the document that
embedded it, and the app shell's policy is `script-src 'self'`
(`src/renderer/index.html`). Every inline `<script>` of a previewed page was
blocked by the app's own CSP — the page painted, its controls did nothing, and
the same file ran in Chrome, where no such policy applies. Nothing inside the
frame can relax an inherited policy, so the document gets an address:
`pi-preview://preview/<token>/`, served by `src/main/html-preview.ts` from the
bytes `fs:previewUrl` read through the viewer's own gate (`fs:read`'s workspace
and external doors, the same refusals). The store keeps the last eight
documents at most and each read registers a new token, so a refresh shows what
the file says now and an old address 404s; only the document is answered —
a relative asset resolves under its folder and is refused by name, which is the
same reach a `srcdoc` frame had. The frame keeps
`sandbox="allow-scripts allow-forms"` (an opaque origin, so a page cannot read
the app) and `frame-src` names the scheme; `registerSchemesAsPrivileged` has to
run before `app` is ready, so it is module work in `app-main.ts`, not a step of
`start()`. Measured with `output/audit/check-html-preview.mjs`, which opens a
page whose script posts to its parent and animates on
`requestAnimationFrame`: before the change the frame was `srcDoc`-only with
`scriptRan: false` and `framesRan: 0`; after it the frame is
`pi-preview://…` with `scriptRan: true` and `framesRan` in the high tens.
`tests/html-preview.test.ts` holds the store, the address rules and the wiring.

**The stylesheet a surface needs is part of its audit.** The accessibility probe
now walks the Browser page too (it reads zero on every check: unnamed controls,
unlabeled fields, broken ARIA references, duplicate ids, missing alt, low
contrast, listbox/combobox semantics, focus inside `aria-hidden`), and it asks
the canary `.browser-bar` to compute `display: flex`. A page can be present,
labelled, keyboard-complete and still run completely unstyled — that is exactly
how it ran — and no ARIA check would notice. The sweep for orphaned
stylesheets has no other hit: `startup.css` and `tokens.css` look unimported but
are linked from `index.html` for the screen that paints before React.

A row in the stream is a link, not a card, so it carries no surface of its
own: the pointer must not paint a gray band across the column. The hover
surface belongs to a card. The lock is
`.tool.tool--link:hover, .tool.tool--link:focus-within` in
`styles/conversation-stream.css`: its specificity (0,3,0) outranks any
`.tool:hover` a later stylesheet adds, and it repaints the link transparent. A
new card hover rule must exclude links itself —
`.tool:hover:not(.tool--link)` — because `.tool--link:hover` on its own is a
lower weight than `.tool:hover` plus whatever else that rule carries.

The stream's leaf components live in `components/conversation/`:
`AssistantMessage` owns process segmentation, `StreamingText` owns the reply
document, `ToolResultPanel`/`CommandOutput`/`LogOutput` own expandable output,
`FileChangeRow`/`RunSummary`/`ErrorNotice` own their rows. Long output is
paged by lines (200 per page) — never render a whole build log at once.

`RunSummary` is the completed turn's summary row (label, duration, chevron),
not a divider at the end. It sits under the turn's reader messages — the prompt
and every interjection that arrived before the response — from `.turn__head`,
heading the answer: the reader reads their own words first, then how long the
run took and what it did. `AssistantMessage` takes it as a `head` row and emits
it after the leading interjections and before the agent's first visible row, so
it never splits the reader's messages; a promptless Goal Mode round leads with
it. The reading still describes the whole run — the prompt, every interjection
and the answer. Its chevron
folds the tool/thinking process; the answer stays visible. `AssistantMessage` receives `processOpen` so hiding the process
never hides the reply. Retry and compaction notices fold with the tools, and a
notice is drawn where it arrived: `noticeSlots` in `lib/turns.ts` puts it in
front of the answer that followed it, because the turn's own arrays lost that
position and a successful retry otherwise sat at the bottom of a growing turn
long after it happened. The
reason a run failed stays below its summary, including when the process is
folded. With auto-fold enabled, opening a failed run shows its group summaries
first. Each group can then be expanded to inspect the individual tool results.
The same default decides the turn itself: a settled turn folds its whole
process — commentary, tool groups and thinking — so what remains is the answer,
the run summary and one caption. `TurnActivity` wears the batch's tone glyph and
the same verb phrase a group head uses ("Edited file · Ran command", from
`activityHeadline` in `ToolGroup.tsx`), so a folded answer still says what the
agent did. It is a caption, not a second disclosure: the summary's chevron is
the only toggle, the caption adds no Tab stop, and it is drawn only while the
process is folded (`processVisible` false) — an open or live turn shows the real
rows instead. A failure reason keeps its place directly under the summary, so
the caption follows the reason rather than pushing it down. Both stay in the
turn's head with the summary, because the head is where the turn's outcome is
read; `tests/ux-visual-wave2.test.ts` pins the head under the reader's messages
and above the answer. Only the reader's
own toggle outranks the default, and a live turn is always open. `tests/ux-visual-wave2.test.ts` holds the caption's stylesheet
and its non-disclosure shape; `tests/ui-regressions.mjs` measures the painted
result (the caption is present and folded, gone when the process opens, and back
when it folds again).

**A live run belongs to the turn that holds its prompt, not to the last turn.**
`agent_start` mints the run id before Pi echoes the prompt that opened it, and
on a cold start (a saved conversation resumed with `--session`, Pi's whole boot
in front of the first request) that gap lasts seconds. `Thread` used to key the
live summary and the live tail on "the last turn" alone, so for that whole wait
the previous answer wore *Preparing request…*, unfolded its process (a long
turn's tool rows appeared and vanished), lost its model/token footer with the
copy and fork actions (the `replySettled` half), and a rate-limit failure lost
its reason to the generic notice — then everything snapped back the moment the
prompt landed. The footer and the failure reason now use the same ownership
test (`!liveTail` rather than "not settled", `runIsThisTurns` before
suppressing a rate-limit sentence). `runWorksInTurn` in `lib/turns.ts` answers for
one turn: a run with an id belongs to the turn whose prompt, Goal round,
interjection, answer, tool or notice carries it, while `run.awaitingPrompt`
(the window between send and Pi's echo — the whole cold boot, and a stop or
crash in it) belongs to no turn, so the previous answer keeps its own reading.
Every id-less run outside that window (an inline `!` command, a revived store
state) keeps the last-turn reading the transcript always had.
Both `liveOutcome` and `liveTail` require it; the standalone `RunStatusRow`
below the transcript (the one an empty conversation already shows) says the
request is on its way until a turn owns it.
`tests/turns.test.ts` holds the ownership rule and `tests/run-state.test.ts`
the wiring.

**The summary's arrow sits on the text's optical centre.** The row is a flex
line (`align-items: center`), and an SVG box centred on that line centres on the
line box's middle; CJK ink draws a little above that middle — measured in the
real renderer, the chevron's ink centre sat 0.5–1 physical px below 用时's — so
the arrow read low beside the duration. The chevron and the row's state glyph
take the same font-relative shift (`translateY(-0.06em)`), and the open state
composes it with the turn (`translateY(-0.06em) rotate(90deg)`) instead of
replacing the transform with a bare rotation. `tests/ux-visual-wave2.test.ts`
holds the three declarations; `output/audit/probe-run-summary-alignment.mjs`
prints the row's boxes and ink centres.

**An error notice is a margin rule, not a report.** A failure is marked the way
a failed tool row is marked: a 2px `--status-danger` rule in the margin, the
message in `--text-secondary`, and the state word in the danger ink. The row
under a failed answer carries no glyph and no surface of its own — the
`RunSummary` directly above already says "Failed" in danger ink with its 12px
mark, so a second glyph and a red wash said it three times before the reason.
The conversation-level `ThreadErrorBanner` is the same row one altitude down:
the same 2px rule, one `--border-subtle` hairline above it (scoped to
`.thread__inner`, so the welcome copy never draws a rule with nothing above it),
a 16px danger glyph because there is no summary above it, the message in
reading ink and the recovery pair. The failed summary's state word stays danger
even when a duration follows it; the duration is `--text-tertiary`, and hovering
the fold cannot grey the verdict. The old red-soft card is gone: it painted a
paragraph red on red, made a one-line error a pill and a paragraph a full-width
slab, and repeated the danger glyph under the summary. A provider failure is
often a paragraph, so the inline row and the banner are both clamped to two
lines (`-webkit-line-clamp: 2`) and keep the whole message in their tooltip;
neither carries a copy button or a Side Chat diagnosis — those were removed,
because a row that grows past two lines pushes the answer it belongs to off the
screen — and the message is still one click away by selecting it, or in the
side-chat panel the reader opens themselves. What the banner does carry is
**recovery**, not reading material: `Try again` (restart the conversation's Pi,
the same door the composer's own restart button opens) offered while there is no
live run to stop — the process failed, the transport is gone, or the run settled
with the error still on screen — and `Dismiss`; both are quiet controls (the
retry is an accent label, not a filled chip). A retry notice is a progress line,
not a failure row, and the failure rules exclude it. The banner's layout lives
in `global.css`, not in the side chat's stylesheet the main thread happened to
load. The welcome screen renders the same `ThreadErrorBanner` instead of a
second copy of its markup; a control that changes the thing it is about
(starts the retry) stays mounted and disables instead of disappearing under the
keyboard. While that restart is in flight the label reads *Restarting…* — the
banner and the composer's own restart button — so a press that landed does not
keep saying *Try again*; idle still says *Try again*. `tests/ui-regressions.mjs` measures the painted result (transparent
fill, 2px gutter, no radius, the full column, the banner's one glyph, the
failed summary's danger word, and the retry notice still inline), and
`tests/failure-notice-wave39.test.ts` holds the declarations.

**A failed startup offers Try again.** The welcome screen's error banner carries
a `Try again` button beside Dismiss; it calls `bootstrap()` again. A retry clears
the old error before the new attempt, and the startup's existing
`unsubscribeRuntime` cleanup runs before the new runtime listeners are installed,
so a half-built start cannot stack a second set of subscriptions.

**A reply is copied from its own row, as Markdown.** The response actions under
a settled answer carry one 20px copy control (`assistant__copy`), revealed on
hover or keyboard focus like the user message's actions. It writes
`replyMarkdownOf(turn)` from `lib/turns.ts`, which starts where `replyStartOf`
starts: progress commentary before the last tool call is not part of the
answer and is not copied. The painted text would lose its code fences, so copy
the source text and never `textContent`. A turn that stopped before writing a
reply copies what it did write, and an image-only reply has no copy control
because its data is not a sentence — the picture is saved from its own card.
The launcher's *Copy the last answer* / *Copy the whole conversation* commands
remain the whole-conversation doors; they are not a second implementation of
this button.

**The reader's own message is Codex's compact bubble, not an accented card.**
`.user-msg__bubble` is a neutral fixed-gray surface (`--bubble-surface`: #f3f3f3
light / #414141 dark), borderless, a uniform `--bubble-radius` (16px) with an
18px line box (`--leading-user`), capped at 456px. It used to wear
`--accent-soft` with a subtle border, a squared inner corner and the reply's
22.75px leading, so the prompt read as a tinted panel competing with the answer.
`tests/ux-visual-wave2.test.ts` holds the tokens and declarations;
`tests/ui-regressions.mjs` measures the painted bubble (no border, a 16px
radius, the fixed-gray surface, the 18px line box and the 456px cap). The cap
belongs to the bubble: the picture strip inside it is a bounded thumbnail, so a
screenshot never widens the prompt.

**A long prompt keeps a fixed height, and the rest is one control away.** A
pasted PRD used to render in full, so the bubble alone could push the answer it
belongs to — and the composer — off the screen. The prompt body
(`.user-msg__body`, the Markdown only; attachments and the action row stay
visible) clamps to `USER_PROMPT_FOLD_LINES` (16) line boxes of `--leading-user`
— a line count written inline as `--user-msg-fold-lines`, so a font-scale preset
keeps the same number of visible lines — and the cut fades into the bubble's
floor. `Show more` / `Show less` (`user-msg__fold`, a 24px target inside the
bubble) gives the prompt its full height back; the expansion is a view
preference in `lib/view-state.ts` (`readMessageOpen` / `writeMessageOpen`),
keyed by conversation and message, so a remount keeps it. The component measures
the `.md` box against the line cap with a `ResizeObserver` (`lib/user-prompt-
fold.ts` owns the arithmetic) and draws the control only when the content really
overflows; a reading that cannot be taken never folds, because a clipped prompt
with no way back is the one failure this control must not have. The in-place
editor is never clamped — it keeps its own 50vh box. Measured in the real
renderer against a 1 389px prompt: the body is **288px** (16 × 18px) with
`overflow: hidden`, the fade on, and `Show more`; pressing it reads 1 389px
with `Show less` and no fade, and pressing again returns to 288px.
`tests/renderer-utils.test.ts` holds the line arithmetic (including the
font-scale case and the unusable-reading refusal), `tests/view-state.test.ts`
holds the per-conversation expansion, and `tests/ux-visual-wave2.test.ts` holds
the stylesheet and the wiring.

**Editing a sent prompt happens in place.** The pencil on a prompt turns its
bubble into the prompt's own editor (`user-msg__editor` in `MessageItem.tsx`):
the text, Cancel, and Send, caret at the end. Nothing in the session moves while
it is open — Cancel (or Escape) puts the message back untouched. While the send is in flight the button reads *Sending…*, and Cancel and Escape do not close the editor out from under that write. That is the
point: the old flow rewound the branch on the pencil press and moved the prompt
to the composer, so a mistaken click hid every later message before the reader
had decided anything. Send (or the reader's send chord — Enter by default, or
Ctrl/Cmd+Enter when that is the configured send shortcut; Shift+Enter writes a
line) calls `submitMessageEdit`: the session tree rewinds to before the prompt
and the edited text is sent on that same session as its next turn. An empty
edit is refused before the rewind, and a send that fails after it leaves the
text in the composer rather than dropping it. The recall-into-composer door
still exists as `editMessageFrom` (and its undo window), but the transcript no
longer uses it. `tests/ux-chat-wave1.test.ts` holds the editor's markup and the
wiring; `tests/session-concurrency.test.ts` holds the send, the empty refusal
and the failed-send fallback.

**A picture the reader sent is shown as the picture.** `.user-msg__images` in
`MessageItem.tsx` draws the attachment itself through `ImageButton` — the click
still opens the lightbox — instead of a mark standing in for it. The mark was a
24px icon that said only "an image is attached somewhere", so a prompt that was
mostly a screenshot read as a broken picture. The thumbnail is bounded: one
picture fills the bubble's width up to a 220px height cap (`data-count='1'`, so
the picture and the bubble are the same width), several become 104px square
tiles with `object-fit: cover`, and the bubble's 456px cap still holds the strip.
The bounds are the contract — the mark existed because a pasted screenshot at
190px pushed the text it belonged to off the screen, so a thumbnail larger than
the box is a regression, not a bigger picture. `tests/ux-visual-wave2.test.ts` holds the declarations and
`tests/ui-regressions.mjs` measures the painted attachment (a real `<img>`,
wider than 40px and no larger than the box, with no icon in its place, and the
click still opens the preview).

**An interjection is not a queued prompt, and it is not another round.** Pi's
`steer` behavior holds a message sent during a run and hands it to the agent
after the current turn's tool calls, before the next model call — so the reader
who types into a working conversation expects to see their words *in that
conversation*, not parked above the box. `sendPrompt` therefore writes the
bubble into the transcript the moment the reader sends against an open run,
marked `pending` + `steering` — **not** when Pi answers `disposition: 'queued'`:
Pi defers a prompt while an `agent_settled` handler runs (a throttle retry
sleeps there for minutes), and a message that shows only after that answer sits
in neither the box nor the transcript while the reader watches. Pi's later
`message_start` replaces the bubble through `findPendingUser` instead of adding
a second copy. A settle keeps it: Pi's steering queue survives an abort and a
failed attempt, and the next run polls it before its first request, so
`dropUndeliveredSteers` removes the bubble only on a **crashed** settle — the
one death that takes the queue with it; the app's own stop empties the queue
through `clear_queue` and clears the bubble there. The composer's queue card (`composer__queue`)
lists **follow-ups only**: those genuinely wait for the run to end, while a
steering message is already handed over. Discarding that queue keeps the
question up and reads *Discarding…* until Pi drops it; recalling the same
messages into the editor names that button *Recalling…* for the same wait. `MessageItem` keeps a held interjection
looking sent (its clock, no "Waiting to send", no dimming).
**The box empties when the reader's words are on screen, not when Pi answers.**
`submitComposerDraft` hands `editableComposerDraft` the empty next draft for
both surfaces — an idle send paints its bubble, a steer paints an interjection —
and that box is shown only while the exact submitted revision stands in the
transcript. A Side Chat prompt waits behind the working-folder gate like a main
one, and the supervisor answers `prompt` only once that folder is free, so the
box used to hold the words Pi would not receive for minutes while the bubble sat
right above it. The record is read through `submittingDraftFor`, because the
first Side Chat prompt is what brings its thread into being: the identity that
existed at the press is the key it was written under.
`lib/turns.ts` folds `steering` user items into the turn they interrupted, and
`lib/session-metrics.ts` counts rounds the same way: `turnCount` skips steering
items and counts the prompts the transcript shows, so the usage line does not go
from "1 轮" to "2 轮" because the reader said one extra thing. The turn rail's
ticks and this count are the same number by construction. **A steering prompt
with no turn above it is that turn**, not a fold: the first prompt of a Side
Chat goes out as a `steer` and the store paints its bubble while the runtime is
still starting, so nothing on screen can hold it — `leadingSteeringCount` counts
it, and the fallback subtracts only the steers a counted turn actually folds.
Before that, one prompt was counted twice as "not a round" and the usage line of
a conversation that had just run forty tool calls read **"0 轮"**. A complete
transcript that shows a finished answer never reads zero either: the answer is
proof a round ran, even when no item carries its prompt. Pi's own
`userMessages` is only the source when the transcript is a bounded tail
(`historyTruncated`): it walks every entry in the session tree, so an edited-away
prompt or a fork still counts there — a four-prompt conversation read "6 轮"
beside a four-tick rail — and the delivered steering items the tail can see are
subtracted from it. Steps follow the same scope: the transcript's tool calls for
the branch, Pi's file-wide `toolCalls` only for a bounded tail.
The settle-time timing records are keyed by the same anchors: `runUser` and its
ordinal are taken from the settled transcript, so a reopened turn finds its
"Worked for" duration and its generation window.
`tests/session-concurrency.test.ts` holds the bubble, the echo and the
undelivered case; `tests/session-metrics.test.ts` holds the round count (delivered,
held and a second real prompt); `tests/ux-chat-wave1.test.ts` holds the composer
and bubble markup.

**A run writes down where it began, because disk alone cannot tell a prompt from
an interjection.** Hydration reads a user record after a `toolResult` as an
interjection — that is what a delivered steer looks like in Pi's session. But a
run that ended on a tool result (Goal Mode's finish tool, a rejected plan, a
stop before the next answer) makes the reader's *next prompt* look identical,
and reopening such a conversation folded that prompt into the finished turn:
two prompts under one summary, one rail tick, and the old answer turned into
commentary by `replyStartOf` once the new run called a tool. The generated
task-modes extension therefore appends `pi-desktop-run-start` at `agent_start`,
before Pi persists the run's prompt. `messagesFromBranch` keeps it in the
projection (it renders nothing) and `itemsFromMessages`' adjacency check sees a
custom record instead of a tool result, so the prompt opens its own turn.
Sessions written before the marker keep the old reading, and the compression of
that history is unchanged. `tests/task-modes.test.ts` holds the write,
`tests/session-fixture.test.ts` the projection and `tests/hydration-merge.test.ts`
both readings.

**A prompt carries its own moment, and only once.** The prompt row prints its
own clock (`user-msg__time` in `MessageItem.tsx`, `formatClock` with the dated
form for an older turn), and that row is the transcript's day marker. A
`turn__stamp` used to print the same moment a second time, right-aligned above
the prompt — two dates one above the other for one message — so it was retired;
do not bring it back as a second marker. A round that continues the same run
(`roundBreak`, no user message) carries no clock of its own, because there is no
prompt to carry it. `tests/ux-visual-wave2.test.ts` holds the absence (no
`turn__stamp` rule, no stamp in the thread, the row's clock still there) and
`tests/ui-regressions.mjs` measures the painted result (no stamp above the
prompt, the row's clock non-empty and inside its own message); the date format
itself is held by `tests/renderer-utils.test.ts` and `tests/ux-state-wave3.test.ts`.
**The clock is formatted by one cached `Intl.DateTimeFormat`, not by one per
message.** `format.ts` keeps a formatter per locale and shape, because
`Date#toLocaleTimeString` and its siblings construct a throwaway one on every
call: a 400-turn remount spent **131 ms** of its ~1 s inside `formatClock`, and
the same remount measures **699 ms** now. The strings do not change —
`toLocale*` is specified as exactly that construction and format — and
`tests/renderer-utils.test.ts` compares the cached reading with the spec call
in both languages. **Every** format in the renderer and the phone goes through
[`src/renderer/src/lib/intl.ts`](src/renderer/src/lib/intl.ts) — one
formatter per locale and shape, never one per call — and `scripts/lint.mjs`
refuses `new Intl.DateTimeFormat`/`Intl.NumberFormat` or a `toLocale*String` call
outside it. That sweep found a real bug: `Intl.DateTimeFormat(locale, {})` is
date-only, unlike `toLocaleString()`, so the spelled-out shape is what keeps a
scheduled task's clock. `scripts/perf/format-clock.mjs` holds the shape: the
formatters a cold run builds (9 — one per locale and shape; 0 means the cache
is gone), the time a call costs, the four formats compared with the `toLocale*`
calls they replaced, and a settings page's rows (3 formatters and 36x for 607
values).

**A settled answer is parsed once, not once per render.** `react-markdown`
parses inside its own render, so every re-render of a reply parsed it again — a
reopened 400-turn conversation paid 400 parses for text that had not changed,
and the in-thread search paid them again on every keystroke. `lib/markdown-render.ts`
is that pipeline (`remark-parse` → the plugin set → `remark-rehype` → the
raw-HTML/URL pass → `hast-util-to-jsx-runtime`) with one processor per plugin set
and the hast tree **kept per (plugin set, text)**; a render after the first only
builds elements from it. The kept tree is the post-transform one, which is
idempotent (no `raw` nodes, only sanitised URLs), and the cache is bounded by
answers and by their text (1 000 / 4 MB, a document over 200 000 characters is
not kept). Do not render Markdown through `react-markdown` directly — use
`Markdown`/`renderMarkdown` — and do not mint a plugin array per render: the
set's identity is the cache key. Measured with `scripts/perf/markdown-cache.mjs`
(400 answers: 330 ms and 400 parses cold, **117 ms and 0 parses** on a
re-render, against `react-markdown`'s 318 ms and 400 parses) and in the real app
(the 400-turn remount's long task went **331–403 → 128–150 ms**).
`tests/markdown-render.test.ts` compares the element tree with `react-markdown`'s
over a corpus (tables, fences, links, raw HTML, task lists, footnotes, CJK, an
unsafe protocol) and holds the counts; `tests/ui-regressions.mjs` measures the
painted result.

**The phone renders through the same door.** `src/remote/src/lib/markdown.tsx`
draws its answers with `renderMarkdown` and its own components map
(`PHONE_COMPONENTS`, exported for the audit), so a phone that reconnects and
re-renders its transcript parses nothing: 400 answers re-render in **20–106 ms
with 0 parses**, against 489–715 ms and 401 parses for the first paint
(`scripts/perf/remote-render.mjs`, which renders the phone's own component and
compares 6 corpus documents against `react-markdown` with the phone's
components). The components object and the plugin array keep their identity —
the plugin set is the cache key, so a list minted per render would be a new
parser for every message.

**The answer's Markdown is spaced by the reply's own column, not by the shared
`.md` surface.** `conversation-stream.css` overrides the generic Markdown rules
for `.assistant__text .md` only, so a reply reads as one document instead of a
stack of panels, and it follows Codex's reading rhythm: the reply's line box is
`--leading-chat` at 1.5× the chat size (21px), a paragraph opens the next block
by a full em, and a list or quote closes at half an em. A nested list continues
the item above it (`li > ul` / `li > ol` take `--sp-1` above and `--sp-2` below,
and a list that ends its item adds no tail). A reply table is ruled rows on the
canvas, not a framed card: no outer border, radius, header fill or vertical
grid, one `--border-default` rule under the header and one `--border-subtle`
hairline under each row, `--sp-3`/`--sp-5` cells that keep the first column at
the text edge, and the alignment the Markdown author wrote (`align` from GFM)
instead of the blanket left-aligned cell — a numeric column reads right-aligned
because the table declares it. Inline code is a soft chip, not a bordered
badge: `1px`/`--sp-2` padding, no border, `--surface-sunken` behind it. A quote
keeps a `1.5em` inset and the reply's own ink rather than a muted colour.
Fenced code is deliberately excluded from those rules: `.code-block` owns its
own surface (see below), and a long line scrolls inside it instead of widening
the reading column.
`tests/ux-visual-wave2.test.ts` holds each declaration; `tests/ui-regressions.mjs`
measures the painted result (a representative answer inside 740px, the 21px line
box and 14px paragraph gap, the nested list's tail, a table with no radius or
outer border and a right-aligned declared column, the inline chip's 6px padding
with no border, a code block no wider than the column, and no window overflow);
`output/audit/check-output-style.mjs` re-measured the surface in dark at 900×800
and light at 1480×940, and `output/audit/check-codex-prose.mjs` reports the
Codex numbers themselves (21px line box, 14px paragraph gap, 6px borderless
inline chip, zero-radius ruled table, right-aligned declared column) in either
theme.

**An inline link is the sentence's ink, not an accent badge.** A Markdown
`[text](url)` renders as `color: inherit` with a 1px dotted tertiary underline
(offset 2px, skip-ink on) and no outbound glyph; hover and focus switch to the
accent and a solid rule, and the backticked-URL chip keeps the code shape and
only underlines on hover. Codex marks a link with the rule under it, not with a
colored word and an icon. `tests/ux-visual-wave2.test.ts` holds the
declarations; `tests/ui-regressions.mjs` measures the painted link (reply ink,
dotted underline, no svg); `output/audit/check-codex-prose.mjs` reports it in
either theme.

**A fenced block is Codex's lifted sheet, not a panel with a header bar.**
`.code-block` sits on `--code-block-surface` (#f9f9f9 light / #181818 dark)
behind one 1px `--border` and the `--r-md` radius. Language, wrap, preview and
copy are an absolutely positioned toolbar at the top-right (a small
`--surface-glass` blurred pill), at rest `opacity: 0` and `pointer-events: none`,
revealed by the block's hover or by focusing one of its controls; a touch pointer
has no hover, so there the toolbar stays visible and hittable. The language label
uses `codeLanguageLabel` (`lib/code-language-label.ts`) rather than the raw fence
tag (`ts` reads `TypeScript`, `src/main/index.ts` reads `index.ts`, and an
unnamed fence reads `text`). The wrap toggle writes `data-wrap="true"` on
`.code-block`, switching `pre`/`code` to `pre-wrap` with `overflow-wrap: anywhere`;
wrapping is off by default so code keeps its sideways scroll. The code keeps a
40px right gutter (`calc(var(--sp-7) + var(--sp-3))`) with `--sp-4`/`--sp-5`
padding elsewhere; the streaming fallback `<pre>` and the preview wrap take the
same sheet. `tests/ux-visual-wave2.test.ts` holds the declarations;
`tests/code-block-render.test.ts` holds the label mapping and wrap rules;
`tests/ui-regressions.mjs` measures the painted block (the token surface, the
absolute resting toolbar, the focus reveal and the code gutter);
`output/audit/check-codex-prose.mjs` reports it in either theme.

**A fence past twenty lines folds, and a live fence is never folded.** A long
reply fence shows its first twenty lines and a full-width `Show all N lines` /
`Show less` control on the sheet's floor (`src/renderer/src/lib/code-block-fold.ts`,
written to `--code-block-fold-lines`). The cap is on the code itself, not on
`.code-block`, so the floating toolbar stays anchored to the sheet, and
`overflow-y: hidden` leaves the code's own sideways scroll alive. The hidden
lines stay in the DOM, so Copy and the preview still take the whole fence; the
fold appears once the answer settles, because the line the reader is watching
be written must never disappear under it. `tests/code-block-fold.test.ts` holds
the line arithmetic, `tests/ux-visual-wave2.test.ts` the declarations, and
`tests/ui-regressions.mjs` measures a 30-line fence folded and expanded.

**A tool card's code wraps; its gutter never covers the code.** A `.snippet`
— the code of a tool card, of a read, of a written file — lives in a narrow
column, so it wraps its lines instead of scrolling sideways: the gutter is
reserved on every row (`padding-left: 5.2em`, the number absolute inside it)
and the code starts after it. A long line stays whole and every character
stays readable. The other way round is what the reader saw: a sticky gutter
over a sideways-scrolling code hides the beginning of every line under the
numbers and drops the number into the middle of the text. The output beside
a code block already wraps (`.tool__pre` is `pre-wrap`), so the code does the
same. The file viewer keeps its own wrap toggle and its scrolling code: it is
a wide surface, and there the line keeps its shape. The newline between two
lines sits between the line elements and not inside one, so a wrapped block
can lay its lines out as rows. `tests/ux-core-wave3.test.ts` holds the
declarations.

**Tool arguments and context payloads get their own code sheet, never a bare grey
`<pre>`.** Inside `.tool__body`, direct-child `.snippet` and `.log-output` blocks
sit on a lifted `--code-block-surface` card (`1px var(--border-subtle)` border,
`--r-sm` radius) with `--snippet-gutter-bg` matching that surface so the gutter
never paints a second colour. A tool call whose input has no dedicated block
(command, write, edit diff, read content, subagent brief, plan, image prompt or
question) renders `<ToolArgumentsBlock>` above its result
(`conversation/ToolArgumentsBlock.tsx`): a small Input header with a copy button,
pretty-printed JSON via `formatToolArguments` (`lib/code-format.ts`, cyclic-safe)
highlighted by `CodeSnippet` (`language="json"`, wrapped), folded past 16 lines.
In the context page (`SessionContextPanel.tsx`, `ContextTurnRows.tsx`), expanded
entry text renders `<ContextCodeBlock>` (`ContextCodeBlock.tsx`): `prepareContextCode`
pretty-prints and highlights text that parses cleanly as a JSON object or array,
leaves truncated JSON or prose verbatim, and offers wrap, copy and a 24-line fold.
`.context-row__body` stays transparent and unbordered so the code sheet is not
nested inside a second grey box. `tests/code-block-render.test.ts` holds the
formatting rules and surface declarations.

**An inline file reference is one file vocabulary, not a second code mark.** A
backtick span that names a file (or `path:line`) becomes `md-file-link`: the
same `FileIcon` language tile every tree, search and preview row wears, the
file's own name and `(line N)` set in the reply's prose type, and a solid
underline at rest, because Codex renders a reference as part of the sentence.
The full reference stays in the title — the label has no room for the directory
— and the click still opens the file at that line in the Inspector (`Alt` opens
Changes instead). A reference without a line keeps its path as the label.
`tests/ux-visual-wave2.test.ts` holds the stylesheet and the label expression;
`tests/ui-regressions.mjs` measures the painted result (the badge, the
`Markdown.tsx (line 42)` label, the full path in the tooltip, an underline at
rest and reply-size text).

**A conversation leaves as Markdown through the same projection.** The File
menu's *Export as Markdown…* (and the launcher's matching entry, and the
`export-md` app command) call `exportSessionMarkdown`, which wraps
`transcriptOf(items)` with a title and where the file came from
(`lib/session-markdown.ts`) and sends that text to `sessions:exportMarkdown`.
The main process asks for a path, checks the size and the `.md`/`.markdown`
extension, and writes beside the destination through a temporary file so a
failed write never leaves half a conversation where the reader pointed it.
Exporting never starts Pi: the transcript on screen is the document, so a
cold, stopped or still-running conversation exports from what it has, and the
HTML export's `ensureRuntime` is not a precedent here. Tool output is not part
of the file (`transcriptOf` drops it) — the export is what was said, not a
build log.

**"Waiting for model response" describes an empty screen, not a slow request.**
The live label is the only thing on screen while a turn has produced nothing, so
`Thread` passes `showWaitStatus` only while the turn has no output at all —
`turnHasOutput` (assistant blocks, tool rows, shell output) gates it, and
`RunSummary` holds the counter to the current request's clock. A wait for the
*next* block — after a tool, or between text blocks — must not put the label back
on top of an answer the reader can already read; those stretches read `Working`.
Codex draws the line the same way, and `tests/ui-regressions.mjs` guards it.

**A conversation that is only opening is a conversation on screen.** The prompt
leaves the composer when Pi accepts it and comes back as the first item a moment
later — seconds when the process is cold — and the shell chose between the
transcript and the welcome screen on `items.length` alone. That window therefore
drew the greeting a brand-new chat shows: the reader watched their message
vanish and land back on a new chat, with the wait row, the stop control and any
failure banner all out of sight. `conversationOpening`
(`lib/worktree-name.ts`) adds the run's own state to that decision — a streaming
thread, a run that has not settled, or the error that ended one — so the
transcript (and the "Waiting for model response" row it holds) is drawn from the
moment the prompt is accepted, and a send that failed shows its error instead of
a greeting. The welcome screen stays the page of a chat with nothing sent.
`tests/new-chat-opening.test.ts` pins the predicate and the shell's
`showThread`; the transcript's own empty-but-live state is the `RunStatusRow`
`Thread` already draws when it has no turns and a run is open.

**A live label keeps its words steady and animates only its ellipsis.** The run
summary's wait label and the run status's label go through `LabelWithEllipsis`
(`components/AnimatedEllipsis.tsx`): the translated text stays still while three
dots wave in sequence (staggered opacity and a 1px lift, 1.25s). The ellipsis
character stays in the DOM, visually clipped, so the transcript's text still
reads "Working…" for selection and tests; the visible dots are `aria-hidden`,
and `prefers-reduced-motion` shows them static. Do not pulse the whole label: a
sentence that breathes reads as a blinking error, and the dots are the part that
actually means "still going". `tests/run-state.test.ts` holds the splitter and
the reduced-motion stop.

**A live row is words, not a mark.** The stream used to carry one shared "in
progress" glyph: a 6px accent dot that breathed on the live run summary, the run
status line and the streaming thinking row, and a soft `--accent-soft` halo that
breathed behind a running tool row's icon (`.tool--link[data-status='running']
.tool-link__icon::before` and friends, including the bash card and the process
head, whose icon is wrapped in a span). It was retired for being motion for its
own sake — three marks breathing at once on one page of work read as a busy app
rather than a working one. A live row now says its state in words and in its
ellipsis (`LabelWithEllipsis`), and the one still cue a running row carries is
the accent ink on its icon (`.tool--link[data-status='running'] … { color:
var(--accent) }`, easing back through a colour transition when it settles). The
run status line keeps its exceptional glyphs (`Hand`, `X`, `AlertTriangle`,
`Clock`, `Check`) and draws no icon at all for working, writing, running tools,
retrying and compacting. Text still pulses; nothing breathes and nothing spins.
`tests/ui-regressions.mjs` holds the absence: no `.live-dot` anywhere, no halo
behind a running command row's icon, the accent ink still there, and the text
pulse still running.

**The flat column mounts a page.** The listing no longer walks the library on
every turn, so painting it became the expensive half: the single list mounted
every conversation, and each row subscribes to the store, so one streaming frame
paid for 6 000 rows. `windowSessions` in `lib/sidebar-view.ts` mounts the first
40 and keeps the conversation on screen plus any row waiting for the reader — the
same bargain a project list already made by stopping at five. A filter is the
match list now, not an exemption: the same page (and five per project) stays
mounted and "Show more" reaches a hit past it, which is also how a search hit
deeper than a project's preview is reached. Archived groups in that column share
the page. Consequences to keep: the keyboard column (`data-sidebar-row`) and
Home/End walk the mounted page, not the whole library, so a row past the page is
reached through "Show more" — the project rows have always worked that way; the
active row is appended in DOM order after the page rather than at its sorted
position, which is what keeps the reveal finding it; and the control is only
drawn when the window actually hides something (`windowSessions().hidden`), so a
column whose kept rows already cover it does not offer to reveal nothing.
`tests/sidebar-view.test.ts` holds the count, `tests/run.mjs` lists it.

**A long source file mounts a page too.** `CodeSnippet` mounts
`CODE_LINE_PAGE` (400) lines and grows by a page per "Show more"
(`lib/code-window.ts`, `codeLineLimit`), including when the reader jumps to a
line past the page — a jump sets the window through that line and each extra
page adds to it, not to the bare page number, or the control did nothing for
the first fifteen clicks after a jump into a long file. Highlighting waits until
the window covers the whole file (`shouldHighlight = !windowed`), and a page the
reader opened survives the text arriving in pieces. The viewer's find bar mounts
the whole file while it is open, because its search walks rendered lines; that is
why the window only grows while one file is on screen, and closing find must not
collapse it back to the first page and throw away the reader's place
(`FileViewer` keeps `revealed.through`). `tests/code-window.test.ts` holds the
arithmetic.

**A command log pages by the count it already has.** `splitLog` walking every
line to know how many the page hides was 4.7 ms of the 100 000-line log it was
paging; `BashItem.outputLines` keeps `countLines(output)` as deltas arrive
(`lineCountAfterAppend`) and `splitLog(text, page, knownTotal)` stops at the page
boundary. The count is only an optimization: a hint that runs out before the
page is ignored, and one that is larger than the real text cannot hide it — so
**every write of `output` goes through `withBashOutput`** (the final result
replacing the streamed text, an appended error, "Cancelled"), because a count
that drifts from the text makes the page's hidden-line label wrong. The streaming
deltas keep it incrementally; a replay that never wrote it falls back to
`countLines`. `tests/conversation-helpers.test.ts` holds the append rule to
`countLines` and the hinted page to the full scan; `tests/thread.test.ts` holds
the rewrite.

**Every kind of work wears its own glyph, one drawing per call.**
`lib/tool-icons.ts` is the one icon registry: `toolIconOf(toolName, tone, args)`
picks the glyph by tool name — `read` a page, `ls` an open folder, `grep` a
magnifier over text, `find` a magnifier over files, `write` a new page, `edit` a
pen, `bash` and `powershell` their two prompt glyphs, MCP tools the plug,
`subagent` the bot, `swarm_*` the team, `desktop_todo` the checklist,
`desktop_goal_finish` the target, `desktop_schedule` the clock,
`exit_plan_mode` the clipboard,
`desktop_ask_user` the speech bubble, `generate_image` the picture, a `browser`
call a globe or the action it performs (pointer for click/scroll, keyboard for
type/press, camera for screenshot), and a `computer` call the action it performs
(pointer for click/move/scroll, keyboard for type/key, camera for screenshot).
An unknown name falls back to the tone's
glyph — a project extension is a normal outcome, not a question mark — and the
caller passes the `summarizeTool` tone so the registry never re-derives it.
`toneIconOf(tone)` is the batch form: `ProcessTrail`'s head and `ToolGroup` draw
the glyph of the work the batch is mostly made of, so a pen-headed group is
edits and a prompt-headed group is commands before their labels are read. The
state is the glyph's other half: running takes the accent ink (still — the halo
above is gone), settled returns to quiet ink, error and aborted keep `CircleAlert`
and `Ban`. Keep the vocabulary in that one file — no component keeps a second icon
table. `tests/tool-icons.test.ts` pins the mapping and the wiring.

**The caption under the composer wears one glyph per reading, and only glyphs a
12px box can carry.** The usage line (`UsageBar`) has no space for a dial: at
12px `Gauge` reads as a circle with a chip out of it, `Database` as three ridges,
`Coins` as one blob and `Hash` as a hashtag that names nothing — all of them were
tried at 12px before being refused. The three marks are `Activity` (turn/step
counts), `Zap` (the rate) and `Sigma` (the token total). A control's mark is also
the title glyph of the card it opens (`GenerationPanel`, `UsagePanel`), because a
trigger and its panel are one vocabulary, exactly as a tool row and its question
card are; a reading of a different kind from its sibling keeps its own glyph
inside the control, which is why the rate wears `Zap` and not the control's
`Activity`. Glyphs take the label ink (`--text-faint`) and the values take
`--text-secondary`: the mark is a label, the number is the reading. A reading
with no value keeps its slot and prints its unit (`— tok/s`) rather than
vanishing — dropping it would shift the centred line the moment a run reported
its first rate. The context ring draws in a 20-unit box scaled to 12px here, so
the bar restates its stroke at 1.9 units; at the default 2.4 it painted 1.44px
and was the heaviest mark on a line of 1px hairlines. `tests/usage-line.test.ts`
holds the glyph set, the card-title match and the empty-rate treatment, and
`output/audit/check-usage-bar.mjs` prints the painted result (one row, one
centre line, equal heights, and the mark each card repeats).

**The question card is the ask-user call's other half, and it wears the same
drawing.** A docked question (`select` on the composer) carries
`MessageCircleQuestion` — the same glyph the `desktop_ask_user` tool row wears
just above it in the transcript — as a small inline mark before its title
(`modal__ask-mark`), never the dialog's 30px banner tile (that stays hidden on
the dock; the tile is a dialog's, the glyph is every line of work's). The mark's
18px box ends where a row's number chip ends, and the title it hands off to
starts on the same column as the option labels (both 43px, measured): the card
reads as two columns — marks and words — the way the rows below it already do.
The modal form of a question (another conversation's, a covered column) keeps
its tile and draws the same speech-bubble glyph, so one question is one drawing
everywhere. **Exactly one row of the card is ever the answer:** a picked option
carries the quiet `--bg-active` wash (the accent belongs to Send, not to a list
the reader is reading); a typed answer carries the same wash and lifts its
pencil chip (`modal__answer[data-active]`, written by the component and answered
by the stylesheet) — typing clears the picked option, so the two states never
overlap.
An unpicked row lifts its number chip while the pointer is on it
(`:not([data-active='true']):hover`), or the chip's grey disappears into the
row's own hover grey. `output/audit/check-ask-card.mjs` prints the columns, the
glyph, the pane's box against the input, and the typed-answer state.

**A question recommends a choice in the label, because a select has nowhere else
to put it.** Pi's `select` hands the client bare strings, so the ask tool tells
the model what Codex tells its own model: put the choice you would make first
and end that label with `(Recommended)`. `src/shared/ask-choice.ts` is the one
rule for that marker (`askChoiceOf` / `askChoiceLabel`) — the card, the
transcript's record and the phone all go through it, so they can never disagree
about what counts as a recommendation or what the choice itself says.
`desktop_ask_user` runs inside Pi and cannot import it, so `task-modes.ts`
interpolates `RECOMMENDED_MARKER_SOURCE` into the extension it generates: one
pattern, two engines, never a re-typed copy. The card opens on the advised row (a
question without a marker keeps the first row picked) and draws the marker as a
`Recommended choice` tag on that row instead of letting it sit inside the
sentence; the record keeps the tag after the answer, because it is what says
whether the reader took the advised path or went another way. The *answer* is
always the exact string Pi offered: the marker is display only, and
`desktop_ask_user` strips it from what it records and from what it tells the
model, so a transcript never reads "… (Recommended)" as the reader's words —
while a typed answer is recorded exactly as written, never mapped back onto an
option. Two choices that differ only by the marker are one choice and are
refused, and so is a second marker (one question has one recommendation).
`tests/ask-choice.test.ts`, `tests/ask-dock.test.ts` and
`tests/task-modes.test.ts` hold the reading, the markup and the round trip;
`tests/ui-regressions.mjs` measures the painted tag and the prescribed row.

**A question's row says what was answered.** The row is the exchange, so it
carries both halves: the verb and the question, then the decision
(`tool-link__answer`, the answer asked for in the row's own UI face, ellipsized,
never a control of its own). Opening the card still shows everything — every
choice, the recommendation and which one was taken — and a typed answer appears
there under `Custom answer`. The reply *after* an answer is the model's, so it is
asked for in the tool's own guidelines: open with the decision in one line, then
do the work, and never repeat the options.

`Thread` remembers the scroll position per conversation (session file or draft
key) in a process-level map so switching to an empty chat cannot forget it;
`rekeyThread` migrates a draft's entry when Pi writes the session file. It only
follows while the reader is at the bottom. Do not call `scrollToBottom` on
every update; expanding a tool body must not move the reader's viewport.
Per-conversation tool/file/process/history expansion lives in
`lib/view-state.ts`, not in component-local state.

**The transcript is a focusable scroll region.** `.thread` carries
`role="region"`, `aria-label="Conversation"` and `tabIndex={0}`: Tab reaches it
before its rows, and PageUp/PageDown/Home/End then scroll the reading surface
without a pointer. Its focus ring is drawn inside the container
(`outline-offset: -2px`) so the scroll edge cannot clip the cue.

**The left-edge turn rail is one keyboard column.** Its ticks carry
`data-rail-marker`: Up/Down walk them and Home/End jump to the ends; each tick
is a button, so Enter jumps to that turn. **The ticks keep the compact timeline
pitch** — a 12px row with a 2px mark and a hair between rows — because a 24px
row, the target every other dense control wears, spread a short conversation's
ticks over twice the height and broke the rail's shape; the hit area is widened
sideways and by a hair vertically, and Up/Down (with Home/End) is the precise
pointer-free door. The rail is covered by the maximized
panel, so the keys only act when a tick itself has focus. **A maximized panel
hides the rail only while the panel is on screen**: closing the panel hides it
rather than unmounting it (`ToolPanel`'s `hidden`, so its pages stay alive), and
its `tool-panel--maximized` class outlives it. A rule keyed on the class alone
therefore left the rail invisible after a maximized panel was closed, until the
next restart; the selector requires `:not([hidden])`. **It is also one Tab
stop:** a tick per turn used to be a Tab stop per turn, so a 40-turn conversation
put 40 stops between the sidebar and the transcript; only the reader's current
tick (`activeTurnId`, else the first) is in the Tab order, and every arrow moves
that stop along with the focus. `output/audit/check-rail-tabs.mjs` measures it
(40 markers, 40 tabbable before; one now, with ArrowUp → 39, Home → 1, End → 40),
and `tests/session-rail.test.ts` pins the structure.

**A folded history opens in one action, one page per frame.** The history row
carries *Up N messages* — one `HISTORY_PAGE_TURNS` (20) page, unchanged — and
*Load all*, which walks the fold to zero with `LOAD_ALL_PAGE_TURNS` (40) per
step and **one** animation frame between steps. A step's cost is mostly fixed —
a frame, plus reconciling the turns that are already mounted — so the walk
costs `steps × fixed`, and the second frame per step the chain used to wait was
belt-and-braces: React flushes a state update written inside a
`requestAnimationFrame` callback before that frame paints. One commit for the
whole history would freeze for about the same total (457 ms of long task at 400
turns, 1 262 ms at 800, measured), so the chain keeps every frame short instead;
at 40 turns and one frame it measures **448–465 ms for 400 turns and
1 058–1 175 ms for 800** (`output/audit/probe-load-all.mjs`; the readings repeat
within 1 % once the machine has settled — taken straight after a build they
swing by 2x, which is what made an earlier attempt look worthless). A session
change or unmount cancels the walk through `loadAllHistoryToken`, because the
chain writes the view state of the session it started in. Both controls disable
while it runs and the row carries `aria-busy`; opening a hit or a jump still
uses `expandHistory`, which writes zero at once because the reader is waiting
for one specific turn.

Tests: `npm test` runs the reducer unit tests (`tests/thread.test.ts`,
against the real RPC event shapes), `npm run test:e2e` spawns the bundled
CLI and drives the real reducer with a real run — including a stop mid-run.
A suite only runs if `tests/run.mjs` lists it; that list is the gate, and
files left off it read as coverage without being any. The bundler compiles
JSX with the automatic runtime (matching the app's tsconfig) and the child
runs with `--test-timeout` plus `--test-force-exit`: a hung test fails on its
own, and a library that leaves a pending handle cannot hold the run open after
its suite has reported.

**A suite that dies before reporting a test is rerun once.** `tests/run.mjs`
captures the child's TAP instead of inheriting it. A `not ok` whose name is a
`*.test.mjs` file, with no named test failure beside it, means that child never
ran its tests — the Windows runner occasionally cannot spawn one more worker
while three other suites are running — so that file (or the whole invocation,
when there is no TAP at all) is run once more, and the build stays green when
the rerun passes. A named test failure is never retried, and neither is a mix of
both: `scripts/test-retry.mjs` holds the split and `tests/test-retry.test.ts`
pins it.

**The renderer suite measures in a pinned window.** Several checks in
`tests/ui-regressions.mjs` are geometry — the question card against the box it
rests on, a chip against the bar it sits in — and those numbers move with the
window. The app opens at the remembered size clamped to the display work area,
so a CI runner (smaller desktop than a reader's) measured a 456px question card
where a reader's window gives it the full 560px reading width: that one check is
what made the renderer job red on `main` for the v0.11.25, v0.11.26 and v0.11.27
pushes. The suite therefore passes `PI_DESKTOP_UI_SIZE` (default `1480x940`) and
`harnessWindowSize()` in `src/main/window-state.ts` takes it verbatim, skipping
the clamp: what is measured is the renderer's viewport, not how much of it fits
on a screen nobody is looking at. A deliberately narrow run still passes —
`PI_DESKTOP_UI_SIZE=880x572` — because the one check that needs a box wider than
the card is gated on the box being that wide, and the invariant checked at every
size is that the card fits inside the box. `tests/window-state.test.ts` pins the
override (taken verbatim, the clamp it skips, and the values it refuses).

**A folder claim cannot outlive its conversation.** Prompts and bash commands in
different conversations claim the same working directory in `shared` mode, so
they run together; a Git write claims it `exclusive`. A write that cannot claim
the folder waits in the supervisor's FIFO queue and the thread shows
`CwdWaitState` (the row names the conversation ahead of it). The release is the
only thing that ends that wait, so it has two properties: it always runs for a
**conversation** once that conversation stops writing, running and stopping, and
a cross-process lease that cannot be removed from disk is **retried** rather
than dropped (`cwdReleaseRetries`, `CWD_RELEASE_RETRY_MS`) — the in-process claim
stays until the lease it stands for is gone, because a window that kept running
against a lease it failed to clear would be exactly the overlap the gate exists
to prevent. One drain pass runs at a time (`draining` / `drainAgain`) and it
polls whether or not a cross-process registry is configured, so the only other
drain is no longer somebody else's release; two interleaved passes would hand
the same prompt to Pi twice. A throw inside a pass is logged and rescheduled
rather than escaping: both call sites are timers, and an unhandled rejection
quits the app (`app-main` installs that handler) while the queue would be left
with no timer at all. On the renderer side a `message_start` for a user message
clears `cwdWait` too — a prompt in the thread is proof the wait is over, even
when the clear event was missed while the conversation was off screen.
`tests/session-concurrency.test.ts` holds the stale-UI clear;
`tests/multi-rpc-stress.test.ts` holds the queue's single pass.

**Archived conversations are a list to search, not a form to fill in.** The
page is where an archived file is found again, so it leads with the thing a
reader arrives with: a search field over the name and the first prompt, and two
filters (time, project) beside it. Conversations stay grouped by the project
they belong to — an archived row is exactly the one whose folder is not obvious
from its surroundings — with the folder, its name and the count against the
right edge on the heading, and one card per conversation under it: the title,
its date under the title, and its own actions (delete behind a confirmation,
取消归档) on the right. The cards are the page's cards, so the page takes no
SettingsGroup around them (tests/ux-dialogs-wave1.test.ts holds that
exemption and the markup). The project menu is built from the archived rows and
not from the filter result, so narrowing the list never empties its own menu,
and the page says how much of the archive is on screen ("共 4 条归档，当前显示 1
条") under the toolbar, where the reader is looking while typing — not as a
footnote below a long list. Every filter opens the groups, for the same reason
the sidebar's search does: a hit inside a folded group would be invisible. An
empty filter result offers **Clear filters** instead of leaving the reader to
empty three controls by hand, and a project filter whose last card was restored
falls back to "All projects" rather than showing a blank control. The two
filters are the settings page's own dropdowns (`settings-select`), so the open
list is the app's overlay surface with the same hollow chevron and checked row
as the model pickers, and a long folder name ellipsizes inside its box instead
of widening the toolbar. The search wears the app's own clear control — the UA
cancel glyph disappears on the dark surface — and Escape clears the query
before the settings page's own Escape closes it. The date is the absolute moment the reader
recognises; the live relative reading stays in the row's tooltip, which is what
tests/now-clock.test.ts reads. output/audit/check-archived-page.mjs seeds
four archived conversations in two projects and measures the page (toolbar,
groups, cards, search narrowing to 1, project filter narrowing to 2).
## The session tree

Pi stores a session as a tree of entries, and two commands move around it:

- `fork` starts a new session from a user message. It forks **before** that
  message: the new branch keeps the earlier history and the message itself comes
  back as text, so the client puts it back in the composer. The chosen row's
  fork control reads *Forking…* until that new session opens; the other rows
  stay disabled and keep their own name.
- `clone` copies the active branch into a new session at the current position.

Both load the new session's JSONL when the worker switches files. The disk
transcript retains the original history through compaction and keeps loading
if the reader opens another conversation before the copy is ready.

Both need the session to be on disk already, so they fail on a session that has
never received a message. `get_fork_messages` reports prompts from the session
tree, including other branches. An edit uses the displayed message's persisted
entry ID. A live message without an ID resolves by timestamp and exact text
against the saved branch. Pi checks the ID is on the current branch before it
rewinds.

**A fork is offered where the reader is reading.** The prompt's own row carries
copy, fork and edit: fork starts a new conversation before that prompt and puts
its text back in the new box, with the pictures it carried (a live prompt's
entry ID is resolved from the saved branch by timestamp and text, the same rule
the in-place editor uses). A settled answer's response row carries a fork beside
its copy: it branches *after* that answer by forking before the next turn's
prompt, with the box left empty; on the last turn, where there is no next
prompt, it clones the conversation instead. The conversation menu is one list,
opened by the sidebar row's ellipsis, by a right-click anywhere on the row, or
by the conversation title's ellipsis: **pin**, **rename**, **copy**, **mark as
unread**, **branch**, **stop** (while it runs), **archive** and **delete** (the
screenshot-driven order), with `P`, `R` and `A` shown at the right edge and
acting as accelerators while the menu owns the keyboard. Copy and Branch open
as a flyout card beside the menu (`components/ConversationMenu.tsx`), not as a
list indented inside it: the conversation menu scrolls, so a child in its flow
would be cut off near the window's edge, and the card is its own portal. A
transparent safe-triangle bridge — apex where the pointer left the row, base on
the card's near edge — keeps the card open across the gap, and its rows have
their own keyboard: ArrowRight opens and focuses, ArrowLeft/Escape closes back
onto the row, and the arrows walk the actions. The title's ellipsis renders the
same menu for the conversation on screen; its old export and session-tree rows
were the app's actions, not the conversation's, and are gone from it. **Copy conversation** and **Copy the last answer** work on a cold row
too: `copySession` hydrates the conversation from its own file through
`sessions.hydrate(file, 'branch')` when the thread is not loaded, then copies
`transcriptOf` / `lastAssistantText`; the branch scope keeps the read from
cancelling whatever the view is hydrating. **Mark as unread** puts back the one
mark a background settle leaves (`thread.notice` and the persisted
`sessionNotices`) without running the conversation. **Branch** holds the two
conversation-level doors — fork at its latest state (a clone of the whole
transcript; nothing is sent back) and duplicate — and both wait for that
conversation's run because either replaces its session. The rename field and a
row with no menu keep the platform's context menu. The side chat renders the
same transcript but has no fork action: `forkFrom` belongs to the Main view.
`/fork` opens the session tree's prompt picker and `/clone` duplicates, the
names Pi's interactive mode uses.

**Editing a user message is not a fork.** The pencil opens the prompt's in-place
editor; Send makes the client send the bundled `desktop-rewind` extension
command, which calls Pi's `ctx.navigateTree` on the message entry: the same
session file moves its leaf to the message's parent, and the edited text is sent
on it as the conversation's next turn (`submitMessageEdit`). The command appends
a custom entry there so Pi reopens at that position even if the edited prompt
has yet to be sent. The recall door (`editMessageFrom`) performs the same rewind
and puts the prompt back in the composer instead, with an undo window. Either
way, the transcript keeps the saved history before the edited entry, including
messages and tool results older than the model's most recent compaction.
`forkFrom` stays for the session-tree fork action only.

**A turn with no answer is re-run, not recalled.** The recall door used to empty
a turn that produced no assistant block, tool or shell output — a provider that
died before the first token, a lost process, an app that sat on a run that never
answered — and leave the prompt in a composer with no history behind it; the
only way out was a new chat, which wrote a second session JSONL while the first
stayed behind. `editMessageFrom` therefore re-sends such a turn on the session
it was just rewound on (`editMessageFrom` → `send`) instead of waiting for a
second press. The in-place editor has no such case to special-case — every Send
rewinds and sends — so a dead turn simply runs again. The re-send keeps the
conversation on its own file (and refuses when the rewind moved the view to a
different session). `rewindUndo` is not offered for it: the branch that was left
had no answer to restore. A turn that *did* answer keeps the recall door's flow
— prompt in the composer, undo available until it is sent.

**An edit can be taken back through the recall door.** The rewind first appends
a `pi-desktop-rewind-source` marker to the branch it is about to leave and writes
that marker's id into the `pi-desktop-rewind` entry, because the old tip may be
a user message and navigation stops *before* one. `desktop-undo-rewind` moves
the leaf back to that marker and appends a child of it, so reopening the JSONL
follows the restored branch. Both markers are `display: false`: they are
positions, not transcript rows. The undo is only offered while the conversation
still ends on the rewind marker — sending a prompt from the rewound branch
moves the branch on, and going back would silently drop that message — and the
renderer keeps that window in `rewindUndo` (per conversation, cleared by
`sendPrompt`), showing it as a row above the composer. The in-place editor's
Send sends at once, so it opens no undo window: its Cancel, before Send, is the
way back. A re-run turn (no answer behind it) is sent immediately, so it never
opens that window either. A cancelled or refused navigation puts the leaf back
where it found it before throwing.

A hot conversation is renamed with `set_session_name` on its own process. A cold
one gets a single `session_info` line appended to its JSONL, and only when no
process is writing that file. Naming never switches the conversation on screen.

`SessionTreeDialog` reads `get_tree` and draws the whole tree; `lib/session-tree.ts`
turns the payload into rows, skips bookkeeping entries without losing the depth of
their children, marks the path to the leaf, and falls back to the last visible row
on that path when the leaf itself is a meta entry. A user row's fork action calls
the store's `forkFrom(entryId)` and closes the dialog — the prompt comes back in
the composer, exactly like the `/branch` command.

The dialog also filters rows (ancestors kept, folds untouched so clearing restores
them), remembers collapsed branches in localStorage keyed by `activeSessionFile`,
and walks the branch tips with two header buttons that expand the path, scroll and
flash the row.

The dialog is one keyboard tree. Down/Up walk the rendered rows in order, Home/End
jump to the ends, Right opens a closed branch or steps into an open one, Left
closes an open branch or climbs to the nearest parent row, and Up at the first
row returns to the filter (Down in the filter enters the first row). Rows are
`tabIndex={-1}` and focused programmatically, so Tab still lands on the chevron
and the row's fork/copy actions instead of stopping on every row;
`lib/tree-nav.ts` decides what a key means, and
`tests/session-tree.test.ts` pins it without a renderer.

**A leaf row's chevron slot is decoration, not a button.** Every row reserves
the slot so the titles keep their indent, but a leaf has nothing to expand. It
used to be a `disabled` button whose only child was the dot, which the
accessibility probe counted as an unnamed control; it is now a non-interactive
`aria-hidden` span, and only a row with children carries a real button with an
accessible name, `aria-expanded` and the open/closed rotate.
`tests/session-tree.test.ts` holds the two shapes.

## The sidebar is a list, not a switch

A project row in the sidebar **only expands and collapses** its conversations. It
does not make the project active, and it never touches the runtime — so browsing
another project cannot end the conversation Pi is working in. The caret on the
right of the row is what says so; a project becomes active only through a
deliberate action: picking a folder, the launcher, `Ctrl+1…9`, or a worktree row.

A **conversation** row only changes the transcript on screen. It does not call
`switch_session`, `abort`, or kill a process. Every conversation keeps its own
thread in `threads`, keyed by the JSONL path, or by `draft:…` until Pi writes a
file. Events are stamped with the runtime that owns them, so a background run
keeps updating after the view has moved on.

**After a turn the list is a refresh, not a walk.** `agent_settled` names the
session file it settled, and `refreshSessions({ incremental: true, changed })`
passes that to `sessions:list`; the main process reads that one conversation
(through the append path, so it is not parsed), checks the directory names for
new and removed files, and returns the rest as it was — one conversation read
and 6 000 reused, against a 0.69 s walk. The hint is an optimization, never the
truth: a caller that does not name a file (the launch, a rename, a delete, a
project switch) gets a full walk, and the kept listing is dropped after 60 s so
an append from another Pi process cannot stay stale. Do not add a second cache
of the list — `getSessionListStats()` reads this one, and
`scripts/perf/session-list.mjs` holds the counts in the gate.

**A scratch session is not a project.** Every distinct session cwd used to
become a project row, so a run of Pi's upstream test suite (which spawns `pi`
in `mkdtemp` folders with Pi's `faux` provider and, without an isolated
session directory, writes those runs into the real `~/.pi/agent/sessions`)
turned every fixture into a sidebar project the reader never opened —
`pi-runtime-*`, `pi-<pid>-…`, conversations named `hello` and `seed`.
`isScratchSessionCwd` in `src/main/scratch-path.ts` owns the rule: a cwd equal
to the OS temp folder or under it (the configured spelling and its `realpath`,
because macOS's `/var` links to `/private/var`) is scratch. A root that is a
filesystem root, or that contains the home folder or the launch folder, is not
trusted (a CI that exports `TEMP` as the workspace would otherwise empty the
library); with no trusted root the rule fails open. The reader's library
leaves those rows out, which is why `sessions:list` passes `hideScratch` and
why the filter sits in `readListedMetas` **before** `reuse.seen` and
`onFresh`: a kept listing drops the row and a delta reports it as removed,
while the conversation search drops hits in the same temp folder and
background memory learning skips the same rows. The rule belongs to the
library, not to the session store: a folder the reader registered — and the
app's own projectless chats folder — is the keep list `scratchKeepRoots` builds
from settings and both `sessions:list` and `sessions:search` pass as
`scratchKeep`, so a project the reader chose keeps its conversations even
under temp, and a listing that does not opt in (the phone's project pages, a
test that fixtures a whole run under temp) keeps every row. The debris reaches
settings too: opening one of those rows registered its folder through
`projectSettingsPatch`, so `SettingsStore.read` drops a workspace whose id is
`session-<id>` **and** whose path is scratch (a folder the reader picked wears
a generated id and survives), and a `projectOrder` entry the sidebar recorded
for such a path goes unless a kept workspace owns it. Running Pi's upstream
suite is the one thing that still writes there: point it at
`PI_CODING_AGENT_SESSION_DIR` when you run it.

**The phone's read routes are the same refresh.** A project listing is what
`/api/home`, `/api/activity`, the project page and every `resolveSession` do, and
they cannot name the file that changed, so they used to walk every conversation
once per turn and per reconnect. They pass `{ reuse: true }`: the listing answers
from the kept one under the same 60 s bound, the folder enumeration still finds a
conversation another process created or deleted, and a new conversation is read.
The flag is opt-in — a rename, a delete, a project switch or a launch must see an
append at once and keeps its walk.

**The home screen's projects are one listing, not one listing each.**
`/api/home` and `/api/activity` answer every registered project at once — 24 at
the cap — and each used to call the project listing in turn. A project listing's
small conversations do not pay for its files; they pay for the listing's fixed
work (the sessions root's own `stat`, `realpath` and `readdir`, the folder
resolution, the folder's `realpath`), so 24 of them one after another measured
**508–545 ms** on the gate's fixture. `listSessionsForProjects` resolves and
enumerates the root once, reads each project's folder with the same worker pool
the global listing uses, and answers rows from the kept listing: 24 projects ×
60 conversations in **151–183 ms**, one listing instead of 24. It does **not**
write the kept snapshot — it saw only the projects it was asked for, and a merge
would treat every other project's rows as gone. The project page and
`resolveSession` keep the per-project listing because they need one project; do
not route them through the shared call to save a shape nobody pays for.
`scripts/perf/session-list.mjs` holds the count (24 listings against 1, the same
1 440 rows) in the gate, and `tests/remote-access.test.ts` holds that neither
route lists a project at a time.

**The list is one keyboard column.** ArrowUp/ArrowDown walk the rows that carry
`data-sidebar-row` — project rows, conversation rows and archived group heads —
in the order they are drawn; Home/End jump to the ends, and ArrowUp at the first
row hands focus to the search button above it. The handler sits on the `<aside>`
and acts only when the event starts on a row itself, so a row's own buttons and
the rename input keep their own keys, and rows without a client rect (folded
away) are skipped. It is an addition to Tab order, not a roving tabindex: every
row is still reachable by Tab.

**`Ctrl+Alt+↑/↓` walks the conversations, not the focus.** The chord asks the
sidebar for the neighbour (`pi:step-conversation`), and the sidebar answers from
the rows it is actually drawing — project folds, pinned rows and the archived
filter included — so the step follows the column, wrapping at both ends. When
the active conversation is not mounted (its project is folded, or the column is
on a filtered list that hides it), the sidebar falls back to the store's
non-archived newest-first list, so the key is never inert. The list order lives
in one pure function, `neighbourConversation` in `lib/conversation-nav.ts`
(an absent active file starts at the first row going forward, the last going
back); `tests/conversation-nav.test.ts` holds both sides and the shell's dispatch.

**Opening a conversation reveals its row.** A selection made by the search
dialog, a shortcut or the launcher expands the project that holds it — the
`collapsedProjects` set loses that path — and scrolls the row into view once it
is rendered. The reveal is keyed by the active conversation, so a background
session refresh does not move the column while the reader is somewhere else.

**Project folds survive a relaunch, and what the app restores is not a reveal.**
The open/closed state of every project row is a view preference in
`src/renderer/src/lib/sidebar-project-fold.ts` (localStorage, keyed by the
folder's normalised path), so the column comes back as the reader left it
instead of opening every project. What the app itself puts on screen is not a
selection: a launch or reload restore (recorded by the store under the
conversation's stable `clientKey`), the return from Settings, and Pi writing
the reader's draft to disk all leave the saved folds alone.
`src/renderer/src/lib/sidebar-reveal.ts` holds that reading and the window's
memory of the conversation the column is standing on, because the sidebar
unmounts while Settings is open. Only a selection the reader makes expands a
folded project, and that expansion — like a row's own toggle — is what the next
launch remembers. A sidebar filter still opens every project for display only
and never rewrites the saved folds. `tests/sidebar-project-fold.test.ts` holds
both modules and the wiring.

**The search dialog is keyboard-complete.** Enter in the field opens the top
result — projects first, then conversations, then message hits, in the order
they are drawn — and ArrowDown moves into the results. Inside them the arrows
walk the rows and ArrowUp at the first returns to the field; Escape closes from
either place. Rows carry `data-search-result`, and the dialog's arrow handler
acts only when the event starts on such a row, so the field keeps its own
combobox keys (recents use the same Up/Down when the query is empty).

**The conversation search has a chord.** Its only door was a button in the
sidebar head, so with the sidebar collapsed — or without a pointer — the dialog
could not be reached at all. `Ctrl+Shift+F` (`search-chats`) opens the sidebar
and asks it for the search, the dialog's own field takes the keyboard, and
Escape hands it back to the search button. The sidebar has carried the signal
plumbing (`focusSearchSignal`) since the conversation list was refactored, with
nothing ever raising it; the state and the prop are wired now. Measured with
`output/audit/check-search-chord.mjs`: collapsed sidebar → chord →
`sidebarAfterOpen: "open"`, `focusAtOpen: "input"`, Escape →
`returnedToTrigger: true`. `tests/shortcuts.test.ts` pins the binding and both
sides of the wiring.

**An empty column carries its next step.** The flat conversation list offers
*New chat* when it has no rows — except in archived-only mode, where a new chat
is not the missing thing — and the first-run project tree offers *Open project*
(`pickWorkspace()`). Its line says "No projects yet.", not "No project selected
yet.": there is nothing to select.

**The project on screen follows the conversation.** Selecting a conversation
resolves its folder (`workspaceOfSession`) and writes `workspace` in the same
commit as the transcript: a New chat, a Git read or a runtime start issued before
the `activeWorkspaceId` write came back used to land in the folder of the
conversation the reader had just left. The settings answer is guarded by
`projectEpoch`, not `workspaceEpoch`: a view-only change (New chat, another
conversation in the same folder) must not discard it, while a newer *project*
change still owns the answer. A click inside the project already open writes no
settings at all. `switchProject` answers `undefined` when a newer navigation
overtook it, and a caller with a follow-up action (*New chat in this project*)
stops instead of acting on a project that never became active. The row reveal in
the sidebar marks itself done only after it actually scrolled: the conversation
list can land a frame later, and the old mark made the reveal a one-shot any
refresh could cancel.

Opening a conversation does not start Pi. A conversation that stays on screen
for a moment prewarms its own process in the background (`schedulePrewarm`),
and focusing the composer starts a cold runtime; the prompt itself is still sent
only when the user submits it. A prewarmed process carries the speculative mark,
so moving the view on stops it again. `SessionSupervisor` holds one process per
hot conversation, and the same JSONL never has two writers (`fileOwners` and the
per-file lock keep every open session file single-writer). Separate
conversations in the same working directory claim `'shared'` access and run
concurrently; desktop Git writes take `'exclusive'` access via `withCwdLock`
(blocking while any overlapping conversation is working, and queueing new
prompts until the exclusive lock releases). The working-directory gate is shared
across app processes. Parent and nested folders overlap; sibling folders remain
independent. A Git write started during local lease cleanup waits for that
cleanup before checking whether it can claim the directory.
Switching projects is also only a view change. Closing or removing a workspace
is what stops that folder's processes — but **removal never waits for them**:
`workspaces:remove` writes the settings first and lets `stopCwd` drain behind
it, because a busy agent can spend its whole seven-second abort timeout and the
row used to sit on screen for all of it. `stopCwd` claims the folder
synchronously, so nothing new starts there while the old runtimes shut down.
The removal also answers with the settings it wrote, so the renderer does not
re-read them under the settings lock a second time.

**A new chat is warmed at once, and New chat does not throw it away.** The app
opens on a new chat, and that chat used to have no process: the first prompt
paid Pi's whole start-up (measured 4.3 s with a reader's own loadout of seven
extension packages and three MCP servers, 13 s on a cold cache) before a byte
left for the model. `schedulePrewarm` therefore warms a draft immediately —
not on a timer — because a draft is the box the reader is about to type in.
**The warm is asked for on a zero-delay timer, and the request is sent
while the reader is still typing.** The gap between the composer appearing and
the request reaching the supervisor is the renderer's own first paint
(measured at 396 ms), and it is *not* on the reader's critical path: they are
typing, and a prompt cannot leave before they send it. Moving the request
ahead of that paint was tried and reverted — it overlaps the warm with the
start-up's own state transitions, and it broke four store invariants
(the no-project choice, a send that outlives the view, a held prompt, and a
stop that captured its target). `scripts/perf/boot-window.mjs`
measures the whole road — launch, composer, warm request, ready — and fails
above 1000 ms (`node scripts/perf/boot-window.mjs`, needs `npm run
build`); it reads the store through `PI_DESKTOP_DEV=1`, which exposes the
renderer store the way the screenshot harness does, without taking the app
down with it. A saved conversation keeps its 1 s delay: the reader is reading
it, not typing into it.
Warming a draft is safe even though it has no
session file: **Pi announces the JSONL path it would write but creates nothing
until the first message**, so an unused chat leaves nothing on disk. What it
does leave is a draft id that must stay a draft: `boot` skips the
draft→file bind for a speculative start and only claims the announced file in
`fileOwners`; a `get_state` on a prewarm-only runtime is a read and does not
bind either; the first real use (`ensure` without `prewarm`, or the prompt
itself) calls `adoptAnnouncedFile`, which binds before the prompt can be
written. The renderer holds the same rule from its side: a ready reading for a
prewarm-only draft neither refreshes (`refreshState` would rekey to the empty
file) nor rekeys on its own, and leaving the chat stops the process
(`stopPrewarmOnlyRuntime`). `newChatDraft` keeps the blank new chat that is
already on screen, so the New chat click in the first seconds keeps the process
warming the box instead of minting a second empty id and paying the start-up
after all. `output/audit/check-cold-start.mjs` measures the whole road — the
real New chat button, the real composer, the real send — against a local
provider stub and fails above 500 ms with a warm process
(`node output/audit/check-cold-start.mjs`, needs `npm run build`);
`tests/new-chat-prewarm.test.ts` and the last two cases in
`tests/supervisor.test.ts` pin the store and the bind rules.

**A draft pointer belongs to the folder its draft was started in.** The
`lastDraftKeys` pointer is what New chat reopens, and it is written by whichever
conversation is saving — a background run can save while another project is on
screen. Recording that draft under the project on screen made the next New chat
in *that* project reopen the other project's draft, and the draft's thread keeps
its own `status.cwd`, so the chat (and its Pi) began in the folder of the
conversation the reader had left: a New chat that "went to magpie". Two guards
hold the rule (`draftBelongsToProject` in `composer-drafts.ts`): a pointer is not
written under a project it does not belong to, and a remembered pointer whose
draft has a different folder is not reopened — a fresh id is minted instead. An
unstarted draft (no cwd) still belongs wherever it is asked for; a projectless
New chat does not revive a project folder.

The sidebar running mark reads `threads[file].isStreaming`. `stop()` aborts the
conversation on screen, not whichever one happens to be running in the
background.

**Delete is final; Archive is the reversible action.** `removeSessionFile`
unlinks the verified JSONL inside the session root while its mutation lock is
held — it must not use `shell.trashItem`, because a deleted conversation must
not leave a recoverable copy in the OS Recycle Bin. The confirmation body says
the session file will be permanently deleted; keep that copy explicit.

**Archived conversations are grouped by project in the single list.** The flat
column ("Single list") has no project rows at all, which is what makes it quick
to scan — but an archived conversation is exactly the row whose folder is not
obvious from its surroundings. `groupArchivedByProject` in
`lib/sidebar-view.ts` therefore takes archived rows out of the column and puts
them back below it, one heading per project: the caller's project order holds,
a folder that order does not name still gets a heading from its own folder name,
and archived chats with no folder close the list. The head is a **fold control**:
a button carrying a caret and `aria-expanded` that opens and closes that
folder's archived rows, never touching the runtime. The open/closed set lives in
the sidebar's own component state, so it lasts for the session rather than across
a relaunch, and a search opens every group, because a hit inside a folded group
would be invisible. Its glyph still hangs in the row indent so the project name
lines up with the conversation titles underneath. The
`All conversations (show archived)` filter also gets an `Archived` section head,
because the column above holds current work; in `Archived only` mode every row
is archived, so the group headings speak for themselves. Tree grouping needs
none of this: its project rows already say where a conversation came from.

**Only a conversation list folds, and its label is the trigger.** The heads
that label conversations —「对话」over the single list, and「对话」over the chats
with no project — are one inline control: the name and its caret sit together at
the left, and the whole control is the button. It paints no surface of its own,
at rest or while pressed; only the caret turns to say whether the list is open,
and the label stays on screen so the folded list can be opened again. The
「项目 / Projects」head does **not** fold: the project rows are the tree itself,
and folding them away hides the list the reader opened the sidebar for. The
hover-revealed view menu keeps the right end of the head, apart from the fold
control. Open points down, folded points right. The state is a view preference
(`lib/sidebar-fold.ts`, localStorage) keyed per list (`chats`,
`chats-without-project`), so folding one list never folds another. A filter in
the sidebar's field opens a folded list, because a match hidden inside it is the
one thing a search must not do. `tests/sidebar-fold-head.test.ts` holds the
markup and the no-surface rules; `output/audit/check-chats-fold.mjs` measured the
rendered control (label plus caret is 40px wide inside a 213px head, 2px apart,
transparent at rest, hover and press).

### The name in the sidebar head

**The search button names its dialog only while the dialog exists.** The
conversation search surface is mounted only while it is open, so the button
carries `aria-controls={searchOpen ? 'conversation-search-dialog' : undefined}`
— a reference to an absent id is a dangling ARIA relation that a screen reader
reports (and an accessibility audit flags). `MessageItem` uses the same
conditional pattern for its disclosure — the goal bar carries none any more,
since a `role="dialog"` behind a fourth icon is exactly what it retired. The
main surface is
probed for that whole class of defect: controls with no accessible name, fields
with no label, dangling `aria-*` id references and duplicate ids, plus the search
dialog's reference in both states (`tests/ui-regressions.mjs`, and the same probe
over the main surface, the palette and Settings in
`output/audit/check-a11y.mjs`, which reads zero on all three).

**A highlighted row keeps its 12px hint readable.** `.launcher__hint` uses
`--text-tertiary`, which clears 4.5:1 on the launcher surface but not on the
highlighted row's `--bg-active` background — measured **3.84:1** in the real app.
The active row steps up to `--text-secondary` (≈5.9:1) instead of raising the
token for every row, where tertiary is correct. The probe now walks ten layers
(main, launcher, Settings, session tree, shortcut list, conversation search,
scheduled page, plugins page, tools panel, side chat) and each reads zero for
unnamed controls, unlabeled fields, dangling ARIA references, duplicate ids,
missing alt and low contrast; a layer's Escape is dispatched on the focused
element, because a React handler never sees a window-level synthetic key.
`tests/ui-regressions.mjs` computes the launcher hint's rendered colours against
its row and fails below 4.5:1.

**The chord that opened a layer closes it again.** A modal used to swallow every chord but the launcher's: `Ctrl+,` could open Settings and never close it, and `Ctrl+/` and `Ctrl+Shift+T` were the same story for the shortcut list and the session tree. The modal branch now recognises the open layer's own chord (`shortcutsOpen`/`sessionTreeOpen`/`settingsOpen`) and closes it before falling through, so each layer's toggle is a real toggle from anywhere inside it; other view chords stay blocked meanwhile (`Ctrl+N` does not start a chat behind the layer). `output/audit/check-layer-chords.mjs` measures all four — launcher, shortcut list, session tree, Settings — each opens as a modal, closes on its own chord and hands focus back to the composer, while `Ctrl+N` leaves the conversation alone. `tests/shortcuts.test.ts` pins the three new branches.

**Closing from the button that opened a layer hands the keyboard back.** The
search button toggled `searchOpen` directly and reset the query, so closing from
it unmounted a focused dialog and left focus on `<body>`: the next Tab started
from the top of the page. The click now routes through `closeSearch(true)` when
the dialog is open, which restores the trigger (and `useDialogFocus` also
captures the opener), while the paths that navigate — opening a hit, switching
project — still call `closeSearch()` and keep their own focus target.
`output/audit/check-focus-return.mjs` measures every layer (search by Escape and
by its toggle, launcher, Settings, session tree, shortcut list, scheduled page)
and all of them now end on the control that opened them; the toggle path was the
only one on `<body>`. The UI suite closes the search from its own button and
requires the trigger to hold focus again.

**A combobox controls only its popup.** The conversation search field's
`aria-controls` named the results region — static content — together with the
recents listbox, so the control relation pointed at something that is not a
popup. It now names `session-search-recents` only while that listbox is open and
nothing when it is closed, which matches its `aria-activedescendant` (set only
while a recent is highlighted). The launcher is the reference case: one named
listbox, every option carries `aria-selected`, and the active descendant
resolves to an option inside that listbox. The UI suite asserts the search
field's relation and the launcher's listbox/options/active descendant, and
`output/audit/check-a11y.mjs` reports listbox and combobox semantics for every
layer (all ten read zero).

The app's name is a **drawing, not text**. `PiWordmark`
(`components/PiWordmark.tsx`) fills "Pi Desktop" one pixel at a time on a
5-column cell, so it reads like a terminal (TUI) font: no pixel font ships with
the app, and the system UI font does not read as a terminal. The grid is 56x8
(7:1 — the `p` descends into the eighth row) and the glyph table is duplicated
in `scripts/make-wordmark.mjs`, which writes `build/wordmark-pixel.svg`, and
inlined once more in `src/renderer/index.html` for the startup screen — that
screen paints before React, so it cannot use the component, and an `<img>`
would arrive a frame late and lose `currentColor`. All three are the same
drawing and must stay byte-identical; `tests/wordmark.test.ts` checks the
component, the asset and the inline copy. The mark inherits `currentColor` so
it follows `--sidebar-text` (and the startup screen's `--text-primary`),
`shape-rendering: crispEdges` keeps the steps square, and only the dot of the
`i` wears the logo's coral.
Do not "fix" it back into a `<span>`: the sidebar head has no font-size rule for
the name any more, and nothing ellipsises it — at the 200px minimum width the
mark leaves ~22px of slack before the search button.

### What a row says about itself

A conversation row carries **one** mark, and the mark is derived, never
stored twice: `sessionIndicator()` in `src/renderer/src/lib/session-indicator.ts`
turns the thread into `needs-input` / `error` / `unread` / `running` / `idle`,
and the row writes it into `data-indicator`. The precedence is the point: a
waiting dialog outranks everything, a failure outranks an unread answer.
The failure mark is the same `CircleAlert` drawing the failure banner wears
(a 12px glyph in the 14px slot), not a red dot: error and unread used to be one
6px dot in two hues, so the one state a reader must not miss was told apart by
colour alone. `sessionMark()` is the one mapping (spinner / alert / dot /
badge / none); the unread answer keeps the accent dot, the running row the
spinner, and a blocking question the one pill allowed to shout. The project
summary hangs the same alert glyph in its action slot. A folded running
project draws **no running mark** there: its name already pulses
(`project-running-pulse`), and one state said twice reads as two — the status
span keeps its "Running" label for assistive technology without a drawing.

`unread` and `error` live in `thread.notice` and mean the same thing — *there
is something in this conversation the reader has not looked at*. A run that
settles while another conversation is on screen leaves the mark behind;
opening the conversation clears it (`selectSession` / `openWorkspace`), and a
new run clears it too. A conversation the reader is watching leaves no mark:
it speaks for itself. Do not add a second flag for "the reader has not looked
at this" — one mark, one place.

Deleting a conversation is not another stored mark. The confirm closes before
the file is gone, because the runtime has to stop first, and that wait used to
leave the row looking exactly as it did. While `deleteSession` is in flight
that one row is busy: its spinner says *Deleting…* instead of *running*, and
the action slot — already outside the title column — reads the same word. Stopping
a run from that row is the same kind of wait: while its phase is `aborting`,
the stop control is replaced by *Stopping…* and the menu will not send another
stop. Renaming stays in the field until the file answers: the field reads
*Renaming…* and will not take Escape, and a failed rename leaves the draft
there to try again. Renaming a project is the same wait against the settings
file: the field reads *Renaming…*, Escape does nothing until the write
finishes, and a failed write leaves the draft. The
other rows stay usable. The words leave with the row. The archived list has
no spinner slot, so that same wait replaces the row's delete and unarchive
actions with the word. Removing a project is the same kind of wait: the settings write, and a switch when that project was the open one, used to leave the row looking idle. While `removeWorkspace` is in flight that one row reads *Removing…* and will not open. A project asked for while a run is still going waits until that run settles. That one row reads *Waiting…*; the other rows do not, and the name does not grow a dot. The view menu (group, sort, archive) closes on the click, so the button that opened it reads *Updating…* and will not open again until the settings file answers.

A project row wears an **icon** and a **tint**. The emoji and the tint live
in the workspace (`Workspace.icon` / `Workspace.iconColor`), and the picker
hangs off the project icon itself, which is a control of its own — clicking
the icon opens the picker, clicking the rest of the row still only folds the
list. The icon list and its keywords come from MCode's own picker
(`src/renderer/src/lib/project-icon-data.ts`, generated), so the same words
find the same emoji in both apps. The tint is a token, never a literal: the
component writes `data-icon-color` and the stylesheet picks the hue.

**The emoji grid is one Tab stop.** Its options carry a roving tab index (the
project's current emoji, else the first match): Left/Right move one cell,
Up/Down one rendered row, Home/End go to the ends, and Up from the first row
returns to the search field. The popover's own arrow walker is stopped for the
keys the grid owns, so focus moves once rather than twice. Escape closes without
picking.

### The row's hover card

A row's details live in a **card**, not in the native `title` attribute:
`SidebarTip` (`components/SidebarTip.tsx`) draws a label/value list in a portal,
positioned from the row's own rectangle, so a scrolled or clipped list cannot cut
it off and the card never covers the row it describes. `useHoverTip` owns the
"pointer is resting here" state for one row and returns handlers that go on the
row's own button — never on a wrapper element, because the rows are laid out to
the pixel and a wrapper would move the title. The delay before it appears and
the grace period after the pointer leaves are both there so moving across the
list to click something does not flash a card. A `focus` event opens it only
when it did not follow a pointer press: a click focuses the button too, and a
card that popped up on every click would stay over the list. Do not test
`:focus-visible` for that — it is a heuristic, and it is false for a
programmatic focus. One card exists at a time, so it has one fixed id
(`SIDEBAR_TIP_ID`) and the described row carries `aria-describedby` only while
the card is up.

**The conversation card is a fixed, compact size; the project card sizes to its
content.** A conversation row's card is a glance — a title, then a clock row and
a folder row — so it holds a fixed **248px** (`calc(248px * var(--font-scale,
1))`, capped by `calc(100vw - 24px)` for a window narrow enough to clip it)
instead of growing with a long session name: a card wider than the 280px sidebar
it sits beside covers the conversation it points at. It is also the compact
variant — `--text-small` title, `--sp-3` padding, `--r-md` radius, `--sp-1` row
gap, `--sp-2` title margins, glyph in the label column — which holds the whole
card under 90px tall. The project card keeps `width: max-content` up to 320px
because it carries label/value rows. `tests/sidebar-tip.test.ts` holds the
declarations; `tests/ui-regressions.mjs` measures the painted card (a fixed
248px, at most 90px tall, measured after the pop animation settles) and
`output/audit/check-tip-size.mjs` prints both a 17-character Chinese title and a
short one at 248 × 84.6.

The card answers "when" and "where": `Created` is the moment the row joined the
list, `Conversations` its count, `Path` the project folder. The conversation
row's `Path` is `SessionMeta.cwd` — the folder the agent runs in — and never
`SessionMeta.file`, the JSONL under Pi's own `~/.pi/agent/sessions` storage; the
latter answers "where is the transcript cached", which is not what the row is
asked. A project has no start date
of its own when it is known only from sessions, so `collectProjects` falls back
to its oldest conversation; `Workspace.createdAt` is written when the folder is
registered and stays absent for a folder registered before the field existed —
never `0`, which would read as 1970. A conversation's start comes from Pi's
session header (the first JSONL line, never rewritten); `updatedAt` cannot stand
in for it because a resumed session moves that forward on every message.

### Project order

The order of project rows is `settings.projectOrder` — the path list the user
arranged, and it includes folders that are only known from sessions. The
`workspaces` array is registration data, not a sort key; selecting a project
adds its workspace without moving its row. `lastOpenedAt` is activity metadata
and never sorts anything. `dedupeWorkspaces` keeps a duplicate in its original
array position, so saving any setting cannot pull the active project to the top
and undo a drag. A drag starts as soon as the pointer moves a few pixels (no
long press), shows a drop line where the row will land and auto-scrolls near the
list edges; the project action menu offers the same move as *Move up* /
*Move down* for people who would rather not drag. Both paths write
`projectOrder` and the workspace array. `output/audit/sidebar-order-check.mjs`
drives a real mouse through both; `output/audit/sidebar-session-order-check.mjs`
covers a folder discovered from a session becoming registered.

### Desk pages

「插件与技能 / Plugins & skills」and「定时任务 / Scheduled tasks」are desk
pages, not dialogs. Their sidebar entries toggle `deskPage`, and `App` renders
only `<div className="desk-page">` inside `main__body`: the composer, GoalBar,
widgets, task rail **and the corner tools-panel toggle** all belong to the
conversation branch and must not sit underneath the page. The toggle is drawn
only while no desk page is open — it floats over the content row's top-right
corner, which on a desk page is that page's own header, so leaving it there put
a conversation control over a page that has nothing to do with the
conversation. The tools panel closes with the conversation branch as well: with
the toggle gone nothing would close a panel left open over the page, and the
panel's pages read the project and the session, not the desk page. There is no
Back control in the
titlebar; selecting a conversation, starting a new chat, or clicking the same
sidebar entry again clears `deskPage` and restores the conversation unchanged.
Destructive confirmations stay inline as well: deleting a scheduled task asks
in its detail pane, so these pages never open a native or modal dialog. The
scheduled page is a DSH-shaped master-detail: list rows only select, and the
47% right pane owns the editable rule, run history, pause/more/close controls
and the inline delete confirmation.

**The task list is one keyboard column.** Its rows carry `data-scheduled-task`:
Up/Down walk them and Home/End jump to the ends, and moving focus selects the
row so the detail pane follows, exactly as a click does. Each row is still a
button, so Enter and Space keep their native activation.

**The New task form starts at its name.** `openNewTask` focuses the title input
on the next frame, after the detail pane mounts, so the next keystrokes name the
task instead of activating the button that opened the form again.

**A half-written task is not thrown away by a click.** The pane is a
master-detail: clicking another row, *New task* or the close button used to
replace the form on the spot, and a typed prompt — a multi-line one — went with
it. All three now check `dirty` first and park the switch in `blockedSwitch`;
the pane keeps the text and shows an inline `Unsaved changes` bar (*Keep
editing* / *Discard changes*), and the switch runs only after the reader answers
or a save leaves the form clean. The bar is inline because a desk page never
opens a modal. Measured with `output/audit/check-scheduled-unsaved.mjs`: *New
task* while dirty is blocked and *Keep editing* keeps the title, the close
button shows the same bar with the draft intact, and *Discard changes* closes
the pane. `tests/scheduled-tasks.test.ts` pins the three guards.

**A task is created in the form or in a conversation.** The page's *New task*
control is one dropdown with two doors: *Create directly* opens the form, and
*Create in conversation* opens a new chat in this project and sends a first
prompt asking Pi to interview the reader and create the task. That chat is
seeded into Default mode (`newChat({ agentMode: 'default' })`), because the
scheduling tool is a working-mode tool even when new chats default to Plan Mode. The agent gets a
`desktop_schedule` tool in Default, Goal and Plugin modes, except in a run
that a scheduled task started, because a background run's approval card would
have nobody in front of it. A scheduled run is also seeded into Default mode,
whatever the saved Plan Mode default says: it has work to do, and Plan Mode
would leave it the read-only tools. That process keeps the loadout until it retires, so
a reader who opens the task's conversation in the next ten minutes asks from a
process without the tool; a new chat (or the retried process) has it. The
reverse holds too: a scheduled run that joins an already-hot conversation keeps
that process and its tool, and any approval it asks for lands in the reader's
window — the exclusion is a start value, not a per-run lock. The tool asks the missing requirements with
`desktop_ask_user`, then calls with `title`, `prompt`, `kind`/`at`/`time`/
`weekday`, an optional `project` name (the conversation's own folder is the
default), and optional `model`/`thinkingLevel`/`sessionMode`. It reaches
`src/main/scheduled-tasks-bridge.ts`, a token-guarded loopback server (endpoint
and the conversation's cwd in the child's environment) with one route,
`POST /v1/schedule`; the bridge resolves the project, validates the schedule and
calls `ScheduledTaskService.createOne`, so a conversation writes the same file
and emits the same `changed` event as the form. A projectless conversation is
answered with the registered project names instead of a guess. The call is not
exempt from the permission gate — a task that runs later is a write, and the
approval card is the last look at its prompt and schedule — and
`desktop_schedule` is a local tool to the memory policy, so it does not mark the
conversation as external context. The conversation door honors the unsaved-form
guard (`kind: 'conversation'`): a typed task is never discarded by it.
`tests/scheduled-create-modes.test.ts`, `tests/scheduled-task-bridge.test.ts` and
`tests/task-modes.test.ts` hold the wiring, the request reading and the tool.

**A running task must be stoppable from that pane.** The run owns a Pi process
under a draft session key, and the pane disables pause, more and delete while it
goes — so without a stop action a hung run (a prompt response that timed out
while the agent kept running) left the task `running` until the app restarted.
`stopRun(id)` stops that one process through the supervisor; Pi publishes
`agent_settled`, the usual settle path records `aborted` and releases the run
lock and slot, and the schedule is untouched (`enabled` and `nextRunAt` survive).
Removing a task stops its run for the same reason: a deleted task must not leave
an agent working where nothing can see it.

A recurring occurrence is skipped only when the saved run matches a live lease.
A lease taken before the run is saved, or left behind by a dead process, leaves
the occurrence due so the scheduler can run it when the lease clears.

**An unreadable `scheduled-tasks.json` is set aside, not pinned.**
`recoverInvalidTaskFile` rechecks the current file under the same lock used by
writers. It renames confirmed corrupt data to `scheduled-tasks.corrupt-<stamp>-<id>.json`
and continues from an empty list. Lock contention leaves recovery for the next
refresh. Pinning the bad version's fingerprint (the old
behaviour) left the page empty for good: every write still started from a list
that could never load, so a new task could not be created either and the only
clue was a console line. Only a *content* error is quarantined — a file with no
id, title or usable schedule is dropped per record with a count in the log.
An I/O error preserves the last successfully loaded list until refresh succeeds.

A scheduled task carries its own project, prompt, schedule, **model and
reasoning effort**. Empty model/effort fields mean "follow the app's saved
default" and must stay absent from `scheduled-tasks.json`. The effective choices
are passed as Pi arguments for that run. Editing is allowed while a task runs
(the change reaches the next run). A finished one-time task keeps its past
date so its title, prompt, model or effort can be edited without
rescheduling; an enabled task still has to point at the future, and editing
never re-enables a paused task. *Stop the running task* reads *Stopping…*
only while that stop is the one in flight — a save or a pause of the same
row does not rename it. Pausing or resuming reads *Pausing…* or *Resuming…*
on that icon, and a run or a save does not rename it. Deleting one keeps the question up and reads
*Deleting…* until the task is gone; Cancel does not hide that question
while the delete is still in flight.

**A pinned model the app no longer offers is not passed to Pi.** Pi's CLI
accepts an unknown id under a configured provider as a custom model, so a task
pinned to a removed or disabled model would keep calling it instead of failing.
Before a run, `ScheduledTaskService` asks `listAvailableModelSpecs`
(`src/main/model-availability.ts`) for the models this app can start: a
configured provider's current enabled models, Pi-managed runtime models and
Pi's bundled catalog — a configured provider's own list wins over a stale
runtime copy. A pinned spec outside that set falls back to the app default, and
if that is gone too the run starts on the first model the app can actually use
— a concrete id, so a hot conversation cannot keep the old one just because no
`model` flag was passed. An unreadable catalog or an empty reading leaves the
pin untouched. The
form labels an unavailable pin *Unavailable* and says runs use the app default
until another is chosen. `tests/scheduled-tasks.test.ts` and
`tests/model-catalog.test.ts` hold the fallback chain, the source split and the
helper.

**A task either starts a new conversation per run or continues one.** A run used
to mint a fresh `draft:` key every time, so a daily review could never remember
yesterday's numbers. `ScheduledTaskInput.sessionMode` is now the task's own
choice: absent or `new` keeps a fresh conversation per run (the default, and
what every stored task without the field means), while `reuse` passes the
conversation the previous run wrote as `ensure({ sessionFile })`, so Pi resumes
the same JSONL and keeps its context. The service remembers that file in
`reuseSessionFile` — written only after a run that actually produced a session,
never cleared at launch (a failed run must not lose the pointer), and cleared
when the task goes back to `new`. A recorded file that no longer exists is not
resumed: the run starts a new conversation and records that one instead.
`sessionMode` is stored only when it is `reuse` (absent means `new`), and the
form's note changes with the choice. `tests/scheduled-session-mode.test.ts`
covers reuse across two runs, a missing file, and the switch back to `new`
(including the JSON on disk).

### The row never moves

The actions of a project row live in a **slot that is always there**
(`--sidebar-action-slot`, 60px). The slot is empty at rest and fills with the
buttons on hover or focus, so the title keeps the same width whether the row
is hovered or not; the conversation count is not shown on the row. Do not
"solve" an overlap by changing the padding of the row on hover — that re-flows
the title. Measure it instead: `output/audit/hover-check.mjs` drives a real
mouse over the row and compares the geometry before and after.

A conversation row is the same rule one step down, taken further: its mark (the
dot or the spinner, sharing one 14px slot) hangs in the row's indent
(`--sidebar-session-indent`, which is the project's own text column) and is
positioned out of the flow. A running row and a silent row therefore start their
titles on exactly the same column — the column the project name uses — and the
mark sits concentric with the project icon above it. Never put the mark in front
of the title as a flex child: that is how one running conversation shifts every
other row's title out of alignment.

**A running conversation's stop control does not move its row either.** The
trailing controls of a conversation row share one fixed slot
(`--sidebar-session-action-slot`, 45px: the 20px stop control, its 1px gap and
the 24px more button), reserved on idle rows too. The stop control appears only
while a run is live; without the reservation the title shortened and the
pull-request mark at its right edge stepped 21px left the moment a run started,
so one row's PR icon sat out of the column the others shared. Touch surfaces
widen the two controls to 26px and 30px and the slot to 57px. `Stopping…` and
`Deleting…` still name their wait in that slot and may grow it while the word is
on screen. `tests/pull-request.test.ts` holds the token, the slot and the touch
override.

**The “matrix” is a pixel grid, not falling characters.** The sidebar mark's
matrix variant is a 5×5 grid of 2px pixels with 1px gaps — 14px square, filling
the same reserved slot as the dot and spinner. Every pixel is the **accent ink**,
the one colour every running cue wears — there is no glow ink and no green — and
only its opacity moves: each pixel's delay is its **angle around the centre**, so
a narrow lit band travels clockwise around the dim grid — one revolution per
1.8 s — instead of crossing it on a diagonal. Two pixels on one ray share a
phase and light as one arm, and the centre pixel, which lies on every ray at
once, takes the start of the revolution. The component turns that angle into a
fraction of the stylesheet's clock (`MATRIX_CYCLE_MS` in `RunningMark.tsx` and
the `1.8s` in `sidebar-workspace.css` are one number), so moving one without the
other would spiral the sweep instead of turning it. The pixels keep their 2px
square; a scaled 2px pixel lands on fractions and shimmers, so the sweep never
changes their size. Do not draw the matrix with katakana or any other glyph: it
reads as text, it is not the app's pixel language, and at this size the columns
cannot be wide enough to keep characters apart. The `Loader2` fallback is hidden
(`opacity: 0`) while the grid runs and returns with reduced motion, when the
grid is hidden, because a still grid says nothing about ongoing work.
`tests/live-animation.test.ts` holds the grid, the clockwise phase and the clock
it is measured in, the single ink, the hidden fallback and the reduced-motion
swap.

## The composer

The bar inside the box holds the same two controls in every state: `+` (the add
menu) on the left and the round send button on the right. Nothing about the
composer is conditional on a run — the model, reasoning and session controls
used to live in this bar, which is why starting or sending used to rearrange it.

**The box grows to five lines and then scrolls.** The textarea follows the prompt
until five lines are visible and scrolls inside itself after that, so a long
prompt cannot push the conversation it belongs to off the screen. The limit is
the stylesheet's, written as a line count (`--composer-lines: 5`) so a font-scale
preset keeps the same number of visible lines; `Composer.tsx` reads the resolved
`max-height` back once per box measurement instead of keeping a pixel constant of
its own. `tests/composer-lines.test.ts` pins both halves.

**A settled turn can guess the next prompt, and Tab takes it.** With
`promptPrediction` on (Agent settings), a turn that settles in the conversation
on screen asks for one throwaway Pi call — the auto-title process shape
(`--print --no-session --no-tools --no-extensions --no-skills --no-mcp
--no-context-files --no-approve`), reading the newest few messages with tool
output left out, clipped and secret-redacted. The reply is cleaned to one line
or refused, and any failure is silent. `src/main/prompt-prediction.ts` builds
and runs the request; `predictions:suggest` reads the session through the same
verified handle every other session read uses. The renderer keeps one
suggestion, keyed by the session it belongs to (`promptPrediction` in the
store): it is drawn as ghost text over an empty composer, in place of the
placeholder, with a `Tab` key hint. `lib/prompt-prediction.ts` owns the rules —
the ghost belongs to an untouched box on its own conversation, and no list or
running turn is up. Tab accepts it only after the `/` and `@` lists have had
their own Tab; Shift+Tab still leaves the box. Typing, attaching anything,
sending, switching conversations and turning the setting off all drop the
suggestion and invalidate a guess still in flight. Failed or refused model
replies show nothing rather than a second answer;
`tests/prompt-prediction.test.ts` holds the request, the sanitizer, the
acceptance and the clearing.

**A prompt keeps the lines it was typed with.** The newlines in the box are the
reader's own structure, so the user bubble renders Markdown with `breaks`, and
`lib/remark-soft-breaks.ts` turns each soft line ending into a `<br>` — the
prompt is quoted, not written. A reply keeps the standard reading, where one
newline inside a paragraph is a space; an assistant message must never opt in.

**A new chat puts the caret in the box.** `newChat` dispatches
`pi:focus-composer` after the branch has rendered; the main composer focuses and
puts the caret at the end. It skips the request while a dialog, menu, lightbox or
covering tool panel owns the keyboard, so a New chat command cannot pull focus
out of a layer that is waiting on an answer.

**A new chat keeps the project's unsent draft.** A chat Pi has never written has
no row in the sidebar, so its unsent text is reachable only through the project's
`lastDraftKeys` pointer; minting a fresh `draft:` id moved that pointer and left
the prompt behind, which is how New chat and `Ctrl+N` used to discard a prompt
the reader was still composing. `newChatDraft` therefore opens the remembered
draft while it holds content (and mints an id only when there is nothing to
carry), and a draft a run already owns keeps its own key instead. The cost is
deliberate: in a chat that was never sent, New chat is not a way to empty the
box — select and delete is. `tests/session-switch-lifecycle.test.ts` pins the
survival of the text and the recall after leaving for another conversation.

The round button stops an active run while the composer is empty or a submission
is awaiting confirmation. When there is a draft to send, the button sends it
and Escape remains the stop shortcut. There is no second stop control under the
box: one that appeared only while a draft existed read as a popup and moved the
usage line every time the reader started typing. A submitted draft stays visible
and on disk until acceptance. Acceptance clears the draft that was submitted if
it still matches the editor, so an edit made while waiting survives.

**An interjection steers the turn already on screen.** A prompt sent while the
run is live is not a message for the next turn: the reader is looking at the
answer it is about, so the composer always sends it as a `steer`
(`const kind: QueueKind = 'steer'`), and Pi reads it at its next step. The
"Follow-up handling method" choice in Settings is gone with the queue path —
turning Enter into "hold this for later" is exactly what the reader does not
mean when they type into a working conversation — and `Settings.followUpMode`
survives only so an older settings file still parses. `tests/usage-line.test.ts`
holds the composer to the one kind and refuses the retired setting.

**Escape is the stop key, and only a key nobody took stops anything.** `Composer`
stops the run from a window-level Escape whose `defaultPrevented` is false.
Every control that closes itself on Escape — a rename field, a hover card, the
update tip, the tab menu, a new branch name, the tool panel's restored or closed
state — must `preventDefault()`, or cancelling
it also aborts the agent's run. Both card
systems count: `SidebarTip` (sidebar and title-bar rows) and `HoverTip` (any
`[title]` control), and the in-thread card only takes the key while it is
actually on screen, so a pending hover never swallows a stop. A global handler
that only acts while something it owns is up (the transcript's selection bar)
checks that first, so an Escape with nothing to close still reaches the stop.
`tests/escape-ownership.test.ts` pins the individual cases and also walks every
`.ts`/`.tsx` under `src/renderer/src`: an `'Escape'` the nearby code never marks
fails the suite (only the tray window and the shortcut-label table are exempt).
The window for "nearby" ends where the next `'Escape'` starts, so one handler's
`preventDefault()` cannot pass for its neighbour — that is what catches a fix
applied to only one of the tool panel's two handlers.
`output/audit/check-escape-ownership.mjs` drives the project rename field, a
hover card, the maximized panel and the floating panel at the minimum window,
printing `defaultPrevented` (false before, true after, for each) plus where the
keyboard lands after the drawer closes.

**A pointer move over a tooltip host never forces layout.** `HoverTip`'s
`onPointerMove` used `host.getClientRects()` to notice a host that had gone; that
runs a synchronous reflow per pointer event, measured on the real app at
**0.8 ms median and 3.1 ms at the tail per move** while the transcript was
layout-dirty (`output/audit/probe-tip-cost.mjs`, 120 dispatched moves over a
title host). The handler reads `isConnected` — a flag — and only updates the
cursor now; the box check belongs to the frame path, the body `MutationObserver`
that coalesces to one rAF. That observer also watches the `class`/`style`/
`hidden` attributes, because Chromium drops `pointerout` when a hovered node or
its ancestor is hidden that way, so the frame path is what dismisses it. After
the change a dispatched move costs **0** (p95 0.1 ms) and calls no
`getClientRects`, the tip still paints, and a host hidden by a style flip is
gone within a frame. `checkVisibility()` is **not** a cheap substitute: it
measured 0.5–1.1 ms on a dirty document — the same reflow.
`tests/hover-tip.test.ts` holds the handler to the flag read, the frame path to
the attribute watch, and the frame path to its box check.

**A tooltip is the one surface that inverts its theme.** The bubble that replaces
the OS `title` (`.hover-tip`, `HoverTip`) is the light theme's inverse sheet —
near-black fill (`--tip-surface` #1b1b1b), white ink (`--tip-ink`), no visible
border (the fill is the edge) and a soft `--tip-shadow` — because a light grey
bubble on a white page read as another card on the page rather than as a label,
and a hint has to be the loudest ink on screen for the second it is up. The dark
theme cannot invert (a black pill on the #16181d canvas disappears), so there it
sits one elevation step above the overlay (`#2c3038`, a 14% white hairline, a
deeper shadow) and keeps the light ink; the path/mono variant takes
`--tip-ink-muted`, because the old `--text-secondary` was unreadable on black.
Never tint a tooltip with the accent or with a preset's surface: it is a label,
not intent, and the pair lives in the token layer (`--tip-*` in `tokens.css`,
`forced-colors` maps it to `Canvas`/`CanvasText`). `tests/hover-tip.test.ts`
holds the pair and the rule that the bubble consumes it — a return to
`.modal`'s surface-overlay + strong-hairline look fails there.

**No system tooltip can answer inside this window.** Lifting the title on hover
(`suppressNativeTitle`) covers a pointer the reader moved onto a control; it cannot
cover a control that appears *under* a pointer that is already resting — no
pointer event fires for it, so the OS bubble answers for something nobody
hovered — and it never saw an SVG `<title>`, which is an element, not an
attribute (every Mermaid diagram carries one). `lib/native-tooltip.ts`
(`installNativeTooltipDisarm`, installed once by `App`) is that guard: it keeps
the resting point, and whenever the document changes under it — a subtree that
mounts, a `title` React writes on a re-render — one animation frame later it
lifts the title of the element at that point, moving a title that was the
control's only name into `aria-label` first, and lifting SVG titles into the
diagram's `aria-label`. One frame per burst on purpose: the check costs a layout
(`elementFromPoint`), so a streaming transcript pays at most one per frame. It
does nothing while the pointer is outside the window, which is what keeps the
markup a test or a screenshot reads at rest exactly what the components wrote.
`tests/native-tooltip.test.ts` holds the name rule and the wiring;
`output/audit/check-native-tooltip-guard.mjs` measures the door (a titled box
planted under a resting pointer loses its title and keeps its name, an SVG title
goes, and a title planted after the pointer left stays).

**App-wide chords stay out of a single-line field.** The window handler in
`App.tsx` only steps aside for a modal and the launcher; a project rename is
neither, so `Ctrl+N` while renaming used to start a new chat and throw the typed
name away. The predicate is `isEditingField` in `lib/editing-field.ts`
(`input`, `select`, contenteditable, and any `textarea` that is not the
composer; focus inside the terminal counts too). A field keeps the chords that
change the view (new chat, project `Ctrl+1…9`, sidebar, focus-composer, model
and thinking cycling, side chat, terminal, and the conversation search), while
the chords that open a layer — palette, settings, shortcut list, session tree —
still work, because opening a layer is not a view change. A textarea is the
same kind of field: writing a scheduled task's prompt and pressing `Ctrl+N` used
to leave the page for a new chat and drop the draft. The composer keeps its
chords (`.composer__input` is the one textarea exempted), because there they are
part of writing a prompt and the draft survives a focus move.
The one other exception is the **terminal's own toggle**: opening the terminal
moves the keyboard into the shell, so `isEditingField` is true there and
`Ctrl+`` used to do nothing — the panel could be opened from the keyboard and
only closed with the pointer. It is exempt like the layer chords, and closing the
terminal (or the side chat) from its own chord goes through `closeChanges`, which
hands focus back to the panel's corner toggle instead of letting it fall to
`<body>` as the shell unmounts. `output/audit/check-terminal-focus.mjs` measures
both: the chord inside the shell reports `closedFromInside: false` before the
exemption and `true` after, with the keyboard on
`.shell__panel-toggle__btn`.
**A terminal is copied from the keyboard.** The pane had one Copy button and no
key, so a reader without a pointer could not take a command's output anywhere.
`Ctrl+Shift+C` (Cmd+C on macOS) goes through xterm's `attachCustomKeyEventHandler`:
it copies the selection and returns `false` so the shell never sees the key,
while a **collapsed selection leaves the chord to the shell** — `Ctrl+C` is how
a running command is interrupted, and a shortcut that swallowed it would be
dangerous. Measured with `output/audit/check-terminal-copy.mjs`: a pointer drag
leaves a selection (`selectionRects: 2`), the chord writes the prompt text
(`copiedWithSelection: true`, 68 characters), and with no selection nothing is
written (`copiedWithoutSelection: false`); with the handler made inert the same
run reports `copiedWithSelection: false`. `tests/tab-focus.test.ts` pins the
handler and the empty-selection guard.

**The ends of a long terminal buffer have keys.** xterm scrolls a page with
Shift+PageUp/PageDown, but the top and the bottom of the scrollback had no key:
after paging up, the prompt was back only with the wheel. `Ctrl+Shift+Home` /
`Ctrl+Shift+End` scroll to the top and the bottom through the pane's custom key
handler, which returns `false` so the shell never receives the key. Measured
with `output/audit/check-terminal-scroll.mjs` over a 120-line buffer: after one
page up the viewport starts at line 21; with the handler made inert,
`Ctrl+Shift+Home` leaves it at the bottom (first line 71), and with the handler
in place the viewport jumps to the buffer's first line with the last visible row
at 49 — the top of a 50-row screen. `Ctrl+Shift+End` is the pair and moves the
viewport back down (`23 → 73` with the shell busy), though the shell's own prompt
redraw can produce the same jump, so the Home case is the discriminating one.
`tests/tab-focus.test.ts` pins both branches.

**A terminal is pasted from a chord of its own.** `Ctrl+V` reaches the browser's
paste event, which xterm inserts — measured with
`output/audit/check-terminal-paste.mjs` (`ctrlVAllowedByXterm: true`,
`pasteEventInserted: true`) — but `Ctrl+Shift+V` did nothing at all. The pane now
reads the clipboard and feeds `term.paste(text)` (so bracketed-paste handling
still applies) and calls `preventDefault` before returning `false`: without that
the browser would fire a second paste event and the shell would receive the text
twice. Measured with `output/audit/check-terminal-paste-chord.mjs`:
`readTextCalls: 1`, `defaultPrevented: true`, the echo appears exactly once
(`singleInsert: true`), and the shell runs it (`outputLinePrinted: true`); with
the branch made inert the same run reports `readTextCalls: 0` and
`inserted: false`. A denied clipboard read shows the usual "clipboard is not
available" toast.

**The terminal's right-click menu is the pointer's door.** The shell had no
context menu at all — copy and clear were toolbar icons and paste had no
control. Right-clicking the pane now opens a `role="menu"` at the pointer with
Copy / Paste / Clear. Copy is disabled while there is no selection, the first
enabled item takes focus, arrows and Home/End walk the items, Escape closes and
hands the keyboard back to the shell (`closeMenu(true)`), and a pointer down
outside closes it without stealing focus. Measured with
`output/audit/check-terminal-menu.mjs`: `menuOpened: true`, `role: menu`, labels
Copy/Paste/Clear, `focusOnItem: true`, `copyDisabledWithoutSelection: true`,
Escape → `closedByEscape: true` and `focusBackInTerminal: true`; with a drag
selection Copy writes 68 characters (`copyEnabled: true`) and Paste echoes the
clipboard into the shell (`pastedEchoed: true`), each closing the menu.

`Thread.tsx` uses the same predicate for `Ctrl+F` and for the `Alt+Up/Down`
turn jumps: without it, pressing either in a rename field opened the
conversation search or scrolled the reading surface away from the caret
(reproduced in the UI suite with each guard removed, which is why the suite
opens a transcript before checking, and why it also checks that the composer
still answers the jump).
`tests/ui-regressions.mjs` renames a project and sends `Ctrl+N` and `Ctrl+F`,
then writes a task prompt and sends `Ctrl+N` again, failing if the field or the
page disappears or the conversation switches; `tests/shortcuts.test.ts` asserts
both sides of the guard (fields keep the chords, the composer does not).
`output/audit/check-shortcuts-in-fields.mjs` prints the draft id around the
rename, the task prompt and the composer, so the blocked and the allowed sides
are measured, not assumed.

**Pictures live in the Canvas, not a separate viewer page.** The standalone
Images page and its zoom/pan/copy/save stage retired once Canvas owned pictures.
`ProjectPictures.tsx` keeps the project picture hook and thumbnail strip Canvas
uses: one `fs:listImages` walk up to 1,000 pictures, a 60-thumbnail window with
Load more, lazy per-thumbnail reads (1 MB cap, IntersectionObserver), a roving
Tab stop and a broken-thumbnail fallback. The strip is a named group of
Add-to-canvas buttons, not a listbox; the arrow keys move its one Tab stop
without adding items. `ImageCanvas` is the only surface that draws a picture at
full size. A produced picture opens Canvas through `{ tab: 'canvas', image }`
(`openProducedFile`), and `ImageCanvas` imports that picture once the board is
ready; each request carries a sequence so asking again while Canvas is open
adds it again instead of being swallowed by a mount-only ref.

**A panel page loads its own stylesheet.** `browser-and-images.css` was imported
only by `InspectorPanel`, which no longer renders the Browser page or the
retired Images page. `ProjectPictures.tsx` and `BrowserView.tsx` import what
they draw, and the Inspector's import is gone. `tests/tab-focus.test.ts` holds
both imports and refuses the Inspector's.

**Both lists are two popups of one combobox, and the relations follow the
state.** While a list is open the box carries `aria-expanded="true"`, an
`aria-controls` naming that list's own id (a named `role="listbox"`) and an
`aria-activedescendant` naming the highlighted row (`role="option"` inside that
list); when both lists are closed all three are gone, so nothing points at a
widget that is not there. The command palette and the file mention list are the
two cases; on the mention side `.mention` is the listbox and `.mention__list` is
only its scroller. The Canvas picture strip is a group of Add-to-canvas buttons
with one Tab stop, not a listbox; `tests/ui-regressions.mjs` asserts the
relations for `/` and `@`, the closed state, and the strip's keyboard walk.

**A command row is a name and its sentence, nothing else.** The `/` list used to
reserve a shared name column — so every description started on one vertical line —
and close each row with a source badge (`应用` for an app command, `技能` for a
skill). Both were furniture: the badge said the same word on row after row, and
the column pushed the sentence away from the name it explains. `CommandPalette`
renders `.palette__name` then `.palette__desc` in one baseline row
(`.palette__text`, `gap: var(--sp-3)`), the name only carries a `max-width` so
one word cannot push the description out, and the badge element and its source
table lookup are gone (`COMMAND_SOURCE` is still the launcher's icon table).
`tests/command-palette.test.ts` holds the absence of the badge and the inline
shape; `output/audit/check-command-palette.mjs` measures a row (0 badges, the
description 8px after the name on the same baseline) and captures the list.

**A skill is printed by its own name, and nothing in front of it.** Pi names a
skill command `skill:<name>`, and the list used to spell that namespace on every
row (`/skill:pdf`). A level word in its place (`技能 /`) reads as a second name
down the column, so neither is printed: `commandDisplayName` in
`lib/command-label.ts` drops the namespace for display only — the command's own
`name` keeps it, because that is what Pi expands — and the glyph is what says the
row is a skill. The `+` menu's skill and plugin pages print the same name,
without a leading `/`, because the page already says the level.
`tests/command-label.test.ts` holds the strip (and an unnamespaced skill keeping
its name); `output/audit/check-command-palette-skill.mjs` renders a skill beside
app commands and reads the rows.

**The row's icon is a glyph, not a tile.** `.palette__icon` used to paint a
19px rounded square behind every glyph, tinted by the command's source
(`--violet-soft` for a skill, `--accent-soft` for an app command) — inside a
highlighted row that read as a second, selected control, and the tint changed
the icon's look per family while the row already said what it was. The tile and
its four per-source rules are gone: `background: none`, no radius, one ink
(`--text-secondary`) in every state, so a row's glyph looks the same whether it
is the highlighted one or not (measured with
`output/audit/check-command-palette.mjs`: transparent background, `rgb(104,104,104)`
ink, `0px` radius on both the active and the next row; `tests/command-palette.test.ts`
holds the absence of the tile, the tint rules and any `[data-active]` icon
override).

**The arrow walk scrolls the list, not the card around it.** Both lists in the
composer used `scrollIntoView({ block: 'nearest' })`, which moves every ancestor
it has to — the palette card, the composer's column, the page — so holding ↓ made
the whole palette travel while its list jumped a row at a time and the row landed
flush on the edge. `lib/reveal-scroll.ts` finds the row's own scroller by walking
up to the nearest element that actually clips it (`.palette__list`: 269px of a
776px list, inside a 340px card), scrolls that and nothing else, holds a 4px
`REVEAL_MARGIN` of air at the edge the row arrives on, and eases the move over
110ms (`prefers-reduced-motion` sets the offset directly). A held key retargets
the running ease instead of stacking animations. `tests/reveal-scroll.test.ts`
holds the arithmetic and the clamp; `output/audit/check-command-palette-skill.mjs`
walks the real list 14 rows (window scroll stays 0, the card's top stays 412,
the list's own scrollTop reaches 219, the row keeps 4px of air).

**An interjection belongs to the turn it interrupted.** A prompt the reader types
while the agent is working is a steering message: Pi hands it to the running
agent between tool calls instead of starting a request. The timeline used to
open a new turn for it, so the run read as two rolls — a second 用时 line and a
second token count under a second answer — for one piece of work. UserItem
now carries steering, set where the message arrives (live: the run id already
has items; replayed: the user record follows a toolResult, which is what a
steer looks like on disk), buildTurns folds such a message into the current
turn as Turn.steers instead of starting a turn, and AssistantMessage draws
each bubble where it landed (order) among the rows. One turn therefore carries
one RunSummary and one usageForTurn reading for the whole run, and the
incremental turn builder rebuilds the turn above an appended interjection rather
than treating it as a new prompt. tests/turns.test.ts holds the fold (and that
a prompt sent after the run settled still opens its own turn);
tests/thread.test.ts holds both markings.
**Both lists in the box are one keyboard walk.** The command palette and the
`@` file list take Up/Down (wrapping), Home/End and PageUp/PageDown; the page
step is read from the list that is open (`listPageSize`), so a short window
moves fewer rows than a tall one. The keys are only claimed while a list is up:
with no list, Home/End move the caret and PageUp/PageDown scroll the draft.
`lib/list-keys.ts` decides the move, `tests/list-keys.test.ts` pins it, and
`tests/ui-regressions.mjs` walks the real palette to its ends.

**A list follows the pointer only when the pointer moved.** Both lists scroll
the highlighted row into view; the scroll slides a new row under a cursor that
is standing still, and the browser then dispatches `mouseover`/`mouseenter` for
it. Following that enter took the highlight back from the key the reader had
just pressed — End reached the last of 21 commands, the list scrolled, and the
row under the still pointer put the highlight on 15. `lib/pointer-hover.ts`
(`useHoverSelection`) listens to `onMouseMove` and acts only when the position
actually changed: a repeated position is a scroll, not a move. A real move
still selects, so dragging the pointer down the list works as it always did.
`tests/list-keys.test.ts` holds the guard and both lists' use of it.

**A bubble that marks a position does not ease.** A selected conversation, a
project row, a menu item, a palette hit, a mention, a tree row, a provider row
and a dialog option all paint the same rounded highlight, and the pointer — or
the arrow keys — moves it from one to the next. They inherited the app's 120 ms
background fade, so handing it over left both rows half-lit for three frames and
the outgoing one still at 17 % a frame after the pointer had arrived: 116 ms to
clear, measured by handing the highlight between two rows in a page carrying the
shipping stylesheets and sampling the background every frame. On a list a reader
sweeps, that reads as a bubble dragging behind the cursor.
`styles/active-bubble.css` — the file that owns the bubble vocabulary —
therefore gives those surfaces `transition: none`, scoped `:root` so a component
stylesheet imported after it cannot out-rank the rule, and it names only the
surfaces that actually fade today. Buttons, toggles and chips keep their fade:
they change the thing they are about rather than following the pointer.
`tests/active-bubble-motion.test.ts` holds the list, checks each named surface
still declares the fade the override removes (so the override cannot quietly
become dead weight), and refuses a rule that reaches a control.
`output/audit/check-bubble-instant.mjs` reads the built app: the palette's
highlight now lands in the first sampled frame (8 ms, never two rows lit at
once) and the rows compute `transition: none`.

Tab accepts the highlighted row; Shift+Tab leaves the box and closes the list,
so it cannot insert a command or a file the reader was walking away from. The
rows are not Tab stops at all — the box is the `combobox` and names the active
row with `aria-activedescendant` — so a passed-through Shift+Tab lands on the
control before the box instead of on a command.

**An empty `@` list says why.** It has five empty states, not one, and they are
ranked: no project open (*Open a project to reference its files.* — nothing can
be searched, whatever the name is), a query over `MAX_SEARCH_QUERY_LENGTH`
(*That name is too long to search.* — no search runs), a search in flight
(*Searching files…*), a search that failed (*The file search failed. Type to try
again.* — editing the text retries it), and only a finished search with no hit
says *No file matches that name.* `mentionEmptyLine` in
`lib/composer-files.ts` picks the line in that order. Before this every case
read as a wrong file name, and a projectless chat was never searching at all.

**A list that stopped early says so.** `FileSearchResult.truncated` already
reports that the walk hit its row limit, its entry budget or a depth cap; the
`@` list renders the same note the file tree's search uses — *Search stopped at
its limit; results may be incomplete.* — under the rows, never as a row a reader
could pick. Twelve rows used to read as the whole answer, so a file that matched
but fell past the cap looked like it did not exist.
`output/audit/check-mention-cap.mjs` types `@many` into a 20-file workspace and
prints the cap with the note.

**A marketplace use is the box's chip, not text the reader never wrote.** An
installed card's *Use…* action opens a conversation and writes `draft.use`
(`ComposerDraftUse` in `composer-drafts.ts`); the composer draws it in the same
capsule a slash command wears, labelled with the entry's own name (a skill's
`skill:` namespace stays out of the label, as it does everywhere else). The send
turns the chip into the entry's command — `/skill:name`, or an extension's own
command when Pi publishes one — with the typed prompt as its argument, or into a
sentence naming a plugin that publishes none. The chip is draft content: it
survives a snapshot, a Backspace twice removes it (the first press selects it),
choosing a slash command replaces it, and the send clears it with the rest of
the draft. The marketplace no longer types a reference into the textarea, so
using an entry never overwrites the prompt text the reader had already been
writing. `tests/composer-files.test.ts` holds the send text and the snapshot;
`tests/ux-chat-wave1.test.ts` holds the door and the chip.

**A queued prompt can be taken back without stopping the run.** The rows above
the box are Pi's queue, and the first one carries two 20px controls: recall
(`clearQueue(true)`, the prompts go back into the editor) and discard
(`clearQueue(false)`, after the inline confirmation in `ConfirmDialog`). Both
call `clear_queue`, so they never abort the turn. `clearQueue` takes the
conversation key, because the side chat reuses this composer with its own
session — clearing "the queue" from the visible box must not empty whichever
conversation the main view happens to show. The actions live on the first row
rather than in a header so the queued block keeps its own height; do not put
them in the flow of every row, where they would repeat for each prompt.

**Only this client's follow-ups reach the card, because Pi's queue is shared.**
`queue_update` carries bare strings, and the same queue holds whatever an
extension injects with `pi.sendUserMessage(…, { deliverAs: 'followUp' })` — a
delegate extension reporting "4 delegates finished (0 completed, 4 FAILED)" was
parked above the box as if the reader had typed it, and a recall pasted it into
the editor. `sendPrompt` therefore records each follow-up's text it hands to Pi
(`clientQueuedFollowUps` in the store, keyed by thread and migrated on a
draft→file rekey), forgets it on every disposition but `queued`, and the
`queue_update` handler narrows Pi's list to the entries that text answers for;
an unmatched entry is never shown, still reaches the agent as a prompt, and
stays in Pi's queue until the next clear (Pi's `clear_queue` has no selective
form, so a recall or stop drops the hidden notices with the reader's own
entries — there is no API with which to keep them). The side chat's
"queue in main chat" door (`handoffSideToMain`, the native `follow_up` RPC)
records its text the same way, because it is a second door into the same queue.
The same narrowing applies to recall and to the stop path's restore
(`restoreCancelledPrompts`), so a notice is never put back in the editor. The
registry is cleared when the queue is cleared, on a crashed settle (the process
died with its queue) and when the conversation is removed. It is mirrored into
`sessionStorage` under `pi-desktop.client-queued-follow-ups.v1`, because a
renderer reload (crash recovery) keeps Pi and its queue alive while the
module's memory is gone; a store that refuses the record costs ownership only
across that reload. A claim ends when the entry was seen in Pi's queue and is
gone from the next `queue_update` (delivery) — absence alone never releases a
text this side has not seen reported, because a prompt still waiting at the
folder gate has not reached Pi yet. Pi's own delivery matches queued entries by
text too, which is why text is the identity here. A `/skill:` command reaches
the queue as the expanded `<skill name="…">` block and is claimed by that
deterministic shape; a prompt template's expansion has no shape this side can
recognise and stays hidden (it still reaches the agent). A steer is never
recorded — a steer with a queued follow-up's words must not release its claim.
`tests/session-concurrency.test.ts` and the handoff case of
`tests/side-chat-store.test.ts` hold all of it.

**A draft belongs to its conversation, and only to it.** The composer's text and
attachments are saved per conversation key, so switching away and back brings
them back — text, file chips and pictures alike; `tests/ui-regressions.mjs` types
a draft, attaches a chip and an image through `updateDraft`, switches
conversations twice and fails if the box or either attachment changes. A launch
still starts a new chat for real conversations (`bootstrap` reopens the project,
not the conversation), so an unsent draft is expected to come back with the
conversation it was written in.
The promotion keeps the draft reachable after a restart: `promotedDraftSnapshot`
records a link from the new session key to the draft key and keeps the new-chat
pointer on it (even before anything is typed), and `updateDraft` mirrors every
later version of the promoted draft onto that key while it has content — so the
usual order (focus starts Pi, then the reader types) is covered. The copy is
what makes it survive `saveComposerDrafts`, which only accepts `draft:` pointers;
the empty session never reaches the index. Clearing or sending the draft drops
the copy, the link and the pointer together
(`clearedPromotedDraftSnapshot`), so a restart cannot resurrect a sent message.
`tests/composer-files.test.ts` covers promotion with an empty draft, the mirrored
copy through the snapshot round trip, and that cleanup; the audit
`output/audit/check-draft-restart.mjs` types *after* the promotion (the usual
order) and reads back `okAtStart: true`, one file chip and one image, where it
read an empty new chat before.

The **side chat's** draft is the same composer under the side scope, so it is
keyed by the side session and needs no new-chat pointer (the side panel is not
the main view and a launch does not open it). Hiding the pane and bringing it
back must keep the text: `tests/ui-regressions.mjs` types into the side composer,
switches to the Files page and back, and fails if the value changes;
`output/audit/check-side-draft.mjs` does the same through `Ctrl+Shift+L` and
prints the key and the value after reopening.

**A side draft comes back with its conversation.** The side composer is keyed
`draft:side:<uuid>` until the side runtime writes a real side session, so
`side-chats.json` records that key for a persisted parent in `draftKeys` and
`resolve` reuses it instead of minting a new one — reopening the parent after a
restart reopens the same draft, and the composer's saved text comes back. The
entry is dropped when the draft is promoted to a real side session, when the
reader clears the side chat (`clear` mints a fresh key and records that one), and
when the parent conversation is deleted. Draft parents are never recorded: their
keys would not survive a restart either, which is why the original zero-write
rule for them still holds. The draft's **attachments** travel with it: the audit
reads one file chip (`side-file.md`) and one picture in both launches, and the UI
suite checks the chip name and image count after hiding and reopening the pane.
`tests/side-chat-supervisor.test.ts` covers resolve → restart → clear → delete;
`output/audit/check-side-draft-restart.mjs` reports the same side key and the
text in the second launch where it used to report a new key and an empty box.

If a draft snapshot exceeds browser storage quota, drop sent-prompt history
before removing any unsent images. If the images still exceed the quota,
retry with still-attached images from the last saved snapshot before falling
back to text and file references. An oversized new attachment should leave
older saved drafts recoverable.

**A model pick is one round trip, and never waits for a boot.** The switch
talks to a live Pi process, and `runtime:has` / `ensure` / `set_model` used to
be able to stack their timeouts — the picker stayed open (and the module-wide
"already in progress" flag blocked every later attempt) while that happened,
which reads as a frozen app. Three rules keep a pick under a frame:

- `setModel` **paints first**. The chip, the session row, the side override and
  the draft default show the picked model — and `setThinkingLevel` shows the
  picked level — before the command goes out, because a pick otherwise waits on
  a live process and on a state snapshot and reads as a slow switch. Pi's own
  record replaces the optimistic one when it answers; a rejected pick rolls the
  reading back and shows the error, and saved preferences are written only after
  Pi accepts.
- It **never calls `ensureRuntime`**. Opening a conversation prewarms Pi, so the
  first pick after a switch lands mid-boot; waiting for that start made one pick
  cost the whole cold start (measured: 1.3 s, and 9.9 s on a slow boot with the
  registry refresh in front of it). A pick during an in-flight start records a
  pending choice and returns. The existing `ensureRuntime` applies the choice
  once Pi is ready. A first send that joins the startup waits for the same
  model confirmation and keeps its draft if Pi rejects it.
- It **does not await a state snapshot**. `refreshState` follows at its own
  pace; a slow read is not a failed switch. Measured on a ready process: 6 ms.
- A model that neither the conversation's snapshot nor the session-wide catalogue
  names (a provider just saved) still gets `/desktop-refresh-models` first —
  but only for an idle, ready process, and again as the fallback when
  `set_model` answers "unknown model". Never for a booting one: its registry is
  not written yet. Reading only the conversation's own list sent that prompt — a
  full round trip — for models Pi already knew, whenever that snapshot happened
  to be empty.

Every wait behind `setModel` / `setThinkingLevel` keeps a deadline
(`lib/with-timeout.ts`): 5 s for `runtime:has`, 5 s for `set_model`, 15 s for the
catalogue refresh, 8 s for a settings write. The picker closes and dismisses
`showModels` before it calls the store, and the chip shows a spinner only while
the command is really in flight.

The model is a per-conversation choice: picking a model in a session sends
`set_model` to that process and never writes the app default — only a draft
chooses the default for the conversation it is about to create. A cold session
reads its own persisted model from the sessions list (`SessionMeta.model`),
so the chip follows the conversation, not whatever another conversation
picked last.

Transient app messages are a single floating `AppToast`, in the **upper part
of the window** — horizontally centred, under the title bar, and never a strip
inside the composer; not pinned to a corner either (a notice anchored to an
edge reads as something sliding in from the side), and not in the middle of
the conversation (it covered the answer the reader was reading). The layer is
a grid (`justify-items: center`, `align-items: start`) so the card's own
entrance transform cannot move it, and its top padding is
`calc(var(--titlebar-h) + var(--sp-5))`.
`showToast` still owns the one message queue; the toast maps `info` to the
success mark, carries a close button, and must not change the composer's
geometry. A message about the app is not part of writing a message.
`tests/ui-regressions.mjs` measures the painted position (horizontally centred,
top under a third of the window, composer unmoved).

A message with a value in it (a path, a model name) must be translated
**before** the value is interpolated:
`translate('Exported {file}', language).replace('{file}', …)`. `AppToast`
translates its text through `t()` too, but that can only match an exact key, and
a string with a path in it is no longer one — which is how `Exported {file}`
stayed English in the Chinese interface while `Conversation deleted` did not.
`tests/i18n.test.ts` pins the placeholder templates.

**A string rendered from a table is invisible to the literal scan.** The
shortcuts dialog and the settings page draw `t(entry.label)` / `t(entry.group)`
from `lib/shortcuts.ts`, so `tests/i18n-coverage.test.ts`'s walk over literal
`t('…')` calls cannot see a row. `2ee591b` renamed the task rail's row to *Open
or close task status* and left *Open or close the task status rail* in the map,
and the dialog then drew one English row among forty translated ones — the
reader pointed at it. The coverage suite now reads the table's `label:` and
`group:` values too, so a renamed row without its entry fails there instead of
shipping. That dialog is dismissed by its footer's *Got it* (with Escape and the
backdrop as the other two doors): the X beside the title was a fourth, on a head
that holds nothing else, so it was retired —
`tests/ux-dialogs-wave1.test.ts` holds the head to the title and the footer to
the answer, and `output/audit/check-shortcuts-i18n.mjs` opens the real dialog in
zh-CN and reads all 42 rows (none in English, `headButtons: 0`).

**A toast that names a file carries `openPath`, and the card offers Open.** The
Markdown export and both HTML export outcomes put the destination on the toast.
HTML export reads *Exporting…* while Pi is still starting — the save dialog
cannot open until then — and a cancelled dialog clears that notice. The File
menu and the launcher are its doors; the conversation title's ellipsis opens
the conversation's own menu, so it no longer carries the export's reading. Then
the action calls `shell.openPath` and closes on success. Its accessible label is
"Open the exported file" — the visible text stays the short "Open". A failure
from that retry replaces the toast with the translated "Could not open the
exported file" line. The path comes from the save dialog, not from the reader's
text, so the action cannot be used to launch an arbitrary string.

**A toast pauses while the reader is on it.** `holdToast` stops the 3.2-second
dismissal clock while the pointer is over the card or focus is inside it, and
`releaseToast` gives it a fresh 3.2 seconds when they leave; otherwise an action
would be a race against the timer. `clearToast` also clears the clock, so the
next message starts from its own delay.

**A system notification names the app, and shows its mark once.** The toast a
settled run puts in the Windows notification centre carries **no `icon`**: the
sender line at the top already wears the app mark, and a second 48px copy beside
the text made a one-line toast read like a card and pushed the body down. The
sender itself is the process's AppUserModelID — `registerNotificationIdentity`
claims `APP_USER_MODEL_ID` at startup, and only when a Start-menu shortcut that
carries the same id exists (the installer writes three). A dev run and a portable
copy have no such shortcut, keep Electron's default `electron.app.Pi Desktop`
sender, and keep the window-level taskbar workaround; claiming an id Windows
cannot resolve would drop the toast instead of renaming it.
`tests/notification-identity.test.ts` holds the two halves (no second picture,
and the claimed id gated on the installed shortcut).

### A blocking question rests on the box

An agent's question (`desktop_ask_user`, or any extension's `ctx.ui.select`) is
not an app-level dialog: it is about the conversation on screen and it is
answered from the input box. It used to arrive as a centered modal over a dimmed
window — the scrim washed out the very transcript the answer was about, and the
card floated in the middle of the window, away from the box the reader types in.
The card now **docks on the composer**: same column, directly above the input,
and nothing is dimmed or blurred.

Its shape is **Codex's bottom pane**, not a dialog and not a card parked on the
box: the question is the **top half of the composer**, one sheet with the input.
The pane takes the composer's whole width (`max-width: 100%`, no `margin-inline`
centring), sits flush on the input (`margin: 0` and square top corners) — one
sheet whose only seam is a 1px `--border-subtle` hairline under the question's
actions, so the prompt field below does not read as part of the question's
form — and carries no elevation of its own: the shadow belongs to
`.composer-stack`, because a shadow on either half would draw the seam between
them. There is **no close control** on the pane; the
footer's Cancel and Escape are the way out, the way a composer has one door and
not two. Its anatomy keeps the question's own vocabulary: a body-size title row
with the inline glyph (`modal__ask-mark`), numbered 36px option rows (the chip is
the option's number, a circle, so the list reads as choices before one is
picked), a `min(64vh, 560px)` cap, and a quiet footer carrying the timeout note
and small Cancel/Send controls. While an answer is on its way, only the
pressed control changes its words: Send and Cancel read *Sending…*, and Yes,
No, Approve, Deny, Keep planning or Start implementation keeps its label and
adds the same word. The other controls stay on their own words and do not take
another press. **The picked row is a quiet grey wash**
(`--bg-active` with a `--border-subtle` hairline, the chip lifted to
`--surface-raised` and `--text-secondary` so the number does not dissolve into
the wash): the accent belongs to Send, not to a list the reader is reading — an
8% accent wash and an accent-filled chip made the pane read as a dialog banner. A question longer than 80 characters is body copy
(`font-weight: 400`), not a bold headline. The pane scrolls as **one** piece — a
thin bar on its own edge, the footer stuck to the bottom — and only once the
question and its choices together pass the cap. Capping the title block at
`min(30vh, 200px)` put a scrollbar inside a paragraph that still fitted, inset
beside the close control, and that bar read as a broken frame. The
scroll-to-latest control lifts 52px while the pane is open: left on the
thread's floor, its running ellipsis sat on the pane's top edge. Those overrides
live in one block under "The question dock" in `global.css`; the numbered rows
start from the shared `.modal__option` rules, so a modal question from another
conversation still reads as a list of choices, and the docked pane only retints
the picked row. The list stays one Tab stop, so its focus cue is drawn on the
row the keyboard is on rather than around the whole list — and it is a 2px
`--focus-ring` rail on that row's left edge, not a rectangle around it: the
rectangle read as a focused form field (a black one in the light theme), and a
box around the whole list drew a second frame inside the pane. When a typed
answer has cleared the rows there is no row to wear the rail, and the list
itself takes the same rail on its own edge.

**The choices are a convenience, not the only door.** Below the list the card
carries a row of the same shape whose label is a field
(`.modal__answer-input`, placeholder `Or write your own answer…`): typing clears
the picked row, and the typed text is what `respondUi` sends as the `select`
value. It sits *outside* the `role="listbox"` — a text field is not an option —
and Enter in it submits, like Enter on the list. Its pencil keeps the number
chip's 20px slot but gives up the chip, so the four numbered rows read as the
list and this row as the other door rather than as a fifth choice. The value reaches Pi verbatim,
so the ask tool accepts **any** non-empty answer: one of the labels comes back as
`The user selected: …`, anything else as `The user answered: …` with
`details.custom = true` (`pi/task-modes.ts`). That is the part that cannot be
cosmetic: Pi would otherwise read a typed answer as "no option was selected" and
throw the user's words away. `lib/ask-question.ts` reads the record for the
transcript (`custom` says the answer was typed — including in records written
before the flag existed, where an answer outside the labels can only have been
typed), and `ToolResultPanel` prints it under the options with its own label
instead of claiming nothing was chosen.

`ExtensionDialog` is mounted at the app root and the composers are deep in the
conversation branch, so the slot between them is a small store
(`lib/ask-dock.ts`): each composer publishes its `.composer-ask` slot —
`main` or `side`, because the side panel renders a composer of its own — and the
dialog portals the card into the slot for the surface the request belongs to.
`setAskDockHost`/`releaseAskDockHost` are what a mount and an unmount call, and
the release is deferred one microtask: a remount detaches the old node and
attaches the new one in the same React commit, and clearing first dropped the
card back to a modal for a frame. `.composer-ask:empty { display: none }` keeps
the empty slot from reserving a row.

Only a `select` docks, and only when it is about the conversation on screen
(`!isOtherSession`, one waiting conversation) and the column is not covered
(`dockBlocked`: a maximized panel or a floating inspector would hide the card
under themselves). Approvals, plan reviews, `input`/`editor` requests, another
conversation's question and a queue of several waiting conversations keep the
centered modal — those are about the app, not about one box.

The docked card is **not a modal**, and the difference is load-bearing:

- it drops `aria-modal="true"`, so assistive technology still sees the page the
  reader is allowed to keep using;
- it claims Escape only while one of its own controls holds the focus, so the
  app's stop key still works from the composer;
- `App`'s view chords stay blocked while it is up (`.composer-ask .modal` is
  checked beside `[aria-modal="true"]`), because an unanswered question still
  owns the next step even though the screen is no longer covered;
- answering it hands the keyboard back to the composer it rested on.

The dock is a presentation, not a second implementation: the same card markup
(`.modal--prompt`), the same `respondUi`/`dismissUi` answers carrying Pi's own
request id, the same listbox keys. `tests/ask-dock.test.ts` pins the slot store
(remount, surfaces, release) and the presentation rules; `tests/ui-regressions.mjs`
opens a real question and requires the card inside `.composer-ask`, above the
composer's top edge, as wide as the box, with no `.modal-layer` behind it and no
`aria-modal`; `output/audit/check-ask-dock.mjs` measures the same geometry in the
real window and writes a screenshot.

### The usage line under the composer

`UsageBar` is one compact line **centred** under the input once a conversation
has an answer, and it carries three readings plus the ring, in that order:
turns/steps with TPS, token usage with cache hit rate, then `ContextRing` at the
end of the line. The bar is a summary, not a report: **the first-token delay is
not on it.** Speed and TTFT
describe measured model responses, so they share
a second popover behind the turns/steps and speed reading (`GenerationPanel`). It
uses the compact session statistics layout: turns and steps, model time, tool
execution time, average TTFT and output speed. Unavailable readings say
`Not measured yet`. Pi reports tool `durationMs` when available; the client
measures tool start-to-end as a fallback. Model time sums client-observed
`turn_start` to assistant-message completion intervals while a run is live.
A reopened transcript uses Pi's per-message `durationMs`; the local samples
cover branches outside the visible tail and are never added on top of the
transcript — both describe the same messages, so taking both doubled the
number (a real 24-minute session read 48 minutes). Average TTFT measures
one model request, from just before the provider request to that request's
first nonempty text delta; every new request starts a fresh clock, so tool
execution and retry backoff cannot inflate it. `generation-timing.ts` measures
both boundaries with Pi's own monotonic clock and publishes only the duration
through a reserved status key. Thinking and tool-argument deltas do not count
as first text, and one request needing more than two minutes (`MAX_TTFT_MS`,
shared by both readers) to reach it is dropped as a stalled boundary rather
than poisoning the average. The store records each sample once, keyed by
`runId`.
**The client's own reading is the fallback, and only the fallback.** A run
whose process never sends that status (an extension that did not load, a record
lost around a settle) would stay `Not measured yet` forever, so the store times
the same boundary it already tracks — `turn_start` to the first `text_delta` —
and shows that as `ttftSource: 'renderer'`. It is never persisted on arrival;
when the source sample follows the first text (it always does, by a frame or
two) it replaces the fallback in the run and is what goes on disk, and only a
run that settles still holding a renderer reading writes that reading at settle.
A stalled request is refused by both readers with the same cap. The engine's
own reading is preferred because it is taken beside the wire; the fallback is
what keeps the reading from disappearing when that record is what went missing.
These timing samples live in localStorage per conversation and migrate when a
draft gets its session file. `localStorage` is scoped to the page's origin, and
the dev server (`http://localhost:5173`) and the built app (`file://`) are
different origins: a conversation measured under one launch mode had no samples
under the other, and TTFT — the one reading with no transcript fallback — read
"Not measured yet" after the next launch. The main process therefore keeps the
union in `<userData>/session-timing.json` (`src/main/session-timing.ts`): the
renderer merges it in during bootstrap, mirrors every new sample back in a small
batch, and backfills the shared file from its own journal, so both launch modes
read one set. The file names the `MODEL_TIMING_VERSION` it was written under,
and a launch at another boundary starts the union over — each origin then
re-backfills its migrated journal — so a version bump cannot carry forward the
samples the journal rules drop. On the first dev-server launch the main process
also reads the `file://` origin's raw timer entries through a hidden local page
([`src/main/session-timing-origin.ts`](src/main/session-timing-origin.ts)),
which is how records written before the shared store existed reach dev; the
renderer folds them with the same journal and version rules
(`hydrateSessionTiming` / `importForeignSessionTiming`) and confirms the
hand-off on its backfill, so a reply lost to a reload is offered again on the
next launch; the store, the import,
hydration, mirroring and the startup sync are held by
`tests/session-timing-shared.test.ts`.

**A batch is a journal line, not a rewrite of the union.** On a profile with a
few thousand answers `session-timing.json` is **2.8 MB** — one session alone
carries 280 KB of `modelDurationsMs` (two entries per answer, kept forever), and
42 160 entries across 145 sessions on this machine. Every batch used to
stringify and rewrite all of it two hundred milliseconds after each answer. A
batch is a couple of hundred bytes, so it is appended to
`session-timing.json.journal` (one JSON per line, replayed through `applyBatch`
on load — the same code that applied it live) and the payload is written whole
only when the journal passes 256 KB, when the file's *header* changes
(`timingVersion`, `fileOriginSeeded`), and at quit. A torn last line is skipped;
every earlier line still applies. The model-duration entries still grow with use
— that is the record's shape, not this fix's business — so the *fold* remains a
multi-megabyte write, just no longer one per answer.

A reopened transcript
with no client samples is approximated from each assistant message's
`durationMs` for model time and TPS; TTFT remains unavailable without observed
token arrivals. Version 1 model-time
samples used the wall clock and are dropped; version 2 changed model time to
a monotonic clock. TTFT, run, generation and fallback tool samples before
version 4 also used the wall clock,
so they are dropped during migration because the record cannot distinguish a
Pi-reported tool duration from a client fallback. Sleeping the machine or
syncing the time could turn one answer into hours, and a wrong total is worse
than a missing one. Version 5 drops only older TTFT samples because they measured
the entire run up to its first text and could include minutes of thinking and tools.
Version 6 drops v5 TTFT samples because they included local request preparation
and renderer/IPC delivery time. Version 7 drops v5/v6 TTFT samples because they
used per-turn/request boundaries and could count hidden reasoning or tool
arguments as first text. Other monotonic timing samples are preserved.
Version 8 stored appended samples as individually named localStorage keys;
version 9 uses a per-conversation indexed journal so reading one conversation
does not enumerate the storage keys for every conversation. Version 8 samples
are folded into the snapshot the next time a timing sample is recorded.
Version 10 drops every v7-v9 TTFT sample: those started at `agent_start` and
could hold minutes of tool work (one real sample read 4m29s for a "first
token"). The v9 journal is folded into the snapshot first, so model, tool,
run and generation timings survive the migration.
The tokens and the hit rate open `UsagePanel` — total Token,
cache hit rate, uncached input, cache read, cache write and output. Two
questions, two cards; a reading printed in both would be two things to keep in
sync.

**The usage line keeps its readings while a run is live.** The counts, tokens,
average speed and cache hit rate describe the conversation so far; they stay
printed while Pi is still working, or waiting for a retry, so a reader
comparing a long run does
not lose the figures they were watching. The ring is not one of those readings —
it is the live gauge of how full the window the next prompt has to fit in is —
and the line keeps its 18px height so the composer never jumps. The line's model
clock still waits for the answer: a start left on a settled or idle run is not
read as live model time. `tests/usage-line.test.ts` refuses a visibility gate;
`tests/ui-regressions.mjs` drives the real app from a settled turn to a live one
and requires all three controls to stay.

**The line is held open before its first reading.** The bar exists only once a
conversation has an answer, and a turn waiting for its first token used to sit
on the window's floor and jump up by the line's height the moment the bar
appeared. The conversation therefore reserves the line from the moment it has a
prompt — the transcript holds one, a run is already open, or its history is
being read from disk — as a silent placeholder (`.usage-placeholder`) with the
bar's own control height and
margins; the bar takes its place without moving the composer. A chat with
nothing sent keeps its box on the floor, and a transcript that never produces a
reading keeps the line reserved, so a conversation's composer does not move
under the reader either way. `tests/usage-line.test.ts` holds the predicate,
the placeholder and the shared height; `tests/ui-regressions.mjs` drives the
real app from a pending first answer to a settled one and requires the
composer's top to stay put.

The ring is `ContextRing`: the arc plus its percentage, one colour, following
the `showContextUsage` setting. It is the usage line's **door into the
context**: pressing it opens a popover (`ContextDetail`) whose body is
`ContextCard`, shaped like Claude's context card, and that card's quiet footer
opens the tool panel's **Session context** page (`SessionContextPanel`), where
the entries themselves live and can jump to the turn that owns one. The
readings go through `lib/context-reading.ts`, never off `stats` directly:
`get_session_stats` only answers while a process is running, so a conversation
merely reopened from disk has no `stats` at all. That module falls back to the
newest assistant message's usage and the model's `contextWindow` — the saved
model's when there is no live process — and reports `source` so the panel can
say whether the reading is Pi's or an estimate. Pi's own `contextWindow` must
outrank the saved model, or a stale window renders an impossible percentage.

**The ring's trigger wears the usage line's grey bubble, in both states.**
Hovering the ring paints the same `--bg-hover` wash and `--border` hairline the
two readings beside it wear, and the open popover keeps that same wash — the
accent belongs to the card's content, not to the control that opened it. The
percentage lifts to `--text` inside the bubble, and the bubble's own transition
carries the background and the hairline. A rewrite once kept only an ink change
on hover and painted the open state in `--accent-soft`, so the trigger read as
intent while its neighbours read as controls. `tests/usage-line.test.ts` holds
the shared grey rule, the absence of the accent, the lifted label and the pill's
transition.

**The ring's card is one flat list of semantic buckets, and Free space closes
it — nothing below.** The page keeps three groups; the card regroups the same
`contextStats` measurement the way Claude's card reads it — Messages, Memory
files, System tools, System prompt, Skills, MCP tools — sorted by tokens. Every
row prints its tokens and its share of the **window**, so the rows and Free
space add up to 100%; the bar's fill is the same split over a track that is the
whole window. The card is the **top** of the list only: header, bar, buckets,
Free space. The entry and resource detail (which tools, skills or memory files
a bucket is made of) stays on the Session context page — do not grow
disclosure rows or a footer back into the popover. `toolGuide` is prompt text
and joins System prompt on purpose, so that row is prompt text rather than a
tool schema. `lib/context-card.ts` owns the mapping and `contextCardRows`; a
snapshot without measures falls back to the three group totals, so the card is
never empty. An **unscaled** split (`contextStats(...).scaled === false`: a
bounded history, or a group with no reported budget) is not divided by the
window — the card falls back to the three group totals, because that estimate
does not cover the reading. A reading with no used tokens paints an **empty**
bar, never a full one. The popover is a non-modal dialog: the panel is focused
when it opens (`focusPanel`), the trigger carries `aria-haspopup`/`aria-controls`,
and a session switch remounts the card so the previous conversation's snapshot
can never be shown under the new reading. Do not add a second fine list to
`ContextPanel` — its three totals stay above the page's detail, and
`ContextStatistics` (folded under **Details** on the page below) remains the
full By category / By tool / By turn table.
`tests/context-card.test.ts` holds the mapping and the row order,
`tests/context-composition.test.ts` the styles and the wiring, and
`tests/ui-regressions.mjs` opens the ring and closes it again.

**The context page reads in four registers: cards, a chart, two sections, then
the message ledger.** `SessionContextPanel` still leads with `ContextPanel`'s
gauge — the percentage, the tokens and the one bar — and everything below it is
`ContextOverview`: the four heaviest rows as cards plus one card for the rest of
the reading, a per-turn chart (`Added` bars or the running `Cumulative` total,
peak labelled), then two sections — **Conversation** (tool outputs, terminal,
thinking, messages, other) and **Configuration and rules** (project rules, tool
catalogue, skills, system instructions, MCP instructions). Every row is a
button into the one entry list below, never a second list; the role chips over
that list (`All` / `User` / `Assistant` / `Tool` / `Other`) are counted over the
rows on screen, so a filtered page never offers a role it cannot show, and the
page opens on the conversation itself until a search or a pressed row widens
it. `lib/context-overview.ts` owns the bucket map (one category in exactly one
row, so the two sections add up), the card subtraction and the role split;
`tests/context-overview.test.ts` holds the arithmetic and `tests/context-page.test.ts`
the wiring and the styles. The usage table is now the reader's drill-down and
waits folded in `Details`; the page itself is a reading.

**The message ledger is the session's bill, then the newest response.** The
`Messages` section opens with `ContextUsageSummary`: `Token usage` (Pi's
cumulative `stats.tokens.total` — the same figure the usage page calls tokens
used), `Estimated cost` (`stats.cost`), then the newest answer's own reading —
input, cache read, cache write, output and the cache hit of that response.
`responseCacheHit` takes the prompt tokens the provider did not report out of
the base rather than counting them as misses, and a message with no usage (an
older history) prints `—` instead of a fabricated zero. The rows under it are
the snapshot's message entries, each wearing its role chip and its own words;
`Recorded` counts the rows in the current scope. Nothing here re-reads the
session file: the entries are the snapshot the page already fetched and the
usage is Pi's statistics plus the transcript's own copy of a request.

**The context bar is one bar, and its filled part is the split.** `.ctx__bar`
is the window gauge; `.ctx__fill` is the reading against it, and inside that
fill each category row (system prompt, tool definitions, conversation messages)
takes its part of the reading, in the same colour as its swatch. It used to be
a single accent fill, so the three colours in the legend never appeared in a
bar at all. A second composition strip under the gauge was tried and retired:
it repeated the same reading, and the fill can carry the split itself. Segments
and swatches read the same `--ctx-system` / `--ctx-tools` / `--ctx-messages`
tokens, so a segment and the row it explains cannot drift apart.
`contextShares` in `lib/context-reading.ts` divides each row by the reading the
fill represents, not by the rows' own sum: a null category is unknown, not
zero, and stays out of the bar. When the known rows do not account for (nearly)
the whole reading — the prompt-scaffolding-only split — the panel paints no
split at all and the fill keeps its own accent ink, the way the bar looked
before it could be split: an unknown remainder must never wear a category's
colour, which the default dark theme would have done (`--accent` and
`--ctx-messages` are both `#4c9aff`). A split that adds up to more than the
reading divides by its own sum so the fill never overflows, and a complete
split is normalised by its own total so no stray accent sliver is left at the
fill's end. The marks are deepened in the light theme (the dark mid-tones
measured 1.7:1 on the default light track and 1.1:1 on Nord's, under the 3:1
graphical floor), so the swatches and the segments stay the same colours in
either theme without vanishing into the track.
`tests/context-composition.test.ts` holds the markup, the token pairing, the
no-split fallback and the light overrides; `tests/ui-regressions.mjs` measures
the painted bar (the fill against the printed percentage, three distinct
segments in the legend colours, segment widths matching the token shares, and
the scaffolding-only split drawing no segments at all).

Token totals and the hit rate come from `get_session_stats`, with the visible
transcript as a fallback; the hit rate counts cache reads against every prompt
token — fresh input, cache reads and cache writes. **The last good snapshot
stays on screen when a run starts or a prompt echoes.** Pi's totals are
cumulative for one session file, so the snapshot is the line's floor, not stale
news: clearing it at `agent_start` and at the user `message_start` let the line
fall back to the visible transcript until the first new read, and a 40M-token
conversation with history off the visible branch (prompts edited away, a bounded
tail) visibly read 30M the moment its next prompt began. Every finished answer
or tool result re-reads Pi's statistics (throttled per conversation by
`refreshLiveStats`) — the readings move during a long tool-heavy turn instead of
jumping only at `agent_settled`. Pi reports no generation
timing, so `run` mints `firstTokenAt` on the first nonempty content delta of
each model request and starts each answer's generation window at its first
block of any kind — text, thinking or a tool call — summing the window into
`generationMs` when the block ends (`text_end`, `thinking_end`,
`toolcall_end`, `message_update:done` or `message_end`). A tool gap between
answers is not model time. `session-timing.ts` stores per-conversation model
time, TTFT, generation windows with each run's output tokens, and fallback tool
durations.
**Output speed is the conversation's average decode rate, not the newest turn's
reading.** `session-metrics.ts` sums every completed turn's output tokens and
the decode windows measured for that turn, and prints the ratio: the line under
the composer describes what the model did over the whole conversation, so a
slow first turn keeps shaping it after later, faster ones. A turn's time is the
`generationMs` `run` summed while that turn streamed — started at the answer's
first block of any kind and closed at `text_end`, `thinking_end`,
`toolcall_end`, `message_update:done` or `message_end` — recorded at settle
under the prompt **per run** (`user:<ordinal>:<timestamp>:<runId>`), with the
run's output tokens stored beside its own window (`generationOutputTokens`).
The pair is what makes the reading exact: a Goal Mode turn can also hold
answers from a run that never settled (a stop, a failure, a crash), and those
tokens have no window to divide. Pairing a whole turn's tokens with only the
settled runs' windows read **516 tok/s** on a resumed goal where 100 was
right; `userGenerationRuns` therefore returns one sample per run, and only a
run with both a window and its tokens contributes. A Goal Mode turn settles
once per round, and each round's pair adds to the prompt's instead of losing to
the first one. A revived run that settles again reports its cumulative reading,
and the larger window and token count replace the shorter ones under the same
id rather than becoming a second round; the two generation fields are
cumulative, so the shared store and an origin merge take the larger value for
an id those samples name (a mirrored `raise: true` sample is how the growth
reaches the other launch mode). A bounded tail that renumbers the
prompts still finds a turn by timestamp. Windows recorded before tokens were
stored beside them (`v10` records) pair with the whole turn's output, but only
while no unjournaled run has output of its own. A turn this app never timed —
an imported transcript, history from before the journal — contributes Pi's
recorded `durationMs` for its answers instead. Pi's `durationMs` runs from the
request to the end of the response — the queue, the prefill and the wait for
the first token are all inside it — so on an agentic turn, whose answers are
mostly short tool calls, that average reads **29 t/s for answers under 300
tokens** where the same model decodes at **115 t/s for long answers and 190+ on
the longest** (measured over a real 50-answer session). That is why the window
wins wherever it exists and the duration is only the per-turn fallback for what
this app never measured. A locally recorded duration is used only when its
assistant timestamp identifies one unambiguous sample. Session token totals can
cover more history than the timed answers, so the speed calculation uses only
output from the timed samples.
**The live numerator is scoped to the run whose windows it divides.** A turn's
visible answers can outlive one run: the app restarting while a goal keeps
working reopens the conversation at the same prompt, so the transcript still
holds the answers from the process that died while the new `run` starts its
`generationMs` at zero. Counting all of them against the restarted window
produced **1,449 tok/s** on a real goal. `runOutputSince` sums only completed
assistant items stamped with the current `run.runId` (and after the latest user
item, because a steer resets the windows without starting a new run); a
transcript with no run identity — reopened, cold — keeps the whole turn,
because its saved window was measured for that whole turn. A prompt that has
not produced an answer yet leaves the conversation's reading in place instead
of blanking it, and a settled turn whose window is on record is read from the
journal (every round under the prompt), never from the live run's partial
clock. `tests/session-metrics.test.ts` pins the per-turn sum, the goal-round
accumulation, the per-turn duration fallback and the run scope;
`tests/session-timing.test.ts` holds the per-run journal keys.

## The session bar

The conversation's settings live in the composer and nowhere else. `Composer.tsx`
draws the row above the box (`composer__top-selectors`) with the project
(`ProjectSelector`, a menu of every known project which switches through
`switchProject(..., { allowWhileRunning: true })` — the same deliberate door the
launcher uses) and the branch with its dirty count (`BranchMenu`); the model and
reasoning effort sit inside the box beside the send control (`ModelPicker` in
`TopBar.tsx`); the context ring is the last reading of the `UsageBar` line under
the box (`ContextRing`). During a run, the round button switches from Stop to
Send when the composer has a draft to send, and Escape remains the stop key.
The send control is an icon, so its name is the only sentence it has: *Sending…*
while the message is going out, *Adding files…* while attachments are still
being read, and *Send message* when it is idle. The Reference button on that
same strip reads *Adding files…* for the same wait, then *Reference* again. The phone's send button says
*发送中…* for the same wait. Stopping a run from the phone's action sheet reads
*正在停止…* until that stop returns. Renaming from that sheet keeps the field
until the file answers: the button reads *保存中…*, and Cancel and the sheet
itself do not leave the form while the write is in flight.
delivery mode is a Settings preference, not a composer control. There is no
separate `SessionBar` component any more — it was absorbed into the composer, so
new controls belong there rather than in a second row.

The title bar does not repeat any of it: it keeps the conversation's name and
the app's actions. A project or branch chip in two places is two things to keep
in sync, and the one in the header had no room to say what it was.

**The title bar wears the conversation's name, and a child's name under it.** A
subagent lives under its conversation: the task rail's 子智能体 section lists its
tasks, and a row opens `SubagentStage` in the conversation area — the right
panel has no subagent page. While a child is open the title bar is the index:
the conversation name (a button that returns to the thread), then `›` and the
child's name; the stage's own head keeps only the live reading (status, clock,
Stop). The stage reads the same projection the rail does —
`lib/subagents.ts` (`subagentTasks`, `findSubagentTask`, `subagentTaskTool`) over
the thread's `subagent` tool nodes — and `openSubagentTask` in `App.tsx` stores
only a session key and a task id. A child belongs to its conversation: switching
conversations, starting a new chat or opening a desk page closes it.
`tests/subagents.test.ts` guards the projection and
`tests/ui-regressions.mjs` drives a rail row into the child stage against real
child processes.

**A re-projected transcript keeps its ids, because its snapshot is re-parsed on
every update.** A running child's task carries a freshly parsed `messages` array
each time the main process reports one (`subagent.ts` rebuilds `result.messages`
on every child `message_end`), so `SubagentConversation`'s projection runs again
with equal content in a new array. With counter-minted ids every one of those
projections looked like a different transcript: each turn's React key changed,
the stage tore the conversation down and rebuilt it, and the child flickered for
the whole run. `itemsFromMessages` therefore takes `{ idBase }`, which names an
item by what it is about — a message's timestamp, a tool node's `toolCallId` —
so equal content keeps equal ids and the transcript stays mounted. Only the
subagent stage asks for it; everything else keeps the counter ids the live
reducer uses. `tests/subagents.test.ts` pins the re-projection, a growing child
and a truncated window.

**Equal ids keep the transcript mounted; equal rows keep it from rebuilding.** A
stable id is not enough: a re-projection still made every row a new object, so
`buildTurns` found its first difference at zero and rebuilt every turn of the
child for one streamed reply — 60 turns a message, O(n²) over a run (2 400 turn
rebuilds over 40 updates). `lib/reuse-items.ts` — `reuseUnchangedItems` and the
rule for whether a row would draw the same, moved out of the phone's
`session-state.ts` so both transcripts use one implementation — hands an
unchanged row the object it had, and `SubagentConversation` runs it on every
projection against the rows it drew last time. The turn builder already reuses
every turn whose items are the same objects, so only the reply being written and
the row that changed are rebuilt: **239 of 240 rows and 59 of 60 turns** keep
their object after one update, against none before. The comparison is not free
and is not a win in milliseconds on the JavaScript half; what it buys is the
render. Keep the reuse in the projection, not in the components — a second row
cache in a component is the same rule in a worse place.
`scripts/perf/subagent-projection.mjs` holds the counts in the gate, and
`tests/subagents.test.ts` holds that an edited row is never served from the
cache.

**The title bar must wear the same row the sidebar highlights.** The sidebar
lists disk sessions *plus* live threads (`lib/live-sessions.ts`), because a chat
Pi has not flushed to the session folder yet still has a first prompt. The
title bar used to read only `sessions`, so a running conversation showed the
project name while its row showed the prompt. `activeConversationTitle()`
resolves the active key against both sources, and `App.tsx` uses it for the
title, the rename draft and the rename comparison. A rename made in the main
process (auto-title, a hot or a cold session) never re-reads the index by
itself: `SessionSupervisor.rename` emits `rename`, `bridgeRuntime` forwards
`sessions:changed`, and the store paints the name on the row and calls
`refreshSessions()`. `session_info_changed` refreshes too, for a
`set_session_name` that bypassed `supervisor.rename`. Do not drop either half —
`tests/title-sync.test.ts` and `tests/live-sessions.test.ts` guard the wiring.

The context window is a ring (`ContextRing`), not a gauge icon and not a bar.
The arc length is the whole reading — the percentage of the window in use — and
it is drawn in one colour, the control's own foreground. Do not add a colour
scale: the length says how much, and the numbers stay in the ring's popover and
the tool panel's **Session context** page (`SessionContextPanel`), which reads
Pi's `get_session_stats` when a process answers and the transcript's estimate
otherwise.

## The side chat

A side chat is a **second working conversation** beside the chat on screen. It
runs its own Pi process in the same project with the same tools, and it is
steered on its own — asking it something never touches the run the lead is
doing. Every main conversation keeps one side slot, and that binding is what
the panel follows.

### It is not a weaker agent

`src/main/pi/side-chat.ts` adds two things to a normal Pi process: the
`inspect_main_conversation` / `inspect_main_changes` tools, and an ephemeral
`<main_conversation_digest>` before each user message. It installs **no tool
policy** — `write`, `edit`, `bash`, `powershell`, MCP servers and the rest are
available, exactly as in the main conversation, because a reader who cannot act
on what they found has not been helped. The static system-prompt section (kept
byte-identical so providers keep their KV-cache prefix) says the same thing and
warns that the main conversation may be editing the same files.

The clamp that used to live here (an `--tools` allow-list, an
`--exclude-tools` list, `--no-mcp`, an extension-side `setActiveTools`, a
`tool_call` block and a `user_bash` answer, plus a supervisor guard on
mutating RPC commands) was a design mistake, not a safety feature: it made the
pane a viewer of a conversation it appears to be equal to. Do not reintroduce it;
`tests/side-chat-supervisor.test.ts` now asserts a `bash` request reaches Pi and
that the extension leaves the loadout alone. The only real constraint left is
concurrency: both conversations work in one working tree, so a side chat must
re-read a file before writing it rather than assume it owns the workspace.

### The mirror is a projection, never a second transcript

`src/main/pi/main-mirror.ts` reads the main conversation from Pi's own session
file and rebuilds `<main_conversation_digest>` (`MAX_DIGEST_CHARS`) before every
side user message: finished turns, the goal and todo plan, tool calls, and the
files the run changed. Full turn text, tool output (`TOOL_OUTPUT_LINES_PER_PAGE`
lines per page) and unified diffs come back only through
`inspect_main_conversation` / `inspect_main_changes`, which
`side-chat-bridge.ts` serves over a token-guarded loopback HTTP port. Do not
grow the digest into a copy of the chat; the tools are the deep read.

### The binding

`src/main/side-chats.ts` owns `side-chats.json` in `userData`: for each main
`.jsonl` it remembers the active side file and every side file ever bound to it.
Side sessions live under `_side-chats/` beside the main session; they are
ordinary Pi sessions, and `isSideSessionKey` keeps them out of the sidebar and
the tray. `Clear` stops the old side runtime and starts a fresh side session
without deleting the old file. The live snapshot is published on
`pi-desktop-side-chat` (`parentSessionKey`, `activeSideKey`, `parentRunning`,
`parentTurnCount`, `sessionChangedFiles`).

### The panel

`SideChatPanel` is lazy-mounted as its own tool-panel page (`view: 'side-chat'`).
It is **not a second chat implementation**: the pane renders the main
conversation's own `Thread` and `Composer` under
`ConversationScopeProvider surface="side"`, so the two panes cannot
drift apart — same bubbles, same tool rows, same folding, same scroll memory
(per session key), same composer with only main-session chrome (project and
branch menus, and the edit rewind undo strip) omitted while keeping full task
modes (GoalBar, mode/swarm chips), the full add menu (skills, plugins,
diagrams, image generation), permissions, inline `!` bash, and per-conversation
model/thinking controls. `readOnly` is a real, optional property of the scope (a future viewer), not a side-chat default. `Thread` and
`Composer` are scope-aware through `lib/conversation-scope.tsx`
(`useConversationScope` + `useSessionViewSlice`); with no provider they read the
top-level store exactly as before, which is what keeps the main surface
unchanged. Do not reintroduce a bespoke transcript or composer for this pane:
`SideChatTranscript`, `SideChatComposer` and `SideChatSyncPill` were exactly
that and they were deleted.

What the pane adds on top of those two components:

- **Header** (`SideChatHeader`): Clear with confirmation. It used to carry a
  review/preset menu and a Break down button; those went with every other door
  that sent a prepared prompt into the panel. It carries no read-only badge:
  the side chat works with the same tools as the conversation beside it.
- **Empty state** (`SideChatEmptyState`): one glyph, a title and a line saying
  what the panel is for — no starter cards — drawn only while the side thread
  has no items (`Thread` renders nothing for an empty conversation).
- **Reference chips**: `sideQuotes` rendered above the composer through
  `SideChatRefChip`, so a quoted turn stays visible and removable now that the
  chips do not live inside a bespoke composer. No UI attaches one any more, but
  the contract stays because a saved side chat can still carry them.

### Doors

Opening the panel is the only door: `Ctrl+Shift+L` (`toggle-side-chat`),
`/side [question]` (open, or follow with a question), the tool panel's own
**Side chat** card and tab, and the menu's Side chat row, plus the tray card.
`lib/side-chat-context.ts` owns `OPEN_SIDE_CHAT_EVENT` and the request shape;
`App.tsx` stamps every request with a new `seq` so repeating the same question
still runs.

**Nothing carries content into the side chat.** The doors that used to — the
selection bar on the transcript, the "Ask Side Chat" buttons under a reply and
on a tool row, the file-change summary's review button, the goal bar's
break-down button, the task rail's two break-down buttons, the Inspector's
review actions, and the panel's own Review / Break down buttons and empty-state
preset chips — are gone, together with the preset prompt builder and
`SideChatPresetKind`. The panel starts with what the reader types. Clearing that slot keeps the
question up and reads *Clearing…* until the fresh side conversation exists;
Cancel does not dismiss it while that write is in flight. `Ask Pi`
in the Inspector's more menu still hands the change set to the main composer,
and the fenced-`prompt` cards inside a side reply still insert or queue into the
main chat; those run the other way. `tests/side-chat-doors.test.ts` walks the
renderer and refuses a new door until someone changes that test on purpose.

### Model and reasoning

Runtime launch passes a model and reasoning level as `--model` and `--thinking`
for that process. Explicit preference saves synchronize Pi's global defaults.

A side chat keeps its own model and reasoning level: `sideModelOverrides` /
`sideThinkingOverrides` in the store, and `pendingModelSelections` /
`pendingThinkingSelections` for the next launch. A side pick never writes the
app default (`rememberDefaults: false`), the per-conversation locks
(`agentSettingSelectionsInFlight`, keyed by session) let the main and the side
switch independently, and the deadlines documented under the composer apply to
both.

## The window's own controls

Maximize, minimize and close are drawn by the OS over the top-right corner of the
content, so their colours come from the renderer: `applyAppearance` resolves
`--chrome-bg` (usually a `color-mix(...)`, which the main process cannot evaluate)
through a canvas probe and hands the channels to `app:setTheme`, which sets
`titleBarOverlay`. Two things follow, and each one is the visible bug when it is
missed: a translucent token has to be composited down to an opaque colour, and the
strip is not always the chrome — a full-window layer (`.modal-layer`,
`.lightbox-layer`) paints its scrim over it first. So the colour pushed while a
dialog is open is the scrim composited over the chrome, recomputed when such a
layer mounts or unmounts (`watchChromeOverlays`, after the layer's fade). Do not
hard-code the strip colour in the main process: the user's background is arbitrary.
That overlay is drawn outside the web content, so a screenshot cannot show it —
`PI_DESKTOP_SCREENSHOT` makes the handler log what it was told to use.

**A full-window layer gates the close button and nothing else.** The native
buttons sit above the content, so a scrim cannot swallow their clicks; the
`watchChromeOverlays` count is pushed through `app:setWindowClosable`, and the
main process touches only `setClosable`. Minimize and maximize stay live: moving
the window aside never abandons a dialog, and greying them out made the window
impossible to minimize whenever the settings page — which is a `.modal-layer`
like every other dialog — was open (settings is a page of the shell now, so it no longer counts as one of those layers). Close stays gated because a layer that waits
on an answer would otherwise be hidden behind its own scrim, leaving the agent
blocked with nothing on screen to answer. `tests/window-controls.test.ts` pins
the rule at the handler; `output/audit/window-controls-check.cjs` reads
`WS_MINIMIZEBOX` / `WS_MAXIMIZEBOX` from a real window with the settings page
open.

**A dragged width is held until the write lands, and it is clamped.** The
sidebar and the tool panel are dragged (or stepped from the keyboard) to a
width that is saved in settings; the committed width used to fall back to the
stored value for the one or three frames `settings.patch` was in flight, so
the edge snapped back and forth while the pointer was still down. `App` keeps
the dragged width until that answer arrives, and only the latest resize's
answer may clear it (`panelResizeSeqRef` / `sidebarResizeSeqRef`). Both edges
clamp to their range on the drag and again on the saved value — sidebar
200–460 px, panel 360–760 px — a double-click on an edge returns it to the
default, and the maximized panel has no resize handle. `tests/ux-state-wave4.test.ts`
pins the clamp and the held write.

**A folder dropped anywhere on the window opens as a project.** The gesture is
the desktop's oldest way to say "work here", and the only doors were the picker,
the launcher and the project dialog. `App` listens on the window for
`dragover` / `dragleave` / `drop`; a drop a control already handled
(`event.defaultPrevented`) or one that lands in the composer (which has its own
file drop) is left alone, and an open dialog's layer keeps the window while it
is up. The path comes from [`lib/drop-path.ts`](src/renderer/src/lib/drop-path.ts):
the file's own path through `fs.pathForFile`, then the drag's `text/uri-list`,
then a plain-text path — the URI list is also what makes the gesture testable
without the OS. The renderer cannot stat, so `workspaces:add` refuses anything
that is not a directory ("Choose a folder to open it as a project") and the drop
reports that through the toast; dropping the project already open is a no-op.
While the pointer is over the window the `.drop-open` mark covers it (under
modals, `pointer-events: none`, its fade suppressed under reduced motion), and
it goes down when the pointer moves onto the composer so the box keeps its own
drop state. Measured with `output/audit/check-drop-folder.mjs`: the mark shows
with its text, a composer drag keeps its own target, the dropped folder opens in
24–41 ms and is registered, dropping a file leaves the project alone and toasts
the refusal, and an `https://` URI changes nothing.
`tests/ux-drop-folder-wave14.test.ts` holds the parser, the window wiring and the
main-process check.

**A switch can hold the display awake.** Settings → General → Application's
`keepAwake` switch is applied by the main process, not the renderer: one
`powerSaveBlocker` (`prevent-display-sleep`) runs while the setting is on and is
stopped when it goes off — or when the process exits, which Electron handles —
so the screen, and the system with it, stays awake without touching the power
plan. `src/main/keep-awake.ts` keeps one blocker id for the whole process and
treats an id the OS no longer reports as started as gone, so applying the same
state twice cannot stack blockers. A launch restores the switch before the
window is up (`app-main.ts`), and a save applies it in the same request that
writes the setting (`settings:patch`), because the blocker lives in main and a
renderer reload must not be needed for the switch to mean something.
`tests/keep-awake.test.ts` pins the blocker calls, the persistence round trip
and both wirings.

## Updates

The update control is **one round button in the sidebar foot, beside Settings**,
filled with the accent colour, and the whole download lives behind it.
`lib/app-update.ts` owns both readings — the release a check found and the
installer's stage (`downloading` / `ready` / `installing` / `error`) — because
the sidebar is a list that can be folded away, and a download owned by the
component would lose its progress with it. **The glyph is always the download
mark**. The ring drawn inside the fill shows download progress and disappears
as soon as the installer is verified. The same button then offers "restart and
install" in its accessible label and shows the ready phase in the hover card.
A failed download recolours the fill to the danger tone.
The hover card carries the installer size and the phase, because the foot has no
room for a second line.

- **Automatic checking is the reader's choice** (`automaticUpdates`, Settings →
  About). On, the app checks for a release at startup and every 12 hours and
  downloads it in the background; off, only *Help → Check for updates* and the
  About page reach GitHub. The switch exists on every build — it used to be drawn
  only for the development entry point. While the settings file is answering, that
  switch reads *Updating…* and does not take another press.
- **The bundled CLI is checked either way, and every build asks the registry.**
  It is the agent this app drives, so `app:checkPiCliUpdate` runs on its own
  clock whatever the switch says; a stale agent is a wrong answer, not a missing
  feature. The reading lives beside the app release in `lib/app-update.ts`
  (`piCliUpdate`, `notePiCliUpdate`), a full check fills the same slot, and the
  About page's built-in-service row reads it — never `updateStatus.piCli`, which
  only a manual check fills. A CLI the reader pointed the app at is never
  offered an update; only the bundled one is. A current app is not the whole
  answer either: the manual check's notice names a newer built-in CLI and sends
  the reader to the About page.

  **The 12-hour clock spans launches.** Both schedules used to live in a
  component ref that starts at zero, so every launch fetched everything again —
  a GitHub release read, and up to two registry fetches (the app check carries
  the CLI half) at **0.5–1.2 s each** on this machine. `src/main/update-state.ts`
  keeps `update-checks.json` (when each check last *answered*: a failure is not
  stamped, so the next launch tries again), `lib/app-update.ts` seeds its clocks
  from it at startup (`restoreUpdateCheckStamps`), and `App.tsx` schedules the
  launch check only when the seeded clock is older than the interval. The manual
  entries — *Help → Check for updates*, the About page — never consult them.
- **An installed build installs the newer CLI into its own data folder.**
  `app.asar.unpacked` is not a project npm may reify: `npm install` removes the
  packages the given project does not declare, and that tree also holds
  `node-pty` (with its native binary), `jiti` and `quickjs-wasi`, which the app
  itself loads. The overlay (`src/main/pi/cli-overlay.ts`) is therefore an
  isolated npm project under `<userData>/pi-cli/installed/<version>`.
  `findBundledCli` launches it only while it is newer than the copy the release
  ships, and the `current.json` record is what makes it current. A candidate is
  reusable only after the exact entry ran and printed the requested version:
  that probe writes a `.verified` marker, and the record is switched afterwards
  under `prepareForCliUpgrade`. A candidate that installed but could not start
  is removed unless it is the active version, so the next attempt downloads it
  again; a failed install or probe never changes the record, so the active CLI
  keeps working. The app's own files are never written to, so the installer's
  payload verification still describes what is on disk. npm is the slow part and
  runs before the agent is taken offline; only the record switch needs
  maintenance, so a running agent is never swapped mid-run. The upgrade reports
  100% only after the installed CLI runs and prints the requested version.
  Without npm the upgrade fails with that reason; the check itself still answers
  from the registry.
- **A check that answered still counts.** Both schedulers publish the result
  *before* asking whether their effect is still alive: at startup `info` and the
  saved settings arrive in the middle of the first request, which tears the
  effect down and rebuilds it — and an "is this still my effect?" test at that
  moment threw away the one answer the app had, so the About page showed no
  reading until someone pressed *Check now*. The reading belongs to the module;
  `active` only gates the toast and the CLI upgrade.
- **Downloading is not installing.** `app:downloadUpdate` fetches and verifies
  the installer and stops there: no conversation is aborted and no task is
  stopped for it. `app:installUpdate` is the click, and it still refuses while a
  run is active (`prepareForCliUpgrade`).
- **The finished installer is kept.** It lands in `<userData>/updates` with
  `installer.json` naming its release, `app:downloadedUpdate` puts it back at
  startup, and a later download of the same release reuses the file instead of
  fetching it again. Reuse and installation recheck the saved SHA-256 so a
  damaged cache is fetched again even if its size is unchanged. Older records
  fetch the release metadata once to verify the cached file. A record that
  names another release — or the running version — is pruned by the check.
- **A failed check never replaces the last good reading.** Not in the sidebar,
  not in the About page: `noteAppUpdateCheck` keeps `lastCheck`, and the About
  page re-reads it after a failed check instead of painting the failure. The
  same holds for the installer record: only a check that *reached the network*
  may forget a downloaded release (`!result.app.error`), because a failure says
  nothing about the verified bytes already on disk — and the main process prunes
  the file under the same condition.
- **A killed download does not leave its staging folder behind.** Each download
  streams into its own `download-XXXXXX` folder and deletes it in a `finally`;
  a process killed mid-download never gets there, so `clearStaleDownloads` sweeps
  folders older than an hour — on each new download and on each successful check.
  The age guard is what keeps it from deleting a second instance's live download.
- **Only a build that can install shows "restart and install".** A portable or
  development build has no installer of its own, so the same icon keeps offering
  the download page — `data-state` stays `idle` even when a record is found in
  the data folder.

**The installer copies, verifies, then swaps — and must read `app.asar` as a
file.** `src/main/setup/install.ts` copies the payload into a `.Pi Desktop-install-…`
folder with **robocopy** (a separate process, which is what makes the archive
copyable), then `verifyPayload` checks every file's length before the swap. That
check ran on Electron's patched `fs`, where any path ending in `.asar` is opened
as an archive: a staged `resources/app.asar` answered "Invalid package" instead
of a size, so the one file that had copied correctly was reported missing and
**every silent update died on it** — the setup relaunched the old app, the icon
offered the same install again, and the reader saw only a restart loop. The
lessons live in `src/main/setup/payload.ts`:

- `statPayloadFile` reads a payload file with `process.noAsar = true`. Use it for
  anything in a copied tree; a plain `statSync` there is the bug above.
- `removeTree` deletes a copied tree the same way. Electron refuses to unlink a
  file it is trying to parse as an archive, so `rm(…, { recursive: true })` used
  to delete everything *except* the 187 MB `app.asar` and then abort, leaving a
  near-complete copy beside the install after each failed attempt (four of them
  held 779 MB on the machine this was found on).
- An archive's length is known (`listSource`) and is compared exactly like any
  other file, including a legitimate zero-byte file. An unknown archive size
  is recorded as `null` and requires a non-empty copy. The executable and
  `resources/app.asar` must both have a known, positive size before copying.
- `tests/setup-payload.test.ts` pins all three. The bug cannot reproduce in
  plain Node (no asar patch), which is why it shipped: the tests state the
  contract, and the Electron behaviour that broke it was measured separately
  (`statSync` throws `Invalid package`; `noAsar` answers `isFile: true`).
- Setup holds a per-target lock through recovery and installation. If an
  interrupted swap left the target missing, the next attempt restores the
  previous installation from its backup before checking the new payload.
  `tests/setup-install.test.ts` checks the old executable, archive, and marker.


**Reading a release costs no REST API quota when it can avoid one.** The
anonymous GitHub REST API allows 60 requests an hour per network, shared by
every app instance, restart and test run on that network; a normal startup
check used to spend one of them just to read the installer size, so a few
launches could exhaust the quota and every later download then failed with
"Could not read the update release (HTTP 403)". The flow now spreads the work
over endpoints that have no quota: the version comes from the
`/releases/latest` web redirect, the size from a `HEAD` on the public
`releases/download` URL, and the digest from the release's `SHA256SUMS.txt`.
The REST API is still tried first for the installer (GitHub's own asset digest
and size, plus the draft/prerelease check), and a 403/429 means "the quota is
gone", not "the release is broken": `selectReleaseAsset` falls back to the
deterministic asset names, the file size from the `HEAD`, and the published
checksum. A 5xx does not fall back — a broken API answer is an error worth
retrying, not a reason to trust a different source. The fallback can never pick
a draft or prerelease because the version it resolves came from the web
redirect, which only names a published release.

Two harnesses read the real button: `scripts/verify-update-persistence.mjs`
drives two launches (online, then offline with the GitHub check blocked) and
`scripts/verify-update-icon.mjs` runs a copied `release/win-unpacked` twice —
once with only a reading on disk (the ring must be empty) and once with a
verified installer beside it (the ring must be absent). Both read `data-state`,
the ring's `stroke-dashoffset` when present and the About page out of the live window.

## The tray and the taskbar icon

Two things belong to the main process and nowhere else: the system tray and
the icon Windows draws for the app. The renderer owns the switch and nothing
else — the switch is `trayPersistent`, and it no longer turns the icon on.

**The icon is always there; the setting is what the close button does.** The
tray is built on every launch (a harness run excepted), so a running app is
reachable from the notification area whether or not it persists after close.
`trayPersistent` now means *close-to-tray*: on, closing the window hides it and
the app keeps running; off, closing the window quits. The icon is the way back
either way: a click opens the window, the menu offers *show* and *quit*, and
*quit* still ends the process from the tray.

**The tray menu is a card and nothing else.** The popup is its own frameless
window (`tray.ts`), `transparent: true` with `hasShadow: false`, sized to the
content height the page reports — so the card *is* the window, and any CSS that
paints outside it (`box-shadow`, `backdrop-filter`) shows up as a halo over the
desktop. It had a two-layer drop shadow plus 6px of outer padding to hold it,
which read as frosted glass around a flat menu; `styles/tray-popup.css` now
keeps `.tray` at zero padding with no shadow, and the 1px border and radius are
what shape the card. Do not add a shadow back: the OS draws none either, and
there is no margin for it to fall into.

The rules that keep the window from disappearing for good:

- Hide only when close-to-tray is on **and** the tray icon is really there. A
  missing icon, a real quit and the screenshot harness all close the window for
  real; hiding without a tray would leave no way back at all.
- The single-instance lock is taken by every launch, harness runs excepted.
  A second launch — a double-click while the first copy is still starting, or
  a shortcut left in the tray — focuses the window that already exists
  instead of opening a second app beside it. The lock is claimed before any
  startup work, so the duplicate process exits at once.
- **Keep `userData` on `<appData>/Pi Desktop`, never `<appData>/pi-desktop`.**
  Electron keys `requestSingleInstanceLock()` on `userData`. Without
  `"productName": "Pi Desktop"` in `package.json` and the pre-lock guard in
  `app-main.ts`, Electron fell back to the npm name `pi-desktop`, which on
  Windows resolves case-insensitively to `<appData>/PI-Desktop` — the live
  data directory of the separate `PI-Desktop` app (`net.aiuo.pi-desktop`).
  That caused the two apps to hijack each other's launches and share Chromium
  profile files. `src/main/user-data.ts` pins `<appData>/Pi Desktop`, copies
  Pi Desktop's own allowlisted state non-destructively once from the legacy
  folder (leaving foreign/Chromium files untouched), and keeps legacy
  `<appData>/pi-desktop/chats` recognized as projectless so existing chats
  stay grouped under Chats. `tests/user-data.test.ts` holds these rules.
- The lock is not tied to `trayPersistent`; turning close-to-tray off must not
  release it. With close-to-tray on, closing the window still only hides it, and
  a second launch is the way back to that window.

`tests/tray.test.ts` pins the rules on a fake Electron: the refusal and the
remembered claim, the harness bypass, an icon that is always built while the
setting only decides what closing does, the click target following the latest
settings write, and a quit that cannot rebuild the icon.

The taskbar icon is the window icon. Windows draws the taskbar button from
the window's own icon, so a dev run of `electron.exe` shows the Electron
logo until the window carries the app mark. `app-icon.ts` owns all of it:
the `.ico` next to the asar (`extraResources`), the `BrowserWindow` icon,
and the AppUserModelID, which has to be the same id electron-builder stamps
on the shortcut (`appId` in `electron-builder.yml`) or Windows treats the
dev run and the installed run as two different apps.

Two rules about that id decide whether the taskbar draws the app mark or
the Electron atom. Both were measured on a real taskbar (`output/audit/`
renders `Shell_TrayWnd` with `PrintWindow`, and UI Automation names the
buttons):

- **The id belongs to the window, not to the process.**
  `app.setAppUserModelId` registers the id for the *process*, and the shell
  files that registration under the executable's own icon. A window that
  reuses the registered id inherits that entry, and its own `appIconPath` is
  ignored. So the id goes onto the window through `setAppDetails` and the
  process keeps no explicit id.
- **An id is remembered with the icon it was first seen with.** Windows
  caches an AppUserModelID together with the name and the icon of its first
  registration and never gives them back: a newer icon, a refreshed icon
  cache and a new shortcut all leave it alone. `dev.pi.desktop` was first
  claimed by a dev run that still carried electron.exe's icon, and
  `dev.pi.desktop.v2` was first registered with the previous pixel mark. The
  id in use is `dev.pi.desktop.v3`, and rotating it again would present the
  build as a new app. There is no NSIS target to pin: `electron-builder.yml`
  builds `portable` and `dir`, and the installer the user runs is drawn by the
  app itself (`setup/`), so `nsis.guid` only matters if an NSIS target is
  introduced.

An `.ico` stores a PNG per size and Electron's loader keeps only the
largest frame, so a reader that wants one particular size walks the
directory itself: `src/main/ico.ts`. The tray wants 32px, and the shell
wants a real file path — neither can be served by a resample of the other.

**The notification sender name is the executable's, not the window's.** Windows
groups toasts under an app identity resolved from the AppUserModelID; a process
with no id of its own falls back to `electron.app.Electron`, so a dev run of
`electron.exe` is labelled "Electron" in the notification center while the
packaged `Pi Desktop.exe` — whose version resource says "Pi Desktop" — is
labelled correctly. That difference is the build, not a bug to fix in code:
`app.setName` only changes `app.getName()`, a custom id only renames the
`wpndatabase.db` handler, and `groupTitle` merely adds a second "Pi Desktop"
line under the "Electron" heading. All three were measured on the real center.
The one remaining lever is a Start-menu shortcut carrying the id, and writing
that into the user's Start menu on every dev launch costs more than it buys.
`desktop-notification.ts` keeps this note next to the code.

## Starting the app

`bootstrap()` reopens the *project* that was active, never the conversation.
`lastSessions` is still written by `rememberSession` and still feeds the welcome
screen's "recent in this project" list, but only a click there opens a session —
a start is a new chat. If no saved project can be restored, the start becomes a

**A conversation switch does not write settings.** `rememberSession` records
which conversation was open in a project, and that was the only field a switch
moved — so every switch paid for a settings write: a lock, a temporary file and a
rename, **14.2 ms median** for a 16 KB file (measured by bundling `SettingsStore`
against a realistic profile, 24 projects and their presets). `settings:rememberSession`
now keeps the hint in memory (a read answers with it immediately) and writes it on
a 750 ms quiet period, with the next ordinary patch, or at `before-quit`; a burst
of 24 switches is **0.22 ms plus one 8.3 ms write** against 351.5 ms
(`output/settings-probe.mjs`). Only this one field is deferred — a patch that
changes anything else is still written before it returns, and a hint a patch
carries cancels its own timer.

**The Chats section's New chat opens a chat, not a project's.** In the grouped
sidebar, the "Chats" head is the conversations with no project, so its action
must land there. It used to call `newChat()` on the project on screen, which is
how a New chat pressed in a reader's "Chats" list opened under the last project
they had been reading (magpie, in the report): the section switches to the
projectless view first (`switchProject(null)`), and only then starts the chat.
The list head keeps its own New chat, which stays project-scoped on purpose.
projectless chat and `activeWorkspaceId` is persisted as `null`; the welcome
screen never falls back to a dead "open project folder" state.

**A reload is the same window coming back, so it restores the conversation.**
A *launch* starts a new chat, but a **reload** — the crash recovery's
`loadRenderer()`, or a reload the reader asked for — is a window that was
already reading something. The in-app Browser page and every live run die with
the renderer; landing on a new chat afterwards hid the run while Pi kept
writing into it (reported as "opening the browser left the original
conversation", with the agent's next `browser reload` answering "The in-app
Browser page is closed."). `lib/reload-place.ts` records the place on screen —
`workspace`, `sessionFile`, `draftId` — in `sessionStorage`, the one store that
survives a reload of the same window and dies with the window (which is
exactly the difference between a reload and a launch). `App` writes it once the
first start has settled, so the record a reload is meant to restore is never
overwritten before it is read; `bootstrap` reads it, checks the project with
`placeForWorkspace` (case- and separator-insensitive, and a projectless place
matches only a projectless start) and reopens the conversation through
`openWorkspace(target, file, 'restore-reload', draftId)`. The fourth argument
names the draft to reopen, so a reload returns to the exact new chat it was
showing rather than the project's remembered pointer, and the composer's saved
text comes back with it. `tests/reload-place.test.ts` pins the record, the
project check and both sides of the wiring.

### The launch budget

Every millisecond of a launch belongs to one of four owners, and only two of
them are the app's. Measured on a quiet machine with
`scripts/perf/boot-window.mjs` (the reader's own loadout decides the
last one):

| stage | measured | owner |
|---|---|---|
| launch → the renderer's document starts | ~1.3 s | Electron |
| document start → the composer is on screen | ~0.68 s | Chromium's first paint (122 ms of script) |
| composer → Pi is asked to start | ~0.23 s | the renderer's first paint (see the prewarm rule) |
| Pi asked → Pi answers its first state read | 2.1–9.7 s | Pi, its extensions and the reader's MCP servers |

**One launch is not a number.** `scripts/perf/boot-window.mjs` starts the app
three times and judges the median of the warm ones; the first launch is the
cold one (a fresh profile, a fresh file cache, Defender looking at every file
the app writes). The spread matters more than the reading: over three launches
on an idle machine Chromium's first paint swung 387 → 559 → 766 ms while the
app's own hand-off (the box on screen → Pi asked to start) held at 214 → 160 →
215 ms. So a launch gate could only ever watch the hand-off, never the paint.
The instrument judges that hand-off twice: against a ceiling in milliseconds
(1000 ms) and **relative to the machine** — at most 6× the renderer's own
script time during the start-up, which is the one number here that does not
swing with the load (95–98 ms across launches). A budget in milliseconds alone
would fail on a slow runner and pass on a fast one for the same code.

**The emoji font is fetched only when the system cannot draw one.** Chromium can
lose the platform emoji font (a Windows image with Segoe UI Emoji registered to an
empty path), and the app hands it the bytes — 10 MB, read in the main process,
copied across the bridge **and parsed in the renderer, on every launch**. It is
asked first now: `lib/emoji-probe.ts` draws an emoji and a codepoint no font has
with the **generic** family (a registered `FontFace` is not part of Chromium's
fallback list, so the answer is about the system) and compares the bitmaps;
identical ones mean the box, and only then is the font fetched. Every unknown
answer — no canvas, a throw, an empty draw — asks for it, because a screen of tofu
is worse than a wasted read. This machine's Chromium draws the emoji itself, and
the launch trace lost its `app:emojiFont` handler (13–50 ms plus the copy). The
renderer acceptance therefore asserts the **outcome**, not the road: an emoji
draws, from the system's own fallback or from the face the app registers. It used
to assert the face unconditionally, which asked CI for exactly the 10 MB parse
this probe exists to skip — green on a runner without the system font, red on
every machine whose emoji already work.

The app's own share of Pi's start-up is measurable: the **ten** extensions a
conversation's process loads (the app writes twelve, but two of them — the
subagent's permissions and the workspace tools — only go to the child process
the subagent spawns). The ten files that existed when this was measured added
**187 ms** to a bare Pi, measured 614 ms → 801 ms
(`scripts/perf/extension-cost.mjs`); the hooks extension is one more thin file,
about 10 ms by the per-file measure below. About 10 ms of each file is Pi's
*per-file* loading overhead — twelve trivial extensions cost 120 ms — so
folding the ten into one would save roughly 100 ms of the first prompt. It is
blocked, though: Pi attributes a tool to the extension that registered it (the
permission extension points at the task-modes and swarm files by path), the
subagent's child process loads a *narrower* permission set, and the sources
share top-level imports that would collide in one module. So the ten files
stay ten files.

The app's own share is the second and third rows, and the first row used to
carry the ACL check on top of it (see below). Two things follow from this
table: **the reader's first prompt is bounded by Pi's boot, not by the app**,
and the app's remaining levers are the first paint and the hand-off.

The renderer's counters are worth reading before touching anything:
`Performance.enable` *resets* them, so the audit turns them on before the
app paints and reads them after — a reading taken between the two calls
measures nothing at all (it reported 10 ms of script for a 600 ms start-up).

### What the measurements already closed

The launch was not the only thing measured, and the obvious suspects are not
the slow ones. Each of these has an instrument and a reading, so the next pass
does not have to rediscover them:

- **The composer draft snapshot is not a suspect.** A 2.9 MB blob with twenty
  images parses in 2 ms (`scripts/perf/draft-parse.mjs`).
- **The store's per-update cost is not a suspect.** Every update decides
  whether the tool list changed, and that decision walks the transcript — but
  the walk costs about 8 ns per item: 34 µs for 200 items, 107 µs for 12 800,
  which is 0.6 % of one core at 60 fps (`scripts/perf/store-update.mjs`).
- **The heavy dependencies are already split.** Mermaid, shiki and elk are
  separate chunks; what the entry bundle holds is the app's own code and
  react-markdown.
- **Off-screen turns do not cost layout.** `.turn` already carries
  `content-visibility: auto`, so a long transcript's cost is React's node
  creation, not the browser's layout. It is not the Markdown either:
  react-markdown parses the 400 settled answers of that transcript in 149 ms
  of the 730 ms the return costs, so keeping the parsed answers would buy a
  fifth of it. What is left is React's own nodes, and moving those means a
  windowed transcript — the transcript is a projection of the events, and the
  fold already keeps the first view at 121 nodes.
- **The diff has a budget.** `buildDiff` gives up after a second and says so,
  and a tool's diff is only computed while its panel is open. The review page
  aligns **one** file at a time, so the freeze is one second, not one per
  changed file. Moving that alignment off the main thread would need a Web
  Worker, and the packaged renderer is loaded over `file://` with
  `script-src 'self'`: Chromium refuses a worker from a `file://` origin, so
  the alignment would have to become the main process's `worker_threads` —
  where it would block the IPC instead of the picture.
- **The remote stream is already batched.** Deltas are coalesced, flushed on a
  timer, and the saved state is read through a fingerprint. The phone client
  needs no windowing of its own: the server sends at most
  `MAX_REMOTE_MESSAGES` (100) messages and says so on screen.
- **The sidebar's content search should not scan the whole library on every
  keystroke**: it does not, once a scan has read the library. The searchable
  text of a conversation that was read whole is kept in memory, so the next
  query of the same library is answered from that text: over an 8 MB library a
  query with no hits went from 190 ms to 8 ms, and it read no file at all. The
  first scan still costs about 30 ms per megabyte of conversations, and the
  price is per *message* (~7 µs each), not per byte; it is not the await — an
  isolated benchmark puts that at 0.44 µs per entry. The scan yields between
  chunks, so the app stays responsive; the answer is simply late. The cache
  gives up the entry the walk needs **last**: a plain LRU evicts the next
  conversation the walk has not reached, so every file misses in turn and the
  library is read again, one conversation at a time. `scripts/perf/search-index.mjs`
  holds the number of files a later query reads, which is a count and not a
  time. What a query still spends is the per-file check rather than the
  parse: opening a conversation's file costs 2.75 ms (two path resolutions,
  three stats and the open), and a query that hits opens about fifteen of
  them. The kept text is the conversations' searchable text, once as written
  and once lower-cased, so the cache is about 2.4× the size of the
  conversations it holds and is bounded at its own 64 MB.
- **The live answer is joined when a reader asks, not on every delta.**
  The main conversation mirror keeps the streaming answer so the Side Chat
  can read the main conversation while it runs, and it used to join the
  answer's blocks on every delta — which rebuilds the whole answer per delta,
  quadratic in the answer's length. An answer written in one block hid the
  cost (joining a single string copies nothing); an answer with a tool call in
  the middle did not: a 400 KB answer written in 4000 deltas cost the main
  process 580 ms of copying while the reader watched the text arrive, and it
  now costs the delta itself. The join belongs to the reader — the digest,
  the merged view and the inspector ask for the text.
  `scripts/perf/mirror-stream.mjs` holds the ratio against the shape it
  refuses.
- **The renderer's per-frame cost is not a suspect.** The reducer, the turn
  builder, the plan extractor, the usage inspection and the session-turn
  cache each have a deliberate fast path: the reducer replaces one item at a
  time, `buildTurns` reuses the untouched turn prefix and re-seeds its
  metadata, the plan extractor keeps a WeakMap per item and skips the
  transcript when only the trailing assistant changed, the usage inspection
  answers a streaming tail in O(1), and the session-turn cache keeps its
  value while the change is in the last turn. A sweep of the renderer for
  growth-shaped work found what is left to be per-keystroke (the sidebar's
  filter) or per-notification (the model picker's two scans of the session
  list): **0.066 ms per second of streaming** with 300 conversations, 7.2 ms
  with 30 000 — not worth a change.
- **The conversation list is refreshed globally after every turn.** It is:
  the list holds every conversation of every project, so a turn walks the
  whole library — one stat per file — and the file that changed used to be
  read again, whole, because its metadata wants the message count and the
  branch shape. Now the appended records **extend** the metadata: they carry
  their own parents, so the chain says whether they continue the branch the
  count was taken from or fork away from it, and a fork falls back to the
  full read. A listing after a turn costs what a warm listing costs (20 ms
  with 300 conversations) and reads no file; the gate holds that count.
  The **conversation** reader grew one too, for the same reason: its
  projection needs the branch's records, and the appended records carry their
  own parents, so the chain says whether they continue the branch or fork
  away from it. The phone's snapshot, the mirror's merged view and the name a
  desktop notification carries all stopped re-reading the file. What is left
  is the memory extraction's **frequency**: it asks a model to read the
  conversation after every settled turn. Its prompt is bounded — the
  transcript is clipped to 26 000 characters, the opening request and the
  newest turns — so that cost is linear in the turns, not quadratic.
- **A streamed answer is parsed once, not per frame on the phone either.**
  The phone keeps its own markdown renderer, but it splits the text with the
  shared parser and renders the finished blocks once and the live tail again:
  112 ms of parsing became 17 ms for a 5.6 KB answer, and the answer looks
  exactly as it did (react-markdown renders no wrapper, so the blocks stay
  direct children of `.m-md`). `scripts/lint.mjs` refuses a phone markdown
  module that does not split, so the cost cannot come back.
- **The phone's snapshot should not read the whole conversation**: it does not
  any more, once the file has been read once. The reader's window is 24 MB and
  the cache is keyed by the file's identity, mtime and size — so a run that
  writes to the file used to make the next snapshot read it all again (40 ms for
  a 1 MB conversation, 141 ms for 8 MB). Now the appended records **extend**
  the projection: they carry their own parents, so the chain says whether they
  continue the branch or fork away from it, and a fork reads the file again
  (19 ms for an 8 MB conversation, against 141 ms). A file over the reader's
  window cannot be extended: the window moves, so the head falls out of it. The
  reader still yields every 256 records, so a full read is spread rather than
  one stall, and it lands on the main process that the desktop's own window is
  waiting on.
- **The conversation index scan delays Pi's start**: it does not. The scan is
  asynchronous, so the warm request interleaves with it — 300 sessions in the
  profile measured the same as none.
- **The thread LRU needs a byte bound**: it does not. The renderer's heap
  follows the content (6.1 MB → 8.9 MB for 650 turns across three
  conversations) and nothing accumulates on its own.
- **The main process needs the same rule for its file reads**: it does not
  need one. Every synchronous read there is behind a size cap and most happen
  once — the MCP config, the marketplace cache, the pi.dev catalog cache and
  the IM channel's event-id file (256 ids per channel, read on the first
  inbound event). A rule that banned them would only push work around.
- **A new Side Chat should be prewarmed like a new Main chat**: it should not
  be. The Main chat's new chat exists from the moment the app opens, so its
  warm runs while the reader reads the screen; a Side Chat's draft is created
  when the drawer opens, so warming it would start at the same moment the
  reader starts typing and buy nothing. A Side Chat that *already has
  messages* is warmed (after a second) — that is the case with time to spare.

The measurements behind all of this, with the instrument that produced each
number, are in [`docs/performance-baseline.md`](docs/performance-baseline.md),
and the instruments are indexed in
[`scripts/perf/README.md`](scripts/perf/README.md). Read them before opening a
new performance thread: they also list the leads that are already closed, and
why.

**The measurements are a gate.** `npm run perf` runs the checks that are
deterministic enough for a shared machine, and CI runs it on every push:
the heavy libraries stay out of the first screen's wait — in **both** the
desktop and the phone renderer (a structural assertion, not a number), the
store's per-update transcript walk stays linear, the per-process extension
files stay cheap to write before Pi starts, the composer snapshot stays cheap
to parse, a later query of a searched library reads no file again, and the
phone client's markdown cost stays bounded. The
budgets are ceilings with three to five times the measured headroom, so a
busy runner does not fail the build — but a reintroduced quadratic does. An
instrument nobody can run is not a gate, which is why these live in
`scripts/perf/` and in version control, while the measurements that need a
built app, a display or a quiet machine stay in `output/audit/`.
**A gate that cannot fail is worth nothing**, so both kinds of check were
made to fail on purpose: a static `import 'mermaid'` in the renderer's entry
turns `entry-graph` red, and a budget tightened to zero turns
`store-update` red. The same applies to a streamed answer: the desktop parses
the finished blocks once and the live tail again, and the gate holds that
split at **2.5x cheaper than re-parsing the whole answer** (it was 4.75x) — a
lost checkpoint would make the cost quadratic again, and the reader would
watch the answer stutter. The long-conversation gate is the one that watches
**node counts** — the first view may not render more than 600 DOM nodes (it
folds the history, so it renders 121) and a turn may not cost more than 60 (it
costs 38). Counts do not move with the runner's load, which is what makes them
watchable in CI; the gate runs in the `ui` job, which already builds the app.

### Windows user-data ACLs

`secureUserDataDirectory` runs before the settings file is read, so it must stay
cheap. It **reads** the root directory's ACL (`icacls <dir> /L`) and only writes
when the current account is missing, inheritance is still on, or the entries are
not full control. Never put `icacls /reset` or `/grant:r` back on the
unconditional launch path: on a profile holding ~30k Chromium cache files the
inheritable-ACE propagation blocked the main process for 60–90 s, and the window
did not appear until it finished — the app looked like it refused to start.
Existing children are handled once, after the window is up, by the asynchronous
`scheduleUserDataAclSweep`; it only runs when the root ACL actually changed.

**The check does not hold the launch up.** It is two Windows tools — `whoami`
for the SID and `icacls <dir> /L` for the ACL — plus three more `icacls`
writes on a folder that is not restricted yet, and it used to run
synchronously at module scope, so every launch paid for the whole of it on
top of Electron's own start-up (measured at 331 ms median for the serial
shape, `scripts/perf/acl-cost.mjs`).
`secureUserDataDirectoryAsync` runs the two reads together and is *started*
at module scope while Electron boots; `start()` awaits it **before the window
is created**, so the guarantee is unchanged — the window never appears over an
unsecured folder, and a folder that cannot be restricted still ends the launch
— but the launch no longer waits for the tools on top of its own start-up.
The read parallelism is inside the measurement noise on this machine (the
audit reports both shapes); the overlap is the part that pays. The synchronous
`secureUserDataDirectory` is kept for the callers that need a plain answer
(the tests, and any path that is not a launch). The asynchronous pass is pinned
by `tests/settings.test.ts`: it has to decide exactly like the synchronous one
(a directory is restricted, a file and a filesystem root are refused) and on
Windows it has to repair an unsafe root ACL the same way — the launch awaits
it before the window exists, so a different decision would leave the folder
open while it is read. The synchronous variant may not be imported by the main
process at all: `eslint.config.mjs` refuses it by name, so the launch cannot
quietly go back to blocking the process before the window.

**The main process is the app's server, so it does not run child processes
synchronously.** A synchronous child process blocks the whole process, and
every IPC the window is waiting for waits with it — a `git status` turned
synchronous would freeze the conversation the reader is looking at.
`eslint.config.mjs` refuses `execFileSync`, `execSync` and `spawnSync` in
`src/main/` and `src/preload/`, with one file exempted for a stated reason:
`settings.ts` keeps the synchronous folder check because the tests call it
directly. The editor launch used to be the other exemption; it now resolves
`where.exe` through `execFile` and awaits it, so the exemption is gone. The
preload is covered for the same reason from the other side:
it runs before the page's scripts, so a synchronous child process there delays
the first paint.

### One-shot Pi CLI processes

`runPiCli` (`src/main/pi/cli.ts`) launches the bundled CLI through
`process.execPath` with `ELECTRON_RUN_AS_NODE=1`. On Windows, `spawn` with a cwd
that does not exist fails with `spawn <exe> ENOENT` — a misleading error that
reads like a missing binary. That made every marketplace install fail whenever
the active folder was `<userData>/chats` and that folder had never been
created. `projectlessRoot()` now creates it, and `runPiCli` falls back to
`process.cwd()` when the requested folder has disappeared. A workspace can be
deleted between listing it and running a command, so never assume a path from
`workspaceRoot()` still exists.

Which executable is launched is decided by `resolvePiLaunch` in
`src/main/pi/locate.ts`: an explicit user path first (a `.js` entry runs under
the app's own node, anything else is spawned directly), then the CLI bundled
with the app, then `pi` on PATH, then a clear `none`. The launch cache re-checks
that the chosen file still exists, so uninstalling a custom CLI falls back
instead of failing forever; `tests/locate.test.ts` pins the order and that
re-check.

### Window state

`window-state.ts` remembers the window's content size and place. It saves the
**content** bounds (not the outer frame, which includes the title bar and
rounding), debounces drag events, writes atomically through a temp file, and
drops a position that no longer lands on a display instead of opening the app
off-screen. A record below 880×572 is what a process killed before its first
frame leaves behind, so it is treated as no state at all.
`tests/window-state.test.ts` pins these rules with a fake window.

### Settings writes wait off the main thread

`settings.json` is guarded by an interprocess lock, and `lockSync` cannot retry
(proper-lockfile refuses retries on the sync API), so the store spins on
`Atomics.wait` between attempts. A second instance — a harness run, or a crashed
one whose lock file has not gone stale yet — can hold the lock for seconds, and
blocking the main thread that long freezes the window. The IPC paths that write
settings therefore `await SettingsStore.waitForLock()` first: it polls
`proper-lockfile.check` asynchronously, so the wait costs the UI nothing. The
sync spin is bounded to ~50 ms and only covers the race between that poll and
the write. Do not grow it back into a long spin.

### Long session files

A session larger than the 24 MB read window is not dropped. `sessions.ts` reads
its transcript from the tail — the newest 24 MB — and builds metadata from a 2 MB
head plus a 1 MB tail. `getSessionMeta` must never answer `null` just because a
file is long, or the sidebar hides a conversation the user can still resume.
`readJsonlLines` starting mid-file skips the partial line. A cold rename finds
the last valid leaf within its bounded read and appends `session_info` through
the same handle. If the final record lacks LF, the append supplies it and keeps
the existing bytes intact.

Full-text search does not skip a long session: above the 8 MB direct-scan window
it uses a per-session index in `<userData>/session-search-index/`, holding only
the user/assistant text with a lower-case copy for matching. The first query
builds it from the newest 64 MB; later queries scan the snapshot, and an append
is picked up from the last complete JSONL record. A changed source header
rebuilds the index because Pi can rewrite legacy files in place. An unterminated tail is
retried on the next query, so a write racing the index build is not lost.
Entries whose source records move before the newest 64 MB window are evicted
when that append is indexed, so a live session's index stays bounded.
Each sidecar is at most 64 MiB; a larger one is discarded and rebuilt, and a
snapshot larger than that is used for the current search but not persisted.
Each query budgets 128 MB across source reads, sidecar reads and indexed-text
scans; when the remaining budget cannot cover the index work, it falls back to
the bounded direct scan, and a cached scan stops at the remaining work limit.
A missing, truncated or far-behind snapshot is rebuilt; the in-memory cache holds
at most eight snapshots and an estimated 64 MiB total, and removing a session
removes its index. An open handle can outlast deletion or replacement, so
search rechecks the named file's identity before returning its hits. On-disk
sidecars are capped at 512 files and 512 MiB; startup
and writes evict the oldest indexes when either limit is exceeded.
`configureSessionSearchIndex` is the only door to the folder — the main process
points it at `userData`, tests pass `null` to keep the old direct scan.

### Settings and shortcuts

**Settings owns the whole window while it is up, and reads as a preferences
window.** The page is one of the desk pages, but unlike the plugins and
scheduled pages it does not sit beside the conversation: `data-desk='settings'`
on the shell spans `.main` over every grid track, and the sidebar and the
tools panel are not drawn. The screen is a two-column grid: a 224px pane — the
`Back to app` control (the page's way out), the search, then the sections under
six group headings (`NAV_GROUPS`) — beside the page, whose
title is the section's own name and whose rows sit on one lifted card per group.
`SettingsGroup` draws that card (`.settings-group__card`), and a page's own
head keeps only its lead sentence, because the title belongs to the screen. The
pane's top strip and the page title strip are the window's drag regions now that
the title bar is not drawn; the back control opts out with `no-drag`.
**A way back is a link, not a pill:** `.settings-back` owns the whole row as its
hit area, but it paints no surface in any state — a full-width gray bubble
behind "Back to app" read as a card the page had selected — so hover only lifts
the ink to `--text`, and the focus ring is the keyboard's cue.
`Ctrl+,` toggles the page, Escape closes it while its focus is inside, and the
sidebar comes back when it closes. `tests/ux-dialogs-wave1.test.ts` holds the
shape and refuses a `background` on `.settings-back`; `tests/ui-regressions.mjs`
measures it (no `.sidebar` while the page is up, the screen at the window's
width, the six group headings, the section title, the group cards, and the
sidebar back after closing).

**Opening Settings is an arrival, not a flash.** The screen's canvas is painted
from the first frame; only its columns enter. `.settings-pane` fades in place
over `--dur-base` — it is the page's frame, so Back, the search and the section
rows keep their pixels for a click that lands while the page is still
arriving — and `.settings-main` uses the turn's `rise` (opacity plus a 6px
lift) over `--dur-slow`. Both use **ease-out**, not the house `--ease`: that
curve is so front-loaded that a whole-window page snapped to its end, and a
page-level beat needs a curve that is still moving when it lands.
`.settings-screen` never animates or transforms, which is why its width and the
224px / minmax(0, 1fr) grid are final from frame one (the UI suite reads its
width the moment the nav appears). Its `overflow: clip` is what keeps the
column's 6px lift from adding scrollable overflow to `.desk-page` and flashing
a scrollbar; `hidden` was refused because the screen receives initial focus and
a hidden box is still a scrollport. **Going home is a dissolve, not a gesture
away:** the screen marks itself `data-closing`, both columns play `fade-out`
on `--dur-fast` with an ease-in-out that starts and ends gently, and pointer
events are off for that beat. There is deliberately **no travel** — the 6px
drop the first version used read as the page being pulled down before the app
appeared. The screen owns the beat (`SETTINGS_EXIT_MS`) and only then calls
`onClose`; the `Ctrl+,` chord reaches it through `closeSignal` rather than
unmounting the page under its own animation (with no mounted screen to ask,
the chord closes at once). **The shell returns on the other half of the
dissolve** rather than cutting in: `closeSettings` writes
`data-settings-return` on `.app`, and `.main` and the open `.sidebar` play
`settings-return` (`--dur-fast`, ease-in-out) from opacity **0.12**, so the
main page is already faintly present at the swap and there is no empty beat;
opening any page during that beat cancels it, because the fade must not run on
the page that just arrived. The tool panel is deliberately not in that rule:
it is hidden while settings owns the window, so unhiding it already starts its
own `tool-panel-in` slide, and a return animation there would make the slide
restart when the attribute is removed. Both reduced-motion doors stop all
three beats, and reduce motion calls `onClose` immediately instead of holding
the window for an animation that is not there.
`tests/ux-dialogs-wave1.test.ts` holds the animations, the clip, the exit, the
return and the reduced-motion rules.

**Personalization is the one settings page with a draft field.** Every other
control on the screen saves on change; the instructions textarea keeps its draft
in the shell and ends in a primary *Save* with a quiet `Saved` / `Unsaved
changes` reading beside it. There is no autosave timer — a Save button the
reader can press is the door, not a write they never see. While that write is in
flight the button reads *Saving…* and will not take a second press. Leaving the page still
flushes an unsaved draft, so closing Settings mid-edit cannot lose the last
characters. `tests/personalization-save.test.ts` holds the control, the dirty
comparison and the flush.

**The models page is a workbench, not a list that swaps itself for a form.** The
page is one card split into a provider rail and the selected provider's form
(`.provider-workbench`: `minmax(200px, 264px) | 1fr`, 420–740px tall, each pane
scrolling on its own). The rail groups the providers this app saved
("Configured providers") above the ones Pi knows from its own configuration
("Managed by Pi"), each row opens that provider in the pane beside it, and the
dashed *Add provider* row is the door to a new one — the list never goes away
while a connection is being edited. The pane opens once on the provider the app
is using (the first row when none is), so the page never starts as an empty
stage; a reader's own choice ends that automatic selection for good. The pane's head names the provider and holds
its delete control; the form's body scrolls while its footer (the hint, Cancel
and *Save and use*) stays on the card's floor. *Test connection* reads
*Testing…* while the probe is in flight. Because switching rows is now
also "leaving the editor", the `Unsaved changes` question belongs to the page
(`pendingSwitch`), not to a Back button inside the form; the old editor's back
door is gone. `tests/ux-dialogs-wave1.test.ts` and
`tests/ux-flows-wave2.test.ts` hold the guard, the row wiring and the delete
name.

**A new provider starts on one of two doors: a preset or a custom form.** The
tab choice leads the pane, above the connection it switches between, and an
existing provider always gets the full form. *Model provider* lists the
endpoints in Pi's bundled provider catalog — the `data/*.json` files the model
picker already reads — with the provider's display name from the wrapper module
beside them, so the list follows a Pi update instead of a second table in this
app. Only the four API formats this editor can save are offered, and an address
with an account placeholder (Cloudflare's `{CLOUDFLARE_ACCOUNT_ID}`, Azure's
empty resource URL) is not a preset. A row is the provider's name; the address
is not repeated in the label because choosing a row fills it, and only a name
Pi lists for several formats (GitHub Copilot's three, OpenCode's four) names
the format in parentheses. One quiet line says what the door needs, and the
footer says what saving does. The picker is a short field, not the pane's full
width, and the API key sits directly under it. It is the settings page's own
`SettingsSelect`, not a native `<select>`: the OS draws a native select's open
list itself, and it carries none of the app's menu surface (hover and picked
washes, the check on the current row, arrows and Escape). The closed control
keeps the `.input` box the fields around it use — `.settings-picker` alone is a
25px chip for settings rows — and the open list is the app's portaled menu,
`menuWidth` 300. Picking a preset fills the name,
format and Base URL and takes the keyboard to the key — the key is the only
thing the primary flow needs. The connection details and the prefilled model
list fold together under one **Custom settings** row at the bottom, collapsed
by default: the provider name (the pane head follows it as it is typed), the
API format, the Base URL and the model list. A mirror or gateway can change the
protocol and address without losing the preset's models; those come from the
same catalog (`providers:presetModels`, which answers only a selection the
catalog names), and leaving the preset — another row, or the custom tab — is
what drops a read still in flight. The fields are not `required` inside the
closed fold, because a native validation message cannot surface there;
`canSave` gates them instead. Leaving the preset door through
*Custom model API* empties what a preset wrote — name, format, address and
models go together (`clearPreset`, the rule in `hasPresetContent`), and a
preset read still in flight is dropped first, so its models cannot land on the
form the reader is now writing by hand. A blank draft is left alone, so
flipping between the two doors costs no read. *Custom model API* is the form as before
with the list open: name, API format, Base URL, key, models. The read lives in
`src/main/providers/presets.ts`, once per directory, because the renderer has no
filesystem. `tests/providers.test.ts` and `tests/provider-presets.test.ts` hold
the catalog reading, the model lists, the dedupe and the labels.

**A model's detail form is read in two groups, and a field that follows Pi keeps
quiet.** `ModelParameters` puts *Token limits* (context window, maximum output)
above *Capabilities* (reasoning, input, output, tools), each a named
`role="group"`; the pane — not the window — decides when the two numeric fields
fit side by side (`@container`, 24rem). A capability is a **choice**, so each
one is a compact row — its name and source tag on the left, a segmented control
showing every short answer on the right — instead of a full-width select in a
grid: four dropdowns hid a one-word answer behind a menu, read as large empty
fields, and drifted their tag to the far edge of the cell. `Follow Pi` is the
empty value's segment, so the control never prints a bare `Default`. A field
with no source wears no tag: the input's own `Use Pi default` placeholder says
where it stands, and the six `Not supplied` chips the panel used to print read
as six errors. A capability that follows Pi says so with the `Follow Pi`
segment itself; the retired `data-inherited` quiet ink only made an inherited
select look like a value nobody had chosen. The price fold is a real disclosure with its own chevron (its
`display: flex` summary had hidden the browser's triangle) and sits below a
rule. An expanded model ends on its own actions line: *Use as default* on the
left (absent when the model already is the default), removal on the right. The
row itself carries a quiet trash beside its switch, so a model leaves the
provider without opening its parameters first; both doors share the same guard.
**The page prints no `Default` tag** — the provider row, the detail head and the
model row used to restate the app's default in three places — so the default
model is the one whose details offer no *Use as default*. Removing a named model
asks first (`Remove this model?`, with the model's own name in the detail) and
then lands the keyboard on the row that took its place; a blank row leaves
without a question. The provider's delete confirmation names the provider the
same way.
`tests/ux-flows-wave2.test.ts` holds the groups, the hidden missing tag, the
segmented choices, the disclosure and both removal doors.

**The package catalog is a shop aisle with two sections.** Only **插件 / Plugins**
and **技能 / Skills** are tabs: themes and prompt templates are files the agent
reads, not packages this page installs, and the old sort control and Mine filter
were catalog chrome the reader does not need to reach a package. The two tabs and
the page's actions (Refresh, Create, Manage) share the top line, a centred search
sits under them, and then the catalog's own category chips —
`marketplaceCategories` appends a category its preferred order does not know yet,
so a live catalog cannot hide packages behind no chip. The grid below is **two
columns of card rows**, not a wall of tiles: each card is `40px | 1fr | auto` —
mark, name and a one-line description, one meta line (`owner/repo`, version,
downloads, updated), and the Install button. An installed card's action becomes
**Use…** and opens a new conversation whose composer wears the entry's chip —
see [A marketplace use is the box's chip](#the-composer) — while pressing the
card body opens a details sheet (`modal--marketplace-detail`): description,
author/version/licence, downloads, keywords, what the package declares, a
README preview and the `pi install` source. A card carries one action on
purpose: the chip row already names the category.
`marketplace.css` owns the measurements (an 880px page, a 560px search, a 78px
row, one column under 920px); `output/audit/check-marketplace-shop.mjs` measures
the painted result (two ~410px columns, the 560px centred field, chips filtering
46 rows to 23).

**A card's mark is the project's, and its details sheet is npm's.** The avatar
is the GitHub owner's (`github.com/<owner>.png`), read from an exact
two-segment repository link: a card can also link the catalog's own report page,
and taking the first GitHub href would give many packages the same mark. A
package with no repository link tries its npm scope, and the deterministic
initial tile is the last fallback — never a broken frame. The meta line carries
the version the index row states (a pi.dev fallback card reads it from its
report link, `package-version=…`), so a card is
complete before npm answers, and the repository line is its own button that
opens GitHub. The sheet asks `marketplace:piPackageDetails` when it opens:
`src/main/npm-details.ts` reads `/latest` (licence, keywords, author,
maintainers, engines, the `pi` manifest's skills/extensions), npm's weekly
counter and the README file from the package's tarball — pinned to the
published version, because the registry's full document can exceed 10 MB for a
long-lived package. The file is served by jsDelivr, then unpkg, then the
repository's raw copy, so one blocked CDN costs no section; each read is
bounded, and the reading is cached for six hours in `marketplace-details.json`;
the renderer keeps a five-minute copy.
The sheet shows the declared entries under **What's inside**, the package's own
keywords (npm's discovery words are dropped) and a README preview — badges and
pictures stripped before Markdown, because the policy admits only the app's own
images and GitHub avatars, headings reduced to body size, the full text one
click away on npm. Never invent a reading: a failed counter prints no weekly
number, and a failed registry answer keeps the catalog's facts with a Retry.

**The curated shelf is a short list of established projects.** The upstream
rows in `src/shared/official-catalog.ts` each carry a GitHub star/fork snapshot
taken on 2027-01-01 and must clear `MIN_CURATED_STARS` (100) — a freshly
published 0-star repository is not a curated pick. The list is ordered by
stars, the card meta line and the details sheet print the snapshot (locals
carry no star/fork reading and print neither), and `updatedAt` is the
repository's last push rather than the snapshot date. `tests/official-catalog.test.ts`
holds the floor, the order, the pinned numbers, the date and the card/sheet
visibility rules. Upstream entries that cannot clear the floor belong on a
watch list, not this shelf.

**The packages in `plugins/` are a shelf of their own.** They are ordinary Pi
packages (`package.json` with a `pi` manifest), published to GitHub Packages
(`npm.pkg.github.com`) as `@facron2004/pi-*`; this build also ships a copy so the shelf works
without registry access. `src/main/local-packages.ts` reads the folder this
build ships (`extraResources` in a packaged copy, the repository folder in a
development run) and turns each one into a card — the version/licence/author
from its manifest, its npm specifier as the install source, and the shop
category its `pi.category` names (`finance`, `office`, `social`, `productivity`,
`dev`; a package that names none gets no chip). `marketplace:localPackages`
hands the renderer cards only; `marketplace:install` resolves the
`local:<package name>` id back through the same scan, tries the npm install,
and falls back to the shipped folder when the registry does not answer — never
a path the renderer named. They sit first in the tab their
shape names: an extension, a `pi.setup` finish step or a `pi.cli` command-line
tool makes the package an integration and shows it under Plugins, while a
package that only carries skills stays under Skills — there is **no Local tab
and no Local tag** — and they are narrowed by the same search words (name,
description, author, keywords and the skills inside the package) and the same
category chips. A `pi.cli` declaration names the executable the package drives
(and optional install/login/status lines) for the details sheet and the shelf
rule; the app never runs it, and the package's README and skill carry the
install and sign-in steps. Their card
carries its category (when it has one) and a `N skills · M extensions` reading,
and no download or star count. The details sheet reads what the package declares
(`pi.extensions`, and a `pi.skills` folder expanded to the skill names it holds)
and its bounded README from the package folder, and can open that folder; the
facts print the folder instead of Stars/Forks. A manifest may also name a
`displayName` (the card's title) and `pi.icon` (a file inside the package): the
scan reads the image once, bounded and never from outside the folder, and hands
it over as a data URL the card paints without the avatar fade — a data URL can
finish before React attaches `onLoad`, which left the tile empty.

**An install is not the finish.** A manifest may declare `pi.setup`; the scan
hands it to `marketplace:setupStatus` / `marketplace:runSetup` in
`src/main/marketplace-setup.ts`, and the page opens `MarketplaceSetupDialog`
right after a successful install (and from the details sheet later). An
`api-key` setup runs the package's own CLI (`hithink-finance auth login
--api-key-stdin --replace`); the key travels on the child's stdin and goes to
the CLI's credential store, never to argv, the environment, a log or
`settings.json`. An `mcp` setup registers the declared server with `pi mcp add`,
which writes `~/.pi/agent/mcp.json`; the dialog reads that file for its status
and says the server is added, not connected, because Pi connects it on its next
start. The setup command is validated in the main process and only comes from a
package the scan produced; the renderer can never name one.

The shelf now carries: the Mermaid suite (the app no longer ships its own
Mermaid authoring policy, so the guidance arrives only when the reader installs
`@facron2004/pi-mermaid-plugin`; the renderer still draws a `mermaid` fence as
a diagram);
`plugins/pm-suite` (five extensions and eight skills behind one `package.json`,
so the shop shows a single `Product Manager Suite` card instead of five);
`plugins/hithink-ifind` (the ten `hithink-finance-*` skills wrapped around the
`hithink-finance` CLI, with the API-key setup above); `plugins/gmail` (one
skill wrapped around the `gmcli` CLI, which owns OAuth and every Gmail call);
`plugins/office-word`,
`plugins/office-excel`, `plugins/office-powerpoint` and `plugins/office-pdf`
(four separate packages, one skill each — `python-docx`, `openpyxl`,
`python-pptx`, `pypdf` — with read-first,
new-file and verify-after-write rules; each carries a scoped name,
`publishConfig` for `npm.pkg.github.com` and `repository.directory` so it can be
published to GitHub Packages); and `plugins/xiaohongshu` / `plugins/douyin`
(content operations plus a CLI connection: XHS drives `xhs` from `xhs-cli`,
Douyin drives the official `douyin-open-cli`; neither registers an MCP server).
A package may also declare `pi.tags` — short status/requirement chips the
details sheet prints (the CLI, an API key, a Python library, or `No setup`) —
and its README opens with the same status table, so every package is
self-contained and installs with `pi install` without the marketplace.
`tests/local-packages.test.ts` holds the reading, the
category/declaration/README/setup/tags fields, the id resolution, the icon
containment and the missing-folder case.
**插件与技能 / Plugins & skills** is a desk page that reads an npm-derived index
of the `pi-package` keyword (`src/main/npm-catalog.ts`; search, type tabs,
sorting and paging run locally) and falls back to pi.dev's static first page —
see [docs/marketplace.md](docs/marketplace.md) —
and Settings → Extensions carries the installed side of it as three pages of
its own (Plugins, Skills, MCP; see below). The project-trust
switch lives in General → Project safety. While that default is being written
it reads *Updating…* and does not take another press. It is the **default** for projects,
not the choice itself: a project may carry its own `trust`. Creating a project
does not ask inside the form — once the project exists, `ProjectTrustDialog`
asks whether that folder is trusted ("Trust this workspace" / "Don't trust" /
"Use the default"). The choice that was pressed reads *Saving…* until the write
finishes; the other two stay disabled on their own words. The Edit project dialog keeps the same choice as a switch,
so it can change later. `effectiveTrust`
(`src/main/project-trust.ts`) answers for one working directory — the project
that owns the folder (primary or secondary), else the Settings default — and it
is what feeds `--approve`/`--no-approve`, `.pi/mcp.json`, project-local skills
and named agent presets, so trusting one project no longer trusts every project.
Its
**Keyboard shortcuts** page and the `Ctrl+/` modal both render `ShortcutsList`
from the single `SHORTCUTS` table in `lib/shortcuts.ts`, so a new chord needs
adding in exactly one place and the launcher's Settings action shows its hint.
A row that just recorded, removed or reset a chord reads *Updating…* until the
settings file answers, and *Reset all* reads *Resetting…* for the same wait.

**The General page names the executable Pi is spawned from.** `piPath` is a
supported setting — `resolvePiLaunch` honours it and the main process refuses a
relative one — but the settings-page redesign dropped the control and left only
the key in the map. General → Application carries it again as **one selector,
not a text field**: a folder mark, the saved path (or *Leave empty to use the
bundled Pi* when there is none) and the picker's own verb. A press anywhere on
it opens the native file picker (`dialog:pickPiCli`), because a path is a file
to choose, not a sentence to type — so there is no half-typed path to commit
and no Escape to restore. The picker starts at the saved executable, offers the
CLI's Windows shims (`.exe`, `.cmd`, `.bat`) and scripts (`.js`, `.mjs`, `.cjs`)
with All files still available; Reset (shown while a custom path is set) clears
it back to the bundled copy. The About page's version re-reads after a
successful save.

**The Appearance page completes its own export loop and repeats the system's
motion switch.** `Import theme` is the other half of Export/Copy:
`lib/theme-import.ts` reads a pasted or chosen JSON into a validated settings
patch — only known presets, 6-digit colours, Pi's tone names and a bounded font
family; `default` clears the colours the Default row clears — and the dialog
only calls `updateSettings` after the page accepted that patch. `Reduce motion`
forces what the platform preference does: `applyAppearance` writes
`data-reduce-motion` on the root and sets the flag in `lib/motion.ts`, the
blanket duration rule in `global.css` stops CSS transitions and animations (the
zero duration keeps `transitionend` listeners hearing the end), and the JS
helpers — `reveal-scroll`, the tool panel's width transition and
`StreamingText`'s reveal — ask the shared helper instead of `matchMedia`, so the
switch reaches the eased scrolls too. `Terminal font size` is the terminal's own
override (`terminalFontSize`, 9–24 px); absent keeps the terminal in step with
the appearance text size, and `TerminalPanel` refits the grid when it changes.
`ADVANCED_HIT_LABELS` names every row behind the folded Advanced section, so a
search hit opens it before the label lookup runs.

**The shortcut list is ready to search when it opens.** The dialog exists mostly
for lookup, but its search field had to be tabbed to. `ShortcutsList` focuses it
on mount (inside an animation frame, so the dialog's own focus placement settles
first) and only when `searchable` — the settings page's embedded copy keeps the
page's focus. Escape clears the query without closing and keeps the field
focused, and the empty state's Clear does the same. Measured with
`output/audit/check-shortcut-focus.mjs`: `Ctrl+/` → active element is the field,
typing `tools panel` narrows 42 rows to 1, Escape restores 42 with the field
still focused. `tests/shortcut-search-focus-wave30.test.ts` holds the effect and
the clear path.

**An IPC rejection reads as its reason, not its channel.** A failed marketplace
catalog request reaches the renderer as `Error invoking remote method
'marketplace:piCatalog': Error: …`; the banner used to print that wrapper
verbatim. `lib/ipc-error.ts` owns `unwrapIpcError`, which peels Electron's
prefix and any bare `Error:` prefix (up to four passes), and both the
marketplace's `errorMessage` and the compaction classifier use it — the
classifier had the same regex privately. Measured with
`output/audit/check-marketplace-search.mjs` after GitHub rate-limited the
catalog: the grid keeps its 46 cards and the banner reads *The Pi package
catalog answered HTTP 403.* with a Retry.
`tests/ipc-error-wave31.test.ts` holds the helper, the banner wiring and the
classifier's shared path.

**A rate-limited catalog says what to do.** A catalog source answers with 403 or
429 once its limit is reached; the banner already carried Retry, so the status
alone was the useless half. `lib/marketplace-error.ts` turns those two statuses
into *The package catalog is rate-limiting requests. Try again in a minute.*
(translated) and leaves every other failure's own detail alone; both catalog
failure paths — the page error and the "load more" toast — go through it.
Measured with `output/audit/check-marketplace-search.mjs` against a real rate
limit: 46 cards kept, banner reads the notice with Retry.
`tests/marketplace-rate-limit-wave33.test.ts` holds the mapping and the wiring.
**The page's own source is the npm-derived index now.** pi.dev's dynamic gallery
routes (`?page=`, `?name=`) answer a desktop fetch with a Cloudflare challenge —
a browser solves it, a plain HTTP client cannot — which is why the page no longer
searches or pages against it. The notice still covers a 403/429 from the index or
from the static fallback; a challenge is not a rate limit, but the two arrive the
same way and the retry is the same door.

**An empty Manage list ends in an action.** The Manage page's plugin and skill
sections used to read *No plugins are installed.* on an otherwise empty page;
the only way to act was Back at the top. Both empty states now carry **Browse
the marketplace**, wired to the page's own `onBack`, so the dead end offers the
next step where the reader is looking. Measured with
`output/audit/check-marketplace-manage.mjs`: the section reads
`No plugins are installed.Browse the marketplace`, the button exists and returns
to the catalog; the page also carries Back to marketplace, Refresh, and the
Plugins / Skills / MCP / Subagent filters.
`tests/manage-empty-wave34.test.ts` holds the markup and the translation.

**Settings has one Extensions category, and each resource is its own page.**
The marketplace desk page is the shop; `Settings → Extensions` is the shelf,
with **Plugins**, **Skills**, **MCP** and **Hooks** as separate rows — not one
page with tabs, so the reader never has to find the right tab after choosing a
menu row. The first three pages (`components/settings/PluginsSettings.tsx`,
`SkillsSettings.tsx`, `McpSettings.tsx`) embed the same `ResourceManager` the
marketplace's Manage view draws, with `embedded` dropping the manager's own
head and `only` pinning one filter and hiding the filter row. The plugin and
skill pages add a toolbar: *Browse the marketplace* switches to the desk page,
*Create or install* opens the create / npm / GitHub sheet (the Skills page
opens it on a skill), and Refresh re-reads the installed list. MCP is
configured in Pi rather than installed from the shop, so its page has Refresh
alone. The pages are lazily loaded through `lazyDoor` like every other settings
page, indexed in `settings-search.ts`, and their intros have Chinese readings.
`tests/plugins-settings.test.ts` holds the category, the per-page embedding,
the portal and the search rows.

**An unused skill costs nothing.** Skills are installed globally, and Pi
advertises every installed skill's name, description and path in the system
prompt of every conversation; only the full instructions wait. A shelf of forty
skills is still thousands of tokens before the reader types anything, so the
Skills page carries one switch, **Advertise installed skills**, and the app's
default is off. `skillContext: 'on-demand'` makes `before_agent_start` in the
generated task-mode extension set `event.systemPromptOptions.skills = []` — the
options are a per-run clone, so nothing else is touched — and keeps the
discovered list in a closure for `desktop_skill`, a read-only tool that
`search`es names and descriptions and `load`s one skill's instructions (front
matter stripped, bounded) from Pi's own catalog by name, never from a path the
model names. The tool is in the working and Plan loadouts only while the
section is filtered; the permission extension exempts it by the task-mode
extension's source path, and `memory/policy.ts` counts it as local. `/skill:name`
works either way because Pi expands that command before the run starts.
`skillContext: 'all'` is Pi's own behaviour and removes the tool. A live
conversation hears a Settings change as `/desktop-skills all|on-demand`, the
same pattern as `/desktop-computer`; the value is seeded at process start.
`tests/task-modes.test.ts` holds the filter, the catalog, the tool, the command
and both loadouts; the reasoning is in
[docs/marketplace.md](docs/marketplace.md#skills-and-context).

**A managed resource is read before it is touched.** The Extensions rows are
summaries: a package's own description with its version and declared
skills/extensions counts, or an MCP server's description with the tool count Pi
last cached. The raw `npm:`/`git:`/`skills:` source, the command and the URL
belong to the detail sheet, not the row. A row's main area is a button that
opens `ResourceDetails` (portalled and focus-trapped) with the package version,
author, scope, status, source, folder, the names/descriptions read from its
`SKILL.md` files and its `pi.extensions` entries; or an MCP server's transport,
scope, timeout, environment/header **key names**, sanitized command/URL, and
the capabilities cached in Pi's `mcp-cache.json` beside the user `mcp.json`:
tool, resource and prompt counts, the first tool names/descriptions, `cachedAt`
and `discoveryFailed`. Package metadata is resolved from the user agent store
(`npm/node_modules`, `git/<host>/<owner>/<repo>`, `skills/<owner>__<repo>`, with
legacy `skills/<repo>` clones still accepted) and the project's `.pi` store;
reads are bounded (manifest 512 KB, `SKILL.md` 64 KB,
cache 4 MB; 30 skills, 20 extensions, 40 tool names per resource) and never
expose a credential value. `tests/marketplace.test.ts`, `tests/mcp.test.ts`
and `tests/resource-details.test.ts` hold the reading and the sheet.

**The manager lists what Pi discovers locally, not only `packages`.**
A `packages` declaration used to be the only source of a row, so an extension
or skill dropped into `~/.pi/agent/extensions` or `skills/`, the shared
`~/.agents/skills`, a project's `.pi/` folders or `.agents/skills`, or named by
the `extensions`/`skills` settings arrays — including everything the app's own
*Create* writes — never appeared: Pi loaded it and the page said nothing was
installed. `listManagedPackages` now adds those rows (`local: true`) after the
declaration rows, reading the same layouts Pi's auto-discovery reads (an
extensions folder that has its own manifest or `index.ts` is one extension; a
folder with `SKILL.md` is one skill and is not scanned deeper; `+path` includes
and `-path`/`!pattern` excludes). A path already shown through a registered
package is skipped, and two copies of one skill name (the agent folder and
`~/.agents/skills`) are one row, because Pi would load only the first. There is
no settings entry behind a local row to toggle or remove, so its only control
is **Open the folder**; `tests/marketplace.test.ts` holds the scan and the
dedupe, and `tests/plugins-settings.test.ts` holds the row's shape.

**A hook is a command the reader attaches to a Pi event, not a package.**
`Settings → Extensions → Hooks` edits `hooks.json` in the user data folder. A
rule names one of Pi's events (`session_start`, `agent_start`, `turn_start`,
`tool_call`, `tool_result`, `turn_end`, `agent_settled`, `session_shutdown`),
an optional exact tool filter for the two tool events, a shell command, a
1–60 s timeout and an enabled flag; the page adds, edits, toggles and removes
them, and warns that commands run with the reader's permissions. Removing one keeps the confirmation up until `hooks.json` finishes writing, and the button reads *Removing…* for that wait. Enabling or disabling one keeps the new side and reads *Updating…* until that write finishes; resetting a file that would not load reads *Resetting…*. The generated
`pi-desktop-hooks.mjs` is one of the static extension files every conversation
loads; it reads the file at event time (so a saved change reaches the next
event without restarting Pi), matches the event and tool, and spawns each rule
fire-and-forget through the system shell in the project folder. The command
gets `PI_HOOK_EVENT` (plus `PI_HOOK_TOOL` on the tool events) and a bounded
JSON payload on stdin; a hook never blocks a turn, changes a tool call or
writes to Pi's stdout, and one that outlives its timeout has its process tree
killed (`taskkill /T` on Windows, the detached process group elsewhere). The
file is normalised on read and save by `src/shared/hooks.ts`, written
atomically at 0600, and `PI_DESKTOP_HOOKS_FILE` is the path the page and the
extension share. `tests/hooks.test.ts` covers the rules, the file, a real
spawn through the generated extension (including the tool filter) and the
page/bridge wiring; [docs/hooks.md](docs/hooks.md) is the reference.

**The create menu names the folder the scaffold lands in.** The custom option
promised *Create a plugin or skill in this project*, while `createResource`
(`src/main/marketplace.ts`) writes `agentDir/extensions/<name>.ts` or
`agentDir/skills/<name>/SKILL.md` — a user-level file, not a project one. The
description now reads *Create a plugin or skill in this app's agent folder*
(translated), so the promise matches the destination. Measured with
`output/audit/check-create-tabs.mjs`: the three menu descriptions read the agent
folder line, and each option opens its own tab (`Create your own` → custom with
two inputs and a textarea; npm/GitHub → one input). The create flow itself was
audited end to end with `output/audit/check-create-resource.mjs`: a scaffold is
written under the agent directory (the toast names the path), the dialog closes,
and a second create with the same name is refused with *already exists*.
`tests/create-copy-wave35.test.ts` holds the copy, the translation and the
destination it has to match.

**The install confirmation names the source being trusted.** The dialog asked
*Install left-pad?* and warned that third-party code runs with full permissions,
but never said what would be fetched. Both doors pass the exact install source
as `ConfirmDialog`'s detail line: a marketplace card uses the entry's own
`install` (`npm:…` / `git:github.com/…`), and the Create dialog builds it from
its mode (`npm:<name>` or `git:github.com/<owner/repo>`). Measured with
`output/audit/check-install-confirm.mjs` in Chinese: title *安装 left-pad？*,
translated body, detail *npm:left-pad*, buttons *取消 / 安装*, and Cancel closes
only the confirmation (the Create dialog stays open, nothing installs).
`tests/install-confirm-source-wave36.test.ts` holds both call sites.

**The Create toast can open the scaffold it names.** The success toast already
printed the absolute path of the new plugin; a path in a transient card is a
fact without a door. `ToastState` carries an optional `openPath`, `finishCreate`
passes the scaffold path into it, and the toast renders an **Open** button that
calls `window.pi.shell.openPath` — with a translated label and a translated
error toast when the shell refuses. (The app-level `AppToast` has the same
`openPath` shape; the marketplace's page-local toast needed its own action.)
Measured with `output/audit/check-create-resource.mjs`: the toast reads
`Created <path> Open`, `toastOpenButton.label` is `Open` with aria-label
*Open the created file*. `tests/create-toast-open-wave37.test.ts` holds the
markup, the CSS hook and both translations.

**A Goal Mode round's summary is a reading, not the scheduler's name for it.** A
round that started without a user message used to print *Continued automatically*
or *Resumed goal* next to the clock, so one goal's rounds read like two kinds of
event: the first round said *Worked for*, every automatic one said something
else, and the words described how the round was started rather than what it
cost. Every goal round now wears one label — **Elapsed** (`已用时`) — with the
turn's duration beside it ("已用时 7 秒"), the same reading the goal bar carries
for the whole goal. `tests/goal-elapsed-row-wave38.test.ts` holds the label and
refuses the retired slogans in both the component and the dictionary;
`tests/ui-regressions.mjs` reads the manually resumed round's rendered label and
refuses either slogan.

**Every caught value reaches the screen through `errorText` or `errorTextOr`.**
Twenty-odd surfaces used to write `cause instanceof Error ? cause.message :
String(cause)` by hand — settings pages, the marketplace, scheduled tasks, the
terminal, toasts, provider hooks, the app updater — and each one printed the IPC
wrapper when the failure came back over the bridge. They all import the helper
now: `errorText` for the general case, `errorTextOr` where a translated fallback
stands in for a non-Error. `tests/ipc-error-wave31.test.ts` sweeps
`src/renderer/src` and fails if any file except `ipc-error.ts` re-grows the
hand-written conversion.

**Deleting one memory asks first, and quotes the line it is about to lose.**
`MemorySettings` used to unlink an entry on the trash icon's click, with no
undo anywhere — the store keeps one `memories.json`, so a mis-click was final.
A row now enters `pendingDelete` and the confirmation names the entry's own text
(one line, capped at 120 characters) instead of asking a bare "are you sure"
over a list of similar rows; `Clear all` keeps the separate dialog it always
had. The placeholder is filled with a **function** replacer, because a memory's
text is arbitrary and `$&` in it would otherwise be read as a replacement
pattern by `String.replace`.

**The memory list is grouped by project, and each group folds.** The rows are
still a projection of `MemoryState`; the grouping key is the entry's
`projectPath` (normalised) or `global`, and the open/closed state is a view
preference in localStorage (`lib/memory-fold.ts`), never a field in the memory
store. The group head is the toggle button with a caret and `aria-expanded`;
folding hides only that group's rows. A block that mounts with a group already
folded starts closed, and an unreadable storage value is treated as no folds.

**A confirmation is portalled to `body`, so it is centred on the window.**
`ConfirmDialog` renders through `createPortal`, not inside the component that
asks. A `position: fixed` layer resolves against the nearest ancestor that
creates a containing block — a `transform`, a `filter`, `will-change`, a
`contain` — and settings pages, panels and menus are exactly where one appears;
mounted inline, the question「删除这条记忆?」was centred on the settings card
instead of the window it is asking about. Keep the portal: a confirmation
belongs to the window, and the layer it is drawn in must cover it, or the scrim
leaves the card's surroundings live.

## The launcher

`Ctrl+Shift+P` opens a palette over the app. It lists every action the app has,
every project it can open, and the model and reasoning switches. The actions are
built in `useLauncherActions` in `src/renderer/src/components/Launcher.tsx`; the
app's own commands are run through the store (`runAppCommand`), so the launcher
and the `/` command list never drift apart.

`Ctrl+P` and `Ctrl+T` walk through Pi's own list of models and reasoning levels.
The store cycles the list that `get_available_models` and
`get_available_thinking_levels` reported. The model picker groups its display by
provider in first-appearance order, preserving Pi's order within each provider;
that grouping does not reorder the store's list or the keyboard cycle. A
`Recent models` shortcut may sit above the provider groups; it only reorders the
display. Search normalizes separators (`model-search.ts`), arrow keys move the
highlight and Enter picks, and the last 20 picks are remembered in
`model-recency.ts`; the menu shows three recent rows and folds the rest of the
list behind "Other models".

A cold chat has not reported `get_available_thinking_levels` yet, so `ModelPicker`
reads `model-catalog:thinking-levels` instead. That handler is a local read of
`models.json` plus the bundled provider JSON (`src/main/pi/model-catalog.ts`);
never import `@earendil-works/pi-coding-agent` there just to answer a picker
question. That import pulls the whole agent bundle into the main process and the
first picker render waits seconds for it. A live session's `get_state` wins over
the static catalog and the picker must not query the catalog again while it does.

**A door answers the press, and `React.lazy` was the delay.** Every dialog and
panel the app can open is split out of the entry bundle, so the first press of
`Ctrl+Shift+P`, `Ctrl+,`, `Ctrl+Shift+T` or a panel page starts a module load.
Wave 7 gave the dialogs a delayed `OverlayLoading` pill because the boundary
carried `fallback={null}` and the window looked as if it had missed the key for
~320 ms. Chasing that number with `output/audit/check-lazy-preload.mjs` showed
the module was not the wait: importing the Launcher chunk and all of its icon
dependencies beforehand took 6 ms, and the first open still cost 320 ms while
the second cost 11 ms. The wait was React.lazy's own first-mount round-trip
(loader starts at render, resolution retries through the scheduler).
[`lib/lazy-door.tsx`](src/renderer/src/lib/lazy-door.tsx) replaces it for every
lazy component: the loader starts in an effect, resolution re-renders
through the component's own state, and the door renders the fallback itself
(`OverlayLoading` for dialogs, `FeatureLoading` for panel pages). A warm module
now opens on the next commit — measured cold: launcher 20 ms, settings 11 ms,
session tree 11 ms; panel pages 63–64 ms — and the pill's 120 ms delay keeps a
warm open from flashing it. The pill is still the answer for a genuinely cold
chunk on a slow disk. The extension dialog keeps no fallback: it is a blocking
question, not a door the reader opened, and its own dock already says it is
being asked. `tests/ux-doors-wave7.test.ts`, `tests/lazy-door.test.ts` and
`output/audit/check-door-feedback.mjs` hold the boundaries, the door and the
readings.

**The second wave of `React.lazy` uses paid the same first-mount wait, and they
are gone too.** The app's shell was not the only place splitting chunks: every
settings page (12 of them), the diff view inside a tool result, the Mermaid
diagram, the task rail's commit/detail/history dialogs and the project icon
picker were still `React.lazy`. Measured with
`output/audit/check-settings-page.mjs`, the settings shell opened in 13 ms and
its first page in 323 ms, and switching to a page whose chunk had never loaded
took 329 ms — a blank settings pane. All of them now use `lazyDoor` too
(`FeatureLoading` for settings pages, no fallback for the small ones). The first
settings page reads 46 ms and a page switch 11 ms. `tests/lazy-door.test.ts`
refuses `React.lazy` anywhere in the renderer and names each converted surface;
`tests/task-panel.test.ts` and `tests/workspace-panel.test.ts` still hold the
chunks out of the entry bundle, now by matching `lazyDoor(`.

**The palette lists the journeys the shell learnt.** `Ctrl+Alt+↑/↓` (walk the
sidebar's conversations) and the project row's "show in the file manager" were
chord- or hover-only knowledge; the launcher now carries *Go to the next /
previous conversation* (with the bound chord as its hint, dispatching the same
`pi:step-conversation` the shell forwards), *Show the project folder*
(`shell.openInExplorer` on the active workspace) and *Copy the project path*.
The first pair is filtered out while only one conversation exists — one row
wraps to itself — and the project pair while no project is open, so the palette
keeps advertising only what the current view can do.
`output/audit/check-launcher-actions.mjs` drives it with two fixture
conversations: next moves the view, previous brings it back, the row shows
`Ctrl+Alt+↓`, the project-path row copies without an error toast, and the folder
row is listed. `tests/launcher-actions-wave16.test.ts` pins the actions, the
gates and the translations.

**The palette can also open the two side surfaces.** The tools panel's only
door was the corner toggle and the task rail's only door was its own title-bar
button; neither had a chord. The launcher now carries *Show/Hide tools panel*
and *Show/Hide task status*, and they call the **same handlers** the corner
controls use (`togglePanel: togglePanelFromCorner`, `toggleRail:
toggleTaskPanel`), so the two doors cannot disagree about what "open" means.
The rail action is filtered out when the conversation has no items or a desk
page owns the stage (`railAvailable: hasItems && !deskPage`), because the rail
does not exist then. Titles flip with the state (`shell.panelOpen` /
`shell.railOpen`). `output/audit/check-launcher-panels.mjs` drives one fixture
conversation: the palette shows the panel (`data-drawer="open"`), hides it,
then hides the rail (`data-open` gone) and shows it again, with the titles
reading Show/Hide correctly at each step.
`tests/launcher-panels-wave17.test.ts` holds the shell fields, the actions and
the gate.

**The two side surfaces also have chords.** `Ctrl+J` toggles the tools panel and
`Ctrl+Alt+T` the task rail; both are in the one `SHORTCUTS` table (so the
shortcut list and settings page show them) and both call the same handlers as
the corner controls and the launcher actions (`togglePanelFromCorner`,
`toggleTaskPanel`) — one door, three gestures. The keydown effect lists both
handlers as dependencies, because the listener closes over the toggles.
`output/audit/check-panel-chords.mjs` presses each chord twice against a
conversation with items: the panel opens and closes again, the rail hides and
comes back. `tests/shortcuts-panels-wave18.test.ts` holds the bindings, the
labels and the wiring.

**The task-status door is a notebook page, not a list of scratches.** The title
bar's door to the task rail used Lucide's `list-todo` — a 24-unit drawing whose
square, check and three rules land on fractional pixels at 16px and read as one
grey smudge — and it never said whether the rail was open. It wears `BookText`
now (the notebook-style page the reader picked from a rendered set: the spine
tick of `notebook`, `notebook-text` and the folded corner of `sticky-note`
were the other candidates) at the shell's weight — 16px, 1.6, the same as its
neighbours — and carries `data-active={effectiveTaskRailOpen}`, so the pressed
chip is the shell's one icon-toggle look (`.icon-btn[data-active='true']`,
`--accent-soft` behind `--accent-text`) instead of a second convention. A
custom mark was drawn first and refused: at 16px a check cannot be legible at the
3px box a two-row list leaves it, and a shape the rest of the title bar does not
use read as decoration. `tests/task-status-door.test.ts` holds the glyph, the
weight, the pressed state and the names; `output/audit/shots/task-status-shot.mjs`
captures the door open and closed for the eye.

**The door stands with the corner toggle, not with the title bar.** The
tools-panel toggle is not a child of .titlebar__actions: it hangs in the bar's
reserved corner on the tools-panel strip's band (--toolpanel-head-h, one rule
below the bar's top), which centres its control on 60 while the 52px bar
centres its own row on 62. A filled chip beside the toggle therefore read as a
control out of place, so the cluster takes the toggle's line
(.titlebar__actions { position: relative; top: -2px }) and the door takes the
toggle's box (.titlebar__task { width/height: var(--toolpanel-tab-h) }): both
are 30px and centred on 60, measured with output/audit/check-titlebar-align.mjs and pinned by tests/ui-regressions.mjs (equal height, equal centre) and
tests/task-status-door.test.ts (the two rules).

**A toggle's tooltip names its chord, and the chord it names is the reader's.**
The corner panel and rail buttons append the bound keys through `withChord` in
`App`: `keysFor(id, shortcutBindings)` + `formatChord`, so a rebound shortcut is
what the tooltip shows instead of the table's default. The accessible name stays
plain — `aria-label` keeps the verb, the chord is a tooltip detail, because a
screen reader announcing "Show tools panel (Ctrl + J)" would read the key as
part of the control's purpose. Measured with
`output/audit/check-tooltip-chords.mjs`: `Show tools panel (Ctrl + J)` and
`Hide task status (Ctrl + Alt + T)` at rest, and after rebinding the panel chord
through the settings store the title reads `Show tools panel (Ctrl + Shift + J)`.
`tests/tooltip-chords-wave19.test.ts` holds the helper and both call sites.

**The hint rule is one helper, and the sidebar uses it too.** `withChordHint` in
`lib/shortcuts.ts` is the only implementation: `keysFor` + `formatChord` against
the reader's bindings, plain label when unbound. The shell's corner toggles and
the sidebar's **New chat** (both heads) and **Settings** foot control all use
it, so a rebound `new-chat` shows `New chat (Ctrl + Shift + N)` in the sidebar
too. Accessible names stay plain everywhere. Measured with
`output/audit/check-sidebar-chords.mjs`: `New chat (Ctrl + N)`, aria-label
`New chat`, `Settings (Ctrl + ,)`, and the rebound title follows.
`tests/tooltip-chords-wave19.test.ts` holds the pure helper, both shell call
sites and the sidebar wiring.

**The View menu lists all three side surfaces with their chords.** The menu
already showed `Ctrl+B` for the sidebar and `Ctrl+`` for the terminal, but the
tools panel had no item at all and the task panel's row named no key. The three
toggles now sit together — *Show/Hide sidebar*, *Show/Hide tools panel*,
*Show/Hide task panel* — each with the reader's binding in the chord column,
and all three call the same handlers as the corner buttons (`onToggleSidebar`,
`onToggleToolsPanel: togglePanelFromCorner`, `onToggleTaskPanel:
toggleTaskPanel`). The tools row's label follows `toolsPanelOpen` (open and not
concealed by a maximized layer). Measured with
`output/audit/check-menu-toggles.mjs`: the menu reads `Hide sidebar Ctrl+B`,
`Show tools panel Ctrl+J`, `Hide task panel Ctrl+Alt+T`; the panel row opens the
panel and the label flips to `Hide tools panel Ctrl+J`.
`tests/menu-toggles-wave21.test.ts` holds the rows, chords and shell wiring.

**The View menu reads as four groups, not nineteen rows.** Dividers now separate
the side surfaces (sidebar, tools panel, task panel), the panel pages (side chat
through terminal), the two desk pages (scheduled tasks, marketplace) and the
conversation tools (session tree, search, compact). Terminal closes the page
group — it is a page you open — and Compact joins the tree and search without a
trailing section of its own.

**The View menu is the index of every page, and every row names its chord.**
Rows cover the panel pages that have a chord — Review changes, Review, Commands,
Project files, Browser, Swarm and Terminal — plus the scheduled-tasks and
marketplace desk pages (`openSwarm`, `openScheduledTasks`, `openMarketplace`).
The retired Images page is no longer a row or a chord: Canvas is its picture
successor and is opened from the panel's start page.

**The four page rows of the View menu have chords too.** Review changes
(`Ctrl+Shift+R`), Project files (`Ctrl+Shift+E`), Browser (`Ctrl+Alt+B`) and
Music (`Ctrl+Alt+M`) were the only View rows without a key, so opening one meant
the menu, the launcher or the panel strip. Each is in the one `SHORTCUTS` table,
handled in the keydown effect (`openChanges`/`openFiles`/`openBrowser`/
`openMusic`, all listed as dependencies), and the menu prints the bound chord.
Measured with `output/audit/check-page-chords.mjs`: each chord selects its page
(`.tool-panel__body[data-view="files|changes|browser|music"]`).
`tests/page-chords-wave22.test.ts` holds the bindings, the handlers and the menu
labels.

**The panel's cards and tabs name their chords, from one map.** The start page
had keys only for side chat and terminal; the six pages given chords later were
cards without a key. `PAGE_SHORTCUT` in `ToolPanel.tsx` is the one
view→shortcut map, and both the card's shortcut slot (`keysFor` against the
reader's bindings) and an open tab's tooltip (`withChordHint`) read it — Review
has no chord, so its card stays quiet. Rebind `open-files` and the Files card
and tab both follow. Measured with
`output/audit/check-panel-page-chords.mjs`: cards read `Ctrl+Shift+E`,
`Ctrl+Alt+B`, `Ctrl+Shift+R`, `Ctrl+Alt+S`, `Ctrl+Alt+I`, `Ctrl+Alt+M`,
`Ctrl+Shift+L`, `` Ctrl+` ``; after rebinding, the Files card reads
`Ctrl+Shift+Y` and its tab title names the same key. `tests/panel-chords-wave27.test.ts`
holds the map and both call sites.

**Review was the one page without a chord; now every page has one.**
`Ctrl+Alt+R` (`open-review`) opens the Review page, handled by `openReview` in
the keydown effect, listed as a View-menu row beside *Review changes*, and
mapped in `PAGE_SHORTCUT` so the panel's Review card and its tab tooltip name
it. Measured with `output/audit/check-review-chord.mjs`: the chord selects
`data-view="review"`, the card reads `Ctrl+Alt+R`, and after rebinding it to
`Ctrl+Alt+G` both the card and the menu row follow.

**Swarm has a chord as well.** `Ctrl+Alt+S` (`open-swarm`) completes the strip
with Review changes, Project files, Browser, Side chat and Terminal; `openSwarm`
is in the keydown effect's dependencies and the View menu names its chord.
Images retired with its `Ctrl+Alt+I` chord; Canvas stays a panel page without a
chord of its own. Pinned by `tests/page-chords-wave22.test.ts`.

**The two desk pages have chords, and they toggle.** Scheduled tasks
(`Ctrl+Shift+S`) and the plugin marketplace (`Ctrl+Shift+M`) sit beside the
conversation rather than in the panel; their only doors were two sidebar foot
buttons. The keys call the same toggles as those buttons
(`toggleScheduledTasks`, `toggleMarketplace`, both in the keydown effect's
dependencies), so a second press closes the page — a chord that could only open
would leave no keyboard way back. The sidebar foot tooltips name the chords
through `withChordHint`. Measured with `output/audit/check-desk-chords.mjs`:
`Scheduled tasks (Ctrl + Shift + S)`, `Plugins & skills (Ctrl + Shift + M)`,
each page opening and closing (`deskPage` goes `scheduled`/`marketplace` and
back to `null`). `tests/desk-chords-wave24.test.ts` holds the bindings and both
sides of the wiring. The renderer suite finds the scheduled page's sidebar
trigger by its row (`.sidebar__scheduled-entry button`), not by an exact
`title` — the tooltip now carries the chord, and an exact-title lookup silently
clicked nothing when it changed.

**The palette lists both desk pages, with the chords it names.** The launcher
had a marketplace action but no scheduled-tasks action, and neither showed a
key. Both rows are now in the View group — *Plugin and skill marketplace* and
*Scheduled tasks* — each with `hint: chordOf(...)`, and the scheduled row calls
`shell.openScheduledTasks` (an idempotent opener, not the toggle: choosing a row
in the palette means "be there"). Measured with
`output/audit/check-launcher-desk.mjs`: the rows read `Ctrl+Shift+S` and
`Ctrl+Shift+M`, and each opens its desk page. `tests/desk-chords-wave24.test.ts`
holds the rows, the hints and the shell field.

## The tool panel

The right side panel is the workspace panel, aligned with MCode: a 46px strip
of fixed-width page tabs (120–160px, 30px high, 18px icons), a close control
that appears on hover, and a `+` beside the tabs that creates a new tab page.
Pages can be dragged to reorder, right-clicked for close/close-others/
close-to-right/close-all, and a strip too narrow for its pages gets the
all-pages menu and horizontal scroll. `Maximize2` makes the panel the whole
work area while leaving the project sidebar reachable — and it maximizes at the
panel's own level (`--z-drawer`), never above it: the shell's corner toggle and
the panel's own menus must stay clickable, or the maximized state covers the
only ways out of it. Staying clickable takes two rules, and z-index alone was
only the first: the maximized (and overlay) panel floats **over the title bar,
which is a `-webkit-app-region: drag` row**, so `.tool-panel` itself must carry
`no-drag` or the OS swallows every strip click — restore included — as a window
drag. And the shell's corner toggle centres in the same 46px band as the
strip's own buttons (`--toolpanel-head-h`), not the 52px title bar, so the
restore, page-action and panel-toggle icons share one line. `Escape` leaves
the maximized state, and never steals the
key from an open dialog, menu or lightbox. There is no permanent
"Tools" tab: closing the last page closes the panel. Reopening it starts from a
centered "start from here" card list (`ToolPanel`).

**A maximize is a width change, not a jump.** The panel is docked against the
same right edge in both states, so it stays fixed and its left edge eases out
over the work area (`data-width-transition`, one `width` transition); a restore
keeps the fixed box until the width has landed back on the docked column,
because releasing it first would jump the left edge to the grid and shrink
afterwards. Dragging the resizer 24px past its 760px ceiling takes the same
door, so the gesture ends in full screen instead of at an invisible wall; the
toolbar button and Escape use the same transition, and reduced motion lands the
state change at once. The grid keeps its docked columns while the panel moves,
so the conversation does not reflow in view — the layout flips at the end, with
the panel already covering what it changes.
`tests/panel-maximize-transition.test.ts` holds the gesture, the transition and
the grid deferral.

**A closed tab leaves the keyboard in its strip.** Both tab strips — the
panel's pages and the terminal's shells — put a close button beside every tab,
and that button is a Tab stop of its own, so pressing Enter on it removes the
node that holds focus. The keyboard then fell to `<body>`, and the next Tab
started at the top of the app instead of beside the tab the reader had just
closed. `tabIndexAfterClose` in
[`lib/tab-focus.ts`](src/renderer/src/lib/tab-focus.ts) names the landing spot —
the tab that moved into the closed one's place, or the new last tab when the
closed one was last — and both strips focus it. Closing the panel's last page
folds the panel and removes every control in it, so `closeChanges` hands the
keyboard to the corner toggle that reopens the panel; it does that only when
the focus was inside `.tool-panel`, so a close driven from elsewhere does not
move the reader's keyboard. A terminal's *active* tab is the one exception:
closing it brings the next shell forward and that pane focuses itself, which is
where the reader was working.

**The page strip keeps the page it just opened in view.** The strip scrolls
sideways and hides its scrollbar, so a page tab opened past its right edge used
to be off-screen while the body below switched to it, and the `+` inside the
same scroller went with it. The selected page follows into view whenever the
active tab changes (the same `scrollIntoView` the terminal strip uses), the `+`
is pinned to the strip's right edge, and the strip carries
`scroll-padding-right` for the pinned button's width so the active tab lands
beside it. `+` also selects the tab it adds: the effect that syncs App's view
back onto a tab used to re-select the *first* blank page, so once a blank tab
existed the press created a tab and then snapped the highlight back to an older
one — the page looked inert. `tests/ui-regressions.mjs` opens pages past the
edge, checks the newest page is the selected one, and measures all three
rectangles; `output/audit/check-panel-tabs.mjs` prints them.

**A page tab is a desktop tab: middle click closes it, `Ctrl+Tab` walks the
strip.** The pages drew their own close buttons but ignored the two gestures a
reader already knows from every tabbed app. A middle click on a page (`onAuxClick`
with `button === 1`, on the tab shell so the close button is included) closes it
through the same `closeTab` path as the button — keyboard landing included — and
a terminal shell's tab does the same. `Ctrl+Tab` / `Ctrl+Shift+Tab` move to the
next / previous page without focusing the strip: the shell forwards
`pi:step-page`, and the panel answers with `adjacentTabId` in
[`lib/tab-focus.ts`](src/renderer/src/lib/tab-focus.ts) (wrapping at both ends;
an active page that is no longer in the strip starts at the edge the key points
at). The chord is deliberately allowed inside text fields: it is view
navigation, not typing, the same way a browser's tab switch is. Both chords are
in the one `SHORTCUTS` table, so the shortcut list and settings page show them;
`tests/tab-focus.test.ts` holds the rule and both wirings, and
`output/audit/check-page-tabs-wave10.mjs` walks three pages with the chord
(Terminal → New tab → Files → Terminal, back → Files), closes one with a middle
click, and closes one of two shells with a middle click (the strip hides again
at one shell, so the surviving pane is what proves the close).

**A page remembers what the reader was reading.** The panel draws one page at a
time, so opening the terminal unmounted the Files page and everything in it: the
folders the reader had opened in the tree, the file preview itself, and how far
they had scrolled through a long file. Three pieces keep it now, and each is
presentation-only, so none of it goes into the store:
[`lib/panel-memory.ts`](src/renderer/src/lib/panel-memory.ts) holds the tree's
open folders per project root (one `localStorage` record, cleared when empty) and
a bounded map of file scroll offsets keyed `<path>#code` / `<path>#md`; `App`
keeps the Files page's open preview in `filesFileRef` while the reader visits
another page, puts it back on return, and clears it when the page tab closes or
the project changes (`panelViewRef`/`inspectorFileRef` mirror the state the tab
click reads). The FileViewer restores the offset onto whichever element is
actually scrolling — the code surface or a rendered Markdown document, tracked as
state because highlighting can replace the element after the first paint — and
saves it from the reader's last tracked scroll position on `[file]` cleanup, not
from a stale node, so a host swap cannot overwrite the place with 0.
`tests/panel-memory.test.ts` holds the helpers and every wiring;
`output/audit/check-panel-memory.mjs` expands `src`, opens a 3 000-line file,
scrolls to 620, visits the terminal, comes back, and reads the same file at
`scrollTop` 620 with the folder still expanded.

**The diff a reader was reading is part of the same place.** The File changes
page shows `ReviewView`'s git fallback when the conversation has no edits of its
own, and its selected file lived in component state: leaving the page for the
terminal and coming back fell back to the first changed file. `ReviewView`
reads/writes it through `rememberPageFile`/`readPageFile` in the same
`lib/panel-memory.ts`, scoped per conversation (`review:<session or project>`),
and the Inspector's own conversation-changes pane does the same with
`changes:<session or project>`. Measured with
`output/audit/check-changes-memory.mjs` in a repository with two modified files:
selecting `b.txt` and visiting the terminal used to come back on `a.txt`; it now
comes back on `b.txt`. `tests/panel-memory.test.ts` holds the two scopes and
both wirings.

**A maximized panel makes the conversation behind it inert.** `ToolPanel` reports
its maximize state through `onMaximizedChange`; `App` sets `inert` and
`aria-hidden` on `.main__body` and on the task rail, so Tab and clicks cannot
land on a composer or rail the panel covers. The title bar, the sidebar and the
panel's own escape routes stay live; restoring or closing the panel releases the
conversation again.

Side chat, Session context, Files, File changes, Review, Swarm, Terminal,
Browser, Canvas and Commands are pages, not a fixed function tab bar. Selecting
a card on the new-tab page turns that tab into the chosen page; opening a view
elsewhere adds or focuses its page tab.
`Files` and `File changes` are split views: the preview or diff is the page and
a 236px project tree (Files) or a 220px changed-file list (File changes) sits on
its right, as MCode's file panel and review panel do. A subagent is not a page:
the left sidebar does not contain subagent status, and a child opens under its
conversation in the conversation area.
The Canvas's project picture strip lists at most 1,000 pictures after scanning
at most 100,000 directory entries; a newer image-list request in the same
window supersedes the previous walk.

**A read failure offers a retry.** The file viewer and the session-tree dialog
each put a *Try again* button beside the error; a refresh token re-runs the
same read instead of making the reader close and reopen the page. The retry
does not guess another source — it asks the same file or tree again.

**A file outside the project opens when the reader names it.** Pi writes
extensions under the user's home and helper files under the app's data folder,
and the Files viewer used to answer every one of those with “That file could not
be read.” — the workspace gate is about what a project contains, and those files
belong to no project. `readFileForViewer` now reads an absolute path outside
every registered project through `openExternalFile`: bounded text from the same
opened handle, none of it executed, Windows device names and UNC paths refused.
A path inside a project that the gate refused (a hard link, a link that escapes
it) is not retried, and a file in another registered project still takes the
verified `openWorkspaceFile` route. `tests/fs-read.test.ts` holds the three
cases.

**The viewer resolves a path the way Pi did, and a failed read says which
failure it was.** Pi's tools on Windows report two shapes that are not drive
paths as written: a Git Bash/MSYS/Cygwin/WSL spelling (`/e/tmp/x`, `/mnt/e/x`,
`/cygdrive/e/x`) names `E:\tmp\x`, and a rooted path with no drive (`/tmp/x`)
was resolved by Pi against the session's own folder, so it names
`<project drive>:\tmp\x`. `normalizeViewerPath` (`workspace-files.ts`) turns
both into a drive path before the workspace and external doors see them.
Reading `/tmp/x` through the app's own launch folder only worked while that
folder happened to sit on the same drive, which is how a file the agent had
just written could answer “could not be read”. The read also answers a reason
rather than a bare `null` (`FileReadResult`): `missing` (a tree row, a change
list entry or a link can outlive the file it names), `folder`, `blocked` (a
gate refused it) or `unreadable`; the error state prints that reading, carries
the path beside Retry, and no longer calls every cause the same broken viewer.
The listing types a **link by its target**: a junction to a folder is a folder
row — clicking it expands instead of handing a directory to the preview as a
file — a link to a file carries that file's size, and a broken link stays a
file row whose read says it is gone. The target is `readlink`ed (which never
follows) and shape-judged before anything is `lstat`ed: a UNC share, a device
or a stream is never followed, because the redirector would negotiate with the
host before any guard saw the path (the `\\?\` prefix `readlink` reports is
stripped first; a link target on the workspace's own share is the same read
the project already makes, and only a share outside it is refused). The
target's folders are then `lstat`ed one at a time from the drive or share root
down, so no link anywhere in the chain — an intermediate folder or the final
component (a link to a link) — carries the read somewhere the guard never saw;
such rows stay plain files and their read answers why. Expanding a folder the
gate refuses is not drawn as an empty folder: `fs:list` answers with the
refusal (*This folder is outside the project.*) and the tree's own row prints
it beside *Try again*.
`tests/fs-read.test.ts` holds the normalization, the junction listing (each
link kind created and asserted on its own, because a file symlink needs
privileges a junction does not), the shell-spelling wiring, the reasons, the
prefix strip and the wire shape.

**An empty page names the action that fills it.** The Files page, its text
search and the scheduled-task page carry an *Open project* button that calls
`pickWorkspace()`, because a page that says a project is needed has to offer the
door, not only the reason. The message and the button are one empty state, not
a toast or a link to Settings.

**The Canvas picture strip is one Tab stop.** Its thumbnails are Add-to-canvas
buttons in a named group with a roving tab index (the active picture), and
Up/Down/Left/Right/Home/End move focus without adding items. A requested
picture outside the rendered slice leaves the first thumbnail as the way in.

The docked panel defaults to 520px and can be dragged between 360 and 760px;
MCode's 640px default does not fit beside Pi's 280px task rail at the same
window width. The comparison with the reference app is in
[docs/mcode-tool-panel-alignment.md](docs/mcode-tool-panel-alignment.md).


## Image generation

Image generation is part of the composer, not a tool-panel page. `/image` (or
the Add menu's Image action) loads the model, size, quality and count controls
into the chat box; the prompt is an ordinary user message, and the pictures
appear in the conversation as the tool's result.

- The desktop hands the chosen options to the task-mode extension with
  `/desktop-image <json>` immediately before the prompt. The extension adds a
  `desktop-image` section to the system prompt for that run only, telling the
  agent to refine the prompt and call `generate_image` exactly once. A
  per-run section is deliberate: a returned `before_agent_start` message would
  stay in the session and keep asking later turns to draw. The options are
  one-shot and are dropped when the next run's prompt does not match, so a
  failed send or an unrelated message can never inherit them.
- The main process owns the direct HTTP path (`src/main/image-generation.ts`,
  `image:generate`): it resolves the `magpie` provider from Pi's `models.json`
  (`baseUrl` + `apiKey`, falling back to `http://127.0.0.1:3425/v1`), POSTs
  `{ prompt, n, size, quality, response_format: 'b64_json' }` to
  `/v1/images/generations`, and parses `{ data: [{ b64_json, mime_type }] }`.
  Credentials never leave main and never appear in an error message. The
  decoded bytes are written into the **current project** under the configured
  image folder (`settings.imageOutputDir`, `output/generated` by default) — the
  folder is resolved against the workspace root, and an absolute path, a drive
  letter or a `..` segment is refused when the setting is saved as well as when
  a picture is written — so the picture immediately shows up in the Canvas
  picture strip and can be referenced with `@`. Names are slugified from the prompt plus a
  timestamp and random suffix. The same choice reaches the agent's own tool:
  the runtime passes it to the child as `PI_DESKTOP_IMAGE_OUTPUT_DIR`, which
  the static extension reads at call time (a subagent inherits it), so the
  folder is never baked into the extension source.
- The Pi tool is a generated extension (`src/main/pi/image-tool.ts`), wired
  into the launch args in `runtime.ts` / `rpc-args.ts` like every other bundled
  extension. It reads the same `models.json` **at runtime** inside the Pi
  process rather than baking a key into the generated file, writes to
  `<cwd>/<imageOutputDir>` (`output/generated` when the setting is empty), and
  returns the saved paths plus an inline `image` content block for the model.
  The two callers deliberately do not share an HTTP client: one lives in
  Electron main, the other in a generated JS string inside a separate process.
- The transcript draws the picture, and nothing else. A settled call is
  `presentation="picture"` (`AssistantMessage` → `GeneratedImageStrip`): the
  strip reads `details.paths` through `fs:readImageDataUrl`, the picture stands
  alone on the text's edge at the reply's own 520px bound, and there is no
  "generated image" row introducing a second copy of it. It is not process work
  either — `Thread` counts `processTools` (every tool but `generate_image`) for
  the fold's chevron and its caption — and it is not an artifact or deliverable
  row, because the picture is the answer (`changedFilePaths` leaves it out). A
  call that is still running, failed or never ran keeps the card, because there
  the row is the only reading. `tests/ux-chat-wave1.test.ts` and
  `tests/changes.test.ts` hold the picture-alone rule and the artifact
  exclusion.
- A thumbnail whose bytes cannot be read is a placeholder, not a silent gap:
  the strip keeps the row, names the file, and offers `Try again`, which
  reads *Retrying…* while that one path is read again (a read failure was remembered as "no such picture"
  and the strip shrank to whatever loaded). The read effect compares against a
  ref instead of the state it is about to write, so a retry does not re-fetch
  the pictures that already arrived. `tests/ux-controls-wave4.test.ts` pins the
  placeholder and the retry; the error text is the translated
  `This image could not be loaded.`.

## The task rail

The rail beside the conversation takes its task data from the session on screen.
Its sections appear in this order: 环境信息 / 后台任务 / 子智能体 / 进度 / 交付物
(Environment info, Background tasks, Subagents, Progress, Deliverables).

Every part of it is a projection, not state:

- the environment section reads `git` from the store: the branch is the
  subtitle under the title, the line counts sit on the right of the Changes
  row, and the other two rows open the commit dialog and the change graph;
- background tasks are the rail's glance at this conversation's agent shell
  work, read by `taskRecordsOfThread` in
  [`lib/task-registry.ts`](src/renderer/src/lib/task-registry.ts) and filtered by
  `backgroundTasksAt`. Only an agent `bash`/`powershell` call enters the rail: a
  live one appears after a two-second grace (`TASK_LIVE_GRACE_MS`), and a
  finished one stays only if it ran at least that long and leaves thirty
  seconds after it ended (`TASK_LINGER_MS`). The section is hidden when no row
  is visible — no empty state, no `View all` link, no `Recent` fold, no
  other-conversation group. Inline `!` commands and every other command belong
  to the registry and the Commands page;
- subagents show the thread's recent dispatched children through their outcomes
  (`listSubagentTasks`). A row opens the child's live transcript in the
  conversation area under the title bar's `conversation › child` breadcrumb;
- progress is the newest todo list the agent sent with `desktop_todo`
  (`lib/plan.ts`), or the checklist of the newest assistant message that
  carries one (ignoring a list shorter than two entries) when the agent never
  used the tool. The rail is the only place it is shown — there is no strip
  above the composer;
- deliverables are the files the run wrote (`lib/changes.ts`), listed flat by
  `lib/task-panel.ts`. A generated picture is not one of them: the transcript
  draws the picture itself, so its file is not repeated as a deliverable.

**A folded Environment section keeps its place on the header.** The section
names its branch in the body, so folding it used to leave a header that said
only "Environment info". `TaskSection` takes a `foldedMeta` slot drawn only
while the body is closed, and `TaskPanel` hands the Environment section the
project folder's own name (full path in the tooltip, ellipsized past 128px),
so the folded rail still says which project the conversation is in.
`tests/task-panel.test.ts` holds the slot, the gate and the folder.

**A step's rank wears a hue, and a finished step steps out of the palette.**
The number is the only mark a progress row carries, and one grey ring repeated
down the column said nothing about where a step sits. Each rank therefore takes
the next of six `--plan-step-*` inks (wrapping after six): the chip's number,
its 50% ring and a 9% wash of the same hue. They are number ink, not line ink —
each clears 4.5:1 at 12px on the rail — which is why they are their own tokens
beside `--graph-lane-*` rather than that palette, whose light values were tuned
for 2px lanes. The active step is the one chip fully lit (full-strength ring,
18% wash, 600 weight); a done step goes back to the one grey filled disc, the
same way its text dims, because colour belongs to work still open.
**The active step breathes.** It carries the same slow opacity pulse as a
running status lamp (`task-step-breathe`, 1.6 s ease-in-out, 1 → 0.55 → 1), so
the row and its lit chip dim together and the reader can see which step is
moving without a second spinner. It animates only while `data-active` is set
(which the rail sets only while the run streams), and
`prefers-reduced-motion: reduce` stills it at full opacity.
`tests/task-panel.test.ts` holds the rank attribute and the declarations.

**A command is an object, not a row that expires.** The registry still holds
every shell call as one record — source `agent` or `you`, state `running` /
`completed` / `failed` / `stopped` / `interrupted` / `unrecorded`, its start,
duration and exit code — and the Commands page and the command notice read that
projection. The rail borrows those records through `backgroundTasksAt` for the
original background-task glance: this conversation's agent shell commands, a
live one after the two-second grace, a finished one for the thirty-second linger.
A proposed call never entered the registry. A run that settles while its tool is
still marked running reads `No result recorded`, not a failure: the end record
is missing, and saying so is the honest answer. `TASK_INDEX_LIMIT` bounds the
page's index rather than a task's life.

**A background row is the shell glyph, the command, its lamp and its clock.**
The section header carries no running count and no action. A row leads with the
shell's own glyph in the 20px tile (`toolIconOf(toolName, 'command')`), then the
command in the mono face, then the shared traffic lamp (`StatusSignal`,
`aria-hidden`), and the clock. The lamp keeps its four inks (amber running,
green completed, red failed, grey stopped/interrupted) and its slow breathing
while live. The state word (`Running`, `Completed`, `Failed`, `Stopped`,
`Interrupted`, `No result recorded`) and an exit code stay in the row's tooltip
and accessible name, not as a second visible word; a finished row's duration is
in its name, while a live elapsed clock is only in the tooltip so a screen
reader is not renamed every second. Six rows still scroll inside 173px (a burst
of endings).

**Clicking a row opens the Commands page, and the page is the record.** The rail
is a glance; `App` stores a `{ sessionKey, taskKey }` target — switching to that
conversation first when the row came from another one — and opens the panel's
`commands` page (`components/CommandsPanel.tsx`). Its index has two scopes
(`This conversation`, `Loaded conversations`), a status filter, 50 rows per page
and a note when the hydrated transcript was a bounded tail. A detail has the
state line, the source conversation, **Input** (the exact command) and
**Output** through the transcript's own `LogOutput` — line-paged, following the
tail while it runs, with `Show first lines` to leave it and `Jump to latest` to
return. A reopened conversation's preview is completed through `loadToolOutput`
when the detail opens; `Try again` covers a failed read. Copy command, copy
output, run in terminal and reuse in the composer are the actions; there is no
`Show in conversation`, because the transcript is still the full record. The
page is a start card and has the `Ctrl+Alt+K` chord (`open-commands`), unlike the
old `Task` page, which had nothing to show without a clicked row. Opening it
auto-folds the rail, as every panel page does.

**The stop is honest about what it can stop.** There is no per-row stop on an
agent shell call: Pi's `abort_bash` only aborts a command the client started
over RPC, and a shell *tool* call is ended only by stopping the run (see
[Bash](#bash)). The Commands page therefore offers **Stop the run** for an agent
command, with the cost in its tooltip (the whole run ends, the command is not
resumed, queued messages are cleared), and **Stop your commands** for an inline
`!` command, which sends `abort_bash` and says it stops every inline command in
that conversation while the run keeps going. A `!!` command is marked `Session
only`: it is never written into a reopened transcript.

**An exit code survives a reopen, and its start is derived.** `tool_execution_end`
carries `structuredContent.exit_code`, but Pi's persisted `toolResult` message
does not; the task-modes extension's `tool_result` hook therefore records
`details.desktopShell = { exitCode }` beside the result, and hydration reads it
back from `message.details`. Hydration also derives `startedAt` from the result's
timestamp and recorded `durationMs`. A session written before this hook shows
`Completed`/`Failed` without an exit code rather than inventing `0`; an inline
command has no persisted timing, so its duration is live-only. A crash is
`Interrupted` only while live: no result record was written, so a reopened call
is `Not run`.

**A long command ends with its own notice.** `src/main/background-notice.ts`
owns the rule: a `bash`/`powershell` call that ran at least ten seconds, during a
live run, in an unfocused window with desktop notifications on, gets a system
notice. It says `Command finished`/`Command failed` and names the command — never
"Run finished", because the run is still going. The command's name is captured
at `tool_execution_start` (the end event carries no args) and rekeyed with the
session. Clicking the toast opens the conversation, as every app notice does;
the phone and the tray stay run-level.

`tests/task-registry.test.ts` holds the states, the stable key, the grace, the
inline keys and the cross-conversation scope;
`tests/task-panel.test.ts` holds the rail's background-task glance (grace, linger,
hidden when empty, agent commands only) and its lamp;
`tests/commands-page.test.ts` holds the page, its chord and its honest controls;
`tests/background-notice.test.ts` holds the threshold and the wording.
`tests/ui-regressions.mjs` measures the painted result (the amber-to-green lamp,
the live clock, the row's tile → command → signal → clock columns, and the
Commands page's Input and Output).

**The deliverables are a list of files, not a directory tree.** No folder rows,
no indent, no path on the row: one 20px tile plus one name, so every name starts
on the same column and every row is the same height, in the order the run touched
them. The full path is the tooltip and the click target. The only row that shows
a folder is one whose name another produced file shares — that is the single case
where the name is not enough. `listDeliverables` owns the rule, not the
component.

A tree was tried and is gone: it made every folder a row, hung a file one indent
per level, and turned an absolute path (a chat written outside the project) into a
chain of `C:` → `Users` → `Facron` rows.

The seventh case of `tests/ui-regressions.mjs` measures it: no folder rows, one
column and one row height for every file, the folder shown only on the pair that
shares a name, and the path still on the row's `title`.
`output/audit/rail-check.mjs` prints those numbers for a shape you can look at and
captures the rail.

**The rail's toggle is a preference, not a loan for the panel episode.** A
docked tool panel that narrows the main stage below 760px folds the rail on its
own (`narrowMainStage`), and `narrowTaskOverride` is the reader's word about
that episode (`null`: no word). A press in that state used to write only the
override, so closing the panel widened the stage, dropped the override, and the
rail fell back to the old preference — the control undid itself one click later.
`toggleTaskRail` in [`lib/task-rail.ts`](src/renderer/src/lib/task-rail.ts)
moves the base preference and the override together, so the rail stays where the
reader put it when the panel closes; the override still resets when the stage
widens, so the next narrow episode starts from the same auto-fold every other
reader gets. `tests/task-rail.test.ts` pins the rule, and
`output/audit/check-task-rail-press.mjs` drives the whole sequence in the real
app.

The rail keeps no task state of its own: the background list follows its newest
live row only while the reader has not scrolled back up. A section title is
plain text with the caret on the right, and the body folds on a grid row (180ms)
instead of snapping shut. The comparison with the reference app is in
[The task rail, aligned with MCode](docs/mcode-task-rail-alignment.md).

## Files in the composer

`@` in the composer opens the list of files of the project; the list narrows as
the name is typed and a picked file leaves its path in the message. A non-image
file added through the add menu, drag/drop or paste is an **attachment chip**
(`lib/composer-files.ts`): the textarea shows its file icon and basename, and
the `@"<absolute path>"` token is added only when the message is sent. Drafts
written by older builds that already contain a standalone `@"C:/..."` line are
lifted into the same chips on load. A typed `@relative/path` mention stays text,
because it is part of the message rather than an attachment.

The Files page's full-text search is backed by `fs:searchText`: the same walk
and skip policy as `fs:search`, literal case-insensitive matching, binary and
files over 512 KB skipped, at most 3 hits per file and 200 in total. It opens
from the empty preview pane, not from a tab beside the tree. Preview offsets
(`matchStart`/`matchLength`) are relative to the one-line preview, not the file
line; the viewer scrolls to `line`.

The sidebar's conversation search remembers the last eight queries that produced a
hit (`pi-desktop.session-search.history`) and shows them while the field is empty
and focused; picking one just fills the field, which runs the normal debounced
search. Queries with no hits are not remembered.

### The project file tree

The Files page's tree carries **two indexes**, arranged the way the reference
editor arranges them: the filter field sits at the top, then an `All changes`
heading, then two foldable rows — `Changed files` (with a dot while the working
tree is dirty) and `All files`. Pressing a row selects and opens it; pressing
the open one folds it away. The expanded body sits under both rows, so the two
indexes always stay adjacent at the top. `Changed files` lists only the files
git reports, grouped into a folder tree built from the status alone
(`changedFileTree` in `lib/file-status.ts` — no directory walk, so it stays
instant however large the project is). `All files` is the real project tree
from `fs:list`, unchanged in shape from before: folders, sizes, the same
navigation. A clean repository opens on `All files`; once the reader picks an
index, a later git refresh does not move it.

Both indexes use the same row vocabulary: a **frameless language mark** instead
of an extension spelled out and instead of a rounded tile — the shape is the
logo, painted straight on the tree chrome. JavaScript and TypeScript keep their
brand square; Java is a coffee cup, Python the two-tone snake, Swift the bird,
Ruby a faceted gem, Vue the green chevron, Svelte its orange S, Kotlin a
purple/orange K; JSON draws braces, CSS a hash, HTML angle brackets, XML a tag,
SQL a cylinder, Markdown `M↓`, shell a terminal prompt, an image a photo frame
and plain text a folded page. `FileIcon` keeps one exhaustive
`Record<FileTone, ReactNode>` glyph table; `tokens.css` gives every tone a
brighter dark-theme ink and a deeper light-theme ink (the frameless marks clear
3:1 on their own chrome, and the JS/TS squares clear 4.5:1 between their fill
and glyph ink; the yellow JavaScript square has its own dark rim so it still
reads on white). Rust wears the official gear-and-R logo (`lib/rust-mark.ts`,
Simple Icons, CC0): its R and bolt holes are cut out so the row surface shows
through the rust fill. `tests/ux-visual-wave2.test.ts` holds the table, both
palettes and the ink bindings. Rows stay 27px with the change mark on the right. Only the changed
index tints names — modified blue, added green, deleted struck through —
because `All files` is for browsing, not reviewing. Folders in either index
wear a small dot for the strongest change below them; files wear the language
mark.

The tree's show/hide control is a **folder button in the panel header**, not a
control inside the tree: it sits in the panel strip's right corner next to
maximize, stays there whether the tree is open or folded, and is tinted while
the tree is showing. `App` owns `fileTreeOpen` and passes it down; `ToolPanel`'s
`actions` slot is where page-specific header controls go.

**The filter is one keyboard column with its results.** Enter opens the top flat
result, ArrowDown moves into the results, Up/Down walk them, and ArrowUp at the
first returns to the field. Only the flat search results carry
`data-tree-result`; the nested tree keeps its own buttons.

The tree proper carries `data-tree-row`, `data-depth` and `data-path`: Down/Up
and Home/End walk the visible rows, Right opens a closed folder or enters an
open one, Left closes it or climbs to the parent, and Up at the first row
returns to the filter. `lib/tree-nav.ts` is the same decision the session tree
uses; this tree only adds the mapping from a row to its path, folder state and
toggle.

**The preview's full-text search is the same keyboard column.** Enter opens the
top hit, ArrowDown enters the hit list, Up/Down walk the hits and Up at the
first returns to the field. Hits carry `data-text-search-hit`; a hit click also
closes the search, so the file it names is what the preview shows next.

The marks come from `lib/file-status.ts`, a projection of the same `git` the
task rail reads. `changeKind` folds git's two-letter porcelain codes onto one
mark per file (`modified`, `added`, `deleted`, `renamed`, `conflicted`);
`fileChangeIndex` keys them by the absolute path `fs:list` returns and walks
each file's ancestors so a folded folder still shows its strongest change. A
workspace that is a subdirectory of a larger repository only marks its own
files. `tests/file-status.test.ts` covers the codes, the aggregation, the
virtual tree and the subdirectory case; `tests/ui-regressions.mjs` checks the
two indexes, the badge and the single name column per depth.

The old `Files | Text` segmented control is **gone**. Full-text search is a
wide-pane mode now: the empty preview offers *Search inside the project files*,
and the results open over the preview (`TextSearch`), not in the 236px tree
aside. The tree's own field only filters file names.

`FileViewer` has its own in-file find (Ctrl+F only while the viewer is focused,
so the conversation search keeps its key everywhere else), a line-jump box, a
wrap toggle persisted in localStorage, and a copy-file action. The find
highlights use the CSS Custom Highlight API rather than rewriting the Shiki
output, so async highlighting keeps working.

**The bar ends with a door out of the app.** Its actions read left to right the
way the file is read: the code tools (find, line jump, wrap, and the
selected-lines chip) come first, then the document's own view toggle — an eye
that is filled while a Markdown file is rendered, in the neutral active wash
rather than the accent, because it is a view state and not intent — then
refresh, copy, and at the far right one split pill. The main segment is the
door out of the app: `fs:openWithDefaultApp` judges the path by the viewer's
read gate (the workspace and external doors, the credential refusals) and
hands it to the app's configured default opener — an editor by default, or
the OS association for the documents and pictures `openFile` allows, because
an association executes what it is given. A source file under that system
fallback is refused with a line saying an editor can open it, because Windows
runs a `.bat` or a `.ps1` rather than opening it. The chevron opens the file's
other doors: open with the default app, reveal in the file manager, copy the
path (with a toast, because the menu closes under the confirmation), and ask
Pi about the file — which is where the actions that used to crowd the bar now
live. Escape closes that menu before the find bar or a line selection: the
viewer's own Escape handling stops propagation, which would starve the
popover, so it yields while the menu is open. Refresh re-reads the file
without unmounting the code: the bar's icon spins while its newest read is in
flight, and only a failed read takes the screen, with the same reason and path
the first read reports. The bar prints the file's size after its name (the
line count is no longer the bar's reading), and the path is the part that
gives way when the panel narrows. `tests/file-viewer-toolbar.test.ts` holds the
order, the split, the refresh and the translations; `tests/fs-read.test.ts`
holds the open door's gate and its allow-list.

## Bash

`abort_bash` only aborts a command that the client started with the RPC `bash`
command. The bash **tool** the agent calls runs on its own path, so `abort_bash`
does not touch it — the only way to stop it is `abort`, which ends the whole run.
Do not build a "stop this command" button on top of `abort_bash` and expect it
to work for the agent's own commands.

The terminal is a **real shell on a PTY**, not the client's `bash` user any
more. `src/main/terminal.ts` owns the process through `node-pty`; `TerminalPanel`
draws it with xterm.js and forwards keystrokes/resizes over
`terminal:create`/`write`/`resize`/`kill`. Its output never touches Pi's message
stream or the model's context. The native binaries live in
`node_modules/node-pty` and must stay in `asarUnpack` (and `npmRebuild` is off,
because the prebuilds target Electron 44 and rebuilding needs the VS Spectre
libraries).

New terminal tabs use the `terminalShell` setting: PowerShell (default), CMD,
Git Bash or WSL. Each tab keeps its shell for its lifetime, including an
explicit restart. Adding a shell means adding it in `resolveShellSpec`
(`src/main/shell.ts`) and in the Settings select.

**The PowerShell choice names the engine it will actually start.** `powershell`
is PowerShell itself, not one of its two editions: the tab starts PowerShell 7
(`pwsh.exe`) whenever one is installed — the MSI's
`%ProgramFiles%\PowerShell\7`, the Store build's execution alias, a per-user
MSI, and last a PATH shim, each of them checked as a real file rather than
handed to `spawn` as a bare name — and falls through to the `powershell.exe`
every Windows has, so a machine without 7 opens a working tab instead of
failing one. The label carries the engine that started (`PowerShell 7` /
`PowerShell 5.1`) because the dialect a command ran in is the one thing the
header must not leave the reader to guess, and `powershell51` is the setting
value that pins Windows PowerShell for a script that only runs there. Pi's own
`powershell` tool resolves its engine separately, inside the bundled CLI.

**The terminal tabs are a real tablist.** `role="tab"`, `aria-selected` and the
roving tab index sit on `.terminal__tab-main`, not on the wrapper div; only the
active tab is a Tab stop, and Left/Right/Home/End move through the tabs and
activate the one they land on. The close button stays a separate stop.

**The strip keeps the tab it just opened in view.** It scrolls sideways and
hides its scrollbar, so an active tab past the right edge used to be invisible
while the pane below switched to it — the reader saw the same strip and a
different shell. An effect scrolls the selected tab into view when the active
key or the tab count changes, exactly as the tool panel's page strip does, and
the `+` is pinned to the strip's right edge (`position: sticky`) so the one
control that opens a tab cannot scroll away from the strip it is the door to.
The strip carries `scroll-padding-right` for the pinned button's width, or
`scrollIntoView` would park the active tab underneath it.
`tests/ui-regressions.mjs` opens tabs past the edge and measures both rects;
`output/audit/check-terminal-tabs.mjs` prints them for a visible strip.

A card in the transcript (the bash tool card, or a bash execution card) can hand
its command to the terminal by dispatching `pi:terminal-run` with `{ command }`.
`App` captures the workspace in a `{ command, cwd, seq }` request. Terminal
tabs keep the directory they started in. A hand-off to a different project
opens a new tab in the requested directory and leaves the old PTY running.
Hand-offs are sent in order. An exited terminal keeps its output and a new
tab handles the next request. A rejected PTY write surfaces an error.

On Windows, closing a terminal ends its process tree before releasing the PTY.
Closing the console alone can leave a background descendant running. Shutdown
waits for the same in-flight cleanup, and a failed close keeps the PTY handle
for a later disposal pass.
Reloading the main renderer ends its old PTYs and drains native cleanup before
the new document can open a shell. Same-document navigation keeps its PTYs.

Pi strips ANSI escape sequences from the bash tool output before it reaches the
client, but the PTY streams raw escape sequences — that is exactly what xterm
needs, so `lib/ansi.ts` is no longer on this path.

**The terminal reads the app's palette, not xterm's stock colours.**
`lib/terminal-theme.ts` resolves the canvas, ink, cursor and selection from the
same tokens every other surface uses (including a preset's custom background and
foreground and the contrast tone), and its 16 ANSI colours are checked against
WCAG AA on both canvases — a terminal that kept its own dark palette was a black
rectangle in a light theme. The theme, `minimumContrastRatio` (4.5, or 7 in the
contrast tone) and the font size (the `fontScale` setting, or the Appearance
page's terminal override, 12px base) follow a
settings change without restarting the shell; a font-size change also fits the
grid and tells the PTY its new size. URLs in the buffer are links on
Ctrl/Cmd-click (`findTerminalUrlMatches`, with cell-column mapping so a wide CJK
glyph before a URL does not shift the underline), and paste is disabled once the
shell has exited instead of queueing text for a dead process. Tab labels shorten
long names and disambiguate two tabs with the same name by their directory
(`formatTerminalTabDisplays`), with the full text in the title.
`tests/ux-term-browser-wave4.test.ts` holds the palette contrast, the resolver
and the wiring.

## Git

The branch chip, the review panel and the commit dialog read git from the folder
Pi runs in (`src/main/git.ts`, through `workspaceRoot` in `src/main/ipc.ts`).
A folder that is not a repository is a normal answer, not an error: every
handler returns `{ isRepo: false }` rather than failing.

Committing has two modes. When the index already has staged files, the commit
dialog commits only those and says so; ticking "Include unstaged changes" (the
default when nothing is staged) stages the work tree with `git add -A` first.
Do not silently commit unstaged work — the user chose what to stage.

**The recent-commits list is one keyboard column.** Every history row carries
three controls (use this message, open the commit, copy the hash), so reviewing
the last few messages used to mean three Tab stops per row. `data-commit-row`
marks each row's primary button, and Up/Down/Home/End move between them with
`lib/row-nav.ts`'s bounded rule. An arrow only moves the focus — applying a
message still takes Enter on the row, because passing over a commit is a look,
not a pick. `tests/row-nav.test.ts` pins the wiring (including that the handler
never calls `click()`), and `output/audit/check-commit-history-nav.mjs` walks a
three-commit repository and prints the focused index after each key.

**The change graph is a table with lanes, not a list of hashes.** The rail's
「变更图谱」row opens `CommitHistoryDialog`, which draws every ref's history —
`git:changeGraph` reads `git log --branches --remotes --tags HEAD` plus
`for-each-ref` for the labels — newest first, in five columns: graph, subject,
time, author, short hash. The read does **not** ask git for `--topo-order`: git
sorts every commit reachable from the refs before it prints the first line, so
the graph's first paint grew with the repository's whole history (836 ms for
200 000 commits, against 7 ms for the same window in the default order). The
window is read in the default order — which stops at the limit — and
`orderParentsAfterChildren` in [`src/main/git.ts`](src/main/git.ts) lists no
parent before its child, the one property the lanes need; a parent another ref
still points at, with a newer clock than its child, is the shape that would
otherwise break it. The log and the labels start together, because a `git`
process costs more to start than this work takes. `scripts/perf/change-graph.mjs`
holds both: the order flags the read passes (none), the git commands in
flight at once (all of them), and the ratio against the topological read it
refuses. The lanes come from `layoutCommitGraph` in
[`lib/commit-graph.ts`](src/renderer/src/lib/commit-graph.ts): every lane holds
the hash it is waiting for, a commit some lane waits for lands in that lane, a
commit nobody waits for is a tip and opens the next free column with the next
colour, the first parent keeps the commit's lane, and any other parent either
joins the lane already waiting for it or opens one. A colour belongs to a lane
for its lifetime, not to a column, so a closed column reused later is a new
branch and a new colour. The refs are chips before the subject, classified by
kind — local branch, `HEAD`, remote-tracking, tag — because `%D` abbreviates
names and cannot tell a local branch called `origin/feature` from the remote:
`readCommitRefs` asks the namespaces directly and peels annotated tags to their
commit. Selecting a row leaves the table where it is and answers on the strip
below — author, hash, `formatCommitMoment`, first parent — and the strip's two
controls open the commit's files (`CommitDetailDialog`) and put a
`commit <short> — <subject>` reference in the composer (`insertIntoComposer`).
The commit form's own recent list keeps reading `git:log`, HEAD only: the form
is about the branch being committed, the graph is about the repository.
`tests/commit-graph.test.ts` pins the lane rules, `tests/git-log.test.ts` the
refs and parents, and `output/audit/check-change-graph.mjs` prints the painted
table (columns, chips, lanes and the detail strip) from a fixture repository.

**The commit detail's file list is the same column.** Every row expands that
file's diff, so a review of ten files used to mean ten Tab presses.
`data-commit-detail-row` marks each expander and Up/Down/Home/End move between
them with the same rule; an arrow only moves the focus, because expanding a row
reads the two sides of that file from git.
`output/audit/check-commit-detail-nav.mjs` opens a three-file commit and prints
the focused index with `expanded: 0`. Copying the patch can ask git for the
text first, so that button reads *Copying…* until the clipboard has it.

**A commit's file sides come from the warm child without a confirming
process.** `commitSides` reads `parentHash` from the kept commit detail (full or
metadata-only — the dialog already read one; `undefined` on a root commit) and
only falls back to `firstParentOf` when no detail is kept, so it no longer reads
the commit object twice or spawns `git rev-parse` for a parent it already holds
(spawned road: 2 side processes per file instead of 3). Its `showSide` passes
`trustMissing` to `readRevision`: `showSide` turns both a missing side and an
unreadable one into `''` anyway, so a child `missing` answer needs no confirming
`git show` — an added or deleted file's absent side costs no process and no
child restart. **`readFileDiff` never passes `trustMissing`**: `cat-file
--batch` answers `<spec> missing` both for a path absent from the tree and for a
tree entry whose blob object is missing from `.git/objects`, and Review must
show `bad object` as an error rather than draw it as an all-added file.

**`<spec> missing` and `<spec> ambiguous` match by suffix, never by splitting on
spaces.** A filename can contain spaces, and the batch protocol echoes `<spec>`
verbatim (`HEAD:added file.txt missing`). `src/main/git-objects.ts` matches
`header.text.endsWith(' missing')` / `endsWith(' ambiguous')` — splitting on
`' '` and requiring two fields treated a space-named missing path as a broken
protocol, killed a healthy helper, returned `unavailable`, and paid a `git show`
spawn plus a helper restart on the next read (520 ms for a deleted file with a
space). A `missing` reply sets `missing: true` on `GitObjectRead`; `ambiguous`
returns `unavailable: 'ambiguous object name'` so the spawned fallback shows
git's own ambiguity error rather than an empty "missing" side. After a metadata
detail read, warm views of modified, added, deleted, space-named and renamed
files all start **0** `git` processes and restart **0** helpers (measured:
added/deleted views dropped from 205–520 ms with 1–2 spawns and a helper restart
to 2.7–4.2 ms with none). `scripts/perf/commit-file-sides.mjs` (in `npm run
perf`) holds those process and child counts and byte equality with `git show`'s
sides; `tests/git-objects.test.ts` and `tests/git-history-cache.test.ts` hold the
framing, `ambiguous` fallback counting, corrupt-blob guard and root-commit
shapes.

The Review tab reads the same status through `git:fileDiff`: old side from
`git show HEAD:path` (or `HEAD:oldPath` for a rename — `parsePorcelain` keeps the
old path), new side from disk, then the renderer rebuilds a line diff with
`buildDiff`. Reverting restores a tracked file with `git checkout HEAD --` after
a confirmation; an untracked file is deliberately not deleted. Staging is per
file (`stageFile`/`unstageFile`) or all at once, and the staged flag of each file
comes from `git status --porcelain` in `GitStatus.files`. `git:patch` returns a
unified HEAD→worktree patch (all files or one) with untracked files synthesized as
`new file` patches; it is meant to be pasted into `git apply`.

**The changed-file lists are one keyboard column.** The Review page and the tool
panel's File changes page draw their files as `.change-file` buttons carrying
`data-change-file`; Tab reaches every one, and Up/Down/Home/End walk them and
show each file's diff, exactly as a click does. `rowIndexAfterKey` in
[`lib/row-nav.ts`](src/renderer/src/lib/row-nav.ts) owns the bounded move — no
wrap, because an arrow at the end must not jump the preview back to the top —
and the scheduled-task list uses the same rule instead of its own copy of it.
`tests/row-nav.test.ts` pins the rule and the wiring;
`output/audit/check-change-files-nav.mjs` drives a two-file repository through
ArrowDown, End and Home and reads the preview each time.

**The working tree is read while a run is going, not only when it settles.** The
agent edits files in the middle of a run, so waiting for `agent_settled` left the
Review list showing the previous batch for the rest of it. `tool_execution_end`
for `edit`/`write`/`bash` now calls `scheduleGitRefresh`, which collapses a burst
of edits into one trailing `refreshGit`. `ReviewView` then has to notice, and
that is a cache question, not a polling one: a cached diff is tagged with the
file's status signature (`path\0oldPath\0index\0worktree\0added\0removed`) *and*
the whole `git` reading it was made under, and an entry whose tag moved is
dropped and re-read. The signature catches an edit that moved the line counts;
the reading catches one that rewrote a line it had already changed, leaving the
counts identical. Only the selected file is re-read, so a run touching twenty
files costs at most one `fileDiff` per git push, and a read that resolves after
a newer one started never paints over it. Do not add a poller, and do not clear
the cache from the component's own refresh path — the store's push invalidates,
the effect re-reads.

`git:commitDetail` reads a commit (metadata, `--numstat -z -M` file list and the
`git show` patch); `git:commitFileDiff` reads the two sides at `hash^` and `hash`,
and `parentHash` (the first parent) lets the dialog walk back through history.
Rename detection for that pair must be done on the whole commit — a pathspec makes
git report the rename as an addition, so `readCommitFileDiff` looks the old path up
in the commit's full `--name-status`. The history row in the commit dialog opens the
read-only detail dialog; DiffView's per-block hunk copy is renderer-only and only
appears when a `patchPath` is passed (the Review tab does; the Changes tab does not).
The same blocks accept `revertPath` and reverse the hunk through `git:applyPatch`
(reverse mode); `applyPatch` writes the patch body verbatim (trailing spaces and an
empty last context line matter) and applies to the worktree only — the index is not
touched, so a staged hunk stays staged while the file on disk changes.

`git:branches` reads local branches (`for-each-ref`, tab-separated — it does not
understand `%x1f`) and `git worktree list --porcelain`. `switchBranch`/`createBranch`
validate the name and use `git switch`; `addWorktree` always creates a new branch by
default because a branch already checked out here cannot be checked out twice, and an
empty path means a sibling folder. The branch chip in the session bar is
`BranchMenu`; a worktree row switches the app to that folder (the store registers
it as a workspace).

The branch menu keeps a **visible worktree switch row** of its own, under
"Create and checkout branch". The row is the control and wears the app's
`.switch` shape at its right edge as a presentation copy (the row keeps the
menu semantics, so the arrow keys and Enter still reach it). It is drawn at the
menu's density, not a settings row's — a 32×20 track with a 14px thumb sits in
the actions row's own padding, so the line keeps the height of the action
beside it — and its on track is neutral ink (`--text-tertiary`), never the
accent: a menu row is not the app's primary action. The icon that
submits a new branch reads
*Creating…* while that checkout is in flight, then returns to the idle name. Switching to another branch, or opening another worktree, says *Switching…* on the menu and marks that row busy; the generic *Working…* line is gone. Removing a worktree keeps its confirmation up and reads *Removing…* until the folder is gone. Turning the switch on only arms the next session. The
worktree is created when an empty conversation sends its first prompt — a new
branch named from the current one (`main` → `main-wt`, then `main-wt-2`), an
empty path so the folder is a sibling, then a switch into that checkout.
Git checks the project captured when that send began. If navigation supersedes
the checkout switch, the original submission stays in its composer. A
successful switch passes its own conversation key to the sender.
A conversation that already has a prompt does not gain a worktree on a later
send. There is no branch or path form. Do **not** fold this row into the
branch-creation form: it was hidden there twice (v0.3.0 and the "refine the
branch menu" commit). The menu does **not** list the repository's other
checkouts: a branch that is checked out elsewhere is still reachable through
the branch list, which opens that worktree when it is chosen, and the folder
opens like any other project. `tests/branch-menu-worktree.test.ts` guards the
switch row and refuses the list.

**A worktree's changed-file count is not read.** The menu lists no worktrees, so
a `git status` per folder had no row to put its answer in — `readBranches` used
to run one on every open for `worktrees[].dirty`, a field no surface drew. The
menu's changed-file badge is `git.files`, the status the app already holds, and
`GitWorktree` carries no count (a worktree is a `path`, a `branch`, `current` and
`bare`). `readBranches` is therefore one process on a repository's first open
(`for-each-ref`) and none on a re-open; `scripts/perf/branch-menu.mjs` holds it.

**A branch's pull request follows the branch, read through `gh`.** A new chat's
composer branch row carries it as a chip after `BranchMenu`; the task rail's
Environment info list deliberately does not carry it (a retired row whose
`useVisiblePullRequest()` the panel no longer calls). `PullRequestWatcher` is mounted by the composer
outside the new-chat-only branch row, and asks `git:pullRequest` when it
mounts, when the project or branch changes, when a run settles, when a
background conversation of the same project settles after touching the tree,
and whenever the window regains focus (focus must not be answered by a reading
younger than the freshness window — a merge made elsewhere is exactly what it
is there to notice). `gh pr view --json number,title,state,isDraft,url,…` runs
in the verified workspace (`gitWorkspaceRoot`), because git itself keeps
neither a merged nor a closed branch's pull request. The reading is `found` /
`none` / `unavailable`; a missing CLI, a signed-out CLI, a non-GitHub remote
and a branch without a pull request are quiet readings, never a toast, and no
surface paints anything but `found`. The glyph carries the state's ink — green
open, violet merged, red closed, quiet draft — and the word beside the number
says the same; a click opens the pull request's page. The child's environment
drops every spelling of `GH_REPO` (Windows keys are case-insensitive), a
reading whose `headRefName` is not the branch that was asked for is not that
branch's reading, and a missing project folder is not reported as a missing
CLI. A reading is keyed by workspace + branch (the main-process probe takes the
branch only to keep one branch's in-flight answer from being handed to another)
and is never painted beside a different branch's name while the next probe is
in flight. `tests/pull-request.test.ts` holds the parser, the injected probe,
the failure readings, the environment scrub, the branch guard and the store's
refresh; `tests/ui-regressions.mjs` paints open, merged, closed and draft
readings in the real renderer and requires the quiet readings to paint no row.

**A settled turn asks about a pull request only when its tools changed one.** The
settle's touched-tree hook used to force three probes — the project's branch, the
conversation's folder and every page the conversation opened — for any turn whose
tools wrote to the tree. An edit on disk does not change a pull request: `gh pr …`
and a `git push` do (a push moves the commits the card counts). `pullRequestNewsFromTool`
in `lib/created-pull-requests.ts` reads that off the finished tool — the command
word pair, the tool's own success and exit code, never prose or a comment — the
store keeps it per conversation (`pullRequestNews`) and the settle forces the
reads only for those runs. A merge-only turn is news too, and used to ask nothing
because it touched no file; a failed command is not news; a pull request changed
somewhere else is still caught by the window-focus read and the chip's freshness
window. `tests/pull-request-news.test.ts` drives the real store and counts the
probes (0 for an edit turn, 3 for a push or a merge).

**At launch the app asks GitHub once.** Two callers force a probe before anything
has answered — the watcher's mount effect and the window's own `focus` handler —
and the store turned the second into a *follow-up* probe, which is the rule for a
caller that already holds a reading the probe in flight may predate (a settle, a
focus after a merge made elsewhere). With no reading yet, the first answer *is*
the answer, so a forced caller joins the probe in flight; a launch that used to
start two `gh pr view` processes (1.8 s each on a machine signed out of the CLI)
starts one. **That join only covers callers that overlap the probe**, though: when
the first answer comes back before the second caller runs — the launch's own
`focus` arrives after the chip mounted and asked, and a negative answer takes
milliseconds — a forced read is a second `gh` process anyway (4 and 72 ms in the
launch trace). The chip's focus handler therefore asks **within**
`PULL_REQUEST_FRESH_MS` (30 s) like its other reads: a focus that follows a read
reuses it, and a focus later than that still asks, which is what a pull request
changed elsewhere needs. `tests/pull-request.test.ts` holds both sides and
`tests/pull-request-news.test.ts` holds the focus door.

**A conversation row carries its own folder's pull request, and its hover card
is the detail.** The row above reads the project on screen; a sidebar row names
its *conversation's* folder, which may be another project. `git:sessionPullRequests`
takes the folders of the mounted rows and answers one reading per folder —
`git branch --show-current` in that folder decides which branch is asked about,
then the same `gh pr view` probe — and the main process refuses any folder that
is not registered (`sessionFolderRoot`), dedupes the list and caps it at
`MAX_SESSION_PR_CWDS`. Each mounted row asks on its own (`SessionRowItem`), so
only the rows on screen are probed and a folder with twelve conversations is one
probe; a re-ask inside `SESSION_PULL_REQUESTS_FRESH_MS` is skipped in the store.
A row that mounts while a batch is in flight is not merely noted for that batch:
a folder the batch did not cover gets one shared follow-up probe, or the row
would keep no mark until something forced a fresh read.
**The mark belongs to the conversation that opened the pull request, not to the
branch.** A pull request is the branch's, and every conversation in the folder
shares that branch, so the folder's reading alone would mark every row in the
project. `lib/created-pull-requests.ts` keeps the attribution: when a
conversation's `bash`/`powershell` tool result is a successful `gh pr create`
(the command word pair in its args, the new pull request's page in the output),
the store records its number and that page under the conversation's key
(`createdPullRequests`, localStorage, 500 entries). **A created pull request is
read from its own page**, because a run can open one in a repository other than
the conversation's folder (it `cd`s into a sibling checkout, or names it with
`--repo`): `refreshCreatedPullRequests` asks `git:pullRequestsByUrl`, which runs
one `gh pr view <page>` from the projectless folder, and the row shows a found
pull request only when its number is the entry's. The folder's branch reading
is the fallback for a record written before pages were kept, and opening such a
session once backfills the page from the transcript's create output. A draft
gaining its file carries the attribution across the rekey, and deleting a
conversation drops it. The row carries **the state alone** — one glyph (`.session-item__pr`) drawn by
the state, `GitPullRequest` / `GitMerge` / `GitPullRequestClosed` /
`GitPullRequestDraft`, in the same open/merged/closed/draft ink the chip and the
rail use. No number sits on the row: the title is the row's subject, and the
number crowds it. Resting on a row with a reading opens `SidebarPullRequestCard` as a compact
`SidebarTip` (`variant="pull-request"`, `rows={[]}` — no conversation metadata
above it): the pull request's title, then one meta line — `state · owner/repo #N`
with the lines it changes (`+N −M`) at the right. The state is the **same glyph
the row wears** beside its word (`PullRequestStateGlyph` in `PullRequestChip.tsx`
is that one drawing, shared by the row and the card); `owner/repo` comes from
the pull request's own page URL (`pullRequestRepoOf`), never guessed at; a press
on the meta line opens that page. The card is a glance, not a report — the
description and the diffs are not in it, and there is no second read for them
(no `git:pullRequestDetail`, no `pullRequestDetails` cache). The lines changed
ride the sidebar's own query: `git:sessionPullRequests` asks with
`GH_PR_COUNT_ARGS` (the chip's fields plus `additions,deletions`), so
`GitPullRequest` carries the two optional counts and a lean reading reports none
rather than zero. The card takes the pointer (its link is pressed), so
`useHoverTip` exposes `cardRef`, the pointer watcher treats the card (and the
10px strip between it and the row) as part of the row, and a press or scroll
inside the card does not dismiss it. `tests/pull-request.test.ts` holds the
counts query and parser, the per-folder probe, the page read, the backfill, the
repository reading and the wiring.

**A created pull request's pages are read before the card opens, and the card
title carries the last change.** The sidebar used to ask only for the newest
page until a row was hovered, so the first hover card of a multi-PR
conversation showed one full row above a stack of bare repository links while
the remaining `gh pr view` calls ran behind one completion. All pages are now
requested when the row mounts (newest first, in batches that publish as each
answers). A hover revalidates stale pages and retries a transient failure, and
never re-probes fresh ones. A page-specific failure holds that page alone —
sign-in still holds its host and
`gh-missing` still holds the machine — so one unreadable PR cannot blank its
neighbours. The hover card's title prints the conversation's `updatedAt` at its
right as a relative reading (`formatRelativeTime`: just now, minutes, hours,
days, then the date), ticking while the card stays open.

## MCP

`src/main/mcp.ts` reads `~/.pi/agent/mcp.json` and `<workspace>/.pi/mcp.json` and
merges them by server name the way Pi does: a project entry replaces the user entry
with the same name, and an entry without `command`/`url`/`type` overrides only
`enabled`/`exposure`/`toolExposure` while keeping the user server's command and env.
When project trust is off the project file is not loaded at all, and the dialog says
so. `env` and `headers` values are credentials: only the key names leave main, never
the values.

**Configuration is read; status is asked for.** `mcp:read` still opens no
connection. The MCP page's `Check status` runs one-shot `pi mcp list --json`
(`checkMcpStatus`), because Pi owns every connection and its trust decision —
this app never speaks MCP itself. Pi exits 1 when an enabled server is not
connected, so the JSON on stdout is the verdict, not the exit code; each
server's `state` (`connected`, `connecting`, `needs-auth`, `failed`,
`disconnected`, `closed`, `disabled`), source, tool count and error become
`McpServerStatus`. The row draws a **traffic light** with the state word beside
it: the shared `StatusSignal` lamp is green when connected, steady amber for
sign-in or a dropped connection, breathing amber while connecting, red when
failed, and grey when disabled/unknown — the word is the reading and the lamp is
the colour, never the other way round (`mcpSignalOf` in `lib/mcp-status.ts`).
The error text is bounded and runs through the same credential masker as a
command, because a stdio server's stderr tail can echo a secret.

**The check follows this app's trust decision, and a reading belongs to the
row it describes.** `pi mcp list` has no `--approve`; it reads project config
only when Pi's own `trust.json` trusts the folder, which this app never writes.
`mcp:checkStatus` therefore runs from the **projectless folder** when
`effectiveTrust` is off, so a check can never start a command from a
`.pi/mcp.json` the reader refused, and from the project folder when it is on
(where Pi may still ignore the file; its `note` says so). The report is matched
by `mcpStatusForServer`, not by name alone: a user row takes a `global` entry
with no `override`, a project row takes a `project` entry, and an override-only
entry must be `global` **with** Pi's `override` mark. A stale `enabled` value
(a switch moved while the check ran) also drops the reading, so a just-enabled
server can never paint "Disabled". A row the answered check does not name reads
`Unknown` instead of borrowing another server's word.

The timeout follows the slowest enabled server's `timeout` (two requests plus
the process, floored at 180 s and capped at 10 minutes); the floor covers Pi's
60 s handshake and 60 s `tools/list` plus the process itself. The check auto-runs once per
project per app run when the MCP section is first shown. Its report — or the
error that stood in for one — is cached per project for the rest of the run and
published to subscribers (`lib/mcp-status.ts`), so a check that finishes after
the settings page unmounted is not lost, and an error never replaces the last
good reading. The button re-checks by hand, and an enabled/disabled toggle drops
that one server's stale entry.

## Remote access

The opt-in phone companion is a separate web app in `src/remote/`, built to
`out/remote/` and served by `src/main/remote-access.ts` only while remote access
is enabled. It has three doors, and the settings page names the one in use:
the same private Wi-Fi over HTTP, a Tailscale tailnet (100.64/10, authenticated
by WireGuard), or a public HTTPS origin (a tunnel the reader runs, or the
app-managed Cloudflare quick tunnel). The Settings page must say that Wi-Fi
traffic is not encrypted and that a public origin is terminated by the tunnel
provider, so neither is end-to-end encryption. Turning the server on or off
reads *Updating…* on that row until the bind finishes — the switch itself stays
on the old side for that wait. Creating a pairing code reads *Creating…* until
the code exists, and removing a phone keeps that confirmation up as *Removing…*
until the write finishes.
Once a phone answer is on its way, the run line stops saying the agent is
waiting and reads 正在发送回答…. The pressed choice keeps its words and adds
发送中…. A typed answer does the same for the one button that was pressed:
Send reads 发送中…, or Cancel does, and the other keeps its own word.

- Pairing uses one short-lived, one-use code in the QR fragment. A phone receives
  one bearer token; only its SHA-256 digest is stored in `remote-access.json`.
  Revoking a phone removes the digest and closes its event streams.
- **The Host allowlist is exact and is the DNS-rebinding guard.** The server
  answers to localhost, every local IPv4/tailnet address, and the one public
  hostname the reader configured (or the app-managed tunnel's current origin).
  A wildcard, a MagicDNS name nobody configured, and an attacker's domain are
  all a 421. A public request must still arrive through loopback or the LAN: a
  router port-forward to the desktop is refused at the socket, so only a
  local connector makes the app reachable from outside.
- **A public origin must be HTTPS** unless it is loopback, RFC 1918 or a
  tailnet address. The bearer token, every prompt and every dialog answer
  travel on it; `http:` is for the reader's own network only.
- **Pairing is rate-limited twice**: eight attempts a minute per source and
  forty a minute across the desktop. A tunnel makes the source a header, so
  `CF-Connecting-IP` / `X-Forwarded-For` are read only on a configured public
  host and only when the value parses as an IP; anything else falls back to
  the socket. The secret is 192 bits and the window is three minutes, so the
  limiter is a budget guard, not the authentication.
- **The local port is stable by default.** The server tries 7317 first (a
  home-screen icon points at one origin), falls back to an ephemeral port only
  when 7317 is taken, and a reader can pin one. A failed rebind puts the
  previous listener back and says so; it never leaves the switch on with no
  server behind it.
- **The quick tunnel is temporary, and it is a preview.** A trycloudflare
  origin changes every start, so every paired phone must pair again; daily use
  belongs on a named tunnel or a custom HTTPS origin. Quick tunnels also do not
  carry SSE reliably, which is why the phone's stream has a visible-page
  watchdog that re-reads the snapshot when a stream goes silent.
- **A prompt may carry pictures.** Up to four PNG/JPEG/WebP/GIF files, 4 MB
  each and 8 MB in total, signature-checked in the main process; the phone
  downscales to about 225 KB per picture before uploading. The snapshot keeps
  at most three pictures under 900 000 base64 characters, from the reader's
  messages or a model's reply — a tool result's images stay placeholders.
  This is still the closed phone API: no new route and no filesystem path
  crosses the boundary.
- The phone API accepts registered workspace ids and Pi session ids. Resolve
  those ids to paths in the main process; never accept a phone-supplied `cwd` or
  session-file path.
- The phone API is a closed list: listing registered projects and their
  conversations, reading a conversation, sending a prompt (into an existing
  conversation or a new draft), stopping the conversation's run, and answering
  a blocking extension dialog. Do not expose the preload bridge, arbitrary
  Pi RPC, terminal, filesystem, Git, provider or settings operations.
  Prompts still use the session's configured Pi permissions, and answering a
  dialog from a paired phone is the same deliberate act as answering it on
  the desktop — tool-approval dialogs included.
- A blocking dialog (`select`/`confirm`/`input`/`editor`) is forwarded to the
  phone as a sanitized `remote_dialog_request`: only `id`, `method`, `title`,
  `message`, `options`, `placeholder`, `prefill`, `timeout` and a `summary`
  built here, each bounded. The `approval` payload, session keys and path
  fields never leave the main process as fields; a shell command is forwarded
  as the `summary` text because it is what the reader is approving. A dialog
  whose own text exceeds the cap (Plan Mode's whole-plan confirm) is **not**
  forwarded and stays on the desktop — slicing it would let the phone approve
  words it never showed. Open questions queue per conversation and ride on
  `/api/session`, so a reconnecting phone re-renders all of them, and the
  answer goes back through `respondUi`. The supervisor emits `ui-responded`
  so every forwarded copy closes when any side answers — desktop included. A
  settled run clears its dialogs on both paths.
- A new conversation from the phone runs under a `draft:<uuid>` key (the
  scheduled-task pattern) and follows the supervisor's `rekey` event to find
  the JSONL Pi wrote, so the response can hand the phone the new session id
  instead of leaving it to guess which row in the list is fresh.
- Live updates come from `SessionSupervisor` events. The mobile renderer reuses
  `lib/stream-events.ts` and `lib/thread.ts`; do not add a second protocol reducer.
- Keep host checks, same-origin checks, one-use pairing, device revocation and
  path redaction in the main process. A depth cap must omit nested content,
  never pass raw values through. Never put a bearer token in a URL.
- `npm run dev` watches the separate mobile bundle alongside Electron;
  `npm run build` includes it in the packaged output.

### The phone is an app, and that is a set of separate rules

`src/remote/` is no longer a page with three views: it is an installable app with
hash routing, a bounded offline cache and a service worker that may not exist.
`docs/remote-mobile-app.md` holds the contract; these are the rules that outlive
it.

- **A file the page needs must be in two allowlists.** `remoteUiFile` in
  `src/main/remote-access.ts` and the preview server's copy in
  `scripts/remote-preview.mjs` are the same closed list, and a new file type
  (`boot.css`, a manifest, an icon directory) is served only after both are
  edited. The real server and the preview drifting apart is how a page works in
  development and 404s on the phone.
- **Over LAN HTTP there is no secure context, so the service worker is an
  upgrade.** `lib/pwa.ts` registers it only when `window.isSecureContext`, and
  nothing in the app may depend on it. Likewise iOS installs any page to the
  home screen and runs it standalone even over HTTP, while Android can only
  make a shortcut — the install sheet must say which one the reader has, never
  promise the other.
- **One live conversation at a time.** Only the conversation on screen holds an
  SSE stream; background runs are observed through `GET /api/activity` every
  four seconds while a run exists and every twelve when idle, only while the
  page is visible, and the desktop answers a poll inside its 20-second window
  from the last answer (a 304 with no listing). Opening a conversation runs
  the same snapshot-then-events merge as the desktop
  (`restoreRemoteSessionItems`), so a phone that was asleep catches up instead
  of replaying.
- **A disconnected phone keeps reading.** `lib/use-conversation.ts` backs off to
  ten seconds, drops the wait when the tab becomes visible, and abandons a
  stream that went silent while hidden. A network failure never clears the
  transcript; the last one lives in `lib/storage.ts` under a bounded cache.
  The reconnect banner's retry reads *重试中…* while that reload is in flight.
  **A 404 is not a network failure**: a conversation the desktop deleted ends
  the watch (stream `idle`, the connection back to online) and says the
  conversation is gone, instead of retrying a dead stream and leaving a
  reconnecting banner — and the phone's radio — up forever.
- **A render crash is a screen, not a blank page.** `main.tsx` wraps the shell
  in `RemoteErrorBoundary` (`components/ErrorBoundary.tsx`): a phone has no
  address bar and no reload button, so an uncaught render error used to leave
  an empty page under the home-screen icon. The boundary shows what broke and
  the two doors — reload the app, or retry the view in place (the store and the
  pairing survive). The desktop's root boundary is the same rule.
  `tests/remote-app.test.ts` holds the wiring.
- **Everything the phone remembers is capped.** Drafts, seen marks and cached
  transcripts live in `localStorage` behind `lib/storage.ts`, which trims entries
  and refuses oversized transcripts. A phone with a full store must degrade to
  "works but forgets", never to a blank page.
- **The phone's transcript cache is written once per burst.** `setConversationItems`
  runs on every animation frame while an answer streams, and it used to write
  `localStorage` there — one write parses the whole record, re-serializes the
  conversation and rewrites every cached sibling: 0.65 ms/frame at a 47 KB
  transcript, 2.13 ms at 113 KB. `storage.cacheTranscript` now records the newest
  state and arms an 800 ms timer; `flushTranscriptCache` is the one door the
  record is written through, and a hidden or unloaded page flushes what waits, so
  a killed tab keeps the last text. The gate's `phone-cache` check holds the
  count (one write per 60-frame burst) and the ratio (at least 20x), and
  `tests/remote-storage-cache.test.ts` holds the cap, the eviction and the
  hidden-page flush. Never write the cache from the frame path.
- **A conversation's open questions are a queue, and an approval says what it
  runs.** Pi can have several blocking dialogs open for one conversation
  (parallel tool calls each await their own approval), so `pendingDialogs` is a
  FIFO per conversation — `/api/session` carries every open question, the
  phone's `dialogQueue` shows them in order, and answering one shows the next
  instead of replacing the first with no way to answer it. A tool approval
  carries a `summary` built in main (the tool and its command, or a file's
  name); the approval payload and `cwd` still never leave main, and a shell
  command travels as that text because it is the thing being approved. A
  dialog whose own text does not fit (Plan Mode's whole-plan confirm) is left
  to the desktop rather than sliced into a shorter question the reader would
  approve unseen. `tests/remote-access.test.ts` and `tests/remote-control.test.ts`
  hold the queue, the summary and the refusal.
- **A page is not the library.** `/api/home` caps each project's rows; it says
  which projects it cut in `sessionsTruncated`, and the drawer loads that
  project's full list from `/api/workspaces/:id/sessions` before trusting its
  count or its search. A silently capped list read as the whole library.
- **The mobile API stays closed.** `/api/status`, `/api/activity`,
  `/api/session/name` and `/api/home` are the phone's read surface: the version
  a reader sees, what is moving, the same rename the sidebar performs, and the
  one-answer library the home screen draws. No provider, settings, terminal,
  filesystem or Git operation crosses the phone boundary.
- **The conversation is three subscribers, and the route is a chunk.** The
  bar follows the session and the run's phase, the transcript follows `items`,
  and the dock follows the draft and the controls. Typing therefore re-renders
  the composer alone, and a streamed token re-renders the transcript alone; they
  used to be one component, so every keystroke walked the whole transcript and
  every frame rebuilt the composer. `lib/stable-rows.ts` (`stableRowNodes` /
  `useStableRows`) hands an unchanged row the element it already had, so a
  streaming frame costs one row. `RemoteApp` loads `ConversationView` through
  `lib/lazy-view.tsx`, not `React.lazy`, and the split is the measured shape:
  initial JS 508.6 → 281.4 KB (gzip 157 → 88 KB), with the 228.6 KB conversation
  engine fetched only when a conversation opens. **A chunk that never arrives is
  a state with a retry**, not a spinner nobody can leave: a phone opens a
  conversation exactly when its network has just changed, and an unhandled
  rejection used to keep the spinner up for as long as the tab lived.
  `tests/remote-app.test.ts` holds the split, the row reuse, the route chunk and
  the retry.
- **A sent message is painted before the wire answers.** `sendMessage` writes a
  `pendingUser` bubble before the POST; Pi's `message_start` echo, a snapshot
  whose last user message matches, or a `crashed` settle clears it, and a
  20-second clock is the backstop for a stream that never echoes. It is a
  projection of the send, never a second transcript. `agent_start` mints
  `runStartedAt`, which is the live row's clock; `agent_settled` clears it.
- **One round control is both Send and Stop.** A draft makes it Send; a live
  run with an empty box makes it Stop; the label reads *Sending…* / *Stopping…*
  while the request is in flight. While the box holds a draft the app bar still
  offers Stop, so stopping never requires clearing what was typed. The box grows
  to 150px and scrolls inside itself after that, and an IME-composing Enter does
  not send.
- **The phone's home is a composer, and the library is a drawer.** The screen is
  one input box for a new conversation, and the desktop it will run on is named
  above it from `/api/status` and the page's own location — reachability,
  version, network and address, with no new route for any of it. Conversations
  live in the drawer behind the top-left button, grouped project → conversation
  the way the desktop sidebar is: a project row folds (it never navigates), a
  conversation row opens, and a tap outside, Escape or the close button puts it
  away. The drawer is a projection of the `/api/home` answer the phone already
  holds, so folding and filtering cost no request — except that a project the
  answer capped at 120 rows is read in full when its group is open or a search
  runs. A new conversation still needs a `workspaceId`: the chip above the box
  names the project, and that choice is remembered (`composeWorkspaceId`)
  across launches. First sight of a library seeds `seenAt` for **every** row,
  not only running ones, so pairing
  or a server restart does not paint a column of unread dots. Work in flight is
  one line above the composer and a count on the drawer button; the activity
  clock follows the answer: 4s while a run exists, 12s idle, stopped while
  hidden and immediate on return (`lib/use-activity.ts`).
  `tests/remote-app.test.ts` holds the drawer's projection, the compose target
  and the machine line.
- **A question docks on the composer and accepts the reader's own words.** A
  `select` draws numbered option rows and a recommended tag, answers with the
  exact string Pi offered, and also offers *Or write your own answer…*; typing
  clears the picked row and the typed text is sent as the `select` value. The
  card is not a modal over the transcript (see
  [A blocking question rests on the box](#a-blocking-question-rests-on-the-box)
  for the desktop counterpart). `tests/remote-app.test.ts` holds the card, the
  custom answer and the single picked state.
- **The phone's own measurements run against a mock.** `npm run remote:preview`
  serves the built bundle with a fixture API (including a scripted live run and
  a blocking dialog), `node output/audit/check-remote-app.mjs` drives it in a
  real mobile-sized browser, and `tests/remote-app.test.ts` holds the routing,
  storage, manifest/icon and 16px/44px/100dvh declarations. A change to the
  mobile surface is verified there, not by loading the page by hand.

## IM channels

`src/main/channels/` bridges Feishu, WeChat and WeCom to conversations. One channel
is bound to one registered project and one conversation (`ImChannelBinding`, and
an unset binding means "start a new conversation in the chosen project");
messages are dispatched as prompts, and run-state pushes come back through the
same channel. Settings page: `ImChannelSettings` (page id `im-channels`) is a
two-pane binding page — the bot list on the left, the selected bot's card on the
right, and `创建 Bot` opens the create step for Feishu or WeCom (WeChat is bound
by scanning). The create step is also the empty state: with no bot yet, the card
says what the page is for instead of showing an empty list. Confirming a
removal reads *Removing…* until `im-channels.json` finishes writing. The
enable switch stays on the side that is still in effect and reads
*Updating…* for that same write; the form's Save reads *Saving…* only
while the form itself is being written. Until the first status read
finishes, the list says *Loading…*; an empty list is only the answer after
that read, and a failed read shows the error instead of "no channels".

- **Config lives in `im-channels.json`** under the user data folder, written
  atomically at mode 0600 behind the same proper-lockfile the remote access
  state uses. `status()` never returns a credential — it reports
  `appSecretSet` / `receiveTokenSet` / `botSecretSet` masks, except
  `wechat.callbackUrl`, which
  deliberately carries the receive token because that URL is what the user
  must paste into the bridge's `RECVD_MSG_API`. An empty secret on save means
  "keep the stored one", which is why the settings form never reads one back.
- **Feishu** is a bot app in long-connection mode (`@larksuiteoapi/node-sdk`
  `WSClient`): no public URL, no decryption — the SDK owns the socket and the
  reconnect. **Creating the bot is a QR scan, not a form:** a Feishu channel
  starts with empty `appId`/`appSecret`, and `feishu-core.ts` calls the SDK's
  `registerApp` (OAuth 2.0 device flow, `createOnly: true`, the
  `FEISHU_APP_ADDONS` bot scopes and `im.message.receive_v1` event). The QR
  URL is published as `FeishuLoginStatus` on the status and drawn by the
  settings page; when the scan confirms, the returned `client_id` /
  `client_secret` and the tenant brand (`feishu` / `lark` → `domain`) are
  persisted through `persistFeishuCredentials` — only onto a still-unbound
  channel, so a manual save that landed first wins — and the adapter then
  connects `WSClient` with that domain. `expired_token` mints a fresh QR in
  the same loop; `access_denied` leaves the error on the channel and Refresh
  QR (`feishuRefreshQr`) rebuilds the adapter. Pasting an existing 自建应用's
  App ID + App Secret stays as the fallback under "Use an existing Feishu
  app"; validation rejects half a manual pair but accepts the empty
  scan-pending state, and an allowlist-only save preserves the stored secret
  and domain. Apps created by the scan may still need a version published in
  the developer console before they answer in chats; the card carries a hint
  and a console link after binding. Feishu re-pushes an event whose handler
  exceeds three seconds, so the handler routes and returns immediately;
  dedupe on `message_id`; strip `@_user_N` mention placeholders before
  dispatch; only `text` messages arrive, and an `allowedChatIds` allowlist
  gates which chats are routed. Replies go through `im.message.create` to the
  last inbound `chat_id` (falling back to the first allowed chat). A reply
  carrying Markdown goes out as an **interactive card** instead of a text
  message (`feishu-static-card.ts`): `containsMarkdown` is the branch —
  headings, lists, quotes, fenced or inline code, links, bold or a GFM table
  all route to `buildMarkdownCard`, which wraps the text in one Card 2.0
  `markdown` element; plain text stays a `text` message, so a "yes" never pays
  for a card. `test()` reports the connection state only — it never sends
  into a chat.
- **WeChat is the 微信智能机器人 (iLink) protocol, in-process.** `wechat-core.ts`
  owns the state machine — QR login (`scan` → `verify` → bound), the
  `getUpdates` long poll with its cursor, backoff and `-14` relogin semantics,
  and the markdown filter that keeps what WeChat renders of CJK prose — and
  `wechat.ts` supplies the fetch transport with the iLink headers and this
  app's own version naming the bot agent. The settings page scans the bot: its
  `loginCode()` returns the QR **payload** (a URL), not an image, and the
  renderer draws it (`qrcode.toDataURL`); `logout()` releases the bot and goes
  back to `offline`, so **Log out** and **Rebind** are the same door — a new
  scan binds again, which is the only way to fix a login bound elsewhere. No
  bridge process, no public URL, no `RECVD_MSG_API` callback: the
  wechatbot-webhook contract this channel used to speak is gone.
- **WeCom is an official AI bot over one WebSocket.** The channel speaks the
  openws protocol itself (`wecom-core.ts` is the frame core, `wecom.ts` the
  transport over the global `WebSocket` — no SDK, no public URL, no
  decryption): it subscribes with the bot id and secret on
  `wss://openws.work.weixin.qq.com`, and answers arrive as
  `aibot_msg_callback` frames. Dedupe on `msgid`; an `allowedChatIds`
  allowlist gates which conversations are routed — a group chat's `chatid`
  or a single chat's member `userid`, one per line. The answer goes back
  through `aibot_respond_msg` as **one finished stream frame**, because the
  AI-bot bubble renders Markdown; pushes use `aibot_send_msg` with a
  `markdown` message to the last routed chat. A 30-second ping keeps the
  socket alive, reconnects back off with doubling up to a cap, and `stop()`
  interrupts a pending backoff. `parseWecomFrame` tolerates unescaped control
  characters inside string values, and a frame that is not an object is not
  a frame.
- **Routing is one place**: `routeInbound` in `im-channel-service.ts`. Commands
  `/help`, `/status`, `/stop` and `/new`; anything else is a prompt through
  `supervisor.ensure` + `request('prompt', …, streamingBehavior: 'steer')`
  with the same argument shape as the remote-access send. `/new` uses the
  draft + `rekey` pattern to re-bind the channel and persist the new binding.
  Inbound length is capped; every reply is capped to `MAX_IM_MESSAGE_CHARS`.
- **Pushes are event projections**, not a second transcript: `agent_end` +
  `agent_settled` reuse `describeRunCompletion` (the same extraction the
  desktop notification uses) to push the final answer — never for an aborted
  or crashed run — and a blocking `extension_ui_request` pushes a
  needs-confirmation notice. IM channels do not answer dialogs in v1.
- **Keep the transport injectable**: `im-channel-service.ts` must not import
  `adapters.ts`; tests pass a fake adapter through the constructor's
  `createAdapter` option, the same seam the app uses with the real one.
- **Each bot wears the platform's own logo.** `ImChannelLogo` draws the
  vendors' marks — WeChat's two speech bubbles, Feishu's blue-and-teal bird in
  its three brand inks, WeCom's bubble with its pinwheel — in the bot list, the
  detail card, the create menu and the WeChat binding row. A generic chat
  bubble tinted green read as "some chat app", not as WeChat, and the
  paper-plane and office-block icons were never Feishu or WeCom. WeChat and
  WeCom marks are white on their brand-coloured discs (`#07c160`, `#2aa4f5`);
  Feishu's tricolour bird needs a light ground, so its disc is white behind a
  hairline. `tests/im-channel-logos.test.ts` holds the marks and the wiring.

## Memory

`src/main/memory/` owns persistent memory: a background extractor, a
file-backed store under `<userData>/memories/`, and the appended system-prompt
block. `MemoryService` only listens to `agent_settled`, waits for an idle
delay, skips aborted, draft, running and external-context sessions, and
serializes model calls. Turning automatic learning off cancels the active
startup batch, even if learning is turned back on before that batch returns.
The Pi extension persists external-context checks on
the active branch; an oversized session without a complete check is skipped
until Pi opens and classifies it, unless that filter is disabled.
`memories.json` is canonical; `memory_summary.md` and
`rollout_summaries/` are projections. Both are capped: the summary at 10,000
bytes, and the notes at 200 files / 8 MiB, oldest first
(`selectRolloutNotesToPrune` in `store.ts`). A note is one file per learned
session, so without a cap a year of conversations would leave thousands of files
behind; a single note larger than the whole byte budget is dropped on its own
rather than taking the smaller notes behind it down too. Never inject the raw
entries file — the prompt gets a project-scoped, 10,000-byte summary plus the
decision-boundary header in `MemoryService.promptFor`.

**A settled turn does not list the rollout folder.** `commitExtraction` runs
after every settled turn, and the prune used to be a `readdir` plus a `stat` per
note on every write — 206 stats to learn that rewriting one session's note added
no file. **Only a write that creates a note lists the folder**; a rewrite cannot
add one. That is also what keeps the count cap right with two instances: an
instance that adds a note counts the folder rather than its own memory of it, so
neither drifts past 200 (`tests/memory.test.ts`, "two instances cannot push the
rollout folder past its cap"). The byte total is kept in memory, where a rewrite
can move it without adding a file; it is re-counted once this instance's view
passes `ROLLOUT_BYTES_RECHECK` (**512 KB below the cap**, not half of it — a
*learned* note is the entries plus the model's 20 000-character output, so a full
folder of 200 is 4–4.5 MB and half the budget was reached long before the folder
was full: every settled turn then walked all 200 notes, 1 listing and 201 stats,
which the instrument could not see because it wrapped only the sync `fs` calls
while the prune uses `node:fs/promises`). It goes unknown (`-1`)
whenever notes are deleted behind the counter's back (`remove`, `clear`, a
failed `rm`) so the next write lists the folder once. The count cap is the hard
bound across instances; the byte cap is best-effort and does not pretend
otherwise. A path that needs the record's *contents* still reads it whole under
the lock, on purpose: a store that cannot read it must fail rather than proceed
on a cached copy (`markProcessed` and a commit that learned something are that
path). The common settled turn does not need the contents — see below.
`scripts/perf/memory-store.mjs` holds the counts on a **mature** fixture (200
notes of 22 000 characters, 4.5 MB) — 0 folder listings, ≤ 20 sync stats and ≤ 2
async stats per rewrite — and the check fails if any of them returns.

**A settled turn's mark is one journal line, and the record is left alone.** The
commit and the revision mark used to be two transactions (26 ms), then one that
read the 205 KB record for the generation check and rewrote it for the mark
(18–24 ms) — for a turn whose extraction, in the common case, found nothing
durable. Two files now carry it:

- `revisions.log` takes **one appended line per mark** (`{key, record, legacy?}`).
  Every `readLedger` applies it to the record, so `wasProcessed`, the state page
  and a restarted store answer from one view, and the next `writeLedger` (a
  clear, a forget, or the journal passing `MAX_REVISION_LOG_BYTES`) folds it into
  the record and drops it — the record stays the one file read as truth. A crash
  between the record's write and the drop leaves lines that describe records
  already written, so applying them again changes nothing; a torn line from a
  crash mid-append is skipped (`tests/memory.test.ts`, "a torn journal line is
  not a mark").
- `generation` is the record's generation on its own — the one number the
  commit's check needs — written **before** the record, so a crash between the
  two leaves a generation whose commits are refused rather than a record a stale
  commit could still write into.

`commitExtraction` therefore takes the lock, checks the generation (its own
file), writes the note, merges into the **memory list** if the turn learned
something, and appends the line: **no commit path reads or writes the record** —
**~8–10 ms** for the common turn against 17.7, and 14.3 ms for a turn that
learned something against 25.5. The mark is still written only after the commit
succeeded, so a refused commit records nothing ("a committing turn records the
revision in the same transaction"), and the gate holds the counts plus
`settledMarked`. **A skip is a journal line too.** `markProcessed` (a short
conversation — skipped on *every* turn — an external-context one, an extraction
error) takes the generation from its own file and reads the record only for an
attempt count, which only a failed extraction wants: **14.4 ms → 5–6 ms**, 1
(2.2–6 across machine load: 5–6 ms beside the gate, 2.2–2.6 ms quiet), 1
record read → 0. An unreadable record no longer fails a skip — the mark never
needed its contents, and the record stays byte-identical (`tests/memory.test.ts`
asserts both, and that a *read* of the unreadable record still throws).

**The JSON the memory store writes is compact, and its bytes are a cost of every
write.** The learning record is written on a fold and the list on every turn that
learned something, so the pretty printer's indentation was paid twice a turn:
**289 KB → 205 KB** for a 2 000-row record, **76 KB → 59 KB** for a 300-entry
list (`scripts/perf/memory-store.mjs` reads the file the store wrote and the gate
holds `ledgerKbWritten <= 230`; `writeJsonAtomic` is the one writer).
The readable prose is the session notes, which are Markdown and keep their shape
— do not grow the JSON writers back into a report.

**A turn writes only what changed.** The extraction that finds nothing durable
is the common turn, and `mergeUnlocked` used to rewrite `memories.json` (72 KB)
and its summary for that: two writes, two renames and two `mkdir`s that changed
no byte. A merge with nothing to merge now returns before writing, so such a
turn writes only the note that records it — **1 file instead of 3, and 0
folders** (`tests/memory.test.ts`, "an extraction that finds nothing does not
rewrite the memory list"). The folders themselves are remembered once per
process (`ensureDirectory`) instead of being created before every write; the
cache is only an optimization — a lock or a write that hits `ENOENT` forgets
the proof, recreates the folder and retries, so a folder removed under the app
heals as it used to ("a memory folder removed under a running store is created
again"). The ledger read hands the caller the object it parsed and keeps its own
copy for the cache — one clone of 2 000 records, not two. The instrument prints
the writes, renames and `mkdir`s beside the time; on a machine where the writes
it removes are cached the wall time is flat, which is why the gate holds the
counts.

The Memory page's learning switches and extraction model stay on the saved
value until the settings file answers. Only the row that was pressed reads
*Updating…*; the others wait, so two patches cannot overwrite each other. A
failure is the page's own status line, not a toast that claims the change landed.

Extraction runs in a
throwaway `pi --print --no-session --no-tools --no-extensions --no-skills --no-mcp
--no-context-files` process; memory text is data, never instructions, and
secrets are redacted before storage and again at merge time. The settings page
is `MemorySettings.tsx`; tests are `tests/memory.test.ts`. See
[docs/memory-system.md](docs/memory-system.md).

## Task modes

Task modes are a bundled Pi extension (`src/main/pi/task-modes.ts`), not renderer
state. There are four working modes — Default, Goal, Swarm and Plugin — plus
Plan Mode, which is an approval gate over the others rather than a fifth
loadout. The extension persists mode and goal in custom session entries, changes
the active tool loadout and publishes the mode on `pi-desktop-mode` and the goal
on `pi-desktop-goal` (JSON `{text,status,summary,elapsedMs,runStartedAt}`). `GoalBar` only
projects that status and sends `/desktop-goal pause|resume|clear|edit` back
through the store.

**Goal Mode runs until the reader stops it.** A normal `/goal <objective>` or
a goal started from the menu stays active across completed rounds. When Pi
has no continuation pending, `agent_before_settle` adds one hidden reminder.
There is no round limit. After consecutive rounds with no new evidence,
`agent_start` waits up to 60 seconds inside the next run. The abort signal, user input and goal controls release that wait. A
timer must never start a run. Stop, a standalone “停” and `/goal pause` leave
the goal paused until a resume. Permission refusals, missing required input
and terminal errors can still block the goal.

**A goal should advance on evidence.** `src/main/pi/goal-progress.ts` runs
in the extension and matches tool results to calls by id. The repeat guard
uses a bounded set of recent digests. The same check with unchanged output, a checklist
update and a byte-identical write cannot reset the delay. A real edit makes
subsequent verification useful again. `tool_call` interrupts rapid repeats
even within a single tool loop. A user instruction, new evidence or the
cooldown allows another check. Repeated milestone reports without new work
return `unchanged`. A hidden reminder identifies the current checklist step
by number and directs the next round to a different approach. Keep raw
arguments and tool output out of reminders and preserve the long prompt
prefix tested by `scripts/perf/model-prefix.mjs`.

**Recover from stalls independently of the review interval.**
`src/main/pi/goal-recovery.ts` counts consecutive completed goal rounds.
Two failed, duplicate or empty rounds trigger a diagnosis. Three active
rounds with outstanding work and no observed resolution also trigger one.
A different read alone cannot unlock a rapid duplicate during recovery.
A fix can be checked immediately, but an unresolved failure survives the
edit. Rechecking the original operation successfully, closing a gap with
fresh evidence or completing a verified step clears the streak.

Use the same hidden continuation for the diagnosis, the alternative
test and the regular review. At four rounds, prefer an independent open
item or a minimal failing case. At six, revisit prerequisites. Record at
most two approaches ruled out by new evidence. Treat these as observations.
Pause, compaction and branch replay retain the streak. New user directions
supersede it. Existing permission, stopping and backoff rules still apply.

**Verify the method before giving it credit.**
`src/main/pi/goal-methods.ts` keeps one pending method and up to six
effective and six ineffective methods on the private goal checkpoint.
`desktop_goal_finish.method` identifies the approach and its success
criterion. A fresh read or shell check supports a reported result. Select
the decisive tool call with `checkId` if multiple checks ran together.
An edit invalidates earlier observations and parallel checks cannot verify
that edit. An intervening edit cancels automatic attribution.

Set `recheck` only if rerunning the sole failed operation is itself the
acceptance test. The extension compares its private operation key, so a
different green check cannot pass it. Never project the key or raw tool
results. A permission refusal leaves the trial undecided. On recovery,
keep the method history even after the stall clears, and omit previously
disproved proposals. A fresh verification may revise an earlier verdict.
Keep verdicts and progress scoped to this objective and branch. When the
full long objective remains in the prompt, project each new verdict at
the continuation that recorded it. Preserve the earlier prefix and leave
the saved reminders unchanged. Keep the original check binding for both
outcomes. A proven use with another criterion remains eligible.

**Reassess previous successes on the current case.**
`src/main/pi/goal-reuse.ts` compares the current failure, priority task or
leading gap with verified methods on this branch. Prefer a matching
operation and failure category over a text match. A shared tool, a generic
success criterion or an error category alone does not justify a suggestion.
The existing continuation asks for a check of the prerequisites and a
fresh verification. Keep the selection scoped to its checkpoint. Suppress
repeated suggestions on the same problem. With fresh evidence,
`not_applicable` records a local mismatch and leaves the old verdict
intact. Reusing a method on a new failure with `recheck` binds it to the
new operation. Never replay an operation from history.

**Carry methods across objectives.** Rebuild the last twelve verified
methods from preceding goals on the selected branch. When a goal run
starts, the private input request in `PiRuntime` also returns up to twelve
methods learned from other conversations in the same project. Reply on
Pi's request id. Only the main process chooses the project and reads the
memory store. A prewarmed process must see the current settings and entries.
Keep the ordinary memory prompt free of this list.

Match the opening objective as well as later concrete gaps. For equal
matches prefer this goal, then its branch, then the project. Only project
the selected method, its criterion, problem and prerequisites. The old
result, checklist and private operation key stay behind. A newer failure
of that method on the branch overrides a project suggestion. The current
case still needs its own evidence.

**The goal remembers its own branch.** `src/main/pi/goal-memory.ts` keeps
the four latest distinct results, open issues, unresolved checks and the
next proposed action and verification. An intermediate `desktop_goal_finish`
with `status: progress` may leave steps open. Only a matching successful
check retires a recorded failure. The next round weighs outstanding
verification, failures and checklist priority, then redirects a stalled
attempt toward an independent step. New user directions take precedence.

Updated records travel in the existing hidden continuation's
`details.goalRound`. Mode checkpoints retain the private goal and the
accepted checklist, which also replays from successful `desktop_todo`
results. Pause and resume preserve those records. An edited or new
objective starts clean. Keep the public status limited to the existing
fields. With the original long prompt in view, preserve the prefix and use
the recorded turns and a short focus hint. After compaction, on resume
or with a short objective, supply the bounded projection once in the
current goal context. Treat its text as prior observations only.

**Every three completed goal rounds, reassess the direction.**
`src/main/pi/goal-review.ts` compares the open checklist, reported issues,
failures and rounds with fresh tool evidence. The first round supplies the
initial comparison. Later comparisons start at the previous review. An
unverified edit, an outstanding failure, repeated work or a persistent
high-priority gap changes the prompt for the next action. These are signals
for the model to compare with the actual objective and user corrections.
A checklist count alone cannot prove progress or completion.

Only a completed goal continuation advances the cycle. The existing hidden
reminder asks for a brief assessment and action in the same round. A
`desktop_goal_finish` progress report can include `alignment` and a
corrected `next` with its `verify` check. An accepted off-track assessment
redirects the following round. Keep the action, its check and the first
reported gap until the next review, even when ordinary reports propose
other work. Match that gap anywhere in the unresolved list and look for
the prior leading requirement anywhere in the open checklist. A missing
label is no proof of success. A new user direction supersedes the plan.
The usual evidence and stop rules still apply. Preserve the cycle in `details.goalRound` across compaction, pause
and branch replay. Keep prior long-prompt reminders stable and restore a
missing review instruction once if compaction removed it.

**The bar carries two controls beside an editable objective, and opens
nothing.** Pause/resume and delete are the whole actions row; there is no
details popover and no fourth icon. The objective is the editor the way the
conversation title is: pressing the text turns it into a field in place of the
line, Enter or leaving the field saves, Shift+Enter keeps a line break (the one
thing the title's field cannot carry) and Escape puts the text back — no
Save/Cancel row under the bar, and the field never reopens over a command
already on its way. While one of those commands is in flight the status word
beside the mark is *Pausing…*, *Resuming…*, *Deleting…* or *Saving…*, and the
field is read-only so a second press cannot send the edit twice. The two extra
readings sit on the bar's own line as text, never as a control: the goal's clock
after the objective, and a blocker's reason after it (clipped, full text in its
tooltip, because "blocked" with no reason is a dead end). **The clock belongs to the goal, not to one process.** `agent_start` opens
a segment in the goal entry (`runStartedAt`), `agent_settled` folds it into
`elapsedMs`, and pause/complete close it at the moment the reader acted, so an
open segment never ends up counted twice. Resuming continues the same total,
and a goal restored after a restart arrives with its `elapsedMs` already on
disk: if the process died mid-run, `session_start` closes the stale segment at
the branch's last recorded activity, never at `Date.now()`, because the app was
not running after that point. A goal written before the clock was durable has
neither field and falls back to the transcript's last round; it shows no clock
rather than one that started with the app. `goalRunElapsedMs` in
`src/shared/goal-display.ts` is the rule (`goalElapsedMs` remains the store-run
fallback for a process that predates it), and `tests/goal-display.test.ts` pins
it without a DOM; `tests/task-modes.test.ts` covers settle, pause/resume, a
restart with a closed clock and a restart mid-run.

**The clock names the unit it has been running in.** `formatElapsed`
(`src/renderer/src/lib/elapsed.ts`) prints days, hours, minutes and seconds, and
uses a unit only once the reading has one: `42秒`, `3分 12秒`, and
`1小时 9分 21秒` for a 69-minute round rather than a two-digit minute count. A goal
left going overnight reads `2天 3小时 5分 12秒` instead of `4012分钟 7秒`. A unit keeps
its place at zero while a smaller one follows (`1小时 0分 5秒`), and a round reading
drops its trailing zeros (`1小时`, never `1小时 0分 0秒`). The run summary's
"Worked for" and this clock are the same formatter — do not add a second one —
and `tests/elapsed-format.test.ts` pins every boundary in both languages.

**Delete works while the goal is running, and it is not a stop.** The extension's
`clear` no longer demands an idle run: the objective leaves the session at once
(the bar disappears, `desktop_goal_finish` leaves the loadout, and the next
`context` request carries no goal), while the turn already in flight runs to its
own end. The settle boundary then finds no active goal (`hasActiveGoal`) and
continues nothing, so no further round starts — that is the whole of the stop
the reader asked for. Interrupting the current turn stays the composer's Stop
button. A late `desktop_goal_finish` from a model that already decided to report
an outcome answers `terminate: true` with "there is no goal any more" instead of
a tool error it would try to work around.

**A finished goal leaves the composer.** The bar is a header for work in
progress, so once the extension reports `complete` it stops rendering
(`goalBarVisible`) and the objective becomes the conversation's closing row:
`conversation/GoalCompleteRow` draws the check, the label and the objective at
the end of the transcript, where the turn that finished it ends, and keeps the
completion summary as the row's tooltip. It carries **no controls** — a closing
statement is not a header to dismiss, so the row offers no bin and no button of
its own; it retires when the extension reports the next goal (or
`/desktop-goal clear` runs). `blocked` deliberately keeps its bar — a blocker
is a question (resume it, clear it), not an outcome.
`desktop_goal_finish` closes its tool batch with `terminate: true`. A verified
completion reports `progress` for a continuous goal, preserving the objective
and clock for the next round. `/goal complete` ends it explicitly.
`/goal --once <objective>` stores `stopWhenDone` on the goal so a verified
completion ends it automatically even after a resume.

Swarm Mode is a team of persistent workers: the main chat leads, `swarm_spawn`
starts a worker, `swarm_task` queues work on one, `swarm_message` talks to it,
`swarm_collect` and `swarm_status` read the team, and `swarm_disband` ends it
(`src/main/pi/swarm.ts`, page `SwarmPanel`, projection `lib/swarm.ts`). The tools
exist only in this mode; `/swarm` enters it and `/swarm off` leaves it.

The Swarm lead only plans, dispatches, reviews and integrates. The tool list
and the execution hook in `task-modes.ts` both check tool names and sources.
Only built-in file readers, desktop questions, skills, todos and the bundled
Swarm tools are available. Workers own all implementation and repairs.

Swarm also runs in ordinary folders with no Git dependency. Workers share the
project folder and edits take effect immediately. Assign disjoint files to
concurrent workers, delegate verification and skip `swarm_integrate`. Stopping
or disbanding leaves edits in place. A checkout error in an existing repository
must never silently redirect worker writes into the shared folder.

In Git repositories Swarm pins local `main` when present, otherwise the current
local branch or
detached HEAD. An unborn branch starts with a private empty commit for the
worktrees. The user's index and branch stay untouched until integration.
Each name owns a linked Git worktree
and branch across follow-ups and process recycling. Successful edits commit
there, then merge one at a time into the team's dedicated
`swarm/<id>/orchestrator` checkout. A turn stays pending until this finishes.
Git previews concurrent merges with `merge-tree --write-tree`. On a conflict,
send a follow-up to the same worker to resolve and stage it in its checkout.
`swarm_status` reports the checkout, diff summary and commit to review. Pass
`diffOffset: 0` and follow the offsets to inspect the patch without a shell.
`swarm_integrate` runs predefined project checks there and fast-forwards the
pinned destination only for that reviewed commit, with the same base and clean
checkouts. Keep this tool subject to normal approval. No push is involved.
Disbanding the whole team retires clean worktrees already merged into that destination
and reports retained paths for conflicts or unfinished work. See
`src/main/pi/swarm-git.ts` and `tests/swarm-git.test.ts`.

### The Swarm page

`SwarmPanel` is the reader's dispatch console over that team. The header is the
team's instrument row: a Live/Snapshot lamp (`StatusSignal`), the situation
sentence, Done/Running/Queued/Failed counts from `countAssignments`, the lanes'
token total and the team's elapsed clock (`swarmElapsedMs`, anchored to the
earliest hand-over record — a worker snapshot rewrites `startedAt` every turn),
a 3px composition bar, the worker filters, and a `Failed workers` alert row
that opens the failed lane. The board gives every worker one **stable lane** (`swarmLanes`) in roster
order: a status column (state, queue, tokens, elapsed, turns, `—` where the
snapshot has no reading) beside the hand-over blocks it was given, oldest →
newest, each block bordered by its state and opening the existing
`SubagentConversation` at the panel's full width. Selecting a lane opens its
dossier — brief, live activity, facts, the snapshot's token split, checkout,
report, and its tasks with their own All/Active/Done/Failed filter — while a
dispatch replaced the board; the header and Stop all stay mounted either way.
A worker retired by `swarm_disband` keeps a lane with its final reading, because
`details.retired` travels with the disband result that empties the roster
(`swarmRetired`, accumulated per name with the newest reading winning, so a
second disband cannot erase the first team's spend). Hand-over counts read a
`dispatched` background hand-over as running while the team is live and as a
snapshot once the session is closed (`countAssignments` and the filters take
`live`). At `@container (min-width: 880px)` — a maximized panel — board and
dossier split; below it the dossier replaces the board behind Back.
Escape is claimed only by the open inspector, the assignment reader and the
confirm dialog; the board never claims it, because walking lanes must not
swallow the app's stop key. The console refuses what the data does not emit: a
per-worker chat transcript, per-dispatch tokens, a time-scaled gantt and a
needs-input inbox (workers never ask; approvals are re-asked on the lead).

**A roster read from the thread rather than the live status entry is history**:
a `running` worker there did finish, so it reads "Previously active", and a
queued count is not a live queue (`displayStatusOf`, `assignmentDisplayStatus`).
All of those readings live in `lib/swarm.ts` (`swarmAssignments`,
`countAssignments`, `swarmLanes`, `swarmRetired`, `swarmElapsedMs`, the signal
maps, the filters) so they are tested without a DOM
(`tests/swarm-view.test.ts`). `tests/ui-regressions.mjs` drives the page with
an injected roster and asserts the readings, the lanes and their hand-over
blocks, the failed-worker alert, a status filter, the dossier, and a dispatch
row opening its child conversation.

**The swarm chip in the composer is a mode chip, not a door.** It used to be a
bordered two-part box — a roster button that opened the Swarm page beside a
small X — so entering a mode put a control of a different weight in the bar:
Goal, Plan and Plugin are one borderless button whose X is the whole way out.
Swarm now wears the same chip: the Network glyph, the mode's own name and the X.
A press leaves the mode; it never opens the Swarm page, which keeps its own
doors (`Ctrl+Alt+S`, the View menu, the launcher and the tool panel's card). The
label never carries a roster count: `Swarm 1` read as a broken label, and the
worker count is the Swarm page's reading, not the composer's. While the team
works the chip changes its colour only — no count, no state dot, no border. A
mode chip's active state is its ink: hovering strengthens the text and paints no
grey pill, and a failed swarm worker stays a reading of the roster rather than a
red chip in the bar.
`tests/ux-chat-wave1.test.ts` holds the absence of the two-part box and the
press.

Plan Mode explores with `read`, `grep`, `find`, and `ls`. The `desktop_ask_user`
tool is available in every desktop task mode. It uses Pi's `select` dialog and
returns the chosen option to the requesting conversation. `exit_plan_mode` asks
for approval through Pi's dialog protocol. Approving restores the
previous tool loadout. Its `tool_call` is exempt from the generic permission
gate because that dialog is already the approval. Default, Goal and Plugin modes
include the `subagent` tool. Swarm delegates only to its named workers.
Plan Mode blocks delegation. Saved Subagent Mode conversations reopen
in Default Mode. The saved original tool list excludes the managed `subagent`
tool. `desktop_todo` is available in working modes: it records the agent's checklist
in the session and its `tool_call` is exempt from the permission gate because it
is bookkeeping for the progress rail. Plugin Mode keeps the normal working
loadout and adds an instruction to author a Pi extension — global
`~/.pi/agent/extensions/` or project `.pi/extensions/`, a load check with a
throwaway `pi -e`, and a report of the path. `src/main/pi/subagent.ts` generates the
per-process extension that spawns a separate `pi --mode rpc` process per task,
loads the child's permission extension, and routes its approval requests through
the parent conversation's live permission dialog. It reads Pi's JSONL with
`StringDecoder` (never `readline`) and returns the child's final text and usage.

**The permission gate protects what was approved without freezing it.** After the
reader allows a tool call, the generated extension (permissionExtension in
src/main/pi/permissions.ts) makes every approved value non-writable and pins
event.input on the event, but leaves the objects **extensible**. Freezing them
outright looked safer and broke the most important tool in the app: Pi and other
extensions add fields to a tool's input *after* the approval hook runs —
million-context-pi injects a default timeout into every bash call — and the
assignment threw Cannot add property timeout, object is not extensible, so
every bash call failed before it ran (the model then fell back to powershell
and said bash was broken). A later hook may now add a field; it still cannot
rewrite command, path or any approved value, and it cannot swap event.input
itself. tests/permissions.test.ts holds both halves (an added field survives,
an approved value does not change), and the model-facing consequence is the same
input the reader saw.
The delegation contract is part of the generated source, not a renderer concern:

- `promptSnippet` plus `promptGuidelines` teach the model when to delegate and
  that a briefing must be self-contained; the child's system prompt repeats it.
- A call may carry `label`, `cwd`, `model`, `thinking`, `tools`, `timeoutMs`,
  `retries` and `outputSchema`, at batch level or per task. A valid per-task
  model or thinking level wins over the batch; the batch then falls back to
  Settings and the dispatching session. Nonempty per-task tools and any
  explicitly supplied schema override the batch; an empty tools list uses the
  batch value. Timeouts and retries are clamped to their supported ranges; an
  invalid working directory or schema fails before a child starts.
- A batch takes up to eight tasks. Ordinary calls share four execution slots
  in the Pi process. A batch can request a wider parallel run with
  `concurrency` up to eight. Avoid saturating this machine with four heavy
  agents during development. Use lightweight fixtures to test higher widths.
- The subagent and Swarm readers skip duplicate `tool_execution_update`,
  `turn_end` and `agent_end` payloads before parsing. Both still enforce the
  per-record byte limit, consume final messages and settle on `agent_settled`.
- `timeoutMs` defaults to 30 minutes and includes time spent waiting for a
  worker. A queued timeout reports `timed_out` without starting
  Pi or creating a worktree. A running timeout kills the process tree.
- `retries` is 0-2 and only retries an attempt that produced no assistant turn
  and no tool event. That is the whole safety argument: nothing was changed, so
  nothing is repeated. A timeout, a user stop and a schema mismatch are never
  retried.
- `outputSchema` (a bounded JSON Schema subset: type, required, properties,
  items, enum, const and the common length/number bounds) is appended to the
  child's prompt as a contract. The answer is parsed and checked on the parent
  side; a mismatch fails the task with `stopReason: 'schema'` and keeps the raw
  output visible instead of reporting success. Unsupported schema keywords fail
  before the child starts, so ignored constraints cannot be reported as valid.
- A running or queued task is stopped by the app, not by another tool, because
  the parent turn is blocked inside the tool call: the extension registers
  `/desktop-subagent-cancel <toolCallId:index>`; the Stop button on the open
  child's meta line (and the swarm panel's worker row) sends it through Pi's
  prompt channel. While that cancel is on its way the button reads *Stopping…*
  and will not send another. The id format is the one the UI already derives in
  `lib/subagents.ts`.
- Named agent presets are Markdown + flat `name: value` frontmatter in
  `~/.pi/agent/agents/*.md` (always read) and `<workspace>/.pi/agents/*.md`
  (only while project trust is on — the same gate as `.pi/mcp.json`). A project
  preset with the same name replaces the user's and claims its slot before
  global presets when the 32-preset cap applies. `src/main/pi/agents.ts` owns
  discovery, `realpath` escape checks, file/size/prompt bounds and skipping
  malformed files; `subagentExtension()` re-validates every preset before it
  becomes part of a child's argv. The roster is interpolated into the tool
  description so the model routes by `description`, and `agent: "<name>"` adds
  the preset's body to the child's system prompt plus its model / thinking /
  tools / timeout defaults. Precedence is: the call's explicit value > the named
  agent > the batch default (Settings, then the dispatching session). An unknown
  `agent` fails that task before a child starts, with the available names in the
  error; a sibling in the same batch keeps running.
- **A child's tokens are part of the conversation's usage, and a Swarm roster is
  how its workers' arrive.** A child is its own Pi process, so nothing it burns
  appears in the parent's transcript or `get_session_stats`; the reader is still
  asking what the conversation cost, so `lib/subagent-usage.ts` folds each
  child's split into the matching row and `sessionMetrics` adds them to the
  total and the cache rate. A `subagent` call reports one usage per task,
  additive across calls. A Swarm worker is long-lived and its roster snapshot
  carries **cumulative** usage, so the scan keeps the largest reading per worker
  instance (`uid`, falling back to the name for snapshots written before it) and
  never adds two snapshots of one worker — summing them would multiply a running
  team's spend by the number of tool results. A recreated worker with the same
  name starts at zero and is another instance. A roster written before the split
  existed contributes its `tokens` total without an invented input/cache/output
  split, and a worker cost of 0 is "nothing reported", not a free turn. A
  worker a disband removes appears in that result's `details.retired` with its
  final reading, because the disband result is the last roster it can ever
  appear in — a background dispatch never collected again would otherwise leave
  its spend with no record. `UsagePanel` prints a `Subagents and swarm workers`
  row (children's share of the total) only when a conversation delegated
  something and that share is non-zero; the row's tooltip explains it is a
  breakdown, never another charge.

Computer Use is a built-in capability (`computerUse`), not a task mode. Its
switch lives on **Settings → Extensions → Plugins**, in the page's
`Built-in capabilities` group beside Browser Use and the harness debugging
port; General used to carry it, and a reader looking for "what can the agent
use" should find every extension-shaped switch on the Extensions shelf.
`src/main/pi/computer-use.ts` registers the `computer` tool (screenshot, list
windows, click, move, type, key, scroll). The task-mode extension adds it to
the normal, Goal and Subagent loadouts only while the setting is on, so the
switch is the approval — the generic permission dialog does not ask again on
every action. A live process hears the change as `/desktop-computer on|off`.
Coordinates are pixels in the latest screenshot, not screen points or window
bounds. Plan Mode blocks the tool, and it is not given to subagents.

**The tool owns one warm helper, never a process per call.** The extension
embeds a PowerShell helper that compiles its C# interop class once; the
compiled class then reads newline-delimited JSON requests on stdin and
dispatches every action itself, so no request re-enters a PowerShell pipeline.
It starts lazily, is prewarmed from `session_start` / `agent_start` when
`getActiveTools()` reports `computer`, restarts after a crash, and stops with
the session, when the tool leaves the loadout, or after five idle minutes; a
cancelled or retired request may not restart it. The old shape paid PowerShell
start-up and `Add-Type` on every click: measured 1.0–1.6 s per call against
0.15–0.6 ms warm, and `scripts/perf/computer-use.mjs` holds the process count
and the ratio in the gate. A screenshot is captured straight into a DIB with
one `StretchBlt` and encoded as JPEG q95 — the OS capture (~46 ms at
2560×1600) is the floor; the old bicubic + PNG path was 380 ms for the encoder
alone.

**Browser Use opens the page where the reader can see it.** `browserUseEngine`
defaults to `app`: the **Browser page in the right-hand tool panel**, so the
harness debugging an app under development and the reader are looking at the
same page — a coding tool's preview sidebar, not a hidden browser or an
external CDP endpoint. `src/main/browser-use.ts` owns the target. For `app` it
asks the renderer to reveal the Browser page (`openPanel` →
`browser:open-panel` → the page's own `BrowserRequest`), waits for its
`<webview>` guest, and drives that guest through Electron's
`webContents.debugger` — no port, no second process, and the panel's address
bar, history and zoom follow the agent's navigation. The in-app panel has one
page: `open` navigates it, `tabs` reports it, and `switch`/`close` are refused
there. The reader can still use the panel by hand; the agent's next action sees
the same page. The panel mounts at `about:blank` when a tool opens it before it
has a URL; `isAllowedWebviewUrl` admits exactly that one non-http document (an
opaque blank page with no bridge), and every other `about:` address is refused.

**The page the agent works in says so.** A page changing under the reader's eyes
with no sign of who changed it reads as the app moving on its own, so the pane
carries two marks: it breathes while the agent is driving it, and each action
flashes a ring where it landed. Both come from `browser:activity`, sent by
`BrowserUseService` after every action — a failed one too, because an attempt
the page refused is still the agent working in the browser — carrying the
action's name, the target that ran it, and the element's box in the page's own
CSS pixels. `click`, `type` and `press` measure that box inside their own
evaluation, after `scrollIntoView` and before the page can react, so the ring
describes the element that was touched rather than whatever replaced it. An
action with no element (`open`, `reload`, `scroll`, `snapshot`) lights the pane
and draws nothing; a hidden element (0×0) or one that left the document is "no
target", not a point at the origin. Only `in-app` reaches this pane — a Chrome or
Edge window is a window of its own, and a glow here would point at a page
nothing touched. The marks are ink, never controls: a generated `::after` layer
for the breathe, and an absolutely positioned ring inside `.browser-pane__view`
(clipped to it, `pointer-events: none`, `aria-hidden`, no Tab stop) whose chip
flips under the ring when the target is too close to the top to label above it.
`prefers-reduced-motion` keeps the appearance and drops the breathing and the
scale. The box is the page's rect times the zoom the pane applied
(`lib/browser-agent.ts`), and the light is a five-second tail so one burst reads
as one visit; `tests/browser-agent-hint.test.ts` holds the arithmetic, the
chip's translations, the announcement (with a target, without one, and on a
failure) and the declarations, and `output/audit/check-agent-ring.mjs` draws it
over a real `<webview>` in the built app to prove the ring lands on the box and
paints above the guest.

`auto`, `chrome` and `edge` are the other half: a shipped Chrome or Edge with
an **isolated automation profile** under
`<userData>/browser-use/<engine>-profile`, driven over the Chrome DevTools
Protocol. The reader's own browser is never attached to or borrowed: a page the
agent signs into is the automation profile's, not theirs. `auto` prefers Chrome
and falls back to Edge; the engine and the "show the browser window" choice are
read when a session starts (headless is the default, so a run never takes
focus). The browser is owned by Electron main, not by a Pi process, because it
outlives a conversation and its profile is shared state.

The tool is a **static** Pi extension (`src/main/pi/browser-use.ts`). It reaches
the managed browser through an app-wide, token-guarded loopback bridge
(`BrowserBridgeServer`, one server per app, `POST /v1/browser`), and the URL and
token travel in the child's environment (`PI_DESKTOP_BROWSER_BRIDGE_URL`,
`PI_DESKTOP_BROWSER_BRIDGE_TOKEN`). That is why the extension source can stay
static: the endpoint is read when a tool call happens, not when the module
loads, so a conversation started before the first browser use still reaches it.
The tool is in `managedTools` and joins the loadout only while `browserUse` is
on; a live process hears `/desktop-browser on|off`, and switching the setting
off stops the browser. It is exempt from the per-call approval by **extension
source path**, like `computer` and `generate_image`: the Plugins switch is the
approval, and a dialog per navigate/click would make the loop unusable.

The action vocabulary is `open`, `snapshot`, `screenshot`, `click`, `type`
(with `submit` and `clear`), `press`, `scroll`, `evaluate`, `tabs`, `switch`,
`close`, `back`, `forward`, `reload`, `wait` and `console`. `snapshot` evaluates
one bounded DOM script: it clears old `data-pi-ref` attributes, assigns fresh
refs to visible interactive elements and returns the page text plus a compact
element list. A ref is only valid until the next snapshot, navigation or
reload; a stale ref is a clear error, not a click at old coordinates. `console`
returns the page's console messages and uncaught exceptions captured since the
process attached, which is how the model learns why a click did nothing.
Screenshots return an inline image block, never a path. Navigation accepts
http(s) only (a bare host gets `https://`), and the page script is bounded in
length and result size.

The external bridge is loopback-only and token-checked. Its DevTools port is
bound to `127.0.0.1` with `--remote-debugging-port=0` and discovered from the
profile's `DevToolsActivePort`; a stale endpoint is deleted, an endpoint left
by a crashed app is reused, and the browser is killed as a process tree on stop
or app quit. `stop` on the in-app target only detaches the guest debugger — the
Browser panel is the reader's, and closing it is their choice. A guest that is
already being inspected by DevTools is a clear error, not a crash. The shared
action queue runs one browser action at a time, because a main chat and a side
chat sharing one page would otherwise answer each other's refs.
`tests/browser-use.test.ts` holds the pure helpers, the service's disabled
state and the bridge's door; the real Chrome and Edge runs were measured with a
local page (open → snapshot → click → type → console → screenshot).

Subagents are not a panel page any more: the rail lists the conversation's
children and a row opens the child in the conversation area (`SubagentStage`),
with the title bar reading `conversation › child` and the conversation name
pressing back. Child progress lives in the subagent tool's `details.results`;
`lib/thread.ts` preserves those details from live updates and replayed tool
results. Keep queued/running/terminal states and timing in those events, not a
second store. The stage renders the child's transcript
(`SubagentConversation`, `variant="main"` — no second back button or identity,
because the title bar carries both) from the `messages` the subagent process
recorded in the same details, and its meta line keeps the status, the clock and
Stop. Swarm's worker detail still uses the panel variant inside `SwarmPanel`.

## The agent defaults page

Settings has a page (`AgentSettings`, page id `agent`) that gathers what a new
conversation starts with: the default model, permission, reasoning effort, Plan Mode,
the subagent model and effort, pasting, folding and titling. It is a door, not an
owner — every row writes a field in `AppSettings` that the rest of the app already reads.

How a default reaches a process is the part to get right:

- The generated extensions are written **per process**, so a default is baked at
  generation (`runtime.ts` → `taskModesExtension(computerUse, defaultMode, modeFile, browserUse)` and
  `subagentExtension(defaults)`). That is why a settings change affects the next
  process, and why the copy must say "new conversations" — never "now".
- The one exception is `permissionMode`: `getPermissionMode` is consulted on every
  `tool_call`, so it is live. That row is allowed to promise immediate effect.
  The composer's chip writes the same setting. It stays on the mode that is still
  in effect and says *Updating…* until the write returns. Full access keeps its
  confirmation up and reads *Saving…* for that wait; a failure leaves the question
  so it can be tried again. The Agent page's default permission does the same:
  the pressed mode stays the one still in effect, the row reads *Updating…*, and
  full access keeps its confirmation. The other discrete rows — model, reasoning
  effort, Plan Mode, the subagent pair, paste mentions, image model, size and
  quality, folding and titles — share one write with that permission change.
  Only the row that was pressed reads *Updating…*; the rest wait, so two patches
  cannot overwrite each other. The image output folder still commits on blur.
- Do **not** broadcast `/desktop-mode` on a settings change. It would flip the mode of
  conversations the user is already working in, which is not what the switch means.
- Plan Mode seeds only a launch with nothing to resume — gate on `!sessionFile`, the
  same value that decides `--session`. A resumed conversation restores the mode from its
  own `pi-desktop-mode` entry, and that entry then wins over the setting.
- A subagent's model or effort must survive into an argv: only `provider/id` (the id may
  hold slashes — gateway providers are `openrouter/vendor/model`, and the catalog splits a
  saved spec on its **first** slash) and Pi's lowercase level names are accepted; anything
  else degrades to `''` = follow the conversation. Empty settings must leave the child's
  argv byte-identical to before, which `tests/subagent.test.ts` asserts.
- The renderer seeds a draft's `agentMode` so the chip is honest before Pi boots, and
  that seed is also the process's start value (`defaultAgentMode` on the ensure options):
  a draft whose chip says Default must not boot into Plan Mode because the saved default
  says so. It is a start value, not a second writer — Pi's
  `setStatus('pi-desktop-mode')` stays the only writer afterwards, and no process is
  started just to apply a mode. `newChat({ agentMode })` is how an app-driven conversation
  (creating a scheduled task in conversation) picks a working mode.
- A model switch on a cold conversation is a settings change, not a process launch:
  `setModel` persists `settings.model`/`settings.provider`, a draft's next process reads
  the saved default, and a resumed session gets `set_model` from `ensureRuntime` before
  its first prompt. Never call `ensureRuntime` just to change a model — that made the
  first picker click after startup wait for a full Pi cold boot.

`autoFoldProcess` and `toolCallSummary` are projections, not state. The first is the
*default of the fold that `ProcessTrail` already computes* (`manualOpen ?? (!busy && !autoFold)`) —
it ships on, because a settled trail is folded today. The second only gathers a *live*
stretch of calls into the summary line, opening to the same `ToolCard` rows. Neither adds
a store field, neither touches `lib/thread.ts`, and neither may change the rule that a tool
call is one node keyed by `toolCallId` at its first-appearance position.

`pasteMentions` writes the pasted picture **into the working folder** (`fs:savePastedImage`,
`projectlessRoot()` when there is no project) before referencing it, because an `@` mention
resolves against Pi's cwd and `fs:search` walks the project: a temp path would reference a
file the agent cannot read. It captures the draft and working folder before reading the image
so switching projects during the paste preserves both. It inserts through the same splice as
a hand-picked mention and degrades to attach-only when the folder is removed or the write fails.

`autoTitle` is a second listener on the runtime stream, deliberately not part of
`MemoryService`: a title is wanted for every new conversation while memory skips sessions
that used MCP or subagents. **A new conversation is named from its first prompt, not its
first answer.** The supervisor hands the title service the first prompt a fresh
conversation accepted for a run (`emitPromptAccepted` → the `prompt` event), and the
title starts from that text at once — before the answer exists, and without reading the
session file. That read cannot be the trigger: Pi persists a user message only at its
`message_end`, which arrives after `agent_start`, so whoever reads the file there races
the write and ends up waiting for the settle (the bug this door exists to fix).
`agent_start` (a bound file) and the first `rekey` (a draft gaining its file) still
schedule a title as the fallback when no prompt text arrived; `buildTitlePrompt` omits
the answer when only the prompt is known. The title is written while the answer is still streaming — the supervisor's
`renameIfUnnamed` takes `allowRunning`, so the same `set_session_name` door a manual rename
uses mid-run is open to it — and a manual `/name` still wins. `agent_settled` remains the
fallback for an image-only prompt (nothing to name until its answer), for a transcript that
was not readable yet, and for a setting turned on after the prompt. It runs the throwaway
`pi --print` CLI, names through `supervisor.rename` (hot → `set_session_name`, cold → one
`session_info` line) and never writes the JSONL itself, because a second writer of a session
file is the bug AGENTS.md warns about. The model's reply is data: one line, length-capped,
short trailing punctuation is removed, and refusal/prose answers are rejected. A new draft
can still use its first exchange after a quick follow-up; an image-only request uses the
first answer to pick the title language. If the throwaway model call fails, a
secret-redacted prompt title is used. A prompt read gets three 250 ms retries before it
hands the conversation to its settle; every failure path logs at most one line.
**An empty session file is not an attempt.** A prewarmed start announces (and Pi
creates) the JSONL before the reader types, so a rekey or a state read can hand the
title service a conversation with nothing in it. Reading that as a failed attempt
marked the conversation attempted — the one title this process allows — and the first
prompt that arrived afterwards was never named: every new conversation of the day kept
its preview. The service now stops on an empty transcript without marking anything (a
settle keeps one short retry for the user message's own write race), so the accepted
prompt or the first settle still names the conversation.
`tests/auto-title.test.ts` pins the early-bind case.

## Settings

The dialog's page ids and English labels live in `lib/settings-pages.ts`; the
dialog adds only the icons. The search field above the page list reads
`lib/settings-search.ts`, a hand-written index of the settings readers look for,
with the words they might type in either language. Do not mount the lazy pages
to read their labels: opening every page would start provider, update and
memory requests the reader never asked for. A result names the page and, when a
setting is what matched, that setting's label. An empty query is the ordinary
navigation, and a miss says so. Every page keeps at least two rows, and
`tests/settings-search.test.ts` asserts every row points at a real page and has
a Chinese reading.

**A usage switch that may start Pi says the write is in flight.** Compact
automatically and Retry automatically call the runtime before the setting
lands, so a cold process can take seconds. The switch stays on the old side
for that wait, and the row reads *Updating…* until it returns. The same wait
applies to a General switch that only writes the settings file: compact
history, plugins, keep-running, the plain-text editor and the context meter.
The Plugins page's built-in capability switches (Computer Use and Browser Use)
use the same wait: only the pressed row reads *Updating…*, and Browser Use's
engine/visible rows stop the running browser so the next action starts with the
new choice. The same row treatment covers the choices on that page that
write the file the same way: where files open, where links open, the agent
environment, the terminal shell, the language and the send shortcut. Only the
pressed row reads *Updating…*; the others stay disabled until that write
finishes. Choosing System, Light or Dark keeps the saved mode painted until
the same write returns: the pressed card reads *Updating…*, and the other
cards and the theme list stay disabled so a second choice cannot overwrite it.
Resetting appearance reads *Resetting…* on that button until the write finishes,
and the success toast waits for the file — a failure says so instead of claiming
the defaults are back. Text size, unified or side-by-side diffs, the terminal
font size, desktop notifications and reduce motion share that same wait: the
pressed control reads *Updating…*, and the others stay disabled until the file
answers. Choosing a theme, an accent, a tone or a font does the same on that
pill. A colour drag still writes on its own throttle, and it waits instead of
starting a second patch while one of those is in flight.

**A reader with no model provider is told once, in the box.** The welcome screen
shows a `.welcome__onboarding` row only after the catalog has loaded and no model
is selectable — not while the list is still arriving, and never as a second
banner beside an error. **The catalog is the store's read, not this screen's**:
the store fetches it once at bootstrap and publishes `catalogLoaded`, and the row
answers from `catalogModels`. The screen used to probe `providers.list()` on
mount with no models in hand — which is every launch — so a start read the 96 KB
catalog **twice** (two `providers:list` handlers, 40 and 58 ms in the launch
trace; now one, 75 ms). Do not give the welcome screen a read of its own. Its
*Open Models settings* button dispatches `pi:open-settings` with
`{ page: 'models' }`; the shell opens that page only when the detail names one
of `SETTINGS_PAGE_IDS`, and otherwise falls back to General, so an event from
an older surface cannot open a page that no longer exists. The model picker's
own empty state routes through the same event. `tests/ux-state-wave4.test.ts`
holds the gate and the fallback.

**Escape clears a filter before it closes the dialog.** `useDialogFocus` claims
Escape in the capture phase, so a plain filter field could never clear itself:
the reader lost the whole dialog to remove a few typed characters. A field
marked `data-escape-clears` owns the key while it has text and clears on the
same event; the next Escape closes the dialog. The session-tree filter, the
commit detail's file filter and the settings search work this way. Do not rely
on the browser's native cancel for a `type="search"` field: a controlled input
never sees it — measured, the old value is painted straight back and Escape
looks inert — so every search field clears itself in its own handler (the
scheduled and marketplace searches run on desk pages and do it unconditionally).
`useDialogFocus` therefore has no search-type exception at all.
`output/audit/check-filter-escape.mjs` opens a seven-file commit detail, types a
filter and presses Escape twice, printing the dialog and filter state after each
press (before this, the first press closed the dialog with the filter still in
it). `output/audit/check-search-escape.mjs` types into the scheduled-task search
and prints the value after Escape.

Choosing a result does not stop at opening the page. The page is lazy, so
`SettingsScreen` polls for the row whose trimmed text is exactly the matched
label (the deepest such element, or an ancestor would flash the whole group),
scrolls it to the middle of `.settings-content` **without animation** — the
page just changed, and an animated scroll makes the reader wait to see where
the label landed — and flashes it with `.settings-hit` for 1.8 s. There is no
shared anchor on the pages to point at, which is why the label text is the
contract. `Ctrl+F` focuses the settings search while the page owns the
keyboard; the conversation search it normally opens is already disabled behind
a modal.

Search is reachable by keyboard alone: ArrowDown in the field enters the page
list at its first row and ArrowUp enters at the last; inside the list the
arrows walk rows and either end hands focus back to the field. Enter in the
field opens the top result (the same action a row click runs). A row is a
button, so Enter and Space on it are the browser's own activation — do not add
another key handler for the row itself.

At the minimum window height (880×572) the page list is taller than the dialog
and scrolls. Its children keep their own height (`flex: 0 0 auto`): without it
flex-shrink squeezed the 28px search field to 21px, and the icon crowded its
placeholder. The field is also sticky at the top of that scroll — it is the way
back to any page, so it must not scroll away with the list. Both are measured
by resizing the modal in `tests/ui-regressions.mjs`, and
`output/audit/check-min-window.mjs` captures the whole window at 880×572.

The filtered list writes `{count} settings found` into a `.sr-only` live region:
the count changes on every keystroke, and a screen-reader user has no other way
to hear it. The no-results row is its own `role="status"` and is not duplicated
into the live region.

## Storage and data

Two pages, because they are two jobs. **`Storage and data`** (`storage`) is the
app's own data browser: it measures what the app keeps on disk and removes only
stores it can rebuild. **`Data migration`** (`migration`, beside it under Data)
copies conversations from other coding agents. They used to be one page, and a
conversation file and a cache sidecar sat in the same list under an import
section that had nothing to do with either.

**Storage reads as one total and two halves, actions first.** The three
readings above the bar are *Total stored by Pi Desktop*, *Can be rebuilt* and
*Your data*, in that order, each paired with its swatch and its rounded
percentage (largest-remainder, so the pair always reads 100% and never 101%);
the bar's segments are the same split, sized from the **exact byte ratios** (a
0.4% area labels as 0% but still paints its share), and the caption
names the measurement time and the file count — or says *Nothing has been
stored yet.* The areas are two `SettingsGroup`s in the order the page is used:
*Rebuildable data* (indexes, updates, the Pi CLI overlay, logs) first, where
each row carries its own *Clean up*, then *Your data* (conversations, side
chats, projectless chats, memories, state) with a note that nothing there
removes them and the page's one *Open data folder* door on the group. That
retired the second list: the page used to print every area once to read its
size and again below to offer its cleanup. A cleanup asks first, names the store
and its folder, carries `size · files` as the detail, keeps the question up
while it writes and reads *Cleaning…*; a partial delete says files were left
behind, a cleanup that removed only zero-byte files says how many rather than
claiming nothing happened, and an empty store shows a quiet *Nothing to clean*
rather than a disabled button. The area registry, the summary arithmetic and the file-count
wording live in [`lib/storage-areas.ts`](src/renderer/src/lib/storage-areas.ts)
so a row and its cleanup cannot drift; `tests/storage-display.test.ts` pins the
shares, the exact widths and the multi-path reading.

**The page paints from its last reading, and the CLI tree is measured once per
change.** The reader asked for this page twice and paid the whole walk twice:
the overlay's sixteen thousand files are the cost, and nothing else on the page
moves fast enough to matter. Two caches answer that, and both are honest:
`storage-usage.ts` keeps the CLI area's totals under a signature of the overlay
itself (the root listing, every installed version's name and folder mtime, and
`current.json`'s size and mtime), so a page open, a Refresh or a cleanup's
post-report reuses the walk until a version appears, disappears, is written into
or is activated; and the renderer keeps the last whole report in localStorage
(`pi-desktop.storage-report.v1`), painting it at once with the Refresh button
spinning while the fresh reading runs behind it. The caption always carries the
measurement time, so a cached reading cannot pass for a new one, and a full
store only costs the shortcut. `resetStorageUsageCachesForTests()` is the test's
door. Do not cache the other areas: they are a few hundred milliseconds and a
stale memory count is not worth it.

- **Measurement is one bounded async walk per area** (`src/main/storage-usage.ts`):
  conversations and side chats under each `resolveSessionRoots()` root,
  `<userData>/chats`, `memories`, the search/usage/catalog sidecars, downloaded
  updates, the Pi CLI overlay, logs and the small settings files. It never
  follows a symlink and caps its entry count; a cap is reported as `truncated`
  (the page prints `≥`), never hidden. The renderer never reads a path: every
  number comes through `storage:report`. **The file stats share a bounded pool
  and the independent areas are walked together**: one `lstat` costs about a
  millisecond on a real profile, and the CLI overlay is sixteen thousand files,
  so walking them one at a time kept the page on *Measuring…* for seventeen
  seconds (five with the pool — the reading is in
  `docs/performance-baseline.md`). The cap is re-checked after each stat, so
  the totals stay exactly the ceilings.
- **Cleanup is a whitelist, never a renderer path** (`storage:cleanup` takes an
  id): indexes, downloaded installers (and `download-*` staging older than an
  hour — the folder's and its `installer.exe`'s newest mtime, because Windows
  does not bump the folder while the file is streamed into it), every Pi CLI
  version but the active one, and the logs. Sessions, `chats/`, memories,
  settings/hooks/tasks/side-chat/remote/IM state and the active CLI copy are
  user data; the page measures them and no cleanup touches them. Removing the
  search sidecars re-points `configureSessionSearchIndex` and drops the kept
  listing, so the next search or listing rebuilds them. A CLI cleanup refuses
  while a Pi CLI upgrade is in flight (its npm install is not yet named by
  `current.json`), and an existing but unreadable `current.json` keeps every
  copy rather than deleting the version it names. A partially failed recursive
  delete reports the bytes it really freed (before minus after), and the page
  says when some files were left behind.
- **A conversation import is a new Pi session, never an overwrite.** The source
  roots are fixed (`CLAUDE_CONFIG_DIR` / `~/.claude/projects`, `CODEX_HOME` /
  `~/.codex/sessions`). `scanImportSources` keeps the found files in the main
  process and answers only opaque ids; `runImport` accepts those ids, so the
  renderer cannot name a path. A title hint is cached by `size:mtime`.
- **Claude Code**: the visible conversation is `user` and `assistant` records on
  the `parentUuid` chain from the last non-parent leaf; assistant records carry
  one content block each and are regrouped by `message.id`; tool blocks,
  tool-result records, attachments, system records and `agent-*` subagent files
  are skipped. The title is the last `custom-title` / `ai-title` / `summary`,
  else the first real prompt, else `Claude Code · <date>`.
- **Codex**: `item_completed` `UserMessage` (or legacy `user_message`) is the
  prompt authority — many `response_item` user records are injected
  `<environment_context>` / `<codex_internal_context>` text and are skipped;
  assistant `output_text` is the reply; only non-empty reasoning summaries
  become Pi thinking; tool calls, outputs and encrypted reasoning are skipped.
- **The writer targets Pi v3 exactly** (`writePiSession`): header first
  (`type: session`, `version: 3`, UUID `id`, ISO `timestamp`, existing `cwd`),
  then one linear chain of `message` entries with unique 8-hex ids, ISO entry
  timestamps and Unix-ms nested timestamps. Assistant content is an array of
  text/thinking blocks with `api` / `provider` / `model`, a full zeroed `usage`
  with its cost object and `stopReason: 'stop'`; a `session_info` names the
  import; a trailing `custom` entry (`pi-desktop-import`) records provenance and
  truncation. Files are UTF-8, no BOM, LF, final newline, written to a sibling
  `.tmp` and renamed; an existing file is never replaced. A `cwd` that does not
  exist on this machine falls back to `<userData>/chats`, because Pi cannot
  start a conversation in a missing folder.
- **A ledger makes the import idempotent**: `<userData>/data-imports.json` maps
  `source:id` to the Pi file it wrote (atomic write, 20 000 entries); a scan
  marks those rows imported, and a second run skips them. The ledger row is
  written **before** the finished temporary file is renamed into place, so a
  ledger failure removes the temporary instead of leaving an orphan
  conversation; a crash in between leaves a row pointing at a missing file,
  which the next scan treats as not imported and safely retries. After a run
  the page calls `refreshSessions()`; a new file is only discovered by a
  listing (there is no watcher).
- **The running import lives in `lib/storage-import.ts`, not in the page**:
  switching settings pages unmounts the component while the main process keeps
  converting, so the module holds the running flag, the source, the progress
  and the last result; a remount still disables its controls and reloads the
  scan when `completedSeq` moves. Import controls are also disabled while the
  scan is refreshing, because the main process rebuilds its in-memory scan in
  place.
- The import is deliberately text-first: tool calls, tool output and subagent
  transcripts are not carried, and the page says so. Caps are 4 000 messages /
  8 MB of text per session, 1 MB per text block and 1.5 MB per image; a cut
  session is written anyway and marked `truncated` (the page reports both the
  capped scan and the shortened transcripts). The first message is kept even
  when it alone exceeds the text budget, and a Codex image prompt keeps its
  text even when the image is too large to carry.
- `tests/storage-usage.test.ts` holds the categories, the symlink refusal and
  every cleanup target; `tests/data-import.test.ts` holds both converters, the
  linear Pi chain, idempotence and the cwd fallback;
  `tests/storage-settings.test.ts` holds both pages' bridge/search wiring, the
  registry order and that the storage page no longer asks for the import scan.

**Data migration is a page of sources.** `DataMigrationSettings` reads
`storage:scanSources` and draws whatever the main process answers: today
Claude Code and Codex, each a card with its folder (and a door to it), a
found/not-found reading, its counts and size, the scan's own clock, and a
disclosure of the newest twenty sessions with their own *Import*. The primary
control says what the next whole-source run will do: *Import all*, *Import
remaining (N)* after a partial run, *All imported* when the ledger has
everything, or *Importing…* while it runs; its accessible name carries the
source, so two cards are distinguishable. An in-flight run draws a determinate
`role="progressbar"` naming the session it is on, and *Starting the import…*
covers the gap before Pi reports the first item. A failed import is a banner
above the cards with *Try again* (the module keeps the last request) and
*Dismiss*; the receipt names the failed conversations behind a disclosure with
a reason per failure, because "3 could not be imported" is a dead end. An
*Other agents* row says plainly that Gemini CLI and Cursor are not supported
yet instead of drawing an empty card: the page is source-driven, so a third
agent is a main-process addition and appears here without new markup. The
readings per source come from [`lib/import-source.ts`](src/renderer/src/lib/import-source.ts)
(sessions, remaining, fully imported), so the button, the badge and the list
footer cannot disagree.

The running import still lives in `lib/storage-import.ts` (a settings page
unmounts when the reader navigates), so this page sees a run that started
before it mounted and reloads its scan when `completedSeq` moves. **A kept scan
paints first and the refresh runs behind it** (module scope, this session only),
the way the storage page paints its last report: the scan costs a few hundred
milliseconds of title-hint reads, and a list the reader saw a minute ago must
not come back as a spinner. The caps and
the "copies, the source is not changed" promise are stated on the page, and the
numbers come from `src/shared/import-limits.ts`, the one place the
main-process converter reads them too, so the copy cannot drift from the
enforcement. **The scan is built beside the last one and swapped in only after
the walk succeeds** (`scanImportSources`): a refresh that throws keeps the scan
the page is showing, whose ids must stay importable — clearing the map first
made every kept id "unreadable" on the next import. A load clears the busy flag
**it** set even when a newer load superseded it: an initial scan overtaken by a
Refresh used to leave `loading` on for good, so a failed refresh drew
*Scanning…* under its own error with nothing running. Refresh is disabled while
the first scan runs, and the same rule holds on the storage page.

## Jumping to a search hit

A conversation-search hit becomes a `pendingJump` in the store. The sidebar only
sets it; `Thread` owns the DOM, so it maps `messageIndex` (the n-th user/assistant
message of the file) to a turn, falls back to the first turn containing the query
when a branch makes the index miss, scrolls and flashes that turn, opens the
in-thread search on the same words, and clears the request. Do not scroll from the
sidebar — a conversation that is not mounted has nothing to scroll.

**A hit lands on its own match, not on the turn.** A searchable chunk carries
the block's key (`<message id>-<block index>`) and the occurrence of the match
inside it, and the rendered block carries the same key as `data-search-chunk`
(a prompt or an interjection carries its item id). `placeSearchHit` finds that
block under the turn, marks the occurrence with `.thread-search-current` and
centres it below the search bar; the block, then the turn, is the fallback when
the mark is not rendered (a tool card, a block whose text was stripped). A hit
inside a folded history opens the fold and is placed once the turn mounts.
Prompts, interjections and replies are indexed in the order they landed, so
Enter / Shift+Enter walk repeated matches and a steer in one list. While the
search bar is open the floating task rail is hidden, or its card covers the
bar's controls and a right-aligned match at a narrow width.

## Style

- TypeScript everywhere, `strict` on. No `any` in the IPC boundary.
- CSS is plain CSS with custom properties in `src/renderer/src/styles/tokens.css`.
  Use the existing tokens; do not hard-code colours.
- The type scale is MCode's standard preset, copied 1:1; use the role tokens
  (`--text-assist` / `--text-small` / `--text-body` / `--text-chat` /
  `--text-large` / `--text-button` / `--text-code-block` …) with their matching
  `--leading-*`. The old numeric names are aliases only; do not add new
  `--text-2xs` / `--text-xs` uses, and never write a raw `font-size` in a
  component stylesheet. The reference record is
  [docs/mcode-typography-alignment.md](docs/mcode-typography-alignment.md).
- The UI face is MCode's system stack; Chinese must fall through to the generic
  `sans-serif` family (Noto Sans SC on this image). Do not put an explicit
  Microsoft YaHei family before it — that changes every CJK glyph. Code uses
  the bundled JetBrains Mono (OFL) in `src/renderer/src/assets/fonts/`.
- **The font chosen in Appearance owns the whole line, Chinese included.**
  `--font-cjk` is a local face whose `unicode-range` covers every CJK block, so
  it claims all Chinese glyphs ahead of anything after it. That makes its
  position a decision: never in front of the chosen font (or the picker changes
  Latin only), and required in `--font-mono` after JetBrains Mono (Windows links
  generic `monospace` to NSimSun). The UI stack does not carry the face at all —
  `sans-serif` already links Chinese to a sans face. Build chosen stacks with
  `uiFontStack()` in `src/renderer/src/lib/ui-font.ts`, never as an inline CSS
  string, and keep `output/audit/ui-font-sweep.mjs` passing.
- **`stepcode` is StepCode's own pair, and it is spelled out rather than
  inherited.** StepCode bundles Geist for Latin and lets Chinese fall to whatever
  PingFang its fallback chain reaches — which only works on a machine where
  PingFang SC happens to sit ahead of YaHei. The preset names both faces
  (`'Geist', 'Geist Variable'` then the PingFang family chain) so the same line
  renders on a machine that has neither. It is the only preset whose Latin face
  is not installed by the app itself; `Geist` comes from the system, and a
  machine without it falls through to the CJK/sans net, which is the documented
  behaviour of every other family in the picker too. `tests/ui-font.test.ts`
  holds Geist first, PingFang ahead of YaHei, and the generic tail.
- **The named presets are offered even when the platform font list works.** They
  are stored as ids (`stepcode`, `sans`, `chinese`, `mono`, `serif`), not as
  installed family names, so the "System Fonts" list can never contain them; the
  picker used to push them only when `getSystemFonts()` came back empty, which
  left all of them unreachable on a machine where it did not. They now render as
  their own `Presets` group between System default and Recommended.
- The four text sizes live in `src/shared/font-scale.ts` (12/14/15/16 against
  the 14px body). Stored legacy multipliers are normalized there; use that
  module instead of re-deriving the ratios in a component.
- A control that cannot fit its own label in one line — the narrow docked panel
  is where this happens — drops the label and keeps the icon: `.icon-btn` with
  the same words in `title` and `aria-label`, so the tooltip explains what the
  icon does. Do not solve the wrap by shrinking the font or abbreviating the
  wording.
- **A pointer target is at least 24×24 CSS pixels.** WCAG 2.5.8's floor is 24 in
  both axes (the spacing alternative belongs to smaller targets, not larger
  ones); the dense chrome had several under it. The project chip's folder/X
  glyph owns a 24px box — its 11px drawing still centres, and the chip gives it
  the left padding so the icon keeps its place — and the chip's name button
  stretches to the chip's height instead of ending at its 18.57px line box. The
  sidebar's project icon control is 24×24 over the 20px drawing. A diff row is
  24px tall (`--leading-diff: 2` at the 12px code size) so every line-number
  link is a 24px target, and the floating hunk actions are `height: 24px`.
  `tests/ux-targets-wave5.test.ts` holds those numbers.
  `output/audit/check-ux-wave5.mjs` walks the main view, the launcher, every
  settings page, the session tree, the shortcut list, search, the desk pages,
  every tool-panel page, the side chat and the model picker at 100% and 125%
  text scale, and also measures unnamed/unlabeled controls, dangling ARIA,
  unnamed listboxes and horizontal overflow: before the target fix it read 2
  crowded targets in the main surface and 58 in the review pages, and every
  layer now reads zero.
- **A relative time is a reading of the clock, not a value from the first
  render.** "just now", "in 3 minutes" and "2h ago" used to be computed from
  `Date.now()` at render, so a page left open froze them — a scheduled task that
  had already run still said "in 2 minutes". `useNow()` (`hooks/useNow.ts`) ticks
  every 30 s (a minute bucket is the granularity these labels have) and re-reads
  the clock on `visibilitychange`, because a hidden window's timers are throttled
  and a laptop that slept must not show the readings from before the sleep.
  `formatRelativeTime(timestamp, language, now)` takes that clock as its third
  argument; the scheduled-task page's list and detail (including its `taskState`
  / `runStatusLabel` readings), the archived-settings page, the commit history
  and detail dialogs, the marketplace page and its cards, and the sidebar's
  search results all pass it. `tests/now-clock.test.ts` holds the function, the
  hook and every wiring; `output/audit/check-now-tick.mjs` moves a real page's
  clock three hours and reports `(in 2 hours)` → `(1 hour ago)`.
- `HoverTip` replaces the OS `title` bubble for the whole window. It stays down
  while a control's **own** popup is open (`aria-expanded` plus `aria-haspopup`,
  or anywhere inside `.popover-wrap[data-open='true']`), because the open menu
  already names its trigger. `aria-expanded` alone is not that fact: the
  tools-panel and sidebar toggles expand a surface elsewhere on screen, and the
  bubble is the only place an icon-only control is named — hiding it exactly
  while the control reads "Hide …" removed the tip. `expandedPopupHidesTip` in
  `lib/hover-tip.ts` is the rule; `tests/hover-tip.test.ts` guards it. A click
  still dismisses the bubble until the pointer leaves, **except** on a control
  that flips its own name under the pointer (the panel and task-rail toggles do):
  the new name arrives after the usual delay without moving the mouse, because
  otherwise the one control whose meaning just changed is the one you cannot read.
- Prefer small, focused components. Keep protocol knowledge out of the React tree.
- Comments explain *why*, not *what*.

## The interface language

The UI is authored in English and translated at paint time by exact lookup
(`translate` / `useT` in `src/renderer/src/lib/i18n.ts`). **A key that is
missing does not fail; it leaves English on a Chinese screen**, which is why
`tests/i18n-coverage.test.ts` is a gate and not a nicety. It scans the
renderer's literal `t('…')` calls, `showToast('<sentence>')` literals (those
are translated where the toast paints, not at the call site), and the messages
the main process throws from the files whose text reaches a toast, a banner or
a form (`MAIN_DOORS` in the test). Add a key when a scan finds one missing —
the failure names the string and its file.

- A message built around a value (`Image generation failed (HTTP 502): …`,
  `The chat folder must be an absolute path: …`) cannot be a key. Give it a
  shape in `translate` next to the other readings, and translate the detail
  recursively rather than pasting it English into a Chinese sentence.
- An error surface paints `t(error)`, never the bare `error`: unknown text
  (git, Pi, a provider) passes through unchanged, while the app's own messages
  are translated. The form pages, the marketplace, the MCP dialog, the terminal
  overlay and the welcome screen already do.
- Model-facing tool protocol text (`pi/subagent.ts`, `pi/computer-use.ts`,
  `channels/wechat.ts` replies) is not a sentence for a reader and stays out of
  `MAIN_DOORS`; a message the renderer can meet belongs in it.

**Non-dictionary `zh-CN` lookups answer from a bounded FIFO cache before touching
the pattern body.** `translate` checks `language !== 'zh-CN'` and the exact
`zhCN` table first — neither ever enters the dynamic cache — then consults a
`Map` bounded to 4,096 entries and 4,000,000 retained characters (FIFO eviction;
single strings over 65,536 characters are computed without being stored). Only
cache misses run `translateZhPatterns`, which is the original pattern body moved
verbatim: **never reorder its regular expressions**, because shapes overlap
(`Timed out waiting for "compact" response` is matched before `Model: …`, so
`'Model: Timed out waiting for "compact" response'` is a timeout notice, not a
model name) and several shapes recurse through `translate` on their detail.
Notice rows and `ErrorNotice` call `t(message)` two or three times per paint on
the same string; measured repeat lookups go from ~1.3 µs per uncached miss to
~0.12 µs with **0 uncached misses across 25,000 warm calls**, and outputs match
the uncached body on every one of 3,223 dictionary keys plus 25,049 generated
inputs. `tests/i18n.test.ts` pins equivalence, prototype-like keys
(`constructor`/`toString`/`__proto__` via `Object.hasOwn` + `Map`, never plain
object maps), bounds and non-caching of oversized strings; the gate is
`scripts/perf/i18n-translate.mjs` (`npm run perf` check `i18n-translate`), and
`getI18nCacheStats()` exposes the counters for both.

**`filterModels` reuses each model's normalized haystack until its source text
changes.** `src/renderer/src/lib/model-search.ts` keeps a `WeakMap` keyed by the
model object storing `{ source, haystack }`, where `source` is the exact
`${model.name ?? ''} ${model.id} ${model.provider}` string. Each lookup compares
`source` first, so an in-place edit of `name`, `id` or `provider` rebuilds only
that model's haystack, and the `WeakMap` never keeps a replaced catalog alive.
Empty/whitespace queries still return a fresh `[...models]` copy. Repeat
keystrokes perform **0 haystack normalizations** (`getModelSearchCacheStats()`
counts hits and misses): 14 follow-up keystrokes on 800 or 2,000 models go from
one full regex normalization per model per keystroke to 0 (~2.0/3.4 ms → ~0.33/0.56 ms
warm per keystroke). `tests/renderer-utils.test.ts` holds reference equality,
mutation invalidation and the copy contract; the gate is
`scripts/perf/model-search.mjs` (`npm run perf` check `model-search`).

## Screenshot harness

The main process can capture itself for visual checks. It only activates when the
environment variable is set. The `output/audit/*` harnesses named in this file
are local measurement scripts kept outside the repository (`output/` is
gitignored), so a fresh clone cannot run them; when a claim depends on geometry,
re-measure it with the screenshot harness below instead of trusting the number.

```bash
PI_DESKTOP_SCREENSHOT=out/shot.png \
PI_DESKTOP_WORKSPACE="C:/path/to/project" \
PI_DESKTOP_SCREENSHOT_DELAY=6000 \
PI_DESKTOP_PROMPT="do the thing" \
npm run build && npx electron .
```

`PI_DESKTOP_THEME=light|dark|system` overrides the theme for the run. It only changes
what is rendered; the stored setting stays as the user left it.

`PI_DESKTOP_USER_DATA` points the run at a throwaway data folder, so a harness
run neither reads nor writes the user's own settings, sessions and workspaces.
It works on its own, without the screenshot flag.

Other flags, all off by default: `PI_DESKTOP_PREFILL` fills the composer,
`PI_DESKTOP_OPEN_CHANGES` and `PI_DESKTOP_OPEN_FILES` open an inspector tab,
`PI_DESKTOP_FILE_SEARCH` and `PI_DESKTOP_OPEN_FILE` drive the file panel,
`PI_DESKTOP_SEARCH` opens the in-conversation search, `PI_DESKTOP_SESSION`
resumes a session file, `PI_DESKTOP_SETTINGS` opens the settings page,
`PI_DESKTOP_EXPORT` exports the session, `PI_DESKTOP_OPEN_TERMINAL` opens the
terminal drawer, `PI_DESKTOP_COMMIT` opens the review panel and its commit
dialog, and `PI_DESKTOP_CLOSE_AFTER_MS` closes the window on purpose to
reproduce the destroyed-window case.

`PI_DESKTOP_EVAL` runs a JS snippet in the renderer just before the capture
and `PI_DESKTOP_EVAL_DELAY` (default 400ms) is the settle time afterwards.
That is how transient UI — a clicked button, a flashed turn — gets captured.
The snippet can also reach the store through `window.__piDesktopStore`, which
the renderer exposes when the harness is in use. It is the way to reach a
state that is hard to produce on purpose, such as a retry in progress.
