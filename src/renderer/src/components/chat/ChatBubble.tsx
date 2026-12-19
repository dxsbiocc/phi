import { chatCopy } from '../../features/chat/lib/chatCopy'
import { chatEventCopy } from '../../features/chat/lib/chatEventCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Button, Typography } from '@mui/material'
import { memo, type ReactNode } from 'react'
import { splitPhiProtocolSegments } from '../../lib/phiProtocolTags'
import MarkdownContent, { type LocalPathKind } from '../MarkdownContent'
import { ChatAssistantMessage } from './ChatAssistantMessage'
import { PhiProtocolBlock } from './PhiProtocolBlock'
import { getProviderErrorDisplay } from '../../lib/providerErrors'
import { PhiIcons } from '../../icons'
import type { ChatMessage } from '../../types'
import {
  ChatUserMessage,
  type UserMessageRetryTarget,
  type UserMessageState
} from './ChatUserMessage'
import { NoticeRow, type NoticeLevel } from './NoticeRow'
import { ThinkingBlock } from './ThinkingBlock'
import type { ChatContentResizeHandler } from './useCollapseResizeNotifier'
import { ApprovalTimelineCard } from '../../features/chat/components/ApprovalTimelineCard'
import { ChatShellJobCard } from '../../features/chat/components/ChatShellJobCard'
import {
  OlderKernelBusyCard,
  type OlderKernelBusyContext
} from '../../features/chat/components/OlderKernelBusyCard'

function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0] ?? ''
}

function NoticeBody({ text }: { text: string }): ReactNode {
  return (
    <Typography
      variant="body2"
      sx={{ color: 'text.secondary', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
    >
      {text}
    </Typography>
  )
}

export type ChatBubbleProps = {
  message: ChatMessage
  userMessageState?: UserMessageState
  forkUserMessageId?: string
  onEditUserMessage?: (message: UserMessageRetryTarget) => Promise<void> | void
  onRetryUserMessage?: (message: UserMessageRetryTarget) => Promise<void> | void
  onForkUserMessage?: (messageId: string) => void
  onGoSettings: () => void
  onOpenBackgroundJobs: () => void
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onContentResize?: ChatContentResizeHandler
  isThinkingRunning?: boolean
  isAssistantStreaming?: boolean
  showAssistantActions?: boolean
  cwd?: string
  olderKernelContext?: OlderKernelBusyContext
}

// `message` keeps a stable object reference across reducer updates for every
// item that isn't the one currently being mutated (see agentEventReducer's
// `next[index] = { ...current, ... }` update), so a reference check here is
// enough to skip re-rendering (and re-parsing markdown for) every past
// message while the latest one streams in.
function chatBubblePropsEqual(prev: ChatBubbleProps, next: ChatBubbleProps): boolean {
  return (
    prev.message === next.message &&
    prev.cwd === next.cwd &&
    prev.userMessageState === next.userMessageState &&
    prev.forkUserMessageId === next.forkUserMessageId &&
    prev.onEditUserMessage === next.onEditUserMessage &&
    prev.onRetryUserMessage === next.onRetryUserMessage &&
    prev.onForkUserMessage === next.onForkUserMessage &&
    prev.isThinkingRunning === next.isThinkingRunning &&
    prev.isAssistantStreaming === next.isAssistantStreaming &&
    prev.showAssistantActions === next.showAssistantActions &&
    prev.onOpenBackgroundJobs === next.onOpenBackgroundJobs &&
    prev.onOpenWebUrl === next.onOpenWebUrl &&
    prev.olderKernelContext?.sessionId === next.olderKernelContext?.sessionId &&
    prev.olderKernelContext?.retryTarget?.id === next.olderKernelContext?.retryTarget?.id &&
    prev.olderKernelContext?.superseded === next.olderKernelContext?.superseded &&
    prev.olderKernelContext?.onResumePrompt === next.olderKernelContext?.onResumePrompt
  )
}

export const ChatBubble = memo(function ChatBubble({
  message,
  userMessageState,
  forkUserMessageId,
  onEditUserMessage,
  onRetryUserMessage,
  onForkUserMessage,
  onGoSettings,
  onOpenBackgroundJobs,
  onOpenLocalPath,
  onOpenWebUrl,
  onContentResize,
  isThinkingRunning = false,
  isAssistantStreaming = false,
  showAssistantActions = true,
  cwd = '',
  olderKernelContext
}: ChatBubbleProps): ReactNode {
  useUiLanguage()
  if (message.approval) {
    return (
      <ApprovalTimelineCard
        message={{ ...message, approval: message.approval }}
        onContentResize={onContentResize}
      />
    )
  }

  if (message.contextCompaction) {
    const failed = message.role === 'error'
    const Icon = failed ? PhiIcons.state.blocked : PhiIcons.action.refresh
    return (
      <Box
        role={failed ? 'alert' : 'status'}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          minWidth: 0,
          px: 0.5,
          py: 0.5,
          color: failed ? 'error.main' : 'text.secondary'
        }}
      >
        <Icon aria-hidden sx={{ fontSize: 16, flexShrink: 0 }} />
        <Typography component="span" variant="body2" noWrap>
          {failed ? chatCopy.contextCompactionFailed : chatCopy.contextCompacted}
        </Typography>
      </Box>
    )
  }

  if (message.role === 'error') {
    if (message.olderKernelBusy) {
      return (
        <OlderKernelBusyCard
          messageText={message.content}
          detail={message.olderKernelBusy}
          context={olderKernelContext}
          onOpenBackgroundJobs={onOpenBackgroundJobs}
        />
      )
    }
    if (message.noticeKind) {
      return (
        <NoticeRow
          level="error"
          title={chatEventCopy.noticeTitle[message.noticeKind] ?? chatEventCopy.noticeTitle.error}
          detail={
            message.noticeKind === 'tool_policy_denied' ? firstLine(message.content) : undefined
          }
          onContentResize={onContentResize}
        >
          <NoticeBody text={message.content} />
        </NoticeRow>
      )
    }
    const display = getProviderErrorDisplay(message.content)
    // Without the raw provider text, the description is the useful hint (e.g. "recharge").
    const detail = display.showRawMessage
      ? firstLine(display.rawMessage)
      : firstLine(display.description)
    return (
      <NoticeRow
        level="error"
        title={display.title}
        detail={detail}
        action={
          display.action === 'providerSettings' ? (
            <Button size="small" onClick={onGoSettings} sx={{ minHeight: 32, py: 0 }}>
              {display.actionLabel}
            </Button>
          ) : undefined
        }
        onContentResize={onContentResize}
      >
        <NoticeBody text={display.description} />
        {display.showRawMessage ? (
          <NoticeBody text={`${chatCopy.originalError}${display.rawMessage}`} />
        ) : null}
      </NoticeRow>
    )
  }

  if (message.role === 'warning') {
    if (message.shellJob) {
      return (
        <ChatShellJobCard
          job={message.shellJob}
          onOpenBackgroundJobs={onOpenBackgroundJobs}
          onContentResize={onContentResize}
        />
      )
    }
    if (
      message.noticeKind === 'work_mode_selected' ||
      message.noticeKind === 'plan_run_finished' ||
      message.noticeKind === 'remote_kernel_deployment'
    ) {
      return (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            px: 0.5,
            py: 0.5,
            minWidth: 0,
            color: 'text.secondary'
          }}
        >
          <PhiIcons.state.info aria-hidden sx={{ fontSize: 16, flexShrink: 0 }} />
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
            {message.content}
          </Typography>
        </Box>
      )
    }
    if (message.backgroundJobNotice) {
      const state = message.backgroundJobNotice.state
      return (
        <Button
          size="small"
          color={state === 'failed' ? 'error' : state === 'cancelled' ? 'inherit' : 'primary'}
          onClick={onOpenBackgroundJobs}
          sx={{
            alignSelf: 'flex-start',
            textTransform: 'none',
            ...(state === 'cancelled' ? { color: 'text.secondary' } : {})
          }}
        >
          {`${message.content.split('\n', 1)[0]} ${chatCopy.viewBackgroundJobs}`}
        </Button>
      )
    }
    const kind = message.noticeKind
    const level: NoticeLevel =
      kind === 'model_migrated' || kind === 'remote_run_stopped' ? 'info' : 'warning'
    return (
      <NoticeRow
        persistKey={`notice:${message.id}`}
        level={level}
        title={(kind && chatEventCopy.noticeTitle[kind]) || chatEventCopy.noticeTitle.warning}
        onContentResize={onContentResize}
      >
        <NoticeBody text={message.content} />
      </NoticeRow>
    )
  }

  if (message.role === 'thinking') {
    return (
      <ThinkingBlock
        persistKey={`thinking:${message.id}`}
        content={message.content}
        durationMs={message.durationMs}
        isRunning={isThinkingRunning}
        onContentResize={onContentResize}
      />
    )
  }

  if (message.role === 'user') {
    return (
      <ChatUserMessage
        message={message}
        state={userMessageState}
        onEdit={onEditUserMessage}
        onRetry={onRetryUserMessage}
        onOpenWebUrl={onOpenWebUrl}
        onContentResize={onContentResize}
      />
    )
  }

  if (message.role === 'assistant') {
    return (
      <ChatAssistantMessage
        message={message}
        forkUserMessageId={forkUserMessageId}
        onFork={onForkUserMessage}
        onOpenLocalPath={onOpenLocalPath}
        onOpenWebUrl={onOpenWebUrl}
        onContentResize={onContentResize}
        showActions={showAssistantActions}
        isStreaming={isAssistantStreaming}
        cwd={cwd}
      />
    )
  }

  const fallbackSegments = splitPhiProtocolSegments(message.content, { settled: true })
  if (fallbackSegments.length === 0) return null
  return (
    <Box
      sx={{ alignSelf: 'stretch', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}
    >
      {fallbackSegments.map((segment, index) =>
        segment.kind === 'protocol' ? (
          <PhiProtocolBlock
            key={`protocol-${segment.tag}-${index}`}
            tag={segment.tag}
            body={segment.body}
            attributes={segment.attributes}
            onContentResize={onContentResize}
          />
        ) : (
          <MarkdownContent
            key={`md-${index}`}
            text={segment.text}
            cwd={cwd}
            onOpenLocalPath={onOpenLocalPath}
            onOpenWebUrl={onOpenWebUrl}
            allowCodeActions={false}
            showColorPalettes
          />
        )
      )}
    </Box>
  )
}, chatBubblePropsEqual)
