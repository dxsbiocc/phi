import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Button, Divider, Typography } from '@mui/material'
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import { fileIconForPath } from '../../icons'
import type { ToolCallItem } from '../../types'
import { webToolSummary } from '../../features/chat/lib/webToolSummary'
import { toolTargetFromArgs } from '../../lib/toolTargets'
import { remotePathInsideRoot, remoteWorkspaceUri } from '../../../../shared/remoteWorkspacePath'
import { useRemoteProjectFileContext } from '../../lib/remoteProjectFileContext'
import {
  formatBytes,
  isOutputPreviewTruncated,
  isToolArgsPreviewTruncated,
  outputPreviewText,
  toolArgsPreviewText,
  toolStreamingArgsPreviewText,
  utf8ByteLength
} from '../../lib/toolOutputPresentation'
import { TimelineRail } from '../chat/TimelineRail'
import { A2UISubmissionReceiptBlock } from '../../features/chat/components/a2ui/A2UISubmissionReceiptBlock'
import { NotebookToolSummaryBlock } from './NotebookToolSummary'
import { DiffAwareOutput } from './ToolOutputText'

const RAIL_SX = { py: 1 } as const
const WEB_QUERY_BOX_SX = { mb: 1.25, minWidth: 0 } as const
const SECTION_CAPTION_SX = { color: 'text.secondary', fontWeight: 600 } as const
const SECTION_CAPTION_FLEX_SX = { color: 'text.secondary', fontWeight: 600, minWidth: 0 } as const
const ANYWHERE_TEXT_SX = { overflowWrap: 'anywhere' } as const
const FILE_ROW_SX = {
  mb: 1.25,
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  flexWrap: 'wrap'
} as const
const FILE_META_SX = { minWidth: 0, flex: 1 } as const
const FILE_TITLE_SX = { fontWeight: 600 } as const
const FILE_PATH_SX = {
  mt: 0.25,
  minWidth: 0,
  fontFamily: 'var(--font-mono)',
  color: 'text.secondary',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap'
} as const
const ARGS_SECTION_WITH_OUTPUT_SX = { mb: 1.5, minWidth: 0 } as const
const ARGS_SECTION_ONLY_SX = { mb: 0, minWidth: 0 } as const
const SECTION_HEADER_ROW_SX = {
  mb: 0.5,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 1,
  minWidth: 0
} as const
const ARGS_SCROLL_SX = {
  maxHeight: 220,
  overflowY: 'auto',
  overflowX: 'hidden',
  pr: 0.75
} as const
const ARGS_PRE_SX = {
  m: 0,
  fontFamily: 'var(--font-mono)',
  fontSize: '0.8rem',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  color: 'text.secondary'
} as const
const SECTION_DIVIDER_SX = { my: 1.25 } as const
const OUTPUT_SECTION_SX = { minWidth: 0 } as const
const OUTPUT_SCROLL_SX = {
  maxHeight: 280,
  overflowY: 'auto',
  overflowX: 'hidden',
  pr: 0.75
} as const

export const ToolCallDetail = memo(function ToolCallDetail({
  item,
  cwd
}: {
  item: ToolCallItem
  cwd?: string
}): ReactNode {
  const uiLanguage = useUiLanguage()
  const remoteProject = useRemoteProjectFileContext()
  const [showFullArgs, setShowFullArgs] = useState(false)
  const [showFullOutput, setShowFullOutput] = useState(false)

  const {
    toolName,
    argsJson,
    streamingArgsBytes,
    streamingArgsPreview,
    output,
    outputPath,
    outputTruncated
  } = item

  // Memoize metadata derived from toolName/argsJson so streaming output chunks do not re-parse JSON.
  const { webSummary, target, remoteTargetUri, targetIcon } = useMemo(() => {
    const resolvedWebSummary = webToolSummary(toolName, argsJson)
    const resolvedTarget = toolTargetFromArgs(toolName, argsJson, cwd ?? '', {
      allowBareFileName: Boolean(remoteProject)
    })
    const resolvedRemoteTargetUri =
      resolvedTarget &&
      remoteProject?.hostAlias &&
      remotePathInsideRoot(resolvedTarget.absolutePath, remoteProject.canonicalRoot)
        ? remoteWorkspaceUri(remoteProject.hostAlias, resolvedTarget.absolutePath)
        : null
    const resolvedTargetIcon = resolvedTarget ? fileIconForPath(resolvedTarget.absolutePath) : null
    return {
      webSummary: resolvedWebSummary,
      target: resolvedTarget,
      remoteTargetUri: resolvedRemoteTargetUri,
      targetIcon: resolvedTargetIcon
    }
  }, [toolName, argsJson, cwd, remoteProject])

  const TargetFileIcon = targetIcon?.Icon
  const hasSavedOutput = Boolean(outputTruncated && outputPath)
  const outputIcon = useMemo(() => (outputPath ? fileIconForPath(outputPath) : null), [outputPath])
  const OutputFileIcon = outputIcon?.Icon
  const hasStreamingArgs = streamingArgsBytes !== undefined || Boolean(streamingArgsPreview)
  const hasArgumentsSection = hasStreamingArgs || Boolean(argsJson)

  const { argsCollapsedByPreview, argsTotalBytes, argsText } = useMemo(() => {
    void uiLanguage
    const collapsed = !hasStreamingArgs && argsJson ? isToolArgsPreviewTruncated(argsJson) : false
    const totalBytes = collapsed ? utf8ByteLength(argsJson) : 0
    const text = hasStreamingArgs
      ? toolStreamingArgsPreviewText(streamingArgsPreview ?? '', streamingArgsBytes)
      : argsJson
        ? showFullArgs
          ? argsJson
          : toolArgsPreviewText(argsJson)
        : ''
    return { argsCollapsedByPreview: collapsed, argsTotalBytes: totalBytes, argsText: text }
  }, [
    hasStreamingArgs,
    argsJson,
    streamingArgsPreview,
    streamingArgsBytes,
    showFullArgs,
    uiLanguage
  ])

  const { outputCollapsedByPreview, outputPreview } = useMemo(() => {
    if (!output) return { outputCollapsedByPreview: false, outputPreview: '' }
    const collapsed =
      !hasSavedOutput &&
      isOutputPreviewTruncated({
        output,
        outputPath,
        outputTruncated
      })
    const preview =
      showFullOutput && collapsed
        ? output
        : outputPreviewText({
            output,
            outputPath,
            outputTruncated
          })
    return { outputCollapsedByPreview: collapsed, outputPreview: preview }
  }, [hasSavedOutput, output, outputPath, outputTruncated, showFullOutput])

  const handleToggleFullArgs = useCallback(() => setShowFullArgs((value) => !value), [])
  const handleToggleFullOutput = useCallback(() => setShowFullOutput((value) => !value), [])
  const handleOpenRemoteTarget = useCallback(() => {
    if (remoteProject && remoteTargetUri) {
      remoteProject.openPath(remoteTargetUri, 'file')
    }
  }, [remoteProject, remoteTargetUri])
  const handleRevealTarget = useCallback(() => {
    if (!target) return
    void window.api.revealPath(target.absolutePath).catch((error) => {
      console.error('Failed to reveal tool target:', error)
    })
  }, [target])
  const handleRevealOutput = useCallback(() => {
    if (!outputPath) return
    void window.api.revealPath(outputPath).catch((error) => {
      console.error('Failed to reveal tool output:', error)
    })
  }, [outputPath])

  return (
    <TimelineRail sx={RAIL_SX}>
      {webSummary?.query ? (
        <Box sx={WEB_QUERY_BOX_SX}>
          <Typography variant="caption" sx={SECTION_CAPTION_SX}>
            {chatCopy.searchTerms}
          </Typography>
          <Typography variant="body2" sx={ANYWHERE_TEXT_SX}>
            {webSummary.query}
          </Typography>
        </Box>
      ) : null}
      <A2UISubmissionReceiptBlock receipt={item.a2uiReceipt} />
      {item.notebook ? <NotebookToolSummaryBlock notebook={item.notebook} /> : null}
      {target ? (
        <Box sx={FILE_ROW_SX}>
          {TargetFileIcon && targetIcon ? (
            <TargetFileIcon sx={{ color: targetIcon.color, fontSize: 22 }} />
          ) : null}
          <Box sx={FILE_META_SX}>
            <Typography variant="body2" sx={FILE_TITLE_SX}>
              {chatCopy.targetFile}
            </Typography>
            <Typography
              variant="caption"
              component="div"
              sx={FILE_PATH_SX}
              title={remoteTargetUri ?? target.absolutePath}
            >
              {remoteProject?.hostAlias
                ? `${remoteProject.hostAlias} · ${target.label}`
                : target.label}
            </Typography>
          </Box>
          {remoteProject ? (
            remoteTargetUri ? (
              <Button size="small" variant="outlined" onClick={handleOpenRemoteTarget}>
                {chatCopy.openInFilePanel}
              </Button>
            ) : null
          ) : (
            <Button size="small" variant="outlined" onClick={handleRevealTarget}>
              {chatCopy.revealInFolder}
            </Button>
          )}
        </Box>
      ) : null}
      {hasSavedOutput ? (
        <Box sx={FILE_ROW_SX}>
          {OutputFileIcon && outputIcon ? (
            <OutputFileIcon sx={{ color: outputIcon.color, fontSize: 22 }} />
          ) : null}
          <Box sx={FILE_META_SX}>
            <Typography variant="body2" sx={FILE_TITLE_SX}>
              {chatCopy.fullOutputSaved}
            </Typography>
            <Typography variant="caption" component="div" sx={FILE_PATH_SX} title={outputPath}>
              {outputPath}
            </Typography>
          </Box>
          <Button size="small" variant="outlined" onClick={handleRevealOutput}>
            {chatCopy.revealInFolder}
          </Button>
        </Box>
      ) : null}
      {hasArgumentsSection ? (
        <Box sx={output ? ARGS_SECTION_WITH_OUTPUT_SX : ARGS_SECTION_ONLY_SX}>
          <Box sx={SECTION_HEADER_ROW_SX}>
            <Typography variant="caption" component="div" sx={SECTION_CAPTION_FLEX_SX}>
              {chatCopy.arguments}
              {hasStreamingArgs && streamingArgsBytes !== undefined
                ? ` · ${chatCopy.valueReceived(formatBytes(streamingArgsBytes))}`
                : ''}
              {argsCollapsedByPreview ? ` · ${formatBytes(argsTotalBytes)}` : ''}
              {argsCollapsedByPreview && !showFullArgs ? chatCopy.collapsed : ''}
            </Typography>
            {argsCollapsedByPreview ? (
              <Button size="small" variant="text" onClick={handleToggleFullArgs}>
                {showFullArgs ? chatCopy.collapseArguments : chatCopy.showFullArguments}
              </Button>
            ) : null}
          </Box>
          {argsText ? (
            <Box data-phi-tool-args-scroll="true" sx={ARGS_SCROLL_SX}>
              <Typography component="pre" variant="body2" sx={ARGS_PRE_SX}>
                {argsText}
              </Typography>
            </Box>
          ) : null}
        </Box>
      ) : null}
      {hasArgumentsSection && output ? <Divider sx={SECTION_DIVIDER_SX} /> : null}
      {outputPreview ? (
        <Box data-testid="gui-e2e-tool-output" sx={OUTPUT_SECTION_SX}>
          <Box sx={SECTION_HEADER_ROW_SX}>
            <Typography variant="caption" component="div" sx={SECTION_CAPTION_FLEX_SX}>
              {hasSavedOutput ? chatCopy.outputPreview : chatCopy.output}
              {item.outputBytes ? ` · ${formatBytes(item.outputBytes)}` : ''}
              {outputTruncated ? chatCopy.truncated : ''}
              {outputCollapsedByPreview && !showFullOutput ? chatCopy.collapsed : ''}
            </Typography>
            {outputCollapsedByPreview ? (
              <Button size="small" variant="text" onClick={handleToggleFullOutput}>
                {showFullOutput ? chatCopy.collapseOutput : chatCopy.showFullOutput}
              </Button>
            ) : null}
          </Box>
          <Box data-phi-tool-output-scroll="true" sx={OUTPUT_SCROLL_SX}>
            <DiffAwareOutput text={outputPreview} cwd={cwd} />
          </Box>
        </Box>
      ) : null}
    </TimelineRail>
  )
})
