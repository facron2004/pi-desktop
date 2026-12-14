import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

/**
 * The installed resource rows are a summary; the detail sheet is the reading.
 * A row opens its sheet, the sheet is portalled above the settings page, and an
 * MCP server's cached capability counts/tool names are what make it explain
 * itself without connecting again.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('every managed row opens its detail sheet', () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(manager, /setDetail\(\{ kind: 'package', item \}\)/)
  assert.match(manager, /setDetail\(\{ kind: 'mcp', server, status: checked \}\)/)
  assert.match(manager, /className="settings-card__main resource-row__open"/)
  assert.match(manager, /<ResourceDetails target=\{detail\} onClose=\{\(\) => setDetail\(null\)\} \/>/)
  // The row describes the package; the raw configuration source is detail data.
  assert.match(manager, /managedPackageSummary\(item, t\)/)
  assert.match(manager, /managedPackageMeta\(item, t\)/)
  assert.match(manager, /mcpCapabilitySummary\(server, t\)/)
  assert.doesNotMatch(
    manager,
    /className="marketplace-manage__source" title=\{item\.source\}/,
    'the package row still prints its raw npm/git source'
  )
})

test('the detail sheet is a focused, portalled dialog with both readings', () => {
  const details = read('src/renderer/src/components/ResourceDetails.tsx')
  assert.match(details, /return createPortal\(/)
  assert.match(details, /document\.body/)
  assert.match(details, /useDialogFocus\(dialogRef, onClose\)/)
  assert.match(details, /aria-modal="true"/)
  assert.match(details, /item\.skills\?\.length/)
  assert.match(details, /item\.extensions\?\.length/)
  assert.match(details, /capabilities\.tools/)
  assert.match(details, /capabilities\.resources/)
  assert.match(details, /capabilities\.prompts/)
  assert.match(details, /capabilities\?\.toolsList\?\.length/)
  assert.match(details, /server\.envKeys/)
  assert.match(details, /server\.headerKeys/)
  // The last connection check's reading travels into the sheet.
  assert.match(details, /target\.status/)
  assert.match(details, /mcpStateLabel\(/)
  assert.match(details, /mcpSignalOf\(/)
  assert.match(details, /StatusSignal/)
})

test('the shared row vocabulary names where a package came from', () => {
  const helpers = read('src/renderer/src/lib/managed-resources.ts')
  assert.match(helpers, /managedSourceLabel/)
  assert.match(helpers, /npm package/)
  assert.match(helpers, /Skill package/)
  assert.match(helpers, /mcpCapabilitySummary/)
  assert.match(helpers, /\{count\} tools/)
  assert.match(helpers, /managedPackageUrl/)
})
