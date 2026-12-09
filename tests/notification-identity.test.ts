/**
 * The system notification's identity and shape.
 *
 * Two rules live here because both are invisible in a unit run and easy to
 * regress: the toast must not draw a second copy of the app mark beside its
 * text, and a packaged install must file its toasts under the id its Start-menu
 * shortcuts carry — otherwise Windows shows the sender as
 * "electron.app.Pi Desktop".
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('a system notification carries no second copy of the app mark', () => {
  const notification = read('src/main/desktop-notification.ts')
  const start = notification.indexOf('new Notification({')
  const end = notification.indexOf('})', start)
  assert.ok(start >= 0 && end > start, 'the notification is not constructed any more')
  const options = notification.slice(start, end)
  assert.doesNotMatch(options, /\bicon\b/, 'the toast draws a picture beside its text again')
  assert.match(options, /hasReply: true/, 'the inline reply is gone')
  assert.doesNotMatch(notification, /windowIconImage/, 'the notification still asks for the window mark')
})

test('a packaged install claims the installer shortcut id for its toasts', () => {
  const icon = read('src/main/app-icon.ts')
  assert.match(icon, /export function registerNotificationIdentity\(\): void \{/)
  assert.match(icon, /process\.platform !== 'win32' \|\| !app\.isPackaged/)
  assert.match(icon, /shell\.readShortcutLink\(link\)\.appUserModelId === APP_USER_MODEL_ID/)
  assert.match(icon, /app\.setAppUserModelId\(APP_USER_MODEL_ID\)/)
  // A dev run or a portable copy has no shortcut to resolve, so it must keep
  // Electron's default sender rather than claim an id Windows cannot name.
  const main = read('src/main/app-main.ts')
  assert.match(main, /registerNotificationIdentity\(\)/)
})
