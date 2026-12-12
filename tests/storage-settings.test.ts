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

test('the settings shell loads the page through the door and renders it', () => {
  const shell = read('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(shell, /const StorageSettings = lazyDoor\(/)
  assert.match(shell, /import\('\.\/settings\/StorageSettings'\)/)
  assert.match(shell, /id: 'storage', label: SETTINGS_PAGE_LABELS\.storage, Icon: HardDrive/)
  assert.match(shell, /pages: \['storage', 'memory', 'archived'\]/)
  assert.match(shell, /page === 'storage' \? <StorageSettings \/> : null/)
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

test('the page reads the bridge, refreshes the sidebar, and names its waits', () => {
  const page = read('src/renderer/src/components/settings/StorageSettings.tsx')
  const importModule = read('src/renderer/src/lib/storage-import.ts')
  assert.match(page, /window\.pi\.storage\.report\(\)/)
  assert.match(page, /window\.pi\.storage\.scanSources\(\)/)
  assert.match(page, /window\.pi\.storage\.cleanup\(/)
  assert.match(page, /window\.pi\.storage\.reveal\(/)
  assert.match(page, /startStorageImport/)
  assert.match(page, /subscribeStorageImport/)
  assert.match(importModule, /window\.pi\.storage\.importSessions\(/)
  assert.match(importModule, /onImportProgress/)
  assert.match(importModule, /refreshSessions/)
  assert.match(page, /<ConfirmDialog/)
  assert.match(page, /Importing…/)
  assert.match(page, /Cleaning…/)
  assert.match(page, /Measuring…/)
  assert.match(page, /data-tone="error"/)
})

test('the page is findable by disk, cleanup and import words in both languages', () => {
  const pages = SETTINGS_PAGE_IDS.map((id) => ({ id, label: SETTINGS_PAGE_LABELS[id] }))
  const rows = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.page === 'storage')
  assert.ok(rows.length >= 3)
  for (const row of rows) assert.notEqual(zh(row.label), row.label, `${row.label} has no Chinese reading`)
  for (const query of ['disk', 'cleanup', 'import', '磁盘', '清理', '导入', '迁移']) {
    const results = searchSettings(pages, query, query === '磁盘' || query === '清理' || query === '导入' || query === '迁移' ? zh : (text) => text)
    assert.ok(results.some((result) => result.page === 'storage'), `${query} does not find the storage page`)
  }
})

test('the page strings are translated', () => {
  for (const text of [
    'Disk usage',
    'Clean up',
    'Import from other apps',
    'Conversation files',
    'Caches and indexes',
    'Could not measure storage',
    'Importing…',
    'Cleaning…',
    'Imported {count} conversations.'
  ]) {
    assert.notEqual(zh(text), text, `${text} has no Chinese reading`)
  }
  assert.equal(
    zh('Imported {count} conversations.').replace('{count}', '3'),
    '已导入 3 个对话。'
  )
})

test('a byte reading grows past megabytes for a storage total', () => {
  assert.equal(formatBytes(999), '999 B')
  assert.equal(formatBytes(1_500), '2 kB')
  assert.equal(formatBytes(2_500_000), '2.5 MB')
  assert.equal(formatBytes(2_500_000_000), '2.50 GB')
  assert.equal(formatBytes(2_500_000_000_000), '2.50 TB')
})
