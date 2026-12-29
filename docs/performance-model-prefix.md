# Long conversations through the model gateway

Run `node scripts/perf/first-chat-startup.mjs --prefix` for a deterministic
check with the bundled Pi CLI and a loopback provider. It needs no API key.
The fixture reads four synthetic files, asks two follow-up questions, then
starts a long Goal Mode task with a read and a finish call.

An unchanged hidden mode or capability notice (`desktop-computer-context`,
`desktop-plan-context`, `desktop-swarm-context`, `desktop-plugin-context`)
stays at the first occurrence of its current run on this branch and is not
re-persisted on follow-up turns unless its content changes, a compaction runs,
or the mode switches away and back. The old first follow-up retained about
10 KB of serialized messages. Both follow-ups now retain the entire previous
message list (about 145 KB) and the same tools. This checks what Pi sends.
Cache policy and actual cache hits depend on the provider.

Three additional prefix guards live in `src/main/pi/task-modes.ts` and
`src/main/pi/context-breakdown.ts`:

- **Ephemeral image instructions**: one-shot `/desktop-image` options are
  spliced as an ephemeral `desktop-image-context` message immediately before
  the user prompt instead of mutating `sections['desktop-image']` or dropping
  the closing answer guideline from `sections.rules`.
- **Resumed auto-memory stabilization**: when reopening an existing session
  whose `sections.addendum` already recorded `# Pi memories`, background
  memory refreshes keep the session's recorded memory snapshot so `message[0]`
  stays byte-identical. Explicit `customInstructions` edits, disabling/clearing
  memories, and new conversations still apply immediately.
- **Downstream extension resilience & cache controls**: `applyDesktopContext`
  runs on both `context` and `context_with_system` so prefix protections
  survive downstream package extensions that rebuild messages from
  `sessionManager`. `context-breakdown.ts` also warns once per model when an
  upstream provider silently truncates context below the configured
  `contextWindow`, and returns `{ action: 'warm' }` on `cache_warming_decision`
  only during active streaming/tool runs (`continuationProbability === 1`) for
  prompts `>= 24K` tokens when `warmCost <= missCost` (covering Flash and
  unpriced/token-plan models when `promptCache` TTL is configured).

For goals of at least 2,048 UTF-16 code units, the extension places the
finish instructions immediately before the matching plain user message.
The extension recognizes the two exact hidden continuation messages sent
by Goal Mode. It keeps them where Pi appended them while the original plain
user request still matches. Moving the goal to the end or deleting an earlier
continuation would change the prefix before the next tool result. A changed
goal, a different user message, attachments, an unknown instruction or a
missing original after compaction keep the full reminder. Pausing the goal
removes its reminders. The fixture verifies two automatic continuations
through the bundled CLI, including the message order and tool schemas.

## Cache hits on automatic goal continuation

Eight pairs of synthetic goals ran through the generated context hooks
and Magpie's `marvis/deepseek-v4.1-flash-external` route at `max`. Each
started with about 26K or 34K tokens. Both calls used the real model. The
harness verified a read of a controlled file, inserted a fixed assistant
acknowledgment to exercise the continuation boundary, and used Pi Desktop's
settle hook to produce the reminder. The second call had to finish with
both the correct word and the file code. All 16 tasks passed.

| Metric | Previous version | Revised version |
| --- | ---: | ---: |
| Cached input on the continuation | 768 / 480,553 (0.16%) | 241,792 / 243,077 (99.47%) |
| Cached input including the initial request | 1,152 / 721,816 (0.16%) | 241,792 / 484,334 (49.92%) |
| Median uncached tokens on the continuation | 59,938 | 169 |
| Median time to first tool call on the continuation | 3,210 ms | 1,659 ms |
| Median time to stream end on the continuation | 3,419 ms | 1,866 ms |

Hit rate divides the sum of provider cache reads by all input tokens in
the indicated requests. All 32 requests matched gateway usage by response
ID. Seven of eight continuations finished sooner. Tool-only replies often
have no visible text. The tool timing measures the first streamed tool
delta, and excludes rendering and file work. The 99.47% rate covers this
specific continuation shape. It does not predict cold starts, different
providers or requests after cache expiry.

Run `node scripts/perf/first-chat-startup.mjs --prefix --warm` to also check
the built-in warmer. An isolated loopback model declares a 12-second
lifetime, holds a long request open and accepts a single one-token refresh
with identical messages and tools. The test then waits through another
refresh interval while idle and checks that no further request arrives.
This changes no user settings and makes no paid request.

## The cold misses this desktop cannot fix

Re-running the audit after the declarations were restored, the remaining
cold misses split cleanly into two classes. The 4–30 minute mid-run gaps are
the warmer's job (above). The other class is **short-gap fully cold requests
with nothing between them**: no persisted notice, no compaction, no model
switch, no tool change — `output/audit/prefix-breakage-deep.mjs` walks every
session and prints what sits between the previous assistant answer and each
cold request. The worst offenders are all tool loops:

| session | cold requests | cold prompt tokens | route |
| --- | ---: | ---: | --- |
| 2026-12-23 (1 040 rows) | 109 | 8.5M | sensenova-token-plan/sensenova-6.9-flash |
| 2026-12-20 | 18 | 1.2M | raccoon/sn-sensenova-6-9-flash |
| 2026-11-01 | 5 | 1.1M | dddai/gpt-6-luna |
| 2026-11-16 | 16 | 0.9M | raccoon/sn-deepseek-v4-1-flash-1017, grok-4.7@500k |
| 2026-12-15 | 21 | 0.9M | doubao-work/minimax-m4 |

**22.3M prompt tokens across 52 sessions went fully cold with gaps under five
minutes and no desktop-side change between the requests** — the same bytes
re-sent seconds apart missed the cache entirely. The timing is the provider's
load, not this machine's: bucketed by hour (`output/audit/cold-by-hour.mjs`),
the losses sit between 10:00 and 13:00 local time (45–51 requests an hour
against 3–17 the rest of the day), and the worst days are 2026-12-23/24 (the
highest-traffic days in the store). This is upstream cache eviction under
load. The desktop already keeps its prefix byte-stable on this class (the
audit finds nothing between the requests), so the honest fix is routing, not
prefix work: a route that keeps dropping warm prefixes at peak hours is a
reason to prefer its sibling for long tool loops. The truncation warning in
`context-breakdown.ts` deliberately does not fire here — it requires the
prompt to *shrink* while the sent side grows, which is the wire signature of
silent context truncation, not of a provider-side eviction.

## Output tokens: cap stops and reasoning overruns

`output/audit/output-overrun.mjs` walks the same store for the output side.
The store-wide picture is healthy — 2 of 12 488 requests stopped on `length` —
but the two that did share one cause, and the largest answers reveal two
more shapes worth naming:

- **A cap too small for the requested thinking level.** The main DeepSeek
  route (`marvis/deepseek-v4.1-flash-external`, catalog `maxTokens: 32000`)
  stopped on `length` with 30 161 of its 32 000 output tokens private
  reasoning, 53 visible characters, and its tool call cut mid-flight. Probing
  the gateway directly showed the route *executes* `max_tokens` exactly (a
  one-token request came back with `finish_reason: length`, 1 token) yet
  accepts far larger caps without complaint (65 536, 65 537 and 200 000 all
  answered `stop`). The catalog number, not the provider, was the truncator.
  `output/audit/raise-output-caps.mjs` raised the route to 65 536 with a
  backup (`models.before-output-cap-raise.json`).
- **A catalog cap the upstream does not enforce.** `trae-cn/kimi-k3.2-flash-max`
  reports a 73 473-token answer against a declared cap of 64 000, finished
  `toolUse` normally. The declaration is wrong in the harmless direction
  (Pi's `clampMaxTokensToContext` fits requests into the context window, so
  the cap only shapes the request), and the warning below does not fire
  without a `length` stop — but a cap that low could also have cut a genuine
  long answer before reasoning ever got involved, so it is left alone only
  because no evidence shows it truncating.
- **Reasoning-dominant outputs that stay under the cap.** The largest
  SenseNova answer (45 585 tokens, cap 100 000) is 99.6% reasoning with 2
  visible characters and 515 s of duration. Nothing is truncated; the cost
  and the wait are the thinking level's own bill on a route whose reasoning
  runs long. That is a routing decision, not a defect.

The desktop now makes the first shape visible the moment it happens:
`context-breakdown.ts` warns once per model and session when an answer stops
on `length` and private reasoning ate at least 60% of the output budget
(`tests/cache-controls.test.ts` holds the warning, its once-only rule, and
the refusals: a plain long answer without reasoning, and an unknown cap).
A plain cap stop without reasoning stays silent on this path — it is a
long-answer problem the reader can see whole, not a silent budget conflict.

A note for the next round: magpie regenerated `models.json` *while the
overrun work was in flight* (18:30 local, dropping all 44 declarations a
second time, hours after they were restored). The self-healing read in
`ProviderStore.listAsync()` covers this as soon as the app runs again; the
repair scripts above are ordered so the last write wins.

## Prompt-cache lifetime and warming

Pi's `CacheWarmer` stops before it schedules anything when the active model
declares no `promptCache` lifetime for the active retention tier: `start()`
answers `"cache lifetime unavailable"` and never calls `cache_warming_decision`.
Every route in this machine's catalog is OpenAI-compatible and declared no
lifetime, so warming never started and the desktop's own gate in
`context-breakdown.ts` — which asks for a warm only while a run is active, the
prompt is at least 24K tokens, and a warm costs no more than the miss it
prevents — never decided anything. That gate was written for exactly the case
the measurements below show.

**What the cache actually does here** (`output/audit/cache-report.mjs` over the
real session store: 12,484 assistant requests, 136 conversations, 1.016B prompt
tokens, 937M of them cache reads — 92.2% overall):

| idle gap before the request | requests | prompt tokens | cache hit |
| --- | ---: | ---: | ---: |
| under 60 s | 11,303 | 917M | 94.5% |
| 60 s – 5 min | 768 | 71M | 82.1% |
| 5 – 30 min | 187 | 17M | 58.1% |
| over 30 min | 90 | 7.5M | 21.8% |
| first request of a conversation | 136 | 3.8M | 14.3% |

A gap inside a run is the case warming can cover: `output/audit/within-run-gaps.mjs`
finds **196 requests with a 4–30 minute gap whose previous answer stopped on a
tool call** — 18.6M prompt tokens at a 63% hit, of which **6.9M tokens were
re-prefilled at full input price**. At the prices the catalog carries for these
routes (cache read $0.003/M against input $0.15/M) a warm costs about 2% of the
miss it prevents, so the refresh pays for itself several times over inside a
single long build or install.

A local probe of the same route (`output/audit/cache-ttl-probe.mjs`, three
byte-identical 3,974-token requests through the gateway) put 3,968 tokens back on
the cache both 25 seconds, 6 minutes and 12 minutes later — this provider keeps
an entry far longer than the five minutes the catalog now declares. The
declaration is deliberately the conservative end anyway: a route whose cache
does die at five minutes would otherwise miss before the first refresh, and a
warm costs 2% of the miss it prevents. It also means the refresh here is early
rather than late, which is the safe direction for a warm.

`ProviderStore` therefore declares `{ short: 300 }` for every model whose
`cost.cacheRead` is above zero — a route that prices cached reads is a route
that caches — and leaves a lifetime that is already on disk alone. Pi refreshes
at 90% of the declared lifetime (4.5 minutes), only while the run is active
(`continuationProbability === 1`), and idle warming stays refused by the gate,
so a conversation the reader walked away from costs nothing. The catalog on this
machine (44 of 58 routes) was updated the same way; the pre-change file is
`output/audit/models.before-cache-warming.json`, and deleting the `promptCache`
keys restores it.

**A regenerated catalog heals itself.** The prediction above came true: magpie
rewrote `models.json` and all 44 priced routes lost the declaration again —
warming returned to "cache lifetime unavailable" while the machine kept taking
4–30 minute mid-run gaps (a 223K-token Kimi request went fully cold three times
in one session). `ProviderStore.listAsync()` — the read every launch makes —
now re-declares the lifetime on priced routes that lost it, under the file's
own cross-process lock and with rollback; an explicit lifetime still wins, an
unpriced route is still left alone, and a catalog that needs nothing writes
nothing (`tests/providers.test.ts` holds all of it).

**Unpriced routes with evidence declare too, one machine at a time.** A token-plan
route carries no `cost`, so the priced rule never reaches it even when the
upstream genuinely caches. The session store is the evidence:
`output/audit/token-plan-cache-evidence.mjs` lists unpriced routes with at
least three requests that read the cache and at least a 5% overall hit — on
this machine `raccoon/sn-sensenova-6-9-flash` (684 requests, 84.7% hit),
`trae-cn/kimi-k3.2-flash-max` (174 requests, 68.4% hit) and
`sensenova-token-plan/sensenova-6.8-flash-lite` (130 requests, 84.2% hit).
`output/audit/restore-cache-declarations.mjs` wrote `{ short: 300 }` onto all
44 priced routes plus those three (backup:
`models.before-restore-cache-declarations.json`). The declaration only makes
Pi's warmer *eligible*; on an unpriced route Pi's own economics say stop, and
only the desktop's override gate — active run, ≥ 24K tokens, warm cost within
miss cost — can turn it into a warm.

**Verified:** `tests/providers.test.ts` holds the rule (a priced route gets the
lifetime, an unpriced one does not, an explicit lifetime survives an edit, and
a regenerated catalog heals on the launch's read); `pi models` reads the
edited catalog. **Not verified:** a live warm — the next run with a tool step
longer than 4.5 minutes should show `cacheRead` on the following request
instead of a full `input`; on the three evidence-backed unpriced routes the
same run should also show the desktop's override firing.

## Follow-up latency with live replies

The next run addressed the pooled first-text slowdown in the earlier
measurements below. The browser and computer tools already describe their
individual operations. The shorter capability notice keeps routing, approval
and snapshot guidance. Pi still sends the tool schemas.

For OpenAI Completions reasoning models (including DeepSeek, Kimi K3.2 Flash,
GLM, MiniMax and SenseNova routes), Pi was also replaying a completed answer's
plain `reasoning_content` at the next question. The request now keeps the
visible answer alone when the next non-hidden-notice message is a user message,
the answer stopped normally on this same model and it contains only visible
text and plain reasoning. This means a later question cannot rely on
information present only in that private reasoning. Tool rounds, incomplete
answers, opaque signatures, redacted blocks and other APIs/models keep their
original payload. The loopback fixture verifies the actual wire messages for
both DeepSeek and Kimi K3.2 Flash, then checks that `get_messages` still
includes all original reasoning and avoids duplicate persisted capability
notices. Gateway privacy settings are unchanged.

The live run used Magpie with `marvis/deepseek-v4.1-flash-external` at
`max`, a 1,024-token output budget, a reduced read schema, and synthetic
tool results. Each session
carried its own real assistant replies into both follow-ups through the
generated context hook. The first request begins with the results already
available. The HTTP timer and median conventions below apply. The local
loopback test covers the full Pi integration separately.

| About 32K input tokens, 8 pairs of three calls | Previous version | Revised version |
| --- | ---: | ---: |
| First text across all requests | 1,785 ms | 1,495 ms |
| First text on follow-ups | 1,763 ms | 1,342 ms |
| Follow-up first text, p90 | 2,213 ms | 2,360 ms |
| Gateway masking on follow-ups | 23.5 ms | 1 ms |
| First request masking | 22 ms | 25.5 ms |
| Second request uncached tokens | 32,466 | 38 |
| Three calls combined | 6,182 ms | 5,624 ms |

All 48 answers were correct. Seven pairs were faster on follow-ups. The
gateway omitted one revised follow-up masking measurement, so that median
uses 15 of 16 records. The nearest-rank p90 uses all 16 text timings in
each version. The second request reused at least 30K tokens in eight
revised runs and zero baseline runs. Cache behavior can change with
request length and provider load. An earlier 48-call trial with only the
shorter notice also saw that cache difference and reduced pooled first
text from 1,758 to 1,565 ms. The two trials ran at different times.

The two slowest revised follow-ups took 2,380 and 2,360 ms. Each spent
1 ms in masking, uploaded in at most 2 ms and missed only 40 and 39 input
tokens respectively. The gateway itself recorded first text at 2,341 and
2,319 ms. Both waits are already present at the gateway. Its route did
not separate upstream queueing from inference, so neither can be assigned
the delay on this evidence.

At 48K and 64K input tokens the model had to repeat its previous answer
and append the next word. All four revised sessions passed. In one 48K
baseline session the model requested another read instead of answering.
That session stopped at the first request. The other three matched pairs
had median follow-up first text of 2,129 and 1,587 ms respectively, and
median follow-up masking of 141 and 7 ms. The unmatched pair is excluded
from timing comparisons. These small samples do not establish a general
improvement in tail latency or performance on complex reasoning tasks.

## Earlier live measurements

These are local samples from Magpie and `marvis/deepseek-v4.1-flash-external`
at `max` with gateway masking enabled. Requests used synthetic data, fresh
session tags and alternating variant order. The timer starts at the HTTP
request. First text means the first nonblank content delta. Reasoning,
headers and tool calls do not count. Totals are medians of per-task sums
of streaming request durations, excluding file work and harness waits.
The measurements exclude Electron startup and rendering. This route does
not report separate inference time.

| Workload and metric | Before | After |
| --- | ---: | ---: |
| Long goal, first request input tokens | 51,303 | 25,907 |
| Long goal, first text | 2,629 ms | 2,535 ms |
| Long goal, second request uncached tokens | 25,765 | 88 |
| Long goal, second request duration | 3,029 ms | 2,396 ms |
| Long goal, both calls | 6,027 ms | 5,390 ms |
| Long tool history, all first-text samples pooled | 1,675 ms | 1,725 ms |
| Long tool history, third request first text | 1,462 ms | 1,304 ms |
| Long tool history, three calls | 6,357 ms | 6,047 ms |

The goal test ran eight pairs through the generated context hook with
an output budget of 1,024 tokens per call in both variants. Each
task required a visible word from 1,550 rows, a read of a controlled file,
and both the word and the file code in a successful finish tool call.
All 16 tasks passed. Six pairs finished sooner, and only four had faster
first text. Median upload completion fell from 10.3 to 4.3 ms on the first
call. The gateway logged its first text at 2,446 and 2,366 ms respectively.
Masking took a median of 60 and 56 ms, with one optimized request spending
1,689 ms in masking. This variability makes a first-text gain uncertain.

The tool-history test replayed synthetic Pi messages with a reduced tool
schema, a 512-token output budget and about 32,450 input tokens in five
pairs. Three pairs finished sooner. All 30 responses matched
the expected word. The second request still missed the cache in both
variants. On the third request median uncached input fell from 1,763 tokens
to 100. First-text latency varied in both directions.

Two separate trials informed the choice. Moving the notice ahead of the
first user prompt slowed a growing conversation in three pairs. Placing a
short reminder after the objective missed the required read in two of five
tasks. Both variants were discarded. The final goal trial includes reruns
of those two cases. These timings are observations, not performance gates.

## Ordinary conversations and idle resumes

Run `node scripts/perf/first-chat-startup.mjs --prefix --resume --warm`.
The bundled CLI stops after a long tool turn, then fresh supervisors
resume the same file with a different Pi package directory and finally
the original one. Both follow-ups must preserve the preceding messages
and tools. Each move adds one system update with the new documentation
paths at that turn, leaving the previous updates in place. The mock provider also
checks that active warming stops once the conversation becomes idle.

On Magpie's `marvis/deepseek-v4.1-flash-external` chat completions route,
Pi folds a documentation directory change into the first system message.
The desktop provider hook keeps the original paths in that message and
puts the new ones in a system update at the actual turn boundary. It checks
the active branch, the documentation template and the adjacent answer and
question for each change. Only consecutive changes confined to documentation
paths are replayed. Earlier rules remain in the system message. Ambiguous
or out-of-order matches, compaction across
the matched history and simultaneous instruction or tool changes leave
Pi's request intact. The session file is unchanged.

### Live gateway measurements

Three pairs per scenario used independent synthetic ledgers of about
25.5K, 34.5K and 47.5K input tokens, streamed at max effort. Cache share
is total provider cache reads divided by total input tokens. First text is
the median time from sending the request to the first visible text delta.
The measurements cover the local gateway and model. They exclude UI paint.

| Documentation path change | Original cache share | Updated cache share | Original first text | Updated first text |
|---|---:|---:|---:|---:|
| First question after a short gap (18–49 s) | 0% | 99.41% | 2,583 ms | 1,868 ms |
| First question after 365–392 s idle | 0% | 99.42% | 3,082 ms | 1,738 ms |
| All three follow-ups, both scenarios | 66.46% | 99.58% | 2,022 ms | 1,868 ms |
| All four turns including cold starts, both scenarios | 49.86% | 74.77% | 2,211 ms | 1,920 ms |

All 48 answers returned the expected ledger word or current path. The idle
trial used a prototype. The short-gap trial used the provider hook before
support for earlier rule changes was added. An offline comparison verified
equivalent payloads for these fixtures with the final hook. Build and
test activity overlapped some measurements. One control
request took 14.28 s to first text and remains in the sample.

With unchanged paths, another six conversations each asked five ledger
questions. Three used one extra one-token refresh 270 s after turn three.
After at least 365 s the first resumed questions hit 108,032 cached tokens
in each group (99.80% in both). Median first text was 1,998 ms without
refresh and 1,804 ms with refresh. The three extra requests used 108,193
input tokens. This small trial does not justify recurring idle requests.
Without refresh the 12 follow-ups hit 99.77% by input volume.

The mix of conversations strongly affects the total. Pooling the same
15 unchanged, unrefreshed samples with each set of 24 path-change samples
gives 61.43% and 76.72% including cold starts. This deliberately overweights
relocations. It cannot predict a production-wide gain or cache survival
after longer idle periods.

### Follow-up check with earlier rule changes

In three more pairs the session had a previous rule and directory change
before the measured relocation. The final hook kept the current rule in the
first message. The first path question hit 107,264 of 107,970 input tokens
(99.35%) versus 0 of 107,601. Median first text fell from 2,973 to 1,818 ms.
Across all nine calls in each group, median completion time rose from
3,350 to 4,013 ms. One optimized 34.7K-token request spent the entire
1,024-token output limit reasoning and produced no text on the rule question.
The other 17 responses passed. Repeating both sides at that length with a
4,096-token output limit returned all six expected answers. These trials
are separate from the mixture above. All 105 measurements, including the
empty answer and the three experimental refreshes, matched their gateway
usage records by response ID.

## Returning to a focused composer

The supervisor retires an idle Pi process after ten minutes. The input
may still have focus at that point, so the next edit can arrive without
another focus event. On a clean stop of a previously ready, settled
conversation the store marks its exact ready status in a WeakSet. The next
nonempty edit or IME composition start can use the same local prewarm
as focus. Any ensure consumes the mark. No timer, draft contents or extra
inference request is needed. A fast send still joins an outstanding start.

In an isolated Electron build, the test explicitly stopped the bundled
Pi process while leaving the textarea focused. Each pair used the same
2.2 s typing interval. The control disabled only the new input trigger.
Six sends to an immediate loopback provider gave median send-to-text
times of 564 ms with the trigger disabled and 92 ms enabled.

A second run used three pairs of independent live Magpie conversations
with 25K, 34K and 47K tokens, left untouched for 927–935 s. A loopback
relay received Pi's request and sent only the corresponding synthetic
ledger and test question upstream, streaming the real model's visible
text back to Pi. This keeps local tools, paths and project data out of the
test. The time ends at Electron's first text event, before screen paint.

| Median in three pairs | Input trigger disabled | Enabled |
|---|---:|---:|
| Send to relay arrival | 577 ms | 81 ms |
| Relay to first visible model text | 1,378 ms | 1,356 ms |
| Send to first text event in Electron | 1,989 ms | 1,456 ms |

All six answers were correct. Each send made one request, with none during
typing. The three enabled samples were faster by 561, 535 and 430 ms.
Most of this saving came from overlapping local startup with typing.
An immediate paste and send leaves less time for that overlap.

## Longer idle intervals and repeated directory changes

The gateway trial used the same Magpie Flash model at max effort with a
4,096-token output budget. Each of the three requested intervals had nine
independent sessions. Each session used a synthetic 25K, 34K or 47K token
ledger, two initial questions and three more after the idle gap. The first
resumed question checked the current documentation path. The next two
checked different ledger entries. No requests refreshed an idle session.
The gap starts after the second answer. It ranged from 900–916 s, 1,800–1,803 s
and 3,600–3,601 s respectively, rounded outward.

The ordinary sessions kept a fixed directory. In both relocation groups
the directory changed from A to B for turn two and back to A for turn
three. The control was the previous single-change hook. The updated hook
keeps both updates in their original order. The gateway harness applied the
generated hooks to synthetic branch entries. These measurements exclude
Pi startup and painting. Each cell gives token-weighted cache share and
median time to first visible text on the **first resumed question**.

| Idle gap | Ordinary | Relocation control | Relocation updated |
|---|---:|---:|---:|
| 15 min | 99.74% / 1,400 ms | 0% / 2,118 ms | 99.44% / 3,095 ms |
| 30 min | 99.75% / 1,322 ms | 0% / 1,818 ms | 99.43% / 1,634 ms |
| 60 min | 99.74% / 1,757 ms | 0% / 2,181 ms | 99.41% / 1,502 ms |

Across the nine matched relocation cases per arm, first text went from
2,061 to 1,670 ms. The 15-minute group was slower with the change.
Across all three resumed questions the relocation groups were close in
latency (1,566 and 1,559 ms), with 66.47% and 99.59% cache share.

For an equal mix, pooling the same nine ordinary sessions with each set of
nine relocation sessions gives the following measurements. This deliberately
overrepresents directory changes and does not estimate the production mix.

| Sample per arm | Cache share before | Cache share after | First text before | First text after |
|---|---:|---:|---:|---:|
| 90 requests, cold starts included | 69.79% | 79.78% | 1,681 ms | 1,647 ms |
| 54 requests after idle | 83.04% | 99.63% | 1,487 ms | 1,466 ms |
| 18 first requests after idle | 49.79% | 99.58% | 1,787 ms | 1,484 ms |

The first runner stopped after the 15-minute group. The 30- and 60-minute
sessions were started fresh. The original 18 longer sessions were resumed
separately after 14,400–14,437 s, outside the tables. All 18 first requests
missed completely, including those with unchanged history. The next 36
requests reached 99.66% cache share. This does not establish a provider TTL.
All 225 gateway responses matched their usage records by ID and returned
the expected answer. The separate Electron test above used six more
independent sessions with two real requests each.

## Incremental history checks before a request

The task extension now reads the recorded memory addendum and the latest
hidden notices in one pass. The provider extension tracks docs path changes
separately. Each reader remembers one branch tip. A repeat at the same tip
reuses the result. An append follows at most 32 parent links back to that
exact object and processes the added entries in order. A rewind, changed
manager, reloaded entries, changed task mode or longer gap triggers a full
read. The provider still checks any relocation against each outgoing payload.
The tests in `task-modes.test.ts` and `providers.test.ts` count full reads and
check the resulting messages across these transitions.

Local measurements used the generated extensions with Pi's in-memory
SessionManager and synthetic entries, with no docs relocation. After the
initial scan, each pair appended two entries, invoked both startup and
provider checks, then repeated only the provider check at the same tip.
Full branch reads per pair fell from four to zero. The table shows
microseconds per invocation, using the median of seven batch medians
(20 warmup pairs and 51 timed pairs each, alternating version order).

| Starting entries | New turn before | New turn after | Repeat before | Repeat after |
|---:|---:|---:|---:|---:|
| 1,000 | 82.7 | 1.9 | 26.9 | 0.3 |
| 10,000 | 995.5 | 3.3 | 328.5 | 0.3 |
| 25,000 | 3,562.3 | 8.1 | 1,184.3 | 0.4 |
| 50,000 | 9,362.9 | 11.5 | 3,133.2 | 0.3 |

Sub-microsecond timings are sensitive to timer resolution and JIT warmup.
A separate tight loop at 25,000 entries measured 1,205 µs versus 0.020 µs
per repeat (15 batches of 64 old or 4,096 new calls). That loop has no
intervening turns. Use the paired measurements above for the request checks.
Neither measurement includes a network call or a generated answer.

The live comparison used DeepSeek V4.1 Flash through the local gateway at
max effort. Each version ran three five-turn conversations at about 25k,
35k and 47k input tokens per experiment. The first experiment exercised the
provider check alone. The second also ran the task prompt checks and verified
that the hidden notice appeared once. All 60 verification words were correct
and each response matched gateway usage by ID. First text is the median
from HTTP request start, after local checks. Cache share is the fraction
of input tokens served from cache.

| Experiment | Requests per version | First text before → after | Cache share before → after |
|---|---:|---:|---:|
| Provider check only | 15 | 1,427 → 1,361 ms | 79.764% → 79.787% |
| Both checks | 15 | 1,393 → 1,412 ms | 79.825% → 79.825% |
| Both experiments, follow-ups only | 24 | 1,372 → 1,366 ms | 99.718% → 99.732% |

The two experiments moved in opposite directions on latency. These data
show no consistent improvement in gateway or model response time.
