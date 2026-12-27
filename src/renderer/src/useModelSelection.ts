import { MODEL_AVAILABILITY_CHANGED } from './lib/modelAvailabilityEvents'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  REMOTE_SELECTION_BUSY_CODE,
  type ModelSelectionScope
} from '../../shared/modelSelectionScope'
import type { ModelOption, ProviderAuthStatus, ThinkingLevel } from './types'
import { appCopy } from './lib/appCopy'

const defaultSessionKey = (): string => ''
const defaultSelectionScope = (): ModelSelectionScope => 'session'
const defaultIsRemoteTarget = (): boolean => false

type PendingSelections = {
  sessionKey: string
  scope: ModelSelectionScope
  confirmedModel: ModelOption | null
  confirmedThinking: ThinkingLevel
  confirmedModelRequest: number
  confirmedThinkingRequest: number
  pending: number
}

export function localizeModelSelectionError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes(REMOTE_SELECTION_BUSY_CODE)
    ? new Error(appCopy.remoteSelectionRequiresIdleSession)
    : error
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  )
}

export function pickDefaultModelOption(models: readonly ModelOption[]): ModelOption | null {
  if (models.length === 0) return null
  const nonCursor = models.filter((model) => model.providerId !== 'cursor')
  const cursor = models.filter((model) => model.providerId === 'cursor')
  for (const group of [nonCursor, cursor]) {
    const providerDefault = group.find((model) => model.isProviderDefault)
    if (providerDefault) return providerDefault
    const recommended = group.find((model) => model.isRecommended)
    if (recommended) return recommended
    if (group[0]) return group[0]
  }
  return models[0] ?? null
}

export function modelOptionFromSelection(
  selection: { providerId: string; modelId: string } | null,
  available: ModelOption[]
): ModelOption | null {
  if (!selection) return null
  return (
    available.find(
      (item) => item.providerId === selection.providerId && item.modelId === selection.modelId
    ) ?? {
      ...selection,
      get name() {
        return appCopy.unavailableModel(`${selection.providerId}/${selection.modelId}`)
      },
      thinkingLevels: []
    }
  )
}

export type ModelSelectionState = {
  models: ModelOption[]
  availableModels: ModelOption[]
  isModelStateReady: boolean
  selectedModel: ModelOption | null
  savedSelectedModel: ModelOption | null
  setSelectedModel: (
    model: ModelOption | null | ((prev: ModelOption | null) => ModelOption | null)
  ) => void
  thinkingLevel: ThinkingLevel
  setThinkingLevel: (level: ThinkingLevel) => void
  onSelectModel: (model: ModelOption | null) => Promise<void>
  onSelectThinkingLevel: (level: ThinkingLevel) => Promise<void>
}

export function useModelSelection(
  providerStatuses: ProviderAuthStatus[],
  showSnackbarError: (error: unknown, fallback: string) => void,
  getSessionKey: () => string = defaultSessionKey,
  getSelectionScope: () => ModelSelectionScope = defaultSelectionScope,
  getIsRemoteTarget: () => boolean = defaultIsRemoteTarget
): ModelSelectionState {
  const [models, setModels] = useState<ModelOption[]>([])
  const [isModelStateReady, setIsModelStateReady] = useState(false)
  const [selectedModel, setSelectedModel] = useState<ModelOption | null>(null)
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('high')
  const modelRequestRef = useRef(0)
  const thinkingRequestRef = useRef(0)
  const selectionReadRef = useRef(0)
  const catalogRequestRef = useRef(0)
  const pendingSelectionsRef = useRef<PendingSelections | null>(null)
  const isRemoteTarget = getIsRemoteTarget()

  useEffect(() => {
    const sessionKey = getSessionKey()
    const scope = getSelectionScope()
    const remoteTarget = getIsRemoteTarget()
    const catalogRequest = ++catalogRequestRef.current
    const modelRequest = modelRequestRef.current
    const thinkingRequest = thinkingRequestRef.current
    let disposed = false
    void (async () => {
      setIsModelStateReady(false)
      try {
        const [available, selected, level] = await Promise.all([
          window.api.listModels(),
          window.api.getSelectedModel(scope),
          window.api.getThinkingLevel(scope)
        ])
        if (disposed) return
        if (catalogRequest === catalogRequestRef.current) setModels(available)
        if (
          sessionKey === getSessionKey() &&
          modelRequest === modelRequestRef.current &&
          thinkingRequest === thinkingRequestRef.current
        ) {
          const compatible = remoteTarget
            ? available.filter((model) => model.cursorRichRoutes !== true)
            : available
          setSelectedModel(modelOptionFromSelection(selected, compatible))
          if (isThinkingLevel(level)) setThinkingLevel(level)
        }
      } catch {
        // 模型列表加载失败不阻塞聊天；发送时会给出明确错误
      } finally {
        if (!disposed) setIsModelStateReady(true)
      }
    })()
    return () => {
      disposed = true
    }
  }, [getIsRemoteTarget, getSelectionScope, getSessionKey])

  useEffect(() => {
    let active = true
    const refresh = (): void => {
      const request = ++catalogRequestRef.current
      void window.api
        .listModels()
        .then((available) => {
          if (active && request === catalogRequestRef.current) setModels(available)
        })
        .catch(() => {
          // Preserve the current selection and last known catalog on discovery failure.
        })
    }
    window.addEventListener(MODEL_AVAILABILITY_CHANGED, refresh)
    return () => {
      active = false
      window.removeEventListener(MODEL_AVAILABILITY_CHANGED, refresh)
    }
  }, [])

  const selectableModels = useMemo(
    () => (isRemoteTarget ? models.filter((model) => model.cursorRichRoutes !== true) : models),
    [isRemoteTarget, models]
  )

  const availableModels = useMemo(() => {
    const configuredIds = new Set(
      providerStatuses
        .filter((provider) => provider.configured)
        .map((provider) => provider.providerId)
    )
    return selectableModels.filter((model) => configuredIds.has(model.providerId))
  }, [selectableModels, providerStatuses])

  const effectiveSelectedModel = useMemo(() => {
    if (!selectedModel) return pickDefaultModelOption(availableModels)
    return (
      selectableModels.find(
        (item) =>
          item.providerId === selectedModel.providerId && item.modelId === selectedModel.modelId
      ) ?? selectedModel
    )
  }, [availableModels, selectableModels, selectedModel])

  const beginSelection = useCallback(
    (sessionKey: string, scope: ModelSelectionScope): PendingSelections => {
      const pending =
        pendingSelectionsRef.current?.sessionKey === sessionKey &&
        pendingSelectionsRef.current.scope === scope &&
        pendingSelectionsRef.current.pending > 0
          ? pendingSelectionsRef.current
          : {
              sessionKey,
              scope,
              confirmedModel: effectiveSelectedModel,
              confirmedThinking: thinkingLevel,
              confirmedModelRequest: 0,
              confirmedThinkingRequest: 0,
              pending: 0
            }
      pendingSelectionsRef.current = pending
      pending.pending += 1
      return pending
    },
    [effectiveSelectedModel, thinkingLevel]
  )

  const finishSelection = useCallback(
    async (pending: PendingSelections): Promise<void> => {
      pending.pending -= 1
      if (pending.pending > 0 || pending.sessionKey !== getSessionKey()) return
      const request = ++selectionReadRef.current
      const modelRequest = modelRequestRef.current
      const thinkingRequest = thinkingRequestRef.current
      const [selected, level] = await Promise.allSettled([
        Promise.resolve().then(() => window.api.getSelectedModel(pending.scope)),
        Promise.resolve().then(() => window.api.getThinkingLevel(pending.scope))
      ])
      if (
        pending.sessionKey !== getSessionKey() ||
        request !== selectionReadRef.current ||
        modelRequest !== modelRequestRef.current ||
        thinkingRequest !== thinkingRequestRef.current
      ) {
        return
      }
      // A newer busy rejection can settle before the earlier accepted change.
      // Reconcile only after the whole group settles, including older successes.
      setSelectedModel(
        selected.status === 'fulfilled'
          ? modelOptionFromSelection(selected.value, selectableModels)
          : pending.confirmedModel
      )
      setThinkingLevel(
        level.status === 'fulfilled' && isThinkingLevel(level.value)
          ? level.value
          : pending.confirmedThinking
      )
    },
    [getSessionKey, selectableModels]
  )

  const onSelectModel = useCallback(
    async (model: ModelOption | null): Promise<void> => {
      const sessionKey = getSessionKey()
      const scope = getSelectionScope()
      const request = ++modelRequestRef.current
      const isCurrent = (): boolean =>
        sessionKey === getSessionKey() && request === modelRequestRef.current
      const pending = beginSelection(sessionKey, scope)
      setSelectedModel(model)
      try {
        await window.api.selectModel(model?.providerId ?? null, model?.modelId ?? null, scope)
        if (request > pending.confirmedModelRequest) {
          pending.confirmedModel = model
          pending.confirmedModelRequest = request
        }
      } catch (error) {
        if (!isCurrent()) return
        setSelectedModel(pending.confirmedModel)
        showSnackbarError(localizeModelSelectionError(error), appCopy.switchModelFailed)
      } finally {
        // A refresh failure does not turn an accepted switch into a failure.
        await finishSelection(pending)
      }
    },
    [beginSelection, finishSelection, getSelectionScope, getSessionKey, showSnackbarError]
  )

  const onSelectThinkingLevel = useCallback(
    async (level: ThinkingLevel): Promise<void> => {
      const sessionKey = getSessionKey()
      const scope = getSelectionScope()
      const request = ++thinkingRequestRef.current
      const isCurrent = (): boolean =>
        sessionKey === getSessionKey() && request === thinkingRequestRef.current
      const pending = beginSelection(sessionKey, scope)
      setThinkingLevel(level)
      try {
        await window.api.selectThinkingLevel(level, scope)
        if (request > pending.confirmedThinkingRequest) {
          pending.confirmedThinking = level
          pending.confirmedThinkingRequest = request
        }
      } catch (error) {
        if (!isCurrent()) return
        setThinkingLevel(pending.confirmedThinking)
        showSnackbarError(localizeModelSelectionError(error), appCopy.switchThinkingFailed)
      } finally {
        await finishSelection(pending)
      }
    },
    [beginSelection, finishSelection, getSelectionScope, getSessionKey, showSnackbarError]
  )

  return {
    models,
    availableModels,
    isModelStateReady,
    selectedModel: effectiveSelectedModel,
    savedSelectedModel: selectedModel,
    setSelectedModel,
    thinkingLevel,
    setThinkingLevel,
    onSelectModel,
    onSelectThinkingLevel
  }
}
