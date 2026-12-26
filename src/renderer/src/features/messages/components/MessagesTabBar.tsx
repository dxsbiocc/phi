import { memo, useCallback, useId, useMemo, useRef } from 'react'
import { Box } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { motion, useReducedMotion } from 'motion/react'

import type { MessageTab } from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'

const INSTANT_TRANSITION = { duration: 0 } as const
const SPRING_TRANSITION = { type: 'spring', stiffness: 420, damping: 34 } as const
const TAB_NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'])
const TAB_ORDER: readonly MessageTab[] = ['all', 'unread', 'read']

const TAB_BAR_OUTER_SX = { px: 1.5, pt: 1.25, pb: 0.75, flexShrink: 0 } as const

const TAB_LIST_SX: SxProps<Theme> = (theme) => ({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  width: '100%',
  p: '3px',
  borderRadius: '10px',
  bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.08 : 0.055)
})

const TAB_BUTTON_BASE_SX = {
  position: 'relative',
  flex: 1,
  minWidth: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  px: 0.75,
  py: 0.7,
  border: 0,
  borderRadius: '8px',
  bgcolor: 'transparent',
  fontFamily: 'inherit',
  fontSize: '0.78rem',
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  outline: 'none',
  transition: 'color 140ms ease',
  '&:hover': { color: 'text.primary' },
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -1 }
} as const

const TAB_BUTTON_SELECTED_SX = {
  ...TAB_BUTTON_BASE_SX,
  color: 'text.primary',
  fontWeight: 600
} as const

const TAB_BUTTON_IDLE_SX = {
  ...TAB_BUTTON_BASE_SX,
  color: 'text.secondary',
  fontWeight: 500
} as const

const TAB_ACTIVE_PILL_SX: SxProps<Theme> = (theme) => ({
  position: 'absolute',
  inset: 0,
  borderRadius: '8px',
  bgcolor: alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.72 : 0.82),
  boxShadow:
    theme.palette.mode === 'dark'
      ? '0 1px 2px rgba(0, 0, 0, 0.35)'
      : '0 1px 2px rgba(15, 23, 42, 0.08)'
})

const TAB_LABEL_WRAP_SX = {
  position: 'relative',
  zIndex: 1,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  minWidth: 0
} as const

const TAB_LABEL_TEXT_SX = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  minWidth: 0
} as const

const TAB_COUNT_PILL_BASE_SX = {
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 18,
  height: 18,
  px: 0.6,
  borderRadius: 999,
  fontSize: '0.66rem',
  fontWeight: 600,
  lineHeight: 1,
  fontVariantNumeric: 'tabular-nums',
  transition: 'background-color 140ms ease, color 140ms ease'
} as const

const TAB_COUNT_PILL_ACCENT_SX: SxProps<Theme> = (theme) => ({
  ...TAB_COUNT_PILL_BASE_SX,
  color: theme.palette.primary.main,
  bgcolor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.22 : 0.12)
})

const TAB_COUNT_PILL_IDLE_SX: SxProps<Theme> = (theme) => ({
  ...TAB_COUNT_PILL_BASE_SX,
  color: theme.palette.text.secondary,
  bgcolor: alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.45 : 0.72)
})

interface MessagesTabDescriptor {
  value: MessageTab
  label: string
  count: number
  highlight?: boolean
}

const TabCountPill = memo(function TabCountPill({
  count,
  selected,
  highlight = false
}: {
  count: number
  selected: boolean
  highlight?: boolean
}): React.JSX.Element {
  return (
    <Box
      component="span"
      sx={highlight || selected ? TAB_COUNT_PILL_ACCENT_SX : TAB_COUNT_PILL_IDLE_SX}
    >
      {count}
    </Box>
  )
})

const MessagesTabButton = memo(function MessagesTabButton({
  tab,
  selected,
  pillId,
  reduceMotion,
  onRegisterRef,
  onSelect,
  onKeyDown
}: {
  tab: MessagesTabDescriptor
  selected: boolean
  pillId: string
  reduceMotion: boolean
  onRegisterRef: (tab: MessageTab, node: HTMLButtonElement | null) => void
  onSelect: (tab: MessageTab) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>, current: MessageTab) => void
}): React.JSX.Element {
  const handleRef = useCallback(
    (node: HTMLButtonElement | null) => {
      onRegisterRef(tab.value, node)
    },
    [onRegisterRef, tab.value]
  )
  const handleClick = useCallback(() => {
    onSelect(tab.value)
  }, [onSelect, tab.value])
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      onKeyDown(event, tab.value)
    },
    [onKeyDown, tab.value]
  )

  return (
    <Box
      component="button"
      ref={handleRef}
      id={`messages-tab-${tab.value}`}
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls="messages-tabpanel"
      tabIndex={selected ? 0 : -1}
      data-phi-messages-tab={tab.value}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      sx={selected ? TAB_BUTTON_SELECTED_SX : TAB_BUTTON_IDLE_SX}
    >
      {selected ? (
        <Box
          component={motion.span}
          layoutId={pillId}
          transition={reduceMotion ? INSTANT_TRANSITION : SPRING_TRANSITION}
          sx={TAB_ACTIVE_PILL_SX}
        />
      ) : null}
      <Box component="span" sx={TAB_LABEL_WRAP_SX}>
        <Box component="span" sx={TAB_LABEL_TEXT_SX}>
          {tab.label}
        </Box>
        <TabCountPill count={tab.count} selected={selected} highlight={tab.highlight} />
      </Box>
    </Box>
  )
})

export const MessagesTabBar = memo(function MessagesTabBar({
  activeTab,
  totalCount,
  unreadCount,
  readCount,
  onChangeTab
}: {
  activeTab: MessageTab
  totalCount: number
  unreadCount: number
  readCount: number
  onChangeTab: (tab: MessageTab) => void
}): React.JSX.Element {
  const reduceMotion = useReducedMotion() ?? false
  const pillId = `messages-tab-pill-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`
  const tabRefs = useRef<Partial<Record<MessageTab, HTMLButtonElement | null>>>({})

  const allTab = useMemo<MessagesTabDescriptor>(
    () => ({ value: 'all', label: messagesCopy.allTab, count: totalCount }),
    [totalCount]
  )
  const unreadTab = useMemo<MessagesTabDescriptor>(
    () => ({
      value: 'unread',
      label: messagesCopy.unreadTab,
      count: unreadCount,
      highlight: unreadCount > 0
    }),
    [unreadCount]
  )
  const readTab = useMemo<MessagesTabDescriptor>(
    () => ({ value: 'read', label: messagesCopy.readTab, count: readCount }),
    [readCount]
  )
  const tabs = useMemo<readonly MessagesTabDescriptor[]>(
    () => [allTab, unreadTab, readTab],
    [allTab, unreadTab, readTab]
  )

  const registerTabRef = useCallback((tab: MessageTab, node: HTMLButtonElement | null) => {
    tabRefs.current[tab] = node
  }, [])

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, current: MessageTab): void => {
      if (!TAB_NAV_KEYS.has(event.key)) return
      event.preventDefault()
      const currentIndex = TAB_ORDER.indexOf(current)
      const nextIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? TAB_ORDER.length - 1
            : (currentIndex +
                (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) +
                TAB_ORDER.length) %
              TAB_ORDER.length
      const next = TAB_ORDER[nextIndex]
      if (!next) return
      onChangeTab(next)
      tabRefs.current[next]?.focus()
    },
    [onChangeTab]
  )

  return (
    <Box sx={TAB_BAR_OUTER_SX}>
      <Box role="tablist" aria-label={messagesCopy.tabsAriaLabel} sx={TAB_LIST_SX}>
        {tabs.map((tab) => (
          <MessagesTabButton
            key={tab.value}
            tab={tab}
            selected={activeTab === tab.value}
            pillId={pillId}
            reduceMotion={reduceMotion}
            onRegisterRef={registerTabRef}
            onSelect={onChangeTab}
            onKeyDown={handleTabKeyDown}
          />
        ))}
      </Box>
    </Box>
  )
})
