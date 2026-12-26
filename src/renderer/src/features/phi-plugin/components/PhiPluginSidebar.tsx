import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { pluginCopy } from '../lib/pluginCopy'
import { memo, useDeferredValue, useMemo, useRef, useState } from 'react'
import { Box, CircularProgress, List, Typography } from '@mui/material'

import { SidebarAccordionGroup } from '../../../components/SidebarAccordionGroup'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../../lib/useAnimatedList'
import { CatalogSidebar } from '../../../components/CatalogSidebar'
import { CatalogResourceRow } from '../../../components/CatalogResourceRow'
import { ResourceIcon } from '../../../components/ResourceIcon'
import type { PhiPluginDisplayItem } from '../hooks/usePhiPlugins'
import {
  filterPhiPlugins,
  groupPhiPlugins,
  visiblePhiPluginCategory
} from '../lib/phiPluginSidebar'
import { phiPluginSourceCategoryLabels, type PhiPluginSourceCategory } from '../lib/phiPlugins'
import { DiscoverButton } from '../../../components/DiscoverButton'
import { preloadPhiPluginCatalogDialog } from '../../../lib/app-shell/sidePanelPreload'

export type PhiPluginSidebarProps = {
  visible?: boolean
  plugins: readonly PhiPluginDisplayItem[]
  loading: boolean
  activePluginId: string | null
  onSelectPlugin: (plugin: PhiPluginDisplayItem) => void
  onSetEnabled?: (plugin: PhiPluginDisplayItem, enabled: boolean) => void | Promise<void | boolean>
  busyPluginId?: string | null
  busyPluginIds?: ReadonlySet<string>
  onOpenCatalog: () => void
  catalogOpen?: boolean
}

export const PhiPluginSidebar = memo(function PhiPluginSidebar({
  visible = true,
  plugins,
  loading,
  activePluginId,
  onSelectPlugin,
  onSetEnabled,
  busyPluginId,
  busyPluginIds,
  onOpenCatalog,
  catalogOpen = false
}: PhiPluginSidebarProps): React.JSX.Element {
  useUiLanguage()

  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const filteredPlugins = useMemo(
    () => filterPhiPlugins(plugins, deferredQuery),
    [plugins, deferredQuery]
  )
  const groups = useMemo(() => groupPhiPlugins(filteredPlugins), [filteredPlugins])
  const activeCategory =
    plugins.find((plugin) => plugin.id === activePluginId)?.distribution ?? null
  const [manualExpandedCategory, setManualExpandedCategory] = useState<
    PhiPluginSourceCategory | null | undefined
  >(undefined)
  const [trackedActiveCategory, setTrackedActiveCategory] = useState(activeCategory)
  if (activeCategory !== trackedActiveCategory) {
    setTrackedActiveCategory(activeCategory)
    if (activeCategory) setManualExpandedCategory(activeCategory)
  }
  const expandedCategory =
    manualExpandedCategory !== undefined
      ? manualExpandedCategory
      : (activeCategory ?? groups[0]?.category ?? null)
  const visibleCategory = visiblePhiPluginCategory(groups, expandedCategory, deferredQuery)
  const listRef = useRef<HTMLUListElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(listRef, {
    contentRef: listTrackRef,
    resetKey: visible ? 'open' : 'hidden',
    enabled: visible
  })

  return (
    <CatalogSidebar
      title={resourceUi.plugins}
      resource="plugins"
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={pluginCopy.searchPlugins}
      summary={pluginCopy.installedCount(plugins.length)}
      action={
        <DiscoverButton
          expanded={catalogOpen}
          onPreload={preloadPhiPluginCatalogDialog}
          onClick={onOpenCatalog}
        />
      }
    >
      <List
        ref={listRef}
        data-phi-animated-list="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        disablePadding
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflowX: 'hidden',
          overflowY: 'auto',
          ...ANIMATED_LIST_VIEWPORT_SX,
          py: 1
        }}
      >
        <Box ref={listTrackRef}>
          {loading && plugins.length === 0 ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
              <CircularProgress size={20} aria-label={pluginCopy.readingPlugins} />
            </Box>
          ) : groups.length > 0 ? (
            groups.map((group) => (
              <SidebarAccordionGroup
                key={group.category}
                expanded={visibleCategory === group.category}
                onExpandedChange={(expanded) =>
                  setManualExpandedCategory(expanded ? group.category : null)
                }
                title={phiPluginSourceCategoryLabels[group.category]}
                count={group.plugins.length}
              >
                {group.plugins.map((plugin) => (
                  <CatalogResourceRow
                    key={plugin.id}
                    id={plugin.id}
                    resource="plugins"
                    label={plugin.title}
                    enabled={plugin.enabled}
                    selected={plugin.id === activePluginId}
                    busy={busyPluginId === plugin.id || (busyPluginIds?.has(plugin.id) ?? false)}
                    onSelect={() => {
                      setManualExpandedCategory(group.category)
                      onSelectPlugin(plugin)
                    }}
                    onEnabledChange={
                      onSetEnabled ? (checked) => onSetEnabled(plugin, checked) : undefined
                    }
                    icon={
                      <Box
                        sx={{
                          width: 32,
                          height: 32,
                          flexShrink: 0,
                          borderRadius: 1.25,
                          display: 'grid',
                          placeItems: 'center',
                          color: plugin.enabled ? 'primary.main' : 'text.disabled',
                          bgcolor: 'action.hover'
                        }}
                      >
                        <ResourceIcon
                          icon={plugin.icon}
                          kind="plugin"
                          size={32}
                          fallbackSize={20}
                        />
                      </Box>
                    }
                  >
                    <Typography
                      noWrap
                      title={plugin.title}
                      sx={{ fontSize: '0.875rem', fontWeight: 600, lineHeight: 1.25 }}
                    >
                      {plugin.title}
                    </Typography>
                    <Typography
                      noWrap
                      title={`${plugin.id} · v${plugin.version}`}
                      variant="caption"
                      color="text.secondary"
                      sx={{
                        display: 'block',
                        mt: 0.25,
                        fontSize: '0.75rem',
                        lineHeight: 1.25,
                        fontFamily: 'var(--font-mono)'
                      }}
                    >
                      {plugin.id} · v{plugin.version}
                    </Typography>
                  </CatalogResourceRow>
                ))}
              </SidebarAccordionGroup>
            ))
          ) : (
            <Box sx={{ px: 1.5, py: 2 }}>
              <Typography variant="body2" color="text.secondary">
                {normalizedQuery ? pluginCopy.noMatches : pluginCopy.noneInstalledHint}
              </Typography>
            </Box>
          )}
        </Box>
      </List>
    </CatalogSidebar>
  )
})
