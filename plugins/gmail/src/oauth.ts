import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { GmailError, type OAuthCredentials, type StoredToken, type TokenResponse } from './types.ts'

export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
export const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo'
export const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'

/** The callback path registered in the Google Cloud console. */
export const CALLBACK_PATH = '/oauth2callback'
/** Preferred loopback port; falls back to an ephemeral one when taken. */
export const PREFERRED_PORT = 47821

export const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/userinfo.email',
]

export type AuthorizationOutcome =
  | { ok: true; code: string; state: string }
  | { ok: false; error: string; description?: string }

export interface RunningFlow {
  /** The exact value to register as an authorized redirect URI. */
  redirectUri: string
  /** Resolves once the browser hits the callback, the deadline passes or the caller aborts. */
  finished: Promise<AuthorizationOutcome>
  /** Stops the HTTP server; safe to call more than once. */
  close: () => Promise<void>
}

export interface StartFlowOptions {
  state: string
  port?: number
  timeoutMs?: number
  signal?: AbortSignal
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(64))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

export function createState(): string {
  return base64url(randomBytes(24))
}

export function redirectUriForPort(port: number): string {
  return `http://127.0.0.1:${port}${CALLBACK_PATH}`
}

export interface ConsentUrlOptions {
  credentials: OAuthCredentials
  redirectUri: string
  state: string
  challenge: string
  loginHint?: string
}

export function buildConsentUrl(options: ConsentUrlOptions): string {
  const url = new URL(AUTH_ENDPOINT)
  url.searchParams.set('client_id', options.credentials.clientId)
  url.searchParams.set('redirect_uri', options.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', SCOPES.join(' '))
  url.searchParams.set('code_challenge', options.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('access_type', 'offline')
  // Without `consent` Google only returns a refresh token on the very first
  // authorization; a re-login would leave the plugin without one.
  url.searchParams.set('prompt', 'consent')
  url.searchParams.set('include_granted_scopes', 'true')
  url.searchParams.set('state', options.state)
  if (options.loginHint?.trim()) url.searchParams.set('login_hint', options.loginHint.trim())
  return url.toString()
}

function page(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #fafafa; color: #1f1f1f;
         display: grid; place-items: center; min-height: 100vh; margin: 0; }
  main { background: #fff; border: 1px solid #e5e5e5; border-radius: 14px; padding: 28px 32px; max-width: 420px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 14px; line-height: 1.6; margin: 0; color: #555; }
</style>
</head>
<body><main><h1>${title}</h1><p>${message}</p></main></body>
</html>`
}

function listen(server: ReturnType<typeof createServer>, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/**
 * Starts the loopback listener Google redirects to. The port is fixed when it
 * is free because that number has to be typed into the Cloud console once; a
 * taken port degrades to an ephemeral one with a warning from the caller.
 */
export async function startLoopbackFlow(options: StartFlowOptions): Promise<RunningFlow> {
  const preferred = options.port ?? PREFERRED_PORT
  const requested = options.timeoutMs ?? 180_000
  let finish: (outcome: AuthorizationOutcome) => void = () => {}
  const finished = new Promise<AuthorizationOutcome>((resolve) => {
    finish = resolve
  })

  let settled = false
  // `settle` reads this from a closure that can run before the timeout is
  // armed, so the declaration stays apart from its single assignment.
  // eslint-disable-next-line prefer-const
  let timer: NodeJS.Timeout | undefined
  let server: ReturnType<typeof createServer> | undefined
  const settle = (outcome: AuthorizationOutcome): void => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    finish(outcome)
  }

  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (requestUrl.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('Not found')
      return
    }

    const error = requestUrl.searchParams.get('error')
    const description = requestUrl.searchParams.get('error_description') ?? undefined
    const code = requestUrl.searchParams.get('code')
    const returnedState = requestUrl.searchParams.get('state')

    const send = (status: number, title: string, message: string): void => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
      response.end(page(title, message), () => {
        server?.close()
      })
    }

    if (error) {
      const denied = error === 'access_denied'
      send(
        200,
        denied ? '已取消授权' : '授权未完成',
        denied ? '你关闭了 Google 的授权页面，没有授予访问权限。' : `Google 返回了 ${error}。可以关闭此页面并重试。`,
      )
      settle({ ok: false, error, description })
      return
    }
    if (!returnedState || returnedState !== options.state) {
      send(400, '状态校验失败', '这次回调不是由本次登录发起的，已忽略。请重新执行 gmail_login。')
      settle({ ok: false, error: 'state_mismatch' })
      return
    }
    if (!code) {
      send(400, '缺少授权码', 'Google 没有返回授权码。请重新执行 gmail_login。')
      settle({ ok: false, error: 'missing_code' })
      return
    }

    send(200, '授权完成', 'Gmail 已连接。可以关闭此页面，回到 Pi 继续。')
    settle({ ok: true, code, state: returnedState })
  }
  server = createServer(handleRequest)

  const close = async (): Promise<void> => {
    if (!server) return
    const current = server
    server = undefined
    await new Promise<void>((resolve) => {
      current.close(() => resolve())
      current.closeAllConnections?.()
    })
  }

  let port: number
  try {
    port = await listen(server, preferred)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && preferred !== 0) {
      server = createServer(handleRequest)
      port = await listen(server, 0)
    } else {
      throw new GmailError('无法启动本地 OAuth 回调服务', {
        cause: error,
        hint: '检查 127.0.0.1 的端口是否被安全软件拦截，或稍后重试。',
      })
    }
  }

  const redirectUri = redirectUriForPort(port)
  const onAbort = (): void => settle({ ok: false, error: 'aborted' })
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()

  timer = setTimeout(() => settle({ ok: false, error: 'timeout' }), requested)
  timer.unref?.()

  void finished.then(async () => {
    options.signal?.removeEventListener('abort', onAbort)
    // Give the response a moment to leave before the socket goes away; the
    // success page closes the server itself on flush.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await close()
  })

  return { redirectUri, finished, close }
}

function tokenError(response: TokenResponse, context: string): GmailError {
  const code = response.error ?? 'unknown_error'
  const description = response.error_description ? `：${response.error_description}` : ''
  const hints: Record<string, string> = {
    invalid_client: 'Google 不认这个 client_id / client_secret。请到 Google Cloud → API 和服务 → 凭据，确认使用的是“桌面应用”类型的 OAuth 客户端。',
    redirect_uri_mismatch: '回调地址没有登记。请把 gmail_status 显示的“回调地址”原样加到该 OAuth 客户端的“已获授权的重定向 URI”里。',
    invalid_grant: '授权码或 refresh token 已失效（可能过期、已被使用或被撤销）。请重新执行 gmail_login。',
    unsupported_grant_type: '授权服务器不支持这种授权方式；这通常意味着客户端类型不是“桌面应用”。',
  }
  return new GmailError(`${context}（${code}${description}）`, {
    hint: hints[code] ?? '检查网络与 Google Cloud 项目的 OAuth 配置后重试。',
  })
}

async function postForm(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
  const timeout = AbortSignal.timeout(30_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
      signal: combined,
    })
  } catch (error) {
    if (signal?.aborted) throw new GmailError('操作已取消', { cause: error })
    throw new GmailError('无法连接 Google 的授权服务器', {
      cause: error,
      hint: '检查网络、代理或防火墙后重试。',
    })
  }

  const text = await response.text()
  let body: TokenResponse
  try {
    body = text ? (JSON.parse(text) as TokenResponse) : {}
  } catch {
    throw new GmailError('Google 的授权服务器返回了无法解析的内容', {
      status: response.status,
      hint: '稍后重试；如果持续出现，检查代理是否改写了 HTTPS 响应。',
    })
  }

  if (!response.ok || body.error) {
    throw tokenError(body, response.ok ? '授权服务器拒绝了请求' : `授权服务器返回 HTTP ${response.status}`)
  }
  return body
}

export interface ExchangeOptions {
  credentials: OAuthCredentials
  code: string
  verifier: string
  redirectUri: string
  signal?: AbortSignal
}

export async function exchangeCode(options: ExchangeOptions): Promise<TokenResponse> {
  const form: Record<string, string> = {
    client_id: options.credentials.clientId,
    code: options.code,
    code_verifier: options.verifier,
    grant_type: 'authorization_code',
    redirect_uri: options.redirectUri,
  }
  if (options.credentials.clientSecret) form.client_secret = options.credentials.clientSecret
  return postForm(TOKEN_ENDPOINT, form, options.signal)
}

export interface RefreshOptions {
  credentials: OAuthCredentials
  refreshToken: string
  signal?: AbortSignal
}

export async function refreshAccessToken(options: RefreshOptions): Promise<TokenResponse> {
  const form: Record<string, string> = {
    client_id: options.credentials.clientId,
    refresh_token: options.refreshToken,
    grant_type: 'refresh_token',
  }
  if (options.credentials.clientSecret) form.client_secret = options.credentials.clientSecret
  return postForm(TOKEN_ENDPOINT, form, options.signal)
}

export async function fetchUserEmail(accessToken: string, signal?: AbortSignal): Promise<string | undefined> {
  const timeout = AbortSignal.timeout(15_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetch(USERINFO_ENDPOINT, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: combined,
    })
    if (!response.ok) return undefined
    const body = (await response.json()) as { email?: unknown }
    return typeof body.email === 'string' && body.email.includes('@') ? body.email : undefined
  } catch {
    // The address is a convenience for `gmail_status`; a token without it is
    // still a working token.
    return undefined
  }
}

/** Best-effort revocation: a failure here must not stop a local sign-out. */
export async function revokeToken(token: string): Promise<boolean> {
  try {
    const response = await fetch(REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(15_000),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Opens the system browser without a shell. `rundll32` is used on Windows
 * rather than `cmd /c start`, which would split the consent URL at its `&`.
 */
export function openBrowser(url: string): Promise<boolean> {
  const [command, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]

  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

export function tokenToStored(token: TokenResponse, previous: StoredToken | undefined, email?: string): StoredToken {
  const expiresIn = typeof token.expires_in === 'number' ? token.expires_in : 3600
  return {
    refreshToken: token.refresh_token ?? previous?.refreshToken ?? '',
    accessToken: token.access_token,
    // Treat the token as expired a little early so a request never departs
    // with a few seconds of life left.
    expiresAt: Date.now() + Math.max(expiresIn - 10, 30) * 1000,
    scope: token.scope ?? previous?.scope,
    tokenType: token.token_type ?? previous?.tokenType ?? 'Bearer',
    email: email ?? previous?.email,
    obtainedAt: previous?.obtainedAt ?? new Date().toISOString(),
  }
}
