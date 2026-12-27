import { useUiLanguage } from '../../../lib/i18n'
import { wrapperCopy } from '../lib/wrapperCopy'
import { memo, useCallback, useMemo, useState } from 'react'
import { Box, Chip, Divider, Link, Stack, Typography } from '@mui/material'
import { type Theme } from '@mui/material/styles'

import type { WrapperCompositionManifest } from '../../../../../shared/wrapperCompositionManifestTypes'
import type {
  WrapperModuleDetails,
  WrapperModuleMeta
} from '../../../../../shared/wrapperModuleDetailsTypes'
import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import { highlightLine } from '../../../lib/syntaxHighlight'
import {
  workspaceChromeDividerColor,
  workspacePanelCardBorderColor
} from '../../../lib/workspaceAtmosphere'
import { syntaxTokenColor } from '../../../lib/syntaxTheme'
import type { WrapperFlowGraph } from '../lib/wrapperFlow'
import { WrapperContractSections, WrapperIdentity } from './WrapperContract'
import { WrapperFlowDiagram } from './WrapperFlowDiagram'

/**
 * Renders raw text with this app's own YAML tokenizer (`syntaxHighlight.ts`)
 * — not a parsed/summarized view: `environment.yml` shows exactly what's on
 * disk, whatever fields it actually has, rather than only the
 * `channels`/`dependencies` shape this component happened to expect.
 */
const WrapperYamlBlock = memo(function WrapperYamlBlock({
  yaml
}: {
  yaml: string
}): React.JSX.Element {
  useUiLanguage()
  const tokenizedLines = useMemo(
    () =>
      yaml
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => highlightLine(line, 'yaml')),
    [yaml]
  )
  return (
    <Box
      sx={(theme) => ({
        bgcolor:
          theme.palette.mode === 'dark' ? 'rgba(255, 255, 255, 0.024)' : 'rgba(15, 42, 48, 0.018)',
        border: '1px solid',
        borderColor: workspacePanelCardBorderColor(theme),
        borderRadius: 1,
        p: 1.5,
        overflow: 'auto',
        fontFamily: 'var(--font-mono)',
        fontSize: '0.8rem',
        lineHeight: 1.6
      })}
    >
      {tokenizedLines.map((tokens, index) => (
        <Box key={index} sx={{ whiteSpace: 'pre' }}>
          {tokens.map((token, tokenIndex) => (
            <Box
              key={tokenIndex}
              component="span"
              sx={{ color: (theme: Theme) => syntaxTokenColor(theme, token.kind) }}
            >
              {token.value}
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  )
})

const WrapperAboutSection = memo(function WrapperAboutSection({
  meta
}: {
  meta: WrapperModuleMeta
}): React.JSX.Element {
  useUiLanguage()
  return (
    <>
      <Divider sx={(theme) => ({ my: 4, borderColor: workspaceChromeDividerColor(theme) })} />
      <Typography variant="h6" sx={{ fontWeight: 700, mb: 1.5 }}>
        {wrapperCopy.about}
      </Typography>
      {meta.description && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {meta.description}
        </Typography>
      )}
      {meta.keywords && meta.keywords.length > 0 && (
        <Stack direction="row" spacing={1} sx={{ mb: 2, flexWrap: 'wrap', rowGap: 1 }}>
          {meta.keywords.map((keyword) => (
            <Chip key={keyword} size="small" variant="outlined" label={keyword} />
          ))}
        </Stack>
      )}
      {meta.tools?.map((tool) => (
        <Box key={tool.name} sx={{ mb: 2 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {tool.name}
          </Typography>
          {tool.description && (
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
              {tool.description}
            </Typography>
          )}
          <Stack
            direction="row"
            spacing={1.5}
            sx={{ mt: 0.75, flexWrap: 'wrap', rowGap: 0.5, alignItems: 'center' }}
          >
            {tool.licence?.map((licence) => (
              <Chip key={licence} size="small" label={licence} />
            ))}
            {tool.homepage && (
              <Link href={tool.homepage} target="_blank" rel="noopener noreferrer" variant="body2">
                {wrapperCopy.homepage}
              </Link>
            )}
            {tool.documentation && (
              <Link
                href={tool.documentation}
                target="_blank"
                rel="noopener noreferrer"
                variant="body2"
              >
                {wrapperCopy.documentation}
              </Link>
            )}
            {tool.doi && (
              <Link
                href={`https://doi.org/${tool.doi}`}
                target="_blank"
                rel="noopener noreferrer"
                variant="body2"
              >
                DOI
              </Link>
            )}
          </Stack>
        </Box>
      ))}
      {meta.authors && meta.authors.length > 0 && (
        <Typography variant="caption" color="text.secondary">
          {wrapperCopy.authors(meta.authors)}
        </Typography>
      )}
    </>
  )
})

/**
 * Owns diagram <-> parameter row hover cross-highlighting locally so hovering
 * inputs or outputs never reconciles WrapperIdentity, About metadata, YAML blocks,
 * or run-history slots.
 */
const WrapperStructureAndContract = memo(function WrapperStructureAndContract({
  manifest,
  graph
}: {
  manifest: WrapperCompositionManifest
  graph: WrapperFlowGraph | undefined
}): React.JSX.Element {
  useUiLanguage()
  const [hoveredParamState, setHoveredParamState] = useState<{
    manifestId: string
    key: string | null
  }>({ manifestId: manifest.id, key: null })
  const hoveredParamKey =
    hoveredParamState.manifestId === manifest.id ? hoveredParamState.key : null
  const handleHoverParamKey = useCallback(
    (key: string | null): void => {
      setHoveredParamState((prev) =>
        prev.manifestId === manifest.id && prev.key === key
          ? prev
          : { manifestId: manifest.id, key }
      )
    },
    [manifest.id]
  )

  const { diagramHeight, diagramKey } = useMemo(() => {
    if (!graph) return { diagramHeight: 240, diagramKey: manifest.id }
    let stepCount = 0
    let inputCount = 0
    let outputCount = 0
    for (let i = 0; i < graph.nodes.length; i += 1) {
      const node = graph.nodes[i]!
      if (node.data.kind === 'step') stepCount += 1
      if (node.type === 'input') inputCount += 1
      else if (node.type === 'output') outputCount += 1
    }
    const isMultiStep = stepCount > 1
    const key = `${manifest.id}:${isMultiStep ? 'dag' : 'io'}:${graph.nodes.length}:${graph.edges.length}`
    if (isMultiStep) {
      return { diagramHeight: stepCount > 14 ? 480 : 420, diagramKey: key }
    }
    return {
      diagramHeight: Math.min(340, Math.max(220, Math.max(inputCount, outputCount) * 64 + 60)),
      diagramKey: key
    }
  }, [graph, manifest.id])

  return (
    <>
      <Typography variant="h6" sx={{ fontWeight: 700, mb: 1.5 }}>
        {wrapperCopy.structure}
      </Typography>
      {graph && (
        // Keyed by wrapper id + node count so switching wrappers or receiving
        // an asynchronously loaded workflow DAG remounts ReactFlow and runs a
        // fresh fitView cleanly.
        <WrapperFlowDiagram
          key={diagramKey}
          graph={graph}
          height={diagramHeight}
          mode="definition"
          highlightedParamKey={hoveredParamKey}
          onHoverParamKey={handleHoverParamKey}
        />
      )}

      <Divider sx={(theme) => ({ my: 3.5, borderColor: workspaceChromeDividerColor(theme) })} />

      <WrapperContractSections
        key={manifest.id}
        manifest={manifest}
        highlightedParamKey={hoveredParamKey}
        onHoverParamKey={handleHoverParamKey}
      />
    </>
  )
})

/**
 * Everything the wrapper page and the catalog preview share: identity, structure, contract and
 * module metadata. Page-specific parts (execution target, run history) come in as slots.
 */
export function WrapperDetailBody({
  manifest,
  icon,
  hideIcon = false,
  graph,
  moduleDetails,
  extraChips,
  headerAction,
  identityExtras,
  afterIdentity,
  children
}: {
  manifest: WrapperCompositionManifest
  icon?: ResourceIconRef
  /** Hide the identity icon when rendering a subcommand inside a tool-level suite view. */
  hideIcon?: boolean
  graph: WrapperFlowGraph | undefined
  moduleDetails: WrapperModuleDetails | undefined
  /** More chips in the identity chip row. */
  extraChips?: React.ReactNode
  /** Controls at the right end of the identity row, e.g. install / uninstall. */
  headerAction?: React.ReactNode
  /** Controls under the identity chips. */
  identityExtras?: React.ReactNode
  /** Content right below the identity block. */
  afterIdentity?: React.ReactNode
  /** Content after the metadata, e.g. run history. */
  children?: React.ReactNode
}): React.JSX.Element {
  useUiLanguage()
  return (
    <>
      <WrapperIdentity
        manifest={manifest}
        icon={icon}
        hideIcon={hideIcon}
        extraChips={extraChips}
        headerAction={headerAction}
      >
        {identityExtras}
      </WrapperIdentity>
      {afterIdentity}

      <Divider sx={(theme) => ({ my: 3.5, borderColor: workspaceChromeDividerColor(theme) })} />

      <WrapperStructureAndContract manifest={manifest} graph={graph} />

      {moduleDetails?.meta && <WrapperAboutSection meta={moduleDetails.meta} />}

      {moduleDetails?.environment && (
        <>
          <Divider sx={(theme) => ({ my: 4, borderColor: workspaceChromeDividerColor(theme) })} />
          <Typography variant="h6" sx={{ fontWeight: 700, mb: 1.5 }}>
            {wrapperCopy.environment}
          </Typography>
          <WrapperYamlBlock yaml={moduleDetails.environment} />
        </>
      )}

      {children}
    </>
  )
}
