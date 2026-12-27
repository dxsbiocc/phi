import { syntaxTree } from '@codemirror/language'
import type { EditorState, Range } from '@codemirror/state'
import { Decoration } from '@codemirror/view'

type SourceRange = { from: number; to: number }
type InlineFragment = SourceRange & { hidden: SourceRange[] }
type InlineMark = SourceRange & { className: string }
type MarkdownNode = ReturnType<typeof syntaxTree>['topNode']

const inlineClasses: Record<string, string> = {
  StrongEmphasis: 'phi-inline-strong',
  Emphasis: 'phi-inline-emphasis',
  Strikethrough: 'phi-inline-strike',
  InlineCode: 'phi-inline-code'
}

function childNodes(node: MarkdownNode): MarkdownNode[] {
  const children: MarkdownNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child)
  return children
}

function mergedRanges(ranges: SourceRange[]): SourceRange[] {
  if (ranges.length <= 1) return ranges
  ranges.sort((left, right) => left.from - right.from || left.to - right.to)
  const merged: SourceRange[] = []
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i]!
    const previous = merged.at(-1)
    if (previous && previous.to >= range.from) previous.to = Math.max(previous.to, range.to)
    else merged.push({ from: range.from, to: range.to })
  }
  return merged
}

function nearestFragment(
  fragments: InlineFragment[],
  position: number
): InlineFragment | undefined {
  let nearest: InlineFragment | undefined
  for (let i = 0; i < fragments.length; i += 1) {
    const fragment = fragments[i]!
    if (fragment.from > position || fragment.to < position) continue
    if (!nearest || fragment.to - fragment.from <= nearest.to - nearest.from) nearest = fragment
  }
  return nearest
}

function activeFragments(
  state: EditorState,
  fragments: InlineFragment[],
  focused: boolean,
  alwaysRendered: boolean
): Set<InlineFragment> | null {
  if (!focused || alwaysRendered || fragments.length === 0) return null
  let active: Set<InlineFragment> | null = null
  const ranges = state.selection.ranges
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i]!
    if (!range.empty) continue
    const nearest = nearestFragment(fragments, range.from)
    if (nearest) {
      active ??= new Set<InlineFragment>()
      active.add(nearest)
    }
  }
  return active
}

/** Keep presentation separate from the document so selection, copying and undo retain source. */
export function markdownInlinePresentation(
  state: EditorState,
  from: number,
  to: number,
  focused: boolean,
  alwaysRendered = false
): { hidden: SourceRange[]; marks: InlineMark[] } {
  const fragments: InlineFragment[] = []
  const marks: InlineMark[] = []
  syntaxTree(state).iterate({
    from,
    to,
    enter(ref) {
      const name = ref.name
      // Images and structural code remain the block renderer's responsibility.
      if (
        name === 'Image' ||
        name === 'FencedCode' ||
        name === 'CodeBlock' ||
        name === 'HTMLBlock' ||
        name === 'LinkReference'
      ) {
        return false
      }
      const className = inlineClasses[name]
      if (!className && name !== 'Link') return undefined
      if (ref.from < from || ref.to > to) return undefined

      const children = childNodes(ref.node)
      if (className) {
        const delimiters: SourceRange[] = []
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i]!
          const cn = child.name
          if (cn === 'EmphasisMark' || cn === 'StrikethroughMark' || cn === 'CodeMark') {
            delimiters.push({ from: child.from, to: child.to })
          }
        }
        if (delimiters.length < 2) return undefined
        fragments.push({
          from: ref.from,
          to: ref.to,
          hidden: delimiters
        })
        const contentFrom = delimiters[0]!.to
        const contentTo = delimiters[delimiters.length - 1]!.from
        if (contentFrom < contentTo) marks.push({ from: contentFrom, to: contentTo, className })
      } else {
        const opening = children.find((child) => child.name === 'LinkMark')
        const closing = children.find(
          (child) => child.name === 'LinkMark' && state.sliceDoc(child.from, child.to) === ']'
        )
        if (!opening || !closing) return undefined
        const hidden: SourceRange[] = [{ from: opening.from, to: opening.to }]
        let tailFrom = closing.from
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i]!
          if (child.from < closing.from) continue
          if (tailFrom < child.from) hidden.push({ from: tailFrom, to: child.from })
          hidden.push({ from: child.from, to: child.to })
          tailFrom = child.to
        }
        if (tailFrom < ref.to) hidden.push({ from: tailFrom, to: ref.to })
        fragments.push({ from: ref.from, to: ref.to, hidden })
        if (opening.to < closing.from)
          marks.push({ from: opening.to, to: closing.from, className: 'phi-inline-link' })
      }
      return undefined
    }
  })

  if (fragments.length === 0) return { hidden: [], marks }

  const active = activeFragments(state, fragments, focused, alwaysRendered)
  const hasNonEmptySelection =
    !alwaysRendered && state.selection.ranges.some((range) => !range.empty)
  const hidden: SourceRange[] = []
  for (let i = 0; i < fragments.length; i += 1) {
    const fragment = fragments[i]!
    if (active?.has(fragment)) continue
    for (let j = 0; j < fragment.hidden.length; j += 1) {
      const syntax = fragment.hidden[j]!
      if (
        hasNonEmptySelection &&
        state.selection.ranges.some(
          (range) => !range.empty && range.from < syntax.to && range.to > syntax.from
        )
      ) {
        continue
      }
      hidden.push(syntax)
    }
  }
  return { hidden: mergedRanges(hidden), marks }
}

const HIDDEN_REPLACE_DECORATION = Decoration.replace({ inclusive: false })
const MARK_DECORATION_BY_CLASS: Record<string, Decoration> = {
  'phi-inline-strong': Decoration.mark({ class: 'phi-inline-strong' }),
  'phi-inline-emphasis': Decoration.mark({ class: 'phi-inline-emphasis' }),
  'phi-inline-strike': Decoration.mark({ class: 'phi-inline-strike' }),
  'phi-inline-code': Decoration.mark({ class: 'phi-inline-code' }),
  'phi-inline-link': Decoration.mark({ class: 'phi-inline-link' })
}

export function markdownInlineDecorations(
  state: EditorState,
  from: number,
  to: number,
  focused: boolean,
  alwaysRendered = false
): Range<Decoration>[] {
  const { hidden, marks } = markdownInlinePresentation(state, from, to, focused, alwaysRendered)
  const out: Range<Decoration>[] = new Array(hidden.length + marks.length)
  let idx = 0
  for (let i = 0; i < hidden.length; i += 1) {
    const range = hidden[i]!
    out[idx++] = HIDDEN_REPLACE_DECORATION.range(range.from, range.to)
  }
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]!
    const dec =
      MARK_DECORATION_BY_CLASS[mark.className] ?? Decoration.mark({ class: mark.className })
    out[idx++] = dec.range(mark.from, mark.to)
  }
  return out
}
