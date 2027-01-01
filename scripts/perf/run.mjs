/**
 * The performance gate.
 *
 * Each check is deterministic enough to run on a shared machine: a structural
 * assertion where one is possible, and a generous budget where a number is
 * the only thing to measure. The budgets sit well above the measured
 * baseline (see docs/performance-baseline.md) so that a busy runner does not
 * fail the build — but far below the shape of a real regression, so a
 * reintroduced quadratic does.
 *
 *   node scripts/perf/run.mjs
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * The budgets, with the baseline each one was measured against.
 *
 * A budget is a ceiling, not a target: the point is to catch a regression,
 * not to make the numbers pretty.
 */
const CHECKS = [
  {
    name: 'entry-graph',
    script: 'entry-graph.mjs',
    budget: 'no heavy library in the first screen\'s wait, and its whole static graph inside the entries\' budgets',
    check: (data) => {
      const entries = Array.isArray(data) ? data : [data]
      const leaked = entries.flatMap((entry) => entry.staticallyReachable ?? [])
      if (leaked.length > 0) return `statically reachable: ${leaked.join(', ')}`
      // The list above can only name a library it already knows. Every entry
      // that bundles reports its whole static graph, and over its budget the
      // instrument itself exits non-zero — this holds that the number is there
      // at all, so a missing measurement cannot read as a pass.
      const measured = entries.filter((entry) => !entry.skipped)
      if (measured.some((entry) => typeof entry.graphKb !== 'number')) {
        return 'an entry reported no static graph size'
      }
      return null
    },
    describe: (data) => {
      const entries = Array.isArray(data) ? data : [data]
      const skipped = entries.filter((entry) => entry.skipped).map((entry) => entry.entry)
      const sizes = entries
        .filter((entry) => !entry.skipped)
        .map((entry) => `${entry.entry} ${entry.graphKb} KB`)
        .join(', ')
      if (skipped.length > 0) return `${sizes}; ${skipped.join(', ')} skipped: it does not bundle`
      return sizes
    }
  },
  {
    name: 'store-update',
    script: 'store-update.mjs',
    budget: '120 ns per transcript item, at the longest transcript',
    baseline: '8 ns',
    check: (data) => {
      // Only the longest transcript shows the marginal cost: a short one is
      // mostly the fixed overhead of the update itself, and a quadratic
      // regression shows up as the long transcript costing far more per item
      // than the short one.
      const longest = data.readings.reduce((best, reading) =>
        reading.items > best.items ? reading : best
      )
      return longest.perItemNs <= 120 ? null : `${longest.perItemNs} ns per item at ${longest.items} items`
    }
  },
  {
    name: 'session-selectors',
    script: 'session-selectors.mjs',
    budget: 'no scans for indexed lookups, at most 24 file reads for the tray, no deliverable rebuilds on child progress',
    check: (data) => {
      if (data.lookupReads !== 0) return `${data.lookupReads} file reads for two lookups`
      for (const sample of data.progress) {
        if (sample.rebuilds !== 0) return `${sample.rebuilds} rebuilds for ${sample.files} deliverables`
      }
      return data.trayReads <= 24 ? null : `${data.trayReads} file reads for the tray`
    }
  },
  {
    name: 'task-registry',
    script: 'task-registry.mjs',
    budget: 'unchanged conversations reuse their records, one changed thread rebuilds one, Recent is 3 and the index is bounded at 500',
    baseline: 'warm projection of 300 conversations under 5 ms',
    check: (data) => {
      if (!data.sameReferences) return 'a second projection rebuilt records for unchanged conversations'
      if (!data.onlyOneRebuilt) return 'changing one conversation rebuilt another'
      if (data.recentPerThread !== 3) return `${data.recentPerThread} Recent rows`
      if (data.indexLength !== 500 || data.indexBound !== 7) {
        return `index bounds ${data.indexLength}/${data.indexBound}`
      }
      return data.warmMs <= 20 ? null : `${data.warmMs} ms warm projection`
    }
  },
  {
    name: 'extension-writes',
    script: 'extension-writes.mjs',
    budget: '60 ms to write the six per-process extension files',
    baseline: '15 ms',
    check: (data) => (data.medianMs <= 100 ? null : `${data.medianMs} ms`)
  },
  {
    name: 'managed-packages',
    script: 'managed-packages.mjs',
    budget:
      'the Extensions page builds its listing once: a second open inside the window reads nothing of the profile (a trusted one still proves its project boundary with one realpath and one stat), a management action and another trusted project each make it read again, an untrusted listing is the same answer for every folder, and the kept answer is the same rows',
    baseline:
      'a 40-package profile: a trusted first open 1 959 file calls in 138 ms, the second 2 calls in 0.15 ms (its boundary proof, none of the listing); an untrusted open 1 952 calls in 117 ms, a second folder 0 calls; an enable/disable and another trusted project each build again',
    check: (data) => {
      if (!data.first || !data.again) return 'the Extensions listing did not run'
      if (data.sameRows !== true) return 'the kept listing answered different rows'
      // The count is the contract: an open that reads the profile again is the
      // work the kept listing exists to remove, and it does not depend on how
      // busy the runner is.
      if (!(data.first.fsCalls > 0)) return 'the first open made no file call at all'
      // A trusted open proves its project boundary before the cache is consulted
      // — one `realpath` and one `lstat` — so the ceiling is those two.
      if (!(data.again.fsCalls <= 2)) {
        return `the second open made ${data.again.fsCalls} file calls inside the window`
      }
      if (!(data.invalidated?.fsCalls > 0)) {
        return 'a management action did not drop the kept listing'
      }
      if (!(data.anotherProject?.fsCalls > 0)) {
        return "another project was answered from the previous project's listing"
      }
      if (!(data.untrusted?.fsCalls > 0)) return 'an untrusted listing was answered from a trusted one'
      return data.untrustedAgain?.fsCalls === 0
        ? null
        : `a second untrusted folder made ${data.untrustedAgain?.fsCalls} file calls`
    },
    describe: (data) =>
      [
        data.first ? `first open ${data.first.fsCalls} file calls in ${data.first.ms} ms` : '',
        data.again ? `again ${data.again.fsCalls} calls in ${data.again.ms} ms` : '',
        data.invalidated ? `after an action ${data.invalidated.fsCalls} calls` : '',
        data.anotherProject ? `another project ${data.anotherProject.fsCalls} calls` : '',
        data.untrustedAgain ? `an untrusted folder ${data.untrustedAgain.fsCalls} calls` : ''
      ]
        .filter(Boolean)
        .join('; ')
  },
  {
    name: 'first-chat-startup',
    script: 'first-chat-startup.mjs',
    budget: 'first-conversation standby claim starts zero Pi processes, answers get_state, stays under 5 ms through IPC (2 ms in supervisor), claims a memory-rich store under 2 ms, and is at least 200x/500x faster than cold spawn',
    baseline: '~585 ms cold vs ~0.18-0.24 ms standby IPC (~2500-3500x), ~0.08-0.10 ms supervisor (~6000x), and ~0.38 ms with a 200-entry memory store (the summary cache; a re-render would cost ~1 ms)',
    check: (data) => {
      if (data.spawnsDuringEnsure !== 0) {
        return `standby claim spawned ${data.spawnsDuringEnsure} Pi process(es)`
      }
      if (data.verifiedRealState !== true) {
        return 'claimed standby runtime did not answer get_state'
      }
      if (!(data.standbyIpcMedianMs <= 5)) {
        return `${data.standbyIpcMedianMs} ms median standby IPC ensure`
      }
      if (!(data.standbySupervisorMedianMs <= 2)) {
        return `${data.standbySupervisorMedianMs} ms median standby supervisor claim`
      }
      if (data.standbyMemoryIpcMedianMs !== undefined && !(data.standbyMemoryIpcMedianMs <= 2)) {
        return `${data.standbyMemoryIpcMedianMs} ms median memory-rich standby IPC ensure (summary cache missed?)`
      }
      if (!(data.ipcSpeedup >= 200)) {
        return `${data.ipcSpeedup}x IPC speedup (cold ${data.coldMedianMs} ms / standby ${data.standbyIpcMedianMs} ms)`
      }
      if (!(data.supervisorSpeedup >= 500)) {
        return `${data.supervisorSpeedup}x supervisor speedup (cold ${data.coldMedianMs} ms / standby ${data.standbySupervisorMedianMs} ms)`
      }
      return null
    },
    describe: (data) =>
      `cold ${data.coldMedianMs} ms vs standby IPC ${data.standbyIpcMedianMs} ms (${data.ipcSpeedup}x) / supervisor ${data.standbySupervisorMedianMs} ms (${data.supervisorSpeedup}x) / memory-rich ${data.standbyMemoryIpcMedianMs ?? 'n/a'} ms (${data.memoryIpcSpeedup ?? 'n/a'}x)`
  },
  {
    name: 'storage-walk',
    script: 'storage-walk.mjs',
    budget: 'the storage walk keeps at least 8 file stats in flight and counts exactly the bytes it was given',
    baseline: 'one stat at a time (a peak of 1) before the pool',
    check: (data) => {
      // A count first: the pool is the mechanism, and it does not move with the
      // runner's load. A reintroduced serial walk reads a peak of 1.
      if (!(data.peakInFlight >= 8)) return `${data.peakInFlight} stats in flight at the peak`
      return data.exact ? null : `the report does not match the fixture: ${data.mismatch}`
    }
  },
  {
    name: 'computer-use',
    script: 'computer-use.mjs',
    budget: 'one helper handles the run, window enumeration stays under 10 ms and at least 200x faster than starting a process per call, and a screenshot stays under 1.2 s with a JPEG image',
    check: (data) => {
      if (data.skipped) return null
      // A count first: the helper is the mechanism, and it does not move with
      // the runner's load. A reintroduced per-call spawn reads `actions`.
      if (data.spawns !== 1) {
        return `${data.spawns} PowerShell helpers for ${data.actions} actions`
      }
      if (!(data.warm.listWindowsMedianMs <= 10)) {
        return `${data.warm.listWindowsMedianMs} ms per window list`
      }
      if (!(data.windowListRatio >= 200)) {
        return `${Math.round(data.windowListRatio)}x between a one-shot window list and a warm one`
      }
      if (data.screenshots.available) {
        // The capture is GDI's screen blit plus one JPEG of the scaled desktop,
        // and its cost is the environment's: 46-54 ms on a quiet 1280x800
        // screen, 411-567 ms on a desktop that is bigger or busier (this
        // machine reads the latter). The ceiling is what a per-call process
        // start would cost — the first call, one-shot, is 1.3-1.8 s — and the
        // exact count of processes is held by `spawns` above, so a busy desktop
        // must not turn the gate red.
        if (!(data.screenshots.medianMs <= 1_200)) return `${data.screenshots.medianMs} ms per screenshot`
        if (data.screenshots.mimeType !== 'image/jpeg') {
          return `the screenshot is ${data.screenshots.mimeType}, not JPEG`
        }
        if (!(data.screenshots.chars > 0)) return 'the screenshot carried no image'
      }
      return null
    },
    describe: (data) => {
      if (data.skipped) return data.reason ?? 'skipped'
      const shot = data.screenshots.available
        ? `screenshot ${data.screenshots.medianMs} ms, ${Math.round((data.screenshots.chars ?? 0) / 1024)} KB base64`
        : `screenshot unavailable: ${data.screenshots.reason}`
      return [
        `window list ${data.fresh.medianMs} ms one-shot and ${data.warm.listWindowsMedianMs} ms warm (${data.windowListRatio}x)`,
        `first call ${data.coldMs} ms`,
        shot
      ].join(', ')
    }
  },
  {
    name: 'draft-parse',
    script: 'draft-parse.mjs',
    budget: '25 ms for a 2.9 MB snapshot',
    baseline: '3 ms',
    check: (data) => {
      const heavy = data.find((reading) => reading.name === 'heavy')
      if (!heavy) return 'the heavy snapshot did not run'
      return heavy.coldMs <= 25 ? null : `${heavy.coldMs} ms`
    }
  },
  {
    name: 'format-clock',
    script: 'format-clock.mjs',
    budget: '12 us per clock and 10x on a settings page, with the formatters built once',
    baseline: '3.7-4.5 us cached (141 us when each call built its own); 3 formatters and 36x for 607 rows',
    check: (data) => {
      if (data.mismatches > 0) return `${data.mismatches} readings changed`
      // A revert to `toLocale*` builds none through this binding — the cost
      // is inside the spec call — so a zero means the cache is gone, not that
      // it is faster.
      if (data.formattersBuilt < 1 || data.formattersBuilt > 12) {
        return `${data.formattersBuilt} formatters built`
      }
      if (data.perCallUs > 12) return `${data.perCallUs} us per call`
      // A settings page's worth of rows, the shape the components used to run:
      // one cached formatter per locale and shape against one per value.
      const rows = data.rows
      if (!rows) return 'the rows pass did not run'
      if (rows.formattersBuilt > 4) return `${rows.formattersBuilt} formatters for ${rows.values} rows`
      return rows.ratio >= 10 ? null : `${rows.ratio}x on ${rows.values} rows`
    }
  },
  {
    name: 'memory-store',
    script: 'memory-store.mjs',
    budget: 'a settled turn lists no rollout folder and creates no folder it already has; a rewrite costs no stat per note, an extraction that found nothing writes only its note, the learning record is compact JSON, and no commit or skip reads or writes it — a revision mark is one journal line',
    baseline: '0 folder listings and 7 sync stats plus 1 async stat per rewrite (206 before) on a mature 4.5 MB folder; 1 file and 0 folders for an empty commit; 205 KB of learning record against 289 KB pretty-printed; 0 record reads and 0 record writes for a committing turn (1 and 1 before; 25.5 ms -> 14.3), 0 reads for the settled turn (8-10 ms against 17.7) and 0 for a skip (14.4 ms -> 5-6), with a 0.5 KB journal',
    check: (data) => {
      const rewrite = data.rows.find((row) => row.label === 'note rewrite, again')
      if (!rewrite) return 'the measured calls did not run'
      // A skip — a short conversation is skipped on every turn — is one journal
      // line too, not a parse of the record for a generation and an attempt count.
      const skip = data.rows.find((row) => row.label === 'markProcessed')
      if (!skip) return 'the skip call did not run'
      if (skip.ledgerReads !== 0) return `a skip parsed the learning record ${skip.ledgerReads} times`
      if (skip.journalAppends !== 1) return `a skip appended ${skip.journalAppends} journal lines`
      // A rewrite cannot add a note, so the folder is not listed — which is
      // what the 200-stat walk used to cost.
      if (rewrite.rolloutListings !== 0) return `a note rewrite listed the rollout folder ${rewrite.rolloutListings} time(s)`
      if (rewrite.stats > 20) return `${rewrite.stats} stats to rewrite one note`
      // A rewrite's one async stat is the note's own size, read to keep the
      // folder's running total honest. The prune's walk is the shape this
      // refuses — it costs ~200 of them, and the fixture is a mature folder
      // (200 notes of 22 000 characters, 4.5 MB) where it used to fire on every
      // turn because the recheck sat at half the budget.
      if (rewrite.asyncStats > 2) {
        return `${rewrite.asyncStats} async stats to rewrite one note (the prune walks the folder)`
      }
      // A hang net, not a target: a quiet run of this call is 14-15 ms, and it
      // read 134 ms on a runner that had just reinstalled `node_modules`, so a
      // ceiling in the low hundreds of milliseconds can only catch a call that
      // stopped returning. The counts above are what hold the shape — a whole
      // folder walk costs 200 stats and shows up there first.
      if (rewrite.ms > 400) return `${rewrite.ms} ms to rewrite one note`
      // A turn that learned something writes the memory list and the note; the
      // learning record is written by the fold, not by the turn.
      if (rewrite.ledgerReads !== 0) {
        return `a committing turn parsed the learning record ${rewrite.ledgerReads} times`
      }
      // The record is parsed and written whole whenever it is written (a fold, a
      // turn that learned something, a clear), so its bytes are still a cost:
      // 289 KB pretty-printed, 205 KB compact.
      if (!(data.ledgerKbWritten <= 230)) {
        return `the learning record is ${data.ledgerKbWritten} KB (289 before the compact format)`
      }
      if (!(data.journalKb <= 2)) {
        return `the revision journal is ${data.journalKb} KB for a handful of marks`
      }
      // The common settled turn found nothing durable: it records that in its
      // note and leaves the memory list and its summary untouched, and it does
      // not create folders that already exist. Counts, not milliseconds.
      const empty = data.rows.find((row) => row.label === 'empty commit, again')
      if (!empty) return 'the empty commit did not run'
      if (empty.writes !== 1) return `an empty commit wrote ${empty.writes} files`
      if (empty.renames !== 1) return `an empty commit renamed ${empty.renames} files`
      if (empty.mkdirs !== 0) return `an empty commit created ${empty.mkdirs} folders`
      if (empty.ledgerReads !== 0) {
        return `an empty commit parsed the learning record ${empty.ledgerReads} times`
      }
      // A settled turn as the service runs it: the note and one journal line,
      // with the record left alone until a turn that learns something folds it.
      const settled = data.rows.find((row) => row.label === 'settled turn, one transaction')
      if (!settled) return 'the merged settled turn did not run'
      // The common settled turn found nothing durable: it writes its note and
      // appends one mark, and it neither reads nor rewrites the 205 KB record.
      // Counts again — the record's parse was most of the turn on this machine.
      if (settled.ledgerReads !== 0) {
        return `a settled turn parsed the learning record ${settled.ledgerReads} times`
      }
      if (settled.recordWrites !== 0) {
        return `a settled turn wrote the learning record ${settled.recordWrites} times`
      }
      if (settled.journalAppends !== 1) {
        return `a settled turn appended ${settled.journalAppends} journal lines`
      }
      if (data.settledMarked !== true) return 'the settled turn committed without recording its revision'
      return null
    }
  },
  {
    name: 'timing-store',
    script: 'timing-store.mjs',
    budget: 'an answer appends a journal line rather than rewriting the union, the union keeps only the entries the renderer can read, and quit folds the journal in',
    baseline: 'a batch writes 0 payload bytes and one 207-byte journal line; a 3.8 MB union loads capped at 128 entries a field a session; a restart applies the line; quit writes 1.28 MB of payload and drops the journal',
    check: (data) => {
      if (!data) return 'the measurement did not run'
      // The cap first: an uncapped union is what the launch transfers, and it
      // must keep all seeded sessions and the newest `cap` entries per field.
      if (data.load?.sessions !== data.seeded?.sessions) {
        return `the union loaded ${data.load?.sessions} sessions (expected ${data.seeded?.sessions})`
      }
      if (!(data.load?.entriesPerFieldAfterLoad > 0 && data.load?.entriesPerFieldAfterLoad <= data.cap)) {
        return `the union kept ${data.load?.entriesPerFieldAfterLoad} entries a field (cap ${data.cap})`
      }
      if (data.load?.smallestPerFieldAfterLoad !== data.cap) {
        return `the union kept as few as ${data.load?.smallestPerFieldAfterLoad} entries a field (expected ${data.cap})`
      }
      if (data.load?.keptNewest !== true) {
        return `the union did not retain the newest ${data.cap} entries (retained id-${data.load?.minRetainedIndex}..id-${data.load?.maxRetainedIndex})`
      }
      // A batch is a journal line, not a payload write.
      if (data.batch?.payloadBytes !== 0) return `a batch rewrote ${data.batch?.payloadBytes} bytes of the payload`
      if (!(data.batch?.journalBytes > 0 && data.batch?.journalBytes < 4096)) {
        return `a batch journalled ${data.batch?.journalBytes} bytes`
      }
      if (data.restart?.hasSample !== true) return 'a restart did not apply the journal'
      if (!(data.fold?.payloadBytes > 0)) return 'quit wrote no payload'
      if (data.fold?.journalLeft !== false) return 'the journal survived the fold'
      return null
    },
    describe: (data) =>
      `a batch: ${data.batch?.journalBytes} journal bytes and no payload write; the union capped at ` +
      `${data.load?.entriesPerFieldAfterLoad} entries a field; quit folded ${Math.round((data.fold?.payloadBytes ?? 0) / 1024)} KB`
  },
  {
    name: 'settings-write',
    script: 'settings-write.mjs',
    budget: 'a burst of conversation switches writes the settings file zero times, and one flush after it writes once with every switch in it',
    baseline: '24 switches: 24 writes and 24 renames (341.6 ms) -> 0 writes (0.23 ms) and one flush (1 write, 13.9 ms), every hint saved',
    check: (data) => {
      if (!data) return 'the measurement did not run'
      // Counts first: a settings write is a lock, a temporary file and a
      // rename, and the burst is memory work only.
      if (data.patch?.writes !== data.switches) {
        return `the patch path wrote ${data.patch?.writes} files for ${data.switches} switches`
      }
      if (data.burst?.writes !== 0) return `the burst wrote the settings file ${data.burst?.writes} times`
      if (data.burst?.renames !== 0) return `the burst renamed the settings file ${data.burst?.renames} times`
      if (data.flush?.writes !== 1) return `the flush wrote ${data.flush?.writes} files`
      if (data.savedEveryHint !== true) return 'a switch was missing from the file after the flush'
      // A floor with a wide margin: a regression that writes once per switch is
      // caught by the counts above, and this catches one that writes rarely.
      if (!(data.burstSpeedupX >= 50)) {
        return `the burst was only ${data.burstSpeedupX}x cheaper than a write a switch`
      }
      return null
    },
    describe: (data) =>
      `${data.switches} switches: ${data.patch?.writes} writes (${data.patch?.ms} ms) -> 0 (${data.burst?.ms} ms) ` +
      `with one flush (${data.flush?.ms} ms), every hint saved`
  },
  {
    name: 'subagent-projection',
    script: 'subagent-projection.mjs',
    budget: 'one child update keeps every row but the one that changed, and the turns those rows belong to',
    baseline: '239 of 240 rows and 59 of 60 turns kept, 1 turn rebuilt (all 60 before); 99 turns rebuilt over 40 updates against 2 400',
    check: (data) => {
      const one = data.oneUpdate
      if (!one) return 'the measured update did not run'
      // The last row is the reply being written; everything before it is the
      // same message parsed again, and must keep the object it had.
      if (one.itemsKept < data.items - 1) return `${one.itemsKept} of ${data.items} rows kept`
      if (one.turnsKept < data.turns - 1) return `${one.turnsKept} of ${data.turns} turns kept`
      if (one.turnsRebuilt > 1) return `${one.turnsRebuilt} turns rebuilt by one row`
      const sequence = data.sequence?.withReuse
      if (!sequence) return 'the run did not run'
      // A run of updates is where the O(n²) lived: a broken reuse rebuilds every
      // turn on every update again.
      const cap = data.sequence.withoutReuse.turnsRebuilt / 20
      if (sequence.turnsRebuilt > cap) {
        return `${sequence.turnsRebuilt} turns rebuilt over ${data.updates} updates against a cap of ${Math.round(cap)}`
      }
      return null
    }
  },
  {
    name: 'streaming-markdown',
    script: 'streaming-markdown.mjs',
    budget: 'the split shape stays at least 2.5x cheaper than a whole-answer re-parse',
    baseline: '4.75x',
    check: (data) => {
      const longest = data[data.length - 1]
      if (!longest || longest.ratio === undefined) return 'the ratio did not run'
      return longest.ratio >= 2.5 ? null : `${longest.ratio}x`
    }
  },
  {
    name: 'thinking-split',
    script: 'thinking-split.mjs',
    budget:
      'a streamed thinking stretch splits incrementally: at least 6x cheaper than re-splitting the whole visible prefix every frame, and identical to one fresh split at the end',
    baseline: '17.75x at ≈22 200 characters (4.49x at 2 800), each shape read as the fastest of five runs, frozen steps never change',
    check: (data) => {
      const longest = data[data.length - 1]
      if (!longest || longest.ratio === undefined) return 'the ratio did not run'
      if (!longest.equal) return 'the incremental split diverged from a fresh split'
      if (!longest.stable) return 'a frozen step changed while the stretch grew'
      return longest.ratio >= 6 ? null : `${longest.ratio}x`
    }
  },
  {
    name: 'markdown-cache',
    script: 'markdown-cache.mjs',
    budget: 'a remount reuses every parsed answer; a first paint parses each one once',
    baseline: '400 answers: 400 parses cold, 0 parses warm',
    check: (data) => {
      const cold = data.rows?.find((row) => row.label.startsWith('cold'))
      const warm = data.rows?.find((row) => row.label.startsWith('warm'))
      const reference = data.rows?.find((row) => row.label.startsWith('react-markdown'))
      if (!cold || !warm || !reference) return 'a pass did not run'
      if (cold.parses !== data.answers) return `the first paint parsed ${cold.parses} of ${data.answers}`
      if (cold.hits !== 0) return 'the first paint already had trees to reuse'
      if (warm.parses !== 0) return `the remount parsed ${warm.parses} answers again`
      if (warm.hits !== data.answers) return `the remount reused ${warm.hits} of ${data.answers}`
      if (reference.parses !== data.answers) return 'react-markdown did not parse every answer'
      if (warm.ms > cold.ms) return `the remount cost ${warm.ms} ms against the first paint's ${cold.ms} ms`
      return null
    }
  },
  {
    name: 'session-read',
    script: 'session-read.mjs',
    budget: '400 ms to read an 8 MB conversation',
    baseline: '141 ms',
    check: (data) => {
      const eight = data.find((reading) => reading.megabytes === 8)
      if (!eight) return 'the 8 MB case did not run'
      if (eight.coldMs > 400) return `${eight.coldMs} ms`
      // A read after Pi appended a turn extends the projection instead of
      // reading the file again: a count, not a time.
      if (eight.readsAfterAppend !== eight.readsBeforeAppend) {
        return 'the read after the append read the file again'
      }
      return null
    }
  },
  {
    name: 'remote-stream',
    script: 'remote-stream.mjs',
    budget: '400 ms to render a 5.6 KB growing answer whole, on the phone',
    baseline: '102 ms',
    check: (data) => {
      const longest = data[data.length - 1]
      if (!longest || longest.wholeText === undefined) return 'the phone case did not run'
      return longest.wholeText.renderMs <= 400 ? null : `${longest.wholeText.renderMs} ms`
    }
  },
  {
    name: 'phone-cache',
    script: 'remote-cache.mjs',
    budget: 'a 60-frame burst saves the phone transcript once, at least 20x cheaper than writing every frame',
    baseline: '1 write, 0.4 ms against 27–37 ms and 8.3 MB written at 138 KB (78–86x)',
    check: (data) => {
      const stored = data.stored
      if (!stored) return 'the under-cap burst did not run'
      // A count first: the cache is written once per burst, whatever the
      // machine's load. The ratio is the backup for a busier shape.
      if (stored.now.writes !== 1) return `${stored.now.writes} writes for one burst`
      return stored.ratio >= 20 ? null : `${stored.ratio}x against the per-frame shape`
    },
    describe: (data) => {
      const readings = Array.isArray(data.readings) ? data.readings : []
      const over = readings.find((reading) => !reading.stored)
      const parts = []
      if (data.stored) {
        parts.push(
          `${data.stored.transcriptChars} chars: ${data.stored.old.writes} writes (${data.stored.old.writtenChars} chars) against ${data.stored.now.writes} (${data.stored.now.writtenChars} chars)`
        )
      }
      if (over) parts.push(`over the cap: ${over.old.writes} writes against ${over.now.writes} (${over.ratio}x)`)
      return parts.join('; ')
    }
  },
  {
    name: 'remote-wire',
    script: 'remote-wire.mjs',
    budget:
      'the phone\'s two largest answers travel gzip\'d and at least 8x smaller, a request that did not ask for it still gets the same JSON as identity, an answer too small to be worth a codec is never wrapped in one, the compressed answer decodes to the plain one, and a home answer with nothing running makes no supervisor lookup',
    baseline: 'a 12-project home answer 327 150 B -> 12 496 B (26.2x) and one 120-conversation project listing 27 106 B -> 1 192 B (22.7x), both decoding to the plain answer; a 500 B answer stays identity',
    check: (data) => {
      const home = data.home
      const listing = data.listing
      if (!home || !listing) return 'the phone answers were not measured'
      // Bytes first: the ratio is what a phone pays for the screen, and it does
      // not move with the runner's load. `identical` is the check that the
      // codec did not change the answer.
      if (data.identical !== true) return 'a compressed answer did not decode to the plain one'
      if (!(home.ratio >= 8)) return `the home answer is only ${home.ratio?.toFixed(1)}x smaller`
      if (!(listing.ratio >= 8)) return `the project listing is only ${listing.ratio?.toFixed(1)}x smaller`
      if (data.small?.coding !== 'identity') {
        return `a ${data.small?.bytes} B answer was compressed`
      }
      // One answer covers the whole screen: with nothing running, a home answer
      // must not ask the supervisor about any of its rows.
      if (data.homeSupervisorLookups !== 0) {
        return `a home answer made ${data.homeSupervisorLookups} supervisor lookup(s) with nothing running`
      }
      return null
    },
    describe: (data) =>
      [
        data.home ? `home ${data.home.plain} B -> ${data.home.compressed} B (${data.home.ratio.toFixed(1)}x)` : '',
        data.listing
          ? `listing ${data.listing.plain} B -> ${data.listing.compressed} B (${data.listing.ratio.toFixed(1)}x)`
          : '',
        data.small ? `a ${data.small.bytes} B answer stays ${data.small.coding}` : ''
      ]
        .filter(Boolean)
        .join('; ')
  },
  {
    name: 'remote-tool-log',
    script: 'remote-tool-log.mjs',
    budget:
      'an open tool row on the phone counts its lines by append instead of walking the log on every frame, at least 8x cheaper, and draws the same page and the right hidden-line label',
    baseline:
      '120 frames of an appending log, final 425 KB: the old per-frame walk 16.0 ms against 0.97 ms (16.5x), identical pages, and the old label over-counted by one on 121 of them (a log ending on a newline)',
    check: (data) => {
      if (typeof data.beforeMs !== 'number' || typeof data.afterMs !== 'number') {
        return 'the phone pager did not run'
      }
      if (data.samePages !== true) return 'the counted page drew something different from the walked one'
      // The ratio is the contract here: the two shapes are compared on the same
      // machine in the same process, so the runner's load cancels out.
      return data.speedup >= 8 ? null : `${data.speedup}x against the per-frame walk`
    },
    describe: (data) =>
      `${data.frames} frames, ${data.finalKb} KB: ${data.beforeMs} ms -> ${data.afterMs} ms ` +
      `(${data.speedup}x), ${data.overCounted ?? 0} label(s) the old shape over-counted`
  },
  {
    name: 'session-snapshot',
    script: 'session-snapshot.mjs',
    budget:
      'the phone\'s conversation snapshot is bounded by the message cap, travels compressed, and a reconnect that finds nothing new answers from the kept body instead of projecting and serialising the conversation again',
    baseline:
      '40 turns (532 KB of JSONL): a 258 KB body / 1 753 B gzipped, 58 messages — 35.4 ms the first time (read, parse, clone, serialise, gzip) and 1.5 ms after that (23x)',
    check: (data) => {
      if (typeof data.buildMs !== 'number') return 'the snapshot did not run'
      if (!(data.messages <= 100)) return `the snapshot carried ${data.messages} messages`
      if (!(data.plainBytes < 512 * 1024)) return `the snapshot body is ${Math.round(data.plainBytes / 1024)} KB`
      if (!(data.ratio >= 8)) return `the snapshot compressed only ${data.ratio}x`
      return data.buildMs * 2 < data.firstMs
        ? null
        : `the kept snapshot (${data.buildMs} ms) was not cheaper than the first (${data.firstMs} ms)`
    },
    describe: (data) =>
      `${data.turns} turns: ${Math.round(data.plainBytes / 1024)} KB / ${data.gzipBytes} B gzipped, ` +
      `${data.firstMs} ms first, ${data.buildMs} ms kept`
  },
  {
    name: 'search-index',
    script: 'search-index.mjs',
    budget: '800 ms to search an 8 MB conversation library, and a later query reads no file again',
    baseline: '25 ms (the candidates are scanned in parallel), then 8 ms from the kept text',
    check: (data) => {
      const reading = data.readings?.find((entry) => entry.label === 'many small messages')
      if (!reading) return 'the many-small-messages case did not run'
      if (reading.missMs > 800) return `${reading.missMs} ms`
      // A count, not a time: the query after a full scan answers from the
      // searchable text the scan kept, so it reads no file at all.
      if (reading.keptReads > 0) return `the later query read ${reading.keptReads} files again`
      return null
    }
  },
  {
    name: 'usage-index',
    script: 'usage-index.mjs',
    budget: 'a launch\'s Usage page reads no conversation the saved index holds, resolves no path, and reports exactly the cold totals',
    baseline: '0 opens, 0 path resolutions, 61 ms against 181 ms cold for 200 conversations',
    check: (data) => {
      // Counts first: the page a launch opens must not read a conversation the
      // index already holds, and the totals it reports are the cold read's.
      if (data.indexedOpens === undefined) return 'the indexed page did not run'
      if (data.indexedOpens !== 0) {
        return `a launch opened ${data.indexedOpens} conversations the index already held`
      }
      if (data.indexedPathVerifications !== 0) {
        return `a launch resolved ${data.indexedPathVerifications} paths the walk already proved`
      }
      if (data.sameTotals !== true) return 'the indexed totals differ from the cold read'
      return null
    }
  },
  {
    name: 'search-index-launch',
    script: 'search-index-launch.mjs',
    budget: 'a launch\'s content search scans no conversation its sidecars already hold, the query after it opens no sidecar, the warm builds the newest sidecars so the first query reads no conversation, the rest of the library follows in background pages, and every search returns exactly the direct scan\'s hits',
    baseline: '0 conversations scanned (44 ms against 200 ms while building), then 0 sidecars opened (11 ms, 40 snapshots kept); a warm of 8 sidecars in 85 ms makes its first query 5 ms with 0 conversations read, and background pages leave 40 of 40 sidecars so the first query reads 0 conversations',
    check: (data) => {
      if (data.launchReads === undefined) return 'the launch search did not run'
      if (data.sameHits !== true) return 'the indexed search and the direct scan returned different hits'
      // Counts, not times: the conversations a launch parses again are the work
      // the sidecars exist to remove, the sidecar files the query after it opens
      // are the work the kept snapshots exist to remove, and the conversations a
      // warmed first query reads are the work the warm exists to remove.
      if (data.launchReads !== 0) {
        return `a launch scanned ${data.launchReads} conversations the sidecars already held`
      }
      if (data.repeatedSidecars !== 0) {
        return `the query after the launch opened ${data.repeatedSidecars} sidecars again`
      }
      if (data.warmSidecars === undefined) return 'the warm did not run'
      if (data.warmedFirstScans !== 0) {
        return `the warmed library's first query read ${data.warmedFirstScans} conversations`
      }
      if (data.warmedSame !== true) return 'the warmed query and the direct scan returned different hits'
      // The rest of the library, in background pages: the first query after them
      // reads no conversation either, so a large library's first search is not a
      // sidecar build.
      if (data.deepSidecars === undefined) return 'the background pages did not run'
      if (data.deepSidecars < data.conversations) {
        return `the background pages built ${data.deepSidecars} of ${data.conversations} sidecars`
      }
      if (data.deepFirstScans !== 0) {
        return `the first query after the background pages read ${data.deepFirstScans} conversations`
      }
      if (data.deepSame !== true) return 'the deep-warmed query and the direct scan returned different hits'
      return null
    }
  },
  {
    name: 'hydrate-payload',
    script: 'hydrate-payload.mjs',
    budget: 'a reopened conversation carries a preview of every long tool output, screenshot and subagent transcript, and the full text is read back exactly',
    baseline: '20 long results, one screenshot and one child transcript previewed, 9.1 MB of messages shipped as 295 KB (31.6x), the fetched text, screenshot and child transcript are the recorded ones',
    check: (data) => {
      if (data.truncatedCount === undefined) return 'the hydrate case did not run'
      // Counts first: every long result is a preview, and the file still holds
      // every character of it — text, screenshot and child transcript.
      if (data.truncatedCount !== data.turns) {
        return `${data.truncatedCount} of ${data.turns} results were previewed`
      }
      if (data.imagePreviews !== 1) return 'the screenshot was not left out of the copy'
      if (data.detailsPreviews !== 1) return 'the child transcript was not left out of the copy'
      if (data.childMessagesCarried !== 0) return 'the child transcript is still on the bridge'
      if (data.fetchMatches !== true) return 'the fetched output is not the recorded one'
      if (data.imageFetched !== true) return 'the fetched details do not carry the recorded screenshot'
      if (data.childFetched !== true) return 'the fetched details do not carry the child transcript'
      return data.payloadRatio >= 8 ? null : `${data.payloadRatio}x`
    }
  },
  {
    name: 'tool-output-batch',
    script: 'tool-output-batch.mjs',
    budget: 'the rows that open together read their session file once, and every row is the recorded text',
    baseline: '12 expanded rows read once (18 ms) instead of 12 times (140 ms, 8x), every text exact',
    check: (data) => {
      if (data.turns === undefined) return 'the batch case did not run'
      // `calls` is the door: one request per row that opens alone, one for the
      // rows that open together. `scans` counts physical passes over the file
      // (a tail window that misses falls back to the head), so it is a ceiling
      // here, not the invariant.
      if (data.singleCalls !== data.turns) return `the single door was used ${data.singleCalls} times`
      if (data.batchCalls !== 1) return `the batch asked ${data.batchCalls} times`
      if (data.batchScans > 2) return `the batch passed over the file ${data.batchScans} times`
      if (data.batchMatch !== true) return 'the batch did not return every recorded text'
      if (data.missingIds !== 0) return 'an id the file does not hold came back'
      return data.speedup >= 3 ? null : `${data.speedup}x`
    }
  },
  {
    name: 'mirror-stream',
    script: 'mirror-stream.mjs',
    budget: 'the live answer is joined when a reader asks, not on every delta',
    baseline: '198x cheaper than joining per delta',
    check: (data) => {
      if (data.ratio === undefined) return 'the ratio did not run'
      return data.ratio >= 20 ? null : `${data.ratio}x`
    }
  },
  {
    name: 'session-list',
    script: 'session-list.mjs',
    budget: 'a listing after a turn extends the metadata, a refresh that names the changed file reads only that one, a cold listing opens each conversation once and keys its rows from the folder it enumerated, a launch answers its first listing from the saved index, a phone project listing answers from the kept one, the home screen answers every project from one listing, and a library larger than the old cache bounds stays warm',
    baseline: '0 files read again, 1 conversation read and 0 parsed by the refresh (13 ms at 300 and 11 ms at 6 000 — the delta path is flat), 1 open and 0 realpaths per conversation, a handful of folder paths formatted and no folder realpath resolved for 300 and 6 000 conversations, 0 files parsed on the launch after the index, 0 conversations read by the phone\'s project listing against 20 for the walk, 24 project listings replaced by 1 (151–183 ms against 508–545 ms for 24 projects of 60 conversations), and 0 files or paths again at 6 000 conversations',
    check: (data) => {
      if (data.scansAfterAppend === undefined) return 'the listing did not run'
      const read = data.scansAfterAppend - data.scansBeforeAppend
      if (read !== 0) return `${read} files read again`
      // Counts per conversation: a refresh that names the one file it knows
      // changed must read that one, not walk the library.
      if (!data.incremental) return 'the refresh after a turn did not run'
      if (data.incremental.metaChecks !== 1) {
        return `a refresh read ${data.incremental.metaChecks} conversations for one changed file`
      }
      if (data.incremental.scans !== 0) return 'the changed conversation was parsed again'
      // Keys come from the folder each row was enumerated from: a handful of
      // folder paths, never one path a conversation, and no folder `realpath`.
      if (data.coldKnownPathCalls > 12) return `a cold listing formatted ${data.coldKnownPathCalls} paths`
      if (data.coldFolderRealpaths !== 0) return `a cold listing resolved ${data.coldFolderRealpaths} folder paths`
      if (data.incremental.knownPathCalls > 12) {
        return `a refresh formatted ${data.incremental.knownPathCalls} paths`
      }
      if (data.incremental.folderRealpaths !== 0) {
        return `a refresh resolved ${data.incremental.folderRealpaths} folder paths`
      }
      // Guarded before its fields are read: a run that did not finish the large
      // library must say so, not throw on `undefined` (which reads as a check
      // failure with no reason).
      if (!data.large) return 'the large library did not run'
      if (data.large.incrementalKnownPathCalls > 20) {
        return `a refresh of ${data.large.conversations} conversations formatted ${data.large.incrementalKnownPathCalls} paths`
      }
      if (data.large.incrementalFolderRealpaths !== 0) {
        return `a refresh of ${data.large.conversations} conversations resolved ${data.large.incrementalFolderRealpaths} folder paths`
      }
      if (data.fullMetaChecks !== data.sessions) {
        return `a full walk checked ${data.fullMetaChecks} of ${data.sessions} conversations`
      }
      // Counts per conversation: the walk resolved the folder, so what is left
      // per file is one open. A per-file `realpath` — or a synchronous one —
      // is the shape the fast path replaced, and neither moves with the load.
      if (data.coldOpens !== data.sessions) {
        return `a cold listing opened ${data.coldOpens} files for ${data.sessions} conversations`
      }
      if (data.coldPathVerifications !== 0) {
        return `a cold listing resolved ${data.coldPathVerifications} paths it already walked`
      }
      if (data.coldSyncResolutions !== 0) {
        return `a cold listing blocked on ${data.coldSyncResolutions} synchronous path resolutions`
      }
      if (data.warmOpens !== 0) return `a warm listing opened ${data.warmOpens} files`
      // A count, not a time: the index written by the previous launch must
      // answer the first listing of this one without parsing a conversation.
      if (!data.snapshot) return 'the second-launch listing did not run'
      if (data.snapshot.scans !== 0) {
        return `a launch parsed ${data.snapshot.scans} conversations the index already held`
      }
      // A count bound below the library is what this catches, and a count does
      // not move with the runner's load.
      if (!data.large) return 'the large library did not run'
      if (data.large.scansOnWarm !== 0) {
        return `a second listing of ${data.large.conversations} conversations read ${data.large.scansOnWarm} files again`
      }
      if (data.large.pathMissesOnWarm !== 0) {
        return `a second listing of ${data.large.conversations} conversations resolved ${data.large.pathMissesOnWarm} paths again`
      }
      if (data.large.indexedScans !== 0) {
        return `a launch parsed ${data.large.indexedScans} of ${data.large.conversations} conversations the index already held`
      }
      // The refresh after a turn is proportional to what changed, not to the
      // library: one conversation read out of 6 000, and nothing parsed.
      if (data.large.incrementalMetaChecks !== 1) {
        return `a refresh read ${data.large.incrementalMetaChecks} of ${data.large.conversations} conversations for one changed file`
      }
      if (data.large.incrementalScans !== 0) return 'the changed conversation was parsed again'
      // A count: the phone's project listing (home, activity, the project page,
      // every resolveSession) cannot name the changed file, so it answers from
      // the kept listing; the walk without the flag is still the walk.
      if (!data.projectReuse) return 'the phone project listing did not run'
      if (data.projectReuse.metaChecks !== 0) {
        return `a phone project listing read ${data.projectReuse.metaChecks} of ${data.projectReuse.conversations} conversations`
      }
      if (data.projectReuse.reused !== data.projectReuse.conversations) {
        return `the phone project listing reused ${data.projectReuse.reused} of ${data.projectReuse.conversations} rows`
      }
      if (data.projectReuse.fullChecks !== data.projectReuse.conversations) {
        return `a project walk without the flag checked ${data.projectReuse.fullChecks} of ${data.projectReuse.conversations} files`
      }
      if (data.projectReuse.addedChecks !== 1) {
        return `a conversation another process added cost ${data.projectReuse.addedChecks} reads`
      }
      if (data.projectReuse.addedListed !== data.projectReuse.conversations + 1) {
        return `the project listing answered ${data.projectReuse.addedListed} rows after one file was added`
      }
      if (data.projectReuse.removedListed !== data.projectReuse.conversations) {
        return `the project listing answered ${data.projectReuse.removedListed} rows after one file was deleted`
      }
      // The home screen's projects are one listing, not one listing a project.
      // A count, because a count does not move with the runner's load.
      if (!data.home) return 'the home listing did not run'
      if (data.home.scansSequential !== data.home.projects) {
        return `the loop listed ${data.home.scansSequential} of ${data.home.projects} projects`
      }
      if (data.home.scansOne !== 1) return `the home listing ran ${data.home.scansOne} times`
      if (data.home.rows !== data.home.projects * data.home.conversations) {
        return `the home listing answered ${data.home.rows} rows`
      }
      if (data.home.sameRows !== true) return 'the home listing answered different rows'
      if (!(data.home.oneMs < data.home.sequentialMs)) {
        return `the home listing took ${data.home.oneMs} ms against ${data.home.sequentialMs} ms`
      }
      return null
    }
  },
  {
    name: 'file-diff',
    script: 'file-diff.mjs',
    budget: 'one changed file\'s diff starts git the first time and none after; an edit or a stage reads again',
    baseline: '1 process (358 ms) once and 0 (2 ms) after — the old side comes from the warm child — an untracked file 1 then 0, an edit and a stage each 1',
    check: (data) => {
      if (!data.first) return 'the diff case did not run'
      if (data.first.oldLines < 30) return `the old side has ${data.first.oldLines} lines, not the committed 30`
      if (data.again?.spawns !== 0) return `asking again started ${data.again?.spawns} git processes`
      if (data.untrackedAgain?.spawns !== 0) {
        return `asking again for the untracked file started ${data.untrackedAgain?.spawns} git processes`
      }
      if (data.same?.again !== true) return 'the kept reading differs from the first one'
      if (data.same?.untrackedAgain !== true) return 'the kept untracked reading differs from the first one'
      if (!(data.edited?.spawns > 0)) return 'an edited file was answered from a stale reading'
      if (!(data.staged?.spawns > 0)) return 'a staged file was answered from a stale reading'
      return null
    }
  },
  {
    name: 'file-search',
    script: 'file-search.mjs',
    budget: 'one walk answers the keystrokes after it, and a forgotten walk walks again',
    baseline: '2 400 files: one walk (154 ms), then five keystrokes at 3–4 ms with no walk; a forgotten list walks again in 108 ms',
    check: (data) => {
      if (!data.first) return 'the file search did not run'
      if (data.walkTotal !== 1) {
        return `the first query and five keystrokes walked the project ${data.walkTotal} times`
      }
      if (data.reusedTotal !== 5) {
        return `${data.reusedTotal} of five keystrokes were answered from the kept walk`
      }
      if (data.afterForget?.walks !== 1) return 'a query after forgetting the kept walk did not walk'
      if (!(data.afterForget?.entries > 0)) {
        return 'a narrowed query after forgetting the walk returned nothing'
      }
      // The text search reads the same tree: it takes the kept list instead of
      // walking the directories again, and still opens each file through its gate.
      if (data.textWalk?.walks !== 0) {
        return `the text search walked the project ${data.textWalk?.walks} time(s) after the kept list`
      }
      if (!(data.textWalk?.files > 0)) return 'the text search saw no files from the kept list'
      return null
    }
  },
  {
    name: 'text-search',
    script: 'text-search.mjs',
    budget:
      'a query reads every file once; the same query again opens only the files that match and answers the rest from the kept text — including a picture and an oversized file, which are opened once and never again; the query one character longer opens none of them, every one returns the same hits, and the kept answer reports the same truncation the read did',
    baseline:
      '602 files / 3.7 MB (600 of text, a picture and an oversized file): the first query 190 ms and 602 files opened; the same query again 24 ms with 12 opened and 590 answered from the kept text, and one character more 6 ms with 0 opened (8x); on the app\'s own src tree (608 files) 262 ms once and 9 ms after with 0 opened (29x)',
    check: (data) => {
      if (!data.first || !data.again || !data.typed) return 'the text search did not run'
      if (data.identical !== true) return 'a query answered from the kept text returned different hits'
      // Counts first: the files a repeat query opens and folds are the work the
      // cache exists to remove, and neither moves with the runner's load.
      if (data.first.opened !== data.files) {
        return `the first query opened ${data.first.opened} of ${data.files} files`
      }
      // A file that matches is read again (its preview is made from its bytes);
      // every other file is answered from the folded text that was kept.
      if (data.again.opened !== data.again.hits) {
        return `the repeated query opened ${data.again.opened} files for ${data.again.hits} hits`
      }
      if (data.typed.opened !== 0) {
        return `typing one more character opened ${data.typed.opened} files again`
      }
      if (data.again.cacheHits !== data.files - data.again.hits) {
        return `the repeated query answered ${data.again.cacheHits} of ${data.files - data.again.hits} unmatched files from the kept text`
      }
      if (data.typed.hits !== 0) return `a needle the fixture does not contain found ${data.typed.hits} hits`
      return data.speedup >= 4 ? null : `${data.speedup}x against the first query`
    },
    describe: (data) =>
      [
        data.first
          ? `first ${data.first.ms} ms / ${data.first.opened} opened / ${data.first.hits} hits`
          : '',
        data.again ? `again ${data.again.ms} ms / ${data.again.opened} opened` : '',
        data.typed ? `one character more ${data.typed.ms} ms / ${data.typed.opened} opened` : ''
      ]
        .filter(Boolean)
        .join('; ')
  },
  {
    name: 'commit-read',
    script: 'commit-read.mjs',
    budget: 'opening a commit starts git processes the first time and none after, a file inside a kept commit takes only its two side processes, and the kept reading is identical',
    baseline: '2 processes the first time and 0 after; a file inside it on the spawned road 2 processes then 0 (3 before the parent hash came from the kept detail)',
    check: (data) => {
      if (!data.detail) return 'the commit detail did not run'
      if (data.file?.spawns !== 2) {
        return `opening a file in a kept commit started ${data.file?.spawns} git processes rather than 2`
      }
      if (data.detailAgain?.spawns !== 0) {
        return `re-opening the commit started ${data.detailAgain?.spawns} git processes`
      }
      if (data.fileAgain?.spawns !== 0) {
        return `re-opening the file started ${data.fileAgain?.spawns} git processes`
      }
      if (data.same?.detail !== true) return 'the cached commit detail differs from the first reading'
      if (data.same?.file !== true) return 'the cached file diff differs from the first reading'
      return null
    }
  },
  {
    name: 'commit-open',
    script: 'commit-open.mjs',
    budget: 'a commit open is no process at all on one warm child, a second commit and a re-open start nothing, a file inside it and its patch start nothing, and the ± counts read warms the review child so the first file view starts nothing',
    baseline: '0 processes for a commit (187–215 ms first, one child; 6–8 ms after) against 3, 0 for a file inside it and for its patch; the first file view ~10 ms after the counts read warmed the object child',
    check: (data) => {
      // Counts first. One warm `diff-tree` child answers the metadata, the ± rows
      // and the patch; the spawned road is the fallback, not the path.
      if (data.commit?.first?.spawns !== 0) {
        return `a commit open started ${data.commit?.first?.spawns} git processes`
      }
      if (data.commit?.first?.helpers !== 1) return 'a commit open did not start the child'
      if (data.commit?.second?.spawns !== 0) return 'a second commit started a git process'
      if (data.commit?.second?.helpers !== 0) return 'a second commit started another child'
      if (data.commit?.again?.spawns !== 0) {
        return `a re-opened commit started ${data.commit?.again?.spawns} git processes`
      }
      if (data.commit?.metaOnly?.spawns !== 0) {
        return `a metadata read of a kept commit started ${data.commit?.metaOnly?.spawns} git processes`
      }
      if (data.commit?.fileDiff?.spawns !== 0) {
        return `a file inside the commit started ${data.commit?.fileDiff?.spawns} git processes`
      }
      if (data.commit?.patch?.spawns !== 0) return 'the patch of a kept commit started a git process'
      if (data.commit?.files?.length !== 4) return `the commit read ${data.commit?.files?.length} of four files`
      // Two commits share one child; the history read then starts the child the first commit view answers through.
      if (data.stats?.helpersStarted !== 2) return `${data.stats?.helpersStarted} diff children for two commits and a warmed history`
      if (data.history?.listRead?.helpers !== 1) return 'the history read did not start the diff-tree child'
      if (data.history?.warmedFirst?.helpers !== 0) return 'the first commit view after the history read started another child'
      // The child: the counts read starts it, and the view after it starts nothing.
      if (data.review?.warmHelpers !== 1) {
        return `the counts read started ${data.review?.warmHelpers} review children`
      }
      if (data.review?.firstView?.helpers !== 0) {
        return 'the first file view started another child after the warm-up'
      }
      if (data.review?.firstView?.spawns !== 0) {
        return `the first file view started ${data.review?.firstView?.spawns} git processes`
      }
      return null
    },
    describe: (data) => {
      const commit = data.commit ?? {}
      const review = data.review ?? {}
      return [
        `a commit open ${commit.first?.spawns} processes (${commit.first?.ms} ms, one child), ` +
          `a second ${commit.second?.ms} ms and a re-open ${commit.again?.ms} ms`,
        `a file inside it ${commit.fileDiff?.spawns} processes`,
        `the first file view ${review.firstView?.ms} ms with ${review.firstView?.spawns} processes ` +
          `after a ${review.warmUpMs} ms warm-up`
      ].join(', ')
    }
  },
  {
    name: 'commit-file-sides',
    script: 'commit-file-sides.mjs',
    budget: 'opening files inside an already-open commit starts 0 git processes and restarts 0 object children on the warm road (even for added or deleted paths with spaces), and 2 processes on the spawned road, with both sides identical to git\'s own reads',
    baseline: 'before on the warm road after a metadata-only detail read: a modified file 3 object reads (5.8 ms); an added file 1 spawn (205–221 ms); a deleted file 1–2 spawns and a helper restart (413–520 ms). After: 0 spawns and 0 restarts on every shape; spawned road 3 processes before, 2 after',
    check: (data) => {
      const legs = data.warm?.legs
      if (!Array.isArray(legs) || legs.length !== 6) return 'the six warm file views did not all run'
      for (const leg of legs) {
        if (leg.spawns !== 0) return `${leg.path}: started ${leg.spawns} git process(es) on the warm road`
        if (leg.objectHelpers !== 0) return `${leg.path}: restarted the object child ${leg.objectHelpers} time(s)`
        if (leg.same !== true) return `${leg.path}: warm sides differ from git's own reads`
      }
      for (const key of ['present', 'absent']) {
        const leg = data.warm?.worktree?.[key]
        if (!leg || leg.spawns !== 0 || leg.objectHelpers !== 0 || leg.same !== true) {
          return `the warm worktree ${key} view broke its process or equality budget`
        }
      }
      const spawned = data.spawned?.legs
      if (!Array.isArray(spawned) || spawned.length !== 2) return 'the spawned file views did not run'
      for (const leg of spawned) {
        if (leg.spawns !== 2) return `spawned ${leg.path}: started ${leg.spawns} git processes rather than 2`
        if (leg.same !== true) return `spawned ${leg.path}: sides differ from git's own reads`
      }
      return null
    },
    describe: (data) => {
      const legs = data.warm?.legs ?? []
      const maxMs = legs.length ? Math.max(...legs.map((leg) => leg.ms)) : 0
      return `${legs.length} warm file views: ${legs.reduce((sum, leg) => sum + leg.spawns, 0)} git spawns, ${legs.reduce((sum, leg) => sum + leg.objectHelpers, 0)} child restarts (slowest ${maxMs} ms); spawned ${(data.spawned?.legs ?? []).map((leg) => leg.spawns).join('/')} processes`
    }
  },
  {
    name: 'git-nonrepo',
    script: 'git-nonrepo.mjs',
    budget: 'a folder outside every repository asks git nothing for six reads, a repository still starts git with at most two processes for its branch menu, and a folder that becomes one is read again',
    baseline: '0 processes and 14 ms for six reads against 14 processes and 1.5 s; a repository 2 for status and at most 2 for branches (1 now; 5 before the disk reads); 2 again after a git init',
    check: (data) => {
      // Counts, because a process start is the whole cost: the folder the walk
      // ruled out must start nothing, and the door the other way must still be
      // open — a repository read that stopped starting git would mean the fast
      // path swallowed a real one, and a `git init` that was not noticed would
      // mean it remembered an answer it should have forgotten.
      if (!data.plain) return 'the non-repository case did not run'
      if (data.plain.spawns !== 0) {
        return `${data.plain.spawns} git processes in a folder outside every repository`
      }
      if (!(data.repo?.status?.spawns > 0)) return 'a repository status read started no git process'
      if (data.repo?.status?.isRepo !== true) return 'a repository status read did not report itself'
      if (!(data.repo?.branches?.spawns > 0)) return 'a repository branch read started no git process'
      if (data.repo.branches.spawns > 2) {
        return `a repository's branch menu started ${data.repo.branches.spawns} git processes`
      }
      if (!(data.becameRepository?.afterInit?.spawns > 0)) {
        return 'a folder that became a repository was answered without git'
      }
      if (data.becameRepository?.afterInit?.isRepo !== true) {
        return 'a folder that became a repository was not read as one'
      }
      if (data.contract?.plainIsRepo !== false) return 'a plain folder reported itself as a repository'
      if (data.contract?.plainError !== null) return 'a plain folder reported an operational error'
      return null
    },
    describe: (data) => {
      const plain = data.plain ?? {}
      const repo = data.repo ?? {}
      return [
        `${plain.spawns} processes and ${plain.ms} ms for six reads outside every repository`,
        `a repository ${repo.status?.spawns} for status and ${repo.branches?.spawns} for branches`,
        `${data.becameRepository?.afterInit?.spawns} after a git init`
      ].join(', ')
    }
  },
  {
    name: 'git-objects',
    script: 'git-objects.mjs',
    budget: 'one warm child answers a review\'s object reads with the bytes `git show` returns, a commit\'s file diff starts one process, and a stopped child is replaced',
    baseline: '1 child for 3 reads (235 ms for the first, 8 ms and 1 ms after) against 147 ms a `git show`; a commit file diff 1 process (4 before); 1 child again after a stop',
    check: (data) => {
      // Counts first: the child is the mechanism, and neither a per-read process
      // nor a second child moves with the runner's load.
      const review = data.review
      if (!review) return 'the review case did not run'
      if (review.first?.helpers !== 1) return `${review.first?.helpers} children for the first file view`
      if (review.first?.spawns !== 0) {
        return `${review.first.spawns} git processes for the first file view`
      }
      if (review.second?.spawns !== 0) {
        return `${review.second?.spawns} git processes for a later file view`
      }
      if (review.second?.helpers !== 0) return 'a later file view started another child'
      if (data.stats?.helpersStarted !== 1) return `${data.stats?.helpersStarted} children for the review`
      if (!(data.stats?.reads >= 3)) return `${data.stats?.reads} reads through the child`
      // The answer is the spawned one: a helper that quietly returned something
      // else would be worse than the process it replaced.
      if (data.direct?.matches !== true) return 'a read is not what `git show` returns'
      if (data.direct?.absent !== true) return 'a missing object did not read as missing'
      if (data.direct?.pairMatches !== true) return 'a two-spec read lost or mixed its objects'
      if (data.direct?.unexpressible?.unavailable !== true) {
        return 'a spec the child cannot carry was answered anyway'
      }
      if (review.binary?.binary !== true) return 'a binary side did not read as binary'
      if (data.commit?.spawns !== 1) {
        return `a commit's file diff started ${data.commit?.spawns} git processes`
      }
      if (!(data.commit?.oldLines > 0 && data.commit?.newLines > 0)) {
        return 'a commit file diff lost a side'
      }
      if (data.afterStop?.helpers !== 1) return 'a read after the child stopped did not start a new one'
      if (data.afterStop?.spawns !== 0) return 'a read after the child stopped started a git process'
      return null
    },
    describe: (data) => {
      const review = data.review ?? {}
      return [
        `${review.first?.helpers} child for ${data.stats?.reads} reads (` +
          `${review.first?.ms} ms first, ${review.second?.ms} ms and ${review.again?.ms} ms after)`,
        `a \`git show\` ${data.spawned?.text?.ms} ms`,
        `a commit file diff ${data.commit?.spawns} process`
      ].join(', ')
    }
  },
  {
    name: 'branch-menu',
    script: 'branch-menu.mjs',
    budget: 'the first branch menu is one process (the worktree list is on disk), a re-open and an edit after it start none, the list is git\'s own and kept until a ref moves, and no row carries a changed-file count nothing draws',
    baseline: '1 process (786 ms) then 0 (415 ms) against 3 every open; a branch created reads it again (1 then 0); a linked worktree puts the list back on git (2 for two worktrees)',
    check: (data) => {
      // Counts first: the worktree list is the disk's answer, the branch list is
      // kept under a refs signature, and the menu spends nothing on the working
      // tree — its changed-file badge is the status the app already read.
      if (data.first?.spawns !== 1) return `the first open started ${data.first?.spawns} git processes`
      if (data.first?.worktrees !== data.expected?.worktrees) return 'the worktree list is not what git reports'
      if (JSON.stringify(data.first?.branches) !== JSON.stringify(data.expected?.branches)) {
        return 'the branch list is not what git reports'
      }
      if (data.reopen?.spawns !== 0) return `a re-open started ${data.reopen?.spawns} git processes`
      if (data.reopen?.cached !== 1) return 'a re-open did not answer from the kept list'
      if (data.edited?.spawns !== 0) return `a re-open after an edit started ${data.edited?.spawns} git processes`
      if (JSON.stringify(data.edited?.branches) !== JSON.stringify(data.expected?.branches)) {
        return 'the kept list lost its branches after an edit'
      }
      if (data.edited?.dirtyField !== false) return 'a worktree row carries a changed-file count nothing draws'
      if (data.afterBranch?.spawns !== 1) return `a created branch cost ${data.afterBranch?.spawns} git processes`
      if (!data.afterBranch?.branches?.includes('feature')) return 'a created branch was not in the list'
      if (data.againAfterBranch?.spawns !== 0) return 'the list was not kept after being read again'
      if (data.withLinked?.spawns !== 2) return `a linked worktree cost ${data.withLinked?.spawns} git processes`
      if (data.withLinked?.worktrees?.length !== 2) return 'the linked worktree is missing from the menu'
      return null
    },
    describe: (data) => {
      return [
        `the first open ${data.first?.spawns} processes (${data.first?.ms} ms)`,
        `a re-open ${data.reopen?.spawns} (${data.reopen?.ms} ms, list kept)`,
        `an edit after it ${data.edited?.spawns} with no changed-file count carried`,
        `a new branch ${data.afterBranch?.spawns} then ${data.againAfterBranch?.spawns}`,
        `a linked worktree ${data.withLinked?.spawns} for two worktrees`
      ].join(', ')
    }
  },
  {
    name: 'pull-request',
    script: 'pull-request.mjs',
    budget: 'a checkout reads its branch from HEAD with no git process, a probe that cannot answer is asked once and then costs nothing, a success is asked again, and one folder\'s failure does not silence another',
    baseline: '3 folders in 132 ms and 2 gh calls (3 git spawns before), a signed-out probe 136 ms then 0 ms, 2 calls for two successful reads, and a not-GitHub folder still leaving the repository readable',
    check: (data) => {
      // Counts first: how many `gh` calls a case made does not move with the
      // runner's load, and the branch read is one that must not spawn anything.
      if (data.branch?.folders !== 3) return 'the branch case did not run'
      if (data.branch.branch !== 'main') return 'the checkout\'s branch was not read'
      if (data.branch.ghCalls !== 2) return `${data.branch.ghCalls} gh calls for three folders`
      if (data.held?.ghCalls !== 1) return `${data.held?.ghCalls} gh calls for a probe that cannot answer`
      if (data.held.reason !== 'not-authenticated') return 'the signed-out probe was read as something else'
      if (!(data.held.secondMs < data.held.firstMs / 4)) {
        return `the held probe cost ${data.held.secondMs} ms against ${data.held.firstMs} ms`
      }
      if (data.fresh?.ghCalls !== 2) return `a success was cached (${data.fresh?.ghCalls} calls for two reads)`
      if (data.mixed?.other !== 'found') return 'one folder\'s failure silenced another'
      return null
    },
    describe: (data) =>
      `3 folders in ${data.branch?.ms} ms (${data.branch?.ghCalls} gh calls), a signed-out probe ` +
      `${data.held?.firstMs} ms then ${data.held?.secondMs} ms, two successes ${data.fresh?.ghCalls} calls`
  },
  {
    name: 'change-graph',
    script: 'change-graph.mjs',
    budget: 'the change graph\'s read asks git for no whole-history order, in one batch of git commands, stays at least 1.5x cheaper than a topological read, and a re-opened graph starts no process',
    baseline: '2.2-3.1x at 50 000 commits; a re-opened graph in single-digit milliseconds',
    check: (data) => {
      // Counts first: they do not move with the runner's load, and each pins one
      // mechanism — a read that asks git for the order again fails `orderFlags`,
      // a read that runs its commands in turn fails `maxConcurrent`, a read whose
      // refs never change but which is not kept fails `warmCalls`. The ratio is
      // both wins together, so it is a floor and not the guard: with the flag
      // back it still reads about 2.2x.
      if (data.orderFlags !== 0) return `${data.orderFlags} git commands asked for a whole-history order`
      if (data.maxConcurrent !== data.gitCalls) {
        return `${data.gitCalls} git commands ran ${data.maxConcurrent} at a time`
      }
      if (data.rows !== data.limit) return `${data.rows} rows, not the limit of ${data.limit}`
      if (data.warmCalls !== 0) return `a re-opened graph started ${data.warmCalls} git processes`
      return data.ratio >= 1.5 ? null : `${data.ratio}x`
    }
  },
  {
    name: 'remote-render',
    script: 'remote-render.mjs',
    budget: '3000 ms for 400 messages, a folded page at least 1.5x cheaper than the whole transcript, a re-rendered transcript that parses nothing, and the phone\'s components drawing what react-markdown drew',
    baseline: '715 ms for 400 (a re-render costs 106 ms and 0 parses); a 25-message page against the 100-message transcript; 0 of 6 corpus documents differ',
    check: (data) => {
      const largest = data.find((reading) => reading.count === 400)
      if (!largest) return 'the 400-message case did not run'
      if (largest.ms > 3000) return `${largest.ms} ms`
      // The phone mounts one page of turns, not the whole transcript: what it
      // saves is the renders it does not run, measured in the same process so the
      // ratio does not move with the runner.
      const page = data.find((reading) => reading.count === 25)
      const full = data.find((reading) => reading.count === 100)
      if (!page || !full) return 'the folded-page case did not run'
      // The parse is kept per answer, so the pass after a reconnect re-renders
      // the same transcript and parses nothing — a count, not a time.
      if (largest.againParses !== 0) return `a re-render parsed ${largest.againParses} answers again`
      if (largest.sameHtml !== true) return 'a re-render drew something else'
      if (largest.corpusMismatches !== 0) {
        return `${largest.corpusMismatches} of ${largest.corpus} documents differ from react-markdown`
      }
      return page.ms * 1.5 <= full.ms ? null : `the page was only ${(full.ms / Math.max(1, page.ms)).toFixed(1)}x cheaper`
    }
  },
  {
    name: 'main-fastpaths',
    script: 'main-fastpaths.mjs',
    budget: 'batch secret checker >= 10x, memory pruning resolves <= 8 paths for limit=4, warm icons scan 0 PATHs and extract 0 icons, 1,000 small sessions stay in searchTextCache, usage cache >= 25x and search repeat >= 10x',
    baseline: 'deniedExternalChecker 50x (4.65 ms vs 232.5 ms conc-8), memory pathMisses=4 (49x), editor warm 0.28 ms vs 335 ms where.exe (1,196x), fonts disk cache 25x, usage cache 0.54 ms vs 532 ms (992x), search repeat 3.98 ms vs 509 ms (128x)',
    check: (data) => {
      if (!(data.deniedExternalChecker?.speedupX >= 10)) {
        return `deniedExternalChecker speedup ${data.deniedExternalChecker?.speedupX}x`
      }
      if (!(data.memoryGeneratePruning?.pathMisses <= 8)) {
        return `memoryGeneratePruning resolved ${data.memoryGeneratePruning?.pathMisses} paths`
      }
      if (data.editorAndIcons?.iconsWarmPathScans !== 0 || data.editorAndIcons?.iconsWarmLoads !== 0) {
        return `warm icons ran ${data.editorAndIcons?.iconsWarmPathScans} PATH scans / ${data.editorAndIcons?.iconsWarmLoads} loads`
      }
      if (!(data.sessions?.searchCachedEntries >= data.sessions?.conversations)) {
        return `searchTextCache held ${data.sessions?.searchCachedEntries} of ${data.sessions?.conversations} sessions`
      }
      if (!(data.sessions?.usageSpeedupX >= 25)) {
        return `usageWarmCached speedup ${data.sessions?.usageSpeedupX}x`
      }
      if (!(data.sessions?.searchSpeedupX >= 10)) {
        return `searchMiss2 speedup ${data.sessions?.searchSpeedupX}x`
      }
      return null
    },
    describe: (data) =>
      `denied ${data.deniedExternalChecker?.speedupX}x, memory ${data.memoryGeneratePruning?.pathMisses} misses, usage ${data.sessions?.usageSpeedupX}x, search ${data.sessions?.searchSpeedupX}x`
  },
  {
    name: 'pi-git-fastpaths',
    script: 'pi-git-fastpaths.mjs',
    budget: 'skill catalog spawns 0 processes on disk/cache hits, replenished 2nd chat spawns 0 processes (>= 50x), PR precheck stays under 50 ms, diff-tree buffer framing >= 10x with 0 extra patch reads, and context breakdown known-total skip >= 2x',
    baseline: 'skill cache 0.38 ms vs 958 ms RPC (2,513x), replenished 2nd chat 0.26 ms vs 898 ms (3,408x), PR precheck 3.76 ms vs 1,051 ms gh (280x), diff-tree 4 MB 15 ms vs 2,131 ms (142x), context breakdown 6x',
    check: (data) => {
      if (data.skillCommands?.diskSpawns !== 0 || data.skillCommands?.hitSpawns !== 0) {
        return `skillCommands spawned ${data.skillCommands?.diskSpawns} disk / ${data.skillCommands?.hitSpawns} hit`
      }
      if (data.replenishableStandby?.replenishedSecondSpawns !== 0) {
        return `replenished 2nd chat spawned ${data.replenishableStandby?.replenishedSecondSpawns} process(es)`
      }
      if (!(data.replenishableStandby?.speedup >= 50)) {
        return `replenished 2nd chat speedup ${data.replenishableStandby?.speedup}x`
      }
      if (!(data.pullRequestPrecheck?.precheckMedianMs <= 50)) {
        return `PR precheck median ${data.pullRequestPrecheck?.precheckMedianMs} ms`
      }
      if (data.gitDiffTree?.extraReadsOnPatchOpen !== 0) {
        return `diff-tree patch open did ${data.gitDiffTree?.extraReadsOnPatchOpen} extra read(s)`
      }
      if (!(data.gitDiffTree?.scanSpeedup >= 10)) {
        return `diff-tree 4 MB scan speedup ${data.gitDiffTree?.scanSpeedup}x`
      }
      if (!(data.contextBreakdown?.speedup >= 2)) {
        return `contextBreakdown speedup ${data.contextBreakdown?.speedup}x`
      }
      return null
    },
    describe: (data) =>
      `skills ${data.skillCommands?.cacheHitSpeedup}x, standby2 ${data.replenishableStandby?.speedup}x, diff-tree ${data.gitDiffTree?.scanSpeedup}x`
  },
  {
    name: 'renderer-fastpaths',
    script: 'renderer-fastpaths.mjs',
    budget: 'warm sidebar attention reads 0 file fields (>= 50x), empty-archive filter >= 50x, bounded sameJson early diff >= 100x, binary-search code highlight >= 50x, incremental sessionMetrics >= 50x, and ANSI parse/strip >= 2x',
    baseline: 'sidebarAttention 1,401-1,861x (0 file reads), archiveEmpty 1,109-1,279x, sameJsonEarlyDiff 5,269-7,832x, codeSearchHighlight 1,694-2,609x, sessionMetrics 877-1,447x, launcher 88-115x, ansi 6.7-9.7x',
    check: (data) => {
      if (data.sidebarAttention?.warmFileReads !== 0) {
        return `sidebarAttention read ${data.sidebarAttention?.warmFileReads} file fields`
      }
      if (!(data.sidebarAttention?.speedupX >= 50)) {
        return `sidebarAttention speedup ${data.sidebarAttention?.speedupX}x`
      }
      if (!(data.sidebarArchiveEmpty?.speedupX >= 50)) {
        return `sidebarArchiveEmpty speedup ${data.sidebarArchiveEmpty?.speedupX}x`
      }
      if (!(data.sameJsonEarlyDiff500KB?.speedupX >= 100)) {
        return `sameJsonEarlyDiff500KB speedup ${data.sameJsonEarlyDiff500KB?.speedupX}x`
      }
      if (!(data.codeSearchHighlight15kX500?.speedupX >= 50)) {
        return `codeSearchHighlight15kX500 speedup ${data.codeSearchHighlight15kX500?.speedupX}x`
      }
      if (!(data.sessionMetrics400Turns?.speedupX >= 50)) {
        return `sessionMetrics400Turns speedup ${data.sessionMetrics400Turns?.speedupX}x`
      }
      if (!(data.ansi380KB?.parseSpeedupX >= 2) || !(data.ansi380KB?.stripSpeedupX >= 2)) {
        return `ansi380KB speedup ${data.ansi380KB?.parseSpeedupX}x parse / ${data.ansi380KB?.stripSpeedupX}x strip`
      }
      return null
    },
    describe: (data) =>
      `attention ${data.sidebarAttention?.speedupX}x, sameJson ${data.sameJsonEarlyDiff500KB?.speedupX}x, highlight ${data.codeSearchHighlight15kX500?.speedupX}x, metrics ${data.sessionMetrics400Turns?.speedupX}x`
  },
  {
    name: 'i18n-translate',
    script: 'i18n-translate.mjs',
    budget: 'exact oracle equality on every dictionary key and generated pattern input, 0 uncached misses across 25,000 warm repeat lookups, 0 dynamic cache touches from dictionary or English lookups, oversized strings never cached, entry and character ceilings held through a 20,000-string flood',
    baseline: 'uncached non-dictionary translate ~1.3 us per miss (up to ~12 us on a multi-KB stack string); with the bounded cache 0 uncached misses on warm repeats (~0.12 us/call, 43-49x faster than fresh misses of the same shapes)',
    check: (data) => {
      if (data.oracleMismatches !== 0) return `${data.oracleMismatches} oracle mismatches`
      if (data.warmRepeat?.uncachedMisses !== 0 || data.warmRepeat?.hits !== data.warmRepeat?.calls) {
        return `warm repeat hits ${data.warmRepeat?.hits}, uncached misses ${data.warmRepeat?.uncachedMisses}`
      }
      if (data.warmRepeat?.valueMismatches !== 0) return `${data.warmRepeat?.valueMismatches} warm value mismatches`
      if (data.bypass?.dictionaryAndEnglishUntouched !== true) return 'dictionary or English lookups touched the dynamic cache'
      if (data.oversizedRetained !== false) return 'an oversized string was retained in the cache'
      if (
        data.bounds?.violations !== 0 ||
        !(data.bounds?.finalEntries <= data.bounds?.maxEntriesLimit) ||
        !(data.bounds?.finalChars <= data.bounds?.maxCharsLimit)
      ) {
        return `cache bounds violated (${data.bounds?.finalEntries} entries, ${data.bounds?.finalChars} chars)`
      }
      if (!(data.bounds?.earlyEntriesRecomputedAfterEviction > 0)) return 'flood never evicted early entries'
      return null
    },
    describe: (data) =>
      `25k warm lookups ${data.warmRepeat?.uncachedMisses} uncached misses; cold ${data.timing?.coldUsPerCall} us -> warm ${data.timing?.warmUsPerCall} us (${data.timing?.missSpeedupX}x); peak ${data.bounds?.maxEntriesSeen} entries / ${data.bounds?.maxCharsSeen} chars`
  },
  {
    name: 'model-search',
    script: 'model-search.mjs',
    budget: 'model haystack normalized once per catalog on the first keystroke, 0 repeat normalizations on 14 later keystrokes, in-place field edits re-normalize only the edited models, exact reference equality and fresh array copy on empty query',
    baseline: 'uncached filter 2.0 ms per keystroke at 800 models and 3.4 ms at 2,000 (3.0-6.2 ms standalone) -> 0.33 / 0.56 ms warm with 0 repeat haystack normalizations',
    check: (data) => {
      const legs = data.legs ?? []
      if (legs.length !== 2) return `expected 2 model catalog legs, got ${legs.length}`
      for (const leg of legs) {
        if (leg.firstKeystrokeMisses !== leg.count) return `${leg.count} catalog first keystroke normalizations ${leg.firstKeystrokeMisses}`
        if (leg.repeatKeystrokeMisses !== 0) return `${leg.count} catalog repeat keystrokes normalized ${leg.repeatKeystrokeMisses} haystacks`
        if (leg.mismatches !== 0 || leg.editMismatches !== 0) return `${leg.count} catalog filter results mismatched`
        if (leg.editMisses !== 2) return `${leg.count} catalog in-place edits normalized ${leg.editMisses} haystacks instead of 2`
        if (leg.emptyReturnsFreshCopy !== true) return `${leg.count} catalog empty query did not return a fresh copy`
      }
      return null
    },
    describe: (data) =>
      (data.legs ?? [])
        .map((leg) => `${leg.count}: ${leg.uncachedMsPerKeystroke} -> ${leg.warmMsPerKeystroke} ms (${leg.keystrokeSpeedupX}x, ${leg.repeatKeystrokeMisses} repeat normalizations)`)
        .join(', ')
  }
]

/**
 * The JSON a check printed.
 *
 * A check may print its reading *and* a line about it, so the block is taken
 * by its brackets rather than by the rest of the output: a string inside the
 * JSON can hold a bracket, and a line after it can hold one too.
 */
function parseJson(output) {
  const lines = output.split('\n')
  const start = lines.findIndex((line) => line.trimStart().startsWith('{') || line.trimStart().startsWith('['))
  if (start < 0) throw new Error('the check printed no JSON')
  const text = lines.slice(start).join('\n')
  const open = text[0]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === open) depth += 1
    else if (character === close) {
      depth -= 1
      if (depth === 0) return JSON.parse(text.slice(0, index + 1))
    }
  }
  throw new Error('the check printed an unterminated JSON block')
}

const results = []
let failed = false

for (const check of CHECKS) {
  const started = Date.now()
  let data
  try {
    const output = execFileSync(process.execPath, [path.join(here, check.script)], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    data = parseJson(output)
  } catch (error) {
    // The script itself failed (it exits non-zero when it breaks a budget of
    // its own). The line still has to say what the budget was — and Node puts
    // an assertion's message on the *first* line of stderr, with the stack and
    // the field block after it. Reading the tail alone printed a bare `}`, so
    // a red gate on CI said nothing about which budget it broke.
    const stderrLines = (error.stderr ? String(error.stderr) : '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    // A failure raised out of module evaluation is preceded by a
    // `node:internal/...` code frame, so the message is the first line that
    // names an error rather than the first line of the file.
    const detail =
      stderrLines.find(
        (line) => !line.startsWith('at ') && !line.startsWith('node:') && /Error\b/.test(line)
      ) ??
      stderrLines[0] ??
      String(error)
    results.push({
      check: check.name,
      ok: false,
      budget: check.budget,
      baseline: check.baseline,
      note: detail,
      // The instrument prints its measurements before it asserts, so a check
      // that fails has already said what it measured. Keeping that line is the
      // difference between "it broke" and "it broke because the cache held 108
      // entries and the query read them anyway".
      raw: (error.stdout ? String(error.stdout) : '').trim(),
      ms: Date.now() - started
    })
    failed = true
    continue
  }
  const note = check.check(data)
  const ok = note === null
  if (!ok) failed = true
  const extra = check.describe?.(data) ?? ''
  results.push({
    check: check.name,
    ok,
    budget: check.budget,
    baseline: check.baseline,
    note: [extra, ok ? '' : note].filter(Boolean).join('; '),
    ms: Date.now() - started
  })
}

for (const result of results) {
  const mark = result.ok ? 'PASS' : 'FAIL'
  const note = result.note ? ` — ${result.note}` : ''
  const baseline = result.baseline ? ` (baseline ${result.baseline})` : ''
  console.log(`[${mark}] ${result.check}: ${result.budget}${baseline}${note} [${result.ms} ms]`)
  if (!result.ok && result.raw) {
    // The child's own reading, so the CI log carries the numbers the check saw.
    console.log(result.raw.split('\n').map((line) => `  ${line}`).join('\n'))
  }
}

if (failed) {
  console.error('[perf] a check went past its budget — see docs/performance-baseline.md for what the numbers mean')
  process.exit(1)
}
console.log('[perf] every check is inside its budget')
