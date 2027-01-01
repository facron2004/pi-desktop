import { useRef, useState } from 'react'
import { Folder, FolderPlus, X } from 'lucide-react'
import { migrateProjectOrder, type Project } from '../lib/projects'
import { withNewProjectFirst } from '@shared/project-order'
import type { Workspace } from '@shared/types'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { errorTextOr } from '../lib/ipc-error'
import { basename, normalisePathKey, samePath } from '../lib/path'
import { rowIndexAfterKey } from '../lib/row-nav'
import {
  addProjectFolder,
  promoteProjectFolder,
  removeProjectFolder
} from '../lib/project-folders'
import { useAppStore } from '../store/useAppStore'
import '../styles/project-edit.css'

type ProjectTrustChoice = 'default' | 'untrust' | 'trust'

const TRUST_OPTIONS: ReadonlyArray<{ value: ProjectTrustChoice; label: string }> = [
  { value: 'default', label: 'Use the default' },
  { value: 'untrust', label: "Don't trust" },
  { value: 'trust', label: 'Trust this workspace' }
]

/**
 * The folder rows the form opens with: the primary first, then the extra ones.
 *
 * `settings.workspaces` keeps the primary folder in `path` and only the extra
 * folders in `folders` — the main process normalizes the list on every read and
 * write — so seeding the form from `project.folders` alone dropped the primary:
 * its first row became a secondary folder, and a Save rewrote `path` to it and
 * left the real primary claimed by no project. `collectProjects` hands a
 * project with no extras `[path]`, so both shapes arrive here; the primary is
 * put back first, once, and a duplicate spelling of it is not a second row.
 */
export function initialProjectFolders(
  project: Pick<Project, 'path' | 'folders'> | null | undefined
): string[] {
  if (!project) return []
  const primary = project.path
  if (!primary) return project.folders ? [...project.folders] : []
  const folders = [primary]
  for (const folder of project.folders ?? []) {
    if (!folder || folders.some((existing) => samePath(existing, folder))) continue
    folders.push(folder)
  }
  return folders
}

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
  const folderListRef = useRef<HTMLDivElement>(null)
  const addFolderRef = useRef<HTMLButtonElement>(null)

  const t = useT()
  const showToast = useAppStore((state) => state.showToast)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const switchProject = useAppStore((state) => state.switchProject)
  const openTrustPrompt = useAppStore((state) => state.openTrustPrompt)
  const settings = useAppStore((state) => state.settings)

  const isCreate = mode === 'create' || !project

  const [name, setName] = useState(project?.name ?? '')
  // Trust belongs to a project that exists: the create form asks for the folder
  // only, and ProjectTrustDialog asks the trust question once the project was
  // created. The edit form keeps the 3-way override.
  const inheritedTrust = settings.trustProject === true
  const [trustChoice, setTrustChoice] = useState<ProjectTrustChoice>(() => {
    if (typeof project?.trust === 'boolean') return project.trust ? 'trust' : 'untrust'
    return 'default'
  })
  const [folders, setFolders] = useState<string[]>(() => initialProjectFolders(project))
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
    setError('')
    const removedIndex = folders.findIndex((folder) => samePath(folder, targetFolder))
    const remaining = removeProjectFolder(folders, targetFolder)
    setFolders(remaining)
    requestAnimationFrame(() => {
      if (remaining.length === 0) {
        addFolderRef.current?.focus()
        return
      }
      const nextFolder = remaining[Math.min(Math.max(0, removedIndex), remaining.length - 1)]
      const buttons = [
        ...(folderListRef.current?.querySelectorAll<HTMLButtonElement>('.project-edit__remove-btn') ?? [])
      ]
      const targetButton = buttons.find((button) => button.dataset.folderPath === nextFolder) ?? buttons[0]
      ;(targetButton ?? addFolderRef.current)?.focus()
    })
  }

  const handleSetPrimary = (targetFolder: string) => {
    setError('')
    setFolders((prev) => promoteProjectFolder(prev, targetFolder))
    requestAnimationFrame(() => {
      const buttons = [
        ...(folderListRef.current?.querySelectorAll<HTMLButtonElement>('.project-edit__remove-btn') ?? [])
      ]
      const targetButton = buttons.find((button) => button.dataset.folderPath === targetFolder)
      targetButton?.focus()
    })
  }

  /**
   * Explicit trust answer (`true` / `false`), or `undefined` to inherit the
   * Settings -> Project safety default. Saved before switching so Pi uses it
   * on first start.
   */
  const trustForSave = (): boolean | undefined =>
    isCreate
      ? undefined
      : trustChoice === 'trust'
        ? true
        : trustChoice === 'untrust'
          ? false
          : undefined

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
      const currentSettings = await window.pi.settings.get()
      const workspaces = currentSettings.workspaces
      const currentOrder = currentSettings.projectOrder ?? []
      const existingIndex = !isCreate && project
        ? workspaces.findIndex((w) => (project.id && w.id === project.id) || samePath(w.path, project.path))
        : -1

      // A folder is one project's: the main process answers a folder claimed
      // twice with its primary owner, so the form refuses to create that claim
      // in the first place. Every folder in the form is checked, not only the
      // primary one — a secondary claim on another project's primary folder
      // would be dead on arrival, because trust and session resolution follow
      // the primary owner.
      const folderCollision = workspaces.some(
        (w, idx) =>
          idx !== existingIndex &&
          [w.path, ...(w.folders ?? [])].some(
            (claim) => Boolean(claim) && folders.some((folder) => samePath(claim, folder))
          )
      )
      if (folderCollision) {
        setError('Another project already uses this folder.')
        return
      }

      const oldPath = existingIndex >= 0 ? workspaces[existingIndex].path : project?.path
      const primaryChanged = Boolean(!isCreate && oldPath && !samePath(oldPath, folders[0]))

      let updatedWorkspaces: Workspace[]
      let targetWorkspace: Workspace

      const nextTrust = trustForSave()
      if (existingIndex >= 0) {
        const { trust: _previousTrust, ...rest } = workspaces[existingIndex]
        void _previousTrust
        targetWorkspace = {
          ...rest,
          name: trimmedName,
          path: folders[0],
          folders,
          lastOpenedAt: Date.now(),
          ...(nextTrust === undefined ? {} : { trust: nextTrust })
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
          createdAt: project?.createdAt ?? Date.now(),
          lastOpenedAt: Date.now(),
          ...(nextTrust === undefined ? {} : { trust: nextTrust })
        }
        updatedWorkspaces = [...workspaces, targetWorkspace]
      }

      const nextOrder = isCreate
        ? withNewProjectFirst(currentOrder, folders[0], normalisePathKey)
        : primaryChanged && oldPath
          ? migrateProjectOrder(currentOrder, oldPath, folders[0])
          : undefined

      await updateSettings(
        nextOrder !== undefined
          ? { workspaces: updatedWorkspaces, projectOrder: nextOrder }
          : { workspaces: updatedWorkspaces },
        nextOrder !== undefined
          ? { workspaces, projectOrder: currentOrder }
          : { workspaces }
      )

      if (isCreate) {
        await switchProject(targetWorkspace.path, { allowWhileRunning: true })
        showToast(t('Project created'))
      } else {
        const activeWorkspace = useAppStore.getState().workspace
        const isEditingActive = Boolean(
          activeWorkspace &&
          project &&
          ((project.id && activeWorkspace.id === project.id) ||
            samePath(activeWorkspace.path, project.path) ||
            (oldPath && samePath(activeWorkspace.path, oldPath)))
        )
        if (isEditingActive && activeWorkspace) {
          if (primaryChanged) {
            await switchProject(targetWorkspace.path, { allowWhileRunning: true })
          } else {
            const nextWorkspace: Workspace = {
              ...activeWorkspace,
              id: targetWorkspace.id,
              name: trimmedName,
              path: folders[0],
              folders
            }
            if (typeof nextTrust === 'boolean') nextWorkspace.trust = nextTrust
            else delete nextWorkspace.trust
            useAppStore.setState({ workspace: nextWorkspace })
          }
        }
        showToast(t('Project updated'))
      }

      onClose()
      if (isCreate) {
        // The project exists now; ask about its own folder in a dialog of its
        // own rather than as a row in the create form.
        openTrustPrompt({
          id: targetWorkspace.id,
          name: targetWorkspace.name,
          path: targetWorkspace.path
        })
      }
    } catch (cause) {
      setError(errorTextOr(cause, 'Could not save project'))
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
                ref={folderListRef}
                className="project-edit__folder-list"
                role="group"
                aria-labelledby="project-edit-folders-label"
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                  const target = event.target instanceof HTMLButtonElement ? event.target : null
                  if (!target) return
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                    const row = target.closest('.project-edit__folder-item')
                    if (!row) return
                    const rowButtons = Array.from(
                      row.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
                    )
                    const current = rowButtons.indexOf(target)
                    if (current < 0 || rowButtons.length < 2) return
                    const next =
                      event.key === 'ArrowRight'
                        ? Math.min(current + 1, rowButtons.length - 1)
                        : Math.max(current - 1, 0)
                    if (next === current) return
                    event.preventDefault()
                    rowButtons[next]?.focus()
                    return
                  }
                  const selector = target.classList.contains('project-edit__primary-btn')
                    ? '.project-edit__primary-btn:not(:disabled), .project-edit__add-row:not(:disabled)'
                    : target.classList.contains('project-edit__remove-btn') ||
                        target.classList.contains('project-edit__add-row')
                      ? '.project-edit__remove-btn:not(:disabled), .project-edit__add-row:not(:disabled)'
                      : null
                  if (!selector) return
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(selector)
                  )
                  const current = buttons.indexOf(target)
                  if (current < 0) return
                  const next = rowIndexAfterKey(event.key, current, buttons.length)
                  if (next === undefined) return
                  event.preventDefault()
                  buttons[next]?.focus()
                }}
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
                        data-folder-path={folderPath}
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
                  ref={addFolderRef}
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

            {!isCreate ? (
              <div className="project-edit__field">
                <span id="project-edit-trust-label" className="project-edit__label">
                  {t('Trust this workspace')}
                </span>
                <div
                  className="segmented segmented--tight"
                  role="group"
                  aria-labelledby="project-edit-trust-label"
                  style={{ alignSelf: 'flex-start' }}
                >
                  {TRUST_OPTIONS.map((option) => {
                    const active = trustChoice === option.value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        data-active={active ? 'true' : undefined}
                        aria-pressed={active}
                        disabled={saving}
                        onClick={() => setTrustChoice(option.value)}
                      >
                        {t(option.label)}
                      </button>
                    )
                  })}
                </div>
                <span className="project-edit__trust-hint">
                  {t('Project-local extensions and settings in this folder can run code. Trust only folders you control.')}
                  {trustChoice === 'default'
                    ? ` ${t(
                        inheritedTrust
                          ? 'Trust projects by default is currently enabled in Settings.'
                          : 'Trust projects by default is currently disabled in Settings.'
                      )}`
                    : ` ${t('Applies the next time Pi starts in this project.')}`}
                </span>
              </div>
            ) : null}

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
