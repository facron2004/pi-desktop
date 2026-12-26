import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { buildSync } from 'esbuild'

// Each Pi process imports the desktop extensions from scratch. Ship just
// the constructors they use, with TypeBox's own schema metadata intact.
// No run-time package lookup in the user's extension or workspace folders.
export function buildToolTypes(root: string): string {
  const entry = createRequire(resolve(root, 'package.json')).resolve('typebox')
  const license = readFileSync(resolve(dirname(entry), '../license'), 'utf8')
  const result = buildSync({
    stdin: {
      contents: "export { Any, Array, Boolean, Integer, Literal, Number, Object, Optional, String, Union } from 'typebox'",
      resolveDir: root
    },
    bundle: true,
    platform: 'node',
    format: 'iife',
    globalName: 'Type',
    minify: true,
    write: false
  })
  return `/* ${license.trim()} */\n${result.outputFiles[0].text}`
}
