import { lazy, Suspense, useState } from 'react'
import { Box } from '@mui/material'

import { useUiLanguage } from '../../../lib/i18n'
import { useBackgroundJobArrivals } from '../hooks/useBackgroundJobArrivals'
import type { BackgroundJobDisplayItem } from '../lib/backgroundJobGroups'

const BackgroundJobArrivalList = lazy(() =>
  import('./BackgroundJobArrivalList').then((module) => ({
    default: module.BackgroundJobArrivalList
  }))
)

/** Short-lived arrival cards; task status and history continue to live in the jobs panel. */
export function BackgroundJobArrivalNotice({
  onOpen
}: {
  onOpen: (item: BackgroundJobDisplayItem) => void
}): React.JSX.Element | null {
  useUiLanguage()
  const { arrivals, dismiss } = useBackgroundJobArrivals()
  const [hasHadArrivals, setHasHadArrivals] = useState(arrivals.length > 0)
  if (arrivals.length > 0 && !hasHadArrivals) setHasHadArrivals(true)

  return (
    <Box
      data-phi-background-job-arrivals="floating"
      aria-live="polite"
      sx={{
        position: 'fixed',
        top: 52,
        right: 16,
        width: 'min(360px, calc(100vw - 32px))',
        zIndex: 1200,
        pointerEvents: 'auto',
        WebkitAppRegion: 'no-drag'
      }}
    >
      {hasHadArrivals ? (
        <Suspense fallback={null}>
          <BackgroundJobArrivalList arrivals={arrivals} dismiss={dismiss} onOpen={onOpen} />
        </Suspense>
      ) : null}
    </Box>
  )
}
