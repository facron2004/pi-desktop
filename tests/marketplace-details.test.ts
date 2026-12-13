import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detailKeywords,
  insideNames,
  readmeExcerpt
} from '../src/renderer/src/lib/marketplace-details'

test('keywords drop npm discovery words and keep the package\'s own, once', () => {
  const keywords = detailKeywords([
    'pi-package',
    'pi',
    'Web-Search',
    'web-search',
    'fetch',
    'PI-CODING-AGENT',
    'scraping'
  ])
  assert.deepEqual(keywords, ['Web-Search', 'fetch', 'scraping'])
  assert.equal(detailKeywords(Array.from({ length: 20 }, (_, i) => `k${i}`), 4).length, 4)
})

test('a manifest path becomes the name inside it', () => {
  assert.deepEqual(
    insideNames(['./skills/research', './skills/writing/', 'dist', '.', './skills//ops/']),
    ['research', 'writing', 'dist', 'ops']
  )
  assert.deepEqual(insideNames(['./dist', 'dist']), ['dist'])
  assert.deepEqual(insideNames(Array.from({ length: 12 }, (_, i) => `./ext/${i}`), 3), ['0', '1', '2'])
})

test('a README preview loses its badges and pictures, not its sentence', () => {
  const readme = [
    '# pi-web-access',
    '',
    '[![npm](https://img.shields.io/npm/v/x.svg)](https://npmjs.com/x) [![build](https://img.shields.io/badge.svg)](https://ci)',
    '',
    '<p align="center"><img src="https://example.com/hero.png"></p>',
    '',
    'Web search for Pi, with a [link](https://example.com) and `code`.',
    '',
    '![demo](https://example.com/demo.gif)',
    '',
    '![reference demo][shot]',
    '',
    '[shot]: https://example.com/shot.png',
    '',
    'A shortcut image ![shortcut] here.',
    '',
    '[shortcut]: https://example.com/shortcut.png',
    '',
    '## Install',
    '',
    '```bash',
    'pi install npm:pi-web-access',
    '```'
  ].join('\n')
  const excerpt = readmeExcerpt(readme)
  assert.equal(excerpt.truncated, false)
  assert.match(excerpt.text, /^# pi-web-access\n\nWeb search for Pi/)
  assert.match(excerpt.text, /\[link\]\(https:\/\/example\.com\)/)
  assert.match(excerpt.text, /pi install npm:pi-web-access/)
  assert.doesNotMatch(excerpt.text, /img\.shields\.io/)
  assert.doesNotMatch(excerpt.text, /hero\.png/)
  assert.doesNotMatch(excerpt.text, /demo\.gif/)
  assert.doesNotMatch(excerpt.text, /!\[reference/)
  assert.doesNotMatch(excerpt.text, /!\[shortcut\]/)
})

test('a code block keeps its tables, rules and image examples', () => {
  const readme = [
    '# x',
    '',
    '```md',
    '| --- | --- |',
    '![demo](https://example.com/demo.gif)',
    '---',
    '',
    'A blank line in the sample.',
    '```',
    '',
    'Outside text.'
  ].join('\n')
  const excerpt = readmeExcerpt(readme)
  assert.match(excerpt.text, /\| --- \| --- \|/)
  assert.match(excerpt.text, /!\[demo\]/)
  assert.match(excerpt.text, /^---$/m)
  assert.match(excerpt.text, /A blank line in the sample\./)
})

test('a GFM table outside a fence keeps its delimiter row', () => {
  const readme = '| A | B |\n| --- | --- |\n| 1 | 2 |'
  assert.match(readmeExcerpt(readme).text, /\| --- \| --- \|/)
})

test('layout HTML keeps the words it wraps, and code and autolinks stay', () => {
  const readme = [
    '<h1 align="center">My Package</h1>',
    '',
    '<p align="center">One-line description.</p>',
    '',
    'See <https://example.com> and `a <b> sample`.'
  ].join('\n')
  const text = readmeExcerpt(readme).text
  assert.match(text, /My Package/)
  assert.match(text, /One-line description\./)
  assert.match(text, /<https:\/\/example\.com>/)
  assert.match(text, /`a <b> sample`/)
})

test('a multi-line comment or picture block is removed whole', () => {
  const readme = [
    'Before',
    '<!-- a',
    'b -->',
    'Middle',
    '<picture>',
    '<source src="hero.webp">',
    '</picture>',
    'After'
  ].join('\n')
  const text = readmeExcerpt(readme).text
  assert.doesNotMatch(text, /<!--|-->|picture|source/)
  assert.match(text, /Before[\s\S]*Middle[\s\S]*After/)
})

test('a cut inside a fence closes the block it opened', () => {
  const readme = [
    '# x',
    '',
    '```js',
    ...Array.from({ length: 200 }, (_, index) => `const line${index} = ${index};`),
    '```',
    '',
    'End'
  ].join('\n')
  const excerpt = readmeExcerpt(readme, 200)
  assert.equal(excerpt.truncated, true)
  const fences = excerpt.text.match(/```/g) ?? []
  assert.equal(fences.length % 2, 0)
  assert.ok(excerpt.text.trimEnd().endsWith('```'))
})

test('a long README is cut on a line boundary and says so', () => {
  const paragraphs = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} with some words in it.`)
  const excerpt = readmeExcerpt(paragraphs.join('\n'), 400)
  assert.equal(excerpt.truncated, true)
  assert.ok(excerpt.text.length <= 400)
  assert.ok(excerpt.text.endsWith('.'), 'the cut lands on a line, not inside a word')
})

test('an empty README is an empty preview', () => {
  assert.deepEqual(readmeExcerpt(''), { text: '', truncated: false })
  assert.deepEqual(readmeExcerpt('![only](badge.svg)'), { text: '', truncated: false })
})
