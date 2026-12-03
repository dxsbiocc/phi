import { Box, Button, Checkbox, Chip, Collapse, TextField, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useState } from 'react'

import type {
  HypothesisOrigin,
  PlanRunTimelineHypothesisSummary,
  PlanRunTimelineSnapshot
} from '../../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../../shared/projectMemoryTypes'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import {
  useHypothesisSteeringState,
  type HypothesisSteeringState,
  type SteeringArchiveState
} from '../hooks/useHypothesisSteeringState'
import { planCopy } from '../lib/planCopy'
import {
  buildNextRoundSteeringChatPrompt,
  canShowHypothesisSteering,
  resolveDraftDisplayOrigin,
  type HypothesisVerdictCount,
  type PlanSteeringHypothesisDraft
} from '../lib/planSteeringPrompt'

export type PlanHypothesisSteeringCardProps = {
  run: PlanRunTimelineSnapshot
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
  /** Defaults to false so completed plan cards stay compact in the transcript. */
  defaultExpanded?: boolean
}

type VerdictChipColor = 'success' | 'error' | 'warning' | 'default'

const CHIP_SX = { height: 20, fontSize: '0.6875rem', '& .MuiChip-label': { px: 0.75 } } as const
const INPUT_SX = { fontSize: '0.78rem', py: 0.35, px: 0.75 } as const
const BUTTON_SX = {
  textTransform: 'none',
  py: 0.25,
  px: 1,
  minHeight: 26,
  fontSize: '0.75rem',
  lineHeight: 1.4,
  whiteSpace: 'nowrap'
} as const

function verdictChipColor(verdict: PlanRunTimelineHypothesisSummary['verdict']): VerdictChipColor {
  if (verdict === 'supported') return 'success'
  if (verdict === 'refuted' || verdict === 'blocked_by_qc') return 'error'
  if (verdict === 'inconclusive') return 'warning'
  return 'default'
}

function SteeringHeader({
  currentRound,
  verdictCounts,
  expanded,
  onToggle
}: {
  currentRound: number
  verdictCounts: readonly HypothesisVerdictCount[]
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  const ToggleIcon = expanded ? PhiIcons.action.collapse : PhiIcons.action.expand
  return (
    <Box
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      data-phi-plan-steering-toggle="true"
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onToggle()
      }}
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1,
        cursor: 'pointer',
        userSelect: 'none'
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}>
        <Chip
          size="small"
          color="primary"
          variant="outlined"
          label={planCopy.roundBadge(currentRound)}
          data-phi-plan-steering-round={currentRound}
          sx={CHIP_SX}
        />
        <Typography variant="caption" sx={{ fontWeight: 650, color: 'text.primary' }}>
          {planCopy.hypothesisSteeringTitle}
        </Typography>
        {verdictCounts.map(({ verdict, count }) => (
          <Chip
            key={verdict}
            size="small"
            variant="outlined"
            color={verdictChipColor(verdict)}
            label={`${count} ${planCopy.hypothesisVerdict(verdict)}`}
            sx={CHIP_SX}
          />
        ))}
      </Box>
      <ToggleIcon size={16} aria-hidden sx={{ color: 'text.secondary', flexShrink: 0 }} />
    </Box>
  )
}

function HypothesisDraftRow({
  draft,
  displayOrigin,
  onToggle,
  onStatementChange
}: {
  draft: PlanSteeringHypothesisDraft
  displayOrigin?: HypothesisOrigin
  onToggle: () => void
  onStatementChange: (value: string) => void
}): React.JSX.Element {
  return (
    <Box
      data-phi-steering-draft={draft.key}
      sx={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 0.5,
        p: 0.75,
        borderRadius: 1,
        bgcolor: 'background.paper',
        border: 1,
        borderColor: 'divider'
      }}
    >
      <Checkbox
        size="small"
        checked={draft.selected}
        onChange={onToggle}
        sx={{ p: 0.25, mt: 0.1 }}
      />
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
          {draft.verdict ? (
            <Chip
              size="small"
              color={verdictChipColor(draft.verdict)}
              variant={draft.verdict === 'blocked_by_qc' ? 'outlined' : 'filled'}
              label={planCopy.hypothesisVerdict(draft.verdict)}
              data-phi-hypothesis-verdict={draft.verdict}
              sx={CHIP_SX}
            />
          ) : null}
          {displayOrigin ? (
            <Chip
              size="small"
              variant="outlined"
              label={planCopy.hypothesisOrigin(displayOrigin)}
              data-phi-hypothesis-origin={displayOrigin}
              sx={CHIP_SX}
            />
          ) : null}
        </Box>
        {draft.selected ? (
          <TextField
            size="small"
            fullWidth
            multiline
            maxRows={3}
            value={draft.statement}
            onChange={(event) => onStatementChange(event.target.value)}
            slotProps={{ input: { sx: INPUT_SX } }}
          />
        ) : (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{
              lineHeight: 1.4,
              wordBreak: 'break-word',
              textDecoration: draft.verdict === 'refuted' ? 'line-through' : 'none'
            }}
          >
            {draft.statement}
          </Typography>
        )}
      </Box>
    </Box>
  )
}

function AddCustomHypothesisRow({
  statement,
  falsification,
  onStatementChange,
  onFalsificationChange,
  onAdd
}: {
  statement: string
  falsification: string
  onStatementChange: (value: string) => void
  onFalsificationChange: (value: string) => void
  onAdd: () => void
}): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
        {planCopy.addCustomHypothesis}
      </Typography>
      <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
        <TextField
          size="small"
          placeholder={planCopy.customHypothesisPlaceholder}
          value={statement}
          onChange={(event) => onStatementChange(event.target.value)}
          sx={{ flex: '2 1 200px' }}
          slotProps={{ input: { sx: INPUT_SX } }}
        />
        <TextField
          size="small"
          placeholder={planCopy.falsificationPlaceholder}
          value={falsification}
          onChange={(event) => onFalsificationChange(event.target.value)}
          sx={{ flex: '1 1 160px' }}
          slotProps={{ input: { sx: INPUT_SX } }}
        />
        <Button
          size="small"
          variant="outlined"
          disabled={statement.trim().length === 0}
          onClick={onAdd}
          sx={BUTTON_SX}
        >
          {planCopy.addHypothesisAction}
        </Button>
      </Box>
    </Box>
  )
}

function SteeringActionBar({
  nextRound,
  steerActionsDisabled,
  launchDisabled,
  showArchive,
  archiveState,
  onPropose,
  onLaunch,
  onArchive
}: {
  nextRound: number
  steerActionsDisabled: boolean
  launchDisabled: boolean
  showArchive: boolean
  archiveState: SteeringArchiveState
  onPropose: () => void
  onLaunch: () => void
  onArchive: () => void
}): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
        <Button
          size="small"
          variant="outlined"
          disabled={steerActionsDisabled}
          data-phi-steering-propose="true"
          onClick={onPropose}
          sx={BUTTON_SX}
        >
          {planCopy.proposeNextRoundBranches}
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={launchDisabled}
          data-phi-steering-launch="true"
          onClick={onLaunch}
          sx={BUTTON_SX}
        >
          {planCopy.startNextRound(nextRound)}
        </Button>
        {showArchive ? (
          <Button
            size="small"
            variant="outlined"
            color="success"
            disabled={archiveState.status === 'saving'}
            data-phi-steering-archive="true"
            onClick={onArchive}
            sx={BUTTON_SX}
          >
            {planCopy.archiveToEmpiricalMemory}
          </Button>
        ) : null}
      </Box>
      {archiveState.status === 'saved' ? (
        <Typography variant="caption" color="success.main" data-phi-steering-archive-status="saved">
          {planCopy.archivedToEmpiricalMemory(archiveState.count)}
        </Typography>
      ) : null}
      {archiveState.status === 'error' ? (
        <Typography variant="caption" color="error.main" data-phi-steering-archive-status="error">
          {planCopy.archiveMemoryFailed}
        </Typography>
      ) : null}
    </Box>
  )
}

function SteeringBody({
  run,
  state,
  language,
  nextRound,
  onSteerNextRound,
  steerDisabled,
  hasArchiveHandler
}: {
  run: PlanRunTimelineSnapshot
  state: HypothesisSteeringState
  language: 'en' | 'zh-CN'
  nextRound: number
  onSteerNextRound?: (prompt: string) => void
  steerDisabled: boolean
  hasArchiveHandler: boolean
}): React.JSX.Element {
  const hasSelectedDraft = state.drafts.some((d) => d.selected && d.statement.trim().length > 0)
  const steerActionsDisabled = steerDisabled || !onSteerNextRound
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, pt: 0.5 }}>
      <Typography variant="caption" color="text.secondary">
        {planCopy.hypothesisSteeringSubtitle}
      </Typography>
      {state.drafts.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.6 }}>
          {state.drafts.map((draft) => (
            <HypothesisDraftRow
              key={draft.key}
              draft={draft}
              displayOrigin={resolveDraftDisplayOrigin(draft, run.hypotheses)}
              onToggle={() => state.toggleDraft(draft.key)}
              onStatementChange={(statement) => state.editDraftStatement(draft.key, statement)}
            />
          ))}
        </Box>
      ) : null}
      <AddCustomHypothesisRow
        statement={state.customStatement}
        falsification={state.customFalsification}
        onStatementChange={state.setCustomStatement}
        onFalsificationChange={state.setCustomFalsification}
        onAdd={state.addCustomDraft}
      />
      <SteeringActionBar
        nextRound={nextRound}
        steerActionsDisabled={steerActionsDisabled}
        launchDisabled={steerActionsDisabled || !hasSelectedDraft}
        showArchive={hasArchiveHandler && state.archiveInputs.length > 0}
        archiveState={state.archiveState}
        onPropose={() =>
          onSteerNextRound?.(
            buildNextRoundSteeringChatPrompt({ run, mode: 'propose_branches', language })
          )
        }
        onLaunch={() =>
          onSteerNextRound?.(
            buildNextRoundSteeringChatPrompt({
              run,
              mode: 'launch_steered',
              drafts: state.drafts,
              language
            })
          )
        }
        onArchive={state.archiveFindings}
      />
    </Box>
  )
}

/** Collapsible hypothesis steering and empirical memory archiving card for completed research plans. */
export function PlanHypothesisSteeringCard({
  run,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  defaultExpanded = false
}: PlanHypothesisSteeringCardProps): React.JSX.Element | null {
  const language = useUiLanguage()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const state = useHypothesisSteeringState(run, onArchiveFindings)
  if (!canShowHypothesisSteering(run)) return null
  const currentRound = run.roundIndex ?? 1
  return (
    <Box
      data-phi-plan-steering-card="true"
      sx={(theme) => ({
        mx: 1.75,
        my: 1,
        px: 1.25,
        py: 0.85,
        borderRadius: 1.5,
        border: 1,
        borderColor: theme.palette.divider,
        bgcolor: alpha(theme.palette.primary.main, 0.03),
        display: 'flex',
        flexDirection: 'column',
        gap: expanded ? 1 : 0
      })}
    >
      <SteeringHeader
        currentRound={currentRound}
        verdictCounts={state.verdictCounts}
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      />
      <Collapse in={expanded} unmountOnExit>
        <SteeringBody
          run={run}
          state={state}
          language={language}
          nextRound={currentRound + 1}
          onSteerNextRound={onSteerNextRound}
          steerDisabled={steerDisabled}
          hasArchiveHandler={Boolean(onArchiveFindings)}
        />
      </Collapse>
    </Box>
  )
}
