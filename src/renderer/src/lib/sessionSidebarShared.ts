import { navigationCopy } from './navigationCopy'
// Non-component helpers shared by SessionSidebar, ProjectRow, and SessionRow.
import type { Modifier } from '@dnd-kit/core'
import type { SessionSummary } from '../types'
import { messageContentTitleText } from '../../../shared/sessionTitle'

export const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0
})

export const VERTICAL_AXIS_MODIFIERS: Modifier[] = [restrictToVerticalAxis]

// Restrict dnd-kit auto-scroll to the vertical axis so dragging horizontally
// across the narrow sidebar never triggers 200Hz horizontal scroll polling.
export const SIDEBAR_AUTO_SCROLL_OPTIONS = {
  threshold: { x: 0, y: 0.15 }
} as const

export const DRAG_DELETE_OUTSIDE_MARGIN_PX = 48

export function isPointOutsideDragDeleteBounds(
  point: { x: number; y: number },
  bounds: { left: number; right: number; top: number; bottom: number },
  marginPx = DRAG_DELETE_OUTSIDE_MARGIN_PX
): boolean {
  return (
    point.x < bounds.left - marginPx ||
    point.x > bounds.right + marginPx ||
    point.y < bounds.top - marginPx ||
    point.y > bounds.bottom + marginPx
  )
}

// One consistent scale for every row/button label in the sidebar — mixing
// MUI's own defaults (Button ~14px, ListItemText primary ~16px) made items
// that sit right next to each other read as visually mismatched.
export const ROW_LABEL_FONT_SIZE = '0.875rem'
export const ROW_META_FONT_SIZE = '0.8rem'
export const plainSidebarRowSx = {
  backgroundColor: 'transparent !important',
  '&:hover': { backgroundColor: 'transparent !important' },
  '&.Mui-selected': {
    backgroundColor: 'transparent !important'
  },
  '&.Mui-selected:hover': { backgroundColor: 'transparent !important' }
} as const

export function editableSessionTitle(session: SessionSummary): string {
  return (
    messageContentTitleText(session.name) ||
    messageContentTitleText(session.firstMessage) ||
    navigationCopy.newConversation
  )
}

export function sessionTitle(session: SessionSummary): string {
  const raw = editableSessionTitle(session)
  return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw
}
