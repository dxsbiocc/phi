import { chatCopy } from '../../features/chat/lib/chatCopy'
import { appCopy } from '../../lib/appCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Box,
  Button,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Popover,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { memo, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { SparklesIcon } from '@hugeicons/core-free-icons'
import { PhiIcons } from '../../icons'
import type { ModelOption, ThinkingLevel } from '../../types'
import { pickDefaultModelOption } from '../../useModelSelection'
import { ThinkingLevelSlider } from './ComposerThinkingSlider'
import { resolveThinkingSelection, thinkingLevelTextColor } from './composerThinkingLevel'
import { SCROLL_UNROLL_TIMEOUT, ScrollUnrollUpTransition } from '../ScrollUnrollTransition'
import { firstMatchingModelProviderId, groupModelsForQuery } from './composerModelSearch'
import { ProviderModelIcon } from './ProviderModelIcon'
import {
  COMPOSER_POPUP_MAX_HEIGHT_PX,
  compactComposerIconButtonSx,
  composerPopupPaperSx
} from './composerControlStyles'

const BoltIcon = PhiIcons.action.quick
const ExpandIcon = PhiIcons.action.expand
const EMPTY_GROUPED_MODELS: Array<[string, ModelOption[]]> = []

const ACCORDION_SUMMARY_SX: SxProps<Theme> = (theme) => ({
  minHeight: 34,
  mx: 0.625,
  px: 1,
  borderRadius: '8px',
  '&.Mui-expanded': { minHeight: 34, borderRadius: '8px' },
  '&:hover': {
    bgcolor:
      theme.palette.mode === 'dark'
        ? alpha(theme.palette.common.white, 0.07)
        : alpha(theme.palette.common.black, 0.045)
  },
  '& .MuiAccordionSummary-content': { my: 0.5 },
  '& .MuiAccordionSummary-content.Mui-expanded': { my: 0.5 }
})

const MODEL_ITEM_SX: SxProps<Theme> = (theme) => {
  const dark = theme.palette.mode === 'dark'
  return {
    pl: 2,
    pr: 1,
    py: 0.4,
    borderRadius: '8px',
    '&:hover': {
      bgcolor: dark
        ? alpha(theme.palette.common.white, 0.08)
        : alpha(theme.palette.common.black, 0.05)
    },
    '&.Mui-selected': {
      bgcolor: alpha(theme.palette.primary.main, dark ? 0.18 : 0.11),
      '&:hover': {
        bgcolor: alpha(theme.palette.primary.main, dark ? 0.26 : 0.17)
      }
    }
  }
}

const MODEL_SEARCH_FIELD_SX: SxProps<Theme> = (theme) => ({
  '& .MuiOutlinedInput-root': {
    borderRadius: '10px',
    fontSize: '0.82rem',
    bgcolor:
      theme.palette.mode === 'dark'
        ? alpha(theme.palette.common.white, 0.05)
        : alpha(theme.palette.common.black, 0.03)
  }
})

const PROVIDER_ACCORDION_SX = {
  '&:before': { display: 'none' },
  '&.Mui-expanded': { m: 0 },
  border: 0,
  bgcolor: 'transparent'
} as const
const PROVIDER_TITLE_SX = { fontSize: '0.82rem', fontWeight: 650 } as const
const PROVIDER_DETAILS_SX = { p: 0, px: 0.625, pb: 0.375 } as const
const PROVIDER_LIST_SX = {
  maxHeight: 168,
  overflowY: 'auto',
  overscrollBehavior: 'contain'
} as const
const PROVIDER_ICON_SX = { minWidth: 28 } as const
const MODEL_ITEM_TEXT_SLOT_PROPS = {
  primary: { noWrap: true, sx: { fontSize: '0.82rem' } }
} as const
const EMPTY_MODELS_TEXT_SX = { px: 1.5, py: 1.25 } as const
const NO_MATCH_TEXT_SX = { px: 1.25, py: 1 } as const
const POPOVER_SLOTS = { transition: ScrollUnrollUpTransition } as const
const POPOVER_ANCHOR_ORIGIN = { vertical: 'top', horizontal: 'right' } as const
const POPOVER_TRANSFORM_ORIGIN = { vertical: 'bottom', horizontal: 'right' } as const
const SEARCH_BOX_SX = { p: 0.875, pb: 0.5, flexShrink: 0 } as const
const LIST_SCROLL_BOX_SX = {
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  flex: '1 1 auto',
  minHeight: 0
} as const
const TRIGGER_CONTENT_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  maxWidth: '100%'
} as const
const FOCUS_VISIBLE_SX = {
  outline: '2px solid',
  outlineColor: 'primary.main',
  outlineOffset: 2
} as const
const COMPACT_TRIGGER_DEFAULT_SX = {
  ...compactComposerIconButtonSx,
  color: 'text.secondary',
  '&.Mui-focusVisible': FOCUS_VISIBLE_SX
} as const
const COMPACT_TRIGGER_ERROR_SX = {
  ...compactComposerIconButtonSx,
  color: 'error.main',
  '&.Mui-focusVisible': FOCUS_VISIBLE_SX
} as const

function useModelSelectorPopoverState({
  models,
  defaultProviderId,
  disabled
}: {
  models: ModelOption[]
  defaultProviderId: string | null
  disabled: boolean
}): {
  anchorEl: HTMLElement | null
  open: boolean
  popoverMounted: boolean
  query: string
  expandedProviderId: string | null
  menuMaxHeight: number | null
  menuBottom: number | null
  grouped: Array<[string, ModelOption[]]>
  handleOpen: (event: React.MouseEvent<HTMLElement>) => void
  handleQueryChange: (value: string) => void
  handleClose: () => void
  handleExited: () => void
  handleToggleProvider: (providerId: string, expanded: boolean) => void
} {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [prevDisabled, setPrevDisabled] = useState(disabled)
  const [query, setQuery] = useState('')
  const [expandedProviderId, setExpandedProviderId] = useState<string | null>(null)
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled)
    if (disabled && (open || anchorEl !== null)) {
      setOpen(false)
      setAnchorEl(null)
      setQuery('')
      setExpandedProviderId(null)
    }
  }
  const [menuMaxHeight, setMenuMaxHeight] = useState<number | null>(null)
  const [menuBottom, setMenuBottom] = useState<number | null>(null)
  const popoverMounted = !disabled && (open || anchorEl !== null)

  const grouped = useMemo(() => {
    if (!popoverMounted) return EMPTY_GROUPED_MODELS
    return groupModelsForQuery(models, query)
  }, [models, popoverMounted, query])

  const handleOpen = useCallback(
    (event: React.MouseEvent<HTMLElement>): void => {
      if (open) {
        setOpen(false)
        return
      }
      setQuery('')
      setExpandedProviderId(defaultProviderId)
      const anchorRect = event.currentTarget.getBoundingClientRect()
      setMenuMaxHeight(
        Math.min(COMPOSER_POPUP_MAX_HEIGHT_PX, Math.max(180, Math.floor(anchorRect.top - 52)))
      )
      setMenuBottom(Math.max(16, Math.floor(window.innerHeight - anchorRect.top) + 8))
      setAnchorEl(event.currentTarget)
      setOpen(true)
    },
    [defaultProviderId, open]
  )

  const handleQueryChange = useCallback(
    (value: string): void => {
      setQuery(value)
      setExpandedProviderId(firstMatchingModelProviderId(models, value, defaultProviderId))
    },
    [defaultProviderId, models]
  )

  const handleClose = useCallback((): void => {
    setOpen(false)
  }, [])

  const handleExited = useCallback((): void => {
    setAnchorEl(null)
    setQuery('')
    setExpandedProviderId(null)
  }, [])

  const handleToggleProvider = useCallback((providerId: string, expanded: boolean): void => {
    setExpandedProviderId(expanded ? providerId : null)
  }, [])

  return {
    anchorEl,
    open,
    popoverMounted,
    query,
    expandedProviderId,
    menuMaxHeight,
    menuBottom,
    grouped,
    handleOpen,
    handleQueryChange,
    handleClose,
    handleExited,
    handleToggleProvider
  }
}

const ProviderModelAccordion = memo(function ProviderModelAccordion({
  providerId,
  options,
  expanded,
  selectedModel,
  onToggleProvider,
  onChooseModel
}: {
  providerId: string
  options: ModelOption[]
  expanded: boolean
  selectedModel: ModelOption | null
  onToggleProvider: (providerId: string, expanded: boolean) => void
  onChooseModel: (option: ModelOption) => void
}): ReactNode {
  return (
    <Accordion
      expanded={expanded}
      onChange={(_, nextExpanded) => onToggleProvider(providerId, nextExpanded)}
      disableGutters
      elevation={0}
      square
      sx={PROVIDER_ACCORDION_SX}
    >
      <AccordionSummary expandIcon={<ExpandIcon fontSize="small" />} sx={ACCORDION_SUMMARY_SX}>
        <Typography variant="body2" sx={PROVIDER_TITLE_SX}>
          {providerId}
        </Typography>
      </AccordionSummary>
      <AccordionDetails sx={PROVIDER_DETAILS_SX}>
        <List dense disablePadding sx={PROVIDER_LIST_SX}>
          {options.map((option) => (
            <ListItemButton
              key={`${option.providerId}/${option.modelId}`}
              selected={
                selectedModel?.providerId === option.providerId &&
                selectedModel?.modelId === option.modelId
              }
              onClick={() => onChooseModel(option)}
              sx={MODEL_ITEM_SX}
            >
              <ListItemIcon sx={PROVIDER_ICON_SX}>
                <ProviderModelIcon providerId={option.providerId} />
              </ListItemIcon>
              <ListItemText primary={option.name} slotProps={MODEL_ITEM_TEXT_SLOT_PROPS} />
            </ListItemButton>
          ))}
        </List>
      </AccordionDetails>
    </Accordion>
  )
})

function ModelSelectorMenuList({
  models,
  grouped,
  selectedModel,
  expandedProviderId,
  onToggleProvider,
  onChooseModel
}: {
  models: ModelOption[]
  grouped: Array<[string, ModelOption[]]>
  selectedModel: ModelOption | null
  expandedProviderId: string | null
  onToggleProvider: (providerId: string, expanded: boolean) => void
  onChooseModel: (option: ModelOption) => void
}): ReactNode {
  if (models.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={EMPTY_MODELS_TEXT_SX}>
        {chatCopy.noModelsAvailableConfigureAProviderInSettingsFirst}
      </Typography>
    )
  }
  if (grouped.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={NO_MATCH_TEXT_SX}>
        {chatCopy.noMatchingModels}
      </Typography>
    )
  }
  return (
    <>
      {grouped.map(([providerId, options]) => (
        <ProviderModelAccordion
          key={providerId}
          providerId={providerId}
          options={options}
          expanded={expandedProviderId === providerId}
          selectedModel={selectedModel}
          onToggleProvider={onToggleProvider}
          onChooseModel={onChooseModel}
        />
      ))}
    </>
  )
}

export function ModelSelectorControl({
  models,
  selectedModel,
  onSelectModel,
  disabled = false,
  compact = false,
  thinkingLevel,
  supportedThinkingLevels,
  onSelectThinkingLevel,
  onPreviewThinkingLevel
}: {
  models: ModelOption[]
  selectedModel: ModelOption | null
  onSelectModel: (model: ModelOption | null) => void
  disabled?: boolean
  compact?: boolean
  thinkingLevel?: ThinkingLevel
  supportedThinkingLevels?: ThinkingLevel[] | null
  onSelectThinkingLevel?: (level: ThinkingLevel) => void | Promise<void>
  onPreviewThinkingLevel?: (level: ThinkingLevel) => void
}): ReactNode {
  useUiLanguage()
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const popoverId = useId()
  const effectiveModel = selectedModel ?? pickDefaultModelOption(models)
  const defaultProviderId = useMemo(
    () =>
      models.some((option) => option.providerId === effectiveModel?.providerId)
        ? (effectiveModel?.providerId ?? null)
        : (models[0]?.providerId ?? null),
    [effectiveModel?.providerId, models]
  )
  const {
    anchorEl,
    open,
    popoverMounted,
    query,
    expandedProviderId,
    menuMaxHeight,
    menuBottom,
    grouped,
    handleOpen,
    handleQueryChange,
    handleClose,
    handleExited,
    handleToggleProvider
  } = useModelSelectorPopoverState({ models, defaultProviderId, disabled })
  const noModelsConfigured = !effectiveModel
  const isSelectedModelUnavailable =
    !disabled &&
    Boolean(effectiveModel) &&
    models.length > 0 &&
    !models.some(
      (option) =>
        option.providerId === effectiveModel?.providerId &&
        option.modelId === effectiveModel?.modelId
    )
  const isModelError = noModelsConfigured || isSelectedModelUnavailable
  const label = !effectiveModel
    ? chatCopy.noModelConfigured
    : isSelectedModelUnavailable
      ? appCopy.unavailableModel(`${effectiveModel.providerId}/${effectiveModel.modelId}`)
      : effectiveModel.name
  const effectiveThinkingLevels =
    supportedThinkingLevels !== undefined
      ? supportedThinkingLevels
      : (effectiveModel?.thinkingLevels ?? null)
  const showThinking =
    !noModelsConfigured && thinkingLevel !== undefined && onSelectThinkingLevel !== undefined
  const handleChooseModel = useCallback(
    (option: ModelOption): void => {
      onSelectModel(option)
      if (!showThinking) handleClose()
    },
    [handleClose, onSelectModel, showThinking]
  )
  const popoverPaperSx = useMemo(
    () =>
      composerPopupPaperSx({
        width: 280,
        top: 'auto !important',
        bottom: menuBottom ?? 16,
        ...(models.length > 0 || showThinking
          ? {
              maxHeight:
                menuMaxHeight ?? `min(${COMPOSER_POPUP_MAX_HEIGHT_PX}px, calc(100vh - 52px))`
            }
          : {}),
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden'
      }),
    [menuBottom, menuMaxHeight, models.length, showThinking]
  )
  const popoverSlotProps = useMemo(
    () => ({
      transition: {
        onEntered: () => {
          searchInputRef.current?.focus({ preventScroll: true })
        },
        onExited: handleExited
      },
      paper: { sx: popoverPaperSx }
    }),
    [handleExited, popoverPaperSx]
  )
  const thinkingSelection = showThinking
    ? resolveThinkingSelection(thinkingLevel, effectiveThinkingLevels)
    : null
  const activeThinkingLevel =
    thinkingSelection && !disabled && !thinkingSelection.modelDisabled && thinkingSelection.level
      ? thinkingSelection.level
      : null
  const triggerLabel = thinkingSelection
    ? chatCopy.chooseModelAndThinkingValue(label, thinkingSelection.label)
    : compact || isModelError
      ? chatCopy.chooseModelValue(label)
      : chatCopy.chooseModel
  const providerQualifiedLabel =
    effectiveModel && !isSelectedModelUnavailable
      ? `${effectiveModel.providerId} · ${label}`
      : label
  const tooltipTitle = noModelsConfigured
    ? compact
      ? label
      : ''
    : thinkingSelection
      ? chatCopy.chooseModelAndThinkingValue(providerQualifiedLabel, thinkingSelection.label)
      : chatCopy.modelValue(providerQualifiedLabel)

  return (
    <>
      <Tooltip title={tooltipTitle}>
        {compact ? (
          <IconButton
            size="small"
            disableRipple
            onClick={handleOpen}
            disabled={disabled}
            aria-describedby={popoverId}
            aria-label={triggerLabel}
            data-phi-model-thinking={showThinking ? 'true' : undefined}
            data-phi-model-unconfigured={noModelsConfigured ? 'true' : undefined}
            data-phi-model-unavailable={isSelectedModelUnavailable ? 'true' : undefined}
            sx={isModelError ? COMPACT_TRIGGER_ERROR_SX : COMPACT_TRIGGER_DEFAULT_SX}
          >
            <ProviderModelIcon
              providerId={effectiveModel?.providerId}
              disabled={disabled}
              tone={isModelError ? 'error' : 'default'}
            />
          </IconButton>
        ) : (
          <Button
            size="small"
            disableRipple
            onClick={handleOpen}
            disabled={disabled}
            aria-describedby={popoverId}
            aria-label={triggerLabel}
            data-phi-model-thinking={showThinking ? 'true' : undefined}
            data-phi-model-unconfigured={noModelsConfigured ? 'true' : undefined}
            data-phi-model-unavailable={isSelectedModelUnavailable ? 'true' : undefined}
            startIcon={
              <ProviderModelIcon
                providerId={effectiveModel?.providerId}
                disabled={disabled}
                tone={isModelError ? 'error' : 'default'}
              />
            }
            sx={{
              textTransform: 'none',
              color: isModelError ? 'error.main' : 'text.secondary',
              fontSize: '0.85rem',
              minHeight: 32,
              minWidth: 0,
              flexShrink: 1,
              maxWidth: isModelError ? 240 : showThinking ? 240 : 160,
              justifyContent: 'flex-start',
              px: 1,
              '&:hover': { bgcolor: 'action.hover' },
              '&.Mui-focusVisible': FOCUS_VISIBLE_SX
            }}
          >
            <Box component="span" sx={TRIGGER_CONTENT_SX}>
              <Box
                component="span"
                sx={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: disabled
                    ? 'inherit'
                    : isModelError
                      ? 'error.main'
                      : 'text.secondary',
                  fontWeight: isModelError ? 500 : undefined
                }}
              >
                {label}
              </Box>
              {thinkingSelection ? (
                <Box
                  component="span"
                  data-phi-thinking-level={thinkingLevel}
                  sx={(theme) => ({
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 0.25,
                    flexShrink: 0,
                    color: disabled
                      ? 'inherit'
                      : thinkingSelection.modelDisabled
                        ? theme.palette.text.disabled
                        : activeThinkingLevel
                          ? thinkingLevelTextColor(
                              activeThinkingLevel,
                              theme.palette.mode === 'dark'
                            )
                          : theme.palette.primary.main,
                    fontWeight: 700
                  })}
                >
                  {thinkingSelection.level === 'max' ? (
                    <HugeiconsIcon icon={SparklesIcon} size={14} />
                  ) : (
                    <BoltIcon size={14} />
                  )}
                  {thinkingSelection.label}
                </Box>
              ) : null}
            </Box>
          </Button>
        )}
      </Tooltip>
      {/* Search and provider groups stay inside the Popover's Paper. */}
      {popoverMounted ? (
        <Popover
          id={popoverId}
          open={open && Boolean(anchorEl)}
          anchorEl={anchorEl}
          onClose={handleClose}
          slots={POPOVER_SLOTS}
          transitionDuration={SCROLL_UNROLL_TIMEOUT}
          anchorOrigin={POPOVER_ANCHOR_ORIGIN}
          transformOrigin={POPOVER_TRANSFORM_ORIGIN}
          elevation={8}
          marginThreshold={showThinking ? 0 : undefined}
          disableAutoFocus
          slotProps={popoverSlotProps}
        >
          {models.length > 0 ? (
            <Box sx={SEARCH_BOX_SX}>
              <TextField
                inputRef={searchInputRef}
                fullWidth
                size="small"
                placeholder={chatCopy.searchModels}
                value={query}
                onChange={(event) => handleQueryChange(event.target.value)}
                sx={MODEL_SEARCH_FIELD_SX}
              />
            </Box>
          ) : null}
          <Box sx={LIST_SCROLL_BOX_SX}>
            <ModelSelectorMenuList
              models={models}
              grouped={grouped}
              selectedModel={effectiveModel}
              expandedProviderId={expandedProviderId}
              onToggleProvider={handleToggleProvider}
              onChooseModel={handleChooseModel}
            />
          </Box>
          {showThinking && onSelectThinkingLevel ? (
            <ThinkingLevelSlider
              thinkingLevel={thinkingLevel}
              supportedLevels={effectiveThinkingLevels}
              disabled={disabled}
              onSelectThinkingLevel={onSelectThinkingLevel}
              onPreviewThinkingLevel={onPreviewThinkingLevel}
            />
          ) : null}
        </Popover>
      ) : null}
    </>
  )
}
