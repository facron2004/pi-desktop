import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 30: the shortcut list is ready to search when it opens.
 *
 * The dialog is mostly a lookup, but the search field had to be tabbed to; the
 * list now focuses it on mount (after the dialog's own focus placement), and
 * clearing still returns focus there.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the search field takes focus when the list mounts', () => {
  const list = read('src/renderer/src/components/ShortcutsList.tsx')
  assert.match(list, /const searchRef = useRef<HTMLInputElement>\(null\)/)
  assert.match(
    list,
    /useEffect\(\(\) => \{\n\s+if \(!searchable\) return\n\s+const frame = requestAnimationFrame\(\(\) => searchRef\.current\?\.focus\(\)\)\n\s+return \(\) => cancelAnimationFrame\(frame\)\n\s+\}, \[searchable\]\)/
  )
  // The clear affordances still hand focus back to the field.
  assert.match(list, /setQuery\(''\)\n\s+searchRef\.current\?\.focus\(\)/)
})
