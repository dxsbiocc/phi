import { useUiLanguage } from '../../lib/i18n'
import { Box, Button, Divider, IconButton, Stack } from '@mui/material'
import type { SxProps, Theme } from '@mui/material/styles'

import { PhiIcons } from '../../icons'
import { MOTION_EASE_OUT, surfaceFadeLiftKeyframes } from '../../lib/motionTokens'
import { resourceCatalogCopy } from '../../lib/resourceUi'
import { workspaceChromeDividerColor } from '../../lib/workspaceAtmosphere'

const CATALOG_DETAIL_ROOT_SX: SxProps<Theme> = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  animation: `${surfaceFadeLiftKeyframes} 180ms ${MOTION_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
}

const CATALOG_DETAIL_HEADER_SX: SxProps<Theme> = {
  alignItems: 'center',
  justifyContent: 'space-between',
  px: 3,
  py: 2
}

const CATALOG_DETAIL_BACK_ICON_SX: SxProps<Theme> = {
  transform: 'rotate(180deg)'
}

const CATALOG_DETAIL_BACK_BUTTON_SX: SxProps<Theme> = {
  transition: `background-color 150ms ease, transform 160ms ${MOTION_EASE_OUT}`,
  '&:hover': { transform: 'translateX(-2px)' },
  '&:active': { transform: 'translateX(0) scale(0.98)' },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none',
    '&:hover, &:active': { transform: 'none' }
  }
}

const CATALOG_DETAIL_ACTIONS_SX: SxProps<Theme> = {
  alignItems: 'center'
}

const CATALOG_DETAIL_CLOSE_BUTTON_SX: SxProps<Theme> = {
  transition: `background-color 150ms ease, color 150ms ease, transform 160ms ${MOTION_EASE_OUT}`,
  '&:hover:not(.Mui-disabled)': { color: 'text.primary', transform: 'scale(1.06)' },
  '&:active:not(.Mui-disabled)': { transform: 'scale(0.94)' },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none',
    '&:hover:not(.Mui-disabled), &:active:not(.Mui-disabled)': { transform: 'none' }
  }
}

const CATALOG_DETAIL_DIVIDER_SX: SxProps<Theme> = (theme) => ({
  borderColor: workspaceChromeDividerColor(theme)
})

const CATALOG_DETAIL_BODY_SX: SxProps<Theme> = {
  flex: 1,
  minHeight: 0,
  display: 'flex'
}

/**
 * The shared shell of a catalog entry's detail page. The top bar carries navigation and the
 * entry's install/uninstall control; identity chips belong to the content. A caller that renders
 * its own header below the bar can turn the default divider off with `headerDivider={false}`.
 */
export function CatalogDetailFrame({
  entryId,
  backLabel,
  action,
  headerDivider = true,
  onBack,
  onClose,
  closeLabel,
  closeDisabled = false,
  children
}: {
  entryId: string
  backLabel: string
  /** The install / uninstall controls of the entry. */
  action: React.ReactNode
  /** The divider under the top bar belongs to the default shell. */
  headerDivider?: boolean
  onBack: () => void
  onClose?: () => void
  closeLabel?: string
  closeDisabled?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  useUiLanguage()

  return (
    <Box data-phi-catalog-detail={entryId} sx={CATALOG_DETAIL_ROOT_SX}>
      <Stack direction="row" spacing={1.5} sx={CATALOG_DETAIL_HEADER_SX}>
        <Button
          size="small"
          aria-label={backLabel}
          onClick={onBack}
          startIcon={<PhiIcons.action.back size={16} sx={CATALOG_DETAIL_BACK_ICON_SX} />}
          sx={CATALOG_DETAIL_BACK_BUTTON_SX}
        >
          {resourceCatalogCopy.back}
        </Button>
        <Stack direction="row" spacing={1} sx={CATALOG_DETAIL_ACTIONS_SX}>
          {action}
          {onClose ? (
            <IconButton
              disableRipple
              aria-label={closeLabel}
              disabled={closeDisabled}
              onClick={onClose}
              sx={CATALOG_DETAIL_CLOSE_BUTTON_SX}
            >
              <PhiIcons.action.close size={20} />
            </IconButton>
          ) : null}
        </Stack>
      </Stack>
      {headerDivider ? (
        <Divider data-phi-catalog-detail-divider="true" sx={CATALOG_DETAIL_DIVIDER_SX} />
      ) : null}
      <Box sx={CATALOG_DETAIL_BODY_SX}>{children}</Box>
    </Box>
  )
}
