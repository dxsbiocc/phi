import { Box } from '@mui/material'
import { Fragment, memo } from 'react'
import type { HighlightRange } from '../../../../../shared/searchTypes'

interface HighlightTextProps {
  text: string
  highlights?: readonly HighlightRange[]
}

export const HighlightText = memo(function HighlightText({
  text,
  highlights
}: HighlightTextProps): React.JSX.Element {
  if (!text || !highlights || highlights.length === 0) {
    return <>{text}</>
  }

  const segments: Array<{ value: string; matched: boolean }> = []
  let cursor = 0

  for (const range of highlights) {
    const start = Math.max(cursor, Math.min(range.start, text.length))
    const end = Math.max(start, Math.min(range.end, text.length))
    if (start > cursor) {
      segments.push({ value: text.slice(cursor, start), matched: false })
    }
    if (end > start) {
      segments.push({ value: text.slice(start, end), matched: true })
    }
    cursor = end
  }

  if (cursor < text.length) {
    segments.push({ value: text.slice(cursor), matched: false })
  }

  return (
    <>
      {segments.map((segment, index) =>
        segment.matched ? (
          <Box
            key={index}
            component="mark"
            sx={{
              bgcolor: 'rgba(250, 204, 21, 0.32)',
              color: 'inherit',
              fontWeight: 600,
              borderRadius: '3px',
              px: '1px'
            }}
          >
            {segment.value}
          </Box>
        ) : (
          <Fragment key={index}>{segment.value}</Fragment>
        )
      )}
    </>
  )
})
