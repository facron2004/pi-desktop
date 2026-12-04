import { useEffect } from 'react'
import {
  getMusicSnapshot,
  playNextTrack,
  playPreviousTrack,
  toggleMusicPlayback
} from '../lib/music-player'
import { musicKeyAction } from '../lib/music-keys'

/**
 * Hardware media keys for the one player of the app.
 *
 * The panel's page is mounted only while the reader is looking at it, so the
 * keys are installed on the window: a reader can pause or skip while reading a
 * conversation. It never acts before the first track is loaded, so the app does
 * not swallow the media keys of whatever else is playing on the machine.
 */
export function useMusicMediaKeys(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = musicKeyAction(event.key)
      if (!action) return
      if (!getMusicSnapshot().currentPath) return
      event.preventDefault()
      if (action === 'toggle') toggleMusicPlayback()
      else if (action === 'next') playNextTrack()
      else playPreviousTrack()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
