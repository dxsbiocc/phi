import { memo } from 'react'
import { Box, ListItemButton, Typography } from '@mui/material'
import { GoCommandPalette, GoFile } from 'react-icons/go'
import type {
  SearchMessageRole,
  SessionSearchHit,
  WorkspaceFileSearchHit
} from '../../../../../shared/searchTypes'
import { projectRowMetaLabel } from '../../../components/session-sidebar/projectHoverDetails'
import { PhiIcons } from '../../../icons'
import { navigationCopy } from '../../../lib/navigationCopy'
import type { MatchedPaletteCommand } from '../lib/commandRegistry'
import type { MatchedProject } from '../lib/projectSearch'
import { HighlightText } from './HighlightText'

const FolderIcon = PhiIcons.entity.folder
const ServerIcon = PhiIcons.settings.remoteExecution

export type SearchDomainMode = 'unified' | 'commands' | 'files' | 'sessions'

export type UnifiedSearchRow =
  | { kind: 'project'; id: string; hit: MatchedProject }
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

const ProjectResultRow = memo(function ProjectResultRow({
  hit,
  rowIndex,
  isSelected,
  openingItem,
  onSelectIndex,
  onActivateRow
}: {
  hit: MatchedProject
  rowIndex: number
  isSelected: boolean
  openingItem: boolean
  onSelectIndex: (index: number) => void
  onActivateRow: (row: UnifiedSearchRow) => void
}): React.JSX.Element {
  const isRemote = hit.project.location?.kind === 'ssh'
  const metaLabel =
    projectRowMetaLabel(hit.project) ??
    (isRemote ? navigationCopy.remoteProject : navigationCopy.localProject)
  return (
    <ListItemButton
      selected={isSelected}
      data-phi-search-selected={isSelected ? 'true' : undefined}
      data-phi-search-project-id={hit.project.id}
      disabled={openingItem}
      onMouseEnter={() => onSelectIndex(rowIndex)}
      onClick={() => onActivateRow({ kind: 'project', id: `project:${hit.project.id}`, hit })}
      sx={{ borderRadius: 1.5, mx: 0.5, minHeight: 40, gap: 1.25 }}
    >
      {isRemote ? (
        <ServerIcon fontSize="small" sx={{ flexShrink: 0, color: 'text.secondary' }} />
      ) : (
        <FolderIcon fontSize="small" sx={{ flexShrink: 0, color: 'text.secondary' }} />
      )}
      <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.9rem' }}>
        <HighlightText text={hit.project.name} highlights={hit.nameHighlights} />
      </Typography>
      <Typography
        noWrap
        variant="caption"
        color="text.secondary"
        sx={{ maxWidth: 160, flexShrink: 0 }}
      >
        {metaLabel}
      </Typography>
    </ListItemButton>
  )
})

function ProjectResultSection({
  hits,
  offset,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  hits: readonly MatchedProject[]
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
        {navigationCopy.projects}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        return (
          <ProjectResultRow
            key={hit.project.id}
            hit={hit}
            rowIndex={rowIndex}
            isSelected={rowIndex === selectedIndex}
            openingItem={openingItem}
            onSelectIndex={onSelectIndex}
            onActivateRow={onActivateRow}
          />
        )
      })}
    </>
  )
}

const SessionResultRow = memo(function SessionResultRow({
  hit,
  rowIndex,
  isSelected,
  openingItem,
  onSelectIndex,
  onActivateRow
}: {
  hit: SessionSearchHit
  rowIndex: number
  isSelected: boolean
  openingItem: boolean
  onSelectIndex: (index: number) => void
  onActivateRow: (row: UnifiedSearchRow) => void
}): React.JSX.Element {
  return (
    <ListItemButton
      selected={isSelected}
      data-phi-search-selected={isSelected ? 'true' : undefined}
      disabled={openingItem}
      onMouseEnter={() => onSelectIndex(rowIndex)}
      onClick={() => onActivateRow({ kind: 'session', id: `session:${hit.sessionPath}`, hit })}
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
})

function SessionResultSection({
  innerQuery,
  hits,
  offset,
  hasPrecedingSection,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  innerQuery: string
  hits: readonly SessionSearchHit[]
  offset: number
  hasPrecedingSection?: boolean
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{
          display: 'block',
          px: 1.5,
          pt: hasPrecedingSection ? 1 : 0.25,
          pb: 0.5,
          fontWeight: 700
        }}
      >
        {innerQuery.trim() ? navigationCopy.conversation : navigationCopy.recentConversations}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        return (
          <SessionResultRow
            key={hit.sessionPath}
            hit={hit}
            rowIndex={rowIndex}
            isSelected={rowIndex === selectedIndex}
            openingItem={openingItem}
            onSelectIndex={onSelectIndex}
            onActivateRow={onActivateRow}
          />
        )
      })}
    </>
  )
}

const FileResultRow = memo(function FileResultRow({
  hit,
  rowIndex,
  isSelected,
  openingItem,
  onSelectIndex,
  onActivateRow
}: {
  hit: WorkspaceFileSearchHit
  rowIndex: number
  isSelected: boolean
  openingItem: boolean
  onSelectIndex: (index: number) => void
  onActivateRow: (row: UnifiedSearchRow) => void
}): React.JSX.Element {
  return (
    <ListItemButton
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
})

function FileResultSection({
  hits,
  offset,
  hasPrecedingSection,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  hits: readonly WorkspaceFileSearchHit[]
  offset: number
  hasPrecedingSection?: boolean
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{
          display: 'block',
          px: 1.5,
          pt: hasPrecedingSection ? 1 : 0.25,
          pb: 0.5,
          fontWeight: 700
        }}
      >
        {navigationCopy.workspaceFiles}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        return (
          <FileResultRow
            key={hit.path}
            hit={hit}
            rowIndex={rowIndex}
            isSelected={rowIndex === selectedIndex}
            openingItem={openingItem}
            onSelectIndex={onSelectIndex}
            onActivateRow={onActivateRow}
          />
        )
      })}
    </>
  )
}

const CommandResultRow = memo(function CommandResultRow({
  hit,
  rowIndex,
  isSelected,
  openingItem,
  onSelectIndex,
  onActivateRow
}: {
  hit: MatchedPaletteCommand
  rowIndex: number
  isSelected: boolean
  openingItem: boolean
  onSelectIndex: (index: number) => void
  onActivateRow: (row: UnifiedSearchRow) => void
}): React.JSX.Element {
  return (
    <ListItemButton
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
})

function CommandResultSection({
  hits,
  offset,
  hasPrecedingSection,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SectionCommonProps & {
  hits: readonly MatchedPaletteCommand[]
  offset: number
  hasPrecedingSection?: boolean
}): React.JSX.Element | null {
  if (hits.length === 0) return null
  return (
    <>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{
          display: 'block',
          px: 1.5,
          pt: hasPrecedingSection ? 1 : 0.25,
          pb: 0.5,
          fontWeight: 700
        }}
      >
        {navigationCopy.commands}
      </Typography>
      {hits.map((hit, idx) => {
        const rowIndex = offset + idx
        return (
          <CommandResultRow
            key={hit.command.id}
            hit={hit}
            rowIndex={rowIndex}
            isSelected={rowIndex === selectedIndex}
            openingItem={openingItem}
            onSelectIndex={onSelectIndex}
            onActivateRow={onActivateRow}
          />
        )
      })}
    </>
  )
}

interface SearchResultRowsProps extends SectionCommonProps {
  mode: SearchDomainMode
  innerQuery: string
  projectHits: readonly MatchedProject[]
  sessionHits: readonly SessionSearchHit[]
  fileHits: readonly WorkspaceFileSearchHit[]
  commandHits: readonly MatchedPaletteCommand[]
}

export const SearchResultRows = memo(function SearchResultRows({
  mode,
  innerQuery,
  projectHits,
  sessionHits,
  fileHits,
  commandHits,
  selectedIndex,
  openingItem,
  onSelectIndex,
  onActivateRow
}: SearchResultRowsProps): React.JSX.Element {
  const showProjects = mode === 'unified' && projectHits.length > 0
  const showSessions = mode !== 'commands' && mode !== 'files' && sessionHits.length > 0
  const showFiles = (mode === 'files' || mode === 'unified') && fileHits.length > 0
  const showCommands = (mode === 'commands' || mode === 'unified') && commandHits.length > 0
  const projectCount = showProjects ? projectHits.length : 0
  const sessionOffset = projectCount
  const fileOffset = mode === 'files' ? 0 : sessionOffset + (showSessions ? sessionHits.length : 0)
  const commandOffset = mode === 'commands' ? 0 : fileOffset + (showFiles ? fileHits.length : 0)
  const common = { selectedIndex, openingItem, onSelectIndex, onActivateRow }

  return (
    <>
      {showProjects && <ProjectResultSection {...common} hits={projectHits} offset={0} />}
      {showSessions && (
        <SessionResultSection
          {...common}
          innerQuery={innerQuery}
          hits={sessionHits}
          offset={sessionOffset}
          hasPrecedingSection={showProjects}
        />
      )}
      {showFiles && (
        <FileResultSection
          {...common}
          hits={fileHits}
          offset={fileOffset}
          hasPrecedingSection={showProjects || showSessions}
        />
      )}
      {showCommands && (
        <CommandResultSection
          {...common}
          hits={commandHits}
          offset={commandOffset}
          hasPrecedingSection={showProjects || showSessions || showFiles}
        />
      )}
    </>
  )
})
