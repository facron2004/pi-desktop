/**
 * Shared shapes for the Gmail plugin.
 *
 * Nothing here touches the network or the disk: this module exists so the
 * store, the OAuth flow and the Gmail client agree on one vocabulary.
 */

/** The OAuth client of a Google Cloud project, as saved on disk. */
export interface OAuthCredentials {
  clientId: string
  /** Optional for installed apps, which are a public client. */
  clientSecret?: string
  /** Where the pair came from, for `gmail_status`. */
  source: 'environment' | 'file'
}

/** What a completed authorization leaves behind. */
export interface StoredToken {
  refreshToken: string
  accessToken?: string
  /** Epoch milliseconds. */
  expiresAt?: number
  scope?: string
  tokenType?: string
  /** The mailbox the token belongs to, filled from the userinfo endpoint. */
  email?: string
  obtainedAt?: string
}

/** One row of a Gmail search result. */
export interface MessageSummary {
  id: string
  threadId?: string
  from?: string
  to?: string
  subject?: string
  /** ISO 8601, converted from the `Date` header. */
  date?: string
  snippet?: string
  labelIds?: string[]
}

/** A message read in full, with the plain-text body made readable. */
export interface MessageDetail extends MessageSummary {
  cc?: string
  replyTo?: string
  messageIdHeader?: string
  body: string
  bodyFormat: 'text/plain' | 'text/html' | 'none'
  truncated: boolean
  attachments: AttachmentInfo[]
  sizeEstimate?: number
}

export interface AttachmentInfo {
  filename: string
  mimeType: string
  size?: number
  attachmentId?: string
}

export interface LabelInfo {
  id: string
  name: string
  type?: string
  messagesTotal?: number
  messagesUnread?: number
  color?: { textColor?: string; backgroundColor?: string }
}

/** The token endpoint's answer. */
export interface TokenResponse {
  access_token?: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  token_type?: string
  error?: string
  error_description?: string
}

export class GmailError extends Error {
  readonly status: number | undefined
  readonly hint: string | undefined

  constructor(message: string, options: { status?: number; hint?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GmailError'
    this.status = options.status
    this.hint = options.hint
  }
}
