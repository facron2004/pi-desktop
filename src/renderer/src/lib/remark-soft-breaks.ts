/**
 * Turn a soft line ending into a line break.
 *
 * CommonMark reads a newline inside a paragraph as a space. That is right for a
 * model's prose — a reply wraps its own paragraphs — and wrong for a prompt the
 * reader typed: they pressed Enter, so the bubble has to keep the lines they
 * wrote. Only the user's own message opts in (`Markdown`'s `breaks` prop).
 *
 * `react-markdown` hands the tree to remark plugins as plain mdast: `type`,
 * `value` on text, `children` on anything with a body. A `break` node renders
 * as `<br>`, so the markup stays the one Markdown itself would produce.
 */

export interface SoftBreakNode {
  type?: string
  value?: string
  children?: SoftBreakNode[]
}

export function remarkSoftBreaks(): (tree: SoftBreakNode) => void {
  const split = (nodes: SoftBreakNode[]): SoftBreakNode[] => {
    const next: SoftBreakNode[] = []
    for (const node of nodes) {
      if (node.type === 'text' && typeof node.value === 'string' && /[\r\n]/.test(node.value)) {
        node.value.split(/\r?\n/).forEach((line, index) => {
          if (index > 0) next.push({ type: 'break' })
          if (line) next.push({ type: 'text', value: line })
        })
        continue
      }
      // A code block or an inline code span keeps its `value` and no children,
      // so its newlines are never rewritten: they are code, not layout.
      if (Array.isArray(node.children)) node.children = split(node.children)
      next.push(node)
    }
    return next
  }
  return (tree) => {
    if (Array.isArray(tree.children)) tree.children = split(tree.children)
  }
}
