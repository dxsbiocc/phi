import { analysisCopy } from '../lib/analysisUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { formatUserFacingError } from '../../../lib/userFacingError'
import * as ReactModule from 'react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode
} from 'react'
import { Box, IconButton, Menu, MenuItem, Tooltip, Typography } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import { GoCircleSlash, GoDownload, GoEye, GoSync, GoZoomIn, GoZoomOut } from 'react-icons/go'
import { changeset, type View } from 'vega'
import type { EmbedOptions, VisualizationSpec } from 'vega-embed'
import { Handler } from 'vega-tooltip'
import type { JsonObject } from '../../../../../shared/notebookDocument'
import NotebookPreOutput from './NotebookPreOutput'
import {
  isJsonObject,
  type NotebookMimeMetadata,
  prettyJson,
  vegaMode,
  zoomNumericDomain
} from './notebookOutputUtils'

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

function containerWidth(spec: JsonObject): JsonObject[string] | undefined {
  if (spec.width !== undefined) return spec.width
  return isJsonObject(spec.spec) ? containerWidth(spec.spec) : undefined
}

function usesContainerWidth(spec: JsonObject): boolean {
  return containerWidth(spec) === 'container'
}

const zoomInFactor = 1 / 1.4
const zoomOutFactor = 1.4

function numericDomain(domain: unknown): number[] {
  if (!Array.isArray(domain)) return []
  return domain.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
}

function selectionPrefix(view: View): string | null {
  const signals = view.getState().signals ?? {}
  const name = Object.keys(signals).find((item) => item.endsWith('_tuple_fields'))
  return name ? name.slice(0, -'_tuple_fields'.length) : null
}

function zoomChartView(view: View, factor: number): void {
  const xScale = view.scale('x') as { domain?: () => unknown } | null
  const yScale = view.scale('y') as { domain?: () => unknown } | null
  const xNext = zoomNumericDomain(numericDomain(xScale?.domain?.()), factor)
  const yNext = zoomNumericDomain(numericDomain(yScale?.domain?.()), factor)
  if (!xNext && !yNext) return

  const prefix = selectionPrefix(view)
  if (prefix && xNext && yNext) {
    const fields = view.signal(`${prefix}_tuple_fields`)
    const store = `${prefix}_store`
    const existing = view.data(store)
    let change = changeset()
    if (Array.isArray(existing)) {
      for (const row of existing) change = change.remove(row)
    }
    view.change(store, change.insert({ unit: '', fields, values: [xNext, yNext] }))
    view.signal(`${prefix}_x`, xNext)
    view.signal(`${prefix}_y`, yNext)
  } else {
    const xMutable = xScale as { domain: (value?: unknown) => unknown } | null
    const yMutable = yScale as { domain: (value?: unknown) => unknown } | null
    if (xNext && xMutable?.domain) xMutable.domain(xNext)
    if (yNext && yMutable?.domain) yMutable.domain(yNext)
  }
  void view.runAsync()
}

function stopButtonMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.stopPropagation()
}

const ChartModeButton = safeMemo(function ChartModeButton({
  label,
  disabled,
  menu,
  onClick,
  children
}: {
  label: string
  disabled: boolean
  menu?: boolean
  onClick: MouseEventHandler<HTMLButtonElement>
  children: ReactNode
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Tooltip title={label}>
      <span>
        <IconButton
          type="button"
          size="small"
          disabled={disabled}
          aria-label={label}
          aria-haspopup={menu ? 'menu' : undefined}
          data-phi-notebook-output-vega-action={label}
          onMouseDown={stopButtonMouseDown}
          onClick={onClick}
          sx={{
            width: 32,
            height: 32,
            p: 0,
            borderRadius: 0.75,
            color: 'text.secondary',
            bgcolor: 'transparent',
            '&:hover': {
              bgcolor: (theme) => alpha(theme.palette.text.primary, 0.08)
            }
          }}
        >
          {children}
        </IconButton>
      </span>
    </Tooltip>
  )
})

export const NotebookVegaOutput = safeMemo(function NotebookVegaOutput({
  mime,
  metadata,
  spec
}: {
  mime: string
  metadata?: NotebookMimeMetadata
  spec: JsonObject
}): React.JSX.Element {
  useUiLanguage()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<View | null>(null)
  const initialStateRef = useRef<ReturnType<View['getState']> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isRendering, setIsRendering] = useState(true)
  const [downloadAnchorEl, setDownloadAnchorEl] = useState<HTMLButtonElement | null>(null)
  const [viewReady, setViewReady] = useState(false)
  const [tooltipEnabled, setTooltipEnabled] = useState(true)
  const downloadMenuOpen = downloadAnchorEl !== null
  const theme = useTheme()
  // Lazily serialize fallback JSON text ONLY when rendering actually fails, avoiding multi-MB
  // main-thread `JSON.stringify(spec, null, 2)` stalls on every healthy Vega/Vega-Lite mount.
  const specText = useMemo(() => (error ? prettyJson(spec) : ''), [error, spec])
  const shouldRemeasureContainer = useMemo(() => usesContainerWidth(spec), [spec])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined

    let cancelled = false
    let finalize: (() => void) | undefined
    let resizeObserver: ResizeObserver | undefined
    let resizeRafId: number | null = null
    viewRef.current = null
    initialStateRef.current = null
    setError(null)
    setIsRendering(true)
    setViewReady(false)

    void import('vega-embed')
      .then(async (module) => {
        if (cancelled) return
        const embed = module.default
        const embedOptions: EmbedOptions = {
          actions: false,
          mode: vegaMode(mime),
          renderer: 'canvas',
          tooltip: true,
          // The app page forbids eval. Vega's AST interpreter draws the chart
          // without compiling expressions through `new Function`.
          ast: true
        }
        if (theme.palette.mode === 'dark') {
          embedOptions.theme = 'dark'
        }
        if (metadata?.width) {
          embedOptions.width = metadata.width
        }
        if (metadata?.height) {
          embedOptions.height = metadata.height
        }
        const result = await embed(container, spec as unknown as VisualizationSpec, embedOptions)
        if (cancelled) {
          result.finalize()
          return
        }
        if (shouldRemeasureContainer && typeof ResizeObserver !== 'undefined') {
          let lastWidth = container.clientWidth
          resizeObserver = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width ?? 0
            if (width <= 0) {
              lastWidth = 0
              return
            }
            if (Math.round(width) === Math.round(lastWidth)) return
            lastWidth = width
            if (resizeRafId !== null) {
              window.cancelAnimationFrame(resizeRafId)
            }
            resizeRafId = window.requestAnimationFrame(() => {
              resizeRafId = null
              if (cancelled) return
              window.dispatchEvent(new Event('resize'))
              void result.view.resize().runAsync()
            })
          })
          resizeObserver.observe(container)
        }
        viewRef.current = result.view
        initialStateRef.current = result.view.getState()
        setTooltipEnabled(true)
        finalize = () => {
          if (resizeRafId !== null) {
            window.cancelAnimationFrame(resizeRafId)
            resizeRafId = null
          }
          resizeObserver?.disconnect()
          result.finalize()
        }
        setIsRendering(false)
        setViewReady(true)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setIsRendering(false)
        setError(formatUserFacingError(cause, analysisCopy.renderVegaFailed))
      })

    return () => {
      cancelled = true
      if (resizeRafId !== null) {
        window.cancelAnimationFrame(resizeRafId)
        resizeRafId = null
      }
      viewRef.current = null
      initialStateRef.current = null
      resizeObserver?.disconnect()
      finalize?.()
    }
  }, [metadata?.height, metadata?.width, mime, shouldRemeasureContainer, spec, theme.palette.mode])

  const resetChartZoom = useCallback((): void => {
    const view = viewRef.current
    const initialState = initialStateRef.current
    if (!view || !initialState) return
    const width = view.width()
    const height = view.height()
    view.setState(initialState)
    view.width(width).height(height).resize()
    void view.runAsync()
  }, [])

  const handleZoomIn = useCallback((): void => {
    const view = viewRef.current
    if (view) zoomChartView(view, zoomInFactor)
  }, [])

  const handleZoomOut = useCallback((): void => {
    const view = viewRef.current
    if (view) zoomChartView(view, zoomOutFactor)
  }, [])

  const toggleChartTooltip = useCallback((): void => {
    const view = viewRef.current
    if (!view) return
    setTooltipEnabled((prev) => {
      const next = !prev
      view.tooltip(next ? new Handler().call : () => undefined)
      return next
    })
  }, [])

  const exportChart = useCallback((format: 'png' | 'svg'): void => {
    setDownloadAnchorEl(null)
    const view = viewRef.current
    if (!view) return
    void view
      .toImageURL(format, format === 'png' ? 2 : 1)
      .then((url) => {
        const link = document.createElement('a')
        link.href = url
        link.download = `notebook-chart.${format}`
        document.body.appendChild(link)
        link.click()
        link.remove()
      })
      .catch((cause: unknown) => {
        console.error('Failed to export notebook chart:', cause)
      })
  }, [])

  const handleOpenDownloadMenu = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    setDownloadAnchorEl(event.currentTarget)
  }, [])

  const handleCloseDownloadMenu = useCallback((): void => {
    setDownloadAnchorEl(null)
  }, [])

  return (
    <Box
      data-phi-notebook-output-kind={mime}
      data-phi-notebook-output-vega="true"
      data-phi-notebook-output-width={metadata?.width}
      data-phi-notebook-output-height={metadata?.height}
      sx={{
        overflow: 'hidden',
        position: 'relative',
        bgcolor: 'transparent',
        '&:hover .notebook-chart-hover-actions, &:focus-within .notebook-chart-hover-actions': {
          opacity: 1,
          pointerEvents: 'auto'
        }
      }}
    >
      <Box
        data-phi-notebook-output-vega-toolbar="true"
        className="notebook-chart-hover-actions"
        sx={{
          alignItems: 'center',
          display: 'flex',
          gap: 0,
          position: 'absolute',
          top: 6,
          right: 6,
          zIndex: 2,
          opacity: downloadMenuOpen ? 1 : 0,
          pointerEvents: downloadMenuOpen ? 'auto' : 'none',
          transition: 'opacity 140ms ease',
          px: 0.25,
          py: 0.25,
          borderRadius: 1,
          bgcolor: (paletteTheme) => alpha(paletteTheme.palette.background.paper, 0.94)
        }}
      >
        <ChartModeButton
          label={analysisCopy.downloadImage}
          disabled={!viewReady}
          menu
          onClick={handleOpenDownloadMenu}
        >
          <GoDownload size={20} />
        </ChartModeButton>
        <Menu
          anchorEl={downloadAnchorEl}
          open={downloadMenuOpen}
          onClose={handleCloseDownloadMenu}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        >
          <MenuItem onClick={() => exportChart('png')}>PNG</MenuItem>
          <MenuItem onClick={() => exportChart('svg')}>SVG</MenuItem>
        </Menu>
        <ChartModeButton label={analysisCopy.zoomIn} disabled={!viewReady} onClick={handleZoomIn}>
          <GoZoomIn size={20} />
        </ChartModeButton>
        <ChartModeButton label={analysisCopy.zoomOut} disabled={!viewReady} onClick={handleZoomOut}>
          <GoZoomOut size={20} />
        </ChartModeButton>
        <ChartModeButton
          label={analysisCopy.resetAxes}
          disabled={!viewReady}
          onClick={resetChartZoom}
        >
          <GoSync size={20} />
        </ChartModeButton>
        <ChartModeButton
          label={tooltipEnabled ? analysisCopy.disableHover : analysisCopy.enableHover}
          disabled={!viewReady}
          onClick={toggleChartTooltip}
        >
          {tooltipEnabled ? <GoCircleSlash size={20} /> : <GoEye size={20} />}
        </ChartModeButton>
      </Box>
      <Box
        sx={{
          minHeight: 260,
          overflow: 'auto',
          p: 1.25,
          position: 'relative'
        }}
      >
        <Box
          ref={containerRef}
          data-phi-notebook-output-vega-canvas="true"
          data-phi-notebook-output-vega-container-width={
            shouldRemeasureContainer ? 'true' : undefined
          }
          sx={{
            minHeight: 236
          }}
        />
        {isRendering && !error ? (
          <Box
            data-phi-notebook-output-vega-loading="true"
            sx={{
              alignItems: 'center',
              display: 'flex',
              inset: 0,
              justifyContent: 'center',
              pointerEvents: 'none',
              position: 'absolute'
            }}
          >
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {analysisCopy.renderingVega}
            </Typography>
          </Box>
        ) : null}
      </Box>
      {error ? (
        <Box
          data-phi-notebook-output-vega-error="true"
          sx={{
            borderTop: 1,
            borderColor: (paletteTheme) => alpha(paletteTheme.palette.error.main, 0.18),
            p: 1.25
          }}
        >
          <Typography variant="caption" sx={{ color: 'error.main', fontWeight: 700 }}>
            {analysisCopy.vegaFailed}
          </Typography>
          <NotebookPreOutput kind={`${mime}:fallback`} text={specText} tone="error" />
        </Box>
      ) : null}
    </Box>
  )
})

export const NotebookPlotlyOutput = safeMemo(function NotebookPlotlyOutput({
  metadata,
  spec
}: {
  metadata?: NotebookMimeMetadata
  spec: JsonObject
}): React.JSX.Element {
  useUiLanguage()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Lazily serialize fallback JSON text ONLY when Plotly fails to mount.
  const specText = useMemo(() => (error ? prettyJson(spec) : ''), [error, spec])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined

    let cancelled = false
    let plotlyModule: { purge?: (element: HTMLElement) => void } | undefined
    setError(null)

    void import('plotly.js-dist-min')
      .then(async (module) => {
        if (cancelled) return
        const plotly = module.default
        plotlyModule = plotly
        const data = Array.isArray(spec.data) ? spec.data : []
        const layout = isJsonObject(spec.layout) ? spec.layout : {}
        const config = isJsonObject(spec.config) ? spec.config : {}
        const frames = Array.isArray(spec.frames) ? spec.frames : undefined
        const sizedLayout = {
          ...layout,
          ...(metadata?.width && layout.width === undefined ? { width: metadata.width } : {}),
          ...(metadata?.height && layout.height === undefined ? { height: metadata.height } : {})
        }

        await plotly.react(container, data, sizedLayout, {
          displaylogo: false,
          responsive: true,
          ...config
        })
        if (cancelled) {
          plotly.purge(container)
          return
        }
        if (frames) {
          await plotly.addFrames(container, frames)
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setError(formatUserFacingError(cause, analysisCopy.renderPlotlyFailed))
      })

    return () => {
      cancelled = true
      if (container) {
        plotlyModule?.purge?.(container)
      }
    }
  }, [metadata?.height, metadata?.width, spec])

  return (
    <Box
      data-phi-notebook-output-kind="application/vnd.plotly.v1+json"
      data-phi-notebook-output-plotly="true"
      data-phi-notebook-output-width={metadata?.width}
      data-phi-notebook-output-height={metadata?.height}
      sx={{
        border: 1,
        borderColor: (paletteTheme) => alpha(paletteTheme.palette.text.primary, 0.1),
        borderRadius: 1.25,
        overflow: 'hidden',
        bgcolor: 'background.paper'
      }}
    >
      <Box
        ref={containerRef}
        data-phi-notebook-output-plotly-canvas="true"
        sx={{
          minHeight: 260,
          overflow: 'auto',
          p: 1.25
        }}
      />
      {error ? (
        <Box
          data-phi-notebook-output-plotly-error="true"
          sx={{
            borderTop: 1,
            borderColor: (paletteTheme) => alpha(paletteTheme.palette.error.main, 0.18),
            p: 1.25
          }}
        >
          <Typography variant="caption" sx={{ color: 'error.main', fontWeight: 700 }}>
            {analysisCopy.plotlyFailed}
          </Typography>
          <NotebookPreOutput
            kind="application/vnd.plotly.v1+json:fallback"
            text={specText}
            tone="error"
          />
        </Box>
      ) : null}
    </Box>
  )
})
