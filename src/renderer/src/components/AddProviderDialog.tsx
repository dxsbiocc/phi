import {
  filterProviders,
  providerCapabilityLabel
} from '../features/settings/lib/providerCapabilities'
import { providerManagementUi } from '../features/settings/lib/providerManagementUi'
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
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type {
  CustomProviderConfigInput,
  SavedCustomProviderConfig
} from '../../../shared/customProviderTypes'
import { CUSTOM_PROVIDER_FORM_ID, CustomProviderForm } from './CustomProviderForm'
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
  onCancelOAuth?: () => void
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

function resolveDialogSessionKey(
  editingCustomProvider: SavedCustomProviderConfig | null | undefined,
  initialProviderId: string | null
): string {
  if (editingCustomProvider) {
    return `edit:${editingCustomProvider.providerId}:${editingCustomProvider.baseUrl}:${editingCustomProvider.displayName ?? ''}:${editingCustomProvider.models.length}`
  }
  return initialProviderId ?? 'select'
}

function resolveInitialStep(
  editingCustomProvider: SavedCustomProviderConfig | null | undefined,
  initialProviderId: string | null
): 'select' | 'configure' | 'custom' {
  return editingCustomProvider ? 'custom' : initialProviderId ? 'configure' : 'select'
}

const ProviderSelectionList = memo(function ProviderSelectionList({
  visibleProviders,
  listRef,
  onSelectProvider,
  onFocusOption
}: {
  visibleProviders: readonly ProviderAuthStatus[]
  listRef: RefObject<HTMLUListElement | null>
  onSelectProvider: (provider: ProviderAuthStatus) => void
  onFocusOption: (index: number) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: 1,
        overflow: 'hidden'
      }}
    >
      <List
        ref={listRef}
        aria-label={settingsUi.providerList}
        sx={{ py: 0.5, maxHeight: 'min(42vh, 360px)', overflowY: 'auto' }}
      >
        {visibleProviders.map((provider, index) => (
          <ListItem key={provider.providerId} disablePadding>
            <ListItemButton
              component="button"
              type="button"
              onClick={() => onSelectProvider(provider)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  onFocusOption(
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
  )
})

const ProviderApiKeyForm = memo(function ProviderApiKeyForm({
  providerId,
  isProcessing,
  apiKeyLoading,
  onSubmitKey
}: {
  providerId: string
  isProcessing: boolean
  apiKeyLoading: boolean
  onSubmitKey: (providerId: string, key: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const [apiKey, setApiKey] = useState('')

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (apiKey.trim()) {
          onSubmitKey(providerId, apiKey)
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
        {apiKeyLoading ? <CircularProgress size={18} color="inherit" /> : settingsUi.saveAPIKey}
      </Button>
    </form>
  )
})

const BROWSER_OAUTH_TIMEOUT_SECONDS = 120
const DEVICE_CODE_TIMEOUT_SECONDS = 300

function formatCountdownSeconds(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(clamped / 60)
  const remainder = String(clamped % 60).padStart(2, '0')
  return `${minutes}:${remainder}`
}

function OAuthWaitingStatusCard({
  totalSeconds,
  hasActivePrompts,
  confirmOnlyPrompts = false,
  providerHint
}: {
  totalSeconds: number
  hasActivePrompts: boolean
  confirmOnlyPrompts?: boolean
  providerHint?: string
}): React.JSX.Element {
  useUiLanguage()
  const [remaining, setRemaining] = useState(totalSeconds)
  useEffect(() => {
    const timer = globalThis.setInterval(() => {
      setRemaining((prev) => (prev > 0 ? prev - 1 : 0))
    }, 1000)
    return () => globalThis.clearInterval(timer)
  }, [])

  const primaryText = hasActivePrompts
    ? confirmOnlyPrompts
      ? providerManagementUi.confirmAndContinue
      : settingsUi.authorizationInput
    : settingsUi.waitingForOAuthWithCountdown(formatCountdownSeconds(remaining))

  return (
    <Paper
      variant="outlined"
      data-phi-oauth-loading-card="true"
      sx={{
        px: 2,
        py: 1.5,
        borderRadius: 1.5,
        borderColor: 'divider',
        bgcolor: 'action.hover'
      }}
    >
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
        <CircularProgress size={18} thickness={4.5} color="primary" sx={{ flexShrink: 0 }} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography variant="body2" color="text.primary" sx={{ lineHeight: 1.45 }}>
            {primaryText}
          </Typography>
          {providerHint && !hasActivePrompts ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.5, wordBreak: 'break-all' }}
            >
              {providerHint}
            </Typography>
          ) : null}
        </Box>
      </Stack>
    </Paper>
  )
}

function CodexDeviceCodeButton({
  disabled,
  loading,
  onClick
}: {
  disabled: boolean
  loading: boolean
  onClick: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Button
      fullWidth
      variant="outlined"
      color="inherit"
      aria-label={settingsUi.deviceCodeLogin}
      onClick={onClick}
      sx={{ ...actionButtonSx, borderColor: 'divider', color: 'text.primary' }}
      disabled={disabled}
    >
      {loading ? <CircularProgress size={18} color="inherit" /> : settingsUi.deviceCodeLogin}
    </Button>
  )
}

const ProviderOAuthSection = memo(function ProviderOAuthSection({
  provider,
  isProcessing,
  hasActivePrompts,
  confirmOnlyPrompts = false,
  providerHint,
  activeAction,
  onTriggerOAuth,
  onCancelOAuth
}: {
  provider: ProviderAuthStatus
  isProcessing: boolean
  hasActivePrompts: boolean
  confirmOnlyPrompts?: boolean
  providerHint?: string
  activeAction: PendingAuthAction
  onTriggerOAuth: (providerId: string, kind: 'oauth' | 'device') => void
  onCancelOAuth?: () => void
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
  const waitingOAuth = oauthLoading || deviceLoading
  const timeoutSec = deviceLoading
    ? DEVICE_CODE_TIMEOUT_SECONDS
    : (provider.oauthTimeoutSeconds ?? BROWSER_OAUTH_TIMEOUT_SECONDS)

  if (waitingOAuth) {
    return (
      <Stack spacing={1.25} sx={{ mt: 1 }}>
        <OAuthWaitingStatusCard
          key={deviceLoading ? 'device' : 'oauth'}
          totalSeconds={timeoutSec}
          hasActivePrompts={hasActivePrompts}
          confirmOnlyPrompts={confirmOnlyPrompts}
          providerHint={providerHint}
        />
        {onCancelOAuth ? (
          <Button
            fullWidth
            variant="outlined"
            color="inherit"
            aria-label={settingsUi.cancelOAuthLogin}
            onClick={onCancelOAuth}
            sx={{
              ...actionButtonSx,
              borderColor: 'divider',
              color: 'text.secondary',
              '&:hover': {
                borderColor: 'text.primary',
                color: 'text.primary'
              }
            }}
          >
            {settingsUi.cancelOAuthLogin}
          </Button>
        ) : null}
      </Stack>
    )
  }

  return (
    <Stack spacing={1} sx={{ mt: 1 }}>
      <Stack direction="row" spacing={1}>
        <Button
          fullWidth
          variant="contained"
          color="success"
          aria-label={settingsUi.oAuthLogin}
          startIcon={<LoginIcon />}
          onClick={() => onTriggerOAuth(provider.providerId, 'oauth')}
          sx={actionButtonSx}
          disabled={isProcessing}
        >
          {settingsUi.oAuthLogin}
        </Button>
        {isCodex ? (
          <CodexDeviceCodeButton
            disabled={isProcessing}
            loading={false}
            onClick={() => onTriggerOAuth('openai-codex-device', 'device')}
          />
        ) : null}
      </Stack>
      {isCodex ? (
        <Typography variant="caption" color="text.secondary">
          {settingsUi.codexDeviceCodeHint}
        </Typography>
      ) : null}
      {provider.riskWarning ? (
        <Alert severity="warning" sx={{ mt: 0.25 }}>
          {provider.riskWarning}
        </Alert>
      ) : null}
    </Stack>
  )
})

const ProviderPromptSection = memo(function ProviderPromptSection({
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
  const confirmOnly = activePrompts.every((item) => item.prompt.type === 'confirm')
  return (
    <Box sx={{ mt: 2 }}>
      {confirmOnly ? null : (
        <Typography variant="subtitle2" sx={{ mb: 1 }}>
          {settingsUi.authorizationInput}
        </Typography>
      )}
      <Stack spacing={1.5}>
        {activePrompts.map((item) => (
          <Paper key={item.requestId} variant="outlined" sx={{ p: 2 }}>
            <Typography variant="body2" sx={{ mb: 1.5, whiteSpace: 'pre-line', lineHeight: 1.55 }}>
              {item.prompt.message}
            </Typography>
            {item.prompt.type === 'confirm' ? (
              <Button
                variant="contained"
                color="success"
                fullWidth
                autoFocus
                onClick={() => {
                  void onSubmitPrompt(item.requestId, 'yes')
                }}
                sx={actionButtonSx}
              >
                {providerManagementUi.confirmAndContinue}
              </Button>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  const effectiveValue =
                    item.prompt.type === 'select'
                      ? item.value || item.prompt.options?.[0]?.id || ''
                      : item.value
                  void onSubmitPrompt(item.requestId, effectiveValue)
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
                    autoFocus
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
                  disabled={
                    !(
                      item.prompt.type === 'select'
                        ? item.value || item.prompt.options?.[0]?.id || ''
                        : item.value
                    ).trim()
                  }
                >
                  {formatPromptHint(item.prompt.type)}
                </Button>
              </form>
            )}
          </Paper>
        ))}
      </Stack>
    </Box>
  )
})

const AddProviderDialog = memo(function AddProviderDialog({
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
  onCancelOAuth,
  onSubmitPrompt,
  onUpdatePromptValue
}: AddProviderDialogProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const targetSessionKey = resolveDialogSessionKey(editingCustomProvider, initialProviderId)
  const [wasOpen, setWasOpen] = useState(open)
  const [activeSessionKey, setActiveSessionKey] = useState(targetSessionKey)
  const [openSeq, setOpenSeq] = useState(0)
  const isEditingCustom = Boolean(editingCustomProvider)
  const [step, setStep] = useState<'select' | 'configure' | 'custom'>(() =>
    resolveInitialStep(editingCustomProvider, initialProviderId)
  )
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(initialProviderId)
  const [providerQuery, setProviderQuery] = useState('')
  const [pendingAction, setPendingAction] = useState<PendingAuthAction>(null)
  const [canSubmitCustom, setCanSubmitCustom] = useState(true)
  const providerListRef = useRef<HTMLUListElement>(null)

  if (open && (!wasOpen || targetSessionKey !== activeSessionKey)) {
    setWasOpen(true)
    setActiveSessionKey(targetSessionKey)
    setOpenSeq((seq) => seq + 1)
    setStep(resolveInitialStep(editingCustomProvider, initialProviderId))
    setSelectedProviderId(initialProviderId)
    setProviderQuery('')
    setPendingAction(null)
    setCanSubmitCustom(true)
  } else if (!open && wasOpen) {
    setWasOpen(false)
  }

  const selectedProvider = useMemo(
    () => providers.find((item) => item.providerId === selectedProviderId) ?? null,
    [providers, selectedProviderId]
  )
  const visibleProviders = useMemo(() => {
    void uiLanguage
    return step === 'select' ? filterProviders(providers, providerQuery) : []
  }, [providerQuery, providers, step, uiLanguage])
  const effectiveAction = isProcessing ? pendingAction : null
  const apiKeyLoading =
    isProcessing &&
    (effectiveAction === 'api_key' || (effectiveAction === null && !selectedProvider?.hasOAuth))
  const customLoading = isProcessing && effectiveAction === 'custom'
  const isCustomStep = step === 'custom'

  const focusProviderOption = useCallback((index: number): void => {
    const options = providerListRef.current?.querySelectorAll<HTMLButtonElement>('button')
    options?.[index]?.focus()
  }, [])

  const selectProvider = useCallback(
    (provider: ProviderAuthStatus): void => {
      setSelectedProviderId(provider.providerId)
      setStep('configure')
      setPendingAction(null)
      onSelectProvider(provider)
    },
    [onSelectProvider]
  )

  const handleTriggerOAuth = useCallback(
    (targetProviderId: string, kind: 'oauth' | 'device'): void => {
      setPendingAction(kind)
      void onStartOAuth(targetProviderId)
    },
    [onStartOAuth]
  )

  const handleSubmitKey = useCallback(
    (providerId: string, key: string): void => {
      setPendingAction('api_key')
      void onSubmitApiKey(providerId, key)
    },
    [onSubmitApiKey]
  )

  const handleStartCustomSubmit = useCallback((): void => {
    setPendingAction('custom')
  }, [])

  const handleCustomSubmitFailed = useCallback((): void => {
    setPendingAction(null)
  }, [])

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth={isCustomStep ? 'md' : 'sm'}
      slotProps={{
        paper: {
          sx: {
            borderRadius: 3,
            maxHeight: 'min(640px, calc(100vh - 160px))',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            ...(isCustomStep ? { maxWidth: 680 } : {})
          }
        }
      }}
    >
      <DialogTitle
        component="div"
        sx={{
          px: 3,
          pt: 3,
          pb: 1.5,
          flexShrink: 0,
          ...(isCustomStep ? { borderBottom: 1, borderColor: 'divider' } : {})
        }}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <CheckCircleIcon />
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            {isEditingCustom
              ? settingsUi.editCustomProviderTitle
              : isCustomStep
                ? settingsUi.customLocalProviderTitle
                : settingsUi.addProvider}
          </Typography>
        </Stack>
        {isCustomStep ? (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
            {settingsUi.customLocalProviderSubtitle}
          </Typography>
        ) : null}
      </DialogTitle>

      <DialogContent
        sx={{
          px: 3,
          '&.MuiDialogContent-root': {
            pt: isCustomStep ? 2 : 1.5
          },
          pb: isCustomStep ? 3 : 1.5,
          flex: 1,
          minHeight: 0,
          overflowY: 'auto'
        }}
      >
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
                autoFocus={open}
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
            <ProviderSelectionList
              visibleProviders={visibleProviders}
              listRef={providerListRef}
              onSelectProvider={selectProvider}
              onFocusOption={focusProviderOption}
            />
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
          <CustomProviderForm
            key={`${openSeq}:${activeSessionKey}`}
            editingCustomProvider={editingCustomProvider}
            onStartSubmit={handleStartCustomSubmit}
            onSubmitFailed={handleCustomSubmitFailed}
            onSaveCustomProvider={onSaveCustomProvider}
            onCanSubmitChange={setCanSubmitCustom}
          />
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

            {providerHint && !isProcessing ? (
              <Alert severity="info" sx={{ mb: 2 }}>
                {providerHint}
              </Alert>
            ) : null}

            <Typography variant="subtitle2">{settingsUi.oAuthLogin}</Typography>
            <ProviderOAuthSection
              provider={selectedProvider}
              isProcessing={isProcessing}
              hasActivePrompts={activePrompts.length > 0}
              confirmOnlyPrompts={
                activePrompts.length > 0 &&
                activePrompts.every((item) => item.prompt.type === 'confirm')
              }
              providerHint={providerHint}
              activeAction={effectiveAction}
              onTriggerOAuth={handleTriggerOAuth}
              onCancelOAuth={
                onCancelOAuth
                  ? () => {
                      setPendingAction(null)
                      onCancelOAuth()
                    }
                  : undefined
              }
            />

            <ProviderPromptSection
              activePrompts={activePrompts}
              onSubmitPrompt={onSubmitPrompt}
              onUpdatePromptValue={onUpdatePromptValue}
            />

            {selectedProvider.hasApiKey || !selectedProvider.hasOAuth ? (
              <>
                <Typography variant="subtitle2" sx={{ mt: 2 }}>
                  API Key
                </Typography>
                {selectedProvider.hasApiKey ? (
                  <ProviderApiKeyForm
                    key={`${openSeq}:${selectedProvider.providerId}`}
                    providerId={selectedProvider.providerId}
                    isProcessing={isProcessing}
                    apiKeyLoading={apiKeyLoading}
                    onSubmitKey={handleSubmitKey}
                  />
                ) : (
                  <Alert severity="warning" sx={{ mt: 1 }}>
                    {settingsUi.aPIKeysAreNotEnabledForThisProvider}
                  </Alert>
                )}
              </>
            ) : null}
          </Box>
        ) : null}
      </DialogContent>

      <DialogActions
        sx={{
          px: 3,
          py: isCustomStep ? 2 : 1.5,
          flexShrink: 0,
          ...(isCustomStep ? { borderTop: 1, borderColor: 'divider' } : {})
        }}
      >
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
        {isCustomStep && onSaveCustomProvider ? (
          <Button
            type="submit"
            form={CUSTOM_PROVIDER_FORM_ID}
            variant="contained"
            disabled={isProcessing || !canSubmitCustom}
            sx={footerButtonSx}
          >
            {customLoading ? (
              <CircularProgress size={16} color="inherit" />
            ) : isEditingCustom ? (
              settingsUi.saveChanges
            ) : (
              settingsUi.saveCustomProvider
            )}
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  )
})

export default AddProviderDialog
