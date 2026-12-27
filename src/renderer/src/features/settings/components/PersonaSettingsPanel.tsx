import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  alpha,
  Box,
  Button,
  Chip,
  CircularProgress,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { PersonaPresetItem, PersonaPresetsState } from '../../../../../shared/personaTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { getRendererApi } from '../../../lib/rendererApi'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  estimatePersonaTokens,
  getPersonaPresets,
  MAX_PERSONA_BYTES,
  RECOMMENDED_PERSONA_CHARS,
  utf8ByteLength,
  type PersonaPreset
} from '../lib/personaPresets'
import { settingsUi } from '../lib/settingsUi'

export interface PersonaSettingsPanelProps {
  personaMarkdown: string | null
  hasConfiguredProvider: boolean
  onSavePersonaMarkdown: (markdown: string) => Promise<void>
  onPersonaMarkdownChange?: (markdown: string) => void
}

const SavedPersonaPresetsSection = memo(function SavedPersonaPresetsSection({
  presets,
  activePresetId,
  disabled,
  onActivate,
  onDelete
}: {
  presets: readonly PersonaPresetItem[]
  activePresetId: string | null
  disabled: boolean
  onActivate: (preset: PersonaPresetItem) => void
  onDelete: (preset: PersonaPresetItem) => void
}): React.JSX.Element | null {
  if (presets.length === 0) return null
  return (
    <Stack spacing={0.75}>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
        {settingsUi.personaMyPresetsLabel}
      </Typography>
      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
        {presets.map((preset) => {
          const isActive = activePresetId === preset.id
          return (
            <Chip
              key={preset.id}
              size="small"
              label={preset.name}
              variant="outlined"
              disabled={disabled}
              onClick={() => onActivate(preset)}
              onDelete={disabled ? undefined : () => onDelete(preset)}
              sx={(theme) => ({
                height: 26,
                fontSize: '0.78rem',
                ...(isActive
                  ? {
                      bgcolor: alpha(theme.palette.primary.main, 0.14),
                      borderColor: theme.palette.primary.main,
                      color: theme.palette.primary.dark,
                      fontWeight: 600,
                      '& .MuiChip-deleteIcon': {
                        color: alpha(theme.palette.primary.dark, 0.7),
                        '&:hover': { color: theme.palette.primary.dark }
                      }
                    }
                  : {})
              })}
            />
          )
        })}
      </Stack>
    </Stack>
  )
})

const BuiltInPersonaPresetsSection = memo(function BuiltInPersonaPresetsSection({
  presets,
  matchedPresetId,
  disabled,
  onSelect
}: {
  presets: readonly PersonaPreset[]
  matchedPresetId: string | null
  disabled: boolean
  onSelect: (markdown: string) => void
}): React.JSX.Element {
  return (
    <Stack spacing={0.75}>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
        {settingsUi.personaPresetsLabel}
      </Typography>
      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
        {presets.map((preset) => {
          const isMatched = matchedPresetId === preset.id
          return (
            <Chip
              key={preset.id}
              size="small"
              variant="outlined"
              label={preset.label}
              disabled={disabled}
              onClick={() => onSelect(preset.markdown)}
              sx={(theme) => ({
                height: 26,
                fontSize: '0.78rem',
                ...(isMatched
                  ? {
                      bgcolor: alpha(theme.palette.primary.main, 0.14),
                      borderColor: theme.palette.primary.main,
                      color: theme.palette.primary.dark,
                      fontWeight: 600
                    }
                  : {})
              })}
            />
          )
        })}
      </Stack>
    </Stack>
  )
})

const PersonaAiDraftBar = memo(function PersonaAiDraftBar({
  hasGenerateApi,
  hasConfiguredProvider,
  hasExistingDraft,
  isGenerating,
  isSaving,
  onGenerate
}: {
  hasGenerateApi: boolean
  hasConfiguredProvider: boolean
  hasExistingDraft: boolean
  isGenerating: boolean
  isSaving: boolean
  onGenerate: (description: string) => Promise<boolean>
}): React.JSX.Element {
  useUiLanguage()
  const [aiPrompt, setAiPrompt] = useState('')
  const trimmedPrompt = aiPrompt.trim()
  const canGenerateDraft =
    hasGenerateApi &&
    hasConfiguredProvider &&
    trimmedPrompt.length > 0 &&
    !isGenerating &&
    !isSaving

  const submit = async (): Promise<void> => {
    if (!canGenerateDraft) return
    const ok = await onGenerate(trimmedPrompt)
    if (ok) setAiPrompt('')
  }

  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: 'stretch' }}>
      <TextField
        size="small"
        fullWidth
        value={aiPrompt}
        disabled={isGenerating || isSaving || !hasConfiguredProvider}
        onChange={(event) => setAiPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && canGenerateDraft) {
            event.preventDefault()
            void submit()
          }
        }}
        placeholder={
          hasConfiguredProvider
            ? hasExistingDraft
              ? settingsUi.personaAiRefinePlaceholder
              : settingsUi.personaAiCreatePlaceholder
            : settingsUi.personaAiNoProviderPlaceholder
        }
      />
      <Button
        variant="outlined"
        disabled={!canGenerateDraft}
        onClick={() => void submit()}
        sx={{ minWidth: 112, flexShrink: 0, whiteSpace: 'nowrap' }}
        startIcon={isGenerating ? <CircularProgress size={14} /> : undefined}
      >
        {isGenerating
          ? settingsUi.personaAiGenerating
          : hasExistingDraft
            ? settingsUi.personaAiRefineButton
            : settingsUi.personaAiGenerateButton}
      </Button>
    </Stack>
  )
})

export const PersonaSettingsPanel = memo(function PersonaSettingsPanel({
  personaMarkdown,
  hasConfiguredProvider,
  onSavePersonaMarkdown,
  onPersonaMarkdownChange
}: PersonaSettingsPanelProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const rendererApi = getRendererApi()
  const savedNormalized = (personaMarkdown ?? '').trim()

  const [markdown, setMarkdown] = useState(personaMarkdown ?? '')
  const [prevPersonaMarkdown, setPrevPersonaMarkdown] = useState(personaMarkdown)
  const [isSaving, setIsSaving] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)

  const [presetsState, setPresetsState] = useState<PersonaPresetsState>({
    activePresetId: null,
    presets: []
  })
  const [isNamingPreset, setIsNamingPreset] = useState(false)
  const [presetNameDraft, setPresetNameDraft] = useState('')
  const mountedRef = useRef(true)
  const markdownRef = useRef(markdown)
  markdownRef.current = markdown

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  if (personaMarkdown !== prevPersonaMarkdown) {
    setPrevPersonaMarkdown(personaMarkdown)
    setMarkdown(personaMarkdown ?? '')
  }

  useEffect(() => {
    let active = true
    const loadPresets = rendererApi?.getPersonaPresets
    if (!loadPresets) return undefined
    void loadPresets()
      .then((state) => {
        if (active && state) setPresetsState(state)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [rendererApi])

  const builtInPresets = useMemo(() => getPersonaPresets(uiLanguage), [uiLanguage])
  const activeSavedPreset = useMemo(
    () => presetsState.presets.find((item) => item.id === presetsState.activePresetId) ?? null,
    [presetsState]
  )
  const trimmedMarkdown = markdown.trim()
  const matchedBuiltInPresetId = useMemo(
    () => builtInPresets.find((preset) => preset.markdown.trim() === trimmedMarkdown)?.id ?? null,
    [builtInPresets, trimmedMarkdown]
  )
  const isDirty = trimmedMarkdown !== savedNormalized
  const byteCount = useMemo(() => utf8ByteLength(trimmedMarkdown), [trimmedMarkdown])
  const estimatedTokens = useMemo(() => estimatePersonaTokens(trimmedMarkdown), [trimmedMarkdown])
  const isOverHardLimit = byteCount > MAX_PERSONA_BYTES
  const isOverRecommended = trimmedMarkdown.length > RECOMMENDED_PERSONA_CHARS
  const hasExistingDraft = trimmedMarkdown.length > 0
  const hasPresetApi =
    typeof rendererApi?.savePersonaPreset === 'function' &&
    typeof rendererApi?.activatePersonaPreset === 'function'
  const hasGenerateApi = typeof rendererApi?.generatePersonaDraft === 'function'

  const syncPresets = async (): Promise<void> => {
    if (!rendererApi?.getPersonaPresets) return
    try {
      const latest = await rendererApi.getPersonaPresets()
      setPresetsState(latest)
    } catch {
      // Ignore secondary refresh error
    }
  }

  const handleSave = async (): Promise<void> => {
    if (isOverHardLimit) {
      showAppSnackbar(settingsUi.personaTooLargeError, 'error')
      return
    }
    setIsSaving(true)
    try {
      await onSavePersonaMarkdown(markdown)
      if (!mountedRef.current) return
      await syncPresets()
      if (mountedRef.current) showAppSnackbar(settingsUi.saved, 'success')
    } catch (cause) {
      if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
    } finally {
      if (mountedRef.current) setIsSaving(false)
    }
  }

  const handleResetToDefault = async (): Promise<void> => {
    setIsSaving(true)
    try {
      if (rendererApi?.activatePersonaPreset) {
        const result = await rendererApi.activatePersonaPreset(null)
        if (!mountedRef.current) return
        setPresetsState(result.state)
        setMarkdown(result.markdown)
        onPersonaMarkdownChange?.(result.markdown)
      } else {
        await onSavePersonaMarkdown('')
        if (!mountedRef.current) return
        setMarkdown('')
      }
      setIsNamingPreset(false)
      showAppSnackbar(settingsUi.personaResetDone, 'success')
    } catch (cause) {
      if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
    } finally {
      if (mountedRef.current) setIsSaving(false)
    }
  }

  const handleActivateSavedPreset = useCallback(
    (preset: PersonaPresetItem): void => {
      const activate = rendererApi?.activatePersonaPreset
      if (!activate) return
      setIsSaving(true)
      void activate(preset.id)
        .then((result) => {
          if (!mountedRef.current) return
          setPresetsState(result.state)
          setMarkdown(result.markdown)
          onPersonaMarkdownChange?.(result.markdown)
          setIsNamingPreset(false)
          showAppSnackbar(settingsUi.personaPresetActivated(preset.name), 'success')
        })
        .catch((cause) => {
          if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
        })
        .finally(() => {
          if (mountedRef.current) setIsSaving(false)
        })
    },
    [onPersonaMarkdownChange, rendererApi]
  )

  const handleDeleteSavedPreset = useCallback(
    (preset: PersonaPresetItem): void => {
      const remove = rendererApi?.deletePersonaPreset
      if (!remove) return
      setIsSaving(true)
      void remove(preset.id)
        .then((result) => {
          if (!mountedRef.current) return
          setPresetsState(result.state)
          setIsNamingPreset(false)
          showAppSnackbar(settingsUi.personaPresetDeleted(preset.name), 'success')
        })
        .catch((cause) => {
          if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
        })
        .finally(() => {
          if (mountedRef.current) setIsSaving(false)
        })
    },
    [rendererApi]
  )

  const handleConfirmSavePreset = async (existingId?: string): Promise<void> => {
    const savePreset = rendererApi?.savePersonaPreset
    const name = existingId ? (activeSavedPreset?.name ?? '') : presetNameDraft.trim()
    if (!savePreset || !name || !trimmedMarkdown) return
    if (isOverHardLimit) {
      showAppSnackbar(settingsUi.personaTooLargeError, 'error')
      return
    }
    setIsSaving(true)
    try {
      const result = await savePreset({
        id: existingId,
        name,
        markdown: trimmedMarkdown,
        activate: true
      })
      if (!mountedRef.current) return
      setPresetsState(result.state)
      setMarkdown(result.markdown)
      onPersonaMarkdownChange?.(result.markdown)
      setIsNamingPreset(false)
      setPresetNameDraft('')
      showAppSnackbar(settingsUi.personaPresetSaved(name), 'success')
    } catch (cause) {
      if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
    } finally {
      if (mountedRef.current) setIsSaving(false)
    }
  }

  const handleGenerateDraft = useCallback(
    async (description: string): Promise<boolean> => {
      const generate = rendererApi?.generatePersonaDraft
      if (!generate || !description) return false
      const currentRaw = markdownRef.current
      const hasDraft = currentRaw.trim().length > 0
      setIsGenerating(true)
      try {
        const draft = await generate({
          description,
          currentMarkdown: hasDraft ? currentRaw : undefined,
          mode: hasDraft ? 'refine' : 'create',
          language: uiLanguage === 'en' ? 'en' : 'zh-CN'
        })
        if (!mountedRef.current) return false
        setMarkdown(draft)
        showAppSnackbar(settingsUi.personaDraftGenerated, 'success')
        return true
      } catch (cause) {
        if (mountedRef.current) showAppSnackbar(formatUserFacingError(cause), 'error')
        return false
      } finally {
        if (mountedRef.current) setIsGenerating(false)
      }
    },
    [rendererApi, uiLanguage]
  )

  const presetsDisabled = isSaving || isGenerating

  return (
    <Stack spacing={2}>
      <Box>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Typography variant="h5">{settingsUi.assistant}</Typography>
          {isDirty && (
            <Chip
              size="small"
              color="warning"
              variant="outlined"
              label={settingsUi.personaUnsavedChanges}
              sx={{ height: 22, fontSize: '0.72rem' }}
            />
          )}
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {settingsUi.describeYourAssistantSPersonalityToneAndResponse}
        </Typography>
      </Box>

      <SavedPersonaPresetsSection
        presets={presetsState.presets}
        activePresetId={presetsState.activePresetId}
        disabled={presetsDisabled}
        onActivate={handleActivateSavedPreset}
        onDelete={handleDeleteSavedPreset}
      />

      <BuiltInPersonaPresetsSection
        presets={builtInPresets}
        matchedPresetId={matchedBuiltInPresetId}
        disabled={presetsDisabled}
        onSelect={setMarkdown}
      />

      <PersonaAiDraftBar
        hasGenerateApi={hasGenerateApi}
        hasConfiguredProvider={hasConfiguredProvider}
        hasExistingDraft={hasExistingDraft}
        isGenerating={isGenerating}
        isSaving={isSaving}
        onGenerate={handleGenerateDraft}
      />

      {/* Main Markdown editor */}
      <TextField
        value={markdown}
        onChange={(event) => setMarkdown(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
            event.preventDefault()
            if (!isSaving && !isOverHardLimit && isDirty) {
              void handleSave()
            }
          }
        }}
        fullWidth
        multiline
        minRows={11}
        maxRows={18}
        disabled={isGenerating}
        error={isOverHardLimit}
        placeholder={settingsUi.assistantPersonalityToneResponsePreferences}
        sx={{
          '& textarea': { fontFamily: 'var(--font-mono)', fontSize: '0.88rem', lineHeight: 1.55 }
        }}
      />

      {/* Budget + scope hint */}
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={0.5}
        sx={{
          justifyContent: 'space-between',
          alignItems: { xs: 'flex-start', sm: 'center' }
        }}
      >
        <Typography variant="caption" color="text.secondary">
          {settingsUi.personaScopeHint}
        </Typography>
        <Typography
          variant="caption"
          color={
            isOverHardLimit ? 'error.main' : isOverRecommended ? 'warning.main' : 'text.secondary'
          }
          sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}
        >
          {settingsUi.personaLengthStats(trimmedMarkdown.length, estimatedTokens)}
          {isOverHardLimit
            ? ` · ${settingsUi.personaHardLimitBadge}`
            : isOverRecommended
              ? ` · ${settingsUi.personaRecommendedLimitBadge}`
              : ''}
        </Typography>
      </Stack>

      {/* Inline "Save as preset" bar */}
      {isNamingPreset && (
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: 'stretch' }}>
          <TextField
            size="small"
            autoFocus
            fullWidth
            value={presetNameDraft}
            onChange={(event) => setPresetNameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                presetNameDraft.trim()
              ) {
                event.preventDefault()
                void handleConfirmSavePreset()
              } else if (event.key === 'Escape') {
                setIsNamingPreset(false)
              }
            }}
            placeholder={settingsUi.personaPresetNamePlaceholder}
          />
          <Button
            variant="contained"
            size="small"
            disabled={isSaving || !presetNameDraft.trim() || !hasExistingDraft || isOverHardLimit}
            onClick={() => void handleConfirmSavePreset()}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {settingsUi.personaPresetConfirmSave}
          </Button>
          <Button
            variant="text"
            size="small"
            disabled={isSaving}
            onClick={() => {
              setIsNamingPreset(false)
              setPresetNameDraft('')
            }}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {settingsUi.personaPresetCancel}
          </Button>
        </Stack>
      )}

      {/* Actions */}
      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        {hasPresetApi && activeSavedPreset && isDirty && hasExistingDraft ? (
          <Button
            variant="contained"
            disabled={isSaving || isGenerating || isOverHardLimit}
            onClick={() => void handleConfirmSavePreset(activeSavedPreset.id)}
            sx={{ minHeight: 40 }}
          >
            {settingsUi.personaUpdatePreset}
          </Button>
        ) : (
          <Button
            variant="contained"
            disabled={isSaving || isGenerating || isOverHardLimit || !isDirty}
            onClick={() => void handleSave()}
            sx={{ minHeight: 40 }}
          >
            {settingsUi.save}
          </Button>
        )}
        {hasPresetApi && hasExistingDraft && !isNamingPreset && (
          <Button
            variant="outlined"
            disabled={isSaving || isGenerating || isOverHardLimit}
            onClick={() => setIsNamingPreset(true)}
            sx={{ minHeight: 40 }}
          >
            {settingsUi.personaSaveAsPreset}
          </Button>
        )}
        {isDirty && (
          <Button
            variant="text"
            disabled={isSaving || isGenerating}
            onClick={() => setMarkdown(personaMarkdown ?? '')}
            sx={{ minHeight: 40 }}
          >
            {settingsUi.personaDiscardChanges}
          </Button>
        )}
        {(savedNormalized.length > 0 || trimmedMarkdown.length > 0) && (
          <Button
            variant="text"
            color="inherit"
            disabled={isSaving || isGenerating}
            onClick={() => void handleResetToDefault()}
            sx={{ minHeight: 40, ml: 'auto', color: 'text.secondary' }}
          >
            {settingsUi.personaResetDefault}
          </Button>
        )}
      </Stack>
    </Stack>
  )
})
