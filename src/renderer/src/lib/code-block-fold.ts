/**
 * How much of a long fenced code block the conversation shows at rest.
 *
 * A reply can carry a thousand-line log or file; laying all of it out in the
 * transcript buries everything the reader wrote around it. The block therefore
 * shows its first lines and folds the rest behind one button, the way the
 * phone's code block pages and `CodeSnippet` windows a long file.
 *
 * The count is lines, not pixels, because code text scales with the code size
 * setting (`--leading-code-block`); the component writes the same number to
 * `--code-block-fold-lines`, so the CSS cap and the fold's arithmetic cannot
 * drift apart.
 */

export const CODE_BLOCK_FOLD_LINES = 20

/** The number of lines a fence holds, ignoring the newline that ends it. */
export function codeBlockLineCount(code: string): number {
  if (!code) return 0
  return code.replace(/\r?\n$/, '').split(/\r?\n/).length
}
