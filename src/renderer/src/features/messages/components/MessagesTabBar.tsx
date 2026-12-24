import { useId, useRef, useState } from 'react'
import { Box } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { motion, useReducedMotion } from 'motion/react'

import type { MessageTab } from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'

const INSTANT_TRANSITION = { duration: 0 } as const
const TAB_NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'])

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

const TAB_LABEL_WRAP_SX = {
  position: 'relative',
  zIndex: 1,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  minWidth: 0
} as const

interface MessagesTabDescriptor {
  value: MessageTab
  label: string
  count: number
  highlight?: boolean
}

function TabCountPill({
  count,
  selected,
  highlight = false,
  reduceMotion = false
}: {
  count: number
  selected: boolean
  highlight?: boolean
  reduceMotion?: boolean
}): React.JSX.Element {
  const [lastCount, setLastCount] = useState(count)
  const [shouldAnimate, setShouldAnimate] = useState(false)
  if (lastCount !== count) {
    setLastCount(count)
    setShouldAnimate(true)
  }

  return (
    <Box
      component={motion.span}
      key={count}
      initial={reduceMotion || !shouldAnimate ? false : { scale: 0.72, opacity: 0.4 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={
        reduceMotion ? INSTANT_TRANSITION : { type: 'spring', stiffness: 480, damping: 22 }
      }
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const accent = highlight || selected
        return {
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
          color: accent ? theme.palette.primary.main : theme.palette.text.secondary,
          bgcolor: accent
            ? alpha(theme.palette.primary.main, isDark ? 0.22 : 0.12)
            : alpha(theme.palette.background.paper, isDark ? 0.45 : 0.72)
        }
      }}
    >
      {count}
    </Box>
  )
}

function MessagesTabButton({
  tab,
  selected,
  pillId,
  reduceMotion,
  buttonRef,
  onSelect,
  onKeyDown
}: {
  tab: MessagesTabDescriptor
  selected: boolean
  pillId: string
  reduceMotion: boolean
  buttonRef: (node: HTMLButtonElement | null) => void
  onSelect: () => void
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  return (
    <Box
      component="button"
      ref={buttonRef}
      id={`messages-tab-${tab.value}`}
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls="messages-tabpanel"
      tabIndex={selected ? 0 : -1}
      data-phi-messages-tab={tab.value}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      sx={{
        ...TAB_BUTTON_BASE_SX,
        color: selected ? 'text.primary' : 'text.secondary',
        fontWeight: selected ? 600 : 500
      }}
    >
      {selected ? (
        <Box
          component={motion.span}
          layoutId={pillId}
          transition={
            reduceMotion ? INSTANT_TRANSITION : { type: 'spring', stiffness: 420, damping: 34 }
          }
          sx={(theme) => ({
            position: 'absolute',
            inset: 0,
            borderRadius: '8px',
            bgcolor: alpha(
              theme.palette.background.paper,
              theme.palette.mode === 'dark' ? 0.72 : 0.82
            ),
            boxShadow:
              theme.palette.mode === 'dark'
                ? '0 1px 2px rgba(0, 0, 0, 0.35)'
                : '0 1px 2px rgba(15, 23, 42, 0.08)'
          })}
        />
      ) : null}
      <Box component="span" sx={TAB_LABEL_WRAP_SX}>
        <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
          {tab.label}
        </Box>
        <TabCountPill
          count={tab.count}
          selected={selected}
          highlight={tab.highlight}
          reduceMotion={reduceMotion}
        />
      </Box>
    </Box>
  )
}

export function MessagesTabBar({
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
  const tabs: readonly MessagesTabDescriptor[] = [
    { value: 'all', label: messagesCopy.allTab, count: totalCount },
    {
      value: 'unread',
      label: messagesCopy.unreadTab,
      count: unreadCount,
      highlight: unreadCount > 0
    },
    { value: 'read', label: messagesCopy.readTab, count: readCount }
  ]

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    current: MessageTab
  ): void => {
    if (!TAB_NAV_KEYS.has(event.key)) return
    event.preventDefault()
    const currentIndex = tabs.findIndex((entry) => entry.value === current)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (currentIndex +
              (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) +
              tabs.length) %
            tabs.length
    const next = tabs[nextIndex]?.value
    if (!next) return
    onChangeTab(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <Box sx={{ px: 1.5, pt: 1.25, pb: 0.75, flexShrink: 0 }}>
      <Box
        role="tablist"
        aria-label={messagesCopy.tabsAriaLabel}
        sx={(theme) => ({
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          width: '100%',
          p: '3px',
          borderRadius: '10px',
          bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.08 : 0.055)
        })}
      >
        {tabs.map((tab) => (
          <MessagesTabButton
            key={tab.value}
            tab={tab}
            selected={activeTab === tab.value}
            pillId={pillId}
            reduceMotion={reduceMotion}
            buttonRef={(node) => {
              tabRefs.current[tab.value] = node
            }}
            onSelect={() => onChangeTab(tab.value)}
            onKeyDown={(event) => handleTabKeyDown(event, tab.value)}
          />
        ))}
      </Box>
    </Box>
  )
}
