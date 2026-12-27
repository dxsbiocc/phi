import { memo, useState } from 'react'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  FormControl,
  FormControlLabel,
  FormLabel,
  IconButton,
  Paper,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type {
  HostSharedResourceSnapshot,
  HostStorageProbeResult,
  ManagedResourceHostSummary,
  ResourceSharingMode,
  SharedResourceReadOnlyRootView,
  StorageProbeCandidate
} from '../../../../../shared/sharedReferenceTypes'
import { PhiIcons } from '../../../icons'
import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import { sharedResourcesCopy } from '../lib/sharedResourcesCopy'
import {
  applyProbeCandidateToDraft,
  buildProbeCandidateTags,
  normalizePosixPath,
  normalizeReadOnlyRootInput,
  type HostStoreConfigDraft
} from '../lib/sharedResourcesFormat'

const AddIcon = PhiIcons.action.add
const DeleteIcon = PhiIcons.action.delete
const SearchIcon = PhiIcons.action.search
const SaveIcon = PhiIcons.action.save
const WarningIcon = PhiIcons.state.warning
const MONO_SX = { fontFamily: 'var(--font-mono)', wordBreak: 'break-all' } as const
const MONO_INPUT_SX = { '& input': { fontFamily: 'var(--font-mono)' } } as const

export interface HostStoreConfigSectionProps {
  host: ManagedResourceHostSummary
  snapshot: HostSharedResourceSnapshot | null
  draft: HostStoreConfigDraft
  probeResult: HostStorageProbeResult | null
  probing: boolean
  saving: boolean
  probeError: string | null
  saveError: string | null
  saveNotice: string | null
  onClearSaveError?: () => void
  onClearSaveNotice?: () => void
  dirty: boolean
  onDraftChange: (updater: (prev: HostStoreConfigDraft) => HostStoreConfigDraft) => void
  onProbe: () => void | Promise<void>
  onSave: () => void | Promise<void>
}

function ProbeCandidateCard(props: {
  candidate: StorageProbeCandidate
  selected: boolean
  disabled: boolean
  onSelect: () => void
}): React.JSX.Element {
  useUiLanguage()
  const { candidate, selected, disabled, onSelect } = props
  const capacityIssue = candidate.capacityStatus !== 'ok' && candidate.capacityStatus !== 'unknown'
  const showWarning = Boolean(candidate.warning || candidate.volatileRisk || capacityIssue)
  const tags = buildProbeCandidateTags(candidate)
  return (
    <Paper
      variant="outlined"
      sx={(theme) => ({
        p: 1.5,
        borderRadius: 1,
        borderColor: selected
          ? theme.palette.primary.main
          : `var(--phi-workspace-border-color, ${theme.palette.divider})`,
        bgcolor: selected
          ? `color-mix(in srgb, ${theme.palette.primary.main} 7%, transparent)`
          : 'transparent'
      })}
    >
      <Stack spacing={1}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{ alignItems: { sm: 'center' }, justifyContent: 'space-between' }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="body2" sx={{ ...MONO_SX, fontWeight: 600 }}>
              {candidate.path}
            </Typography>
            <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap', mt: 0.5 }}>
              {tags.map((tag) => (
                <Chip
                  key={tag.label}
                  size="small"
                  color={tag.color}
                  variant={tag.outlined ? 'outlined' : 'filled'}
                  label={tag.label}
                />
              ))}
            </Stack>
          </Box>
          <Button
            size="small"
            variant={selected ? 'contained' : 'outlined'}
            disabled={disabled || !candidate.writable}
            onClick={onSelect}
            sx={{ flexShrink: 0, alignSelf: { xs: 'flex-start', sm: 'center' } }}
          >
            {selected
              ? sharedResourcesCopy.probeCandidateSelected
              : sharedResourcesCopy.probeCandidateUse}
          </Button>
        </Stack>
        {showWarning ? (
          <Alert
            severity="warning"
            variant="outlined"
            icon={<WarningIcon fontSize="small" />}
            sx={{ py: 0.25 }}
          >
            {candidate.warning ?? sharedResourcesCopy.probeCandidateVolatile}
          </Alert>
        ) : null}
      </Stack>
    </Paper>
  )
}

function ProbeResultsPanel(props: {
  probeResult: HostStorageProbeResult
  draft: HostStoreConfigDraft
  disabled: boolean
  onSelectCandidate: (candidate: StorageProbeCandidate) => void
  onAddReadOnlyRoot: (rootPath: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const { probeResult, draft, disabled, onSelectCandidate, onAddReadOnlyRoot } = props
  const selectedWritable = normalizePosixPath(draft.writableRoot)
  const existingReadOnly = new Set(draft.readOnlyRoots.map((entry) => normalizePosixPath(entry)))
  return (
    <Stack spacing={1.5} sx={{ pt: 0.5 }}>
      <Typography variant="subtitle2">{sharedResourcesCopy.probeCandidatesTitle}</Typography>
      {probeResult.candidates.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.probeCandidatesEmpty}
        </Typography>
      ) : (
        <Stack spacing={1}>
          {probeResult.candidates.map((candidate) => (
            <ProbeCandidateCard
              key={`${candidate.source}:${candidate.path}`}
              candidate={candidate}
              selected={selectedWritable === normalizePosixPath(candidate.path)}
              disabled={disabled}
              onSelect={() => onSelectCandidate(candidate)}
            />
          ))}
        </Stack>
      )}
      {probeResult.readOnlyRoots.length > 0 ? (
        <Stack spacing={0.75} sx={{ pt: 0.5 }}>
          <Typography variant="subtitle2">{sharedResourcesCopy.probeReadOnlyTitle}</Typography>
          <Paper variant="outlined" sx={{ px: 1.5, py: 0.75, borderRadius: 1 }}>
            <Stack divider={<Divider flexItem />}>
              {probeResult.readOnlyRoots.map((root) => {
                const added = existingReadOnly.has(normalizePosixPath(root.path))
                return (
                  <Stack
                    key={`${root.source}:${root.path}`}
                    direction="row"
                    spacing={1}
                    sx={{ py: 0.5, alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Stack
                      direction="row"
                      spacing={1}
                      useFlexGap
                      sx={{ minWidth: 0, flexWrap: 'wrap', alignItems: 'center' }}
                    >
                      <Typography variant="body2" sx={MONO_SX}>
                        {root.path}
                      </Typography>
                      <Chip size="small" variant="outlined" label={root.source} />
                    </Stack>
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={disabled || added || !root.readable}
                      onClick={() => onAddReadOnlyRoot(root.path)}
                    >
                      {added
                        ? sharedResourcesCopy.probeReadOnlyAdded
                        : sharedResourcesCopy.probeReadOnlyAdd}
                    </Button>
                  </Stack>
                )
              })}
            </Stack>
          </Paper>
        </Stack>
      ) : null}
    </Stack>
  )
}

function ReadOnlyRootRow(props: {
  root: string
  preview?: SharedResourceReadOnlyRootView
  disabled: boolean
  onRemove: () => void
}): React.JSX.Element {
  useUiLanguage()
  const { root, preview, disabled, onRemove } = props
  const entries = preview?.entries ?? []
  const shown = entries.slice(0, 12)
  const overflow = entries.length - shown.length
  return (
    <Box sx={{ py: 1 }}>
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center', justifyContent: 'space-between' }}
      >
        <Typography variant="body2" sx={MONO_SX}>
          {root}
        </Typography>
        <IconButton
          size="small"
          disabled={disabled}
          aria-label={sharedResourcesCopy.removeReadOnlyRoot(root)}
          onClick={onRemove}
        >
          <DeleteIcon fontSize="small" />
        </IconButton>
      </Stack>
      {entries.length > 0 ? (
        <Stack spacing={0.5} sx={{ mt: 0.75 }}>
          <Typography variant="caption" color="text.secondary">
            {sharedResourcesCopy.readOnlyEntriesPreview(entries.length)}
          </Typography>
          <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {shown.map((entry) => (
              <Chip key={entry} size="small" variant="outlined" label={entry} sx={MONO_SX} />
            ))}
            {overflow > 0 ? (
              <Chip size="small" label={sharedResourcesCopy.readOnlyEntriesOverflow(overflow)} />
            ) : null}
          </Stack>
        </Stack>
      ) : (
        <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5 }}>
          {sharedResourcesCopy.readOnlyEntriesEmpty}
        </Typography>
      )}
    </Box>
  )
}

function ReadOnlyRootInputRow(props: {
  roots: string[]
  disabled: boolean
  onAddRoot: (nextRoots: string[]) => void
}): React.JSX.Element {
  useUiLanguage()
  const [input, setInput] = useState('')
  const [inputError, setInputError] = useState<'not-absolute' | 'duplicate' | null>(null)
  const handleAdd = (): void => {
    const result = normalizeReadOnlyRootInput(input, props.roots)
    if (!result.ok) {
      setInputError(result.reason === 'empty' ? null : result.reason)
      return
    }
    setInput('')
    setInputError(null)
    props.onAddRoot(result.nextRoots)
  }
  const helperText =
    inputError === 'not-absolute'
      ? sharedResourcesCopy.readOnlyRootInvalid
      : inputError === 'duplicate'
        ? sharedResourcesCopy.readOnlyRootDuplicate
        : undefined
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1}
      sx={{ alignItems: { sm: 'flex-start' } }}
    >
      <TextField
        size="small"
        fullWidth
        disabled={props.disabled}
        value={input}
        placeholder={sharedResourcesCopy.readOnlyRootPlaceholder}
        error={inputError !== null}
        helperText={helperText}
        onChange={(event) => {
          setInput(event.target.value)
          if (inputError) setInputError(null)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          handleAdd()
        }}
        sx={MONO_INPUT_SX}
      />
      <Button
        variant="outlined"
        disabled={props.disabled || input.trim().length === 0}
        startIcon={<AddIcon fontSize="small" />}
        onClick={handleAdd}
        sx={{ minHeight: 40, flexShrink: 0 }}
      >
        {sharedResourcesCopy.addReadOnlyRoot}
      </Button>
    </Stack>
  )
}

function ReadOnlyRootsEditor(props: {
  roots: string[]
  previews: SharedResourceReadOnlyRootView[]
  disabled: boolean
  onAddRoot: (nextRoots: string[]) => void
  onRemoveRoot: (root: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const previewByRoot = new Map(props.previews.map((view) => [normalizePosixPath(view.root), view]))
  return (
    <Stack spacing={1.25}>
      <Box>
        <Typography variant="subtitle2">{sharedResourcesCopy.readOnlyRootsTitle}</Typography>
        <Typography variant="caption" color="text.secondary">
          {sharedResourcesCopy.readOnlyRootsHint}
        </Typography>
      </Box>
      <ReadOnlyRootInputRow
        roots={props.roots}
        disabled={props.disabled}
        onAddRoot={props.onAddRoot}
      />
      {props.roots.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.readOnlyRootEmpty}
        </Typography>
      ) : (
        <Paper variant="outlined" sx={{ px: 1.5, borderRadius: 1 }}>
          <Stack divider={<Divider flexItem />}>
            {props.roots.map((root) => (
              <ReadOnlyRootRow
                key={root}
                root={root}
                preview={previewByRoot.get(normalizePosixPath(root))}
                disabled={props.disabled}
                onRemove={() => props.onRemoveRoot(root)}
              />
            ))}
          </Stack>
        </Paper>
      )}
    </Stack>
  )
}

function SharingModeSelector(props: {
  value: ResourceSharingMode
  disabled: boolean
  onChange: (mode: ResourceSharingMode) => void
}): React.JSX.Element {
  useUiLanguage()
  const options: Array<{ value: ResourceSharingMode; title: string; hint: string }> = [
    {
      value: 'user',
      title: sharedResourcesCopy.sharingModeUser,
      hint: sharedResourcesCopy.sharingModeUserHint
    },
    {
      value: 'group',
      title: sharedResourcesCopy.sharingModeGroup,
      hint: sharedResourcesCopy.sharingModeGroupHint
    },
    {
      value: 'disabled',
      title: sharedResourcesCopy.sharingModeDisabled,
      hint: sharedResourcesCopy.sharingModeDisabledHint
    }
  ]
  return (
    <FormControl disabled={props.disabled}>
      <FormLabel id="shared-resources-sharing-mode-label">
        {sharedResourcesCopy.sharingModeLabel}
      </FormLabel>
      <RadioGroup
        aria-labelledby="shared-resources-sharing-mode-label"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value as ResourceSharingMode)}
      >
        {options.map((option) => (
          <FormControlLabel
            key={option.value}
            value={option.value}
            control={<Radio size="small" />}
            label={
              <Box sx={{ py: 0.25 }}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {option.title}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {option.hint}
                </Typography>
              </Box>
            }
          />
        ))}
      </RadioGroup>
    </FormControl>
  )
}

function WritableRootSection(props: HostStoreConfigSectionProps): React.JSX.Element {
  useUiLanguage()
  const icon = props.probing ? (
    <CircularProgress size={14} color="inherit" />
  ) : (
    <SearchIcon fontSize="small" />
  )
  return (
    <Stack spacing={1.25}>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={1}
        sx={{ alignItems: { sm: 'flex-start' } }}
      >
        <TextField
          size="small"
          fullWidth
          disabled={props.saving}
          label={sharedResourcesCopy.writableRootLabel}
          placeholder={sharedResourcesCopy.writableRootPlaceholder}
          helperText={sharedResourcesCopy.writableRootHelper}
          value={props.draft.writableRoot}
          onChange={(event) =>
            props.onDraftChange((prev) => ({ ...prev, writableRoot: event.target.value }))
          }
          sx={MONO_INPUT_SX}
        />
        <Button
          variant="outlined"
          disabled={props.probing || props.saving}
          onClick={() => void props.onProbe()}
          startIcon={icon}
          sx={{ minHeight: 40, flexShrink: 0 }}
        >
          {props.probing ? sharedResourcesCopy.probingStorage : sharedResourcesCopy.probeStorage}
        </Button>
      </Stack>
      {props.probeError ? (
        <Alert severity="error" variant="outlined">
          {props.probeError}
        </Alert>
      ) : null}
      {props.probeResult && props.probeResult.hostProfileId === props.host.hostProfileId ? (
        <ProbeResultsPanel
          probeResult={props.probeResult}
          draft={props.draft}
          disabled={props.saving}
          onSelectCandidate={(candidate) =>
            props.onDraftChange((prev) => applyProbeCandidateToDraft(prev, candidate))
          }
          onAddReadOnlyRoot={(rootPath) =>
            props.onDraftChange((prev) => {
              const result = normalizeReadOnlyRootInput(rootPath, prev.readOnlyRoots)
              return result.ok ? { ...prev, readOnlyRoots: result.nextRoots } : prev
            })
          }
        />
      ) : null}
    </Stack>
  )
}

function ConfigSectionHeader(props: { dirty: boolean; confirmedAt?: string }): React.JSX.Element {
  useUiLanguage()
  const confirmed = props.confirmedAt
    ? new Date(props.confirmedAt).toLocaleString(getUiLocale())
    : null
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1}
      sx={{ justifyContent: 'space-between', alignItems: { sm: 'flex-start' } }}
    >
      <Box>
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {sharedResourcesCopy.storageConfigTitle}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.storageConfigSubtitle}
        </Typography>
      </Box>
      <Stack
        direction="row"
        spacing={0.75}
        useFlexGap
        sx={{ alignItems: 'center', flexWrap: 'wrap' }}
      >
        {props.dirty ? (
          <Chip
            size="small"
            color="warning"
            variant="outlined"
            label={sharedResourcesCopy.unsavedChanges}
          />
        ) : null}
        {confirmed ? (
          <Typography variant="caption" color="text.secondary">
            {sharedResourcesCopy.confirmedAtLabel(confirmed)}
          </Typography>
        ) : null}
      </Stack>
    </Stack>
  )
}

export const HostStoreConfigSection = memo(function HostStoreConfigSection(
  props: HostStoreConfigSectionProps
): React.JSX.Element {
  useUiLanguage()
  const { snapshot, draft, saving, saveError, saveNotice } = props
  useAppSnackbarMessage(saveError, 'error', props.onClearSaveError)
  useAppSnackbarMessage(saveNotice, 'success', props.onClearSaveNotice)
  const saveIcon = saving ? (
    <CircularProgress size={14} color="inherit" />
  ) : (
    <SaveIcon fontSize="small" />
  )
  return (
    <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 1.5 }}>
      <Stack spacing={2}>
        <ConfigSectionHeader dirty={props.dirty} confirmedAt={draft.confirmedAt} />
        <SharingModeSelector
          value={draft.sharingMode}
          disabled={saving}
          onChange={(sharingMode) => props.onDraftChange((prev) => ({ ...prev, sharingMode }))}
        />
        {draft.sharingMode !== 'disabled' ? <WritableRootSection {...props} /> : null}
        <Divider />
        <ReadOnlyRootsEditor
          roots={draft.readOnlyRoots}
          previews={snapshot?.readOnlyRoots ?? []}
          disabled={saving}
          onAddRoot={(nextRoots) =>
            props.onDraftChange((prev) => ({ ...prev, readOnlyRoots: nextRoots }))
          }
          onRemoveRoot={(target) =>
            props.onDraftChange((prev) => ({
              ...prev,
              readOnlyRoots: prev.readOnlyRoots.filter((item) => item !== target)
            }))
          }
        />
        <Box>
          <Button
            variant="contained"
            disabled={saving}
            onClick={() => void props.onSave()}
            startIcon={saveIcon}
          >
            {saving ? sharedResourcesCopy.savingConfig : sharedResourcesCopy.saveConfig}
          </Button>
        </Box>
      </Stack>
    </Paper>
  )
})
