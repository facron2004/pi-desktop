/**
 * Offline smoke checks for the Gmail plugin.
 *
 * Runs with plain Node 24 (native TypeScript type stripping):
 *   node scripts/smoke.mjs
 *
 * Nothing here touches the network or a real mailbox: MIME assembly, PKCE, the
 * loopback callback server, the option schemas and the on-disk store are
 * exercised against local fixtures.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Value } from 'typebox/value'

import gmailExtension from '../extensions/gmail.ts'
import { buildConsentUrl, createPkcePair, createState, redirectUriForPort, startLoopbackFlow } from '../src/oauth.ts'
import { buildRawMessage, htmlToText, validateAddressList } from '../src/mime.ts'
import { credentialsPath, readToken, saveCredentials, saveToken, tokenPath } from '../src/store.ts'

let passed = 0
const failures = []

async function check(name, run) {
  try {
    await run()
    passed += 1
    process.stdout.write(`ok ${name}\n`)
  } catch (error) {
    failures.push({ name, error })
    process.stdout.write(`FAIL ${name}\n  ${error.message}\n`)
  }
}

function decodeWords(value) {
  return value
    .replace(/\r\n[ \t]+/g, ' ')
    .replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_, encoded) => Buffer.from(encoded, 'base64').toString('utf8'))
}

function decodeRaw(raw) {
  return Buffer.from(raw, 'base64url').toString('utf8')
}

await check('PKCE verifier/challenge are a SHA-256 pair', () => {
  const pair = createPkcePair()
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43,128}$/)
  const expected = createHash('sha256').update(pair.verifier).digest('base64url')
  assert.equal(pair.challenge, expected)
  assert.notEqual(createPkcePair().verifier, createPkcePair().verifier)
})

await check('state is random enough to differ', () => {
  assert.notEqual(createState(), createState())
})

await check('consent URL carries PKCE, offline access and the loopback redirect', () => {
  const url = new URL(
    buildConsentUrl({
      credentials: { clientId: 'abc.apps.googleusercontent.com', clientSecret: 's3cret', source: 'file' },
      redirectUri: redirectUriForPort(47821),
      state: 'state-value',
      challenge: 'challenge-value',
      loginHint: 'me@example.com',
    }),
  )
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('client_id'), 'abc.apps.googleusercontent.com')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:47821/oauth2callback')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-value')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('prompt'), 'consent')
  assert.equal(url.searchParams.get('state'), 'state-value')
  assert.equal(url.searchParams.get('login_hint'), 'me@example.com')
  assert.match(url.searchParams.get('scope'), /gmail\.modify/)
  assert.match(url.searchParams.get('scope'), /gmail\.send/)
  assert.match(url.searchParams.get('scope'), /gmail\.labels/)
  assert.match(url.searchParams.get('scope'), /userinfo\.email/)
})

await check('plain-text MIME is UTF-8 and base64 encoded', () => {
  const built = buildRawMessage({
    to: 'alice@example.com',
    subject: '测试 主题',
    body: '你好\nworld',
  })
  const mime = decodeRaw(built.raw)
  assert.match(mime, /^MIME-Version: 1\.0\r\nTo: alice@example\.com\r\n/)
  assert.match(mime, /Content-Type: text\/plain; charset="UTF-8"/)
  assert.match(mime, /Content-Transfer-Encoding: base64/)
  const subject = decodeWords(mime.match(/\r\nSubject: ([\s\S]*?)\r\nContent-Type/)[1])
  assert.equal(subject, '测试 主题')
  const body = mime.split('\r\n\r\n')[1]
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), '你好\nworld')
})

await check('HTML mail becomes multipart/alternative with a text fallback', () => {
  const built = buildRawMessage({
    to: 'Alice <alice@example.com>, bob@example.com',
    cc: 'carol@example.com',
    subject: 'Hello',
    body: '<p>Hello <b>世界</b></p><p>next line</p>',
    html: true,
  })
  const mime = decodeRaw(built.raw)
  assert.match(mime, /Content-Type: multipart\/alternative; boundary="pi-gmail-/)
  const boundary = mime.match(/boundary="([^"]+)"/)[1]
  const parts = mime.split(`--${boundary}`)
  assert.equal(parts.length, 4)
  assert.match(parts[1], /Content-Type: text\/plain; charset="UTF-8"/)
  assert.match(parts[2], /Content-Type: text\/html; charset="UTF-8"/)

  const plain = parts[1].split('\r\n\r\n')[1].replace(/\r\n/g, '')
  assert.equal(Buffer.from(plain, 'base64').toString('utf8'), 'Hello 世界\nnext line')
  const html = parts[2].split('\r\n\r\n')[1].replace(/\r\n/g, '')
  assert.match(Buffer.from(html, 'base64').toString('utf8'), /<b>世界<\/b>/)
})

await check('htmlToText keeps words and line breaks, drops script/style', () => {
  const text = htmlToText(
    '<html><head><style>p{color:red}</style></head><body><p>Hello&nbsp;<b>world</b></p><p>second</p><ul><li>one</li><li>two</li></ul><script>alert(1)</script></body></html>',
  )
  assert.equal(text, 'Hello world\nsecond\n• one\n• two')
})

await check('address lists split on bare commas and validate every entry', () => {
  assert.deepEqual(validateAddressList('Alice <alice@example.com>, bob@example.com', 'to'), [
    'Alice <alice@example.com>',
    'bob@example.com',
  ])
  assert.throws(() => validateAddressList('not-an-address', 'to'), /地址无效/)
  assert.throws(() => validateAddressList('alice@example.com\r\nBcc: evil@example.com', 'to'), /不能包含换行/)
})

await check('MIME rejects header injection and empty subjects', () => {
  assert.throws(
    () => buildRawMessage({ to: 'a@b.co', subject: 'ok\r\nBcc: x@y.co', body: 'body' }),
    /subject 里不能包含换行/,
  )
  assert.throws(() => buildRawMessage({ to: 'a@b.co', subject: '   ', body: 'body' }), /subject 不能为空/)
  assert.throws(() => buildRawMessage({ to: 'a@b.co', subject: 's', body: '   ' }), /body 不能为空/)
})

await check('loopback server reports a denied consent', async () => {
  const flow = await startLoopbackFlow({ state: 'state-1', port: 0, timeoutMs: 5000 })
  try {
    const response = await fetch(`${flow.redirectUri}?error=access_denied&state=state-1`)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /已取消授权/)
    const outcome = await flow.finished
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, 'access_denied')
  } finally {
    await flow.close()
  }
})

await check('loopback server rejects a mismatched state and accepts the code', async () => {
  const wrong = await startLoopbackFlow({ state: 'expected', port: 0, timeoutMs: 5000 })
  try {
    const response = await fetch(`${wrong.redirectUri}?code=abc&state=forged`)
    assert.equal(response.status, 400)
    assert.equal((await wrong.finished).error, 'state_mismatch')
  } finally {
    await wrong.close()
  }

  const right = await startLoopbackFlow({ state: 'expected', port: 0, timeoutMs: 5000 })
  try {
    const response = await fetch(`${right.redirectUri}?code=the-code&state=expected`)
    assert.equal(response.status, 200)
    const outcome = await right.finished
    assert.deepEqual(outcome, { ok: true, code: 'the-code', state: 'expected' })
  } finally {
    await right.close()
  }
})

await check('loopback server times out with a usable error', async () => {
  const flow = await startLoopbackFlow({ state: 's', port: 0, timeoutMs: 120 })
  const outcome = await flow.finished
  assert.equal(outcome.error, 'timeout')
  await flow.close()
})

await check('extension registers nine tools, a command and the prompt guidance', () => {
  const tools = new Map()
  const commands = new Map()
  const hooks = new Map()
  gmailExtension({
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    on: (event, handler) => hooks.set(event, handler),
  })

  assert.deepEqual([...tools.keys()].sort(), [
    'gmail_draft',
    'gmail_labels',
    'gmail_login',
    'gmail_logout',
    'gmail_modify_message',
    'gmail_read_message',
    'gmail_search',
    'gmail_send',
    'gmail_status',
  ])
  assert.ok(commands.has('gmail'))
  assert.ok(hooks.has('before_agent_start'))
  for (const tool of tools.values()) {
    assert.equal(typeof tool.execute, 'function', `${tool.name} execute`)
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object', `${tool.name} parameters`)
  }
})

await check('every tool schema accepts its documented sample and refuses a wrong type', () => {
  const tools = new Map()
  gmailExtension({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand: () => {}, on: () => {} })

  const samples = {
    gmail_status: [{}, { verify: true }],
    gmail_login: [{}, { clientId: 'x.apps.googleusercontent.com', force: true, timeoutSeconds: 120 }],
    gmail_logout: [{}, { revoke: false }],
    gmail_search: [{}, { query: 'is:unread', maxResults: 25, labelIds: ['INBOX'] }],
    gmail_read_message: [{ id: '18fabcDEF_-' }],
    gmail_send: [{ to: 'a@b.co', subject: 's', body: 'b', confirm: false }],
    gmail_draft: [{ to: 'a@b.co', subject: 's', body: 'b', html: true }],
    gmail_labels: [{}, { includeCounts: false }],
    gmail_modify_message: [{ id: 'abc', addLabelIds: ['STARRED'] }],
  }

  for (const [name, cases] of Object.entries(samples)) {
    for (const sample of cases) {
      assert.ok(Value.Check(tools.get(name).parameters, sample), `${name} should accept ${JSON.stringify(sample)}`)
    }
  }
  assert.equal(Value.Check(tools.get('gmail_search').parameters, { maxResults: '10' }), false)
  assert.equal(Value.Check(tools.get('gmail_read_message').parameters, {}), false)
})

await check('status reads an empty store as unconfigured', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'pi-gmail-smoke-'))
  process.env.PI_CODING_AGENT_DIR = home
  try {
    const tools = new Map()
    gmailExtension({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand: () => {}, on: () => {} })
    const ctx = {
      hasUI: false,
      ui: { notify() {}, setStatus() {}, confirm: async () => false, input: async () => undefined },
    }
    const response = await tools.get('gmail_status').execute('call-1', {}, undefined, undefined, ctx)
    const text = response.content[0].text
    assert.match(text, /未配置/)
    assert.match(text, /尚未授权/)
    assert.equal(response.details.configured, false)
    assert.equal(response.details.authorized, false)

    await saveCredentials('abc.apps.googleusercontent.com', 'secret')
    const configured = await tools.get('gmail_status').execute('call-2', {}, undefined, undefined, ctx)
    assert.equal(configured.details.configured, true)
    assert.equal(configured.details.authorized, false)

    await saveToken({
      refreshToken: 'refresh',
      accessToken: 'access',
      expiresAt: Date.now() + 3_600_000,
      scope: 'https://www.googleapis.com/auth/gmail.modify',
      email: 'me@example.com',
    })
    const authorized = await tools.get('gmail_status').execute('call-3', {}, undefined, undefined, ctx)
    assert.equal(authorized.details.authorized, true)
    assert.equal(authorized.details.email, 'me@example.com')
    assert.match(authorized.content[0].text, /me@example\.com/)

    const stored = await readToken()
    assert.equal(stored.email, 'me@example.com')
    assert.equal(stored.refreshToken, 'refresh')

    const credentialFile = await stat(credentialsPath())
    const tokenFile = await stat(tokenPath())
    assert.ok(credentialFile.isFile())
    assert.ok(tokenFile.isFile())
    assert.ok(tokenFile.size > 0)
  } finally {
    delete process.env.PI_CODING_AGENT_DIR
    await rm(home, { recursive: true, force: true })
  }
})

process.stdout.write(`\n${passed} checks passed, ${failures.length} failed\n`)
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`\n${failure.name}\n${failure.error.stack}\n`)
  process.exitCode = 1
}
