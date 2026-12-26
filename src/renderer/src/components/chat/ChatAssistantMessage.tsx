import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  resolveStreamingProtocolSegments,
  stripPhiProtocolBlocks,
  type PhiProtocolSegment,
  type StreamingProtocolCacheState
} from '../../lib/phiProtocolTags'
import { stripSuggestedNextActionFromText } from '../../lib/suggestedNextAction'
import { Box, IconButton } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PhiIcons } from '../../icons'
import {
  resolveStreamingStructuredJsonSegments,
  splitStructuredJsonSegments,
  type StreamingStructuredJsonCacheState
} from '../../lib/structuredJson'
import type { ChatMessage } from '../../types'
import MarkdownContent, { type LocalPathKind } from '../MarkdownContent'
import { PhiProtocolBlock } from './PhiProtocolBlock'
import StructuredJsonView from './StructuredJsonView'
import type { ChatContentResizeHandler } from './useCollapseResizeNotifier'

const CopyIcon = PhiIcons.action.copy
const CopiedIcon = PhiIcons.state.check
const ForkIcon = PhiIcons.action.fork

const ASSISTANT_ROOT_BASE_SX = {
  alignSelf: 'stretch',
  minWidth: 0
} as const

const ASSISTANT_ROOT_WITH_ACTIONS_SX = {
  ...ASSISTANT_ROOT_BASE_SX,
  '& [data-phi-assistant-message-actions="true"]': {
    opacity: 0,
    pointerEvents: 'none',
    transform: 'translateY(-2px)',
    transition: 'opacity 120ms, transform 120ms'
  },
  '&:hover [data-phi-assistant-message-actions="true"], &:focus-within [data-phi-assistant-message-actions="true"]':
    {
      opacity: 1,
      pointerEvents: 'auto',
      transform: 'translateY(0)'
    },
  '@media (hover: none)': {
    '& [data-phi-assistant-message-actions="true"]': {
      opacity: 1,
      pointerEvents: 'auto',
      transform: 'none'
    }
  }
} as const

const SEGMENTS_STACK_SX = { display: 'flex', flexDirection: 'column', gap: 1 } as const
const ACTIONS_ROW_SX = { display: 'flex', alignItems: 'center', gap: 0.5, minHeight: 28 } as const
const ACTION_BTN_SX = { width: 28, height: 28, color: 'text.secondary' } as const

type AssistantRenderSegment =
  | ReturnType<typeof splitStructuredJsonSegments>[number]
  | { kind: 'protocol'; tag: string; attributes: Record<string, string>; body: string }

function buildAssistantRenderSegments(
  protocolSegments: readonly PhiProtocolSegment[],
  isStreaming: boolean,
  jsonCacheRef: { current: StreamingStructuredJsonCacheState | null }
): AssistantRenderSegment[] {
  if (protocolSegments.length === 1 && protocolSegments[0].kind === 'text') {
    const resolved = resolveStreamingStructuredJsonSegments(
      protocolSegments[0].text,
      isStreaming,
      jsonCacheRef.current
    )
    jsonCacheRef.current = resolved
    return resolved.segments
  }
  jsonCacheRef.current = null
  const settled = !isStreaming
  const out: AssistantRenderSegment[] = []
  for (const segment of protocolSegments) {
    if (segment.kind === 'protocol') {
      out.push(segment)
    } else {
      out.push(...splitStructuredJsonSegments(segment.text, { settled }))
    }
  }
  return out
}

export const ChatAssistantMessage = memo(function ChatAssistantMessage({
  message,
  forkUserMessageId,
  onFork,
  onOpenLocalPath,
  onOpenWebUrl,
  onContentResize,
  showActions = true,
  isStreaming = false,
  cwd
}: {
  message: ChatMessage
  forkUserMessageId?: string
  onFork?: (messageId: string) => void
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onContentResize?: ChatContentResizeHandler
  showActions?: boolean
  isStreaming?: boolean
  cwd: string
}): React.JSX.Element | null {
  useUiLanguage()
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    },
    []
  )

  // Composer placeholder only surfaces suggested next actions once generation settles (`!isGenerating`).
  // Deferring trailing stripping until `!isStreaming` avoids mid-token flicker and O(N) per-frame splits.
  const displayContent =
    showActions && !isStreaming
      ? stripSuggestedNextActionFromText(message.content)
      : message.content
  const protocolCacheRef = useRef<StreamingProtocolCacheState | null>(null)
  const jsonCacheRef = useRef<StreamingStructuredJsonCacheState | null>(null)
  const segments = useMemo(() => {
    const resolved = resolveStreamingProtocolSegments(
      displayContent,
      isStreaming,
      protocolCacheRef.current
    )
    protocolCacheRef.current = resolved
    return buildAssistantRenderSegments(resolved.segments, isStreaming, jsonCacheRef)
  }, [displayContent, isStreaming])
  const singleSegment = segments.length === 1 ? segments[0] : null

  const handleCopyClick = useCallback((): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    const textToCopy = stripPhiProtocolBlocks(displayContent) || displayContent
    void navigator.clipboard.writeText(textToCopy).then(
      () => {
        setCopied(true)
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1200)
      },
      () => {
        setCopied(false)
      }
    )
  }, [displayContent])

  const handleForkClick = useCallback((): void => {
    if (onFork && forkUserMessageId) onFork(forkUserMessageId)
  }, [forkUserMessageId, onFork])

  if (segments.length === 0) return null

  return (
    <Box sx={showActions ? ASSISTANT_ROOT_WITH_ACTIONS_SX : ASSISTANT_ROOT_BASE_SX}>
      {singleSegment?.kind === 'protocol' ? (
        <PhiProtocolBlock
          tag={singleSegment.tag}
          body={singleSegment.body}
          attributes={singleSegment.attributes}
          onContentResize={onContentResize}
        />
      ) : singleSegment?.kind === 'json' ? (
        <StructuredJsonView value={singleSegment.value} label={singleSegment.label} />
      ) : singleSegment?.kind === 'markdown' ? (
        <MarkdownContent
          text={singleSegment.text}
          cwd={cwd}
          onOpenLocalPath={onOpenLocalPath}
          onOpenWebUrl={onOpenWebUrl}
          allowCodeActions
          showColorPalettes
          isStreaming={isStreaming}
        />
      ) : (
        <Box sx={SEGMENTS_STACK_SX}>
          {segments.map((segment, index) =>
            segment.kind === 'protocol' ? (
              <PhiProtocolBlock
                key={`protocol-${segment.tag}-${index}`}
                tag={segment.tag}
                body={segment.body}
                attributes={segment.attributes}
                onContentResize={onContentResize}
              />
            ) : segment.kind === 'json' ? (
              <StructuredJsonView
                key={`json-${index}`}
                value={segment.value}
                label={segment.label}
              />
            ) : (
              <MarkdownContent
                key={`md-${index}`}
                text={segment.text}
                cwd={cwd}
                onOpenLocalPath={onOpenLocalPath}
                onOpenWebUrl={onOpenWebUrl}
                allowCodeActions
                showColorPalettes
                isStreaming={isStreaming && index === segments.length - 1}
              />
            )
          )}
        </Box>
      )}
      {showActions && segments.length > 0 && (
        <Box data-phi-assistant-message-actions="true" sx={ACTIONS_ROW_SX}>
          <IconButton
            type="button"
            size="small"
            aria-label={copied ? chatCopy.messageCopied : chatCopy.copyMessage}
            title={copied ? chatCopy.messageCopied : chatCopy.copyMessage}
            onClick={handleCopyClick}
            sx={ACTION_BTN_SX}
          >
            {copied ? <CopiedIcon size={14} /> : <CopyIcon size={14} />}
          </IconButton>
          {onFork && forkUserMessageId && (
            <IconButton
              type="button"
              size="small"
              data-testid="gui-e2e-fork-message"
              aria-label={chatCopy.forkConversationFromThisMessage}
              title={chatCopy.forkConversationFromThisMessage}
              onClick={handleForkClick}
              sx={ACTION_BTN_SX}
            >
              <ForkIcon size={14} />
            </IconButton>
          )}
        </Box>
      )}
    </Box>
  )
})
