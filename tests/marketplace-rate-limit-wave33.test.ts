import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  MARKETPLACE_RATE_LIMIT_NOTICE,
  describeMarketplaceError
} from '../src/renderer/src/lib/marketplace-error'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 33: a rate-limited catalog says what to do.
 *
 * "The Pi package catalog answered HTTP 403." is accurate and useless; the
 * banner already offers Retry, and the reader needs to know that a minute of
 * waiting is what changes the answer. Other failures keep their own detail.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('403 and 429 become the rate-limit notice, everything else survives', () => {
  assert.equal(
    describeMarketplaceError('The Pi package catalog answered HTTP 403.'),
    MARKETPLACE_RATE_LIMIT_NOTICE
  )
  assert.equal(
    describeMarketplaceError('The Pi package catalog answered HTTP 429.'),
    MARKETPLACE_RATE_LIMIT_NOTICE
  )
  assert.equal(
    describeMarketplaceError('The Pi package catalog answered HTTP 500.'),
    'The Pi package catalog answered HTTP 500.'
  )
  assert.equal(describeMarketplaceError('network unreachable'), 'network unreachable')
  assert.equal(
    translate('The package catalog is rate-limiting requests. Try again in a minute.', 'zh-CN'),
    '包目录正在限流，请稍等一分钟再试。'
  )
})

test('both catalog failure paths describe the error before showing it', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(
    marketplace,
    /import \{ describeMarketplaceError \} from '\.\.\/lib\/marketplace-error'/
  )
  assert.match(marketplace, /setError\(describeMarketplaceError\(errorMessage\(cause\)\)\)/)
  assert.match(
    marketplace,
    /truncateOutput\(t\(describeMarketplaceError\(errorMessage\(cause\)\)\)\)/
  )
})
