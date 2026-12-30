/**
 * What a streamed thinking stretch costs to split, two ways.
 *
 * The renderer splits a thinking stretch incrementally: the parts a reveal
 * cursor has passed are frozen inside the splitter and only the newly revealed
 * characters are examined again. Re-splitting the whole visible stretch on
 * every frame instead pays for the reasoning so far, again and again —
 * quadratic in the stretch's length, at up to sixty frames a second while the
 * row is open and streaming.
 *
 * This measures both shapes over the same stretch, fed a growing reveal
 * cursor the way a provider streams it.
 *
 *   node scripts/perf/thinking-split.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'thinking-split-'))
const bundle = path.join(out, 'bench.cjs')

/** A realistic reasoning sentence, CJK and Latin mixed. */
const STEP_TEXT =
  '先核对窗口销毁检查与 sendToWindow 的实现，确认 isDestroyed 的判断覆盖了每一条路径，再对照 partialResult 替换语义逐项验证。'
/** A sentence with no blank line inside it, repeated to make a soft-wrapped run. */
const RUN_TEXT =
  '接着是一段没有任何空行的连续推理，用来撑出软折行的长段落，这一句会被反复接在后面直到超过软折行的上限，验证游标推进时不会回卷。'

await esbuild.build({
  stdin: {
    contents: [
      "import { createThinkingSplitter, joinedThinkingLength, splitThinkingParagraphs } from './src/renderer/src/lib/thinking-format'",
      '',
      'const NL = String.fromCharCode(10)',
      `const prose = ${JSON.stringify(STEP_TEXT)}`,
      `const run = ${JSON.stringify(RUN_TEXT)}`,
      '',
      '/** A realistic thinking stretch: paragraphs separated by blank lines,',
      ' *  one long no-blank-line run (the case the soft wrap exists for), CJK',
      ' *  and Latin mixed, spread over several thinking blocks. */',
      'function stretch(blocks) {',
      '  const parts = []',
      '  for (let index = 0; index < blocks; index += 1) {',
      '    let text = ""',
      '    for (let paragraph = 0; paragraph < 5; paragraph += 1) {',
      '      if (paragraph) text += NL + NL',
      '      text += prose',
      '    }',
      '    text += NL + NL + run.repeat(8)',
      '    parts.push(text)',
      '  }',
      '  return parts',
      '}',
      '',
      '/** Every frame joins the parts and re-splits the whole visible prefix. */',
      'function plainFrames(parts, total, step) {',
      '  let ms = 0',
      '  let finalSteps = null',
      '  for (let budget = step; budget <= total; budget += step) {',
      '    const started = Number(process.hrtime.bigint())',
      '    const joined = parts.join(NL + NL)',
      '    finalSteps = splitThinkingParagraphs(joined.slice(0, budget))',
      '    ms += Number(process.hrtime.bigint()) - started',
      '  }',
      '  return { ms: ms / 1e6, finalSteps }',
      '}',
      '',
      '/** The desktop shape: frozen steps, only the revealed tail re-split. */',
      'function splitFrames(parts, total, step) {',
      '  const splitter = createThinkingSplitter()',
      '  let ms = 0',
      '  const frames = []',
      '  for (let budget = step; budget <= total; budget += step) {',
      '    const started = Number(process.hrtime.bigint())',
      '    const steps = splitter.advance(parts, budget)',
      '    ms += Number(process.hrtime.bigint()) - started',
      '    frames.push(steps)',
      '  }',
      '  // Verified after the timer on purpose: this walk reads every step of every',
      '  // frame, so charging it to the split would measure the benchmark instead of',
      '  // the splitter — and it grew with the stretch exactly like the cost the',
      '  // ratio exists to expose, which is how this gate read 6.9x on a loaded',
      '  // runner for a splitter whose work had not changed.',
      '  const frozen = []',
      '  let stable = true',
      '  for (const steps of frames) {',
      '    for (let index = 0; index < steps.length - 1; index += 1) {',
      '      if (index < frozen.length) {',
      '        if (steps[index] !== frozen[index]) stable = false',
      '      } else {',
      '        frozen[index] = steps[index]',
      '      }',
      '    }',
      '  }',
      '  return { ms: ms / 1e6, finalSteps: frames[frames.length - 1], stable }',
      '}',
      '',
      'const blocks = Number(process.argv[2] ?? 3)',
      'const parts = stretch(blocks)',
      'const total = joinedThinkingLength(parts)',
      'const step = 32',
      '// Each shape is timed several times and the fastest run is kept.',
      '//',
      '// One pair of timings is a few milliseconds each, so a scheduler hiccup on a',
      '// shared runner moves the ratio: this machine read 12.8x for a splitter the',
      '// CI runner read at 7.12x. Noise only ever adds time, so the minimum of five',
      '// runs is the steadiest reading of the same work — a real regression raises',
      '// the minimum too, because it is the work that grew.',
      'function fastest(run) {',
      '  let best = null',
      '  for (let index = 0; index < 5; index += 1) {',
      '    const reading = run()',
      '    if (best === null || reading.ms < best.ms) best = reading',
      '  }',
      '  return best',
      '}',
      'const plain = fastest(() => plainFrames(parts, total, step))',
      'const split = fastest(() => splitFrames(parts, total, step))',
      'const equal = JSON.stringify(plain.finalSteps) === JSON.stringify(split.finalSteps)',
      'process.stdout.write(JSON.stringify({',
      '  chars: total,',
      '  frames: Math.ceil(total / step),',
      '  plainMs: Math.round(plain.ms * 100) / 100,',
      '  splitMs: Math.round(split.ms * 100) / 100,',
      '  ratio: Math.round((plain.ms / Math.max(0.001, split.ms)) * 100) / 100,',
      '  equal,',
      '  stable: split.stable',
      '}))'
    ].join('\n'),
    resolveDir: root,
    sourcefile: 'thinking-split-bench.ts',
    loader: 'tsx'
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    '@renderer': path.join(root, 'src', 'renderer', 'src')
  }
})

const { execFileSync } = await import('node:child_process')

const readings = []
for (const blocks of [3, 8, 24]) {
  const raw = execFileSync(process.execPath, [bundle, String(blocks)], { encoding: 'utf8' })
  readings.push(JSON.parse(raw))
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

/**
 * The incremental split has to stay incremental.
 *
 * If the splitter ever stops being incremental — a lost cursor, a tail that
 * grows with the stretch — the per-frame cost goes back to quadratic and the
 * reveal starts to stutter on long reasoning. The ratio between the two shapes
 * is the signal: it is 17.75x at ≈22 200 characters (4.49x at 2 800), and it
 * grows with the stretch's length because only the plain shape is quadratic.
 *
 * The budget is 6x against that 17.75x baseline — about three times the
 * headroom this repository's gates keep — and it is still six times above what
 * a lost cursor reads (the two shapes then cost the same, so the ratio falls to
 * ~1x). A single pair of timings was too thin to hold a floor: the same tree
 * that reads 12.8x here read 7.12x on the CI runner, which is why each shape is
 * now the fastest of five runs.
 */
const longest = readings[readings.length - 1]
assert.ok(longest.equal, 'the incremental split diverged from a fresh split of the same stretch')
assert.ok(longest.stable, 'a frozen step changed while the stretch grew')
assert.ok(
  longest.ratio >= 6,
  `the incremental split is only ${longest.ratio}x cheaper than a per-frame resplit (budget 6x)`
)
console.log(
  `[thinking-split] PASS the incremental split is ${longest.ratio}x cheaper than a per-frame resplit at ` +
    `${longest.chars} characters, and ends identical to one fresh split`
)
