/**
 * UTF-8 byte-budget folding for grouped L0 `<phi_capabilities>` sections.
 *
 * Pure module inside `phi-extension/lib` so it stays free of Node/Electron/SDK
 * dependencies and obeys the kernel boundary contract.
 */

import { utf8ByteLength } from '../../../../../shared/utf8Text'

export interface GroupedSection {
  readonly header: string
  readonly lines: readonly string[]
  readonly compactNames?: readonly string[]
  readonly foldable: boolean
  readonly searchType: 'plugin' | 'skill' | 'mcp' | 'wrapper'
}

function renderGroupedSectionText(s: GroupedSection): string {
  return `${s.header}\n${s.lines.join('\n')}`
}

function compactGroupedSectionText(s: GroupedSection): string {
  return s.compactNames && s.compactNames.length > 0
    ? `${s.header}\n${s.compactNames.join(', ')} (use \`capability_search({"type":"${s.searchType}","query":"<name>"})\`)`
    : foldGroupedSectionText(s)
}

function foldGroupedSectionText(s: GroupedSection): string {
  return `${s.header}\n(+${s.lines.length} installable; use \`capability_search({"type":"${s.searchType}","query":"<keywords>"})\`)`
}

const GROUPED_BLOCK_OPEN = '<phi_capabilities>\n\n'
const GROUPED_BLOCK_CLOSE = '\n\n</phi_capabilities>'
const GROUPED_BLOCK_WRAPPER_BYTES =
  utf8ByteLength(GROUPED_BLOCK_OPEN) + utf8ByteLength(GROUPED_BLOCK_CLOSE)

export function enforceGroupedL0Budget(
  sections: readonly GroupedSection[],
  maxChars: number
): string {
  const renderedSections = sections.map(renderGroupedSectionText)
  const sectionBytes = renderedSections.map(utf8ByteLength)
  let totalBytes =
    GROUPED_BLOCK_WRAPPER_BYTES +
    Math.max(0, sections.length - 1) * 2 +
    sectionBytes.reduce((sum, bytes) => sum + bytes, 0)

  const replaceSection = (idx: number, nextText: string, onlyIfSmaller: boolean): number => {
    const nextBytes = utf8ByteLength(nextText)
    if (onlyIfSmaller && nextBytes >= sectionBytes[idx]) return 0
    const delta = nextBytes - sectionBytes[idx]
    renderedSections[idx] = nextText
    sectionBytes[idx] = nextBytes
    totalBytes += delta
    return delta
  }

  const domainFoldOrder: number[] = []
  const workflowFoldOrder: number[] = []
  for (let idx = sections.length - 1; idx >= 0; idx -= 1) {
    const s = sections[idx]
    if (!s.foldable) continue
    if (s.searchType === 'wrapper') workflowFoldOrder.push(idx)
    else domainFoldOrder.push(idx)
  }

  const enforceGroupBudget = (order: readonly number[], budgetBytes: number): void => {
    let groupBytes = 0
    for (let i = 0; i < order.length; i += 1) groupBytes += sectionBytes[order[i]]
    if (groupBytes <= budgetBytes) return
    for (const idx of order) {
      if (groupBytes <= budgetBytes) return
      groupBytes += replaceSection(idx, compactGroupedSectionText(sections[idx]), false)
    }
    for (const idx of order) {
      if (groupBytes <= budgetBytes) return
      groupBytes += replaceSection(idx, foldGroupedSectionText(sections[idx]), false)
    }
  }

  enforceGroupBudget(domainFoldOrder, Math.min(1500, Math.floor(maxChars * 0.38)))
  enforceGroupBudget(workflowFoldOrder, Math.min(900, Math.floor(maxChars * 0.25)))

  if (totalBytes > maxChars) {
    const overflowOrder = [...domainFoldOrder, ...workflowFoldOrder]
    for (const idx of overflowOrder) {
      if (totalBytes <= maxChars) break
      replaceSection(idx, compactGroupedSectionText(sections[idx]), true)
    }
    for (const idx of overflowOrder) {
      if (totalBytes <= maxChars) break
      replaceSection(idx, foldGroupedSectionText(sections[idx]), false)
    }
  }

  return `${GROUPED_BLOCK_OPEN}${renderedSections.join('\n\n')}${GROUPED_BLOCK_CLOSE}`
}
