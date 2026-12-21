import { useUiLanguage } from '../../../lib/i18n'
import { useEffect, useMemo, useState } from 'react'

import type { WrapperCompositionManifest } from '../../../../../shared/wrapperCompositionManifestTypes'
import type { WrapperModuleDetails } from '../../../../../shared/wrapperModuleDetailsTypes'
import { buildWrapperParamsFlowGraph, type WrapperFlowGraph } from '../lib/wrapperFlow'
import { parseWrapperNextflowDag } from '../lib/wrapperNextflowDag'
import { parseWrapperCompositionId } from '../lib/wrapperView'

export interface WrapperDetailData {
  graph: WrapperFlowGraph | undefined
  isDag: boolean
  moduleDetails: WrapperModuleDetails | undefined
}

/** Files that came with the wrapper itself (read from its package archive), so no lookup by id. */
export interface PrefetchedWrapperFiles {
  dag?: string
  details?: WrapperModuleDetails
}

/**
 * What the detail view draws beyond the manifest: the structure graph and the module's own
 * metadata. An installed wrapper is looked up by id; a wrapper from an uninstalled package
 * brings its own files.
 */
export function useWrapperDetailData(
  manifest: WrapperCompositionManifest | undefined,
  prefetched?: PrefetchedWrapperFiles
): WrapperDetailData {
  const language = useUiLanguage()
  const manifestId = manifest?.id
  const hasFiles = prefetched !== undefined
  const tier = manifest ? parseWrapperCompositionId(manifest.id).tier : ''
  const params = useMemo(() => (manifest ? Object.entries(manifest.params) : []), [manifest])
  const inputParams = useMemo(() => params.filter(([, param]) => param.kind === 'input'), [params])
  const outputs = useMemo(() => (manifest ? Object.entries(manifest.outputs) : []), [manifest])
  const paramsGraph = useMemo(
    // Built from the wrapper's own declared params/outputs — its real,
    // user-facing contract — not Nextflow's internal process signature.
    // See buildWrapperParamsFlowGraph's own doc comment for why those two
    // can genuinely disagree (a module's process can take extra channels
    // the wrapper hardcodes off).
    () =>
      manifest
        ? buildWrapperParamsFlowGraph({
            name: manifest.name,
            inputLabels: inputParams.map(([key]) => key),
            outputLabels: outputs.map(([key]) => key),
            inputItems: inputParams.map(([key, param]) => ({
              label: key,
              paramKey: `input:${key}`,
              paramType: param.type,
              required: param.required
            })),
            outputItems: outputs.map(([key, output]) => ({
              label: key,
              paramKey: `output:${key}`,
              paramType: output.type,
              primary: output.primary
            }))
          })
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Fallback input/output labels follow the UI language.
    [manifest, inputParams, outputs, language]
  )
  // Workflows and subworkflows render their concrete multi-process Nextflow DAG
  // (from pre-generated dag.mmd or static DSL2 parsing), while modules show the
  // clean declared I/O contract graph above.
  const supportsDag = tier === 'workflows' || tier === 'subworkflows'
  const [dagResult, setDagResult] = useState<{ id: string; source: string | undefined }>()
  useEffect(() => {
    if (hasFiles || !manifestId || !supportsDag) return undefined
    let cancelled = false
    void window.api
      .getWrapperCompositionDag(manifestId)
      .then((dag) => {
        if (!cancelled) setDagResult({ id: manifestId, source: dag })
      })
      .catch(() => {
        if (!cancelled) setDagResult({ id: manifestId, source: undefined })
      })
    return () => {
      cancelled = true
    }
  }, [hasFiles, manifestId, supportsDag])
  const dagSource = prefetched
    ? supportsDag
      ? prefetched.dag
      : undefined
    : supportsDag && dagResult && dagResult.id === manifestId
      ? dagResult.source
      : undefined
  const parsedDag = useMemo(
    () => (dagSource ? parseWrapperNextflowDag(dagSource) : undefined),
    [dagSource]
  )
  const isDag = Boolean(parsedDag)
  const graph = parsedDag ?? paramsGraph
  const [moduleDetailsResult, setModuleDetailsResult] = useState<{
    id: string
    details: WrapperModuleDetails | undefined
  }>()
  useEffect(() => {
    if (hasFiles || !manifestId) return undefined
    let cancelled = false
    void window.api
      .getWrapperCompositionModuleDetails(manifestId)
      .then((details) => {
        if (!cancelled) setModuleDetailsResult({ id: manifestId, details })
      })
      .catch(() => {
        if (!cancelled) setModuleDetailsResult({ id: manifestId, details: undefined })
      })
    return () => {
      cancelled = true
    }
  }, [hasFiles, manifestId])
  const moduleDetails = prefetched
    ? prefetched.details
    : moduleDetailsResult && moduleDetailsResult.id === manifestId
      ? moduleDetailsResult.details
      : undefined
  return { graph, isDag, moduleDetails }
}
