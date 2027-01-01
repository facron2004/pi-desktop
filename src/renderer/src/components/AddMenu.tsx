import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ListChecks, Network, Paperclip, Plus, Sparkles, WandSparkles, Workflow, Wrench } from 'lucide-react'
import type { AgentMode, PiCommand } from '@shared/types'
import { commandIcon } from '../lib/command-source'
import { commandDisplayName } from '../lib/command-label'
import { useConversationScope } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import type { mermaidTemplateList } from '../lib/mermaid-templates'
import { useAppStore } from '../store/useAppStore'
import { GoalTargetIcon } from './GoalTargetIcon'
import { Popover } from './Popover'
import '../styles/add-menu.css'

type AddMenuPage = 'actions' | 'skills' | 'plugins' | 'diagrams'
type DiagramTemplateItem = ReturnType<typeof mermaidTemplateList>[number]

const ACTIONS = [
  { key: 'files', label: 'Add files', description: 'Attach files from this project', icon: Paperclip },
  { key: 'goal', label: 'Goal', description: 'Keep working until you stop or input is required', icon: GoalTargetIcon },
  { key: 'plan', label: 'Plan Mode', description: 'Explore read-only, then review a plan', icon: ListChecks },
  { key: 'image', label: 'Image generation', description: 'Generate a picture in the composer', icon: WandSparkles },
  { key: 'diagrams', label: 'Diagrams', description: 'Insert a Mermaid diagram template', icon: Workflow },
  { key: 'skills', label: 'Skills', description: 'Insert a Pi skill command', icon: Sparkles },
  { key: 'swarm', label: 'Swarm Mode', description: 'Lead a team of persistent workers across many turns', icon: Network },
  { key: 'plugin', label: 'Plugin Mode', description: 'Build or modify a Pi extension', icon: Wrench }
] as const

export const AddMenu = memo(function AddMenu({
  ready,
  busy,
  imageMode,
  skillCommands,
  pluginCommands,
  loadingSkills = false,
  onOpenSkills,
  onModeChange,
  onPickFiles,
  onInsertCommand,
  onEnterImageMode
}: {
  ready: boolean
  busy: boolean
  imageMode?: boolean
  skillCommands: PiCommand[]
  pluginCommands: PiCommand[]
  loadingSkills?: boolean
  onOpenSkills?: () => void
  onModeChange: (mode: AgentMode) => Promise<void>
  onPickFiles: () => Promise<void>
  onInsertCommand: (command: PiCommand) => void
  onEnterImageMode: () => void
}) {
  const t = useT()
  const scope = useConversationScope()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)
  const targetSessionKey = scope.surface === 'main' ? scope.sessionKey : (scope.sessionKey ?? '')
  const insertTemplate = useCallback(
    (prompt: string) => {
      if (scope.surface === 'side' && !targetSessionKey) return
      insertIntoComposer(prompt, 'append', targetSessionKey)
    },
    [insertIntoComposer, scope.surface, targetSessionKey]
  )
  const [diagramTemplates, setDiagramTemplates] = useState<DiagramTemplateItem[]>([])
  const [page, setPage] = useState<AddMenuPage>('actions')
  const returnPage = useRef<AddMenuPage>('actions')
  const busyReasonId = useId()
  const commands = page === 'skills' ? skillCommands : pluginCommands
  const pageLabel = page === 'skills' ? 'Skills' : page === 'plugins' ? 'Plugins' : 'Diagrams'

  useEffect(() => {
    if (page !== 'diagrams') return
    let active = true
    void import('../lib/mermaid-templates').then((mod) => {
      if (active) setDiagramTemplates(mod.mermaidTemplateList(language))
    })
    return () => {
      active = false
    }
  }, [page, language])

  useEffect(() => {
    if (page !== 'skills' || skillCommands.length > 0) return
    onOpenSkills?.()
  }, [page, skillCommands.length, onOpenSkills])

  const navigate = (next: AddMenuPage) => {
    if (next !== 'actions') returnPage.current = next
    setPage(next)
  }

  const focusPage = useCallback((panel: HTMLDivElement | null) => {
    if (!panel) return
    const target = page === 'actions'
      ? panel.querySelector<HTMLButtonElement>(`[data-page="${returnPage.current}"]`) ?? panel.querySelector<HTMLButtonElement>('button')
      : panel.querySelector<HTMLButtonElement>('.composer__add-back')
    target?.focus()
  }, [page])

  return (
    <Popover
      placement="top"
      matchWidthOf=".composer"
      maxHeight={356}
      className="composer__add-popover"
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="icon-btn composer__add-trigger"
          aria-label={t('Add to message')}
          title={t('Add to message')}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={!ready}
          onClick={(event) => {
            if (!open) {
              returnPage.current = 'actions'
              setPage('actions')
            }
            toggle(event)
          }}
        >
          <Plus size={17} />
        </button>
      )}
    >
      {(close) => (
        <div ref={focusPage} role="menu" aria-label={t('Add to message')} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
          if (event.key === 'ArrowLeft' && page !== 'actions') {
            event.preventDefault()
            event.stopPropagation()
            navigate('actions')
            return
          }
          if (event.key === 'ArrowRight' && page === 'actions') {
            const active = document.activeElement
            if (active instanceof HTMLElement && event.currentTarget.contains(active)) {
              const subpage = active.dataset.page
              if (subpage === 'diagrams' || subpage === 'skills') {
                event.preventDefault()
                event.stopPropagation()
                navigate(subpage)
              }
            }
            return
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')
          )
          if (items.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          const active = document.activeElement
          const index = active instanceof HTMLElement ? items.indexOf(active) : -1
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : event.key === 'ArrowDown'
                  ? (index + 1) % items.length
                  : index <= 0
                    ? items.length - 1
                    : index - 1
          items[next]?.focus()
        }}>
          {page === 'actions' ? (
            <>
              <div className="popover__label composer__add-section">{t('Add')}</div>
              <div className="composer__add-actions">
                {ACTIONS.map((entry) => {
                  const Icon = entry.icon
                  const taskMode = entry.key === 'goal' || entry.key === 'plan' || entry.key === 'swarm' || entry.key === 'plugin'
                  const isImageToggle = entry.key === 'image'
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      className="popover__item composer__add-action"
                      role={isImageToggle ? 'menuitemcheckbox' : 'menuitem'}
                      aria-checked={isImageToggle ? Boolean(imageMode) : undefined}
                      data-page={entry.key}
                      disabled={busy && taskMode}
                      title={busy && taskMode ? t('Stop the current run before changing modes') : undefined}
                      aria-describedby={busy && taskMode ? busyReasonId : undefined}
                      onClick={() => {
                        if (entry.key === 'diagrams' || entry.key === 'skills') {
                          navigate(entry.key)
                          return
                        }
                        close()
                        if (entry.key === 'files') void onPickFiles()
                        else if (entry.key === 'image') onEnterImageMode()
                        else void onModeChange(entry.key)
                      }}
                    >
                      <Icon size={16} className="composer__add-action-icon" />
                      <span className="composer__add-action-copy">
                        <span className="composer__add-action-label">{t(entry.label)}</span>
                        <span className="composer__add-action-description" title={t(entry.description)}>{t(entry.description)}</span>
                      </span>
                      {(entry.key === 'diagrams' || entry.key === 'skills') ? <ChevronRight size={13} /> : null}
                      {entry.key === 'image' && imageMode ? <Check size={14} /> : null}
                    </button>
                  )
                })}
              </div>
              {busy ? (
                <div id={busyReasonId} className="sr-only">
                  {t('Stop the current run before changing modes')}
                </div>
              ) : null}

              {pluginCommands.length ? (
                <>
                  <div className="popover__label composer__add-section">{t('Plugins')}</div>
                  <div className="composer__add-list">
                    {pluginCommands.map((command) => {
                      const Icon = commandIcon(command)
                      return (
                        <button key={command.source + '-' + command.name} type="button" className="popover__item composer__add-command" role="menuitem" onClick={() => { close(); onInsertCommand(command) }}>
                          <Icon size={15} className="composer__add-command-icon" />
                          <span className="composer__add-command-copy">
                            <span className="composer__add-command-name">{commandDisplayName(command)}</span>
                            {command.description ? <span className="composer__add-command-description" title={t(command.description)}>{t(command.description)}</span> : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </>
              ) : null}
            </>
          ) : (
            <>
              <div className="composer__add-head">
                <button type="button" className="icon-btn composer__add-back" aria-label={t('Back')} title={t('Back')} onClick={() => navigate('actions')}>
                  <ChevronLeft size={15} />
                </button>
                <div className="popover__label">{t(pageLabel)}</div>
              </div>
              {page === 'diagrams' ? (
                <div className="composer__add-list">
                  {diagramTemplates.map((template) => (
                    <button
                      key={template.id}
                      type="button"
                      className="popover__item composer__add-command composer__add-template"
                      role="menuitem"
                      data-template={template.id}
                      onClick={() => { close(); insertTemplate(template.prompt) }}
                    >
                      <span className="composer__add-command-name">{template.name}</span>
                      <span className="composer__add-command-description" title={template.description}>{template.description}</span>
                    </button>
                  ))}
                </div>
              ) : commands.length ? (
                <div className="composer__add-list">
                  {commands.map((command) => {
                    const Icon = commandIcon(command)
                    const name = commandDisplayName(command)
                    return (
                      <button key={command.source + '-' + command.name} type="button" className="popover__item composer__add-command" role="menuitem" onClick={() => { close(); onInsertCommand(command) }}>
                        <Icon size={15} className="composer__add-command-icon" />
                        <span className="composer__add-command-copy">
                          <span className="composer__add-command-name">{name}</span>
                          {command.description ? <span className="composer__add-command-description" title={t(command.description)}>{t(command.description)}</span> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="composer__add-empty">
                  {page === 'skills' && loadingSkills
                    ? t('Loading skills…')
                    : t(page === 'skills' ? 'No skills available' : 'No plugins available')}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Popover>
  )
})
