import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, IconButton, Tooltip } from '@mui/material'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import {
  tableCardSurfaceColor,
  tableCopyButtonSurfaceColor,
  tableHeadSurfaceColor,
  tableHoverRowColor
} from '../../lib/tableSurface'
import { ColorPalette } from './MarkdownColorToken'
import { markdownCopy } from './markdownUiCopy'

const CopyIcon = PhiIcons.action.copy
const CheckIcon = PhiIcons.state.check

type CopyState = 'idle' | 'copied' | 'failed'

function tableElementToTsv(table: HTMLTableElement): string {
  const rows = Array.from(table.querySelectorAll('tr'))
  return rows
    .map((row) =>
      Array.from(row.querySelectorAll('th, td'))
        .map((cell) => (cell.textContent ?? '').replace(/[\t\r\n]+/gu, ' ').trim())
        .join('\t')
    )
    .join('\n')
}

export function MarkdownTable({
  children,
  colors = []
}: {
  children?: ReactNode
  colors?: string[]
}): React.JSX.Element {
  useUiLanguage()
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [copyState, setCopyState] = useState<CopyState>('idle')

  useEffect(() => {
    if (copyState === 'idle') return undefined
    const timer = window.setTimeout(() => setCopyState('idle'), 1600)
    return () => window.clearTimeout(timer)
  }, [copyState])

  const copyTsv = async (): Promise<void> => {
    const table = tableRef.current
    if (!table) return
    try {
      await navigator.clipboard.writeText(tableElementToTsv(table))
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  const copyLabel =
    copyState === 'copied'
      ? markdownCopy.tableCopied
      : copyState === 'failed'
        ? markdownCopy.tableCopyFailed
        : markdownCopy.copyTableTsv

  return (
    <Box data-phi-slot="markdown-table" sx={{ my: 1.5, minWidth: 0 }}>
      {colors.length > 0 && <ColorPalette colors={colors} />}
      <Box
        sx={(theme) => ({
          position: 'relative',
          minWidth: 0,
          overflow: 'hidden',
          border: 1,
          borderColor: 'divider',
          borderRadius: 2,
          bgcolor: tableCardSurfaceColor(theme),
          '@container phi-chat (max-width: 560px)': { borderRadius: 1.5 },
          '&:hover .phi-markdown-table-copy, &:focus-within .phi-markdown-table-copy': {
            opacity: 1,
            pointerEvents: 'auto'
          }
        })}
      >
        <Tooltip title={copyLabel}>
          <IconButton
            className="phi-markdown-table-copy"
            size="small"
            aria-label={copyLabel}
            onClick={() => void copyTsv()}
            sx={{
              position: 'absolute',
              top: 5,
              right: 5,
              zIndex: 3,
              width: 26,
              height: 26,
              opacity: copyState === 'idle' ? 0 : 1,
              pointerEvents: copyState === 'idle' ? 'none' : 'auto',
              color:
                copyState === 'copied'
                  ? 'success.main'
                  : copyState === 'failed'
                    ? 'error.main'
                    : 'text.secondary',
              bgcolor: tableCopyButtonSurfaceColor,
              border: 1,
              borderColor: 'divider',
              '&:hover': { bgcolor: 'background.paper', color: 'text.primary' }
            }}
          >
            {copyState === 'copied' ? (
              <CheckIcon size={14} aria-hidden="true" />
            ) : (
              <CopyIcon sx={{ fontSize: 14 }} aria-hidden="true" />
            )}
          </IconButton>
        </Tooltip>
        <Box sx={{ overflowX: 'auto', maxWidth: '100%' }}>
          <Box
            component="table"
            ref={tableRef}
            sx={(theme) => ({
              width: '100%',
              borderCollapse: 'collapse',
              textAlign: 'left',
              fontSize: '0.85rem',
              lineHeight: 1.55,
              fontVariantNumeric: 'tabular-nums',
              '& thead th': {
                bgcolor: tableHeadSurfaceColor(theme),
                color: 'text.primary',
                fontWeight: 700,
                whiteSpace: 'nowrap',
                px: 1.5,
                py: 0.9,
                borderBottom: '1px solid',
                borderBottomColor: 'divider',
                '@container phi-chat (max-width: 560px)': { px: 0.85, fontSize: '0.75rem' }
              },
              '& thead th:last-of-type': {
                pr: 5
              },
              '& tbody td': {
                px: 1.5,
                py: 0.9,
                verticalAlign: 'top',
                maxWidth: 360,
                wordBreak: 'normal',
                overflowWrap: 'break-word',
                borderBottom: '1px solid',
                borderBottomColor: 'divider',
                '@container phi-chat (max-width: 560px)': { px: 0.85, fontSize: '0.75rem' }
              },
              '& tbody tr': {
                transition: 'background-color 120ms ease'
              },
              '& tbody tr:hover': {
                bgcolor: tableHoverRowColor(theme)
              },
              '& tbody tr:last-of-type td': {
                borderBottom: 0
              }
            })}
          >
            {children}
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
