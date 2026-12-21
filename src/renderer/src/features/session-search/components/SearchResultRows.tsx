import { Box, ListItemButton, Typography } from '@mui/material'
import { GoCommandPalette, GoFile } from 'react-icons/go'
import type {
  SearchMessageRole,
  SessionSearchHit,
  WorkspaceFileSearchHit
} from '../../../../../shared/searchTypes'
import { navigationCopy } from '../../../lib/navigationCopy'
import type { MatchedPaletteCommand } from '../lib/commandRegistry'
import { HighlightText } from './HighlightText'

export type SearchDomainMode = 'unified' | 'commands' | 'files' | 'sessions'

export type UnifiedSearchRow =
  | { kind: 'session'; id: string; hit: SessionSearchHit }
  | { kind: 'file'; id: string; hit: WorkspaceFileSearchHit }
  | { kind: 'command'; id: string; hit: MatchedPaletteCommand }

function roleLabel(role: SearchMessageRole): string {
  if (role === 'user') return navigationCopy.roleYou
  if (role === 'assistant') return navigationCopy.roleAi
  return navigationCopy.roleTool
}

interface SectionCommonProps {
  selectedIndex: number
  openingItem: boolean
  onSelectIndex: (index: number) => void
  onActivateRow: (row: UnifiedSearchRow) => void
}

function SessionResultSection({
  innerQuery,
  hits,
  offset,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  innerQuery: string
  hits: readonly SessionSearchHit[]
  offset: number
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', px: 1.5, pt: 0.25, pb: 0.5, fontWeight: 700 }}
      >
        {innerQuery.trim() ? navigationCopy.conversation : navigationCopy.recentConversations}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        const isSelected = rowIndex === selectedIndex
        return (
          <ListItemButton
            key={hit.sessionPath}
            selected={isSelected}
            data-phi-search-selected={isSelected ? 'true' : undefined}
            disabled={openingItem}
            onMouseEnter={() => onSelectIndex(rowIndex)}
            onClick={() =>
              onActivateRow({ kind: 'session', id: `session:${hit.sessionPath}`, hit })
            }
            sx={{
              borderRadius: 1.5,
              mx: 0.5,
              py: 0.85,
              flexDirection: 'column',
              alignItems: 'stretch',
              gap: 0.35
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%' }}>
              <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.9rem' }}>
                <HighlightText text={hit.title} highlights={hit.titleHighlights} />
              </Typography>
              <Typography
                noWrap
                variant="caption"
                color="text.secondary"
                sx={{ maxWidth: 140, flexShrink: 0 }}
              >
                <HighlightText
                  text={hit.projectName ?? navigationCopy.ordinaryConversation}
                  highlights={hit.projectNameHighlights}
                />
              </Typography>
            </Box>
            {hit.snippet && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                <Typography
                  noWrap
                  variant="caption"
                  color="text.secondary"
                  sx={{ flex: 1, minWidth: 0, fontSize: '0.78rem' }}
                >
                  <Box component="span" sx={{ fontWeight: 600, mr: 0.5, color: 'text.primary' }}>
                    {roleLabel(hit.snippet.role)}:
                  </Box>
                  <HighlightText text={hit.snippet.text} highlights={hit.snippet.highlights} />
                </Typography>
                {hit.snippet.extraMatchCount > 0 && (
                  <Typography
                    variant="caption"
                    color="primary.main"
                    sx={{ flexShrink: 0, fontSize: '0.72rem', fontWeight: 600 }}
                  >
                    {navigationCopy.extraMatches(hit.snippet.extraMatchCount)}
                  </Typography>
                )}
              </Box>
            )}
          </ListItemButton>
        )
      })}
    </>
  )
}

function FileResultSection({
  hits,
  offset,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  hits: readonly WorkspaceFileSearchHit[]
  offset: number
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', px: 1.5, pt: 1, pb: 0.5, fontWeight: 700 }}
      >
        {navigationCopy.workspaceFiles}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        const isSelected = rowIndex === selectedIndex
        return (
          <ListItemButton
            key={hit.path}
            selected={isSelected}
            data-phi-search-selected={isSelected ? 'true' : undefined}
            disabled={openingItem}
            onMouseEnter={() => onSelectIndex(rowIndex)}
            onClick={() => onActivateRow({ kind: 'file', id: `file:${hit.path}`, hit })}
            sx={{ borderRadius: 1.5, mx: 0.5, minHeight: 40, gap: 1.25 }}
          >
            <GoFile size={15} style={{ flexShrink: 0, opacity: 0.7 }} />
            <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.88rem' }}>
              <HighlightText text={hit.name} highlights={hit.nameHighlights} />
            </Typography>
            <Typography noWrap variant="caption" color="text.secondary" sx={{ maxWidth: 200 }}>
              <HighlightText text={hit.relativePath} highlights={hit.relativePathHighlights} />
            </Typography>
          </ListItemButton>
        )
      })}
    </>
  )
}

function CommandResultSection({
  hits,
  offset,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  hits: readonly MatchedPaletteCommand[]
  offset: number
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', px: 1.5, pt: 1, pb: 0.5, fontWeight: 700 }}
      >
        {navigationCopy.commands}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        const isSelected = rowIndex === selectedIndex
        return (
          <ListItemButton
            key={hit.command.id}
            selected={isSelected}
            data-phi-search-selected={isSelected ? 'true' : undefined}
            disabled={openingItem}
            onMouseEnter={() => onSelectIndex(rowIndex)}
            onClick={() => onActivateRow({ kind: 'command', id: `cmd:${hit.command.id}`, hit })}
            sx={{ borderRadius: 1.5, mx: 0.5, minHeight: 40, gap: 1.25 }}
          >
            <GoCommandPalette size={15} style={{ flexShrink: 0, opacity: 0.7 }} />
            <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.88rem' }}>
              <HighlightText text={hit.command.label} highlights={hit.labelHighlights} />
            </Typography>
            {hit.command.shortcut && (
              <Typography variant="caption" color="text.secondary">
                {hit.command.shortcut}
              </Typography>
            )}
          </ListItemButton>
        )
      })}
    </>
  )
}

interface SearchResultRowsProps extends SectionCommonProps {
  mode: SearchDomainMode
  innerQuery: string
  sessionHits: readonly SessionSearchHit[]
  fileHits: readonly WorkspaceFileSearchHit[]
  commandHits: readonly MatchedPaletteCommand[]
}

export function SearchResultRows({
  mode,
  innerQuery,
  sessionHits,
  fileHits,
  commandHits,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SearchResultRowsProps): React.JSX.Element {
  const showSessions = mode !== 'commands' && mode !== 'files'
  const showFiles = mode === 'files' || mode === 'unified'
  const showCommands = mode === 'commands' || mode === 'unified'
  const fileOffset = mode === 'files' ? 0 : sessionHits.length
  const commandOffset = mode === 'commands' ? 0 : sessionHits.length + fileHits.length
  const common = { selectedIndex, openingItem, onSelectIndex, onActivateRow }

  return (
    <>
      {showSessions && (
        <SessionResultSection {...common} innerQuery={innerQuery} hits={sessionHits} offset={0} />
      )}
      {showFiles && <FileResultSection {...common} hits={fileHits} offset={fileOffset} />}
      {showCommands && (
        <CommandResultSection {...common} hits={commandHits} offset={commandOffset} />
      )}
    </>
  )
}
