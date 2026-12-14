import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { GmailError, type OAuthCredentials, type StoredToken } from './types.ts'

const DIRECTORY_NAME = 'gmail'

/**
 * Pi's configuration directory. `PI_CODING_AGENT_DIR` is honoured because a
 * Pi process started with `--agent-dir` exports it, and a plugin that ignored
 * it would sign in to a mailbox while writing its token somewhere the next
 * start does not look.
 */
export function agentConfigDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim()
  return override ? path.resolve(override) : path.join(homedir(), '.pi', 'agent')
}

export function storageDir(): string {
  return path.join(agentConfigDir(), DIRECTORY_NAME)
}

export function credentialsPath(): string {
  return path.join(storageDir(), 'credentials.json')
}

export function tokenPath(): string {
  return path.join(storageDir(), 'token.json')
}

export function storagePaths(): { directory: string; credentials: string; token: string } {
  return {
    directory: storageDir(),
    credentials: credentialsPath(),
    token: tokenPath(),
  }
}

async function readJsonFile(file: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new GmailError(`无法读取 ${file}`, { cause: error, hint: '检查该文件的权限，或删除后重新授权。' })
  }

  try {
    return JSON.parse(text)
  } catch (error) {
    throw new GmailError(`${file} 不是有效的 JSON`, {
      cause: error,
      hint: `删除 ${file} 后重新执行 gmail_login。`,
    })
  }
}

async function writePrivateFile(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })

  const temporary = `${file}.tmp-${process.pid}`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  try {
    // The token is a bearer credential: keep it owner-only even if the target
    // already existed with wider permissions.
    await chmod(temporary, 0o600)
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw new GmailError(`无法写入 ${file}`, { cause: error, hint: '检查该目录是否可写。' })
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * The OAuth client saved on disk, or the one supplied through the environment.
 * Environment values win so a shared machine can keep the secret out of the
 * config directory.
 */
export async function readCredentials(): Promise<OAuthCredentials | undefined> {
  const environmentId = process.env.GMAIL_OAUTH_CLIENT_ID?.trim()
  const environmentSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim()
  if (environmentId) {
    return {
      clientId: environmentId,
      clientSecret: environmentSecret || undefined,
      source: 'environment',
    }
  }

  const raw = await readJsonFile(credentialsPath())
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null) {
    throw new GmailError(`${credentialsPath()} 的内容不是一个对象`, {
      hint: `删除 ${credentialsPath()} 后重新执行 gmail_login。`,
    })
  }

  const record = raw as Record<string, unknown>
  if (!isNonEmptyString(record.clientId)) {
    throw new GmailError(`${credentialsPath()} 缺少 clientId`, {
      hint: `删除 ${credentialsPath()} 后重新执行 gmail_login。`,
    })
  }

  return {
    clientId: record.clientId.trim(),
    clientSecret: isNonEmptyString(record.clientSecret) ? record.clientSecret.trim() : undefined,
    source: 'file',
  }
}

export async function saveCredentials(clientId: string, clientSecret?: string): Promise<void> {
  await writePrivateFile(credentialsPath(), {
    clientId: clientId.trim(),
    ...(clientSecret?.trim() ? { clientSecret: clientSecret.trim() } : {}),
  })
}

export async function clearCredentials(): Promise<void> {
  await rm(credentialsPath(), { force: true })
}

export async function readToken(): Promise<StoredToken | undefined> {
  const raw = await readJsonFile(tokenPath())
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null) {
    throw new GmailError(`${tokenPath()} 的内容不是一个对象`, {
      hint: `删除 ${tokenPath()} 后重新执行 gmail_login。`,
    })
  }

  const record = raw as Record<string, unknown>
  if (!isNonEmptyString(record.refreshToken)) {
    throw new GmailError(`${tokenPath()} 里没有 refresh token`, {
      hint: `删除 ${tokenPath()} 后重新执行 gmail_login。`,
    })
  }

  return {
    refreshToken: record.refreshToken,
    accessToken: isNonEmptyString(record.accessToken) ? record.accessToken : undefined,
    expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : undefined,
    scope: isNonEmptyString(record.scope) ? record.scope : undefined,
    tokenType: isNonEmptyString(record.tokenType) ? record.tokenType : undefined,
    email: isNonEmptyString(record.email) ? record.email : undefined,
    obtainedAt: isNonEmptyString(record.obtainedAt) ? record.obtainedAt : undefined,
  }
}

export async function saveToken(token: StoredToken): Promise<void> {
  await writePrivateFile(tokenPath(), {
    refreshToken: token.refreshToken,
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    scope: token.scope,
    tokenType: token.tokenType,
    email: token.email,
    obtainedAt: token.obtainedAt ?? new Date().toISOString(),
  })
}

export async function clearToken(): Promise<void> {
  await rm(tokenPath(), { force: true })
}

/** The scopes the plugin asks for, described the way a reader understands them. */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  'https://www.googleapis.com/auth/gmail.modify': '读取、整理、标记邮件（gmail.modify）',
  'https://www.googleapis.com/auth/gmail.send': '发送邮件（gmail.send）',
  'https://www.googleapis.com/auth/gmail.labels': '管理标签（gmail.labels）',
  'https://www.googleapis.com/auth/userinfo.email': '读取邮箱地址（userinfo.email）',
}

export function describeScopes(scope: string | undefined): string[] {
  if (!scope) return Object.values(SCOPE_DESCRIPTIONS)
  return scope
    .split(/\s+/)
    .filter(Boolean)
    .map((value) => SCOPE_DESCRIPTIONS[value] ?? value)
}
