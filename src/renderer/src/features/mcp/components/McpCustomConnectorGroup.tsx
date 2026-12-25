import { useUiLanguage } from '../../../lib/i18n'
import { connectorCopy } from '../lib/connectorCopy'
import { Typography } from '@mui/material'
import { CatalogCardGrid, CatalogRevealCardSlot } from '../../../components/catalog/CatalogCardGrid'
import {
  filterCustomConnectorEntries,
  type CustomConnectorEntry,
  type CustomConnectorServerEntry
} from '../lib/customConnectorGroup'
import type {
  ConnectorInstallFilter,
  ConnectorSignInFilter,
  ConnectorSort
} from '../lib/featuredConnectorFilters'
import { McpCustomConnectorCard, McpCustomConnectorEmptyState } from './McpCustomConnectorCard'

export function McpCustomConnectorGroup({
  active = true,
  entries,
  query,
  signIn = 'all',
  install = 'all',
  sort = 'default',
  busy,
  onOpen,
  onViewJob
}: {
  active?: boolean
  entries: readonly CustomConnectorEntry[]
  query: string
  signIn?: ConnectorSignInFilter
  install?: ConnectorInstallFilter
  sort?: ConnectorSort
  busy: boolean
  onOpen: (entry: CustomConnectorServerEntry) => void
  onViewJob: (jobId: string) => void
}): React.JSX.Element {
  useUiLanguage()

  const filtered = filterCustomConnectorEntries(entries, { query, signIn, install, sort })
  const filteredEmpty = query.trim().length > 0 || signIn !== 'all' || install !== 'all'

  return (
    <>
      <CatalogCardGrid active={active}>
        {filtered.map((entry) => (
          <CatalogRevealCardSlot
            key={`${entry.kind}:${entry.kind === 'server' ? entry.server.id : entry.job.id}`}
          >
            <McpCustomConnectorCard
              entry={entry}
              busy={busy}
              onOpen={() => {
                if (entry.kind === 'server') onOpen(entry)
              }}
              onViewJob={onViewJob}
            />
          </CatalogRevealCardSlot>
        ))}
      </CatalogCardGrid>
      {filtered.length === 0 ? (
        filteredEmpty ? (
          <Typography color="text.secondary" sx={{ mt: 2 }}>
            {connectorCopy.noMatches}
          </Typography>
        ) : (
          <McpCustomConnectorEmptyState />
        )
      ) : null}
    </>
  )
}
