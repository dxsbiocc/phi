import type { SxProps, Theme } from '@mui/material/styles'
import { DialogBloomTransition } from '../DialogBloomTransition'
import { MOTION_DIALOG_BLOOM_ENTER_MS, MOTION_DIALOG_BLOOM_EXIT_MS } from '../../lib/motionTokens'
import { SETTINGS_RADIUS } from '../../features/settings/lib/settingsRadius'
import {
  workspaceCanvasSurface,
  workspacePanelCardBorderColor
} from '../../lib/workspaceAtmosphere'

export const CATALOG_DEFAULT_PAGE_SIZE = 10

export const catalogDialogMotionProps = {
  slots: { transition: DialogBloomTransition },
  transitionDuration: {
    enter: MOTION_DIALOG_BLOOM_ENTER_MS,
    exit: MOTION_DIALOG_BLOOM_EXIT_MS
  }
} as const

export const catalogDialogBackdropSlotProps = {
  timeout: {
    enter: MOTION_DIALOG_BLOOM_ENTER_MS,
    exit: MOTION_DIALOG_BLOOM_EXIT_MS
  },
  sx: (theme: Theme) => ({
    backgroundColor:
      theme.palette.mode === 'dark' ? 'rgba(4, 10, 20, 0.48)' : 'rgba(15, 23, 42, 0.22)'
  })
} as const

/** Shared dialog shell so plugin, skill, connector, and wrapper catalogs match Settings' atmospheric chrome. */
export const catalogDialogPaperSx: SxProps<Theme> = (theme) => ({
  width: 'min(1120px, calc(100vw - 96px))',
  height: 'min(720px, calc(100vh - 96px))',
  minHeight: 'min(720px, calc(100vh - 96px))',
  maxWidth: 'calc(100vw - 96px)',
  maxHeight: 'calc(100vh - 96px)',
  borderRadius: SETTINGS_RADIUS.shell,
  border: 1,
  borderColor: workspacePanelCardBorderColor(theme),
  WebkitAppRegion: 'no-drag',
  ...workspaceCanvasSurface(theme),
  // MUI Dialog paper defaults to overflowY:auto; the longhand would otherwise beat
  // `overflow` and let short/tall catalog pages resize the centered paper.
  overflow: 'hidden',
  overflowX: 'hidden',
  overflowY: 'hidden',
  // Suppress Material ink-ripple expansion inside catalog modals for calm desktop feedback.
  '& .MuiTouchRipple-root': {
    display: 'none'
  }
})

export function getCatalogPage<T>(
  items: readonly T[],
  page: number,
  rowsPerPage: number
): { page: number; rows: T[] } {
  const lastPage = Math.max(0, Math.ceil(items.length / rowsPerPage) - 1)
  const currentPage = Math.min(Math.max(0, page), lastPage)
  return {
    page: currentPage,
    rows: items.slice(currentPage * rowsPerPage, (currentPage + 1) * rowsPerPage)
  }
}
