import { useState } from 'react'
import { Box, Button, Typography } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { LuCheck, LuCheckCheck, LuCopy, LuTrash2 } from 'react-icons/lu'

import { AppUpdateDialog } from '../../../components/AppUpdateDialog'
import { MinimalGlassDialog } from '../../../components/MinimalGlassDialog'
import { OverlayScroll } from '../../../components/OverlayScroll'
import { PackageUpdateDialog } from '../../../components/PackageUpdateDialog'
import { getUiLocale } from '../../../lib/i18n'
import {
  glassDangerButtonSx,
  glassGhostButtonSx,
  glassInsetSurfaceSx,
  glassPrimaryButtonSx
} from '../../../lib/minimalGlassStyles'
import type { AppUpdateCheck } from '../../../../../shared/appUpdateTypes'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import {
  messageAccentColor,
  type Message,
  type MessageTab,
  type SystemNoticeItem,
  type SystemNoticeSeverity
} from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'
import { MessageIcon } from './MessageIcon'

const UNDO_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]

export interface DismissedMessageEntry {
  message: Message
  wasRead: boolean
  index: number
}

function emptyCopyForTab(tab: MessageTab): { title: string; subtitle: string } {
  if (tab === 'unread') {
    return {
      title: messagesCopy.noUnreadMessages,
      subtitle: messagesCopy.noUnreadMessagesSubtitle
    }
  }
  if (tab === 'read') {
    return {
      title: messagesCopy.noReadMessages,
      subtitle: messagesCopy.noReadMessagesSubtitle
    }
  }
  return {
    title: messagesCopy.noMessages,
    subtitle: messagesCopy.noMessagesSubtitle
  }
}

export function MessagesEmptyState({ activeTab }: { activeTab: MessageTab }): React.JSX.Element {
  const reduceMotion = useReducedMotion() ?? false
  const copy = emptyCopyForTab(activeTab)
  return (
    <Box
      component={motion.div}
      initial={reduceMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
      transition={{ duration: reduceMotion ? 0 : 0.2, ease: UNDO_EASE }}
      data-phi-messages-empty={activeTab}
      sx={(theme) => ({
        mx: 1.5,
        my: 1.25,
        px: 2.5,
        py: 5,
        borderRadius: '12px',
        border: '1px dashed',
        borderColor: 'divider',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 1,
        textAlign: 'center',
        bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.02 : 0.01)
      })}
    >
      <Box
        component="span"
        aria-hidden="true"
        sx={(theme) => ({
          width: 40,
          height: 40,
          borderRadius: '50%',
          display: 'grid',
          placeItems: 'center',
          color: theme.palette.success.main,
          bgcolor: alpha(theme.palette.success.main, theme.palette.mode === 'dark' ? 0.16 : 0.1)
        })}
      >
        <LuCheckCheck size={20} />
      </Box>
      <Typography sx={{ fontSize: '0.84rem', fontWeight: 500, color: 'text.primary' }}>
        {copy.title}
      </Typography>
      <Typography sx={{ fontSize: '0.74rem', color: 'text.secondary' }}>{copy.subtitle}</Typography>
    </Box>
  )
}

export function DismissUndoBar({
  dismissed,
  onUndo
}: {
  dismissed: DismissedMessageEntry | null
  onUndo: () => void
}): React.JSX.Element {
  const reduceMotion = useReducedMotion() ?? false
  return (
    <AnimatePresence initial={false}>
      {dismissed ? (
        <Box
          component={motion.div}
          key="dismiss-undo"
          initial={reduceMotion ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
          transition={{ duration: reduceMotion ? 0 : 0.2, ease: UNDO_EASE }}
          sx={{ px: 1.5, pb: 1.25, pt: 0.5, flexShrink: 0 }}
        >
          <Box
            data-phi-messages-undo-bar="true"
            sx={(theme) => ({
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1.25,
              px: 1.5,
              py: 0.85,
              borderRadius: '10px',
              border: '1px solid',
              borderColor: 'divider',
              bgcolor: alpha(
                theme.palette.text.primary,
                theme.palette.mode === 'dark' ? 0.08 : 0.04
              )
            })}
          >
            <Typography
              component="span"
              noWrap
              sx={{ minWidth: 0, flex: 1, fontSize: '0.75rem', color: 'text.secondary' }}
            >
              {messagesCopy.dismissedUndo(dismissed.message.title)}
            </Typography>
            <Box
              component="button"
              type="button"
              data-phi-messages-undo="true"
              onClick={onUndo}
              sx={{
                flexShrink: 0,
                px: 1,
                py: 0.45,
                border: 0,
                borderRadius: '6px',
                bgcolor: 'transparent',
                color: 'text.primary',
                fontFamily: 'inherit',
                fontSize: '0.75rem',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'background-color 140ms ease',
                '&:hover': { bgcolor: 'background.paper' },
                '&:focus-visible': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 1
                }
              }}
            >
              {messagesCopy.undo}
            </Box>
          </Box>
        </Box>
      ) : null}
    </AnimatePresence>
  )
}

function noticeSeverityLabel(severity: SystemNoticeSeverity): string {
  switch (severity) {
    case 'error':
      return messagesCopy.noticeError
    case 'warning':
      return messagesCopy.noticeWarning
    case 'success':
      return messagesCopy.noticeSuccess
    default:
      return messagesCopy.noticeInfo
  }
}

function formatNoticeDetailTimestamp(createdAt: string): string {
  const parsed = new Date(createdAt)
  if (Number.isNaN(parsed.getTime())) return createdAt
  try {
    return parsed.toLocaleString(getUiLocale(), {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return createdAt
  }
}

function NoticeDetailDialog({
  notice,
  copied,
  onCopy,
  onRemove,
  onClose
}: {
  notice: SystemNoticeItem | null
  copied: boolean
  onCopy: () => void
  onRemove: (id: string) => void
  onClose: () => void
}): React.JSX.Element {
  // Retain the last opened notice during the 180ms glass exit animation so
  // header metadata and body text never flash blank while fading out.
  const [cachedNotice, setCachedNotice] = useState<SystemNoticeItem | null>(notice)
  if (notice && notice !== cachedNotice) {
    setCachedNotice(notice)
  }
  const activeNotice = notice ?? cachedNotice
  const severity = activeNotice?.severity ?? 'info'
  const accent = messageAccentColor('system-notice', undefined, severity)

  return (
    <MinimalGlassDialog
      open={notice !== null}
      onClose={onClose}
      maxWidth={480}
      accentColor={accent}
      closeLabel={messagesCopy.close}
      headerIcon={
        activeNotice ? (
          <MessageIcon kind="system-notice" noticeSeverity={severity} size={38} />
        ) : null
      }
      title={messagesCopy.noticeDetailTitle}
      description={
        activeNotice ? (
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Box
              component="span"
              sx={(theme) => ({
                display: 'inline-flex',
                alignItems: 'center',
                px: 0.9,
                py: 0.15,
                borderRadius: '999px',
                fontSize: '0.7rem',
                fontWeight: 600,
                lineHeight: 1.4,
                color: theme.palette.mode === 'dark' ? lighten(accent, 0.32) : accent,
                bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.18 : 0.11)
              })}
            >
              {noticeSeverityLabel(severity)}
            </Box>
            <Typography
              component="span"
              sx={{
                fontSize: '0.75rem',
                color: 'text.secondary',
                fontVariantNumeric: 'tabular-nums'
              }}
            >
              {formatNoticeDetailTimestamp(activeNotice.createdAt)}
            </Typography>
          </Box>
        ) : undefined
      }
      footer={
        <>
          {activeNotice ? (
            <Button
              startIcon={<LuTrash2 size={14} />}
              onClick={() => onRemove(activeNotice.id)}
              sx={glassDangerButtonSx}
            >
              {messagesCopy.removeMessage}
            </Button>
          ) : null}
          <Box sx={{ flex: 1 }} />
          <Button
            startIcon={copied ? <LuCheck size={14} /> : <LuCopy size={14} />}
            onClick={onCopy}
            sx={glassGhostButtonSx}
          >
            {copied ? messagesCopy.copied : messagesCopy.copyMessage}
          </Button>
          <Button variant="contained" onClick={onClose} sx={glassPrimaryButtonSx}>
            {messagesCopy.close}
          </Button>
        </>
      }
    >
      <Box sx={glassInsetSurfaceSx}>
        <OverlayScroll
          sx={{ maxHeight: 'min(48vh, 360px)' }}
          contentSx={{ overscrollBehavior: 'contain' }}
        >
          <Typography
            component="pre"
            sx={{
              m: 0,
              px: 2,
              py: 1.75,
              fontFamily: 'var(--font-mono)',
              fontSize: '0.8125rem',
              lineHeight: 1.65,
              color: 'text.primary',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              userSelect: 'text'
            }}
          >
            {activeNotice?.message ?? ''}
          </Typography>
        </OverlayScroll>
      </Box>
    </MinimalGlassDialog>
  )
}

export function MessageDialogs({
  selectedUpdate,
  selectedUpdateBusy,
  selectedAppUpdate,
  selectedNotice,
  copiedNotice,
  onCloseUpdate,
  onApplyUpdate,
  onCloseAppUpdate,
  onCopyNotice,
  onRemoveNotice,
  onCloseNotice
}: {
  selectedUpdate: PackageUpdateView | null
  selectedUpdateBusy: boolean
  selectedAppUpdate: AppUpdateCheck | null
  selectedNotice: SystemNoticeItem | null
  copiedNotice: boolean
  onCloseUpdate: () => void
  onApplyUpdate: (update: PackageUpdateView) => void
  onCloseAppUpdate: () => void
  onCopyNotice: () => void
  onRemoveNotice: (id: string) => void
  onCloseNotice: () => void
}): React.JSX.Element {
  return (
    <>
      <PackageUpdateDialog
        open={selectedUpdate !== null}
        update={selectedUpdate}
        busy={selectedUpdateBusy}
        onClose={onCloseUpdate}
        onApply={onApplyUpdate}
      />
      <AppUpdateDialog
        open={selectedAppUpdate !== null}
        update={selectedAppUpdate}
        onClose={onCloseAppUpdate}
      />
      <NoticeDetailDialog
        notice={selectedNotice}
        copied={copiedNotice}
        onCopy={onCopyNotice}
        onRemove={onRemoveNotice}
        onClose={onCloseNotice}
      />
    </>
  )
}
