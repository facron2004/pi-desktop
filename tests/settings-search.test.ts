import assert from 'node:assert/strict'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'
import { SETTINGS_PAGE_LABELS, SETTINGS_PAGE_IDS } from '../src/renderer/src/lib/settings-pages'
import { SETTINGS_SEARCH_ENTRIES, searchSettings } from '../src/renderer/src/lib/settings-search'

const pages = SETTINGS_PAGE_IDS.map((id) => ({ id, label: SETTINGS_PAGE_LABELS[id] }))
const zh = (text: string) => translate(text, 'zh-CN')
const en = (text: string) => text

test('a page name finds its page', () => {
  assert.deepEqual(searchSettings(pages, 'appearance', en).map((result) => result.page), ['appearance'])
  assert.deepEqual(searchSettings(pages, 'IM channels', en).map((result) => result.page), ['im-channels'])
})

test('a setting label finds the page that holds it', () => {
  const results = searchSettings(pages, 'auto-generate title', en)
  assert.deepEqual(results.map((result) => result.page), ['agent'])
  assert.equal(results[0].match, 'Auto-generate title')
})

test('a Chinese word finds the page too', () => {
  const results = searchSettings(pages, '字体', zh)
  assert.equal(results[0]?.page, 'appearance')
  assert.equal(results[0]?.match, '字体')
})

test('a translated page name finds its page', () => {
  assert.deepEqual(searchSettings(pages, '外观', zh).map((result) => result.page), ['appearance'])
})

test('the query ignores case and repeated spaces', () => {
  assert.equal(searchSettings(pages, '  TEXT   SIZE ', en)[0]?.page, 'appearance')
  assert.equal(searchSettings(pages, 'FEISHU', en)[0]?.page, 'im-channels')
})

test('an empty query lists every page in navigation order', () => {
  assert.deepEqual(
    searchSettings(pages, '   ', zh).map((result) => result.page),
    [...SETTINGS_PAGE_IDS]
  )
})

test('a query with no hit returns nothing', () => {
  assert.deepEqual(searchSettings(pages, 'quantum flux capacitor', en), [])
})

test('the screen-awake switch is found by the words a reader types', () => {
  const match = 'Keep the screen awake'
  for (const query of ['keep awake', 'stay awake', 'screen awake']) {
    assert.equal(
      searchSettings(pages, query, en).some((result) => result.page === 'general' && result.match === match),
      true,
      query
    )
  }
  for (const query of ['息屏', '显示器', '不休眠']) {
    assert.equal(
      searchSettings(pages, query, zh).some((result) => result.page === 'general' && result.match === zh(match)),
      true,
      query
    )
  }
})

test('every indexed row points at a real page and has a Chinese label', () => {
  const known = new Set<string>(SETTINGS_PAGE_IDS)
  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    assert.ok(known.has(entry.page), `${entry.page} is not a settings page`)
    assert.notEqual(translate(entry.label, 'zh-CN'), entry.label, `${entry.label} has no Chinese reading`)
    assert.ok(entry.keywords.length > 0, `${entry.label} has no keywords`)
  }
})

test('every page has at least two searchable rows', () => {
  for (const id of SETTINGS_PAGE_IDS) {
    const count = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.page === id).length
    assert.ok(count >= 2, `${id} has ${count} rows`)
  }
})

test('core General, Memory, Appearance, and IM rows are indexed and unmounted modal title is gone', () => {
  assert.equal(
    SETTINGS_SEARCH_ENTRIES.some((entry) => entry.label === 'Enable full access?'),
    false,
    'unmounted confirmation dialog title must not be indexed'
  )
  // Full access keywords route to Default permission on the Agent page.
  for (const query of ['full access', 'yolo', '完全访问']) {
    const hits = searchSettings(pages, query, query === '完全访问' ? zh : en)
    assert.equal(hits[0]?.page, 'agent', query)
    assert.equal(hits[0]?.match, query === '完全访问' ? zh('Default permission') : 'Default permission', query)
  }
  // Newly indexed high-traffic settings.
  assert.equal(searchSettings(pages, 'browser', en).some((r) => r.page === 'general' && r.match === 'Where links open'), true)
  assert.equal(searchSettings(pages, '浏览器', zh).some((r) => r.page === 'general' && r.match === zh('Where links open')), true)
  assert.equal(searchSettings(pages, 'computer use', en).some((r) => r.page === 'plugins' && r.match === 'Computer Use'), true)
  assert.equal(searchSettings(pages, 'computer use', en).some((r) => r.page === 'general'), false)
  assert.equal(searchSettings(pages, 'browser use', en).some((r) => r.page === 'plugins' && r.match === 'Browser Use'), true)
  assert.equal(searchSettings(pages, 'in-app', en).some((r) => r.page === 'plugins' && r.match === 'Browser Use'), true)
  // The General page no longer carries Plugins, Agent environment or Compact
  // history rows; a search must not land on a row that is not drawn.
  assert.equal(searchSettings(pages, 'plugin', en).some((r) => r.page === 'general' && r.match === 'Plugins'), false)
  assert.equal(searchSettings(pages, '插件', zh).some((r) => r.page === 'general' && r.match === zh('Plugins')), false)
  assert.equal(SETTINGS_SEARCH_ENTRIES.some((entry) => entry.label === 'Agent environment'), false)
  assert.equal(SETTINGS_SEARCH_ENTRIES.some((entry) => entry.label === 'Compact locally saved chat history'), false)
  assert.equal(searchSettings(pages, 'trust', en).some((r) => r.page === 'general' && r.match === 'Trust project-local extensions and settings'), true)
  assert.equal(searchSettings(pages, '安全', zh).some((r) => r.page === 'general' && r.match === zh('Trust project-local extensions and settings')), true)
  assert.equal(searchSettings(pages, 'unverified', en).some((r) => r.page === 'memory' && r.match === 'Skip external or unverified tool context'), true)
  assert.equal(searchSettings(pages, 'export theme', en).some((r) => r.page === 'appearance' && r.match === 'Export theme'), true)
  assert.equal(searchSettings(pages, 'copy theme', en).some((r) => r.page === 'appearance' && r.match === 'Copy theme'), true)
  assert.equal(searchSettings(pages, 'reset appearance', en).some((r) => r.page === 'appearance' && r.match === 'Reset to default settings'), true)
  assert.equal(searchSettings(pages, 'wechat login', en).some((r) => r.page === 'im-channels' && r.match === 'WeChat login'), true)
  assert.equal(searchSettings(pages, '扫码', zh).some((r) => r.page === 'im-channels' && r.match === zh('WeChat login')), true)
  assert.equal(searchSettings(pages, 'verification code', en).some((r) => r.page === 'im-channels' && r.match === 'Enter the verification code WeChat asked for on your phone.'), true)
  assert.equal(searchSettings(pages, 'enable channel', en).some((r) => r.page === 'im-channels' && r.match === 'Enable channel'), true)
})
