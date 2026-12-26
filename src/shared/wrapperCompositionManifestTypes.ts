// The minimal per-wrapper manifest shape described in
// resources/skills/create-wrapper/references/guide.md section 3 — a single
// `wrapper/wrapper.yaml` adapter beside a vendored nf-core module,
// subworkflow, or full pipeline under `resources/wrappers/`. This is the
// live schema the agent's composition discovery
// (`src/main/agent/wrappers/composition/discovery.ts`) actually parses;
// Package ownership and installation are represented separately by the
// package manifest and assembled-tree ownership map.
//
// Defined here (not only in `composition/manifest.ts`) so the renderer can
// share this exact shape via preload, the same way `wrapperManifestTypes.ts`
// is shared for the legacy catalog.

export interface WrapperCompositionParam {
  kind: 'input' | 'output' | 'option'
  type: string
  required: boolean
  description?: string
  minimum?: number
  maximum?: number
  /** Allowed values, when declared. */
  enum?: string[]
  /** Semantic shared-asset category for input discovery/matching, e.g. `star_index`. */
  assetKind?: string
}

import type { MatrixValueSemantics } from './scientificContextTypes'

export interface WrapperOutputScientificContext {
  valueSemantics?: MatrixValueSemantics
  rowIdType?: string
  organismParam?: string
  referenceAssemblyParam?: string
  samplesheetParam?: string
}

export interface WrapperOutputSharedAsset {
  /** Semantic asset category, e.g. `reference_genome`, `star_index`, `salmon_index`. */
  kind: string
  /** Declared param names that determine output semantic equivalence (excludes cpus/memory/time/outdir). */
  keyParams: string[]
  /** Optional declared param names used as human-readable discovery labels (e.g. species, assembly, release). */
  labelParams?: string[]
}

export interface WrapperCompositionOutputAssertion {
  nonEmpty?: boolean
  format?: 'tsv' | 'csv' | 'json'
  minDataRows?: number
  minColumns?: number
  requiredColumns?: string[]
}

export interface WrapperCompositionOutput {
  type: string
  path: string
  primary: boolean
  assertions?: WrapperCompositionOutputAssertion
  scientificContext?: WrapperOutputScientificContext
  sharedAsset?: WrapperOutputSharedAsset
}

export interface WrapperCompositionManifest {
  id: string
  name: string
  summary: string
  params: Record<string, WrapperCompositionParam>
  outputs: Record<string, WrapperCompositionOutput>
}

/**
 * Renderer-facing discovery metadata. The wrapper contract remains the
 * manifest above; these fields describe the installed package that supplied
 * it and why it may be unavailable to the agent.
 */
export interface WrapperCompositionCatalogItem extends WrapperCompositionManifest {
  icon?: ResourceIconRef
  /** Tool family name for multi-subcommand module tools (e.g. `deeptools`). */
  toolFamily?: string
  /** Absent for user-authored wrappers under wrappers/custom/. */
  packageId?: string
  /** Installed version of the package that supplied this wrapper. */
  packageVersion?: string
  /** Identifier used by wrapper:<id> enablement, including user-authored wrappers. */
  enablementId?: string
  /** False for untouched packages from the former automatic bundled installation. */
  packageSelected?: boolean
  /** The wrapper's resolved global or project enablement. */
  packageEnabled?: boolean
  /** Set when this wrapper is hidden from agent tools. */
  hiddenReason?: string
}
import type { ResourceIconRef } from './resourceIconTypes'
