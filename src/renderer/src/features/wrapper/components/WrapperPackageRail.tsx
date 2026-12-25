import { useUiLanguage } from '../../../lib/i18n'
import { wrapperCopy } from '../lib/wrapperCopy'
import { useMemo, useState } from 'react'
import { Box, InputAdornment, List, ListItemButton, TextField, Typography } from '@mui/material'

import type { WrapperCompositionManifest } from '../../../../../shared/wrapperCompositionManifestTypes'
import { PhiIcons } from '../../../icons'
import { wrapperToolLabel } from '../lib/wrapperFamily'
import { filterWrapperMembers } from '../lib/wrapperPackageDetail'

import { workspaceChromeDividerColor } from '../../../lib/workspaceAtmosphere'

/** The tools of the open wrapper's package; choosing one opens that tool's page. */
export function WrapperPackageRail<T extends WrapperCompositionManifest>({
  familyName,
  members,
  selectedId,
  onSelect
}: {
  familyName: string
  members: readonly T[]
  selectedId: string | null
  onSelect: (entry: T) => void
}): React.JSX.Element {
  useUiLanguage()
  const [query, setQuery] = useState('')
  const visible = useMemo(() => filterWrapperMembers(members, query), [members, query])
  return (
    <Box
      component="nav"
      aria-label={wrapperCopy.packageTools(familyName)}
      data-phi-wrapper-package-rail={familyName}
      sx={(theme) => ({
        width: 240,
        flexShrink: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        borderRight: 1,
        borderColor: workspaceChromeDividerColor(theme),
        bgcolor: 'transparent'
      })}
    >
      <Box sx={{ px: 2, pt: 2, pb: 1 }}>
        <Typography variant="subtitle1" sx={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
          {familyName}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {wrapperCopy.toolCount(members.length)}
        </Typography>
      </Box>
      {members.length > 6 ? (
        <Box sx={{ px: 1.5, pb: 1 }}>
          <TextField
            fullWidth
            size="small"
            value={query}
            placeholder={wrapperCopy.searchTools}
            onChange={(event) => setQuery(event.target.value)}
            slotProps={{
              htmlInput: { 'aria-label': wrapperCopy.searchPackageTools },
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <PhiIcons.action.search size={16} />
                  </InputAdornment>
                )
              }
            }}
          />
        </Box>
      ) : null}
      <List disablePadding sx={{ flex: 1, minHeight: 0, overflow: 'auto', px: 1.5, pb: 1.5 }}>
        {visible.map((entry) => (
          <ListItemButton
            key={entry.id}
            selected={entry.id === selectedId}
            aria-pressed={entry.id === selectedId}
            data-phi-wrapper-member={entry.id}
            onClick={() => onSelect(entry)}
            sx={{ borderRadius: 1.5, mb: 0.5 }}
          >
            <Typography
              variant="body2"
              noWrap
              title={entry.name}
              sx={{ flex: 1, fontFamily: 'var(--font-mono)' }}
            >
              {wrapperToolLabel(familyName, entry.id, entry.name)}
            </Typography>
          </ListItemButton>
        ))}
        {visible.length === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ p: 1.5 }}>
            {wrapperCopy.noMatchingTools}
          </Typography>
        ) : null}
      </List>
    </Box>
  )
}
