import type { MarketplaceEntry } from './marketplace'

/**
 * The official shelf's curated upstream packages.
 *
 * The shop no longer reads Pi's community index. Each row here is one package
 * we chose, with a description and an icon written for this app. The install
 * source is the upstream package; the renderer only ever sends the id back,
 * and the main process looks that id up here.
 *
 * Every entry clears `MIN_CURATED_STARS`: the shelf is a short list of
 * established projects, not a dump of every freshly published package. The
 * star and fork readings are a snapshot taken on 2027-01-01, not a live count;
 * `updatedAt` is the repository's last push from the same reading.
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
  /** GitHub stars on 2027-01-01. */
  stars: number
  /** GitHub forks on 2027-01-01. */
  forks: number
  /** The repository's last push (GitHub `pushed_at`) when curated. */
  updatedAt: string
  /** Sheet note. This app wrote it; it is not the upstream README. */
  note: string
  declares?: {
    extensions: string[]
    skills: string[]
  }
}

/** A curated project must have at least this many GitHub stars. */
export const MIN_CURATED_STARS = 100

function icon(background: string, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" role="img"><rect width="96" height="96" rx="22" fill="${background}"/>${body}</svg>`
}

const ICONS: Record<string, string> = {
  'official:matt-pocock-skills': icon(
    '#1c1917',
    '<path d="M30 28h36M30 40h28M30 52h32M30 64h18" fill="none" stroke="#fdba74" stroke-width="4" stroke-linecap="round"/><path d="M24 28h.1M24 40h.1M24 52h.1M24 64h.1" fill="none" stroke="#fff7ed" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:superpowers': icon(
    '#2e1065',
    '<path d="M54 18L30 52h16l-6 26 30-40H52l2-20z" fill="#f5f3ff"/>'
  ),
  'official:ponytail': icon(
    '#1f2937',
    '<path d="M56 22c-13 8-22 21-22 34 0 12 8 20 18 20 6 0 12-3 16-8" fill="none" stroke="#fde68a" stroke-width="7" stroke-linecap="round"/><circle cx="58" cy="24" r="8" fill="#f8fafc"/><path d="M30 74l10-6" fill="none" stroke="#94a3b8" stroke-width="5" stroke-linecap="round"/>'
  ),
  'official:anthropic-skills': icon(
    '#3b1d14',
    '<circle cx="48" cy="48" r="9" fill="#f5d0c5"/><path d="M48 20v14M48 62v14M20 48h14M62 48h14M28 28l10 10M58 58l10 10M68 28L58 38M38 58L28 68" fill="none" stroke="#f5d0c5" stroke-width="5" stroke-linecap="round"/>'
  ),
  'official:mem0': icon(
    '#312e81',
    '<rect x="28" y="24" width="40" height="12" rx="4" fill="none" stroke="#c7d2fe" stroke-width="4"/><rect x="34" y="42" width="40" height="12" rx="4" fill="none" stroke="#a5b4fc" stroke-width="4"/><rect x="24" y="60" width="40" height="12" rx="4" fill="none" stroke="#e0e7ff" stroke-width="4"/><circle cx="38" cy="30" r="2.5" fill="#f8fafc"/><circle cx="44" cy="48" r="2.5" fill="#f8fafc"/><circle cx="34" cy="66" r="2.5" fill="#f8fafc"/>'
  ),
  'official:vercel-agent-skills': icon(
    '#0a0a0a',
    '<rect x="22" y="26" width="52" height="36" rx="4" fill="none" stroke="#e5e5e5" stroke-width="4"/><path d="M22 36h52" fill="none" stroke="#a3a3a3" stroke-width="3"/><circle cx="30" cy="31" r="1.6" fill="#fafafa"/><path d="M34 50h24M34 58h14" fill="none" stroke="#fafafa" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:egm': icon(
    '#0c4a6e',
    '<circle cx="38" cy="42" r="17" fill="none" stroke="#bae6fd" stroke-width="5"/><path d="M48 56c0 11 2 17 8 19 5 2 10-1 10-6" fill="none" stroke="#bae6fd" stroke-width="5" stroke-linecap="round"/><circle cx="34" cy="38" r="3" fill="#e0f2fe"/><path d="M62 34l13-8-4 13z" fill="#fbbf24"/>'
  ),
  'official:modern-web-guidance': icon(
    '#172554',
    '<rect x="20" y="24" width="56" height="40" rx="6" fill="none" stroke="#bfdbfe" stroke-width="4"/><path d="M20 34h56" fill="none" stroke="#93c5fd" stroke-width="3"/><path d="M32 50h20M32 58h12" fill="none" stroke="#eff6ff" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:fff': icon(
    '#0f172a',
    '<circle cx="42" cy="42" r="14" fill="none" stroke="#e2e8f0" stroke-width="6"/><path d="M52 52l14 14" fill="none" stroke="#38bdf8" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:superpowers-zh': icon(
    '#4c0519',
    '<path d="M52 20L30 50h14l-4 24 26-36H50l2-18z" fill="#ffe4e6"/><rect x="62" y="62" width="14" height="14" rx="3" fill="#fb7185"/>'
  ),
  'official:pi-subagents': icon(
    '#082f49',
    '<circle cx="34" cy="36" r="8" fill="#e0f2fe"/><circle cx="62" cy="36" r="8" fill="#7dd3fc"/><circle cx="48" cy="62" r="8" fill="#f8fafc"/><path d="M40 42l6 14M56 42l-6 14" fill="none" stroke="#bae6fd" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:mitsupi': icon(
    '#1e1b4b',
    '<path d="M28 34l16 14-16 14" fill="none" stroke="#e0e7ff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M50 64h20" fill="none" stroke="#a5b4fc" stroke-width="6" stroke-linecap="round"/>'
  ),
  'official:pi-skills': icon(
    '#451a03',
    '<rect x="26" y="24" width="40" height="28" rx="4" fill="none" stroke="#fde68a" stroke-width="4"/><rect x="34" y="34" width="40" height="28" rx="4" fill="#451a03" stroke="#fbbf24" stroke-width="4"/><path d="M42 46h24M42 54h16" fill="none" stroke="#fef3c7" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-computer-use': icon(
    '#0b2545',
    '<rect x="17" y="24" width="56" height="36" rx="5" fill="none" stroke="#bfdbfe" stroke-width="4"/><path d="M36 70h20M46 60v10" fill="none" stroke="#93c5fd" stroke-width="4" stroke-linecap="round"/><path d="M50 38l10 22 3-8 8-3z" fill="#fde68a"/>'
  ),
  'official:pi-web-access': icon(
    '#0f172a',
    '<circle cx="48" cy="48" r="21" fill="none" stroke="#93c5fd" stroke-width="4"/><path d="M27 48h42M48 27c10 10 10 32 0 42M48 27c-10 10-10 32 0 42" fill="none" stroke="#bfdbfe" stroke-width="3"/><circle cx="65" cy="65" r="7" fill="#0f172a" stroke="#38bdf8" stroke-width="3"/>'
  ),
  'official:pi-mcp-adapter': icon(
    '#1e293b',
    '<path d="M38 24v12M58 24v12" fill="none" stroke="#e2e8f0" stroke-width="5" stroke-linecap="round"/><rect x="30" y="36" width="36" height="18" rx="6" fill="none" stroke="#fde68a" stroke-width="4"/><path d="M48 54v10M48 64l-13 9M48 64l13 9" fill="none" stroke="#fbbf24" stroke-width="4" stroke-linecap="round"/><circle cx="33" cy="76" r="5" fill="#fbbf24"/><circle cx="63" cy="76" r="5" fill="#fde68a"/>'
  ),
  'official:rpiv-pi': icon(
    '#1c1917',
    '<path d="M24 30h14v14H24zM41 30h14v14H41zM58 30h14v14H58z" fill="none" stroke="#fdba74" stroke-width="4"/><path d="M30 60l6 6 12-12" fill="none" stroke="#fef3c7" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 74h32" fill="none" stroke="#fdba74" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-claude-bridge': icon(
    '#3b1d14',
    '<path d="M26 36c10-12 26-12 36 0M70 60c-10 12-26 12-36 0" fill="none" stroke="#fbbf24" stroke-width="5" stroke-linecap="round"/><circle cx="24" cy="38" r="7" fill="#fde68a"/><circle cx="72" cy="58" r="7" fill="#fde68a"/><path d="M40 48h16" fill="none" stroke="#fff7ed" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-vcc': icon(
    '#1e1b4b',
    '<path d="M22 26l12 12M74 26L62 38M22 70l12-12M74 70L62 58" fill="none" stroke="#e0e7ff" stroke-width="5" stroke-linecap="round"/><rect x="36" y="38" width="24" height="20" rx="4" fill="#a5b4fc"/>'
  ),
  'official:pi-llm-wiki': icon(
    '#14532d',
    '<path d="M22 32c8-4 16-4 26 2v34c-10-6-18-6-26-2zM74 32c-8-4-16-4-26 2v34c10-6 18-6 26-2z" fill="none" stroke="#bbf7d0" stroke-width="4" stroke-linejoin="round"/><circle cx="48" cy="42" r="4" fill="#fef9c3"/><path d="M48 46v10" fill="none" stroke="#fef9c3" stroke-width="3" stroke-linecap="round"/>'
  ),
  'official:pi-dynamic-workflows': icon(
    '#0c4a6e',
    '<circle cx="48" cy="26" r="7" fill="#e0f2fe"/><circle cx="26" cy="66" r="7" fill="#7dd3fc"/><circle cx="70" cy="66" r="7" fill="#fbbf24"/><path d="M48 33v12M48 45L28 60M48 45l20 15" fill="none" stroke="#bae6fd" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-lens': icon(
    '#052e16',
    '<circle cx="43" cy="43" r="17" fill="none" stroke="#86efac" stroke-width="5"/><path d="M56 56l14 14" fill="none" stroke="#86efac" stroke-width="6" stroke-linecap="round"/><path d="M36 40l-5 4 5 4M50 40l5 4-5 4" fill="none" stroke="#dcfce7" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:opencode-power-pack': icon(
    '#172554',
    '<rect x="22" y="22" width="52" height="52" rx="10" fill="none" stroke="#93c5fd" stroke-width="4"/><path d="M52 32L36 52h10l-4 14 18-22H50z" fill="#fde68a"/>'
  ),
  'official:pi-hermes-memory': icon(
    '#1e293b',
    '<rect x="28" y="28" width="40" height="40" rx="6" fill="none" stroke="#fde68a" stroke-width="4"/><rect x="38" y="38" width="20" height="20" rx="3" fill="#fbbf24"/><path d="M38 20v8M48 20v8M58 20v8M38 68v8M48 68v8M58 68v8M20 38h8M20 48h8M20 58h8M68 38h8M68 48h8M68 58h8" fill="none" stroke="#fcd34d" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-github-watch': icon(
    '#0f172a',
    '<circle cx="48" cy="48" r="16" fill="none" stroke="#93c5fd" stroke-width="4"/><circle cx="48" cy="48" r="4" fill="#e0f2fe"/>'
  ),
  'official:frontend-mockup-loop': icon(
    '#3b0764',
    '<rect x="20" y="28" width="34" height="44" rx="4" fill="none" stroke="#f5d0fe" stroke-width="4"/><rect x="46" y="36" width="30" height="22" rx="3" fill="#3b0764" stroke="#e879f9" stroke-width="3"/>'
  ),
  'official:elemental-skills': icon(
    '#1e293b',
    '<circle cx="32" cy="34" r="8" fill="none" stroke="#fde68a" stroke-width="4"/><circle cx="32" cy="34" r="2.5" fill="#fde68a"/><path d="M58 26v16M50 34h16" fill="none" stroke="#86efac" stroke-width="4" stroke-linecap="round"/><path d="M40 62l6 6 12-14" fill="none" stroke="#93c5fd" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:bigpowers': icon(
    '#431407',
    '<rect x="20" y="58" width="14" height="16" rx="2" fill="#fb923c"/><rect x="41" y="44" width="14" height="30" rx="2" fill="#fdba74"/><rect x="62" y="28" width="14" height="46" rx="2" fill="#fef3c7"/>'
  ),
  'official:pi-btw': icon(
    '#3b0764',
    '<path d="M20 28h32a8 8 0 0 1 8 8v10a8 8 0 0 1-8 8H38l-10 8v-8h-8a8 8 0 0 1-8-8V36a8 8 0 0 1 8-8z" fill="none" stroke="#e9d5ff" stroke-width="4" stroke-linejoin="round"/><path d="M46 50h22a8 8 0 0 1 8 8v6a8 8 0 0 1-8 8h-4v6l-8-6H46a8 8 0 0 1-8-8v-6a8 8 0 0 1 8-8z" fill="#3b0764" stroke="#fbbf24" stroke-width="4" stroke-linejoin="round"/>'
  ),
  'official:pi-gitnexus': icon(
    '#042f2e',
    '<circle cx="30" cy="34" r="7" fill="#5eead4"/><circle cx="66" cy="30" r="7" fill="#99f6e4"/><circle cx="48" cy="66" r="7" fill="#f8fafc"/><path d="M36 38l24-4M35 40l9 20M60 36L52 60" fill="none" stroke="#ccfbf1" stroke-width="4" stroke-linecap="round"/>'
  ),
  'official:pi-review-loop': icon(
    '#1e1b4b',
    '<path d="M48 28a20 20 0 1 1-14 6" fill="none" stroke="#c4b5fd" stroke-width="6" stroke-linecap="round"/><path d="M34 34V22h12" fill="none" stroke="#c4b5fd" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M40 50l6 6 12-14" fill="none" stroke="#f8fafc" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:pi-context-view': icon(
    '#1e1b4b',
    '<rect x="22" y="28" width="14" height="40" rx="2" fill="#c4b5fd"/><rect x="41" y="40" width="14" height="28" rx="2" fill="#a5b4fc"/><rect x="60" y="22" width="14" height="46" rx="2" fill="#e0e7ff"/>'
  ),
  'official:desktop-visual-design': icon(
    '#1e293b',
    '<rect x="22" y="26" width="52" height="36" rx="4" fill="none" stroke="#cbd5e1" stroke-width="4"/><path d="M34 70h28" fill="none" stroke="#94a3b8" stroke-width="4" stroke-linecap="round"/><circle cx="64" cy="38" r="4" fill="#e2e8f0"/>'
  ),
  'official:test-plan': icon(
    '#052e16',
    '<rect x="28" y="20" width="40" height="52" rx="4" fill="none" stroke="#86efac" stroke-width="4"/><path d="M36 36h16M36 48h20M36 60h12" fill="none" stroke="#ecfdf5" stroke-width="3" stroke-linecap="round"/><path d="M58 34l4 4 8-10" fill="none" stroke="#bbf7d0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  'official:vulnerability-scanner': icon(
    '#431407',
    '<path d="M48 22l20 8v14c0 12-8 20-20 26-12-6-20-14-20-26V30z" fill="none" stroke="#fdba74" stroke-width="4" stroke-linejoin="round"/><path d="M48 40v12" fill="none" stroke="#ffedd5" stroke-width="4" stroke-linecap="round"/>'
  )
}

export const OFFICIAL_LISTINGS: readonly OfficialListing[] = [
  {
    id: 'official:matt-pocock-skills',
    kind: 'skill',
    name: 'Engineering skills',
    description: 'Small composable engineering skills: TDD, code review, domain modeling, specs and tickets. Not a process that takes the repository over.',
    annotation: '一套可组合的工程技能：测试先行、代码评审、领域建模、规格和工单。技能很小，可以改，不把整套流程接管走。',
    category: 'dev',
    tags: ['Upstream', 'Engineering'],
    repo: 'mattpocock/skills',
    url: 'https://github.com/mattpocock/skills',
    install: 'skills:github.com/mattpocock/skills',
    npmPackage: null,
    author: 'mattpocock',
    license: 'MIT',
    stars: 363834,
    forks: 30764,
    updatedAt: '2026-12-28T16:13:44Z',
    note: '和 Superpowers 有重叠（测试先行、评审、计划），日常开发两套里留一套就够。克隆还会带上仓库里标成 in-progress 的技能，卡片只列出已经在用的 engineering 和 productivity 技能。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（mattpocock/skills），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (mattpocock/skills), not a copy kept in this repository.',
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
    stars: 346649,
    forks: 30711,
    updatedAt: '2027-01-01T00:50:39Z',
    note: '和 Superpowers 中文版选一个即可，两套一起装会重复占技能位。它包含 brainstorm、plan、TDD、debug 和 review 等流程技能；技能较多，建议在设置 → 扩展 → 技能里保持按需加载。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（obra/superpowers），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (obra/superpowers), not a copy kept in this repository.',
    declares: {
      extensions: ['superpowers'],
      skills: [
        'brainstorming',
        'diagnosing-superpowers',
        'dispatching-parallel-agents',
        'executing-plans',
        'finishing-a-development-branch',
        'receiving-code-review',
        'requesting-code-review',
        'subagent-driven-development',
        'systematic-debugging',
        'test-driven-development',
        'using-git-worktrees',
        'using-superpowers',
        'verification-before-completion',
        'writing-plans',
        'writing-skills'
      ]
    }
  },
  {
    id: 'official:ponytail',
    kind: 'skill',
    name: 'Ponytail',
    description: 'Lazy-senior-dev discipline for coding agents: read what already exists first, write only what the task needs, and still keep tests, validation and safety. Includes review, audit and debt skills.',
    annotation: '让代理先看仓库里已有的东西，只写任务真正需要的代码；少写但不省测试、校验和安全。附带评审、审计与技术债技能。',
    category: 'dev',
    tags: ['Upstream', 'Skill pack', 'Review'],
    repo: 'DietrichGebert/ponytail',
    url: 'https://github.com/DietrichGebert/ponytail',
    install: 'npm:@dietrichgebert/ponytail',
    npmPackage: '@dietrichgebert/ponytail',
    author: 'DietrichGebert',
    license: 'MIT',
    stars: 223360,
    forks: 13349,
    updatedAt: '2026-12-14T17:44:57Z',
    note: '主技能是 ponytail，另有 ponytail-review、ponytail-audit、ponytail-debt、ponytail-gain、ponytail-task-to-pr 和 ponytail-help。它和 Superpowers、mattpocock 这类“先写规格再实现”的流程取向不同：更偏向复用现有代码、少写；可以只装它，也可以在使用其他流程时单独调用评审和审计。README 里的数字来自作者自己的 Claude Code 对比测试，不是独立复现。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@dietrichgebert/ponytail），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@dietrichgebert/ponytail), not a copy kept in this repository.',
    declares: {
      extensions: ['ponytail'],
      skills: [
        'ponytail',
        'ponytail-review',
        'ponytail-audit',
        'ponytail-debt',
        'ponytail-gain',
        'ponytail-task-to-pr',
        'ponytail-help'
      ]
    }
  },
  {
    id: 'official:anthropic-skills',
    kind: 'skill',
    name: 'Anthropic skills',
    description: 'Anthropic\'s official Agent Skills collection: 19 skills covering frontend design, brand and canvas work, Office documents (docx, pdf, pptx, xlsx), MCP building, skill authoring and web app testing.',
    annotation: 'Anthropic 官方 Agent Skills 合集：19 份正式技能，覆盖前端与品牌设计、画布创作、Office 文档、MCP 与 Skill 编写、网页应用测试；另有 1 份 template 模板。',
    category: 'workflow',
    tags: ['Upstream', 'Official', 'Skill pack'],
    repo: 'anthropics/skills',
    url: 'https://github.com/anthropics/skills',
    install: 'skills:github.com/anthropics/skills',
    npmPackage: null,
    author: 'anthropics',
    license: 'Apache-2.0',
    stars: 214108,
    forks: 24989,
    updatedAt: '2026-12-22T19:50:01Z',
    note: '克隆进技能目录后，Pi 会递归找到 skills/ 下的 19 份正式技能，并顺带发现 template/SKILL.md 这份模板（所以在 Pi 里是 20 个条目）；模板只作编写起点，卡片列的是 19 份正式技能。官方说明写明这些技能是示范与参考：文档技能（docx、pdf、pptx、xlsx）和本应用自带的 Office 包部分重叠，选一套即可；其余包括 frontend-design、canvas-design、brand-guidelines、mcp-builder、skill-creator、webapp-testing 等。每份技能自带 LICENSE.txt，多数为 Apache-2.0；仓库根目录没有统一许可证文件。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（anthropics/skills），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (anthropics/skills), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: [
        'academy-guide',
        'algorithmic-art',
        'brand-guidelines',
        'canvas-design',
        'claude-api',
        'discernment-nudge',
        'doc-coauthoring',
        'docx',
        'frontend-design',
        'internal-comms',
        'mcp-builder',
        'pdf',
        'pptx',
        'skill-creator',
        'slack-gif-creator',
        'theme-factory',
        'web-artifacts-builder',
        'webapp-testing',
        'xlsx'
      ]
    }
  },
  {
    id: 'official:mem0',
    kind: 'plugin',
    name: 'Mem0 memory',
    description: 'Persistent semantic memory for Pi across sessions and projects, with scoped recall, an agent tool and slash commands to remember, search, forget and inspect memories.',
    annotation: '给 Pi 的长期语义记忆：跨会话和项目保存、按范围检索，代理可以自己记住和搜索，也能用命令管理。',
    category: 'dev',
    tags: ['Upstream', 'Memory', 'Cloud'],
    repo: 'mem0ai/mem0',
    url: 'https://github.com/mem0ai/mem0',
    install: 'npm:@mem0/pi-agent-plugin',
    npmPackage: '@mem0/pi-agent-plugin',
    author: 'mem0ai',
    license: 'Apache-2.0',
    stars: 71243,
    forks: 8548,
    updatedAt: '2026-12-30T11:55:40Z',
    note: '需要 Mem0 的 API Key（在 app.mem0.ai 申请），可用 MEM0_API_KEY 环境变量或 mem0-config.json 配置。它会把对话内容写入 Mem0 服务，介意数据出本机的话改用本地的记忆类插件（比如 Hermes memory）。扩展提供 mem0_memory 工具和 /remember、/search、/forget 等命令。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@mem0/pi-agent-plugin），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@mem0/pi-agent-plugin), not a copy kept in this repository.',
    declares: {
      extensions: ['mem0'],
      skills: ['context-loader', 'forget', 'remember', 'search', 'status', 'tour']
    }
  },
  {
    id: 'official:vercel-agent-skills',
    kind: 'skill',
    name: 'Vercel agent skills',
    description: 'Vercel\'s agent skills: React and Next.js performance rules, plus a web interface review for accessibility and UX.',
    annotation: 'Vercel 官方技能：React / Next.js 性能规则，以及一份按无障碍和交互规范审界面的技能。',
    category: 'design',
    tags: ['Upstream', 'Frontend'],
    repo: 'vercel-labs/agent-skills',
    url: 'https://github.com/vercel-labs/agent-skills',
    install: 'skills:github.com/vercel-labs/agent-skills',
    npmPackage: null,
    author: 'vercel-labs',
    license: 'MIT',
    stars: 36605,
    forks: 3232,
    updatedAt: '2026-12-28T20:39:10Z',
    note: '和界面相关的是 web-design-guidelines、vercel-react-best-practices、vercel-composition-patterns、vercel-react-view-transitions。deploy-to-vercel、vercel-optimize 只对已经部署在 Vercel 上的项目有用。仓库 README 写的是 MIT。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（vercel-labs/agent-skills），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (vercel-labs/agent-skills), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: [
        'vercel-composition-patterns',
        'deploy-to-vercel',
        'vercel-react-best-practices',
        'vercel-react-native-skills',
        'vercel-react-view-transitions',
        'vercel-cli-with-tokens',
        'vercel-optimize',
        'web-design-guidelines',
        'writing-guidelines'
      ]
    }
  },
  {
    id: 'official:egm',
    kind: 'plugin',
    name: 'Elephant-Goldfish',
    description: 'Design with context, review with fresh eyes: draft a spec with the project in view, then let zero-context reviewers look for gaps before any implementation.',
    annotation: '带上下文起草规格，再让不继承对话的审阅者挑漏洞；在你批准之前不改代码。',
    category: 'code-review',
    tags: ['Upstream', 'Spec', 'Review'],
    repo: 'google/elephant-goldfish-model',
    url: 'https://github.com/google/elephant-goldfish-model',
    install: 'npm:@rizkiaprita/egm',
    npmPackage: '@rizkiaprita/egm',
    author: 'google',
    license: 'Apache-2.0',
    stars: 28808,
    forks: 2169,
    updatedAt: '2026-12-30T17:39:02Z',
    note: 'Google 开源的 EGM。扩展注册 /egm 命令，技能包括 egm-draft、egm-review、egm-review-loop、egm-resolve、egm-bootstrap、egm-brainstorm 和 egm-drift-report。它面向“实现前先评审规格”，不是逐行代码评审；小修小补不需要走这套流程。审阅会消耗额外模型调用。npm 包名是 @rizkiaprita/egm，上游仓库是 google/elephant-goldfish-model。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@rizkiaprita/egm），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@rizkiaprita/egm), not a copy kept in this repository.',
    declares: {
      extensions: ['egm'],
      skills: [
        'egm-bootstrap',
        'egm-brainstorm',
        'egm-draft',
        'egm-drift-report',
        'egm-resolve',
        'egm-review',
        'egm-review-loop'
      ]
    }
  },
  {
    id: 'official:modern-web-guidance',
    kind: 'skill',
    name: 'Modern Web Guidance',
    description: 'Chrome\'s lookup for current HTML, CSS and client-side JavaScript. Use it before inventing a modal, a form or a layout the platform already has.',
    annotation: 'Chrome 团队的网页实践检索：写弹层、表单、布局和动效之前，先查平台现在怎么做，而不是沿用过时写法。',
    category: 'design',
    tags: ['Upstream', 'Web platform'],
    repo: 'GoogleChrome/modern-web-guidance-src',
    url: 'https://github.com/GoogleChrome/modern-web-guidance-src',
    install: 'npm:modern-web-guidance',
    npmPackage: 'modern-web-guidance',
    author: 'GoogleChrome',
    license: 'Apache-2.0',
    stars: 13167,
    forks: 723,
    updatedAt: '2026-12-31T11:56:38Z',
    note: '管的是浏览器平台，不管后端、构建和测试。和 Vercel 那包互补：那边是 React / Next.js 性能，这边是 HTML、CSS 和客户端 JavaScript 的现行做法。另有一份 Chrome 扩展技能。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（modern-web-guidance），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (modern-web-guidance), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: ['modern-web-guidance', 'chrome-extensions']
    }
  },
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
    stars: 11397,
    forks: 495,
    updatedAt: '2026-12-31T20:52:33Z',
    note: '代理要在仓库里找文件或一段文字时用。桌面自己的文件面板不受影响。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@ff-labs/pi-fff），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@ff-labs/pi-fff), not a copy kept in this repository.',
    declares: {
      extensions: ['fff'],
      skills: []
    }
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
    stars: 8799,
    forks: 814,
    updatedAt: '2026-12-30T08:57:34Z',
    note: '日常用中文协作时优先这一包。已经装了英文 Superpowers 就不必再装。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（superpowers-zh），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (superpowers-zh), not a copy kept in this repository.',
    declares: {
      extensions: ['superpowers'],
      skills: [
        'brainstorming',
        'chinese-code-review',
        'chinese-commit-conventions',
        'chinese-documentation',
        'chinese-git-workflow',
        'diagnosing-superpowers',
        'dispatching-parallel-agents',
        'executing-plans',
        'finishing-a-development-branch',
        'mcp-builder',
        'receiving-code-review',
        'requesting-code-review',
        'subagent-driven-development',
        'systematic-debugging',
        'test-driven-development',
        'using-git-worktrees',
        'using-superpowers',
        'verification-before-completion',
        'workflow-runner',
        'writing-plans',
        'writing-skills'
      ]
    }
  },
  {
    id: 'official:pi-subagents',
    kind: 'plugin',
    name: 'Pi subagents',
    description: 'Delegate one task to a child Pi agent, or run a scripted multi-agent workflow, without leaving the coding agent.',
    annotation: '把一件事交给子代理去做，或按脚本跑一组多代理流程。适合拆开的开发任务，不是再开一个聊天窗口。',
    category: 'dev',
    tags: ['Upstream', 'Agents'],
    repo: 'nicobailon/pi-subagents',
    url: 'https://github.com/nicobailon/pi-subagents',
    install: 'npm:pi-subagents',
    npmPackage: 'pi-subagents',
    author: 'nicobailon',
    license: 'MIT',
    stars: 4420,
    forks: 917,
    updatedAt: '2027-01-01T05:23:37Z',
    note: '这是一枚 Pi 扩展，不是技能目录。桌面自己的任务栏仍然显示本机命令和子任务；这个包装的是代理内部的委派。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-subagents），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-subagents), not a copy kept in this repository.',
    declares: {
      extensions: ['pi-subagents'],
      skills: ['council-mode']
    }
  },
  {
    id: 'official:mitsupi',
    kind: 'skill',
    name: 'mitsupi',
    description: 'Armin Ronacher\'s Pi commands, skills and small extensions.',
    annotation: 'Armin Ronacher 给 Pi 写的命令、技能和小扩展。',
    category: 'dev',
    tags: ['Upstream', 'Skill pack'],
    repo: 'mitsuhiko/agent-stuff',
    url: 'https://github.com/mitsuhiko/agent-stuff',
    install: 'npm:mitsupi',
    npmPackage: 'mitsupi',
    author: 'mitsuhiko',
    license: 'Apache-2.0',
    stars: 3279,
    forks: 238,
    updatedAt: '2026-09-27T21:10:45Z',
    note: '体量小，是个人工作流而不是一套方法论。和 Superpowers 不冲突。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（mitsupi），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (mitsupi), not a copy kept in this repository.',
    declares: {
      extensions: ['mitsupi'],
      skills: [
        'anachb',
        'apple-mail',
        'commit',
        'frontend-design',
        'ghidra',
        'github',
        'google-workspace',
        'librarian',
        'mermaid',
        'native-web-search',
        'oebb-scotty',
        'openscad',
        'pi-share',
        'sentry',
        'summarize',
        'tmux',
        'update-changelog',
        'uv',
        'web-browser'
      ]
    }
  },
  {
    id: 'official:pi-skills',
    kind: 'skill',
    name: 'Pi skills',
    description: 'The Pi author\'s skill collection. It installs into the agent skills directory.',
    annotation: 'Pi 作者自己的技能集，装进代理的 skills 目录，不是一枚扩展。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'badlogic/pi-skills',
    url: 'https://github.com/badlogic/pi-skills',
    install: 'skills:github.com/badlogic/pi-skills',
    npmPackage: null,
    author: 'badlogic',
    license: 'MIT',
    stars: 2723,
    forks: 216,
    updatedAt: '2026-06-06T20:27:56Z',
    note: '这是技能目录，不是插件。装好后在设置里按需加载，不必把整包说明都放进每次对话。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（badlogic/pi-skills），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (badlogic/pi-skills), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: [
        'brave-search',
        'browser-tools',
        'gccli',
        'gdcli',
        'gmcli',
        'transcribe',
        'vscode',
        'youtube-transcript'
      ]
    }
  },
  {
    id: 'official:pi-computer-use',
    kind: 'plugin',
    name: 'Computer use',
    description: 'Let Pi look at app windows and click, type, scroll or wait for UI changes on macOS, Windows and Linux. Each platform needs its helper and permissions on first run.',
    annotation: '让 Pi 看桌面应用的窗口并点击、输入、滚动或等待界面变化，支持 macOS、Windows 和 Linux；首次使用要按平台装辅助程序并授权。',
    category: 'dev',
    tags: ['Upstream', 'Desktop'],
    repo: 'injaneity/pi-computer-use',
    url: 'https://github.com/injaneity/pi-computer-use',
    install: 'npm:@injaneity/pi-computer-use',
    npmPackage: '@injaneity/pi-computer-use',
    author: 'injaneity',
    license: 'MIT',
    stars: 2201,
    forks: 161,
    updatedAt: '2026-12-27T07:22:10Z',
    note: '装完先按提示完成平台设置：macOS 需要 macOS 14+ 并给 ~/Applications/pi-computer-use.app 授权；Windows 和 Linux 也有各自的辅助程序。它适合没有 API 或 CLI 可用的桌面软件，有直接接口时优先用接口。桌面自带的 Computer Use 内建能力在“设置 → 扩展 → 内置能力”里，两个不要同时开来抢控制权。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@injaneity/pi-computer-use），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@injaneity/pi-computer-use), not a copy kept in this repository.',
    declares: {
      extensions: ['computer-use'],
      skills: []
    }
  },
  {
    id: 'official:pi-web-access',
    kind: 'plugin',
    name: 'Web access',
    description: 'Web search, page fetching, GitHub repo cloning, PDF text and YouTube or local video understanding for Pi, with zero-config Exa search and optional API-key providers.',
    annotation: '给代理加上网页搜索、抓取正文、克隆 GitHub 仓库、读 PDF 和视频理解；不配 Key 也能用 Exa 搜索，也可以再接自己的搜索服务。',
    category: 'dev',
    tags: ['Upstream', 'Web search'],
    repo: 'nicobailon/pi-web-access',
    url: 'https://github.com/nicobailon/pi-web-access',
    install: 'npm:pi-web-access',
    npmPackage: 'pi-web-access',
    author: 'nicobailon',
    license: 'MIT',
    stars: 1960,
    forks: 359,
    updatedAt: '2026-12-31T15:32:48Z',
    note: '默认走无需 Key 的 Exa MCP，也可以接 OpenAI、Brave、Tavily、Firecrawl、Kagi 等十多家服务；自己的密钥放在 ~/.pi/agent/web-search.json。和桌面自带的右侧浏览器面板不冲突：浏览器是给人看的，这个扩展是给代理查资料用的。抓取被拦截的站点可能需要额外配置或第三方抓取器。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-web-access），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-web-access), not a copy kept in this repository.',
    declares: {
      extensions: ['web-access'],
      skills: []
    }
  },
  {
    id: 'official:pi-mcp-adapter',
    kind: 'plugin',
    name: 'MCP adapter',
    description: 'Token-efficient MCP access for Pi: one proxy tool, servers started on demand, plus forms, prompts and background tasks. Installing it switches Pi\'s built-in MCP off so the two do not both run.',
    annotation: '用一条代理工具接所有 MCP 服务器，按需启动、省上下文，还支持表单、提示模板和后台任务；装上后会自动关掉 Pi 自带的 MCP，避免重复运行。',
    category: 'dev',
    tags: ['Upstream', 'MCP'],
    repo: 'nicobailon/pi-mcp-adapter',
    url: 'https://github.com/nicobailon/pi-mcp-adapter',
    install: 'npm:pi-mcp-adapter',
    npmPackage: 'pi-mcp-adapter',
    author: 'nicobailon',
    license: 'MIT',
    stars: 1691,
    forks: 407,
    updatedAt: '2026-12-31T18:08:59Z',
    note: '安装后会改写 Pi 设置，把内置 MCP 关掉；卸载时记得去 pi config 或设置里把内置开关重新打开。它可以把 Cursor、Claude Code、Codex、VS Code 里已有的 MCP 配置导入，常用服务器能懒启动。设置 → 扩展 → MCP 页面管的是服务器清单，装这个适配器不会丢清单，但会话里走的是适配器而不是内置实现，装之前先确认你要用哪一套。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-mcp-adapter），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-mcp-adapter), not a copy kept in this repository.',
    declares: {
      extensions: ['mcp-adapter'],
      skills: []
    }
  },
  {
    id: 'official:rpiv-pi',
    kind: 'skill',
    name: 'RPIV workflow',
    description: 'A staged software workflow for Pi: discover, research, design, plan, implement, validate, review and commit, each writing a reviewable Markdown artifact; 30+ skills and /wf pipelines.',
    annotation: '分阶段的开发流程：调研、设计、计划、实现、验证、评审、提交，每一步留下可审阅的 Markdown 产出；带 30 多个技能、专家子代理和 /wf 流水线。',
    category: 'workflow',
    tags: ['Upstream', 'Workflow', 'Skill pack'],
    repo: 'juicesharp/rpiv-mono',
    url: 'https://github.com/juicesharp/rpiv-mono',
    install: 'npm:@juicesharp/rpiv-pi',
    npmPackage: '@juicesharp/rpiv-pi',
    author: 'juicesharp',
    license: 'MIT',
    stars: 1007,
    forks: 249,
    updatedAt: '2026-12-31T19:52:57Z',
    note: '装完还要在 Pi 里运行 /rpiv-setup，让它预览并安装同系列的子扩展，确认后重启会话。它把每一步写进 .rpiv/artifacts/，并可以在脱离主对话的子会话里跑，所以更适合中大型功能而不是一行修复。和 Superpowers、bigpowers 的流程有重叠，挑一套作为主线。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（juicesharp/rpiv-mono），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (juicesharp/rpiv-mono), not a copy kept in this repository.',
    declares: {
      extensions: ['rpiv'],
      skills: [
        'acceptance',
        'amend',
        'annotate-guidance',
        'annotate-inline',
        'architecture-review',
        'blueprint',
        'changelog',
        'code-review',
        'commit',
        'create-handoff',
        'design',
        'design-review',
        'design-slice',
        'discover',
        'elaborate',
        'explore',
        'frontend-design',
        'grade',
        'implement',
        'lens-grade',
        'migrate-to-guidance',
        'plan',
        'pr-triage',
        'quick-plan',
        'remediate',
        'research',
        'resume-handoff',
        'revise',
        'slice',
        'synthesize',
        'validate'
      ]
    }
  },
  {
    id: 'official:pi-claude-bridge',
    kind: 'plugin',
    name: 'Claude bridge',
    description: 'Use a Claude Code subscription inside Pi as a model provider through Claude Code\'s Agent SDK, keeping sessions in sync; also supports an optional AskClaude tool.',
    annotation: '把 Claude Code 订阅接进 Pi 当模型来源，通过 Agent SDK 同步会话；另有可选的 AskClaude 工具让别的模型向 Claude 请教。',
    category: 'dev',
    tags: ['Upstream', 'Model provider'],
    repo: 'elidickinson/pi-claude-bridge',
    url: 'https://github.com/elidickinson/pi-claude-bridge',
    install: 'npm:pi-claude-bridge',
    npmPackage: 'pi-claude-bridge',
    author: 'elidickinson',
    license: 'MIT',
    stars: 932,
    forks: 254,
    updatedAt: '2026-12-22T15:41:34Z',
    note: '需要本机已装 Claude Code 并用 claude auth login 登录；装好后在 /model 里选 claude-bridge/… 的模型，不要选 anthropic/…（那是 Pi 自己的 Anthropic 通道）。它通过 Claude Code 的 Agent SDK 消耗订阅额度，是否始终符合 Anthropic 条款由服务方决定。会改写系统提示或消息历史的其它扩展可能和它不同步；如果只想简单地跑 claude -p，可以看 README 里提到的 pi-claude-code。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-claude-bridge），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-claude-bridge), not a copy kept in this repository.',
    declares: {
      extensions: ['claude-bridge'],
      skills: []
    }
  },
  {
    id: 'official:pi-vcc',
    kind: 'plugin',
    name: 'pi-vcc',
    description: 'Algorithmic conversation compaction: builds the summary by extraction instead of asking a model, takes over /compact and automatic compaction, and adds /pi-vcc with keep:N control.',
    annotation: '不调用模型的对话压缩：靠抽取和排版生成摘要，接管 /compact 和自动压缩，另有 /pi-vcc 和 keep:N 控制保留几轮。',
    category: 'dev',
    tags: ['Upstream', 'Compaction'],
    repo: 'sting8k/pi-vcc',
    url: 'https://github.com/sting8k/pi-vcc',
    install: 'npm:@sting8k/pi-vcc',
    npmPackage: '@sting8k/pi-vcc',
    author: 'sting8k',
    license: 'MIT',
    stars: 661,
    forks: 77,
    updatedAt: '2026-12-24T01:30:14Z',
    note: '它不调用 LLM，所以摘要不会“理解”意图，而是保留抽取出来的事实；作者用 1,884 个真实会话做了对比，并公开了基准。装上后默认接管 /compact 和自动压缩，想交还给 Pi 就把 overrideDefaultCompaction 设为 false。和 Posthorse、pi-blackhole 这类同样接管压缩的扩展只留一个，避免两套压缩策略打架。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@sting8k/pi-vcc），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@sting8k/pi-vcc), not a copy kept in this repository.',
    declares: {
      extensions: ['pi-vcc'],
      skills: []
    }
  },
  {
    id: 'official:pi-llm-wiki',
    kind: 'skill',
    name: 'LLM Wiki',
    description: 'A self-maintaining, Obsidian-compatible knowledge base for Pi: turn URLs, PDFs, Markdown, JSON and XML into interlinked pages with citations, indexes and logs; also works over MCP.',
    annotation: '自维护、兼容 Obsidian 的知识库：把网页、PDF、Markdown、JSON、XML 变成带引用的互链页面，自动维护索引和日志，也能通过 MCP 给别的代理用。',
    category: 'workflow',
    tags: ['Upstream', 'Knowledge base', 'MCP'],
    repo: 'zosmaai/pi-llm-wiki',
    url: 'https://github.com/zosmaai/pi-llm-wiki',
    install: 'npm:@zosmaai/pi-llm-wiki',
    npmPackage: '@zosmaai/pi-llm-wiki',
    author: 'zosmaai',
    license: 'MIT',
    stars: 655,
    forks: 58,
    updatedAt: '2026-12-29T23:07:06Z',
    note: '会同时安装扩展、技能和一个名为 llm-wiki 的 MCP 服务器（命令是 node ./dist/mcp/index.js），所以需要 Node 环境能跑这个包。知识库落在你指定的 vault 目录里，适合需要长期积累资料的项目；只是临时查一次资料用 Web access 就够了。它遵循 Karpathy 的 LLM Wiki 思路，并支持 OKF v0.2。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@zosmaai/pi-llm-wiki），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@zosmaai/pi-llm-wiki), not a copy kept in this repository.',
    declares: {
      extensions: ['llm-wiki'],
      skills: ['llm-wiki']
    }
  },
  {
    id: 'official:pi-dynamic-workflows',
    kind: 'plugin',
    name: 'Dynamic workflows',
    description: 'Turn one request into a JavaScript orchestration script that fans out across isolated subagents, routes each task to a model, journals resume and returns one synthesized answer.',
    annotation: '把一个请求写成 JavaScript 编排脚本，分给大量隔离子代理并行跑：按任务选模型、交叉核验、可续跑，最后收束成一个答案；带 /workflows 面板和 /deep-research。',
    category: 'workflow',
    tags: ['Upstream', 'Subagents', 'Workflow'],
    repo: 'QuintinShaw/pi-dynamic-workflows',
    url: 'https://github.com/QuintinShaw/pi-dynamic-workflows',
    install: 'npm:@quintinshaw/pi-dynamic-workflows',
    npmPackage: '@quintinshaw/pi-dynamic-workflows',
    author: 'QuintinShaw',
    license: 'MIT',
    stars: 627,
    forks: 118,
    updatedAt: '2026-12-24T08:34:42Z',
    note: '在输入里写到 workflow / workflows，或运行 /workflows run <prompt> 才会进入编排；普通对话不会触发。它支持按步骤选不同模型、用 git worktree 隔离和断点续跑，所以单次任务的模型费用可能明显高于一问一答，适合全仓审计、多角度评审、大型重构和需要交叉核对的调研。和 pi-subagents、pi-herdsman 同属编排类，先用熟一个。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@quintinshaw/pi-dynamic-workflows），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@quintinshaw/pi-dynamic-workflows), not a copy kept in this repository.',
    declares: {
      extensions: ['dynamic-workflows'],
      skills: ['workflow-authoring', 'workflow-patterns']
    }
  },
  {
    id: 'official:pi-lens',
    kind: 'plugin',
    name: 'Pi Lens',
    description: 'Real-time language-aware feedback after edits: language servers, linters, formatters, type checks and structural search, with findings injected at turn end and four AST/LSP skills.',
    annotation: '改完代码立刻给出语言相关反馈：语言服务器、linter、格式化、类型检查和结构化搜索，回合结束把仍然存在的问题交给代理；附四个 AST/LSP 技能。',
    category: 'dev',
    tags: ['Upstream', 'LSP', 'Code quality'],
    repo: 'apmantza/pi-lens',
    url: 'https://github.com/apmantza/pi-lens',
    install: 'npm:pi-lens',
    npmPackage: 'pi-lens',
    author: 'apmantza',
    license: 'MIT',
    stars: 573,
    forks: 167,
    updatedAt: '2027-01-01T06:46:20Z',
    note: '要求 Node 22.19+ 和较新的 Pi 宿主；常用语言服务器和 linter 会按需启动，部分要项目自己的配置。首次打开较大的仓库会花一点时间拉起检查器，结果会分页并标注为自动检查而不是用户指令。和单独的语言服务器扩展或你自己的 LSP 配置可能重复拉起同一套服务器，装之前留意。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-lens），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-lens), not a copy kept in this repository.',
    declares: {
      extensions: ['pi-lens'],
      skills: [
        'pi-lens-ast-grep',
        'pi-lens-lsp-navigation',
        'pi-lens-write-ast-grep-rule',
        'pi-lens-write-tree-sitter-rule'
      ]
    }
  },
  {
    id: 'official:opencode-power-pack',
    kind: 'skill',
    name: 'Power pack',
    description: 'Fifty-five portable workflows collected for coding agents: code review, security audit, threat modeling, feature development, frontend design, humanizing copy and authoring skills.',
    annotation: '55 个可移植的编码工作流：代码评审、安全审计、威胁建模、功能开发、前端设计、文案润色和技能编写等。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'waybarrios/opencode-power-pack',
    url: 'https://github.com/waybarrios/opencode-power-pack',
    install: 'npm:@waybarrios/opencode-power-pack',
    npmPackage: '@waybarrios/opencode-power-pack',
    author: 'waybarrios',
    license: 'MIT AND Apache-2.0',
    stars: 568,
    forks: 49,
    updatedAt: '2026-11-30T04:31:15Z',
    note: '安装只带技能，全部按需加载；里面有一组 Hugging Face、Semgrep 和 CodeQL 相关技能，只有你的工作真的用到它们时才需要。它是从 OpenCode 生态整理来的，55 个技能里同时有 code-review、code-reviewer、code-quality 等相近项，按自己的习惯挑，不必全用。部分流程假设宿主有子代理或多个模型，在 Pi 里会退化成单代理执行。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@waybarrios/opencode-power-pack），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@waybarrios/opencode-power-pack), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: [
        'agentic-actions-auditor',
        'agents-md-improver',
        'agents-md-revise',
        'ai-slop',
        'code-architect',
        'code-explorer',
        'code-quality',
        'code-review',
        'code-reviewer',
        'codeql',
        'design-patterns',
        'differential-review',
        'feature-dev',
        'fp-check',
        'frontend-design',
        'hf-cli',
        'hf-cloud-aws-context-discovery',
        'hf-cloud-python-env-setup',
        'hf-cloud-sagemaker-deployment-planner',
        'hf-cloud-sagemaker-iam-preflight',
        'hf-cloud-sagemaker-production-defaults',
        'hf-cloud-serving-image-selection',
        'hf-mem',
        'huggingface-best',
        'huggingface-community-evals',
        'huggingface-datasets',
        'huggingface-gradio',
        'huggingface-llm-trainer',
        'huggingface-local-models',
        'huggingface-lora-space-builder',
        'huggingface-paper-publisher',
        'huggingface-papers',
        'huggingface-spaces',
        'huggingface-tool-builder',
        'huggingface-trackio',
        'huggingface-vision-trainer',
        'huggingface-zerogpu',
        'humanizer',
        'insecure-defaults',
        'mcp-builder',
        'paper-summarizer',
        'sarif-parsing',
        'security-review',
        'security-threat-model',
        'semgrep',
        'semgrep-rule-creator',
        'semgrep-rule-variant-creator',
        'sharp-edges',
        'skill-creator',
        'supply-chain-risk-auditor',
        'train-sentence-transformers',
        'transformers-js',
        'trl-training',
        'variant-analysis',
        'vuln-report'
      ]
    }
  },
  {
    id: 'official:pi-hermes-memory',
    kind: 'plugin',
    name: 'Hermes memory',
    description: 'Local-first persistent memory for Pi: decisions and fixes live in Markdown, an SQLite index makes past sessions searchable, with memory maintenance commands and reusable skills.',
    annotation: '本地优先的长期记忆：决定和修过的坑写进 Markdown，用 SQLite 索引历史会话以便搜索，带记忆维护命令和可复用技能。',
    category: 'dev',
    tags: ['Upstream', 'Memory', 'Local'],
    repo: 'chandra447/pi-hermes-memory',
    url: 'https://github.com/chandra447/pi-hermes-memory',
    install: 'npm:pi-hermes-memory',
    npmPackage: 'pi-hermes-memory',
    author: 'chandra447',
    license: 'MIT',
    stars: 567,
    forks: 155,
    updatedAt: '2026-12-31T22:33:53Z',
    note: '需要 Node 22.19+ 或 Bun；数据落在本地 Markdown 和 SQLite，不依赖外部账号。首次可以在 Pi 里跑 /memory-maintenance、/memory-index-sessions 和 /learn-memory-tool 了解现状。和 Mem0 的托管记忆二选一即可；会话很多时第一次建立索引会慢一些。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-hermes-memory），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-hermes-memory), not a copy kept in this repository.',
    declares: {
      extensions: ['hermes-memory'],
      skills: []
    }
  },
  {
    id: 'official:pi-github-watch',
    kind: 'plugin',
    name: 'GitHub watch',
    description: 'Watch one pull request or issue in this session and wake when checks finish or new feedback arrives. It does not post replies.',
    annotation: '在这次会话里盯一个拉取请求或议题，检查跑完或有新反馈时叫醒代理。它自己不发回复。',
    category: 'dev',
    tags: ['Upstream', 'GitHub'],
    repo: 'IgorWarzocha/howaboua-agent-stuff',
    url: 'https://github.com/IgorWarzocha/howaboua-agent-stuff',
    install: 'npm:@howaboua/pi-github-watch',
    npmPackage: '@howaboua/pi-github-watch',
    author: 'howaboua',
    license: 'MIT',
    stars: 465,
    forks: 58,
    updatedAt: '2026-12-31T08:47:08Z',
    note: '要先装好并登录 gh。不会自动盯，得你点名一个链接或编号。通知里只有提交号、链接、数量和检查结论，没有评论正文，正文仍要代理自己用 gh 去读。它不回复、不解决讨论。大约每分钟看一次，不是即时推送。版本还早。和侧栏上的拉取请求卡片不重复：那边给人看，这边叫醒当前这次代理会话。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@howaboua/pi-github-watch），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@howaboua/pi-github-watch), not a copy kept in this repository.',
    declares: {
      extensions: ['github-watch'],
      skills: []
    }
  },
  {
    id: 'official:frontend-mockup-loop',
    kind: 'plugin',
    name: 'Mockup loop',
    description: 'A frontend loop for React, Tailwind or plain HTML: write a design contract, serve a local mockup, then screenshot it at phone, tablet and desktop widths.',
    annotation: '前端设计循环：先写设计约定，在本机起一个草图页面，再按手机、平板和桌面宽度截图。适用于 React、Tailwind 或普通 HTML。',
    category: 'design',
    tags: ['Upstream', 'Mockup'],
    repo: 'BlackBeltTechnology/pi-agent-dashboard',
    url: 'https://github.com/BlackBeltTechnology/pi-agent-dashboard',
    install: 'npm:@blackbelt-technology/frontend-mockup-loop',
    npmPackage: '@blackbelt-technology/frontend-mockup-loop',
    author: 'BlackBeltTechnology',
    license: 'MIT',
    stars: 373,
    forks: 59,
    updatedAt: '2027-01-01T06:18:56Z',
    note: '装的是 npm 上这一份，不是整份 dashboard 仓库。草图服务默认只听本机。和 Computer use 不重复：那边操作任意桌面应用，这边是先定设计约定再截自己的草图。截图要本机已有 Playwright。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@blackbelt-technology/frontend-mockup-loop），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@blackbelt-technology/frontend-mockup-loop), not a copy kept in this repository.',
    declares: {
      extensions: ['frontend-mockup-loop'],
      skills: ['frontend-mockup-loop']
    }
  },
  {
    id: 'official:elemental-skills',
    kind: 'skill',
    name: 'Elemental skills',
    description: 'Lauren (@poteto)\'s three skills: design principles, project goals, and empirical research. One install brings all three.',
    annotation: 'lauren（@poteto）在 X 上说的三份技能：设计原则、项目目标、实证调研。一次安装三份。',
    category: 'workflow',
    tags: ['Upstream', 'Skill pack'],
    repo: 'frankchu91/elemental-agent-skills',
    url: 'https://github.com/frankchu91/elemental-agent-skills',
    install: 'skills:github.com/frankchu91/elemental-agent-skills',
    npmPackage: null,
    author: 'poteto',
    license: 'MIT',
    stars: 304,
    forks: 56,
    updatedAt: '2026-12-30T20:26:11Z',
    note: '来源是 lauren（@poteto）2026-12-28 的帖子：design-principles 定怎么做决定，project-goals 定怎么衡量成功，empirical-research 用证据检验新想法。poteto 没有单独发仓库，这份 MIT 包收齐了这三份技能。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（frankchu91/elemental-agent-skills），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (frankchu91/elemental-agent-skills), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: ['design-principles', 'project-goals', 'empirical-research']
    }
  },
  {
    id: 'official:bigpowers',
    kind: 'skill',
    name: 'bigpowers',
    description: 'A prescriptive solo-developer methodology across 80 skills: specs, impact assessment, TDD, architecture, review, release and verification, driven by a six-phase lifecycle and a spec state file.',
    annotation: '面向独立开发者的 80 个工程技能：规格、影响评估、测试先行、架构、评审、发布和验收，按六阶段生命周期和规格状态文件推进。',
    category: 'dev',
    tags: ['Upstream', 'Methodology', 'Skill pack'],
    repo: 'danielvm-git/bigpowers',
    url: 'https://github.com/danielvm-git/bigpowers',
    install: 'npm:bigpowers',
    npmPackage: 'bigpowers',
    author: 'danielvm-git',
    license: 'MIT',
    stars: 300,
    forks: 21,
    updatedAt: '2026-12-30T12:10:42Z',
    note: '装完先让代理跑 using-bigpowers 技能了解流程。它比一般技能包更“强势”：会要求按阶段读写 specs/state.yaml 并守住质量门槛，适合愿意整套照做的项目；已有自己流程时可以不装，或只挑其中几个技能。和 Superpowers、RPIV 属于同类，别一起开全套。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（bigpowers），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (bigpowers), not a copy kept in this repository.',
    declares: {
      extensions: ['bigpowers'],
      skills: [
        'align-grid',
        'assess-impact',
        'audit-code',
        'audit-plan',
        'build-epic',
        'change-request',
        'commit-message',
        'compose-workflow',
        'craft-skill',
        'deepen-architecture',
        'define-language',
        'define-success',
        'delegate-task',
        'deploy',
        'design-interface',
        'develop-tdd',
        'diagnose-root',
        'diagnose-stall',
        'dispatch-agents',
        'edit-document',
        'elaborate-spec',
        'enforce-first',
        'evolve-skill',
        'execute-plan',
        'extract-design',
        'find-way',
        'fix-bug',
        'gate-trace',
        'generate-allure-report',
        'grill-me',
        'grill-with-docs',
        'guard-git',
        'harden-vps',
        'hook-commits',
        'inspect-quality',
        'investigate-bug',
        'kickoff-branch',
        'maintain-wiki',
        'map-codebase',
        'migrate-spec',
        'model-domain',
        'orchestrate-project',
        'organize-workspace',
        'plan-refactor',
        'plan-release',
        'plan-tests',
        'plan-work',
        'publish-package',
        'quick-fix',
        'release-branch',
        'request-review',
        'research-first',
        'reset-baseline',
        'respond-review',
        'run-benchmark',
        'run-evals',
        'run-planning',
        'scope-work',
        'search-skills',
        'security-review',
        'seed-conventions',
        'session-state',
        'setup-environment',
        'simple-english',
        'simulate-agents',
        'slice-tasks',
        'smoke-test',
        'spike-prototype',
        'stocktake-skills',
        'survey-context',
        'terse-mode',
        'trace-requirement',
        'using-bigpowers',
        'validate-contracts',
        'validate-fix',
        'verify-work',
        'visual-dashboard',
        'wire-ci',
        'wire-observability',
        'write-document'
      ]
    }
  },
  {
    id: 'official:pi-btw',
    kind: 'plugin',
    name: 'Side chat (btw)',
    description: 'A /btw side conversation that runs immediately even while the main agent is busy: a real sub-session with tools, its own model or thinking override, optional read-only or contextless modes, and a way to fold the result back.',
    annotation: '主代理还在忙时也能立刻开的 /btw 旁聊：是一个有工具权限的真实子会话，可以用独立的模型或思考档位，支持只读和不继承上下文两种模式，聊完还能把结论并回主线程。',
    category: 'dev',
    tags: ['Upstream', 'Side chat'],
    repo: 'dbachelder/pi-btw',
    url: 'https://github.com/dbachelder/pi-btw',
    install: 'npm:pi-btw',
    npmPackage: 'pi-btw',
    author: 'dbachelder',
    license: 'MIT',
    stars: 241,
    forks: 72,
    updatedAt: '2026-12-29T16:15:21Z',
    note: '在对话里输入 /btw（或 /side）即可开一个并行子会话；/btw:ask 只读并继承主会话上下文，/btw:tangent 不继承上下文。旁聊内容默认不会进入主代理后续的上下文，需要时再由你把线程或摘要注入。桌面里本身有独立的侧聊面板，两者用途接近；想用命令在同一个 Pi 会话里临时旁聊再装这个。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-btw），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-btw), not a copy kept in this repository.',
    declares: {
      extensions: ['btw'],
      skills: ['btw']
    }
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
    stars: 218,
    forks: 37,
    updatedAt: '2026-06-23T11:46:18Z',
    note: '适合已经很大、单靠搜索对不上调用关系的仓库。小仓库通常用不到。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（tintinweb/pi-gitnexus），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (tintinweb/pi-gitnexus), not a copy kept in this repository.',
    declares: {
      extensions: ['gitnexus'],
      skills: []
    }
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
    stars: 176,
    forks: 26,
    updatedAt: '2026-07-27T16:29:27Z',
    note: '这是代理侧的增量评审，不是右侧评审页的替代。评审页仍然给人看改动。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（earendil-works/pi-review-loop），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (earendil-works/pi-review-loop), not a copy kept in this repository.',
    declares: {
      extensions: ['review-loop'],
      skills: []
    }
  },
  {
    id: 'official:pi-context-view',
    kind: 'plugin',
    name: 'Context view',
    description: 'See what is using the agent context: tools, skills and messages, plus the system prompt and extension text you normally cannot read.',
    annotation: '看代理的上下文被什么占着：工具、技能和消息，以及平时看不到的系统提示和扩展注入的文字。',
    category: 'dev',
    tags: ['Upstream', 'Context'],
    repo: 'dimk90/pi-context-view',
    url: 'https://github.com/dimk90/pi-context-view',
    install: 'npm:pi-context-view',
    npmPackage: 'pi-context-view',
    author: 'dimk90',
    license: 'MIT',
    stars: 155,
    forks: 28,
    updatedAt: '2026-12-29T17:21:57Z',
    note: '这是给开发时看上下文用的，不改代码，也不压缩上下文。对话变长、不知道是工具定义还是技能说明占了位置时再装。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（pi-context-view），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (pi-context-view), not a copy kept in this repository.',
    declares: {
      extensions: ['pi-context-view'],
      skills: []
    }
  },
  {
    id: 'official:desktop-visual-design',
    kind: 'skill',
    name: 'Desktop visual design',
    description: 'Style or review a desktop app so it uses the app\'s own theme, spacing and controls. Reviews change nothing. It is not for public websites.',
    annotation: '给桌面应用做样式或评审，用这款应用自己的主题、间距和控件。评审不改文件。不是给公开网站用的。',
    category: 'design',
    tags: ['Upstream', 'Desktop'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-desktop-visual-design',
    npmPackage: '@firstpick/pi-skill-desktop-visual-design',
    author: 'firstpick',
    license: 'MIT',
    stars: 106,
    forks: 27,
    updatedAt: '2026-12-31T01:34:27Z',
    note: '装的是 npm 上这一份技能，不是整份 forge 仓库。Electron、Qt、GTK 和 Tauri 都在范围内。先用项目里已有的颜色和控件，不要另起一套。评审不改文件，也不改系统主题。和 Modern Web Guidance 不重复：那份面向网页，这份面向桌面应用。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@firstpick/pi-skill-desktop-visual-design），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@firstpick/pi-skill-desktop-visual-design), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: ['desktop-visual-design']
    }
  },
  {
    id: 'official:test-plan',
    kind: 'skill',
    name: 'Test plan',
    description: 'Turn a change, bug or requirement into a short test plan: which failure matters, which test would catch it, and what is already covered. It does not write or run the tests.',
    annotation: '把一次改动、缺陷或需求排成一份短的测试计划：哪种失败要紧、哪条测试能抓住、现有测试已经覆盖了什么。它不写测试，也不跑测试。',
    category: 'dev',
    tags: ['Upstream', 'Testing'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-test-plan-generator',
    npmPackage: '@firstpick/pi-skill-test-plan-generator',
    author: 'firstpick',
    license: 'MIT',
    stars: 106,
    forks: 27,
    updatedAt: '2026-12-31T01:34:27Z',
    note: '装的是 npm 上这一份技能，不是整份 forge 仓库。它只排测试计划，不改代码；和 Engineering skills 里的 TDD 不重复：TDD 是先写失败的测试再实现，这份先把要覆盖的行为和边界写清楚。行为说不清时，它应该把问题留给你，而不是把猜测写成预期结果。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@firstpick/pi-skill-test-plan-generator），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@firstpick/pi-skill-test-plan-generator), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: ['test-plan-generator']
    }
  },
  {
    id: 'official:vulnerability-scanner',
    kind: 'skill',
    name: 'Vulnerability scan',
    description: 'Check installed dependency versions against known advisories and say which ones matter here. It does not look for new flaws in your own code, and it does not update anything by itself.',
    annotation: '拿已经装上的依赖版本去对已知公告，并判断哪些在这个项目里要紧。它不在你自己的代码里找新漏洞，也不会自己升级。',
    category: 'dev',
    tags: ['Upstream', 'Dependencies'],
    repo: 'Firstp1ck/pi-coding-agent-forge',
    url: 'https://github.com/Firstp1ck/pi-coding-agent-forge',
    install: 'npm:@firstpick/pi-skill-vulnerability-scanner',
    npmPackage: '@firstpick/pi-skill-vulnerability-scanner',
    author: 'firstpick',
    license: 'MIT',
    stars: 106,
    forks: 27,
    updatedAt: '2026-12-31T01:34:27Z',
    note: '装的是 npm 上这一份技能，不是整份 forge 仓库。查依赖时会把包名和版本发给 OSV。私有项目先用 --list 看会送出什么，你没同意就不要查。Windows 上用 py -3。TOML 锁文件要 Python 3.11 或更新。它只按已知公告检查，不改清单、不升级依赖；升级用包管理器或其它技能。\n\nPi Desktop 写了这条说明和图标。安装的仍是上游包（@firstpick/pi-skill-vulnerability-scanner），不是本仓库里的一份拷贝。\n\nPi Desktop wrote this note and the icon. The install is still the upstream package (@firstpick/pi-skill-vulnerability-scanner), not a copy kept in this repository.',
    declares: {
      extensions: [],
      skills: ['vulnerability-scanner']
    }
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
    stars: listing.stars,
    forks: listing.forks,
    language: null,
    topics: listing.tags,
    license: listing.license,
    updatedAt: listing.updatedAt,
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
