import { useMemo, useState } from 'react'
import { describeApprovalSandboxScope } from '../features/chat/lib/approvalSandboxScope'
import { chatCopy } from '../features/chat/lib/chatCopy'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { useUiLanguage } from '../lib/i18n'
import {
  Box,
  Button,
  Chip,
  Divider,
  IconButton,
  InputAdornment,
  Paper,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography
} from '@mui/material'
import {
  DEFAULT_GLOBAL_SECURITY_POLICY,
  DEFAULT_PROJECT_PERMISSION_MODE,
  type GlobalSecurityPolicy
} from '../../../shared/appSettingsTypes'
import { PERMISSION_MODE_ICON_META, PhiIcons } from '../icons'
import type {
  ModelOption,
  PermissionMode,
  PhiAppSettingsPatch,
  Project,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../types'

type PermissionFilterMode = 'all' | PermissionMode
type SecurityRuleKey = keyof GlobalSecurityPolicy

export type PermissionViewProps = {
  projects: Project[]
  models?: ModelOption[]
  pendingApproval: ToolApprovalRequest | null
  updatingProjectId: string | null
  onUpdateProjectPermissionMode: (projectId: string, mode: PermissionMode) => void | Promise<void>
  onUpdateProjectDefaults?: (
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
  defaultProjectPermissionMode?: PermissionMode
  globalSecurityPolicy?: GlobalSecurityPolicy
  isSavingAppSettings?: boolean
  onUpdateAppSettings?: (patch: PhiAppSettingsPatch) => void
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
const AddIcon = PhiIcons.action.add
const SearchIcon = PhiIcons.action.search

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

function permissionColor(mode: PermissionMode): 'success' | 'warning' | 'error' {
  if (mode === 'ask') return 'success'
  if (mode === 'full') return 'error'
  return 'warning'
}

function PermissionModeToggle({
  value,
  disabled,
  compact = false,
  onChange
}: {
  value: PermissionMode
  disabled?: boolean
  compact?: boolean
  onChange: (next: PermissionMode) => void
}): React.JSX.Element {
  return (
    <ToggleButtonGroup
      exclusive
      size="small"
      value={value}
      disabled={disabled}
      onChange={(_, next: PermissionMode | null) => {
        if (next && next !== value) onChange(next)
      }}
      sx={{
        flexShrink: 0,
        '& .MuiToggleButton-root': {
          minWidth: compact ? 66 : 78,
          minHeight: compact ? 30 : 34,
          px: compact ? 1 : 1.25,
          py: compact ? 0.25 : 0.5
        }
      }}
    >
      <ToggleButton value="ask">
        <Tooltip title={PERMISSION_MODE_DETAILS.ask.description} enterDelay={400}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <AskPermissionIcon sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.ask}
            </Typography>
          </Stack>
        </Tooltip>
      </ToggleButton>
      <ToggleButton value="auto">
        <Tooltip title={PERMISSION_MODE_DETAILS.auto.description} enterDelay={400}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <AutoPermissionIcon sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.auto}
            </Typography>
          </Stack>
        </Tooltip>
      </ToggleButton>
      <ToggleButton value="full" sx={{ color: 'error.main' }}>
        <Tooltip title={PERMISSION_MODE_DETAILS.full.description} enterDelay={400}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <FullPermissionIcon sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.fullAccess}
            </Typography>
          </Stack>
        </Tooltip>
      </ToggleButton>
    </ToggleButtonGroup>
  )
}

function SecurityRuleEditor({
  title,
  hint,
  placeholder,
  rules,
  chipColor,
  disabled,
  onAdd,
  onRemove
}: {
  title: string
  hint: string
  placeholder: string
  rules: readonly string[]
  chipColor: 'error' | 'warning' | 'success'
  disabled: boolean
  onAdd: (rule: string) => void
  onRemove: (rule: string) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const trimmed = draft.trim()
  const isInvalid = trimmed.length > 512 || trimmed.includes('\0')
  const isDuplicate = trimmed.length > 0 && rules.includes(trimmed)

  const handleSubmit = (): void => {
    if (!trimmed || isInvalid || isDuplicate || disabled) return
    onAdd(trimmed)
    setDraft('')
  }

  return (
    <Box sx={{ px: 2.5, py: 2 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
        {rules.length > 0 ? (
          <Chip size="small" color={chipColor} variant="outlined" label={rules.length} />
        ) : null}
      </Stack>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
        {hint}
      </Typography>
      <Stack direction="row" spacing={1} sx={{ mt: 1.25, alignItems: 'center' }}>
        <TextField
          size="small"
          fullWidth
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              handleSubmit()
            }
          }}
          sx={{
            '& input': {
              fontFamily: 'var(--font-mono)',
              fontSize: '0.82rem'
            }
          }}
        />
        <Tooltip title={settingsUi.addSecurityRule}>
          <span>
            <IconButton
              size="small"
              color="primary"
              aria-label={`${settingsUi.addSecurityRule}: ${title}`}
              disabled={disabled || !trimmed || isInvalid || isDuplicate}
              onClick={handleSubmit}
              sx={{
                width: 34,
                height: 34,
                border: 1,
                borderColor: 'divider',
                borderRadius: 1
              }}
            >
              <AddIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Stack>
      {rules.length > 0 ? (
        <Stack direction="row" spacing={0.75} sx={{ mt: 1.25, flexWrap: 'wrap', rowGap: 0.75 }}>
          {rules.map((rule) => (
            <Chip
              key={rule}
              size="small"
              color={chipColor}
              variant="outlined"
              label={rule}
              disabled={disabled}
              onDelete={() => onRemove(rule)}
              sx={{
                maxWidth: '100%',
                fontFamily: 'var(--font-mono)',
                fontSize: '0.78rem'
              }}
            />
          ))}
        </Stack>
      ) : (
        <Typography variant="caption" color="text.disabled" sx={{ display: 'block', mt: 1 }}>
          {settingsUi.noSecurityRulesYet}
        </Typography>
      )}
    </Box>
  )
}

export function PermissionSettingsSection({
  projects,
  pendingApproval,
  updatingProjectId,
  onUpdateProjectPermissionMode,
  onOpenApprovalSession,
  onRespondApproval,
  defaultProjectPermissionMode = DEFAULT_PROJECT_PERMISSION_MODE,
  globalSecurityPolicy = DEFAULT_GLOBAL_SECURITY_POLICY,
  isSavingAppSettings = false,
  onUpdateAppSettings
}: PermissionViewProps): React.JSX.Element {
  useUiLanguage()
  const [searchQuery, setSearchQuery] = useState('')
  const [modeFilter, setModeFilter] = useState<PermissionFilterMode>('all')
  const [isBatchDowngrading, setIsBatchDowngrading] = useState(false)

  const askCount = projects.filter((project) => project.permissionMode === 'ask').length
  const fullCount = projects.filter((project) => project.permissionMode === 'full').length
  const autoCount = projects.length - askCount - fullCount
  const nonAskProjects = useMemo(
    () => projects.filter((project) => project.permissionMode !== 'ask'),
    [projects]
  )

  const filteredProjects = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    return projects.filter((project) => {
      if (modeFilter !== 'all' && project.permissionMode !== modeFilter) return false
      if (!query) return true
      return (
        project.name.toLowerCase().includes(query) ||
        project.workingDirectory.toLowerCase().includes(query)
      )
    })
  }, [projects, modeFilter, searchQuery])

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

  const updateRuleList = (key: SecurityRuleKey, nextRules: string[]): void => {
    if (!onUpdateAppSettings) return
    onUpdateAppSettings({
      globalSecurityPolicy: {
        ...globalSecurityPolicy,
        [key]: nextRules
      }
    })
  }

  const handleAddRule = (key: SecurityRuleKey, rule: string): void => {
    const current = globalSecurityPolicy[key]
    if (current.includes(rule)) return
    updateRuleList(key, [...current, rule])
  }

  const handleRemoveRule = (key: SecurityRuleKey, rule: string): void => {
    updateRuleList(
      key,
      globalSecurityPolicy[key].filter((item) => item !== rule)
    )
  }

  const handleBatchDowngradeToAsk = async (): Promise<void> => {
    if (nonAskProjects.length === 0 || isBatchDowngrading) return
    setIsBatchDowngrading(true)
    try {
      for (const project of nonAskProjects) {
        try {
          await onUpdateProjectPermissionMode(project.id, 'ask')
        } catch {
          // Continue downgrading remaining projects even if one update fails.
        }
      }
    } finally {
      setIsBatchDowngrading(false)
    }
  }

  return (
    <Stack spacing={2.5}>
      <Box>
        <Typography variant="h5">{settingsUi.permissions}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, maxWidth: 760 }}>
          {settingsUi.chooseTheApprovalPolicyForCommandsAndFile}
        </Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 1.25, flexWrap: 'wrap', rowGap: 1 }}>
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
      ) : null}

      <Paper variant="outlined" sx={{ px: 2.5, py: 2, borderRadius: 1 }}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1.5}
          sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              {settingsUi.defaultNewProjectPolicy}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
              {settingsUi.defaultNewProjectPolicyHint}
            </Typography>
          </Box>
          <PermissionModeToggle
            value={defaultProjectPermissionMode}
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onChange={(next) => onUpdateAppSettings?.({ defaultProjectPermissionMode: next })}
          />
        </Stack>
      </Paper>

      <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden' }}>
        <Box sx={{ px: 2.5, py: 2 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {settingsUi.globalSecurityRules}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
            {settingsUi.globalSecurityRulesHint}
          </Typography>
        </Box>
        <Divider />
        <Stack divider={<Divider flexItem />}>
          <SecurityRuleEditor
            title={settingsUi.commandDenylist}
            hint={settingsUi.commandDenylistHint}
            placeholder={settingsUi.commandDenylistPlaceholder}
            rules={globalSecurityPolicy.commandDenylist}
            chipColor="error"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={(rule) => handleAddRule('commandDenylist', rule)}
            onRemove={(rule) => handleRemoveRule('commandDenylist', rule)}
          />
          <SecurityRuleEditor
            title={settingsUi.protectedPaths}
            hint={settingsUi.protectedPathsHint}
            placeholder={settingsUi.protectedPathsPlaceholder}
            rules={globalSecurityPolicy.protectedPaths}
            chipColor="warning"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={(rule) => handleAddRule('protectedPaths', rule)}
            onRemove={(rule) => handleRemoveRule('protectedPaths', rule)}
          />
          <SecurityRuleEditor
            title={settingsUi.commandAllowlist}
            hint={settingsUi.commandAllowlistHint}
            placeholder={settingsUi.commandAllowlistPlaceholder}
            rules={globalSecurityPolicy.commandAllowlist}
            chipColor="success"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={(rule) => handleAddRule('commandAllowlist', rule)}
            onRemove={(rule) => handleRemoveRule('commandAllowlist', rule)}
          />
        </Stack>
      </Paper>

      <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden' }}>
        <Box sx={{ px: 2.5, py: 2 }}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1.5}
            sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {settingsUi.projectPermissions}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
                {settingsUi.chooseASafetyPolicyFirstModelSettingsBecome}
              </Typography>
            </Box>
            {projects.length > 0 ? (
              <Tooltip
                title={
                  nonAskProjects.length > 0
                    ? settingsUi.batchDowngradeToAskTooltip(nonAskProjects.length)
                    : settingsUi.batchDowngradeAllSafeTooltip
                }
              >
                <span>
                  <Button
                    size="small"
                    variant="outlined"
                    color="success"
                    startIcon={<AskPermissionIcon fontSize="small" />}
                    disabled={
                      nonAskProjects.length === 0 ||
                      isBatchDowngrading ||
                      updatingProjectId !== null
                    }
                    onClick={() => void handleBatchDowngradeToAsk()}
                    sx={{ flexShrink: 0 }}
                  >
                    {settingsUi.batchDowngradeToAsk}
                  </Button>
                </span>
              </Tooltip>
            ) : null}
          </Stack>

          {projects.length > 0 ? (
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.25}
              sx={{ mt: 1.5, alignItems: { xs: 'stretch', sm: 'center' } }}
            >
              <TextField
                size="small"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={settingsUi.searchProjectsPlaceholder}
                sx={{ flex: 1, minWidth: 180 }}
                slotProps={{
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <SearchIcon fontSize="small" sx={{ color: 'text.secondary' }} />
                      </InputAdornment>
                    )
                  }
                }}
              />
              <Stack direction="row" spacing={0.75} sx={{ flexWrap: 'wrap', rowGap: 0.75 }}>
                {(
                  [
                    { id: 'all', label: settingsUi.all },
                    { id: 'ask', label: settingsUi.ask },
                    { id: 'auto', label: settingsUi.auto },
                    { id: 'full', label: settingsUi.fullAccess }
                  ] as const
                ).map((item) => (
                  <Chip
                    key={item.id}
                    size="small"
                    clickable
                    label={item.label}
                    color={modeFilter === item.id ? 'primary' : 'default'}
                    variant={modeFilter === item.id ? 'filled' : 'outlined'}
                    onClick={() => setModeFilter(item.id)}
                  />
                ))}
              </Stack>
            </Stack>
          ) : null}
        </Box>
        <Divider />

        {projects.length === 0 ? (
          <Box sx={{ p: 3 }}>
            <Typography color="text.secondary">{settingsUi.noProjectsYet}</Typography>
          </Box>
        ) : filteredProjects.length === 0 ? (
          <Box sx={{ p: 3 }}>
            <Typography color="text.secondary">{settingsUi.noMatchingProjects}</Typography>
          </Box>
        ) : (
          <Stack divider={<Divider flexItem />} sx={{ maxHeight: 380, overflowY: 'auto' }}>
            {filteredProjects.map((project) => {
              const permissionIcon = PERMISSION_MODE_ICON_META[project.permissionMode]
              const PermissionIcon = permissionIcon.Icon
              const modeColor = permissionColor(project.permissionMode)

              return (
                <Stack
                  key={project.id}
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1.5}
                  sx={{
                    px: 2.5,
                    py: 1.25,
                    alignItems: { xs: 'flex-start', sm: 'center' },
                    justifyContent: 'space-between',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1.25}
                    sx={{ alignItems: 'center', flex: 1, minWidth: 0, width: '100%' }}
                  >
                    <Box
                      sx={{
                        width: 28,
                        height: 28,
                        borderRadius: 1,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        bgcolor: `${modeColor}.main`,
                        color: `${modeColor}.contrastText`,
                        flexShrink: 0
                      }}
                    >
                      <PermissionIcon aria-label={permissionIcon.label} sx={{ fontSize: 15 }} />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap>
                        {project.name}
                      </Typography>
                      <Tooltip title={project.workingDirectory} placement="bottom-start">
                        <Typography
                          variant="caption"
                          component="div"
                          color="text.secondary"
                          noWrap
                          sx={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '0.75rem'
                          }}
                        >
                          {project.workingDirectory}
                        </Typography>
                      </Tooltip>
                    </Box>
                  </Stack>

                  <PermissionModeToggle
                    compact
                    value={project.permissionMode}
                    disabled={updatingProjectId === project.id || isBatchDowngrading}
                    onChange={(next) => onUpdateProjectPermissionMode(project.id, next)}
                  />
                </Stack>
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
