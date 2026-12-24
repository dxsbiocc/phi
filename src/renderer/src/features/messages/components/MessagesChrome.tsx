import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { LuCheckCheck } from 'react-icons/lu'

import { AppUpdateDialog } from '../../../components/AppUpdateDialog'
import { PackageUpdateDialog } from '../../../components/PackageUpdateDialog'
import type { AppUpdateCheck } from '../../../../../shared/appUpdateTypes'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import type { Message, MessageTab, SystemNoticeItem } from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'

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
  return (
    <Dialog open={notice !== null} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{messagesCopy.noticeDetailTitle}</DialogTitle>
      <DialogContent dividers>
        <Typography
          component="pre"
          sx={{
            m: 0,
            fontFamily: 'var(--font-mono)',
            fontSize: '0.82rem',
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            userSelect: 'text'
          }}
        >
          {notice?.message ?? ''}
        </Typography>
      </DialogContent>
      <DialogActions>
        {notice ? (
          <Button color="error" onClick={() => onRemove(notice.id)}>
            {messagesCopy.removeMessage}
          </Button>
        ) : null}
        <Box sx={{ flex: 1 }} />
        <Button onClick={onCopy}>{copied ? messagesCopy.copied : messagesCopy.copyMessage}</Button>
        <Button variant="contained" onClick={onClose}>
          {messagesCopy.close}
        </Button>
      </DialogActions>
    </Dialog>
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
