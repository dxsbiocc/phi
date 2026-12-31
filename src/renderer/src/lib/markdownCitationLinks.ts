import type { Element, ElementContent, Root, Text } from 'hast'

const SKIP_TAGS = new Set([
  'a',
  'code',
  'pre',
  'kbd',
  'samp',
  'script',
  'style',
  'textarea',
  'math'
])

const TRAILING_PUNCTUATION_RE = /[.,;:!?。，；：！？]+$/u
const CLOSING_BRACKET_PAIRS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
  '）': '（',
  '】': '【',
  '」': '「'
}

// Match explicit academic identifiers in prose or tables so deterministic
// bibliographic IDs always resolve to clickable canonical links.
// Use a positive printable-ASCII class (excluding quotes, angle brackets,
// backticks, and semicolons) so CJK text/punctuation and `DOI ...;PMID ...`
// are never swallowed and `/iu` Unicode case-folding never excludes ASCII S/K.
const CITATION_RE =
  /\b(?:(?:doi)\s*[:\s]\s*(10\.\d{4,9}\/[!#$%&()*+,\-./0-9:=?@A-Z[\\\]^_a-z{|}~]+)|(?:pmid)\s*[:\s]\s*(\d{4,10})\b|(?:pmcid\s*[:\s]\s*)?(PMC\d{5,10})\b|arXiv\s*:\s*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)\b)/giu

function trimDoiToken(raw: string): { trimmed: string; trailing: string } {
  let end = raw.length
  while (end > 0) {
    const slice = raw.slice(0, end)
    const punct = TRAILING_PUNCTUATION_RE.exec(slice)
    if (punct) {
      end -= punct[0].length
      continue
    }
    const lastChar = slice[slice.length - 1]
    const opener = CLOSING_BRACKET_PAIRS[lastChar]
    if (!opener) break
    const openCount = slice.split(opener).length - 1
    const closeCount = slice.split(lastChar).length - 1
    if (closeCount <= openCount) break
    end -= 1
  }
  return { trimmed: raw.slice(0, end), trailing: raw.slice(end) }
}

function buildCitationLink(match: RegExpExecArray): {
  label: string
  href: string
  trailing: string
} | null {
  const full = match[0]
  const [, doiRaw, pmid, pmcid, arxiv] = match
  if (doiRaw) {
    const { trimmed, trailing } = trimDoiToken(doiRaw)
    if (!/^10\.\d{4,9}\/\S+$/u.test(trimmed)) return null
    return {
      label: full.slice(0, full.length - trailing.length),
      href: `https://doi.org/${trimmed}`,
      trailing
    }
  }
  if (pmid) {
    return {
      label: full,
      href: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      trailing: ''
    }
  }
  if (pmcid) {
    return {
      label: full,
      href: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid.toUpperCase()}/`,
      trailing: ''
    }
  }
  if (arxiv) {
    return {
      label: full,
      href: `https://arxiv.org/abs/${arxiv}`,
      trailing: ''
    }
  }
  return null
}

function splitCitationText(value: string): ElementContent[] | null {
  CITATION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  let cursor = 0
  let nodes: ElementContent[] | null = null

  while ((match = CITATION_RE.exec(value)) !== null) {
    const link = buildCitationLink(match)
    if (!link) continue
    if (!nodes) nodes = []
    const start = match.index
    if (start > cursor) {
      nodes.push({ type: 'text', value: value.slice(cursor, start) })
    }
    const anchor: Element = {
      type: 'element',
      tagName: 'a',
      properties: { href: link.href },
      children: [{ type: 'text', value: link.label }]
    }
    nodes.push(anchor)
    cursor = start + match[0].length - link.trailing.length
  }

  if (!nodes) return null
  if (cursor < value.length) {
    nodes.push({ type: 'text', value: value.slice(cursor) })
  }
  return nodes
}

function hasKatexClass(node: Element): boolean {
  const cls: unknown = node.properties?.className
  if (Array.isArray(cls)) {
    return cls.some((item) => typeof item === 'string' && item.startsWith('katex'))
  }
  return typeof cls === 'string' && cls.includes('katex')
}

function shouldSkipElement(node: Element): boolean {
  return SKIP_TAGS.has(node.tagName) || hasKatexClass(node)
}

function transformChildren(children: ElementContent[]): void {
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (child.type === 'text') {
      const replacement = splitCitationText((child as Text).value)
      if (replacement) {
        children.splice(i, 1, ...replacement)
        i += replacement.length - 1
      }
      continue
    }
    if (child.type === 'element' && !shouldSkipElement(child)) {
      transformChildren(child.children)
    }
  }
}

export function rehypeAcademicCitationLinks(): (tree: Root) => void {
  return (tree) => {
    transformChildren(tree.children as ElementContent[])
  }
}
