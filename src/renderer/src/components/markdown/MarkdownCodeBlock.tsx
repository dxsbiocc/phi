import { Box, Button, Typography } from '@mui/material'
import { alpha, useTheme, type SxProps, type Theme } from '@mui/material/styles'
import {
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import { syntaxLanguageForMarkdownCode } from '../../lib/markdownCodeLanguage'
import { textFromNode } from '../../lib/markdownText'
import { highlightLine, type SyntaxLanguage, type SyntaxTokenKind } from '../../lib/syntaxHighlight'
import { syntaxTokenStyles } from '../../lib/syntaxTheme'
import { markdownCopy } from './markdownUiCopy'
import { MarkdownCodeActionsContext } from './MarkdownCodeActionsContext'

const ContentCopyIcon = PhiIcons.action.copy

const COPY_RESET_DELAY_MS = 1200

const CODE_BLOCK_CONTAINER_SX: SxProps<Theme> = (theme) => ({
  my: 1,
  borderRadius: 2,
  bgcolor:
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.04)
      : alpha(theme.palette.primary.main, 0.035),
  border: 1,
  borderColor: 'divider',
  overflow: 'hidden',
  maxWidth: '100%',
  color: 'text.primary'
})

const CODE_BLOCK_HEADER_SX: SxProps<Theme> = (theme) => ({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 1,
  px: 1.5,
  py: 0.75,
  borderBottom: 1,
  borderColor: 'divider',
  bgcolor:
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.035)
      : alpha(theme.palette.primary.main, 0.06)
})

const CODE_BLOCK_LANG_SX = {
  minWidth: 0,
  maxWidth: 160,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'text.secondary',
  fontFamily: 'var(--font-mono)'
} as const

const CODE_BLOCK_ACTIONS_SX = {
  display: 'flex',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: 0.5
} as const

const CODE_BLOCK_COPY_BTN_SX = {
  minHeight: 28,
  textTransform: 'none',
  color: 'text.secondary'
} as const

const CODE_BLOCK_PRE_SX = {
  m: 0,
  p: 1.5,
  overflowX: 'auto',
  maxWidth: '100%',
  fontFamily: 'var(--font-mono)',
  fontSize: '0.82rem',
  lineHeight: 1.6,
  color: 'text.primary',
  '& code': {
    color: 'inherit',
    fontWeight: 400
  }
} as const

const COPY_ICON_NODE = <ContentCopyIcon sx={{ fontSize: 15 }} />

function languageFromCodeChild(children: ReactNode): string | null {
  const child = Array.isArray(children) ? children[0] : children
  if (!isValidElement<{ className?: string }>(child)) return null

  const match = /language-([^\s]+)/.exec(child.props.className ?? '')
  return match?.[1] ?? null
}

function useCopyCodeFeedback(codeText: string): { copied: boolean; copyCode: () => void } {
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
        resetTimerRef.current = null
      }
    }
  }, [])

  const copyCode = useCallback((): void => {
    void navigator.clipboard.writeText(codeText).then(
      () => {
        setCopied(true)
        if (resetTimerRef.current !== null) {
          window.clearTimeout(resetTimerRef.current)
        }
        resetTimerRef.current = window.setTimeout(() => {
          resetTimerRef.current = null
          setCopied(false)
        }, COPY_RESET_DELAY_MS)
      },
      (error) => {
        console.error('Failed to copy code block:', error)
      }
    )
  }, [codeText])

  return { copied, copyCode }
}

const HighlightedCodeLine = memo(function HighlightedCodeLine({
  line,
  language,
  tokenStyles,
  trailingNewline
}: {
  line: string
  language: SyntaxLanguage
  tokenStyles: Record<SyntaxTokenKind, { readonly color: string }>
  trailingNewline: boolean
}): React.JSX.Element {
  const tokens = highlightLine(line, language)
  return (
    <Fragment>
      {tokens.map((token, tokenIndex) => (
        <span key={tokenIndex} data-phi-syntax-token={token.kind} style={tokenStyles[token.kind]}>
          {token.value}
        </span>
      ))}
      {trailingNewline ? '\n' : null}
    </Fragment>
  )
})

const HighlightedCodeContent = memo(function HighlightedCodeContent({
  codeText,
  language
}: {
  codeText: string
  language: SyntaxLanguage
}): React.JSX.Element {
  const theme = useTheme()
  const tokenStyles = syntaxTokenStyles(theme)
  const lines = useMemo(
    () => (language === 'plain' ? [] : codeText.split('\n')),
    [codeText, language]
  )

  if (language === 'plain') {
    return (
      <code data-phi-markdown-code="plain" data-phi-markdown-code-language="plain">
        <span data-phi-syntax-token="plain" style={tokenStyles.plain}>
          {codeText || ' '}
        </span>
      </code>
    )
  }

  return (
    <code data-phi-markdown-code="highlighted" data-phi-markdown-code-language={language}>
      {lines.map((line, lineIndex) => (
        <HighlightedCodeLine
          key={lineIndex}
          line={line}
          language={language}
          tokenStyles={tokenStyles}
          trailingNewline={lineIndex < lines.length - 1}
        />
      ))}
    </code>
  )
})

const CodeBlockHeader = memo(function CodeBlockHeader({
  languageLabel,
  copied,
  onCopy,
  action
}: {
  languageLabel: string
  copied: boolean
  onCopy: () => void
  action: ReactNode
}): React.JSX.Element {
  return (
    <Box sx={CODE_BLOCK_HEADER_SX}>
      <Typography variant="caption" sx={CODE_BLOCK_LANG_SX} title={languageLabel}>
        {languageLabel}
      </Typography>
      <Box sx={CODE_BLOCK_ACTIONS_SX}>
        {action}
        <Button
          size="small"
          variant="text"
          startIcon={COPY_ICON_NODE}
          onClick={onCopy}
          sx={CODE_BLOCK_COPY_BTN_SX}
        >
          {copied ? markdownCopy.copied : markdownCopy.copy}
        </Button>
      </Box>
    </Box>
  )
})

export const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  children,
  allowActions = false
}: {
  children?: ReactNode
  allowActions?: boolean
}): React.JSX.Element {
  useUiLanguage()
  const renderAction = useContext(MarkdownCodeActionsContext)
  const language = languageFromCodeChild(children)
  const languageLabel = language ?? markdownCopy.code
  const syntaxLanguage = syntaxLanguageForMarkdownCode(language)
  const codeText = textFromNode(children).replace(/\n$/, '')
  const { copied, copyCode } = useCopyCodeFeedback(codeText)
  const action =
    allowActions && language && codeText.trim() ? renderAction?.(language, codeText) : null

  return (
    <Box sx={CODE_BLOCK_CONTAINER_SX}>
      <CodeBlockHeader
        languageLabel={languageLabel}
        copied={copied}
        onCopy={copyCode}
        action={action}
      />
      <Box component="pre" sx={CODE_BLOCK_PRE_SX}>
        <HighlightedCodeContent codeText={codeText} language={syntaxLanguage} />
      </Box>
    </Box>
  )
})
