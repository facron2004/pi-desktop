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
      if (/instanceof Error \? [^:\n]{0,80}message : String\(/.test(text)) {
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
