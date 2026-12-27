import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { connectorCopy } from '../lib/connectorCopy'
import { memo, useState } from 'react'
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { FeaturedMcpConnector } from '../../../../../shared/mcpConnectorCatalog'
import { McpInlineNote } from './McpInlineNote'

export const McpApiKeyDialog = memo(function McpApiKeyDialog({
  connector,
  value,
  verified,
  installed,
  busy,
  error,
  onChange,
  onClose,
  onSubmit
}: {
  connector: FeaturedMcpConnector | null
  value?: string
  verified: boolean
  installed: boolean
  busy: boolean
  error: string | null
  onChange?: (value: string) => void
  onClose: () => void
  onSubmit: (submittedValue: string) => void
}): React.JSX.Element {
  useUiLanguage()

  const [activeConnectorId, setActiveConnectorId] = useState<string | null>(connector?.id ?? null)
  const [localValue, setLocalValue] = useState('')
  const currentConnectorId = connector?.id ?? null
  if (currentConnectorId !== activeConnectorId) {
    setActiveConnectorId(currentConnectorId)
    setLocalValue('')
  }

  const effectiveValue = value ?? localValue
  const handleChange = (nextValue: string): void => {
    if (onChange) onChange(nextValue)
    else setLocalValue(nextValue)
  }

  const name = connector?.name ?? ''
  const canUseSavedKey = verified && !installed
  const canSubmit = Boolean(effectiveValue.trim()) || canUseSavedKey

  const handleClose = (): void => {
    if (busy) return
    if (!onChange) setLocalValue('')
    onClose()
  }

  const handleSubmit = (): void => {
    if (busy || !canSubmit) return
    onSubmit(effectiveValue)
  }

  return (
    <Dialog
      open={Boolean(connector)}
      onClose={busy ? undefined : handleClose}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle>
        {installed
          ? verified
            ? connectorCopy.updateNamedKey(name)
            : connectorCopy.verifyNamedKey(name)
          : connectorCopy.addNamed(name)}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {connectorCopy.apiKeyIntro(name)}
          </Typography>
          {connector?.apiKey && (
            <Button
              component="a"
              href={connector.apiKey.obtainUrl}
              target="_blank"
              rel="noreferrer"
              size="small"
              sx={{ alignSelf: 'flex-start', pl: 0 }}
            >
              {connectorCopy.obtainKey(name)}
            </Button>
          )}
          {connector?.id === 'serpapi' && (
            <McpInlineNote>{connectorCopy.serpApiDisclosure}</McpInlineNote>
          )}
          <TextField
            autoFocus
            fullWidth
            type="password"
            label={connectorCopy.apiKeyLabel}
            value={effectiveValue}
            onChange={(event) => handleChange(event.target.value)}
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && canSubmit && !busy) handleSubmit()
            }}
          />
          {canUseSavedKey && !effectiveValue && (
            <Typography variant="body2" color="text.secondary">
              {connectorCopy.existingKeyHint}
            </Typography>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button disabled={busy} onClick={handleClose}>
          {resourceUi.cancel}
        </Button>
        <Button variant="contained" disabled={busy || !canSubmit} onClick={handleSubmit}>
          {busy
            ? connectorCopy.verifying
            : effectiveValue.trim()
              ? installed
                ? verified
                  ? connectorCopy.verifyUpdate
                  : connectorCopy.verifySave
                : connectorCopy.verifyAdd
              : connectorCopy.addConnector}
        </Button>
      </DialogActions>
    </Dialog>
  )
})
