import { useSyncExternalStore } from 'react'
import type { SnackbarNotice } from '../components/AppSnackbarCard'
import { archiveSystemNoticeMessage } from '../features/messages/hooks/useMessages'

let nextSnackbarSeq = 0
let currentSnackbarNotice: SnackbarNotice | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function subscribeAppSnackbarNotice(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getAppSnackbarNotice(): SnackbarNotice | null {
  return currentSnackbarNotice
}

export function useAppSnackbarNotice(): SnackbarNotice | null {
  return useSyncExternalStore(
    subscribeAppSnackbarNotice,
    getAppSnackbarNotice,
    getAppSnackbarNotice
  )
}

export function publishAppSnackbarNotice(
  message: string,
  severity: SnackbarNotice['severity'] = 'error',
  options?: Pick<SnackbarNotice, 'persistent' | 'action'>
): void {
  if (!message) return
  nextSnackbarSeq += 1
  const next: SnackbarNotice = {
    id: nextSnackbarSeq,
    message,
    severity,
    persistent: options?.persistent,
    action: options?.action
  }
  archiveSystemNoticeMessage({
    id: `toast:${next.id}`,
    severity: next.severity,
    message: next.message,
    markAsRead: next.severity !== 'error' && next.severity !== 'warning'
  })
  currentSnackbarNotice = next
  emitChange()
}

export function dismissAppSnackbarNotice(): void {
  if (currentSnackbarNotice === null) return
  currentSnackbarNotice = null
  emitChange()
}
