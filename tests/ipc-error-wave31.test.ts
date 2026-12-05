import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { unwrapIpcError } from '../src/renderer/src/lib/ipc-error'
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

test('the marketplace banner and the classifier share the helper', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /import \{ unwrapIpcError \} from '\.\.\/lib\/ipc-error'/)
  assert.match(marketplace, /return unwrapIpcError\(cause instanceof Error \? cause\.message : String\(cause\)\)/)

  const compaction = read('src/renderer/src/lib/compaction-error.ts')
  assert.match(compaction, /import \{ unwrapIpcError \} from '\.\/ipc-error'/)
  assert.match(compaction, /const text = unwrapIpcError\(raw\)/)
  assert.doesNotMatch(compaction, /IPC_PREFIX/)
})
