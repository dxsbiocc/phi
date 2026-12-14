import { Box, Chip, Collapse, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { memo, useMemo, useState, type ReactNode } from 'react'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import { phiProtocolBlockTitle, phiProtocolCopy } from '../../lib/phiProtocolCopy'
import {
  parseCapabilitiesBlock,
  splitPhiProtocolSegments,
  type CapabilityStatusBadge,
  type ParsedCapabilitySection
} from '../../lib/phiProtocolTags'
import { parseStructuredJson } from '../../lib/structuredJson'
import StructuredJsonView from './StructuredJsonView'
import {
  useCollapseResizeNotifier,
  type ChatContentResizeHandler
} from './useCollapseResizeNotifier'

const ChevronRightIcon = PhiIcons.action.back
const CapabilitiesIcon = PhiIcons.entity.plugin
const CandidatesIcon = PhiIcons.action.quick
const SnapshotIcon = PhiIcons.tool.generic
const NoticeIcon = PhiIcons.state.info
const MAX_NESTED_PROTOCOL_DEPTH = 4

const STATUS_COLORS: Record<CapabilityStatusBadge, 'success' | 'info' | 'default'> = {
  native: 'success',
  activate: 'info',
  unavailable: 'default'
}

function protocolIconForTag(tag: string): ReactNode {
  switch (tag) {
    case 'phi_capabilities':
      return <CapabilitiesIcon size={14} aria-hidden />
    case 'phi_task_candidates':
    case 'phi_capability_hint':
      return <CandidatesIcon size={14} aria-hidden />
    case 'phi_live_resource_snapshot':
    case 'phi_runtime_environments':
    case 'phi_notebook_runtime':
      return <SnapshotIcon size={14} aria-hidden />
    default:
      return <NoticeIcon size={14} aria-hidden />
  }
}

function sectionDisplayTitle(section: ParsedCapabilitySection): string {
  if (section.kind === 'other') {
    return section.heading || phiProtocolCopy.capabilitySections.other
  }
  return phiProtocolCopy.capabilitySections[section.kind] || section.heading
}

function CapabilitySectionView({ section }: { section: ParsedCapabilitySection }): ReactNode {
  const sectionTitle = sectionDisplayTitle(section)
  return (
    <Box sx={{ minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Typography
          variant="caption"
          sx={{ fontWeight: 700, color: 'text.primary', letterSpacing: '0.01em' }}
        >
          {sectionTitle}
        </Typography>
        {section.items.length > 0 ? (
          <Typography variant="caption" color="text.secondary">
            {section.items.length}
          </Typography>
        ) : null}
      </Box>
      {section.items.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          {section.items.map((item, itemIdx) => (
            <Box
              key={`${item.name}-${itemIdx}`}
              sx={{
                display: 'flex',
                alignItems: 'baseline',
                flexWrap: 'wrap',
                gap: 0.75,
                px: 1,
                py: 0.5,
                borderRadius: 1,
                bgcolor: (theme) =>
                  theme.palette.mode === 'dark'
                    ? alpha(theme.palette.common.white, 0.03)
                    : alpha(theme.palette.common.black, 0.025)
              }}
            >
              <Typography
                component="span"
                variant="caption"
                sx={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'text.primary' }}
              >
                {item.name}
              </Typography>
              {item.status ? (
                <Chip
                  size="small"
                  variant="outlined"
                  color={STATUS_COLORS[item.status]}
                  label={phiProtocolCopy.capabilityStatus[item.status]}
                  sx={{ height: 18, fontSize: '0.68rem', '& .MuiChip-label': { px: 0.75 } }}
                />
              ) : null}
              {item.detail ? (
                <Typography
                  component="span"
                  variant="caption"
                  color="text.secondary"
                  sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
                >
                  {item.detail}
                </Typography>
              ) : null}
            </Box>
          ))}
        </Box>
      ) : null}
      {section.notes.map((note, noteIdx) => (
        <Typography
          key={`note-${noteIdx}`}
          variant="caption"
          color="text.secondary"
          sx={{ display: 'block', mt: 0.5, overflowWrap: 'anywhere' }}
        >
          {note}
        </Typography>
      ))}
    </Box>
  )
}

function capabilitiesSummary(sections: readonly ParsedCapabilitySection[]): string {
  const parts: string[] = []
  for (const section of sections) {
    if (section.items.length === 0) continue
    parts.push(`${sectionDisplayTitle(section)} ${section.items.length}`)
  }
  return parts.join(' · ')
}

function ProtocolPreText({ text }: { text: string }): ReactNode {
  return (
    <Typography
      variant="caption"
      component="pre"
      sx={{
        m: 0,
        fontFamily: 'var(--font-mono)',
        fontSize: '0.78rem',
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        color: 'text.secondary'
      }}
    >
      {text}
    </Typography>
  )
}

export type PhiProtocolBlockProps = {
  tag: string
  body: string
  attributes?: Record<string, string>
  onContentResize?: ChatContentResizeHandler
  depth?: number
}

function PhiProtocolBlockImpl({
  tag,
  body,
  attributes,
  onContentResize,
  depth = 0
}: PhiProtocolBlockProps): ReactNode {
  useUiLanguage()
  const [expanded, setExpanded] = useState(false)
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const title = phiProtocolBlockTitle(tag)

  const capabilitiesSections = useMemo(() => {
    if (tag !== 'phi_capabilities') return null
    const parsed = parseCapabilitiesBlock(body)
    return parsed.length > 0 ? parsed : null
  }, [body, tag])
  const jsonPayload = useMemo(
    () => (capabilitiesSections ? null : parseStructuredJson(body)),
    [body, capabilitiesSections]
  )
  const nestedSegments = useMemo(() => {
    if (capabilitiesSections || jsonPayload || depth >= MAX_NESTED_PROTOCOL_DEPTH) return null
    if (!/<phi_/i.test(body)) return null
    const parsed = splitPhiProtocolSegments(body, { settled: true })
    return parsed.some((seg) => seg.kind === 'protocol') ? parsed : null
  }, [body, capabilitiesSections, depth, jsonPayload])

  const summary = useMemo(() => {
    if (capabilitiesSections) return capabilitiesSummary(capabilitiesSections)
    if (jsonPayload) {
      const count = Array.isArray(jsonPayload)
        ? jsonPayload.length
        : Object.keys(jsonPayload).length
      return phiProtocolCopy.itemCount(count)
    }
    const lineCount = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length
    return lineCount > 0 ? phiProtocolCopy.lineCount(lineCount) : ''
  }, [body, capabilitiesSections, jsonPayload])

  const hasBody = body.trim().length > 0
  const toggle = (): void => {
    if (!hasBody) return
    setExpanded((value) => !value)
    notifyContentResize()
  }

  return (
    <Box
      data-phi-protocol-block={tag}
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: 1.5,
        bgcolor: 'background.paper',
        overflow: 'hidden',
        minWidth: 0
      }}
    >
      <Box
        component={hasBody ? 'button' : 'div'}
        {...(hasBody
          ? {
              type: 'button' as const,
              'aria-expanded': expanded,
              'aria-label': expanded
                ? phiProtocolCopy.collapseBlock(title)
                : phiProtocolCopy.expandBlock(title),
              onClick: toggle
            }
          : null)}
        sx={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1.25,
          py: 0.625,
          border: 0,
          bgcolor: 'action.hover',
          color: 'text.secondary',
          fontFamily: 'inherit',
          textAlign: 'left',
          cursor: hasBody ? 'pointer' : 'default',
          transition: 'background-color 120ms ease, color 120ms ease',
          ...(hasBody
            ? {
                '&:hover': { color: 'text.primary' },
                '&:focus-visible': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: -2
                }
              }
            : null)
        }}
      >
        <Box sx={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
          {protocolIconForTag(tag)}
        </Box>
        <Typography
          component="span"
          variant="caption"
          sx={{ fontWeight: 600, color: 'text.primary', flexShrink: 0 }}
        >
          {title}
        </Typography>
        {summary ? (
          <Typography
            component="span"
            variant="caption"
            color="text.secondary"
            noWrap
            sx={{ flex: 1, minWidth: 0 }}
          >
            {summary}
          </Typography>
        ) : (
          <Box sx={{ flex: 1 }} />
        )}
        {attributes?.generation ? (
          <Typography
            component="span"
            variant="caption"
            color="text.disabled"
            sx={{ fontFamily: 'var(--font-mono)', fontSize: '0.68rem', flexShrink: 0 }}
          >
            {attributes.generation}
          </Typography>
        ) : null}
        {hasBody ? (
          <ChevronRightIcon
            size={14}
            aria-hidden
            sx={{
              flexShrink: 0,
              transform: expanded ? 'rotate(90deg)' : 'none',
              transition: 'transform 120ms ease'
            }}
          />
        ) : null}
      </Box>
      {hasBody ? (
        <Collapse
          in={expanded}
          unmountOnExit
          onEnter={notifyContentResize}
          onEntering={notifyContentResize}
          onEntered={notifyContentResize}
          onExit={notifyContentResize}
          onExiting={notifyContentResize}
          onExited={notifyContentResize}
        >
          <Box
            sx={{
              p: 1.25,
              borderTop: 1,
              borderColor: 'divider',
              minWidth: 0,
              maxHeight: 320,
              overflowY: 'auto'
            }}
          >
            {capabilitiesSections ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
                {capabilitiesSections.map((section, idx) => (
                  <CapabilitySectionView key={`${section.kind}-${idx}`} section={section} />
                ))}
              </Box>
            ) : jsonPayload ? (
              <StructuredJsonView value={jsonPayload} label={title} />
            ) : nestedSegments ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {nestedSegments.map((segment, index) =>
                  segment.kind === 'protocol' ? (
                    <PhiProtocolBlockImpl
                      key={`nested-${segment.tag}-${index}`}
                      tag={segment.tag}
                      body={segment.body}
                      attributes={segment.attributes}
                      onContentResize={onContentResize}
                      depth={depth + 1}
                    />
                  ) : (
                    <ProtocolPreText key={`nested-text-${index}`} text={segment.text} />
                  )
                )}
              </Box>
            ) : (
              <ProtocolPreText text={body} />
            )}
          </Box>
        </Collapse>
      ) : null}
    </Box>
  )
}

export const PhiProtocolBlock = memo(PhiProtocolBlockImpl)
