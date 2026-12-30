import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 36: the install confirmation names the source being trusted.
 *
 * The dialog said "Install left-pad?" and warned that third-party code runs
 * with full permissions, but never showed what would be fetched. Both doors -
 * a marketplace card and the Create dialog - now pass the exact install source
 * as the dialog's detail line, so the reader can check it before agreeing.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('both install confirmations carry the source as their detail', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  // The name goes in through a replacer function, so a package name holding
  // `$&` or `$1` cannot rewrite the sentence around it.
  assert.match(
    marketplace,
    /title=\{t\('Install \{name\}\?'\)\.replace\('\{name\}', \(\) => pendingInstall\.name\)\}/
  )
  assert.match(marketplace, /detail=\{pendingInstall\.install\}/)

  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(manager, /pendingInstall\.mode === 'npm'[\s\S]{0,160}`npm:\$\{pendingInstall\.value\}`[\s\S]{0,120}`git:github\.com\/\$\{pendingInstall\.value\}`/)
})
