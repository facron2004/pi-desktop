/**
 * What the settings search can find.
 *
 * This is a hand-written index, not a scrape of the components: the pages are
 * lazy, and mounting all twelve just to read their labels would start provider
 * and update requests. The index names the settings a reader is likely to look
 * for, with the words they might type in either language. A setting that is
 * missing here is still reachable by its page; adding a row is a one-line
 * change, and `tests/settings-search.test.ts` proves every row still points at
 * a real page and has a Chinese reading.
 */

import type { SettingsPage } from './settings-pages'

export interface SettingsSearchEntry {
  page: SettingsPage
  /** The English label the page renders (a key in the i18n map). */
  label: string
  /** Extra words that should find this row, in either language. */
  keywords: string[]
}

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  // General
  { page: 'general', label: 'Language', keywords: ['language', 'locale', 'english', 'chinese', '语言', '界面', '中文', '英文'] },
  { page: 'general', label: 'Default file opening location', keywords: ['open', 'editor', 'folder', '默认', '打开', '编辑器'] },
  { page: 'general', label: 'Where links open', keywords: ['link', 'links', 'url', 'browser', 'external', 'in-app', '链接', '浏览器', '网址'] },
  { page: 'general', label: 'Out-of-project chat folder', keywords: ['chat folder', 'storage', '数据', '文件夹', '聊天目录'] },
  { page: 'general', label: 'Keep running when closed', keywords: ['tray', 'close', 'quit', '托盘', '关闭', '后台'] },
  { page: 'general', label: 'Keep the screen awake', keywords: ['sleep', 'awake', 'stay awake', 'keep awake', 'screen awake', 'screen', 'display', 'power', '休眠', '睡眠', '屏幕', '息屏', '显示器', '不休眠', '常亮', '唤醒', '电源'] },
  { page: 'general', label: 'Trust project-local extensions and settings', keywords: ['trust', 'safety', 'security', 'project', 'extension', 'local', 'mcp', '信任', '安全', '项目安全', '本地扩展'] },
  { page: 'general', label: 'Plain text editor', keywords: ['plain text', 'markdown', 'editor', '纯文本', '编辑器'] },
  { page: 'general', label: 'Show context window usage', keywords: ['context', 'usage', 'ring', '上下文', '用量'] },
  { page: 'general', label: 'Send shortcut', keywords: ['enter', 'ctrl enter', 'send', '发送', '回车'] },
  { page: 'general', label: 'Integrated terminal shell', keywords: ['terminal', 'shell', 'powershell', 'bash', '终端', '外壳'] },
  { page: 'general', label: 'Pi CLI path', keywords: ['pi', 'cli', 'executable', 'binary', 'agent', 'path', '命令行', '可执行文件', '路径', '智能体'] },
  // Agent and conversation
  { page: 'agent', label: 'Default model', keywords: ['model', 'provider', '模型', '提供商'] },
  { page: 'agent', label: 'Default permission', keywords: ['permission', 'approval', 'tools', 'full access', 'yolo', '权限', '批准', '审批', '完全访问'] },
  { page: 'agent', label: 'Default reasoning effort', keywords: ['reasoning', 'thinking', 'effort', '推理', '思考', '强度'] },
  { page: 'agent', label: 'Default plan mode', keywords: ['plan', 'plan mode', '计划', '计划模式'] },
  { page: 'agent', label: 'Subagent model', keywords: ['subagent', 'child', 'delegate', '子智能体', '子代理', '委派'] },
  { page: 'agent', label: 'Subagent reasoning effort', keywords: ['subagent', 'reasoning', '子智能体', '推理'] },
  { page: 'agent', label: 'Auto-mention pasted images', keywords: ['paste', 'image', 'mention', '粘贴', '图片', '引用'] },
  { page: 'agent', label: 'Auto-fold the working process', keywords: ['fold', 'process', 'tools', '折叠', '过程', '工具'] },
  { page: 'agent', label: 'Tool call summary', keywords: ['tool', 'summary', 'group', '工具', '汇总', '合并'] },
  { page: 'agent', label: 'Auto-generate title', keywords: ['title', 'name', 'rename', '标题', '命名'] },
  { page: 'agent', label: 'Predict the next prompt', keywords: ['predict', 'prediction', 'ghost', 'suggest', 'suggestion', 'next prompt', 'tab', '预测', '补全', '建议', '下一条'] },
  { page: 'agent', label: 'Default image model', keywords: ['image', 'model', 'picture', '图片', '模型'] },
  { page: 'agent', label: 'Default image size', keywords: ['image', 'size', 'ratio', 'shape', '图片', '尺寸', '比例'] },
  { page: 'agent', label: 'Default image quality', keywords: ['image', 'quality', '图片', '质量'] },
  { page: 'agent', label: 'Image output folder', keywords: ['image', 'folder', 'output', 'save', '图片', '文件夹', '输出', '保存'] },
  // Plugins
  { page: 'plugins', label: 'Computer Use', keywords: ['computer', 'screen', 'mouse', 'desktop', '电脑', '屏幕', '鼠标', '操作电脑'] },
  { page: 'plugins', label: 'Browser Use', keywords: ['browser', 'chrome', 'edge', 'cdp', 'devtools', 'automation', '浏览器', '网页', '自动化'] },
  { page: 'plugins', label: 'Browser Use', keywords: ['in-app', 'panel', 'chrome', 'edge', 'browser choice', '应用内', '面板', '浏览器', '选择'] },
  { page: 'plugins', label: 'Show the browser window', keywords: ['headless', 'window', 'visible', '无头', '窗口', '显示'] },
  { page: 'plugins', label: 'Browser status', keywords: ['status', 'connected', 'running', '状态', '连接', '运行'] },
  { page: 'plugins', label: 'Installed plugins', keywords: ['plugin', 'plugins', 'extension', 'installed', 'enable', 'disable', 'remove', '插件', '扩展', '已安装', '启用', '停用', '移除'] },
  { page: 'plugins', label: 'Browse the marketplace', keywords: ['marketplace', 'install', 'browse', '应用市场', '插件市场', '安装', '浏览'] },
  // Skills
  { page: 'skills', label: 'Installed skills', keywords: ['skill', 'skills', 'installed', 'enable', 'disable', 'remove', '技能', '已安装', '启用', '停用', '移除'] },
  { page: 'skills', label: 'Advertise installed skills', keywords: ['skill', 'skills', 'context', 'prompt', 'tokens', 'advertise', 'on demand', '技能', '上下文', '提示词', '按需', '注入'] },
  { page: 'skills', label: 'Create or install', keywords: ['create', 'install', 'npm', 'github', 'skill', '创建', '安装', '技能'] },
  // MCP
  { page: 'mcp', label: 'MCP servers', keywords: ['mcp', 'server', 'servers', 'tools', 'MCP 服务器', '服务器', '工具'] },
  { page: 'mcp', label: 'Refresh', keywords: ['refresh', 'reload', 'refresh mcp', '刷新', '重新读取'] },
  { page: 'mcp', label: 'Check status', keywords: ['status', 'connection', 'check', 'connected', '状态', '连接', '检查'] },
  // Hooks
  { page: 'hooks', label: 'Configured hooks', keywords: ['hook', 'hooks', 'event', 'command', 'shell', 'script', '钩子', '事件', '命令', '脚本'] },
  { page: 'hooks', label: 'Add hook', keywords: ['add', 'new', 'hook', 'event', 'command', '添加', '新建', '钩子', '事件', '命令'] },
  // Models
  { page: 'models', label: 'Add provider', keywords: ['provider', 'api', 'key', 'base url', '提供商', '接口', '密钥'] },
  { page: 'models', label: 'Providers', keywords: ['provider', 'model list', '提供商', '模型列表'] },
  { page: 'models', label: 'Test connection', keywords: ['test', 'connection', 'probe', '测试', '连接'] },
  { page: 'models', label: 'API format', keywords: ['api', 'format', 'openai', 'anthropic', 'gemini', '格式'] },
  { page: 'models', label: 'Model provider', keywords: ['preset', 'catalog', 'address', 'custom api', '预设', '地址', '服务商', '自定义'] },
  { page: 'models', label: 'Provider name', keywords: ['name', 'provider', '名称', '提供商'] },
  { page: 'models', label: 'Save and use', keywords: ['save', 'default', '保存', '默认'] },
  // Appearance
  { page: 'appearance', label: 'Mode', keywords: ['theme', 'dark', 'light', 'system', '模式', '深色', '浅色', '跟随系统'] },
  { page: 'appearance', label: 'Theme', keywords: ['theme', 'preset', 'palette', '主题', '预设', '配色'] },
  { page: 'appearance', label: 'Export theme', keywords: ['export', 'theme', 'json', 'share', '导出', '主题'] },
  { page: 'appearance', label: 'Copy theme', keywords: ['copy', 'theme', 'json', 'clipboard', '复制', '主题'] },
  { page: 'appearance', label: 'Accent color', keywords: ['accent', 'color', '强调色', '颜色'] },
  { page: 'appearance', label: 'Background', keywords: ['background', 'canvas', '背景'] },
  { page: 'appearance', label: 'Foreground', keywords: ['foreground', 'text', '前景', '文字颜色'] },
  { page: 'appearance', label: 'Tone', keywords: ['contrast', 'tone', '对比度', '色调'] },
  { page: 'appearance', label: 'Font', keywords: ['font', 'family', '字体', '字形'] },
  { page: 'appearance', label: 'Text size', keywords: ['font size', 'scale', '字号', '字体大小', '缩放'] },
  { page: 'appearance', label: 'Diff layout', keywords: ['diff', 'unified', 'split', '差异', '并排', '统一'] },
  { page: 'appearance', label: 'Desktop notifications', keywords: ['notification', 'notify', '通知', '提醒'] },
  { page: 'appearance', label: 'Import theme', keywords: ['import', 'theme', 'json', 'file', '导入', '主题', '文件'] },
  { page: 'appearance', label: 'Terminal font size', keywords: ['terminal', 'font', 'size', '终端', '字体', '字号'] },
  { page: 'appearance', label: 'In-progress animation', keywords: ['animation', 'progress', 'loading', 'working', 'matrix', 'pixel', 'dots', 'spinner', '动画', '进行中', '矩阵', '像素', '三点'] },
  { page: 'appearance', label: 'Reduce motion', keywords: ['motion', 'animation', 'reduce', 'accessibility', '动态', '动画', '减少'] },
  { page: 'appearance', label: 'Reset to default settings', keywords: ['reset', 'reset appearance', 'default', 'appearance', 'restore', '重置', '恢复默认', '外观'] },
  // Usage
  { page: 'usage', label: 'Total cost', keywords: ['cost', 'price', 'spend', '费用', '花费'] },
  { page: 'usage', label: 'Cache hit rate', keywords: ['cache', 'hit rate', '缓存', '命中率'] },
  { page: 'usage', label: 'Usage heatmap', keywords: ['heatmap', 'activity', '热力图', '活跃'] },
  { page: 'usage', label: 'Compact automatically', keywords: ['compact', 'context', '压缩', '上下文'] },
  { page: 'usage', label: 'Retry automatically', keywords: ['retry', 'error', '重试', '错误'] },
  // Shortcuts
  { page: 'shortcuts', label: 'Keyboard shortcuts', keywords: ['keyboard', 'shortcut', 'keybinding', '快捷键', '键位'] },
  { page: 'shortcuts', label: 'Reset all', keywords: ['reset', 'default', '重置', '恢复默认'] },
  // Personalization
  { page: 'personalization', label: 'Custom instructions', keywords: ['instructions', 'prompt', 'system', '指令', '提示词', '个性化'] },
  { page: 'personalization', label: 'Instructions for Pi', keywords: ['instructions', 'system prompt', '指令', '系统提示词'] },
  // Remote access
  { page: 'remote', label: 'Enable remote access', keywords: ['remote', 'phone', 'mobile', '远程', '手机', '移动端'] },
  { page: 'remote', label: 'Pair a phone', keywords: ['pair', 'qr', 'code', '配对', '二维码', '验证码'] },
  { page: 'remote', label: 'Paired phones', keywords: ['phones', 'paired', 'devices', '设备', '手机'] },
  { page: 'remote', label: 'Remove paired phone', keywords: ['revoke', 'remove', '解除', '移除'] },
  { page: 'remote', label: 'Public tunnel (Cloudflare)', keywords: ['tunnel', 'cloudflare', 'cloudflared', 'outside', '公网', '隧道', '外网'] },
  { page: 'remote', label: 'Your own public address', keywords: ['public', 'url', 'https', 'domain', '公网地址', '域名', '外网'] },
  { page: 'remote', label: 'Local port', keywords: ['port', 'address', '端口', '地址'] },
  { page: 'remote', label: 'Same Wi-Fi', keywords: ['tailscale', 'wifi', 'lan', 'vpn', '远程', '外网', '组网'] },
  // IM channels
  { page: 'im-channels', label: 'Create IM Bot', keywords: ['create', 'add', 'bot', 'feishu', 'wechat', 'wecom', '创建', '添加', '机器人', '飞书', '微信', '企业微信'] },
  { page: 'im-channels', label: 'Add Feishu channel', keywords: ['feishu', 'lark', 'bot', '飞书', '机器人'] },
  { page: 'im-channels', label: 'Add WeChat channel', keywords: ['wechat', 'bot', 'login', '微信', '机器人'] },
  { page: 'im-channels', label: 'Add WeCom channel', keywords: ['wecom', '企业微信', '企微', '机器人'] },
  // The scan is the WeChat row: a Chinese reader searching 扫码 means the login,
  // so it ranks before the section title that shares the word.
  { page: 'im-channels', label: 'WeChat login', keywords: ['wechat', 'qr', 'scan', 'login', 'bind', '微信', '扫码', '登录', '绑定'] },
  { page: 'im-channels', label: 'Binding', keywords: ['bind', 'qr', 'scan', '绑定', '扫码'] },
  { page: 'im-channels', label: 'Scan the QR code to bind the bot', keywords: ['wechat', 'qr', 'scan', '微信', '扫码', '绑定'] },
  { page: 'im-channels', label: 'Working directory', keywords: ['project', 'folder', 'workspace', '项目', '工作目录', '目录'] },
  { page: 'im-channels', label: 'Driving conversation', keywords: ['conversation', 'session', '对话', '会话', '绑定'] },
  { page: 'im-channels', label: 'Enable channel', keywords: ['enable', 'toggle', 'switch', 'channel', '启用', '开关', '通道'] },
  { page: 'im-channels', label: 'Enable bot', keywords: ['enable', 'toggle', 'switch', 'bot', '启用', '开关', '机器人'] },
  { page: 'im-channels', label: 'Refresh QR code', keywords: ['refresh', 'qr', 'wechat', '二维码', '刷新', '微信'] },
  { page: 'im-channels', label: 'Enter the verification code WeChat asked for on your phone.', keywords: ['wechat', 'verify', 'code', 'phone', '微信', '验证码', '手机'] },
  { page: 'im-channels', label: 'Allowed chat IDs (optional, one per line)', keywords: ['chat id', 'allowed', '群', '会话', '允许'] },
  { page: 'im-channels', label: 'Delete bot', keywords: ['remove', 'delete', 'remove channel', '移除', '删除'] },
  { page: 'im-channels', label: 'Remove channel', keywords: ['remove', 'delete', '移除', '删除'] },
  // Storage and data
  { page: 'storage', label: 'Disk usage', keywords: ['disk', 'storage', 'space', 'size', 'data folder', '磁盘', '存储', '空间', '占用', '大小', '数据目录'] },
  { page: 'storage', label: 'Clean up', keywords: ['clean', 'cleanup', 'cache', 'indexes', 'logs', 'updates', '清理', '缓存', '索引', '日志', '更新'] },
  { page: 'storage', label: 'Rebuildable data', keywords: ['rebuild', 'rebuildable', 'cache', '可重建', '重建'] },
  { page: 'storage', label: 'Open data folder', keywords: ['open', 'folder', 'data folder', 'explorer', '打开', '文件夹', '数据目录'] },
  // Data migration
  { page: 'migration', label: 'Data migration', keywords: ['migrate', 'migration', 'import', 'move', '迁移', '导入', '数据迁移'] },
  { page: 'migration', label: 'Import conversations', keywords: ['conversation', 'session', 'claude code', 'codex', 'gemini', 'cursor', '对话', '会话', '导入', '其他应用'] },
  // Memory
  { page: 'memory', label: 'Use memories in new conversations', keywords: ['memory', 'memories', '记忆', '记忆库'] },
  { page: 'memory', label: 'Learn from finished conversations', keywords: ['learn', 'learning', '学习', '记忆'] },
  { page: 'memory', label: 'Skip external or unverified tool context', keywords: ['external', 'unverified', 'tool', 'context', 'safety', 'security', 'skip', '外部', '未验证', '安全', '工具上下文'] },
  { page: 'memory', label: 'Extraction model', keywords: ['extraction', 'model', '提取', '模型'] },
  { page: 'memory', label: 'Learn from recent', keywords: ['learn', 'recent', '学习', '最近'] },
  { page: 'memory', label: 'Clear all', keywords: ['clear', 'delete all', '清空', '删除全部'] },
  { page: 'memory', label: 'Open folder', keywords: ['folder', 'files', '文件夹', '目录'] },
  // Archived conversations
  { page: 'archived', label: 'Archived conversations', keywords: ['archived', 'archive', '归档', '已归档'] },
  { page: 'archived', label: 'Restore', keywords: ['restore', 'unarchive', '恢复', '取消归档'] },
  // About
  { page: 'about', label: 'Application version', keywords: ['version', 'app', '版本', '应用'] },
  { page: 'about', label: 'Built-in service version', keywords: ['pi', 'cli', 'version', '内置', '服务', '版本'] },
  { page: 'about', label: 'Check for updates', keywords: ['update', 'upgrade', '更新', '升级'] },
  { page: 'about', label: 'Automatically check for updates', keywords: ['update', 'automatic', '自动', '更新'] }
]

export interface SettingsSearchPage {
  id: SettingsPage
  /** The English page label, a key in the i18n map. */
  label: string
}

export interface SettingsSearchResult {
  page: SettingsPage
  /** The page label, translated for the interface on screen. */
  label: string
  /** The matching setting's label, when the page itself did not match. */
  match?: string
}

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * The pages that answer `query`, in navigation order.
 *
 * An empty query returns every page (the navigation as it is at rest). A page
 * matches by its own name or by one of its indexed settings; when a setting is
 * what matched, the result carries its label so the reader knows what to look
 * for after the page opens.
 */
export function searchSettings(
  pages: readonly SettingsSearchPage[],
  query: string,
  translate: (text: string) => string
): SettingsSearchResult[] {
  const needle = normalize(query)
  const results: SettingsSearchResult[] = []
  for (const page of pages) {
    const label = translate(page.label)
    if (!needle) {
      results.push({ page: page.id, label })
      continue
    }
    if (normalize(`${page.label} ${label}`).includes(needle)) {
      results.push({ page: page.id, label })
      continue
    }
    const hit = SETTINGS_SEARCH_ENTRIES.find((entry) => {
      if (entry.page !== page.id) return false
      const haystack = `${entry.label} ${translate(entry.label)} ${entry.keywords.join(' ')}`
      return normalize(haystack).includes(needle)
    })
    if (hit) results.push({ page: page.id, label, match: translate(hit.label) })
  }
  return results
}
