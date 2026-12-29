import { chatCopy } from '../../features/chat/lib/chatCopy'
import { chatEventCopy } from '../../features/chat/lib/chatEventCopy'
import { getUiLanguage, useUiLanguage } from '../../lib/i18n'
import { Box, Button, Typography } from '@mui/material'
import { memo, type ReactNode } from 'react'
import { splitPhiProtocolSegments } from '../../lib/phiProtocolTags'
import MarkdownContent, { type LocalPathKind } from '../MarkdownContent'
import { TechnicalDetailsDisclosure } from '../TechnicalDetailsDisclosure'
import { ChatAssistantMessage } from './ChatAssistantMessage'
import { PhiProtocolBlock } from './PhiProtocolBlock'
import {
  redactProviderErrorMessage,
  resolveProviderErrorNoticeView
} from '../../lib/providerErrors'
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
    prev.onGoSettings === next.onGoSettings &&
    prev.isThinkingRunning === next.isThinkingRunning &&
    prev.isAssistantStreaming === next.isAssistantStreaming &&
    prev.showAssistantActions === next.showAssistantActions &&
    prev.onOpenBackgroundJobs === next.onOpenBackgroundJobs &&
    prev.onOpenLocalPath === next.onOpenLocalPath &&
    prev.onOpenWebUrl === next.onOpenWebUrl &&
    prev.onContentResize === next.onContentResize &&
    prev.olderKernelContext?.sessionId === next.olderKernelContext?.sessionId &&
    prev.olderKernelContext?.retryTarget?.id === next.olderKernelContext?.retryTarget?.id &&
    prev.olderKernelContext?.superseded === next.olderKernelContext?.superseded &&
    prev.olderKernelContext?.onResumePrompt === next.olderKernelContext?.onResumePrompt
  )
}

function formatCompactionTimeoutDuration(ms: number): string {
  const isZh = getUiLanguage() === 'zh-CN'
  if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000)
    return isZh ? `${minutes} 分钟` : `${minutes}m`
  }
  const seconds = Math.max(1, Math.round(ms / 1000))
  return isZh ? `${seconds} 秒` : `${seconds}s`
}

function formatCompactionFailureDetail(raw: string): { summary: string; hasExtraDetail: boolean } {
  const timeoutMatch = /timed out after (\d+)ms/i.exec(raw)
  if (timeoutMatch) {
    const ms = Number(timeoutMatch[1])
    return {
      summary: chatCopy.compactionTimeoutSummary(formatCompactionTimeoutDuration(ms)),
      hasExtraDetail: true
    }
  }
  const stripped = raw.replace(/^\[[A-Z0-9_:-]+\]\s*/, '').trim()
  const singleLine = firstLine(stripped)
  return {
    summary: singleLine || firstLine(raw),
    hasExtraDetail: stripped.length === 0 || stripped.includes('\n') || stripped !== raw
  }
}

const COMPACTION_FAILURE_PREFIX_RE =
  /^(?:上下文压缩失败|Context compaction failed)\s*[：:]\s*([\s\S]+)$/

type CompactionFailureView =
  | { kind: 'expandable'; summary: string; rawDetail: string }
  | { kind: 'compact'; text: string }
  | { kind: 'plain' }

function resolveCompactionFailureView(content: string): CompactionFailureView {
  const detailMatch = COMPACTION_FAILURE_PREFIX_RE.exec(content)
  const rawDetail = redactProviderErrorMessage(detailMatch?.[1]?.trim() || '')
  if (!rawDetail) return { kind: 'plain' }
  const { summary, hasExtraDetail } = formatCompactionFailureDetail(rawDetail)
  if (hasExtraDetail) {
    return { kind: 'expandable', summary, rawDetail }
  }
  return { kind: 'compact', text: chatEventCopy.compactionFailure(summary) }
}

function CompactionNoticeRow({
  message,
  onContentResize
}: {
  message: ChatMessage
  onContentResize?: ChatContentResizeHandler
}): ReactNode {
  const failed = message.role === 'error'
  if (failed) {
    const view = resolveCompactionFailureView(message.content)
    if (view.kind === 'expandable') {
      return (
        <NoticeRow
          persistKey={`notice:${message.id}`}
          level="error"
          title={chatCopy.contextCompactionFailed}
          detail={view.summary}
          onContentResize={onContentResize}
        >
          <NoticeBody text={view.rawDetail} />
        </NoticeRow>
      )
    }
    if (view.kind === 'compact') {
      const Icon = PhiIcons.state.blocked
      return (
        <Box
          role="alert"
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            minWidth: 0,
            px: 0.5,
            py: 0.5,
            color: 'error.main'
          }}
        >
          <Icon aria-hidden sx={{ fontSize: 16, flexShrink: 0 }} />
          <Typography component="span" variant="body2" noWrap>
            {view.text}
          </Typography>
        </Box>
      )
    }
  }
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

function ErrorMessageBubble({
  message,
  olderKernelContext,
  onGoSettings,
  onOpenBackgroundJobs,
  onContentResize
}: {
  message: ChatMessage
  olderKernelContext?: OlderKernelBusyContext
  onGoSettings: () => void
  onOpenBackgroundJobs: () => void
  onContentResize?: ChatContentResizeHandler
}): ReactNode {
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
        persistKey={`notice:${message.id}`}
        level="error"
        title={chatEventCopy.noticeTitle[message.noticeKind] ?? chatEventCopy.noticeTitle.error}
        detail={
          message.noticeKind === 'tool_policy_denied' || message.noticeKind === 'runtime_failure'
            ? firstLine(message.content)
            : undefined
        }
        onContentResize={onContentResize}
      >
        <NoticeBody text={message.content} />
      </NoticeRow>
    )
  }
  const view = resolveProviderErrorNoticeView(message.content, message.providerError)
  return (
    <NoticeRow
      persistKey={`notice:${message.id}`}
      level="error"
      title={view.title}
      detail={view.detail}
      action={
        view.action === 'providerSettings' ? (
          <Button size="small" onClick={onGoSettings} sx={{ minHeight: 32, py: 0 }}>
            {view.actionLabel}
          </Button>
        ) : undefined
      }
      onContentResize={onContentResize}
    >
      {view.expandedBodyText !== null ? <NoticeBody text={view.expandedBodyText} /> : null}
      {view.technicalDetails ? (
        <TechnicalDetailsDisclosure
          details={view.technicalDetails}
          defaultExpanded={view.defaultExpandTechnicalDetails}
          onToggle={onContentResize}
        />
      ) : null}
    </NoticeRow>
  )
}

function WarningMessageBubble({
  message,
  onOpenBackgroundJobs,
  onContentResize
}: {
  message: ChatMessage
  onOpenBackgroundJobs: () => void
  onContentResize?: ChatContentResizeHandler
}): ReactNode {
  if (message.shellJob) {
    return (
      <ChatShellJobCard
        job={message.shellJob}
        onOpenBackgroundJobs={onOpenBackgroundJobs}
        onContentResize={onContentResize}
      />
    )
  }
  if (message.noticeKind === 'run_interrupted') {
    return (
      <Box
        role="status"
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 0.75,
          px: 0.5,
          py: 0.5,
          minWidth: 0,
          color: 'text.secondary'
        }}
      >
        <PhiIcons.state.warning
          aria-hidden
          sx={{ fontSize: 16, flexShrink: 0, mt: '2px', color: 'warning.main' }}
        />
        <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
          {message.content}
        </Typography>
      </Box>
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
    const notice = message.backgroundJobNotice
    const state = notice.state
    const attempts = notice.attemptCount ?? 1
    const headline =
      notice.formatSummaryLine?.(attempts) ?? notice.summaryLine ?? firstLine(message.content)
    return (
      <Button
        size="small"
        color={state === 'failed' ? 'error' : state === 'cancelled' ? 'inherit' : 'primary'}
        onClick={onOpenBackgroundJobs}
        sx={{
          alignSelf: 'flex-start',
          textTransform: 'none',
          textAlign: 'left',
          ...(state === 'cancelled' ? { color: 'text.secondary' } : {})
        }}
      >
        {`${headline} ${chatCopy.viewBackgroundJobs}`}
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

function FallbackProtocolBubble({
  content,
  cwd,
  onOpenLocalPath,
  onOpenWebUrl,
  onContentResize
}: {
  content: string
  cwd: string
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onContentResize?: ChatContentResizeHandler
}): ReactNode {
  const fallbackSegments = splitPhiProtocolSegments(content, { settled: true })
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
    return <ApprovalTimelineCard approval={message.approval} onContentResize={onContentResize} />
  }
  if (message.contextCompaction) {
    return <CompactionNoticeRow message={message} onContentResize={onContentResize} />
  }
  if (message.role === 'error') {
    return (
      <ErrorMessageBubble
        message={message}
        olderKernelContext={olderKernelContext}
        onGoSettings={onGoSettings}
        onOpenBackgroundJobs={onOpenBackgroundJobs}
        onContentResize={onContentResize}
      />
    )
  }
  if (message.role === 'warning') {
    return (
      <WarningMessageBubble
        message={message}
        onOpenBackgroundJobs={onOpenBackgroundJobs}
        onContentResize={onContentResize}
      />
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
  return (
    <FallbackProtocolBubble
      content={message.content}
      cwd={cwd}
      onOpenLocalPath={onOpenLocalPath}
      onOpenWebUrl={onOpenWebUrl}
      onContentResize={onContentResize}
    />
  )
}, chatBubblePropsEqual)
