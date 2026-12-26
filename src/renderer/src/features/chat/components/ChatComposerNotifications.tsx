import { Button, CircularProgress } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'

import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import type { RemoteProjectConnectionState } from '../../../../../shared/projectLocation'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { PhiIcons } from '../../../icons'
import { defineCopy, useUiLanguage } from '../../../lib/i18n'
import {
  formatRemoteConnectionDetail,
  formatRemoteConnectionMessage,
  formatRemoteConnectionTitle,
  isRemoteConnectionBlocked,
  isRemoteSettingsRelevant,
  remoteConnectionCopy
} from '../../../lib/remoteConnectionPresentation'
import type { ChatTranscriptSource } from '../lib/chatTranscriptSource'
import {
  detectComposerSuggestions,
  persistDismissedComposerNotificationKey,
  readDismissedComposerNotificationKeys,
  type ComposerSuggestion
} from '../lib/composerNotifications'
import { formatTokens } from '../lib/contextUsagePresentation'
import {
  ComposerNotificationStack,
  type ComposerNotificationItem
} from './ComposerNotificationStack'

const LearnIcon = PhiIcons.entity.skill
const CapabilityIcon = PhiIcons.entity.plugin
const EnvIcon = PhiIcons.entity.wrapper
const ContextIcon = PhiIcons.settings.memory
const QueueIcon = PhiIcons.state.pending

const notificationsCopy = defineCopy(
  {
    learnTitle: (count: number) => `Resolved ${count} failure${count > 1 ? 's' : ''} in this turn`,
    learnBody: 'Click to prefill /learn and distill verified lessons into Memory, Skill, or Agent',
    learnBadge: '/learn',
    learnDismiss: 'Dismiss learning suggestion',
    capTitle: (count: number) =>
      `${count} Skill/Agent file edit${count > 1 ? 's' : ''} not yet validated`,
    capBody: 'Click to prefill a validation prompt and hot-reload via capability_validate',
    capBadge: 'Validate',
    capDismiss: 'Dismiss validation reminder',
    capPrompt:
      'Run capability_validate on the Skill or Agent files created or edited in this turn and hot-reload them.',
    envTitle: 'Missing dependency or environment error detected',
    envBody: 'Click to prefill a diagnostic prompt and get an actionable environment fix',
    envBadge: 'Diagnose',
    envDismiss: 'Dismiss environment reminder',
    envPrompt:
      'Diagnose the missing dependency or environment error above and provide an actionable fix.',
    ctxTitle: (percent: number) => `Context usage reached ${percent}%`,
    ctxBodyCompact: (used: string, total: string) =>
      `${used} / ${total} tokens used — click to compact context now`,
    ctxBodyArchive: (used: string, total: string) =>
      `${used} / ${total} tokens used — click to distill key findings via /learn`,
    ctxBadgeCompact: 'Compact',
    ctxBadgeArchive: '/learn',
    ctxDismiss: 'Dismiss context usage reminder',
    ctxArchivePrompt: '/learn Distill key verified findings before context compaction',
    queueTitleWithLimit: (maxConcurrent: number, position?: number) =>
      position !== undefined
        ? `Concurrency limit reached (${maxConcurrent}/${maxConcurrent}) · Queued #${position}`
        : `Concurrency limit reached (${maxConcurrent}/${maxConcurrent}) · Queued`,
    queueTitle: (position?: number) =>
      position !== undefined ? `Queued (#${position})` : 'Queued',
    queueBody:
      'Will start automatically as soon as an active slot frees up. Earlier tasks are not interrupted.',
    queueBadgeSettings: 'Limit',
    queueDismiss: 'Dismiss queue notice'
  },
  {
    learnTitle: (count: number) => `已从 ${count} 次报错中排障恢复`,
    learnBody: '点击预填 /learn，将本轮排障经验沉淀为项目记忆、Skill 或 Agent',
    learnBadge: '/learn',
    learnDismiss: '忽略本次提示',
    capTitle: (count: number) => `检测到 ${count} 处未校验的 Skill / Agent 修改`,
    capBody: '点击预填校验指令，运行 capability_validate 完成校验并热重载',
    capBadge: '校验并重载',
    capDismiss: '忽略校验提醒',
    capPrompt: '请对本轮新增或修改的 Skill / Agent 运行 capability_validate 完成校验并热重载。',
    envTitle: '检测到缺失依赖或运行环境报错',
    envBody: '点击预填诊断指令，排查缺失包或环境问题并给出修复方案',
    envBadge: '环境诊断',
    envDismiss: '忽略环境提醒',
    envPrompt: '请诊断刚才缺失依赖或运行环境的报错原因，并给出可执行的修复方案。',
    ctxTitle: (percent: number) => `上下文已使用 ${percent}%`,
    ctxBodyCompact: (used: string, total: string) =>
      `已使用 ${used} / ${total} tokens — 点击立即压缩上下文释放空间`,
    ctxBodyArchive: (used: string, total: string) =>
      `已使用 ${used} / ${total} tokens — 点击预填 /learn 先归档关键结论`,
    ctxBadgeCompact: '压缩上下文',
    ctxBadgeArchive: '/learn',
    ctxDismiss: '忽略上下文提醒',
    ctxArchivePrompt: '/learn 总结当前关键实证结论并归档',
    queueTitleWithLimit: (maxConcurrent: number, position?: number) =>
      position !== undefined
        ? `并发已满 (${maxConcurrent}/${maxConcurrent}) · 排队中（第 ${position} 位）`
        : `并发已满 (${maxConcurrent}/${maxConcurrent}) · 排队中`,
    queueTitle: (position?: number) =>
      position !== undefined ? `排队中（第 ${position} 位）` : '排队中',
    queueBody: '有空位后将自动开始执行，不会中断前面正在运行的任务。',
    queueBadgeSettings: '调整上限',
    queueDismiss: '关闭排队提示'
  }
)

export interface QueuedRunNotice {
  readonly runId?: string
  readonly position?: number
  readonly maxConcurrentRuns?: number
}

export interface RemoteConnectionBannerProps {
  readonly hostAlias?: string
  readonly connection: RemoteProjectConnectionState
  readonly onRetry: () => void
  readonly onOpenRemoteSettings?: () => void
}

export interface ChatComposerNotificationsProps {
  messages: ChatTranscriptSource
  sessionScopeKey: string
  contextUsage?: ContextUsageSnapshot | null
  contextCompacting?: boolean
  queuedRun?: QueuedRunNotice | null
  remoteConnection?: RemoteConnectionBannerProps | null
  enabled: boolean
  onPrefillPrompt: (prompt: string) => void
  onCompactContext?: () => void
  onOpenSettings?: () => void
}

function buildNotificationItem(
  entry: ComposerSuggestion,
  scopedId: string,
  dismissKey: (key: string) => void,
  onPrefillPrompt: (prompt: string) => void,
  onCompactContext?: () => void
): ComposerNotificationItem {
  switch (entry.kind) {
    case 'proactive_learn':
      return {
        id: scopedId,
        title: notificationsCopy.learnTitle(entry.suggestion.failedToolCount),
        body: notificationsCopy.learnBody,
        badge: notificationsCopy.learnBadge,
        tone: 'primary',
        icon: <LearnIcon fontSize="small" />,
        dismissLabel: notificationsCopy.learnDismiss,
        onAction: () => {
          dismissKey(scopedId)
          onPrefillPrompt(entry.suggestion.prompt)
        },
        onDismiss: () => dismissKey(scopedId)
      }
    case 'unvalidated_capability_edit':
      return {
        id: scopedId,
        title: notificationsCopy.capTitle(entry.editedCount),
        body: notificationsCopy.capBody,
        badge: notificationsCopy.capBadge,
        tone: 'info',
        icon: <CapabilityIcon fontSize="small" />,
        dismissLabel: notificationsCopy.capDismiss,
        onAction: () => {
          dismissKey(scopedId)
          onPrefillPrompt(notificationsCopy.capPrompt)
        },
        onDismiss: () => dismissKey(scopedId)
      }
    case 'environment_failure':
      return {
        id: scopedId,
        title: notificationsCopy.envTitle,
        body: notificationsCopy.envBody,
        badge: notificationsCopy.envBadge,
        tone: 'warning',
        icon: <EnvIcon fontSize="small" />,
        dismissLabel: notificationsCopy.envDismiss,
        onAction: () => {
          dismissKey(scopedId)
          onPrefillPrompt(notificationsCopy.envPrompt)
        },
        onDismiss: () => dismissKey(scopedId)
      }
    case 'high_context_usage': {
      const used = formatTokens(entry.tokens)
      const total = formatTokens(entry.contextWindow)
      const canCompact = typeof onCompactContext === 'function'
      return {
        id: scopedId,
        title: notificationsCopy.ctxTitle(entry.percent),
        body: canCompact
          ? notificationsCopy.ctxBodyCompact(used, total)
          : notificationsCopy.ctxBodyArchive(used, total),
        badge: canCompact ? notificationsCopy.ctxBadgeCompact : notificationsCopy.ctxBadgeArchive,
        tone: 'warning',
        icon: <ContextIcon fontSize="small" />,
        dismissLabel: notificationsCopy.ctxDismiss,
        onAction: () => {
          if (canCompact) {
            onCompactContext()
          } else {
            dismissKey(scopedId)
            onPrefillPrompt(notificationsCopy.ctxArchivePrompt)
          }
        },
        onDismiss: () => dismissKey(scopedId)
      }
    }
  }
}

function buildQueuedRunItem(args: {
  queuedRun: QueuedRunNotice
  sessionScopeKey: string
  dismissedQueuedRunKeys: Set<string>
  dismissedFallbackScope: string | null
  onOpenSettings?: () => void
  onDismiss: (runKey: string | null, scopeKey: string) => void
}): ComposerNotificationItem | null {
  const runKey = args.queuedRun.runId
    ? `${args.sessionScopeKey}:queued:${args.queuedRun.runId}`
    : null
  if (
    runKey
      ? args.dismissedQueuedRunKeys.has(runKey)
      : args.dismissedFallbackScope === args.sessionScopeKey
  ) {
    return null
  }
  const queuedKey = runKey ?? `${args.sessionScopeKey}:queued:active`
  const title =
    typeof args.queuedRun.maxConcurrentRuns === 'number'
      ? notificationsCopy.queueTitleWithLimit(
          args.queuedRun.maxConcurrentRuns,
          args.queuedRun.position
        )
      : notificationsCopy.queueTitle(args.queuedRun.position)
  return {
    id: queuedKey,
    title,
    body: notificationsCopy.queueBody,
    ...(args.onOpenSettings ? { badge: notificationsCopy.queueBadgeSettings } : {}),
    tone: 'info',
    icon: <QueueIcon fontSize="small" />,
    dismissLabel: notificationsCopy.queueDismiss,
    ...(args.onOpenSettings ? { onAction: args.onOpenSettings } : {}),
    onDismiss: () => args.onDismiss(runKey, args.sessionScopeKey)
  }
}

function buildRemoteConnectionItem(args: {
  remoteConnection: RemoteConnectionBannerProps
  sessionScopeKey: string
  dismissedRemoteKey: string | null
  onDismiss: (key: string) => void
}): ComposerNotificationItem | null {
  const { hostAlias, connection, onRetry, onOpenRemoteSettings } = args.remoteConnection
  const phase = connection.phase
  if (phase === 'unchecked' || phase === 'reachable') return null
  const connecting = phase === 'connecting'
  const message = formatRemoteConnectionMessage(connection, connecting)
  const title = formatRemoteConnectionTitle(hostAlias, message)

  if (connecting) {
    return {
      id: `${args.sessionScopeKey}:remote:connecting`,
      title,
      tone: 'info',
      role: 'status',
      ariaLive: 'polite',
      dataAttributes: { 'data-remote-connection-phase': phase },
      icon: <CircularProgress size={16} color="inherit" />
    }
  }

  const incidentKey = `${args.sessionScopeKey}:remote:${phase}:${message}:${connection.checkedAt ?? ''}`
  if (args.dismissedRemoteKey === incidentKey) return null

  const blocked = isRemoteConnectionBlocked(phase)
  const settingsRelevant = isRemoteSettingsRelevant(phase)
  const body = formatRemoteConnectionDetail(connection, phase)
  const StatusIcon = blocked ? PhiIcons.state.blocked : PhiIcons.state.warning

  return {
    id: incidentKey,
    title,
    ...(body ? { body } : {}),
    tone: blocked ? 'error' : 'warning',
    role: blocked ? 'alert' : 'status',
    ariaLive: blocked ? 'assertive' : 'polite',
    dataAttributes: { 'data-remote-connection-phase': phase },
    icon: <StatusIcon sx={{ fontSize: 18 }} />,
    dismissLabel: remoteConnectionCopy.dismissRemoteNotice,
    actions: (
      <>
        <LabeledIconButton
          label={remoteConnectionCopy.reconnect}
          size="small"
          onClick={onRetry}
          sx={(theme) => ({
            width: 26,
            height: 26,
            p: 0,
            color: 'text.secondary',
            transition: 'background-color 150ms ease, color 150ms ease',
            '&:hover': {
              color: 'text.primary',
              bgcolor: alpha(theme.palette.text.primary, 0.08)
            }
          })}
        >
          <PhiIcons.action.refresh size={15} aria-hidden />
        </LabeledIconButton>
        {settingsRelevant && onOpenRemoteSettings ? (
          <Button
            size="small"
            variant="text"
            color="inherit"
            onClick={onOpenRemoteSettings}
            sx={{
              fontSize: '0.74rem',
              color: 'text.secondary',
              minHeight: 26,
              px: 0.75,
              '&:hover': { color: 'text.primary' }
            }}
          >
            {remoteConnectionCopy.settingsRemote}
          </Button>
        ) : null}
      </>
    ),
    onDismiss: () => args.onDismiss(incidentKey)
  }
}

export const ChatComposerNotifications = memo(function ChatComposerNotifications({
  messages,
  sessionScopeKey,
  contextUsage = null,
  contextCompacting = false,
  queuedRun = null,
  remoteConnection = null,
  enabled,
  onPrefillPrompt,
  onCompactContext,
  onOpenSettings
}: ChatComposerNotificationsProps): React.JSX.Element | null {
  const uiLanguage = useUiLanguage()

  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() =>
    readDismissedComposerNotificationKeys()
  )
  const [dismissedQueuedRunKeys, setDismissedQueuedRunKeys] = useState<Set<string>>(() => new Set())
  const [dismissedFallbackScope, setDismissedFallbackScope] = useState<string | null>(null)
  const [dismissedRemoteKey, setDismissedRemoteKey] = useState<string | null>(null)

  const remotePhase = remoteConnection?.connection.phase
  useEffect(() => {
    if (!queuedRun && dismissedFallbackScope !== null) {
      setDismissedFallbackScope(null)
    }
  }, [dismissedFallbackScope, queuedRun])

  useEffect(() => {
    if (
      dismissedRemoteKey !== null &&
      (!remoteConnection || remotePhase === 'connecting' || remotePhase === 'reachable')
    ) {
      setDismissedRemoteKey(null)
    }
  }, [dismissedRemoteKey, remoteConnection, remotePhase])

  const dismissKey = useCallback((key: string) => {
    setDismissedKeys(persistDismissedComposerNotificationKey(key))
  }, [])
  const dismissQueued = useCallback((runKey: string | null, scopeKey: string) => {
    if (runKey) {
      setDismissedQueuedRunKeys((prev) => new Set(prev).add(runKey))
    } else {
      setDismissedFallbackScope(scopeKey)
    }
  }, [])
  const dismissRemote = useCallback((key: string) => {
    setDismissedRemoteKey(key)
  }, [])

  const ctxPercent = contextUsage?.percent
  const ctxTokens = contextUsage?.tokens
  const ctxWindow = contextUsage?.contextWindow
  const suggestions = useMemo(
    () =>
      enabled
        ? detectComposerSuggestions({
            messages,
            contextUsage:
              ctxPercent !== undefined && ctxTokens !== undefined && ctxWindow !== undefined
                ? { percent: ctxPercent, tokens: ctxTokens, contextWindow: ctxWindow }
                : null,
            contextCompacting
          })
        : [],
    [contextCompacting, ctxPercent, ctxTokens, ctxWindow, enabled, messages]
  )

  const items = useMemo<ComposerNotificationItem[]>(() => {
    void uiLanguage
    const next: ComposerNotificationItem[] = []
    if (remoteConnection) {
      const remoteItem = buildRemoteConnectionItem({
        remoteConnection,
        sessionScopeKey,
        dismissedRemoteKey,
        onDismiss: dismissRemote
      })
      if (remoteItem) next.push(remoteItem)
    }
    if (queuedRun) {
      const queuedItem = buildQueuedRunItem({
        queuedRun,
        sessionScopeKey,
        dismissedQueuedRunKeys,
        dismissedFallbackScope,
        onOpenSettings,
        onDismiss: dismissQueued
      })
      if (queuedItem) next.push(queuedItem)
    }

    if (enabled) {
      for (const entry of suggestions) {
        const scopedId = `${sessionScopeKey}:${entry.id}`
        if (dismissedKeys.has(scopedId)) continue
        next.push(
          buildNotificationItem(entry, scopedId, dismissKey, onPrefillPrompt, onCompactContext)
        )
      }
    }
    return next
  }, [
    dismissKey,
    dismissQueued,
    dismissRemote,
    dismissedFallbackScope,
    dismissedKeys,
    dismissedQueuedRunKeys,
    dismissedRemoteKey,
    enabled,
    onCompactContext,
    onOpenSettings,
    onPrefillPrompt,
    queuedRun,
    remoteConnection,
    sessionScopeKey,
    suggestions,
    uiLanguage
  ])

  if (items.length === 0) return null
  return <ComposerNotificationStack items={items} />
})
