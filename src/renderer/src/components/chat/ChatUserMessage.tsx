import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { splitPhiProtocolSegments, stripPhiProtocolBlocks } from '../../lib/phiProtocolTags'
import { Box, Button, IconButton, Paper } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useEffect, useMemo, useRef, useState } from 'react'
import { PhiIcons } from '../../icons'
import { parseInputFileReferences } from '../../lib/inputReferences'
import type { ChatMessage } from '../../types'
import { FileReferenceCards } from './FileReferenceCards'
import { ChatUserImage } from '../../features/chat/components/ChatUserImage'
import { PhiProtocolBlock } from './PhiProtocolBlock'
import type { ChatContentResizeHandler } from './useCollapseResizeNotifier'
import { UserMessageMarkdown } from './UserMessageMarkdown'
import { composerSurfaceSx, REGULAR_COMPOSER_ACTION_SIZE } from './composerControlStyles'
import { ComposerTextEditor, type ComposerTextEditorHandle } from './ComposerTextEditor'

const CopyIcon = PhiIcons.action.copy
const CopiedIcon = PhiIcons.state.check
const EditIcon = PhiIcons.action.edit
const RetryIcon = PhiIcons.action.refresh

export type UserMessageState = 'normal' | 'failed'
export type UserMessageRetryTarget = Pick<ChatMessage, 'id' | 'content' | 'images'>

export function ChatUserMessage({
  message,
  state = 'normal',
  onEdit,
  onRetry,
  onOpenWebUrl,
  onContentResize
}: {
  message: ChatMessage
  state?: UserMessageState
  onEdit?: (message: UserMessageRetryTarget) => Promise<void> | void
  onRetry?: (message: UserMessageRetryTarget) => Promise<void> | void
  onOpenWebUrl?: (url: string) => void
  onContentResize?: ChatContentResizeHandler
}): React.JSX.Element {
  useUiLanguage()
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(
    () => stripPhiProtocolBlocks(message.content) || message.content
  )
  const [saving, setSaving] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editorRef = useRef<ComposerTextEditorHandle | null>(null)
  const parsedMessage = parseInputFileReferences(message.content)
  const bodySegments = useMemo(
    () => splitPhiProtocolSegments(parsedMessage.body, { settled: true }),
    [parsedMessage.body]
  )
  const hasVisibleBody = bodySegments.length > 0
  const failed = state === 'failed'

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    },
    []
  )

  const copyMessage = async (): Promise<void> => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      const textToCopy = stripPhiProtocolBlocks(message.content) || message.content
      await navigator.clipboard.writeText(textToCopy)
      setCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1200)
    } catch {
      setCopied(false)
    }
  }
  const saveEdit = async (): Promise<void> => {
    const content = draft.trim()
    if (!content || saving || !onEdit) return
    setSaving(true)
    try {
      await onEdit({ id: message.id, content, images: message.images })
      setEditing(false)
    } catch {
      return
    } finally {
      setSaving(false)
    }
  }
  const actionButtonSx = {
    width: 28,
    height: 28,
    bgcolor: 'transparent',
    color: failed ? 'primary.main' : 'text.secondary',
    '&:hover': {
      bgcolor: failed ? 'primary.main' : 'action.hover',
      color: failed ? 'primary.contrastText' : 'text.primary'
    }
  } as const

  if (editing) {
    return (
      <>
        <FileReferenceCards paths={parsedMessage.references} variant="message" />
        <Box data-phi-user-message-editor sx={{ alignSelf: 'stretch', width: '100%', minWidth: 0 }}>
          <Paper
            variant="outlined"
            sx={composerSurfaceSx({ compact: false, dragActive: false, disabled: saving })}
          >
            <ComposerTextEditor
              inputRef={editorRef}
              value={draft}
              resources={[]}
              disabled={saving}
              ariaLabel={chatCopy.editMessage}
              focusKey="message-edit"
              autoFocus
              onChange={(value) => setDraft(value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setEditing(false)
                  return true
                }
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  void saveEdit()
                  return true
                }
                return false
              }}
            />
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 1,
                minHeight: REGULAR_COMPOSER_ACTION_SIZE,
                mt: 1
              }}
            >
              <Button
                size="small"
                variant="outlined"
                color="inherit"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                {chatCopy.cancelMessageEdit}
              </Button>
              <Button
                size="small"
                variant="contained"
                disabled={!draft.trim() || saving}
                onClick={() => void saveEdit()}
              >
                {chatCopy.saveMessageEdit}
              </Button>
            </Box>
          </Paper>
        </Box>
      </>
    )
  }

  return (
    <>
      <FileReferenceCards paths={parsedMessage.references} variant="message" />
      {hasVisibleBody || message.images?.length ? (
        <Box
          sx={{
            alignSelf: 'flex-end',
            maxWidth: '75%',
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 0.5,
            '& [data-phi-user-message-actions="true"]': {
              opacity: 0,
              pointerEvents: 'none',
              transform: 'translateY(-2px)',
              transition: 'opacity 120ms, transform 120ms'
            },
            '&:hover [data-phi-user-message-actions="true"], &:focus-within [data-phi-user-message-actions="true"]':
              {
                opacity: 1,
                pointerEvents: 'auto',
                transform: 'translateY(0)'
              },
            '@media (hover: none)': {
              '& [data-phi-user-message-actions="true"]': {
                opacity: 1,
                pointerEvents: 'auto',
                transform: 'none'
              }
            }
          }}
        >
          <Box
            sx={{
              minWidth: 0,
              maxWidth: '100%',
              boxSizing: 'border-box',
              px: 2,
              py: 1.25,
              bgcolor: (theme) =>
                alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.22 : 0.12),
              color: 'text.primary',
              borderRadius: '18px',
              display: 'flex',
              flexDirection: 'column',
              gap: 1
            }}
          >
            {message.images?.map((image, index) => (
              <ChatUserImage image={image} index={index} key={index} />
            ))}
            {bodySegments.map((segment, index) =>
              segment.kind === 'protocol' ? (
                <PhiProtocolBlock
                  key={`protocol-${segment.tag}-${index}`}
                  tag={segment.tag}
                  body={segment.body}
                  attributes={segment.attributes}
                  onContentResize={onContentResize}
                />
              ) : (
                <UserMessageMarkdown
                  key={`text-${index}`}
                  text={segment.text}
                  onOpenWebUrl={onOpenWebUrl}
                />
              )
            )}
          </Box>
          {(failed || hasVisibleBody || !message.images?.length) && (
            <Box
              data-phi-user-message-actions="true"
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 0.5,
                minHeight: 28
              }}
            >
              {failed ? (
                <IconButton
                  type="button"
                  size="small"
                  aria-label={chatCopy.retryMessage}
                  title={chatCopy.retryMessage}
                  onClick={() =>
                    onRetry?.({
                      id: message.id,
                      content: message.content,
                      images: message.images
                    })
                  }
                  sx={actionButtonSx}
                >
                  <RetryIcon size={14} />
                </IconButton>
              ) : (
                <>
                  {hasVisibleBody && (
                    <IconButton
                      type="button"
                      size="small"
                      aria-label={copied ? chatCopy.messageCopied : chatCopy.copyMessage}
                      title={copied ? chatCopy.messageCopied : chatCopy.copyMessage}
                      onClick={() => void copyMessage()}
                      sx={actionButtonSx}
                    >
                      {copied ? <CopiedIcon size={14} /> : <CopyIcon size={14} />}
                    </IconButton>
                  )}
                  {!message.images?.length && onEdit && (
                    <IconButton
                      type="button"
                      size="small"
                      aria-label={chatCopy.editMessage}
                      title={chatCopy.editMessage}
                      onClick={() => {
                        setDraft(stripPhiProtocolBlocks(message.content) || message.content)
                        setEditing(true)
                      }}
                      sx={actionButtonSx}
                    >
                      <EditIcon size={14} />
                    </IconButton>
                  )}
                </>
              )}
            </Box>
          )}
        </Box>
      ) : null}
    </>
  )
}
