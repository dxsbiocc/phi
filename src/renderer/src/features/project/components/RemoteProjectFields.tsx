import { projectCopy } from '../lib/projectCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Alert, Button, MenuItem, Stack, TextField, Tooltip } from '@mui/material'

import { PhiIcons } from '../../../icons'
import type { RemoteHostProfile } from '../../../types'
import { projectFieldSx, projectIconButtonSx } from '../lib/projectControlStyles'
import { RemoteDirectoryTree } from './RemoteDirectoryTree'

const ManageServersIcon = PhiIcons.nav.settings

function remoteHostLabel(host: RemoteHostProfile): string {
  const label = host.label.trim()
  const alias = host.hostAlias.trim()
  return label === alias ? label : `${label} · ${alias}`
}

export function RemoteProjectFields({
  hosts,
  hostsLoading,
  hostsError,
  hostProfileId,
  remoteRoot,
  onHostChange,
  onRemoteRootChange,
  onOpenRemoteSettings
}: {
  hosts: RemoteHostProfile[]
  hostsLoading: boolean
  hostsError: string | null
  hostProfileId: string
  remoteRoot: string
  onHostChange: (id: string) => void
  onRemoteRootChange: (path: string) => void
  onOpenRemoteSettings: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Stack spacing={1.5}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
        <TextField
          select
          size="small"
          fullWidth
          label={projectCopy.sSHServer}
          value={hostProfileId}
          onChange={(event) => onHostChange(event.target.value)}
          helperText={hostsLoading ? projectCopy.loadingServers : undefined}
          sx={projectFieldSx}
        >
          <MenuItem value="">{projectCopy.chooseAServer}</MenuItem>
          {hosts.map((host) => (
            <MenuItem key={host.id} value={host.id}>
              {remoteHostLabel(host)}
            </MenuItem>
          ))}
        </TextField>
        <Tooltip title={projectCopy.manageServers}>
          <Button
            variant="outlined"
            color="inherit"
            aria-label={projectCopy.manageServers}
            onClick={onOpenRemoteSettings}
            sx={projectIconButtonSx}
          >
            <ManageServersIcon size={18} />
          </Button>
        </Tooltip>
      </Stack>
      {hostsError && <Alert severity="error">{hostsError}</Alert>}
      {!hostsLoading && !hostsError && hosts.length === 0 && (
        <Alert severity="info">{projectCopy.noSSHHostsFoundAddOneManuallyInRemoteSettings}</Alert>
      )}
      {hostProfileId ? (
        <RemoteDirectoryTree
          key={hostProfileId}
          hostProfileId={hostProfileId}
          selectedPath={remoteRoot}
          onSelectPath={onRemoteRootChange}
        />
      ) : null}
    </Stack>
  )
}
