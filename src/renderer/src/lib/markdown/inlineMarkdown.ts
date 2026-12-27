import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range as StateRange,
  type Text
} from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { markdownInlineDecorations } from './markdownInlineDecorations'
import { markdownBlockDecorations, markdownBlockTheme } from './markdownBlockDecorations'
import { inlineMathRanges } from './markdownInlineMath'

export type MarkdownBlock = { from: number; to: number; name: string }
type RegisterWidget = (dom: HTMLElement, text: string, block: MarkdownBlock) => void

const OPENING_MATH_LINE_RE = /^ {0,3}(\${2,})[ \t]*$/
const CLOSING_MATH_RE_CACHE = new Map<number, RegExp>()
const MAX_FOCUSED_CURSOR_CACHE = 64

const blocksByDocument = new WeakMap<
  EditorState['doc'],
  { tree: ReturnType<typeof syntaxTree>; blocks: MarkdownBlock[] }
>()

function getClosingMathPattern(dollarCount: number): RegExp {
  let cached = CLOSING_MATH_RE_CACHE.get(dollarCount)
  if (!cached) {
    cached = new RegExp(`^ {0,3}[$]{${dollarCount},}[ \\t]*$`)
    CLOSING_MATH_RE_CACHE.set(dollarCount, cached)
  }
  return cached
}

/**
 * Scans CodeMirror B-tree `Text` leaf chunks directly without concatenating the
 * full document string to check whether any `$$` display-math delimiter exists.
 */
function docMayContainDisplayMath(doc: Text): boolean {
  if (doc.length < 4) return false
  const cursor = doc.iter()
  let prevEndedWithDollar = false
  while (!cursor.next().done) {
    const chunk = cursor.value
    if (chunk.length === 0) continue
    if (prevEndedWithDollar && chunk.charCodeAt(0) === 36) return true
    if (chunk.includes('$$')) return true
    prevEndedWithDollar = chunk.charCodeAt(chunk.length - 1) === 36
  }
  return false
}

/**
 * Single-pass $O(B + M)$ sweep subtracting non-overlapping sorted `math` ranges
 * from sorted `blocks` and interleaving `math` blocks in ascending `from` order.
 */
function subtractAndMergeMathBlocks(
  blocks: readonly MarkdownBlock[],
  math: readonly MarkdownBlock[]
): MarkdownBlock[] {
  if (math.length === 0) return blocks as MarkdownBlock[]
  const ordinary: MarkdownBlock[] = []
  let mIdx = 0
  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx]!
    while (mIdx < math.length && math[mIdx]!.to <= block.from) {
      mIdx += 1
    }
    let curFrom = block.from
    let scanIdx = mIdx
    while (scanIdx < math.length) {
      const range = math[scanIdx]!
      if (range.from >= block.to) break
      if (curFrom < range.from) {
        ordinary.push({ from: curFrom, to: range.from, name: block.name })
      }
      curFrom = Math.max(curFrom, range.to)
      if (curFrom >= block.to) break
      scanIdx += 1
    }
    if (curFrom < block.to) {
      ordinary.push({ from: curFrom, to: block.to, name: block.name })
    }
  }

  const merged: MarkdownBlock[] = []
  let i = 0
  let j = 0
  while (i < ordinary.length && j < math.length) {
    if (ordinary[i]!.from <= math[j]!.from) {
      merged.push(ordinary[i++]!)
    } else {
      merged.push(math[j++]!)
    }
  }
  while (i < ordinary.length) merged.push(ordinary[i++]!)
  while (j < math.length) merged.push(math[j++]!)
  return merged
}

/** Use whole syntax blocks so lists, tables and fenced code retain their structure. */
export function inlineMarkdownBlocks(state: EditorState): MarkdownBlock[] {
  const currentTree = syntaxTree(state)
  const cachedCurrent = blocksByDocument.get(state.doc)
  if (cachedCurrent?.tree === currentTree && currentTree.length >= state.doc.length) {
    return cachedCurrent.blocks
  }

  const tree = ensureSyntaxTree(state, state.doc.length, 25) ?? currentTree
  if (cachedCurrent?.tree === tree) return cachedCurrent.blocks

  const blocks: MarkdownBlock[] = []
  const codeBlocks: MarkdownBlock[] = []
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.to > node.from) {
      const block = { from: node.from, to: node.to, name: node.name }
      blocks.push(block)
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
        codeBlocks.push(block)
      }
    }
  }

  if (!docMayContainDisplayMath(state.doc)) {
    blocksByDocument.set(state.doc, { tree, blocks })
    return blocks
  }

  // The Markdown renderer understands display math, while the CommonMark tree splits
  // it at blank lines. Keep those source ranges together for the renderer.
  const math: MarkdownBlock[] = []
  let codeIdx = 0
  for (let number = 1; number <= state.doc.lines; number++) {
    const line = state.doc.line(number)
    if (!line.text.includes('$$')) continue
    const opening = OPENING_MATH_LINE_RE.exec(line.text)
    if (!opening) continue
    while (codeIdx < codeBlocks.length && codeBlocks[codeIdx]!.to <= line.from) {
      codeIdx += 1
    }
    if (
      codeIdx < codeBlocks.length &&
      codeBlocks[codeIdx]!.from <= line.from &&
      codeBlocks[codeIdx]!.to > line.from
    ) {
      continue
    }
    const closing = getClosingMathPattern(opening[1]!.length)
    let end: number | null = null
    while (++number <= state.doc.lines) {
      const candidate = state.doc.line(number)
      if (candidate.text.includes('$$') && closing.test(candidate.text)) {
        end = candidate.to
        break
      }
    }
    if (end === null) break
    const range = {
      from: line.from,
      to: end,
      name: 'Math'
    }
    const previous = math.at(-1)
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to)
    else math.push(range)
  }

  const result = subtractAndMergeMathBlocks(blocks, math)
  blocksByDocument.set(state.doc, { tree, blocks: result })
  return result
}

export function markdownBlockIsSelected(
  block: MarkdownBlock,
  state: EditorState,
  focused: boolean
): boolean {
  const ranges = state.selection.ranges
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i]!
    const hit = range.empty
      ? focused && range.from >= block.from && range.from <= block.to
      : range.from < block.to && range.to > block.from
    if (hit) return true
  }
  return false
}

/** Align visible characters with the original Markdown without serializing rendered HTML. */
export function markdownOffsetForVisibleText(source: string, prefix: string): number {
  let position = 0
  for (const character of prefix) {
    const found = source.indexOf(character, position)
    if (found >= 0) position = found + character.length
  }
  return position
}

function closestTextOffset(
  source: string,
  text: string,
  offset: number,
  approximate: number
): number {
  let closest = -1
  for (let at = source.indexOf(text); at >= 0; at = source.indexOf(text, at + 1)) {
    if (
      closest < 0 ||
      Math.abs(at + offset - approximate) < Math.abs(closest + offset - approximate)
    ) {
      closest = at
    }
  }
  return closest < 0 ? approximate : closest + offset
}

function clickedOffset(dom: HTMLElement, source: string, event: MouseEvent): number {
  const document = dom.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY)
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY)
  const node = caret?.offsetNode ?? range?.startContainer
  const offset = caret?.offset ?? range?.startOffset ?? 0
  if (!node || !dom.contains(node)) return 0
  const prefix = document.createRange()
  prefix.selectNodeContents(dom)
  prefix.setEnd(node, offset)
  const approximate = markdownOffsetForVisibleText(source, prefix.toString())
  // A text node usually maps exactly, including inside emphasis and fenced code.
  const text = node.nodeType === Node.TEXT_NODE ? node.textContent : null
  if (!text) return approximate
  return closestTextOffset(source, text, offset, approximate)
}

type MarkdownBlockWidgetOptions = {
  block: MarkdownBlock
  source: string
  references: string
  register: RegisterWidget
  unregister: (dom: HTMLElement) => void
  inline?: boolean
  stable?: boolean
}

class MarkdownBlockWidget extends WidgetType {
  readonly block: MarkdownBlock
  readonly source: string
  readonly references: string
  readonly register: RegisterWidget
  readonly unregister: (dom: HTMLElement) => void
  readonly inline: boolean
  readonly stable: boolean

  constructor(options: MarkdownBlockWidgetOptions) {
    super()
    this.block = options.block
    this.source = options.source
    this.references = options.references
    this.register = options.register
    this.unregister = options.unregister
    this.inline = options.inline ?? false
    this.stable = options.stable ?? false
  }

  eq(other: MarkdownBlockWidget): boolean {
    return (
      this.source === other.source &&
      this.references === other.references &&
      this.inline === other.inline &&
      this.stable === other.stable
    )
  }

  updateDOM(dom: HTMLElement, _view: EditorView, from: this): boolean {
    if (!this.stable || !from.stable || this.block.from !== from.block.from) return false
    dom.dataset.sourcePreview = this.source
    this.register(
      dom,
      this.references ? `${this.source}\n\n${this.references}` : this.source,
      this.block
    )
    return true
  }

  toDOM(view: EditorView): HTMLElement {
    const dom: HTMLElement = view.dom.ownerDocument.createElement(this.inline ? 'span' : 'div')
    dom.className = this.inline ? 'phi-inline-markdown-fragment' : 'phi-inline-markdown-block'
    dom.dataset.sourcePreview = this.source
    dom.addEventListener('mousedown', (event) => {
      if (
        event.button !== 0 ||
        view.state.readOnly ||
        (event.target instanceof Element &&
          (event.target.closest('button,input,textarea,select,[role="button"]') ||
            event.target.closest('[data-phi-notebook-code-input]') ||
            ((event.metaKey || event.ctrlKey) && event.target.closest('a'))))
      )
        return
      const offset = Math.min(this.source.length, clickedOffset(dom, this.source, event))
      const position = Math.min(view.state.doc.length, view.posAtDOM(dom, 0) + offset)
      event.preventDefault()
      view.dispatch({ selection: { anchor: position }, effects: focusEffect.of(true) })
      view.focus()
    })
    this.register(
      dom,
      this.references ? `${this.source}\n\n${this.references}` : this.source,
      this.block
    )
    return dom
  }

  destroy(dom: HTMLElement): void {
    this.unregister(dom)
  }
}

const focusEffect = StateEffect.define<boolean>()
const compositionEffect = StateEffect.define<boolean>()

type MarkdownDecorationOptions = {
  keepFencedCodeRendered?: boolean
  keepDisplayMathRendered?: boolean
  keepSyntaxHidden?: boolean
  alwaysInlineBlocks?: boolean
}

type MarkdownDecorationConfig = {
  register: RegisterWidget
  unregister: (dom: HTMLElement) => void
  options: MarkdownDecorationOptions
}

type MarkdownDecorationContext = MarkdownDecorationConfig & {
  state: EditorState
  focused: boolean
  references: string
}

type SourceRange = { from: number; to: number }

interface CachedDocDecorationPlan {
  readonly tree: ReturnType<typeof syntaxTree>
  readonly blocks: readonly MarkdownBlock[]
  readonly references: string
  readonly unselectedReplacements: Array<StateRange<Decoration> | undefined>
  readonly focusedCollapsedByPos: Map<number, DecorationSet>
  allUnselectedDecorationSet?: DecorationSet
}

const UNEDITABLE_INLINE_BLOCK_NAMES = new Set(['Table', 'CodeBlock', 'HTMLBlock', 'LinkReference'])

const docDecorationPlanCache = new WeakMap<
  Text,
  WeakMap<MarkdownDecorationConfig, CachedDocDecorationPlan>
>()

function extractLinkReferences(doc: Text, blocks: readonly MarkdownBlock[]): string {
  let references = ''
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    if (block.name !== 'LinkReference') continue
    const slice = doc.sliceString(block.from, block.to)
    references = references.length === 0 ? slice : `${references}\n${slice}`
  }
  return references
}

function getDocDecorationPlan(
  state: EditorState,
  config: MarkdownDecorationConfig
): CachedDocDecorationPlan {
  let byConfig = docDecorationPlanCache.get(state.doc)
  const currentTree = syntaxTree(state)
  if (byConfig) {
    const existingFast = byConfig.get(config)
    if (
      existingFast &&
      existingFast.tree === currentTree &&
      currentTree.length >= state.doc.length
    ) {
      return existingFast
    }
  }

  const tree = ensureSyntaxTree(state, state.doc.length, 25) ?? currentTree
  if (!byConfig) {
    byConfig = new WeakMap()
    docDecorationPlanCache.set(state.doc, byConfig)
  } else {
    const existing = byConfig.get(config)
    if (existing && existing.tree === tree) return existing
  }

  const blocks = inlineMarkdownBlocks(state)
  const plan: CachedDocDecorationPlan = {
    tree,
    blocks,
    references: extractLinkReferences(state.doc, blocks),
    unselectedReplacements: new Array<StateRange<Decoration> | undefined>(blocks.length),
    focusedCollapsedByPos: new Map<number, DecorationSet>()
  }
  byConfig.set(config, plan)
  return plan
}

function blockWidget(
  context: MarkdownDecorationContext,
  block: MarkdownBlock,
  inline = false,
  stable = false
): MarkdownBlockWidget {
  return new MarkdownBlockWidget({
    block,
    source: context.state.sliceDoc(block.from, block.to),
    references: context.references,
    register: context.register,
    unregister: context.unregister,
    inline,
    stable
  })
}

function blockReplacement(
  context: MarkdownDecorationContext,
  block: MarkdownBlock,
  stable: boolean
): StateRange<Decoration> {
  return Decoration.replace({
    block: true,
    inclusive: true,
    widget: blockWidget(context, block, false, stable)
  }).range(block.from, block.to)
}

function getCachedBlockReplacement(
  plan: CachedDocDecorationPlan,
  blockIndex: number,
  context: MarkdownDecorationContext,
  block: MarkdownBlock,
  stable: boolean
): StateRange<Decoration> {
  let cached = plan.unselectedReplacements[blockIndex]
  if (!cached) {
    cached = blockReplacement(context, block, stable)
    plan.unselectedReplacements[blockIndex] = cached
  }
  return cached
}

function addSyntaxWidgets(
  context: MarkdownDecorationContext,
  block: MarkdownBlock,
  blockText: string | null,
  decorations: StateRange<Decoration>[],
  widgets: SourceRange[]
): void {
  const { state, focused, options } = context
  if (blockText !== null) {
    if (!options.keepSyntaxHidden && !blockText.includes('![')) return
    if (options.keepSyntaxHidden && !blockText.includes('[')) return
  }
  syntaxTree(state).iterate({
    from: block.from,
    to: block.to,
    enter(node) {
      if (node.name !== 'Image' && !(options.keepSyntaxHidden && node.name === 'Link')) return
      if (node.from < block.from || node.to > block.to) return false
      const widgetBlock = { from: node.from, to: node.to, name: node.name }
      if (!options.keepSyntaxHidden && markdownBlockIsSelected(widgetBlock, state, focused))
        return false
      widgets.push(widgetBlock)
      decorations.push(
        Decoration.replace({
          widget: blockWidget(context, widgetBlock, true, Boolean(options.keepSyntaxHidden))
        }).range(node.from, node.to)
      )
      return false
    }
  })
}

function addInlineMathWidgets(
  context: MarkdownDecorationContext,
  block: MarkdownBlock,
  blockText: string | null,
  decorations: StateRange<Decoration>[],
  widgets: SourceRange[]
): void {
  if (!context.options.keepSyntaxHidden || !context.options.alwaysInlineBlocks) return
  const text = blockText ?? context.state.sliceDoc(block.from, block.to)
  if (!text.includes('$')) return
  for (const math of inlineMathRanges(text, block.from)) {
    if (widgets.some((widget) => math.from < widget.to && math.to > widget.from)) continue
    widgets.push({ from: math.from, to: math.to })
    const mathBlock = { from: math.from, to: math.to, name: 'InlineMath' }
    decorations.push(
      Decoration.replace({ widget: blockWidget(context, mathBlock, true, true) }).range(
        math.from,
        math.to
      )
    )
  }
}

function removeCoveredDecorations(
  decorations: StateRange<Decoration>[],
  widgets: SourceRange[]
): StateRange<Decoration>[] {
  if (widgets.length === 0) return decorations
  const sortedWidgets =
    widgets.length > 1 ? [...widgets].sort((a, b) => a.from - b.from || a.to - b.to) : widgets
  const kept: StateRange<Decoration>[] = []
  for (let i = 0; i < decorations.length; i += 1) {
    const range = decorations[i]!
    let lo = 0
    let hi = sortedWidgets.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sortedWidgets[mid]!.to <= range.from) lo = mid + 1
      else hi = mid
    }
    let exactMatch = false
    let overlapped = false
    for (let w = lo; w < sortedWidgets.length; w += 1) {
      const widget = sortedWidgets[w]!
      if (widget.from >= range.to && range.from < range.to) break
      if (widget.from > range.to) break
      if (range.from === widget.from && range.to === widget.to) {
        exactMatch = true
        break
      }
      if (range.from < widget.to && range.to > widget.from) {
        overlapped = true
      }
    }
    if (exactMatch || !overlapped) kept.push(range)
  }
  return kept
}

function syntaxIsSelected(context: MarkdownDecorationContext, from: number, to: number): boolean {
  const ranges = context.state.selection.ranges
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i]!
    const hit = range.empty
      ? context.focused && range.from >= from && range.from < to
      : range.from < to && range.to > from
    if (hit) return true
  }
  return false
}

function findSetextHeadingNode(
  state: EditorState,
  block: MarkdownBlock
): ReturnType<typeof syntaxTree>['topNode'] | null {
  let cur: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(
    block.from,
    1
  )
  while (cur) {
    if (cur.name === block.name && cur.from === block.from) return cur
    cur = cur.parent
  }
  return (
    syntaxTree(state)
      .topNode.getChildren(block.name)
      .find((candidate) => candidate.from === block.from) ?? null
  )
}

const HEADING_LINE_DECORATIONS: Record<string, Decoration> = {
  '1': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-1' }),
  '2': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-2' }),
  '3': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-3' }),
  '4': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-4' }),
  '5': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-5' }),
  '6': Decoration.line({ class: 'phi-inline-heading phi-inline-heading-6' })
}
const HEADING_PREFIX_REPLACE = Decoration.replace({ inclusive: false })
const SETEXT_UNDERLINE_REPLACE = Decoration.replace({ block: true, inclusive: true })

function isHeadingBlockName(name: string): boolean {
  return name.startsWith('ATXHeading') || name.startsWith('SetextHeading')
}

function headingDecorations(
  context: MarkdownDecorationContext,
  block: MarkdownBlock
): StateRange<Decoration>[] {
  if (!isHeadingBlockName(block.name)) return []
  const level = block.name.charAt(block.name.length - 1)
  const lineDec = HEADING_LINE_DECORATIONS[level]
  if (!lineDec) return []
  const { state, options } = context
  const line = state.doc.lineAt(block.from)
  const decorations = [lineDec.range(line.from)]
  const prefix = /^ {0,3}#{1,6}[ \t]+/.exec(line.text)
  if (
    prefix &&
    (options.keepSyntaxHidden ||
      !syntaxIsSelected(context, line.from, line.from + prefix[0].length))
  ) {
    decorations.push(HEADING_PREFIX_REPLACE.range(line.from, line.from + prefix[0].length))
  }
  if (!block.name.startsWith('Setext')) return decorations
  const node = findSetextHeadingNode(state, block)
  const marker = node?.getChild('HeaderMark')
  if (!marker || (!options.keepSyntaxHidden && syntaxIsSelected(context, marker.from, marker.to)))
    return decorations
  const underline = state.doc.lineAt(marker.from)
  decorations.push(
    SETEXT_UNDERLINE_REPLACE.range(underline.from, Math.min(state.doc.length, underline.to + 1))
  )
  return decorations
}

function canContainStructuralBlockMarkers(blockName: string): boolean {
  return blockName !== 'Paragraph' && !isHeadingBlockName(blockName)
}

function inlineDecorationsForBlock(
  context: MarkdownDecorationContext,
  block: MarkdownBlock
): StateRange<Decoration>[] {
  const { state, focused, options } = context
  const decorations = markdownInlineDecorations(
    state,
    block.from,
    block.to,
    focused,
    options.keepSyntaxHidden
  )
  if (canContainStructuralBlockMarkers(block.name)) {
    const blockDecs = markdownBlockDecorations(
      state,
      block.from,
      block.to,
      focused,
      options.keepSyntaxHidden
    )
    for (let i = 0; i < blockDecs.length; i += 1) decorations.push(blockDecs[i]!)
  }
  const blockText = block.to - block.from <= 2048 ? state.sliceDoc(block.from, block.to) : null
  const widgets: SourceRange[] = []
  addSyntaxWidgets(context, block, blockText, decorations, widgets)
  addInlineMathWidgets(context, block, blockText, decorations, widgets)
  const covered = removeCoveredDecorations(decorations, widgets)
  const headings = headingDecorations(context, block)
  if (headings.length === 0) return covered
  return [...headings, ...covered]
}

function isBlockStable(options: MarkdownDecorationOptions, blockName: string): boolean {
  return Boolean(
    (options.keepFencedCodeRendered && blockName === 'FencedCode') ||
    (options.keepDisplayMathRendered && blockName === 'Math')
  )
}

function hasAnyNonEmptySelection(state: EditorState): boolean {
  const ranges = state.selection.ranges
  for (let i = 0; i < ranges.length; i += 1) {
    if (!ranges[i]!.empty) return true
  }
  return false
}

function ensureAllUnselectedDecorationSet(
  plan: CachedDocDecorationPlan,
  context: MarkdownDecorationContext,
  options: MarkdownDecorationOptions
): DecorationSet {
  if (plan.allUnselectedDecorationSet) return plan.allUnselectedDecorationSet
  const { blocks } = plan
  const allRanges: StateRange<Decoration>[] = new Array(blocks.length)
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    allRanges[i] = getCachedBlockReplacement(
      plan,
      i,
      context,
      block,
      isBlockStable(options, block.name)
    )
  }
  const built = Decoration.set(allRanges, false)
  plan.allUnselectedDecorationSet = built
  return built
}

/**
 * Binary-searches the first block with `block.to >= pos` in $O(\log B)$.
 * Because `blocks` are sorted and non-overlapping (`block[i].to <= block[i+1].from`),
 * at most `blocks[lo]` and `blocks[lo + 1]` (when touching at `from === to === pos`)
 * can contain a collapsed cursor at `pos`.
 */
function findFirstBlockEndingAtOrAfter(blocks: readonly MarkdownBlock[], pos: number): number {
  let lo = 0
  let hi = blocks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (blocks[mid]!.to < pos) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function markdownDecorations(
  state: EditorState,
  focused: boolean,
  config: MarkdownDecorationConfig
): DecorationSet {
  const plan = getDocDecorationPlan(state, config)
  const { blocks, references } = plan
  if (blocks.length === 0) return Decoration.none

  const { options } = config
  const context: MarkdownDecorationContext = { ...config, state, focused, references }

  if (!options.alwaysInlineBlocks && !hasAnyNonEmptySelection(state)) {
    const baseSet = ensureAllUnselectedDecorationSet(plan, context, options)
    if (!focused) return baseSet

    // Collapsed cursor in focused block-mode editor (99% of typing & navigation transitions):
    // locate the 0–2 selected non-stable blocks in O(log B) and surgically update the persistent
    // RangeSet B-tree without scanning or rebuilding all unselected blocks.
    if (state.selection.ranges.length === 1) {
      const pos = state.selection.main.from
      const cachedAtPos = plan.focusedCollapsedByPos.get(pos)
      if (cachedAtPos) return cachedAtPos

      const candidateIdx = findFirstBlockEndingAtOrAfter(blocks, pos)
      let firstSelected = -1
      let secondSelected = -1
      for (let k = candidateIdx; k <= candidateIdx + 1 && k < blocks.length; k += 1) {
        const candidate = blocks[k]!
        if (pos > candidate.to || pos < candidate.from) continue
        if (isBlockStable(options, candidate.name)) continue
        if (firstSelected === -1) firstSelected = k
        else secondSelected = k
      }
      if (firstSelected === -1) return baseSet

      const removedFirst = plan.unselectedReplacements[firstSelected]!.value
      const removedSecond =
        secondSelected !== -1 ? plan.unselectedReplacements[secondSelected]!.value : null
      const filterFrom = blocks[firstSelected]!.from
      const filterTo =
        secondSelected !== -1 ? blocks[secondSelected]!.to : blocks[firstSelected]!.to
      const inlineAdd =
        secondSelected === -1
          ? inlineDecorationsForBlock(context, blocks[firstSelected]!)
          : [
              ...inlineDecorationsForBlock(context, blocks[firstSelected]!),
              ...inlineDecorationsForBlock(context, blocks[secondSelected]!)
            ]
      const updated = baseSet.update({
        filterFrom,
        filterTo,
        filter: (_from, _to, value) => value !== removedFirst && value !== removedSecond,
        add: inlineAdd,
        sort: true
      })
      if (plan.focusedCollapsedByPos.size >= MAX_FOCUSED_CURSOR_CACHE) {
        const oldest = plan.focusedCollapsedByPos.keys().next().value
        if (oldest !== undefined) plan.focusedCollapsedByPos.delete(oldest)
      }
      plan.focusedCollapsedByPos.set(pos, updated)
      return updated
    }
  }

  const out: StateRange<Decoration>[] = []
  let needsSort = false
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    const stable = isBlockStable(options, block.name)
    const uneditable =
      Boolean(options.alwaysInlineBlocks) && UNEDITABLE_INLINE_BLOCK_NAMES.has(block.name)
    if (
      stable ||
      uneditable ||
      (!options.alwaysInlineBlocks && !markdownBlockIsSelected(block, state, focused))
    ) {
      out.push(getCachedBlockReplacement(plan, i, context, block, stable))
    } else {
      const inlineRanges = inlineDecorationsForBlock(context, block)
      if (inlineRanges.length > 0) {
        needsSort = true
        for (let r = 0; r < inlineRanges.length; r += 1) {
          out.push(inlineRanges[r]!)
        }
      }
    }
  }
  return Decoration.set(out, needsSort)
}

type InlineMarkdownFieldValue = {
  focused: boolean
  composing: boolean
  tree: ReturnType<typeof syntaxTree>
  decorations: DecorationSet
}

type DecorateMarkdown = (state: EditorState, focused: boolean) => DecorationSet

function createInlineMarkdownField(
  decorate: DecorateMarkdown
): StateField<InlineMarkdownFieldValue> {
  return StateField.define<InlineMarkdownFieldValue>({
    create: (state) => ({
      focused: false,
      composing: false,
      tree: syntaxTree(state),
      decorations: decorate(state, false)
    }),
    update: (value, transaction) => {
      let { focused, composing } = value
      for (const effect of transaction.effects) {
        if (effect.is(focusEffect)) focused = effect.value
        if (effect.is(compositionEffect)) composing = effect.value
      }
      if (composing) {
        return {
          ...value,
          focused,
          composing,
          decorations: value.decorations.map(transaction.changes)
        }
      }
      if (
        !transaction.docChanged &&
        !transaction.selection &&
        !transaction.reconfigured &&
        focused === value.focused &&
        composing === value.composing &&
        syntaxTree(transaction.state) === value.tree
      )
        return value
      return {
        focused,
        composing,
        decorations: decorate(transaction.state, focused),
        tree: syntaxTree(transaction.state)
      }
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
  })
}

function queueFieldEffect(
  view: EditorView,
  field: StateField<InlineMarkdownFieldValue>,
  effect: 'focus' | 'composition',
  value: boolean
): void {
  // Focus can fire during CodeMirror DOM reconciliation; dispatch after that update completes.
  queueMicrotask(() => {
    const current = view.state.field(field, false)
    if (!current || !view.dom.isConnected) return
    const next = effect === 'focus' ? view.hasFocus : value
    if ((effect === 'focus' ? current.focused : current.composing) === next) return
    view.dispatch({ effects: (effect === 'focus' ? focusEffect : compositionEffect).of(next) })
  })
}

function inlineMarkdownEventHandlers(field: StateField<InlineMarkdownFieldValue>): Extension {
  return EditorView.domEventHandlers({
    focus: (_event, view) => {
      queueFieldEffect(view, field, 'focus', true)
      return false
    },
    blur: (_event, view) => {
      queueFieldEffect(view, field, 'focus', false)
      return false
    },
    compositionstart: (_event, view) => {
      queueFieldEffect(view, field, 'composition', true)
      return false
    },
    compositionend: (_event, view) => {
      queueFieldEffect(view, field, 'composition', false)
      return false
    }
  })
}

export function inlineMarkdownExtension(
  register: RegisterWidget,
  unregister: (dom: HTMLElement) => void,
  options: MarkdownDecorationOptions = {}
): Extension {
  const config = { register, unregister, options }
  const field = createInlineMarkdownField((state, focused) =>
    markdownDecorations(state, focused, config)
  )
  return [field, markdownBlockTheme, inlineMarkdownEventHandlers(field)]
}

export const inlineMarkdownTheme = EditorView.theme({
  '&.cm-editor': { fontSize: '0.95rem' },
  '&.cm-editor .cm-scroller': { fontFamily: 'var(--font-stack, sans-serif)', lineHeight: '1.7' },
  '&.cm-editor .cm-content': { padding: '20px 0' },
  '&.cm-editor .cm-line': { padding: '0 24px' },
  '.phi-inline-markdown-block': {
    padding: '0 24px',
    cursor: 'text',
    overflow: 'hidden',
    whiteSpace: 'normal'
  },
  '.phi-inline-markdown-block:empty::before': {
    content: 'attr(data-source-preview)',
    whiteSpace: 'pre-wrap'
  },
  '.phi-inline-heading': { fontWeight: '700', lineHeight: '1.6' },
  '.phi-inline-heading-1': { fontSize: '1.25rem', lineHeight: '1.4' },
  '.phi-inline-heading-2': { fontSize: '1rem', lineHeight: '1.5' },
  '.phi-inline-heading-3': { fontSize: '0.875rem', lineHeight: '1.57' },
  '.phi-inline-heading-4': { fontSize: '1rem' },
  '.phi-inline-heading-5, .phi-inline-heading-6': { fontSize: '1em' },
  '.phi-inline-strong': { fontWeight: '700' },
  '.phi-inline-emphasis': { fontStyle: 'italic' },
  '.phi-inline-strike': { textDecoration: 'line-through' },
  '.phi-inline-code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.9em',
    padding: '0.1em 0.3em',
    borderRadius: '4px'
  },
  '.phi-inline-link': { textDecoration: 'underline' },
  '.phi-inline-markdown-fragment [data-phi-markdown-rendered], .phi-inline-markdown-fragment [data-phi-markdown-rendered] > div, .phi-inline-markdown-fragment p':
    {
      display: 'inline',
      margin: '0 !important'
    }
})
