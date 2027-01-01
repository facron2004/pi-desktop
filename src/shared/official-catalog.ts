import type { MarketplaceEntry } from './marketplace'

/**
 * The official shelf's curated upstream packages.
 *
 * The shop no longer reads Pi's community index. Each row here is one package
 * we chose, with a description and an icon written for this app. The install
 * source is the upstream package; the renderer only ever sends the id back,
 * and the main process looks that id up here.
 */

export interface OfficialListing {
  /** Stable id, `official:<slug>`. */
  id: string
  kind: 'plugin' | 'skill'
  name: string
  /** English card line. */
  description: string
  /** Chinese card line. */
  annotation: string
  category: string
  tags: string[]
  repo: string
  url: string
  install: string
  npmPackage: string | null
  author: string
  license: string
  /** Sheet note. This app wrote it; it is not the upstream README. */
  note: string
  declares?: {
    extensions: string[]
    skills: string[]
  }
}

const CURATED_AT = '2026-12-31T00:00:00.000Z'

function icon(background: string, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" role="img"><rect width="96" height="96" rx="22" fill="${background}"/>${body}</svg>`
}

const ICONS: Record<string, string> = {
  'official:fff': icon(
    '#0f172a',
    '<circle cx="42" cy="42" r="14" fill="none" stroke="#e2e8f0" stroke-width="6"/><path d="M52 52l14 14" fill="none" stroke="#38bdf8" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:pi-review-loop': icon(
    '#1e1b4b',
    '<path d="M48 28a20 20 0 1 1-14 6" fill="none" stroke="#c4b5fd" stroke-width="6" stroke-linecap="round"/><path d="M34 34V22h12" fill="none" stroke="#c4b5fd" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M40 50l6 6 12-14" fill="none" stroke="#f8fafc" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-gitnexus': icon(
    '#042f2e',
    '<circle cx="30" cy="34" r="7" fill="#5eead4"/><circle cx="66" cy="30" r="7" fill="#99f6e4"/><circle cx="48" cy="66" r="7" fill="#f8fafc"/><path d="M36 38l24-4M35 40l9 20M60 36L52 60" fill="none" stroke="#ccfbf1" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-skills': icon(
    '#451a03',
    '<rect x="26" y="24" width="40" height="28" rx="4" fill="none" stroke="#fde68a" stroke-width="4"/><rect x="34" y="34" width="40" height="28" rx="4" fill="#451a03" stroke="#fbbf24" stroke-width="4"/><path d="M42 46h24M42 54h16" fill="none" stroke="#fef3c7" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:superpowers': icon(
    '#2e1065',
    '<path d="M54 18L30 52h16l-6 26 30-40H52l2-20z" fill="#f5f3ff"/>'
  ),
  'official:superpowers-zh': icon(
    '#4c0519',
    '<path d="M52 20L30 50h14l-4 24 26-36H50l2-18z" fill="#ffe4e6"/><rect x="62" y="62" width="14" height="14" rx="3" fill="#fb7185"/>'
  ),
  'official:mitsupi': icon(
    '#1e1b4b',
    '<path d="M28 34l16 14-16 14" fill="none" stroke="#e0e7ff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M50 64h20" fill="none" stroke="#a5b4fc" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:elemental-skills': icon(
    '#1e293b',
    '<circle cx="32" cy="34" r="8" fill="none" stroke="#fde68a" stroke-width="4"/><circle cx="32" cy="34" r="2.5" fill="#fde68a"/><path d="M58 26v16M50 34h16" fill="none" stroke="#86efac" stroke-width="4" stroke-linecap="round"/><path d="M40 62l6 6 12-14" fill="none" stroke="#93c5fd" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:matt-pocock-skills': icon(
    '#1c1917',
    '<path d="M30 28h36M30 40h28M30 52h32M30 64h18" fill="none" stroke="#fdba74" stroke-width="4" stroke-linecap="round"/><path d="M24 28h.1M24 40h.1M24 52h.1M24 64h.1" fill="none" stroke="#fff7ed" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:pi-subagents': icon(
    '#082f49',
    '<circle cx="34" cy="36" r="8" fill="#e0f2fe"/><circle cx="62" cy="36" r="8" fill="#7dd3fc"/><circle cx="48" cy="62" r="8" fill="#f8fafc"/><path d="M40 42l6 14M56 42l-6 14" fill="none" stroke="#bae6fd" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-design': icon(
    '#3b0764',
    '<rect x="22" y="24" width="34" height="48" rx="4" fill="none" stroke="#f5d0fe" stroke-width="4"/><rect x="40" y="32" width="34" height="40" rx="4" fill="#3b0764" stroke="#e879f9" stroke-width="4"/><path d="M48 46h18M48 56h12" fill="none" stroke="#fae8ff" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:vercel-agent-skills': icon(
    '#0a0a0a',
    '<rect x="22" y="26" width="52" height="36" rx="4" fill="none" stroke="#e5e5e5" stroke-width="4"/><path d="M22 36h52" fill="none" stroke="#a3a3a3" stroke-width="3"/><circle cx="30" cy="31" r="1.6" fill="#fafafa"/><path d="M34 50h24M34 58h14" fill="none" stroke="#fafafa" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:modern-web-guidance': icon(
    '#172554',
    '<rect x="20" y="24" width="56" height="40" rx="6" fill="none" stroke="#bfdbfe" stroke-width="4"/><path d="M20 34h56" fill="none" stroke="#93c5fd" stroke-width="3"/><path d="M32 50h20M32 58h12" fill="none" stroke="#eff6ff" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-lang-typescript': icon(
    '#082f49',
    '<path d="M28 34l-10 14 10 14" fill="none" stroke="#7dd3fc" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M68 34l10 14-10 14" fill="none" stroke="#e0f2fe" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M54 30l-12 36" fill="none" stroke="#38bdf8" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:design-compare': icon(
    '#3f1d1d',
    '<rect x="22" y="22" width="32" height="40" rx="3" fill="none" stroke="#fecaca" stroke-width="4"/><rect x="42" y="34" width="32" height="40" rx="3" fill="#3f1d1d" stroke="#fb7185" stroke-width="4"/><path d="M50 54l6 6 12-14" fill="none" stroke="#fff1f2" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-lang-python': icon(
    '#052e16',
    '<rect x="26" y="22" width="44" height="52" rx="6" fill="none" stroke="#86efac" stroke-width="4"/><path d="M36 40h24M36 50h16M36 60h20" fill="none" stroke="#fef9c3" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-architecture': icon(
    '#1e1b4b',
    '<path d="M28 30h40M24 44h48M28 58h40" fill="none" stroke="#c4b5fd" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:pi-code-challenge': icon(
    '#431407',
    '<circle cx="44" cy="42" r="14" fill="none" stroke="#fdba74" stroke-width="4"/><path d="M54 52l14 14" fill="none" stroke="#fff7ed" stroke-width="4" stroke-linecap="round"/><path d="M38 42h12" fill="none" stroke="#ffedd5" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-lang-go': icon(
    '#0c4a6e',
    '<path d="M30 28h36v40H30z" fill="none" stroke="#7dd3fc" stroke-width="4"/><path d="M38 40h20M38 50h14M38 60h18" fill="none" stroke="#e0f2fe" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:slow-design': icon(
    '#44403c',
    '<circle cx="48" cy="48" r="22" fill="none" stroke="#e7e5e4" stroke-width="4"/><path d="M48 32v18l12 8" fill="none" stroke="#fafaf9" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-lang-rust': icon(
    '#431407',
    '<path d="M24 58h48l-6 12H30z" fill="none" stroke="#fdba74" stroke-width="4" stroke-linejoin="round"/><path d="M30 58V34h36v24" fill="none" stroke="#ffedd5" stroke-width="4" stroke-linejoin="round"/>'
  ),
  'official:pi-playwright': icon(
    '#2e1065',
    '<rect x="18" y="24" width="60" height="42" rx="6" fill="none" stroke="#ddd6fe" stroke-width="4"/><path d="M18 34h60" fill="none" stroke="#c4b5fd" stroke-width="3"/><path d="M46 48l8 8 4-14z" fill="#f5f3ff"/>'
  ),
  'official:pi-context-view': icon(
    '#1e1b4b',
    '<rect x="22" y="28" width="14" height="40" rx="2" fill="#c4b5fd"/><rect x="41" y="40" width="14" height="28" rx="2" fill="#a5b4fc"/><rect x="60" y="22" width="14" height="46" rx="2" fill="#e0e7ff"/>'
  ),
  'official:pi-figma-kit': icon(
    '#1c1917',
    '<rect x="22" y="22" width="28" height="36" rx="3" fill="none" stroke="#fdba74" stroke-width="4"/><rect x="40" y="36" width="34" height="28" rx="3" fill="#1c1917" stroke="#fef3c7" stroke-width="4"/>'
  ),
  'official:test-plan': icon(
    '#052e16',
    '<rect x="28" y="20" width="40" height="52" rx="4" fill="none" stroke="#86efac" stroke-width="4"/><path d="M36 36h16M36 48h20M36 60h12" fill="none" stroke="#ecfdf5" stroke-width="3" stroke-linecap="round"/><path d="M58 34l4 4 8-10" fill="none" stroke="#bbf7d0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-migration-guard': icon(
    '#1c1917',
    '<path d="M32 28h32v8H32zM28 40h40v28H28z" fill="none" stroke="#fdba74" stroke-width="4"/><path d="M40 52h16M40 60h10" fill="none" stroke="#ffedd5" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-docs': icon(
    '#172554',
    '<path d="M30 24h28a8 8 0 0 1 8 8v40H38a8 8 0 0 0-8 8z" fill="none" stroke="#bfdbfe" stroke-width="4"/><path d="M38 36h16M38 46h20M38 56h12" fill="none" stroke="#eff6ff" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-authoring': icon(
    '#1e1b4b',
    '<path d="M34 28h28l8 8v32H34z" fill="none" stroke="#c4b5fd" stroke-width="4"/><path d="M40 46h16M40 56h12" fill="none" stroke="#ede9fe" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:frontend-mockup-loop': icon(
    '#3b0764',
    '<rect x="20" y="28" width="34" height="44" rx="4" fill="none" stroke="#f5d0fe" stroke-width="4"/><rect x="46" y="36" width="30" height="22" rx="3" fill="#3b0764" stroke="#e879f9" stroke-width="3"/>'
  ),
  'official:pi-changelog': icon(
    '#0f172a',
    '<rect x="26" y="20" width="44" height="56" rx="4" fill="none" stroke="#93c5fd" stroke-width="4"/><path d="M34 36h28M34 46h22M34 56h24M34 66h14" fill="none" stroke="#e0f2fe" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-dep-update': icon(
    '#431407',
    '<rect x="24" y="30" width="22" height="22" rx="3" fill="none" stroke="#fdba74" stroke-width="4"/><rect x="50" y="44" width="22" height="22" rx="3" fill="none" stroke="#ffedd5" stroke-width="4"/><path d="M46 41l8 8" fill="none" stroke="#fff7ed" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-orange-peel': icon(
    '#7c2d12',
    '<circle cx="34" cy="36" r="7" fill="#fdba74"/><circle cx="62" cy="34" r="7" fill="#ffedd5"/><circle cx="48" cy="62" r="7" fill="#fff7ed"/><path d="M40 40l6 16M56 40l-6 16" fill="none" stroke="#fed7aa" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:feluda': icon(
    '#14532d',
    '<circle cx="48" cy="44" r="18" fill="none" stroke="#86efac" stroke-width="4"/><path d="M40 44l6 6 12-12" fill="none" stroke="#ecfdf5" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:commit-message': icon(
    '#1e293b',
    '<path d="M28 34h40v28H28z" fill="none" stroke="#cbd5e1" stroke-width="4"/><path d="M36 46h24M36 54h16" fill="none" stroke="#f8fafc" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pro-codewave': icon(
    '#312e81',
    '<path d="M24 40c8 8 16-8 24 0s16-8 24 0" fill="none" stroke="#c7d2fe" stroke-width="4" stroke-linecap="round"/><path d="M24 56c8 8 16-8 24 0s16-8 24 0" fill="none" stroke="#e0e7ff" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:scythe': icon(
    '#134e4a',
    '<rect x="26" y="28" width="44" height="36" rx="3" fill="none" stroke="#99f6e4" stroke-width="4"/><path d="M34 40h28M34 50h20M34 58h16" fill="none" stroke="#ccfbf1" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-secret-shield': icon(
    '#14532d',
    '<path d="M48 20l22 8v16c0 14-10 22-22 28-12-6-22-14-22-28V28z" fill="none" stroke="#86efac" stroke-width="4" stroke-linejoin="round"/>'
  ),
  'official:pi-github-watch': icon(
    '#0f172a',
    '<circle cx="48" cy="48" r="16" fill="none" stroke="#93c5fd" stroke-width="4"/><circle cx="48" cy="48" r="4" fill="#e0f2fe"/>'
  ),
  'official:pi-dent-markdown': icon(
    '#1e293b',
    '<path d="M28 24h40v48H28z" fill="none" stroke="#cbd5e1" stroke-width="4"/><path d="M36 36h20M36 48h24M36 58h14" fill="none" stroke="#f8fafc" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-structured-output': icon(
    '#1e1b4b',
    '<path d="M30 32l-8 16 8 16" fill="none" stroke="#c4b5fd" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M66 32l8 16-8 16" fill="none" stroke="#e0e7ff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M44 58l6 6 10-14" fill="none" stroke="#f5f3ff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:live-qa': icon(
    '#14532d',
    '<rect x="18" y="26" width="60" height="40" rx="5" fill="none" stroke="#86efac" stroke-width="4"/><path d="M18 36h60" fill="none" stroke="#bbf7d0" stroke-width="3"/><path d="M40 52l6 6 12-14" fill="none" stroke="#ecfdf5" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-ast-grep': icon(
    '#1e293b',
    '<circle cx="48" cy="28" r="6" fill="#cbd5e1"/><circle cx="32" cy="58" r="6" fill="#e2e8f0"/><circle cx="64" cy="58" r="6" fill="#f8fafc"/><path d="M48 34v10M48 44L36 52M48 44l12 8" fill="none" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-seo': icon(
    '#1e3a8a',
    '<circle cx="48" cy="48" r="20" fill="none" stroke="#bfdbfe" stroke-width="4"/><path d="M48 28a20 20 0 0 1 14 34" fill="none" stroke="#eff6ff" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:vulnerability-scanner': icon(
    '#431407',
    '<path d="M48 22l20 8v14c0 12-8 20-20 26-12-6-20-14-20-26V30z" fill="none" stroke="#fdba74" stroke-width="4" stroke-linejoin="round"/><path d="M48 40v12" fill="none" stroke="#ffedd5" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-gitignore': icon(
    '#1e293b',
    '<path d="M30 24h36v48H30z" fill="none" stroke="#cbd5e1" stroke-width="4"/><path d="M38 40h20M38 50h14" fill="none" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:desktop-visual-design': icon(
    '#1e293b',
    '<rect x="22" y="26" width="52" height="36" rx="4" fill="none" stroke="#cbd5e1" stroke-width="4"/><path d="M34 70h28" fill="none" stroke="#94a3b8" stroke-width="4" stroke-linecap="round"/><circle cx="64" cy="38" r="4" fill="#e2e8f0"/>'
  ),
  'official:pi-lsp-adapter': icon(
    '#0f172a',
    '<path d="M34 30h28v36H34z" fill="none" stroke="#93c5fd" stroke-width="4"/><path d="M42 42h12M42 52h8" fill="none" stroke="#e0f2fe" stroke-width="3" stroke-linecap="round"/><circle cx="62" cy="36" r="3" fill="#bfdbfe"/>'
  ),
  'official:pi-autoresearch': icon(
    '#431407',
    '<path d="M58 34a16 16 0 1 0 4 12" fill="none" stroke="#fdba74" stroke-width="4" stroke-linecap="round"/><path d="M58 28v10h-10" fill="none" stroke="#ffedd5" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  )
}

function note(upstream: string, body: string): string {
  return `${body}\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（${upstream}），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (${upstream}), not a copy kept in this repository.`
}

export const OFFICIAL_LISTINGS: readonly OfficialListing[] = [
  {
    id: 'official:fff',
    kind: 'plugin',
    name: 'FFF search',
    description: 'Fast file and content search for the agent, using the FFF engine instead of walking the tree by hand.',
    annotation: '给代理用的快速文件和内容搜索，走 FFF 引擎，不必自己把目录扫一遍。',
    category: 'file-search',
    tags: ['Upstream', 'File search'],
    repo: 'dmtrKovalenko/fff',
    url: 'https://github.com/dmtrKovalenko/fff',
    install: 'npm:@ff-labs/pi-fff',
    npmPackage: '@ff-labs/pi-fff',
    author: 'dmtrKovalenko',
    license: 'MIT',
    note: note('@ff-labs/pi-fff', '代理要在仓库里找文件或一段文字时用。桌面自己的文件面板不受影响。'),
    declares: { extensions: ['fff'], skills: [] }
  },
  {
    id: 'official:pi-review-loop',
    kind: 'plugin',
    name: 'Review loop',
    description: 'Keeps an incremental diff review open, so Pi walks the changes instead of starting the review over.',
    annotation: '把 diff 留在一轮评审循环里看，不用每次从头再审一遍。',
    category: 'code-review',
    tags: ['Upstream', 'Review'],
    repo: 'earendil-works/pi-review-loop',
    url: 'https://github.com/earendil-works/pi-review-loop',
    install: 'git:github.com/earendil-works/pi-review-loop',
    npmPackage: null,
    author: 'earendil-works',
    license: 'MIT',
    note: note('earendil-works/pi-review-loop', '这是代理侧的增量评审，不是右侧评审页的替代。评审页仍然给人看改动。'),
    declares: { extensions: ['review-loop'], skills: [] }
  },
  {
    id: 'official:pi-gitnexus',
    kind: 'plugin',
    name: 'GitNexus',
    description: 'A code knowledge graph for Pi, for questions about how a repository fits together.',
    annotation: '代码知识图谱：问仓库是怎么拼起来的时候，不只有全文搜索这一条路。',
    category: 'dev',
    tags: ['Upstream', 'Code graph'],
    repo: 'tintinweb/pi-gitnexus',
    url: 'https://github.com/tintinweb/pi-gitnexus',
    install: 'git:github.com/tintinweb/pi-gitnexus',
    npmPackage: null,
    author: 'tintinweb',
    license: 'MIT',
    note: note('tintinweb/pi-gitnexus', '适合已经很大、单靠搜索对不上调用关系的仓库。小仓库通常用不到。'),
    declares: { extensions: ['gitnexus'], skills: [] }
  },
  {
    id: 'official:pi-skills',
    kind: 'skill',
    name: 'Pi skills',
    description: "The Pi author's skill collection. It installs into the agent skills directory.",
    annotation: 'Pi 作者自己的技能集，装进代理的 skills 目录，不是一枚扩展。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'badlogic/pi-skills',
    url: 'https://github.com/badlogic/pi-skills',
    install: 'skills:github.com/badlogic/pi-skills',
    npmPackage: null,
    author: 'badlogic',
    license: 'MIT',
    note: note('badlogic/pi-skills', '这是技能目录，不是插件。装好后在设置里按需加载，不必把整包说明都放进每次对话。')
  },
  {
    id: 'official:superpowers',
    kind: 'skill',
    name: 'Superpowers',
    description: 'A development skill pack: brainstorming, planning, test-first work and review, loadable by Pi.',
    annotation: '一套开发技能：头脑风暴、计划、测试先行和评审，Pi 可以直接加载。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'obra/superpowers',
    url: 'https://github.com/obra/superpowers',
    install: 'git:github.com/obra/superpowers',
    npmPackage: null,
    author: 'obra',
    license: 'MIT',
    note: note('obra/superpowers', '和下面的中文包选一个即可，两套一起装会重复占技能位。')
  },
  {
    id: 'official:superpowers-zh',
    kind: 'skill',
    name: 'Superpowers 中文',
    description: 'A Chinese edition of the Superpowers skill pack, with extra skills for Chinese-language work.',
    annotation: 'Superpowers 的中文技能包，另有几份面向中文工作的技能。和英文包二选一。',
    category: 'workflow',
    tags: ['Upstream', '中文'],
    repo: 'jnMetaCode/superpowers-zh',
    url: 'https://github.com/jnMetaCode/superpowers-zh',
    install: 'npm:superpowers-zh',
    npmPackage: 'superpowers-zh',
    author: 'jnMetaCode',
    license: 'MIT',
    note: note('superpowers-zh', '日常用中文协作时优先这一包。已经装了英文 Superpowers 就不必再装。')
  },
  {
    id: 'official:mitsupi',
    kind: 'skill',
    name: 'mitsupi',
    description: "Armin Ronacher's Pi commands, skills and small extensions.",
    annotation: 'Armin Ronacher 给 Pi 写的命令、技能和小扩展。',
    category: 'dev',
    tags: ['Upstream', 'Skill pack'],
    repo: 'mitsuhiko/agent-stuff',
    url: 'https://github.com/mitsuhiko/agent-stuff',
    install: 'npm:mitsupi',
    npmPackage: 'mitsupi',
    author: 'mitsuhiko',
    license: 'Apache-2.0',
    note: note('mitsupi', '体量小，是个人工作流而不是一套方法论。和 Superpowers 不冲突。')
  },
  {
    id: 'official:elemental-skills',
    kind: 'skill',
    name: 'Elemental skills',
    description:
      "Lauren (@poteto)'s three skills: design principles, project goals, and empirical research. One install brings all three.",
    annotation: 'lauren（@poteto）在 X 上说的三份技能：设计原则、项目目标、实证调研。一次安装三份。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'frankchu91/elemental-agent-skills',
    url: 'https://github.com/frankchu91/elemental-agent-skills',
    install: 'skills:github.com/frankchu91/elemental-agent-skills',
    npmPackage: null,
    author: 'poteto',
    license: 'MIT',
    note: note(
      'frankchu91/elemental-agent-skills',
      '来源是 lauren（@poteto）2026-12-28 的帖子：design-principles 定怎么做决定，project-goals 定怎么衡量成功，empirical-research 用证据检验新想法。poteto 没有单独发仓库，这份 MIT 包收齐了这三份技能。'
    ),
    declares: { extensions: [], skills: ['design-principles', 'project-goals', 'empirical-research'] }
  },
  {
    id: 'official:matt-pocock-skills',
    kind: 'skill',
    name: 'Engineering skills',
    description:
      'Small composable engineering skills: TDD, code review, domain modeling, specs and tickets. Not a process that takes the repository over.',
    annotation: '一套可组合的工程技能：测试先行、代码评审、领域建模、规格和工单。技能很小，可以改，不把整套流程接管走。',
    category: 'dev',
    tags: ['Upstream', 'Engineering'],
    repo: 'mattpocock/skills',
    url: 'https://github.com/mattpocock/skills',
    install: 'skills:github.com/mattpocock/skills',
    npmPackage: null,
    author: 'mattpocock',
    license: 'MIT',
    note: note(
      'mattpocock/skills',
      '和 Superpowers 有重叠（测试先行、评审、计划），日常开发两套里留一套就够。克隆还会带上仓库里标成 in-progress 的技能，卡片只列出已经在用的 engineering 和 productivity 技能。'
    ),
    declares: {
      extensions: [],
      skills: [
        'tdd',
        'code-review',
        'diagnosing-bugs',
        'domain-modeling',
        'codebase-design',
        'improve-codebase-architecture',
        'implement',
        'implement-spec',
        'to-spec',
        'to-tickets',
        'triage',
        'pr',
        'prototype',
        'research',
        'grill-me',
        'grill-with-docs',
        'handoff'
      ]
    }
  },
  {
    id: 'official:pi-subagents',
    kind: 'plugin',
    name: 'Pi subagents',
    description:
      'Delegate one task to a child Pi agent, or run a scripted multi-agent workflow, without leaving the coding agent.',
    annotation: '把一件事交给子代理去做，或按脚本跑一组多代理流程。适合拆开的开发任务，不是再开一个聊天窗口。',
    category: 'dev',
    tags: ['Upstream', 'Agents'],
    repo: 'nicobailon/pi-subagents',
    url: 'https://github.com/nicobailon/pi-subagents',
    install: 'npm:pi-subagents',
    npmPackage: 'pi-subagents',
    author: 'nicobailon',
    license: 'MIT',
    note: note(
      'pi-subagents',
      '这是一枚 Pi 扩展，不是技能目录。桌面自己的任务栏仍然显示本机命令和子任务；这个包装的是代理内部的委派。'
    ),
    declares: { extensions: ['pi-subagents'], skills: ['council-mode'] }
  },
  {
    id: 'official:pi-design',
    kind: 'plugin',
    name: 'Pi design',
    description:
      'Design skills for a real interface: design-system audit, DESIGN.md, accessibility, motion, microcopy, prototypes and wireframes.',
    annotation: '做界面用的设计技能：设计系统审计、DESIGN.md、无障碍、动效、文案、原型和线框。一次安装整套。',
    category: 'design',
    tags: ['Upstream', 'Design'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-design',
    npmPackage: '@srobroek/pi-design',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-design',
      '装的是发布到 npm 的设计包，不是整份 pi-plugins 仓库。里面已经包含 Impeccable，不必再单独装一份同名技能。'
    ),
    declares: {
      extensions: ['design'],
      skills: [
        'design-system-audit',
        'design-md',
        'design-guide',
        'accessibility-audit',
        'motion-design',
        'ui-microcopy',
        'ui-review',
        'design-prototype',
        'wireloom',
        'design-no-slop',
        'impeccable',
        'design-token-discipline',
        'design-evidence',
        'design-component-truth',
        'design-upstream-preflight'
      ]
    }
  },
  {
    id: 'official:vercel-agent-skills',
    kind: 'skill',
    name: 'Vercel agent skills',
    description:
      "Vercel's agent skills: React and Next.js performance rules, plus a web interface review for accessibility and UX.",
    annotation: 'Vercel 官方技能：React / Next.js 性能规则，以及一份按无障碍和交互规范审界面的技能。',
    category: 'design',
    tags: ['Upstream', 'Frontend'],
    repo: 'vercel-labs/agent-skills',
    url: 'https://github.com/vercel-labs/agent-skills',
    install: 'skills:github.com/vercel-labs/agent-skills',
    npmPackage: null,
    author: 'vercel-labs',
    license: 'MIT',
    note: note(
      'vercel-labs/agent-skills',
      '和界面相关的是 web-design-guidelines、react-best-practices、composition-patterns、react-view-transitions。deploy-to-vercel、vercel-optimize 只对已经部署在 Vercel 上的项目有用。仓库 README 写的是 MIT。'
    ),
    declares: {
      extensions: [],
      skills: [
        'web-design-guidelines',
        'react-best-practices',
        'composition-patterns',
        'react-view-transitions',
        'react-native-skills',
        'writing-guidelines',
        'deploy-to-vercel',
        'vercel-optimize',
        'vercel-cli-with-tokens'
      ]
    }
  },
  {
    id: 'official:modern-web-guidance',
    kind: 'skill',
    name: 'Modern Web Guidance',
    description:
      "Chrome's lookup for current HTML, CSS and client-side JavaScript. Use it before inventing a modal, a form or a layout the platform already has.",
    annotation: 'Chrome 团队的网页实践检索：写弹层、表单、布局和动效之前，先查平台现在怎么做，而不是沿用过时写法。',
    category: 'design',
    tags: ['Upstream', 'Web platform'],
    repo: 'GoogleChrome/modern-web-guidance-src',
    url: 'https://github.com/GoogleChrome/modern-web-guidance-src',
    install: 'npm:modern-web-guidance',
    npmPackage: 'modern-web-guidance',
    author: 'GoogleChrome',
    license: 'Apache-2.0',
    note: note(
      'modern-web-guidance',
      '管的是浏览器平台，不管后端、构建和测试。和 Vercel 那包互补：那边是 React / Next.js 性能，这边是 HTML、CSS 和客户端 JavaScript 的现行做法。另有一份 Chrome 扩展技能。'
    ),
    declares: { extensions: [], skills: ['modern-web-guidance', 'chrome-extensions'] }
  },
  {
    id: 'official:pi-lang-typescript',
    kind: 'skill',
    name: 'TypeScript',
    description:
      'TypeScript and JavaScript checks: install, lint, tsc, tests, packaging, types and profiling, using the project toolchain.',
    annotation: 'TypeScript / JavaScript 的检查技能：安装、lint、tsc、测试、打包、类型和性能分析。走项目自己的工具链。',
    category: 'dev',
    tags: ['Upstream', 'TypeScript'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-lang-typescript',
    npmPackage: '@srobroek/pi-lang-typescript',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-lang-typescript',
      '装的是 npm 上的 TypeScript 包，不是整份 pi-plugins 仓库。和 Engineering skills 不重复：那边是怎么做工程，这边是怎么跑这门语言的检查。'
    ),
    declares: {
      extensions: [],
      skills: [
        'lang-typescript-quality',
        'lang-typescript-testing',
        'lang-typescript-types',
        'lang-typescript-packaging',
        'lang-typescript-libraries',
        'lang-typescript-profiling'
      ]
    }
  },
  {
    id: 'official:design-compare',
    kind: 'plugin',
    name: 'Design compare',
    description:
      'Compare a Figma frame with the page you built: structure, perception and layout, including an iPad check.',
    annotation: '把 Figma 画稿和做好的页面比一遍：结构、观感和布局，也可以查 iPad。没有 Figma 和浏览器工具时用不上。',
    category: 'design',
    tags: ['Upstream', 'Figma'],
    repo: 'TomokiMatsubuchi/design-compare',
    url: 'https://github.com/TomokiMatsubuchi/design-compare',
    install: 'npm:design-compare',
    npmPackage: 'design-compare',
    author: 'TomokiMatsubuchi',
    license: 'MIT',
    note: note(
      'design-compare',
      '它自己写明要两样东西才能比：Figma Dev Mode MCP，以及 chrome-devtools 或 Playwright 来截页面。没配好之前，装上也不会自动对上稿。'
    ),
    declares: { extensions: ['design-compare'], skills: ['design-compare'] }
  },
  {
    id: 'official:pi-lang-python',
    kind: 'skill',
    name: 'Python',
    description:
      'Python checks with the project toolchain: uv or poetry, ruff, mypy or pyright, pytest, packaging, typing and profiling.',
    annotation: 'Python 的检查技能：uv 或 poetry、ruff、mypy 或 pyright、pytest、打包、类型和性能分析。走项目自己的工具链。',
    category: 'dev',
    tags: ['Upstream', 'Python'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-lang-python',
    npmPackage: '@srobroek/pi-lang-python',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-lang-python',
      '和 TypeScript 那包是一对：装的是 npm 上的 Python 包，不是整份 pi-plugins 仓库。项目里已经有 ruff、pytest 或 pyproject，就用项目自己的，不要为了技能去换工具。'
    ),
    declares: {
      extensions: [],
      skills: [
        'lang-python-quality',
        'lang-python-testing',
        'lang-python-types',
        'lang-python-packaging',
        'lang-python-libraries',
        'lang-python-persistence',
        'lang-python-profiling'
      ]
    }
  },
  {
    id: 'official:pi-architecture',
    kind: 'skill',
    name: 'Architecture',
    description:
      'Where a repository puts apps, services, workers and shared libraries, and which docs record that ownership.',
    annotation: '仓库怎么分：应用、服务、worker 和共享库各放哪，以及哪份文档记下归属。已有约定时跟着仓库走。',
    category: 'dev',
    tags: ['Upstream', 'Architecture'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-architecture',
    npmPackage: '@srobroek/pi-architecture',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-architecture',
      '这是目录和归属，不是又一套评审流程。Engineering skills 里的 codebase-design 管怎么改结构；这份管新代码该落在哪个顶层目录。仓库里已经有自己的布局时，以仓库为准。'
    ),
    declares: { extensions: [], skills: ['architecture-guide', 'architecture-repositories'] }
  },
  {
    id: 'official:pi-code-challenge',
    kind: 'plugin',
    name: 'Code challenge',
    description:
      'A second look at existing code: scope, simplification, performance and structure. It reports evidence and does not edit the files.',
    annotation: '对现有代码做第二次审视：范围、能否简化、性能和结构。只给带证据的发现，不改文件。',
    category: 'code-review',
    tags: ['Upstream', 'Review'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-code-challenge',
    npmPackage: '@srobroek/pi-code-challenge',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-code-challenge',
      '和 Review loop 不同：那边盯着增量 diff，这边是对一块现有代码问「还能不能更小、有没有超出设计」。它写明自己不改源文件。找缺陷的合并前评审仍然走评审技能，不靠这一包。'
    ),
    declares: { extensions: ['code-challenge'], skills: ['code-challenge'] }
  },
  {
    id: 'official:pi-lang-go',
    kind: 'skill',
    name: 'Go',
    description:
      'Go checks with the module toolchain: build, vet, lint, go test -race, module tidy, govulncheck and pprof.',
    annotation: 'Go 的检查技能：构建、vet、lint、带竞态检测的测试、模块整理、漏洞检查和 pprof。走模块自己的工具链。',
    category: 'dev',
    tags: ['Upstream', 'Go'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-lang-go',
    npmPackage: '@srobroek/pi-lang-go',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-lang-go',
      '和 TypeScript、Python 那两包是一套里的 Go 包，装的是 npm 上这一份，不是整份 pi-plugins 仓库。没有 go.mod 的项目用不上。govulncheck 只报告依赖里的已知漏洞，不代替代码评审。'
    ),
    declares: {
      extensions: [],
      skills: [
        'lang-go-quality',
        'lang-go-testing',
        'lang-go-packaging',
        'lang-go-libraries',
        'lang-go-profiling'
      ]
    }
  },
  {
    id: 'official:slow-design',
    kind: 'plugin',
    name: 'Slow design',
    description:
      'Before a new screen or flow, ask who it is for and what already exists. A crit judges the result and changes nothing.',
    annotation: '做新界面或新流程之前，先问给谁用、是不是已经有了。评审只判断成色，不改文件。',
    category: 'design',
    tags: ['Upstream', 'Design'],
    repo: 'mattobee/slow-down-design',
    url: 'https://github.com/mattobee/slow-down-design',
    install: 'npm:@mattobee/slow-design',
    npmPackage: '@mattobee/slow-design',
    author: 'mattobee',
    license: 'MIT',
    note: note(
      '@mattobee/slow-design',
      '和 Pi design 不重复：那边审计设计系统、无障碍和动效，这边管动手之前要不要做、以及做完后的设计批评。设成 wait 时，新界面会先写给用户看，同意之前不创建、不修改。接口、数据模型和纯重构不用它。'
    ),
    declares: {
      extensions: ['slow-design'],
      skills: ['think-before-designing', 'critique-design', 'report-silent-decisions']
    }
  },
  {
    id: 'official:pi-lang-rust',
    kind: 'skill',
    name: 'Rust',
    description:
      'Rust checks with the crate toolchain: fmt, clippy, tests, crates and workspaces, plus sqlx, Tauri and profiling when the project uses them.',
    annotation: 'Rust 的检查技能：fmt、clippy、测试、crate 和工作区。项目用了 sqlx 或 Tauri 时才加载那两份。',
    category: 'dev',
    tags: ['Upstream', 'Rust'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-lang-rust',
    npmPackage: '@srobroek/pi-lang-rust',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-lang-rust',
      '和 TypeScript、Python、Go 是一套里的 Rust 包，装的是 npm 上这一份，不是整份 pi-plugins 仓库。没有 Cargo.toml 的项目用不上。sqlx 和 Tauri 两份只在项目已经用它们时才有意义。'
    ),
    declares: {
      extensions: [],
      skills: [
        'lang-rust-quality',
        'lang-rust-testing',
        'lang-rust-packaging',
        'lang-rust-libraries',
        'lang-rust-persistence',
        'lang-rust-tauri',
        'lang-rust-profiling',
        'lang-rust-ci'
      ]
    }
  },
  {
    id: 'official:pi-playwright',
    kind: 'skill',
    name: 'Playwright',
    description:
      'Drive a local browser to test a page: open it, click, fill a form, and save a screenshot instead of pasting the page into the chat.',
    annotation: '用本机浏览器测页面：打开、点击、填表，截图存成文件，不把整页塞进对话。',
    category: 'design',
    tags: ['Upstream', 'Browser'],
    repo: 'guwidoe/pi-playwright',
    url: 'https://github.com/guwidoe/pi-playwright',
    install: 'npm:pi-playwright',
    npmPackage: 'pi-playwright',
    author: 'guwidoe',
    license: 'MIT',
    note: note(
      'pi-playwright',
      '测的是你正在做的页面。第一次要用技能目录里的 npm run setup 装好 Chromium。和 Design compare 不重复：那边拿 Figma 画稿对实现，这边没有画稿也能打开页面看控制台和截图。'
    ),
    declares: { extensions: [], skills: ['playwright-browser'] }
  },
  {
    id: 'official:pi-context-view',
    kind: 'plugin',
    name: 'Context view',
    description:
      'See what is using the agent context: tools, skills and messages, plus the system prompt and extension text you normally cannot read.',
    annotation: '看代理的上下文被什么占着：工具、技能和消息，以及平时看不到的系统提示和扩展注入的文字。',
    category: 'dev',
    tags: ['Upstream', 'Context'],
    repo: 'dimk90/pi-context-view',
    url: 'https://github.com/dimk90/pi-context-view',
    install: 'npm:pi-context-view',
    npmPackage: 'pi-context-view',
    author: 'dimk90',
    license: 'MIT',
    note: note(
      'pi-context-view',
      '这是给开发时看上下文用的，不改代码，也不压缩上下文。对话变长、不知道是工具定义还是技能说明占了位置时再装。'
    ),
    declares: { extensions: ['pi-context-view'], skills: [] }
  },
  {
    id: 'official:pi-figma-kit',
    kind: 'plugin',
    name: 'Figma kit',
    description:
      'Read a Figma file from the agent: frames, tokens, assets and a first HTML, React or Tailwind scaffold. Needs a Figma token.',
    annotation: '从代理里读 Figma 文件：画板、设计变量、资源和一份 HTML、React 或 Tailwind 初稿。需要 Figma 令牌。',
    category: 'design',
    tags: ['Upstream', 'Figma'],
    repo: 'sorinirimies/pi-figma-kit',
    url: 'https://github.com/sorinirimies/pi-figma-kit',
    install: 'npm:pi-figma-kit',
    npmPackage: 'pi-figma-kit',
    author: 'sorinirimies',
    license: 'MIT OR Apache-2.0',
    note: note(
      'pi-figma-kit',
      '走 Figma 的 REST 接口，要自己的访问令牌。默认只读。和 Design compare 不重复：那边用浏览器把做好的页面对上画稿，这边是读文件、导出变量和生成初稿。没有令牌时不要装。'
    ),
    declares: { extensions: ['figma'], skills: [] }
  },
  {
    id: 'official:test-plan',
    kind: 'skill',
    name: 'Test plan',
    description:
      'Turn a change, bug or requirement into a short test plan: which failure matters, which test would catch it, and what is already covered. It does not write or run the tests.',
    annotation: '把一次改动、缺陷或需求排成一份短的测试计划：哪种失败要紧、哪条测试能抓住、现有测试已经覆盖了什么。它不写测试，也不跑测试。',
    category: 'dev',
    tags: ['Upstream', 'Testing'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-test-plan-generator',
    npmPackage: '@firstpick/pi-skill-test-plan-generator',
    author: 'firstpick',
    license: 'MIT',
    note: note(
      '@firstpick/pi-skill-test-plan-generator',
      '装的是 npm 上这一份技能，不是整份 forge 仓库。和语言包里的测试技能不重复：那边跑项目已经有的测试，这份只排计划。和 Engineering skills 里的 TDD 也不重复：TDD 是先写失败的测试再实现，这份不改代码。行为说不清时，它应该把问题留给你，而不是把猜测写成预期结果。'
    ),
    declares: { extensions: [], skills: ['test-plan-generator'] }
  },
  {
    id: 'official:pi-migration-guard',
    kind: 'plugin',
    name: 'Migration guard',
    description:
      'Check PostgreSQL migration SQL for locks, rewrites and accidental deletes before it is applied. It reports rules. It does not run the migration.',
    annotation: '在 PostgreSQL 迁移执行之前，检查会锁表、重写大表或误删数据的语句。它只出规则结果，不执行迁移。',
    category: 'dev',
    tags: ['Upstream', 'Database'],
    repo: 'poorna/pi-migration-guard',
    url: 'https://github.com/poorna/pi-migration-guard',
    install: 'npm:pi-migration-guard',
    npmPackage: 'pi-migration-guard',
    author: 'poorna',
    license: 'MIT',
    note: note(
      'pi-migration-guard',
      '只看 PostgreSQL 的迁移 SQL。它不连接数据库，也不代替审阅上线窗口。版本还早，发现是规则命中，不是一份完整的数据库审查。MySQL 和 SQLite 的迁移用不上。'
    ),
    declares: { extensions: ['migration-guard'], skills: [] }
  },
  {
    id: 'official:pi-docs',
    kind: 'plugin',
    name: 'Library docs',
    description:
      'Look up current library and framework docs through Context7, instead of guessing an API from memory.',
    annotation: '用 Context7 查库和框架的现行文档，而不是凭记忆猜一个 API。没有密钥也能用。',
    category: 'dev',
    tags: ['Upstream', 'Docs'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-docs',
    npmPackage: '@srobroek/pi-docs',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-docs',
      '装的是 npm 上的文档包，不是整份 pi-plugins 仓库。它查的是公开库的文档，不读你仓库里的私有接口。不设 CONTEXT7_API_KEY 也能用；设了就把密钥放在请求头里。另一个扩展如果已经注册了同名服务，这份就不会再注册。'
    ),
    declares: { extensions: ['context7'], skills: [] }
  },
  {
    id: 'official:pi-authoring',
    kind: 'plugin',
    name: 'Skill authoring',
    description:
      'Write and lint agent skills, plugins and tools. It checks that kind of file. It does not review ordinary application code.',
    annotation: '写技能、插件和工具时用的规范和检查。它看的是这类文件，不审普通业务代码。',
    category: 'dev',
    tags: ['Upstream', 'Skills'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-authoring',
    npmPackage: '@srobroek/pi-authoring',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-authoring',
      '装的是 npm 上的 authoring 包，不是整份 pi-plugins 仓库。日常改应用代码用不上。要写或改 SKILL.md、代理说明、插件和工具时再装。'
    ),
    declares: { extensions: ['authoring'], skills: ['agentic-authoring'] }
  },
  {
    id: 'official:frontend-mockup-loop',
    kind: 'plugin',
    name: 'Mockup loop',
    description:
      'A frontend loop for React, Tailwind or plain HTML: write a design contract, serve a local mockup, then screenshot it at phone, tablet and desktop widths.',
    annotation: '前端设计循环：先写设计约定，在本机起一个草图页面，再按手机、平板和桌面宽度截图。适用于 React、Tailwind 或普通 HTML。',
    category: 'design',
    tags: ['Upstream', 'Mockup'],
    repo: 'BlackBeltTechnology/pi-agent-dashboard',
    url: 'https://github.com/BlackBeltTechnology/pi-agent-dashboard',
    install: 'npm:@blackbelt-technology/frontend-mockup-loop',
    npmPackage: '@blackbelt-technology/frontend-mockup-loop',
    author: 'BlackBeltTechnology',
    license: 'MIT',
    note: note(
      '@blackbelt-technology/frontend-mockup-loop',
      '装的是 npm 上这一份，不是整份 dashboard 仓库。草图服务默认只听本机。和 Playwright 不重复：那边是打开任意页面做操作，这边是先定设计约定再截自己的草图。截图要本机已有 Playwright。'
    ),
    declares: { extensions: ['frontend-mockup-loop'], skills: ['frontend-mockup-loop'] }
  },
  {
    id: 'official:pi-changelog',
    kind: 'plugin',
    name: 'Changelog',
    description:
      'Build a markdown changelog from conventional commits between two git refs. It groups feat and fix, and it marks breaking changes.',
    annotation: '按约定式提交，从两个 git 引用之间生成 Markdown 更新日志。它按 feat、fix 分组，并标出破坏性变更。',
    category: 'dev',
    tags: ['Upstream', 'Release'],
    repo: 'ZachDreamZ/pi-changelog',
    url: 'https://github.com/ZachDreamZ/pi-changelog',
    install: 'npm:pi-changelog',
    npmPackage: 'pi-changelog',
    author: 'ZachDreamZ',
    license: 'MIT',
    note: note(
      'pi-changelog',
      '只认约定式提交（feat、fix 这种前缀）。仓库如果不是这种写法，生成结果会很空。它不决定该不该发版，也不代替阅读 diff。默认从最近的标签到当前提交。'
    ),
    declares: { extensions: ['changelog'], skills: [] }
  },
  {
    id: 'official:pi-dep-update',
    kind: 'plugin',
    name: 'Dependency update',
    description:
      'Classify dependency bumps as patch, minor or major. Patch and minor bumps for npm and PyPI can be applied. Rust and Go are advice only.',
    annotation: '把依赖升级分成补丁、小版本和大版本。npm 和 PyPI 的补丁、小版本可以写进清单。Rust 和 Go 只给建议。',
    category: 'dev',
    tags: ['Upstream', 'Dependencies'],
    repo: 'sjors-agentic/pi-plugins',
    url: 'https://github.com/sjors-agentic/pi-plugins',
    install: 'npm:@srobroek/pi-dep-update',
    npmPackage: '@srobroek/pi-dep-update',
    author: 'srobroek',
    license: 'Apache-2.0',
    note: note(
      '@srobroek/pi-dep-update',
      '扫描是只读的，大版本不会自动升。但写入工具默认直接改清单，不会先问你。要每次确认，在 ~/.pi/agent/settings.json 里设 "dep-update": {"confirm": true}。没有界面时，打开确认后它会拒绝修改。装的是 npm 上这一份，不是整份 pi-plugins 仓库。'
    ),
    declares: { extensions: ['dep-update'], skills: ['dep-update'] }
  },
  {
    id: 'official:pi-orange-peel',
    kind: 'plugin',
    name: 'Orange peel',
    description:
      'A local map of the repository: exports, import cycles and hotspots. Indexing does not call a model and does not edit source.',
    annotation: '给仓库一份本地地图：导出、引用成环和热点文件。索引不调用模型，也不改源码。',
    category: 'dev',
    tags: ['Upstream', 'Code map'],
    repo: 'woyin/orange-peel',
    url: 'https://github.com/woyin/orange-peel',
    install: 'npm:pi-orange-peel',
    npmPackage: 'pi-orange-peel',
    author: 'woyin',
    license: 'MIT',
    note: note(
      'pi-orange-peel',
      '索引进项目里的 .pi/cache，不进源文件。和 GitNexus 有重叠：已经用知识图谱看大仓库的，不必两套都开。这份更轻，适合先要一张文件和依赖图。它不代替测试计划。'
    ),
    declares: { extensions: ['orange-peel'], skills: [] }
  },
  {
    id: 'official:feluda',
    kind: 'plugin',
    name: 'Feluda',
    description:
      'Scan dependency licenses, flag restrictive ones, and check them against the project license. It can also write an SPDX or CycloneDX SBOM.',
    annotation: '扫描依赖的许可证，标出限制较多的，并拿来和项目自己的许可证对照。也可以生成 SPDX 或 CycloneDX 的软件物料清单。',
    category: 'dev',
    tags: ['Upstream', 'Licenses'],
    repo: 'farhaanbukhsh/feluda-pi-extension',
    url: 'https://github.com/farhaanbukhsh/feluda-pi-extension',
    install: 'npm:feluda-pi-extension',
    npmPackage: 'feluda-pi-extension',
    author: 'farhaanbukhsh',
    license: 'MIT',
    note: note(
      'feluda-pi-extension',
      '要先装好 feluda 命令行，这个包装的是它。它不帮你选许可证，也不是法律意见。只在你明确要查依赖许可证、限制性依赖或软件物料清单时用。覆盖 Rust、Node、Go、Python 等，不是一份完整的法务审查。'
    ),
    declares: { extensions: ['feluda'], skills: ['feluda'] }
  },
  {
    id: 'official:commit-message',
    kind: 'plugin',
    name: 'Commit message',
    description:
      'Draft or check a Conventional Commit message from staged changes. It shows the text. It does not create the commit or change git.',
    annotation: '根据已暂存的改动起草或检查一条约定式提交说明。它只给出文字，不创建提交，也不改 git 状态。',
    category: 'dev',
    tags: ['Upstream', 'Git'],
    repo: 'it-bens-ai/commit-message-agent-tools',
    url: 'https://github.com/it-bens-ai/commit-message-agent-tools',
    install: 'npm:@it-bens-ai/commit-message-agent-tools',
    npmPackage: '@it-bens-ai/commit-message-agent-tools',
    author: 'it-bens-ai',
    license: 'MIT',
    note: note(
      '@it-bens-ai/commit-message-agent-tools',
      '只在你要写提交说明时用，不插进平时改代码。收集改动的脚本需要 bash 4 或更新，并且它得在 PATH 上。只有 PowerShell、没有 Git Bash 时跑不起来。和 Changelog 不重复：那边读已经写好的提交，这边起草还没提交的说明。'
    ),
    declares: {
      extensions: ['commit-message-writer'],
      skills: ['writing-commit-messages', 'setting-up-commit-message-writer-extension']
    }
  },
  {
    id: 'official:pro-codewave',
    kind: 'plugin',
    name: 'Codewave',
    description:
      'Read a git diff before you commit and flag risky patterns, missed sibling edits, and how a SQL change reaches the UI. Deepest on Java and Spring.',
    annotation: '提交前读一遍 diff，标出危险写法和漏改的同类文件，以及 SQL 改动会不会传到界面。对 Java 和 Spring 最有用。',
    category: 'code-review',
    tags: ['Upstream', 'Review'],
    repo: 'Cassiiopeia/pro-codewave',
    url: 'https://github.com/Cassiiopeia/pro-codewave',
    install: 'npm:pro-codewave',
    npmPackage: 'pro-codewave',
    author: 'Cassiiopeia',
    license: 'MIT',
    note: note(
      'pro-codewave',
      '不需要密钥。对 Java、Spring、MyBatis 最深，别的语言只能抓到一部分。和 Review loop 不重复：那边把 diff 留在一轮评审里，这边是提交前的风险扫描。它不代替你读 diff。'
    ),
    declares: { extensions: ['pro-codewave'], skills: ['pro-codewave'] }
  },
  {
    id: 'official:scythe',
    kind: 'skill',
    name: 'Scythe',
    description:
      'Turn annotated SQL into typed database access code, and lint or format the queries. It needs the Scythe command-line tool.',
    annotation: '把带注解的 SQL 生成带类型的数据库访问代码，也可以检查和格式化查询。需要另外安装 Scythe 命令行。',
    category: 'dev',
    tags: ['Upstream', 'SQL'],
    repo: 'Goldziher/scythe',
    url: 'https://github.com/Goldziher/scythe',
    install: 'npm:@goldziher/opencode-scythe',
    npmPackage: '@goldziher/opencode-scythe',
    author: 'Goldziher',
    license: 'MIT',
    note: note(
      '@goldziher/opencode-scythe',
      '没有 SQL 的项目用不上。要先装好 scythe 命令行，这个包装的是用法。和 Migration guard 不重复：那边检查 PostgreSQL 迁移会不会锁表或误删，这边是生成访问代码和检查 SQL 写法。生成的是代码，不是一份可以自动上线的迁移。'
    ),
    declares: { extensions: [], skills: ['scythe'] }
  },
  {
    id: 'official:pi-secret-shield',
    kind: 'plugin',
    name: 'Secret shield',
    description:
      'Redact tokens, keys and passwords in tool output before it is sent to the model, and block reads of credential files and environment dumps.',
    annotation: '在工具输出送给模型之前，涂掉令牌、密钥和密码。也会拦住对凭据文件和整份环境变量的读取。',
    category: 'dev',
    tags: ['Upstream', 'Secrets'],
    repo: 'marceloid/pi-secret-shield',
    url: 'https://github.com/marceloid/pi-secret-shield',
    install: 'npm:pi-secret-shield',
    npmPackage: 'pi-secret-shield',
    author: 'marceloid',
    license: 'MIT',
    note: note(
      'pi-secret-shield',
      '它在本机涂掉匹配到的密钥，不把内容送到别的服务做检查。规则盖不住的密钥仍可能漏出去。它会拒绝读取 .env、.ssh、.aws 和整份环境变量，所以你明明要代理看某个配置时，它也会拦住。这不是加密，也不是审计。'
    ),
    declares: { extensions: ['pi-secret-shield'], skills: [] }
  },
  {
    id: 'official:pi-github-watch',
    kind: 'plugin',
    name: 'GitHub watch',
    description:
      'Watch one pull request or issue in this session and wake when checks finish or new feedback arrives. It does not post replies.',
    annotation: '在这次会话里盯一个拉取请求或议题，检查跑完或有新反馈时叫醒代理。它自己不发回复。',
    category: 'dev',
    tags: ['Upstream', 'GitHub'],
    repo: 'IgorWarzocha/howaboua-agent-stuff',
    url: 'https://github.com/IgorWarzocha/howaboua-agent-stuff',
    install: 'npm:@howaboua/pi-github-watch',
    npmPackage: '@howaboua/pi-github-watch',
    author: 'howaboua',
    license: 'MIT',
    note: note(
      '@howaboua/pi-github-watch',
      '要先装好并登录 gh。不会自动盯，得你点名一个链接或编号。通知里只有提交号、链接、数量和检查结论，没有评论正文，正文仍要代理自己用 gh 去读。它不回复、不解决讨论。大约每分钟看一次，不是即时推送。版本还早。和侧栏上的拉取请求卡片不重复：那边给人看，这边叫醒当前这次代理会话。'
    ),
    declares: { extensions: ['github-watch'], skills: [] }
  },
  {
    id: 'official:pi-dent-markdown',
    kind: 'plugin',
    name: 'Markdown sections',
    description:
      'Outline a Markdown file by heading, read one section, and edit a section by name. It also checks relative links in that file.',
    annotation: '按标题列出 Markdown 的大纲，只读一节，并按标题改那一节。也会检查这个文件里的相对链接。',
    category: 'dev',
    tags: ['Upstream', 'Markdown'],
    repo: 'dralban68/pi-dent-markdown',
    url: 'https://github.com/dralban68/pi-dent-markdown',
    install: 'npm:pi-dent-markdown',
    npmPackage: 'pi-dent-markdown',
    author: 'dralban68',
    license: 'MIT',
    note: note(
      'pi-dent-markdown',
      '改某一节要带上一次读到的版本号，文件中途变了就会拒绝，一次要么全成功要么不动。改句子里的几个词仍然用原来的编辑工具。链接检查只看相对路径，不访问外网。单个文件不超过 4 MB。和 Library docs 不重复：那边查公开库的文档，这边处理你仓库里的 Markdown。'
    ),
    declares: { extensions: ['pi-dent-markdown'], skills: [] }
  },
  {
    id: 'official:pi-structured-output',
    kind: 'plugin',
    name: 'Structured output',
    description:
      'Validate a JSON value against a JSON Schema with Ajv. Without a workflow schema set, it only checks what the agent passes in.',
    annotation: '用 Ajv 按 JSON Schema 校验一份 JSON。没有另外设置工作流 schema 时，它只检查代理传进去的内容。',
    category: 'dev',
    tags: ['Upstream', 'JSON'],
    repo: 'zhushanwen321/tai-ji',
    url: 'https://github.com/zhushanwen321/tai-ji',
    install: 'npm:@zhushanwen/pi-structured-output',
    npmPackage: '@zhushanwen/pi-structured-output',
    author: 'zhushanwen',
    license: 'MIT',
    note: note(
      '@zhushanwen/pi-structured-output',
      '装的是 npm 上这一份，不是整份 tai-ji 仓库。不设 PI_WORKFLOW_SCHEMA 时，它是一个普通校验工具，不改文件，也不扫描仓库。设了那个环境变量之后，它会要求模型按那份 schema 交结果，连续失败会中止那次回合。日常不要设。空 schema 会被拒绝，免得什么都算通过。'
    ),
    declares: { extensions: ['structured-output'], skills: [] }
  },
  {
    id: 'official:live-qa',
    kind: 'skill',
    name: 'Live QA',
    description:
      'Walk a flow in a real browser one step at a time, save a numbered screenshot for each step, and end with pass or fail plus console and failed-request notes.',
    annotation: '在真实浏览器里按步骤走一遍流程，每步存一张编号截图，最后给通过或失败，并附上控制台和失败的请求。',
    category: 'design',
    tags: ['Upstream', 'QA'],
    repo: 'Appit-labs/live-qa',
    url: 'https://github.com/Appit-labs/live-qa',
    install: 'npm:@appitlabs/live-qa',
    npmPackage: '@appitlabs/live-qa',
    author: 'Appit-labs',
    license: 'MIT',
    note: note(
      '@appitlabs/live-qa',
      '先跟你对好每一步和预期，再去点。用测试环境，不要拿生产账号。密码不要写进对话。本机要能启动浏览器。版本还早。和 Playwright 不重复：那边是通用的打开、点击和截图，这边是按步骤留下可复查的验收记录。'
    ),
    declares: { extensions: [], skills: ['live-qa'] }
  },
  {
    id: 'official:pi-ast-grep',
    kind: 'plugin',
    name: 'AST search',
    description:
      'Search code by syntax shape, not by text. A rewrite previews the diff and writes only when you turn the dry run off, and only in one named file.',
    annotation: '按语法结构搜代码，不是按文字。改写默认只给预览，关掉试运行才会写，而且只能改你点名的那一个文件。',
    category: 'dev',
    tags: ['Upstream', 'Search'],
    repo: 'nicknisi/pi-extensions',
    url: 'https://github.com/nicknisi/pi-extensions',
    install: 'npm:@nicknisi/pi-ast-grep',
    npmPackage: '@nicknisi/pi-ast-grep',
    author: 'nicknisi',
    license: 'MIT',
    note: note(
      '@nicknisi/pi-ast-grep',
      '要先装好 ast-grep 命令，并且 ast-grep --version 能在 PATH 上跑。装的是 npm 上这一份，不是整份扩展仓库。和 FFF search 不重复：那边找文件和一段文字，这边找一种语法形状，比如某种函数调用。不写 dryRun: false 时不会改文件，也不能对整个目录做改写。'
    ),
    declares: { extensions: ['ast-grep'], skills: [] }
  },
  {
    id: 'official:pi-seo',
    kind: 'plugin',
    name: 'Lighthouse',
    description:
      'Run a Lighthouse report on a URL you name: SEO, performance, accessibility and best-practices scores, plus a short list of what to fix.',
    annotation: '对你给出的网址跑一份 Lighthouse 报告：SEO、性能、无障碍和最佳实践的分数，以及先改什么。',
    category: 'design',
    tags: ['Upstream', 'Audit'],
    repo: 'dmytrobaida/pi-seo',
    url: 'https://github.com/dmytrobaida/pi-seo',
    install: 'npm:pi-seo',
    npmPackage: 'pi-seo',
    author: 'dmytrobaida',
    license: 'MIT',
    note: note(
      'pi-seo',
      '完整报告要本机有 Chrome 或 Chromium。没有浏览器时只剩一个轻量的页面元数据检查。报告不是改动，先看分数再决定要不要改页面。和 Modern Web Guidance 不重复：那边查平台现在怎么做，这边给这个网址打分。'
    ),
    declares: { extensions: ['seo'], skills: [] }
  },
  {
    id: 'official:vulnerability-scanner',
    kind: 'skill',
    name: 'Vulnerability scan',
    description:
      'Check installed dependency versions against known advisories and say which ones matter here. It does not look for new flaws in your own code, and it does not update anything by itself.',
    annotation: '拿已经装上的依赖版本去对已知公告，并判断哪些在这个项目里要紧。它不在你自己的代码里找新漏洞，也不会自己升级。',
    category: 'dev',
    tags: ['Upstream', 'Dependencies'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-vulnerability-scanner',
    npmPackage: '@firstpick/pi-skill-vulnerability-scanner',
    author: 'firstpick',
    license: 'MIT',
    note: note(
      '@firstpick/pi-skill-vulnerability-scanner',
      '装的是 npm 上这一份技能，不是整份 forge 仓库。查依赖时会把包名和版本发给 OSV。私有项目先用 --list 看会送出什么，你没同意就不要查。Windows 上用 py -3。TOML 锁文件要 Python 3.11 或更新。它不改清单。和 Dependency update 不重复：那边按版本号升降级，这边看已知公告。和 Feluda 不重复：那边看许可证，这边看漏洞公告。'
    ),
    declares: { extensions: [], skills: ['vulnerability-scanner'] }
  },
  {
    id: 'official:pi-gitignore',
    kind: 'plugin',
    name: 'Gitignore',
    description:
      'Add gitignore.io templates to the project .gitignore. Lines outside its managed block stay. Unknown template names are rejected.',
    annotation: '按 gitignore.io 的模板补项目的 .gitignore。标记外面的行会留下。不认识的模板名会被拒绝。',
    category: 'dev',
    tags: ['Upstream', 'Git'],
    repo: 'rackrot/pi-tools',
    url: 'https://github.com/rackrot/pi-tools',
    install: 'npm:@rackrot/pi-gitignore',
    npmPackage: '@rackrot/pi-gitignore',
    author: 'rackrot',
    license: 'MIT',
    note: note(
      '@rackrot/pi-gitignore',
      '只写项目里的 .gitignore。模板放在一对标记之间，标记外面你自己写的规则会保留。核对模板名要联网，请求大约 15 秒超时。不传 dryRun 时会直接改文件。想先看结果就先试运行。装的是 npm 上这一份，不是整份工具仓库。'
    ),
    declares: { extensions: ['gitignore'], skills: [] }
  },
  {
    id: 'official:desktop-visual-design',
    kind: 'skill',
    name: 'Desktop visual design',
    description:
      'Style or review a desktop app so it uses that app own theme, spacing and controls. Reviews change nothing. It is not for public websites.',
    annotation: '给桌面应用做样式或评审，用这款应用自己的主题、间距和控件。评审不改文件。不是给公开网站用的。',
    category: 'design',
    tags: ['Upstream', 'Desktop'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-desktop-visual-design',
    npmPackage: '@firstpick/pi-skill-desktop-visual-design',
    author: 'firstpick',
    license: 'MIT',
    note: note(
      '@firstpick/pi-skill-desktop-visual-design',
      '装的是 npm 上这一份技能，不是整份 forge 仓库。Electron、Qt、GTK 和 Tauri 都在范围内。先用项目里已有的颜色和控件，不要另起一套。评审不改文件，也不改系统主题。和 Pi design、Modern Web Guidance 不重复：那两份面向网页。'
    ),
    declares: { extensions: [], skills: ['desktop-visual-design'] }
  },
  {
    id: 'official:pi-lsp-adapter',
    kind: 'plugin',
    name: 'Language server',
    description:
      'Ask a language server what type a symbol is, where it is defined, what references it, and which diagnostics it reports. The tools are read-only.',
    annotation: '问语言服务器：这个符号是什么类型、定义在哪、谁引用了它、报了哪些诊断。这些工具只读，不改文件。',
    category: 'dev',
    tags: ['Upstream', 'Language server'],
    repo: 'nikmmd/pi-lsp-adapter',
    url: 'https://github.com/nikmmd/pi-lsp-adapter',
    install: 'npm:pi-lsp-adapter',
    npmPackage: 'pi-lsp-adapter',
    author: 'nikmmd',
    license: 'MIT',
    note: note(
      'pi-lsp-adapter',
      '项目里要已经有对应的语言服务器，比如 TypeScript 的 tsserver。缺服务器时默认不自己下载，要你明确让它装。结果会分页，避免把几千条引用塞进对话。版本还早。和 AST search 不重复：那边按语法形状搜，这边问类型、定义和诊断。'
    ),
    declares: { extensions: ['lsp'], skills: [] }
  },
  {
    id: 'official:pi-autoresearch',
    kind: 'plugin',
    name: 'Autoresearch',
    description:
      'Run one measured experiment at a time. Keep a change only when the benchmark improves, and revert it when it does not. Assisted mode waits for you between rounds.',
    annotation: '一次只测一个改动。基准变好才留下，变差就撤回。协助模式每一轮都等你同意再继续。',
    category: 'dev',
    tags: ['Upstream', 'Benchmark'],
    repo: 'GroepOnline/autoresearch-skill',
    url: 'https://github.com/GroepOnline/autoresearch-skill',
    install: 'npm:@groeponline/pi-autoresearch',
    npmPackage: '@groeponline/pi-autoresearch',
    author: 'GroepOnline',
    license: 'MIT',
    note: note(
      '@groeponline/pi-autoresearch',
      '不会自己开始，要你说开始才进入有预算的循环。协助模式每一轮等你同意。ralph 是自主模式，一次只动很小的diff，但不会每轮问你，不要随手开。它会改工作区，变差的改动撤回，变好的留下。仓库里会多出 .autoresearch 记录。示例基准是 shell 脚本；Windows 上没有 Git Bash 时，改成项目里已经能跑的测量命令。'
    ),
    declares: { extensions: ['autoresearch'], skills: ['autoresearch'] }
  }
]

/** A data URL the card can paint without a network request. ASCII SVG only. */
export function officialIconUrl(id: string): string | undefined {
  const svg = ICONS[id]
  if (!svg || /[^\u0000-\u007f]/.test(svg)) return undefined
  return `data:image/svg+xml;base64,${btoa(svg)}`
}

export function findOfficialListing(id: string): OfficialListing | undefined {
  const wanted = id.trim().toLowerCase()
  return OFFICIAL_LISTINGS.find((listing) => listing.id.toLowerCase() === wanted)
}

/** Cards for the curated shelf. Icons are inlined; nothing is fetched. */
export function officialMarketplaceEntries(): MarketplaceEntry[] {
  return OFFICIAL_LISTINGS.map((listing) => ({
    id: listing.id,
    kind: listing.kind,
    name: listing.name,
    repo: listing.repo,
    url: listing.url,
    description: listing.description,
    annotation: listing.annotation,
    stars: 0,
    forks: 0,
    language: null,
    topics: listing.tags,
    license: listing.license,
    updatedAt: CURATED_AT,
    install: listing.install,
    npmPackage: listing.npmPackage,
    official: false,
    category: listing.category,
    tags: listing.tags,
    source: 'official',
    author: listing.author,
    icon: officialIconUrl(listing.id),
    packageType: listing.kind === 'skill' ? 'skill' : 'extension',
    declares: listing.declares,
    readme: listing.note
  }))
}
