export type AppShortcutAction = 'new-chat' | 'open-search' | 'focus-primary-input' | 'close-dialogs'

type ShortcutLikeEvent = {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
  defaultPrevented?: boolean
  target?: EventTarget | null
}

export function getAppShortcutAction(event: ShortcutLikeEvent): AppShortcutAction | null {
  if (event.isComposing || event.defaultPrevented) return null

  if (event.key === 'Escape') return 'close-dialogs'

  const hasCommandModifier = Boolean(event.metaKey || event.ctrlKey)
  if (!hasCommandModifier || event.altKey) return null

  const key = event.key.toLowerCase()
  if (key === 'n' && !event.shiftKey) return 'new-chat'
  if (key === 'k' && !event.shiftKey) return 'open-search'

  return null
}
