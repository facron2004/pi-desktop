import { useRef, useState } from 'react'
import { Folder, FolderPlus, X } from 'lucide-react'
import type { Project } from '../lib/projects'
import type { Workspace } from '@shared/types'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { basename, samePath } from '../lib/path'
import {
  addProjectFolder,
  promoteProjectFolder,
  removeProjectFolder
} from '../lib/project-folders'
import { useAppStore } from '../store/useAppStore'
import '../styles/project-edit.css'

export interface EditProjectDialogProps {
  mode?: 'create' | 'edit'
  project?: Project | null
  onClose: () => void
}

export function EditProjectDialog({
  mode = 'edit',
  project,
  onClose
}: EditProjectDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)

  const t = useT()
  const showToast = useAppStore((state) => state.showToast)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const switchProject = useAppStore((state) => state.switchProject)
  const workspace = useAppStore((state) => state.workspace)

  const isCreate = mode === 'create' || !project

  const [name, setName] = useState(project?.name ?? '')
  const [folders, setFolders] = useState<string[]>(() => {
    if (project?.folders && project.folders.length > 0) {
      return [...project.folders]
    }
    if (project?.path) {
      return [project.path]
    }
    return []
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const hasFolders = folders.length > 0

  const requestClose = () => {
    if (!saving) onClose()
  }

  useDialogFocus(dialogRef, requestClose)

  const handleAddFolder = async () => {
    if (saving) return
    setError('')
    try {
      const defaultPath = folders[0] ?? project?.path
      const selected = await window.pi.dialog.pickDirectory(defaultPath)
      if (!selected) return

      const next = addProjectFolder(folders, selected)
      if (!next) {
        showToast(t('Folder is already in this project'))
        return
      }

      setFolders(next)

      if (!name.trim()) {
        setName(basename(selected))
      }
    } catch {
      showToast(t('Could not pick directory'), 'error')
    }
  }

  const handleRemoveFolder = (targetFolder: string) => {
    setFolders((prev) => removeProjectFolder(prev, targetFolder))
  }

  const handleSetPrimary = (targetFolder: string) => {
    setFolders((prev) => promoteProjectFolder(prev, targetFolder))
  }

  const handleSave = async () => {
    if (saving) return
    if (!hasFolders) {
      showToast(t('A project must have at least one folder'))
      return
    }

    setSaving(true)
    setError('')
    try {
      const trimmedName = name.trim() || basename(folders[0]) || 'Project'
      const workspaces = (await window.pi.settings.get()).workspaces
      const existingIndex = project
        ? workspaces.findIndex((w) => w.id === project.id || samePath(w.path, project.path))
        : workspaces.findIndex((w) => samePath(w.path, folders[0]))

      let updatedWorkspaces: Workspace[]
      let targetWorkspace: Workspace

      if (existingIndex >= 0) {
        targetWorkspace = {
          ...workspaces[existingIndex],
          name: trimmedName,
          path: folders[0],
          folders,
          lastOpenedAt: Date.now()
        }
        updatedWorkspaces = workspaces.map((w, idx) =>
          idx === existingIndex ? targetWorkspace : w
        )
      } else {
        targetWorkspace = {
          id: crypto.randomUUID(),
          name: trimmedName,
          path: folders[0],
          folders,
          createdAt: Date.now(),
          lastOpenedAt: Date.now()
        }
        updatedWorkspaces = [...workspaces, targetWorkspace]
      }

      await updateSettings({ workspaces: updatedWorkspaces }, { workspaces })

      // Update active workspace in store if this project is currently active
      if (
        workspace &&
        project &&
        (workspace.id === project.id || samePath(workspace.path, project.path))
      ) {
        useAppStore.setState({
          workspace: {
            ...workspace,
            name: trimmedName,
            path: folders[0],
            folders
          }
        })
      }

      if (isCreate) {
        await switchProject(targetWorkspace.path, { allowWhileRunning: true })
        showToast(t('Project created'))
      } else {
        showToast(t('Project updated'))
      }

      onClose()
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : 'Could not save project')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-layer" onMouseDown={requestClose}>
      <div
        ref={dialogRef}
        className="modal modal--project-edit"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-edit-title"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal__head">
          <h2 id="project-edit-title" className="modal__title">
            {isCreate ? t('New project') : t('Edit project')}
          </h2>
          <button
            type="button"
            className="icon-btn modal__close"
            aria-label={t('Close')}
            disabled={saving}
            onClick={requestClose}
          >
            <X size={15} />
          </button>
        </div>

        <form
          style={{ display: 'contents' }}
          onSubmit={(event) => {
            event.preventDefault()
            void handleSave()
          }}
        >
          <div className="project-edit__body">
            {/* Project name field */}
            <div className="project-edit__field">
              <label htmlFor="project-edit-name" className="project-edit__label">
                {t('Project name')}
              </label>
              <input
                id="project-edit-name"
                className="project-edit__input"
                value={name}
                disabled={saving}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('Project name')}
                autoFocus
              />
            </div>

            {/* Folders management field */}
            <div className="project-edit__field">
              <span id="project-edit-folders-label" className="project-edit__label">
                {t('Project folders')}
              </span>

              <div
                className="project-edit__folder-list"
                role="group"
                aria-labelledby="project-edit-folders-label"
              >
                {folders.map((folderPath, index) => {
                  const isPrimary = index === 0
                  return (
                    <div className="project-edit__folder-item" key={folderPath}>
                      <div className="project-edit__folder-info" title={folderPath}>
                        <Folder size={15} className="project-edit__folder-icon" />
                        <span className="project-edit__folder-name">
                          {basename(folderPath)}
                        </span>
                      </div>

                      {isPrimary ? (
                        <span className="project-edit__primary-chip">
                          {t('Primary')}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="project-edit__primary-btn"
                          title={t('Set as primary')}
                          disabled={saving}
                          onClick={() => handleSetPrimary(folderPath)}
                        >
                          {t('Set as primary')}
                        </button>
                      )}

                      <button
                        type="button"
                        className="project-edit__remove-btn"
                        title={t('Remove folder')}
                        aria-label={`${t('Remove folder')}: ${folderPath}`}
                        disabled={saving}
                        onClick={() => handleRemoveFolder(folderPath)}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  )
                })}

                {/* This row is always here: the first folder used to replace the
                    empty state with a list that had no add control at all. */}
                <button
                  type="button"
                  className="project-edit__add-row"
                  disabled={saving}
                  onClick={() => void handleAddFolder()}
                >
                  <FolderPlus size={15} />
                  <span>{t('Add folder')}</span>
                </button>
              </div>
              {!hasFolders ? (
                <span className="field__hint">
                  {t('A project must have at least one folder')}
                </span>
              ) : null}
            </div>

            {error ? (
              <div className="memory-status" data-tone="error" role="alert">
                {t(error)}
              </div>
            ) : null}
          </div>

          <div className="modal__foot">
            <button type="button" className="btn" disabled={saving} onClick={requestClose}>
              {t('Cancel')}
            </button>
            <button
              type="submit"
              className="btn btn--primary"
              disabled={!hasFolders || saving}
            >
              {saving ? t('Saving…') : isCreate ? t('Create') : t('Save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
