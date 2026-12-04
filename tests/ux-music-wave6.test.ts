import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { musicKeyAction } from '../src/renderer/src/lib/music-keys'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 6: the music player is a desktop player.
 *
 * It already had a page, a scan and an audio element that outlives the panel.
 * What it did not have was the rest of a desktop player's contract: hardware
 * media keys while the page is closed, the OS media session's scrubber (the
 * overlay showed a bar that did nothing), a seek slider whose arrow keys moved
 * one second, a screen-reader announcement when the track changes, and a mark
 * on the Music tab when the panel is showing another page.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('media keys map to the player and nothing else', () => {
  assert.equal(musicKeyAction('MediaPlayPause'), 'toggle')
  assert.equal(musicKeyAction('MediaPlay'), 'toggle')
  assert.equal(musicKeyAction('MediaPause'), 'toggle')
  assert.equal(musicKeyAction('MediaTrackNext'), 'next')
  assert.equal(musicKeyAction('MediaTrackPrevious'), 'previous')
  for (const key of ['Enter', ' ', 'ArrowRight', 'AudioVolumeUp']) {
    assert.equal(musicKeyAction(key), null, `${key} is not a music key`)
  }
})

test('the window listens for media keys, but only once a track is loaded', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /useMusicMediaKeys\(\)/, 'the app never installs the media-key listener')
  const hook = read('src/renderer/src/hooks/useMusicMediaKeys.ts')
  assert.match(hook, /musicKeyAction\(event\.key\)/, 'the hook does not ask the one key table')
  assert.match(
    hook,
    /if \(!getMusicSnapshot\(\)\.currentPath\) return/,
    'the app would swallow the media keys of whatever else is playing'
  )
  assert.match(hook, /event\.preventDefault\(\)/, 'the key would still reach the page')
  assert.match(hook, /toggleMusicPlayback\(\)/)
  assert.match(hook, /playNextTrack\(\)/)
  assert.match(hook, /playPreviousTrack\(\)/)
})

test('the music page announces its track and labels both sliders', () => {
  const panel = read('src/renderer/src/components/MusicPanel.tsx')
  assert.match(
    panel,
    /className="music__meta"\s*role="status"\s*aria-live="polite"\s*aria-atomic="true"/,
    'a track change is not announced'
  )
  assert.match(panel, /step=\{1\}/, 'an arrow key on the seek slider moves a fraction of a second again')
  assert.match(
    panel,
    /aria-valuetext=\{\s*player\.duration > 0/,
    'the seek slider reads raw seconds instead of a position'
  )
  assert.match(
    panel,
    /aria-valuetext=\{`\$\{Math\.round\(/,
    'the volume slider has no percentage reading'
  )
})

test('the launcher can play, pause and skip without the page open', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  assert.match(launcher, /subscribeMusic/, 'the launcher does not know whether a track is loaded')
  assert.match(launcher, /const musicActions: LauncherAction\[\] = musicTrack/, 'there are no playback actions')
  for (const id of ['music-toggle', 'music-next', 'music-previous']) {
    assert.match(launcher, new RegExp(`id: '${id}'`), `${id} is missing`)
  }
  assert.match(launcher, /group: 'Music'/, 'the playback actions are not their own group')
  assert.match(launcher, /\.\.\.musicActions/, 'the playback actions never join the list')
  assert.match(launcher, /title: musicPlaying \? 'Pause music' : 'Play music'/, 'the toggle does not follow the player')
})

test('the Music tab marks a page that is still playing', () => {
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(panel, /const musicPlaying = useSyncExternalStore\(/, 'the panel does not subscribe to the player')
  assert.match(panel, /const live = tab\.view === 'music' && musicPlaying/, 'the tab never recognizes its own page')
  assert.match(panel, /data-playing=\{live \|\| undefined\}/, 'the tab carries no playing state')
  assert.match(panel, /aria-label=\{live \?/, 'the playing tab has no spoken state')
  assert.match(panel, /tool-panel__tab-live/, 'the tab draws no mark')
  const css = read('src/renderer/src/styles/global.css')
  assert.match(css, /\.tool-panel__tab-live \{[\s\S]{0,200}?background: var\(--accent\)/, 'the mark is not the accent dot')
})

test('the new playback strings read in Chinese', () => {
  for (const [key, zh] of [
    ['Play music', '播放音乐'],
    ['Pause music', '暂停音乐'],
    ['Next music track', '下一首'],
    ['Previous music track', '上一首'],
    ['playing', '播放中']
  ]) {
    assert.equal(translate(key, 'zh-CN'), zh, `${key} is not translated`)
  }
})
