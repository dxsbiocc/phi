import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, ListItemButton, ListItemIcon, ListItemText, Paper, Typography } from '@mui/material'
import { useEffect, useRef } from 'react'
import type { ResourceIconRef } from '../../../../shared/resourceIconTypes'
import type { InputInvocationReferenceKind } from '../../lib/inputReferences'
import type { PromptAgentSummary } from '../../types'
import { PromptAgentStatus, RemoteAgentTrustControl } from '../../features/agent/AgentTrustPanel'
import { summarizeAgentDiagnostics } from '../../features/agent/lib/agentDiagnostics'
import { ResourceIcon } from '../ResourceIcon'

export type InputInvocationReferenceCandidate = {
  id?: string
  icon?: ResourceIconRef
  kind: InputInvocationReferenceKind
  name: string
  description: string
  referenceText: string
  agent?: PromptAgentSummary
} & Partial<Pick<PromptAgentSummary, 'scope' | 'trustState' | 'available' | 'diagnostics'>>

export type InputInvocationReferenceMenuState = {
  kind: InputInvocationReferenceKind
  query: string
  operator: string
  candidates: InputInvocationReferenceCandidate[]
}

type InputInvocationReferenceMenuProps = {
  state: InputInvocationReferenceMenuState
  cwd?: string
  highlightedIndex: number
  onHighlight: (index: number) => void
  onSelect: (candidate: InputInvocationReferenceCandidate) => void
  onTrustChanged?: () => Promise<void>
}

function menuTitle(state: InputInvocationReferenceMenuState): string {
  const label = state.kind === 'skill' ? 'Skill' : chatCopy.agent
  return state.query ? `${state.operator}${state.query}` : label
}

function emptyText(kind: InputInvocationReferenceKind): string {
  return kind === 'skill' ? chatCopy.noMatchingSkills : chatCopy.noMatchingAgents
}

function InvocationDiagnosticSummary({
  diagnostics
}: {
  diagnostics?: readonly string[]
}): React.JSX.Element | null {
  const summary = summarizeAgentDiagnostics(diagnostics)
  if (summary.length === 0) return null
  const tooltip = diagnostics?.join('\n')
  return (
    <Box sx={{ pl: '44px', pr: 1.25, pb: 0.5 }}>
      {summary.map((message) => (
        <Typography
          key={message}
          component="span"
          variant="caption"
          color="text.secondary"
          noWrap
          title={tooltip}
          sx={{ display: 'block' }}
        >
          {message}
        </Typography>
      ))}
    </Box>
  )
}

function InputInvocationReferenceRow({
  candidate,
  cwd,
  highlighted,
  onHighlight,
  onSelect,
  onTrustChanged
}: {
  candidate: InputInvocationReferenceCandidate
  cwd?: string
  highlighted: boolean
  onHighlight: () => void
  onSelect: () => void
  onTrustChanged?: () => Promise<void>
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box>
      <ListItemButton
        dense
        role="option"
        aria-selected={highlighted}
        selected={highlighted}
        disabled={candidate.available === false}
        title={[candidate.description, ...(candidate.diagnostics ?? [])].filter(Boolean).join('\n')}
        onMouseEnter={onHighlight}
        onMouseDown={(event) => event.preventDefault()}
        onClick={candidate.available === false ? undefined : onSelect}
        sx={{
          borderRadius: 1.5,
          minHeight: 42,
          gap: 0.75,
          px: 1,
          py: 0.5,
          '&.Mui-selected': {
            bgcolor: 'action.hover',
            '&:hover': { bgcolor: 'action.selected' }
          }
        }}
      >
        <ListItemIcon sx={{ minWidth: 30, color: 'primary.main' }}>
          <ResourceIcon icon={candidate.icon} kind={candidate.kind} size={24} fallbackSize={18} />
        </ListItemIcon>
        <ListItemText
          primary={candidate.name}
          secondary={candidate.description || undefined}
          sx={{ minWidth: 0 }}
          slotProps={{
            primary: { noWrap: true, sx: { fontSize: '0.9rem', fontWeight: 750 } },
            secondary: { noWrap: true, sx: { fontSize: '0.78rem' } }
          }}
        />
        {candidate.kind === 'agent' && (
          <PromptAgentStatus agent={candidate} compact hideDiagnostics />
        )}
      </ListItemButton>
      {candidate.kind === 'agent' && (
        <InvocationDiagnosticSummary diagnostics={candidate.diagnostics} />
      )}
      {candidate.agent && cwd && (
        <RemoteAgentTrustControl
          agent={candidate.agent}
          cwd={cwd}
          onChanged={onTrustChanged ?? (() => undefined)}
        />
      )}
    </Box>
  )
}

export function InputInvocationReferenceMenu({
  state,
  cwd,
  highlightedIndex,
  onHighlight,
  onSelect,
  onTrustChanged
}: InputInvocationReferenceMenuProps): React.JSX.Element {
  useUiLanguage()
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    menuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [highlightedIndex, state.candidates])

  return (
    <Paper
      ref={menuRef}
      variant="outlined"
      role="listbox"
      aria-label={chatCopy.referenceASkillOrAgent}
      sx={{
        width: '100%',
        mb: 1,
        borderRadius: 2,
        bgcolor: 'background.paper',
        maxHeight: 'min(300px, calc(100vh - 260px))',
        overflowY: 'auto',
        p: 0.75
      }}
    >
      <Box sx={{ px: 1, pt: 0.5, pb: 0.75 }}>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ fontSize: '0.8rem', fontWeight: 800, letterSpacing: 0 }}
        >
          {menuTitle(state)}
        </Typography>
      </Box>
      {state.candidates.length === 0 ? (
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{
            px: 1.25,
            py: 1,
            minHeight: 38,
            display: 'flex',
            alignItems: 'center'
          }}
        >
          {emptyText(state.kind)}
        </Typography>
      ) : (
        state.candidates.map((candidate, index) => (
          <InputInvocationReferenceRow
            key={candidate.id ?? `${candidate.kind}-${candidate.name}`}
            candidate={candidate}
            cwd={cwd}
            highlighted={index === highlightedIndex}
            onHighlight={() => onHighlight(index)}
            onSelect={() => onSelect(candidate)}
            onTrustChanged={onTrustChanged}
          />
        ))
      )}
    </Paper>
  )
}
