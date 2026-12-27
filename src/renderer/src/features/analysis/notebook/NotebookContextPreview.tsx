import { memo } from 'react'
import { Box, Chip, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'

import { useUiLanguage } from '../../../lib/i18n'
import type { AnalysisNotebookContextReference } from '../../../types'
import { analysisCopy } from '../lib/analysisUiCopy'
import { notebookContextKindLabel } from '../lib/notebookViewModel'
import { notebookAccentColor } from './notebookCellStyles'

function NotebookContextPreviewField({
  label,
  value,
  pre,
  dataAttribute
}: {
  label: string
  value?: string
  pre?: boolean
  dataAttribute?: string
}): React.JSX.Element | null {
  useUiLanguage()
  if (!value) return null

  return (
    <Box sx={{ mt: 1 }}>
      <Typography sx={{ mb: 0.45, color: 'text.secondary', fontSize: '0.72rem', fontWeight: 800 }}>
        {label}
      </Typography>
      <Typography
        component={pre ? 'pre' : 'div'}
        data-phi-notebook-ai-context-preview-code={dataAttribute === 'code' ? 'true' : undefined}
        data-phi-notebook-ai-context-preview-output={
          dataAttribute === 'output' ? 'true' : undefined
        }
        sx={{
          m: 0,
          px: 1,
          py: 0.75,
          borderRadius: 1,
          bgcolor: 'action.hover',
          fontFamily: 'var(--font-mono)',
          fontSize: '0.8rem',
          lineHeight: 1.45,
          overflow: 'hidden',
          overflowWrap: 'anywhere',
          whiteSpace: pre ? 'pre-wrap' : 'normal'
        }}
      >
        {value}
      </Typography>
    </Box>
  )
}

export const NotebookContextPreview = memo(function NotebookContextPreview({
  reference
}: {
  reference: AnalysisNotebookContextReference
}): React.JSX.Element {
  useUiLanguage()
  const preview = reference.preview
  const kindLabel = notebookContextKindLabel(reference.kind, reference.detail)

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        <Typography
          sx={{
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.95rem',
            fontWeight: 800
          }}
        >
          {reference.name}
        </Typography>
        <Chip
          size="small"
          label={kindLabel}
          sx={{
            height: 22,
            borderRadius: 999,
            bgcolor: (theme) => alpha(notebookAccentColor(theme, 'ai'), 0.12),
            color: (theme) => notebookAccentColor(theme, 'ai'),
            fontSize: '0.72rem',
            fontWeight: 800
          }}
        />
      </Box>

      {reference.kind === 'cell_output' ? (
        <>
          <NotebookContextPreviewField
            label={analysisCopy.codeLabel}
            value={preview?.code}
            pre
            dataAttribute="code"
          />
          <NotebookContextPreviewField
            label={analysisCopy.outputPreviewLabel}
            value={preview?.output}
            pre
            dataAttribute="output"
          />
        </>
      ) : null}

      {reference.kind === 'dataframe' ? (
        <>
          <NotebookContextPreviewField
            label={analysisCopy.sourceLabel}
            value={preview?.source ?? reference.detail}
            pre
          />
          <NotebookContextPreviewField label={analysisCopy.shapeLabel} value={preview?.shape} />
          {preview?.columns?.length ? (
            <Box sx={{ mt: 1, overflow: 'hidden', border: 1, borderColor: 'divider' }}>
              <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
                <Typography sx={{ px: 0.8, py: 0.55, fontWeight: 800 }}>
                  {analysisCopy.column}
                </Typography>
                <Typography sx={{ px: 0.8, py: 0.55, fontWeight: 800 }}>
                  {analysisCopy.type}
                </Typography>
              </Box>
              {preview.columns.map((column) => (
                <Box
                  key={column.name}
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    borderTop: 1,
                    borderColor: 'divider'
                  }}
                >
                  <Typography sx={{ px: 0.8, py: 0.55, fontFamily: 'var(--font-mono)' }}>
                    {column.name}
                  </Typography>
                  <Typography
                    sx={{
                      px: 0.8,
                      py: 0.55,
                      color: 'text.secondary',
                      fontFamily: 'var(--font-mono)'
                    }}
                  >
                    {column.type ?? ''}
                  </Typography>
                </Box>
              ))}
            </Box>
          ) : null}
        </>
      ) : null}

      {reference.kind === 'variable' ? (
        <>
          <NotebookContextPreviewField label={analysisCopy.typeLabel} value={reference.detail} />
          <NotebookContextPreviewField label={analysisCopy.valueLabel} value={preview?.value} pre />
        </>
      ) : null}

      {reference.kind === 'data_source' ? (
        <NotebookContextPreviewField
          label={analysisCopy.pathLabel}
          value={preview?.source ?? reference.name}
          pre
        />
      ) : null}
    </>
  )
})
