import { forwardRef, type CSSProperties, type ForwardedRef } from 'react'
import { alpha, Box, Button, IconButton, Typography } from '@mui/material'
import { appCopy } from '../lib/appCopy'
import { useUiLanguage } from '../lib/i18n'
import { ELEVATED_OVERLAY_SURFACE, GLASS_BACKDROP } from '../minimalTheme/tokens'
import { FiAlertTriangle, FiCheckCircle, FiInfo, FiX, FiXCircle } from 'react-icons/fi'

export type SnackbarSeverity = 'error' | 'info' | 'success' | 'warning'
export type SnackbarNotice = {
  id: number
  severity: SnackbarSeverity
  message: string
  persistent?: boolean
  action?: {
    label: string
    onClick: () => void
  }
}

const appearance = {
  info: {
    get label() {
      return appCopy.noticeInfo
    },
    color: '#2455E8',
    softColor: '#D4DFFF',
    backgroundColor: '#F2F5FF',
    Icon: FiInfo
  },
  success: {
    get label() {
      return appCopy.noticeSuccess
    },
    color: '#16834A',
    softColor: '#D4F3E1',
    backgroundColor: '#F1FBF5',
    Icon: FiCheckCircle
  },
  warning: {
    get label() {
      return appCopy.noticeWarning
    },
    color: '#B76D00',
    softColor: '#FFE6C1',
    backgroundColor: '#FFF8EA',
    Icon: FiAlertTriangle
  },
  error: {
    get label() {
      return appCopy.noticeError
    },
    color: '#C81919',
    softColor: '#FFD2D0',
    backgroundColor: '#FFF3F3',
    Icon: FiXCircle
  }
} satisfies Record<
  SnackbarSeverity,
  { label: string; color: string; softColor: string; backgroundColor: string; Icon: typeof FiInfo }
>

export type AppSnackbarCardProps = {
  notice: SnackbarNotice
  onClose: () => void
  style?: CSSProperties
}

export function AppSnackbarCardContent(
  { notice, onClose, style }: AppSnackbarCardProps,
  ref?: ForwardedRef<HTMLDivElement>
): React.JSX.Element {
  useUiLanguage()
  const { label, color, softColor, backgroundColor, Icon } = appearance[notice.severity]

  const visibleMessage =
    notice.message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? notice.message

  return (
    <Box
      ref={ref}
      style={style}
      className="PhiSnackbar-card"
      role={notice.severity === 'error' || notice.severity === 'warning' ? 'alert' : 'status'}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        return {
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          boxSizing: 'border-box',
          width: 520,
          maxWidth: 'calc(100vw - 32px)',
          minHeight: 44,
          py: '6px',
          pl: '22px',
          pr: '8px',
          overflow: 'hidden',
          borderRadius: '10px',
          border: isDark ? `1px solid ${alpha(color, 0.42)}` : `1px solid ${alpha(color, 0.22)}`,
          bgcolor: isDark ? alpha('#2B3646', 0.78) : alpha(backgroundColor, 0.72),
          backgroundImage: isDark
            ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.07) 0%, rgba(255, 255, 255, 0.02) 100%)'
            : 'none',
          backdropFilter: GLASS_BACKDROP.medium,
          WebkitBackdropFilter: GLASS_BACKDROP.medium,
          boxShadow: isDark
            ? `${ELEVATED_OVERLAY_SURFACE.dark.shadow}, inset 0 1px 0 rgba(255, 255, 255, 0.18)`
            : '0 8px 24px -4px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.75)'
        }
      }}
    >
      <Box
        component="svg"
        viewBox="0 0 18 40"
        preserveAspectRatio="none"
        aria-hidden="true"
        sx={(theme) => ({
          position: 'absolute',
          inset: '0 auto 0 0',
          width: 18,
          height: '100%',
          fill: theme.palette.mode === 'dark' ? alpha(color, 0.22) : alpha(softColor, 0.82)
        })}
      >
        <path d="M0 0H10Q18 5 10 10Q2 15 10 20Q18 25 10 30Q2 35 10 40H0Z" />
      </Box>
      <Box
        role="img"
        aria-label={label}
        sx={(theme) => ({
          display: 'grid',
          flex: '0 0 24px',
          placeItems: 'center',
          width: 24,
          height: 24,
          borderRadius: '50%',
          bgcolor: theme.palette.mode === 'dark' ? alpha(color, 0.2) : softColor,
          color: theme.palette.mode === 'dark' ? theme.palette[notice.severity].main : color,
          fontSize: 14
        })}
      >
        <Icon />
      </Box>
      <Typography
        title={visibleMessage}
        sx={(theme) => ({
          flex: 1,
          minWidth: 0,
          py: '4px',
          color: theme.palette.mode === 'dark' ? theme.palette.text.primary : '#3F3F46',
          fontSize: 13.5,
          lineHeight: 1.45,
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          overflowWrap: 'anywhere'
        })}
      >
        {visibleMessage}
      </Typography>
      {notice.action ? (
        <Button
          variant="text"
          size="small"
          onClick={() => {
            onClose()
            notice.action?.onClick()
          }}
          sx={{ flexShrink: 0, textTransform: 'none' }}
        >
          {notice.action.label}
        </Button>
      ) : null}
      <IconButton
        aria-label={appCopy.closeNotice}
        onClick={onClose}
        size="small"
        sx={(theme) => ({
          flexShrink: 0,
          p: '4px',
          color: theme.palette.mode === 'dark' ? theme.palette.text.secondary : '#555555',
          '&:hover': {
            bgcolor: theme.palette.action.hover
          }
        })}
      >
        <FiX size={16} />
      </IconButton>
    </Box>
  )
}

const AppSnackbarCard = forwardRef<HTMLDivElement, AppSnackbarCardProps>(AppSnackbarCardContent)

export default AppSnackbarCard
