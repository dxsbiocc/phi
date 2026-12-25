import { HighlightStyle } from '@codemirror/language'
import type { Theme } from '@mui/material/styles'
import { tags } from '@lezer/highlight'
import type { SyntaxTokenKind } from './syntaxHighlight'

type NonPlainTokenKind = Exclude<SyntaxTokenKind, 'plain'>

const DARK_SYNTAX_COLORS: Record<NonPlainTokenKind, string> = {
  boolean: '#569CD6',
  comment: '#6A9955',
  function: '#DCDCAA',
  keyword: '#C586C0',
  number: '#B5CEA8',
  operator: '#D4D4D4',
  property: '#9CDCFE',
  punctuation: '#D4D4D4',
  string: '#CE9178',
  type: '#4EC9B0'
}

const LIGHT_SYNTAX_COLORS: Record<NonPlainTokenKind, string> = {
  boolean: '#0000FF',
  comment: '#008000',
  function: '#795E26',
  keyword: '#AF00DB',
  number: '#098658',
  operator: '#000000',
  property: '#001080',
  punctuation: '#000000',
  string: '#A31515',
  type: '#267F99'
}

const STYLE_MAP_CACHE = new Map<string, Record<SyntaxTokenKind, { readonly color: string }>>()

export function syntaxTokenColor(theme: Theme, kind: SyntaxTokenKind): string {
  if (kind === 'plain') return theme.palette.text.primary
  return theme.palette.mode === 'dark' ? DARK_SYNTAX_COLORS[kind] : LIGHT_SYNTAX_COLORS[kind]
}

export function syntaxTokenStyles(
  theme: Theme
): Record<SyntaxTokenKind, { readonly color: string }> {
  const mode = theme.palette.mode === 'dark' ? 'dark' : 'light'
  const textPrimary = theme.palette.text.primary
  const key = `${mode}\0${textPrimary}`
  const cached = STYLE_MAP_CACHE.get(key)
  if (cached) return cached

  const base = mode === 'dark' ? DARK_SYNTAX_COLORS : LIGHT_SYNTAX_COLORS
  const styles: Record<SyntaxTokenKind, { readonly color: string }> = {
    boolean: { color: base.boolean },
    comment: { color: base.comment },
    function: { color: base.function },
    keyword: { color: base.keyword },
    number: { color: base.number },
    operator: { color: base.operator },
    plain: { color: textPrimary },
    property: { color: base.property },
    punctuation: { color: base.punctuation },
    string: { color: base.string },
    type: { color: base.type }
  }
  if (STYLE_MAP_CACHE.size >= 16) {
    STYLE_MAP_CACHE.clear()
  }
  STYLE_MAP_CACHE.set(key, styles)
  return styles
}

export function codeMirrorHighlightStyle(theme: Theme): HighlightStyle {
  return HighlightStyle.define([
    { tag: tags.comment, color: syntaxTokenColor(theme, 'comment') },
    { tag: tags.keyword, color: syntaxTokenColor(theme, 'keyword') },
    { tag: [tags.atom, tags.bool], color: syntaxTokenColor(theme, 'boolean') },
    { tag: tags.number, color: syntaxTokenColor(theme, 'number') },
    { tag: tags.string, color: syntaxTokenColor(theme, 'string') },
    { tag: [tags.typeName, tags.className], color: syntaxTokenColor(theme, 'type') },
    { tag: [tags.propertyName, tags.attributeName], color: syntaxTokenColor(theme, 'property') },
    {
      tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
      color: syntaxTokenColor(theme, 'function')
    },
    { tag: tags.operator, color: syntaxTokenColor(theme, 'operator') },
    { tag: tags.punctuation, color: syntaxTokenColor(theme, 'punctuation') },
    { tag: tags.variableName, color: syntaxTokenColor(theme, 'plain') }
  ])
}
