import { chatCopy } from '../../features/chat/lib/chatCopy'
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
import { resolveThinkingSelection, thinkingLevelAccent } from './composerThinkingLevel'
import { SCROLL_UNROLL_TIMEOUT, ScrollUnrollUpTransition } from '../ScrollUnrollTransition'
import { ProviderModelIcon } from './ProviderModelIcon'
import {
  COMPOSER_ICON_SIZE,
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

function modelMatchesQuery(option: ModelOption, query: string): boolean {
  return `${option.name} ${option.providerId} ${option.modelId}`.toLowerCase().includes(query)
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
      sx={{
        '&:before': { display: 'none' },
        '&.Mui-expanded': { m: 0 },
        border: 0,
        bgcolor: 'transparent'
      }}
    >
      <AccordionSummary expandIcon={<ExpandIcon fontSize="small" />} sx={ACCORDION_SUMMARY_SX}>
        <Typography variant="body2" sx={{ fontSize: '0.82rem', fontWeight: 650 }}>
          {providerId}
        </Typography>
      </AccordionSummary>
      <AccordionDetails sx={{ p: 0, px: 0.625, pb: 0.375 }}>
        <List
          dense
          disablePadding
          sx={{
            maxHeight: 168,
            overflowY: 'auto',
            overscrollBehavior: 'contain'
          }}
        >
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
              <ListItemIcon sx={{ minWidth: 28 }}>
                <ProviderModelIcon providerId={option.providerId} />
              </ListItemIcon>
              <ListItemText
                primary={option.name}
                slotProps={{ primary: { noWrap: true, sx: { fontSize: '0.82rem' } } }}
              />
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
      <Typography variant="body2" color="text.secondary" sx={{ px: 1.5, py: 1.25 }}>
        {chatCopy.noModelsAvailableConfigureAProviderInSettingsFirst}
      </Typography>
    )
  }
  if (grouped.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ px: 1.25, py: 1 }}>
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
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [prevDisabled, setPrevDisabled] = useState(disabled)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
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
  const popoverId = useId()
  const effectiveModel = selectedModel ?? pickDefaultModelOption(models)
  const defaultProviderId = useMemo(
    () =>
      models.some((option) => option.providerId === effectiveModel?.providerId)
        ? (effectiveModel?.providerId ?? null)
        : (models[0]?.providerId ?? null),
    [effectiveModel?.providerId, models]
  )

  const popoverMounted = !disabled && (open || anchorEl !== null)

  const grouped = useMemo(() => {
    if (!popoverMounted) return EMPTY_GROUPED_MODELS
    const normalizedQuery = query.trim().toLowerCase()
    const filtered = normalizedQuery
      ? models.filter((option) => modelMatchesQuery(option, normalizedQuery))
      : models

    const byProvider = new Map<string, ModelOption[]>()
    for (const option of filtered) {
      const group = byProvider.get(option.providerId) ?? []
      group.push(option)
      byProvider.set(option.providerId, group)
    }
    return [...byProvider.entries()]
  }, [models, popoverMounted, query])

  const handleOpen = (event: React.MouseEvent<HTMLElement>): void => {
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
  }

  const handleQueryChange = (value: string): void => {
    setQuery(value)
    const normalizedQuery = value.trim().toLowerCase()
    setExpandedProviderId(
      normalizedQuery
        ? (models.find((option) => modelMatchesQuery(option, normalizedQuery))?.providerId ?? null)
        : defaultProviderId
    )
  }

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
  const noModelsConfigured = !effectiveModel
  const label = effectiveModel ? effectiveModel.name : chatCopy.noModelConfigured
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
  const thinkingSelection = showThinking
    ? resolveThinkingSelection(thinkingLevel, effectiveThinkingLevels)
    : null
  const thinkingColor =
    thinkingSelection && !disabled && !thinkingSelection.modelDisabled && thinkingSelection.level
      ? thinkingLevelAccent(thinkingSelection.level).to
      : undefined
  const triggerLabel = thinkingSelection
    ? chatCopy.chooseModelAndThinkingValue(label, thinkingSelection.label)
    : compact || noModelsConfigured
      ? chatCopy.chooseModelValue(label)
      : chatCopy.chooseModel
  const tooltipTitle = noModelsConfigured
    ? compact
      ? label
      : ''
    : thinkingSelection
      ? triggerLabel
      : chatCopy.modelValue(label)

  return (
    <>
      <Tooltip title={tooltipTitle} enterDelay={400}>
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
            sx={{
              ...compactComposerIconButtonSx,
              ...(showThinking ? { width: 'auto', px: 0.75, gap: 0.75 } : {}),
              color: noModelsConfigured ? 'error.main' : 'text.secondary',
              '&.Mui-focusVisible': {
                outline: '2px solid',
                outlineColor: 'primary.main',
                outlineOffset: 2
              }
            }}
          >
            <ProviderModelIcon
              providerId={effectiveModel?.providerId}
              disabled={disabled}
              tone={noModelsConfigured ? 'error' : 'default'}
            />
            {showThinking ? (
              <Box
                component="span"
                sx={{ display: 'inline-flex', color: thinkingColor ?? 'inherit' }}
              >
                {thinkingSelection?.level === 'max' ? (
                  <HugeiconsIcon icon={SparklesIcon} size={COMPOSER_ICON_SIZE} />
                ) : (
                  <BoltIcon size={COMPOSER_ICON_SIZE} />
                )}
              </Box>
            ) : null}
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
            startIcon={
              <ProviderModelIcon
                providerId={effectiveModel?.providerId}
                disabled={disabled}
                tone={noModelsConfigured ? 'error' : 'default'}
              />
            }
            sx={{
              textTransform: 'none',
              color: noModelsConfigured ? 'error.main' : 'text.secondary',
              fontSize: '0.85rem',
              minHeight: 32,
              minWidth: 0,
              flexShrink: 1,
              maxWidth: noModelsConfigured ? 200 : showThinking ? 240 : 160,
              justifyContent: 'flex-start',
              px: 1,
              '&:hover': { bgcolor: 'action.hover' },
              '&.Mui-focusVisible': {
                outline: '2px solid',
                outlineColor: 'primary.main',
                outlineOffset: 2
              }
            }}
          >
            <Box
              component="span"
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 1,
                minWidth: 0,
                maxWidth: '100%'
              }}
            >
              <Box
                component="span"
                sx={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: disabled
                    ? 'inherit'
                    : noModelsConfigured
                      ? 'error.main'
                      : 'text.secondary',
                  fontWeight: noModelsConfigured ? 500 : undefined
                }}
              >
                {label}
              </Box>
              {thinkingSelection ? (
                <Box
                  component="span"
                  data-phi-thinking-level={thinkingLevel}
                  sx={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 0.25,
                    flexShrink: 0,
                    color: disabled
                      ? 'inherit'
                      : thinkingSelection.modelDisabled
                        ? 'text.disabled'
                        : (thinkingColor ?? 'primary.main'),
                    fontWeight: 700
                  }}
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
          slots={{ transition: ScrollUnrollUpTransition }}
          transitionDuration={SCROLL_UNROLL_TIMEOUT}
          anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
          transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          elevation={8}
          marginThreshold={showThinking ? 0 : undefined}
          disableAutoFocus
          slotProps={{
            transition: {
              onEntered: () => {
                searchInputRef.current?.focus({ preventScroll: true })
              },
              onExited: handleExited
            },
            paper: { sx: popoverPaperSx }
          }}
        >
          {models.length > 0 ? (
            <Box sx={{ p: 0.875, pb: 0.5, flexShrink: 0 }}>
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
          <Box
            sx={{
              overflowY: 'auto',
              overscrollBehavior: 'contain',
              flex: '1 1 auto',
              minHeight: 0
            }}
          >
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
