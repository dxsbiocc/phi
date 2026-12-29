import { memo, useCallback } from 'react'
import { SETTINGS_RADIUS } from '../features/settings/lib/settingsRadius'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { useUiLanguage } from '../lib/i18n'
import {
  alpha,
  Box,
  Button,
  Dialog,
  FormControlLabel,
  FormControl,
  FormLabel,
  IconButton,
  ListItemButton,
  ListItemText,
  MenuItem,
  Radio,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Typography
} from '@mui/material'
import { PhiIcons } from '../icons'
import type { ModelOption, PhiAppSettingsPatch, ProviderAuthStatus } from '../types'
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  MAX_CONCURRENT_RUNS_PRESETS,
  type FileOpenConversationLayout,
  type GlobalSecurityPolicy
} from '../../../shared/appSettingsTypes'
import type { SavedCustomProviderConfig } from '../../../shared/customProviderTypes'
import type {
  PermissionMode,
  Project,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../types'
import type { ThemeMode } from '../theme'
import { accentAt } from '../theme'
import type { ThemePaletteId } from '../themePalettes'
import type { WorkspaceBackgroundStyle } from '../useThemeMode'
import { RemoteHostSettingsSection } from '../features/wrapper/components/RemoteHostSettings'
import { EnvironmentSettingsPanel } from '../features/environment/EnvironmentSettingsPanel'
import { PersonaSettingsPanel } from '../features/settings/components/PersonaSettingsPanel'
import { WebSearchSettingsPanel } from '../features/settings/WebSearchSettingsPanel'
import { ProvidersSection } from '../features/settings/components/ProvidersSection'
import { AppearanceSettingsSection } from '../features/settings/components/AppearanceSettingsSection'
import { AppUpdateSection } from '../features/settings/components/AppUpdateSection'
import { ExternalSkillsSettingsGroup } from '../features/settings/components/ExternalSkillsSettingsGroup'
import { PermissionSettingsSection } from './PermissionView'
import { MemorySettingsPanel } from '../features/memory/MemorySettingsPanel'
import type { EnvironmentSnapshot, EnvironmentToolId } from '../types'
import type { SnackbarSeverity } from './AppSnackbarCard'
import type { ManualCompactionTarget } from '../../../shared/contextUsageTypes'
import { AutoCompactionSettingsSection } from '../features/chat/components/AutoCompactionSettingsSection'
import { SettingsBloomTransition } from '../features/settings/components/SettingsBloomTransition'
import {
  contentFadeInKeyframes,
  MOTION_CONTENT_SETTLE_MS,
  MOTION_DIALOG_BLOOM_ENTER_MS,
  MOTION_DIALOG_BLOOM_EXIT_MS
} from '../lib/motionTokens'
import {
  workspaceChromeDividerColor,
  workspaceGlassBackdropSx,
  workspaceGlassDialogSurface
} from '../lib/workspaceAtmosphere'
import type { Theme } from '@mui/material/styles'

const CloseIcon = PhiIcons.action.close
const PaletteIcon = PhiIcons.settings.appearance
const ProviderIcon = PhiIcons.settings.providers
const SearchIcon = PhiIcons.action.search
const PsychologyIcon = PhiIcons.settings.persona
const ShieldIcon = PhiIcons.settings.permissions
const MemoryIcon = PhiIcons.settings.memory
const RemoteExecutionIcon = PhiIcons.settings.remoteExecution
const GeneralIcon = PhiIcons.nav.settings

const SETTINGS_DIALOG_SLOT_PROPS = {
  backdrop: {
    timeout: {
      enter: MOTION_DIALOG_BLOOM_ENTER_MS,
      exit: MOTION_DIALOG_BLOOM_EXIT_MS
    },
    sx: workspaceGlassBackdropSx
  },
  paper: {
    sx: (theme: Theme) => ({
      width: 'min(1120px, calc(100vw - 96px))',
      height: 'min(720px, calc(100vh - 96px))',
      maxHeight: 'calc(100vh - 96px)',
      borderRadius: SETTINGS_RADIUS.shell,
      overflow: 'hidden',
      position: 'relative',
      ...workspaceGlassDialogSurface(theme),
      // Suppress Material ink-ripple wave expansion across all controls inside Settings
      // so interactions feel calm and crisp without ripple rings or clipping seams.
      '& .MuiTouchRipple-root': {
        display: 'none'
      },
      // Enforce 4-tier concentric shape semantics across all 9 Settings categories:
      // L1 cards = 12px, L2 interactive filter/preset chips = 8px, L3 read-only badges = 6px.
      '& .MuiCard-root.MuiPaper-root': {
        borderRadius: SETTINGS_RADIUS.card
      },
      '& .MuiDivider-root': {
        borderColor: workspaceChromeDividerColor(theme)
      },
      '& .MuiChip-root:not(.MuiChip-clickable):not(.MuiChip-deletable)': {
        borderRadius: SETTINGS_RADIUS.badge
      },
      '& .MuiChip-root.MuiChip-clickable, & .MuiChip-root.MuiChip-deletable': {
        borderRadius: SETTINGS_RADIUS.control
      }
    })
  }
} as const

const SETTINGS_DIALOG_SLOTS = { transition: SettingsBloomTransition } as const
const SETTINGS_TRANSITION_DURATION = {
  enter: MOTION_DIALOG_BLOOM_ENTER_MS,
  exit: MOTION_DIALOG_BLOOM_EXIT_MS
} as const
const SETTINGS_CLOSE_BUTTON_SX = {
  position: 'absolute',
  top: 18,
  right: 18,
  zIndex: 3,
  width: 36,
  height: 36,
  color: 'text.secondary',
  bgcolor: 'transparent',
  transition: 'background-color 140ms ease, color 140ms ease',
  '&:hover': {
    bgcolor: 'action.hover',
    color: 'text.primary'
  },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none'
  }
} as const
const SETTINGS_LAYOUT_SX = { display: 'flex', height: '100%', minHeight: 0 } as const
const SETTINGS_SIDEBAR_SX = (theme: Theme): Record<string, unknown> => ({
  width: 248,
  flexShrink: 0,
  borderRight: 1,
  borderColor: workspaceChromeDividerColor(theme),
  px: 1.5,
  py: 2,
  bgcolor: 'transparent',
  overflowY: 'auto'
})
const SETTINGS_NAV_ROW_SX = {
  minHeight: 48,
  borderRadius: SETTINGS_RADIUS.navRow,
  px: 1.5,
  transition: 'background-color 150ms ease, color 150ms ease',
  '&.Mui-selected': {
    bgcolor: (theme: Theme) => alpha(theme.palette.primary.main, 0.14),
    color: 'text.primary'
  },
  '&.Mui-selected:hover': {
    bgcolor: (theme: Theme) => alpha(theme.palette.primary.main, 0.2)
  }
} as const
const SETTINGS_CONTENT_BASE_SX = {
  flex: 1,
  minWidth: 0,
  px: { xs: 3, md: 4 },
  py: 3,
  pr: { xs: 8, md: 9 },
  overflowX: 'hidden',
  position: 'relative'
} as const
const SETTINGS_CONTENT_DEFAULT_SX = {
  ...SETTINGS_CONTENT_BASE_SX,
  overflowY: 'auto'
} as const
const SETTINGS_CONTENT_REMOTE_SX = {
  ...SETTINGS_CONTENT_BASE_SX,
  display: 'flex',
  flexDirection: 'column',
  overflowY: 'hidden'
} as const
const SETTINGS_PANEL_ANIM_DEFAULT_SX = {
  animation: `${contentFadeInKeyframes} ${MOTION_CONTENT_SETTLE_MS}ms ease-out`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
} as const
const SETTINGS_PANEL_ANIM_REMOTE_SX = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
  animation: `${contentFadeInKeyframes} ${MOTION_CONTENT_SETTLE_MS}ms ease-out`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
} as const

export type SettingsCategory =
  | 'general'
  | 'environment'
  | 'persona'
  | 'providers'
  | 'web-search'
  | 'permissions'
  | 'memory'
  | 'remote'
  | 'appearance'

const CATEGORIES: Array<{ id: SettingsCategory; label: string; icon: React.JSX.Element }> = [
  {
    id: 'general',
    get label() {
      return settingsUi.general
    },
    icon: <GeneralIcon fontSize="small" />
  },
  {
    id: 'environment',
    get label() {
      return settingsUi.environments
    },
    icon: <RemoteExecutionIcon fontSize="small" />
  },
  {
    id: 'persona',
    get label() {
      return settingsUi.assistant
    },
    icon: <PsychologyIcon fontSize="small" />
  },
  {
    id: 'providers',
    get label() {
      return settingsUi.providers
    },
    icon: <ProviderIcon fontSize="small" />
  },
  {
    id: 'web-search',
    get label() {
      return settingsUi.webSearch
    },
    icon: <SearchIcon fontSize="small" />
  },
  {
    id: 'permissions',
    get label() {
      return settingsUi.permissions
    },
    icon: <ShieldIcon fontSize="small" />
  },
  {
    id: 'memory',
    get label() {
      return settingsUi.memory
    },
    icon: <MemoryIcon fontSize="small" />
  },
  {
    id: 'remote',
    get label() {
      return settingsUi.remote
    },
    icon: <RemoteExecutionIcon fontSize="small" />
  },
  {
    id: 'appearance',
    get label() {
      return settingsUi.appearance
    },
    icon: <PaletteIcon fontSize="small" />
  }
]

function CategoryIcon({
  index,
  selected,
  children
}: {
  index: number
  selected: boolean
  children: React.JSX.Element
}): React.JSX.Element {
  const accent = accentAt(index)
  return (
    <Box
      sx={{
        width: 32,
        height: 32,
        borderRadius: SETTINGS_RADIUS.navIcon,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        mr: 1.5,
        flexShrink: 0,
        bgcolor: (theme) => (selected ? alpha(theme.palette.primary.main, 0.12) : `${accent}26`),
        color: selected ? 'inherit' : accent
      }}
    >
      {children}
    </Box>
  )
}

function GeneralSection({
  dialogOpen = true,
  noProjectTaskFolder,
  allowExternalFileRead,
  preventSleepDuringRuns,
  maxConcurrentRuns,
  nextActionSuggestionsEnabled,
  showCompatibleAgents,
  fileOpenConversationLayout,
  isSavingAppSettings,
  onUpdateAppSettings,
  onPickNoProjectTaskFolder,
  autoCompactionTarget,
  autoCompactionDisabled,
  contextCompacting,
  compactDisabled,
  onCompactContext,
  updateCheckRequestId
}: {
  dialogOpen?: boolean
  noProjectTaskFolder: string
  allowExternalFileRead: boolean
  preventSleepDuringRuns: boolean
  maxConcurrentRuns: number
  nextActionSuggestionsEnabled: boolean
  showCompatibleAgents: boolean
  fileOpenConversationLayout: FileOpenConversationLayout
  isSavingAppSettings: boolean
  onUpdateAppSettings: (patch: PhiAppSettingsPatch) => void
  onPickNoProjectTaskFolder: () => void
  autoCompactionTarget?: ManualCompactionTarget | null
  autoCompactionDisabled?: boolean
  contextCompacting?: boolean
  compactDisabled?: boolean
  onCompactContext?: () => void
  updateCheckRequestId?: number
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Stack spacing={2}>
      <Box>
        <Typography variant="h5">{settingsUi.general}</Typography>
        <Typography variant="body2" color="text.secondary">
          {settingsUi.adjustApplicationBehaviorAndCurrentSessionSettings}
        </Typography>
      </Box>

      <Box
        sx={{
          display: 'flex',
          alignItems: { xs: 'flex-start', md: 'center' },
          justifyContent: 'space-between',
          gap: 2,
          flexDirection: { xs: 'column', md: 'row' }
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            {settingsUi.folderForTasksWithoutAProject}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {settingsUi.defaultDataLocationForTasksStartedOutsideA}
          </Typography>
        </Box>
        <Stack
          direction="row"
          spacing={1}
          sx={{
            minWidth: 0,
            maxWidth: { xs: '100%', md: '58%' },
            alignItems: 'center',
            alignSelf: { xs: 'stretch', md: 'center' }
          }}
        >
          <Typography
            variant="body2"
            title={noProjectTaskFolder}
            sx={{
              minWidth: 0,
              flex: 1,
              fontFamily: 'var(--font-mono)',
              color: 'text.secondary',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {noProjectTaskFolder}
          </Typography>
          <Button
            size="small"
            variant="outlined"
            disabled={isSavingAppSettings}
            onClick={onPickNoProjectTaskFolder}
          >
            {settingsUi.change}
          </Button>
        </Stack>
      </Box>

      <Box>
        <FormControl disabled={isSavingAppSettings}>
          <FormLabel id="file-open-conversation-layout-label">
            {settingsUi.conversationLayoutWhenOpeningFiles}
          </FormLabel>
          <RadioGroup
            row
            aria-labelledby="file-open-conversation-layout-label"
            value={fileOpenConversationLayout}
            onChange={(event) =>
              onUpdateAppSettings({
                fileOpenConversationLayout: event.target.value as FileOpenConversationLayout
              })
            }
          >
            <FormControlLabel
              value="sidebar"
              control={<Radio />}
              label={settingsUi.showConversationAlongsideFiles}
            />
            <FormControlLabel
              value="tab"
              control={<Radio />}
              label={settingsUi.keepConversationInTabs}
            />
          </RadioGroup>
          <Typography variant="caption" color="text.secondary">
            {settingsUi.youCanSwitchLayoutsAtAnyTimeAfter}
          </Typography>
        </FormControl>
      </Box>

      <Box>
        <FormControlLabel
          disabled={isSavingAppSettings}
          control={
            <Switch
              checked={allowExternalFileRead}
              onChange={(event) =>
                onUpdateAppSettings({ allowExternalFileRead: event.target.checked })
              }
            />
          }
          label={settingsUi.allowReadingFilesOutsideTheProject}
        />
        <Typography variant="caption" color="text.secondary" component="div" sx={{ ml: 5.25 }}>
          {settingsUi.appliesOnlyToFileHoverPreviewsItDoes}
        </Typography>
      </Box>

      <Box>
        <FormControlLabel
          disabled={isSavingAppSettings}
          control={
            <Switch
              checked={preventSleepDuringRuns}
              onChange={(event) =>
                onUpdateAppSettings({ preventSleepDuringRuns: event.target.checked })
              }
            />
          }
          label={settingsUi.preventSleepWhileTasksRun}
        />
        <Typography variant="caption" color="text.secondary" component="div" sx={{ ml: 5.25 }}>
          {settingsUi.keepTheSystemAwakeOnlyWhileSessionsRun}
        </Typography>
      </Box>

      <Box>
        <FormControl disabled={isSavingAppSettings} size="small" sx={{ minWidth: 200 }}>
          <FormLabel id="max-concurrent-runs-label" sx={{ mb: 0.75 }}>
            {settingsUi.maxConcurrentRuns}
          </FormLabel>
          <Select
            labelId="max-concurrent-runs-label"
            value={maxConcurrentRuns}
            onChange={(event) => {
              const nextValue = Number(event.target.value)
              if (Number.isInteger(nextValue)) {
                onUpdateAppSettings({ maxConcurrentRuns: nextValue })
              }
            }}
            sx={{ maxWidth: 220 }}
          >
            {(MAX_CONCURRENT_RUNS_PRESETS.includes(
              maxConcurrentRuns as (typeof MAX_CONCURRENT_RUNS_PRESETS)[number]
            )
              ? MAX_CONCURRENT_RUNS_PRESETS
              : [...MAX_CONCURRENT_RUNS_PRESETS, maxConcurrentRuns].sort((a, b) => a - b)
            ).map((count) => (
              <MenuItem key={count} value={count}>
                {settingsUi.maxConcurrentRunsOption(count)}
              </MenuItem>
            ))}
          </Select>
          <Typography variant="caption" color="text.secondary" sx={{ mt: 0.75 }}>
            {settingsUi.maxConcurrentRunsHint}
          </Typography>
        </FormControl>
      </Box>

      <Box>
        <FormControlLabel
          disabled={isSavingAppSettings}
          control={
            <Switch
              checked={nextActionSuggestionsEnabled}
              onChange={(event) =>
                onUpdateAppSettings({ nextActionSuggestionsEnabled: event.target.checked })
              }
            />
          }
          label={settingsUi.promptSuggestions}
        />
        <Typography variant="caption" color="text.secondary" component="div" sx={{ ml: 5.25 }}>
          {settingsUi.allowTheAssistantToSuggestANextStep}
        </Typography>
      </Box>

      <Box>
        <FormControlLabel
          disabled={isSavingAppSettings}
          control={
            <Switch
              checked={showCompatibleAgents}
              onChange={(event) =>
                onUpdateAppSettings({ showCompatibleAgents: event.target.checked })
              }
            />
          }
          label={settingsUi.showCompatibleAgents}
        />
        <Typography variant="caption" color="text.secondary" component="div" sx={{ ml: 5.25 }}>
          {settingsUi.showCompatibleAgentsHint}
        </Typography>
      </Box>

      <ExternalSkillsSettingsGroup />

      <AutoCompactionSettingsSection
        active={dialogOpen}
        target={autoCompactionTarget ?? null}
        disabled={autoCompactionDisabled}
        compacting={contextCompacting}
        compactDisabled={compactDisabled}
        onCompact={onCompactContext}
      />

      <AppUpdateSection active={dialogOpen} autoCheckRequestId={updateCheckRequestId} />
    </Stack>
  )
}

type SettingsDialogProps = {
  open: boolean
  onClose: () => void
  providers: ProviderAuthStatus[]
  personaMarkdown: string | null
  onSavePersonaMarkdown: (markdown: string) => Promise<void>
  onPersonaMarkdownChange?: (markdown: string) => void
  onRefresh: () => Promise<void>
  onOpenAddProvider: () => void
  onReloginProvider?: (providerId: string) => void
  onEditCustomProvider?: (config: SavedCustomProviderConfig) => void
  onLogout: (providerId: string) => void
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
  onProjectUpdated: (project: Project) => void
  onProjectsUpdated?: (updated: readonly Project[]) => void
  onPromoteMemory?: (project: Project, prompt: string) => void
  onOpenApprovalSession: (path: string) => void
  onRespondApproval: (
    requestId: string,
    approved: boolean,
    options?: ToolApprovalResponseOptions
  ) => void
  noProjectTaskFolder: string
  allowExternalFileRead: boolean
  preventSleepDuringRuns: boolean
  maxConcurrentRuns?: number
  nextActionSuggestionsEnabled: boolean
  projectMemoryEnabled?: boolean
  defaultProjectMemoryEnabled?: boolean
  showCompatibleAgents?: boolean
  fileOpenConversationLayout: FileOpenConversationLayout
  defaultProjectPermissionMode?: PermissionMode
  globalSecurityPolicy?: GlobalSecurityPolicy
  isSavingAppSettings: boolean
  onUpdateAppSettings: (patch: PhiAppSettingsPatch) => void
  onPickNoProjectTaskFolder: () => void
  autoCompactionTarget?: ManualCompactionTarget | null
  autoCompactionDisabled?: boolean
  contextCompacting?: boolean
  compactDisabled?: boolean
  onCompactContext?: () => void
  updateCheckRequestId?: number
  environmentSnapshot: EnvironmentSnapshot | null
  isLoadingEnvironment: boolean
  isRedetectingEnvironment: boolean
  onRedetectEnvironment: () => Promise<void>
  onSetEnvironmentToolPath: (toolId: EnvironmentToolId, path: string | null) => Promise<void>
  themeMode: ThemeMode
  onSelectThemeMode: (mode: ThemeMode) => void
  themePalette: ThemePaletteId
  onSelectThemePalette: (palette: ThemePaletteId) => void
  backgroundStyle?: WorkspaceBackgroundStyle
  onSelectBackgroundStyle?: (style: WorkspaceBackgroundStyle) => void
  onNotify?: (severity: SnackbarSeverity, message: string) => void
  category: SettingsCategory
  onCategoryChange: (category: SettingsCategory) => void
}

const SettingsDialog = memo(function SettingsDialog({
  open,
  onClose,
  providers,
  personaMarkdown,
  onSavePersonaMarkdown,
  onPersonaMarkdownChange,
  onRefresh,
  onOpenAddProvider,
  onReloginProvider,
  onEditCustomProvider,
  onLogout,
  projects,
  models,
  pendingApproval,
  updatingProjectId,
  onUpdateProjectPermissionMode,
  onUpdateProjectDefaults,
  onProjectUpdated,
  onProjectsUpdated,
  onPromoteMemory,
  onOpenApprovalSession,
  onRespondApproval,
  noProjectTaskFolder,
  allowExternalFileRead,
  preventSleepDuringRuns,
  maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS,
  nextActionSuggestionsEnabled,
  projectMemoryEnabled = true,
  defaultProjectMemoryEnabled = true,
  showCompatibleAgents = false,
  fileOpenConversationLayout,
  defaultProjectPermissionMode,
  globalSecurityPolicy,
  isSavingAppSettings,
  onUpdateAppSettings,
  onPickNoProjectTaskFolder,
  autoCompactionTarget,
  autoCompactionDisabled,
  contextCompacting,
  compactDisabled,
  onCompactContext,
  updateCheckRequestId,
  environmentSnapshot,
  isLoadingEnvironment,
  isRedetectingEnvironment,
  onRedetectEnvironment,
  onSetEnvironmentToolPath,
  themeMode,
  onSelectThemeMode,
  themePalette,
  onSelectThemePalette,
  backgroundStyle = 'sky',
  onSelectBackgroundStyle,
  onNotify,
  category,
  onCategoryChange
}: SettingsDialogProps): React.JSX.Element {
  useUiLanguage()
  const handleOpenProviders = useCallback(() => {
    onCategoryChange('providers')
  }, [onCategoryChange])
  const handleOpenRemoteSettings = useCallback(() => {
    onCategoryChange('remote')
  }, [onCategoryChange])
  const handleSelectLanguage = useCallback(
    (uiLanguage: PhiAppSettingsPatch['uiLanguage']) => {
      onUpdateAppSettings({ uiLanguage })
    },
    [onUpdateAppSettings]
  )
  return (
    <Dialog
      open={open}
      onClose={onClose}
      keepMounted
      maxWidth={false}
      slots={SETTINGS_DIALOG_SLOTS}
      transitionDuration={SETTINGS_TRANSITION_DURATION}
      data-phi-settings-dialog="true"
      slotProps={SETTINGS_DIALOG_SLOT_PROPS}
    >
      <IconButton
        disableRipple
        data-phi-settings-close="true"
        onClick={onClose}
        sx={SETTINGS_CLOSE_BUTTON_SX}
        aria-label={settingsUi.closeSettings}
      >
        <CloseIcon fontSize="small" />
      </IconButton>

      <Box sx={SETTINGS_LAYOUT_SX}>
        <Box data-phi-settings-sidebar="true" sx={SETTINGS_SIDEBAR_SX}>
          <Stack spacing={0.75}>
            {CATEGORIES.map((item, index) => {
              const selected = category === item.id
              return (
                <ListItemButton
                  key={item.id}
                  disableRipple
                  selected={selected}
                  onClick={() => onCategoryChange(item.id)}
                  sx={SETTINGS_NAV_ROW_SX}
                >
                  <CategoryIcon index={index} selected={selected}>
                    {item.icon}
                  </CategoryIcon>
                  <ListItemText primary={item.label} />
                </ListItemButton>
              )
            })}
          </Stack>
        </Box>

        <Box
          data-phi-settings-content="true"
          sx={category === 'remote' ? SETTINGS_CONTENT_REMOTE_SX : SETTINGS_CONTENT_DEFAULT_SX}
        >
          <Box
            key={category}
            sx={
              category === 'remote' ? SETTINGS_PANEL_ANIM_REMOTE_SX : SETTINGS_PANEL_ANIM_DEFAULT_SX
            }
          >
            {category === 'general' && (
              <GeneralSection
                dialogOpen={open}
                noProjectTaskFolder={noProjectTaskFolder}
                allowExternalFileRead={allowExternalFileRead}
                preventSleepDuringRuns={preventSleepDuringRuns}
                maxConcurrentRuns={maxConcurrentRuns}
                nextActionSuggestionsEnabled={nextActionSuggestionsEnabled}
                showCompatibleAgents={showCompatibleAgents}
                fileOpenConversationLayout={fileOpenConversationLayout}
                isSavingAppSettings={isSavingAppSettings}
                onUpdateAppSettings={onUpdateAppSettings}
                onPickNoProjectTaskFolder={onPickNoProjectTaskFolder}
                autoCompactionTarget={autoCompactionTarget}
                autoCompactionDisabled={autoCompactionDisabled}
                contextCompacting={contextCompacting}
                compactDisabled={compactDisabled}
                onCompactContext={onCompactContext}
                updateCheckRequestId={updateCheckRequestId}
              />
            )}
            {category === 'environment' && (
              <EnvironmentSettingsPanel
                snapshot={environmentSnapshot}
                loading={isLoadingEnvironment}
                redetecting={isRedetectingEnvironment}
                onRedetect={onRedetectEnvironment}
                onSavePath={onSetEnvironmentToolPath}
                onOpenRemoteSettings={handleOpenRemoteSettings}
                onNotify={onNotify}
              />
            )}
            {category === 'persona' && (
              <PersonaSettingsPanel
                personaMarkdown={personaMarkdown}
                hasConfiguredProvider={providers.some((provider) => provider.configured)}
                onSavePersonaMarkdown={onSavePersonaMarkdown}
                onPersonaMarkdownChange={onPersonaMarkdownChange}
              />
            )}
            {category === 'providers' && (
              <ProvidersSection
                providers={providers}
                onRefresh={onRefresh}
                onOpenAddProvider={onOpenAddProvider}
                onReloginProvider={onReloginProvider}
                onEditCustomProvider={onEditCustomProvider}
                onLogout={onLogout}
              />
            )}
            {category === 'web-search' && (
              <WebSearchSettingsPanel onOpenProviderSettings={handleOpenProviders} />
            )}
            {category === 'permissions' && (
              <PermissionSettingsSection
                projects={projects}
                models={models}
                pendingApproval={pendingApproval}
                updatingProjectId={updatingProjectId}
                onUpdateProjectPermissionMode={onUpdateProjectPermissionMode}
                onUpdateProjectDefaults={onUpdateProjectDefaults}
                onOpenApprovalSession={onOpenApprovalSession}
                onRespondApproval={onRespondApproval}
                defaultProjectPermissionMode={defaultProjectPermissionMode}
                globalSecurityPolicy={globalSecurityPolicy}
                isSavingAppSettings={isSavingAppSettings}
                onUpdateAppSettings={onUpdateAppSettings}
              />
            )}
            {category === 'memory' && (
              <MemorySettingsPanel
                projects={projects}
                projectMemoryEnabled={projectMemoryEnabled}
                defaultProjectMemoryEnabled={defaultProjectMemoryEnabled}
                isSavingAppSettings={isSavingAppSettings}
                onUpdateAppSettings={onUpdateAppSettings}
                onProjectUpdated={onProjectUpdated}
                onProjectsUpdated={onProjectsUpdated}
                onPromoteMemory={onPromoteMemory}
              />
            )}
            {category === 'remote' && <RemoteHostSettingsSection onNotify={onNotify} />}
            {category === 'appearance' && (
              <AppearanceSettingsSection
                mode={themeMode}
                onSelectMode={onSelectThemeMode}
                palette={themePalette}
                onSelectPalette={onSelectThemePalette}
                backgroundStyle={backgroundStyle}
                onSelectBackgroundStyle={onSelectBackgroundStyle}
                onSelectLanguage={handleSelectLanguage}
                savingLanguage={isSavingAppSettings}
              />
            )}
          </Box>
        </Box>
      </Box>
    </Dialog>
  )
})

export default SettingsDialog
