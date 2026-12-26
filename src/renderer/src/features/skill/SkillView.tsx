import { useUiLanguage } from '../../lib/i18n'
import { skillCopy } from './lib/skillCopy'
import { resourceUi } from '../../lib/resourceUi'
import { Fragment, useState, type MouseEvent } from 'react'
import type {
  PackageRegistryEntryView,
  PackageRegistryView
} from '../../../../shared/packageManagerTypes'
import type { SkillSummary } from '../../types'
import { AppResizeSeparator } from '../../components/app-shell/AppResizeSeparator'
import { ResourceWorkspaceDetailPage } from '../../components/ResourceWorkspaceDetailPage'
import { SkillCatalogDialog, type SkillCatalogDialogProps } from './components/SkillCatalogDialog'
import { SkillDetail, type SkillDetailProps } from './components/SkillDetail'
import { SkillSidebar, type SkillSidebarProps } from './components/SkillSidebar'

export { SkillCatalogDialog, SkillDetail, SkillSidebar }
export type { SkillCatalogDialogProps, SkillDetailProps, SkillSidebarProps }

export type SkillViewProps = {
  skills: SkillSummary[]
  isLoading: boolean
  activeSkillId: string | null
  sidebarWidth: number
  onSelectSkill: (id: string) => void
  onStartSidebarResize: (event: MouseEvent<HTMLDivElement>) => void
  busySkillId?: string | null
  projectCwd?: string | null
  onSetGlobalEnabled?: (skill: SkillSummary, enabled: boolean) => Promise<void> | void
  onSetProjectOverride?: (skill: SkillSummary, value: boolean | null) => Promise<void> | void
  onNavigateToPlugin?: (pluginId: string) => void
  onSetSkillDisabled?: (skill: SkillSummary, disabled: boolean) => Promise<void> | void
  onDeleteSkill?: (skill: SkillSummary) => Promise<void> | void
  registry?: PackageRegistryView | null
  registryDir?: string | null
  isRegistryLoading?: boolean
  registryError?: string | null
  onPickRegistryDirectory?: () => Promise<string | null>
  onReadRegistry?: (dir: string) => Promise<PackageRegistryView>
  onInstallPackage?: (registryDir: string, entry: PackageRegistryEntryView) => Promise<void> | void
  onRefresh?: () => Promise<void> | void
}

export default function SkillView({
  skills,
  isLoading,
  activeSkillId,
  sidebarWidth,
  onSelectSkill,
  onStartSidebarResize,
  busySkillId,
  projectCwd,
  onSetGlobalEnabled,
  onSetProjectOverride,
  onNavigateToPlugin,
  onSetSkillDisabled,
  onDeleteSkill,
  registry,
  registryDir,
  isRegistryLoading,
  registryError,
  onPickRegistryDirectory,
  onReadRegistry,
  onInstallPackage,
  onRefresh
}: SkillViewProps): React.JSX.Element {
  useUiLanguage()

  const [catalogOpen, setCatalogOpen] = useState(false)
  const selectedSkill = skills.find((skill) => skill.id === activeSkillId) ?? null

  return (
    <Fragment>
      <SkillSidebar
        skills={skills}
        isLoading={isLoading}
        activeSkillId={activeSkillId}
        sidebarWidth={sidebarWidth}
        busySkillId={busySkillId}
        onSelectSkill={(skill) => onSelectSkill(skill.id)}
        onSetEnabled={
          onSetGlobalEnabled || onSetSkillDisabled || onSetProjectOverride
            ? (skill, enabled) =>
                skill.projectOverride != null && projectCwd
                  ? onSetProjectOverride?.(skill, enabled)
                  : onSetGlobalEnabled
                    ? onSetGlobalEnabled(skill, enabled)
                    : onSetSkillDisabled?.(skill, !enabled)
            : undefined
        }
        onOpenCatalog={() => setCatalogOpen(true)}
      />
      <AppResizeSeparator
        label={skillCopy.resizeSidebar}
        onMouseDown={onStartSidebarResize}
        showDividerLine
      />
      <ResourceWorkspaceDetailPage title={selectedSkill?.name ?? resourceUi.skill}>
        <SkillDetail
          selectedSkill={selectedSkill}
          busySkillId={busySkillId}
          projectCwd={projectCwd}
          onSetGlobalEnabled={onSetGlobalEnabled}
          onSetProjectOverride={onSetProjectOverride}
          onNavigateToPlugin={onNavigateToPlugin}
          onSetSkillDisabled={onSetSkillDisabled}
          onDeleteSkill={onDeleteSkill}
          onRefresh={onRefresh}
        />
      </ResourceWorkspaceDetailPage>
      <SkillCatalogDialog
        open={catalogOpen}
        skills={skills}
        isSkillsLoading={isLoading}
        registry={registry}
        registryDir={registryDir}
        isRegistryLoading={isRegistryLoading}
        registryError={registryError}
        onClose={() => setCatalogOpen(false)}
        onPickRegistryDirectory={onPickRegistryDirectory}
        onReadRegistry={onReadRegistry}
        onInstallPackage={onInstallPackage}
        onRefresh={onRefresh}
      />
    </Fragment>
  )
}
