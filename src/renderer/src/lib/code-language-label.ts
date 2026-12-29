import { resolveHighlightLanguage } from './highlight'
import { basename } from './path'

/**
 * A fence's info string is written for the parser (`ts`, `py`, `ps1:path`, a
 * filename with line highlights `{1,3}`), not for the reader. The lifted code
 * sheet's toolbar shows a short human label instead, falling back to the file
 * name when the fence already named one and to `text` when it named nothing.
 */

const LABELS: Record<string, string> = {
  typescript: 'TypeScript',
  ts: 'TypeScript',
  tsx: 'TSX',
  javascript: 'JavaScript',
  js: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  jsonc: 'JSON',
  json5: 'JSON5',
  jsonl: 'JSON Lines',
  python: 'Python',
  py: 'Python',
  shellscript: 'Shell',
  shell: 'Shell',
  sh: 'Shell',
  zsh: 'Shell',
  bash: 'Bash',
  powershell: 'PowerShell',
  ps1: 'PowerShell',
  psm1: 'PowerShell',
  pwsh: 'PowerShell',
  bat: 'Batch',
  cmd: 'Batch',
  fish: 'Fish',
  nushell: 'Nushell',
  nu: 'Nushell',
  csharp: 'C#',
  cs: 'C#',
  'c++': 'C++',
  cpp: 'C++',
  c: 'C',
  h: 'C',
  hpp: 'C++',
  java: 'Java',
  kotlin: 'Kotlin',
  kt: 'Kotlin',
  swift: 'Swift',
  go: 'Go',
  golang: 'Go',
  rust: 'Rust',
  rs: 'Rust',
  ruby: 'Ruby',
  rb: 'Ruby',
  php: 'PHP',
  lua: 'Lua',
  perl: 'Perl',
  pl: 'Perl',
  r: 'R',
  scala: 'Scala',
  dart: 'Dart',
  elixir: 'Elixir',
  ex: 'Elixir',
  erlang: 'Erlang',
  haskell: 'Haskell',
  hs: 'Haskell',
  clojure: 'Clojure',
  lisp: 'Lisp',
  scheme: 'Scheme',
  zig: 'Zig',
  nim: 'Nim',
  julia: 'Julia',
  matlab: 'MATLAB',
  groovy: 'Groovy',
  gradle: 'Gradle',
  objectivec: 'Objective-C',
  objc: 'Objective-C',
  'objective-c': 'Objective-C',
  vue: 'Vue',
  svelte: 'Svelte',
  astro: 'Astro',
  html: 'HTML',
  xml: 'XML',
  xhtml: 'HTML',
  svg: 'SVG',
  css: 'CSS',
  scss: 'SCSS',
  sass: 'Sass',
  less: 'Less',
  stylus: 'Stylus',
  tailwind: 'Tailwind CSS',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  properties: 'Properties',
  dotenv: 'Dotenv',
  env: 'Dotenv',
  sql: 'SQL',
  graphql: 'GraphQL',
  gql: 'GraphQL',
  prisma: 'Prisma',
  protobuf: 'Protobuf',
  proto: 'Protobuf',
  markdown: 'Markdown',
  md: 'Markdown',
  mdx: 'MDX',
  tex: 'LaTeX',
  latex: 'LaTeX',
  bibtex: 'BibTeX',
  diff: 'Diff',
  patch: 'Diff',
  makefile: 'Makefile',
  make: 'Makefile',
  cmake: 'CMake',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  dockerignore: 'Dockerignore',
  nginx: 'Nginx',
  apache: 'Apache',
  vim: 'Vim',
  vimscript: 'Vim',
  elisp: 'Lisp',
  regex: 'Regex',
  regexp: 'Regex',
  wasm: 'WebAssembly',
  wat: 'WebAssembly',
  clisp: 'Lisp',
  solidity: 'Solidity',
  sol: 'Solidity',
  move: 'Move',
  ron: 'RON',
  kdl: 'KDL',
  hcl: 'Terraform',
  terraform: 'Terraform',
  tf: 'Terraform',
  nix: 'Nix',
  verilog: 'Verilog',
  vhdl: 'VHDL',
  glsl: 'GLSL',
  hlsl: 'HLSL',
  shader: 'ShaderLab',
  pascal: 'Pascal',
  fortran: 'Fortran',
  cobol: 'COBOL',
  ada: 'Ada',
  vb: 'VB',
  basic: 'BASIC',
  plaintext: 'text',
  plain: 'text',
  txt: 'text',
  text: 'text'
}

/** Strip trailing line-range / attribute metadata (`ts{1,4}` -> `ts`). */
function cleanTag(raw: string): string {
  const token = raw.trim().split(/\s+/)[0] ?? ''
  const brace = token.indexOf('{')
  return (brace === -1 ? token : token.slice(0, brace)).trim()
}

export function codeLanguageLabel(language?: string | null): string {
  const raw = language?.trim() ?? ''
  if (!raw) return 'text'
  const tag = cleanTag(raw)
  if (!tag) return 'text'

  // Shiki's `lang:filename` syntax (`ps1:deploy.ps1`) names both a grammar and a
  // file; the filename is the more specific label for the reader. A multi-char
  // language head and a non-separator tail keep Windows drives (`C:\a.ts`) out.
  const colon = tag.indexOf(':')
  if (colon >= 2 && tag.slice(colon + 1) && !/[\\/]/.test(tag.slice(colon + 1))) {
    const head = tag.slice(0, colon).toLowerCase()
    const tail = tag.slice(colon + 1)
    if ((LABELS[head] || resolveHighlightLanguage(head)) && (tail.includes('.') || tail.includes('/'))) {
      return basename(tail)
    }
  }

  // A fence whose tag is a filename or path (`scripts/deploy.ps1`, `Dockerfile`)
  // says more as a filename than as `PowerShell`, so keep the filename when it
  // names a language we recognise.
  const isPathOrFile = /[\\/]/.test(tag) || (/\.[^.]+$/.test(tag) && !tag.startsWith('.'))
  if (isPathOrFile) return basename(tag)

  const lower = tag.toLowerCase()
  if (LABELS[lower]) return LABELS[lower]

  const resolved = resolveHighlightLanguage(tag)
  if (resolved && resolved !== lower && LABELS[resolved]) return LABELS[resolved]

  // Unknown languages read better capitalised when the author typed lowercase
  // (`zig` -> `Zig`), while mixed-case tags keep the author's spelling.
  if (lower === tag) return tag.charAt(0).toUpperCase() + tag.slice(1)
  return tag
}
