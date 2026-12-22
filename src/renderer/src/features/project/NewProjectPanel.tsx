import { fileNameFromPath } from '../../lib/workspacePaths'
import { projectCopy } from './lib/projectCopy'
import { useUiLanguage } from '../../lib/i18n'
import { formatUserFacingError } from '../../lib/userFacingError'
import { useEffect, useState } from 'react'
import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Stack,
  Switch,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography
} from '@mui/material'
import type { RemoteProjectCreateInput } from '../../../../shared/projectLocation'
import { PERMISSION_MODE_ICON_META } from '../../icons'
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
              <ToggleButton value="ask">
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <AskPermissionIcon
                    fontSize="small"
                    sx={{ color: PERMISSION_MODE_ICON_META.ask.color }}
                  />
                  <span>{projectCopy.ask}</span>
                </Stack>
              </ToggleButton>
              <ToggleButton
                value="auto"
                sx={{
                  color: 'warning.main',
                  '&.Mui-selected': { color: 'warning.main' }
                }}
              >
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <AutoPermissionIcon
                    fontSize="small"
                    sx={{ color: PERMISSION_MODE_ICON_META.auto.color }}
                  />
                  <span>{projectCopy.approveForMe}</span>
                </Stack>
              </ToggleButton>
              <ToggleButton value="full" sx={{ color: 'error.main' }}>
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                  <FullPermissionIcon
                    fontSize="small"
                    sx={{ color: PERMISSION_MODE_ICON_META.full.color }}
                  />
                  <span>{projectCopy.fullAccess}</span>
                </Stack>
              </ToggleButton>
            </ToggleButtonGroup>
            <Typography
              variant="caption"
              color={permissionMode === 'full' ? 'error.main' : 'text.secondary'}
            >
              {permissionMode === 'ask'
                ? projectCopy.askBeforeRunningCommandsWritingOrEditingFiles
                : permissionMode === 'auto'
                  ? projectCopy.runAllowedToolsAutomaticallyWithoutAskingEachTime
                  : locationMode === 'ssh'
                    ? projectCopy.accessFilesAndExecuteCommandsOnTheSelectedServerWith
                    : projectCopy.unrestrictedAccessToTheInternetAndAnyFileOnYour}
            </Typography>
          </Stack>

          <Stack spacing={0.25}>
            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={memoryEnabled}
                  onChange={(_, checked) => setMemoryEnabledOverride(checked)}
                />
              }
              label={<Typography variant="body2">{projectCopy.projectMemory}</Typography>}
              sx={{ m: 0, gap: 1 }}
            />
            <Typography variant="caption" color="text.secondary">
              {projectCopy.projectMemoryDescription}
            </Typography>
          </Stack>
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
