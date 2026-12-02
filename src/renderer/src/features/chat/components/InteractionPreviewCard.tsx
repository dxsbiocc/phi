import { Box, Button, Chip, Skeleton, Stack, Typography } from '@mui/material'
import { lazy, Suspense, useMemo, useState } from 'react'

import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { chatCopy } from '../lib/chatCopy'
import {
  parseInteractionPreviewPages,
  type InteractionPreviewPage
} from '../lib/interactionPreviewPages'

const LazyMarkdownContent = lazy(() => import('../../../components/MarkdownContent'))
const StepArrowIcon = PhiIcons.action.back

type InteractionPreviewCardProps = {
  preview: string
  cwd?: string
}

function PreviewLoadingFallback(): React.JSX.Element {
  return (
    <Stack spacing={0.75} sx={{ py: 0.5 }}>
      <Skeleton variant="text" width="70%" height={18} />
      <Skeleton variant="text" width="92%" height={16} />
      <Skeleton variant="text" width="84%" height={16} />
    </Stack>
  )
}

function PreviewHeader({
  pages,
  activeIndex,
  onSelect
}: {
  pages: readonly InteractionPreviewPage[]
  activeIndex: number
  onSelect: (index: number) => void
}): React.JSX.Element | null {
  if (pages.length > 1) {
    return (
      <Box
        role="tablist"
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          flexWrap: 'wrap',
          px: 1,
          py: 0.75,
          borderBottom: '1px solid',
          borderColor: 'divider',
          bgcolor: 'action.hover'
        }}
      >
        {pages.map((page, index) => {
          const selected = index === activeIndex
          const label = page.title ? `${index + 1}. ${page.title}` : `${index + 1}`
          return (
            <Chip
              key={`${index}-${page.title}`}
              role="tab"
              aria-selected={selected}
              size="small"
              clickable
              label={label}
              color={selected ? 'primary' : 'default'}
              variant={selected ? 'filled' : 'outlined'}
              onClick={() => onSelect(index)}
              sx={{
                height: 24,
                fontSize: '0.75rem',
                fontWeight: selected ? 600 : 500
              }}
            />
          )
        })}
      </Box>
    )
  }

  const singleTitle = pages[0]?.title
  if (!singleTitle) return null
  return (
    <Box
      sx={{
        px: 1.25,
        py: 0.65,
        borderBottom: '1px solid',
        borderColor: 'divider',
        bgcolor: 'action.hover'
      }}
    >
      <Typography variant="caption" sx={{ fontWeight: 700, color: 'text.secondary' }}>
        {singleTitle}
      </Typography>
    </Box>
  )
}

function PreviewBody({
  page,
  cwd
}: {
  page: InteractionPreviewPage
  cwd?: string
}): React.JSX.Element {
  return (
    <Box
      sx={{
        maxHeight: 280,
        overflow: 'auto',
        px: 1.25,
        py: 1,
        minWidth: 0,
        '& > div': { fontSize: '0.84rem', lineHeight: 1.6 }
      }}
    >
      {page.kind === 'code' ? (
        <Box
          component="pre"
          sx={{
            m: 0,
            fontFamily: 'var(--font-mono)',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            fontSize: '0.78rem',
            lineHeight: 1.5
          }}
        >
          {page.body}
        </Box>
      ) : page.body ? (
        <Suspense fallback={<PreviewLoadingFallback />}>
          <LazyMarkdownContent text={page.body} cwd={cwd} />
        </Suspense>
      ) : null}
    </Box>
  )
}

function PreviewFooter({
  activeIndex,
  pageCount,
  onSelect
}: {
  activeIndex: number
  pageCount: number
  onSelect: (index: number) => void
}): React.JSX.Element {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1,
        px: 1,
        py: 0.5,
        borderTop: '1px solid',
        borderColor: 'divider',
        bgcolor: 'action.hover'
      }}
    >
      <Button
        size="small"
        disabled={activeIndex === 0}
        onClick={() => onSelect(activeIndex - 1)}
        startIcon={
          <StepArrowIcon sx={{ fontSize: 16, transform: 'rotate(180deg)', flexShrink: 0 }} />
        }
        sx={{ minWidth: 0, px: 0.75, py: 0.25, fontSize: '0.76rem' }}
      >
        {chatCopy.previous}
      </Button>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
      >
        {`${activeIndex + 1} / ${pageCount}`}
      </Typography>
      <Button
        size="small"
        disabled={activeIndex === pageCount - 1}
        onClick={() => onSelect(activeIndex + 1)}
        endIcon={<StepArrowIcon sx={{ fontSize: 16, flexShrink: 0 }} />}
        sx={{ minWidth: 0, px: 0.75, py: 0.25, fontSize: '0.76rem' }}
      >
        {chatCopy.next}
      </Button>
    </Box>
  )
}

export function InteractionPreviewCard({
  preview,
  cwd
}: InteractionPreviewCardProps): React.JSX.Element | null {
  useUiLanguage()
  const pages = useMemo(() => parseInteractionPreviewPages(preview), [preview])
  const [pageState, setPageState] = useState({ preview, index: 0 })

  if (pages.length === 0) return null

  const rawIndex = pageState.preview === preview ? pageState.index : 0
  const activeIndex = Math.max(0, Math.min(rawIndex, pages.length - 1))
  const activePage = pages[activeIndex]!

  const setActiveIndex = (next: number): void => {
    const clamped = Math.max(0, Math.min(next, pages.length - 1))
    setPageState({ preview, index: clamped })
  }

  return (
    <Box
      data-phi-interaction-preview="true"
      sx={{
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 1.5,
        bgcolor: 'background.paper',
        overflow: 'hidden',
        minWidth: 0
      }}
    >
      <PreviewHeader pages={pages} activeIndex={activeIndex} onSelect={setActiveIndex} />
      <PreviewBody page={activePage} cwd={cwd} />
      {pages.length > 1 ? (
        <PreviewFooter
          activeIndex={activeIndex}
          pageCount={pages.length}
          onSelect={setActiveIndex}
        />
      ) : null}
    </Box>
  )
}
