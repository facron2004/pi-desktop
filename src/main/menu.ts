import { app, Menu, type MenuItemConstructorOptions } from 'electron'
import type { AppLanguage, AppMenuAction } from '@shared/types'

export const APP_DOCS_URL = 'https://github.com/facron2004/pi-desktop#readme'
export const APP_ISSUES_URL = 'https://github.com/facron2004/pi-desktop/issues'

export interface ApplicationMenuOptions {
  language?: AppLanguage
  platform?: NodeJS.Platform
  isPackaged?: boolean
  appName?: string
  onAction: (action: AppMenuAction) => void
  openExternal: (url: string) => void
  menuApi?: Partial<Pick<typeof Menu, 'buildFromTemplate' | 'setApplicationMenu'>>
}

/**
 * Build the native Electron application menu template.
 *
 * - On Windows and Linux, returns `null` so `Menu.setApplicationMenu(null)`
 *   strips Electron's stock accelerators (`Ctrl+R`, `Ctrl+Shift+I`, `Ctrl+W`,
 *   Chromium zoom) and leaves `AppMenuBar.tsx` + `SHORTCUTS` in charge.
 * - On macOS, returns a localized native menu mirroring `AppMenuBar.tsx` plus
 *   standard App, Edit (Cocoa clipboard/undo), and Window roles. Renderer-owned
 *   shortcuts use `registerAccelerator: false` so the menu displays the chord
 *   without hijacking custom `shortcutBindings`, modal guards, or `Cmd+F` inside
 *   dialogs.
 */
export function buildApplicationMenuTemplate(
  options: ApplicationMenuOptions
): MenuItemConstructorOptions[] | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return null

  const zh = options.language === 'zh-CN'
  const appName = options.appName || app?.name || 'Pi Desktop'
  const isPackaged = options.isPackaged ?? app?.isPackaged === true
  const action = (
    label: string,
    id: AppMenuAction,
    accelerator?: string
  ): MenuItemConstructorOptions => ({
    label,
    ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
    click: () => options.onAction(id)
  })

  const viewSubmenu: MenuItemConstructorOptions[] = [
    action(zh ? '切换侧栏' : 'Toggle sidebar', 'toggle-sidebar', 'CommandOrControl+B'),
    action(zh ? '切换工具栏' : 'Toggle tools panel', 'toggle-tools-panel', 'CommandOrControl+J'),
    action(zh ? '切换任务面板' : 'Toggle task panel', 'toggle-task-panel', 'CommandOrControl+Alt+T'),
    { type: 'separator' },
    action(zh ? '侧边对话' : 'Side chat', 'toggle-side-chat', 'CommandOrControl+Shift+L'),
    action(zh ? '查看更改' : 'Review changes', 'open-changes', 'CommandOrControl+Shift+R'),
    action(zh ? '审阅' : 'Review', 'open-review', 'CommandOrControl+Alt+R'),
    action(zh ? '项目文件' : 'Project files', 'open-files', 'CommandOrControl+Shift+E'),
    action(zh ? '浏览器' : 'Browser', 'open-browser', 'CommandOrControl+Alt+B'),
    action(zh ? '图片' : 'Images', 'open-images', 'CommandOrControl+Alt+I'),
    action(zh ? '蜂群' : 'Swarm', 'open-swarm', 'CommandOrControl+Alt+S'),
    action(zh ? '终端' : 'Terminal', 'toggle-terminal', 'CommandOrControl+`'),
    { type: 'separator' },
    action(zh ? '定时任务' : 'Scheduled tasks', 'open-scheduled', 'CommandOrControl+Shift+S'),
    action(zh ? '插件与技能市场' : 'Plugin and skill marketplace', 'open-marketplace', 'CommandOrControl+Shift+M'),
    { type: 'separator' },
    action(zh ? '会话树' : 'Session tree', 'session-tree', 'CommandOrControl+Shift+T'),
    action(zh ? '搜索对话' : 'Search conversation', 'search-conversation', 'CommandOrControl+F'),
    { type: 'separator' },
    action(zh ? '压缩上下文' : 'Compact', 'compact'),
    { type: 'separator' },
    { role: 'togglefullscreen', label: zh ? '切换全屏' : 'Toggle Full Screen' }
  ]

  if (!isPackaged) {
    viewSubmenu.push(
      { type: 'separator' },
      { role: 'toggleDevTools', label: zh ? '切换开发者工具' : 'Toggle Developer Tools' }
    )
  }

  return [
    {
      label: appName,
      submenu: [
        action(zh ? '关于 Pi Desktop' : 'About Pi Desktop', 'about'),
        { type: 'separator' },
        action(zh ? '设置…' : 'Settings…', 'settings', 'CommandOrControl+,'),
        action(zh ? '检查更新…' : 'Check for updates…', 'check-updates'),
        { type: 'separator' },
        { role: 'services', label: zh ? '服务' : 'Services' },
        { type: 'separator' },
        { role: 'hide', label: zh ? `隐藏 ${appName}` : `Hide ${appName}` },
        { role: 'hideOthers', label: zh ? '隐藏其他' : 'Hide Others' },
        { role: 'unhide', label: zh ? '全部显示' : 'Show All' },
        { type: 'separator' },
        { role: 'quit', label: zh ? `退出 ${appName}` : `Quit ${appName}` }
      ]
    },
    {
      label: zh ? '文件' : 'File',
      submenu: [
        action(zh ? '新建对话' : 'New chat', 'new-chat', 'CommandOrControl+N'),
        action(zh ? '新建项目…' : 'New project…', 'new-project'),
        action(zh ? '打开项目文件夹…' : 'Open project folder…', 'new-project'),
        { type: 'separator' },
        action(zh ? '导出对话…' : 'Export conversation…', 'export-html'),
        action(zh ? '导出为 Markdown…' : 'Export as Markdown…', 'export-markdown'),
        { type: 'separator' },
        { role: 'close', label: zh ? '关闭窗口' : 'Close Window' }
      ]
    },
    {
      label: zh ? '编辑' : 'Edit',
      submenu: [
        { role: 'undo', label: zh ? '撤销' : 'Undo' },
        { role: 'redo', label: zh ? '重做' : 'Redo' },
        { type: 'separator' },
        { role: 'cut', label: zh ? '剪切' : 'Cut' },
        { role: 'copy', label: zh ? '复制' : 'Copy' },
        { role: 'paste', label: zh ? '粘贴' : 'Paste' },
        { role: 'pasteAndMatchStyle', label: zh ? '粘贴并匹配样式' : 'Paste and Match Style' },
        { role: 'delete', label: zh ? '删除' : 'Delete' },
        { role: 'selectAll', label: zh ? '全选' : 'Select All' }
      ]
    },
    {
      label: zh ? '视图' : 'View',
      submenu: viewSubmenu
    },
    {
      role: 'windowMenu',
      label: zh ? '窗口' : 'Window',
      submenu: [
        { role: 'minimize', label: zh ? '最小化' : 'Minimize' },
        { role: 'zoom', label: zh ? '缩放' : 'Zoom' },
        { type: 'separator' },
        { role: 'front', label: zh ? '前置全部窗口' : 'Bring All to Front' }
      ]
    },
    {
      role: 'help',
      label: zh ? '帮助' : 'Help',
      submenu: [
        {
          label: zh ? '文档' : 'Documentation',
          click: () => options.openExternal(APP_DOCS_URL)
        },
        action(zh ? '快捷键' : 'Keyboard shortcuts', 'shortcuts', 'CommandOrControl+/'),
        action(zh ? '命令面板' : 'Command palette', 'command-palette', 'CommandOrControl+Shift+P'),
        { type: 'separator' },
        action(zh ? '检查更新…' : 'Check for updates…', 'check-updates'),
        {
          label: zh ? '报告问题' : 'Report an issue',
          click: () => options.openExternal(APP_ISSUES_URL)
        }
      ]
    }
  ]
}

/** Install (macOS) or clear (Windows/Linux) Electron's application menu. */
export function syncApplicationMenu(options: ApplicationMenuOptions): Menu | null {
  const menuApi = options.menuApi ?? Menu
  const template = buildApplicationMenuTemplate(options)
  if (!template) {
    menuApi.setApplicationMenu?.(null)
    return null
  }
  const menu = menuApi.buildFromTemplate?.(template) ?? null
  menuApi.setApplicationMenu?.(menu)
  return menu
}
