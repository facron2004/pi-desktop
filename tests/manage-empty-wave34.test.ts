import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 34: an empty Manage list carries its next step.
 *
 * The plugin/skill section used to be one sentence on an otherwise empty page;
 * the only way to act on it was the back button at the top. Each empty state now
 * offers "Browse the marketplace" (which is the page's own onBack), so the list
 * ends in an action rather than a full stop.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the empty Manage sections offer the marketplace', () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(
    manager,
    /<div className="settings-empty">\s*<span>\s*\{filter === 'skill' \? t\('No skills are installed\.'\) : t\('No plugins are installed\.'\)\}\s*<\/span>\s*<button type="button" className="btn btn--sm" onClick=\{onBack\}>\s*\{t\('Browse the marketplace'\)\}\s*<\/button>/
  )
  assert.equal(translate('Browse the marketplace', 'zh-CN'), '去市场看看')
})
