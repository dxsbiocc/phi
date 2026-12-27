import { memo, useMemo } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { filePreviewCopy } from '../lib/filePreviewUiCopy'
import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import {
  highlightLine,
  languageForPath,
  type SyntaxToken,
  type SyntaxTokenKind
} from '../../../lib/syntaxHighlight'
import { syntaxTokenStyles } from '../../../lib/syntaxTheme'
import type { FilePreview } from '../../../types'

const LARGE_CODE_PREVIEW_RENDER_LINE_LIMIT = 1200
const LARGE_CODE_PREVIEW_HIGHLIGHT_BYTES_LIMIT = 160000
const LARGE_CODE_PREVIEW_LINE_COUNT_LIMIT = 4000

const CONTAINER_SX = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: 'auto',
  bgcolor: 'transparent',
  fontFamily: 'var(--font-mono)',
  fontSize: '0.82rem',
  lineHeight: 1.55
} as const

const LINE_ROW_SX = {
  display: 'grid',
  gridTemplateColumns: '48px minmax(0, 1fr)',
  minWidth: 'max-content'
} as const

const LINE_GUTTER_SX = {
  color: 'text.disabled',
  textAlign: 'right',
  pr: 1.5,
  userSelect: 'none',
  borderRight: 1,
  borderColor: 'divider'
} as const

const LINE_CODE_SX = {
  display: 'block',
  whiteSpace: 'pre',
  px: 1.5,
  color: 'text.primary'
} as const

const LIGHTWEIGHT_BANNER_SX = {
  borderTop: 1,
  borderColor: 'divider',
  color: 'text.secondary',
  px: 1.5,
  py: 1,
  pl: '60px',
  whiteSpace: 'normal'
} as const

function plainTokensForLine(line: string): SyntaxToken[] {
  return [{ kind: 'plain', value: line || ' ' }]
}

const CodePreviewLine = memo(function CodePreviewLine({
  lineNumber,
  tokens,
  tokenStyles
}: {
  lineNumber: number
  tokens: readonly SyntaxToken[]
  tokenStyles: Record<SyntaxTokenKind, { readonly color: string }>
}): React.JSX.Element {
  return (
    <Box sx={LINE_ROW_SX}>
      <Box component="span" sx={LINE_GUTTER_SX}>
        {lineNumber}
      </Box>
      <Box component="code" sx={LINE_CODE_SX}>
        {tokens.map((token, tokenIndex) => (
          <span key={tokenIndex} data-phi-syntax-token={token.kind} style={tokenStyles[token.kind]}>
            {token.value}
          </span>
        ))}
      </Box>
    </Box>
  )
})

export const CodePreview = memo(function CodePreview({
  file
}: {
  file: Extract<FilePreview, { kind: 'text' }>
}): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const tokenStyles = syntaxTokenStyles(theme)
  const language = languageForPath(file.path)
  const lines = useMemo(
    () => (file.content.length > 0 ? file.content.split('\n') : ['']),
    [file.content]
  )
  const useLightweightPreview =
    file.truncated ||
    file.previewBytes > LARGE_CODE_PREVIEW_HIGHLIGHT_BYTES_LIMIT ||
    lines.length > LARGE_CODE_PREVIEW_LINE_COUNT_LIMIT
  const renderedLines = useMemo(
    () =>
      useLightweightPreview && lines.length > LARGE_CODE_PREVIEW_RENDER_LINE_LIMIT
        ? lines.slice(0, LARGE_CODE_PREVIEW_RENDER_LINE_LIMIT)
        : lines,
    [lines, useLightweightPreview]
  )
  const highlightedLines = useMemo(
    () =>
      renderedLines.map((line) =>
        useLightweightPreview ? plainTokensForLine(line) : highlightLine(line, language)
      ),
    [language, renderedLines, useLightweightPreview]
  )
  const hiddenLineCount = lines.length - renderedLines.length

  return (
    <Box
      data-phi-syntax-language={language}
      data-phi-code-preview-mode={useLightweightPreview ? 'lightweight' : 'highlighted'}
      data-phi-code-preview-rendered-lines={renderedLines.length}
      data-phi-code-preview-total-lines={lines.length}
      sx={CONTAINER_SX}
    >
      {highlightedLines.map((tokens, index) => (
        <CodePreviewLine
          key={index}
          lineNumber={index + 1}
          tokens={tokens}
          tokenStyles={tokenStyles}
        />
      ))}
      {useLightweightPreview ? (
        <Box data-phi-code-preview-optimized="true" sx={LIGHTWEIGHT_BANNER_SX}>
          {filePreviewCopy.lightweightPreview}
          {hiddenLineCount > 0
            ? filePreviewCopy.lineLimit(
                renderedLines.length.toLocaleString(getUiLocale()),
                lines.length.toLocaleString(getUiLocale())
              )
            : ''}
          .
        </Box>
      ) : null}
    </Box>
  )
})
