import { navigationCopy } from '../../lib/navigationCopy'
import { getUiLocale, useUiLanguage } from '../../lib/i18n'
import { useWallClockNow } from '../../lib/wallClockTicker'
import { memo, useState, type HTMLAttributes } from 'react'
import {
  Box,
  CircularProgress,
  Divider,
  IconButton,
  ListItemButton,
  Menu,
  MenuItem,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { GoDownload, GoKebabHorizontal, GoPencil, GoPin, GoTrash } from 'react-icons/go'
import { TbSparkles } from 'react-icons/tb'
import { SessionRenamePanel } from '../../features/session-actions/SessionRenamePanel'
import { SessionBeaconDot } from '../SessionBeaconDot'
import {
  sessionBeaconKind,
  sessionRunningBeaconSlotWidth,
  RUNNING_BEACON_SIZE_PX
} from '../../lib/sessionBeacon'
import {
  plainSidebarRowSx,
  ROW_LABEL_FONT_SIZE,
  ROW_META_FONT_SIZE,
  editableSessionTitle,
  sessionTitle
} from '../../lib/sessionSidebarShared'
import type { SessionRuntimeState, SessionSummary } from '../../types'
import { sessionActivityTime } from '../../lib/sessionOrder'

const sessionActionButtonSx = {
  width: 30,
  height: 30,
  p: 0.5,
  color: 'text.secondary',
  '&:hover': {
    bgcolor: 'transparent',
    color: 'primary.main'
  },
  '&.Mui-focusVisible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 1
  }
} as const
const sessionMenuItemSx = {
  minHeight: 36,
  mx: 0.5,
  my: 0.25,
  px: 1.5,
  py: 1,
  gap: 1.5,
  borderRadius: 1,
  fontSize: ROW_LABEL_FONT_SIZE,
  fontWeight: 500,
  '& svg': { flexShrink: 0, color: 'action.active' }
} as const
let cachedDateTimeLocale = ''
let cachedDateTimeFormatter: Intl.DateTimeFormat | null = null

function formatDateTime(value: string | number): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return navigationCopy.unknown
  const locale = getUiLocale()
  if (!cachedDateTimeFormatter || cachedDateTimeLocale !== locale) {
    cachedDateTimeLocale = locale
    cachedDateTimeFormatter = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
  }
  return cachedDateTimeFormatter.format(date)
}

function formatElapsedTime(iso: string, nowMs = Date.now()): string {
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000))
  if (elapsedSeconds < 60) return navigationCopy.valueS(elapsedSeconds)
  const minutes = Math.floor(elapsedSeconds / 60)
  if (minutes < 60) return navigationCopy.valueMin(minutes)
  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  return remainingMinutes > 0
    ? navigationCopy.valueHValueMin(hours, remainingMinutes)
    : navigationCopy.valueH(hours)
}

function sessionStatusLabel(session: SessionSummary): string | null {
  if (session.status === 'needs_approval') return navigationCopy.permissionRequested
  if (session.status === 'needs_input') return navigationCopy.awaitingInput
  if (session.status === 'queued') {
    return typeof session.queuePosition === 'number'
      ? navigationCopy.queuedPosition(session.queuePosition)
      : navigationCopy.queued
  }
  if (session.status === 'running') return navigationCopy.running
  if (session.backgroundRunning) return navigationCopy.backgroundRunning
  if (session.status === 'failed' || session.unreadKind === 'failed') return navigationCopy.failed
  if (session.status === 'completed_unread' || session.unreadKind === 'completed')
    return navigationCopy.completed
  return null
}

function sessionStatusColor(session: SessionSummary): string {
  if (session.status === 'needs_approval') return 'warning.main'
  if (session.status === 'needs_input') return 'warning.main'
  if (session.status === 'queued') return 'text.secondary'
  if (session.status === 'running' || session.backgroundRunning) return 'info.main'
  if (session.status === 'failed' || session.unreadKind === 'failed') return 'error.main'
  if (session.status === 'completed_unread' || session.unreadKind === 'completed') {
    return 'success.main'
  }
  return 'text.disabled'
}

function SessionAttentionBeacon({
  session,
  indent
}: {
  session: SessionSummary
  indent?: boolean
}): React.JSX.Element | null {
  const kind = sessionBeaconKind(session)
  if (!kind) return null
  return (
    <Box
      component="span"
      data-phi-slot="session-attention-beacon-slot"
      sx={{
        position: 'absolute',
        left: 0,
        top: 0,
        bottom: 0,
        width: `${sessionRunningBeaconSlotWidth(indent)}px`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'none'
      }}
    >
      <SessionBeaconDot kind={kind} sizePx={RUNNING_BEACON_SIZE_PX} />
    </Box>
  )
}

function sessionStatusText(session: SessionSummary, nowMs: number): string | null {
  const status = sessionStatusLabel(session)
  if (
    (session.status === 'running' ||
      session.status === 'needs_approval' ||
      session.status === 'needs_input') &&
    session.currentRunStartedAt
  ) {
    return `${status ?? navigationCopy.running} · ${formatElapsedTime(session.currentRunStartedAt, nowMs)}`
  }
  if (session.backgroundRunning && session.backgroundStartedAt) {
    return `${status ?? navigationCopy.backgroundRunning} · ${formatElapsedTime(session.backgroundStartedAt, nowMs)}`
  }
  return status
}

function SessionHoverStatusText({
  session,
  nowMs
}: {
  session: SessionSummary
  nowMs?: number
}): React.JSX.Element | null {
  const usesLiveClock = nowMs === undefined && sessionUsesLiveElapsedTime(session)
  const liveNowMs = useWallClockNow(usesLiveClock)
  const text = sessionStatusText(session, nowMs ?? liveNowMs)
  if (!text) return null
  return <Box sx={{ mt: 0.5, color: sessionStatusColor(session) }}>{text}</Box>
}

const SessionHoverDetails = memo(function SessionHoverDetails({
  session,
  nowMs
}: {
  session: SessionSummary
  nowMs?: number
}): React.JSX.Element {
  return (
    <Box data-phi-session-hover-details="true">
      <Typography
        data-phi-session-hover-title="true"
        sx={{
          fontSize: ROW_LABEL_FONT_SIZE,
          fontWeight: 600,
          overflowWrap: 'anywhere',
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: 3,
          overflow: 'hidden'
        }}
      >
        {sessionTitle(session)}
      </Typography>
      <Box sx={{ mt: 1, fontSize: ROW_META_FONT_SIZE, color: 'text.secondary' }}>
        <Box>
          {navigationCopy.lastActivity}
          {formatDateTime(sessionActivityTime(session) || NaN)}
        </Box>
        <Box>
          {navigationCopy.created}
          {formatDateTime(session.created)}
        </Box>
        <SessionHoverStatusText session={session} nowMs={nowMs} />
      </Box>
    </Box>
  )
})

type SessionRowProps = {
  session: SessionSummary
  runtimeState?: SessionRuntimeState | null
  isActive: boolean
  isContextTarget?: boolean
  isDeleting?: boolean
  isPinned?: boolean
  indent?: boolean
  nowMs?: number
  onSelect: () => void
  onRename: (name: string) => void | Promise<void>
  onDelete: () => void
  onExport?: () => void
  onTogglePin?: () => void
  dragHandleProps?: HTMLAttributes<HTMLElement>
  suppressHover?: boolean
}

function sessionRuntimeStatesMatch(
  left: SessionRuntimeState | null | undefined,
  right: SessionRuntimeState | null | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.status === right.status &&
    left.unreadKind === right.unreadKind &&
    left.lastRunOutcome === right.lastRunOutcome &&
    left.currentRunId === right.currentRunId &&
    left.currentRunStartedAt === right.currentRunStartedAt &&
    left.queuePosition === right.queuePosition &&
    left.lastActivityAt === right.lastActivityAt
  )
}

function sessionSummariesMatch(left: SessionSummary, right: SessionSummary): boolean {
  if (left === right) return true
  return (
    left.path === right.path &&
    left.id === right.id &&
    left.name === right.name &&
    left.created === right.created &&
    left.modified === right.modified &&
    left.messageCount === right.messageCount &&
    left.firstMessage === right.firstMessage &&
    left.phiSessionId === right.phiSessionId &&
    left.backgroundRunning === right.backgroundRunning &&
    left.backgroundStartedAt === right.backgroundStartedAt &&
    sessionRuntimeStatesMatch(left, right)
  )
}

function sessionUsesLiveElapsedTime(session: SessionSummary): boolean {
  if (
    (session.status === 'running' ||
      session.status === 'needs_approval' ||
      session.status === 'needs_input') &&
    Boolean(session.currentRunStartedAt)
  ) {
    return true
  }
  return Boolean(session.backgroundRunning && session.backgroundStartedAt)
}

function mergedSessionForDisplay({
  session,
  runtimeState
}: Pick<SessionRowProps, 'session' | 'runtimeState'>): SessionSummary {
  if (!runtimeState || sessionRuntimeStatesMatch(session, runtimeState)) return session
  return { ...session, ...runtimeState }
}

function sessionRowPropsMatch(left: SessionRowProps, right: SessionRowProps): boolean {
  if (
    left.isActive !== right.isActive ||
    left.isContextTarget !== right.isContextTarget ||
    left.isDeleting !== right.isDeleting ||
    left.isPinned !== right.isPinned ||
    left.indent !== right.indent
  ) {
    return false
  }
  if (
    left.dragHandleProps !== right.dragHandleProps ||
    left.suppressHover !== right.suppressHover
  ) {
    return false
  }
  if (!sessionSummariesMatch(left.session, right.session)) return false
  if (!sessionRuntimeStatesMatch(left.runtimeState, right.runtimeState)) return false
  if (
    left.onSelect !== right.onSelect ||
    left.onRename !== right.onRename ||
    left.onDelete !== right.onDelete ||
    left.onExport !== right.onExport ||
    left.onTogglePin !== right.onTogglePin
  )
    return false

  const leftUsesLiveElapsedTime = sessionUsesLiveElapsedTime(mergedSessionForDisplay(left))
  const rightUsesLiveElapsedTime = sessionUsesLiveElapsedTime(mergedSessionForDisplay(right))
  if ((leftUsesLiveElapsedTime || rightUsesLiveElapsedTime) && left.nowMs !== right.nowMs) {
    return false
  }

  return true
}

export const SessionRow = memo(function SessionRow({
  session,
  runtimeState,
  isActive,
  isContextTarget = false,
  isDeleting = false,
  isPinned = false,
  indent,
  nowMs,
  onSelect,
  onRename,
  onDelete,
  onExport,
  onTogglePin,
  dragHandleProps,
  suppressHover = false
}: SessionRowProps): React.JSX.Element {
  useUiLanguage()
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  const [hoverDetailsOpen, setHoverDetailsOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [generateTitleOnOpen, setGenerateTitleOnOpen] = useState(false)
  const [editingName, setEditingName] = useState('')
  const displaySession = mergedSessionForDisplay({ session, runtimeState })
  const fullTitle = editableSessionTitle(displaySession)
  const hasAttentionWeight = Boolean(
    displaySession.status === 'needs_approval' ||
    displaySession.status === 'needs_input' ||
    displaySession.unreadKind
  )

  const interactionOpen = menuAnchor !== null || renameOpen
  const contextHighlighted = interactionOpen || isContextTarget
  const exportDisabled =
    displaySession.status === 'queued' ||
    displaySession.status === 'running' ||
    displaySession.status === 'needs_approval' ||
    displaySession.status === 'needs_input'
  const closeMenu = (): void => setMenuAnchor(null)
  const openRename = (generateTitle = false): void => {
    closeMenu()
    setEditingName(fullTitle)
    setGenerateTitleOnOpen(generateTitle)
    setRenameOpen(true)
  }
  const commitRename = async (): Promise<void> => {
    const nextName = editingName.trim()
    if (!nextName) return
    if (nextName !== fullTitle) await onRename(nextName)
    setRenameOpen(false)
  }

  return (
    <>
      <Box
        data-phi-session-row-shell="true"
        data-phi-animated-row="true"
        data-phi-session-path={session.path}
        data-phi-session-context-open={contextHighlighted ? 'true' : undefined}
        sx={{
          position: 'relative',
          mb: 0.5,
          ...(!isDeleting && {
            '&:hover .session-actions, &:has(.session-actions :focus-visible) .session-actions': {
              opacity: 1,
              pointerEvents: 'auto'
            },
            '&:hover .session-title, &:has(.session-actions :focus-visible) .session-title': {
              pr: '34px'
            },
            '&:hover [data-phi-session-pinned="true"], &:has(.session-actions :focus-visible) [data-phi-session-pinned="true"]':
              { opacity: 0 }
          })
        }}
      >
        <Tooltip
          describeChild
          open={hoverDetailsOpen && !contextHighlighted && !suppressHover}
          onOpen={() => setHoverDetailsOpen(true)}
          onClose={() => setHoverDetailsOpen(false)}
          placement="right"
          enterDelay={450}
          enterNextDelay={250}
          disableTouchListener
          title={
            contextHighlighted ? '' : <SessionHoverDetails session={displaySession} nowMs={nowMs} />
          }
          slotProps={{
            tooltip: {
              sx: {
                maxWidth: 'min(360px, calc(100vw - 32px))',
                maxHeight: 'min(480px, calc(100vh - 32px))',
                overflowY: 'auto',
                px: 1.5,
                py: 1.25,
                bgcolor: 'background.paper',
                color: 'text.primary',
                border: 1,
                borderColor: 'divider',
                boxShadow: (theme: Theme) => theme.customShadows?.dropdown ?? theme.shadows[4]
              }
            }
          }}
        >
          <ListItemButton
            {...dragHandleProps}
            disabled={isDeleting}
            selected={isActive}
            data-phi-session-row={isActive ? 'active' : 'inactive'}
            data-phi-session-target={contextHighlighted ? 'true' : undefined}
            data-phi-session-deleting={isDeleting ? 'true' : undefined}
            data-phi-session-id={session.phiSessionId}
            aria-label={fullTitle}
            onClick={() => {
              if (isDeleting) return
              setHoverDetailsOpen(false)
              onSelect()
            }}
            sx={{
              ...plainSidebarRowSx,
              alignItems: 'center',
              minHeight: 32,
              py: 0.25,
              pl: `${sessionRunningBeaconSlotWidth(indent)}px`,
              pr: 1,
              position: 'relative',
              overflow: 'hidden',
              // The selected row is marked by its fill alone; opening a row's
              // actions menu or dialog keeps a clear ring & tint so users see
              // which conversation the floating menu belongs to.
              border: 1,
              borderColor: contextHighlighted
                ? (theme: Theme) =>
                    alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.48 : 0.36)
                : 'transparent',
              borderRadius: isActive ? '999px' : 1.5,
              backgroundColor: contextHighlighted
                ? (theme: Theme) =>
                    `${alpha(
                      theme.palette.primary.main,
                      theme.palette.mode === 'dark'
                        ? isActive
                          ? 0.26
                          : 0.18
                        : isActive
                          ? 0.15
                          : 0.09
                    )} !important`
                : isActive
                  ? (theme: Theme) =>
                      `${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.1)} !important`
                  : 'transparent !important',
              boxShadow:
                contextHighlighted && !isActive
                  ? (theme: Theme) => theme.customShadows?.listItem ?? theme.shadows[2]
                  : 'none',
              transition:
                'border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease',
              '&.Mui-selected': {
                backgroundColor: isActive
                  ? (theme: Theme) =>
                      `${alpha(
                        theme.palette.primary.main,
                        theme.palette.mode === 'dark'
                          ? contextHighlighted
                            ? 0.26
                            : 0.2
                          : contextHighlighted
                            ? 0.15
                            : 0.1
                      )} !important`
                  : 'transparent !important'
              },
              '&.Mui-selected:hover': {
                backgroundColor: isActive
                  ? (theme: Theme) =>
                      `${alpha(
                        theme.palette.primary.main,
                        theme.palette.mode === 'dark'
                          ? contextHighlighted
                            ? 0.28
                            : 0.24
                          : contextHighlighted
                            ? 0.17
                            : 0.14
                      )} !important`
                  : 'transparent !important'
              },
              '&:hover': {
                backgroundColor: isActive
                  ? (theme: Theme) =>
                      `${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.24 : 0.14)} !important`
                  : contextHighlighted
                    ? (theme: Theme) =>
                        `${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.22 : 0.12)} !important`
                    : 'background.paper !important',
                // plainSidebarRowSx forces a transparent resting background, so
                // the lift only reads once hover paints the surface.
                boxShadow: isActive
                  ? 'none'
                  : (theme: Theme) => theme.customShadows?.listItem ?? theme.shadows[2]
              }
            }}
          >
            <SessionAttentionBeacon session={displaySession} indent={indent} />
            <Box
              sx={{
                minWidth: 0,
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                gap: 0.75
              }}
            >
              <Typography
                component="span"
                className="session-title"
                noWrap
                sx={{
                  minWidth: 0,
                  flex: 1,
                  pr: contextHighlighted ? '34px' : 0,
                  fontSize: ROW_LABEL_FONT_SIZE,
                  fontWeight: hasAttentionWeight || contextHighlighted ? 600 : 400,
                  color: contextHighlighted ? 'text.primary' : undefined
                }}
              >
                {sessionTitle(displaySession)}
              </Typography>
              {isDeleting ? (
                <Tooltip title={navigationCopy.deleting} placement="top">
                  <Box
                    component="span"
                    data-phi-session-deleting-label="true"
                    aria-label={navigationCopy.deleting}
                    sx={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      color: 'text.secondary',
                      opacity: 0,
                      animation: 'phiDeletingSpinnerIn 180ms ease 150ms forwards',
                      '@keyframes phiDeletingSpinnerIn': {
                        from: { opacity: 0 },
                        to: { opacity: 0.85 }
                      },
                      '@media (prefers-reduced-motion: reduce)': {
                        animation: 'none',
                        opacity: 0.85
                      }
                    }}
                  >
                    <CircularProgress size={13} thickness={4.5} color="inherit" />
                  </Box>
                </Tooltip>
              ) : isPinned ? (
                <Box
                  component="span"
                  data-phi-session-pinned="true"
                  aria-label={navigationCopy.pinnedConversation}
                  sx={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    flexShrink: 0,
                    color: 'text.secondary',
                    opacity: contextHighlighted ? 0 : 0.72,
                    transition: 'opacity 0.15s ease'
                  }}
                >
                  <GoPin aria-hidden size={13} />
                </Box>
              ) : null}
            </Box>
          </ListItemButton>
        </Tooltip>
        {!isDeleting ? (
          <Box
            className="session-actions"
            sx={{
              position: 'absolute',
              right: 8,
              top: '50%',
              transform: 'translateY(-50%)',
              opacity: contextHighlighted ? 1 : 0,
              pointerEvents: contextHighlighted ? 'auto' : 'none',
              transition: 'opacity 0.15s ease',
              zIndex: 1,
              WebkitAppRegion: 'no-drag'
            }}
          >
            <Tooltip title={navigationCopy.moreActions} disableFocusListener>
              <IconButton
                size="small"
                aria-label={navigationCopy.moreConversationActions}
                aria-haspopup="menu"
                aria-expanded={menuAnchor !== null}
                sx={{
                  ...sessionActionButtonSx,
                  ...(contextHighlighted && {
                    color: 'primary.main',
                    bgcolor: (theme: Theme) =>
                      alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.12)
                  })
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  setHoverDetailsOpen(false)
                  setMenuAnchor(event.currentTarget)
                }}
              >
                <GoKebabHorizontal aria-hidden size={18} />
              </IconButton>
            </Tooltip>
          </Box>
        ) : null}
      </Box>
      {menuAnchor !== null ? (
        <Menu
          anchorEl={menuAnchor}
          open
          onClose={closeMenu}
          anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'left' }}
          slotProps={{
            paper: {
              elevation: 0,
              sx: {
                width: 208,
                borderRadius: 1.5,
                boxShadow: (theme: Theme) => theme.customShadows.dropdown
              }
            }
          }}
        >
          {onTogglePin ? (
            <MenuItem
              sx={sessionMenuItemSx}
              onClick={() => {
                closeMenu()
                onTogglePin()
              }}
            >
              <GoPin aria-hidden size={18} />
              {isPinned ? navigationCopy.unpinConversation : navigationCopy.pinConversation}
            </MenuItem>
          ) : null}
          <MenuItem sx={sessionMenuItemSx} onClick={() => openRename()}>
            <GoPencil aria-hidden size={18} />
            {navigationCopy.rename}
          </MenuItem>
          <MenuItem
            sx={sessionMenuItemSx}
            disabled={exportDisabled}
            title={
              exportDisabled
                ? navigationCopy.generateATitleAfterTheConversationFinishesRunning
                : undefined
            }
            onClick={() => openRename(true)}
          >
            <TbSparkles aria-hidden size={18} />
            {navigationCopy.generateTitleWithAI}
          </MenuItem>
          {session.phiSessionId && onExport && (
            <MenuItem
              disabled={exportDisabled}
              title={
                exportDisabled ? navigationCopy.availableToExportAfterTheRunFinishes : undefined
              }
              sx={sessionMenuItemSx}
              onClick={() => {
                closeMenu()
                onExport()
              }}
            >
              <GoDownload aria-hidden size={18} />
              {navigationCopy.exportConversation}
            </MenuItem>
          )}
          <Divider sx={{ mx: 1, my: 0.75 }} />
          <MenuItem
            sx={{
              ...sessionMenuItemSx,
              color: 'error.main',
              '& svg': { flexShrink: 0, color: 'error.main' },
              '&:hover': { bgcolor: (theme: Theme) => alpha(theme.palette.error.main, 0.08) }
            }}
            onClick={() => {
              closeMenu()
              onDelete()
            }}
          >
            <GoTrash aria-hidden size={18} />
            {navigationCopy.delete}
          </MenuItem>
        </Menu>
      ) : null}
      {renameOpen ? (
        <SessionRenamePanel
          key={session.path}
          open={renameOpen}
          title={editingName}
          onTitleChange={setEditingName}
          onClose={() => setRenameOpen(false)}
          onSave={commitRename}
          onGenerateTitle={() => window.api.generateSessionTitle(session.path)}
          autoGenerateOnOpen={generateTitleOnOpen}
          generateTitleDisabledReason={
            exportDisabled
              ? navigationCopy.generateATitleAfterTheConversationFinishesRunning
              : undefined
          }
        />
      ) : null}
    </>
  )
}, sessionRowPropsMatch)
