import { File as FileIcon } from 'lucide-react'
import type { FileEntry } from '@shared/types'
import type { RefObject } from 'react'
import { relativePath } from '../lib/path'
import { mentionEmptyLine } from '../lib/composer-files'
import { useT } from '../lib/i18n'
import { useHoverSelection } from '../lib/pointer-hover'

/**
 * The files that match an `@` in the composer.
 *
 * The list is shown above the composer, the way the command list is, so the
 * two never fight over the same place.
 */
export function FileMention({
  id,
  files,
  root,
  activeIndex,
  onActiveChange,
  onSelect,
  listRef,
  searching = false,
  failed = false,
  truncated = false,
  noProject = false,
  queryTooLong = false
}: {
  id?: string
  files: FileEntry[]
  root?: string
  activeIndex: number
  onActiveChange: (index: number) => void
  onSelect: (file: FileEntry) => void
  listRef: RefObject<HTMLDivElement | null>
  /** The search for this query is still in flight. */
  searching?: boolean
  /** The search for this query failed; editing the text retries it. */
  failed?: boolean
  /** The search stopped at its limit, so this list is not the whole answer. */
  truncated?: boolean
  /** No project is open, so there is nothing to search. */
  noProject?: boolean
  /** The query is longer than a file search is allowed to take. */
  queryTooLong?: boolean
}) {
  const t = useT()
  const hoverSelection = useHoverSelection(onActiveChange)
  return (
    <div
      className="mention"
      id={id}
      role="listbox"
      aria-label={t('Files')}
      // Keep focus in the composer textarea while clicking items or dragging
      // the list scrollbar so the popup never vanishes mid-gesture.
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="mention__head">
        <FileIcon size={12} />
        <span>
          {files.length} {files.length === 1 ? t('file') : t('files')}
        </span>
      </div>

      {files.length === 0 ? (
        <div className="mention__empty">
          {t(mentionEmptyLine({ searching, failed, noProject, queryTooLong }))}
        </div>
      ) : (
        <div className="mention__list" ref={listRef} data-list-rows>
          {files.map((file, index) => {
            const relative = relativePath(root ?? '', file.path)
            const folder = relative
              .slice(0, Math.max(0, relative.length - file.name.length))
              .replace(/\\/g, '/')
              .replace(/\/$/, '')
            return (
              <button
                key={file.path}
                type="button"
                id={id ? `${id}-option-${index}` : undefined}
                className="mention__item"
                role="option"
                aria-selected={index === activeIndex}
                data-active={index === activeIndex}
                // The textarea is the combobox; these rows are not Tab stops.
                tabIndex={-1}
                // The list scrolls to keep the keyboard's row in view, so a
                // row can slide under a still pointer; only a pointer that
                // actually moved selects (see `useHoverSelection`).
                {...hoverSelection(index)}
                // The textarea keeps the focus, so the list does not vanish
                // before the click lands.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelect(file)}
              >
                <span className="mention__name">{file.name}</span>
                <span className="mention__folder">{folder}</span>
              </button>
            )
          })}
        </div>
      )}
      {truncated ? (
        // The same words the file tree's search uses for the same reason: the
        // walk stopped at its limit, so the list is not the whole answer.
        <div className="mention__note">{t('Search stopped at its limit; results may be incomplete.')}</div>
      ) : null}
    </div>
  )
}
