type MarkdownNode = {
  type: string
  value?: string
  children?: MarkdownNode[]
}

const SKIPPED_PARENT_TYPES = new Set(['code', 'inlineCode', 'html', 'link', 'math', 'inlineMath'])

function splitSoftBreaks(value: string): MarkdownNode[] {
  const parts = value.split(/\r?\n|\r/)
  const nodes: MarkdownNode[] = []
  parts.forEach((part, index) => {
    if (part.length > 0) {
      nodes.push({ type: 'text', value: part })
    }
    if (index < parts.length - 1) {
      nodes.push({ type: 'break' })
    }
  })
  return nodes
}

/**
 * Turns single newlines inside Markdown prose into hard `<br />` breaks so
 * multi-line chat messages written with Shift+Enter keep their line structure.
 */
export function remarkSoftBreaks(): (tree: MarkdownNode) => void {
  const visit = (node: MarkdownNode): void => {
    if (!node.children || SKIPPED_PARENT_TYPES.has(node.type)) return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && child.value && /[\r\n]/.test(child.value)) {
        return splitSoftBreaks(child.value)
      }
      visit(child)
      return [child]
    })
  }
  return visit
}
