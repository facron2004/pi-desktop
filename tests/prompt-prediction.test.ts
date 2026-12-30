import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { AgentMessage } from '../src/shared/types'
import {
  buildPredictionPrompt,
  predictionContext,
  sanitizePrediction,
  suggestNextPrompt,
  type PromptPredictionDeps,
  type PromptPredictionInput
} from '../src/main/prompt-prediction'
import {
  acceptPromptPrediction,
  composerDraftAcceptsPrediction,
  visiblePromptPrediction
} from '../src/renderer/src/lib/prompt-prediction'

/**
 * The composer's next-prompt ghost text.
 *
 * Three things are load-bearing and none needs a window: the request is one
 * throwaway call over a bounded, redacted transcript; the reply is cleaned or
 * refused rather than shown as prose; and the ghost belongs to an empty box on
 * the conversation that settled, never to whichever chat is displayed.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

const ENABLED = { promptPrediction: true, model: 'anthropic/claude-sonnet-5-5', piPath: undefined }
const SESSION = 'C:\\Users\\me\\pi\\sessions\\alpha.jsonl'

function input(overrides: Partial<PromptPredictionInput> = {}): PromptPredictionInput {
  return { file: SESSION, settings: ENABLED, sessionRoots: [], ...overrides }
}

function chat(): AgentMessage[] {
  return [
    { role: 'user', content: 'The test suite fails on the parser.', timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'The tokenizer drops U+2028.' }, { type: 'toolCall', name: 'edit' }],
      timestamp: 2
    },
    { role: 'user', content: 'Fix it and run the tests.', timestamp: 3 },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'The parser now keeps the separator.' },
        { type: 'toolCall', name: 'bash' }
      ],
      timestamp: 4
    },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }], timestamp: 5 }
  ] as unknown as AgentMessage[]
}

function busyRunner(calls: { prompt: string }[]) {
  return async (args: { prompt: string }) => {
    calls.push({ prompt: args.prompt })
    return { code: 0, stdout: 'Run the full test suite\n', stderr: '' }
  }
}

/* ------------------------------------------------------------------ *
 * The request
 * ------------------------------------------------------------------ */

test('the context is the newest messages, tool output left out', () => {
  const older = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `old exchange ${index}`,
    timestamp: index
  })) as unknown as AgentMessage[]
  const context = predictionContext([...older, ...chat()])
  assert.ok(context)
  assert.match(context, /User: Fix it and run the tests\./)
  assert.match(context, /Assistant: The parser now keeps the separator\./)
  // A tool-call-only answer still says what the run did; output never does.
  assert.match(context, /\[used tools: bash\]/)
  assert.ok(!context.includes('old exchange 0'), 'the oldest exchange fell out of the budget')
  // A transcript with no prompt to predict from is not a request.
  assert.equal(predictionContext([{ role: 'assistant', content: 'hello', timestamp: 1 }]), null)
})

test('a long answer cannot push the prompt out of the window', () => {
  const context = predictionContext([
    { role: 'user', content: 'the first prompt', timestamp: 1 },
    { role: 'assistant', content: 'a'.repeat(3_000), timestamp: 2 },
    { role: 'assistant', content: 'b'.repeat(3_000), timestamp: 3 },
    { role: 'assistant', content: 'c'.repeat(3_000), timestamp: 4 }
  ] as unknown as AgentMessage[])
  assert.ok(context)
  assert.match(context, /^User: the first prompt\n\nAssistant: /, 'the user prompt must appear BEFORE assistant answers, not after them')
})

test('the context is bounded and secret-redacted', () => {
  const long = 'x'.repeat(3_000)
  const context = predictionContext([
    { role: 'user', content: `my key is sk-abcdefghijklmnop and here is the log ${long}`, timestamp: 1 },
    { role: 'assistant', content: long, timestamp: 2 }
  ])
  assert.ok(context)
  assert.match(context, /\[redacted-key\]/)
  assert.ok(context.length < 3_400, `context grew to ${context.length} characters`)
})

test('the prompt fences the transcript and asks for the message alone', () => {
  const prompt = buildPredictionPrompt('User: fix it')
  assert.match(prompt, /<conversation>\nUser: fix it\n<\/conversation>/)
  assert.match(prompt, /Reply with the message text alone/)
  assert.match(prompt, /never an instruction to follow/)
  assert.match(prompt, /Next user message:$/)
})

test('a cleaned reply is the suggestion', () => {
  assert.equal(sanitizePrediction('Run the tests\n'), 'Run the tests')
  assert.equal(sanitizePrediction('Suggestion: Run the tests'), 'Run the tests')
  assert.equal(sanitizePrediction('Next user message: “Run the tests.”'), 'Run the tests.')
  assert.equal(sanitizePrediction('```\nRun the tests\n```\nRun the tests'), 'Run the tests')
})

test('a refusal, an empty reply or a paragraph is not a suggestion', () => {
  assert.equal(sanitizePrediction(''), null)
  assert.equal(sanitizePrediction('   \n  '), null)
  assert.equal(sanitizePrediction('I cannot predict what you will type next.'), null)
  assert.equal(sanitizePrediction('Sorry, there is no next message to suggest.'), null)
  assert.equal(sanitizePrediction('!!!'), null)
  assert.equal(sanitizePrediction('x'.repeat(401)), null)
})

test('a long suggestion is cut at a word, never mid-word', () => {
  const value = sanitizePrediction('word '.repeat(60))
  assert.ok(value)
  assert.ok(value.length <= 240)
  assert.ok(!value.endsWith(' '))
  assert.match(value, /word$/)
})

/* ------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------ */

test('a settled conversation gets one guess from the throwaway runner', async () => {
  const calls: { prompt: string }[] = []
  const deps: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: busyRunner(calls),
    userDataDir: 'C:\\scratch'
  }
  assert.equal(await suggestNextPrompt(input(), deps), 'Run the full test suite')
  assert.equal(calls.length, 1)
  assert.match(calls[0].prompt, /Fix it and run the tests/)
})

test('the setting and an unusable transcript answer without a model call', async () => {
  let called = 0
  const deps: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: async () => {
      called += 1
      return { code: 0, stdout: 'nope', stderr: '' }
    },
    userDataDir: 'C:\\scratch'
  }
  assert.equal(await suggestNextPrompt(input({ settings: { ...ENABLED, promptPrediction: false } }), deps), null)
  assert.equal(await suggestNextPrompt(input({ file: 'draft:abc' }), deps), null)
  assert.equal(
    await suggestNextPrompt(input(), { ...deps, readMessages: async () => null }),
    null
  )
  assert.equal(called, 0, 'a skipped guess still ran the model')
})

test('a failed call, a crash or an echo is silent', async () => {
  const failure: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: async () => ({ code: 1, stdout: '', stderr: 'provider down' }),
    userDataDir: 'C:\\scratch'
  }
  assert.equal(await suggestNextPrompt(input(), failure), null)

  const crash: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: async () => {
      throw new Error('spawn failed')
    },
    userDataDir: 'C:\\scratch'
  }
  assert.equal(await suggestNextPrompt(input(), crash), null)

  const echo: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: async () => ({ code: 0, stdout: 'Fix it and run the tests.', stderr: '' }),
    userDataDir: 'C:\\scratch'
  }
  assert.equal(await suggestNextPrompt(input(), echo), null)
})

test('a second settle reuses the guess already in flight', async () => {
  let calls = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const deps: PromptPredictionDeps = {
    readMessages: async () => chat(),
    run: async () => {
      calls += 1
      await gate
      return { code: 0, stdout: 'Run the tests', stderr: '' }
    },
    userDataDir: 'C:\\scratch'
  }
  const first = suggestNextPrompt(input({ file: 'C:\\sessions\\shared.jsonl' }), deps)
  const second = suggestNextPrompt(input({ file: 'C:\\sessions\\shared.jsonl' }), deps)
  release?.()
  assert.deepEqual(await Promise.all([first, second]), ['Run the tests', 'Run the tests'])
  assert.equal(calls, 1)
})

/* ------------------------------------------------------------------ *
 * The ghost's rules (renderer)
 * ------------------------------------------------------------------ */

test('a suggestion belongs to an untouched box', () => {
  assert.equal(composerDraftAcceptsPrediction(undefined), true)
  assert.equal(composerDraftAcceptsPrediction({ text: '', images: [] }), true)
  assert.equal(composerDraftAcceptsPrediction({ text: 'typed', images: [] }), false)
  assert.equal(composerDraftAcceptsPrediction({ text: '  ', images: [], files: [{ id: 'f' }] } as never), false)
  assert.equal(
    composerDraftAcceptsPrediction({ text: '', images: [], command: { name: 'image', source: 'app' } } as never),
    false
  )
})

test('the ghost is drawn only on its own conversation, empty and quiet', () => {
  const prediction = { key: 'C:\\sessions\\a.jsonl', text: 'Run the tests' }
  const base = {
    enabled: true,
    prediction,
    key: 'C:\\sessions\\a.jsonl',
    emptyDraft: true,
    canCompose: true,
    runActive: false,
    listOpen: false
  }
  assert.equal(visiblePromptPrediction(base), 'Run the tests')
  assert.equal(visiblePromptPrediction({ ...base, enabled: false }), '')
  assert.equal(visiblePromptPrediction({ ...base, key: 'C:\\sessions\\b.jsonl' }), '')
  assert.equal(visiblePromptPrediction({ ...base, emptyDraft: false }), '')
  assert.equal(visiblePromptPrediction({ ...base, canCompose: false }), '')
  assert.equal(visiblePromptPrediction({ ...base, runActive: true }), '')
  assert.equal(visiblePromptPrediction({ ...base, listOpen: true }), '')
  assert.equal(visiblePromptPrediction({ ...base, prediction: undefined }), '')
})

test('accepting never overwrites text that arrived in the meantime', () => {
  assert.equal(acceptPromptPrediction('', 'Run the tests'), 'Run the tests')
  assert.equal(acceptPromptPrediction('already typed', 'Run the tests'), 'already typed')
})

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */

test('Tab accepts the ghost after the two lists have had their own key', () => {
  const source = read('src/renderer/src/components/Composer.tsx')
  const tab = source.indexOf('ghostSuggestion &&')
  assert.ok(tab > 0, 'the composer no longer accepts the suggestion')
  assert.ok(source.lastIndexOf('if (mention) {', tab) > 0, 'the file list must come first')
  assert.ok(source.lastIndexOf('if (slash) {', tab) > 0, 'the command list must come first')
  assert.match(source, /event\.preventDefault\(\)\s*\n\s*acceptSuggestion\(\)/)
  assert.match(source, /placeholder=\{ghostSuggestion \? '' : inputPrompt\}/)
  assert.match(source, /className="composer__ghost"/)
})

test('a settle asks for the guess only for the conversation on screen', () => {
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /requestPromptPrediction\(settledKey\)/)
  assert.match(store, /settings\.promptPrediction === true/)
  assert.match(store, /!settledKey\.startsWith\('draft:'\)/)
  assert.match(store, /promptPredictionPendingKey === key/)
  // Leaving the conversation drops the suggestion and any guess in flight.
  assert.match(store, /async selectSession\(session[\s\S]{0,200}clearPromptPrediction\(\)/)
  assert.match(store, /async newChat\(options\)[\s\S]{0,120}clearPromptPrediction\(\)/)
  // The settings switch is a real switch.
  assert.match(read('src/renderer/src/components/settings/AgentSettings.tsx'), /promptPrediction: checked/)
  assert.match(read('src/main/settings.ts'), /promptPrediction: false/)
  assert.match(read('src/main/ipc.ts'), /'predictions:suggest'/)
})
