import { useUiLanguage } from '../../../lib/i18n'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'
import { useEffect, useRef, useState } from 'react'
import {
  Box,
  Button,
  ButtonBase,
  Collapse,
  Divider,
  IconButton,
  Paper,
  Stack,
  TextField,
  Typography
} from '@mui/material'

import { PhiIcons } from '../../../icons'
import type { RemoteHostProfile } from '../../../types'
import type { HostResourceStoreConfig } from '../../../../../shared/sharedReferenceTypes'
import {
  REMOTE_ENVIRONMENT_TOOL_IDS,
  remoteEnvironmentPathError,
  type RemoteEnvironmentSettingInput,
  type RemoteEnvironmentToolId,
  type RemoteEnvironmentToolPaths,
  type RemoteToolDiscoveryResult
} from '../../../../../shared/remoteEnvironmentTypes'
import {
  normalizeRemoteRuntimeRootValue,
  remoteRuntimeRootValueError
} from '../lib/remoteRuntimeRootUi'

const TOOL_FIELDS: ReadonlyArray<{
  id: RemoteEnvironmentToolId
  label: string
  autoDetect?: boolean
}> = [
  { id: 'nextflow', label: 'Nextflow' },
  { id: 'jupyter', label: 'Jupyter', autoDetect: true },
  { id: 'micromamba', label: 'micromamba' },
  { id: 'docker', label: 'Docker', autoDetect: true },
  { id: 'singularity', label: 'Singularity / Apptainer', autoDetect: true }
]

const PATH_INPUT_SLOT_PROPS = {
  input: { sx: { fontFamily: 'var(--font-mono)', fontSize: 13, height: 36 } },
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

const ADD_PATH_BUTTON_SX = {
  height: 36,
  minHeight: 36,
  px: 1.75,
  flexShrink: 0
} as const

function PathListRows({
  paths,
  busy,
  onRemove
}: {
  paths: readonly string[]
  busy: boolean
  onRemove: (path: string) => void
}): React.JSX.Element | null {
  if (paths.length === 0) return null
  return (
    <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
      <Stack divider={<Divider flexItem />}>
        {paths.map((root) => (
          <Stack
            key={root}
            direction="row"
            spacing={1}
            sx={{
              px: 1.5,
              py: 0.625,
              alignItems: 'center',
              justifyContent: 'space-between'
            }}
          >
            <Typography
              variant="body2"
              sx={{
                fontFamily: 'var(--font-mono)',
                fontSize: 12.5,
                wordBreak: 'break-all',
                color: 'text.primary'
              }}
            >
              {root}
            </Typography>
            <IconButton
              size="small"
              disabled={busy}
              aria-label={`${remoteSetupCopy.removePath} ${root}`}
              onClick={() => onRemove(root)}
              sx={{ color: 'text.secondary', flexShrink: 0 }}
            >
              <PhiIcons.action.close size={14} aria-hidden />
            </IconButton>
          </Stack>
        ))}
      </Stack>
    </Paper>
  )
}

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

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameToolPaths(
  left: RemoteEnvironmentToolPaths,
  right: RemoteEnvironmentToolPaths
): boolean {
  const leftKeys = Object.keys(left) as RemoteEnvironmentToolId[]
  const rightKeys = Object.keys(right) as RemoteEnvironmentToolId[]
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key) => left[key] === right[key])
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
  onDiscoverTools?: (host: RemoteHostProfile) => Promise<RemoteToolDiscoveryResult | undefined>
}

export function RemoteHostEnvironmentEditor({
  host,
  resourceConfig,
  busy,
  onSave,
  onDiscoverTools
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
  const [toolPathsExpanded, setToolPathsExpanded] = useState(false)
  const [discoveringTools, setDiscoveringTools] = useState(false)
  const [ambiguousCandidates, setAmbiguousCandidates] = useState<
    Partial<Record<RemoteEnvironmentToolId, string[]>>
  >({})
  // Sync resourceConfig when it finishes loading asynchronously after mount, unless the user
  // already started editing reference fields.
  const hadResourceConfigRef = useRef(resourceConfig !== undefined)
  useEffect(() => {
    if (hadResourceConfigRef.current || resourceConfig === undefined) return
    hadResourceConfigRef.current = true
    setSharedRefRoot((current) => (current ? current : initialRefRoot))
    setReadOnlyRefRoots((current) => (current.length > 0 ? current : initialReadOnlyRefRoots))
  }, [resourceConfig, initialRefRoot, initialReadOnlyRefRoots])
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
  const configuredToolCount = Object.keys(normalizedPaths).length
  const hasToolPathErrors = Object.keys(pathErrors).length > 0
  const hasAmbiguousCandidates = Object.keys(ambiguousCandidates).length > 0
  const showToolPaths = toolPathsExpanded || hasToolPathErrors || hasAmbiguousCandidates
  const resourceConfigDirty =
    normalizedRefRoot !== initialRefRoot ||
    !sameStringArray(readOnlyRefRoots, initialReadOnlyRefRoots)
  const dirty =
    (normalizedRuntimeRoot ?? '') !== (host.runtimeRoot ?? '') ||
    !sameStringArray(sharedEnvRoots, initialSharedEnvRoots) ||
    resourceConfigDirty ||
    !sameToolPaths(normalizedPaths, trimmedToolPaths(host.toolPaths ?? {}))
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

  const handleDiscoverTools = async (): Promise<void> => {
    if (!onDiscoverTools || discoveringTools || busy) return
    setDiscoveringTools(true)
    try {
      const result = await onDiscoverTools(host)
      if (!result) return
      setToolPaths((current) => {
        const next = { ...current }
        for (const [id, path] of Object.entries(result.added) as Array<
          [RemoteEnvironmentToolId, string]
        >) {
          if (!next[id]?.trim() && path) next[id] = path
        }
        return next
      })
      setAmbiguousCandidates(result.ambiguous)
      if (Object.keys(result.added).length > 0 || Object.keys(result.ambiguous).length > 0) {
        setToolPathsExpanded(true)
      }
    } finally {
      setDiscoveringTools(false)
    }
  }

  const save = (useDefaults = false): void => {
    if (useDefaults) setAmbiguousCandidates({})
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

      <Stack spacing={1.75}>
        <Typography variant="subtitle2" color="text.secondary" sx={{ fontWeight: 600 }}>
          {remoteSetupCopy.runtimeSectionTitle}
        </Typography>

        <TextField
          fullWidth
          size="small"
          label={remoteSetupCopy.defaultRuntimeEnvironment}
          value={runtimeRoot}
          error={Boolean(runtimeError)}
          disabled={busy}
          placeholder="~/.phi/runtime"
          helperText={runtimeError ?? undefined}
          onChange={(event) => setRuntimeRoot(event.target.value)}
          slotProps={PATH_INPUT_SLOT_PROPS}
        />

        <Stack spacing={1}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1}
            sx={{ alignItems: { sm: 'flex-start' } }}
          >
            <TextField
              fullWidth
              size="small"
              label={remoteSetupCopy.sharedEnvRootsLabel}
              value={newSharedEnvRoot}
              error={Boolean(sharedEnvRootInputError)}
              disabled={busy}
              placeholder={remoteSetupCopy.sharedEnvRootsPlaceholder}
              helperText={sharedEnvRootInputError ?? undefined}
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
              sx={ADD_PATH_BUTTON_SX}
            >
              {remoteSetupCopy.addSharedEnvRoot}
            </Button>
          </Stack>
          <PathListRows paths={sharedEnvRoots} busy={busy} onRemove={removeSharedEnvRoot} />
        </Stack>
      </Stack>

      <Stack spacing={1.75}>
        <Typography variant="subtitle2" color="text.secondary" sx={{ fontWeight: 600 }}>
          {remoteSetupCopy.referenceSectionTitle}
        </Typography>

        <TextField
          fullWidth
          size="small"
          label={remoteSetupCopy.sharedRefRootLabel}
          value={sharedRefRoot}
          error={Boolean(sharedRefRootError)}
          disabled={busy}
          placeholder={remoteSetupCopy.sharedRefRootPlaceholder}
          helperText={sharedRefRootError ?? undefined}
          onChange={(event) => setSharedRefRoot(event.target.value)}
          slotProps={PATH_INPUT_SLOT_PROPS}
        />

        <Stack spacing={1}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1}
            sx={{ alignItems: { sm: 'flex-start' } }}
          >
            <TextField
              fullWidth
              size="small"
              label={remoteSetupCopy.readOnlyRefRootsLabel}
              value={newReadOnlyRefRoot}
              error={Boolean(readOnlyRefRootInputError)}
              disabled={busy}
              placeholder={remoteSetupCopy.readOnlyRefRootsPlaceholder}
              helperText={readOnlyRefRootInputError ?? undefined}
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
              sx={ADD_PATH_BUTTON_SX}
            >
              {remoteSetupCopy.addSharedEnvRoot}
            </Button>
          </Stack>
          <PathListRows paths={readOnlyRefRoots} busy={busy} onRemove={removeReadOnlyRefRoot} />
        </Stack>
      </Stack>

      <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
        <ButtonBase
          type="button"
          aria-expanded={showToolPaths}
          onClick={() => setToolPathsExpanded((open) => !open)}
          sx={{
            width: '100%',
            px: 1.5,
            py: 1.125,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            textAlign: 'left',
            '&:hover': { bgcolor: 'action.hover' }
          }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
            {remoteSetupCopy.advancedToolPathsTitle}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Typography
              variant="caption"
              color={configuredToolCount > 0 ? 'primary.main' : 'text.secondary'}
              sx={{ fontWeight: configuredToolCount > 0 ? 600 : 400 }}
            >
              {configuredToolCount > 0
                ? remoteSetupCopy.advancedToolPathsCustomSummary(configuredToolCount)
                : remoteSetupCopy.advancedToolPathsDefaultSummary}
            </Typography>
            {showToolPaths ? (
              <PhiIcons.action.collapse size={16} aria-hidden />
            ) : (
              <PhiIcons.action.expand size={16} aria-hidden />
            )}
          </Stack>
        </ButtonBase>
        <Collapse in={showToolPaths}>
          <Divider />
          <Stack spacing={1.5} sx={{ p: 1.5 }}>
            {onDiscoverTools && (
              <Stack direction="row" sx={{ justifyContent: 'flex-end' }}>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={busy || discoveringTools}
                  startIcon={<PhiIcons.action.search size={14} aria-hidden />}
                  onClick={() => void handleDiscoverTools()}
                >
                  {discoveringTools ? remoteSetupCopy.detectingTools : remoteSetupCopy.detectTools}
                </Button>
              </Stack>
            )}
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' },
                gap: 2
              }}
            >
              {TOOL_FIELDS.map(({ id, label, autoDetect }) => {
                const candidates = ambiguousCandidates[id]
                return (
                  <Stack key={id} spacing={0.75}>
                    <TextField
                      fullWidth
                      size="small"
                      label={remoteSetupCopy.toolPath(label)}
                      value={toolPaths[id] ?? ''}
                      error={Boolean(pathErrors[id])}
                      disabled={busy || discoveringTools}
                      placeholder={
                        autoDetect ? remoteSetupCopy.autoDetect : remoteSetupCopy.phiManaged
                      }
                      helperText={pathErrors[id]}
                      onChange={(event) =>
                        setToolPaths((current) => ({ ...current, [id]: event.target.value }))
                      }
                      slotProps={PATH_INPUT_SLOT_PROPS}
                    />
                    {candidates && candidates.length > 0 && (
                      <Stack spacing={0.5}>
                        <Typography variant="caption" color="text.secondary">
                          {remoteSetupCopy.multipleCandidatesHint}
                        </Typography>
                        <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden' }}>
                          <Stack divider={<Divider flexItem />}>
                            {candidates.map((candidate) => (
                              <ButtonBase
                                key={candidate}
                                type="button"
                                onClick={() => {
                                  setToolPaths((current) => ({ ...current, [id]: candidate }))
                                  setAmbiguousCandidates((current) => {
                                    const next = { ...current }
                                    delete next[id]
                                    return next
                                  })
                                }}
                                sx={{
                                  width: '100%',
                                  px: 1,
                                  py: 0.5,
                                  justifyContent: 'flex-start',
                                  textAlign: 'left',
                                  '&:hover': { bgcolor: 'action.hover' }
                                }}
                              >
                                <Typography
                                  variant="caption"
                                  sx={{
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: 11.5,
                                    wordBreak: 'break-all',
                                    color: 'text.primary'
                                  }}
                                >
                                  {candidate}
                                </Typography>
                              </ButtonBase>
                            ))}
                          </Stack>
                        </Paper>
                      </Stack>
                    )}
                  </Stack>
                )
              })}
            </Box>
          </Stack>
        </Collapse>
      </Paper>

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
