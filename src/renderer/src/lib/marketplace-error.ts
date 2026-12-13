/**
 * Say what a marketplace failure means, not only which status it carried.
 *
 * A catalog source — the npm-derived index, the pi.dev fallback, or the old
 * GitHub search — answers with 403 or 429 once its limit is reached. "The
 * package index answered HTTP 403." is accurate and useless: the retry button
 * is right there, and what the reader needs to know is that waiting a minute
 * is the thing that changes the answer.
 */
export const MARKETPLACE_RATE_LIMIT_NOTICE =
  'The package catalog is rate-limiting requests. Try again in a minute.'

const RATE_LIMITED = /answered HTTP (?:403|429)\b/i

export function describeMarketplaceError(raw: string): string {
  return RATE_LIMITED.test(raw) ? MARKETPLACE_RATE_LIMIT_NOTICE : raw
}
