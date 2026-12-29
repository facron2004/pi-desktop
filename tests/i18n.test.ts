import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getI18nCacheStats, REMOTE_ACCESS_WARNING, translate } from '../src/renderer/src/lib/i18n'

test('remote access warning is translated with the full security notice', () => {
  assert.equal(
    translate(REMOTE_ACCESS_WARNING, 'zh-CN'),
    '同一 Wi-Fi 下的流量未加密：请只在可信网络使用，或通过 HTTPS 隧道访问。手机消息沿用 Pi Desktop 的智能体权限；需要批准时仍须在桌面端确认。'
  )
})

test('subagent token count omits the Chinese classifier', () => {
  assert.equal(translate('{value} tokens', 'zh-CN'), '{value} Token')
})

test('the thinking disclosure has a short Chinese label', () => {
  assert.equal(translate('Thinking content', 'zh-CN'), '思考内容')
})

test('dynamic toasts translate their template and keep the placeholder', () => {
  const templates: Array<[string, string]> = [
    ['Worktree created at {path}', '工作树已创建：{path}'],
    ['Could not open the new worktree ({message})', '无法打开新的工作树（{message}）'],
    ['Exported {file}', '已导出 {file}'],
    ['Could not open the exported file: {message}', '无法打开导出的文件：{message}'],
    ['Only {model} is available', '只有 {model} 可用'],
    ['Model: {model}', '模型：{model}'],
    ['Reasoning effort: {level}', '推理强度：{level}']
  ]
  for (const [key, expected] of templates) {
    assert.equal(translate(key, 'zh-CN'), expected)
    // The store fills the placeholder after translating, so it has to survive.
    const placeholder = /\{(\w+)\}/.exec(key)?.[1]
    assert.ok(placeholder, `${key} has no placeholder`)
    assert.equal(translate(key, 'zh-CN').replace(`{${placeholder}}`, 'VALUE').includes('VALUE'), true)
  }
})

test('zh-CN dynamic translations keep exact results across cache hits, overlap and language switches', () => {
  // Prototype names are not own dictionary keys and must never read Object.prototype.
  assert.equal(translate('constructor', 'zh-CN'), 'constructor')
  assert.equal(translate('toString', 'zh-CN'), 'toString')
  assert.equal(translate('__proto__', 'zh-CN'), '__proto__')

  assert.equal(translate('Model: gpt-cache-test-1', 'zh-CN'), '模型：gpt-cache-test-1')
  // `Timed out waiting for compact` precedes `Model:` in the pattern order.
  const overlap = 'Model: Timed out waiting for "compact" response'
  assert.equal(translate(overlap, 'zh-CN'), '等待上下文压缩结果超时，请检查模型服务连接后重试。')
  for (let round = 0; round < 20; round += 1) {
    assert.equal(translate('Model: gpt-cache-test-1', 'zh-CN'), '模型：gpt-cache-test-1')
    assert.equal(translate(overlap, 'zh-CN'), '等待上下文压缩结果超时，请检查模型服务连接后重试。')
  }

  // English never touches the zh-CN cache, even for text already cached in Chinese.
  const zhBefore = getI18nCacheStats()
  for (let round = 0; round < 20; round += 1) {
    assert.equal(translate('Model: gpt-cache-test-1', 'en'), 'Model: gpt-cache-test-1')
  }
  const zhAfter = getI18nCacheStats()
  assert.equal(zhAfter.hits, zhBefore.hits)
  assert.equal(zhAfter.misses, zhBefore.misses)
  assert.equal(translate('Model: gpt-cache-test-1', 'zh-CN'), '模型：gpt-cache-test-1')

  // A long multi-line provider error is computed once and then hits the cache.
  const longError = `Error: provider upstream unavailable (request req_cache_probe)\n${'    at async frame (/srv/provider/index.js:120:33)\n'.repeat(400)}`
  assert.ok(longError.length < 65_536)
  const beforeError = getI18nCacheStats()
  const firstError = translate(longError, 'zh-CN')
  for (let round = 0; round < 99; round += 1) assert.equal(translate(longError, 'zh-CN'), firstError)
  const afterError = getI18nCacheStats()
  assert.equal(afterError.misses - beforeError.misses, 1, 'the same error was uncached more than once')
  assert.equal(afterError.hits - beforeError.hits, 99)
})

test('the zh-CN dynamic cache stays bounded, skips oversized inputs and never stores dictionary keys', () => {
  // Exact dictionary hits answer from zhCN before the dynamic cache.
  const dictKeys = [REMOTE_ACCESS_WARNING, 'No project is open.', 'Image prompt is required']
  const beforeDict = getI18nCacheStats()
  for (let round = 0; round < 10; round += 1) {
    for (const key of dictKeys) assert.notEqual(translate(key, 'zh-CN'), key)
  }
  const afterDict = getI18nCacheStats()
  assert.equal(afterDict.entries, beforeDict.entries)
  assert.equal(afterDict.hits, beforeDict.hits)
  assert.equal(afterDict.misses, beforeDict.misses)

  // Oversized strings run without being retained.
  const giant = `zzz-giant-untranslated-payload-${'x'.repeat(70_000)}`
  const beforeGiant = getI18nCacheStats()
  assert.equal(translate(giant, 'zh-CN'), giant)
  assert.equal(translate(giant, 'zh-CN'), giant)
  const afterGiant = getI18nCacheStats()
  assert.equal(afterGiant.entries, beforeGiant.entries, 'an oversized string entered the cache')
  assert.equal(afterGiant.misses - beforeGiant.misses, 2, 'an oversized string was cached as a hit')

  // A flood of unique strings keeps both ceilings true and evicted entries still compute right.
  const samples: string[] = []
  for (let index = 0; index < 10_000; index += 1) {
    const value = `zzz-unlisted-provider-probe-${index}-${'y'.repeat(index % 500)}`
    translate(value, 'zh-CN')
    if (index % 500 === 0) {
      const stats = getI18nCacheStats()
      assert.ok(stats.entries <= stats.maxEntries, `entries ${stats.entries} > ${stats.maxEntries}`)
      assert.ok(stats.chars <= stats.maxChars, `chars ${stats.chars} > ${stats.maxChars}`)
      assert.ok(stats.chars >= 0)
    }
    if (index % 250 === 0) samples.push(value)
  }
  const afterFlood = getI18nCacheStats()
  assert.ok(afterFlood.entries <= afterFlood.maxEntries)
  assert.ok(afterFlood.chars <= afterFlood.maxChars)
  // Both retained and evicted entries answer identically after eviction.
  for (const value of samples) assert.equal(translate(value, 'zh-CN'), value)
})
