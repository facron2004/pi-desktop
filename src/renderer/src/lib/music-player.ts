import { musicTrackUrl, type MusicLibrary, type MusicTrack } from '@shared/music'
import { musicFolderName, trackAlbum } from './music-display'

/**
 * The one audio element of the app, and the state the panel draws.
 *
 * The element lives at module scope on purpose. The side panel unmounts a page
 * when its tab closes, and a player owned by a React component would stop the
 * moment the reader looked at the conversation — the one thing a music player
 * must not do. The panel subscribes to this store instead, so closing it hides
 * the controls but leaves the track playing.
 *
 * Everything is local to the renderer; the bytes come from the `pi-media`
 * scheme the main process serves inside the folder the reader picked.
 */

export type MusicRepeat = 'off' | 'all' | 'one'

export interface MusicPlayerSnapshot {
  /** Canonical folder being played, or '' before one is picked. */
  folder: string
  tracks: MusicTrack[]
  /** The scan stopped at its cap, so the library is a page of the folder. */
  truncated: boolean
  /** Relative path of the selected track, or null for an empty library. */
  currentPath: string | null
  playing: boolean
  /** The element is waiting for data (a seek, a cold read, a slow disk). */
  loading: boolean
  time: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: MusicRepeat
  /** A translation key for the page's note, or null. */
  error: string | null
}

const STORAGE = {
  volume: 'pi-desktop.music.volume',
  muted: 'pi-desktop.music.muted',
  shuffle: 'pi-desktop.music.shuffle',
  repeat: 'pi-desktop.music.repeat',
  track: 'pi-desktop.music.track'
} as const

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* A full or disabled store only means the preference is not remembered. */
  }
}

function storedVolume(): number {
  const raw = readStored(STORAGE.volume)
  if (raw === null) return 0.8
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0.8
}

function storedFlag(key: string, fallback: boolean): boolean {
  const value = readStored(key)
  return value === null ? fallback : value === 'true'
}

function storedRepeat(): MusicRepeat {
  const value = readStored(STORAGE.repeat)
  return value === 'all' || value === 'one' ? value : 'off'
}

let snapshot: MusicPlayerSnapshot = {
  folder: '',
  tracks: [],
  truncated: false,
  currentPath: null,
  playing: false,
  loading: false,
  time: 0,
  duration: 0,
  volume: storedVolume(),
  muted: storedFlag(STORAGE.muted, false),
  shuffle: storedFlag(STORAGE.shuffle, false),
  repeat: storedRepeat(),
  error: null
}

const listeners = new Set<() => void>()

export function subscribeMusic(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getMusicSnapshot(): MusicPlayerSnapshot {
  return snapshot
}

function patch(next: Partial<MusicPlayerSnapshot>): void {
  snapshot = { ...snapshot, ...next }
  for (const listener of listeners) listener()
}

let audio: HTMLAudioElement | null = null
let loadedPath: string | null = null

function currentTrack(): MusicTrack | undefined {
  if (!snapshot.currentPath) return undefined
  return snapshot.tracks.find((track) => track.path === snapshot.currentPath)
}

function ensureAudio(): HTMLAudioElement {
  if (audio) return audio
  const element = new Audio()
  element.preload = 'metadata'
  element.volume = snapshot.volume
  element.muted = snapshot.muted
  element.addEventListener('play', () => {
    patch({ playing: true, error: null })
    syncPlaybackState()
  })
  element.addEventListener('pause', () => {
    patch({ playing: false, loading: false })
    syncPlaybackState()
  })
  element.addEventListener('timeupdate', () => {
    patch({ time: element.currentTime })
    syncPositionState()
    syncPlaybackState()
  })
  const readDuration = () => {
    patch({
      duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : 0,
      loading: false
    })
    syncPositionState(true)
    syncPlaybackState()
  }
  element.addEventListener('durationchange', readDuration)
  element.addEventListener('loadedmetadata', readDuration)
  element.addEventListener('waiting', () => patch({ loading: true }))
  element.addEventListener('canplay', () => patch({ loading: false }))
  element.addEventListener('playing', () => {
    patch({ playing: true, loading: false })
    syncPlaybackState()
  })
  element.addEventListener('ended', () => handleTrackEnded())
  element.addEventListener('error', () => {
    // An empty source (a cleared library) is not a failed track.
    if (!element.getAttribute('src')) return
    patch({ playing: false, loading: false, error: 'This track could not be played.' })
  })
  audio = element
  bindMediaSession()
  return element
}

function bindMediaSession(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  const session = navigator.mediaSession
  if (!session) return
  try {
    session.setActionHandler('play', () => {
      if (!snapshot.playing) toggleMusicPlayback()
    })
    session.setActionHandler('pause', () => pauseMusic())
    session.setActionHandler('nexttrack', () => playNextTrack())
    session.setActionHandler('previoustrack', () => playPreviousTrack())
    // The OS panel's scrubber is part of "media keys" once a track has media
    // metadata: without those handlers the overlay shows a bar that does
    // nothing. Seeking goes through the same `seekMusic` the page's slider
    // uses, so a pre-metadata seek is ignored rather than guessed.
    session.setActionHandler('stop', () => pauseMusic())
    session.setActionHandler('seekto', (details) => {
      if (typeof details.seekTime === 'number') seekMusic(details.seekTime)
    })
    // The overlay's skip buttons carry their own offset (10s by default); use
    // it when the platform sends one, so a reader's configured skip works.
    const skip = (direction: 1 | -1) => (details?: { seekOffset?: number }) => {
      const offset = typeof details?.seekOffset === 'number' ? details.seekOffset : 10
      seekMusic(snapshot.time + direction * offset)
    }
    session.setActionHandler('seekbackward', skip(-1))
    session.setActionHandler('seekforward', skip(1))
  } catch {
    /* A platform without media keys simply has none. */
  }
}

/** The last whole second pushed to the OS; timeupdate fires several times a second. */
let lastPositionSecond = -1

/**
 * Tell the OS media session where the track is.
 *
 * `setPositionState` throws when the position runs past the duration (a seek
 * racing a short file), so the value is clamped and the call is guarded like
 * every other media-session convenience: the page plays either way.
 */
function syncPositionState(force = false): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  const session = navigator.mediaSession
  if (!session || typeof session.setPositionState !== 'function') return
  const duration = snapshot.duration
  if (!(duration > 0)) return
  const position = Math.max(0, Math.min(snapshot.time, duration))
  if (!Number.isFinite(position)) return
  const whole = Math.floor(position)
  if (!force && whole === lastPositionSecond) return
  try {
    session.setPositionState({
      duration,
      position,
      playbackRate: audio?.playbackRate ?? 1
    })
    lastPositionSecond = whole
  } catch {
    /* The overlay is a convenience, not part of playing. */
  }
}

function syncPlaybackState(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  const session = navigator.mediaSession
  if (!session) return
  try {
    session.playbackState = snapshot.playing ? 'playing' : 'paused'
  } catch {
    /* Some builds expose the session read-only. */
  }
}

function updateMediaSession(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  try {
    const track = currentTrack()
    if (!track) {
      navigator.mediaSession.metadata = null
      return
    }
    if (typeof MediaMetadata === 'undefined') return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.name,
      artist: trackAlbum(track) || 'Music',
      album: musicFolderName(snapshot.folder) || 'Music'
    })
  } catch {
    /* Artwork and metadata are a convenience, not part of playing. */
  }
}

async function startPlayback(element: HTMLAudioElement): Promise<void> {
  try {
    await element.play()
    patch({ playing: true, error: null })
  } catch {
    patch({
      playing: false,
      loading: false,
      error: 'Playback could not start. Press play to try again.'
    })
  }
}

function loadTrack(path: string, autoplay: boolean): void {
  const track = snapshot.tracks.find((item) => item.path === path)
  if (!track) return
  const element = ensureAudio()
  loadedPath = path
  lastPositionSecond = -1
  writeStored(STORAGE.track, path)
  patch({
    currentPath: path,
    time: 0,
    duration: 0,
    error: null,
    loading: autoplay,
    playing: false
  })
  try {
    element.src = musicTrackUrl(path)
    element.load()
  } catch {
    patch({ error: 'This track could not be played.' })
    return
  }
  updateMediaSession()
  if (autoplay) void startPlayback(element)
}

function stopElement(): void {
  if (!audio) return
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
  loadedPath = null
}

/**
 * Point the player at a scanned folder.
 *
 * A rescan of the same folder keeps the track that is playing. A different
 * folder stops the old one; the new folder starts on the track the reader last
 * played from it when that file still exists, else on the first track, and it
 * starts paused — opening the page is not a request to play.
 */
export function setMusicLibrary(library: MusicLibrary | null): void {
  if (!library) {
    clearMusicLibrary()
    return
  }
  const folderChanged = snapshot.folder !== library.folder
  if (folderChanged) {
    stopElement()
    lastPositionSecond = -1
  }

  const paths = new Set(library.tracks.map((track) => track.path))
  let nextPath = snapshot.currentPath && paths.has(snapshot.currentPath) ? snapshot.currentPath : null
  if (!nextPath && loadedPath && paths.has(loadedPath)) nextPath = loadedPath
  if (!nextPath) {
    const remembered = readStored(STORAGE.track)
    if (remembered && paths.has(remembered)) nextPath = remembered
  }
  if (!nextPath) nextPath = library.tracks[0]?.path ?? null

  patch({
    folder: library.folder,
    tracks: library.tracks,
    truncated: library.truncated,
    currentPath: nextPath,
    ...(folderChanged ? { playing: false, time: 0, duration: 0, loading: false } : {}),
    error: null
  })

  if (!nextPath) {
    stopElement()
    updateMediaSession()
    return
  }
  if (folderChanged || loadedPath !== nextPath) {
    loadTrack(nextPath, false)
  }
}

/** Forget the folder and stop the element; the library itself lives in settings. */
export function clearMusicLibrary(): void {
  stopElement()
  lastPositionSecond = -1
  patch({
    folder: '',
    tracks: [],
    truncated: false,
    currentPath: null,
    playing: false,
    loading: false,
    time: 0,
    duration: 0,
    error: null
  })
  updateMediaSession()
  syncPlaybackState()
}

/** Play one track from the list, loading it first when it is not the loaded one. */
export function playMusicTrack(path: string): void {
  if (!snapshot.tracks.some((track) => track.path === path)) return
  if (loadedPath === path) {
    if (!snapshot.playing) void startPlayback(ensureAudio())
    return
  }
  loadTrack(path, true)
}

export function toggleMusicPlayback(): void {
  if (snapshot.playing) {
    audio?.pause()
    return
  }
  if (!snapshot.currentPath) {
    const first = snapshot.tracks[0]
    if (first) loadTrack(first.path, true)
    return
  }
  if (loadedPath === snapshot.currentPath) {
    void startPlayback(ensureAudio())
    return
  }
  loadTrack(snapshot.currentPath, true)
}

export function pauseMusic(): void {
  audio?.pause()
}

export function seekMusic(seconds: number): void {
  if (loadedPath !== snapshot.currentPath) return
  const element = ensureAudio()
  const duration = Number.isFinite(element.duration) && element.duration > 0
    ? element.duration
    : snapshot.duration
  if (duration <= 0 || !Number.isFinite(seconds)) return
  const next = Math.min(Math.max(seconds, 0), duration)
  try {
    element.currentTime = next
    patch({ time: next })
    syncPositionState(true)
  } catch {
    /* Seeking before the metadata is read is ignored; the next drag works. */
  }
}

function nextTrackIndex(): number | null {
  const count = snapshot.tracks.length
  if (count === 0) return null
  const index = snapshot.currentPath
    ? snapshot.tracks.findIndex((track) => track.path === snapshot.currentPath)
    : -1
  if (snapshot.shuffle && count > 1) {
    let candidate = index
    while (candidate === index) candidate = Math.floor(Math.random() * count)
    return candidate
  }
  if (index + 1 < count) return index + 1
  if (snapshot.repeat === 'all') return 0
  return null
}

/** Move to the next track; at the end of a non-repeating list it stops. */
export function playNextTrack(): void {
  const next = nextTrackIndex()
  if (next === null) {
    audio?.pause()
    return
  }
  const track = snapshot.tracks[next]
  if (track) loadTrack(track.path, true)
}

/** Restart the track when it has been playing a moment, else step back one. */
export function playPreviousTrack(): void {
  if (loadedPath === snapshot.currentPath && audio && audio.currentTime > 3) {
    try {
      audio.currentTime = 0
      patch({ time: 0 })
    } catch {
      /* The element is not ready yet; pressing again after metadata works. */
    }
    return
  }
  const count = snapshot.tracks.length
  if (count === 0) return
  const index = snapshot.currentPath
    ? snapshot.tracks.findIndex((track) => track.path === snapshot.currentPath)
    : -1
  const previous = index > 0 ? index - 1 : snapshot.repeat === 'all' ? count - 1 : 0
  const track = snapshot.tracks[previous]
  if (track) loadTrack(track.path, snapshot.playing)
}

function handleTrackEnded(): void {
  if (snapshot.repeat === 'one' && loadedPath) {
    const element = ensureAudio()
    try {
      element.currentTime = 0
      void startPlayback(element)
    } catch {
      /* Falling through to the next track is better than a silent player. */
    }
    return
  }
  const next = nextTrackIndex()
  if (next === null) {
    patch({ playing: false, time: snapshot.duration })
    return
  }
  const track = snapshot.tracks[next]
  if (track) loadTrack(track.path, true)
}

export function setMusicVolume(volume: number): void {
  const next = Number.isFinite(volume) ? Math.min(Math.max(volume, 0), 1) : 0.8
  const element = ensureAudio()
  element.volume = next
  element.muted = false
  patch({ volume: next, muted: false })
  writeStored(STORAGE.volume, String(next))
  writeStored(STORAGE.muted, 'false')
}

export function toggleMusicMute(): void {
  const element = ensureAudio()
  const muted = !snapshot.muted
  element.muted = muted
  patch({ muted })
  writeStored(STORAGE.muted, String(muted))
}

export function toggleMusicShuffle(): void {
  const shuffle = !snapshot.shuffle
  patch({ shuffle })
  writeStored(STORAGE.shuffle, String(shuffle))
}

export function cycleMusicRepeat(): void {
  const repeat: MusicRepeat =
    snapshot.repeat === 'off' ? 'all' : snapshot.repeat === 'all' ? 'one' : 'off'
  patch({ repeat })
  writeStored(STORAGE.repeat, repeat)
}
