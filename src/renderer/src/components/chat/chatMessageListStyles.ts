import { chatContentMaxWidth } from '../../layout'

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

const JUMP_TO_LATEST_BASE_SX = {
  position: 'absolute',
  bottom: 12,
  width: 36,
  height: 36,
  zIndex: 2,
  color: 'primary.main',
  bgcolor: 'background.paper',
  border: 1,
  borderColor: 'divider',
  boxShadow: 2,
  '&:hover': {
    bgcolor: 'background.paper',
    borderColor: 'primary.main',
    boxShadow: 3
  }
} as const

export const JUMP_TO_LATEST_CENTER_SX = {
  ...JUMP_TO_LATEST_BASE_SX,
  left: '50%',
  right: 'auto',
  transform: 'translateX(-50%)'
} as const

export const JUMP_TO_LATEST_RIGHT_SX = {
  ...JUMP_TO_LATEST_BASE_SX,
  left: 'auto',
  right: 16,
  transform: 'none'
} as const
