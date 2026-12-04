import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { musicTrackUrl } from '../src/shared/music'
import {
  parseMusicRange,
  resolveMusicTrack,
  scanMusicFolder,
  serveMusicRequest
} from '../src/main/music'
import {
  filterMusicTracks,
  formatPlaybackTime,
  musicFolderName,
  trackAlbum
} from '../src/renderer/src/lib/music-display'

/**
 * The music page's library door and its readings.
 *
 * Scanning, path containment and byte ranges are the parts that decide whether
 * a track plays at all; they are pure enough to test without an Electron window
 * or an audio element.
 */

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-desktop-music-'))
  await mkdir(path.join(root, 'Album 2'), { recursive: true })
  await mkdir(path.join(root, 'Album 10'), { recursive: true })
  await mkdir(path.join(root, '.hidden'), { recursive: true })
  await writeFile(path.join(root, 'Album 2', 'Second.mp3'), Buffer.alloc(10, 1))
  await writeFile(path.join(root, 'Album 10', 'Tenth.flac'), Buffer.alloc(20, 2))
  await writeFile(path.join(root, 'notes.txt'), 'not audio')
  await writeFile(path.join(root, '.hidden', 'secret.mp3'), Buffer.alloc(4, 3))
  return root
}

test('scan finds playable files, skips noise and sorts naturally', async () => {
  const root = await fixture()
  try {
    const library = await scanMusicFolder(root)
    assert.equal(path.resolve(library.folder), path.resolve(root))
    assert.equal(library.truncated, false)
    assert.deepEqual(
      library.tracks.map((track) => track.path),
      ['Album 2/Second.mp3', 'Album 10/Tenth.flac']
    )
    assert.deepEqual(
      library.tracks.map((track) => track.name),
      ['Second', 'Tenth']
    )
    assert.equal(library.tracks[0].size, 10)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a filesystem root is not a music folder', async () => {
  const root = await fixture()
  try {
    await assert.rejects(() => scanMusicFolder(path.parse(root).root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scan reports truncation instead of walking forever', async () => {
  const root = await fixture()
  try {
    const library = await scanMusicFolder(root, { maxTracks: 1 })
    assert.equal(library.truncated, true)
    assert.equal(library.tracks.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a track resolves only inside the folder and only with an audio extension', async () => {
  const root = await fixture()
  try {
    const track = await resolveMusicTrack(root, 'Album 2/Second.mp3')
    assert.ok(track)
    assert.equal(track?.mime, 'audio/mpeg')
    assert.equal(track?.size, 10)

    assert.equal(await resolveMusicTrack(root, '../outside.mp3'), null)
    assert.ok(await resolveMusicTrack(root, 'Album 2/../Album 10/Tenth.flac'))
    assert.equal(await resolveMusicTrack(root, 'notes.txt'), null)
    assert.equal(await resolveMusicTrack(root, path.join(os.tmpdir(), 'outside.mp3')), null)
    assert.ok(await resolveMusicTrack(root, '.hidden/secret.mp3'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a byte range is parsed or refused, never guessed', () => {
  assert.equal(parseMusicRange(null, 100), null)
  assert.deepEqual(parseMusicRange('bytes=0-9', 100), { start: 0, end: 9 })
  assert.deepEqual(parseMusicRange('bytes=10-', 100), { start: 10, end: 99 })
  assert.deepEqual(parseMusicRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.deepEqual(parseMusicRange('bytes=90-200', 100), { start: 90, end: 99 })
  assert.deepEqual(parseMusicRange('bytes=0-0,5-6', 100), { start: 0, end: 0 })
  assert.equal(parseMusicRange('bytes=100-', 100), 'invalid')
  assert.equal(parseMusicRange('bytes=5-1', 100), 'invalid')
  assert.equal(parseMusicRange('bytes=abc', 100), null)
  assert.equal(parseMusicRange('bytes=0-', 0), 'invalid')
})

test('a media response carries the whole file and honours a range', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-desktop-music-stream-'))
  try {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    await writeFile(path.join(root, 'song.mp3'), bytes)

    const full = await serveMusicRequest(root, new Request('pi-media://track/song.mp3'))
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('content-type'), 'audio/mpeg')
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.deepEqual(new Uint8Array(await full.arrayBuffer()), bytes)

    const partial = await serveMusicRequest(
      root,
      new Request('pi-media://track/song.mp3', { headers: { range: 'bytes=2-5' } })
    )
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10')
    assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), bytes.slice(2, 6))

    // The URL parser normalises a bare `..` before the handler runs; an encoded
    // slash survives it and decodes to a traversal the resolver must refuse.
    const outside = await serveMusicRequest(root, new Request('pi-media://track/..%2Foutside.mp3'))
    assert.equal(outside.status, 404)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a track URL encodes every segment and keeps the folder shape', () => {
  assert.equal(
    musicTrackUrl('Album 2/01 – 你好 #1.mp3'),
    'pi-media://track/Album%202/01%20%E2%80%93%20%E4%BD%A0%E5%A5%BD%20%231.mp3'
  )
  assert.equal(musicTrackUrl('/leading/slash.mp3'), 'pi-media://track/leading/slash.mp3')
})

class FakeAudio extends EventTarget {
  preload = ''
  volume = 1
  muted = false
  currentTime = 0
  duration = 30
  paused = true
  private source = ''

  get src(): string {
    return this.source
  }

  set src(value: string) {
    this.source = value
    this.paused = true
  }

  play(): Promise<void> {
    this.paused = false
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  }

  pause(): void {
    const wasPlaying = !this.paused
    this.paused = true
    if (wasPlaying) this.dispatchEvent(new Event('pause'))
  }

  load(): void {
    this.dispatchEvent(new Event('loadedmetadata'))
    this.dispatchEvent(new Event('durationchange'))
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.source = ''
  }

  getAttribute(name: string): string | null {
    return name === 'src' ? this.source || null : null
  }
}

test('the player keeps playing through a rescan and walks the list', async () => {
  const stored = new Map<string, string>()
  ;(globalThis as any).window = {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key)
    }
  }
  ;(globalThis as any).Audio = FakeAudio
  // The OS media session is what hardware media keys and the Windows media
  // overlay talk to. The mock records the handlers and the position readings so
  // the test can press them like the OS would.
  const mediaHandlers = new Map<string, (details?: any) => void>()
  const positions: { duration: number; position: number; playbackRate: number }[] = []
  const mediaSession = {
    metadata: null as unknown,
    playbackState: 'none',
    setActionHandler: (name: string, handler: (details?: any) => void) => {
      mediaHandlers.set(name, handler)
    },
    setPositionState: (state: { duration: number; position: number; playbackRate: number }) => {
      positions.push(state)
    }
  }
  ;(globalThis as any).MediaMetadata = class {
    title: string | undefined
    artist: string | undefined
    album: string | undefined
    constructor(init: { title?: string; artist?: string; album?: string }) {
      this.title = init.title
      this.artist = init.artist
      this.album = init.album
    }
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaSession },
    configurable: true
  })

  const player = await import('../src/renderer/src/lib/music-player')
  const first = { path: 'Album/First.mp3', name: 'First', size: 10 }
  const second = { path: 'Album/Second.mp3', name: 'Second', size: 20 }
  const library = { folder: '/music', tracks: [first, second], truncated: false }

  player.setMusicLibrary(library)
  assert.equal(player.getMusicSnapshot().currentPath, first.path)
  assert.equal(player.getMusicSnapshot().playing, false)

  player.toggleMusicPlayback()
  await Promise.resolve()
  assert.equal(player.getMusicSnapshot().playing, true)

  // A rescan of the same folder updates the list but must not interrupt the
  // track the reader is listening to.
  player.setMusicLibrary(library)
  assert.equal(player.getMusicSnapshot().playing, true)
  assert.equal(player.getMusicSnapshot().currentPath, first.path)

  player.playNextTrack()
  await Promise.resolve()
  assert.equal(player.getMusicSnapshot().currentPath, second.path)
  assert.equal(player.getMusicSnapshot().playing, true)

  player.setMusicVolume(0.35)
  assert.equal(player.getMusicSnapshot().volume, 0.35)
  assert.equal(stored.get('pi-desktop.music.volume'), '0.35')

  player.cycleMusicRepeat()
  assert.equal(player.getMusicSnapshot().repeat, 'all')

  // The OS media session is wired: hardware media keys and the overlay's
  // scrubber reach the same player the page does.
  for (const name of [
    'play',
    'pause',
    'nexttrack',
    'previoustrack',
    'stop',
    'seekto',
    'seekbackward',
    'seekforward'
  ]) {
    assert.equal(typeof mediaHandlers.get(name), 'function', `the media session has no ${name} handler`)
  }
  const metadata = mediaSession.metadata as { title?: string; artist?: string; album?: string } | null
  assert.equal(metadata?.title, second.name, 'the media session does not name the current track')
  assert.equal(metadata?.artist, 'Album')
  assert.equal(mediaSession.playbackState, 'playing')
  assert.ok(positions.length > 0, 'the media session never learned where the track is')
  assert.equal(positions.at(-1)?.duration, 30)
  mediaHandlers.get('seekto')!({ seekTime: 12 })
  assert.equal(player.getMusicSnapshot().time, 12)
  mediaHandlers.get('seekforward')!({ seekOffset: 5 })
  assert.equal(player.getMusicSnapshot().time, 17)
  mediaHandlers.get('seekbackward')!({ seekOffset: 5 })
  assert.equal(player.getMusicSnapshot().time, 12)
  mediaHandlers.get('stop')!()
  assert.equal(player.getMusicSnapshot().playing, false)

  player.clearMusicLibrary()
  assert.equal(player.getMusicSnapshot().folder, '')
  assert.equal(player.getMusicSnapshot().currentPath, null)
  assert.equal(player.getMusicSnapshot().playing, false)
})

test('the page readings stay short and filter on name or folder', () => {
  assert.equal(formatPlaybackTime(0), '0:00')
  assert.equal(formatPlaybackTime(65), '1:05')
  assert.equal(formatPlaybackTime(3725), '1:02:05')
  assert.equal(formatPlaybackTime(Number.NaN), '0:00')

  const tracks = [
    { path: 'Daft Punk/One More Time.mp3', name: 'One More Time', size: 1 },
    { path: 'Daft Punk/Aerodynamic.mp3', name: 'Aerodynamic', size: 1 },
    { path: 'Other/One.mp3', name: 'One', size: 1 }
  ]
  assert.equal(filterMusicTracks(tracks, 'one').length, 2)
  assert.equal(filterMusicTracks(tracks, 'daft').length, 2)
  assert.equal(filterMusicTracks(tracks, '').length, 3)

  assert.equal(trackAlbum(tracks[0]), 'Daft Punk')
  assert.equal(trackAlbum({ path: 'root.mp3' }), '')
  assert.equal(musicFolderName('C:\\Music\\Favorites'), 'Favorites')
  assert.equal(musicFolderName('/home/me/Music/'), 'Music')
})
