import { useUiLanguage } from '../../../lib/i18n'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import {
  workspaceChromeDividerColor,
  workspacePanelCardBorderColor
} from '../../../lib/workspaceAtmosphere'
import { wrapperCopy } from '../lib/wrapperCopy'
import { memo, useMemo, useState } from 'react'
import { Box, Button, Chip, InputBase, Stack, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme, useTheme } from '@mui/material/styles'
import { FiChevronDown, FiChevronUp, FiSearch } from 'react-icons/fi'

import type {
  WrapperCompositionManifest,
  WrapperCompositionOutput,
  WrapperCompositionParam
} from '../../../../../shared/wrapperCompositionManifestTypes'
import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import { wrapperParamConstraint } from '../lib/wrapperPackageDetail'
import {
  parseWrapperCompositionId,
  wrapperProviderColor,
  wrapperTierLabel
} from '../lib/wrapperView'
import { WrapperResourceIcon } from './WrapperResourceIcon'

const COLLAPSED_OPTIONS_LIMIT = 6

const CONTRACT_LIST_SURFACE_SX: SxProps<Theme> = (theme) => ({
  border: '1px solid',
  borderColor: workspacePanelCardBorderColor(theme),
  borderRadius: 1.5,
  overflow: 'hidden',
  bgcolor:
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.024)
      : alpha(theme.palette.text.primary, 0.018)
})

const OPTIONS_FILTER_SURFACE_SX: SxProps<Theme> = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    px: 1.125,
    py: 0.375,
    borderRadius: 1,
    border: '1px solid',
    borderColor: workspacePanelCardBorderColor(theme),
    bgcolor: 'transparent',
    transition: 'border-color 150ms ease, background-color 150ms ease',
    '&:hover': {
      borderColor: alpha(theme.palette.primary.main, isDark ? 0.44 : 0.38)
    },
    '&:focus-within': {
      borderColor: 'primary.main',
      bgcolor: alpha(theme.palette.primary.main, isDark ? 0.06 : 0.025)
    },
    width: { xs: '100%', sm: 210 }
  }
}

/** The wrapper's identity block: icon, name, canonical id, summary and provider/tier chips. */
export const WrapperIdentity = memo(function WrapperIdentity({
  manifest,
  icon,
  hideIcon = false,
  extraChips,
  headerAction,
  children
}: {
  manifest: WrapperCompositionManifest
  icon?: ResourceIconRef
  /** Hide the identity icon when rendering a subcommand inside a tool-level suite view. */
  hideIcon?: boolean
  /** More chips in the same row as the provider and tier, e.g. the package version. */
  extraChips?: React.ReactNode
  /** Controls at the right end of the identity row, top-aligned with the name. */
  headerAction?: React.ReactNode
  /** Extra controls shown under the chips. */
  children?: React.ReactNode
}): React.JSX.Element {
  useUiLanguage()
  const { provider, tier } = parseWrapperCompositionId(manifest.id)
  return (
    <Stack direction="row" spacing={2} sx={{ alignItems: 'flex-start' }}>
      {hideIcon ? null : (
        <WrapperResourceIcon icon={icon} tier={tier} size={64} fallbackSize={28} borderRadius={2} />
      )}
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Stack
          direction="row"
          spacing={2}
          sx={{ alignItems: 'flex-start', justifyContent: 'space-between' }}
        >
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography
              variant="h4"
              sx={{ fontWeight: 700, overflowWrap: 'anywhere', lineHeight: 1.2 }}
            >
              {manifest.name}
            </Typography>
            {/* The canonical id, not the display name above, is what actually
                identifies this wrapper — keep it visible right next to the name. */}
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ fontFamily: 'var(--font-mono)', display: 'block', mt: 0.25 }}
            >
              {manifest.id}
            </Typography>
          </Box>
          {headerAction ? <Box sx={{ flexShrink: 0, pt: 0.25 }}>{headerAction}</Box> : null}
        </Stack>
        {manifest.summary && (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            {manifest.summary}
          </Typography>
        )}
        <Box
          sx={{
            mt: 1.25,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: 0.75,
            rowGap: 0.75
          }}
        >
          <Chip size="small" color={wrapperProviderColor(provider)} label={provider} />
          <Chip size="small" variant="outlined" label={wrapperTierLabel(tier)} />
          {extraChips}
        </Box>
        {children ? <Box sx={{ mt: 1.25 }}>{children}</Box> : null}
      </Box>
    </Stack>
  )
})

function TypeBadge({ label }: { label: string }): React.JSX.Element {
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        px: 0.75,
        py: 0.15,
        borderRadius: 0.75,
        fontFamily: 'var(--font-mono)',
        fontSize: '0.7rem',
        lineHeight: 1.35,
        color: 'text.secondary',
        bgcolor: alpha(theme.palette.text.primary, isDark ? 0.08 : 0.04),
        border: '1px solid',
        borderColor: workspacePanelCardBorderColor(theme)
      }}
    >
      {label}
    </Box>
  )
}

function AccentBadge({
  label,
  tone
}: {
  label: string
  tone: 'error' | 'primary'
}): React.JSX.Element {
  const theme = useTheme()
  const paletteColor = theme.palette[tone].main
  const isDark = theme.palette.mode === 'dark'
  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        px: 0.75,
        py: 0.15,
        borderRadius: 0.75,
        fontSize: '0.68rem',
        fontWeight: 600,
        lineHeight: 1.35,
        color: paletteColor,
        bgcolor: alpha(paletteColor, isDark ? 0.15 : 0.08),
        border: '1px solid',
        borderColor: alpha(paletteColor, isDark ? 0.28 : 0.2)
      }}
    >
      {label}
    </Box>
  )
}

const ParamRow = memo(function ParamRow({
  name,
  param,
  highlighted = false,
  hoverKey,
  onHoverParamKey
}: {
  name: string
  param: WrapperCompositionParam
  highlighted?: boolean
  hoverKey?: string
  onHoverParamKey?: (paramKey: string | null) => void
}): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const constraint = wrapperParamConstraint(param)
  const isDark = theme.palette.mode === 'dark'
  const accent = theme.palette.primary.main

  return (
    <Box
      data-phi-wrapper-param-row={name}
      onMouseEnter={onHoverParamKey && hoverKey ? () => onHoverParamKey(hoverKey) : undefined}
      onMouseLeave={onHoverParamKey && hoverKey ? () => onHoverParamKey(null) : undefined}
      sx={{
        px: 1.75,
        py: 1.15,
        display: { xs: 'flex', sm: 'grid' },
        flexDirection: { xs: 'column' },
        gridTemplateColumns: { sm: '240px minmax(0, 1fr)' },
        alignItems: { xs: 'stretch', sm: 'center' },
        columnGap: { sm: 2.5 },
        rowGap: { xs: 0.5, sm: 0 },
        bgcolor: highlighted ? alpha(accent, isDark ? 0.13 : 0.065) : 'transparent',
        boxShadow: highlighted ? `inset 2.5px 0 0 ${accent}` : 'none',
        transition: 'background-color 140ms ease, box-shadow 140ms ease',
        '&:hover': {
          bgcolor: highlighted
            ? alpha(accent, isDark ? 0.15 : 0.075)
            : alpha(accent, isDark ? 0.075 : 0.04)
        },
        '&:not(:last-child)': {
          borderBottom: '1px solid',
          borderColor: workspaceChromeDividerColor(theme)
        }
      }}
    >
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 0.75,
          rowGap: 0.5,
          minWidth: 0
        }}
      >
        <Typography
          component="span"
          sx={{
            fontFamily: 'var(--font-mono)',
            fontSize: '0.8125rem',
            fontWeight: 600,
            lineHeight: 1.35,
            color: highlighted ? 'primary.main' : 'text.primary',
            overflowWrap: 'anywhere'
          }}
        >
          {name}
        </Typography>
        <TypeBadge label={param.type} />
        {param.required && <AccentBadge label={wrapperCopy.required} tone="error" />}
      </Box>

      <Box sx={{ minWidth: 0, flex: 1 }}>
        {param.description ? (
          <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.5 }}>
            {param.description}
          </Typography>
        ) : !constraint ? (
          <Typography variant="body2" color="text.disabled" sx={{ lineHeight: 1.5 }}>
            —
          </Typography>
        ) : null}
        {constraint && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{
              display: 'block',
              mt: param.description ? 0.35 : 0,
              fontFamily: 'var(--font-mono)',
              fontSize: '0.72rem'
            }}
          >
            {constraint}
          </Typography>
        )}
      </Box>
    </Box>
  )
})

const OutputRow = memo(function OutputRow({
  name,
  output,
  highlighted = false,
  hoverKey,
  onHoverParamKey
}: {
  name: string
  output: WrapperCompositionOutput
  highlighted?: boolean
  hoverKey?: string
  onHoverParamKey?: (paramKey: string | null) => void
}): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const accent = theme.palette.info.main

  return (
    <Box
      data-phi-wrapper-output-row={name}
      onMouseEnter={onHoverParamKey && hoverKey ? () => onHoverParamKey(hoverKey) : undefined}
      onMouseLeave={onHoverParamKey && hoverKey ? () => onHoverParamKey(null) : undefined}
      sx={{
        px: 1.75,
        py: 1.15,
        display: { xs: 'flex', sm: 'grid' },
        flexDirection: { xs: 'column' },
        gridTemplateColumns: { sm: '240px minmax(0, 1fr)' },
        alignItems: { xs: 'stretch', sm: 'center' },
        columnGap: { sm: 2.5 },
        rowGap: { xs: 0.5, sm: 0 },
        bgcolor: highlighted ? alpha(accent, isDark ? 0.13 : 0.065) : 'transparent',
        boxShadow: highlighted ? `inset 2.5px 0 0 ${accent}` : 'none',
        transition: 'background-color 140ms ease, box-shadow 140ms ease',
        '&:hover': {
          bgcolor: highlighted
            ? alpha(accent, isDark ? 0.15 : 0.075)
            : alpha(theme.palette.primary.main, isDark ? 0.075 : 0.04)
        },
        '&:not(:last-child)': {
          borderBottom: '1px solid',
          borderColor: workspaceChromeDividerColor(theme)
        }
      }}
    >
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 0.75,
          rowGap: 0.5,
          minWidth: 0
        }}
      >
        <Typography
          component="span"
          sx={{
            fontFamily: 'var(--font-mono)',
            fontSize: '0.8125rem',
            fontWeight: 600,
            lineHeight: 1.35,
            color: highlighted ? 'info.main' : 'text.primary',
            overflowWrap: 'anywhere'
          }}
        >
          {name}
        </Typography>
        <TypeBadge label={output.type} />
        {output.primary && <AccentBadge label={wrapperCopy.primary} tone="primary" />}
      </Box>

      <Typography
        variant="body2"
        color={output.path ? 'text.secondary' : 'text.disabled'}
        sx={{
          fontFamily: output.path ? 'var(--font-mono)' : undefined,
          fontSize: output.path ? '0.78rem' : undefined,
          lineHeight: 1.5,
          minWidth: 0,
          flex: 1,
          overflowWrap: 'anywhere'
        }}
      >
        {output.path || '—'}
      </Typography>
    </Box>
  )
})

function SectionHeading({
  title,
  count,
  extra
}: {
  title: string
  count?: number
  extra?: React.ReactNode
}): React.JSX.Element {
  return (
    <Stack
      direction="row"
      spacing={1}
      sx={{
        alignItems: 'center',
        justifyContent: 'space-between',
        mb: 1.25,
        flexWrap: 'wrap',
        rowGap: 1
      }}
    >
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
        {count !== undefined && count > 0 && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={(theme) => ({
              px: 0.85,
              py: 0.15,
              borderRadius: '999px',
              bgcolor: alpha(
                theme.palette.text.primary,
                theme.palette.mode === 'dark' ? 0.08 : 0.045
              ),
              border: '1px solid',
              borderColor: workspacePanelCardBorderColor(theme),
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 600
            })}
          >
            {count}
          </Typography>
        )}
      </Stack>
      {extra}
    </Stack>
  )
}

type OptionEntry = readonly [string, WrapperCompositionParam]

/**
 * Isolated options list with its own local filter query and expand/collapse toggle,
 * so typing in options search or toggling expansion never re-renders Inputs or Outputs.
 */
const WrapperOptionsSection = memo(function WrapperOptionsSection({
  options
}: {
  options: readonly OptionEntry[]
}): React.JSX.Element | null {
  useUiLanguage()
  const [optionsQuery, setOptionsQuery] = useState('')
  const [optionsExpanded, setOptionsExpanded] = useState(false)

  const optionsCorpus = useMemo(
    () =>
      buildBigramPostingCorpus(options, ([key, param]) =>
        `${key}\n${param.type}\n${param.description ?? ''}`.toLowerCase()
      ),
    [options]
  )

  const normalizedQuery = optionsQuery.trim().toLowerCase()
  const filteredOptions = useMemo(() => {
    if (!normalizedQuery) return options
    return queryBigramPostingCorpus(optionsCorpus, normalizedQuery)
  }, [normalizedQuery, options, optionsCorpus])

  if (options.length === 0) return null

  const canCollapseOptions = options.length > COLLAPSED_OPTIONS_LIMIT && !normalizedQuery
  const visibleOptions =
    canCollapseOptions && !optionsExpanded
      ? filteredOptions.slice(0, COLLAPSED_OPTIONS_LIMIT)
      : filteredOptions

  return (
    <Box sx={{ mt: 3.5 }}>
      <SectionHeading
        title={wrapperCopy.options}
        count={options.length}
        extra={
          options.length > COLLAPSED_OPTIONS_LIMIT ? (
            <Box data-phi-wrapper-options-filter="true" sx={OPTIONS_FILTER_SURFACE_SX}>
              <FiSearch size={13} style={{ opacity: 0.55, flexShrink: 0 }} />
              <InputBase
                value={optionsQuery}
                onChange={(event) => setOptionsQuery(event.target.value)}
                placeholder={wrapperCopy.searchOptions}
                inputProps={{ 'aria-label': wrapperCopy.searchOptions }}
                sx={{ fontSize: '0.78rem', flex: 1, '& input': { p: 0 } }}
              />
            </Box>
          ) : null
        }
      />
      {visibleOptions.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {wrapperCopy.noMatchingOptions}
        </Typography>
      ) : (
        <Box data-phi-wrapper-contract-list="options" sx={CONTRACT_LIST_SURFACE_SX}>
          {visibleOptions.map(([key, param]) => (
            <ParamRow key={key} name={key} param={param} />
          ))}
          {canCollapseOptions && (
            <Box
              sx={(theme) => ({
                borderTop: '1px solid',
                borderColor: workspaceChromeDividerColor(theme),
                px: 1.5,
                py: 0.5,
                display: 'flex',
                justifyContent: 'center',
                bgcolor: alpha(
                  theme.palette.text.primary,
                  theme.palette.mode === 'dark' ? 0.03 : 0.018
                )
              })}
            >
              <Button
                size="small"
                variant="text"
                onClick={() => setOptionsExpanded((prev) => !prev)}
                endIcon={optionsExpanded ? <FiChevronUp size={14} /> : <FiChevronDown size={14} />}
                sx={{ textTransform: 'none', fontSize: '0.78rem', fontWeight: 600 }}
              >
                {optionsExpanded
                  ? wrapperCopy.collapseOptions
                  : wrapperCopy.showAllOptions(options.length)}
              </Button>
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
})

/** The wrapper's declared contract: inputs, options and outputs. */
export function WrapperContractSections({
  manifest,
  highlightedParamKey = null,
  onHoverParamKey
}: {
  manifest: WrapperCompositionManifest
  highlightedParamKey?: string | null
  onHoverParamKey?: (paramKey: string | null) => void
}): React.JSX.Element {
  useUiLanguage()

  const { inputs, options } = useMemo(() => {
    const nextInputs: Array<readonly [string, WrapperCompositionParam]> = []
    const nextOptions: Array<readonly [string, WrapperCompositionParam]> = []
    for (const entry of Object.entries(manifest.params)) {
      if (entry[1].kind === 'input') nextInputs.push(entry)
      else if (entry[1].kind === 'option') nextOptions.push(entry)
    }
    return { inputs: nextInputs, options: nextOptions }
  }, [manifest.params])
  const outputs = useMemo(() => Object.entries(manifest.outputs), [manifest.outputs])

  return (
    <>
      <SectionHeading title={wrapperCopy.inputs} count={inputs.length} />
      {inputs.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {wrapperCopy.none}
        </Typography>
      ) : (
        <Box data-phi-wrapper-contract-list="inputs" sx={CONTRACT_LIST_SURFACE_SX}>
          {inputs.map(([key, param]) => {
            const scopedKey = `input:${key}`
            return (
              <ParamRow
                key={key}
                name={key}
                param={param}
                highlighted={highlightedParamKey === scopedKey}
                hoverKey={scopedKey}
                onHoverParamKey={onHoverParamKey}
              />
            )
          })}
        </Box>
      )}

      <WrapperOptionsSection options={options} />

      <Box sx={{ mt: 3.5 }}>
        <SectionHeading title={wrapperCopy.outputs} count={outputs.length} />
        {outputs.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            {wrapperCopy.none}
          </Typography>
        ) : (
          <Box data-phi-wrapper-contract-list="outputs" sx={CONTRACT_LIST_SURFACE_SX}>
            {outputs.map(([key, output]) => {
              const scopedKey = `output:${key}`
              return (
                <OutputRow
                  key={key}
                  name={key}
                  output={output}
                  highlighted={highlightedParamKey === scopedKey}
                  hoverKey={scopedKey}
                  onHoverParamKey={onHoverParamKey}
                />
              )
            })}
          </Box>
        )}
      </Box>
    </>
  )
}
