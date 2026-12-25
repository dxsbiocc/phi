import { useCallback, useEffect, useState } from 'react'
import { appCopy } from '../appCopy'
import type { EnvironmentSnapshot, EnvironmentToolId, RendererApi } from '../../types'

type EnvironmentApi = Pick<
  RendererApi,
  'getEnvironment' | 'redetectEnvironment' | 'setEnvironmentToolPath' | 'dismissEnvironmentSummary'
>

export function useEnvironmentSettings(
  api: EnvironmentApi,
  setShowSummary: (show: boolean) => void,
  notifyError: (error: unknown, fallback: string) => void
): {
  environmentSnapshot: EnvironmentSnapshot | null
  isLoadingEnvironment: boolean
  isRedetectingEnvironment: boolean
  onRedetectEnvironment: () => Promise<void>
  onSetEnvironmentToolPath: (toolId: EnvironmentToolId, path: string | null) => Promise<void>
  onDismissEnvironmentSummary: () => Promise<void>
} {
  const [environmentSnapshot, setEnvironmentSnapshot] = useState<EnvironmentSnapshot | null>(null)
  const [isLoadingEnvironment, setIsLoadingEnvironment] = useState(true)
  const [isRedetectingEnvironment, setIsRedetectingEnvironment] = useState(false)
  useEffect(() => {
    let cancelled = false
    const run = (): void => {
      if (cancelled) return
      void api
        .getEnvironment()
        .then((result) => {
          if (cancelled) return
          setEnvironmentSnapshot(result.snapshot)
        })
        .catch(() => {
          // Silent background detection never interrupts startup with a toast;
          // users can view status or trigger manual re-detection in Settings.
        })
        .finally(() => {
          if (!cancelled) setIsLoadingEnvironment(false)
        })
    }
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(run, { timeout: 800 })
      return () => {
        cancelled = true
        window.cancelIdleCallback(handle)
      }
    }
    const timer = setTimeout(run, 120)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [api])
  const onRedetectEnvironment = useCallback(async (): Promise<void> => {
    setIsRedetectingEnvironment(true)
    try {
      setEnvironmentSnapshot(await api.redetectEnvironment())
    } catch (error) {
      notifyError(error, appCopy.detectEnvironmentFailed)
    } finally {
      setIsRedetectingEnvironment(false)
    }
  }, [api, notifyError])
  const onSetEnvironmentToolPath = useCallback(
    async (toolId: EnvironmentToolId, path: string | null): Promise<void> => {
      setEnvironmentSnapshot(await api.setEnvironmentToolPath(toolId, path))
    },
    [api]
  )
  const onDismissEnvironmentSummary = useCallback(async (): Promise<void> => {
    setShowSummary(false)
    try {
      setEnvironmentSnapshot(await api.dismissEnvironmentSummary())
    } catch (error) {
      notifyError(error, appCopy.dismissEnvironmentFailed)
    }
  }, [api, notifyError, setShowSummary])
  return {
    environmentSnapshot,
    isLoadingEnvironment,
    isRedetectingEnvironment,
    onRedetectEnvironment,
    onSetEnvironmentToolPath,
    onDismissEnvironmentSummary
  }
}
