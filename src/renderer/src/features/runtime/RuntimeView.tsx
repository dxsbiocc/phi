import { memo, useMemo, useRef } from 'react'
import { runtimeUi } from './lib/runtimeUi'
import { groupRuntimeStatuses } from './lib/runtimeGroups'
import { RuntimeServerBadge } from './components/RuntimeServerBadge'
import { useUiLanguage } from '../../lib/i18n'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../lib/useAnimatedList'
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Box,
  Divider,
  IconButton,
  Link,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GoSync } from 'react-icons/go'
import { PhiIcons } from '../../icons'
import { jupyterServerMessage } from '../analysis/lib/analysisUiCopy'
import { isListedNotebookKernel } from '../analysis/lib/notebookSession'
import type {
  AnalysisJupyterRuntimeStatus,
  AnalysisNotebookKernelState,
  JupyterServerState
} from '../../types'

export interface RuntimeSidebarProps {
  projectCwd: string
  runtimeStatus: AnalysisJupyterRuntimeStatus | null
  additionalRuntimeStatuses?: AnalysisJupyterRuntimeStatus[]
  currentRuntimeKind?: 'local' | 'ssh'
  currentServerLabel?: string
  currentCanonicalCwd?: string
  isLoading?: boolean
  onOpenNotebook?: (notebookPath: string) => void
  closingNotebookPath?: string | null
  onRefresh: () => void
  onStartJupyter: (cwd: string) => void
  /** Opens the newest remote Jupyter startup job in the background jobs panel. */
  onOpenStartLog?: (cwd: string) => void
  startLogCwds?: readonly string[]
  onStopJupyter: (cwd: string, options?: { abandonUnconfirmed?: boolean }) => void
  onStopNotebookKernel: (notebookPath: string) => void
}

type RuntimeNotebookSession = NonNullable<
  AnalysisJupyterRuntimeStatus['notebooks']
>['sessions'][number]

const RefreshIcon = GoSync
const RunIcon = PhiIcons.action.run
const StopIcon = PhiIcons.action.stop
const NotebookIcon = PhiIcons.file.jupyter
const PythonIcon = PhiIcons.file.python
const RIcon = PhiIcons.file.r
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'
const macTitlebarHeight = 44
const runtimeSidebarSurfaceSx = {
  width: '100%',
  minWidth: 0,
  flexShrink: 0,
  backgroundColor: 'transparent',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  position: 'relative',
  pt: isMac ? `${macTitlebarHeight + 8}px` : 2,
  WebkitAppRegion: 'no-drag'
} as const
const runtimeSidebarActionButtonSize = 28
const runtimeSidebarHoverActionSx = {
  opacity: 0,
  pointerEvents: 'none',
  visibility: 'hidden',
  alignSelf: 'center',
  transition: 'opacity 120ms ease, visibility 120ms ease',
  '& .MuiIconButton-root': {
    width: runtimeSidebarActionButtonSize,
    height: runtimeSidebarActionButtonSize,
    bgcolor: 'transparent'
  }
} as const

function stateColor(state: JupyterServerState | AnalysisNotebookKernelState): string {
  if (state === 'ready' || state === 'idle') return '#35BFA5'
  if (
    [
      'busy',
      'starting',
      'restarting',
      'preparing_environment',
      'allocating_ports',
      'starting_lease',
      'probing_through_tunnel',
      'stopping',
      'cleaning',
      'reconciling'
    ].includes(state)
  ) {
    return '#E6B93F'
  }
  if (state === 'error' || state === 'missing' || state === 'exited') return '#F26D5B'
  return '#8A98A8'
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

function normalizedKernelIconKind(value: string | null | undefined): 'python' | 'r' | null {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'python' || normalized.startsWith('python') || normalized === 'py') {
    return 'python'
  }
  if (normalized === 'r' || normalized === 'ir' || normalized.startsWith('r-')) return 'r'
  return null
}

function runtimeKernelIconKind(session: RuntimeNotebookSession): 'python' | 'r' | 'jupyter' {
  for (const candidate of [session.kernelName, session.kernelDisplayName]) {
    const iconKind = normalizedKernelIconKind(candidate)
    if (iconKind) return iconKind
  }
  return 'jupyter'
}

function RuntimeKernelIcon({
  kind
}: {
  kind: ReturnType<typeof runtimeKernelIconKind>
}): React.JSX.Element {
  useUiLanguage()
  if (kind === 'python') return <PythonIcon sx={{ fontSize: 22 }} />
  if (kind === 'r') return <RIcon sx={{ fontSize: 22 }} />
  return <NotebookIcon sx={{ fontSize: 22 }} />
}

const RuntimeNotebookSessionRow = memo(function RuntimeNotebookSessionRow({
  session,
  sessionIsCurrent,
  closing,
  onOpenNotebook,
  onStopNotebookKernel
}: {
  session: RuntimeNotebookSession
  sessionIsCurrent: boolean
  closing: boolean
  onOpenNotebook?: (notebookPath: string) => void
  onStopNotebookKernel: (notebookPath: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const notebookName = fileName(session.notebookPath)
  const kernelIconKind = runtimeKernelIconKind(session)
  return (
    <ListItemButton
      data-phi-animated-row="true"
      data-phi-runtime-sidebar-kernel="true"
      disabled={!sessionIsCurrent}
      onClick={sessionIsCurrent ? () => onOpenNotebook?.(session.notebookPath) : undefined}
      sx={{
        alignItems: 'flex-start',
        mx: 0.75,
        pl: 0.25,
        pr: 1.25,
        py: 1,
        borderRadius: 1.5,
        backgroundColor: 'transparent !important',
        '&:hover': {
          backgroundColor: (theme) => `${alpha(theme.palette.primary.main, 0.06)} !important`
        },
        '&.Mui-disabled': {
          opacity: 1
        },
        '&:hover .runtime-sidebar-row-actions, &:focus-within .runtime-sidebar-row-actions, &.Mui-focusVisible .runtime-sidebar-row-actions':
          {
            opacity: 1,
            pointerEvents: 'auto',
            visibility: 'visible'
          },
        '&:hover .runtime-sidebar-row-actions .MuiIconButton-root, &:focus-within .runtime-sidebar-row-actions .MuiIconButton-root, &.Mui-focusVisible .runtime-sidebar-row-actions .MuiIconButton-root':
          {
            bgcolor: 'transparent'
          },
        '& .runtime-sidebar-row-actions .MuiIconButton-root:hover': {
          bgcolor: 'action.hover'
        }
      }}
    >
      <Box
        sx={{
          width: 34,
          height: 34,
          mr: 1.25,
          borderRadius: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          bgcolor: (theme) =>
            theme.palette.mode === 'dark'
              ? alpha(theme.palette.common.white, 0.08)
              : alpha(theme.palette.primary.main, 0.06),
          flexShrink: 0
        }}
        data-phi-runtime-sidebar-kernel-icon={kernelIconKind}
      >
        <RuntimeKernelIcon kind={kernelIconKind} />
      </Box>
      <ListItemText
        primary={notebookName}
        secondary={[
          session.projectCwd ? fileName(session.projectCwd) : '',
          kernelLabel(session),
          sessionIsCurrent ? '' : runtimeUi.switchProjectToOpenNotebook
        ]
          .filter(Boolean)
          .join(' · ')}
        slotProps={{
          primary: {
            noWrap: true,
            sx: { fontSize: '0.9rem', fontWeight: 650 }
          },
          secondary: {
            sx: {
              fontSize: '0.8rem',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden'
            }
          }
        }}
      />
      {sessionIsCurrent ? (
        <Stack
          className="runtime-sidebar-row-actions"
          direction="row"
          spacing={0.25}
          sx={{ ...runtimeSidebarHoverActionSx, ml: 0.75, flexShrink: 0 }}
        >
          <Tooltip title={runtimeUi.stopKernel}>
            <span>
              <IconButton
                size="small"
                aria-label={runtimeUi.stopValueKernel(notebookName)}
                data-phi-runtime-sidebar-kernel-close="true"
                data-phi-runtime-sidebar-kernel-close-state={closing ? 'closing' : 'ready'}
                disabled={closing}
                onClick={(event) => {
                  event.stopPropagation()
                  onStopNotebookKernel(session.notebookPath)
                }}
                sx={{
                  color: closing ? 'text.disabled' : 'error.main'
                }}
              >
                <StopIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      ) : null}
    </ListItemButton>
  )
})

export const RuntimeSidebarSection = memo(function RuntimeSidebarSection({
  projectCwd,
  runtimeStatus,
  currentCanonicalCwd,
  groupLabel,
  groupKind,
  isCurrent = true,
  isLoading = false,
  onOpenNotebook,
  closingNotebookPath = null,
  onRefresh,
  onStartJupyter,
  onOpenStartLog,
  hasStartLog = false,
  onStopJupyter,
  onStopNotebookKernel
}: Omit<
  RuntimeSidebarProps,
  'additionalRuntimeStatuses' | 'currentRuntimeKind' | 'currentServerLabel' | 'startLogCwds'
> & {
  isCurrent?: boolean
  groupLabel: string
  groupKind: 'local' | 'ssh'
  hasStartLog?: boolean
}): React.JSX.Element {
  useUiLanguage()
  const server = runtimeStatus?.server ?? null
  const notebooks = runtimeStatus?.notebooks ?? null
  const notebookSessions = useMemo(
    () => (notebooks?.sessions ?? []).filter(isListedNotebookKernel),
    [notebooks]
  )
  const actionBusy = isLoading
  const showStopServerAction = Boolean(
    server &&
    [
      'ready',
      'starting',
      'preparing_environment',
      'allocating_ports',
      'starting_lease',
      'probing_through_tunnel',
      'stopping',
      'cleaning',
      'reconciling'
    ].includes(server.state)
  )
  const showAbandonCleanupAction = Boolean(server?.state === 'error' && server.canAbandonCleanup)
  const canStart = Boolean(projectCwd) && !showStopServerAction
  const canStop = Boolean(projectCwd) && showStopServerAction
  const showStartLog = Boolean(server?.runtimeKind === 'ssh' && onOpenStartLog && hasStartLog)
  const serverPort = groupKind === 'ssh' ? server?.remotePort : server?.port
  const title = serverPort !== undefined ? `${groupLabel} · ${serverPort}` : groupLabel

  return (
    <Accordion
      disableGutters
      elevation={0}
      defaultExpanded
      data-phi-runtime-accordion="true"
      data-phi-runtime-sidebar-server="true"
      data-phi-runtime-sidebar-server-cwd={projectCwd}
      sx={{
        position: 'relative',
        m: '0 !important',
        border: '0 !important',
        borderRadius: '0 !important',
        bgcolor: 'transparent',
        boxShadow: 'none !important',
        '&:before': { display: 'none' },
        '&.Mui-expanded': { m: '0 !important' },
        '&:has([data-phi-runtime-summary]:hover) [data-phi-runtime-sidebar-server-actions], &:has([data-phi-runtime-summary]:focus-visible) [data-phi-runtime-sidebar-server-actions], & [data-phi-runtime-sidebar-server-actions]:hover, & [data-phi-runtime-sidebar-server-actions]:focus-within':
          {
            opacity: 1,
            pointerEvents: 'auto',
            visibility: 'visible'
          }
      }}
    >
      <AccordionSummary
        expandIcon={<PhiIcons.action.expand sx={{ fontSize: 18 }} />}
        data-phi-animated-row="true"
        data-phi-runtime-summary="true"
        sx={{
          width: 'calc(100% - 12px)',
          mx: 0.75,
          px: 0.75,
          py: 0,
          height: 64,
          borderRadius: 1.5,
          border: 0,
          minHeight: 64,
          '&.Mui-expanded': { minHeight: 64 },
          '& .MuiAccordionSummary-content, & .MuiAccordionSummary-content.Mui-expanded': {
            my: '0 !important',
            minWidth: 0,
            pr: 5,
            alignItems: 'center'
          },
          '&:hover': { bgcolor: (theme) => alpha(theme.palette.primary.main, 0.06) }
        }}
      >
        <RuntimeServerBadge kind={groupKind} label={groupLabel} />
        <ListItemText
          primary={
            <Stack
              component="span"
              direction="row"
              spacing={0.75}
              sx={{ minWidth: 0, alignItems: 'center' }}
            >
              <Typography component="span" noWrap sx={{ minWidth: 0, fontWeight: 700 }}>
                {title}
              </Typography>
              <Box
                component="span"
                title={jupyterServerMessage(server)}
                sx={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  bgcolor: stateColor(server?.state ?? 'stopped'),
                  flexShrink: 0
                }}
              />
            </Stack>
          }
          slotProps={{
            primary: { component: 'div' }
          }}
        />
      </AccordionSummary>
      <Stack
        className="runtime-sidebar-row-actions"
        data-phi-runtime-sidebar-server-actions="true"
        direction="row"
        spacing={0.25}
        sx={{
          ...runtimeSidebarHoverActionSx,
          position: 'absolute',
          top: 18,
          right: 34,
          zIndex: 1
        }}
      >
        {showStopServerAction ? (
          <Tooltip title={runtimeUi.stopJupyterServer}>
            <span>
              <IconButton
                size="small"
                aria-label={runtimeUi.stopJupyterServer}
                disabled={!canStop || (actionBusy && server?.runtimeKind !== 'ssh')}
                onClick={(event) => {
                  event.stopPropagation()
                  onStopJupyter(projectCwd)
                }}
                sx={{
                  color: canStop ? 'error.main' : 'text.disabled'
                }}
              >
                <StopIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        ) : (
          <Tooltip title={runtimeUi.startJupyterServer}>
            <span>
              <IconButton
                size="small"
                aria-label={runtimeUi.startJupyterServer}
                disabled={!canStart || actionBusy}
                onClick={(event) => {
                  event.stopPropagation()
                  onStartJupyter(projectCwd)
                }}
                sx={{
                  color: canStart ? 'primary.main' : 'text.disabled'
                }}
              >
                <RunIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        )}
      </Stack>

      <AccordionDetails sx={{ px: 0, pt: 0, pb: 1 }}>
        {showStartLog || showAbandonCleanupAction ? (
          <Box sx={{ px: 1.5, pb: 0.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              {showStartLog && server && onOpenStartLog ? (
                <Link
                  component="button"
                  type="button"
                  underline="hover"
                  data-phi-runtime-start-log
                  onClick={() => onOpenStartLog(server.projectCwd)}
                  sx={{ fontSize: '0.78rem' }}
                >
                  {runtimeUi.viewStartupLog}
                </Link>
              ) : null}
              {showAbandonCleanupAction ? (
                <Link
                  component="button"
                  type="button"
                  underline="hover"
                  color="error"
                  aria-label={runtimeUi.discardUnconfirmedLocalStateForRemoteJupyter}
                  onClick={() => onStopJupyter(projectCwd, { abandonUnconfirmed: true })}
                  sx={{ fontSize: '0.78rem' }}
                >
                  {runtimeUi.discardLocalStateServerStateIsStillUnconfirmed}
                </Link>
              ) : null}
            </Stack>
          </Box>
        ) : null}
        <List disablePadding>
          <>
            <Box
              data-phi-animated-row="true"
              data-phi-runtime-notebook-header="true"
              sx={{
                pl: 1,
                pr: 2,
                pt: 0.5,
                pb: 0.75,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1
              }}
            >
              <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 800 }}>
                {runtimeUi.notebooks}
              </Typography>
              <Tooltip title={runtimeUi.refreshJupyterAndNotebooks}>
                <span>
                  <IconButton
                    size="small"
                    aria-label={runtimeUi.refreshJupyterAndNotebooks}
                    disabled={!projectCwd || actionBusy}
                    onClick={onRefresh}
                  >
                    <RefreshIcon size={17} />
                  </IconButton>
                </span>
              </Tooltip>
            </Box>

            {notebookSessions.length > 0 ? (
              notebookSessions.map((session) => {
                const sessionIsCurrent =
                  isCurrent &&
                  (groupKind !== 'ssh' ||
                    !currentCanonicalCwd ||
                    session.projectCwd === currentCanonicalCwd ||
                    session.projectCwd === projectCwd)
                return (
                  <RuntimeNotebookSessionRow
                    key={`${session.projectCwd}:${session.notebookPath}`}
                    session={session}
                    sessionIsCurrent={sessionIsCurrent}
                    closing={closingNotebookPath === session.notebookPath}
                    onOpenNotebook={onOpenNotebook}
                    onStopNotebookKernel={onStopNotebookKernel}
                  />
                )
              })
            ) : (
              <Box
                data-phi-animated-row="true"
                data-phi-runtime-sidebar-empty-kernels="true"
                sx={{ px: 2, py: 2, color: 'text.secondary' }}
              >
                <Typography variant="body2">{runtimeUi.noConnectedNotebooks}</Typography>
              </Box>
            )}
          </>
        </List>
      </AccordionDetails>
    </Accordion>
  )
})

export const RuntimeSidebar = memo(function RuntimeSidebar(
  props: RuntimeSidebarProps
): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const listRef = useRef<HTMLDivElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(listRef, {
    contentRef: listTrackRef,
    resetKey: props.projectCwd
  })
  const startLogCwdSet = useMemo(
    () => (props.startLogCwds?.length ? new Set(props.startLogCwds) : null),
    [props.startLogCwds]
  )
  const groups = useMemo(() => {
    void uiLanguage
    return groupRuntimeStatuses({
      projectCwd: props.projectCwd,
      runtimeStatus: props.runtimeStatus,
      currentRuntimeKind: props.currentRuntimeKind,
      currentServerLabel: props.currentServerLabel,
      currentCanonicalCwd: props.currentCanonicalCwd,
      additionalRuntimeStatuses: props.additionalRuntimeStatuses,
      localLabel: runtimeUi.local,
      remoteFallbackLabel: runtimeUi.sSHServer
    })
  }, [
    props.additionalRuntimeStatuses,
    props.currentCanonicalCwd,
    props.currentRuntimeKind,
    props.currentServerLabel,
    props.projectCwd,
    props.runtimeStatus,
    uiLanguage
  ])
  return (
    <Box className="app-sidebar-surface" sx={runtimeSidebarSurfaceSx}>
      <Box
        sx={{ height: 36, mb: 1, px: 1.5, display: 'flex', alignItems: 'center', flexShrink: 0 }}
      >
        <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 700 }}>
          {runtimeUi.jupyter}
        </Typography>
      </Box>
      <Box
        ref={listRef}
        data-phi-animated-list="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflowX: 'hidden',
          overflowY: 'auto',
          ...ANIMATED_LIST_VIEWPORT_SX
        }}
      >
        <Box ref={listTrackRef}>
          {groups.map((group, groupIndex) => (
            <Box
              key={group.key}
              role="group"
              aria-label={group.label}
              data-phi-runtime-group-kind={group.kind}
              data-phi-runtime-group-label={group.label}
              sx={{ flexShrink: 0 }}
            >
              {group.entries.map((entry, entryIndex) => {
                const serverCwd = entry.runtimeStatus?.server.projectCwd
                const hasStartLog = Boolean(serverCwd && startLogCwdSet?.has(serverCwd))
                return (
                  <Box key={entry.projectCwd}>
                    <RuntimeSidebarSection
                      projectCwd={entry.projectCwd}
                      runtimeStatus={entry.runtimeStatus}
                      currentCanonicalCwd={props.currentCanonicalCwd}
                      groupLabel={group.label}
                      groupKind={group.kind}
                      isLoading={entry.current ? props.isLoading : false}
                      isCurrent={entry.current}
                      closingNotebookPath={props.closingNotebookPath}
                      onOpenNotebook={props.onOpenNotebook}
                      onRefresh={props.onRefresh}
                      onStartJupyter={props.onStartJupyter}
                      onOpenStartLog={props.onOpenStartLog}
                      hasStartLog={hasStartLog}
                      onStopJupyter={props.onStopJupyter}
                      onStopNotebookKernel={props.onStopNotebookKernel}
                    />
                    {entryIndex < group.entries.length - 1 || groupIndex < groups.length - 1 ? (
                      <Divider data-phi-runtime-service-divider sx={{ mx: 1.5, my: 1.25 }} />
                    ) : null}
                  </Box>
                )
              })}
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  )
})

function kernelLabel(session: RuntimeNotebookSession): string {
  return session.kernelDisplayName ?? session.kernelName ?? 'Kernel'
}
