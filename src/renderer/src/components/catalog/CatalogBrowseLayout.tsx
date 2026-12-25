import { useUiLanguage } from '../../lib/i18n'
import { useEffect, useRef } from 'react'
import {
  Box,
  IconButton,
  InputAdornment,
  List,
  ListItemButton,
  Stack,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { PhiIcons } from '../../icons'
import {
  contentFadeInKeyframes,
  MOTION_CONTENT_SETTLE_MS,
  MOTION_EASE_OUT
} from '../../lib/motionTokens'
import { resourceCatalogCopy, resourceUi } from '../../lib/resourceUi'
import {
  workspaceChromeDividerColor,
  workspacePanelCardBorderColor
} from '../../lib/workspaceAtmosphere'

export interface CatalogBrowseGroup {
  id: string
  label: string
  count: number
}

function catalogRailBg(theme: Theme): string {
  return theme.palette.mode === 'dark'
    ? alpha(theme.palette.common.white, 0.018)
    : alpha(theme.palette.common.black, 0.018)
}

export function CatalogBrowseLayout({
  title,
  closeLabel,
  groups,
  selectedGroupId,
  onGroupChange,
  query,
  onQueryChange,
  searchLabel,
  hideSearch = false,
  heading,
  filters,
  scrollContent = false,
  onClose,
  busy = false,
  loading = false,
  refreshLabel,
  onRefresh,
  page = 0,
  rowsPerPage = 10,
  actions,
  children,
  footer
}: {
  title: string
  closeLabel: string
  groups: readonly CatalogBrowseGroup[]
  selectedGroupId: string
  onGroupChange: (id: string) => void
  query: string
  onQueryChange: (query: string) => void
  searchLabel: string
  hideSearch?: boolean
  heading?: React.ReactNode
  filters?: React.ReactNode
  scrollContent?: boolean
  onClose: () => void
  busy?: boolean
  loading?: boolean
  refreshLabel?: string
  onRefresh?: () => void
  page?: number
  rowsPerPage?: number
  actions?: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
}): React.JSX.Element {
  useUiLanguage()

  const resultsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const results = resultsRef.current
    const scroller =
      results?.querySelector<HTMLElement>('[data-phi-catalog-table-scroll]') ?? results
    if (scroller) scroller.scrollTop = 0
  }, [query, selectedGroupId, page, rowsPerPage])
  const selected = groups.find((group) => group.id === selectedGroupId) ?? groups[0]

  return (
    <Box
      data-phi-catalog-browser={title}
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: '216px minmax(0, 1fr)' },
        // Fixed header track: list title (h5) vs detail back-button must not resize row 1,
        // or the whole browse shell (left rail + content) jumps vertically together.
        gridTemplateRows: { xs: '72px auto minmax(0, 1fr)', md: '72px minmax(0, 1fr)' },
        height: '100%',
        minHeight: 0
      }}
    >
      <Box
        data-phi-catalog-rail-header="true"
        sx={(theme) => ({
          gridColumn: 1,
          gridRow: 1,
          display: { xs: 'none', md: 'flex' },
          alignItems: 'center',
          height: 72,
          boxSizing: 'border-box',
          px: 2.5,
          borderRight: 1,
          borderColor: workspaceChromeDividerColor(theme),
          bgcolor: catalogRailBg(theme)
        })}
      >
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
      </Box>
      <Stack
        direction="row"
        spacing={1}
        sx={{
          gridColumn: { xs: 1, md: 2 },
          gridRow: 1,
          alignItems: 'center',
          height: 72,
          boxSizing: 'border-box',
          px: 3
        }}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          {heading != null && typeof heading !== 'string' ? (
            heading
          ) : (
            <Typography variant="h5" noWrap sx={{ fontWeight: 700 }}>
              {typeof heading === 'string' ? heading : (selected?.label ?? title)}
            </Typography>
          )}
        </Box>
        {onRefresh || loading ? (
          <Tooltip title={refreshLabel ?? (loading ? resourceUi.loading : resourceUi.refresh)}>
            <span style={{ display: 'inline-flex', flexShrink: 0 }}>
              <IconButton
                disableRipple
                type="button"
                aria-label={refreshLabel ?? (loading ? resourceUi.loading : resourceUi.refresh)}
                aria-busy={loading}
                disabled={loading || busy || !onRefresh}
                data-phi-catalog-refresh-button="true"
                data-phi-catalog-refresh-spinning={loading ? 'true' : 'false'}
                onClick={onRefresh}
                sx={{
                  width: 32,
                  height: 32,
                  p: 0,
                  flexShrink: 0,
                  borderRadius: '50%',
                  color: loading ? 'primary.main' : 'text.secondary',
                  transition: `background-color 150ms ease, color 150ms ease, transform 160ms ${MOTION_EASE_OUT}`,
                  '&:hover:not(.Mui-disabled)': {
                    color: 'text.primary',
                    bgcolor: 'action.hover',
                    transform: 'scale(1.06)',
                    '& svg': {
                      transform: loading ? undefined : 'rotate(36deg)'
                    }
                  },
                  '&:active:not(.Mui-disabled)': {
                    transform: 'scale(0.94)'
                  },
                  '&.Mui-disabled': {
                    color: loading ? 'primary.main' : 'action.disabled',
                    opacity: loading ? 0.88 : 1
                  },
                  '@keyframes phi-catalog-refresh-spin': {
                    from: { transform: 'rotate(0deg)' },
                    to: { transform: 'rotate(360deg)' }
                  },
                  '& svg': {
                    transition: `transform 220ms ${MOTION_EASE_OUT}`,
                    animation: loading ? 'phi-catalog-refresh-spin 0.9s linear infinite' : 'none'
                  },
                  '@media (prefers-reduced-motion: reduce)': {
                    transition: 'none',
                    '& svg': { transition: 'none' },
                    '&:hover:not(.Mui-disabled), &:active:not(.Mui-disabled)': {
                      transform: 'none',
                      '& svg': { transform: 'none' }
                    }
                  }
                }}
              >
                <PhiIcons.action.refresh size={17} />
              </IconButton>
            </span>
          </Tooltip>
        ) : null}
        {actions}
        <IconButton
          disableRipple
          aria-label={closeLabel}
          disabled={busy}
          onClick={onClose}
          sx={{
            width: 32,
            height: 32,
            p: 0,
            flexShrink: 0,
            borderRadius: '50%',
            color: 'text.secondary',
            transition: `background-color 150ms ease, color 150ms ease, transform 160ms ${MOTION_EASE_OUT}`,
            '&:hover:not(.Mui-disabled)': {
              color: 'text.primary',
              bgcolor: 'action.hover',
              transform: 'scale(1.06)'
            },
            '&:active:not(.Mui-disabled)': {
              transform: 'scale(0.94)'
            },
            '@media (prefers-reduced-motion: reduce)': {
              transition: 'none',
              '&:hover:not(.Mui-disabled), &:active:not(.Mui-disabled)': { transform: 'none' }
            }
          }}
        >
          <PhiIcons.action.close size={20} />
        </IconButton>
      </Stack>
      <Box
        component="nav"
        data-phi-catalog-rail="true"
        aria-label={resourceCatalogCopy.groups(title)}
        sx={(theme) => ({
          gridColumn: 1,
          gridRow: 2,
          minHeight: 0,
          overflow: 'auto',
          px: 1.5,
          pb: 1.5,
          borderRightWidth: { xs: 0, md: 1 },
          borderRightStyle: 'solid',
          borderColor: workspaceChromeDividerColor(theme),
          bgcolor: catalogRailBg(theme)
        })}
      >
        <List disablePadding sx={{ display: { xs: 'flex', md: 'block' } }}>
          {groups.map((group) => (
            <ListItemButton
              key={group.id}
              disableRipple
              selected={selectedGroupId === group.id}
              aria-pressed={selectedGroupId === group.id}
              onClick={() => onGroupChange(group.id)}
              sx={(theme) => ({
                position: 'relative',
                borderRadius: 1.5,
                mb: { xs: 0, md: 0.5 },
                flexShrink: 0,
                gap: 1,
                transition: `background-color 160ms ease, color 160ms ease, transform 160ms ${MOTION_EASE_OUT}`,
                '&::before': {
                  content: '""',
                  position: 'absolute',
                  left: 0,
                  top: '22%',
                  bottom: '22%',
                  width: 3,
                  borderRadius: 999,
                  bgcolor: 'primary.main',
                  opacity: 0,
                  transform: 'scaleY(0.4)',
                  transition: `opacity 160ms ease, transform 180ms ${MOTION_EASE_OUT}`
                },
                '&:hover:not(.Mui-selected)': {
                  bgcolor:
                    theme.palette.mode === 'dark'
                      ? alpha(theme.palette.common.white, 0.05)
                      : alpha(theme.palette.common.black, 0.04),
                  transform: 'translateX(2px)'
                },
                '&:active': {
                  transform: 'scale(0.985)'
                },
                '&.Mui-selected': {
                  bgcolor: alpha(
                    theme.palette.primary.main,
                    theme.palette.mode === 'dark' ? 0.16 : 0.11
                  ),
                  color: 'primary.main',
                  '&::before': {
                    opacity: 1,
                    transform: 'scaleY(1)'
                  },
                  '&:hover': {
                    bgcolor: alpha(
                      theme.palette.primary.main,
                      theme.palette.mode === 'dark' ? 0.22 : 0.16
                    )
                  }
                },
                '@media (prefers-reduced-motion: reduce)': {
                  transition: 'none',
                  '&::before': { transition: 'none' },
                  '&:hover:not(.Mui-selected), &:active': { transform: 'none' }
                }
              })}
            >
              <Typography
                variant="body2"
                noWrap
                sx={{ flex: 1, fontWeight: selectedGroupId === group.id ? 600 : 500 }}
                title={group.label}
              >
                {group.label}
              </Typography>
              <Typography
                variant="caption"
                color={selectedGroupId === group.id ? 'primary.main' : 'text.secondary'}
                sx={{
                  flexShrink: 0,
                  fontVariantNumeric: 'tabular-nums',
                  opacity: selectedGroupId === group.id ? 0.92 : 0.78,
                  transition: 'color 150ms ease, opacity 150ms ease'
                }}
              >
                {group.count}
              </Typography>
            </ListItemButton>
          ))}
        </List>
      </Box>
      <Box
        sx={{
          gridColumn: { xs: 1, md: 2 },
          gridRow: { xs: 3, md: 2 },
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column'
        }}
      >
        {hideSearch ? null : (
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', px: 3, pb: 1 }}>
            <TextField
              fullWidth
              size="small"
              value={query}
              placeholder={searchLabel}
              onChange={(event) => onQueryChange(event.target.value)}
              sx={(theme) => ({
                '& .MuiOutlinedInput-root': {
                  borderRadius: 1.5,
                  bgcolor:
                    theme.palette.mode === 'dark'
                      ? alpha(theme.palette.common.white, 0.03)
                      : alpha(theme.palette.common.white, 0.58),
                  transition:
                    'background-color 160ms ease, border-color 160ms ease, box-shadow 180ms ease',
                  '& .MuiOutlinedInput-notchedOutline': {
                    borderColor: workspacePanelCardBorderColor(theme),
                    transition: 'border-color 160ms ease'
                  },
                  '&:hover': {
                    bgcolor:
                      theme.palette.mode === 'dark'
                        ? alpha(theme.palette.common.white, 0.048)
                        : alpha(theme.palette.common.white, 0.78)
                  },
                  '&.Mui-focused': {
                    bgcolor:
                      theme.palette.mode === 'dark'
                        ? alpha(theme.palette.common.white, 0.055)
                        : alpha(theme.palette.common.white, 0.92),
                    boxShadow: `0 0 0 3px ${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.14)}`
                  }
                }
              })}
              slotProps={{
                htmlInput: { 'aria-label': searchLabel },
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <PhiIcons.action.search size={16} />
                    </InputAdornment>
                  )
                }
              }}
            />
            {filters}
          </Stack>
        )}
        <Box
          ref={resultsRef}
          data-phi-catalog-scroll-root="true"
          sx={{
            flex: 1,
            width: '100%',
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: scrollContent ? 'auto' : 'hidden',
            px: 3,
            pt: 1,
            pb: 2.5
          }}
        >
          <Box
            key={`${selectedGroupId}:${page}`}
            data-phi-catalog-stage="true"
            sx={{
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              animation: `${contentFadeInKeyframes} ${MOTION_CONTENT_SETTLE_MS}ms ease-out`,
              '@media (prefers-reduced-motion: reduce)': {
                animation: 'none'
              }
            }}
          >
            {children}
          </Box>
        </Box>
        {footer ? <Box sx={{ px: 3, py: 1.5 }}>{footer}</Box> : null}
      </Box>
    </Box>
  )
}
