import { fileBasenameLower, languageForFilePath } from '@shared/file-languages'

/** Visual grouping for file names, used to tint the tree and search results. */
export type FileTone =
  | 'ts' | 'js' | 'json' | 'style' | 'html' | 'xml' | 'vue' | 'svelte'
  | 'python' | 'rust' | 'go' | 'c' | 'cpp' | 'csharp' | 'java' | 'kotlin'
  | 'swift' | 'ruby' | 'php' | 'sql' | 'code' | 'markdown' | 'shell' | 'image' | 'plain'

// These file types have a visual treatment independent of syntax highlighting.
const BY_EXTENSION: Record<string, FileTone> = {
  tsbuildinfo: 'json',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  svg: 'image',
  ico: 'image',
  avif: 'image'
}

const BY_LANGUAGE: Record<string, FileTone> = {
  typescript: 'ts',
  tsx: 'ts',
  javascript: 'js',
  jsx: 'js',
  json: 'json',
  jsonc: 'json',
  yaml: 'json',
  toml: 'json',
  ini: 'json',
  css: 'style',
  scss: 'style',
  sass: 'style',
  less: 'style',
  stylus: 'style',
  html: 'html',
  xml: 'xml',
  vue: 'vue',
  svelte: 'svelte',
  python: 'python',
  rust: 'rust',
  go: 'go',
  c: 'c',
  cpp: 'cpp',
  csharp: 'csharp',
  java: 'java',
  kotlin: 'kotlin',
  swift: 'swift',
  ruby: 'ruby',
  php: 'php',
  sql: 'sql',
  markdown: 'markdown',
  dockerfile: 'shell',
  makefile: 'shell',
  dotenv: 'shell',
  bash: 'shell',
  fish: 'shell',
  nushell: 'shell',
  awk: 'shell',
  powershell: 'shell',
  bat: 'shell',
  reg: 'shell'
}

export function fileTone(name: string): FileTone {
  const lower = fileBasenameLower(name)
  if (lower === 'readme') return 'markdown'
  const dot = lower.lastIndexOf('.')
  const extension = dot === -1 ? '' : lower.slice(dot + 1)
  if (Object.hasOwn(BY_EXTENSION, extension)) return BY_EXTENSION[extension]

  const language = languageForFilePath(lower)
  if (Object.hasOwn(BY_LANGUAGE, language)) return BY_LANGUAGE[language]
  return language ? 'code' : 'plain'
}

/** The picture types the Canvas and previews can draw, aligned with `IMAGE_MIME` in main. */
export function isImageName(name: string): boolean {
  return fileTone(name) === 'image'
}

/** Documents a run produces for a reader rather than source it edits. Prose
 *  and pages come from their tone; these are the formats with no syntax to
 *  read as code at all. */
const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'txt', 'csv', 'docx', 'xlsx', 'pptx', 'rtf', 'odt', 'ods', 'odp'
])

/**
 * Whether a produced file is an artifact — a document or a picture the reader
 * opens, not source the run edited. The turn's artifact card uses this to keep
 * itself apart from the change card (which lists files) and from the rail's
 * deliverables (which list everything the conversation produced).
 */
export function isArtifactName(name: string): boolean {
  const tone = fileTone(name)
  if (tone === 'image' || tone === 'markdown' || tone === 'html') return true
  const lower = fileBasenameLower(name)
  const dot = lower.lastIndexOf('.')
  return dot !== -1 && DOCUMENT_EXTENSIONS.has(lower.slice(dot + 1))
}

/** The grammar for a file, or an empty string when there is none. */
export function languageOf(name: string): string {
  return languageForFilePath(name)
}
