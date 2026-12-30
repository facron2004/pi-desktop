import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { formatRelativeTime } from '../src/renderer/src/lib/format'

/**
 * Wave 9: the clock on screen moves.
 *
 * Relative readings ("just now", "in 3 minutes", "2h ago") were computed from
 * `Date.now()` at render, so a page that stayed open froze them: a scheduled
 * task that ran an hour ago still said "in 2 minutes", and the conversations a
 * long-open search dialog listed said "just now" until something else happened
 * to re-render them. `useNow` ticks slowly and catches up when the window
 * becomes visible again (a hidden window's timers are throttled, and a laptop
 * that slept would otherwise show the readings from before the sleep).
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('a relative reading is taken against the clock it is given', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0)
  assert.equal(formatRelativeTime(now - 5_000, 'en', now), 'just now')
  assert.equal(formatRelativeTime(now - 2 * 60_000, 'en', now), '2m ago')
  assert.equal(formatRelativeTime(now - 3 * 60 * 60_000, 'en', now), '3h ago')
  assert.equal(formatRelativeTime(now - 2 * 60_000, 'zh-CN', now), '2 分钟前')
  // The same timestamp reads differently an hour later; that is exactly the
  // change a surface with a frozen clock never draws.
  assert.equal(formatRelativeTime(now - 3 * 60 * 60_000, 'en', now + 60 * 60_000), '4h ago')
  assert.equal(formatRelativeTime(undefined, 'en', now), '')
})

test('useNow ticks slowly and catches up when the window becomes visible', () => {
  const source = read('src/renderer/src/hooks/useNow.ts')
  assert.match(source, /window\.setInterval\(tick, intervalMs\)/, 'the clock never ticks')
  assert.match(source, /intervalMs = 30_000/, 'the tick is not the slow clock the readings need')
  assert.match(source, /document\.addEventListener\('visibilitychange', onVisibility\)/)
  assert.match(source, /document\.removeEventListener\('visibilitychange', onVisibility\)/)
  assert.match(source, /window\.clearInterval\(timer\)/, 'the interval outlives the surface')
  assert.match(source, /document\.visibilityState === 'visible'/, 'a hidden window would catch up while hidden')
})

test('the clock stops when a surface has nothing left to watch', () => {
  const source = read('src/renderer/src/hooks/useNow.ts')
  // The task rail's background section is the first caller with an empty
  // state: it ticks while a task is live or a finished one is still showing,
  // and stops when the list is gone instead of re-rendering an empty section.
  assert.match(source, /export function useNow\(intervalMs = 30_000, active = true\)/, 'the clock cannot be stopped')
  assert.match(source, /if \(!active\) \{[\s\S]{0,80}?return/, 'an inactive clock still runs')
  assert.match(source, /\[intervalMs, active\]/, 'the clock ignores the surface coming back')
  // Reactivation (active: false -> true) must tick immediately instead of
  // waiting out a full interval; only the initial mount skips the extra tick.
  assert.match(source, /const mountedRef = useRef\(false\)/)
  assert.match(source, /const isInitialMount = !mountedRef\.current\s*mountedRef\.current = true/)
  assert.match(source, /if \(!isInitialMount\) tick\(\)/)
})

test('every surface that prints a relative time reads the ticking clock', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /const now = useNow\(\)/)
  assert.equal(
    [...sidebar.matchAll(/formatRelativeTime\([^)]*,\s*language,\s*now\)/g)].length,
    2,
    'a sidebar timestamp still reads Date.now() where it renders'
  )
  for (const file of [
    'src/renderer/src/components/ArchivedSessionsSettings.tsx',
    'src/renderer/src/components/CommitDetailDialog.tsx',
    'src/renderer/src/components/CommitDialog.tsx'
  ]) {
    const source = read(file)
    assert.match(source, /useNow/, `${file} never reads the ticking clock`)
    assert.match(source, /formatRelativeTime\([^)]*,\s*(?:settings\.language|language),\s*now\)/, `${file} still freezes its relative time`)
  }
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /const now = useNow\(\)/)
  assert.match(marketplace, /relativeFromIso\([^)]*,\s*language,\s*now\)/)
  assert.match(marketplace, /now=\{now\}/, 'the cards keep their own frozen clock')

  const scheduled = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  assert.match(scheduled, /const now = useNow\(30_000\)/)
  assert.match(scheduled, /formatRelative\(task\.nextRunAt, language, now\)/, 'the list reading is not clocked')
  assert.match(scheduled, /formatRelative\(selectedTask\.nextRunAt, language, now\)/, 'the detail reading is not clocked')
  assert.match(scheduled, /taskState\(task, now\)/, 'an ended task can still read as active')
  assert.match(scheduled, /runStatusLabel\(selectedTask, t, now\)/)
})
