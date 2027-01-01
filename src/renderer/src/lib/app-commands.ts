import type { AppLanguage, PiCommand } from '@shared/types'

/** Chinese aliases are what users see and type in the Chinese interface. */
export const APP_COMMAND_ZH_NAMES: Record<string, string> = {
  name: '重命名',
  plan: '计划',
  goal: '目标',
  swarm: '蜂群',
  plugin: '插件',
  image: '图片',
  export: '导出对话',
  'export-md': '导出Markdown',
  duplicate: '复制对话',
  branch: '创建分支',
  fork: '分叉',
  clone: '克隆',
  tree: '会话树',
  mcp: '服务配置',
  compact: '压缩上下文',
  copy: '复制回复',
  changes: '查看更改',
  commit: '提交更改',
  terminal: '终端',
  side: '侧边对话',
  files: '项目文件',
  new: '新建对话'
}

/**
 * What the argument line says for a staged command.
 *
 * A command that takes no argument has nothing to put there, and a box that
 * asks for arguments anyway invites a reader to type one the command would
 * drop on send — `/compact` ran with its text ignored. An app command leaves
 * `takesArgument` unset when it takes none; another source that says nothing
 * is unknown, so it keeps the neutral invitation.
 */
export function stagedCommandPrompt(
  command: Pick<PiCommand, 'source' | 'takesArgument'> | undefined
): string {
  const takesArgument =
    command === undefined
      ? true
      : command.source === 'app'
        ? command.takesArgument === true
        : command.takesArgument !== false
  return takesArgument
    ? 'Add command arguments…'
    : 'Press Enter to run it — this command takes no arguments'
}

export function appCommandName(name: string, language: AppLanguage): string {
  return language === 'zh-CN' ? APP_COMMAND_ZH_NAMES[name] ?? name : name
}

/** Convert a Chinese command typed in the composer to Pi's canonical token. */
export function normalizeAppCommandInput(text: string): string {
  const match = /^\/([^\s]+)([\s\S]*)$/.exec(text)
  if (!match) return text
  const alias = match[1].toLocaleLowerCase()
  const canonical = Object.entries(APP_COMMAND_ZH_NAMES).find(
    ([, localized]) => localized.toLocaleLowerCase() === alias
  )?.[0]
  return canonical ? `/${canonical}${match[2]}` : text
}

/**
 * The commands the desktop app offers next to Pi's own.
 *
 * Pi's built-in commands — `/name`, `/export`, `/fork` and the rest — only
 * exist in the interactive terminal; the RPC mode does not run them. The app
 * implements the ones that make sense here, so the palette has a single place
 * for everything that can be typed.
 */
export const APP_COMMANDS: PiCommand[] = [
  {
    name: 'name',
    description: 'Rename this conversation — follow it with the new name',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'plan',
    description: 'Enter Plan Mode — explore read-only, review a Markdown plan, then execute it',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'goal',
    description: 'Keep working until stopped. Use --once to finish automatically.',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'swarm',
    description: 'Switch to Swarm Mode — lead a team of persistent workers',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'plugin',
    description: 'Switch to Plugin Mode — build or modify a Pi extension',
    source: 'app'
  },
  {
    name: 'image',
    description: 'Generate an image in the composer — follow it with the prompt',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'export',
    description: 'Export this conversation as HTML',
    source: 'app'
  },
  {
    name: 'export-md',
    description: 'Export this conversation as Markdown',
    source: 'app'
  },
  {
    name: 'duplicate',
    description: 'Copy this conversation into a new one',
    source: 'app'
  },
  {
    name: 'branch',
    description: 'Branch from the last prompt',
    source: 'app'
  },
  {
    name: 'fork',
    description: 'Fork from an earlier prompt — choose the branch point in the session tree',
    source: 'app'
  },
  {
    name: 'clone',
    description: 'Copy this conversation into a new one',
    source: 'app'
  },
  {
    name: 'tree',
    description: 'Show the branches of this conversation',
    source: 'app'
  },
  {
    name: 'mcp',
    description: 'Show the MCP servers configured for this project',
    source: 'app'
  },
  {
    name: 'compact',
    description: 'Summarise the conversation to free up the context',
    source: 'app'
  },
  {
    name: 'copy',
    description: 'Copy the last answer to the clipboard',
    source: 'app'
  },
  {
    name: 'changes',
    description: 'Review the files Pi changed',
    source: 'app'
  },
  {
    name: 'commit',
    description: 'Review the working tree and commit it',
    source: 'app'
  },
  {
    name: 'terminal',
    description: 'Open or close the terminal',
    source: 'app'
  },
  {
    name: 'side',
    description: 'Ask in side chat — open side chat or follow with a question',
    source: 'app',
    takesArgument: true
  },
  {
    name: 'files',
    description: 'Browse the project files',
    source: 'app'
  },
  {
    name: 'new',
    description: 'Start a new conversation',
    source: 'app'
  }
]
