import { useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { hasAnyCustomShortcut } from '../../lib/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { ShortcutsList } from '../ShortcutsList'

/** The shortcut table as a settings page. `Ctrl+/` opens the same list in a
 *  modal; both render `ShortcutsList`, so they can never show two different
 *  tables. Only the settings page lets chords be edited, added or removed. */
export function ShortcutsSettings() {
  const t = useT()
  const bindings = useAppStore((state) => state.settings.shortcutBindings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const hasCustom = hasAnyCustomShortcut(bindings)
  const [resetting, setResetting] = useState(false)
  const [rowSaving, setRowSaving] = useState(false)
  const pageRef = useRef<HTMLDivElement>(null)
  const busy = resetting || rowSaving

  return (
    <div className="settings-page shortcuts-page" ref={pageRef}>
      <header className="shortcuts-page__head">
        <div>
          <p>{t('Keyboard shortcuts for quick navigation and control.')}</p>
        </div>
        {hasCustom ? (
          <button
            type="button"
            className="shortcuts-reset-all"
            disabled={busy}
            aria-busy={resetting || undefined}
            onClick={() => {
              if (busy) return
              setResetting(true)
              void updateSettings({ shortcutBindings: {} }, { shortcutBindings: bindings })
                .then(() => {
                  // Resetting removes the custom bindings and unmounts this button,
                  // so move keyboard focus onto the list instead of dropping it to body.
                  requestAnimationFrame(() => {
                    const target = pageRef.current?.querySelector<HTMLButtonElement>(
                      '.shortcut-pill--editable, .shortcut-pill--add-empty, .shortcut-icon-btn--add'
                    )
                    target?.focus()
                  })
                })
                .catch((error: unknown) => showToast(t(errorText(error)), 'error'))
                .finally(() => setResetting(false))
            }}
          >
            <RotateCcw size={13} className={resetting ? 'spin' : undefined} />
            <span>{t(resetting ? 'Resetting…' : 'Reset all')}</span>
          </button>
        ) : null}
      </header>
      <ShortcutsList editable searchable={false} locked={resetting} onSavingChange={setRowSaving} />
    </div>
  )
}
