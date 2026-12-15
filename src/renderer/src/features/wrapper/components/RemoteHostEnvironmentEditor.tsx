import { useUiLanguage } from '../../../lib/i18n'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'
import { useState } from 'react'
import { Box, Button, Chip, Stack, TextField, Typography } from '@mui/material'

import type { RemoteHostProfile } from '../../../types'
import type { HostResourceStoreConfig } from '../../../../../shared/sharedReferenceTypes'
import {
  REMOTE_ENVIRONMENT_TOOL_IDS,
  remoteEnvironmentPathError,
  type RemoteEnvironmentSettingInput,
  type RemoteEnvironmentToolId,
  type RemoteEnvironmentToolPaths
} from '../../../../../shared/remoteEnvironmentTypes'
import {
  normalizeRemoteRuntimeRootValue,
  remoteRuntimeRootValueError
} from '../lib/remoteRuntimeRootUi'

const TOOL_FIELDS: ReadonlyArray<{
  id: RemoteEnvironmentToolId
  label: string
  managed: string
}> = [
  {
    id: 'nextflow',
    label: 'Nextflow',
    get managed() {
      return remoteSetupCopy.managedByPhi
    }
  },
  {
    id: 'jupyter',
    label: 'Jupyter',
    get managed() {
      return remoteSetupCopy.jupyterDetection
    }
  },
  {
    id: 'micromamba',
    label: 'micromamba',
    get managed() {
      return remoteSetupCopy.installedInRuntimeRoot
    }
  },
  {
    id: 'docker',
    label: 'Docker',
    get managed() {
      return remoteSetupCopy.detectFromServerPath
    }
  },
  {
    id: 'singularity',
    label: 'Singularity / Apptainer',
    get managed() {
      return remoteSetupCopy.detectFromServerPath
    }
  }
]

const PATH_INPUT_SLOT_PROPS = {
  input: { sx: { fontFamily: 'var(--font-mono)', fontSize: 13 } },
  inputLabel: {
    shrink: true,
    sx: {
      bgcolor: 'background.paper',
      px: 0.5,
      ml: -0.5,
      zIndex: 1
    }
  }
} as const

function toolPathError(value: string, label: string): string | null {
  const error = remoteEnvironmentPathError(value, label)
  if (!error) return null
  if (error === `${label} must not contain NUL or newline characters`) {
    return remoteSetupCopy.pathControlCharacterError(label)
  }
  if (error === `${label} must be an absolute path`) return remoteSetupCopy.pathAbsoluteError(label)
  if (error === `${label} must not contain .. path segments`) {
    return remoteSetupCopy.pathParentSegmentError(label)
  }
  return error
}

function toolExecutableError(id: RemoteEnvironmentToolId, value: string): string | null {
  const name = value.trim().split('/').at(-1)
  if (id === 'docker' && value.trim() && name !== 'docker') {
    return remoteSetupCopy.dockerPathError
  }
  if (id === 'singularity' && value.trim() && !['singularity', 'apptainer'].includes(name ?? '')) {
    return remoteSetupCopy.singularityPathError
  }
  return null
}

function trimmedToolPaths(paths: RemoteEnvironmentToolPaths): RemoteEnvironmentToolPaths {
  return Object.fromEntries(
    REMOTE_ENVIRONMENT_TOOL_IDS.flatMap((id) => {
      const path = paths[id]?.trim()
      return path ? [[id, path]] : []
    })
  )
}

function normalizeSharedEnvRoot(value: string): string {
  const trimmed = value.trim()
  return /^\/+$/.test(trimmed) ? '/' : trimmed.replace(/\/+$/, '')
}

export interface RemoteHostEnvironmentEditorProps {
  host: RemoteHostProfile
  resourceConfig?: HostResourceStoreConfig
  busy: boolean
  onSave: (
    host: RemoteHostProfile,
    input: RemoteEnvironmentSettingInput,
    resourceConfig?: HostResourceStoreConfig
  ) => void
}

export function RemoteHostEnvironmentEditor({
  host,
  resourceConfig,
  busy,
  onSave
}: RemoteHostEnvironmentEditorProps): React.JSX.Element {
  useUiLanguage()
  const initialSharedEnvRoots = (host.sharedEnvRoots ?? []).map(normalizeSharedEnvRoot)
  const initialRefRoot =
    resourceConfig && resourceConfig.sharingMode !== 'disabled' && resourceConfig.writableRoot
      ? normalizeSharedEnvRoot(resourceConfig.writableRoot)
      : ''
  const initialReadOnlyRefRoots = (resourceConfig?.readOnlyRoots ?? []).map(normalizeSharedEnvRoot)
  const [runtimeRoot, setRuntimeRoot] = useState(host.runtimeRoot ?? '')
  const [sharedEnvRoots, setSharedEnvRoots] = useState<string[]>(initialSharedEnvRoots)
  const [newSharedEnvRoot, setNewSharedEnvRoot] = useState('')
  const [sharedRefRoot, setSharedRefRoot] = useState(initialRefRoot)
  const [readOnlyRefRoots, setReadOnlyRefRoots] = useState<string[]>(initialReadOnlyRefRoots)
  const [newReadOnlyRefRoot, setNewReadOnlyRefRoot] = useState('')
  const [toolPaths, setToolPaths] = useState<RemoteEnvironmentToolPaths>(host.toolPaths ?? {})
  const pathErrors = (() => {
    const entries = TOOL_FIELDS.flatMap(({ id, label }) => {
      const value = toolPaths[id] ?? ''
      const error =
        toolPathError(value, remoteSetupCopy.toolPath(label)) ?? toolExecutableError(id, value)
      return error ? [[id, error] as const] : []
    })
    return Object.fromEntries(entries) as Partial<Record<RemoteEnvironmentToolId, string>>
  })()
  const normalizedRuntimeRoot = normalizeRemoteRuntimeRootValue(runtimeRoot.trim())
  const runtimeError = remoteRuntimeRootValueError(runtimeRoot.trim())
  const sharedEnvRootInputError = newSharedEnvRoot.trim()
    ? toolPathError(newSharedEnvRoot, remoteSetupCopy.sharedEnvRootsLabel)
    : null
  const normalizedRefRoot = sharedRefRoot.trim() ? normalizeSharedEnvRoot(sharedRefRoot) : ''
  const sharedRefRootError = normalizedRefRoot
    ? toolPathError(normalizedRefRoot, remoteSetupCopy.sharedRefRootLabel)
    : null
  const readOnlyRefRootInputError = newReadOnlyRefRoot.trim()
    ? toolPathError(newReadOnlyRefRoot, remoteSetupCopy.readOnlyRefRootsLabel)
    : null
  const normalizedPaths = trimmedToolPaths(toolPaths)
  const resourceConfigDirty =
    normalizedRefRoot !== initialRefRoot ||
    JSON.stringify(readOnlyRefRoots) !== JSON.stringify(initialReadOnlyRefRoots)
  const dirty =
    (normalizedRuntimeRoot ?? '') !== (host.runtimeRoot ?? '') ||
    JSON.stringify(sharedEnvRoots) !== JSON.stringify(initialSharedEnvRoots) ||
    resourceConfigDirty ||
    JSON.stringify(normalizedPaths) !== JSON.stringify(host.toolPaths ?? {})
  const hasOverrides = Boolean(
    host.runtimeRoot ||
    initialSharedEnvRoots.length > 0 ||
    initialRefRoot ||
    initialReadOnlyRefRoots.length > 0 ||
    Object.keys(host.toolPaths ?? {}).length
  )
  const invalid = Boolean(runtimeError || sharedRefRootError || Object.keys(pathErrors).length)

  const addSharedEnvRoot = (): void => {
    const trimmed = newSharedEnvRoot.trim()
    if (!trimmed || sharedEnvRootInputError) return
    const normalized = normalizeSharedEnvRoot(trimmed)
    setSharedEnvRoots((current) =>
      current.includes(normalized) ? current : [...current, normalized]
    )
    setNewSharedEnvRoot('')
  }

  const removeSharedEnvRoot = (target: string): void => {
    setSharedEnvRoots((current) => current.filter((item) => item !== target))
  }

  const addReadOnlyRefRoot = (): void => {
    const trimmed = newReadOnlyRefRoot.trim()
    if (!trimmed || readOnlyRefRootInputError) return
    const normalized = normalizeSharedEnvRoot(trimmed)
    setReadOnlyRefRoots((current) =>
      current.includes(normalized) ? current : [...current, normalized]
    )
    setNewReadOnlyRefRoot('')
  }

  const removeReadOnlyRefRoot = (target: string): void => {
    setReadOnlyRefRoots((current) => current.filter((item) => item !== target))
  }

  const save = (useDefaults = false): void => {
    const nextResourceConfig: HostResourceStoreConfig | undefined = useDefaults
      ? resourceConfig !== undefined
        ? { sharingMode: 'disabled', readOnlyRoots: [] }
        : undefined
      : resourceConfigDirty
        ? normalizedRefRoot
          ? {
              sharingMode: resourceConfig?.sharingMode === 'group' ? 'group' : 'user',
              writableRoot: normalizedRefRoot,
              readOnlyRoots: readOnlyRefRoots
            }
          : {
              sharingMode: 'disabled',
              readOnlyRoots: readOnlyRefRoots
            }
        : undefined
    onSave(
      host,
      useDefaults
        ? { sharedEnvRoots: [], toolPaths: {} }
        : {
            ...(normalizedRuntimeRoot ? { runtimeRoot: normalizedRuntimeRoot } : {}),
            sharedEnvRoots,
            toolPaths: normalizedPaths
          },
      nextResourceConfig
    )
  }

  return (
    <Stack spacing={2.25}>
      <Box>
        <Typography variant="h6" sx={{ fontWeight: 750 }}>
          {remoteSetupCopy.environmentSettings}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {remoteSetupCopy.environmentOverrideHelp}
        </Typography>
      </Box>

      <TextField
        fullWidth
        size="small"
        label={remoteSetupCopy.defaultRuntimeEnvironment}
        value={runtimeRoot}
        error={Boolean(runtimeError)}
        disabled={busy}
        placeholder="~/.phi/runtime"
        helperText={runtimeError ?? remoteSetupCopy.defaultRuntimeRoot}
        onChange={(event) => setRuntimeRoot(event.target.value)}
        slotProps={PATH_INPUT_SLOT_PROPS}
      />

      <Stack spacing={1}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <TextField
            fullWidth
            size="small"
            label={remoteSetupCopy.sharedEnvRootsLabel}
            value={newSharedEnvRoot}
            error={Boolean(sharedEnvRootInputError)}
            disabled={busy}
            placeholder={remoteSetupCopy.sharedEnvRootsPlaceholder}
            helperText={sharedEnvRootInputError ?? remoteSetupCopy.sharedEnvRootsHelp}
            onChange={(event) => setNewSharedEnvRoot(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addSharedEnvRoot()
              }
            }}
            slotProps={PATH_INPUT_SLOT_PROPS}
          />
          <Button
            size="small"
            variant="outlined"
            disabled={busy || !newSharedEnvRoot.trim() || Boolean(sharedEnvRootInputError)}
            onClick={addSharedEnvRoot}
            sx={{ height: 40, flexShrink: 0 }}
          >
            {remoteSetupCopy.addSharedEnvRoot}
          </Button>
        </Stack>
        {sharedEnvRoots.length > 0 ? (
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {sharedEnvRoots.map((root) => (
              <Chip
                key={root}
                size="small"
                variant="outlined"
                label={root}
                onDelete={busy ? undefined : () => removeSharedEnvRoot(root)}
                sx={{ fontFamily: 'var(--font-mono)' }}
              />
            ))}
          </Stack>
        ) : (
          <Typography variant="caption" color="text.secondary">
            {remoteSetupCopy.sharedEnvRootsEmpty}
          </Typography>
        )}
      </Stack>

      <TextField
        fullWidth
        size="small"
        label={remoteSetupCopy.sharedRefRootLabel}
        value={sharedRefRoot}
        error={Boolean(sharedRefRootError)}
        disabled={busy}
        placeholder={remoteSetupCopy.sharedRefRootPlaceholder}
        helperText={sharedRefRootError ?? remoteSetupCopy.sharedRefRootHelp}
        onChange={(event) => setSharedRefRoot(event.target.value)}
        slotProps={PATH_INPUT_SLOT_PROPS}
      />

      <Stack spacing={1}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <TextField
            fullWidth
            size="small"
            label={remoteSetupCopy.readOnlyRefRootsLabel}
            value={newReadOnlyRefRoot}
            error={Boolean(readOnlyRefRootInputError)}
            disabled={busy}
            placeholder={remoteSetupCopy.readOnlyRefRootsPlaceholder}
            helperText={readOnlyRefRootInputError ?? remoteSetupCopy.readOnlyRefRootsHelp}
            onChange={(event) => setNewReadOnlyRefRoot(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addReadOnlyRefRoot()
              }
            }}
            slotProps={PATH_INPUT_SLOT_PROPS}
          />
          <Button
            size="small"
            variant="outlined"
            disabled={busy || !newReadOnlyRefRoot.trim() || Boolean(readOnlyRefRootInputError)}
            onClick={addReadOnlyRefRoot}
            sx={{ height: 40, flexShrink: 0 }}
          >
            {remoteSetupCopy.addSharedEnvRoot}
          </Button>
        </Stack>
        {readOnlyRefRoots.length > 0 ? (
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {readOnlyRefRoots.map((root) => (
              <Chip
                key={root}
                size="small"
                variant="outlined"
                label={root}
                onDelete={busy ? undefined : () => removeReadOnlyRefRoot(root)}
                sx={{ fontFamily: 'var(--font-mono)' }}
              />
            ))}
          </Stack>
        ) : (
          <Typography variant="caption" color="text.secondary">
            {remoteSetupCopy.readOnlyRefRootsEmpty}
          </Typography>
        )}
      </Stack>

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' },
          gap: 2
        }}
      >
        {TOOL_FIELDS.map(({ id, label, managed }) => (
          <TextField
            key={id}
            fullWidth
            size="small"
            label={remoteSetupCopy.toolPath(label)}
            value={toolPaths[id] ?? ''}
            error={Boolean(pathErrors[id])}
            disabled={busy}
            placeholder={id === 'jupyter' ? remoteSetupCopy.autoDetect : remoteSetupCopy.phiManaged}
            helperText={pathErrors[id] ?? remoteSetupCopy.defaultValue(managed)}
            onChange={(event) =>
              setToolPaths((current) => ({ ...current, [id]: event.target.value }))
            }
            slotProps={PATH_INPUT_SLOT_PROPS}
          />
        ))}
      </Box>

      <Stack direction="row" spacing={1}>
        <Button variant="contained" disabled={busy || invalid || !dirty} onClick={() => save()}>
          {busy ? remoteSetupCopy.saving : remoteSetupCopy.saveEnvironmentSettings}
        </Button>
        {(hasOverrides || dirty) && (
          <Button disabled={busy} onClick={() => save(true)}>
            {remoteSetupCopy.restoreDefaults}
          </Button>
        )}
      </Stack>
    </Stack>
  )
}
