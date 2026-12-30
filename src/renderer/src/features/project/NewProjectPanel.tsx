import { fileNameFromPath } from '../../lib/workspacePaths'
import { projectCopy } from './lib/projectCopy'
import { useUiLanguage } from '../../lib/i18n'
import { formatUserFacingError } from '../../lib/userFacingError'
import { useEffect, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Switch,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography
} from '@mui/material'
import type { RemoteProjectCreateInput } from '../../../../shared/projectLocation'
import { PERMISSION_MODE_ICON_META } from '../../icons'
import { permissionToggleButtonSx } from '../../lib/permissionModeStyle'
import type { PermissionMode, RemoteHostProfile } from '../../types'
import {
  projectDialogActionButtonSx,
  projectFieldSx,
  projectSegmentedGroupSx
} from './lib/projectControlStyles'
import { canSubmitNewProject, submitNewProjectDraft } from './lib/projectCreateUi'
import { ProjectLocationFields } from './components/ProjectLocationFields'

const AskPermissionIcon = PERMISSION_MODE_ICON_META.ask.Icon
const AutoPermissionIcon = PERMISSION_MODE_ICON_META.auto.Icon
const FullPermissionIcon = PERMISSION_MODE_ICON_META.full.Icon

type NewProjectDialogProps = {
  open: boolean
  defaultPermissionMode?: PermissionMode
  defaultMemoryEnabled?: boolean
  onClose: () => void
  onPickDirectory: () => Promise<string | null>
  onCreate: (
    name: string,
    workingDirectory: string,
    permissionMode: PermissionMode,
    memoryEnabled?: boolean
  ) => Promise<void>
  onCreateRemote: (input: RemoteProjectCreateInput) => Promise<void>
  onOpenRemoteSettings: () => void
}

function NewProjectDialog({
  open,
  defaultPermissionMode = 'ask',
  defaultMemoryEnabled = true,
  onClose,
  onPickDirectory,
  onCreate,
  onCreateRemote,
  onOpenRemoteSettings
}: NewProjectDialogProps): React.JSX.Element {
  useUiLanguage()
  const [locationMode, setLocationMode] = useState<'local' | 'ssh'>('local')
  const [name, setName] = useState('')
  const [workingDirectory, setWorkingDirectory] = useState('')
  const [hostProfileId, setHostProfileId] = useState('')
  const [remoteRoot, setRemoteRoot] = useState('')
  const [hosts, setHosts] = useState<RemoteHostProfile[]>([])
  const [hostsLoading, setHostsLoading] = useState(false)
  const [hostsError, setHostsError] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [permissionModeOverride, setPermissionModeOverride] = useState<PermissionMode | null>(null)
  const [memoryEnabledOverride, setMemoryEnabledOverride] = useState<boolean | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const permissionMode = permissionModeOverride ?? defaultPermissionMode
  const memoryEnabled = memoryEnabledOverride ?? defaultMemoryEnabled

  useEffect(() => {
    if (!open || locationMode !== 'ssh') return
    let cancelled = false
    window.api
      .listRemoteHosts()
      .then((items) => {
        if (cancelled) return
        setHosts(items)
        setHostProfileId((current) => (items.some((item) => item.id === current) ? current : ''))
      })
      .catch(() => {
        if (!cancelled) setHostsError(projectCopy.unableToLoadServersCloseAndTryAgain)
      })
      .finally(() => {
        if (!cancelled) setHostsLoading(false)
      })
    return (): void => {
      cancelled = true
    }
  }, [open, locationMode])

  const reset = (): void => {
    setLocationMode('local')
    setName('')
    setWorkingDirectory('')
    setHostProfileId('')
    setRemoteRoot('')
    setCreateError(null)
    setPermissionModeOverride(null)
    setMemoryEnabledOverride(null)
  }

  const handlePickDirectory = async (): Promise<void> => {
    const picked = await onPickDirectory()
    if (picked) {
      setWorkingDirectory(picked)
      if (!name.trim()) {
        setName(fileNameFromPath(picked))
      }
    }
  }

  const handleCreate = async (): Promise<void> => {
    if (isCreating) return
    const draft = {
      locationMode,
      name,
      workingDirectory,
      hostProfileId,
      remoteRoot,
      permissionMode,
      memoryEnabled
    }
    if (!canSubmitNewProject(draft)) return
    setIsCreating(true)
    setCreateError(null)
    try {
      await submitNewProjectDraft(draft, {
        createLocal: onCreate,
        createRemote: onCreateRemote
      })
      reset()
      onClose()
    } catch (error) {
      setCreateError(formatUserFacingError(error, projectCopy.unableToCreateProjectTryAgain))
    } finally {
      setIsCreating(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (isCreating) return
        reset()
        onClose()
      }}
      maxWidth="sm"
      fullWidth
    >
      <DialogTitle>{projectCopy.newProject}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 0.5 }}>
          <TextField
            size="small"
            label={projectCopy.projectName}
            value={name}
            onChange={(event) => setName(event.target.value)}
            fullWidth
            sx={projectFieldSx}
          />
          <ProjectLocationFields
            mode={locationMode}
            onModeChange={(next) => {
              setLocationMode(next)
              setCreateError(null)
              if (next === 'ssh') {
                setHostsLoading(true)
                setHostsError(null)
              }
            }}
            workingDirectory={workingDirectory}
            onPickDirectory={() => void handlePickDirectory()}
            hosts={hosts}
            hostsLoading={hostsLoading}
            hostsError={hostsError}
            hostProfileId={hostProfileId}
            remoteRoot={remoteRoot}
            onHostChange={(id) => {
              setHostProfileId(id)
              setRemoteRoot('')
              setCreateError(null)
            }}
            onRemoteRootChange={(nextRoot) => {
              setRemoteRoot(nextRoot)
              setCreateError(null)
            }}
            onOpenRemoteSettings={() => {
              setCreateError(null)
              onOpenRemoteSettings()
            }}
          />

          <Stack spacing={1}>
            <Typography variant="body2">{projectCopy.permissionApproval}</Typography>
            <ToggleButtonGroup
              exclusive
              fullWidth
              value={permissionMode}
              onChange={(_, next: PermissionMode | null) => {
                if (next) setPermissionModeOverride(next)
              }}
              sx={projectSegmentedGroupSx}
            >
              <ToggleButton value="ask" sx={permissionToggleButtonSx('ask')}>
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <AskPermissionIcon data-phi-permission-icon="true" fontSize="small" />
                  <span>{projectCopy.ask}</span>
                </Stack>
              </ToggleButton>
              <ToggleButton value="auto" sx={permissionToggleButtonSx('auto')}>
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <AutoPermissionIcon data-phi-permission-icon="true" fontSize="small" />
                  <span>{projectCopy.approveForMe}</span>
                </Stack>
              </ToggleButton>
              <ToggleButton value="full" sx={permissionToggleButtonSx('full')}>
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <FullPermissionIcon data-phi-permission-icon="true" fontSize="small" />
                  <span>{projectCopy.fullAccess}</span>
                </Stack>
              </ToggleButton>
            </ToggleButtonGroup>
          </Stack>

          <Box
            component="label"
            sx={(theme) => ({
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 2,
              px: 1.5,
              py: 1.125,
              borderRadius: '12px',
              backgroundClip: 'padding-box',
              border: '1px solid',
              borderColor:
                theme.palette.mode === 'dark'
                  ? 'rgba(255, 255, 255, 0.09)'
                  : 'rgba(15, 23, 42, 0.08)',
              bgcolor:
                theme.palette.mode === 'dark'
                  ? 'rgba(255, 255, 255, 0.035)'
                  : 'rgba(255, 255, 255, 0.28)',
              cursor: 'pointer',
              userSelect: 'none',
              transition: 'border-color 180ms ease, background-color 180ms ease',
              '&:hover': {
                borderColor:
                  theme.palette.mode === 'dark'
                    ? 'rgba(255, 255, 255, 0.16)'
                    : 'rgba(15, 23, 42, 0.14)',
                bgcolor:
                  theme.palette.mode === 'dark'
                    ? 'rgba(255, 255, 255, 0.055)'
                    : 'rgba(255, 255, 255, 0.52)'
              }
            })}
          >
            <Stack spacing={0.25} sx={{ minWidth: 0 }}>
              <Typography variant="body2" sx={{ fontWeight: 500, lineHeight: 1.35 }}>
                {projectCopy.projectMemory}
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                {projectCopy.projectMemoryDescription}
              </Typography>
            </Stack>
            <Switch
              size="small"
              checked={memoryEnabled}
              onChange={(_, checked) => setMemoryEnabledOverride(checked)}
              sx={{ flexShrink: 0 }}
            />
          </Box>
          {createError && <Alert severity="error">{createError}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5, pt: 1 }}>
        <Button
          onClick={() => {
            reset()
            onClose()
          }}
          sx={projectDialogActionButtonSx}
        >
          {projectCopy.cancel}
        </Button>
        <Button
          variant="contained"
          disabled={
            isCreating ||
            !canSubmitNewProject({
              locationMode,
              name,
              workingDirectory,
              hostProfileId,
              remoteRoot,
              permissionMode
            })
          }
          onClick={() => void handleCreate()}
          sx={projectDialogActionButtonSx}
        >
          {isCreating ? <CircularProgress size={16} color="inherit" /> : projectCopy.create}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default NewProjectDialog
