import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 38: every Goal Mode round reads "elapsed", not the scheduler's slogan.
 *
 * A round that started without a user message printed "Continued automatically"
 * or "Resumed goal" with the same clock next to it, so one goal's rounds read
 * like two different kinds of event. The label is now the same reading for all
 * of them: the elapsed time.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('every Goal Mode round wears the elapsed label, not a scheduler slogan', () => {
  const summary = read('src/renderer/src/components/conversation/RunSummary.tsx')
  assert.match(summary, /goalRound && duration !== undefined/)
  assert.match(summary, /\? t\('Elapsed'\)/)
  assert.doesNotMatch(summary, /Continued automatically|Resumed goal/)

  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /goalRound=\{slice\.agentMode === 'goal'\}/)

  const dict = read('src/renderer/src/lib/i18n.ts')
  assert.doesNotMatch(dict, /'Continued automatically'|'Resumed goal'/)
  assert.equal(translate('Elapsed', 'zh-CN'), '已用时')
})
