import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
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
  type TooltipProps,
  Typography
} from '@mui/material'
import {
  DEFAULT_GLOBAL_SECURITY_POLICY,
  DEFAULT_PROJECT_PERMISSION_MODE,
  type GlobalSecurityPolicy
} from '../../../shared/appSettingsTypes'
import { PERMISSION_MODE_ICON_META, PhiIcons } from '../icons'
import {
  PERMISSION_MODE_TONE,
  permissionIconBadgeSx,
  permissionOutlinedButtonSx,
  permissionOutlinedChipSx,
  permissionToggleButtonSx
} from '../lib/permissionModeStyle'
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
const AskPermissionIcon = PERMISSION_MODE_ICON_META.ask.Icon
const AutoPermissionIcon = PERMISSION_MODE_ICON_META.auto.Icon
const FullPermissionIcon = PERMISSION_MODE_ICON_META.full.Icon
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

const SCROLL_TOOLTIP_ENTER_DELAY_MS = 550
const SCROLL_TOOLTIP_NEXT_DELAY_MS = 350
const SCROLL_TOOLTIP_COOLDOWN_MS = 250

const scrollDismissListeners = new Set<() => void>()
let lastScrollTimestamp = 0
let isScrollListenerAttached = false

function handleGlobalScrollActivity(): void {
  lastScrollTimestamp = Date.now()
  for (const dismiss of scrollDismissListeners) {
    dismiss()
  }
}

function subscribeScrollDismiss(dismiss: () => void): () => void {
  scrollDismissListeners.add(dismiss)
  if (!isScrollListenerAttached && typeof window !== 'undefined') {
    window.addEventListener('scroll', handleGlobalScrollActivity, { capture: true, passive: true })
    window.addEventListener('wheel', handleGlobalScrollActivity, { capture: true, passive: true })
    isScrollListenerAttached = true
  }
  return () => {
    scrollDismissListeners.delete(dismiss)
    if (
      scrollDismissListeners.size === 0 &&
      isScrollListenerAttached &&
      typeof window !== 'undefined'
    ) {
      window.removeEventListener('scroll', handleGlobalScrollActivity, true)
      window.removeEventListener('wheel', handleGlobalScrollActivity, true)
      isScrollListenerAttached = false
    }
  }
}

const SCROLL_SAFE_POPPER_SLOT_PROPS: TooltipProps['slotProps'] = {
  popper: {
    modifiers: [
      { name: 'hide', enabled: true },
      {
        name: 'preventOverflow',
        options: {
          boundary: 'clippingParents',
          altAxis: true,
          tether: false
        }
      }
    ],
    sx: {
      '&[data-popper-reference-hidden]': {
        visibility: 'hidden',
        pointerEvents: 'none'
      }
    }
  },
  transition: {
    timeout: { enter: 120, exit: 0 }
  }
}

function ScrollSafeTooltip({
  onlyWhenTruncated = false,
  enterDelay = SCROLL_TOOLTIP_ENTER_DELAY_MS,
  enterNextDelay = SCROLL_TOOLTIP_NEXT_DELAY_MS,
  leaveDelay = 0,
  ...props
}: Omit<TooltipProps, 'open' | 'onOpen' | 'onClose'> & {
  onlyWhenTruncated?: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    return subscribeScrollDismiss(() => setOpen(false))
  }, [])

  return (
    <Tooltip
      {...props}
      open={open}
      disableInteractive
      enterDelay={enterDelay}
      enterNextDelay={enterNextDelay}
      leaveDelay={leaveDelay}
      slotProps={SCROLL_SAFE_POPPER_SLOT_PROPS}
      onOpen={(event) => {
        if (Date.now() - lastScrollTimestamp < SCROLL_TOOLTIP_COOLDOWN_MS) return
        if (onlyWhenTruncated) {
          const target = event.currentTarget as HTMLElement | null
          if (target && target.scrollWidth <= target.clientWidth + 1) return
        }
        setOpen(true)
      }}
      onClose={() => setOpen(false)}
    />
  )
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
      <ToggleButton value="ask" sx={permissionToggleButtonSx('ask')}>
        <ScrollSafeTooltip title={PERMISSION_MODE_DETAILS.ask.description}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <AskPermissionIcon data-phi-permission-icon="true" sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.ask}
            </Typography>
          </Stack>
        </ScrollSafeTooltip>
      </ToggleButton>
      <ToggleButton value="auto" sx={permissionToggleButtonSx('auto')}>
        <ScrollSafeTooltip title={PERMISSION_MODE_DETAILS.auto.description}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <AutoPermissionIcon data-phi-permission-icon="true" sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.auto}
            </Typography>
          </Stack>
        </ScrollSafeTooltip>
      </ToggleButton>
      <ToggleButton value="full" sx={permissionToggleButtonSx('full')}>
        <ScrollSafeTooltip title={PERMISSION_MODE_DETAILS.full.description}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <FullPermissionIcon data-phi-permission-icon="true" sx={{ fontSize: 15 }} />
            <Typography component="span" variant="caption" sx={{ fontWeight: 600 }} noWrap>
              {settingsUi.fullAccess}
            </Typography>
          </Stack>
        </ScrollSafeTooltip>
      </ToggleButton>
    </ToggleButtonGroup>
  )
}

function SecurityRuleChipList({
  rules,
  chipColor,
  disabled,
  onRemove
}: {
  rules: readonly string[]
  chipColor: 'error' | 'warning' | 'success'
  disabled: boolean
  onRemove: (rule: string) => void
}): React.JSX.Element {
  if (rules.length === 0) {
    return (
      <Typography variant="caption" color="text.disabled" sx={{ display: 'block', mt: 1 }}>
        {settingsUi.noSecurityRulesYet}
      </Typography>
    )
  }
  return (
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
          sx={{ maxWidth: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }}
        />
      ))}
    </Stack>
  )
}

const SecurityRuleEditor = memo(function SecurityRuleEditor({
  ruleKey,
  title,
  hint,
  placeholder,
  rules,
  chipColor,
  disabled,
  onAdd,
  onRemove
}: {
  ruleKey: SecurityRuleKey
  title: string
  hint: string
  placeholder: string
  rules: readonly string[]
  chipColor: 'error' | 'warning' | 'success'
  disabled: boolean
  onAdd: (key: SecurityRuleKey, rule: string) => void
  onRemove: (key: SecurityRuleKey, rule: string) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const trimmed = draft.trim()
  const isInvalid = trimmed.length > 512 || trimmed.includes('\0')
  const isDuplicate = trimmed.length > 0 && rules.includes(trimmed)

  const handleSubmit = (): void => {
    if (!trimmed || isInvalid || isDuplicate || disabled) return
    onAdd(ruleKey, trimmed)
    setDraft('')
  }

  const handleRemove = useCallback(
    (rule: string): void => {
      onRemove(ruleKey, rule)
    },
    [onRemove, ruleKey]
  )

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
          sx={{ '& input': { fontFamily: 'var(--font-mono)', fontSize: '0.82rem' } }}
        />
        <ScrollSafeTooltip title={settingsUi.addSecurityRule}>
          <span>
            <IconButton
              size="small"
              color="primary"
              aria-label={`${settingsUi.addSecurityRule}: ${title}`}
              disabled={disabled || !trimmed || isInvalid || isDuplicate}
              onClick={handleSubmit}
              sx={{ width: 34, height: 34, border: 1, borderColor: 'divider', borderRadius: 1 }}
            >
              <AddIcon fontSize="small" />
            </IconButton>
          </span>
        </ScrollSafeTooltip>
      </Stack>
      <SecurityRuleChipList
        rules={rules}
        chipColor={chipColor}
        disabled={disabled}
        onRemove={handleRemove}
      />
    </Box>
  )
})

const projectPermissionSearchCache = new WeakMap<
  Project,
  { nameRaw: string; dirRaw: string; nameLower: string; dirLower: string }
>()

function matchesProjectPermissionQuery(project: Project, query: string): boolean {
  let cached = projectPermissionSearchCache.get(project)
  if (!cached || cached.nameRaw !== project.name || cached.dirRaw !== project.workingDirectory) {
    cached = {
      nameRaw: project.name,
      dirRaw: project.workingDirectory,
      nameLower: project.name.toLowerCase(),
      dirLower: project.workingDirectory.toLowerCase()
    }
    projectPermissionSearchCache.set(project, cached)
  }
  return cached.nameLower.includes(query) || cached.dirLower.includes(query)
}

export const PermissionSettingsSection = memo(function PermissionSettingsSection({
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
  const deferredSearchQuery = useDeferredValue(searchQuery)
  const [modeFilter, setModeFilter] = useState<PermissionFilterMode>('all')
  const [isBatchDowngrading, setIsBatchDowngrading] = useState(false)

  const { askCount, fullCount, autoCount, nonAskProjects } = useMemo(() => {
    let ask = 0
    let full = 0
    const nonAsk: Project[] = []
    for (let i = 0; i < projects.length; i += 1) {
      const project = projects[i]!
      if (project.permissionMode === 'ask') {
        ask += 1
      } else {
        nonAsk.push(project)
        if (project.permissionMode === 'full') full += 1
      }
    }
    return {
      askCount: ask,
      fullCount: full,
      autoCount: projects.length - ask - full,
      nonAskProjects: nonAsk
    }
  }, [projects])

  const filteredProjects = useMemo(() => {
    const query = deferredSearchQuery.trim().toLowerCase()
    if (modeFilter === 'all' && !query) return projects
    return projects.filter((project) => {
      if (modeFilter !== 'all' && project.permissionMode !== modeFilter) return false
      if (!query) return true
      return matchesProjectPermissionQuery(project, query)
    })
  }, [projects, modeFilter, deferredSearchQuery])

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

  const handleAddRule = useCallback(
    (key: SecurityRuleKey, rule: string): void => {
      if (!onUpdateAppSettings) return
      const current = globalSecurityPolicy[key]
      if (current.includes(rule)) return
      onUpdateAppSettings({
        globalSecurityPolicy: {
          ...globalSecurityPolicy,
          [key]: [...current, rule]
        }
      })
    },
    [globalSecurityPolicy, onUpdateAppSettings]
  )

  const handleRemoveRule = useCallback(
    (key: SecurityRuleKey, rule: string): void => {
      if (!onUpdateAppSettings) return
      onUpdateAppSettings({
        globalSecurityPolicy: {
          ...globalSecurityPolicy,
          [key]: globalSecurityPolicy[key].filter((item) => item !== rule)
        }
      })
    },
    [globalSecurityPolicy, onUpdateAppSettings]
  )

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
            color={PERMISSION_MODE_TONE.ask}
            icon={<AskPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueAsk(askCount)}
            sx={permissionOutlinedChipSx('ask')}
          />
          <Chip
            size="small"
            color={PERMISSION_MODE_TONE.auto}
            icon={<AutoPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueAuto(autoCount)}
            sx={permissionOutlinedChipSx('auto')}
          />
          <Chip
            size="small"
            color={PERMISSION_MODE_TONE.full}
            icon={<FullPermissionIcon />}
            variant="outlined"
            label={settingsUi.valueFullAccess(fullCount)}
            sx={permissionOutlinedChipSx('full')}
          />
        </Stack>
      </Box>

      {pendingApproval ? (
        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 1.5 }}>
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
                <ScrollSafeTooltip
                  title={chatCopy.allowDirectoryInSessionHint(pendingOutsideDirectory)}
                >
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
                </ScrollSafeTooltip>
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

      <Paper variant="outlined" sx={{ px: 2.5, py: 2, borderRadius: 1.5 }}>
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

      <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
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
            ruleKey="commandDenylist"
            title={settingsUi.commandDenylist}
            hint={settingsUi.commandDenylistHint}
            placeholder={settingsUi.commandDenylistPlaceholder}
            rules={globalSecurityPolicy.commandDenylist}
            chipColor="error"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={handleAddRule}
            onRemove={handleRemoveRule}
          />
          <SecurityRuleEditor
            ruleKey="protectedPaths"
            title={settingsUi.protectedPaths}
            hint={settingsUi.protectedPathsHint}
            placeholder={settingsUi.protectedPathsPlaceholder}
            rules={globalSecurityPolicy.protectedPaths}
            chipColor="warning"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={handleAddRule}
            onRemove={handleRemoveRule}
          />
          <SecurityRuleEditor
            ruleKey="commandAllowlist"
            title={settingsUi.commandAllowlist}
            hint={settingsUi.commandAllowlistHint}
            placeholder={settingsUi.commandAllowlistPlaceholder}
            rules={globalSecurityPolicy.commandAllowlist}
            chipColor="success"
            disabled={isSavingAppSettings || !onUpdateAppSettings}
            onAdd={handleAddRule}
            onRemove={handleRemoveRule}
          />
        </Stack>
      </Paper>

      <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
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
              <ScrollSafeTooltip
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
                    color={PERMISSION_MODE_TONE.ask}
                    startIcon={<AskPermissionIcon fontSize="small" />}
                    disabled={
                      nonAskProjects.length === 0 ||
                      isBatchDowngrading ||
                      updatingProjectId !== null
                    }
                    onClick={() => void handleBatchDowngradeToAsk()}
                    sx={[{ flexShrink: 0 }, permissionOutlinedButtonSx('ask')]}
                  >
                    {settingsUi.batchDowngradeToAsk}
                  </Button>
                </span>
              </ScrollSafeTooltip>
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
                    <Box sx={permissionIconBadgeSx(project.permissionMode, 28)}>
                      <PermissionIcon aria-label={permissionIcon.label} sx={{ fontSize: 15 }} />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap>
                        {project.name}
                      </Typography>
                      <ScrollSafeTooltip
                        onlyWhenTruncated
                        title={project.workingDirectory}
                        placement="bottom-start"
                      >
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
                      </ScrollSafeTooltip>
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
})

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
