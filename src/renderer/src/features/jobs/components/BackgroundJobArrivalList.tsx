import { AnimatedList, AnimatedListItem } from './AnimatedList'
import type { BackgroundJobArrival } from '../hooks/useBackgroundJobArrivals'
import type { BackgroundJobDisplayItem } from '../lib/backgroundJobGroups'
import { ArrivalCard } from './BackgroundJobArrivalNotice'

export function BackgroundJobArrivalList({
  arrivals,
  dismiss,
  onOpen
}: {
  arrivals: readonly BackgroundJobArrival[]
  dismiss: (key: string) => void
  onOpen: (item: BackgroundJobDisplayItem) => void
}): React.JSX.Element {
  return (
    <AnimatedList className="phi-background-job-arrival-list">
      {arrivals.map(({ item, phase }) => (
        <AnimatedListItem key={`${item.key}:${phase}`}>
          <ArrivalCard
            item={item}
            phase={phase}
            onOpen={() => {
              dismiss(item.key)
              onOpen(item)
            }}
            onDismiss={() => dismiss(item.key)}
          />
        </AnimatedListItem>
      ))}
    </AnimatedList>
  )
}
