import { useEffect, useRef } from 'react'

export type AppSnackbarSeverity = 'error' | 'info' | 'success' | 'warning'

export type AppSnackbarAction = {
  label: string
  onClick: () => void
}

export type AppSnackbarOptions = {
  persistent?: boolean
  action?: AppSnackbarAction
}

export type AppSnackbarHandler = (
  message: string,
  severity?: AppSnackbarSeverity,
  options?: AppSnackbarOptions
) => void

type PendingAppSnackbar = {
  message: string
  severity: AppSnackbarSeverity
  options?: AppSnackbarOptions
}

const MAX_PENDING_SNACKBARS = 5

let activeHandler: AppSnackbarHandler | null = null
let pendingQueue: PendingAppSnackbar[] = []

export function registerAppSnackbarHandler(handler: AppSnackbarHandler): () => void {
  activeHandler = handler
  if (pendingQueue.length > 0) {
    const queued = pendingQueue
    pendingQueue = []
    for (const item of queued) {
      handler(item.message, item.severity, item.options)
    }
  }
  return () => {
    if (activeHandler === handler) {
      activeHandler = null
    }
  }
}

export function showAppSnackbar(
  message: string,
  severity: AppSnackbarSeverity = 'error',
  options?: AppSnackbarOptions
): void {
  const normalized = message.trim()
  if (!normalized) return
  if (activeHandler) {
    activeHandler(normalized, severity, options)
    return
  }
  if (pendingQueue.length >= MAX_PENDING_SNACKBARS) {
    pendingQueue.shift()
  }
  pendingQueue.push({ message: normalized, severity, options })
}

export function clearPendingAppSnackbars(): void {
  pendingQueue = []
}

export function useAppSnackbarMessage(
  message: string | null | undefined,
  severity: AppSnackbarSeverity = 'error',
  onConsume?: () => void
): void {
  const lastShownRef = useRef<string | null>(null)
  const onConsumeRef = useRef(onConsume)

  useEffect(() => {
    onConsumeRef.current = onConsume
  }, [onConsume])

  useEffect(() => {
    const normalized = message?.trim() ?? ''
    if (!normalized) {
      lastShownRef.current = null
      return
    }
    if (lastShownRef.current === normalized) return
    lastShownRef.current = normalized
    showAppSnackbar(normalized, severity)
    onConsumeRef.current?.()
  }, [message, severity])
}
