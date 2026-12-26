import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  Box,
  IconButton,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Paper,
  Tooltip,
  Typography
} from '@mui/material'
import {
  forwardRef,
  memo,
  useCallback,
  useMemo,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
  type Ref
} from 'react'
import { ResourceIcon } from '../ResourceIcon'
import { PhiIcons } from '../../icons'
import { resourceCatalogCopy, resourceUi } from '../../lib/resourceUi'
import {
  formatInputFileReferences,
  formatPromptAgentReference,
  formatSkillPromptReference,
  formatComposerResourceReference,
  uniqueEnabledInputSkills
} from '../../lib/inputReferences'
import type { PromptAgentSummary, SkillSummary } from '../../types'
import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import { PromptAgentStatus, RemoteAgentTrustControl } from '../../features/agent/AgentTrustPanel'
import {
  COMPOSER_ICON_SIZE,
  compactComposerIconButtonSx,
  composerPopupPaperSx,
  composerPopupRowSx,
  resolveComposerPopupMaxHeight
} from './composerControlStyles'

const AddIcon = PhiIcons.action.add
const InputFileIcon = PhiIcons.tool.read
const ADD_MENU_ROW_SX = composerPopupRowSx({ gap: 0.5, minHeight: 34 })
const EXTRA_RESOURCE_KINDS = ['wrapper', 'mcp', 'plugin'] as const
const INPUT_ADD_GROUP_SX = { '& + &': { mt: 0.625 } } as const
const INPUT_ADD_GROUP_TITLE_SX = {
  color: 'text.secondary',
  display: 'block',
  fontSize: '0.75rem',
  fontWeight: 700,
  letterSpacing: '0.01em',
  lineHeight: 1.35,
  px: 1.25,
  pt: 0.5,
  pb: 0.375
} as const
const INPUT_ADD_GROUP_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
  gap: 0.375,
  px: 0.25,
  pb: 0.25
} as const
const INPUT_ADD_GROUP_LIST_SX = { px: 0.25, pb: 0.25 } as const
const INPUT_ADD_EMPTY_SX = {
  display: 'block',
  px: 1,
  py: 0.5,
  fontSize: '0.78rem'
} as const
const INPUT_ADD_ROW_ICON_SX = { color: 'primary.main', minWidth: 28 } as const
const INPUT_ADD_ROW_TEXT_SLOT_PROPS = {
  primary: { noWrap: true, sx: { fontSize: '0.825rem', fontWeight: 600 } }
} as const
const INPUT_ADD_FILE_ICON_SX = { fontSize: 17 } as const
const INPUT_ADD_AGENT_WRAPPER_SX = { minWidth: 0 } as const
const INPUT_ADD_AGENT_STATUS_SX = { px: 1 } as const
const INPUT_ADD_BUTTON_OPEN_SX = {
  ...compactComposerIconButtonSx,
  color: 'primary.main',
  bgcolor: 'action.hover',
  '&:hover': { bgcolor: 'action.hover' }
} as const
const INPUT_ADD_BUTTON_CLOSED_SX = {
  ...compactComposerIconButtonSx,
  color: 'text.secondary',
  bgcolor: 'transparent',
  '&:hover': { bgcolor: 'action.hover' }
} as const

function assignRef<T>(target: Ref<T> | undefined, value: T | null): void {
  if (!target) return
  if (typeof target === 'function') {
    target(value)
  } else {
    ;(target as MutableRefObject<T | null>).current = value
  }
}

function InputAddGroup({
  title,
  grid = false,
  children
}: {
  title: string
  grid?: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <Box sx={INPUT_ADD_GROUP_SX}>
      <Typography variant="caption" sx={INPUT_ADD_GROUP_TITLE_SX}>
        {title}
      </Typography>
      <Box sx={grid ? INPUT_ADD_GROUP_GRID_SX : INPUT_ADD_GROUP_LIST_SX}>{children}</Box>
    </Box>
  )
}

function InputAddEmptyState({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <Typography variant="caption" color="text.secondary" sx={INPUT_ADD_EMPTY_SX}>
      {children}
    </Typography>
  )
}

const InputAddMenuRow = memo(function InputAddMenuRow({
  icon,
  primary,
  disabled = false,
  selected = false,
  onClick
}: {
  icon: ReactNode
  primary: string
  disabled?: boolean
  selected?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <ListItemButton
      dense
      role="menuitem"
      disabled={disabled}
      selected={selected}
      onClick={onClick}
      sx={ADD_MENU_ROW_SX}
    >
      <ListItemIcon sx={INPUT_ADD_ROW_ICON_SX}>{icon}</ListItemIcon>
      <ListItemText primary={primary} slotProps={INPUT_ADD_ROW_TEXT_SLOT_PROPS} />
    </ListItemButton>
  )
})

export interface InputAddPanelProps {
  panelId: string
  panelRef: Ref<HTMLDivElement>
  maxHeightPx?: number | null
  style?: CSSProperties
  skills: SkillSummary[]
  promptAgents: PromptAgentSummary[]
  resources?: readonly ChatResourceMention[]
  cwd: string
  onPickFiles?: () => Promise<string[]>
  onTriggerFileMention?: () => void
  onInsertReference: (reference: string) => void
  onTrustChanged?: () => Promise<void>
  onClose: () => void
}

export const InputAddPanel = memo(
  forwardRef<HTMLDivElement, InputAddPanelProps>(function InputAddPanel(
    {
      panelId,
      panelRef,
      maxHeightPx,
      style,
      skills,
      promptAgents,
      resources = [],
      cwd,
      onPickFiles,
      onTriggerFileMention,
      onInsertReference,
      onTrustChanged,
      onClose
    },
    forwardedRef
  ): React.JSX.Element {
    useUiLanguage()
    const enabledSkills = useMemo(() => uniqueEnabledInputSkills(skills), [skills])
    const groupedResources = useMemo(() => {
      const byKind: Record<(typeof EXTRA_RESOURCE_KINDS)[number], ChatResourceMention[]> = {
        wrapper: [],
        mcp: [],
        plugin: []
      }
      for (const resource of resources) {
        if (resource.kind === 'wrapper' || resource.kind === 'mcp' || resource.kind === 'plugin') {
          byKind[resource.kind].push(resource)
        }
      }
      return byKind
    }, [resources])
    const setMergedRef = useCallback(
      (node: HTMLDivElement | null): void => {
        assignRef(panelRef, node)
        assignRef(forwardedRef, node)
      },
      [forwardedRef, panelRef]
    )
    const insertReference = useCallback(
      (reference: string): void => {
        onClose()
        onInsertReference(reference)
      },
      [onClose, onInsertReference]
    )
    const pickFiles = useCallback(async (): Promise<void> => {
      onClose()
      const paths = (await onPickFiles?.()) ?? []
      const reference = formatInputFileReferences(paths, cwd)
      if (reference) {
        onInsertReference(reference)
      }
    }, [cwd, onClose, onInsertReference, onPickFiles])

    const paperSx = useMemo(
      () =>
        composerPopupPaperSx({
          width: '100%',
          mb: 1,
          maxHeight: resolveComposerPopupMaxHeight(maxHeightPx),
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          p: 0.75
        }),
      [maxHeightPx]
    )

    return (
      <Paper
        ref={setMergedRef}
        id={panelId}
        variant="outlined"
        role="menu"
        aria-label={chatCopy.addContext}
        style={style}
        sx={paperSx}
      >
        <InputAddGroup title={chatCopy.add}>
          <InputAddMenuRow
            icon={<InputFileIcon sx={INPUT_ADD_FILE_ICON_SX} />}
            primary={chatCopy.filesAndFolders}
            disabled={!onPickFiles && !onTriggerFileMention}
            onClick={() => {
              if (onPickFiles) {
                void pickFiles()
                return
              }
              onClose()
              onTriggerFileMention?.()
            }}
          />
        </InputAddGroup>

        <InputAddGroup title={chatCopy.agent} grid={promptAgents.length > 0}>
          {promptAgents.length > 0 ? (
            promptAgents.map((agent) => (
              <Box key={agent.id} sx={INPUT_ADD_AGENT_WRAPPER_SX}>
                <InputAddMenuRow
                  icon={<ResourceIcon icon={agent.icon} kind="agent" size={20} fallbackSize={16} />}
                  primary={agent.name}
                  disabled={agent.available === false}
                  onClick={() => insertReference(formatPromptAgentReference(agent))}
                />
                <Box sx={INPUT_ADD_AGENT_STATUS_SX}>
                  <PromptAgentStatus agent={agent} />
                </Box>
                <RemoteAgentTrustControl
                  agent={agent}
                  cwd={cwd}
                  onChanged={async () => {
                    await onTrustChanged?.()
                    onClose()
                  }}
                />
              </Box>
            ))
          ) : (
            <InputAddEmptyState>{chatCopy.noAgentsAvailableToSelect}</InputAddEmptyState>
          )}
        </InputAddGroup>

        <InputAddGroup title={resourceUi.skills} grid={enabledSkills.length > 0}>
          {enabledSkills.length > 0 ? (
            enabledSkills.map((skill) => (
              <InputAddMenuRow
                key={skill.id}
                icon={<ResourceIcon icon={skill.icon} kind="skill" size={20} fallbackSize={16} />}
                primary={skill.name}
                onClick={() => insertReference(formatSkillPromptReference(skill))}
              />
            ))
          ) : (
            <InputAddEmptyState>{resourceCatalogCopy.noSkillReferences}</InputAddEmptyState>
          )}
        </InputAddGroup>
        {EXTRA_RESOURCE_KINDS.map((kind) => {
          const candidates = groupedResources[kind]
          if (!candidates.length) return null
          return (
            <InputAddGroup
              key={kind}
              grid
              title={
                {
                  wrapper: resourceUi.wrappers,
                  mcp: resourceUi.connectors,
                  plugin: resourceUi.plugins
                }[kind]
              }
            >
              {candidates.map((resource) => (
                <InputAddMenuRow
                  key={resource.id}
                  icon={
                    <ResourceIcon
                      icon={resource.icon}
                      kind={resource.kind}
                      size={20}
                      fallbackSize={16}
                    />
                  }
                  primary={resource.name}
                  onClick={() => insertReference(formatComposerResourceReference(resource))}
                />
              ))}
            </InputAddGroup>
          )
        })}
      </Paper>
    )
  })
)

export const InputAddControl = memo(function InputAddControl({
  open,
  disabled = false,
  controls,
  buttonRef,
  onToggle
}: {
  open: boolean
  disabled?: boolean
  controls: string
  buttonRef: Ref<HTMLButtonElement>
  onToggle: () => void
}): ReactNode {
  useUiLanguage()
  return (
    <Tooltip title={chatCopy.addFilesAndResourceReferences} enterDelay={400}>
      <span>
        <IconButton
          ref={buttonRef}
          size="small"
          type="button"
          disabled={disabled}
          aria-label={chatCopy.addFilesAndResourceReferences}
          aria-controls={open ? controls : undefined}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={onToggle}
          sx={open ? INPUT_ADD_BUTTON_OPEN_SX : INPUT_ADD_BUTTON_CLOSED_SX}
        >
          <AddIcon size={COMPOSER_ICON_SIZE} />
        </IconButton>
      </span>
    </Tooltip>
  )
})
