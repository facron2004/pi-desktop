/**
 * MIME assembly and reading helpers.
 *
 * Gmail speaks RFC 5322: `messages.send` takes one base64url-encoded message.
 * Keeping the assembly here makes it testable without a network or a token.
 */

import { GmailError, type AttachmentInfo, type MessageDetail } from './types.ts'

const CRLF = '\r\n'
const MAX_LINE_OCTETS = 78

export interface AddressInput {
  /** The header name, used in the error message. */
  field: string
  value: string | undefined
}

export interface OutgoingMessage {
  to: string
  cc?: string
  bcc?: string
  subject: string
  body: string
  html?: boolean
  threadId?: string
  inReplyTo?: string
  references?: string
}

/** Removes CR/LF so a header value cannot start a second header. */
export function singleLine(value: string, field: string): string {
  if (/[\r\n]/.test(value)) {
    throw new GmailError(`${field} 里不能包含换行`, {
      hint: '每个地址或主题各占一行；正文请放在 body 参数里。',
    })
  }
  return value.trim()
}

const ADDRESS_PATTERN = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/

function validAddress(address: string): boolean {
  const trimmed = address.trim()
  const angled = /^[^<>]*<([^<>]+)>$/.exec(trimmed)
  if (angled) return ADDRESS_PATTERN.test(angled[1].trim())
  if (/[<>]/.test(trimmed)) return false
  return ADDRESS_PATTERN.test(trimmed)
}

/**
 * Splits a header's address list on commas that are not inside a quoted
 * display name or angle brackets, then validates every entry.
 */
export function validateAddressList(value: string, field: string): string[] {
  const text = singleLine(value, field)
  if (!text) throw new GmailError(`${field} 不能为空`, { hint: `提供至少一个邮箱地址，例如 alice@example.com。` })

  const pieces: string[] = []
  let current = ''
  let inQuotes = false
  let inAngles = false
  for (const character of text) {
    if (character === '"') inQuotes = !inQuotes
    else if (character === '<' && !inQuotes) inAngles = true
    else if (character === '>' && !inQuotes) inAngles = false

    if (character === ',' && !inQuotes && !inAngles) {
      pieces.push(current)
      current = ''
    } else {
      current += character
    }
  }
  pieces.push(current)

  return pieces
    .map((piece) => piece.trim())
    .filter(Boolean)
    .map((piece) => {
      if (!validAddress(piece)) {
        throw new GmailError(`${field} 里的地址无效：${piece}`, {
          hint: '使用 alice@example.com 或 Alice <alice@example.com> 的形式，多个地址用逗号分隔。',
        })
      }
      return piece
    })
}

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function wrapBase64(value: string): string {
  const lines: string[] = []
  for (let index = 0; index < value.length; index += 76) lines.push(value.slice(index, index + 76))
  return lines.join(CRLF)
}

function folded(value: string): string {
  if (value.length <= MAX_LINE_OCTETS) return value
  // Fold long plain-ASCII headers at a space; encoded words fold on their own.
  const words = value.split(/(\s+)/)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    if (current && current.length + word.length > MAX_LINE_OCTETS) {
      lines.push(current.trimEnd())
      current = word.trimStart()
    } else {
      current += word
    }
  }
  if (current) lines.push(current.trimEnd())
  return lines.join(`${CRLF} `)
}

/** RFC 2047 encoded words, one per UTF-8 boundary, so decoding stays exact. */
function encodeWord(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && !/=\?/.test(value)) return value

  const chunks: string[] = []
  let current = ''
  let bytes = 0
  for (const character of Array.from(value)) {
    const size = Buffer.byteLength(character, 'utf8')
    if (current && bytes + size > 30) {
      chunks.push(current)
      current = ''
      bytes = 0
    }
    current += character
    bytes += size
  }
  if (current) chunks.push(current)
  return chunks.map((chunk) => `=?UTF-8?B?${base64(chunk)}?=`).join(`${CRLF} `)
}

function headerLine(name: string, value: string): string {
  const encoded = encodeWord(value)
  return `${name}: ${encoded === value ? folded(value) : encoded}`
}

/**
 * Turns an HTML body into a readable plain-text alternative. It is not a full
 * HTML parser; it keeps the words and the line breaks a reader needs, and
 * leaves the HTML body itself as the thing the recipient's client renders.
 */
export function htmlToText(html: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    rsquo: '’',
    lsquo: '‘',
    rdquo: '”',
    ldquo: '“',
  }

  const text = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match)

  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function buildRawMessage(message: OutgoingMessage): { raw: string; to: string; cc?: string; bcc?: string } {
  const to = validateAddressList(message.to, 'to').join(', ')
  const cc = message.cc ? validateAddressList(message.cc, 'cc').join(', ') : undefined
  const bcc = message.bcc ? validateAddressList(message.bcc, 'bcc').join(', ') : undefined

  const subject = singleLine(message.subject, 'subject')
  if (!subject) throw new GmailError('subject 不能为空', { hint: '为邮件写一行主题。' })
  if (!message.body.trim()) throw new GmailError('body 不能为空', { hint: '邮件正文为空；先写好内容再发送。' })

  const headers = [
    'MIME-Version: 1.0',
    headerLine('To', to),
    ...(cc ? [headerLine('Cc', cc)] : []),
    ...(bcc ? [headerLine('Bcc', bcc)] : []),
    headerLine('Subject', subject),
    ...(message.inReplyTo ? [headerLine('In-Reply-To', message.inReplyTo)] : []),
    ...(message.references ? [headerLine('References', message.references)] : []),
  ]

  if (message.html) {
    const boundary = `pi-gmail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const plain = htmlToText(message.body)
    headers.push(
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(base64(plain || message.body)),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(base64(message.body)),
      `--${boundary}--`,
    )
  } else {
    headers.push('Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', wrapBase64(base64(message.body)))
  }

  const mime = headers.join(CRLF)
  return {
    raw: Buffer.from(mime, 'utf8').toString('base64url'),
    to,
    cc,
    bcc,
  }
}

interface GmailHeader {
  name?: string
  value?: string
}

export function headerMap(headers: GmailHeader[] | undefined): Record<string, string> {
  const map: Record<string, string> = {}
  for (const header of headers ?? []) {
    if (!header.name || header.value === undefined) continue
    map[header.name.toLowerCase()] = header.value
  }
  return map
}

export function isoDate(rawHeader: string | undefined): string | undefined {
  if (!rawHeader) return undefined
  const parsed = new Date(rawHeader)
  return Number.isNaN(parsed.getTime()) ? rawHeader : parsed.toISOString()
}

export function decodeBase64Url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8')
}

export interface GmailPayload {
  partId?: string
  mimeType?: string
  filename?: string
  headers?: GmailHeader[]
  body?: { attachmentId?: string; size?: number; data?: string }
  parts?: GmailPayload[]
}

function collect(payload: GmailPayload, texts: string[], htmls: string[], attachments: AttachmentInfo[]): void {
  if (payload.filename && payload.body?.attachmentId) {
    attachments.push({
      filename: payload.filename,
      mimeType: payload.mimeType ?? 'application/octet-stream',
      size: payload.body.size,
      attachmentId: payload.body.attachmentId,
    })
  }

  if (payload.body?.data) {
    const decoded = decodeBase64Url(payload.body.data)
    if (payload.mimeType === 'text/plain') texts.push(decoded)
    else if (payload.mimeType === 'text/html') htmls.push(decoded)
  }

  for (const part of payload.parts ?? []) collect(part, texts, htmls, attachments)
}

/** The body a reader wants: plain text when the mail has it, else the HTML read as text. */
export function extractBody(payload: GmailPayload | undefined): {
  body: string
  format: MessageDetail['bodyFormat']
} {
  if (!payload) return { body: '', format: 'none' }
  const texts: string[] = []
  const htmls: string[] = []
  const attachments: AttachmentInfo[] = []
  collect(payload, texts, htmls, attachments)

  if (texts.length > 0) return { body: texts.join('\n\n').trim(), format: 'text/plain' }
  if (htmls.length > 0) return { body: htmlToText(htmls.join('\n\n')), format: 'text/html' }
  return { body: '', format: 'none' }
}

export function extractAttachments(payload: GmailPayload | undefined): AttachmentInfo[] {
  const texts: string[] = []
  const htmls: string[] = []
  const attachments: AttachmentInfo[] = []
  if (payload) collect(payload, texts, htmls, attachments)
  return attachments
}
