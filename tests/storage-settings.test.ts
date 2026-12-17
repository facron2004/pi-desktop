import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'
import { formatBytes } from '../src/renderer/src/lib/format'
import { SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS } from '../src/renderer/src/lib/settings-pages'
import { SETTINGS_SEARCH_ENTRIES, searchSettings } from '../src/renderer/src/lib/settings-search'

const repo = process.cwd()
const read = (relative: string): string => readFileSync(path.join(repo, relative), 'utf8')
const zh = (text: string): string => translate(text, 'zh-CN')

test('the storage page is registered in the settings registry', () => {
  assert.ok(SETTINGS_PAGE_IDS.includes('storage'))
  assert.equal(SETTINGS_PAGE_LABELS.storage, 'Storage and data')
  assert.notEqual(zh('Storage and data'), 'Storage and data')
  assert.ok(SETTINGS_PAGE_IDS.indexOf('storage') < SETTINGS_PAGE_IDS.indexOf('memory'))
})

test('the data migration page is its own registered page beside storage', () => {
  assert.ok(SETTINGS_PAGE_IDS.includes('migration'))
  assert.equal(SETTINGS_PAGE_LABELS.migration, 'Data migration')
  assert.notEqual(zh('Data migration'), 'Data migration')
  assert.ok(SETTINGS_PAGE_IDS.indexOf('storage') < SETTINGS_PAGE_IDS.indexOf('migration'))
  assert.ok(SETTINGS_PAGE_IDS.indexOf('migration') < SETTINGS_PAGE_IDS.indexOf('memory'))
})

test('the settings shell loads both pages through the door and renders them', () => {
  const shell = read('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(shell, /const StorageSettings = lazyDoor\(/)
  assert.match(shell, /import\('\.\/settings\/StorageSettings'\)/)
  assert.match(shell, /const DataMigrationSettings = lazyDoor\(/)
  assert.match(shell, /import\('\.\/settings\/DataMigrationSettings'\)/)
  assert.match(shell, /id: 'storage', label: SETTINGS_PAGE_LABELS\.storage, Icon: HardDrive/)
  assert.match(shell, /id: 'migration', label: SETTINGS_PAGE_LABELS\.migration, Icon: ArrowRightLeft/)
  assert.match(shell, /pages: \['storage', 'migration', 'memory', 'archived'\]/)
  assert.match(shell, /page === 'storage' \? <StorageSettings \/> : null/)
  assert.match(shell, /page === 'migration' \? <DataMigrationSettings \/> : null/)
})

test('the bridge exposes the storage namespace on every channel', () => {
  const preload = read('src/preload/index.ts')
  assert.match(preload, /\n {2}storage: \{/)
  for (const channel of [
    'storage:report',
    'storage:cleanup',
    'storage:reveal',
    'storage:scan-sources',
    'storage:import',
    'storage:import-progress'
  ]) {
    assert.ok(preload.includes(channel), `${channel} is missing from the preload bridge`)
  }
  const types = read('src/shared/types.ts')
  assert.match(types, /export interface StorageReport/)
  assert.match(types, /export interface ImportResult/)
  assert.match(types, /storage: \{/)
})

test('the main process registers every storage handler', () => {
  const ipc = read('src/main/ipc.ts')
  for (const channel of [
    'storage:report',
    'storage:cleanup',
    'storage:reveal',
    'storage:scan-sources',
    'storage:import'
  ]) {
    assert.ok(ipc.includes(`ipcMain.handle('${channel}'`), `${channel} has no handler`)
  }
  assert.match(ipc, /runImport\(/)
  assert.match(ipc, /readStorageUsage\(storagePaths\(\)\)/)
})

test('the storage page measures and cleans; the migration page imports', () => {
  const storage = read('src/renderer/src/components/settings/StorageSettings.tsx')
  const migration = read('src/renderer/src/components/settings/DataMigrationSettings.tsx')
  const importModule = read('src/renderer/src/lib/storage-import.ts')
  assert.match(storage, /window\.pi\.storage\.report\(\)/)
  assert.match(storage, /window\.pi\.storage\.cleanup\(/)
  assert.match(storage, /window\.pi\.storage\.reveal\(/)
  // The import moved out: measuring the disk and copying another app's
  // conversations are two jobs, and only the migration page asks for the scan.
  assert.doesNotMatch(storage, /scanSources/)
  assert.doesNotMatch(storage, /startStorageImport|subscribeStorageImport/)
  assert.doesNotMatch(storage, /Import all|Show sessions/)
  assert.match(migration, /window\.pi\.storage\.scanSources\(\)/)
  assert.match(migration, /window\.pi\.storage\.reveal\(/)
  assert.match(migration, /startStorageImport/)
  assert.match(migration, /subscribeStorageImport/)
  assert.doesNotMatch(migration, /storage\.report\(|storage\.cleanup\(/)
  assert.match(importModule, /window\.pi\.storage\.importSessions\(/)
  assert.match(importModule, /onImportProgress/)
  assert.match(importModule, /refreshSessions/)
  // The failed run keeps its request, so the banner can try it again, and the
  // message can be put away without starting another run.
  assert.match(importModule, /export function retryStorageImport/)
  assert.match(importModule, /export function dismissStorageImportError/)
  assert.match(migration, /retryStorageImport\(\)/)
  assert.match(migration, /dismissStorageImportError\(\)/)
  assert.match(storage, /<ConfirmDialog/)
  assert.match(migration, /Importing…/)
  assert.match(migration, /role="progressbar"/)
  assert.match(migration, /Starting the import…/)
  assert.match(migration, /Not supported yet/)
  assert.match(migration, /title=\{t\('Import conversations'\)\}/)
  assert.match(migration, /sessionsOfSource\(/)
  assert.match(migration, /isSourceFullyImported\(/)
  // A kept scan paints before the sources answer; the refresh runs behind it.
  assert.match(migration, /let lastScan: ImportScanResult \| null = null/)
  assert.match(migration, /lastScan = next/)
  // The storage page reads its groups and its summary from the one registry.
  assert.match(storage, /REBUILDABLE_AREA_SPECS\.map\(areaRow\)/)
  assert.match(storage, /USER_AREA_SPECS\.map\(areaRow\)/)
  assert.match(storage, /storageSummary\(report\)/)
  assert.match(storage, /Cleaning…/)
  assert.match(storage, /Measuring…/)
  assert.match(storage, /data-tone="error"/)
})

test('a storage row keeps its reading and its action in one right-hand column', () => {
  const storage = read('src/renderer/src/components/settings/StorageSettings.tsx')
  const css = read('src/renderer/src/styles/storage-settings.css')
  // The action is an icon in a slot, not a word that lengthens the row: the
  // tooltip and the accessible name carry "Clean up: <area>", and the label
  // nothing visible.
  assert.match(storage, /settings-item-row--fixed-control storage-area/)
  assert.match(storage, /className="storage-area__action"/)
  assert.match(storage, /className="icon-btn storage-area__cleanup"/)
  assert.match(storage, /title=\{`\$\{t\('Clean up'\)\}: \$\{t\(spec\.label\)\}`\}/)
  assert.match(storage, /aria-label=\{`\$\{t\('Clean up'\)\}: \$\{t\(spec\.label\)\}`\}/)
  assert.doesNotMatch(storage, /busy \? t\('Cleaning…'\) : t\('Clean up'\)/)
  // The text column gives way instead of pushing the reading under the path,
  // and the slot is the control's own width on every row.
  assert.match(css, /\.settings-item-row\.storage-area \{[^}]*flex-wrap: nowrap/)
  assert.match(css, /\.storage-area__action \{[^}]*min-width: var\(--ctl-sm\)/)
  assert.match(css, /\.storage-area__cleanup:hover:not\(:disabled\) \{[^}]*--status-danger/)
  // An empty store still says so in words, in that same slot.
  assert.match(storage, /storage-area__nothing/)
})

test('the pages are findable by their own words in both languages', () => {
  const pages = SETTINGS_PAGE_IDS.map((id) => ({ id, label: SETTINGS_PAGE_LABELS[id] }))
  const zhOrEn = (query: string) => (query === '磁盘' || query === '清理' || query === '导入' || query === '迁移' ? zh : (text: string) => text)
  for (const page of ['storage', 'migration'] as const) {
    const rows = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.page === page)
    assert.ok(rows.length >= 2, `${page} has ${rows.length} rows`)
    for (const row of rows) assert.notEqual(zh(row.label), row.label, `${row.label} has no Chinese reading`)
  }
  for (const query of ['disk', 'cleanup', '磁盘', '清理']) {
    const results = searchSettings(pages, query, zhOrEn(query))
    assert.ok(results.some((result) => result.page === 'storage'), `${query} does not find the storage page`)
  }
  for (const query of ['import', 'migrate', 'claude code', 'codex', '导入', '迁移']) {
    const results = searchSettings(pages, query, zhOrEn(query))
    assert.ok(
      results.some((result) => result.page === 'migration'),
      `${query} does not find the migration page`
    )
  }
  // A query only a migration row can answer names that page first.
  assert.equal(searchSettings(pages, 'migrate', (text) => text)[0]?.page, 'migration')
})

test('the page strings are translated', () => {
  for (const text of [
    'Disk usage',
    'Clean up',
    'Conversation files',
    'Caches and indexes',
    'Could not measure storage',
    'Importing…',
    'Cleaning…',
    'Imported {count} conversations.',
    'Data migration',
    'Import conversations',
    'Found',
    'Not found',
    'All imported',
    'Other agents',
    'Not supported yet',
    'Rebuildable data',
    'Measured {time} · {files}',
    'Total stored by Pi Desktop',
    'Nothing to clean',
    'Import all brings every conversation this scan found, not only the ones listed.',
    'Import remaining ({count})',
    'Scanned {time}',
    'Failed conversations',
    'Nothing has been stored yet.',
    'and {count} more',
    '{count} files'
  ]) {
    assert.notEqual(zh(text), text, `${text} has no Chinese reading`)
  }
  assert.equal(
    zh('Imported {count} conversations.').replace('{count}', '3'),
    '已导入 3 个对话。'
  )
  assert.equal(
    zh('Measured {time} · {files}').replace('{time}', '12:00').replace('{files}', '4 个文件'),
    '测量于 12:00 · 4 个文件'
  )
})

test('a byte reading grows past megabytes for a storage total', () => {
  assert.equal(formatBytes(999), '999 B')
  assert.equal(formatBytes(1_500), '2 kB')
  assert.equal(formatBytes(2_500_000), '2.5 MB')
  assert.equal(formatBytes(2_500_000_000), '2.50 GB')
  assert.equal(formatBytes(2_500_000_000_000), '2.50 TB')
})
