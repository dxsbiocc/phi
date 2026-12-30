import type { Theme } from '@mui/material/styles'
import { chatContentMaxWidth } from '../../layout'
import { composerPillGlassStyles } from './composerControlStyles'

export const MESSAGE_LIST_ROOT_SX = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  // Let messages fade through the composer's top gutter instead of stopping above it.
  mb: -1.5,
  '@container phi-chat (max-width: 560px)': { mb: -1 }
} as const

export const HISTORY_PAGING_SX = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexWrap: 'wrap',
  gap: 0.5,
  flexShrink: 0,
  px: 1
} as const

export const MESSAGE_SCROLL_CONTAINER_SX = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
  maskImage: 'linear-gradient(to bottom, #000 calc(100% - 24px), transparent)',
  '@container phi-chat (max-width: 560px)': {
    maskImage: 'linear-gradient(to bottom, #000 calc(100% - 12px), transparent)'
  }
} as const

const VIRTUAL_LIST_BASE_SX = {
  maxWidth: `var(--phi-chat-content-max-width, ${chatContentMaxWidth}px)`,
  // Use the full chat container, including the scrollbar slot, like the composer.
  width: 'calc(100cqw - 2 * var(--phi-chat-gutter, 16px))',
  ml: `max(var(--phi-chat-gutter, 16px), calc((100cqw - var(--phi-chat-content-max-width, ${chatContentMaxWidth}px)) / 2))`,
  minWidth: 0,
  pt: 3
} as const

const VIRTUAL_LIST_COMPACT_BASE_SX = {
  width: 'calc(100cqw - 2 * var(--phi-chat-compact-gutter, 8px))',
  ml: 'var(--phi-chat-compact-gutter, 8px)',
  pt: 1.5
} as const

export const VIRTUAL_LIST_SX_WITH_DOCK = {
  ...VIRTUAL_LIST_BASE_SX,
  pb: 7.5,
  '@container phi-chat (max-width: 560px)': { ...VIRTUAL_LIST_COMPACT_BASE_SX, pb: 7 }
} as const

export const VIRTUAL_LIST_SX_GENERATING = {
  ...VIRTUAL_LIST_BASE_SX,
  pb: 6,
  '@container phi-chat (max-width: 560px)': { ...VIRTUAL_LIST_COMPACT_BASE_SX, pb: 3 }
} as const

export const VIRTUAL_LIST_SX_IDLE = {
  ...VIRTUAL_LIST_BASE_SX,
  pb: 3,
  '@container phi-chat (max-width: 560px)': { ...VIRTUAL_LIST_COMPACT_BASE_SX, pb: 1.5 }
} as const

const JUMP_TO_LATEST_BASE_SX = (theme: Theme): Record<string, unknown> => ({
  ...composerPillGlassStyles(theme),
  position: 'absolute',
  bottom: 12,
  width: 36,
  height: 36,
  zIndex: 2,
  color: 'primary.main',
  border: 1,
  borderColor: 'divider',
  '&:hover': {
    ...composerPillGlassStyles(theme),
    borderColor: 'primary.main',
    boxShadow: 3
  }
})

export const JUMP_TO_LATEST_CENTER_SX = (theme: Theme): Record<string, unknown> => ({
  ...JUMP_TO_LATEST_BASE_SX(theme),
  left: '50%',
  right: 'auto',
  transform: 'translateX(-50%)'
})

export const JUMP_TO_LATEST_RIGHT_SX = (theme: Theme): Record<string, unknown> => ({
  ...JUMP_TO_LATEST_BASE_SX(theme),
  left: 'auto',
  right: 16,
  transform: 'none'
})
