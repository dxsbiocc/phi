import { useUiLanguage } from '../../lib/i18n'
import { visualizationCopy } from './lib/visualizationCopy'
import { projectVisualizationCatalog } from './lib/visualizationTemplates'
import { OverlayScroll } from '../../components/OverlayScroll'
import { PhiIcons } from '../../icons'
import { workspaceChromeDividerColor } from '../../lib/workspaceAtmosphere'
import { useVisualizationTemplates } from './hooks/useVisualizationTemplates'
import { memo, useCallback, useMemo, useState } from 'react'
import { Alert, Box, CircularProgress, InputAdornment, TextField, Typography } from '@mui/material'

import type {
  VisualizationTemplate,
  VisualizationTemplateCatalog,
  VisualizationTemplateGroup
} from '../../../../shared/visualizationTemplateTypes'
import { VisualizationGroupPanel } from './components/VisualizationGroupPanel'
import {
  VisualizationTemplateDialog,
  VisualizationTemplateGrid
} from './components/VisualizationTemplateGrid'

const EMPTY_GROUPS: readonly VisualizationTemplateGroup[] = []

const GalleryResults = memo(function GalleryResults({
  error,
  loading,
  templates,
  emptyLabel,
  onOpen
}: {
  error: string | null
  loading: boolean
  templates: readonly VisualizationTemplate[]
  emptyLabel: string
  onOpen: (template: VisualizationTemplate) => void
}): React.JSX.Element {
  useUiLanguage()
  if (loading) {
    return (
      <Box
        data-phi-visualization-loading="true"
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1, py: 8 }}
      >
        <CircularProgress size={18} />
        <Typography variant="body2" color="text.secondary">
          {visualizationCopy.loadingTemplates}
        </Typography>
      </Box>
    )
  }

  return (
    <>
      {error ? (
        <Alert severity="error" variant="outlined" sx={{ m: 2 }}>
          {error}
        </Alert>
      ) : null}
      <VisualizationTemplateGrid templates={templates} emptyLabel={emptyLabel} onOpen={onOpen} />
    </>
  )
})

function useGroupScrollRequest(): {
  nonce: number
  selectedGroupId: string | null
  selectGroup: (groupId: string | null) => void
} {
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const selectGroup = useCallback((groupId: string | null): void => {
    setSelectedGroupId(groupId)
    setNonce((current) => current + 1)
  }, [])
  return { nonce, selectedGroupId, selectGroup }
}

function GalleryPreviewDialog({
  templates,
  openPath,
  onOpenPath
}: {
  templates: readonly VisualizationTemplate[]
  openPath: string | null
  onOpenPath: (path: string | null) => void
}): React.JSX.Element {
  const indexByPath = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < templates.length; i += 1) {
      map.set(templates[i]!.previewPath, i)
    }
    return map
  }, [templates])

  const openIndex = openPath !== null ? (indexByPath.get(openPath) ?? -1) : -1
  const handlePrevious = useCallback((): void => {
    if (openIndex > 0) {
      const prev = templates[openIndex - 1]
      if (prev) onOpenPath(prev.previewPath)
    }
  }, [onOpenPath, openIndex, templates])

  const handleNext = useCallback((): void => {
    if (openIndex >= 0 && openIndex < templates.length - 1) {
      const next = templates[openIndex + 1]
      if (next) onOpenPath(next.previewPath)
    }
  }, [onOpenPath, openIndex, templates])

  const handleClose = useCallback((): void => {
    onOpenPath(null)
  }, [onOpenPath])

  return (
    <VisualizationTemplateDialog
      template={openIndex >= 0 ? templates[openIndex]! : null}
      hasPrevious={openIndex > 0}
      hasNext={openIndex >= 0 && openIndex < templates.length - 1}
      previousPath={openIndex > 0 ? templates[openIndex - 1]?.previewPath : undefined}
      nextPath={
        openIndex >= 0 && openIndex < templates.length - 1
          ? templates[openIndex + 1]?.previewPath
          : undefined
      }
      onPrevious={handlePrevious}
      onNext={handleNext}
      onClose={handleClose}
    />
  )
}

export function VisualizationPanel({
  catalog: providedCatalog
}: {
  catalog?: VisualizationTemplateCatalog
}): React.JSX.Element {
  useUiLanguage()
  const loaded = useVisualizationTemplates(providedCatalog === undefined)
  const catalog = providedCatalog ?? loaded.catalog
  const loading = providedCatalog === undefined && loaded.loading
  const error = providedCatalog === undefined ? loaded.error : null
  const [query, setQuery] = useState('')
  const [openPreviewPath, setOpenPreviewPath] = useState<string | null>(null)
  const group = useGroupScrollRequest()
  const groups = catalog?.groups ?? EMPTY_GROUPS

  const { filteredGroups, activeGroupId, templates, totalCount } = useMemo(
    () => projectVisualizationCatalog(groups, query, group.selectedGroupId),
    [groups, query, group.selectedGroupId]
  )

  const handleOpenTemplate = useCallback((template: VisualizationTemplate): void => {
    setOpenPreviewPath(template.previewPath)
  }, [])

  return (
    <Box
      data-phi-visualization-gallery="true"
      sx={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        width: '100%',
        maxWidth: 940,
        mx: 'auto',
        px: { xs: 2.5, md: 4 },
        display: 'flex',
        flexDirection: 'column'
      }}
    >
      <Box sx={{ pt: 0.5, pb: 1.5, flexShrink: 0 }}>
        <TextField
          fullWidth
          size="small"
          value={query}
          placeholder={visualizationCopy.searchTemplates}
          onChange={(event) => setQuery(event.target.value)}
          slotProps={{
            htmlInput: { 'aria-label': visualizationCopy.searchTemplates },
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
      <Box
        sx={(theme) => ({
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          display: 'flex',
          borderTop: '1px solid',
          borderColor: workspaceChromeDividerColor(theme)
        })}
      >
        <VisualizationGroupPanel
          groups={filteredGroups}
          selectedGroupId={activeGroupId}
          totalCount={totalCount}
          onSelect={group.selectGroup}
        />
        <OverlayScroll scrollKey={group.nonce} sx={{ flex: 1 }}>
          <GalleryResults
            error={error}
            loading={loading}
            templates={templates}
            emptyLabel={
              groups.length === 0 ? visualizationCopy.noTemplates : visualizationCopy.noMatches
            }
            onOpen={handleOpenTemplate}
          />
        </OverlayScroll>
      </Box>
      <GalleryPreviewDialog
        templates={templates}
        openPath={openPreviewPath}
        onOpenPath={setOpenPreviewPath}
      />
    </Box>
  )
}
