import * as electron from 'electron'
import type { BrowserWindow, WebContents } from 'electron'

interface FocusableWindowLike {
  isDestroyed?: () => boolean
  isMinimized?: () => boolean
  restore?: () => void
  show?: () => void
  focus?: () => void
}

export interface FocusAuthWindowTarget {
  window?: FocusableWindowLike | BrowserWindow | null
  sender?: WebContents
}

interface BrowserWindowLookup {
  fromWebContents?: (sender: WebContents) => FocusableWindowLike | null
  getFocusedWindow?: () => FocusableWindowLike | null
  getAllWindows?: () => FocusableWindowLike[]
}

function resolveCandidateWindow(target: FocusAuthWindowTarget): FocusableWindowLike | null {
  if (target.window) return target.window
  const ctor = electron.BrowserWindow as BrowserWindowLookup | undefined
  if (!ctor) return null
  if (target.sender && typeof ctor.fromWebContents === 'function') {
    const matched = ctor.fromWebContents(target.sender)
    if (matched) return matched
  }
  const focused = ctor.getFocusedWindow?.()
  if (focused) return focused
  const windows = ctor.getAllWindows?.() ?? []
  return windows.find((win) => !win.isDestroyed?.()) ?? null
}

function activateMacApplication(): void {
  if (process.platform !== 'darwin') return
  const appLike = (electron as { app?: { focus?: (options?: { steal?: boolean }) => void } }).app
  appLike?.focus?.({ steal: true })
}

/**
 * Best-effort activation of the Phi desktop window after an external browser OAuth
 * flow succeeds, so the user does not have to manually switch back from the browser.
 */
export function focusAuthWindow(target: FocusAuthWindowTarget = {}): void {
  try {
    const candidate = resolveCandidateWindow(target)
    if (!candidate || candidate.isDestroyed?.()) return
    if (candidate.isMinimized?.()) candidate.restore?.()
    candidate.show?.()
    activateMacApplication()
    candidate.focus?.()
  } catch {
    // Window focus is a UX enhancement and must never fail a completed login.
  }
}
