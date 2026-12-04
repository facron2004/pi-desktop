import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent
} from 'react'
import {
  FolderOpen,
  ListMusic,
  Loader2,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  RotateCw,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX
} from 'lucide-react'
import type { MusicTrack } from '@shared/music'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { rowIndexAfterKey } from '../lib/row-nav'
import { formatPlaybackTime, filterMusicTracks, musicFolderName, trackAlbum } from '../lib/music-display'
import {
  cycleMusicRepeat,
  getMusicSnapshot,
  pauseMusic,
  playMusicTrack,
  playNextTrack,
  playPreviousTrack,
  seekMusic,
  setMusicLibrary,
  setMusicVolume,
  subscribeMusic,
  toggleMusicMute,
  toggleMusicPlayback,
  toggleMusicShuffle,
  type MusicRepeat
} from '../lib/music-player'
import '../styles/music.css'

/**
 * The right panel's music player.
 *
 * The page owns no audio element: it draws the one in `lib/music-player.ts`, so
 * switching tabs or closing the panel does not stop the track. The folder is a
 * setting, because the main process must know it to serve the files — the
 * page only ever names a track by its path inside that folder.
 */

const PAGE_SIZE = 100

const REPEAT_LABEL: Record<MusicRepeat, string> = {
  off: 'Repeat is off',
  all: 'Repeat the playlist',
  one: 'Repeat this track'
}

export function MusicPanel() {
  const t = useT()
  const folder = useAppStore((state) => state.settings.musicFolder ?? '')
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const player = useSyncExternalStore(subscribeMusic, getMusicSnapshot, getMusicSnapshot)
  const [scanning, setScanning] = useState(false)
  const [scanFailed, setScanFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [focusPath, setFocusPath] = useState<string | null>(null)
  // A folder that failed to scan must not be retried by the effect on every
  // render it causes: the failure leaves the player without a folder, which
  // looks exactly like "not scanned yet". The ref remembers the attempt; the
  // Refresh control is the deliberate retry.
  const scannedFolder = useRef<string | null>(null)

  const track = useMemo(
    () => player.tracks.find((entry) => entry.path === player.currentPath),
    [player.currentPath, player.tracks]
  )
  const filtered = useMemo(() => filterMusicTracks(player.tracks, query), [player.tracks, query])
  const visible = useMemo(() => filtered.slice(0, limit), [filtered, limit])
  const hidden = filtered.length - visible.length
  const tabbablePath =
    visible.find((entry) => entry.path === focusPath)?.path ??
    visible.find((entry) => entry.path === player.currentPath)?.path ??
    visible[0]?.path

  // Scan when the page opens on a folder whose library is not loaded. A rescan
  // of the same folder keeps whatever is playing (`setMusicLibrary`).
  useEffect(() => {
    if (!folder) {
      scannedFolder.current = null
      return
    }
    if (player.folder === folder) {
      scannedFolder.current = folder
      return
    }
    if (scannedFolder.current === folder) return
    scannedFolder.current = folder
    let cancelled = false
    setScanning(true)
    setScanFailed(false)
    void window.pi.music
      .scan()
      .then((library) => {
        // The scan outlives a folder change by a moment. Applying its answer
        // then would put the old folder's tracks back after the reader picked
        // a new one, so the saved folder is the authority, not the promise.
        if (cancelled || useAppStore.getState().settings.musicFolder !== folder) return
        if (!library) {
          setScanFailed(true)
          return
        }
        setScanFailed(false)
        setMusicLibrary(library)
      })
      .catch(() => {
        if (!cancelled && useAppStore.getState().settings.musicFolder === folder) {
          setScanFailed(true)
        }
      })
      .finally(() => {
        if (!cancelled && useAppStore.getState().settings.musicFolder === folder) {
          setScanning(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [folder, player.folder])

  useEffect(() => {
    setLimit(PAGE_SIZE)
  }, [query])

  const rescan = async (): Promise<void> => {
    if (!folder) return
    const target = folder
    setScanning(true)
    setScanFailed(false)
    try {
      const library = await window.pi.music.scan()
      if (useAppStore.getState().settings.musicFolder !== target) return
      if (!library) {
        setScanFailed(true)
        return
      }
      setScanFailed(false)
      setMusicLibrary(library)
    } catch {
      if (useAppStore.getState().settings.musicFolder === target) setScanFailed(true)
    } finally {
      if (useAppStore.getState().settings.musicFolder === target) setScanning(false)
    }
  }

  const chooseFolder = async (): Promise<void> => {
    setScanning(true)
    setScanFailed(false)
    try {
      const library = await window.pi.music.pickFolder()
      if (!library) return
      try {
        await updateSettings({ musicFolder: library.folder })
      } catch {
        showToast(t('Could not save the music folder.'), 'error')
        return
      }
      setMusicLibrary(library)
      setQuery('')
      setLimit(PAGE_SIZE)
    } catch {
      showToast(t('Could not open the music folder.'), 'error')
    } finally {
      setScanning(false)
    }
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target
    if (!(target instanceof HTMLElement) || !target.matches('[data-music-track]')) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-music-track]')]
    const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
    if (next === undefined) return
    event.preventDefault()
    rows[next]?.focus()
  }

  const onFilterChange = (event: ChangeEvent<HTMLInputElement>): void => setQuery(event.target.value)

  const hasLibrary = Boolean(player.folder)
  const repeatLabel = t(REPEAT_LABEL[player.repeat])

  return (
    <div className="music-page">
      <div className="music__head">
        <div className="music__folder" title={player.folder || folder}>
          <FolderOpen size={14} strokeWidth={1.7} aria-hidden="true" />
          <span className="music__folder-name">
            {musicFolderName(player.folder || folder) || t('No folder chosen')}
          </span>
        </div>
        <div className="music__head-actions">
          <button
            type="button"
            className="icon-btn"
            title={t('Rescan the music folder')}
            aria-label={t('Rescan the music folder')}
            disabled={!folder || scanning}
            onClick={() => void rescan()}
          >
            <RotateCw size={15} strokeWidth={1.7} className={scanning ? 'spin' : undefined} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={hasLibrary ? t('Choose another music folder') : t('Choose a music folder')}
            aria-label={hasLibrary ? t('Choose another music folder') : t('Choose a music folder')}
            onClick={() => void chooseFolder()}
          >
            <FolderOpen size={16} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      {!hasLibrary ? (
        <div className="music__empty">
          {scanning ? <Loader2 size={26} className="spin" aria-hidden="true" /> : <Music size={28} strokeWidth={1.5} aria-hidden="true" />}
          <h2>{scanning ? t('Scanning the folder…') : t('Music while you work')}</h2>
          <p>
            {scanFailed
              ? t('The music folder is no longer available. Choose another one.')
              : t('Choose a folder of audio files. The player keeps playing while you use the conversation.')}
          </p>
          <button type="button" className="btn btn--primary" disabled={scanning} onClick={() => void chooseFolder()}>
            <FolderOpen size={14} strokeWidth={1.8} />
            {t('Choose a music folder')}
          </button>
        </div>
      ) : (
        <>
          {track ? (
            <div className="music__now">
              <div className="music__art" data-playing={player.playing || undefined} aria-hidden="true">
                {player.playing ? (
                  <span className="music__bars">
                    <span />
                    <span />
                    <span />
                  </span>
                ) : (
                  <Music size={20} strokeWidth={1.6} />
                )}
              </div>
              <div
                className="music__meta"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                <div className="music__title" title={track.path}>
                  {track.name}
                </div>
                <div className="music__album" title={track.path}>
                  {trackAlbum(track) || t('Music folder')}
                </div>
              </div>
              {player.loading && !player.playing ? (
                <Loader2 size={15} className="spin music__now-wait" aria-hidden="true" />
              ) : null}
            </div>
          ) : null}

          <div className="music__progress">
            <span className="music__time">{formatPlaybackTime(player.time)}</span>
            <input
              className="music__range music__range--seek"
              type="range"
              min={0}
              // One-second arrows: a 0.1s step made the keyboard's seek
              // practically useless (forty presses for four seconds).
              step={1}
              max={Math.max(player.duration, 0)}
              value={player.duration > 0 ? Math.min(player.time, player.duration) : 0}
              disabled={!track || player.duration <= 0}
              aria-label={t('Seek')}
              aria-valuetext={
                player.duration > 0
                  ? `${formatPlaybackTime(player.time)} / ${formatPlaybackTime(player.duration)}`
                  : undefined
              }
              onChange={(event) => seekMusic(Number(event.target.value))}
            />
            <span className="music__time">{player.duration > 0 ? formatPlaybackTime(player.duration) : '--:--'}</span>
          </div>

          <div className="music__controls">
            <button
              type="button"
              className="music__control"
              title={player.shuffle ? t('Shuffle is on') : t('Shuffle')}
              aria-label={player.shuffle ? t('Shuffle is on') : t('Shuffle')}
              aria-pressed={player.shuffle}
              data-active={player.shuffle || undefined}
              onClick={toggleMusicShuffle}
            >
              <Shuffle size={15} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="music__control"
              title={t('Previous track')}
              aria-label={t('Previous track')}
              disabled={!track}
              onClick={playPreviousTrack}
            >
              <SkipBack size={17} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="music__play"
              title={player.playing ? t('Pause') : t('Play')}
              aria-label={player.playing ? t('Pause') : t('Play')}
              disabled={!track}
              onClick={() => {
                if (player.playing) pauseMusic()
                else toggleMusicPlayback()
              }}
            >
              {player.playing ? (
                <Pause size={18} strokeWidth={1.9} />
              ) : (
                <Play size={18} strokeWidth={1.9} />
              )}
            </button>
            <button
              type="button"
              className="music__control"
              title={t('Next track')}
              aria-label={t('Next track')}
              disabled={!track}
              onClick={playNextTrack}
            >
              <SkipForward size={17} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="music__control"
              title={repeatLabel}
              aria-label={repeatLabel}
              aria-pressed={player.repeat !== 'off'}
              data-active={player.repeat !== 'off' || undefined}
              onClick={cycleMusicRepeat}
            >
              {player.repeat === 'one' ? (
                <Repeat1 size={15} strokeWidth={1.8} />
              ) : (
                <Repeat size={15} strokeWidth={1.8} />
              )}
            </button>
            <div className="music__volume">
              <button
                type="button"
                className="music__control"
                title={player.muted ? t('Unmute') : t('Mute')}
                aria-label={player.muted ? t('Unmute') : t('Mute')}
                aria-pressed={player.muted}
                onClick={toggleMusicMute}
              >
                {player.muted || player.volume === 0 ? (
                  <VolumeX size={15} strokeWidth={1.8} />
                ) : (
                  <Volume2 size={15} strokeWidth={1.8} />
                )}
              </button>
              <input
                className="music__range music__range--volume"
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={player.muted ? 0 : player.volume}
                aria-label={t('Volume')}
                aria-valuetext={`${Math.round((player.muted ? 0 : player.volume) * 100)}%`}
                onChange={(event) => setMusicVolume(Number(event.target.value))}
              />
            </div>
          </div>

          {player.error ? (
            <p className="music__note" role="status">
              {t(player.error)}
            </p>
          ) : null}
          {scanFailed ? (
            <p className="music__note" role="status">
              {t('The music folder is no longer available. Choose another one.')}{' '}
              <button type="button" className="music__link" onClick={() => void chooseFolder()}>
                {t('Choose another folder')}
              </button>
            </p>
          ) : null}

          <div className="music__playlist">
            <div className="music__list-head">
              <label className="music__filter">
                <Search size={13} strokeWidth={1.8} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  placeholder={t('Filter tracks')}
                  aria-label={t('Filter tracks')}
                  onChange={onFilterChange}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape' || !query) return
                    // A filter clears before anything else claims Escape.
                    event.preventDefault()
                    setQuery('')
                  }}
                />
              </label>
              <span className="music__count">
                {t('{count} tracks').replace('{count}', String(filtered.length))}
              </span>
            </div>

            {visible.length > 0 ? (
              <div
                className="music__rows"
                role="listbox"
                aria-label={t('Playlist')}
                onKeyDown={onListKeyDown}
              >
                {visible.map((entry) => (
                  <TrackRow
                    key={entry.path}
                    track={entry}
                    active={entry.path === player.currentPath}
                    playing={player.playing && entry.path === player.currentPath}
                    tabbable={entry.path === tabbablePath}
                    onFocus={() => setFocusPath(entry.path)}
                    onPlay={() => {
                      setFocusPath(entry.path)
                      playMusicTrack(entry.path)
                    }}
                  />
                ))}
              </div>
            ) : (
              <div className="music__no-tracks">
                {scanning ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <ListMusic size={18} strokeWidth={1.6} aria-hidden="true" />}
                <p>
                  {scanning
                    ? t('Scanning the folder…')
                    : query
                      ? t('No track matches that name.')
                      : t('No music files in this folder.')}
                </p>
              </div>
            )}

            {hidden > 0 ? (
              <button type="button" className="music__more" onClick={() => setLimit((value) => value + PAGE_SIZE)}>
                {t('Show {count} more').replace('{count}', String(Math.min(hidden, PAGE_SIZE)))}
              </button>
            ) : null}
            {player.truncated ? (
              <p className="music__note music__note--scan">
                {t('The scan stopped early; some files are not listed.')}
                <button type="button" className="music__link" onClick={() => void rescan()}>
                  {t('Rescan')}
                </button>
              </p>
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}

function TrackRow({
  track,
  active,
  playing,
  tabbable,
  onFocus,
  onPlay
}: {
  track: MusicTrack
  active: boolean
  playing: boolean
  tabbable: boolean
  onFocus: () => void
  onPlay: () => void
}) {
  const album = trackAlbum(track)
  return (
    <button
      type="button"
      role="option"
      className="music__row"
      data-music-track={track.path}
      data-active={active || undefined}
      aria-selected={active}
      tabIndex={tabbable ? 0 : -1}
      title={track.path}
      onFocus={onFocus}
      onClick={onPlay}
    >
      <span className="music__row-mark" aria-hidden="true">
        {playing ? <Volume2 size={13} strokeWidth={1.9} /> : <Music size={12} strokeWidth={1.6} />}
      </span>
      <span className="music__row-text">
        <span className="music__row-name">{track.name}</span>
        {album ? <span className="music__row-album">{album}</span> : null}
      </span>
    </button>
  )
}
