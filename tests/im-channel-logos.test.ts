import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import type { ImChannelKind } from '../src/shared/types'
import { ImChannelLogo } from '../src/renderer/src/components/ImChannelLogo'

const read = (relPath: string): string => readFileSync(path.resolve(process.cwd(), relPath), 'utf8')

const render = (kind: ImChannelKind, size?: number): string =>
  renderToStaticMarkup(createElement(ImChannelLogo, { kind, ...(size === undefined ? {} : { size }) }))

test('each IM channel wears its own platform logo, not a generic icon', () => {
  const wechat = render('wechat')
  const feishu = render('feishu')
  const wecom = render('wecom')

  // WeChat: the pair of speech bubbles with their eyes, on a 24-unit grid.
  assert.match(wechat, /viewBox="0 0 24 24"/)
  assert.match(wechat, /fill="currentColor"/)
  assert.match(wechat, /M8\.691 2\.188/)
  assert.match(wechat, /5\.785 5\.991/)

  // Feishu: the bird in the brand's three inks, not one tinted silhouette.
  assert.match(feishu, /fill="#00D6B9"/)
  assert.match(feishu, /fill="#3370FF"/)
  assert.match(feishu, /fill="#133C9A"/)
  assert.match(feishu, /M10\.6951 10\.6073/)
  assert.match(feishu, /M19\.1016 7\.87889/)

  // WeCom: the bubble with its pinwheel.
  assert.match(wecom, /viewBox="0 0 24 24"/)
  assert.match(wecom, /fill="currentColor"/)
  assert.match(wecom, /m17\.326 8\.158/)

  assert.equal(new Set([wechat, feishu, wecom]).size, 3, 'two channels render the same mark')
  for (const html of [wechat, feishu, wecom]) {
    assert.match(html, /class="im-bot-logo"/)
    assert.match(html, /aria-hidden="true"/)
    assert.match(html, /width="16" height="16"/)
  }
  assert.match(render('wechat', 18), /width="18" height="18"/)
  assert.match(render('feishu', 12), /width="12" height="12"/)
})

test('the IM bots page draws the brand mark everywhere a platform is named', () => {
  const tsx = read('src/renderer/src/components/ImChannelSettings.tsx')
  const lucide = tsx.match(/import \{([^}]+)\} from 'lucide-react'/)?.[1] ?? ''

  assert.match(tsx, /import \{ ImChannelLogo \} from '\.\/ImChannelLogo'/)
  assert.doesNotMatch(tsx, /KIND_ICON/, 'the generic icon table is gone')
  assert.match(tsx, /<ImChannelLogo kind=\{channel\.kind\} size=\{16\} \/>/)
  assert.match(tsx, /<ImChannelLogo kind=\{createKind\} size=\{18\} \/>/)
  assert.match(tsx, /<ImChannelLogo kind=\{selected\.kind\} size=\{18\} \/>/)
  assert.match(tsx, /<ImChannelLogo kind="wechat" size=\{16\} \/>/)

  // The stand-ins that used to wear the brand colour: a paper plane is not
  // Feishu and an office block is not WeCom.
  assert.doesNotMatch(lucide, /\bSend\b/)
  assert.doesNotMatch(lucide, /\bBuilding2\b/)
})

test('the create menu names each channel beside its own brand badge', () => {
  const tsx = read('src/renderer/src/components/ImChannelSettings.tsx')
  for (const kind of ['wechat', 'feishu', 'wecom']) {
    assert.match(
      tsx,
      new RegExp(`im-bots__menu-glyph" data-kind="${kind}"[\\s\\S]{0,120}<ImChannelLogo kind="${kind}" size=\\{12\\} \\/>`)
    )
  }
})

test('the feishu tile is white so its tricolour bird stays the brand mark', () => {
  const css = read('src/renderer/src/styles/remote-access-settings.css')
  assert.match(
    css,
    /\.im-bot-row-button__glyph\[data-kind='feishu'\],[\s\S]{0,120}\.im-bots__menu-glyph\[data-kind='feishu'\][\s\S]{0,160}background:\s*#fff/
  )
  assert.match(css, /\.im-bot-row-button__glyph\[data-kind='wechat'\],[\s\S]{0,100}\.im-bots__menu-glyph\[data-kind='wechat'\][\s\S]{0,60}background:\s*#07c160/)
  assert.match(css, /\.im-bot-row-button__glyph\[data-kind='wecom'\],[\s\S]{0,100}\.im-bots__menu-glyph\[data-kind='wecom'\][\s\S]{0,60}background:\s*#2aa4f5/)
  assert.match(css, /\.im-bots__menu-glyph\s*\{[\s\S]{0,120}width:\s*18px;[\s\S]{0,40}height:\s*18px;/)
  assert.match(css, /\.im-bot-logo\s*\{[\s\S]{0,80}display:\s*block/)
})
