import { memo } from 'react'
import { Package } from 'lucide-react'
import type { Deliverable } from '../../lib/task-panel'
import { openProducedFile } from '../../lib/open-artifact'
import { useT } from '../../lib/i18n'
import { FileIcon } from '../FileIcon'

/**
 * What the turn produced, as a card above what it changed.
 *
 * The rail's deliverables answer "what did this conversation make"; a reader
 * who has just watched one turn finish wants the same files in front of them,
 * where the answer is read. A row is a file: its name, the folder only when
 * another produced file shares the name, the whole path in the tooltip, and a
 * click opens it — pictures in Images, everything else in Files. The change
 * card below still owns the diffs, the line counts and Undo.
 */
export const TurnArtifacts = memo(function TurnArtifacts({ files }: { files: Deliverable[] }) {
  const t = useT()
  const count = files.length
  return (
    <div className="turn-artifacts">
      <div className="turn-artifacts__head">
        <span className="turn-artifacts__icon" aria-hidden="true">
          <Package size={14} />
        </span>
        <span className="turn-artifacts__title">{t('Artifacts')}</span>
        <span className="turn-artifacts__count">
          {t(`${count} ${count === 1 ? 'artifact' : 'artifacts'}`)}
        </span>
      </div>
      <ul className="turn-artifacts__list">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className="turn-artifacts__file"
              title={file.path}
              onClick={() => openProducedFile(file.name, file.target ?? file.path)}
            >
              <FileIcon name={file.name} size={13} />
              <span className="turn-artifacts__name">{file.name}</span>
              {file.dir ? <span className="turn-artifacts__dir">{file.dir}/</span> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
})
