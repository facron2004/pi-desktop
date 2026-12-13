/**
 * The conversation-import caps, in one place.
 *
 * The main process enforces them and the migration page states them; two
 * copies of "4 000 messages / 8 MB" would drift the first time one changed.
 * A shared module rather than an IPC round trip: the page needs the numbers
 * before any import runs, and they are not user data.
 */

/** Messages kept from one source conversation. */
export const IMPORT_MESSAGE_LIMIT = 4_000
/** Serialized content bytes kept from one source conversation (about 8 MB). */
export const IMPORT_CONTENT_BYTES_LIMIT = 8 * 1024 * 1024
/** Characters kept from one text block. */
export const IMPORT_TEXT_CHARS_LIMIT = 1_000_000
