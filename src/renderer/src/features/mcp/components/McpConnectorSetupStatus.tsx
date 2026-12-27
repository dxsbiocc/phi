import { useUiLanguage } from '../../../lib/i18n'
import { connectorCopy } from '../lib/connectorCopy'
import { CircularProgress, Stack, Typography } from '@mui/material'
import type { McpConnectorSetupProgress } from '../../../../../shared/mcpConnectorCatalog'
import { connectorSetupActive, connectorSetupLabel } from '../lib/connectorSetupPresentation'
import { McpInlineNote } from './McpInlineNote'

export function McpConnectorSetupStatus({
  setup
}: {
  setup?: McpConnectorSetupProgress
}): React.JSX.Element | null {
  useUiLanguage()

  if (!setup || setup.phase === 'installed' || setup.phase === 'removed') return null
  const working = connectorSetupActive(setup)
  const tone = setup.phase === 'failed' ? 'error' : setup.phase === 'ready' ? 'success' : 'neutral'
  const variant = setup.phase === 'ready' ? 'plain' : 'inset'

  return (
    <McpInlineNote
      tone={tone}
      variant={variant}
      icon={working ? <CircularProgress size={15} /> : undefined}
      role={setup.phase === 'failed' ? 'alert' : 'status'}
      sx={{ mb: 2.5 }}
    >
      <Stack spacing={0.25}>
        <Typography variant="body2" sx={{ color: 'inherit', fontSize: '0.8125rem' }}>
          {connectorSetupLabel(setup.phase)}
        </Typography>
        {setup.error && (
          <Typography variant="body2" sx={{ color: 'inherit', fontSize: '0.8125rem' }}>
            {setup.error}
          </Typography>
        )}
        {setup.phase === 'starting' && (
          <Typography variant="caption" color="text.secondary">
            {connectorCopy.firstStartDownload}
          </Typography>
        )}
      </Stack>
    </McpInlineNote>
  )
}
