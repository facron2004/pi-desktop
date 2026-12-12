import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import type { AuthStatus } from '@shared/types'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { formatPlatformShortcut } from '../../lib/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { handleListboxTriggerKeyDown, Popover } from '../Popover'
import { Switch } from '../Switch'
import { ProjectSafetySettings, SettingsGroup } from './SettingsShared'

function NativeMark({ src }: { src?: string }) {
  if (!src) return null
  return <img className="settings-icon-select__img" src={src} alt="" />
}

function SettingsIconSelect({
  label,
  value,
  icons,
  options,
  onChange,
  className,
  disabled = false,
  busy = false
}: {
  label: string
  value: string
  icons: Record<string, string>
  options: { value: string; label: string; icon: string }[]
  onChange: (value: string) => void
  className?: string
  /** Another settings write is in flight, so this list must not open. */
  disabled?: boolean
  /** This list's own write is the one in flight. */
  busy?: boolean
}) {
  const current = options.find((option) => option.value === value) ?? options[0]
  return (
    <Popover
      align="right"
      width={220}
      className="settings-icon-select__popover"
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className={`settings-icon-select ${className ?? ''}`}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-busy={busy || undefined}
          disabled={disabled}
          onClick={() => { if (!disabled) toggle() }}
          onKeyDown={(event) => { if (!disabled) handleListboxTriggerKeyDown(event, open, toggle) }}
        >
          <NativeMark src={icons[current.icon]} />
          <span className="settings-icon-select__label">{current.label}</span>
          <ChevronDown size={13} className="settings-icon-select__chevron" data-open={open} />
        </button>
      )}
    >
      {(close) => (
        <div className="settings-icon-select__menu" role="listbox" aria-label={label}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className="settings-icon-select__option"
              onClick={() => {
                onChange(option.value)
                close()
              }}
            >
              <NativeMark src={icons[option.icon]} />
              <span>{option.label}</span>
              {option.value === value ? <Check size={13} /> : null}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

export interface GeneralSettingsForm {
  piPath: string
  provider: string
  defaultModel: string
  defaultThinking: string
}

interface GeneralSettingsProps {
  form?: GeneralSettingsForm
  onChange?: (patch: Partial<GeneralSettingsForm>) => void
  auth?: AuthStatus | null
  checking?: boolean
  onCheck?: (providerOverride?: string) => void
  onOpenProject?: () => void
  onResetPiPath?: () => void
}

function stripIpcError(raw: string): string {
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

export function GeneralSettings(_props: GeneralSettingsProps = {}) {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const info = useAppStore((state) => state.info)
  const refreshInfo = useAppStore((state) => state.refreshInfo)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  // The CLI path is a text field, so it commits on blur or Enter: patching a
  // half-typed path would be refused by the main process on every keystroke.
  const [piPathDraft, setPiPathDraft] = useState(settings.piPath ?? '')
  // Enter followed by a click elsewhere blurs the field while the first patch
  // is still in flight; a pending value stops the second, identical write.
  const pendingPiPath = useRef<string | undefined | null>(null)
  // The native picker is modal, so the row has no control to press meanwhile;
  // the button still says it is choosing so a slow dialog is not silent.
  const [pickingPiPath, setPickingPiPath] = useState(false)

  const currentChatFolder = settings.externalChatFolder || info?.sessionRoot || ''

  useEffect(() => {
    setPiPathDraft(settings.piPath ?? '')
  }, [settings.piPath])

  // A switch stays on the old side until the settings file answers. Only the
  // row that was pressed says so; another toggle waits so two patches cannot
  // overwrite each other.
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const saveToggle = (key: string, patch: Parameters<typeof updateSettings>[0]) => {
    if (savingKey) return
    setSavingKey(key)
    void updateSettings(patch)
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setSavingKey((current) => (current === key ? null : current)))
  }

  const savePiPath = async (next: string | undefined) => {
    try {
      await updateSettings({ piPath: next })
      showToast(t('Settings saved'))
      void refreshInfo()
    } catch (error) {
      showToast(t(errorText(error)), 'error')
    }
  }

  const commitPiPath = () => {
    const next = piPathDraft.trim() || undefined
    const saved = settings.piPath?.trim() || undefined
    if (next === saved || next === pendingPiPath.current) return
    pendingPiPath.current = next
    void savePiPath(next).finally(() => {
      pendingPiPath.current = null
    })
  }

  const pickPiCli = async () => {
    if (pickingPiPath) return
    setPickingPiPath(true)
    try {
      // A typed draft is where the picker should open; the button suppresses
      // the field's blur, so the text is still there if the dialog is cancelled.
      const selected = await window.pi.dialog.pickPiCli(piPathDraft.trim() || settings.piPath || undefined)
      if (!selected) return
      setPiPathDraft(selected)
      await savePiPath(selected)
    } catch (error) {
      showToast(t(errorText(error)), 'error')
    } finally {
      setPickingPiPath(false)
    }
  }
  const [nativeIcons, setNativeIcons] = useState<Record<string, string>>({})
  useEffect(() => {
    let cancel = false
    void window.pi.shell.nativeIcons().then((next) => {
      if (!cancel) setNativeIcons(next)
    })
    return () => {
      cancel = true
    }
  }, [])

  const handlePickChatFolder = async () => {
    try {
      const selected = await window.pi.dialog.pickDirectory(currentChatFolder)
      if (selected) {
        await updateSettings({ externalChatFolder: selected })
        showToast(t('Settings saved'))
      }
    } catch (error) {
      const message = error instanceof Error ? stripIpcError(error.message) : ''
      showToast(t(message || 'Could not pick directory'), 'error')
    }
  }

  return (
    <div className="settings-page settings-page--compact">
      <SettingsGroup title={t('Application')}>
        {/* 1. 项目外聊天文件夹 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Out-of-project chat folder')}</span>
            <span className="settings-item-row__desc">
              {t('Default storage location for data from new chats started outside a project.')}
            </span>
          </div>
          <div className="settings-folder-picker">
            <span className="settings-folder-path" title={currentChatFolder}>
              {currentChatFolder}
            </span>
            <button type="button" className="btn btn--sm" onClick={handlePickChatFolder}>
              {t('Change')}
            </button>
          </div>
        </div>

        {/* 2. 默认文件打开位置 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Default file opening location')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'opener' ? t('Updating…') : t('Default location to open files and folders')}
            </span>
          </div>
          <SettingsIconSelect
            label={savingKey === 'opener' ? `${t('Default file opening location')} · ${t('Updating…')}` : t('Default file opening location')}
            value={settings.defaultFileOpener ?? 'vscode'}
            icons={nativeIcons}
            busy={savingKey === 'opener'}
            disabled={savingKey !== null}
            onChange={(value) => saveToggle('opener', { defaultFileOpener: value })}
            options={[
              { value: 'vscode', label: 'VS Code', icon: 'vscode' },
              { value: 'cursor', label: 'Cursor', icon: 'cursor' },
              { value: 'windsurf', label: 'Windsurf', icon: 'windsurf' },
              { value: 'system', label: t('System default'), icon: 'system' }
            ]}
          />
        </div>

        {/* 3. 链接打开方式 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Where links open')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'links'
                ? t('Updating…')
                : t('Open links from the conversation in the system browser or in the app.')}
            </span>
          </div>
          <div className="segmented">
            <button
              type="button"
              data-active={(settings.urlOpenTarget ?? 'external') === 'external'}
              aria-pressed={(settings.urlOpenTarget ?? 'external') === 'external'}
              aria-busy={savingKey === 'links' || undefined}
              disabled={savingKey !== null}
              onClick={() => saveToggle('links', { urlOpenTarget: 'external' })}
            >
              {t('System browser')}
            </button>
            <button
              type="button"
              data-active={(settings.urlOpenTarget ?? 'external') === 'internal'}
              aria-pressed={(settings.urlOpenTarget ?? 'external') === 'internal'}
              aria-busy={savingKey === 'links' || undefined}
              disabled={savingKey !== null}
              onClick={() => saveToggle('links', { urlOpenTarget: 'internal' })}
            >
              {t('In-app browser')}
            </button>
          </div>
        </div>

        {/* 3. 智能体环境 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Agent environment')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'environment' ? t('Updating…') : t('Choose where the agent runs on Windows')}
            </span>
          </div>
          <SettingsIconSelect
            label={savingKey === 'environment' ? `${t('Agent environment')} · ${t('Updating…')}` : t('Agent environment')}
            value={settings.agentEnvironment ?? 'windows'}
            icons={nativeIcons}
            busy={savingKey === 'environment'}
            disabled={savingKey !== null}
            onChange={(value) => saveToggle('environment', { agentEnvironment: value })}
            options={[
              { value: 'windows', label: t('Windows Native'), icon: 'windows' },
              { value: 'wsl', label: 'WSL', icon: 'wsl' }
            ]}
          />
        </div>

        {/* 4. 集成终端 Shell */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Integrated terminal shell')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'shell' ? t('Updating…') : t('Choose the shell to open in the integrated terminal')}
            </span>
          </div>
          <SettingsIconSelect
            label={savingKey === 'shell' ? `${t('Integrated terminal shell')} · ${t('Updating…')}` : t('Integrated terminal shell')}
            value={settings.terminalShell ?? 'powershell'}
            icons={nativeIcons}
            busy={savingKey === 'shell'}
            disabled={savingKey !== null}
            onChange={(value) => saveToggle('shell', { terminalShell: value })}
            options={[
              { value: 'powershell', label: 'PowerShell', icon: 'powershell' },
              { value: 'cmd', label: 'Command Prompt (CMD)', icon: 'cmd' },
              { value: 'gitbash', label: 'Git Bash', icon: 'gitbash' },
              { value: 'wsl', label: 'WSL (Bash)', icon: 'wsl' }
            ]}
          />
        </div>

        {/* 5. 语言 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Language')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'language' ? t('Updating…') : t('Application interface language')}
            </span>
          </div>
          <SettingsIconSelect
            label={savingKey === 'language' ? `${t('Language')} · ${t('Updating…')}` : t('Language')}
            value={settings.language ?? 'en'}
            icons={{}}
            className="settings-icon-select--language"
            busy={savingKey === 'language'}
            disabled={savingKey !== null}
            onChange={(value) => saveToggle('language', { language: value as 'zh-CN' | 'en' })}
            options={[
              { value: 'zh-CN', label: '简体中文', icon: '' },
              { value: 'en', label: 'English', icon: '' }
            ]}
          />
        </div>

        {/* Pi CLI 路径：智能体实际启动的可执行文件 */}
        <div className="settings-item-row settings-item-row--fixed-control">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Pi CLI path')}</span>
            <span className="settings-item-row__desc">
              {t('Point this at a `pi` executable or at the CLI script of a checkout. When empty, Pi Desktop uses the copy bundled with the app.')}
            </span>
          </div>
          <div className="settings-path-field">
            <input
              className="input settings-path-input"
              value={piPathDraft}
              placeholder={t('Leave empty to use the bundled Pi')}
              aria-label={t('Pi CLI path')}
              spellCheck={false}
              onChange={(event) => setPiPathDraft(event.target.value)}
              onBlur={commitPiPath}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitPiPath()
                  return
                }
                if (event.key === 'Escape') {
                  // Cancel: restore the saved path and keep the stop key away
                  // from the conversation underneath.
                  event.preventDefault()
                  event.stopPropagation()
                  setPiPathDraft(settings.piPath ?? '')
                  event.currentTarget.blur()
                }
              }}
            />
            <button
              type="button"
              className="btn btn--sm"
              aria-busy={pickingPiPath || undefined}
              disabled={pickingPiPath}
              // Opening the native dialog blurs the field; keep the draft from
              // committing itself while the reader is choosing a file.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void pickPiCli()}
            >
              {t(pickingPiPath ? 'Choosing…' : 'Browse…')}
            </button>
            <button
              type="button"
              className="btn btn--sm"
              // Keep the field from committing a draft the button is about to
              // clear.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setPiPathDraft('')
                if (settings.piPath) void savePiPath(undefined)
              }}
            >
              {t('Reset')}
            </button>
          </div>
        </div>

        {/* 6. 压缩本地保存的聊天历史记录 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Compact locally saved chat history')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'compact'
                ? t('Updating…')
                : t('Compact older local chat history to save disk space. Changes take effect after restarting.')}
            </span>
          </div>
          <Switch
            checked={settings.compactChatHistory !== false}
            onChange={(checked) => saveToggle('compact', { compactChatHistory: checked })}
            busy={savingKey === 'compact'}
            disabled={savingKey !== null}
            label={savingKey === 'compact' ? `${t('Compact locally saved chat history')} · ${t('Updating…')}` : t('Compact locally saved chat history')}
          />
        </div>

        {/* 7. 插件 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Plugins')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'plugins' ? t('Updating…') : t('Allow using installed plugins')}
            </span>
          </div>
          <Switch
            checked={settings.pluginsEnabled !== false}
            onChange={(checked) => saveToggle('plugins', { pluginsEnabled: checked })}
            busy={savingKey === 'plugins'}
            disabled={savingKey !== null}
            label={savingKey === 'plugins' ? `${t('Plugins')} · ${t('Updating…')}` : t('Plugins')}
          />
        </div>

        {/* The tray icon is always shown; this decides whether closing hides or quits. */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Keep running when closed')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'tray'
                ? t('Updating…')
                : t('The tray icon is always shown. With this on, closing the window keeps Pi Desktop running in the background; with it off, closing the window quits.')}
            </span>
          </div>
          <Switch
            checked={settings.trayPersistent === true}
            onChange={(checked) => saveToggle('tray', { trayPersistent: checked })}
            busy={savingKey === 'tray'}
            disabled={savingKey !== null}
            label={savingKey === 'tray' ? `${t('Keep running when closed')} · ${t('Updating…')}` : t('Keep running when closed')}
          />
        </div>

        {/* Computer Use is a capability, not a task mode. The switch is the approval. */}
        <div className="settings-item-row settings-item-row--fixed-control">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Computer Use')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'computer'
                ? t('Updating…')
                : t('Let the agent see and operate this Windows desktop. Screenshots, clicks and keystrokes are not asked for one by one. Plan Mode still cannot use it.')}
            </span>
          </div>
          <Switch
            checked={settings.computerUse === true}
            onChange={(checked) => saveToggle('computer', { computerUse: checked })}
            busy={savingKey === 'computer'}
            disabled={savingKey !== null}
            label={savingKey === 'computer' ? `${t('Computer Use')} · ${t('Updating…')}` : t('Computer Use')}
          />
        </div>
      </SettingsGroup>

      <ProjectSafetySettings />

      <SettingsGroup title={t('Editor')}>
        {/* 纯文本编辑器 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Plain text editor')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'plain'
                ? t('Updating…')
                : t('When composing messages, keep code, Markdown, and tables as plain text only')}
            </span>
          </div>
          <Switch
            checked={Boolean(settings.plainTextEditor)}
            onChange={(checked) => saveToggle('plain', { plainTextEditor: checked })}
            busy={savingKey === 'plain'}
            disabled={savingKey !== null}
            label={savingKey === 'plain' ? `${t('Plain text editor')} · ${t('Updating…')}` : t('Plain text editor')}
          />
        </div>

        {/* 显示上下文窗口使用情况 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Show context window usage')}</span>
          </div>
          <Switch
            checked={settings.showContextUsage !== false}
            onChange={(checked) => saveToggle('context', { showContextUsage: checked })}
            busy={savingKey === 'context'}
            disabled={savingKey !== null}
            label={savingKey === 'context' ? `${t('Show context window usage')} · ${t('Updating…')}` : t('Show context window usage')}
          />
        </div>

        {/* 发送快捷键 */}
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Send shortcut')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'shortcut' ? t('Updating…') : t('Choose whether pressing Enter sends or inserts a new line')}
            </span>
          </div>
          <SettingsIconSelect
            label={savingKey === 'shortcut' ? `${t('Send shortcut')} · ${t('Updating…')}` : t('Send shortcut')}
            value={settings.sendShortcut ?? 'enter'}
            icons={{}}
            className="settings-icon-select--shortcut"
            busy={savingKey === 'shortcut'}
            disabled={savingKey !== null}
            onChange={(value) => saveToggle('shortcut', { sendShortcut: value as 'enter' | 'ctrlEnter' })}
            options={[
              { value: 'enter', label: t('Press Enter'), icon: '' },
              { value: 'ctrlEnter', label: formatPlatformShortcut(t('Press Ctrl+Enter'), info?.platform), icon: '' }
            ]}
          />
        </div>
      </SettingsGroup>

    </div>
  )
}
