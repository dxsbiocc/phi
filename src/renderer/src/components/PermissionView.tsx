import { describeApprovalSandboxScope } from '../features/chat/lib/approvalSandboxScope'
import { chatCopy } from '../features/chat/lib/chatCopy'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { useUiLanguage } from '../lib/i18n'
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  MenuItem,
  Paper,
  Select,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography
} from '@mui/material'
import { PERMISSION_MODE_ICON_META, PhiIcons } from '../icons'
import type {
  ModelOption,
  PermissionMode,
  Project,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../types'

type PermissionViewProps = {
  projects: Project[]
  models: ModelOption[]
  pendingApproval: ToolApprovalRequest | null
  updatingProjectId: string | null
  onUpdateProjectPermissionMode: (projectId: string, mode: PermissionMode) => void
  onUpdateProjectDefaults: (
    projectId: string,
    defaults: {
      defaultModel?: { providerId: string; modelId: string } | null
      defaultThinkingLevel?: ThinkingLevel | null
    }
  ) => void
  onOpenApprovalSession: (path: string) => void
  onRespondApproval: (
    requestId: string,
    approved: boolean,
    options?: ToolApprovalResponseOptions
  ) => void
}

const TOOL_LABELS: Record<string, string> = {
  get bash() {
    return settingsUi.terminalCommand
  },
  powershell: 'PowerShell',
  get write() {
    return settingsUi.writeFile
  },
  get edit() {
    return settingsUi.editFile
  },
  get browser() {
    return settingsUi.browserAction
  }
}
const ApproveIcon = PhiIcons.action.approve
const DenyIcon = PhiIcons.state.denied
const ShieldIcon = PhiIcons.settings.permissions
const AskPermissionIcon = PhiIcons.state.ask
const AutoPermissionIcon = PhiIcons.state.auto
const FullPermissionIcon = PhiIcons.state.full

const PERMISSION_MODE_DETAILS = {
  ask: {
    get label() {
      return settingsUi.ask
    },
    get description() {
      return settingsUi.pauseForApprovalBeforeExecutingCommandsOrWriting
    }
  },
  auto: {
    get label() {
      return settingsUi.auto
    },
    get description() {
      return settingsUi.runRoutinelyPermittedToolsAutomaticallyRestrictedActionsAre
    }
  },
  full: {
    get label() {
      return settingsUi.fullAccess
    },
    get description() {
      return settingsUi.relaxProjectToolRestrictionsUseOnlyForLocal
    }
  }
} satisfies Record<PermissionMode, { label: string; description: string }>

const THINKING_LEVELS: ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max'
}

function permissionColor(mode: PermissionMode): 'success' | 'warning' | 'error' {
  if (mode === 'ask') return 'success'
  if (mode === 'full') return 'error'
  return 'warning'
}

export function PermissionSettingsSection({
  projects,
  models,
  pendingApproval,
  updatingProjectId,
  onUpdateProjectPermissionMode,
  onUpdateProjectDefaults,
  onOpenApprovalSession,
  onRespondApproval
}: PermissionViewProps): React.JSX.Element {
  useUiLanguage()
  const askCount = projects.filter((project) => project.permissionMode === 'ask').length
  const fullCount = projects.filter((project) => project.permissionMode === 'full').length
  const autoCount = projects.length - askCount - fullCount
  const pendingOutsideDirectory =
    pendingApproval?.outsideProject?.readOnly && pendingApproval.outsideProject.directory
      ? pendingApproval.outsideProject.directory
      : undefined
  const pendingRiskReasonLabel = pendingApproval?.policyReason
    ? chatCopy.riskReason(pendingApproval.policyReason)
    : undefined
  const pendingSandboxScope = describeApprovalSandboxScope(pendingApproval)
  const pendingSandboxScopeHint =
    pendingSandboxScope === 'bypass'
      ? chatCopy.sandboxOneShotBypassHint
      : pendingSandboxScope === 'scoped_write'
        ? chatCopy.sandboxOneShotScopedWriteHint
        : undefined
  const pendingDisplaySummary = pendingApproval
    ? [
        pendingRiskReasonLabel,
        pendingApproval.outsideProject?.path
          ? chatCopy.outsideProjectPath(pendingApproval.outsideProject.path)
          : undefined,
        pendingApproval.summary
      ]
        .filter(Boolean)
        .join('\n')
    : ''

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h5">{settingsUi.permissions}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, maxWidth: 760 }}>
          {settingsUi.chooseTheApprovalPolicyForCommandsAndFile}
        </Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 1, flexWrap: 'wrap', rowGap: 1 }}>
          <Chip size="small" label={settingsUi.valueProjects(projects.length)} />
          <Chip
            size="small"
            color="success"
            icon={<AskPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueAsk(askCount)}
          />
          <Chip
            size="small"
            color="warning"
            icon={<AutoPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueAuto(autoCount)}
          />
          <Chip
            size="small"
            color="error"
            icon={<FullPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueFullAccess(fullCount)}
          />
        </Stack>
      </Box>

      {pendingApproval ? (
        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 1 }}>
          <Stack
            direction="row"
            sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2, mb: 1.5 }}
          >
            <Box>
              <Typography variant="overline" sx={{ letterSpacing: 0, fontWeight: 700 }}>
                {settingsUi.awaitingApproval}
              </Typography>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                {TOOL_LABELS[pendingApproval.toolName] ?? pendingApproval.toolName}
              </Typography>
            </Box>
            <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', rowGap: 1 }}>
              {pendingApproval.sessionPath && (
                <Button
                  variant="outlined"
                  onClick={() => onOpenApprovalSession(pendingApproval.sessionPath as string)}
                >
                  {settingsUi.openSession}
                </Button>
              )}
              <Button
                color="error"
                variant="outlined"
                startIcon={<DenyIcon />}
                onClick={() => onRespondApproval(pendingApproval.requestId, false)}
              >
                {settingsUi.deny}
              </Button>
              {pendingOutsideDirectory && (
                <Tooltip title={chatCopy.allowDirectoryInSessionHint(pendingOutsideDirectory)}>
                  <Button
                    variant="outlined"
                    onClick={() =>
                      onRespondApproval(pendingApproval.requestId, true, {
                        alwaysAllowInSession: true
                      })
                    }
                  >
                    {chatCopy.allowDirectoryInSession}
                  </Button>
                </Tooltip>
              )}
              <Button
                variant="contained"
                startIcon={<ApproveIcon />}
                onClick={() => onRespondApproval(pendingApproval.requestId, true)}
              >
                {pendingApproval.toolName === 'browser' ? settingsUi.allowOnce : settingsUi.approve}
              </Button>
            </Stack>
          </Stack>
          <Typography
            component="pre"
            sx={{
              m: 0,
              p: 1.5,
              borderRadius: 1,
              bgcolor: 'action.hover',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.85rem',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              maxHeight: 132,
              overflow: 'auto'
            }}
          >
            {pendingDisplaySummary}
          </Typography>
          {pendingOutsideDirectory && (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{
                mt: 1,
                display: 'block',
                fontFamily: 'var(--font-mono)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
              title={chatCopy.allowDirectoryInSessionHint(pendingOutsideDirectory)}
            >
              {chatCopy.allowDirectoryInSessionHint(pendingOutsideDirectory)}
            </Typography>
          )}
          {pendingSandboxScopeHint && (
            <Typography
              variant="caption"
              color={pendingSandboxScope === 'bypass' ? 'warning.main' : 'text.secondary'}
              sx={{ mt: 1, display: 'block' }}
            >
              {pendingSandboxScopeHint}
            </Typography>
          )}
        </Paper>
      ) : (
        <Alert severity="info" variant="outlined" sx={{ borderRadius: 1 }}>
          {settingsUi.noActionsAwaitingApproval}
        </Alert>
      )}

      <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden' }}>
        <Box sx={{ px: 2.5, py: 2 }}>
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            {settingsUi.projectPermissions}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {settingsUi.chooseASafetyPolicyFirstModelSettingsBecome}
          </Typography>
        </Box>
        <Divider />

        {projects.length === 0 ? (
          <Box sx={{ p: 3 }}>
            <Typography color="text.secondary">{settingsUi.noProjectsYet}</Typography>
          </Box>
        ) : (
          <Stack divider={<Divider flexItem />}>
            {projects.map((project, index) => {
              const permissionIcon = PERMISSION_MODE_ICON_META[project.permissionMode]
              const PermissionIcon = permissionIcon.Icon
              const details = PERMISSION_MODE_DETAILS[project.permissionMode]
              const modeColor = permissionColor(project.permissionMode)

              return (
                <Box
                  key={project.id}
                  sx={{
                    p: 2.5,
                    bgcolor: index % 2 === 0 ? 'background.paper' : 'action.hover'
                  }}
                >
                  <Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
                    <Box
                      sx={{
                        width: 38,
                        height: 38,
                        borderRadius: 1,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        bgcolor: `${modeColor}.main`,
                        color: `${modeColor}.contrastText`,
                        flexShrink: 0
                      }}
                    >
                      <PermissionIcon aria-label={permissionIcon.label} fontSize="small" />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Stack
                        direction="row"
                        spacing={1}
                        sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}
                      >
                        <Typography variant="subtitle1" sx={{ fontWeight: 700, minWidth: 0 }}>
                          {project.name}
                        </Typography>
                        <Chip
                          size="small"
                          color={modeColor}
                          variant="outlined"
                          icon={<PermissionIcon />}
                          label={details.label}
                        />
                      </Stack>
                      <Tooltip title={project.workingDirectory} placement="bottom-start">
                        <Typography
                          variant="body2"
                          component="div"
                          sx={{
                            mt: 0.25,
                            color: 'text.secondary',
                            fontFamily: 'var(--font-mono)',
                            fontSize: '0.78rem',
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {project.workingDirectory}
                        </Typography>
                      </Tooltip>
                    </Box>
                  </Stack>

                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: {
                        xs: '1fr',
                        lg: 'minmax(320px, 360px) minmax(220px, 1fr) minmax(150px, 170px)'
                      },
                      gap: 1.5,
                      mt: 2
                    }}
                  >
                    <Box>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: 'block', mb: 0.75 }}
                      >
                        {settingsUi.safetyPolicy}
                      </Typography>
                      <ToggleButtonGroup
                        exclusive
                        size="small"
                        value={project.permissionMode}
                        disabled={updatingProjectId === project.id}
                        onChange={(_, next: PermissionMode | null) => {
                          if (next && next !== project.permissionMode) {
                            onUpdateProjectPermissionMode(project.id, next)
                          }
                        }}
                        sx={{
                          display: 'flex',
                          width: '100%',
                          '& .MuiToggleButton-root': {
                            flex: '1 1 0',
                            minWidth: 0,
                            minHeight: 38,
                            px: 1
                          }
                        }}
                      >
                        <ToggleButton value="ask">
                          <Tooltip title={PERMISSION_MODE_DETAILS.ask.description} enterDelay={400}>
                            <Stack
                              direction="row"
                              spacing={0.75}
                              sx={{ alignItems: 'center', width: '100%', justifyContent: 'center' }}
                            >
                              <AskPermissionIcon fontSize="small" />
                              <Typography component="span" variant="body2" noWrap>
                                {settingsUi.ask}
                              </Typography>
                            </Stack>
                          </Tooltip>
                        </ToggleButton>
                        <ToggleButton value="auto">
                          <Tooltip
                            title={PERMISSION_MODE_DETAILS.auto.description}
                            enterDelay={400}
                          >
                            <Stack
                              direction="row"
                              spacing={0.75}
                              sx={{ alignItems: 'center', width: '100%', justifyContent: 'center' }}
                            >
                              <AutoPermissionIcon fontSize="small" />
                              <Typography component="span" variant="body2" noWrap>
                                {settingsUi.auto}
                              </Typography>
                            </Stack>
                          </Tooltip>
                        </ToggleButton>
                        <ToggleButton value="full" sx={{ color: 'error.main' }}>
                          <Tooltip
                            title={PERMISSION_MODE_DETAILS.full.description}
                            enterDelay={400}
                          >
                            <Stack
                              direction="row"
                              spacing={0.75}
                              sx={{ alignItems: 'center', width: '100%', justifyContent: 'center' }}
                            >
                              <FullPermissionIcon fontSize="small" />
                              <Typography component="span" variant="body2" noWrap>
                                {settingsUi.fullAccess}
                              </Typography>
                            </Stack>
                          </Tooltip>
                        </ToggleButton>
                      </ToggleButtonGroup>
                    </Box>

                    <Box sx={{ minWidth: 0 }}>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: 'block', mb: 0.75 }}
                      >
                        {settingsUi.defaultModel}
                      </Typography>
                      <Select
                        size="small"
                        fullWidth
                        displayEmpty
                        value={
                          project.defaultModel
                            ? `${project.defaultModel.providerId}/${project.defaultModel.modelId}`
                            : ''
                        }
                        onChange={(event) => {
                          const value = event.target.value
                          const model = models.find(
                            (item) => `${item.providerId}/${item.modelId}` === value
                          )
                          onUpdateProjectDefaults(project.id, {
                            defaultModel: model
                              ? { providerId: model.providerId, modelId: model.modelId }
                              : null
                          })
                        }}
                        sx={{
                          minWidth: 0,
                          '& .MuiSelect-select': {
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }
                        }}
                      >
                        <MenuItem value="">{settingsUi.useGlobalModel}</MenuItem>
                        {models.map((model) => (
                          <MenuItem
                            key={`${model.providerId}/${model.modelId}`}
                            value={`${model.providerId}/${model.modelId}`}
                          >
                            {model.name}
                          </MenuItem>
                        ))}
                      </Select>
                    </Box>

                    <Box sx={{ minWidth: 0 }}>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: 'block', mb: 0.75 }}
                      >
                        {settingsUi.reasoningLevel}
                      </Typography>
                      <Select
                        size="small"
                        fullWidth
                        displayEmpty
                        value={project.defaultThinkingLevel ?? ''}
                        onChange={(event) => {
                          onUpdateProjectDefaults(project.id, {
                            defaultThinkingLevel: (event.target.value ||
                              null) as ThinkingLevel | null
                          })
                        }}
                      >
                        <MenuItem value="">{settingsUi.useGlobalDefault}</MenuItem>
                        {THINKING_LEVELS.map((level) => (
                          <MenuItem key={level} value={level}>
                            {THINKING_LEVEL_LABELS[level]}
                          </MenuItem>
                        ))}
                      </Select>
                    </Box>
                  </Box>
                </Box>
              )
            })}
          </Stack>
        )}
      </Paper>
    </Stack>
  )
}

export default function PermissionView(props: PermissionViewProps): React.JSX.Element {
  useUiLanguage()
  return (
    <Box component="main" sx={{ flex: 1, minWidth: 0, height: '100vh', overflow: 'auto' }}>
      <Box sx={{ maxWidth: 980, px: { xs: 3, md: 5 }, py: 5 }}>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mb: 3 }}>
          <Box
            sx={{
              width: 42,
              height: 42,
              borderRadius: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              bgcolor: 'primary.main',
              color: 'primary.contrastText'
            }}
          >
            <ShieldIcon />
          </Box>
          <Typography variant="h4" sx={{ fontWeight: 700 }}>
            {settingsUi.permissions}
          </Typography>
        </Stack>
        <PermissionSettingsSection {...props} />
      </Box>
    </Box>
  )
}
