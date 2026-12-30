import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 37: the Create toast can take the reader to the scaffold it wrote.
 *
 * The toast already printed the absolute path of the new plugin; a path in a
 * transient card is a fact without a door. It now carries an Open action that
 * calls the shell bridge on that path, with a translated label and error.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the create toast offers Open on the file it wrote', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /openPath\?: string/)
  assert.match(marketplace, /showToast\('success', t\('Created'\), path, path\)/)
  assert.match(marketplace, /aria-label=\{t\('Open the created file'\)\}/)
  assert.match(marketplace, /window\.pi\.shell\n?\s*\.openPath\(target\)/)
  // The detail is translated as well as the title: a provider's failure text
  // reaches the toast through `t`, which passes anything it does not know
  // through unchanged.
  assert.match(marketplace, /showToast\('error', t\('Could not open the created file'\), t\(failure\)\)/)

  const css = read('src/renderer/src/styles/marketplace.css')
  assert.match(css, /\.marketplace-toast__open \{\n\s+flex: 0 0 auto;\n\s+align-self: center;/)

  assert.equal(translate('Open the created file', 'zh-CN'), '打开已创建的文件')
  assert.equal(translate('Could not open the created file', 'zh-CN'), '无法打开已创建的文件')
})
