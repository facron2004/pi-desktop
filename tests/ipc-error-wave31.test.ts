import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { unwrapIpcError, errorText, errorTextOr } from '../src/renderer/src/lib/ipc-error'
import { describeCompactionFailure } from '../src/renderer/src/lib/compaction-error'

/**
 * Wave 31: an IPC rejection reads as its reason.
 *
 * A marketplace banner used to print Electron's channel wrapper verbatim:
 * "Error invoking remote method 'marketplace:piCatalog': Error: The Pi package
 * catalog answered HTTP 403." The wrapper is transport, not the message. The
 * same sleeper was already in the compaction classifier; both now share one
 * helper.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the IPC wrapper and the bare Error prefix are peeled off', () => {
  assert.equal(
    unwrapIpcError(
      "Error invoking remote method 'marketplace:piCatalog': Error: The Pi package catalog answered HTTP 403."
    ),
    'The Pi package catalog answered HTTP 403.'
  )
  assert.equal(unwrapIpcError('Error: plain failure'), 'plain failure')
  assert.equal(unwrapIpcError('  no wrapper  '), 'no wrapper')
  assert.equal(unwrapIpcError(''), '')
})

test('the compaction classifier still reads through the wrapper', () => {
  const cancelled = describeCompactionFailure(
    "Error invoking remote method 'runtime:request': Error: Compaction cancelled"
  )
  assert.equal(cancelled.benign, true)
})

test('errorText is the one conversion from a caught value to on-screen text', () => {
  assert.equal(errorText(new Error('Error: boom')), 'boom')
  assert.equal(
    errorText(new Error("Error invoking remote method 'sessions:list': Error: disk full")),
    'disk full'
  )
  assert.equal(errorText('plain string'), 'plain string')
  assert.equal(errorTextOr(new Error('Error: nope'), 'fallback'), 'nope')
  assert.equal(errorTextOr('not an error', 'fallback'), 'fallback')
  assert.equal(errorTextOr(new Error(''), 'fallback'), 'fallback')
})

test('a rejection that is not an Error still reaches the picker’s fallback', () => {
  // The folder picker's promise can reject with a plain string. The old catch
  // converted only Errors and answered everything else with '', so a thrown
  // string silently became the generic line; the shared helper keeps that
  // fallback while the transport wrapper is peeled off a real failure.
  assert.equal(
    errorTextOr('The folder is unavailable', 'Could not pick directory'),
    'Could not pick directory'
  )
  assert.equal(
    errorTextOr(
      new Error("Error invoking remote method 'dialog:pickDirectory': Error: The folder is gone"),
      'Could not pick directory'
    ),
    'The folder is gone'
  )
  const general = read('src/renderer/src/components/settings/GeneralSettings.tsx')
  assert.match(general, /errorTextOr\(error, 'Could not pick directory'\)/, 'the picker keeps its hand conversion')
  assert.doesNotMatch(general, /instanceof Error/, 'the picker converts a caught value by hand again')
})

test('no renderer surface converts a caught value by hand any more', () => {
  const root = path.resolve(process.cwd(), 'src/renderer/src')
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(name) || name === 'ipc-error.ts') continue
      const text = readFileSync(full, 'utf8')
      // Both shapes the sweep has met: `… ? cause.message : String(cause)` and
      // the one that hides a thrown string behind an empty fallback,
      // `… ? strip(error.message) : ''`.
      if (/instanceof Error \?[^\n]{0,100}message[^\n]{0,40}?: (?:String\(|'')/.test(text)) {
        offenders.push(path.relative(root, full))
      }
    }
  }
  walk(root)
  assert.deepEqual(offenders, [])
})

test('the marketplace banner and the classifier share the helper', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /import \{ errorText \} from '\.\.\/lib\/ipc-error'/)
  assert.match(marketplace, /function errorMessage\(cause: unknown\): string \{\n\s+return errorText\(cause\)\n\}/)

  const compaction = read('src/renderer/src/lib/compaction-error.ts')
  assert.match(compaction, /import \{ unwrapIpcError \} from '\.\/ipc-error'/)
  assert.match(compaction, /const text = unwrapIpcError\(raw\)/)
  assert.doesNotMatch(compaction, /IPC_PREFIX/)
})
