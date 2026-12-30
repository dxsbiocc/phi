import {
  Alert,
  Box,
  Button,
  FormControlLabel,
  Paper,
  Radio,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { useState } from 'react'

import type { AgentUserInteractionResponse } from '../../../types'
import { useUiLanguage } from '../../../lib/i18n'
import { PhiIcons } from '../../../icons'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { composerPopupGlassStyles } from '../../../components/chat/composerControlStyles'
import { chatCopy } from '../lib/chatCopy'
import {
  isValidInstallLocation,
  missingToolPromptDraftForRequest,
  missingToolPromptResponse,
  reduceMissingToolPromptDraft,
  resolveMissingToolStepSelection,
  type MissingToolId,
  type MissingToolPromptChoice,
  type MissingToolPromptDraft,
  type MissingToolPromptDraftAction,
  type MissingToolPromptRequest
} from '../lib/missingToolPrompt'
import { missingToolPromptCopy } from '../lib/missingToolPromptCopy'

type MissingToolPromptCardProps = {
  request: MissingToolPromptRequest
  onRespond: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => void
  initialDraft?: MissingToolPromptDraft | null
}

const INSTALLABLE_TOOLS = new Set<MissingToolId>(['nextflow', 'java', 'jupyter', 'micromamba'])

function SummaryRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(96px, auto) minmax(0, 1fr)', gap: 1 }}>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
        {label}
      </Typography>
      <Typography
        variant="caption"
        sx={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}
      >
        {value}
      </Typography>
    </Box>
  )
}

function OptionRow({
  name,
  selected,
  ariaLabel,
  primary,
  secondary,
  monospace = false,
  onSelect
}: {
  name: string
  selected: boolean
  ariaLabel: string
  primary: string
  secondary: string
  monospace?: boolean
  onSelect: () => void
}): React.JSX.Element {
  return (
    <Box
      sx={{
        border: '1px solid',
        borderColor: selected ? 'primary.main' : 'divider',
        borderRadius: 1.25,
        bgcolor: selected ? 'action.selected' : 'transparent',
        px: 0.75,
        py: 0.25
      }}
    >
      <FormControlLabel
        control={
          <Radio
            name={name}
            size="small"
            checked={selected}
            onChange={onSelect}
            slotProps={{ input: { 'aria-label': ariaLabel } }}
          />
        }
        label={
          <Box sx={{ minWidth: 0, py: 0.35 }}>
            <Typography
              variant="body2"
              sx={{
                fontWeight: monospace ? 500 : 700,
                lineHeight: 1.35,
                ...(monospace ? { fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' } : {})
              }}
            >
              {primary}
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', lineHeight: 1.35, mt: 0.15 }}
            >
              {secondary}
            </Typography>
          </Box>
        }
        sx={{ alignItems: 'flex-start', m: 0, width: '100%' }}
      />
    </Box>
  )
}

/**
 * Two-step missing-tool prompt sharing UserInteractionPanel's compact card chrome:
 * Step 1: pick a detected candidate, choose "Install a new environment", or enter a custom path.
 * Step 2 (only when "Install a new environment" is chosen): review install summary & optional location.
 */
// eslint-disable-next-line max-lines-per-function
export function MissingToolPromptCard({
  request,
  onRespond,
  initialDraft = null
}: MissingToolPromptCardProps): React.JSX.Element {
  useUiLanguage()
  const [savedDraft, setSavedDraft] = useState<MissingToolPromptDraft | null>(initialDraft)
  const draft = missingToolPromptDraftForRequest(request.requestId, savedDraft)
  const install = INSTALLABLE_TOOLS.has(request.tool.id) ? request.install : undefined
  const selection = resolveMissingToolStepSelection(draft, request.candidates, Boolean(install))
  const trimmedInstallLocation = draft.installLocation.trim()
  const invalidInstallLocation = !isValidInstallLocation(draft.installLocation)

  const updateDraft = (action: MissingToolPromptDraftAction): void => {
    setSavedDraft((current) =>
      reduceMissingToolPromptDraft(
        missingToolPromptDraftForRequest(request.requestId, current),
        action
      )
    )
  }
  const respond = (choice: MissingToolPromptChoice): void => {
    const response = missingToolPromptResponse(request.requestId, request.tool.id, choice)
    onRespond(request.requestId, response, choice.kind === 'cancel')
  }

  const submitStepOne = (): void => {
    if (!selection) return
    if (selection.kind === 'install') {
      updateDraft({ type: 'review-install' })
      return
    }
    respond(selection)
  }

  return (
    <Paper
      variant="outlined"
      role="alert"
      aria-label={missingToolPromptCopy.requiredToolNotFoundValue(request.tool.label)}
      data-phi-missing-tool-prompt={request.tool.id}
      sx={(theme) => ({
        ...composerPopupGlassStyles(theme),
        width: '100%',
        mb: 1,
        borderRadius: 2,
        p: 1.25,
        maxHeight: 'min(52vh, 460px)',
        overflowY: 'auto'
      })}
    >
      <Stack spacing={1.25}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {draft.reviewingInstall && install
                ? `${missingToolPromptCopy.installANewEnvironment} · ${request.tool.label}`
                : missingToolPromptCopy.requiredToolNotFoundValue(request.tool.label)}
            </Typography>
          </Box>
          <LabeledIconButton
            label={missingToolPromptCopy.cancel}
            size="small"
            onClick={() => respond({ kind: 'cancel' })}
          >
            <PhiIcons.action.close size={16} aria-hidden />
          </LabeledIconButton>
        </Box>

        {!draft.reviewingInstall || !install ? (
          <Stack spacing={0.75}>
            <Typography variant="body2" color="text.secondary">
              {missingToolPromptCopy.phiNeedsThisToolBeforeThePausedActionCanContinue}
            </Typography>
            {request.rejectedPath ? (
              <Alert severity="warning" variant="outlined" sx={{ py: 0 }}>
                {missingToolPromptCopy.pathNotAccepted(request.rejectedPath.path)}{' '}
                {missingToolPromptCopy.rejectReason[request.rejectedPath.reason]}
              </Alert>
            ) : null}

            {request.candidates.length > 0 || install ? (
              <Stack spacing={0.5} role="radiogroup">
                {request.candidates.map((candidate) => (
                  <OptionRow
                    key={`${candidate.source}:${candidate.path}`}
                    name={`missing-tool-choice-${request.requestId}`}
                    selected={selection?.kind === 'candidate' && selection.path === candidate.path}
                    ariaLabel={`${missingToolPromptCopy.chooseCandidate}: ${candidate.path}`}
                    primary={candidate.path}
                    secondary={`${missingToolPromptCopy.source[candidate.source]}${candidate.version ? ` · ${candidate.version}` : ''}`}
                    monospace
                    onSelect={() => updateDraft({ type: 'select-candidate', path: candidate.path })}
                  />
                ))}
                {install ? (
                  <OptionRow
                    name={`missing-tool-choice-${request.requestId}`}
                    selected={selection?.kind === 'install'}
                    ariaLabel={missingToolPromptCopy.installANewEnvironment}
                    primary={missingToolPromptCopy.installANewEnvironment}
                    secondary={`${install.environment} · ${install.approximateSize}`}
                    onSelect={() => updateDraft({ type: 'select-install' })}
                  />
                ) : null}
              </Stack>
            ) : (
              <Typography variant="caption" color="text.secondary">
                {missingToolPromptCopy.noCandidatesFound}
              </Typography>
            )}

            <TextField
              fullWidth
              size="small"
              label={missingToolPromptCopy.enterAPath}
              placeholder={missingToolPromptCopy.environmentFolderOrAbsoluteExecutablePath}
              value={draft.path}
              onChange={(event) => updateDraft({ type: 'enter-path', path: event.target.value })}
            />

            <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, pt: 0.25 }}>
              <Button color="inherit" size="small" onClick={() => respond({ kind: 'cancel' })}>
                {missingToolPromptCopy.cancel}
              </Button>
              <Button
                size="small"
                variant="contained"
                disabled={!selection}
                onClick={submitStepOne}
              >
                {selection?.kind === 'install' ? chatCopy.next : chatCopy.submit}
              </Button>
            </Box>
          </Stack>
        ) : (
          <Stack spacing={1}>
            <Typography variant="caption" color="text.secondary">
              {missingToolPromptCopy.installIsNeverAutomatic}
            </Typography>
            <Box
              sx={{
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: 1.25,
                p: 1
              }}
            >
              <Stack spacing={0.5}>
                <SummaryRow label={missingToolPromptCopy.environment} value={install.environment} />
                <SummaryRow
                  label={missingToolPromptCopy.what}
                  value={install.packages.join(', ')}
                />
                <SummaryRow label={missingToolPromptCopy.where} value={install.location} />
                <SummaryRow
                  label={missingToolPromptCopy.approximateSize}
                  value={install.approximateSize}
                />
              </Stack>
            </Box>
            <TextField
              size="small"
              fullWidth
              label={missingToolPromptCopy.customInstallLocationLabel}
              placeholder={install.location}
              value={draft.installLocation}
              error={invalidInstallLocation}
              helperText={
                invalidInstallLocation
                  ? missingToolPromptCopy.customInstallLocationError
                  : undefined
              }
              onChange={(event) =>
                updateDraft({ type: 'enter-install-location', location: event.target.value })
              }
            />
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                pt: 0.25
              }}
            >
              <Button
                size="small"
                color="inherit"
                onClick={() => updateDraft({ type: 'close-install' })}
              >
                {chatCopy.previous}
              </Button>
              <Box sx={{ display: 'flex', gap: 1 }}>
                <Button color="inherit" size="small" onClick={() => respond({ kind: 'cancel' })}>
                  {missingToolPromptCopy.cancel}
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  disabled={invalidInstallLocation}
                  onClick={() =>
                    respond({
                      kind: 'install',
                      ...(trimmedInstallLocation ? { location: trimmedInstallLocation } : {})
                    })
                  }
                >
                  {missingToolPromptCopy.confirmInstallation}
                </Button>
              </Box>
            </Box>
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}
