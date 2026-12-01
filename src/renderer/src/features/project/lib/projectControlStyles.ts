export const PROJECT_CONTROL_HEIGHT = 40
export const PROJECT_TOOLBAR_HEIGHT = 36

const SMOOTH_TRANSITION =
  'border-color 200ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms cubic-bezier(0.22, 1, 0.36, 1), color 200ms cubic-bezier(0.22, 1, 0.36, 1)'

export const projectFieldSx = {
  '& .MuiOutlinedInput-root': {
    height: PROJECT_CONTROL_HEIGHT
  }
} as const

export const projectSegmentedGroupSx = {
  '& .MuiToggleButton-root': {
    height: PROJECT_CONTROL_HEIGHT,
    minHeight: PROJECT_CONTROL_HEIGHT,
    py: 0,
    px: 1.5,
    whiteSpace: 'nowrap',
    transition: SMOOTH_TRANSITION
  }
} as const

export const projectIconButtonSx = {
  width: PROJECT_CONTROL_HEIGHT,
  minWidth: PROJECT_CONTROL_HEIGHT,
  height: PROJECT_CONTROL_HEIGHT,
  minHeight: PROJECT_CONTROL_HEIGHT,
  p: 0,
  flexShrink: 0,
  borderColor: 'divider',
  color: 'text.secondary',
  transition: SMOOTH_TRANSITION,
  '&:hover': {
    borderColor: 'text.primary',
    color: 'text.primary',
    bgcolor: 'action.hover'
  }
} as const

export const projectToolbarFieldSx = {
  '& .MuiOutlinedInput-root': {
    height: PROJECT_TOOLBAR_HEIGHT
  }
} as const

export const projectToolbarButtonSx = {
  height: PROJECT_TOOLBAR_HEIGHT,
  minHeight: PROJECT_TOOLBAR_HEIGHT,
  py: 0,
  px: 1.5,
  fontSize: '0.8125rem',
  whiteSpace: 'nowrap',
  flexShrink: 0,
  transition: SMOOTH_TRANSITION
} as const

export const projectDialogActionButtonSx = {
  height: PROJECT_TOOLBAR_HEIGHT,
  minHeight: PROJECT_TOOLBAR_HEIGHT,
  py: 0,
  px: 2,
  whiteSpace: 'nowrap'
} as const
