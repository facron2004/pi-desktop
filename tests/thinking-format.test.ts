import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import {
  THINKING_WRAP_MAX_CHARS,
  createThinkingSplitter,
  joinedThinkingLength,
  parseThinkingInline,
  splitThinkingParagraphs,
  thinkingInlinePlainText,
  thinkingPreview,
  wrapLongThinkingParagraph
} from '../src/renderer/src/lib/thinking-format'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('ordinary blank-line steps keep every character, including a single newline and its indent', () => {
  const first = 'Read the fixture before answering.\n  Keep the original line break.'
  const second = 'The read confirms the fixture.\n\nA later step keeps its own paragraph.'
  const paragraphs = splitThinkingParagraphs(`${first}\n\n${second}`)
  assert.equal(paragraphs.length, 3)
  assert.equal(paragraphs.join('\n\n'), [first, second].join('\n\n'))
  assert.deepEqual(paragraphs, [
    'Read the fixture before answering.\n  Keep the original line break.',
    'The read confirms the fixture.',
    'A later step keeps its own paragraph.'
  ])
})

test('a single huge run with no blank lines is broken into readable steps without losing a word', () => {
  const sentence =
    '先检查 RPC 客户端的分帧方式，确认 StringDecoder 没有把多字节字符拆坏，再对照 src/main/pi/rpc-client.ts 的实现验证边界条件是否一致。'
  const long = sentence.repeat(12) // ~1 300 characters, zero blank lines
  assert.ok(long.length > THINKING_WRAP_MAX_CHARS * 3)
  const chunks = wrapLongThinkingParagraph(long)
  assert.ok(chunks.length >= 4, `expected several steps, got ${chunks.length}`)
  assert.equal(chunks.join(''), long, 'soft wrap never drops or alters characters of a Chinese paragraph')
  for (const chunk of chunks) {
    assert.ok(chunk.length <= THINKING_WRAP_MAX_CHARS, `chunk stays bounded (${chunk.length})`)
    assert.ok(chunk.length >= 100, `chunk is not a tiny fragment (${chunk.length})`)
  }
})

test('soft wrap does not mistake file extensions or decimals for sentence ends', () => {
  const unit =
    'Check src/main/pi/rpc-client.ts and version 3.14 carefully before editing the splitter because the framing contract is subtle and fragile. '
  const paragraph = unit.repeat(6).trim()
  const chunks = wrapLongThinkingParagraph(paragraph)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.equal(/[\d]/.test(chunk.at(-1) ?? '') && chunk.endsWith('.'), false)
    assert.equal(chunk.endsWith('rpc'), false, 'a dot inside a filename never splits the filename')
  }
  assert.equal(chunks.join(' '), paragraph)
})

test('soft wrapping is prefix-stable: streamed deltas never re-wrap a step already drawn', () => {
  const text =
    '第一段先看主进程的窗口销毁检查，确保 sendToWindow 在窗口关闭后不再触碰 webContents，避免 "Object has been destroyed" 把主进程打挂。' +
    '接着看渲染进程的 reducer，确认 tool_execution_update 的 partialResult 是替换而不是追加，否则输出会重复一整段。\n\n' +
    Array.from({ length: 16 }, (_, i) =>
      `第 ${i + 1} 步：核对 \`rpc-client.ts\` 的第 ${i + 10} 行与测试覆盖情况，` + '确认边界行为与文档一致。'
    ).join('') +
    ' Finally, run the typecheck and the focused unit tests to be sure nothing regressed in the process.'

  const full = splitThinkingParagraphs(text)
  assert.ok(full.length > 3, 'the long fixture splits into multiple steps')
  for (let cut = 1; cut <= text.length; cut += 7) {
    const partial = splitThinkingParagraphs(text.slice(0, cut))
    // Every completed step (all but the still-growing last one) must be
    // identical to the same-position step of the finished text.
    for (let index = 0; index < partial.length - 1; index += 1) {
      assert.equal(
        partial[index],
        full[index],
        `step ${index} changed when text grew past ${cut} characters`
      )
    }
  }
})

test('inline parsing renders code, bold and strike while keeping plain text and newlines intact', () => {
  const plain = 'Read the fixture before answering.\n  Keep `note.txt` and **this label** in mind.'
  const tokens = parseThinkingInline(plain)
  assert.equal(
    thinkingInlinePlainText(tokens),
    'Read the fixture before answering.\n  Keep note.txt and this label in mind.'
  )
  assert.ok(tokens.some((token) => token.type === 'code' && token.text === 'note.txt'))
  const strong = tokens.find((token) => token.type === 'strong')
  assert.ok(strong && strong.type === 'strong')
  assert.equal(thinkingInlinePlainText(strong.children), 'this label')

  const nested = parseThinkingInline('打开 **读一下 `src/main/pi/rpc-client.ts` 文件** 再决定')
  assert.equal(thinkingInlinePlainText(nested), '打开 读一下 src/main/pi/rpc-client.ts 文件 再决定')
  const nestedStrong = nested.find((token) => token.type === 'strong')
  assert.ok(
    nestedStrong &&
      nestedStrong.type === 'strong' &&
      nestedStrong.children.some((token) => token.type === 'code' && token.text === 'src/main/pi/rpc-client.ts')
  )

  const strike = parseThinkingInline('先用 ~~旧方案~~ 再换新的')
  assert.ok(strike.some((token) => token.type === 'del'))
})

test('inline parsing never mangles identifiers, globs, multiplication or half-arrived markers', () => {
  const literalSamples = [
    '检查 snake_case_name 和 foo_bar_baz 的命名',
    '运行 *.ts 与 a * b * c 的匹配',
    '2 ** 3 ** 2 是指数运算',
    '还没写完的 **加粗标记 和 `code 片段在流式中途原样保留',
    '跨行 `code\n不应成行内代码` 保持原样'
  ]
  for (const sample of literalSamples) {
    assert.equal(thinkingInlinePlainText(parseThinkingInline(sample)), sample, sample)
  }
})

test('thinkingPreview shows the newest tail on one line and stays O(1) on huge earlier parts', () => {
  const parts = [
    'Earlier context that should not dominate the preview line.',
    '正在分析 **StringDecoder** 与 `\\n` 分帧\n  确认 U+2028 不会被当成换行。'
  ]
  const preview = thinkingPreview(parts)
  assert.equal(preview, '正在分析 StringDecoder 与 \\n 分帧 确认 U+2028 不会被当成换行。')

  assert.equal(thinkingPreview([]), '')
  assert.equal(thinkingPreview(['   ', '\n\n']), '')
  assert.equal(thinkingPreview(['第一句完整内容', '   \n']), '第一句完整内容')

  const hugeHead = 'old '.repeat(50_000)
  const longTail = 'abcdefghij '.repeat(40)
  const tailed = thinkingPreview([hugeHead, longTail], 80)
  assert.ok(tailed.length <= 80)
  assert.ok(tailed.startsWith('…'))
  assert.ok(longTail.trim().endsWith(tailed.slice(1)), 'the preview ends at the newest words')
  const alpha = tailed.slice(1)
  assert.ok(!alpha.startsWith(' '), 'latin preview does not open with a dangling space')
})

test('the incremental splitter draws exactly what a fresh split of the revealed prefix draws, at every budget', () => {
  const softWrapSentence = '软折行的长段落由这一句话反复构成，中间没有任何空行，用来确认软折行在流式推进时不会回卷，已画出的步骤也永远不变化。'
  const parts = [
    '先看主进程：sendToWindow 在窗口销毁后不能再碰 webContents，避免 "Object has been destroyed"。\n\n再核对 reducer：partialResult 是替换不是追加。',
    `\n${softWrapSentence.repeat(8)}`,
    '  \n  开头有缩进和空行的最后一段，带着 `code` 与 **加粗**，结尾没有句号'
  ]
  const joined = parts.join('\n\n')
  assert.ok(joined.length > THINKING_WRAP_MAX_CHARS * 2, 'the fixture needs a soft-wrapped paragraph')

  const splitter = createThinkingSplitter()
  for (let budget = 0; budget <= joined.length; budget += 1) {
    assert.deepEqual(
      splitter.advance(parts, budget),
      splitThinkingParagraphs(joined.slice(0, budget)),
      `steps differ from a fresh split at budget ${budget}`
    )
  }

  // Part-boundary newlines and separators that straddle the join are the other
  // half of the same rule: the join's own `\n\n` can only close a block, and a
  // block cut before a separator never re-opens.
  const straddling = ['A\n', '\nB', '', 'C\n\n', '\n\nD\n', 'E']
  const straddled = straddling.join('\n\n')
  const boundarySplitter = createThinkingSplitter()
  for (let budget = 0; budget <= straddled.length; budget += 1) {
    assert.deepEqual(
      boundarySplitter.advance(straddling, budget),
      splitThinkingParagraphs(straddled.slice(0, budget)),
      `straddling steps differ at budget ${budget}`
    )
  }
})

test('a stretch that grows across parts keeps every frozen step and ends equal to one fresh split', () => {
  const fullParts = [
    '第一部分：先把窗口销毁的检查补齐，isDestroyed 的判断要在每次访问 webContents 之前完成。\n  跨行的两句话也要保住。',
    '第二部分是一个没有空行的长段，用来确认软折行的游标在流式推进时不会回卷：这句话会被反复填充直到超过软折行的上限，而已经被画出来的步骤永远不能变化。'.repeat(
      4
    ),
    '\n\n第三部分以分隔线开头。\n\n第四段。'
  ]
  const joined = fullParts.join('\n\n')
  const splitter = createThinkingSplitter()
  const frozen: string[] = []

  // Parts arrive one by one while the cursor chases the text: the store already
  // holds later parts, so `parts` grows by appending a part whose characters
  // the budget has not reached yet.
  const grown: string[] = [fullParts[0]]
  for (let budget = 0; budget <= joined.length; budget += 31) {
    const nextIndex = grown.length
    if (nextIndex < fullParts.length && budget >= joinedThinkingLength(grown) + 2) {
      grown.push(fullParts[nextIndex])
    }
    const steps = splitter.advance(grown, Math.min(budget, joinedThinkingLength(grown)))
    for (let index = 0; index < steps.length - 1; index += 1) {
      if (index < frozen.length) {
        assert.equal(steps[index], frozen[index], `frozen step ${index} changed while the stretch grew`)
      } else {
        frozen[index] = steps[index]
      }
    }
    assert.ok(steps.length >= frozen.length, 'steps never shrink while the stretch grows')
  }
  assert.deepEqual(splitter.advance(fullParts, joinedThinkingLength(fullParts)), splitThinkingParagraphs(joined))
})

test('a replaced or shrunken part restarts the split instead of trusting a stale prefix', () => {
  const long = '一个会被软折行反复切分的长句子，用于制造足够多的已冻结步骤。'.repeat(60)
  const splitter = createThinkingSplitter()
  const first = splitter.advance([long], long.length)
  assert.ok(first.length > 3, 'the fixture needs several frozen steps')

  const replaced = long.slice(0, 40) + '改写后的内容。' + long.slice(52)
  assert.deepEqual(splitter.advance([replaced], replaced.length), splitThinkingParagraphs(replaced))

  const shorter = long.slice(0, long.length / 2)
  assert.deepEqual(splitter.advance([shorter], shorter.length), splitThinkingParagraphs(shorter))

  const resplitter = createThinkingSplitter()
  resplitter.advance([], 0)
  assert.deepEqual(resplitter.advance(['', 'A', ''], 10), splitThinkingParagraphs('A'))
})

test('the reveal cut never bisects a surrogate pair and advancing twice answers the same steps', () => {
  const text = ('思考到一半的 🎯🎯 目标与 `token` 的取舍，还有多组 🌟🌟 标记需要逐个确认再继续推进，句子之间靠句号分隔。').repeat(8)
  const splitter = createThinkingSplitter()
  for (let budget = 1; budget < text.length; budget += 1) {
    const steps = splitter.advance([text], budget)
    const last = steps.at(-1) ?? ''
    const code = last.length > 0 ? last.charCodeAt(last.length - 1) : 0
    assert.ok(
      !(code >= 0xd800 && code <= 0xdbff),
      `the step shown at budget ${budget} ends on a lone high surrogate`
    )
  }
  const final = splitter.advance([text], text.length)
  assert.deepEqual(final, splitThinkingParagraphs(text))
  assert.deepEqual(splitter.advance([text], text.length), final, 'advancing again with nothing new changes nothing')
})

test('ThinkingBlock wires the reveal cursor, incremental splitter, scroll-follow and preview outside its head', () => {
  const item = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(item, /useThinkingReveal\(joinedThinkingLength\(parts\), open, Boolean\(streaming\)\)/)
  assert.match(item, /splitterRef\.current \?\?= createThinkingSplitter\(\)/)
  assert.match(item, /splitter\.advance\(parts, revealLength\)/)
  assert.match(item, /if \(!bodyMounted\) return \[\]/)
  assert.match(item, /open \? '' : thinkingPreview\(parts\)/)
  assert.match(item, /const disclosureKey = `thinking-\$\{rowId\}`/)
  assert.match(item, /className="thinking__text"/)
  assert.match(item, /stickToBottomRef\.current = body\.scrollHeight - body\.scrollTop - body\.clientHeight < 48/)

  // The disclosure button's own text stays exactly the label and its one caret:
  // the preview is a sibling after the button, not a child of it.
  const headStart = item.indexOf('className="thinking__head"')
  const headEnd = item.indexOf('</button>', headStart)
  const previewAt = item.indexOf('className="thinking__preview"')
  assert.ok(headStart !== -1 && headEnd !== -1 && previewAt > headEnd, 'preview lives outside the head button')
  const headMarkup = item.slice(headStart, headEnd)
  assert.match(headMarkup, /thinking__title/)
  assert.doesNotMatch(headMarkup, /thinking__preview/)

  const hook = read('src/renderer/src/hooks/useThinkingReveal.ts')
  assert.match(hook, /advanceReveal\(/)
  assert.match(hook, /useReducedMotion\(\)/)
  assert.match(hook, /if \(!active \|\| reduceMotion\) return length/)
  assert.match(hook, /return Math\.max\(0, Math\.min\(cursor, length\)\)/)
})

test('thinking styles keep the compact paragraph rhythm, gutter rule and ellipsis preview', () => {
  const css = read('src/renderer/src/styles/global.css')
  const blockOf = (selector: string) => {
    const start = css.indexOf(`${selector} {`)
    assert.ok(start !== -1, `${selector} block exists`)
    return css.slice(start, css.indexOf('}', start))
  }
  const body = blockOf('.thinking__body')
  assert.match(body, /border-left: 2px solid var\(--border-default\);/)
  assert.match(body, /gap: var\(--sp-3\);/)
  assert.match(body, /overflow: auto;/)
  const text = blockOf('.thinking__text')
  assert.match(text, /margin: 0;/)
  assert.match(text, /white-space: pre-wrap;/)
  const preview = blockOf('.thinking__preview')
  assert.match(preview, /text-overflow: ellipsis;/)
  assert.match(preview, /white-space: nowrap;/)
  assert.match(preview, /min-width: 0;/)
  assert.match(blockOf('.thinking__code'), /font-family: var\(--font-mono\);/)
  assert.match(blockOf('.thinking__strong'), /color: var\(--text-secondary\);/)
})

test('createThinkingSplitter matches splitThinkingParagraphs when punctuation lands right at wrapStart + THINKING_WRAP_MAX_CHARS', () => {
  // Place punctuation at index 300 (wrapStart + THINKING_WRAP_MAX_CHARS) followed
  // by leading whitespace before the next chunk, across multiple punctuation types.
  for (const [label, punct, sep] of [
    ['period + single space', '.', ' '],
    ['exclamation + multiple spaces', '!', '   '],
    ['comma + space', ',', ' '],
    ['fullwidth comma + newline', '，', '\n ']
  ] as const) {
    const first = 'a'.repeat(THINKING_WRAP_MAX_CHARS) + punct
    const second = 'b'.repeat(THINKING_WRAP_MAX_CHARS) + '!'
    const third = 'c'.repeat(180) + '.'
    const text = `${first}${sep}${second} ${third}`
    const splitter = createThinkingSplitter()
    for (let budget = 0; budget <= text.length; budget += 1) {
      assert.deepEqual(
        splitter.advance([text], budget),
        splitThinkingParagraphs(text.slice(0, budget)),
        `${label}: diverged from splitThinkingParagraphs at budget ${budget}`
      )
    }
  }
})
