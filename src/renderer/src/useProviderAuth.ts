import { MODEL_AVAILABILITY_CHANGED } from './lib/modelAvailabilityEvents'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  defaultLocalProviderConfig,
  type CustomProviderConfigInput
} from '../../shared/customProviderTypes'
import type { ActiveAuthPrompt, AuthInteractionEvent, ProviderAuthStatus } from './types'
import { formatUserFacingError } from './lib/userFacingError'
import type { AuthEvent } from './lib/authTypes'
import { useUiLanguage } from './lib/i18n'
import { settingsUi } from './features/settings/lib/settingsUi'

function canonicalAuthProviderId(providerId: string): string {
  return providerId === 'openai-codex-device' ? 'openai-codex' : providerId
}

function providerHintText(event: AuthEvent | null): string {
  if (!event) return ''
  switch (event.type) {
    case 'auth_url':
      return event.instructions
        ? `${event.instructions} · ${settingsUi.providerAuth.authorizationUrl(event.url)}`
        : settingsUi.providerAuth.authorizationUrl(event.url)
    case 'device_code':
      return settingsUi.providerAuth.deviceCode(event.userCode)
    case 'info':
    case 'progress':
      return event.message
    default:
      return settingsUi.providerAuth.hintReceived
  }
}

export type ProviderAuthState = {
  providerStatuses: ProviderAuthStatus[]
  activePrompts: ActiveAuthPrompt[]
  providerHints: Record<string, string>
  isProviderDialogOpen: boolean
  providerDialogProviderId: string | null
  refreshAuthStatuses: () => Promise<void>
  openProviderDialog: (providerId?: string | null) => void
  closeProviderDialog: () => void
  setProviderDialogProviderId: (providerId: string | null) => void
  submitProviderApiKey: (providerId: string, key: string) => Promise<void>
  saveCustomProvider: (input: CustomProviderConfigInput) => Promise<void>
  submitProviderOAuth: (providerId: string) => Promise<void>
  cancelProviderOAuth: () => void
  logoutProvider: (providerId: string) => Promise<void>
  onSubmitAuthPrompt: (requestId: string, value: string) => Promise<void>
  onUpdatePromptValue: (requestId: string, value: string) => void
  /**
   * Feeds a raw `onAuthInteraction` IPC event into provider state. Returns true when the
   * caller should also surface the Settings dialog (a cross-domain concern this hook
   * doesn't own).
   */
  handleAuthInteractionEvent: (event: AuthInteractionEvent) => boolean
}

export function useProviderAuth(
  setIsBusy: (busy: boolean) => void,
  notify: (message: string, severity: 'success' | 'error') => void
): ProviderAuthState {
  useUiLanguage()
  const [providerStatuses, setProviderStatuses] = useState<ProviderAuthStatus[]>([])
  const [activePrompts, setActivePrompts] = useState<ActiveAuthPrompt[]>([])
  const [providerHintEvents, setProviderHintEvents] = useState<Record<string, AuthEvent | null>>({})
  const [isProviderDialogOpen, setIsProviderDialogOpen] = useState(false)
  const [providerDialogProviderId, setSelectedProvider] = useState<string | null>(null)
  const activeOAuth = useRef<{
    id: string
    loginProviderId: string
    targetProviderId: string
  } | null>(null)

  const authStatusSeqRef = useRef(0)

  const loadAuthStatuses = useCallback(async (): Promise<void> => {
    const seq = ++authStatusSeqRef.current
    const data = await window.api.getAuthStatus()
    if (seq !== authStatusSeqRef.current) return
    setProviderStatuses(data)
    window.dispatchEvent(new Event(MODEL_AVAILABILITY_CHANGED))
  }, [])

  const refreshAuthStatuses = useCallback(async (): Promise<void> => {
    const seq = ++authStatusSeqRef.current
    const data =
      typeof window.api.refreshAuthStatus === 'function'
        ? await window.api.refreshAuthStatus()
        : await window.api.getAuthStatus()
    if (seq !== authStatusSeqRef.current) return
    setProviderStatuses(data)
    window.dispatchEvent(new Event(MODEL_AVAILABILITY_CHANGED))
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadAuthStatuses().catch(() => {
        // Keep the initial state; subsequent refreshes or credential changes will retry.
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [loadAuthStatuses])

  useEffect(
    () =>
      window.api.onCredentialsChanged(() => {
        void loadAuthStatuses().catch(() => {
          // Keep the last known provider state; the next refresh will retry.
        })
      }),
    [loadAuthStatuses]
  )

  const cancelOAuth = useCallback((): void => {
    const attempt = activeOAuth.current
    if (!attempt) return
    activeOAuth.current = null
    setIsBusy(false)
    setActivePrompts([])
    setProviderHintEvents((prev) => ({ ...prev, [attempt.targetProviderId]: null }))
    void window.api.cancelProviderOAuth(attempt.id).catch(() => undefined)
  }, [setIsBusy])

  const setProviderDialogProviderId = useCallback(
    (providerId: string | null): void => {
      if (activeOAuth.current?.targetProviderId !== providerId) cancelOAuth()
      setSelectedProvider(providerId)
    },
    [cancelOAuth]
  )

  const openProviderDialog = useCallback(
    (providerId: string | null = null): void => {
      setProviderDialogProviderId(providerId)
      setIsProviderDialogOpen(true)
    },
    [setProviderDialogProviderId]
  )

  const closeProviderDialog = useCallback((): void => {
    cancelOAuth()
    setIsProviderDialogOpen(false)
    setSelectedProvider(null)
  }, [cancelOAuth])

  const submitProviderApiKey = useCallback(
    async (providerId: string, key: string): Promise<void> => {
      if (activeOAuth.current || !key.trim()) {
        return
      }
      setIsBusy(true)
      try {
        const next = await window.api.loginApiKey(providerId, key)
        authStatusSeqRef.current += 1
        setProviderStatuses(next)
        window.dispatchEvent(new Event(MODEL_AVAILABILITY_CHANGED))
        setProviderHintEvents((prev) => ({ ...prev, [providerId]: null }))
        setIsProviderDialogOpen(false)
        notify(settingsUi.providerAuth.apiKeySaved, 'success')
      } catch (error) {
        notify(
          settingsUi.providerAuth.apiKeySaveFailed(
            formatUserFacingError(error, settingsUi.providerAuth.retry, { domain: 'provider' })
          ),
          'error'
        )
      } finally {
        setIsBusy(false)
      }
    },
    [notify, setIsBusy]
  )

  const saveCustomProvider = useCallback(
    async (input: CustomProviderConfigInput): Promise<void> => {
      if (activeOAuth.current) return
      setIsBusy(true)
      try {
        const next = await window.api.saveCustomProvider(input)
        authStatusSeqRef.current += 1
        setProviderStatuses(next)
        window.dispatchEvent(new Event(MODEL_AVAILABILITY_CHANGED))
        setIsProviderDialogOpen(false)
        setSelectedProvider(null)
        notify(settingsUi.providerAuth.customProviderSaved, 'success')
      } catch (error) {
        notify(
          settingsUi.providerAuth.customProviderSaveFailed(
            formatUserFacingError(error, settingsUi.providerAuth.retry, { domain: 'provider' })
          ),
          'error'
        )
        throw error
      } finally {
        setIsBusy(false)
      }
    },
    [notify, setIsBusy]
  )

  const submitProviderOAuth = useCallback(
    async (providerId: string): Promise<void> => {
      if (activeOAuth.current) return
      const targetProviderId = canonicalAuthProviderId(providerId)
      const attempt = { id: crypto.randomUUID(), loginProviderId: providerId, targetProviderId }
      activeOAuth.current = attempt
      setIsBusy(true)
      try {
        const next = await window.api.loginOAuth(providerId, attempt.id)
        if (activeOAuth.current !== attempt) return
        authStatusSeqRef.current += 1
        setProviderStatuses(next)
        window.dispatchEvent(new Event(MODEL_AVAILABILITY_CHANGED))
        setIsProviderDialogOpen(false)
        notify(settingsUi.providerAuth.loginSucceeded, 'success')
      } catch (error) {
        if (activeOAuth.current !== attempt) return
        const raw = error instanceof Error ? error.message : String(error ?? '')
        if (
          /Authorization timed out|Device flow timed out|TimeoutError|aborted due to timeout/i.test(
            raw
          )
        ) {
          notify(settingsUi.providerAuth.loginTimedOut, 'error')
        } else if (/access_denied|Sign-in canceled/i.test(raw)) {
          notify(settingsUi.providerAuth.loginCanceledInBrowser, 'error')
        } else {
          notify(
            settingsUi.providerAuth.loginFailed(
              formatUserFacingError(error, settingsUi.providerAuth.retry, { domain: 'provider' })
            ),
            'error'
          )
        }
      } finally {
        if (activeOAuth.current === attempt) {
          activeOAuth.current = null
          setActivePrompts([])
          setProviderHintEvents((prev) => ({ ...prev, [targetProviderId]: null }))
          setIsBusy(false)
        }
      }
    },
    [notify, setIsBusy]
  )

  const logoutProvider = useCallback(
    async (providerId: string): Promise<void> => {
      const target = providerStatuses.find((item) => item.providerId === providerId)
      const isCustomOrLocal = Boolean(
        target?.customConfig || defaultLocalProviderConfig(providerId)
      )
      try {
        await window.api.logout(providerId)
        await loadAuthStatuses()
        setProviderHintEvents((prev) => ({ ...prev, [providerId]: null }))
        notify(
          isCustomOrLocal ? settingsUi.providerAuth.removed : settingsUi.providerAuth.loggedOut,
          'success'
        )
      } catch (error) {
        notify(
          settingsUi.providerAuth.logoutFailed(
            formatUserFacingError(error, settingsUi.providerAuth.retry, { domain: 'provider' })
          ),
          'error'
        )
      }
    },
    [loadAuthStatuses, notify, providerStatuses]
  )

  const onSubmitAuthPrompt = useCallback(
    async (requestId: string, value: string): Promise<void> => {
      if (!value.trim()) return
      await window.api.submitAuthInteraction(requestId, value)
      setActivePrompts((prev) => prev.filter((item) => item.requestId !== requestId))
    },
    []
  )

  const onUpdatePromptValue = useCallback((requestId: string, value: string): void => {
    setActivePrompts((prev) =>
      prev.map((prompt) => (prompt.requestId === requestId ? { ...prompt, value } : prompt))
    )
  }, [])

  const handleAuthInteractionEvent = useCallback((event: AuthInteractionEvent): boolean => {
    const attempt = activeOAuth.current
    if (
      !attempt ||
      attempt.id !== event.attemptId ||
      (event.providerId !== attempt.loginProviderId &&
        event.providerId !== attempt.targetProviderId)
    ) {
      return false
    }
    const targetProviderId = attempt.targetProviderId
    if (event.type === 'prompt') {
      setActivePrompts((prev) => {
        const exists = prev.some((item) => item.requestId === event.requestId)
        if (exists) {
          return prev.map((item) =>
            item.requestId === event.requestId
              ? {
                  ...item,
                  prompt: event.prompt,
                  value: item.value
                }
              : item
          )
        }

        return [
          ...prev,
          {
            requestId: event.requestId,
            providerId: targetProviderId,
            prompt: event.prompt,
            value: ''
          }
        ]
      })

      setSelectedProvider(targetProviderId)
      setIsProviderDialogOpen(true)
      return true
    }

    setProviderHintEvents((prev) => ({
      ...prev,
      [targetProviderId]: event.event
    }))

    setSelectedProvider(targetProviderId)
    if (
      event.event.type === 'progress' ||
      event.event.type === 'auth_url' ||
      event.event.type === 'device_code'
    ) {
      setIsProviderDialogOpen(true)
    }
    return false
  }, [])

  const providerHints = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(providerHintEvents).map(([id, event]) => [id, providerHintText(event)])
      ),
    [providerHintEvents]
  )

  return {
    providerStatuses,
    activePrompts,
    providerHints,
    isProviderDialogOpen,
    providerDialogProviderId,
    refreshAuthStatuses,
    openProviderDialog,
    closeProviderDialog,
    setProviderDialogProviderId,
    submitProviderApiKey,
    saveCustomProvider,
    submitProviderOAuth,
    cancelProviderOAuth: cancelOAuth,
    logoutProvider,
    onSubmitAuthPrompt,
    onUpdatePromptValue,
    handleAuthInteractionEvent
  }
}
