import { Box, Typography } from '@mui/material'
import type { AnalysisNotebookContextReference } from '../lib/analysisNotebookTypes'
import { analysisCopy } from '../lib/analysisUiCopy'

export function DataframeColumnsTable({
  columns
}: {
  columns: NonNullable<NonNullable<AnalysisNotebookContextReference['preview']>['columns']>
}): React.JSX.Element {
  return (
    <Box sx={{ mt: 1, overflow: 'hidden', border: 1, borderColor: 'divider' }}>
      <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
        <Typography sx={{ px: 0.8, py: 0.55, fontWeight: 800 }}>{analysisCopy.column}</Typography>
        <Typography sx={{ px: 0.8, py: 0.55, fontWeight: 800 }}>{analysisCopy.type}</Typography>
      </Box>
      {columns.map((column) => (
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
  )
}
