import { memo, useCallback, useEffect, useId, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Tab,
  Tabs,
  TextField
} from '@mui/material'
import type {
  LocalMcpConnectorRequest,
  RemoteMcpConnectorOptions
} from '../../../../../shared/mcpConnectorCatalog'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { connectorCopy } from '../lib/connectorCopy'
import { resolveCustomConnectorTab, type ConnectorTab } from '../lib/customConnectorTabs'
import {
  buildLocalConnectorRequest,
  draftToFormState,
  emptyLocalConnectorDraft,
  localConnectorDraftError,
  type LocalConnectorDraft,
  type LocalConnectorInitialDraft
} from '../lib/localConnectorDraft'
import { McpLocalConnectConfirmDialog } from './McpLocalConnectConfirmDialog'
import { McpLocalConnectorForm, type LocalMcpRuntimeOption } from './McpLocalConnectorForm'

const TABS_SX = { px: 3 } as const
const NAME_FIELD_SX = { mt: 1, mb: 2 } as const
const ALERT_SX = { mt: 2 } as const
const ICON_OPEN_SX = { display: 'flex', transform: 'rotate(180deg)' } as const
const ICON_CLOSED_SX = { display: 'flex' } as const
const ADVANCED_OPEN_BTN_SX = { mt: 2, mb: 1, color: 'text.primary' } as const
const ADVANCED_CLOSED_BTN_SX = { mt: 2, mb: 0, color: 'text.primary' } as const

export interface McpCustomConnectorDialogProps {
  open: boolean
  busy: boolean
  authorizing?: boolean
  error: string | null
  localAvailable?: boolean
  initialDraft?: LocalConnectorInitialDraft
  onClose: () => void
  onSubmit: (name: string, url: string, options?: RemoteMcpConnectorOptions) => void
  onSubmitLocal?: (request: LocalMcpConnectorRequest) => void | Promise<void>
}

const McpRemoteConnectorForm = memo(function McpRemoteConnectorForm({
  busy,
  name,
  url,
  advancedOpen,
  authenticationId,
  clientId,
  clientSecret,
  missingClientId,
  onNameChange,
  onUrlChange,
  onToggleAdvanced,
  onClientIdChange,
  onClientSecretChange
}: {
  busy: boolean
  name: string
  url: string
  advancedOpen: boolean
  authenticationId: string
  clientId: string
  clientSecret: string
  missingClientId: boolean
  onNameChange: (value: string) => void
  onUrlChange: (value: string) => void
  onToggleAdvanced: () => void
  onClientIdChange: (value: string) => void
  onClientSecretChange: (value: string) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <>
      <TextField
        autoFocus
        disabled={busy}
        fullWidth
        label={resourceUi.name}
        value={name}
        onChange={(event) => onNameChange(event.target.value)}
        helperText={connectorCopy.remoteNameHint}
        sx={NAME_FIELD_SX}
      />
      <TextField
        fullWidth
        disabled={busy}
        label={connectorCopy.serverUrl}
        value={url}
        onChange={(event) => onUrlChange(event.target.value)}
        placeholder="https://example.com/mcp"
      />
      <Button
        type="button"
        disabled={busy}
        aria-expanded={advancedOpen}
        aria-controls={authenticationId}
        onClick={onToggleAdvanced}
        startIcon={
          <Box sx={advancedOpen ? ICON_OPEN_SX : ICON_CLOSED_SX}>
            <PhiIcons.action.expand size={16} />
          </Box>
        }
        sx={advancedOpen ? ADVANCED_OPEN_BTN_SX : ADVANCED_CLOSED_BTN_SX}
      >
        {connectorCopy.advancedSettings}
      </Button>
      <Collapse in={advancedOpen} id={authenticationId}>
        <TextField
          fullWidth
          disabled={busy}
          label={connectorCopy.optionalClientId}
          value={clientId}
          onChange={(event) => onClientIdChange(event.target.value)}
          autoComplete="off"
          error={missingClientId}
          helperText={missingClientId ? connectorCopy.clientIdRequired : undefined}
          sx={NAME_FIELD_SX}
        />
        <TextField
          fullWidth
          disabled={busy}
          label={connectorCopy.optionalClientSecret}
          type="password"
          value={clientSecret}
          onChange={(event) => onClientSecretChange(event.target.value)}
          autoComplete="new-password"
        />
      </Collapse>
    </>
  )
})

export const McpCustomConnectorDialog = memo(function McpCustomConnectorDialog({
  open,
  busy,
  authorizing = false,
  error,
  localAvailable = true,
  initialDraft,
  onClose,
  onSubmit,
  onSubmitLocal
}: McpCustomConnectorDialogProps): React.JSX.Element {
  useUiLanguage()

  const [tab, setTab] = useState<ConnectorTab>(initialDraft?.tab ?? 'remote')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [localDraft, setLocalDraft] = useState<LocalConnectorDraft>(() =>
    initialDraft ? draftToFormState(initialDraft, []) : emptyLocalConnectorDraft()
  )
  const [localConfirmRequest, setLocalConfirmRequest] = useState<LocalMcpConnectorRequest | null>(
    null
  )
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [runtimes, setRuntimes] = useState<LocalMcpRuntimeOption[]>([])
  const [runtimesLoading, setRuntimesLoading] = useState(localAvailable)
  const authenticationId = useId()
  const missingClientId = Boolean(clientSecret.trim() && !clientId.trim())
  const remoteCanSubmit = Boolean(name.trim() && url.trim() && !missingClientId)
  const localCanSubmit = localConnectorDraftError(localDraft) === null

  useEffect(() => {
    if (!open || !localAvailable) return undefined
    let active = true
    void window.api
      .listLocalMcpRuntimes()
      .then((entries) => {
        if (!active) return
        setRuntimes(entries)
        setLocalDraft((current) => {
          if (initialDraft) {
            return { ...current, runtime: draftToFormState(initialDraft, entries).runtime }
          }
          return current.runtime.kind === 'environment' && !current.runtime.ref && entries[0]
            ? { ...current, runtime: { kind: 'environment', ref: entries[0].ref } }
            : current
        })
      })
      .catch((cause: unknown) => {
        if (active) setLocalError(formatUserFacingError(cause))
      })
      .finally(() => {
        if (active) setRuntimesLoading(false)
      })
    return () => {
      active = false
    }
  }, [initialDraft, localAvailable, open])

  function submitRemote(): void {
    if (!remoteCanSubmit || busy) return
    const oauth = {
      ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
      ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {})
    }
    onSubmit(name.trim(), url.trim(), Object.keys(oauth).length ? { oauth } : undefined)
  }

  function submitLocal(): void {
    if (busy || !onSubmitLocal) return
    setLocalError(null)
    try {
      const request = buildLocalConnectorRequest(localDraft)
      setLocalConfirmRequest(request)
    } catch (cause) {
      setLocalError(formatUserFacingError(cause))
    }
  }

  async function confirmLocal(): Promise<void> {
    if (!localConfirmRequest || localSubmitting || !onSubmitLocal) return
    setLocalSubmitting(true)
    try {
      await onSubmitLocal(localConfirmRequest)
    } finally {
      setLocalSubmitting(false)
      setLocalConfirmRequest(null)
    }
  }

  function cancelLocalConfirm(): void {
    if (!localSubmitting) setLocalConfirmRequest(null)
  }

  const updateLocalDraft = useCallback((next: LocalConnectorDraft): void => {
    setLocalDraft(next)
    setLocalConfirmRequest(null)
    setLocalError(null)
  }, [])

  const toggleAdvanced = useCallback((): void => {
    setAdvancedOpen((value) => !value)
  }, [])

  const resolvedTab = resolveCustomConnectorTab(tab, localAvailable)
  const localTab = resolvedTab === 'local'
  const currentError = localTab ? (localError ?? error) : error

  return (
    <Dialog
      open={open}
      onClose={busy && !authorizing ? undefined : onClose}
      maxWidth={localTab ? 'sm' : 'xs'}
      fullWidth
    >
      <Box
        component="form"
        onSubmit={(event) => {
          event.preventDefault()
          if (localTab) submitLocal()
          else submitRemote()
        }}
      >
        <DialogTitle>{connectorCopy.addCustomConnector}</DialogTitle>
        <Tabs
          value={resolvedTab}
          onChange={(_event, value: ConnectorTab) => {
            setTab(resolveCustomConnectorTab(value, localAvailable))
            setLocalConfirmRequest(null)
            setLocalError(null)
          }}
          aria-label={connectorCopy.connectorType}
          sx={TABS_SX}
        >
          <Tab value="remote" label={connectorCopy.remoteHttps} disabled={busy} />
          {localAvailable ? (
            <Tab value="local" label={connectorCopy.localStdio} disabled={busy} />
          ) : null}
        </Tabs>
        <DialogContent>
          {localTab ? (
            <McpLocalConnectorForm
              busy={busy}
              runtimes={runtimes}
              runtimesLoading={runtimesLoading}
              draft={localDraft}
              onDraftChange={updateLocalDraft}
              runtimeHelperText={
                initialDraft &&
                !runtimesLoading &&
                localDraft.runtime.kind === 'environment' &&
                !localDraft.runtime.ref
                  ? initialDraft.runtimeHint === 'bun'
                    ? connectorCopy.bunMissing
                    : connectorCopy.chooseReadyRuntime
                  : undefined
              }
            />
          ) : (
            <McpRemoteConnectorForm
              busy={busy}
              name={name}
              url={url}
              advancedOpen={advancedOpen}
              authenticationId={authenticationId}
              clientId={clientId}
              clientSecret={clientSecret}
              missingClientId={missingClientId}
              onNameChange={setName}
              onUrlChange={setUrl}
              onToggleAdvanced={toggleAdvanced}
              onClientIdChange={setClientId}
              onClientSecretChange={setClientSecret}
            />
          )}
          {currentError ? (
            <Alert severity="error" sx={ALERT_SX}>
              {currentError}
            </Alert>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button type="button" onClick={onClose} disabled={busy && !authorizing}>
            {authorizing ? connectorCopy.cancelAuthorization : resourceUi.cancel}
          </Button>
          <Button
            variant="contained"
            type="submit"
            disabled={
              busy ||
              (localTab ? !localCanSubmit || runtimesLoading || !onSubmitLocal : !remoteCanSubmit)
            }
          >
            {localTab
              ? busy
                ? connectorCopy.starting
                : connectorCopy.add
              : authorizing
                ? connectorCopy.authorizing
                : busy
                  ? connectorCopy.adding
                  : connectorCopy.add}
          </Button>
        </DialogActions>
      </Box>
      {localConfirmRequest ? (
        <McpLocalConnectConfirmDialog
          open
          submitting={localSubmitting}
          request={localConfirmRequest}
          runtimes={runtimes}
          onCancel={cancelLocalConfirm}
          onConfirm={() => void confirmLocal()}
        />
      ) : null}
    </Dialog>
  )
})
