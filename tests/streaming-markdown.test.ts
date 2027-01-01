import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendStreamingMarkdown,
  clearTailCaches,
  getStreamingTailCacheStats,
  indentedTailPage,
  parseOpenFenceTail,
  parseOpenTableTail,
  releaseTailCache,
  splitStreamingMarkdown,
  streamingTailFastPath,
  type StreamingMarkdownSplit
} from '../src/renderer/src/lib/streaming-markdown'

/** A paragraph long enough that several of them cross MIN_SPLIT_CHARS. */
function paragraph(tag: string): string {
  return `${tag} ${'word '.repeat(180).trim()}\n\n`
}

function joined(split: { blocks: string[]; tail: string }): string {
  return split.blocks.join('') + split.tail
}

test('streaming markdown splits finished paragraphs away from the live tail', () => {
  const text = paragraph('First') + paragraph('Second') + paragraph('Third') + 'still growing'
  const split = splitStreamingMarkdown(text)
  assert.ok(split.blocks.length > 0)
  assert.ok(split.tail.endsWith('still growing'))
  assert.equal(joined(split), text)
  assert.ok(split.blocks.join('').includes('First'))
  assert.ok(split.blocks.join('').includes('Second'))
  assert.ok(split.blocks.join('').includes('Third'))
})

test('streaming markdown never splits inside a fenced code block', () => {
  const code = `\`\`\`ts\n${'const value = 1\n\n'.repeat(60)}\`\`\`\n\n`
  const text = paragraph('Intro') + code + paragraph('After')
  const split = splitStreamingMarkdown(text)
  assert.ok(split.blocks.length > 0)
  assert.equal(joined(split), text)
  for (const block of split.blocks) {
    // Every committed block must contain an even number of fences: an open
    // fence belongs to the live tail, never to a finished block.
    const fences = block.match(/^ {0,3}(?:```|~~~)/gm)?.length ?? 0
    assert.equal(fences % 2, 0)
  }
})

test('streaming markdown keeps a loose list together across blank lines', () => {
  const list = `${'- first item\n\n'.repeat(3)}${'- last item\n\n'}`
  const text = paragraph('Before') + list + paragraph('After')
  const split = splitStreamingMarkdown(text)
  assert.equal(joined(split), text)
  // No committed block may end on one list item while the next item is still
  // in the document: that would restart the list at 1 in the rendered output.
  for (const block of split.blocks) {
    assert.ok(!/^- first item\s*$/.test(block.trim()))
  }
  const stable = split.blocks.join('')
  assert.ok(!stable.includes('- first item') || stable.includes('- last item'))
})

test('streaming markdown keeps blockquote paragraphs together', () => {
  const quote = `${'> quoted line\n\n'.repeat(40)}`
  const text = paragraph('Before') + quote + paragraph('After')
  const split = splitStreamingMarkdown(text)
  assert.equal(joined(split), text)
  // Every quoted line is committed once the quote has ended. A boundary may
  // fall between quoted paragraphs — the marker keeps the bar — but the quote
  // is not left in the tail.
  assert.ok(split.blocks.join('').includes('> quoted line'))
  assert.ok(!split.tail.includes('> quoted line'))
})

test('a long quote keeps only the paragraph still being written in the tail', () => {
  const quote = Array.from({ length: 30 }, (_, index) => `> paragraph ${index} ${'word '.repeat(40).trim()}\n\n`).join('')
  const text = `${quote}> still growing`
  const split = splitStreamingMarkdown(text)
  assert.equal(joined(split), text)
  assert.ok(split.blocks.length > 0)
  assert.ok(split.tail.startsWith('> paragraph 29') || split.tail.startsWith('> still growing'))
  assert.ok(split.tail.length < quote.length / 5, `tail was ${split.tail.length} of ${quote.length}`)
  const grown = appendStreamingMarkdown(split, ' more')
  assert.deepEqual(grown.blocks.slice(0, split.blocks.length), split.blocks)
  assert.equal(joined(grown), `${text} more`)
})

test('streaming markdown leaves reference-definition documents whole', () => {
  const text = `${paragraph('Before')}[docs]: https://example.com/docs\n\n${paragraph('After')}`
  const split = splitStreamingMarkdown(text)
  assert.deepEqual(split.blocks, [])
  assert.equal(split.tail, text)
})

test('streaming markdown is stable as more text arrives', () => {
  const prefix = paragraph('One') + paragraph('Two') + paragraph('Three')
  const earlier = splitStreamingMarkdown(prefix)
  const later = splitStreamingMarkdown(prefix + paragraph('Four'))
  assert.ok(earlier.blocks.length > 0)
  // Chunks that were committed cannot change when later text arrives; a later
  // render must reuse them rather than re-parsing the growing document.
  assert.deepEqual(later.blocks.slice(0, earlier.blocks.length), earlier.blocks)
})

test('streaming markdown short documents are left to the normal path', () => {
  const text = 'A short answer.\n\nSecond paragraph.'
  const split = splitStreamingMarkdown(text)
  assert.deepEqual(split.blocks, [])
  assert.equal(split.tail, text)
})

test('appendStreamingMarkdown matches whole-document splits across fences, lists, and late ref defs', () => {
  const doc = [
    paragraph('Intro'),
    `\`\`\`ts\n${'const n = 42\n'.repeat(120)}\`\`\`\n\n`,
    `${'- item\n\n'.repeat(4)}`,
    paragraph('Outro')
  ].join('')

  let incremental: StreamingMarkdownSplit = { blocks: [], tail: '' }
  for (let offset = 0; offset < doc.length; offset += 73) {
    incremental = appendStreamingMarkdown(incremental, doc.slice(offset, offset + 73))
  }
  assert.equal(joined(incremental), doc)
  assert.ok(incremental.blocks.length > 0)
  for (const block of incremental.blocks) {
    const fences = block.match(/^ {0,3}(?:```|~~~)/gm)?.length ?? 0
    assert.equal(fences % 2, 0)
  }

  // Appending a reference definition collapses committed blocks back to tail.
  const collapsed = appendStreamingMarkdown(incremental, '\n[ref]: https://example.com\n')
  assert.deepEqual(collapsed.blocks, [])
  assert.equal(collapsed.tail, `${doc}\n[ref]: https://example.com\n`)
})

test('an open fence at the start of the tail is readable without a Markdown pass', () => {
  const open = parseOpenFenceTail('```ts\nconst a = 1\n\nconst b = 2\n')
  assert.deepEqual(open, { language: 'ts', code: 'const a = 1\n\nconst b = 2' })
  // No trailing newline yet: the block is mid-line.
  assert.deepEqual(parseOpenFenceTail('```ts\nconst a = 1\nconst b'), {
    language: 'ts',
    code: 'const a = 1\nconst b'
  })
  // Empty content is still a valid open fence (the block exists, it is just empty).
  assert.deepEqual(parseOpenFenceTail('```\n'), { language: undefined, code: '' })
})

test('a closed fence, or a fence after other text, stays with the Markdown path', () => {
  assert.equal(parseOpenFenceTail('```ts\nconst a = 1\n```\n'), null)
  assert.equal(parseOpenFenceTail('```ts\nconst a = 1\n```\n\nnext paragraph'), null)
  assert.equal(parseOpenFenceTail('A paragraph first\n```ts\nconst a = 1\n'), null)
  assert.equal(parseOpenFenceTail('just a paragraph'), null)
  assert.equal(parseOpenFenceTail(''), null)
})

test('a growing open fence keeps its code and still notices the closing line', () => {
  const open = `\`\`\`log\n${Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n')}`
  const first = parseOpenFenceTail(open)
  assert.ok(first)
  const grown = parseOpenFenceTail(`${open} more`)
  assert.equal(grown?.code, `${first.code} more`)
  assert.equal(grown?.language, 'log')
  assert.equal(parseOpenFenceTail(`${open} more\n\`\`\``), null)
})

test('a closing fence completed across a delta boundary closes the block', () => {
  // A provider boundary can split the closing run: '``' + '`\n'. The delta's
  // first characters complete the line the cached tail left open, so skipping
  // them would keep the fence open and draw the closing line — and the prose
  // after it — inside the code block.
  const open = `\`\`\`log\n${Array.from({ length: 40 }, (_, index) => `line ${index} ${'x'.repeat(30)}`).join('\n')}\n`
  const key = 'split-close'

  assert.ok(parseOpenFenceTail(open, key))
  assert.ok(parseOpenFenceTail(`${open}\`\``, key))
  assert.equal(parseOpenFenceTail(`${open}\`\`\``, key), null, 'a close split from its last marker stayed open')

  assert.ok(parseOpenFenceTail(open, key))
  assert.ok(parseOpenFenceTail(`${open}\`\``, key))
  assert.equal(parseOpenFenceTail(`${open}\`\`\`\n`, key), null, 'a close split from its newline stayed open')

  assert.ok(parseOpenFenceTail(open, key))
  assert.ok(parseOpenFenceTail(`${open}\`\``, key))
  assert.equal(parseOpenFenceTail(`${open}\`\`\`\nThe end.\n`, key), null, 'the prose after a split close became code')
})

test('an opener line that is still arriving is not a fence yet', () => {
  // The info string could still grow (`ts` → `tsx`), so a code block rendered
  // from it would flicker its language label.
  assert.equal(parseOpenFenceTail('```ts'), null)
  assert.equal(parseOpenFenceTail('``'), null)
})

test('fence markers only close a fence of the same character and at least its length', () => {
  // A shorter backtick run inside a four-backtick fence is content, not a close.
  assert.deepEqual(parseOpenFenceTail('````md\n```ts\nconst a = 1\n'), {
    language: 'md',
    code: '```ts\nconst a = 1'
  })
  // A tilde fence ignores backtick lines entirely.
  assert.deepEqual(parseOpenFenceTail('~~~\n```\ncontent\n'), {
    language: undefined,
    code: '```\ncontent'
  })
  // A closing run must be followed only by whitespace.
  assert.deepEqual(parseOpenFenceTail('```ts\n``` not a close\n'), {
    language: 'ts',
    code: '``` not a close'
  })
})

test('an indented fence strips its own indentation from the content', () => {
  assert.deepEqual(parseOpenFenceTail('   ```ts\n   const a = 1\n  two spaces\n'), {
    language: 'ts',
    code: 'const a = 1\ntwo spaces'
  })
})

test('the info string keeps its first token, as react-markdown does', () => {
  assert.deepEqual(parseOpenFenceTail('```js title="app.js" {1,3}\nlet a\n'), {
    language: 'js',
    code: 'let a'
  })
  // A backtick fence's info string cannot contain a backtick: that line is an
  // inline code span, so the text below is not a fence.
  assert.equal(parseOpenFenceTail('```a`b\ncontent\n'), null)
})

test('a live tail that Markdown would re-parse whole is named as a fast path', () => {
  const fence = `\`\`\`log\n${'line of a streamed build log\n'.repeat(80)}`
  assert.equal(streamingTailFastPath(fence).kind, 'fence')
  assert.equal(streamingTailFastPath(`\`\`\`mermaid\n${'flowchart LR\n'.repeat(200)}`).kind, 'markdown')
  const table = ['| name | value |', '| --- | ---: |', ...Array.from({ length: 8 }, (_, index) => `| row ${index} | ${index} |`)].join('\n')
  assert.equal(streamingTailFastPath(table).kind, 'table')
  const indented = Array.from({ length: 80 }, (_, index) => `    const value${index} = ${index}`).join('\n')
  assert.equal(streamingTailFastPath(indented).kind, 'indented')
  const longIndented = Array.from({ length: 400 }, (_, index) => `    const value${index} = ${index}`).join('\n')
  const longPage = streamingTailFastPath(longIndented)
  assert.equal(longPage.kind, 'indented')
  if (longPage.kind === 'indented') {
    assert.ok(longPage.hiddenLines > 0)
    assert.ok(longPage.code.includes('const value399'))
    assert.ok(!longPage.code.includes('const value0 = 0'))
  }
  assert.equal(streamingTailFastPath('a short paragraph').kind, 'markdown')
})

test('a long indented code tail is literal code, not a document to re-parse', () => {
  const lines = Array.from({ length: 80 }, (_, index) => `    const value${index} = ${index}`)
  const text = `${lines.join('\n')}\n    const still`
  const block = indentedTailPage(text)
  assert.ok(block)
  assert.equal(block.hiddenLines, 0)
  assert.equal(block.code.split('\n')[0], 'const value0 = 0')
  assert.ok(block.code.endsWith('const still'))
  const grown = indentedTailPage(`${text} more`)
  assert.equal(grown?.code, `${block.code} more`)
  const nextLine = indentedTailPage(`${text} more\n    const next`)
  assert.equal(nextLine?.code, `${block.code} more\nconst next`)
  assert.equal(indentedTailPage('    short\n'), null)
  assert.equal(indentedTailPage(`${lines.join('\n')}\nnot code`), null)
  assert.equal(
    indentedTailPage(`${'    kept line of code\n'.repeat(80)}`)?.code.split('\n')[79],
    'kept line of code'
  )
  // A long block is only its last page, and says how much came before it.
  const long = indentedTailPage(Array.from({ length: 400 }, (_, index) => `    const v${index}`).join('\n'))
  assert.ok(long)
  assert.equal(long.hiddenLines, 280)
  assert.equal(long.code.split('\n').length, 120)
  assert.ok(long.code.startsWith('const v280'))
})

test('indented pages count blank lines and validate even the hidden prefix', () => {
  const page = '\tconst value = 1\n'.repeat(120)
  const expected = { code: 'const value = 1\n'.repeat(120).trimEnd(), hiddenLines: 2 }
  assert.deepEqual(indentedTailPage('\n    hidden\n' + page), expected)
  assert.deepEqual(indentedTailPage('\n    hidden\n' + page.trimEnd()), expected)
  assert.equal(indentedTailPage('   invalid\n' + page), null)
  assert.equal(indentedTailPage('\n'.repeat(2000)), null)
})

test('an open table tail keeps finished rows out of the live row', () => {
  const lines = ['| name | value |', '| --- | ---: |']
  for (let index = 0; index < 20; index += 1) lines.push(`| row ${index} | ${index} |`)
  const text = `${lines.join('\n')}\n| still`
  const table = parseOpenTableTail(text)
  assert.ok(table)
  assert.deepEqual(table.header, ['name', 'value'])
  assert.deepEqual(table.aligns, ['left', 'right'])
  assert.equal(table.rows.length, 20)
  assert.deepEqual(table.rows[19], ['row 19', '19'])
  // A live row is padded to the header's width, as GFM pads it.
  assert.deepEqual(table.live, ['still', ''])
  const grown = parseOpenTableTail(`${text} here`)
  assert.equal(grown?.rows.length, table.rows.length)
  assert.equal(grown?.rows, table.rows, 'a longer live cell must not rebuild the finished rows')
  assert.deepEqual(grown?.rows[0], table.rows[0])
  assert.deepEqual(grown?.live, ['still here', ''])
  const next = parseOpenTableTail(`${text} here\n| row 20 | 20`)
  assert.equal(next?.rows.length, 21)
  assert.deepEqual(next?.rows[20], ['still here', ''])
  assert.equal(next?.rows[0], table.rows[0])
  assert.deepEqual(next?.live, ['row 20', '20'])
  assert.equal(parseOpenTableTail('See the table:\n| a | b |\n| --- | --- |\n| 1 | 2 |\n'), null)
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |'), null)
  assert.equal(parseOpenTableTail('| a \\| b | c |\n| --- | --- |\n| 1 | 2 |\n'), null)
})

test('a table fast path refuses the shapes GFM would not draw as a table', () => {
  // The separator row's width is the header's: otherwise the text is not a
  // table at all (GFM keeps it a paragraph).
  assert.equal(parseOpenTableTail('| a | b | c |\n| --- | --- |\n| 1 | 2 | 3 |\n'), null)
  // A line that opens another block ends the table instead of becoming a cell.
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |\n| 1 | 2 |\n# heading'), null)
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |\n| 1 | 2 |\n- item'), null)
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |\n| 1 | 2 |\n> quote'), null)
  // Inline markup and entities are Markdown's to read; the fast path draws text.
  assert.equal(parseOpenTableTail('| **a** | b |\n| --- | --- |\n| 1 | 2 |\n'), null)
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |\n| 1 | _em_ |\n'), null)
  assert.equal(parseOpenTableTail('| a &amp; b | c |\n| --- | --- |\n| 1 | 2 |\n'), null)
  assert.equal(parseOpenTableTail('| a | b |\n| --- | --- |\n| [link](https://x.y) | 2 |\n'), null)
  // A row is padded to the header's width, as GFM pads it.
  const padded = parseOpenTableTail('| a | b |\n| --- | --- |\n| 1 |')
  assert.deepEqual(padded?.live, ['1', ''])
})

test('a table keeps no parse for a different string of the same length', () => {
  const rows = Array.from({ length: 10 }, (_, index) => `| ${index} | ok |`)
  const first = ['| id | status |', '| --- | --- |', ...rows].join('\n')
  const second = first.replace('| 0 | ok |', '| 0 | NO |')
  assert.equal(first.length, second.length)
  assert.deepEqual(parseOpenTableTail(first)?.rows[0], ['0', 'ok'])
  assert.deepEqual(parseOpenTableTail(second)?.rows[0], ['0', 'NO'])
  // And an open fence re-reads a tail that was replaced, not extended.
  assert.equal(parseOpenFenceTail('```ts\naaaaaaaaaaaaaaaaaaaa')?.code, 'aaaaaaaaaaaaaaaaaaaa')
  assert.equal(parseOpenFenceTail('```ts\nbbbbbbbbbbbbbbbbbbbb')?.code, 'bbbbbbbbbbbbbbbbbbbb')
})

test('two live tails each keep their own parse', () => {
  const table = (tag: string): string =>
    `| id | ${tag} |\n| --- | --- |\n| 0 | ${tag}0 |\n| 1 | ${tag}1`
  const firstA = parseOpenTableTail(table('a'), 'tail-a')
  const firstB = parseOpenTableTail(table('b'), 'tail-b')
  assert.ok(firstA && firstB)
  // Both tails grow between each other's frames. Each one's finished rows must
  // be the arrays it already had; a single shared cache was cleared by the
  // other tail's call, so every frame re-split every row from the start.
  const grownA = parseOpenTableTail(`${table('a')} more`, 'tail-a')
  const grownB = parseOpenTableTail(`${table('b')} more`, 'tail-b')
  assert.equal(grownA?.rows, firstA.rows, 'the first tail lost its rows')
  assert.equal(grownB?.rows, firstB.rows, 'the second tail lost its rows')
  assert.deepEqual(grownA?.live, ['1', 'a1 more'])
  assert.deepEqual(grownB?.live, ['1', 'b1 more'])
  // Open fences are keyed the same way.
  const log = '```log\nline a\n'
  const script = '~~~js\nline b\n'
  parseOpenFenceTail(log, 'fence-a')
  parseOpenFenceTail(script, 'fence-b')
  assert.deepEqual(parseOpenFenceTail(`${log}more\n`, 'fence-a'), { language: 'log', code: 'line a\nmore' })
  assert.deepEqual(parseOpenFenceTail(`${script}more\n`, 'fence-b'), { language: 'js', code: 'line b\nmore' })
})

test('only a bounded number of live tails keeps a parse', () => {
  const table = (tag: string): string => `| id | ${tag} |\n| --- | --- |\n| 0 | ${tag}0`
  const first = parseOpenTableTail(table('k0'), 'bound-k0')
  assert.ok(first)
  for (let index = 1; index < 8; index += 1) {
    assert.ok(parseOpenTableTail(table(`k${index}`), `bound-k${index}`), `tail ${index} did not parse`)
  }
  // A ninth live tail is one too many: the oldest entry is dropped, so the
  // first tail is read from scratch instead of being extended.
  assert.ok(parseOpenTableTail(table('k8'), 'bound-k8'))
  const regrown = parseOpenTableTail(`${table('k0')} more`, 'bound-k0')
  assert.deepEqual(regrown?.live, ['0', 'k00 more'])
  assert.notEqual(regrown?.rows, first.rows, 'the evicted tail was still served from the cache')
})

test('a table fast path stops extending when its live row turns into Markdown', () => {
  const head = '| a | b |\n| --- | --- |'
  const plain = parseOpenTableTail(`${head}\n| 1 | 2`, 'markup-ok')
  assert.ok(plain)
  // Literal text still extends, and the finished rows are the ones it had.
  const grown = parseOpenTableTail(`${head}\n| 1 | 2 more`, 'markup-ok')
  assert.equal(grown?.rows, plain.rows)
  assert.deepEqual(grown?.live, ['1', '2 more'])

  // A cell that gains emphasis, a code span, an entity, a link or an escaped
  // pipe is Markdown's to read. The fresh parse refuses the whole tail; the
  // incremental path used to split and draw it as literal cells, so a streamed
  // table showed `**bold**` and turned bold the moment the block settled.
  const refuses = (key: string, line: string): void => {
    assert.ok(parseOpenTableTail(`${head}\n| 1 | 2`, key), `${key} did not parse as a table`)
    assert.equal(parseOpenTableTail(`${head}\n${line}`, key), null, `${key} was drawn as literal cells`)
  }
  refuses('markup-bold', '| 1 | 2 **bold**')
  refuses('markup-code', '| 1 | 2 `code`')
  refuses('markup-entity', '| 1 | 2 &amp;')
  refuses('markup-link', '| 1 | 2 [link](https://x.y)')
  refuses('markup-pipe', '| 1 | 2 \\| 3')

  // The same when the growing cell completes into a row of its own.
  assert.ok(parseOpenTableTail(`${head}\n| 1 | 2`, 'markup-finished'))
  assert.equal(parseOpenTableTail(`${head}\n| 1 | 2 **bold**\n| 3 | 4 |`, 'markup-finished'), null)
})

test('a table fast path refuses GFM autolinks and backslash escapes', () => {
  const head = '| a | b |\n| --- | --- |'
  // remark-gfm turns a bare www./e-mail literal into a link and consumes a
  // backslash escape, so a cell that carries either is Markdown's to read: the
  // fast path would draw the URL as text and the backslash as a character, and
  // both would change shape when the block settled.
  const refused = (key: string, cell: string): void => {
    assert.equal(parseOpenTableTail(`${head}\n| 1 | ${cell}`, key), null, `${key} was drawn as literal text`)
  }
  refused('autolink-www', 'www.example.com')
  refused('autolink-email', 'me@example.com')
  refused('escape-dot', '2\\.0')
  refused('escape-pipe', 'a \\| b')

  // The incremental path refuses them the same way: a streamed cell must not
  // show plain text for one frame and turn into a link when it ends.
  const grown = (key: string, cell: string): void => {
    assert.ok(parseOpenTableTail(`${head}\n| 1 | 2`, key), `${key} did not parse as a table`)
    assert.equal(parseOpenTableTail(`${head}\n| 1 | ${cell}`, key), null, `${key} was drawn as literal text`)
  }
  grown('grow-www', '2 www.example.com')
  grown('grow-email', '2 me@example.com')
  grown('grow-escape', '2 \\.0')

  // A cell that only looks like a word still parses: the refusal is about what
  // GFM reads, not about the letters.
  assert.ok(parseOpenTableTail(`${head}\n| 1 | www dot`, 'plain-www'))
  assert.ok(parseOpenTableTail(`${head}\n| 1 | a@b`, 'plain-at'))
})

test('a tight list leaves only the item still being written in the tail', () => {
  const items = Array.from({ length: 40 }, (_, index) => `- item ${index} ${'word '.repeat(12).trim()}`)
  const text = `${items.join('\n')}\n`
  const split = splitStreamingMarkdown(`${text}- still`)
  assert.equal(joined(split), `${text}- still`)
  assert.ok(split.blocks.length > 0)
  assert.ok(split.tail.startsWith('- item 39') || split.tail.startsWith('- still'))
  assert.ok(split.tail.length < text.length / 4, `tail was ${split.tail.length} of ${text.length}`)
  // Committed items stay put when the live item grows.
  const grown = appendStreamingMarkdown(split, ' growing')
  assert.deepEqual(grown.blocks.slice(0, split.blocks.length), split.blocks)
  assert.equal(joined(grown), `${text}- still growing`)
})

test('an ordered list is never cut, because its numbers depend on where it started', () => {
  // Models write `1.` for every item often enough that a chunk starting at the
  // next item restarted the list at 1 mid-answer. Whole list, one tail.
  const items = Array.from({ length: 40 }, (_, index) => `1. item ${index} ${'word '.repeat(12).trim()}`)
  const text = `${items.join('\n')}\n1. still`
  const split = splitStreamingMarkdown(text)
  assert.equal(joined(split), text)
  assert.ok(!split.blocks.join('').includes('1. item'))
})

test('a nested item is not cut out of the list that holds it', () => {
  const list = ['- parent', '  - child a', '  - child b', '  - child c', '  - child d']
  // Two paragraphs so the document is long enough to be split at all.
  const text = `${paragraph('Intro')}${paragraph('Intro again')}${list.join('\n')}\n  - child e`
  const split = splitStreamingMarkdown(text)
  assert.equal(joined(split), text)
  // A chunk of its own has no parent, so the item would render at the top
  // level; a nested item stays where its indentation means something.
  assert.ok(split.tail.startsWith('- parent'), `tail was ${JSON.stringify(split.tail.slice(0, 40))}`)
})

test('a live-tail cache keeps bounded samples, never the whole block', () => {
  clearTailCaches()
  const logLine = 'a line of a streamed build log\n'
  const fence = `\`\`\`log\n${logLine.repeat(Math.ceil(1_200_000 / logLine.length))}`
  assert.ok(parseOpenFenceTail(fence, 'bounded-fence'))
  const indented = `${'    const value = read()\n'.repeat(60_000)}    still`
  assert.ok(indentedTailPage(indented, 'bounded-indented'))

  const stats = getStreamingTailCacheStats()
  assert.equal(stats.slots, 2)
  // A megabyte of block leaves its samples: head, middle, end and last-line
  // head are all the cache keeps. The entry count was bounded before this;
  // the entry itself was the whole tail, so eight settled blocks kept their
  // full text alive after the conversation was closed.
  assert.ok(stats.sampleChars < 1024, `a ${fence.length}-char fence kept ${stats.sampleChars} chars`)
  // The indented shape's parse is its last page, which is what it draws.
  assert.ok(stats.pageChars < 4096, `the page kept ${stats.pageChars} chars`)
})

test('releaseTailCache drops every shape kept for one block', () => {
  clearTailCaches()
  const key = 'release-me'
  const table = '| id | value |\n| --- | --- |\n| 0 | zero |\n| 1 | one'
  const first = parseOpenTableTail(table, key)
  assert.ok(first)
  assert.ok(parseOpenFenceTail('```ts\nconst a = 1\n', key))
  assert.ok(indentedTailPage(`    ${'value\n    '.repeat(140)}last`, key))
  assert.equal(getStreamingTailCacheStats().slots, 3)

  releaseTailCache(key)
  assert.equal(getStreamingTailCacheStats().slots, 0)
  // The dropped parse cannot be extended: the same key reads the block again.
  const regrown = parseOpenTableTail(`${table} more`, key)
  assert.deepEqual(regrown?.live, ['1', 'one more'])
  assert.notEqual(regrown?.rows, first.rows)
})

test('streaming markdown does not prematurely split a loose list on a partial next marker', () => {
  const before = `${paragraph('Intro')}1. ${'first list item '.repeat(80).trim()}\n\n`
  // Next item starts arriving one character at a time ("2", then ".", then " second").
  let split = splitStreamingMarkdown(before + '2')
  assert.equal(joined(split), before + '2')
  assert.ok(!split.blocks.join('').includes('first list item'), 'bare digit after blank line must not close the list')

  split = appendStreamingMarkdown(split, '.')
  assert.ok(!split.blocks.join('').includes('first list item'), 'incomplete ordered marker must not close the list')

  split = appendStreamingMarkdown(split, ' second item\n\n' + paragraph('Outro'))
  assert.equal(joined(split), before + '2. second item\n\n' + paragraph('Outro'))
  const stable = split.blocks.join('')
  assert.ok(!stable.includes('first list item') || stable.includes('2. second item'))
})

test('inline triple-backtick code spans never invert fenced code block state in scanStreamingMarkdown', () => {
  const inlineCodeLine = '```inline``` text explaining the snippet.\n\n'
  const realCodeBlock = `\`\`\`\n${'const x = 1\n\n'.repeat(55)}\`\`\`\n\n`
  const doc = paragraph('Intro') + inlineCodeLine + realCodeBlock + paragraph('Outro')

  const assertFencesIntact = (split: StreamingMarkdownSplit, label: string) => {
    assert.equal(joined(split), doc, label)
    assert.ok(split.blocks.length > 0, `${label}: expected committed blocks`)
    for (const block of split.blocks) {
      // Count real fence lines (excluding inline backtick spans whose info string has a backtick).
      const realFenceLines = block
        .split('\n')
        .filter((line) => {
          const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
          return Boolean(m && !(m[1][0] === '`' && m[2].includes('`')))
        })
      assert.equal(realFenceLines.length % 2, 0, `${label}: real code block was split across chunk boundary`)
    }
  }

  assertFencesIntact(splitStreamingMarkdown(doc), 'whole-document split')

  let incremental: StreamingMarkdownSplit = { blocks: [], tail: '' }
  for (let offset = 0; offset < doc.length; offset += 29) {
    incremental = appendStreamingMarkdown(incremental, doc.slice(offset, offset + 29))
  }
  assertFencesIntact(incremental, 'incremental append')
})

test('open-table fast path rejects block starts and non-pipe prose across fresh, multi-line, and live extension paths', () => {
  clearTailCaches()
  const base = '| a | b |\n| --- | --- |\n| 1 | 2 |\n'

  // Streaming a heading or plain prose right after a table without a blank line
  // must return null at EVERY delta (including a single `#` or first word).
  const keyHeading = 'table-after-heading'
  assert.ok(parseOpenTableTail(base, keyHeading))
  assert.equal(parseOpenTableTail(`${base}#`, keyHeading), null, 'single # must not parse as a table row')
  assert.equal(parseOpenTableTail(`${base}##`, keyHeading), null)
  assert.equal(parseOpenTableTail(`${base}## Next Heading`, keyHeading), null)
  assert.equal(parseOpenTableTail(`${base}## Next Heading\n`, keyHeading), null)

  const keyProse = 'table-after-prose'
  assert.ok(parseOpenTableTail(base, keyProse))
  assert.equal(parseOpenTableTail(`${base}Here`, keyProse), null, 'plain prose without | must not parse as a table row')
  assert.equal(parseOpenTableTail(`${base}Here is prose`, keyProse), null)
  assert.equal(parseOpenTableTail(`${base}Here is prose\n`, keyProse), null)

  // Block starts that ALSO contain a pipe must be rejected on both completed and live lines.
  const blockWithPipeLines = [
    '## Section A | B',
    '- item a | b',
    '> quote a | b',
    '1. ordered a | b'
  ]
  for (const line of blockWithPipeLines) {
    // Fresh parse (live and completed)
    assert.equal(parseOpenTableTail(`${base}${line}`, `fresh-live-${line}`), null, `fresh live rejected: ${line}`)
    assert.equal(parseOpenTableTail(`${base}${line}\n`, `fresh-done-${line}`), null, `fresh done rejected: ${line}`)
    assert.equal(parseOpenTableTail(`${base}${line}\n| 3 | 4 |\n`, `fresh-mid-${line}`), null, `fresh mid rejected: ${line}`)

    // Incremental extension from a newline-terminated table (tableLinesFrom)
    const kInc = `inc-${line}`
    assert.ok(parseOpenTableTail(base, kInc))
    assert.equal(parseOpenTableTail(`${base}${line}`, kInc), null, `tableLinesFrom live rejected: ${line}`)
    assert.ok(parseOpenTableTail(base, `${kInc}-done`))
    assert.equal(parseOpenTableTail(`${base}${line}\n| 3 | 4 |`, `${kInc}-done`), null, `tableLinesFrom complete rejected: ${line}`)

    // Incremental extension from a non-newline-terminated whitespace line (extendOpenTable live & finished)
    const kSpace = `space-${line}`
    assert.ok(parseOpenTableTail(`${base} `, kSpace))
    assert.equal(parseOpenTableTail(`${base} ${line}`, kSpace), null, `extendOpenTable live rejected: ${line}`)
    assert.ok(parseOpenTableTail(`${base} `, `${kSpace}-done`))
    assert.equal(parseOpenTableTail(`${base} ${line}\n`, `${kSpace}-done`), null, `extendOpenTable finished rejected: ${line}`)
  }

  // Whitespace-only live line after a finished row produces live: null on both fresh and extended parses,
  // and closing it with a newline (blank line) ends the table.
  const kBlank = 'table-blank-space'
  const withSpace = parseOpenTableTail(`${base}  `, kBlank)
  assert.ok(withSpace)
  assert.equal(withSpace.live, null)
  assert.equal(parseOpenTableTail(`${base}  \n`, kBlank), null)
})

test('appendStreamingMarkdown and indentedTailPage incremental paths match fresh parses across long tails and partial indents', () => {
  // Long open fence (> 12KB) streamed in small deltas matches whole-document split
  const fenceLines = ['Intro paragraph.\n\n```ts\n']
  for (let i = 0; i < 200; i += 1) {
    fenceLines.push(`const item_${i} = compute(${i});\n`)
  }
  const fenceDoc = fenceLines.join('')
  let split = splitStreamingMarkdown('')
  for (let i = 0; i < fenceDoc.length; i += 37) {
    split = appendStreamingMarkdown(split, fenceDoc.slice(i, i + 37))
  }
  assert.deepEqual(split, splitStreamingMarkdown(fenceDoc))

  // Long ordered list (> 12KB) streamed in small deltas matches whole-document split
  const listLines = ['Steps:\n\n']
  for (let i = 0; i < 180; i += 1) {
    listLines.push(`${i + 1}. Validate stage ${i} invariants across all workers.\n`)
  }
  const listDoc = listLines.join('')
  split = splitStreamingMarkdown('')
  for (let i = 0; i < listDoc.length; i += 29) {
    split = appendStreamingMarkdown(split, listDoc.slice(i, i + 29))
  }
  assert.deepEqual(split, splitStreamingMarkdown(listDoc))

  // Indented code block > 120 lines with blank lines and partial '\n    ' indent boundaries
  clearTailCaches()
  const indentLines: string[] = []
  for (let i = 0; i < 160; i += 1) {
    if (i > 0 && i % 25 === 0) indentLines.push('\n')
    indentLines.push(`    line-${String(i).padStart(3, '0')}: payload value for worker ${i % 8}\n`)
  }
  const indentDoc = indentLines.join('')
  for (let i = 31; i <= indentDoc.length; i += 31) {
    const slice = indentDoc.slice(0, i)
    const inc = indentedTailPage(slice, 'inc-ind')
    const fresh = indentedTailPage(slice, `fresh-ind-${i}`)
    assert.deepEqual(inc, fresh, `indentedTailPage mismatch at offset ${i}`)
  }
})
