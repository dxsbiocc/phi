import {
  Box,
  Button,
  Chip,
  Divider,
  FormControlLabel,
  IconButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import { memo, useCallback, useMemo, useState } from 'react'
import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_MAX_TOKENS,
  type CustomProviderApi,
  type CustomProviderConfigInput,
  type CustomProviderDiscoveryType,
  type CustomProviderModelInput,
  type SavedCustomProviderConfig
} from '../../../shared/customProviderTypes'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { PhiIcons } from '../icons'
import { useUiLanguage } from '../lib/i18n'
import { CustomProviderSamplingFields } from './CustomProviderSamplingFields'
import {
  createSamplingDraft,
  samplingDraftToParams,
  type SamplingDraft
} from '../lib/customProviderSamplingDraft'

export const CUSTOM_PROVIDER_FORM_ID = 'custom-provider-form'

type CustomProviderPreset = {
  id: string
  label: string
  providerId: string
  baseUrl: string
  api: CustomProviderApi
  discoveryType: CustomProviderDiscoveryType
  seedEmptyModel?: boolean
}

type ModelDraft = SamplingDraft & {
  key: string
  id: string
  name: string
  contextWindow: string
  maxTokens: string
  reasoning: boolean
  supportsImage: boolean
}

function customProviderPresets(): CustomProviderPreset[] {
  return [
    {
      id: 'llama.cpp',
      label: 'llama.cpp',
      providerId: 'llama.cpp',
      baseUrl: 'http://localhost:8080/v1',
      api: 'openai-completions',
      discoveryType: 'llama.cpp'
    },
    {
      id: 'ollama',
      label: 'Ollama',
      providerId: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      api: 'openai-completions',
      discoveryType: 'ollama'
    },
    {
      id: 'lm-studio',
      label: 'LM Studio',
      providerId: 'lm-studio',
      baseUrl: 'http://localhost:1234/v1',
      api: 'openai-completions',
      discoveryType: 'lm-studio'
    },
    {
      id: 'custom-local',
      label: settingsUi.customPresetOpenAiCompatible,
      providerId: 'custom-openai',
      baseUrl: 'http://localhost:8000/v1',
      api: 'openai-completions',
      discoveryType: 'openai-models-list'
    },
    {
      id: 'custom-anthropic',
      label: settingsUi.customPresetAnthropicCompatible,
      providerId: 'custom-anthropic',
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      discoveryType: 'openai-models-list',
      seedEmptyModel: true
    }
  ]
}

let nextDraftKey = 1
function createModelDraft(seed?: Partial<Omit<ModelDraft, 'key'>>): ModelDraft {
  return {
    key: `model-${nextDraftKey++}`,
    id: seed?.id ?? '',
    name: seed?.name ?? '',
    contextWindow: seed?.contextWindow ?? String(DEFAULT_CUSTOM_CONTEXT_WINDOW),
    maxTokens: seed?.maxTokens ?? String(DEFAULT_CUSTOM_MAX_TOKENS),
    reasoning: seed?.reasoning ?? false,
    supportsImage: seed?.supportsImage ?? false,
    temperature: seed?.temperature ?? '',
    topP: seed?.topP ?? '',
    presencePenalty: seed?.presencePenalty ?? '',
    repetitionPenalty: seed?.repetitionPenalty ?? ''
  }
}

function initialModelDrafts(editing: SavedCustomProviderConfig | null): ModelDraft[] {
  if (!editing) return []
  if (editing.models.length > 0) {
    return editing.models.map((model) =>
      createModelDraft({
        id: model.id,
        name: model.name ?? '',
        contextWindow: String(model.contextWindow),
        maxTokens: String(model.maxTokens),
        reasoning: model.reasoning,
        supportsImage: model.supportsImage,
        ...createSamplingDraft(model.sampling)
      })
    )
  }
  if (editing.modelId) {
    return [
      createModelDraft({
        id: editing.modelId,
        name: editing.modelName ?? '',
        contextWindow: String(editing.contextWindow),
        maxTokens: String(editing.maxTokens)
      })
    ]
  }
  return []
}

function parsePositiveInt(raw: string): number | undefined {
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function toModelInputs(drafts: ModelDraft[]): CustomProviderModelInput[] {
  return drafts
    .filter((draft) => draft.id.trim().length > 0)
    .map((draft) => {
      const contextWindow = parsePositiveInt(draft.contextWindow)
      const maxTokens = parsePositiveInt(draft.maxTokens)
      const name = draft.name.trim()
      const sampling = samplingDraftToParams(draft)
      return {
        id: draft.id.trim(),
        ...(name ? { name } : {}),
        reasoning: draft.reasoning,
        supportsImage: draft.supportsImage,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        ...(sampling ? { sampling } : {})
      }
    })
}

const CustomProviderPresetChips = memo(function CustomProviderPresetChips({
  presets,
  providerId,
  api,
  onApplyPreset
}: {
  presets: readonly CustomProviderPreset[]
  providerId: string
  api: CustomProviderApi
  onApplyPreset: (preset: CustomProviderPreset) => void
}): React.JSX.Element {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
        {settingsUi.customPresetLabel}
      </Typography>
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
        {presets.map((preset) => {
          const selected = providerId === preset.providerId && api === preset.api
          return (
            <Chip
              key={preset.id}
              label={preset.label}
              size="small"
              clickable
              color={selected ? 'primary' : 'default'}
              variant={selected ? 'filled' : 'outlined'}
              onClick={() => onApplyPreset(preset)}
            />
          )
        })}
      </Stack>
    </Box>
  )
})

const ModelDraftCard = memo(function ModelDraftCard({
  draft,
  index,
  onChangeDraft,
  onRemoveDraft
}: {
  draft: ModelDraft
  index: number
  onChangeDraft: (key: string, patch: Partial<Omit<ModelDraft, 'key'>>) => void
  onRemoveDraft: (key: string) => void
}): React.JSX.Element {
  const DeleteIcon = PhiIcons.action.delete
  const draftKey = draft.key
  const handleSamplingChange = useCallback(
    (patch: Partial<SamplingDraft>) => {
      onChangeDraft(draftKey, patch)
    },
    [draftKey, onChangeDraft]
  )

  return (
    <Box
      sx={{
        p: 2,
        border: 1,
        borderColor: 'divider',
        borderRadius: 2,
        bgcolor: 'background.default'
      }}
    >
      <Stack spacing={2}>
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
            #{index + 1}
          </Typography>
          <Tooltip title={settingsUi.customRemoveModelAria}>
            <IconButton
              size="small"
              color="error"
              aria-label={settingsUi.customRemoveModelAria}
              onClick={() => onRemoveDraft(draftKey)}
              sx={{ width: 28, height: 28 }}
            >
              <DeleteIcon size={15} aria-hidden />
            </IconButton>
          </Tooltip>
        </Stack>

        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
            gap: 2
          }}
        >
          <TextField
            size="small"
            fullWidth
            required
            label={settingsUi.customModelIdLabel}
            value={draft.id}
            onChange={(event) => onChangeDraft(draftKey, { id: event.target.value })}
            placeholder={settingsUi.customModelIdPlaceholder}
            slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
          />
          <TextField
            size="small"
            fullWidth
            label={settingsUi.customModelNameLabel}
            value={draft.name}
            onChange={(event) => onChangeDraft(draftKey, { name: event.target.value })}
            placeholder={settingsUi.customModelNamePlaceholder}
          />
        </Box>

        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
            gap: 2
          }}
        >
          <TextField
            size="small"
            fullWidth
            type="number"
            label={settingsUi.customContextWindowLabel}
            value={draft.contextWindow}
            onChange={(event) => onChangeDraft(draftKey, { contextWindow: event.target.value })}
            slotProps={{
              htmlInput: { min: 1, step: 1 },
              input: { sx: { fontFamily: 'var(--font-mono)' } }
            }}
          />
          <TextField
            size="small"
            fullWidth
            type="number"
            label={settingsUi.customMaxTokensLabel}
            value={draft.maxTokens}
            onChange={(event) => onChangeDraft(draftKey, { maxTokens: event.target.value })}
            slotProps={{
              htmlInput: { min: 1, step: 1 },
              input: { sx: { fontFamily: 'var(--font-mono)' } }
            }}
          />
        </Box>

        <Stack direction="row" spacing={3} useFlexGap sx={{ flexWrap: 'wrap', pt: 0.25 }}>
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                size="small"
                checked={draft.reasoning}
                onChange={(_, checked) => onChangeDraft(draftKey, { reasoning: checked })}
              />
            }
            label={
              <Typography variant="body2" color="text.secondary" sx={{ ml: 0.5 }}>
                {settingsUi.customReasoningToggleLabel}
              </Typography>
            }
          />
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                size="small"
                checked={draft.supportsImage}
                onChange={(_, checked) => onChangeDraft(draftKey, { supportsImage: checked })}
              />
            }
            label={
              <Typography variant="body2" color="text.secondary" sx={{ ml: 0.5 }}>
                {settingsUi.customVisionToggleLabel}
              </Typography>
            }
          />
        </Stack>

        <CustomProviderSamplingFields
          draft={draft}
          toggleLabel={settingsUi.customSamplingToggleLabel}
          hint={settingsUi.customSamplingHint}
          onChange={handleSamplingChange}
        />
      </Stack>
    </Box>
  )
})

export interface CustomProviderFormProps {
  editingCustomProvider: SavedCustomProviderConfig | null
  onStartSubmit: () => void
  onSubmitFailed: () => void
  onSaveCustomProvider: (input: CustomProviderConfigInput) => Promise<void>
  onCanSubmitChange?: (canSubmit: boolean) => void
}

export const CustomProviderForm = memo(function CustomProviderForm({
  editingCustomProvider,
  onStartSubmit,
  onSubmitFailed,
  onSaveCustomProvider,
  onCanSubmitChange
}: CustomProviderFormProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [providerId, setProviderId] = useState(editingCustomProvider?.providerId ?? 'llama.cpp')
  const [displayName, setDisplayName] = useState(editingCustomProvider?.displayName ?? '')
  const [baseUrl, setBaseUrl] = useState(
    editingCustomProvider?.baseUrl ?? 'http://localhost:8080/v1'
  )
  const [api, setApi] = useState<CustomProviderApi>(
    editingCustomProvider?.api ?? 'openai-completions'
  )
  const [discoveryType, setDiscoveryType] = useState<CustomProviderDiscoveryType>(
    editingCustomProvider?.discoveryType ?? 'llama.cpp'
  )
  const [apiKey, setApiKey] = useState('')
  const [defaultSampling, setDefaultSampling] = useState<SamplingDraft>(() =>
    createSamplingDraft(editingCustomProvider?.defaultSampling)
  )
  const [modelDrafts, setModelDrafts] = useState<ModelDraft[]>(() =>
    initialModelDrafts(editingCustomProvider)
  )

  const presets = useMemo(() => {
    void uiLanguage
    return customProviderPresets()
  }, [uiLanguage])
  const AddIcon = PhiIcons.action.add

  const syncCanSubmit = useCallback(
    (nextProviderId: string, nextBaseUrl: string): void => {
      onCanSubmitChange?.(Boolean(nextProviderId.trim() && nextBaseUrl.trim()))
    },
    [onCanSubmitChange]
  )

  const updateModelDraft = useCallback(
    (key: string, patch: Partial<Omit<ModelDraft, 'key'>>): void => {
      setModelDrafts((prev) =>
        prev.map((item) => (item.key === key ? { ...item, ...patch } : item))
      )
    },
    []
  )

  const removeModelDraft = useCallback((key: string): void => {
    setModelDrafts((prev) => prev.filter((item) => item.key !== key))
  }, [])

  const handleDefaultSamplingChange = useCallback((patch: Partial<SamplingDraft>) => {
    setDefaultSampling((prev) => ({ ...prev, ...patch }))
  }, [])

  const handleApplyPreset = useCallback(
    (preset: CustomProviderPreset): void => {
      setProviderId(preset.providerId)
      setBaseUrl(preset.baseUrl)
      setApi(preset.api)
      setDiscoveryType(preset.discoveryType)
      syncCanSubmit(preset.providerId, preset.baseUrl)
      if (preset.seedEmptyModel) {
        setModelDrafts((prev) => (prev.length === 0 ? [createModelDraft()] : prev))
      }
    },
    [syncCanSubmit]
  )

  const modelsHint =
    api === 'anthropic-messages'
      ? settingsUi.customModelsAnthropicHint
      : settingsUi.customModelsSectionHint

  return (
    <form
      id={CUSTOM_PROVIDER_FORM_ID}
      onSubmit={(event) => {
        event.preventDefault()
        if (!providerId.trim() || !baseUrl.trim()) return
        onStartSubmit()
        const resolvedDefaultSampling = samplingDraftToParams(defaultSampling)
        void onSaveCustomProvider({
          providerId: providerId.trim(),
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          ...(editingCustomProvider
            ? { previousProviderId: editingCustomProvider.providerId }
            : {}),
          baseUrl: baseUrl.trim(),
          api,
          discoveryType,
          models: toModelInputs(modelDrafts),
          ...(resolvedDefaultSampling ? { defaultSampling: resolvedDefaultSampling } : {}),
          ...(apiKey.trim()
            ? { apiKey: apiKey.trim() }
            : editingCustomProvider?.hasApiKey
              ? { keepExistingApiKey: true }
              : {})
        }).catch(() => {
          onSubmitFailed()
        })
      }}
    >
      <Stack spacing={2.5} sx={{ pt: 0.5 }}>
        <CustomProviderPresetChips
          presets={presets}
          providerId={providerId}
          api={api}
          onApplyPreset={handleApplyPreset}
        />

        <Stack spacing={2}>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
              gap: 2
            }}
          >
            <TextField
              size="small"
              fullWidth
              required
              label={settingsUi.customProviderIdLabel}
              value={providerId}
              onChange={(event) => {
                setProviderId(event.target.value)
                syncCanSubmit(event.target.value, baseUrl)
              }}
              placeholder={settingsUi.customProviderIdPlaceholder}
              slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
            />
            <TextField
              size="small"
              fullWidth
              label={settingsUi.customDisplayNameLabel}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder={settingsUi.customDisplayNamePlaceholder}
            />
          </Box>

          <TextField
            size="small"
            fullWidth
            required
            label={settingsUi.customBaseUrlLabel}
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value)
              syncCanSubmit(providerId, event.target.value)
            }}
            placeholder={settingsUi.customBaseUrlPlaceholder}
            slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
          />

          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
              gap: 2
            }}
          >
            <TextField
              select
              size="small"
              fullWidth
              label={settingsUi.customApiFormatLabel}
              value={api}
              onChange={(event) => {
                const nextApi = event.target.value as CustomProviderApi
                setApi(nextApi)
                if (nextApi === 'anthropic-messages') {
                  setModelDrafts((prev) => (prev.length === 0 ? [createModelDraft()] : prev))
                }
              }}
              slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
            >
              <MenuItem value="openai-completions">openai-completions</MenuItem>
              <MenuItem value="openai-responses">openai-responses</MenuItem>
              <MenuItem value="anthropic-messages">anthropic-messages</MenuItem>
            </TextField>

            <TextField
              size="small"
              fullWidth
              type="password"
              label={settingsUi.customApiKeyLabel}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={
                editingCustomProvider?.hasApiKey
                  ? settingsUi.customApiKeyKeepPlaceholder
                  : settingsUi.customApiKeyPlaceholder
              }
              slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
            />
          </Box>

          <CustomProviderSamplingFields
            draft={defaultSampling}
            toggleLabel={settingsUi.customProviderSamplingToggleLabel}
            hint={settingsUi.customProviderSamplingHint}
            onChange={handleDefaultSamplingChange}
          />
        </Stack>

        <Divider />

        <Stack spacing={1.5}>
          <Stack
            direction="row"
            spacing={2}
            sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                {settingsUi.customModelsSectionTitle}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
                {modelsHint}
              </Typography>
            </Box>
            <Button
              type="button"
              size="small"
              variant="outlined"
              startIcon={<AddIcon size={15} />}
              onClick={() => setModelDrafts((prev) => [...prev, createModelDraft()])}
              sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            >
              {settingsUi.customAddModelButton}
            </Button>
          </Stack>

          {modelDrafts.length > 0 ? (
            <Stack spacing={1.5}>
              {modelDrafts.map((draft, index) => (
                <ModelDraftCard
                  key={draft.key}
                  draft={draft}
                  index={index}
                  onChangeDraft={updateModelDraft}
                  onRemoveDraft={removeModelDraft}
                />
              ))}
            </Stack>
          ) : null}
        </Stack>
      </Stack>
    </form>
  )
})
