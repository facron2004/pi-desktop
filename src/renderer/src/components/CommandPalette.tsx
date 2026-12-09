import { useEffect, useRef } from 'react'
import { Command as CommandIcon } from 'lucide-react'
import type { AppLanguage, PiCommand } from '@shared/types'
import { appCommandName } from '../lib/app-commands'
import { commandIcon } from '../lib/command-source'
import { commandDisplayName } from '../lib/command-label'
import { useT } from '../lib/i18n'
import { useHoverSelection } from '../lib/pointer-hover'
import { revealRow } from '../lib/reveal-scroll'

interface CommandPaletteProps {
  id?: string
  commands: PiCommand[]
  query: string
  activeIndex: number
  language: AppLanguage
  loading?: boolean
  onActiveChange: (index: number) => void
  onSelect: (command: PiCommand) => void
}

export function CommandPalette({
  id,
  commands,
  query,
  activeIndex,
  language,
  loading = false,
  onActiveChange,
  onSelect
}: CommandPaletteProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const t = useT()
  const hoverSelection = useHoverSelection(onActiveChange)

  useEffect(() => {
    // Only the list scrolls, and a row never lands flush on its edge: see
    // `lib/reveal-scroll.ts` for why `scrollIntoView({ block: 'nearest' })` was
    // the wrong tool (it moved the palette card and the page with it).
    revealRow(listRef.current?.querySelector<HTMLElement>('[data-active="true"]') ?? null)
  }, [activeIndex])

  return (
    <div
      className="palette"
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={t('Commands')}
      aria-busy={loading}
      // Keep focus in the composer textarea while clicking options or dragging
      // the list scrollbar, so onBlur does not dismiss the popup mid-gesture.
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="palette__head">
        <CommandIcon size={12} />
        <span>
          {query ? (
            <>
              {t('Commands matching')} <code>/{query}</code>
            </>
          ) : (
            t('Commands')
          )}
        </span>
        <span className="palette__count">{loading ? '…' : commands.length}</span>
      </div>

      {commands.length === 0 ? (
        <div className="palette__empty">
          {loading ? (
            t('Loading skills…')
          ) : (
            <>
              {t('No command matches')} <code>/{query}</code>.
              <br />
              {t('Try')} <code>/help</code> {t('or')} <code>/model</code>.
            </>
          )}
        </div>
      ) : (
        <div className="palette__list" data-list-rows>
          {commands.map((command, index) => {
            const Icon = commandIcon(command)
            const desc = command.description ? t(command.description) : undefined
            const isLocalizedName = command.source === 'app' && language === 'zh-CN'
            // The app's own commands wear their `/token`; anything else is
            // printed by its own name, so a skill reads `pdf` rather than
            // `/skill:pdf` — and carries no level word in front of it either.
            const name =
              command.source === 'app'
                ? isLocalizedName
                  ? appCommandName(command.name, language)
                  : `/${command.name}`
                : commandDisplayName(command)
            const tooltip = desc ? `${name} — ${desc}` : name

            return (
              <button
                key={`${command.source}-${command.name}`}
                type="button"
                id={id ? `${id}-option-${index}` : undefined}
                className="palette__item"
                role="option"
                aria-selected={index === activeIndex}
                data-active={index === activeIndex}
                // The textarea is the combobox and names the active option with
                // `aria-activedescendant`; the rows are not separate Tab stops.
                tabIndex={-1}
                // A scroll must not move the highlight: the list follows a
                // pointer that actually moved, not one a scroll slid a row
                // under (see `useHoverSelection`).
                {...hoverSelection(index)}
                onClick={() => onSelect(command)}
                title={tooltip}
              >
                <span className="palette__icon" data-source={command.source}>
                  <Icon size={12} />
                </span>
                <span className="palette__text">
                  <span
                    className="palette__name"
                    data-localized={isLocalizedName ? 'true' : undefined}
                  >
                    {name}
                  </span>
                  {desc ? (
                    <span className="palette__desc" title={desc}>
                      {desc}
                    </span>
                  ) : null}
                </span>
              </button>
            )
          })}
        </div>
      )}

      <div className="palette__foot">
        <kbd>↑</kbd>
        <span>{t('or')}</span>
        <kbd>↓</kbd>
        <span>{t('to navigate')}</span>
        <kbd>↵</kbd>
        <span>{t('to select')}</span>
        <kbd>Esc</kbd>
        <span>{t('to dismiss')}</span>
      </div>
    </div>
  )
}
