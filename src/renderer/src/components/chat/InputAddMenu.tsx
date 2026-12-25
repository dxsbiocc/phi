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
import { memo, useCallback, useMemo, type ReactNode, type Ref } from 'react'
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
import { COMPOSER_ICON_SIZE, compactComposerIconButtonSx } from './composerControlStyles'

const AddIcon = PhiIcons.action.add
const InputFileIcon = PhiIcons.tool.read

function InputAddGroup({
  title,
  children
}: {
  title: string
  children: ReactNode
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      sx={{
        '& + &': { mt: 1.25 }
      }}
    >
      <Typography
        variant="body2"
        sx={{
          color: 'text.secondary',
          display: 'block',
          fontSize: '0.95rem',
          fontWeight: 800,
          letterSpacing: 0,
          lineHeight: 1.35,
          px: 1.75,
          pt: 1,
          pb: 0.5
        }}
      >
        {title}
      </Typography>
      <Box sx={{ px: 0.75, pb: 0.75 }}>{children}</Box>
    </Box>
  )
}

function InputAddEmptyState({ children }: { children: ReactNode }): React.JSX.Element {
  useUiLanguage()
  return (
    <Typography
      variant="body2"
      color="text.secondary"
      sx={{
        px: 1,
        py: 0.75
      }}
    >
      {children}
    </Typography>
  )
}

function InputAddMenuRow({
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
  useUiLanguage()
  return (
    <ListItemButton
      dense
      role="menuitem"
      disabled={disabled}
      selected={selected}
      onClick={onClick}
      sx={{
        borderRadius: 1.5,
        gap: 0.5,
        minHeight: 40,
        px: 1,
        py: 0.5,
        '&.Mui-selected': {
          bgcolor: 'action.hover',
          '&:hover': { bgcolor: 'action.selected' }
        }
      }}
    >
      <ListItemIcon sx={{ color: 'primary.main', minWidth: 32 }}>{icon}</ListItemIcon>
      <ListItemText
        primary={primary}
        slotProps={{
          primary: { noWrap: true, sx: { fontSize: '0.9rem', fontWeight: 700 } }
        }}
      />
    </ListItemButton>
  )
}

export function InputAddPanel({
  panelId,
  panelRef,
  skills,
  promptAgents,
  resources = [],
  cwd,
  onPickFiles,
  onTriggerFileMention,
  onInsertReference,
  onTrustChanged,
  onClose
}: {
  panelId: string
  panelRef: Ref<HTMLDivElement>
  skills: SkillSummary[]
  promptAgents: PromptAgentSummary[]
  resources?: readonly ChatResourceMention[]
  cwd: string
  onPickFiles?: () => Promise<string[]>
  onTriggerFileMention?: () => void
  onInsertReference: (reference: string) => void
  onTrustChanged?: () => Promise<void>
  onClose: () => void
}): ReactNode {
  useUiLanguage()
  const enabledSkills = useMemo(() => uniqueEnabledInputSkills(skills), [skills])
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

  return (
    <Paper
      ref={panelRef}
      id={panelId}
      variant="outlined"
      role="menu"
      aria-label={chatCopy.addContext}
      sx={{
        width: '100%',
        mb: 1,
        borderRadius: 2,
        bgcolor: 'background.paper',
        maxHeight: 'min(420px, calc(100vh - 220px))',
        overflowY: 'auto',
        p: 1
      }}
    >
      <InputAddGroup title={chatCopy.add}>
        <InputAddMenuRow
          icon={<InputFileIcon fontSize="small" />}
          primary={chatCopy.filesAndFolders}
          selected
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

      <InputAddGroup title={chatCopy.agent}>
        {promptAgents.length > 0 ? (
          promptAgents.map((agent) => (
            <Box key={agent.id}>
              <InputAddMenuRow
                icon={<ResourceIcon icon={agent.icon} kind="agent" size={24} fallbackSize={18} />}
                primary={agent.name}
                disabled={agent.available === false}
                onClick={() => insertReference(formatPromptAgentReference(agent))}
              />
              <Box sx={{ px: 1 }}>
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

      <InputAddGroup title={resourceUi.skills}>
        {enabledSkills.length > 0 ? (
          enabledSkills.map((skill) => (
            <InputAddMenuRow
              key={skill.id}
              icon={<ResourceIcon icon={skill.icon} kind="skill" size={24} fallbackSize={18} />}
              primary={skill.name}
              onClick={() => insertReference(formatSkillPromptReference(skill))}
            />
          ))
        ) : (
          <InputAddEmptyState>{resourceCatalogCopy.noSkillReferences}</InputAddEmptyState>
        )}
      </InputAddGroup>
      {(['wrapper', 'mcp', 'plugin'] as const).map((kind) => {
        const candidates = resources.filter((resource) => resource.kind === kind)
        if (!candidates.length) return null
        return (
          <InputAddGroup
            key={kind}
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
                    size={24}
                    fallbackSize={18}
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
}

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
          sx={{
            ...compactComposerIconButtonSx,
            color: open ? 'primary.main' : 'text.secondary',
            bgcolor: open ? 'action.hover' : 'transparent',
            '&:hover': { bgcolor: 'action.hover' }
          }}
        >
          <AddIcon size={COMPOSER_ICON_SIZE} />
        </IconButton>
      </span>
    </Tooltip>
  )
})
