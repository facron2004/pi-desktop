/**
 * A duration is a clock, not a count of minutes.
 *
 * The goal bar used to print everything above a minute as minutes, so a round
 * that had been running for 69 minutes read "69分钟 21秒" and a goal left going
 * overnight read a four-digit minute count. Days and hours are part of the
 * reading now, and this suite pins the shape at every boundary.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { formatElapsed } from '../src/renderer/src/lib/elapsed'

const zh = (ms: number) => formatElapsed(ms, 'zh-CN')
const en = (ms: number) => formatElapsed(ms, 'en')

const SECONDS = 1_000
const MINUTES = 60 * SECONDS
const HOURS = 60 * MINUTES
const DAYS = 24 * HOURS

test('a duration under a minute is seconds alone', () => {
  assert.equal(zh(45 * SECONDS), '45秒')
  assert.equal(en(45 * SECONDS), '45s')
  assert.equal(zh(1), '1秒', 'a run that just started is one second old, never zero')
  assert.equal(zh(0), '1秒')
})

test('a duration under an hour is minutes and seconds', () => {
  assert.equal(zh(3 * MINUTES + 12 * SECONDS), '3分 12秒')
  assert.equal(en(3 * MINUTES + 12 * SECONDS), '3m 12s')
  assert.equal(zh(59 * MINUTES + 59 * SECONDS), '59分 59秒')
  // 59.6s rounds to a whole minute: the minute carries the reading, the second
  // that rounded away does not print as "60秒".
  assert.equal(zh(59_600), '1分')
})

test('an hour and over names the hour, so 69 minutes is not the reading', () => {
  // The goal bar in the wild: 69 minutes 21 seconds.
  assert.equal(zh(69 * MINUTES + 21 * SECONDS), '1小时 9分 21秒')
  assert.equal(en(69 * MINUTES + 21 * SECONDS), '1h 9m 21s')
  assert.equal(zh(1 * HOURS + 1 * MINUTES + 1 * SECONDS), '1小时 1分 1秒')
})

test('a day and over names the day', () => {
  assert.equal(zh(2 * DAYS + 3 * HOURS + 5 * MINUTES + 12 * SECONDS), '2天 3小时 5分 12秒')
  assert.equal(en(2 * DAYS + 3 * HOURS + 5 * MINUTES + 12 * SECONDS), '2d 3h 5m 12s')
  assert.equal(zh(DAYS), '1天', 'a round day is a day, not "1天 0小时 0分 0秒"')
  assert.equal(zh(DAYS + 1 * HOURS), '1天 1小时')
})

test('the trailing zeros of a round reading are dropped', () => {
  assert.equal(zh(1 * HOURS), '1小时')
  assert.equal(en(1 * HOURS), '1h')
  assert.equal(zh(2 * DAYS), '2天')
  assert.equal(en(1 * HOURS + 5 * MINUTES), '1h 5m')
})

test('a zero unit keeps its place while a smaller one follows', () => {
  assert.equal(zh(1 * HOURS + 5 * SECONDS), '1小时 0分 5秒')
  assert.equal(en(1 * HOURS + 5 * SECONDS), '1h 0m 5s')
  assert.equal(en(DAYS + 1 * SECONDS), '1d 0h 0m 1s')
})

test('the two duration surfaces share the one formatter', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const summary = read('src/renderer/src/components/conversation/RunSummary.tsx')
  const bar = read('src/renderer/src/components/GoalBar.tsx')
  // The turn's "Worked for" and the goal bar's clock sit inches apart, so they
  // read the same words: both import the lib module and neither keeps a copy.
  assert.match(summary, /from '\.\.\/\.\.\/lib\/elapsed'/)
  assert.match(bar, /from '\.\.\/lib\/elapsed'/)
  assert.doesNotMatch(summary, /export function formatElapsed/)
  assert.doesNotMatch(bar, /function formatElapsed/)
})

