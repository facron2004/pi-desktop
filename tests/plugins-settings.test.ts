import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'
import { SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS } from '../src/renderer/src/lib/settings-pages'
import { SETTINGS_SEARCH_ENTRIES } from '../src/renderer/src/lib/settings-search'

/**
 * Settings → Extensions is one category with a page per resource: Plugins,
 * Skills and MCP. Each page is the marketplace manager with that one filter
 * pinned, so the reader never has to find a tab and the two surfaces cannot
 * disagree about what is installed.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('Extensions holds four separate settings pages', () => {
  for (const [id, label] of [
    ['plugins', 'Plugins'],
    ['skills', 'Skills'],
    ['mcp', 'MCP'],
    ['hooks', 'Hooks']
  ] as const) {
    assert.ok(SETTINGS_PAGE_IDS.includes(id), `${id} is not a settings page`)
    assert.equal(SETTINGS_PAGE_LABELS[id], label)
  }
  assert.notEqual(translate('Plugins', 'zh-CN'), 'Plugins')
  assert.notEqual(translate('Skills', 'zh-CN'), 'Skills')
  assert.notEqual(translate('Hooks', 'zh-CN'), 'Hooks')

  const screen = read('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(screen, /const PluginsSettings = lazyDoor\(/)
  assert.match(screen, /const SkillsSettings = lazyDoor\(/)
  assert.match(screen, /const McpSettings = lazyDoor\(/)
  assert.match(screen, /const HooksSettings = lazyDoor\(/)
  assert.match(
    screen,
    /\{ id: 'extensions', label: 'Extensions', pages: \['plugins', 'skills', 'mcp', 'hooks'\] \}/,
    'the four pages are not one Extensions category'
  )
  for (const branch of ['plugins', 'skills', 'mcp', 'hooks']) {
    assert.match(
      screen,
      new RegExp(`\\{page === '${branch}' \\? <(?:Plugins|Skills|Mcp|Hooks)Settings /> : null\\}`),
      `${branch} has no render branch`
    )
  }
})

test('each page embeds the marketplace manager with one pinned filter', () => {
  const plugins = read('src/renderer/src/components/settings/PluginsSettings.tsx')
  assert.match(plugins, /<ResourceManager\s+embedded\s+only="plugin"/)
  assert.match(plugins, /setDeskPage\('marketplace'\)/)

  const skills = read('src/renderer/src/components/settings/SkillsSettings.tsx')
  assert.match(skills, /<ResourceManager\s+embedded\s+only="skill"\s+createKind="skill"/)
  assert.match(skills, /setDeskPage\('marketplace'\)/)

  const mcp = read('src/renderer/src/components/settings/McpSettings.tsx')
  assert.match(mcp, /<ResourceManager\s+embedded\s+only="mcp"/)

  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(manager, /only\?: ManageFilter/)
  assert.match(manager, /useState<ManageFilter>\(only \?\? 'plugin'\)/)
  assert.match(manager, /\{only \? null : \(/, 'the filter row survives on a one-resource page')
  assert.match(manager, /initialKind=\{createKind\}/, 'the Skills page cannot create a skill')
  // The page that is not the marketplace must carry the sheet its rows are
  // laid out with.
  assert.match(manager, /import '\.\.\/styles\/marketplace\.css'/)
  // A modal opened from a settings page must cover the window, not sit under
  // the settings navigation: the create sheet goes through a body portal.
  assert.match(manager, /import \{ createPortal \} from 'react-dom'/)
  assert.match(manager, /return createPortal\(\s*<>/, 'the create dialog is not portalled')
  assert.match(manager, /<\/>,\s*document\.body\s*\)/, 'the create portal does not target the body')
})

test('a locally discovered resource is switched, and offers its folder instead of a delete', () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  // A local skill or extension has no `packages` declaration, but Pi reads an
  // exact `-path`/`+path` entry in the settings of its scope as an override of
  // its auto-discovery — the same marker `pi config` writes — so the row is
  // switched by the same control a package uses. There is no declaration to
  // remove, so its second action is the folder rather than Delete.
  const actions = manager.slice(manager.indexOf('className="settings-card__actions"'))
  const localBranch = actions.indexOf('{item.local ? (')
  const switchAt = actions.indexOf('<Switch')
  assert.ok(localBranch > 0, 'a local row has no branch of its own')
  assert.ok(switchAt > 0 && switchAt < localBranch, 'the switch is inside the local branch')
  assert.match(actions, /onChange=\{\(value\) => void changeResource\(item, value\)\}/)
  assert.match(actions, /className="icon-btn marketplace-manage__open"/)
  assert.match(actions, /\) : \(\s*<button\s+type="button"\s+className="icon-btn marketplace-manage__delete"/)
  assert.ok(
    translate('Open the folder', 'zh-CN') !== 'Open the folder',
    'the folder action has no Chinese reading'
  )
})

test("a local row's folder goes through the marketplace's id door, not shell:openPath", () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  // The row's `path` is a skill's directory or an extension's `.ts` file, and
  // `shell:openPath` only hands the OS the documents this app wrote, so it
  // refused every local row. The folder door resolves the id in the main
  // process instead — the same door the marketplace shelf's own cards use.
  assert.match(
    manager,
    /window\.pi\?\.marketplace\?\.openPackageFolder/,
    'the settings shelf no longer asks the folder door'
  )
  assert.match(manager, /openFolder\(item\.id\)/, 'the row names itself by something other than its id')
  assert.doesNotMatch(
    manager,
    /openPath\(/,
    'a renderer path is still handed to shell:openPath'
  )
  assert.match(manager, /typeof openFolder !== 'function'/, 'a build without the door has no fallback')
  assert.match(manager, /if \(result\.ok\) return/, 'a refused open is not reported')
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(
    marketplace,
    /window\.pi\?\.marketplace\?\.openPackageFolder/,
    'the shelf and the settings page no longer ask the same door'
  )
  assert.match(marketplace, /openFolder\(entry\.id\)/)
  assert.notEqual(
    translate('Could not open the package folder', 'zh-CN'),
    'Could not open the package folder'
  )
})

test('creating and leaving hand the reader a next step', () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(
    manager,
    /Restart Pi Desktop to load it\./,
    'an install from Settings does not say the app must restart'
  )
  // A scaffold is not a package entry, so the toast must be able to open it.
  assert.match(
    manager,
    /undefined, path, 'Open the created file'\)/,
    'the created file has no Open action'
  )
  const toast = read('src/renderer/src/components/AppToast.tsx')
  assert.match(toast, /toast\.openLabel \?\? 'Open the exported file'/)
  assert.match(toast, /'Could not open the created file: \{message\}'/)
  assert.notEqual(
    translate('Could not open the created file: {message}', 'zh-CN'),
    'Could not open the created file: {message}'
  )
  const app = read('src/renderer/src/App.tsx')
  assert.match(
    app,
    /previous === 'settings' && deskPage === 'marketplace'/,
    'leaving Settings for the marketplace has no focus hand-off'
  )
  assert.match(app, /document\.querySelector<HTMLElement>\('\.desk-page'\)\?\.focus\(\)/)
  assert.match(app, /<div className="desk-page" tabIndex=\{-1\}>/)
})

test('every new page is searchable and translated', () => {
  for (const page of ['plugins', 'skills', 'mcp', 'hooks'] as const) {
    const rows = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.page === page)
    assert.ok(rows.length >= 2, `${page} has ${rows.length} search rows`)
    for (const row of rows) {
      assert.notEqual(translate(row.label, 'zh-CN'), row.label, `${row.label} has no Chinese reading`)
    }
  }
  for (const intro of [
    'Enable, disable or remove installed plugins. Built-in capabilities are switched here too. New plugins are installed from the marketplace.',
    'Enable, disable or remove installed skills. New skills are installed from the marketplace.',
    'Enable, disable or remove the MCP servers configured for Pi, and check whether they connect.'
  ]) {
    assert.notEqual(translate(intro, 'zh-CN'), intro, `${intro} has no Chinese reading`)
  }
  assert.notEqual(translate('Create or install', 'zh-CN'), 'Create or install')
})

test('the built-in capabilities live on the Plugins page, not in General', () => {
  const plugins = read('src/renderer/src/components/settings/PluginsSettings.tsx')
  for (const label of ['Built-in capabilities', 'Computer Use', 'Browser Use']) {
    assert.match(plugins, new RegExp(label.replace(/[()]/g, '\\$&')), `${label} is not on the Plugins page`)
  }
  assert.match(plugins, /settings\.computerUse/)
  assert.match(plugins, /settings\.browserUse/)
  assert.match(plugins, /value: 'app'/)
  const general = read('src/renderer/src/components/settings/GeneralSettings.tsx')
  assert.doesNotMatch(general, /computerUse/, 'Computer Use is still on General')
  assert.doesNotMatch(general, /Browser Use/, 'Browser Use leaked onto General')
})
