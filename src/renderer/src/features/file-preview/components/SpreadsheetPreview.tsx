import { useUiLanguage } from '../../../lib/i18n'
import { filePreviewCopy } from '../lib/filePreviewUiCopy'
import { Box, Typography, useTheme } from '@mui/material'
import { type CSSProperties, Fragment, memo, useMemo } from 'react'
import {
  spreadsheetColumnLabel,
  type SpreadsheetPreviewModel
} from '../../../lib/spreadsheetPreview'

export const SpreadsheetPreview = memo(function SpreadsheetPreview({
  model
}: {
  model: SpreadsheetPreviewModel
}): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const firstCell = model.rows[0]?.[0] ?? ''
  const columns = useMemo(
    () => Array.from({ length: model.columnCount }, (_, index) => spreadsheetColumnLabel(index)),
    [model.columnCount]
  )
  const gridTemplateColumns = `48px repeat(${model.columnCount}, minmax(108px, 180px))`

  const borderColor = theme.palette.divider
  const paperBg = theme.palette.background.paper
  const textPrimary = theme.palette.text.primary
  const textSecondary = theme.palette.text.secondary
  const activeShadow = `inset 0 0 0 2px ${theme.palette.primary.main}`

  const headerCellStyle = useMemo<CSSProperties>(
    () => ({
      position: 'sticky',
      top: 0,
      zIndex: 3,
      height: 30,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      borderRight: `1px solid ${borderColor}`,
      borderBottom: `1px solid ${borderColor}`,
      backgroundColor: paperBg,
      color: textSecondary,
      userSelect: 'none'
    }),
    [borderColor, paperBg, textSecondary]
  )

  const rowHeaderStyle = useMemo<CSSProperties>(
    () => ({
      position: 'sticky',
      left: 0,
      zIndex: 2,
      height: 30,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-end',
      paddingRight: 8,
      borderRight: `1px solid ${borderColor}`,
      borderBottom: `1px solid ${borderColor}`,
      backgroundColor: paperBg,
      color: textSecondary,
      userSelect: 'none'
    }),
    [borderColor, paperBg, textSecondary]
  )

  const cellStyle = useMemo<CSSProperties>(
    () => ({
      height: 30,
      minWidth: 0,
      display: 'flex',
      alignItems: 'center',
      paddingLeft: 8,
      paddingRight: 8,
      borderRight: `1px solid ${borderColor}`,
      borderBottom: `1px solid ${borderColor}`,
      backgroundColor: 'transparent',
      color: textPrimary,
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis'
    }),
    [borderColor, textPrimary]
  )

  const activeCellStyle = useMemo<CSSProperties>(
    () => ({ ...cellStyle, boxShadow: activeShadow }),
    [cellStyle, activeShadow]
  )

  return (
    <Box
      data-phi-spreadsheet-preview="true"
      data-phi-spreadsheet-format={model.format}
      sx={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'transparent'
      }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1,
          py: 0.75,
          borderBottom: 1,
          borderColor: 'divider',
          flexShrink: 0
        }}
      >
        <Box
          component="span"
          data-phi-spreadsheet-name-box="true"
          sx={{
            flex: '0 0 64px',
            minWidth: 0,
            border: 1,
            borderColor: 'divider',
            borderRadius: 1,
            px: 1,
            py: 0.35,
            bgcolor: 'background.paper',
            color: 'text.secondary',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.78rem',
            textAlign: 'center'
          }}
        >
          A1
        </Box>
        <Box
          component="span"
          data-phi-spreadsheet-formula-bar="true"
          title={firstCell}
          sx={{
            flex: 1,
            minWidth: 0,
            border: 1,
            borderColor: 'divider',
            borderRadius: 1,
            px: 1,
            py: 0.35,
            bgcolor: 'background.paper',
            color: 'text.primary',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.78rem',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {firstCell}
        </Box>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0, minWidth: 0, overflow: 'auto' }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns,
            minWidth: 'max-content',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.82rem',
            lineHeight: 1.45
          }}
        >
          <div
            data-phi-spreadsheet-corner="true"
            style={{
              position: 'sticky',
              top: 0,
              left: 0,
              zIndex: 4,
              height: 30,
              borderRight: `1px solid ${borderColor}`,
              borderBottom: `1px solid ${borderColor}`,
              backgroundColor: paperBg
            }}
          />
          {columns.map((column) => (
            <div key={column} data-phi-spreadsheet-column={column} style={headerCellStyle}>
              {column}
            </div>
          ))}
          {model.rows.map((row, rowIndex) => (
            <Fragment key={`row-${rowIndex}`}>
              <span data-phi-spreadsheet-row={rowIndex + 1} style={rowHeaderStyle}>
                {rowIndex + 1}
              </span>
              {columns.map((columnLabel, columnIndex) => {
                const value = row[columnIndex] ?? ''
                const isActive = rowIndex === 0 && columnIndex === 0

                return (
                  <span
                    key={`${rowIndex}-${columnIndex}`}
                    data-phi-spreadsheet-cell={`${columnLabel}${rowIndex + 1}`}
                    title={value}
                    style={isActive ? activeCellStyle : cellStyle}
                  >
                    {value}
                  </span>
                )
              })}
            </Fragment>
          ))}
        </div>
      </Box>
      {model.rowsTruncated || model.columnsTruncated ? (
        <Typography
          data-phi-spreadsheet-truncated="true"
          variant="caption"
          color="text.secondary"
          sx={{ px: 1.25, py: 0.6, borderTop: 1, borderColor: 'divider', flexShrink: 0 }}
        >
          {filePreviewCopy.spreadsheetLimit(model.rows.length, model.columnCount)}
        </Typography>
      ) : null}
    </Box>
  )
})
