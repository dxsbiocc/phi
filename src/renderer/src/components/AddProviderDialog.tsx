import {
  filterProviders,
  providerCapabilityLabel
} from '../features/settings/lib/providerCapabilities'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { useUiLanguage } from '../lib/i18n'
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  MenuItem,
  Paper,
  Select,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { useRef, useState } from 'react'
import type {
  CustomProviderApi,
  CustomProviderConfigInput,
  CustomProviderDiscoveryType,
  SavedCustomProviderConfig
} from '../../../shared/customProviderTypes'
import { PhiIcons } from '../icons'
import type { ActiveAuthPrompt, ProviderAuthStatus } from '../types'

const CheckCircleIcon = PhiIcons.state.done
const KeyIcon = PhiIcons.action.saveKey
const LoginIcon = PhiIcons.action.login

const CONTROL_HEIGHT = 40
const FOOTER_BUTTON_HEIGHT = 36

const fieldSx = {
  '& .MuiOutlinedInput-root': {
    height: CONTROL_HEIGHT
  }
} as const

const actionButtonSx = {
  height: CONTROL_HEIGHT,
  minHeight: CONTROL_HEIGHT,
  py: 0,
  whiteSpace: 'nowrap'
} as const

const footerButtonSx = {
  height: FOOTER_BUTTON_HEIGHT,
  minHeight: FOOTER_BUTTON_HEIGHT,
  py: 0,
  px: 2,
  whiteSpace: 'nowrap'
} as const

type PendingAuthAction = 'oauth' | 'device' | 'api_key' | 'custom' | null

type CustomProviderPreset = {
  id: string
  label: string
  providerId: string
  baseUrl: string
  api: CustomProviderApi
  discoveryType: CustomProviderDiscoveryType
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
      providerId: 'custom-local',
      baseUrl: 'http://localhost:8000/v1',
      api: 'openai-completions',
      discoveryType: 'openai-models-list'
    }
  ]
}

type AddProviderDialogProps = {
  open: boolean
  providers: ProviderAuthStatus[]
  initialProviderId: string | null
  editingCustomProvider?: SavedCustomProviderConfig | null
  activePrompts: ActiveAuthPrompt[]
  providerHint: string
  isProcessing: boolean
  onClose: () => void
  onSelectProvider: (provider: ProviderAuthStatus) => void
  onBackToList: () => void
  onSubmitApiKey: (providerId: string, key: string) => Promise<void>
  onSaveCustomProvider?: (input: CustomProviderConfigInput) => Promise<void>
  onStartOAuth: (providerId: string) => Promise<void>
  onSubmitPrompt: (requestId: string, value: string) => Promise<void>
  onUpdatePromptValue: (requestId: string, value: string) => void
}

function promptInputLabel(prompt: ActiveAuthPrompt['prompt']): string {
  if (prompt.type === 'manual_code') {
    return settingsUi.enterAuthorizationCode
  }
  if (prompt.type === 'secret') {
    return settingsUi.enterKey2
  }
  return prompt.placeholder || settingsUi.enterAValue
}

function formatPromptHint(eventType: ActiveAuthPrompt['prompt']['type']): string {
  if (eventType === 'select') {
    return settingsUi.selectAnOptionAndSubmit
  }
  return settingsUi.completeTheFieldAndSubmit
}

function ProviderOAuthSection({
  provider,
  isProcessing,
  activeAction,
  onTriggerOAuth
}: {
  provider: ProviderAuthStatus
  isProcessing: boolean
  activeAction: PendingAuthAction
  onTriggerOAuth: (providerId: string, kind: 'oauth' | 'device') => void
}): React.JSX.Element {
  useUiLanguage()
  const isCodex = provider.providerId === 'openai-codex'
  const isOpenAiPlatform = provider.providerId === 'openai'
  if (!provider.hasOAuth) {
    return (
      <Alert severity={isOpenAiPlatform ? 'info' : 'warning'} sx={{ mt: 1 }}>
        {isOpenAiPlatform
          ? settingsUi.openAiPlatformVsChatGptHint
          : settingsUi.oAuthIsNotEnabledForThisProvider}
      </Alert>
    )
  }
  const oauthLoading = isProcessing && (activeAction === 'oauth' || activeAction === null)
  const deviceLoading = isProcessing && activeAction === 'device'
  return (
    <Stack spacing={1} sx={{ mt: 1 }}>
      <Stack direction="row" spacing={1}>
        <Button
          fullWidth
          variant="contained"
          color="success"
          aria-label={settingsUi.oAuthLogin}
          startIcon={oauthLoading ? undefined : <LoginIcon />}
          onClick={() => onTriggerOAuth(provider.providerId, 'oauth')}
          sx={actionButtonSx}
          disabled={isProcessing}
        >
          {oauthLoading ? <CircularProgress size={18} color="inherit" /> : settingsUi.oAuthLogin}
        </Button>
        {isCodex ? (
          <Button
            fullWidth
            variant="outlined"
            color="inherit"
            aria-label={settingsUi.deviceCodeLogin}
            onClick={() => onTriggerOAuth('openai-codex-device', 'device')}
            sx={{
              ...actionButtonSx,
              borderColor: 'divider',
              color: 'text.primary'
            }}
            disabled={isProcessing}
          >
            {deviceLoading ? (
              <CircularProgress size={18} color="inherit" />
            ) : (
              settingsUi.deviceCodeLogin
            )}
          </Button>
        ) : null}
      </Stack>
      {isCodex ? (
        <Typography variant="caption" color="text.secondary">
          {settingsUi.codexDeviceCodeHint}
        </Typography>
      ) : null}
    </Stack>
  )
}

function ProviderPromptSection({
  activePrompts,
  onSubmitPrompt,
  onUpdatePromptValue
}: {
  activePrompts: ActiveAuthPrompt[]
  onSubmitPrompt: (requestId: string, value: string) => Promise<void>
  onUpdatePromptValue: (requestId: string, value: string) => void
}): React.JSX.Element | null {
  useUiLanguage()
  if (!activePrompts.length) return null
  return (
    <Box sx={{ mt: 2 }}>
      <Typography variant="subtitle2" sx={{ mb: 1 }}>
        {settingsUi.authorizationInput}
      </Typography>
      <Stack spacing={1.5}>
        {activePrompts.map((item) => (
          <Paper key={item.requestId} variant="outlined" sx={{ p: 2 }}>
            <Typography variant="body2" sx={{ mb: 1 }}>
              {item.prompt.message}
            </Typography>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                void onSubmitPrompt(item.requestId, item.value)
              }}
            >
              {item.prompt.type === 'select' ? (
                <Select
                  size="small"
                  fullWidth
                  value={item.value || item.prompt.options?.[0]?.id || ''}
                  onChange={(event) => {
                    onUpdatePromptValue(item.requestId, String(event.target.value))
                  }}
                  sx={{ height: CONTROL_HEIGHT }}
                >
                  {item.prompt.options?.map((option) => (
                    <MenuItem key={option.id} value={option.id}>
                      {option.label}
                      {option.description ? `（${option.description}）` : ''}
                    </MenuItem>
                  ))}
                </Select>
              ) : (
                <TextField
                  size="small"
                  fullWidth
                  type={item.prompt.type === 'secret' ? 'password' : 'text'}
                  value={item.value}
                  onChange={(event) => {
                    onUpdatePromptValue(item.requestId, event.target.value)
                  }}
                  placeholder={promptInputLabel(item.prompt)}
                  sx={fieldSx}
                  slotProps={{
                    input: {
                      sx: { fontFamily: 'var(--font-mono)' }
                    }
                  }}
                />
              )}
              <Button
                type="submit"
                variant="contained"
                fullWidth
                sx={{ ...actionButtonSx, mt: 1.25 }}
                disabled={!item.value.trim()}
              >
                {formatPromptHint(item.prompt.type)}
              </Button>
            </form>
          </Paper>
        ))}
      </Stack>
    </Box>
  )
}

function AddProviderDialogContent({
  open,
  providers,
  initialProviderId,
  editingCustomProvider = null,
  activePrompts,
  providerHint,
  isProcessing,
  onClose,
  onSelectProvider,
  onBackToList,
  onSubmitApiKey,
  onSaveCustomProvider,
  onStartOAuth,
  onSubmitPrompt,
  onUpdatePromptValue
}: AddProviderDialogProps): React.JSX.Element {
  useUiLanguage()
  const isEditingCustom = Boolean(editingCustomProvider)
  const [step, setStep] = useState<'select' | 'configure' | 'custom'>(
    editingCustomProvider ? 'custom' : initialProviderId ? 'configure' : 'select'
  )
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(initialProviderId)
  const [apiKey, setApiKey] = useState('')
  const [providerQuery, setProviderQuery] = useState('')
  const [pendingAction, setPendingAction] = useState<PendingAuthAction>(null)
  const [customProviderId, setCustomProviderId] = useState(
    editingCustomProvider?.providerId ?? 'llama.cpp'
  )
  const [customBaseUrl, setCustomBaseUrl] = useState(
    editingCustomProvider?.baseUrl ?? 'http://localhost:8080/v1'
  )
  const [customApi, setCustomApi] = useState<CustomProviderApi>(
    editingCustomProvider?.api ?? 'openai-completions'
  )
  const [customDiscoveryType, setCustomDiscoveryType] = useState<CustomProviderDiscoveryType>(
    editingCustomProvider?.discoveryType ?? 'llama.cpp'
  )
  const [customModelId, setCustomModelId] = useState(editingCustomProvider?.modelId ?? '')
  const [customApiKey, setCustomApiKey] = useState('')
  const providerListRef = useRef<HTMLUListElement>(null)

  const selectedProvider = providers.find((item) => item.providerId === selectedProviderId) ?? null
  const visibleProviders = filterProviders(providers, providerQuery)
  const presets = customProviderPresets()
  const effectiveAction = isProcessing ? pendingAction : null
  const apiKeyLoading =
    isProcessing &&
    (effectiveAction === 'api_key' || (effectiveAction === null && !selectedProvider?.hasOAuth))
  const customLoading = isProcessing && effectiveAction === 'custom'

  const focusProviderOption = (index: number): void => {
    const options = providerListRef.current?.querySelectorAll<HTMLButtonElement>('button')
    options?.[index]?.focus()
  }

  const selectProvider = (provider: ProviderAuthStatus): void => {
    setSelectedProviderId(provider.providerId)
    setStep('configure')
    setPendingAction(null)
    onSelectProvider(provider)
    setApiKey('')
  }

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <CheckCircleIcon />
        {isEditingCustom ? settingsUi.editCustomProviderTitle : settingsUi.addProvider}
      </DialogTitle>

      <DialogContent sx={{ pt: 1.5, pb: 1.5 }}>
        {step === 'select' ? (
          <Stack spacing={1.5}>
            <Box>
              <Typography
                component="label"
                htmlFor="add-provider-search"
                variant="body2"
                sx={{ fontWeight: 600 }}
              >
                {settingsUi.searchProviders2}
              </Typography>
              <TextField
                id="add-provider-search"
                size="small"
                autoFocus
                fullWidth
                value={providerQuery}
                onChange={(event) => setProviderQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' && visibleProviders.length > 0) {
                    event.preventDefault()
                    focusProviderOption(0)
                  }
                }}
                placeholder={settingsUi.enterANameOrID}
                sx={{ ...fieldSx, mt: 0.75 }}
              />
            </Box>
            <Box
              sx={{
                border: 1,
                borderColor: 'divider',
                borderRadius: 1,
                overflow: 'hidden'
              }}
            >
              <List
                ref={providerListRef}
                aria-label={settingsUi.providerList}
                sx={{ py: 0.5, maxHeight: 'min(42vh, 360px)', overflowY: 'auto' }}
              >
                {visibleProviders.map((provider, index) => (
                  <ListItem key={provider.providerId} disablePadding>
                    <ListItemButton
                      component="button"
                      type="button"
                      onClick={() => selectProvider(provider)}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                          event.preventDefault()
                          focusProviderOption(
                            Math.max(
                              0,
                              Math.min(
                                visibleProviders.length - 1,
                                index + (event.key === 'ArrowDown' ? 1 : -1)
                              )
                            )
                          )
                        }
                      }}
                      sx={{ minHeight: 52, mx: 0.5, px: 1.5, gap: 1 }}
                    >
                      <ListItemText
                        primary={provider.name}
                        secondary={`${provider.providerId} · ${providerCapabilityLabel(provider)}`}
                        slotProps={{
                          primary: { sx: { fontWeight: 600, overflowWrap: 'anywhere' } },
                          secondary: {
                            sx: { fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }
                          }
                        }}
                      />
                      {provider.configured ? (
                        <Chip label={settingsUi.configured} size="small" variant="outlined" />
                      ) : null}
                    </ListItemButton>
                  </ListItem>
                ))}
                {visibleProviders.length === 0 ? (
                  <ListItem sx={{ py: 3, justifyContent: 'center' }}>
                    <Typography variant="body2" color="text.secondary">
                      {settingsUi.noMatchingProviders}
                    </Typography>
                  </ListItem>
                ) : null}
              </List>
            </Box>
            {onSaveCustomProvider ? (
              <Button
                variant="outlined"
                fullWidth
                onClick={() => {
                  setPendingAction(null)
                  setStep('custom')
                }}
                sx={actionButtonSx}
              >
                {settingsUi.customLocalProviderButton}
              </Button>
            ) : null}
          </Stack>
        ) : null}

        {step === 'custom' && onSaveCustomProvider ? (
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (!customProviderId.trim() || !customBaseUrl.trim()) return
              setPendingAction('custom')
              void onSaveCustomProvider({
                providerId: customProviderId.trim(),
                ...(editingCustomProvider
                  ? { previousProviderId: editingCustomProvider.providerId }
                  : {}),
                baseUrl: customBaseUrl.trim(),
                api: customApi,
                discoveryType: customDiscoveryType,
                ...(editingCustomProvider
                  ? {
                      contextWindow: editingCustomProvider.contextWindow,
                      maxTokens: editingCustomProvider.maxTokens
                    }
                  : {}),
                ...(customModelId.trim() ? { modelId: customModelId.trim() } : {}),
                ...(customApiKey.trim()
                  ? { apiKey: customApiKey.trim() }
                  : editingCustomProvider?.hasApiKey
                    ? { keepExistingApiKey: true }
                    : {})
              }).catch(() => {
                setPendingAction(null)
              })
            }}
          >
            <Stack spacing={1.5}>
              <Box>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  {settingsUi.customLocalProviderTitle}
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                  {settingsUi.customLocalProviderSubtitle}
                </Typography>
              </Box>

              <Box>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mb: 0.75 }}
                >
                  {settingsUi.customPresetLabel}
                </Typography>
                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                  {presets.map((preset) => (
                    <Chip
                      key={preset.id}
                      label={preset.label}
                      size="small"
                      clickable
                      color={customProviderId === preset.providerId ? 'primary' : 'default'}
                      variant={customProviderId === preset.providerId ? 'filled' : 'outlined'}
                      onClick={() => {
                        setCustomProviderId(preset.providerId)
                        setCustomBaseUrl(preset.baseUrl)
                        setCustomApi(preset.api)
                        setCustomDiscoveryType(preset.discoveryType)
                      }}
                    />
                  ))}
                </Stack>
              </Box>

              <TextField
                size="small"
                fullWidth
                required
                label={settingsUi.customProviderIdLabel}
                value={customProviderId}
                onChange={(event) => setCustomProviderId(event.target.value)}
                placeholder={settingsUi.customProviderIdPlaceholder}
                sx={fieldSx}
                slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
              />

              <TextField
                size="small"
                fullWidth
                required
                label={settingsUi.customBaseUrlLabel}
                value={customBaseUrl}
                onChange={(event) => setCustomBaseUrl(event.target.value)}
                placeholder={settingsUi.customBaseUrlPlaceholder}
                sx={fieldSx}
                slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
              />

              <Box>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mb: 0.5 }}
                >
                  {settingsUi.customApiFormatLabel}
                </Typography>
                <Select
                  size="small"
                  fullWidth
                  value={customApi}
                  onChange={(event) => setCustomApi(event.target.value as CustomProviderApi)}
                  sx={{ height: CONTROL_HEIGHT, fontFamily: 'var(--font-mono)' }}
                >
                  <MenuItem value="openai-completions">openai-completions</MenuItem>
                  <MenuItem value="openai-responses">openai-responses</MenuItem>
                </Select>
              </Box>

              <TextField
                size="small"
                fullWidth
                label={settingsUi.customModelIdLabel}
                value={customModelId}
                onChange={(event) => setCustomModelId(event.target.value)}
                placeholder={settingsUi.customModelIdPlaceholder}
                helperText={settingsUi.customModelIdHint}
                sx={fieldSx}
                slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
              />

              <TextField
                size="small"
                fullWidth
                type="password"
                label={settingsUi.customApiKeyLabel}
                value={customApiKey}
                onChange={(event) => setCustomApiKey(event.target.value)}
                placeholder={
                  editingCustomProvider?.hasApiKey
                    ? settingsUi.customApiKeyKeepPlaceholder
                    : settingsUi.customApiKeyPlaceholder
                }
                sx={fieldSx}
                slotProps={{ input: { sx: { fontFamily: 'var(--font-mono)' } } }}
              />

              <Button
                type="submit"
                fullWidth
                variant="contained"
                sx={actionButtonSx}
                disabled={isProcessing || !customProviderId.trim() || !customBaseUrl.trim()}
              >
                {customLoading ? (
                  <CircularProgress size={18} color="inherit" />
                ) : isEditingCustom ? (
                  settingsUi.saveChanges
                ) : (
                  settingsUi.saveCustomProvider
                )}
              </Button>
            </Stack>
          </form>
        ) : null}

        {step === 'configure' && selectedProvider ? (
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              {selectedProvider.name}
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5, mb: 2, fontFamily: 'var(--font-mono)' }}>
              {selectedProvider.providerId}
            </Typography>
            <Divider sx={{ mb: 2 }} />

            {providerHint ? (
              <Alert severity="info" sx={{ mb: 2 }}>
                {providerHint}
              </Alert>
            ) : null}

            <Typography variant="subtitle2">{settingsUi.oAuthLogin}</Typography>
            <ProviderOAuthSection
              provider={selectedProvider}
              isProcessing={isProcessing}
              activeAction={effectiveAction}
              onTriggerOAuth={(targetProviderId, kind) => {
                setPendingAction(kind)
                void onStartOAuth(targetProviderId)
              }}
            />

            <Typography variant="subtitle2" sx={{ mt: 2 }}>
              API Key
            </Typography>
            {selectedProvider.hasApiKey ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  if (apiKey.trim()) {
                    setPendingAction('api_key')
                    void onSubmitApiKey(selectedProvider.providerId, apiKey)
                    setApiKey('')
                  }
                }}
              >
                <TextField
                  size="small"
                  fullWidth
                  type="password"
                  value={apiKey}
                  onChange={(event) => {
                    setApiKey(event.target.value)
                  }}
                  placeholder={settingsUi.enterAPIKey2}
                  sx={{ ...fieldSx, mt: 1 }}
                  slotProps={{
                    input: {
                      sx: { fontFamily: 'var(--font-mono)' }
                    }
                  }}
                />
                <Button
                  type="submit"
                  fullWidth
                  variant="outlined"
                  aria-label={settingsUi.saveAPIKey}
                  startIcon={apiKeyLoading ? undefined : <KeyIcon />}
                  sx={{ ...actionButtonSx, mt: 1.25 }}
                  disabled={isProcessing || !apiKey.trim()}
                >
                  {apiKeyLoading ? (
                    <CircularProgress size={18} color="inherit" />
                  ) : (
                    settingsUi.saveAPIKey
                  )}
                </Button>
              </form>
            ) : (
              <Alert severity="warning" sx={{ mt: 1 }}>
                {settingsUi.aPIKeysAreNotEnabledForThisProvider}
              </Alert>
            )}

            <ProviderPromptSection
              activePrompts={activePrompts}
              onSubmitPrompt={onSubmitPrompt}
              onUpdatePromptValue={onUpdatePromptValue}
            />
          </Box>
        ) : null}
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2.5, pt: 1 }}>
        {(step === 'configure' || step === 'custom') && !isEditingCustom ? (
          <Button
            onClick={() => {
              setStep('select')
              setPendingAction(null)
              onBackToList()
              setSelectedProviderId(null)
            }}
            sx={footerButtonSx}
          >
            {settingsUi.back}
          </Button>
        ) : null}
        <Button onClick={onClose} sx={footerButtonSx}>
          {settingsUi.close}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

function AddProviderDialog(props: AddProviderDialogProps): React.JSX.Element {
  useUiLanguage()
  const dialogSessionKey = props.open
    ? props.editingCustomProvider
      ? `edit:${props.editingCustomProvider.providerId}:${props.editingCustomProvider.baseUrl}`
      : (props.initialProviderId ?? 'select')
    : 'closed'
  return <AddProviderDialogContent key={dialogSessionKey} {...props} />
}

export default AddProviderDialog
