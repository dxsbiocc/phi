import { Box } from '@mui/material'
import { memo, useCallback, type ReactNode } from 'react'
import { sameRenderGroup } from '../../lib/chatListMemo'
import type { RenderGroup } from '../../lib/chatRenderGroups'
import type { UiLanguage } from '../../lib/i18n'

// Matches the vertical rhythm the previous flex `gap: 2` (16px) gave every
// group — moved onto each row's own top padding so a row's measured height
// (used for virtual-window math) includes the gap that follows it.
const CHAT_VIRTUAL_ROW_GAP_PT = 2

const VIRTUAL_ROW_HIGHLIGHT_SX = {
  borderRadius: 2,
  boxShadow: '0 0 0 2px rgba(250, 204, 21, 0.75)',
  bgcolor: 'rgba(250, 204, 21, 0.12)',
  transition: 'background-color 0.4s ease, box-shadow 0.4s ease'
} as const

const FIRST_VIRTUAL_ROW_SX = {
  display: 'flex',
  flexDirection: 'column',
  pt: 0,
  minWidth: 0
} as const

const SUBSEQUENT_VIRTUAL_ROW_SX = {
  display: 'flex',
  flexDirection: 'column',
  pt: CHAT_VIRTUAL_ROW_GAP_PT,
  minWidth: 0
} as const

const FIRST_VIRTUAL_ROW_HIGHLIGHTED_SX = {
  ...FIRST_VIRTUAL_ROW_SX,
  ...VIRTUAL_ROW_HIGHLIGHT_SX
} as const

const SUBSEQUENT_VIRTUAL_ROW_HIGHLIGHTED_SX = {
  ...SUBSEQUENT_VIRTUAL_ROW_SX,
  ...VIRTUAL_ROW_HIGHLIGHT_SX
} as const

type ChatVirtualRowShellProps = {
  group: RenderGroup
  index: number
  uiLanguage: UiLanguage
  highlighted?: boolean
  onMeasure: (groupKey: string, element: HTMLDivElement | null) => void
  renderGroup: (group: RenderGroup, index: number) => ReactNode
}

function chatVirtualRowShellPropsEqual(
  prev: ChatVirtualRowShellProps,
  next: ChatVirtualRowShellProps
): boolean {
  return (
    prev.index === next.index &&
    prev.uiLanguage === next.uiLanguage &&
    prev.highlighted === next.highlighted &&
    prev.onMeasure === next.onMeasure &&
    prev.renderGroup === next.renderGroup &&
    sameRenderGroup(prev.group, next.group)
  )
}

export const ChatVirtualRowShell = memo(function ChatVirtualRowShell({
  group,
  index,
  highlighted = false,
  onMeasure,
  renderGroup
}: ChatVirtualRowShellProps): ReactNode {
  const groupKey = group.key
  const onRowRef = useCallback(
    (element: HTMLDivElement | null) => onMeasure(groupKey, element),
    [groupKey, onMeasure]
  )
  const rowSx =
    index === 0
      ? highlighted
        ? FIRST_VIRTUAL_ROW_HIGHLIGHTED_SX
        : FIRST_VIRTUAL_ROW_SX
      : highlighted
        ? SUBSEQUENT_VIRTUAL_ROW_HIGHLIGHTED_SX
        : SUBSEQUENT_VIRTUAL_ROW_SX

  return (
    <Box
      ref={onRowRef}
      data-phi-group-key={groupKey}
      data-phi-search-highlighted={highlighted ? 'true' : undefined}
      sx={rowSx}
    >
      {renderGroup(group, index)}
    </Box>
  )
}, chatVirtualRowShellPropsEqual)
