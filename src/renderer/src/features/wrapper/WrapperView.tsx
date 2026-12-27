import { getUiLocale, useUiLanguage } from '../../lib/i18n'
import { wrapperCopy } from './lib/wrapperCopy'
import { resourceUi } from '../../lib/resourceUi'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography
} from '@mui/material'
import { useMemo, type MouseEvent, type ReactNode } from 'react'
import type { WrapperCompositionCatalogItem } from '../../../../shared/wrapperCompositionManifestTypes'
import type { WrapperRun } from '../../../../shared/wrapperTypes'
import type { Project, ProjectRemoteConnection } from '../../types'
import { PhiIcons } from '../../icons'
import { WrapperDetailBody } from './components/WrapperDetailBody'
import { useWrapperDetailData } from './hooks/useWrapperDetailData'
import { WrapperPackageRail } from './components/WrapperPackageRail'
import { isManagedWrapper, wrapperFamilyName, wrapperGroupKey } from './lib/wrapperFamily'
import { wrapperGroupMembers } from './lib/wrapperPackageDetail'
import {
  canCancelBackgroundRun,
  runProgressLabel,
  runStateColor,
  runStateLabel
} from './lib/wrapperView'
import type { LocalPathKind } from '../../components/MarkdownContent'
import { WrapperRunResultActions } from './components/WrapperRunResultActions'
import { WrapperExecutionTargetControl } from './components/WrapperExecutionTargetControl'
import { WrapperPackageBadge, WrapperPackageToggle } from './components/WrapperPackageControl'
import { useWrapperCatalog } from './hooks/useWrapperCatalog'
import { useBackgroundWrapperRuns } from '../jobs/hooks/useBackgroundJobsData'
import { useWrapperUpdates } from './hooks/useWrapperUpdates'
import type { SnackbarSeverity } from '../../components/AppSnackbarCard'
import { WrapperSidebar } from './components/WrapperSidebar'
export { WrapperSidebar, type WrapperSidebarProps } from './components/WrapperSidebar'

const ExportIcon = PhiIcons.action.download
const CancelRunIcon = PhiIcons.action.cancel

const macTitlebarHeight = 44
export interface WrapperDetailProps {
  catalog: WrapperCompositionCatalogItem[]
  runs?: WrapperRun[]
  selectedId: string | null
  error: string | null
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenRemoteResult?: (run: WrapperRun, path: string, pathKind: LocalPathKind) => void
  onExportReproducibility?: (runId: string) => void
  onCancelRun?: (runId: string) => void
  packageEnablementBusy?: boolean
  onSetPackageEnabled?: (packageId: string, enabled: boolean) => Promise<boolean | void> | void
  project?: Project
  updatingRemoteProjectId?: string | null
  onUpdateProjectRemoteConnection?: (
    projectId: string,
    connectionId: string,
    patch: ProjectRemoteConnection
  ) => Promise<void>
  onUpdateProjectRemoteDefaults?: (
    projectId: string,
    defaults: { defaultRemoteConnectionId?: string | null; remoteWorkspaceRoot?: string | null }
  ) => Promise<void>
  onOpenRemoteSettings?: () => void
  /** Switch to another wrapper of the same package from the tool list. */
  onSelectWrapper?: (entry: WrapperCompositionCatalogItem) => void
  onRefresh?: () => Promise<void> | void
  onNotify?: (message: string, severity?: SnackbarSeverity) => void
}

export interface WrapperViewContentProps extends WrapperDetailProps {
  isLoading: boolean
  sidebarWidth: number
  onSelect: (id: string) => void
  onRefresh: () => Promise<void> | void
  busyPackageId?: string | null
  onStartSidebarResize?: (event: MouseEvent<HTMLDivElement>) => void
}

function ResizeSeparator({
  onMouseDown
}: {
  onMouseDown?: (event: MouseEvent<HTMLDivElement>) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      role="separator"
      aria-orientation="vertical"
      aria-label={wrapperCopy.resizeSidebar}
      onMouseDown={onMouseDown}
      sx={{
        width: '1px',
        flexShrink: 0,
        position: 'relative',
        cursor: 'col-resize',
        bgcolor: (muiTheme) =>
          muiTheme.palette.mode === 'dark' ? 'rgba(241, 246, 246, 0.18)' : 'rgba(15, 42, 48, 0.18)',
        zIndex: 5,
        WebkitAppRegion: 'no-drag',
        '&::before': {
          content: '""',
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: -4,
          right: -4
        }
      }}
    />
  )
}

function DetailPage({
  title,
  children
}: {
  title: string
  children: ReactNode
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      component="main"
      sx={{
        flex: 1,
        minWidth: 0,
        height: '100vh',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column'
      }}
    >
      <Box
        sx={{
          height: macTitlebarHeight,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          px: 2,
          borderBottom: 1,
          borderColor: 'divider',
          backgroundColor: (muiTheme) =>
            muiTheme.palette.mode === 'dark' ? muiTheme.palette.background.default : '#FFFFFF',
          WebkitAppRegion: 'drag',
          zIndex: 7
        }}
      >
        <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
      </Box>
      {children}
    </Box>
  )
}

export function WrapperDetail({
  catalog,
  runs,
  selectedId,
  error,
  onOpenLocalPath,
  onOpenRemoteResult,
  onExportReproducibility,
  onCancelRun,
  packageEnablementBusy,
  onSetPackageEnabled,
  project,
  updatingRemoteProjectId,
  onUpdateProjectRemoteConnection,
  onUpdateProjectRemoteDefaults,
  onOpenRemoteSettings,
  onSelectWrapper,
  onRefresh,
  onNotify
}: WrapperDetailProps): React.JSX.Element {
  useUiLanguage()
  const liveRuns = useBackgroundWrapperRuns()
  const effectiveRuns = runs ?? liveRuns
  const wrapperUpdates = useWrapperUpdates(onRefresh, onNotify)
  const selected = useMemo(
    () => catalog.find((entry) => entry.id === selectedId),
    [catalog, selectedId]
  )
  const pendingUpdate = selected?.packageId
    ? wrapperUpdates.updatesById.get(selected.packageId)
    : undefined
  const updatingSelected = Boolean(
    pendingUpdate &&
    (wrapperUpdates.updatingAll || wrapperUpdates.updatingPackageId === pendingUpdate.id)
  )
  const selectedRuns = useMemo(
    () => effectiveRuns.filter((run) => run.wrapper.canonicalId === selectedId),
    [effectiveRuns, selectedId]
  )
  const detailData = useWrapperDetailData(selected)
  const groupKey = selected && isManagedWrapper(selected) ? wrapperGroupKey(selected) : undefined
  const siblings = useMemo(
    () => (groupKey ? wrapperGroupMembers(catalog, groupKey) : []),
    [catalog, groupKey]
  )

  return (
    <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
      {groupKey && siblings.length > 1 && onSelectWrapper ? (
        <WrapperPackageRail
          familyName={wrapperFamilyName(groupKey)}
          members={siblings}
          selectedId={selectedId}
          onSelect={onSelectWrapper}
        />
      ) : null}
      <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto' }}>
        {error && (
          <Alert severity="error" sx={{ m: 3, mb: 0 }}>
            {error}
          </Alert>
        )}

        {!selected ? (
          <Box sx={{ px: { xs: 3, md: 5 }, pt: 3 }}>
            <Typography variant="body2" color="text.secondary">
              {wrapperCopy.selectWrapper}
            </Typography>
          </Box>
        ) : (
          <Box sx={{ maxWidth: 860, mx: 'auto', px: { xs: 3, md: 5 }, pt: 3, pb: 5 }}>
            <WrapperDetailBody
              manifest={selected}
              icon={selected.icon}
              hideIcon={siblings.length > 1}
              graph={detailData.graph}
              moduleDetails={detailData.moduleDetails}
              extraChips={<WrapperPackageBadge wrapper={selected} />}
              headerAction={
                <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
                  {pendingUpdate ? (
                    <Button
                      size="small"
                      variant="contained"
                      disabled={
                        updatingSelected ||
                        wrapperUpdates.updatingAll ||
                        Boolean(wrapperUpdates.updatingPackageId)
                      }
                      onClick={() => void wrapperUpdates.updatePackage(pendingUpdate.id)}
                      startIcon={
                        updatingSelected ? (
                          <CircularProgress size={12} color="inherit" />
                        ) : undefined
                      }
                      data-phi-wrapper-detail-update={pendingUpdate.id}
                      sx={{ textTransform: 'none', minHeight: 28 }}
                    >
                      {updatingSelected
                        ? wrapperCopy.updatingWrapper
                        : wrapperCopy.updateToVersion(pendingUpdate.newVersion)}
                    </Button>
                  ) : null}
                  <WrapperPackageToggle
                    wrapper={selected}
                    busy={packageEnablementBusy || updatingSelected}
                    onSetEnabled={onSetPackageEnabled}
                  />
                </Stack>
              }
              identityExtras={
                selected.hiddenReason ? (
                  <Alert severity="warning">{selected.hiddenReason}</Alert>
                ) : null
              }
              afterIdentity={
                project ? (
                  <Box sx={{ mt: 2 }}>
                    <WrapperExecutionTargetControl
                      project={project}
                      busy={updatingRemoteProjectId === project.id}
                      onUpdateRemoteConnection={onUpdateProjectRemoteConnection}
                      onUpdateRemoteDefaults={onUpdateProjectRemoteDefaults}
                      onOpenRemoteSettings={onOpenRemoteSettings}
                    />
                  </Box>
                ) : null
              }
            >
              <Typography variant="h6" sx={{ fontWeight: 700, mt: 3, mb: 1 }}>
                {wrapperCopy.runHistory}
              </Typography>
              {selectedRuns.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  {wrapperCopy.noRuns}
                </Typography>
              ) : (
                (() => {
                  const hasRemoteRuns = selectedRuns.some((item) => Boolean(item.remote))
                  const hasCancellableRuns = selectedRuns.some((item) =>
                    canCancelBackgroundRun(item)
                  )
                  const actionColWidth = (hasRemoteRuns ? 108 : 76) + (hasCancellableRuns ? 32 : 0)
                  const sortedRuns = selectedRuns
                    .slice()
                    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                  return (
                    <TableContainer
                      sx={{
                        border: 1,
                        borderColor: 'divider',
                        borderRadius: 1.5,
                        overflowX: 'auto'
                      }}
                    >
                      <Table
                        size="small"
                        sx={{
                          tableLayout: 'fixed',
                          width: '100%',
                          minWidth: hasRemoteRuns ? 620 : 540,
                          '& th, & td': { px: 1.25 }
                        }}
                      >
                        <TableHead>
                          <TableRow>
                            <TableCell sx={{ width: 108, py: 0.75, fontWeight: 600 }}>
                              {wrapperCopy.runStatus}
                            </TableCell>
                            <TableCell sx={{ py: 0.75, fontWeight: 600 }}>
                              {wrapperCopy.runId}
                            </TableCell>
                            {hasRemoteRuns ? (
                              <TableCell sx={{ width: 88, py: 0.75, fontWeight: 600 }}>
                                {wrapperCopy.runTarget}
                              </TableCell>
                            ) : null}
                            <TableCell sx={{ width: 164, py: 0.75, fontWeight: 600 }}>
                              {wrapperCopy.runTime}
                            </TableCell>
                            <TableCell
                              align="right"
                              sx={{ width: actionColWidth, py: 0.75, fontWeight: 600 }}
                            >
                              {wrapperCopy.runActions}
                            </TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          {sortedRuns.map((run) => {
                            const progress = runProgressLabel(run)
                            const createdLabel = new Date(run.createdAt).toLocaleString(
                              getUiLocale()
                            )
                            return (
                              <TableRow
                                key={run.runId}
                                data-phi-wrapper-run-row={run.runId}
                                hover
                                sx={{ '&:last-child td': { borderBottom: 0 } }}
                              >
                                <TableCell sx={{ py: 0.75 }}>
                                  <Chip
                                    size="small"
                                    label={runStateLabel(run.state)}
                                    color={runStateColor(run.state)}
                                  />
                                </TableCell>
                                <TableCell sx={{ py: 0.75, overflow: 'hidden' }}>
                                  <Tooltip title={run.runId}>
                                    <Typography
                                      variant="body2"
                                      color="text.secondary"
                                      noWrap
                                      sx={{ fontFamily: 'monospace', fontSize: '0.8125rem' }}
                                    >
                                      {run.runId}
                                    </Typography>
                                  </Tooltip>
                                  {progress ? (
                                    <Tooltip title={progress}>
                                      <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        noWrap
                                        component="div"
                                      >
                                        {progress}
                                      </Typography>
                                    </Tooltip>
                                  ) : null}
                                </TableCell>
                                {hasRemoteRuns ? (
                                  <TableCell sx={{ py: 0.75, overflow: 'hidden' }}>
                                    <Tooltip title={run.remote ? `SSH ${run.remote.host}` : ''}>
                                      <Typography variant="caption" color="text.secondary" noWrap>
                                        {run.remote ? `SSH ${run.remote.host}` : '—'}
                                      </Typography>
                                    </Tooltip>
                                  </TableCell>
                                ) : null}
                                <TableCell sx={{ py: 0.75 }}>
                                  <Typography
                                    variant="caption"
                                    color="text.secondary"
                                    noWrap
                                    sx={{ fontVariantNumeric: 'tabular-nums' }}
                                  >
                                    {createdLabel}
                                  </Typography>
                                </TableCell>
                                <TableCell align="right" sx={{ py: 0.5 }}>
                                  <Stack
                                    direction="row"
                                    spacing={0.25}
                                    sx={{ alignItems: 'center', justifyContent: 'flex-end' }}
                                  >
                                    {canCancelBackgroundRun(run) ? (
                                      <Tooltip title={wrapperCopy.cancelRun}>
                                        <span>
                                          <IconButton
                                            size="small"
                                            color="error"
                                            aria-label={wrapperCopy.cancelRun}
                                            onClick={() => onCancelRun?.(run.runId)}
                                          >
                                            <CancelRunIcon fontSize="small" />
                                          </IconButton>
                                        </span>
                                      </Tooltip>
                                    ) : null}
                                    <Tooltip title={wrapperCopy.exportReproducibility}>
                                      <span>
                                        <IconButton
                                          aria-label={wrapperCopy.exportReproducibility}
                                          size="small"
                                          onClick={() => onExportReproducibility?.(run.runId)}
                                        >
                                          <ExportIcon fontSize="small" />
                                        </IconButton>
                                      </span>
                                    </Tooltip>
                                    <WrapperRunResultActions
                                      run={run}
                                      onOpenLocalPath={onOpenLocalPath}
                                      onOpenRemoteResult={onOpenRemoteResult}
                                    />
                                  </Stack>
                                </TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    </TableContainer>
                  )
                })()
              )}
            </WrapperDetailBody>
          </Box>
        )}
      </Box>
    </Box>
  )
}

/**
 * Pure presentational wrapper view — takes catalog/run data as props instead
 * of fetching it itself, so it renders synchronously and is directly testable.
 */
export function WrapperViewContent({
  catalog,
  runs,
  selectedId,
  isLoading,
  error,
  sidebarWidth,
  onSelect,
  onRefresh,
  onOpenLocalPath,
  onOpenRemoteResult,
  onExportReproducibility,
  onCancelRun,
  packageEnablementBusy,
  busyPackageId,
  onSetPackageEnabled,
  project,
  updatingRemoteProjectId,
  onUpdateProjectRemoteConnection,
  onUpdateProjectRemoteDefaults,
  onOpenRemoteSettings,
  onNotify,
  onStartSidebarResize
}: WrapperViewContentProps): React.JSX.Element {
  useUiLanguage()
  const selected = catalog.find((entry) => entry.id === selectedId) ?? null

  return (
    <>
      <WrapperSidebar
        catalog={catalog}
        selectedId={selectedId}
        isLoading={isLoading}
        sidebarWidth={sidebarWidth}
        onSelect={(entry) => onSelect(entry.id)}
        onRefresh={onRefresh}
        busyPackageId={busyPackageId}
        onSetPackageEnabled={onSetPackageEnabled}
      />
      <ResizeSeparator onMouseDown={onStartSidebarResize} />
      <DetailPage title={selected?.name ?? resourceUi.wrappers}>
        <WrapperDetail
          catalog={catalog}
          runs={runs}
          selectedId={selectedId}
          error={error}
          onOpenLocalPath={onOpenLocalPath}
          onOpenRemoteResult={onOpenRemoteResult}
          onExportReproducibility={onExportReproducibility}
          onCancelRun={onCancelRun}
          packageEnablementBusy={packageEnablementBusy}
          onSetPackageEnabled={onSetPackageEnabled}
          project={project}
          updatingRemoteProjectId={updatingRemoteProjectId}
          onUpdateProjectRemoteConnection={onUpdateProjectRemoteConnection}
          onUpdateProjectRemoteDefaults={onUpdateProjectRemoteDefaults}
          onOpenRemoteSettings={onOpenRemoteSettings}
          onSelectWrapper={(entry) => onSelect(entry.id)}
          onRefresh={onRefresh}
          onNotify={onNotify}
        />
      </DetailPage>
    </>
  )
}

interface WrapperViewProps {
  sidebarWidth: number
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenRemoteResult?: (run: WrapperRun, path: string, pathKind: LocalPathKind) => void
  onStartSidebarResize?: (event: MouseEvent<HTMLDivElement>) => void
}

export default function WrapperView({
  sidebarWidth,
  onOpenLocalPath,
  onOpenRemoteResult,
  onStartSidebarResize
}: WrapperViewProps): React.JSX.Element {
  useUiLanguage()
  const {
    catalog,
    runs,
    selectedWrapperId,
    isLoadingWrappers,
    wrapperError,
    setSelectedWrapperId,
    refreshWrappers,
    exportWrapperReproducibility,
    packageEnablementBusy,
    busyPackageId,
    setPackageEnabled
  } = useWrapperCatalog()

  return (
    <WrapperViewContent
      catalog={catalog}
      runs={runs}
      selectedId={selectedWrapperId}
      isLoading={isLoadingWrappers}
      error={wrapperError}
      sidebarWidth={sidebarWidth}
      onSelect={setSelectedWrapperId}
      onRefresh={refreshWrappers}
      onOpenLocalPath={onOpenLocalPath}
      onOpenRemoteResult={onOpenRemoteResult}
      onExportReproducibility={(runId) => void exportWrapperReproducibility(runId)}
      packageEnablementBusy={packageEnablementBusy}
      busyPackageId={busyPackageId}
      onSetPackageEnabled={setPackageEnabled}
      onStartSidebarResize={onStartSidebarResize}
    />
  )
}
