import { useUiLanguage } from '../../../lib/i18n'
import { skillCopy } from '../lib/skillCopy'
import { resourceUi, resourceSourceSearchTerms } from '../../../lib/resourceUi'
import { memo, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import { Box, CircularProgress, List, Stack, Typography } from '@mui/material'
import { PhiIcons } from '../../../icons'
import { CatalogSidebar } from '../../../components/CatalogSidebar'
import { CatalogResourceRow } from '../../../components/CatalogResourceRow'
import { ResourceIcon } from '../../../components/ResourceIcon'
import { DiscoverButton } from '../../../components/DiscoverButton'
import { preloadSkillCatalogDialog } from '../../../lib/app-shell/sidePanelPreload'
import { SidebarAccordionGroup } from '../../../components/SidebarAccordionGroup'
import { useSidebarExpandedBodyMaxHeight } from '../../../lib/useSidebarExpandedBodyMaxHeight'
import type { SkillSourceCategory, SkillSummary } from '../../../types'
import {
  skillIsEnabled,
  skillSourceCategoryLabels,
  skillSourceCategoryOrder,
  skillSourceLabel
} from '../lib/skillCatalog'

const SkillIcon = PhiIcons.entity.skill
const BuiltInIcon = PhiIcons.state.verified

const categoryMarkerColors: Record<SkillSourceCategory, string> = {
  bundled: 'info.main',
  'installed-package': 'secondary.main',
  user: 'success.main',
  project: 'primary.main',
  plugin: 'warning.main'
}

export type SkillSidebarProps = {
  visible?: boolean
  skills: SkillSummary[]
  isLoading: boolean
  activeSkillId: string | null
  sidebarWidth?: number | string
  onSelectSkill: (skill: SkillSummary) => void
  onSetEnabled?: (skill: SkillSummary, enabled: boolean) => void | Promise<void | boolean>
  busySkillId?: string | null
  onOpenCatalog?: () => void
  notice?: string
}

type SkillSection = {
  category: SkillSourceCategory
  label: string
  skills: SkillSummary[]
}

function groupedSkills(skills: SkillSummary[]): SkillSection[] {
  const byCategory = new Map<SkillSourceCategory, SkillSummary[]>()
  for (let i = 0; i < skills.length; i += 1) {
    const skill = skills[i]!
    const bucket = byCategory.get(skill.sourceCategory)
    if (bucket) bucket.push(skill)
    else byCategory.set(skill.sourceCategory, [skill])
  }
  const sections: SkillSection[] = []
  for (const category of skillSourceCategoryOrder) {
    const items = byCategory.get(category)
    if (items && items.length > 0) {
      sections.push({ category, label: skillSourceCategoryLabels[category], skills: items })
    }
  }
  return sections
}

export const SkillSidebar = memo(function SkillSidebar({
  visible = true,
  skills,
  isLoading,
  activeSkillId,
  sidebarWidth = '100%',
  onSelectSkill,
  onSetEnabled,
  busySkillId,
  onOpenCatalog,
  notice
}: SkillSidebarProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()

  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const filteredSkills = useMemo(() => {
    void uiLanguage // Invalidate labels and localized search without changing selection.

    if (!normalizedQuery) return skills
    return skills.filter((skill) =>
      [
        skill.name,
        skill.description,
        skill.source,
        skill.filePath,
        ...resourceSourceSearchTerms(skill.sourceCategoryLabel),
        ...resourceSourceSearchTerms(skillSourceLabel(skill))
      ]
        .filter(Boolean)
        .some((value) => value.toLowerCase().includes(normalizedQuery))
    )
  }, [normalizedQuery, skills, uiLanguage])
  const sections = useMemo(() => {
    void uiLanguage // Invalidate localized presentation.
    return groupedSkills(filteredSkills)
  }, [filteredSkills, uiLanguage])
  const selectedSkill = filteredSkills.find((skill) => skill.id === activeSkillId) ?? null
  const enabledCount = skills.filter(skillIsEnabled).length
  const listRef = useRef<HTMLUListElement | null>(null)
  const selectedCategory = selectedSkill?.sourceCategory ?? null
  const [manualExpandedCategory, setManualExpandedCategory] = useState<
    SkillSourceCategory | null | undefined
  >(undefined)
  const [trackedSelectedCategory, setTrackedSelectedCategory] = useState(selectedCategory)
  if (selectedCategory !== trackedSelectedCategory) {
    setTrackedSelectedCategory(selectedCategory)
    if (selectedCategory) setManualExpandedCategory(selectedCategory)
  }
  const expandedCategory =
    manualExpandedCategory !== undefined
      ? manualExpandedCategory
      : (selectedCategory ?? sections[0]?.category ?? null)
  const expandedBodyMaxHeight = useSidebarExpandedBodyMaxHeight(listRef, sections.length, visible)
  const handleExpandedChange = useCallback(
    (category: SkillSourceCategory, isExpanded: boolean): void => {
      setManualExpandedCategory(isExpanded ? category : null)
    },
    []
  )

  return (
    <CatalogSidebar
      title={resourceUi.skills}
      resource="skills"
      width={sidebarWidth}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={skillCopy.searchSkills}
      summary={skillCopy.summary(skills.length, enabledCount)}
      notice={notice}
      action={
        onOpenCatalog ? (
          <DiscoverButton
            expanded={false}
            onPreload={preloadSkillCatalogDialog}
            onClick={onOpenCatalog}
            label={resourceUi.discover}
          />
        ) : undefined
      }
    >
      <List ref={listRef} disablePadding sx={{ overflow: 'hidden', minHeight: 0, flex: 1, py: 1 }}>
        {isLoading && skills.length === 0 ? (
          <Stack spacing={1.5} sx={{ py: 4, alignItems: 'center' }}>
            <CircularProgress size={22} />
            <Typography variant="body2" color="text.secondary">
              {skillCopy.loadingSkills}
            </Typography>
          </Stack>
        ) : sections.length > 0 ? (
          sections.map((section, sectionIndex) => (
            <SidebarAccordionGroup
              key={section.category}
              expanded={section.category === expandedCategory}
              onExpandedChange={(isExpanded) => handleExpandedChange(section.category, isExpanded)}
              title={section.label}
              count={section.skills.length}
              expandedBodyMaxHeight={expandedBodyMaxHeight}
              animatedList
              animatedListResetKey={visible ? 'open' : 'hidden'}
              animatedListDisabled={!visible}
              animatedListGroupIndex={sectionIndex}
              leading={
                <Box
                  component="span"
                  sx={{
                    width: 7,
                    height: 7,
                    mr: 0.75,
                    borderRadius: 999,
                    bgcolor: categoryMarkerColors[section.category],
                    flexShrink: 0
                  }}
                />
              }
              titleExtras={
                section.category === 'bundled' ? (
                  <BuiltInIcon
                    title={resourceUi.builtIn}
                    size={14}
                    sx={{ ml: 0.75, color: 'info.main' }}
                  />
                ) : null
              }
            >
              {section.skills.map((skill) => {
                const enabled = skillIsEnabled(skill)
                return (
                  <CatalogResourceRow
                    key={skill.id}
                    id={skill.id}
                    resource="skills"
                    label={skill.name}
                    enabled={enabled}
                    selected={selectedSkill?.id === skill.id}
                    busy={busySkillId === skill.id}
                    disabledReason={
                      skill.trustState
                        ? skillCopy.remoteTrustManaged
                        : skill.core
                          ? skillCopy.coreRequired
                          : skill.sourceCategory === 'plugin'
                            ? skillCopy.pluginManaged
                            : undefined
                    }
                    onSelect={() => onSelectSkill(skill)}
                    onEnabledChange={
                      onSetEnabled ? (checked) => onSetEnabled(skill, checked) : undefined
                    }
                    icon={
                      <Box
                        sx={{
                          width: 32,
                          height: 32,
                          borderRadius: 1.25,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          bgcolor: enabled ? 'primary.main' : 'transparent',
                          border: enabled ? 0 : 1,
                          borderColor: 'divider',
                          color: enabled ? 'primary.contrastText' : 'text.secondary',
                          flexShrink: 0
                        }}
                      >
                        <ResourceIcon icon={skill.icon} kind="skill" size={32} fallbackSize={20} />
                      </Box>
                    }
                  >
                    <Typography
                      noWrap
                      title={skill.name}
                      sx={{ fontSize: '0.875rem', fontWeight: 600, lineHeight: 1.25 }}
                    >
                      {skill.name}
                    </Typography>
                    <Typography
                      noWrap
                      title={skill.description || skillSourceLabel(skill)}
                      color="text.secondary"
                      sx={{ mt: 0.25, fontSize: '0.75rem', lineHeight: 1.25 }}
                    >
                      {skill.description || skillCopy.noDescription}
                    </Typography>
                  </CatalogResourceRow>
                )
              })}
            </SidebarAccordionGroup>
          ))
        ) : (
          <Stack spacing={1} sx={{ py: 4, alignItems: 'center' }}>
            <SkillIcon color="disabled" />
            <Typography variant="body2" color="text.secondary">
              {skillCopy.noSkills}
            </Typography>
          </Stack>
        )}
      </List>
    </CatalogSidebar>
  )
})
