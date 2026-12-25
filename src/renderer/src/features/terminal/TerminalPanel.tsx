import { terminalUi } from './lib/terminalUi'
import { useUiLanguage } from '../../lib/i18n'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Box, Menu, MenuItem, Typography, useTheme } from '@mui/material'
import '@xterm/xterm/css/xterm.css'

import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalRendererBridge
} from '../../../../shared/terminalTypes'
import type { Project } from '../../lib/projectTypes'
import { TerminalAssistPanel } from './components/TerminalAssistPanel'
import { TerminalPastePreview } from './components/TerminalPastePreview'
import { TerminalStatusPane, type TerminalStatusKind } from './components/TerminalStatusPane'
import { TerminalTitleBar } from './components/TerminalTitleBar'
import { useTerminalDraft } from './hooks/useTerminalDraft'
import { useTerminalWorkspace } from './hooks/useTerminalWorkspace'
import { isTerminalBridgeAvailable } from './lib/terminalBridge'
import { isTerminalInputWithinLimit } from './lib/terminalInput'
import { createTerminalTheme } from './lib/terminalTheme'

const RESIZE_THROTTLE_MS = 50

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value))
}

function estimatedTerminalSize(element: HTMLElement | null): { cols: number; rows: number } {
  if (!element) return { cols: 80, rows: 24 }
  const width = Math.max(0, element.clientWidth - 24)
  const height = Math.max(0, element.clientHeight - 24)
  return {
    cols: clamp(Math.floor(width / 7.85), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
    rows: clamp(Math.floor(height / 16.25), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS)
  }
}

interface PanelStatus {
  kind: TerminalStatusKind
  compact: boolean
  exitCode?: number
  message?: string
}

export interface TerminalPanelProps {
  bridge: unknown
  projects: readonly Project[]
  /** Maximize/close controls supplied by the workspace workbench slot. */
  headerActions?: ReactNode
  translucent?: boolean
  requestedInput?: { id: string; text: string } | null
  onRequestedInputHandled?: (id: string) => void
}

interface AvailableTerminalPanelProps extends Omit<TerminalPanelProps, 'bridge'> {
  bridge: TerminalRendererBridge
}

const noop = (): void => undefined

function UnavailableTerminalPanel(
  props: Pick<TerminalPanelProps, 'headerActions' | 'translucent'>
): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const surfaceBackground = props.translucent ? 'rgba(0, 0, 0, 0)' : theme.palette.background.paper
  const terminalTheme = createTerminalTheme(
    theme.palette.mode,
    surfaceBackground,
    theme.palette.background.paper
  )

  return (
    <Box
      data-phi-terminal-panel="true"
      sx={{
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        bgcolor: terminalTheme.background
      }}
    >
      <TerminalTitleBar
        terminals={[]}
        activeTerminalId={null}
        projectName="Phi"
        headerActions={props.headerActions}
        canCreate={false}
        busy={false}
        onSelect={noop}
        onCreate={noop}
        onOpenAssist={noop}
        onExplainSelection={noop}
        onEnd={noop}
        onEndAll={noop}
      />
      <Box sx={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center' }}>
        <TerminalStatusPane kind="unavailable" />
      </Box>
    </Box>
  )
}

const TerminalPanel = memo(function TerminalPanel(props: TerminalPanelProps): React.JSX.Element {
  useUiLanguage()
  if (!isTerminalBridgeAvailable(props.bridge)) {
    return (
      <UnavailableTerminalPanel
        headerActions={props.headerActions}
        translucent={props.translucent}
      />
    )
  }

  return (
    <AvailableTerminalPanel
      bridge={props.bridge}
      projects={props.projects}
      headerActions={props.headerActions}
      translucent={props.translucent}
      requestedInput={props.requestedInput}
      onRequestedInputHandled={props.onRequestedInputHandled}
    />
  )
})

export default TerminalPanel

function AvailableTerminalPanel(props: AvailableTerminalPanelProps): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const { requestedInput, onRequestedInputHandled } = props
  const workspace = useTerminalWorkspace(props.bridge, props.projects)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const requestedInputIdRef = useRef<string | null>(null)
  const [pendingPaste, setPendingPaste] = useState<{
    terminalId: string
    text: string
  } | null>(null)
  const [pasteBusy, setPasteBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [, setInteractionVersion] = useState(0)
  const [contextMenu, setContextMenu] = useState<{
    terminalId: string | null
    mouseX: number
    mouseY: number
    selection: string
  } | null>(null)
  const activeId = workspace.activeTerminal?.terminalId ?? null
  const activeView = activeId ? workspace.controller.getTerminalView(activeId) : null
  const terminalDraftScope = useMemo(
    () =>
      workspace.initialized && !workspace.snapshot.pending
        ? {
            workspaceKey: workspace.snapshot.workspaceKey,
            terminalIds: workspace.snapshot.terminals.map((terminal) => terminal.terminalId)
          }
        : undefined,
    [
      workspace.initialized,
      workspace.snapshot.pending,
      workspace.snapshot.terminals,
      workspace.snapshot.workspaceKey
    ]
  )
  const terminalDraft = useTerminalDraft(props.bridge, activeId, terminalDraftScope)
  const ensureWorkspace = workspace.ensure
  const workspaceReady = workspace.ready
  const workspaceTarget = workspace.target
  const surfaceBackground = props.translucent ? 'rgba(0, 0, 0, 0)' : theme.palette.background.paper
  const terminalTheme = useMemo(
    () =>
      createTerminalTheme(theme.palette.mode, surfaceBackground, theme.palette.background.paper),
    [theme.palette.mode, surfaceBackground, theme.palette.background.paper]
  )
  const activeSelection = activeView?.getSelection() ?? ''
  const currentLineDirty = activeView?.isCurrentLineDirty() ?? false

  useEffect(() => {
    if (!activeView) return undefined
    return activeView.subscribeInteraction(() => setInteractionVersion((version) => version + 1))
  }, [activeView])

  useEffect(() => {
    if (workspaceTarget === 'remote' || !workspaceReady) return
    void ensureWorkspace(estimatedTerminalSize(viewportRef.current))
  }, [ensureWorkspace, workspaceReady, workspaceTarget])

  useEffect(() => {
    if (
      !requestedInput ||
      !activeId ||
      !activeView ||
      workspace.activeTerminal?.state !== 'open' ||
      requestedInputIdRef.current === requestedInput.id
    ) {
      return
    }
    requestedInputIdRef.current = requestedInput.id
    void workspace.controller
      .submitPaste(activeId, requestedInput.text)
      .then((result) => {
        if (!result.ok) setNotice(result.message)
        else activeView.focus()
      })
      .finally(() => onRequestedInputHandled?.(requestedInput.id))
  }, [
    activeId,
    activeView,
    onRequestedInputHandled,
    requestedInput,
    workspace.activeTerminal?.state,
    workspace.controller
  ])

  const activeTerminalStateRef = useRef(workspace.activeTerminal?.state)
  useEffect(() => {
    activeTerminalStateRef.current = workspace.activeTerminal?.state
  }, [workspace.activeTerminal?.state])

  useEffect(() => {
    const container = viewportRef.current
    if (!container || !activeView || !activeId) return

    if (activeView.host.parentElement !== container) container.appendChild(activeView.host)
    activeView.setTheme(terminalTheme)
    activeView.setPasteHandler((text) => setPendingPaste({ terminalId: activeId, text }))

    let resizeTimer: number | null = null
    const fit = (): void => {
      resizeTimer = null
      void activeView.fitAndResize()
    }
    const scheduleFit = (): void => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(fit, RESIZE_THROTTLE_MS)
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleFit)
    observer?.observe(container)
    window.addEventListener('resize', scheduleFit)
    const frame = window.requestAnimationFrame(() => {
      fit()
      if (activeTerminalStateRef.current === 'open') activeView.focus()
    })

    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleFit)
      if (resizeTimer !== null) window.clearTimeout(resizeTimer)
      // Send the trailing dimensions before the persistent host is detached.
      void activeView.fitAndResize()
      activeView.setPasteHandler(null)
      if (activeView.host.parentElement === container) container.removeChild(activeView.host)
    }
  }, [activeId, activeView, terminalTheme])

  useEffect(() => {
    if (!activeView || workspace.activeTerminal?.state !== 'open') return
    const frame = window.requestAnimationFrame(() => {
      activeView.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeView, workspace.activeTerminal?.state])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 3_000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const createTerminal = (): void => {
    void workspace.create(estimatedTerminalSize(viewportRef.current))
  }
  const visiblePaste = pendingPaste?.terminalId === activeId ? pendingPaste : null
  const cancelPaste = (): void => {
    if (visiblePaste) workspace.controller.discardPaste(visiblePaste.terminalId)
    setPendingPaste(null)
  }
  const sendPaste = (): void => {
    if (!visiblePaste || pasteBusy) return
    if (!isTerminalInputWithinLimit(visiblePaste.text)) {
      workspace.controller.discardPaste(visiblePaste.terminalId)
      setPendingPaste(null)
      setNotice(terminalUi.pasteExceeds64KiBAndWasNotSent)
      return
    }
    setPasteBusy(true)
    void workspace.controller
      .submitPaste(visiblePaste.terminalId, visiblePaste.text)
      .then((result) => {
        if (!result.ok) setNotice(result.message)
        setPendingPaste(null)
      })
      .finally(() => setPasteBusy(false))
  }
  const openAssist = (): void => {
    if (!activeId || !workspace.activeTerminal) return
    if (visiblePaste) cancelPaste()
    terminalDraft.open({
      terminalId: activeId,
      workspaceKey: workspace.activeTerminal.workspaceKey,
      kind: 'command'
    })
  }
  const explainSelection = (selection = activeSelection): void => {
    if (!activeId || !workspace.activeTerminal || !selection) return
    if (visiblePaste) cancelPaste()
    terminalDraft.open({
      terminalId: activeId,
      workspaceKey: workspace.activeTerminal.workspaceKey,
      kind: 'explain',
      selection
    })
  }
  const assistVisible = Boolean(terminalDraft.state?.open && activeId)
  const submitDraft = (source: string): void => {
    const targetView = activeView
    if (!targetView) return
    void terminalDraft
      .submit(source, targetView.terminal.modes.bracketedPasteMode)
      .then((submitted) => {
        if (submitted) targetView.markCurrentLineClean()
      })
  }
  const copyDraft = (source: string): void => {
    void navigator.clipboard
      .writeText(source)
      .catch(() => setNotice(terminalUi.unableToCopyToClipboard))
  }

  let status: PanelStatus | null = null
  const error = workspace.snapshot.error
  useEffect(() => {
    if (
      activeId &&
      error &&
      error.code !== 'limit_reached' &&
      error.code !== 'unsupported_platform'
    ) {
      const timer = window.setTimeout(() => setNotice(error.message), 0)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [activeId, error])

  if (workspace.target === 'remote') {
    status = { kind: 'remote', compact: false }
  } else if (
    !workspace.ready ||
    !workspace.initialized ||
    (!workspace.activeTerminal && workspace.snapshot.pending)
  ) {
    status = { kind: 'starting', compact: false }
  } else if (error?.code === 'unsupported_platform') {
    status = { kind: 'unsupported', compact: Boolean(workspace.activeTerminal) }
  } else if (error?.code === 'limit_reached') {
    status = { kind: 'limit', compact: Boolean(workspace.activeTerminal) }
  } else if (workspace.activeTerminal?.state === 'starting') {
    status = { kind: 'starting', compact: false }
  } else if (workspace.activeTerminal?.state === 'exited') {
    status = {
      kind: 'exited',
      compact: true,
      exitCode: workspace.activeTerminal.exitCode,
      ...(workspace.activeTerminal.host === 'ssh'
        ? { message: terminalUi.disconnectedYouCanReopenTheTerminal }
        : {})
    }
  } else if (workspace.activeTerminal?.state === 'failed') {
    status = {
      kind: 'failed',
      compact: true,
      message: workspace.activeTerminal.message || error?.message
    }
  } else if (!workspace.activeTerminal && error) {
    status = { kind: 'failed', compact: false, message: error.message }
  } else if (!workspace.activeTerminal && !workspace.snapshot.pending) {
    status = { kind: 'failed', compact: false, message: terminalUi.noTerminalOpen }
  }

  const canCreate =
    workspace.target !== 'remote' &&
    workspace.ready &&
    error?.code !== 'limit_reached' &&
    error?.code !== 'unsupported_platform'
  return (
    <Box
      data-phi-terminal-panel="true"
      aria-busy={
        workspace.snapshot.pending ||
        pasteBusy ||
        terminalDraft.state?.phase === 'generating' ||
        terminalDraft.state?.submitting
      }
      sx={{
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        overflow: 'hidden'
      }}
    >
      <Box
        sx={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          // The workbench slot already draws the border and rounded corners.
          bgcolor: terminalTheme.background
        }}
      >
        <TerminalTitleBar
          terminals={workspace.snapshot.terminals}
          activeTerminalId={activeId}
          projectName={workspace.projectName}
          initialDirectory={workspace.initialDirectory}
          headerActions={props.headerActions}
          canCreate={canCreate}
          busy={workspace.snapshot.pending}
          canExplainSelection={Boolean(activeSelection)}
          onSelect={workspace.select}
          onCreate={createTerminal}
          onOpenAssist={openAssist}
          onExplainSelection={() => explainSelection()}
          onEnd={(terminalId) => void workspace.close(terminalId)}
          onEndAll={() => void workspace.closeAll()}
        />

        <Box
          sx={{
            position: 'relative',
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column'
          }}
        >
          <Box
            ref={viewportRef}
            data-phi-terminal-viewport="true"
            onContextMenu={(event) => {
              event.preventDefault()
              setContextMenu({
                terminalId: activeId,
                mouseX: event.clientX + 2,
                mouseY: event.clientY - 6,
                selection: activeView?.getSelection() ?? ''
              })
            }}
            sx={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              p: 1.5,
              overflow: 'hidden',
              bgcolor: terminalTheme.background,
              WebkitAppRegion: 'no-drag',
              '& .phi-terminal-host, & .xterm': { width: '100%', height: '100%' },
              // xterm.css hard-codes `.xterm .xterm-viewport { background-color: #000; overflow-y: scroll; }`
              // with (0,2,0) specificity. Because TerminalPanel (and xterm.css) can be lazy-loaded after
              // Emotion's style tags, match `.xterm .xterm-viewport` here ((0,3,0)) so the strip below
              // the last fitted row always uses the active terminal background instead of black.
              '& .xterm .xterm-viewport': {
                overflowY: 'auto',
                backgroundColor: terminalTheme.background
              },
              '& .xterm .xterm-viewport::-webkit-scrollbar': { width: 0, display: 'none' },
              // xterm 6 renders a 14px square VS Code custom scrollbar; slim and round it to match Phi.
              '& .xterm .xterm-scrollable-element > .scrollbar.vertical': {
                width: '8px !important',
                right: '0px !important'
              },
              '& .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider': {
                width: '5px !important',
                left: 'auto !important',
                right: '1px !important',
                borderRadius: '999px'
              },
              '& .xterm .xterm-scrollable-element > .scrollbar.vertical:hover > .slider, & .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider.active':
                {
                  width: '6px !important'
                }
            }}
          />

          {workspace.activeTerminal?.message && workspace.activeTerminal.state === 'open' ? (
            <Typography
              role="status"
              variant="caption"
              sx={{ px: 1.5, pb: 1, color: 'text.secondary', opacity: 0.78 }}
            >
              {workspace.activeTerminal.message}
            </Typography>
          ) : null}

          {status ? (
            <Box
              sx={
                status.compact
                  ? { flexShrink: 0 }
                  : {
                      position: 'absolute',
                      inset: 0,
                      display: 'flex',
                      alignItems: 'center',
                      bgcolor: terminalTheme.background
                    }
              }
            >
              <TerminalStatusPane
                kind={status.kind}
                compact={status.compact}
                exitCode={status.exitCode}
                message={status.message}
                terminalCount={workspace.snapshot.terminals.length}
              />
            </Box>
          ) : null}

          {assistVisible && terminalDraft.state && workspace.activeTerminal ? (
            <TerminalAssistPanel
              state={terminalDraft.state}
              targetLabel={workspace.activeTerminal.title}
              targetOpen={workspace.activeTerminal.state === 'open'}
              currentLineDirty={currentLineDirty}
              generationBusy={terminalDraft.generationBusy}
              onRequestChange={terminalDraft.setRequest}
              onSelectionChange={terminalDraft.setSelection}
              onCommandChange={terminalDraft.setCommand}
              onInputChange={terminalDraft.setInputValue}
              onReadyForDirtyLineChange={terminalDraft.setReadyForDirtyLine}
              onGenerate={() => void terminalDraft.generate()}
              onCancelGeneration={() => void terminalDraft.cancelGeneration()}
              onCopy={copyDraft}
              onSend={submitDraft}
              onClose={terminalDraft.close}
            />
          ) : visiblePaste ? (
            <TerminalPastePreview
              text={visiblePaste.text}
              busy={pasteBusy}
              onSend={sendPaste}
              onCancel={cancelPaste}
            />
          ) : null}

          {notice ? (
            <Box
              role="alert"
              sx={{
                position: 'absolute',
                left: 12,
                right: 12,
                bottom: assistVisible || visiblePaste ? 128 : 12,
                px: 1.25,
                py: 0.75,
                borderRadius: 1,
                bgcolor: 'background.paper',
                color: 'text.primary',
                boxShadow: 4,
                fontSize: 12,
                textAlign: 'center'
              }}
            >
              {notice}
            </Box>
          ) : null}

          <Menu
            open={Boolean(contextMenu && contextMenu.terminalId === activeId)}
            onClose={() => setContextMenu(null)}
            anchorReference="anchorPosition"
            anchorPosition={
              contextMenu ? { top: contextMenu.mouseY, left: contextMenu.mouseX } : undefined
            }
            slotProps={{ list: { 'aria-label': terminalUi.terminalContextMenu } }}
          >
            <MenuItem
              disabled={!contextMenu?.selection}
              onClick={() => {
                const selection = contextMenu?.selection ?? ''
                setContextMenu(null)
                explainSelection(selection)
              }}
            >
              {terminalUi.askAgentToExplain}
            </MenuItem>
          </Menu>
        </Box>
      </Box>
    </Box>
  )
}
