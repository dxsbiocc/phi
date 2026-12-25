import {
  SCROLL_UNROLL_TIMEOUT,
  ScrollUnrollUpTransition
} from '../../../components/ScrollUnrollTransition'
import {
  alpha,
  Button,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Popover,
  Tooltip,
  useTheme,
  type Theme
} from '@mui/material'
import { memo, useCallback, useId, useMemo, useState } from 'react'

import type {
  SessionMode,
  SessionPermissionMode,
  WorkMode
} from '../../../../../shared/sessionMode'
import {
  COMPOSER_ICON_SIZE,
  compactComposerIconButtonSx,
  composerPopupPaperSx
} from '../../../components/chat/composerControlStyles'
import { PERMISSION_MODE_ICON_META, PhiIcons, type PhiIconComponent } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { PERMISSION_MODE_TONE, permissionToneColors } from '../../../lib/permissionModeStyle'
import { planCopy } from '../lib/planCopy'
import {
  availablePermissionModes,
  availableSessionModes,
  availableWorkModes
} from '../lib/sessionModeView'

type ModeOption<TMode extends string> = {
  mode: TMode
  label: string
  description: string
  Icon: PhiIconComponent
  tone: 'success' | 'warning' | 'info' | 'primary' | 'error'
  danger?: boolean
  useMainIconInLight?: boolean
}

type ModeTriggerProps<TMode extends string> = {
  option: ModeOption<TMode>
  disabled: boolean
  popoverId: string
  ariaLabel: string
  triggerTestId: string
  onOpen: (event: React.MouseEvent<HTMLElement>) => void
}

function sessionModeOptions(): ModeOption<SessionMode>[] {
  const options: Record<SessionMode, ModeOption<SessionMode>> = {
    auto: {
      mode: 'auto',
      label: planCopy.sessionModeAuto,
      description: planCopy.sessionModeAutoDescription,
      Icon: PhiIcons.state.auto,
      tone: 'success'
    },
    ask: {
      mode: 'ask',
      label: planCopy.sessionModeAsk,
      description: planCopy.sessionModeAskDescription,
      Icon: PhiIcons.state.ask,
      tone: PERMISSION_MODE_TONE.ask
    },
    plan: {
      mode: 'plan',
      label: planCopy.sessionModePlan,
      description: planCopy.sessionModePlanDescription,
      Icon: PhiIcons.entity.todo,
      tone: 'info',
      useMainIconInLight: true
    },
    plan_execute: {
      mode: 'plan_execute',
      label: planCopy.sessionModePlanExecute,
      description: planCopy.sessionModePlanExecuteDescription,
      Icon: PhiIcons.action.run,
      tone: 'primary',
      useMainIconInLight: true
    },
    full: {
      mode: 'full',
      label: planCopy.sessionModeFull,
      description: planCopy.sessionModeFullDescription,
      Icon: PhiIcons.state.full,
      tone: PERMISSION_MODE_TONE.full,
      danger: true
    }
  }
  return availableSessionModes().map((mode) => options[mode])
}

function permissionModeOptions(): ModeOption<SessionPermissionMode>[] {
  const options: Record<SessionPermissionMode, ModeOption<SessionPermissionMode>> = {
    ask: {
      mode: 'ask',
      label: planCopy.permissionModeAsk,
      description: planCopy.permissionModeAskDescription,
      Icon: PERMISSION_MODE_ICON_META.ask.Icon,
      tone: PERMISSION_MODE_TONE.ask
    },
    auto: {
      mode: 'auto',
      label: planCopy.permissionModeAuto,
      description: planCopy.permissionModeAutoDescription,
      Icon: PERMISSION_MODE_ICON_META.auto.Icon,
      tone: PERMISSION_MODE_TONE.auto
    },
    full: {
      mode: 'full',
      label: planCopy.permissionModeFull,
      description: planCopy.permissionModeFullDescription,
      Icon: PERMISSION_MODE_ICON_META.full.Icon,
      tone: PERMISSION_MODE_TONE.full,
      danger: true
    }
  }
  return availablePermissionModes().map((mode) => options[mode])
}

function workModeOptions(): ModeOption<WorkMode>[] {
  const options: Record<WorkMode, ModeOption<WorkMode>> = {
    auto: {
      mode: 'auto',
      label: planCopy.workModeAuto,
      description: planCopy.workModeAutoDescription,
      Icon: PhiIcons.state.auto,
      tone: 'success'
    },
    direct: {
      mode: 'direct',
      label: planCopy.workModeDirect,
      description: planCopy.workModeDirectDescription,
      Icon: PhiIcons.action.quick,
      tone: 'warning'
    },
    plan: {
      mode: 'plan',
      label: planCopy.workModePlan,
      description: planCopy.workModePlanDescription,
      Icon: PhiIcons.entity.todo,
      tone: 'info',
      useMainIconInLight: true
    },
    plan_execute: {
      mode: 'plan_execute',
      label: planCopy.workModePlanExecute,
      description: planCopy.workModePlanExecuteDescription,
      Icon: PhiIcons.action.run,
      tone: 'primary',
      useMainIconInLight: true
    }
  }
  return availableWorkModes().map((mode) => options[mode])
}

/** The composer trigger and the menu row show a mode in the same colours. */
function modeColors<TMode extends string>(
  theme: Theme,
  option: ModeOption<TMode>
): { color: string; iconColor: string } {
  if (
    !option.useMainIconInLight &&
    (option.tone === 'warning' || option.tone === 'success' || option.tone === 'error')
  ) {
    const { color, iconColor } = permissionToneColors(theme, option.tone)
    return { color, iconColor }
  }
  const tone = theme.palette[option.tone]
  const color =
    theme.palette.mode === 'dark'
      ? tone.light
      : option.useMainIconInLight
        ? tone.dark
        : (tone.darker ?? tone.dark)
  const iconColor = option.useMainIconInLight && theme.palette.mode === 'light' ? tone.main : color
  return { color, iconColor }
}

function CompactModeTrigger<TMode extends string>({
  option,
  disabled,
  popoverId,
  ariaLabel,
  triggerTestId,
  onOpen
}: ModeTriggerProps<TMode>): React.JSX.Element {
  const { Icon } = option
  const { color, iconColor } = modeColors(useTheme(), option)
  return (
    <Tooltip title={ariaLabel} enterDelay={400}>
      <span style={{ display: 'inline-flex' }}>
        <IconButton
          size="small"
          data-testid={triggerTestId}
          aria-label={ariaLabel}
          aria-describedby={popoverId}
          disabled={disabled}
          onClick={onOpen}
          sx={{
            ...compactComposerIconButtonSx,
            color,
            '&.Mui-disabled': { color: 'action.disabled' }
          }}
        >
          <Icon color={disabled ? undefined : iconColor} size={COMPOSER_ICON_SIZE} />
        </IconButton>
      </span>
    </Tooltip>
  )
}

function ModeTrigger<TMode extends string>({
  option,
  disabled,
  popoverId,
  ariaLabel,
  triggerTestId,
  onOpen
}: ModeTriggerProps<TMode>): React.JSX.Element {
  const { Icon } = option
  const { color, iconColor } = modeColors(useTheme(), option)
  return (
    <Tooltip title={ariaLabel} enterDelay={500}>
      <span style={{ display: 'inline-flex' }}>
        <Button
          size="small"
          data-testid={triggerTestId}
          aria-label={ariaLabel}
          aria-describedby={popoverId}
          disabled={disabled}
          onClick={onOpen}
          startIcon={<Icon color={disabled ? undefined : iconColor} size={COMPOSER_ICON_SIZE} />}
          sx={{
            minWidth: 0,
            px: 1,
            flexShrink: 0,
            whiteSpace: 'nowrap',
            textTransform: 'none',
            color,
            '&.Mui-disabled': { color: 'action.disabled' }
          }}
        >
          {option.label}
        </Button>
      </span>
    </Tooltip>
  )
}

const ModeMenu = memo(function ModeMenu<TMode extends string>({
  options,
  mode,
  menuLabel,
  itemTestIdPrefix,
  onSelect
}: {
  options: ModeOption<TMode>[]
  mode: TMode
  menuLabel: string
  itemTestIdPrefix: string
  onSelect: (mode: TMode) => void
}): React.JSX.Element {
  const theme = useTheme()
  const dark = theme.palette.mode === 'dark'
  return (
    <List dense disablePadding aria-label={menuLabel} sx={{ p: 0.625 }}>
      {options.map((option) => {
        const { Icon } = option
        const tone = theme.palette[option.tone]
        const { color, iconColor } = modeColors(theme, option)
        return (
          <ListItemButton
            key={option.mode}
            data-testid={`${itemTestIdPrefix}-${option.mode}`}
            selected={mode === option.mode}
            onClick={() => onSelect(option.mode)}
            sx={{
              minHeight: 46,
              borderRadius: '10px',
              alignItems: 'center',
              px: 1.25,
              py: 0.5,
              '& + &': { mt: 0.25 },
              '&:hover': {
                bgcolor: dark
                  ? alpha(theme.palette.common.white, 0.08)
                  : alpha(theme.palette.common.black, 0.05)
              },
              '&.Mui-selected': {
                bgcolor: alpha(tone.main, dark ? 0.2 : 0.12)
              },
              '&.Mui-selected:hover': {
                bgcolor: alpha(tone.main, dark ? 0.28 : 0.18)
              }
            }}
          >
            <ListItemIcon
              sx={{
                width: 30,
                minWidth: 30,
                height: 30,
                mr: 0.75,
                borderRadius: '8px',
                bgcolor: alpha(tone.main, dark ? 0.18 : 0.11),
                alignItems: 'center',
                justifyContent: 'center',
                color: iconColor
              }}
            >
              <Icon color={iconColor} size={COMPOSER_ICON_SIZE} />
            </ListItemIcon>
            <ListItemText
              sx={{ my: 0, minWidth: 0 }}
              primary={option.label}
              secondary={option.description}
              slotProps={{
                primary: {
                  sx: { color, fontSize: '0.84rem', fontWeight: 650, lineHeight: 1.25 }
                },
                secondary: {
                  noWrap: true,
                  title: option.description,
                  sx: {
                    color: option.danger ? color : 'text.secondary',
                    fontSize: '0.75rem',
                    lineHeight: 1.35
                  }
                }
              }}
            />
          </ListItemButton>
        )
      })}
    </List>
  )
}) as <TMode extends string>(props: {
  options: ModeOption<TMode>[]
  mode: TMode
  menuLabel: string
  itemTestIdPrefix: string
  onSelect: (mode: TMode) => void
}) => React.JSX.Element

function ModePopoverSelector<TMode extends string>({
  options,
  mode,
  disabled = false,
  compact = false,
  menuLabel,
  chooseLabel,
  triggerTestId,
  itemTestIdPrefix,
  onSelectMode
}: {
  options: ModeOption<TMode>[]
  mode: TMode
  disabled?: boolean
  compact?: boolean
  menuLabel: string
  chooseLabel: (label: string) => string
  triggerTestId: string
  itemTestIdPrefix: string
  onSelectMode: (mode: TMode) => void
}): React.JSX.Element {
  useUiLanguage()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [prevDisabled, setPrevDisabled] = useState(disabled)
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled)
    if (disabled && (open || anchor !== null)) {
      setOpen(false)
      setAnchor(null)
    }
  }
  const [menuBottom, setMenuBottom] = useState<number | null>(null)
  const popoverId = useId()
  const selected = options.find((option) => option.mode === mode) ?? options[0]!
  const ariaLabel = chooseLabel(selected.label)
  const close = useCallback((): void => setOpen(false), [])
  const handleExited = useCallback((): void => setAnchor(null), [])
  const handleSelect = useCallback(
    (nextMode: TMode): void => {
      onSelectMode(nextMode)
      close()
    },
    [close, onSelectMode]
  )
  const handleOpen = (event: React.MouseEvent<HTMLElement>): void => {
    if (open) {
      setOpen(false)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    setMenuBottom(Math.max(16, Math.floor(window.innerHeight - rect.top) + 8))
    setAnchor(event.currentTarget)
    setOpen(true)
  }
  const paperSx = useMemo(
    () =>
      composerPopupPaperSx({
        top: 'auto !important',
        bottom: menuBottom ?? 16,
        width: 'max-content',
        maxWidth: 'min(320px, calc(100vw - 32px))',
        overflow: 'hidden'
      }),
    [menuBottom]
  )
  const Trigger = compact ? CompactModeTrigger : ModeTrigger
  const mounted = !disabled && (open || anchor !== null)
  return (
    <>
      <Trigger
        option={selected}
        disabled={disabled}
        popoverId={popoverId}
        ariaLabel={ariaLabel}
        triggerTestId={triggerTestId}
        onOpen={handleOpen}
      />
      {mounted ? (
        <Popover
          id={popoverId}
          open={open && Boolean(anchor)}
          anchorEl={anchor}
          onClose={close}
          slots={{ transition: ScrollUnrollUpTransition }}
          transitionDuration={SCROLL_UNROLL_TIMEOUT}
          anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
          transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          slotProps={{
            transition: {
              onExited: handleExited
            },
            paper: { sx: paperSx }
          }}
        >
          <ModeMenu
            options={options}
            mode={selected.mode}
            menuLabel={menuLabel}
            itemTestIdPrefix={itemTestIdPrefix}
            onSelect={handleSelect}
          />
        </Popover>
      ) : null}
    </>
  )
}

export const PermissionModeSelector = memo(function PermissionModeSelector({
  mode,
  disabled = false,
  compact = false,
  onSelectMode
}: {
  mode: SessionPermissionMode
  disabled?: boolean
  compact?: boolean
  onSelectMode: (mode: SessionPermissionMode) => void
}): React.JSX.Element {
  const language = useUiLanguage()
  const options = useMemo(() => {
    void language
    return permissionModeOptions()
  }, [language])
  return (
    <ModePopoverSelector
      options={options}
      mode={mode}
      disabled={disabled}
      compact={compact}
      menuLabel={planCopy.permissionModeMenuLabel}
      chooseLabel={planCopy.choosePermissionMode}
      triggerTestId="gui-e2e-permission-mode-trigger"
      itemTestIdPrefix="gui-e2e-permission-mode"
      onSelectMode={onSelectMode}
    />
  )
})

export const WorkModeSelector = memo(function WorkModeSelector({
  mode,
  disabled = false,
  compact = false,
  onSelectMode
}: {
  mode: WorkMode
  disabled?: boolean
  compact?: boolean
  onSelectMode: (mode: WorkMode) => void
}): React.JSX.Element {
  const language = useUiLanguage()
  const options = useMemo(() => {
    void language
    return workModeOptions()
  }, [language])
  return (
    <ModePopoverSelector
      options={options}
      mode={mode}
      disabled={disabled}
      compact={compact}
      menuLabel={planCopy.workModeMenuLabel}
      chooseLabel={planCopy.chooseWorkMode}
      triggerTestId="gui-e2e-work-mode-trigger"
      itemTestIdPrefix="gui-e2e-work-mode"
      onSelectMode={onSelectMode}
    />
  )
})

export const SessionModeSelector = memo(function SessionModeSelector({
  mode,
  disabled = false,
  compact = false,
  onSelectMode
}: {
  mode: SessionMode
  disabled?: boolean
  compact?: boolean
  onSelectMode: (mode: SessionMode) => void
}): React.JSX.Element {
  const language = useUiLanguage()
  const options = useMemo(() => {
    void language
    return sessionModeOptions()
  }, [language])
  return (
    <ModePopoverSelector
      options={options}
      mode={mode}
      disabled={disabled}
      compact={compact}
      menuLabel={planCopy.sessionModeMenuLabel}
      chooseLabel={planCopy.chooseSessionMode}
      triggerTestId="gui-e2e-session-mode-trigger"
      itemTestIdPrefix="gui-e2e-session-mode"
      onSelectMode={onSelectMode}
    />
  )
})
