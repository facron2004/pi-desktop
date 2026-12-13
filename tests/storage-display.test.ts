import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ImportScanResult, ImportSourceSummary, StorageReport } from '../src/shared/types'
import {
  REBUILDABLE_AREA_SPECS,
  USER_AREA_SPECS,
  areaLocation,
  fileCountLabel,
  storageAreaSpec,
  storageSummary
} from '../src/renderer/src/lib/storage-areas'
import {
  everySourceEmpty,
  isSourceFullyImported,
  remainingOfSource,
  sessionsOfSource
} from '../src/renderer/src/lib/import-source'
import { translate } from '../src/renderer/src/lib/i18n'

const zh = (text: string): string => translate(text, 'zh-CN')

function report(partial: Partial<StorageReport> = {}): StorageReport {
  const areas = [
    { id: 'conversations' as const, bytes: 60, files: 6, paths: ['C:/sessions'] },
    { id: 'state' as const, bytes: 10, files: 1, paths: ['C:/userData/settings.json'] },
    { id: 'indexes' as const, bytes: 20, files: 2, paths: ['C:/index/a.json', 'C:/index/b.json'] },
    { id: 'logs' as const, bytes: 10, files: 1, paths: ['C:/logs/a.log'] }
  ]
  return {
    areas,
    totalBytes: areas.reduce((sum, area) => sum + area.bytes, 0),
    userBytes: 70,
    rebuildableBytes: 30,
    scannedAt: 1,
    truncated: false,
    ...partial
  }
}

test('the summary totals files and keeps the painted widths exact', () => {
  const summary = storageSummary(report())
  assert.equal(summary.totalBytes, 100)
  assert.equal(summary.totalFiles, 10)
  assert.equal(summary.userShare, 70)
  assert.equal(summary.rebuildShare, 30)
  assert.equal(summary.userWidth, 70)
  assert.equal(summary.rebuildWidth, 30)
})

test('two shares that both round up still print as 100%', () => {
  const summary = storageSummary(
    report({ userBytes: 505, rebuildableBytes: 495, totalBytes: 1_000 })
  )
  assert.equal(summary.userWidth, 50.5)
  assert.equal(summary.rebuildWidth, 49.5)
  assert.equal(summary.userShare + summary.rebuildShare, 100)
})

test('a small area labels as 0% but still paints its share', () => {
  const summary = storageSummary(report({ userBytes: 999, rebuildableBytes: 1, totalBytes: 1_000 }))
  assert.equal(summary.rebuildShare, 0)
  assert.equal(summary.userShare, 100)
  assert.ok(summary.rebuildWidth > 0 && summary.rebuildWidth < 1)
  assert.equal(summary.userWidth + summary.rebuildWidth, 100)
})

test('an empty report is all zeros and still sums its rows', () => {
  const summary = storageSummary(
    report({
      areas: [
        { id: 'conversations', bytes: 0, files: 0, paths: [] },
        { id: 'logs', bytes: 0, files: 0, paths: [] }
      ],
      totalBytes: 0,
      userBytes: 0,
      rebuildableBytes: 0
    })
  )
  assert.deepEqual(summary, {
    totalBytes: 0,
    totalFiles: 0,
    userShare: 0,
    rebuildShare: 0,
    userWidth: 0,
    rebuildWidth: 0
  })
})

test('a multi-path area names the first and counts the rest', () => {
  const multi = report().areas.find((area) => area.id === 'indexes')!
  assert.deepEqual(areaLocation(multi), {
    text: 'C:/index/a.json',
    title: 'C:/index/a.json\nC:/index/b.json'
  })
  assert.equal(areaLocation({ ...multi, paths: [] }), null)
})

test('a file count carries its unit in both languages', () => {
  assert.equal(fileCountLabel(1, (text) => text), '1 file')
  assert.equal(fileCountLabel(2, (text) => text), '2 files')
  assert.equal(fileCountLabel(0, (text) => text), '0 files')
  assert.equal(fileCountLabel(2, zh), '2 个文件')
  assert.equal(fileCountLabel(1, zh), '1 个文件')
})

test('every area has a spec, and only rebuildable areas have a cleanup', () => {
  const userIds = new Set(USER_AREA_SPECS.map((spec) => spec.id))
  const rebuildIds = new Set(REBUILDABLE_AREA_SPECS.map((spec) => spec.id))
  assert.equal(userIds.size + rebuildIds.size, 9)
  for (const id of userIds) assert.equal(rebuildIds.has(id), false, `${id} is in both groups`)
  for (const spec of USER_AREA_SPECS) assert.equal(spec.cleanup, undefined, `${spec.id} offers a cleanup`)
  for (const spec of REBUILDABLE_AREA_SPECS) {
    assert.ok(spec.cleanup, `${spec.id} has no cleanup`)
    assert.notEqual(zh(spec.cleanup!.body), spec.cleanup!.body)
    assert.ok(storageAreaSpec(spec.id))
  }
  assert.equal(storageAreaSpec('logs')?.cleanup?.id, 'logs')
  assert.equal(storageAreaSpec('conversations'), USER_AREA_SPECS[0])
})

test('a source card reads sessions, remaining and completion from one projection', () => {
  const source = (overrides: Partial<ImportSourceSummary>): ImportSourceSummary => ({
    id: 'claude-code',
    path: 'C:/claude',
    exists: true,
    sessions: 30,
    bytes: 100,
    imported: 0,
    latestAt: 1,
    ...overrides
  })
  const scan = (sources: ImportSourceSummary[]): ImportScanResult => ({
    sources,
    sessions: Array.from({ length: 30 }, (_, index) => ({
      source: 'claude-code' as const,
      id: `s${index}`,
      title: `Session ${index}`,
      bytes: 1,
      modifiedAt: index,
      imported: false
    })),
    truncated: false
  })

  assert.equal(sessionsOfSource(scan([source({})]), 'claude-code').length, 20)
  assert.equal(sessionsOfSource(scan([source({})]), 'codex').length, 0)
  assert.equal(remainingOfSource(source({ imported: 12 })), 18)
  assert.equal(remainingOfSource(source({ imported: 40 })), 0)
  assert.equal(isSourceFullyImported(source({ imported: 30 })), true)
  assert.equal(isSourceFullyImported(source({ imported: 29 })), false)
  assert.equal(isSourceFullyImported(source({ sessions: 0, imported: 0 })), false)
  assert.equal(everySourceEmpty(scan([source({ sessions: 0 })])), true)
  assert.equal(everySourceEmpty(scan([source({ exists: false, sessions: 0 })])), true)
  assert.equal(everySourceEmpty(scan([source({})])), false)
  assert.equal(everySourceEmpty({ sources: [], sessions: [], truncated: false }), false)
})
