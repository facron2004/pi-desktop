/** Both directions of inspection refer to the same transcript item.
 * Keep nested controls, links and the editor independent of their row. */
export function contextHit(target: Element) {
  if (target.closest('a, button, input, textarea, select, summary, [contenteditable], [role="button"], [role="link"], .user-msg__actions, [data-editing="true"]')) return
  const result = target.closest<HTMLElement>('.tool__body')
  if (result) {
    const id = result.closest<HTMLElement>('[data-tool-id]')?.dataset.toolId
    if (id) return { host: result, id }
    return
  }
  const message = target.closest<HTMLElement>('[data-search-chunk]')
  const key = message?.dataset.searchChunk
  if (!message || !key) return
  if (message.classList.contains('user-msg')) return { host: message, id: key }
  // StreamingText identifies a block as <assistant item id>-<block index>.
  if (message.classList.contains('assistant__text') || message.classList.contains('assistant__image')) {
    return { host: message, id: key.replace(/-\d+$/, '') }
  }
}
