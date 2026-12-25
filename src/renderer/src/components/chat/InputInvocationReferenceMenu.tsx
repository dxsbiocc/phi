import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, ListItemButton, ListItemIcon, ListItemText, Paper, Typography } from '@mui/material'
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type MutableRefObject,
  type Ref
} from 'react'
import type { ResourceIconRef } from '../../../../shared/resourceIconTypes'
import type { InputInvocationReferenceKind } from '../../lib/inputReferences'
import type { PromptAgentSummary } from '../../types'
import { PromptAgentStatus, RemoteAgentTrustControl } from '../../features/agent/AgentTrustPanel'
import { summarizeAgentDiagnostics } from '../../features/agent/lib/agentDiagnostics'
import { ResourceIcon } from '../ResourceIcon'
import {
  composerPopupPaperSx,
  composerPopupRowSx,
  resolveComposerPopupMaxHeight
} from './composerControlStyles'

const INVOCATION_ROW_SX = composerPopupRowSx({ minHeight: 38, gap: 0.75 })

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
  maxHeightPx?: number | null
  style?: CSSProperties
  highlightedIndex: number
  onHighlight: (index: number) => void
  onSelect: (candidate: InputInvocationReferenceCandidate) => void
  onTrustChanged?: () => Promise<void>
}

function assignRef<T>(target: Ref<T> | undefined, value: T | null): void {
  if (!target) return
  if (typeof target === 'function') {
    target(value)
  } else {
    ;(target as MutableRefObject<T | null>).current = value
  }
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
    <Box sx={{ pl: '40px', pr: 1.25, pb: 0.5 }}>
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

const NOOP_TRUST_CHANGED = (): void => undefined

const InputInvocationReferenceRow = memo(function InputInvocationReferenceRow({
  candidate,
  index,
  cwd,
  highlighted,
  onHighlight,
  onSelect,
  onTrustChanged
}: {
  candidate: InputInvocationReferenceCandidate
  index: number
  cwd?: string
  highlighted: boolean
  onHighlight: (index: number) => void
  onSelect: (candidate: InputInvocationReferenceCandidate) => void
  onTrustChanged?: () => Promise<void>
}): React.JSX.Element {
  return (
    <Box>
      <ListItemButton
        dense
        role="option"
        aria-selected={highlighted}
        selected={highlighted}
        disabled={candidate.available === false}
        title={[candidate.description, ...(candidate.diagnostics ?? [])].filter(Boolean).join('\n')}
        onMouseEnter={() => onHighlight(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={candidate.available === false ? undefined : () => onSelect(candidate)}
        sx={INVOCATION_ROW_SX}
      >
        <ListItemIcon sx={{ minWidth: 28, color: 'primary.main' }}>
          <ResourceIcon icon={candidate.icon} kind={candidate.kind} size={20} fallbackSize={16} />
        </ListItemIcon>
        <ListItemText
          primary={candidate.name}
          secondary={candidate.description || undefined}
          sx={{ minWidth: 0 }}
          slotProps={{
            primary: { noWrap: true, sx: { fontSize: '0.825rem', fontWeight: 650 } },
            secondary: { noWrap: true, sx: { fontSize: '0.74rem' } }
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
          onChanged={onTrustChanged ?? NOOP_TRUST_CHANGED}
        />
      )}
    </Box>
  )
})

export const InputInvocationReferenceMenu = memo(
  forwardRef<HTMLDivElement, InputInvocationReferenceMenuProps>(
    function InputInvocationReferenceMenu(
      { state, cwd, maxHeightPx, style, highlightedIndex, onHighlight, onSelect, onTrustChanged },
      forwardedRef
    ): React.JSX.Element {
      useUiLanguage()
      const menuRef = useRef<HTMLDivElement | null>(null)
      const setMergedRef = useCallback(
        (node: HTMLDivElement | null): void => {
          menuRef.current = node
          assignRef(forwardedRef, node)
        },
        [forwardedRef]
      )

      useEffect(() => {
        menuRef.current
          ?.querySelector('[aria-selected="true"]')
          ?.scrollIntoView({ block: 'nearest' })
      }, [highlightedIndex, state.candidates])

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
          variant="outlined"
          role="listbox"
          aria-label={chatCopy.referenceASkillOrAgent}
          style={style}
          sx={paperSx}
        >
          <Box sx={{ px: 1, pt: 0.25, pb: 0.5 }}>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ fontSize: '0.75rem', fontWeight: 700, letterSpacing: '0.01em' }}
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
                py: 0.75,
                minHeight: 34,
                fontSize: '0.82rem',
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
                index={index}
                cwd={cwd}
                highlighted={index === highlightedIndex}
                onHighlight={onHighlight}
                onSelect={onSelect}
                onTrustChanged={onTrustChanged}
              />
            ))
          )}
        </Paper>
      )
    }
  )
)
