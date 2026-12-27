import { memo, useCallback, useMemo, useState } from 'react'
import { Button, Chip, List, ListItem, ListItemText, Stack, Typography } from '@mui/material'

import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import { teamCopy } from '../lib/teamCopy'
import type { TeamSourceView } from '../lib/teamTypes'

const DATE_TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()

function getMediumDateTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = DATE_TIME_FORMATTER_CACHE.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    })
    DATE_TIME_FORMATTER_CACHE.set(locale, formatter)
  }
  return formatter
}

function sourceLocation(source: TeamSourceView): string {
  return source.location.kind === 'directory' ? source.location.path : source.location.url
}

const LIST_ITEM_SX = { pr: 24 } as const
const TITLE_ROW_SX = { alignItems: 'center' } as const
const BOLD_SPAN_SX = { fontWeight: 700 } as const
const SECONDARY_STACK_SX = { mt: 0.5 } as const
const BLOCK_SECTION_SX = { display: 'block', pt: 0.75 } as const
const BLOCK_DISPLAY_SX = { display: 'block' } as const
const PRE_WRAP_BLOCK_SX = { display: 'block', whiteSpace: 'pre-wrap' } as const
const EXPAND_BUTTON_SX = { alignSelf: 'flex-start' } as const

// eslint-disable-next-line max-lines-per-function -- row renders one cohesive source summary
const TeamSourceRow = memo(function TeamSourceRow({
  source,
  divider,
  isBusy,
  announcementsExpanded,
  onToggleAnnouncements,
  onCheck,
  onRemove,
  onSubmit
}: {
  source: TeamSourceView
  divider: boolean
  isBusy: boolean
  announcementsExpanded: boolean
  onToggleAnnouncements: (sourceId: string) => void
  onCheck: (source: TeamSourceView) => void
  onRemove: (source: TeamSourceView) => void
  onSubmit: (source: TeamSourceView) => void
}): React.JSX.Element {
  useUiLanguage()
  const locale = getUiLocale()
  const formatter = getMediumDateTimeFormatter(locale)

  const announcements = useMemo(() => {
    const raw = source.status.announcements
    if (raw.length <= 1) return raw
    return raw
      .map((item) => ({ item, ts: Date.parse(item.publishedAt) }))
      .sort((left, right) => right.ts - left.ts || right.item.release - left.item.release)
      .map((entry) => entry.item)
  }, [source.status.announcements])

  const forwardedResourceKeys = useMemo(
    () =>
      Object.keys(source.status.resources)
        .filter((key) => source.status.resources[key]?.originalSource !== undefined)
        .sort((left, right) => left.localeCompare(right)),
    [source.status.resources]
  )

  const visibleAnnouncements = announcementsExpanded ? announcements : announcements.slice(0, 1)
  const checkedAt = source.status.lastCheckedAt
    ? formatter.format(new Date(source.status.lastCheckedAt))
    : teamCopy.neverChecked

  return (
    <ListItem
      divider={divider}
      disableGutters
      alignItems="flex-start"
      secondaryAction={
        <Stack direction="row" spacing={1}>
          <Button
            disabled={
              isBusy || !source.status.submissionsAvailable || source.status.state === 'not-member'
            }
            onClick={() => onSubmit(source)}
          >
            {teamCopy.submitResources}
          </Button>
          <Button disabled={isBusy} onClick={() => onCheck(source)}>
            {teamCopy.checkNow}
          </Button>
          <Button color="error" disabled={isBusy} onClick={() => onRemove(source)}>
            {teamCopy.remove}
          </Button>
        </Stack>
      }
      sx={LIST_ITEM_SX}
    >
      <ListItemText
        primary={
          <Stack direction="row" spacing={1} sx={TITLE_ROW_SX}>
            <Typography component="span" sx={BOLD_SPAN_SX}>
              {source.teamName}
            </Typography>
            <Chip
              size="small"
              label={teamCopy.sourceStatus[source.status.state]}
              color={source.status.state === 'healthy' ? 'success' : 'default'}
            />
          </Stack>
        }
        secondary={
          <Stack component="span" spacing={0.25} sx={SECONDARY_STACK_SX}>
            <Typography component="span" variant="body2" color="text.secondary">
              {sourceLocation(source)}
            </Typography>
            <Typography component="span" variant="caption" color="text.secondary">
              {source.status.lastSuccessfulRelease === null
                ? teamCopy.neverUpdated
                : teamCopy.versionValue(source.status.lastSuccessfulRelease)}
              {' · '}
              {teamCopy.lastCheckedValue(checkedAt)}
            </Typography>
            {source.status.state === 'not-member' ? (
              <Typography component="span" variant="caption" color="warning.dark">
                {teamCopy.formerMemberHint}
              </Typography>
            ) : null}
            {!source.status.submissionsAvailable ? (
              <Typography component="span" variant="caption" color="text.secondary">
                {teamCopy.submissionUnavailable}
              </Typography>
            ) : null}
            {source.status.credentialProviders.length > 0 ? (
              <Typography component="span" variant="caption" color="text.secondary">
                {teamCopy.configuredProvidersValue(source.status.credentialProviders.join(', '))}
              </Typography>
            ) : null}
            {source.status.credentialConflicts.map((provider) => (
              <Typography
                key={`conflict:${provider}`}
                component="span"
                variant="caption"
                color="warning.dark"
              >
                {teamCopy.credentialConflictValue(provider)}
              </Typography>
            ))}
            {source.status.skippedProviders.map((provider) => (
              <Typography
                key={`skipped:${provider}`}
                component="span"
                variant="caption"
                color="text.secondary"
              >
                {teamCopy.skippedProviderValue(provider)}
              </Typography>
            ))}
            {announcements.length > 0 ? (
              <Stack component="span" spacing={0.5} sx={BLOCK_SECTION_SX}>
                <Typography component="span" variant="subtitle2" sx={BLOCK_DISPLAY_SX}>
                  {announcementsExpanded ? teamCopy.announcements : teamCopy.latestAnnouncement}
                </Typography>
                {visibleAnnouncements.map((announcement) => (
                  <Stack
                    key={`${announcement.release}:${announcement.publishedAt}`}
                    component="span"
                    spacing={0.25}
                    sx={BLOCK_DISPLAY_SX}
                  >
                    <Typography
                      component="span"
                      variant="caption"
                      color="text.secondary"
                      sx={BLOCK_DISPLAY_SX}
                    >
                      {teamCopy.announcementVersionValue(
                        announcement.release,
                        formatter.format(new Date(announcement.publishedAt))
                      )}
                    </Typography>
                    <Typography component="span" variant="body2" sx={PRE_WRAP_BLOCK_SX}>
                      {announcement.text}
                    </Typography>
                  </Stack>
                ))}
                {announcements.length > 1 ? (
                  <Button
                    size="small"
                    sx={EXPAND_BUTTON_SX}
                    onClick={() => onToggleAnnouncements(source.id)}
                  >
                    {announcementsExpanded
                      ? teamCopy.showLatestAnnouncement
                      : teamCopy.showAllAnnouncements(announcements.length)}
                  </Button>
                ) : null}
              </Stack>
            ) : null}
            {forwardedResourceKeys.length > 0 ? (
              <Stack component="span" spacing={0.25} sx={BLOCK_SECTION_SX}>
                <Typography component="span" variant="subtitle2" sx={BLOCK_DISPLAY_SX}>
                  {teamCopy.forwardedResources}
                </Typography>
                {forwardedResourceKeys.map((resource) => {
                  const origin = source.status.resources[resource]?.originalSource
                  if (!origin) return null
                  return (
                    <Typography
                      key={resource}
                      component="span"
                      variant="caption"
                      color="text.secondary"
                      sx={BLOCK_DISPLAY_SX}
                    >
                      {teamCopy.originalSourceValue(
                        resource,
                        origin.teamName,
                        origin.publicKeyFingerprint
                      )}
                    </Typography>
                  )
                })}
              </Stack>
            ) : null}
          </Stack>
        }
      />
    </ListItem>
  )
})

export const TeamSourceList = memo(function TeamSourceList({
  sources,
  busySourceId,
  onCheck,
  onRemove,
  onSubmit
}: {
  sources: TeamSourceView[]
  busySourceId: string | null
  onCheck: (source: TeamSourceView) => void
  onRemove: (source: TeamSourceView) => void
  onSubmit: (source: TeamSourceView) => void
}): React.JSX.Element {
  useUiLanguage()
  const [expandedAnnouncements, setExpandedAnnouncements] = useState<Set<string>>(() => new Set())
  const isBusy = busySourceId !== null

  const handleToggleAnnouncements = useCallback((sourceId: string): void => {
    setExpandedAnnouncements((current) => {
      const next = new Set(current)
      if (next.has(sourceId)) next.delete(sourceId)
      else next.add(sourceId)
      return next
    })
  }, [])

  return (
    <List disablePadding>
      {sources.map((source, index) => (
        <TeamSourceRow
          key={source.id}
          source={source}
          divider={index < sources.length - 1}
          isBusy={isBusy}
          announcementsExpanded={expandedAnnouncements.has(source.id)}
          onToggleAnnouncements={handleToggleAnnouncements}
          onCheck={onCheck}
          onRemove={onRemove}
          onSubmit={onSubmit}
        />
      ))}
    </List>
  )
})
