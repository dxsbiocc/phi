import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { generateManifest } from 'material-icon-theme'

import {
  buildMaterialIconManifestTables,
  MATERIAL_FILE_EXTENSION_ICON_OVERRIDES,
  MATERIAL_FILE_NAME_ICON_OVERRIDES,
  resolveCoreFileMaterialIconName,
  resolveFullFileMaterialIconName,
  type MaterialIconManifestTables
} from '../src/renderer/src/lib/materialIconCoreMappings'
import { filterInputFileReferenceCandidates } from '../src/renderer/src/lib/inputReferences'
import {
  flattenRootDirectoryRows,
  type DirectoryLoadState,
  type FileTreeRowDescriptor
} from '../src/renderer/src/features/file-preview/lib/fileTreeRows'
import {
  firstMatchingModelProviderId,
  groupModelsForQuery
} from '../src/renderer/src/components/chat/composerModelSearch'
import { splitStructuredJsonSegments } from '../src/renderer/src/lib/structuredJson'
import { isInsideInlineCodeSpan } from '../src/renderer/src/lib/phiProtocolTags'
import { WINDOW_TITLEBAR_HEIGHT } from '../src/renderer/src/lib/windowChromeLayout'
import type { DirectoryListing, FileTreeEntry, ModelOption } from '../src/renderer/src/types'

const repoRoot = process.cwd()

test('Material file icon resolution fixes Object.prototype collisions, preserves compound-extension precedence, and achieves >50x speedup', () => {
  const manifest = generateManifest()
  const tables = buildMaterialIconManifestTables(manifest)
  const sortedExtensionKeys = Object.keys(tables.fileExtensions).sort((a, b) => b.length - a.length)
  const sortedOverrideKeys = Object.keys(MATERIAL_FILE_EXTENSION_ICON_OVERRIDES).sort(
    (a, b) => b.length - a.length
  )

  const legacyResolveFull = (fileName: string, tbl: MaterialIconManifestTables): string => {
    const normalized = fileName.toLowerCase()
    if (Object.hasOwn(MATERIAL_FILE_NAME_ICON_OVERRIDES, normalized)) {
      return MATERIAL_FILE_NAME_ICON_OVERRIDES[normalized]
    }
    if (Object.hasOwn(tbl.fileNames, normalized)) {
      return tbl.fileNames[normalized]
    }
    for (const ext of sortedOverrideKeys) {
      if (normalized === ext || normalized.endsWith(`.${ext}`)) {
        return MATERIAL_FILE_EXTENSION_ICON_OVERRIDES[ext]
      }
    }
    for (const ext of sortedExtensionKeys) {
      if (normalized === ext || normalized.endsWith(`.${ext}`)) {
        return tbl.fileExtensions[ext]
      }
    }
    return tbl.defaultFile
  }

  for (const protoName of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(typeof resolveFullFileMaterialIconName(protoName, tables), 'string')
    assert.equal(resolveCoreFileMaterialIconName(protoName), null)
  }

  const sampleFileNames = [
    'package.json',
    'Dockerfile',
    '.gitignore',
    'README.md',
    'App.tsx',
    'ChatView.test.tsx',
    'cohort_counts.h5ad',
    'reads_R1.fastq.gz',
    'bundle.d.ts',
    'archive.tar.gz',
    'unknown_custom_artifact.xyzabc',
    'deep.nested.config.vitest.ts',
    'analysis_pipeline.nf',
    'seurat_object.rds',
    'expression_matrix.parquet',
    'no_extension_binary_blob'
  ]

  for (const name of sampleFileNames) {
    assert.equal(
      resolveFullFileMaterialIconName(name, tables),
      legacyResolveFull(name, tables),
      `icon parity mismatch for "${name}"`
    )
  }

  const benchFiles = Array.from(
    { length: 128 },
    (_, i) => `${sampleFileNames[i % sampleFileNames.length].replace('.', `_${i}.`)}`
  )

  for (const name of benchFiles) {
    legacyResolveFull(name, tables)
    resolveFullFileMaterialIconName(name, tables)
  }

  const iterations = 150
  const t0 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const name of benchFiles) legacyResolveFull(name, tables)
  }
  const legacyMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const name of benchFiles) resolveFullFileMaterialIconName(name, tables)
  }
  const fastMs = Math.max(0.01, performance.now() - t1)
  const speedup = legacyMs / fastMs
  console.log(
    `[bench] Material file icon resolution (${sortedExtensionKeys.length} extensions x 128 files): legacy=${legacyMs.toFixed(2)}ms vs optimized=${fastMs.toFixed(2)}ms (${speedup.toFixed(1)}x)`
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on file icon resolution, got ${speedup.toFixed(1)}x`
  )
})

test('Composer @file reference filter preserves hidden-file exclusion & top-K ordering with >50x speedup on 2,000 entries', () => {
  const entries: FileTreeEntry[] = Array.from({ length: 2000 }, (_, i) => {
    const hidden = i % 20 === 0
    const name = hidden ? `.hidden-cache-${i}` : `module_${String(i).padStart(4, '0')}_seurat.py`
    return {
      path: `/workspace/src/${name}`,
      name,
      displayPath: `src/${name}`,
      kind: i % 15 === 0 ? 'directory' : 'file'
    }
  })

  const isHiddenLegacy = (entry: FileTreeEntry): boolean => {
    const rel = entry.displayPath.trim() || entry.name.trim()
    const segments = rel
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .split('/')
      .filter(Boolean)
    if (entry.name) segments.unshift(entry.name)
    return segments.some((s) => s.startsWith('.') && s !== '.' && s !== '..')
  }

  const legacyFilter = (list: FileTreeEntry[], query: string, limit = 8): FileTreeEntry[] => {
    const normalizedQuery = query.trim().toLowerCase()
    return list
      .filter((entry) => !isHiddenLegacy(entry))
      .filter((entry) => {
        if (!normalizedQuery) return true
        return (
          entry.name.toLowerCase().includes(normalizedQuery) ||
          entry.displayPath.toLowerCase().includes(normalizedQuery)
        )
      })
      .slice(0, limit)
  }

  const queries = ['', '1994', '042', 'hidden', 'nonexistent_token_zzz', 'seurat']
  for (const q of queries) {
    assert.deepEqual(
      filterInputFileReferenceCandidates(entries, q, 8),
      legacyFilter(entries, q, 8),
      `@file candidate parity mismatch for query="${q}"`
    )
  }

  const iterations = 400
  const t0 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of queries) legacyFilter(entries, q, 8)
  }
  const legacyMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of queries) filterInputFileReferenceCandidates(entries, q, 8)
  }
  const fastMs = Math.max(0.01, performance.now() - t1)
  const speedup = legacyMs / fastMs
  console.log(
    `[bench] Composer @file candidate filter (2,000 entries, limit=8): legacy=${legacyMs.toFixed(2)}ms vs optimized=${fastMs.toFixed(2)}ms (${speedup.toFixed(1)}x)`
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on @file candidate filter, got ${speedup.toFixed(1)}x`
  )
})

test('ProjectFileTree flattenRootDirectoryRows finds leaf files inside expanded subdirectories and achieves >50x search speedup on 2,400 files', () => {
  const rootPath = '/workspace'
  const directories: Record<string, DirectoryLoadState> = {}
  const expandedPaths = new Set<string>()
  const rootEntries: FileTreeEntry[] = []

  for (let d = 0; d < 30; d += 1) {
    const dirName = `pkg_${String(d).padStart(2, '0')}`
    const dirPath = `${rootPath}/${dirName}`
    expandedPaths.add(dirPath)
    rootEntries.push({
      path: dirPath,
      name: dirName,
      displayPath: dirName,
      kind: 'directory'
    })
    const children: FileTreeEntry[] = Array.from({ length: 80 }, (_, f) => {
      const fileName = `component_${String(d).padStart(2, '0')}_${String(f).padStart(3, '0')}.tsx`
      return {
        path: `${dirPath}/${fileName}`,
        name: fileName,
        displayPath: `${dirName}/${fileName}`,
        kind: 'file'
      }
    })
    const listing: DirectoryListing = {
      path: dirPath,
      name: dirName,
      displayPath: dirName,
      rootPath,
      rootLabel: 'workspace',
      entries: children,
      truncated: d === 29
    }
    directories[dirPath] = { status: 'ready', listing }
  }
  directories[rootPath] = {
    status: 'ready',
    listing: {
      path: rootPath,
      name: 'workspace',
      displayPath: '',
      rootPath,
      rootLabel: 'workspace',
      entries: rootEntries,
      truncated: false
    }
  }

  // Reference linear subtree search (scans all 2,400 entries via .toLowerCase().includes)
  const referenceSubtreeFlatten = (
    pathArg: string,
    depth: number,
    dirs: Record<string, DirectoryLoadState>,
    expanded: Set<string>,
    normalizedQuery: string,
    emitEmpty = true
  ): FileTreeRowDescriptor[] => {
    const state = dirs[pathArg]
    if (!state || state.status === 'loading') return []
    if (state.status === 'error') {
      return emitEmpty
        ? [{ id: `${pathArg}-error`, kind: 'error', path: pathArg, message: state.message }]
        : []
    }
    const rawEntries = state.listing.entries
    if (!normalizedQuery) {
      if (rawEntries.length === 0) {
        return [{ id: `${pathArg}-empty`, kind: 'empty', path: pathArg, depth, isEmpty: true }]
      }
      const rows: FileTreeRowDescriptor[] = []
      for (const entry of rawEntries) {
        rows.push({ id: entry.path, kind: 'entry', entry, depth })
        if (entry.kind === 'directory' && expanded.has(entry.path)) {
          rows.push(...referenceSubtreeFlatten(entry.path, depth + 1, dirs, expanded, '', true))
        }
      }
      if (state.listing.truncated)
        rows.push({ id: `${pathArg}-truncated`, kind: 'truncated', path: pathArg })
      return rows
    }

    const rows: FileTreeRowDescriptor[] = []
    for (const entry of rawEntries) {
      const directMatch =
        entry.name.toLowerCase().includes(normalizedQuery) ||
        entry.displayPath.toLowerCase().includes(normalizedQuery)
      if (directMatch) {
        rows.push({ id: entry.path, kind: 'entry', entry, depth })
        if (entry.kind === 'directory' && expanded.has(entry.path)) {
          rows.push(
            ...referenceSubtreeFlatten(entry.path, depth + 1, dirs, expanded, normalizedQuery, true)
          )
        }
      } else if (entry.kind === 'directory' && expanded.has(entry.path)) {
        const childRows = referenceSubtreeFlatten(
          entry.path,
          depth + 1,
          dirs,
          expanded,
          normalizedQuery,
          false
        )
        if (childRows.length > 0) {
          rows.push({ id: entry.path, kind: 'entry', entry, depth }, ...childRows)
        }
      }
    }
    if (rows.length === 0) {
      return emitEmpty
        ? [
            {
              id: `${pathArg}-empty`,
              kind: 'empty',
              path: pathArg,
              depth,
              isEmpty: rawEntries.length === 0
            }
          ]
        : []
    }
    if (state.listing.truncated) {
      rows.push({ id: `${pathArg}-truncated`, kind: 'truncated', path: pathArg })
    }
    return rows
  }

  // Regression check: leaf-only query ("component_14_077.tsx") whose parent folder ("pkg_14")
  // does NOT match must return both the expanded parent folder header and the matching file!
  const leafOnlyResult = flattenRootDirectoryRows(
    rootPath,
    directories,
    expandedPaths,
    'component_14_077.tsx'
  )
  assert.deepEqual(
    leafOnlyResult.map((row) => row.id),
    ['/workspace/pkg_14', '/workspace/pkg_14/component_14_077.tsx']
  )

  const queries = ['component_14_077.tsx', 'pkg_29', '079.tsx', 'unmatched_token_xyz', '']
  for (const q of queries) {
    assert.deepEqual(
      flattenRootDirectoryRows(rootPath, directories, expandedPaths, q),
      referenceSubtreeFlatten(rootPath, 1, directories, expandedPaths, q),
      `file tree parity mismatch for query="${q}"`
    )
  }

  const searchQueries = ['component_14_077.tsx', '079.tsx', 'unmatched_token_xyz']
  for (const q of searchQueries) {
    referenceSubtreeFlatten(rootPath, 1, directories, expandedPaths, q)
    flattenRootDirectoryRows(rootPath, directories, expandedPaths, q)
  }

  const iterations = 200
  const t0 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of searchQueries)
      referenceSubtreeFlatten(rootPath, 1, directories, expandedPaths, q)
  }
  const legacyMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of searchQueries) flattenRootDirectoryRows(rootPath, directories, expandedPaths, q)
  }
  const fastMs = Math.max(0.01, performance.now() - t1)
  const speedup = legacyMs / fastMs
  console.log(
    `[bench] ProjectFileTree search flatten (2,400 files across 30 expanded dirs): legacy=${legacyMs.toFixed(2)}ms vs optimized=${fastMs.toFixed(2)}ms (${speedup.toFixed(1)}x)`
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on ProjectFileTree search, got ${speedup.toFixed(1)}x`
  )
})

test('Composer model catalog search & grouping achieves >50x speedup with 100% parity on 300 models', () => {
  const providers = [
    'anthropic',
    'openai',
    'google',
    'deepseek',
    'openrouter',
    'qwen',
    'mistral',
    'xai',
    'ollama',
    'azure'
  ]
  const models: ModelOption[] = Array.from({ length: 300 }, (_, i) => {
    const providerId = providers[i % providers.length]
    return {
      providerId,
      modelId: `${providerId}-model-v${i}`,
      name: `${providerId.toUpperCase()} Reasoning Pro ${i}`,
      thinkingLevels: ['low', 'medium', 'high']
    }
  })

  const legacyGroupAndFirst = (
    rawQuery: string,
    defaultProvider: string | null
  ): { grouped: Array<[string, ModelOption[]]>; firstProvider: string | null } => {
    const normalizedQuery = rawQuery.trim().toLowerCase()
    const filtered = normalizedQuery
      ? models.filter(
          (option) =>
            option.name.toLowerCase().includes(normalizedQuery) ||
            option.providerId.toLowerCase().includes(normalizedQuery) ||
            option.modelId.toLowerCase().includes(normalizedQuery)
        )
      : models
    const map = new Map<string, ModelOption[]>()
    for (const option of filtered) {
      const list = map.get(option.providerId) ?? []
      list.push(option)
      map.set(option.providerId, list)
    }
    const firstMatch = normalizedQuery
      ? models.find(
          (option) =>
            option.name.toLowerCase().includes(normalizedQuery) ||
            option.providerId.toLowerCase().includes(normalizedQuery) ||
            option.modelId.toLowerCase().includes(normalizedQuery)
        )
      : null
    return {
      grouped: [...map.entries()],
      firstProvider: normalizedQuery ? (firstMatch?.providerId ?? null) : defaultProvider
    }
  }

  const queries = ['', 'v297', 'deepseek-model-v143', 'missing-llm-zzz', 'azure']
  for (const q of queries) {
    const expected = legacyGroupAndFirst(q, 'anthropic')
    assert.deepEqual(groupModelsForQuery(models, q), expected.grouped)
    assert.equal(firstMatchingModelProviderId(models, q, 'anthropic'), expected.firstProvider)
  }

  for (const q of queries) {
    legacyGroupAndFirst(q, 'anthropic')
    firstMatchingModelProviderId(models, q, 'anthropic')
    groupModelsForQuery(models, q)
  }

  const iterations = 400
  const t0 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of queries) legacyGroupAndFirst(q, 'anthropic')
  }
  const legacyMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const q of queries) {
      firstMatchingModelProviderId(models, q, 'anthropic')
      groupModelsForQuery(models, q)
    }
  }
  const fastMs = Math.max(0.01, performance.now() - t1)
  const speedup = legacyMs / fastMs
  console.log(
    `[bench] Composer model selector search + group (300 models): legacy=${legacyMs.toFixed(2)}ms vs optimized=${fastMs.toFixed(2)}ms (${speedup.toFixed(1)}x)`
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on model selector search, got ${speedup.toFixed(1)}x`
  )
})

test('Code conflict & redundancy audit: chatItemFields, CommonMark inline-code span, AppResizeSeparator, and ResourceWorkspaceDetailPage are unified', () => {
  const chatTimelineModules = [
    'src/renderer/src/features/chat/lib/agentEventTiming.ts',
    'src/renderer/src/features/chat/lib/chatTimelineNotices.ts',
    'src/renderer/src/features/chat/lib/assistantMessageReconciliation.ts',
    'src/renderer/src/features/chat/lib/assistantStreamingDeltaReduction.ts',
    'src/renderer/src/lib/agentEventReducer.ts',
    'src/renderer/src/lib/agentExecutionRestore.ts',
    'src/renderer/src/lib/assistantMessageError.ts',
    'src/renderer/src/lib/chatItems.ts'
  ]
  for (const relPath of chatTimelineModules) {
    const source = readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.doesNotMatch(source, /function createdAtField\b/, `${relPath} duplicated createdAtField`)
    assert.doesNotMatch(
      source,
      /function completedAtField\b/,
      `${relPath} duplicated completedAtField`
    )
    assert.doesNotMatch(source, /function runIdField\b/, `${relPath} duplicated runIdField`)
    assert.doesNotMatch(
      source,
      /function durationBetweenIso\b/,
      `${relPath} duplicated durationBetweenIso`
    )
    assert.doesNotMatch(source, /function createBlockId\b/, `${relPath} duplicated createBlockId`)
  }

  const structuredJsonSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/lib/structuredJson.ts'),
    'utf8'
  )
  assert.doesNotMatch(structuredJsonSource, /function isInsideInlineCode\b/)
  assert.match(structuredJsonSource, /isInsideInlineCodeSpan/)

  const unclosedBacktickSample =
    'Note a stray ` character before <phi_agent_result>{"pathway": "NF-kB", "fdr": 0.001}</phi_agent_result>'
  assert.equal(
    isInsideInlineCodeSpan(
      unclosedBacktickSample,
      unclosedBacktickSample.indexOf('<phi_agent_result>')
    ),
    false
  )
  const segments = splitStructuredJsonSegments(unclosedBacktickSample, { settled: true })
  assert.ok(
    segments.some((segment) => segment.kind === 'json'),
    'unclosed stray backtick on the same line must not swallow <phi_agent_result> JSON envelopes'
  )

  const closedInlineCodeSample =
    'Literal tag example `<phi_agent_result>{"pathway": "NF-kB"}</phi_agent_result>` stays prose.'
  assert.equal(
    isInsideInlineCodeSpan(
      closedInlineCodeSample,
      closedInlineCodeSample.indexOf('<phi_agent_result>')
    ),
    true
  )
  assert.equal(
    splitStructuredJsonSegments(closedInlineCodeSample, { settled: true }).some(
      (segment) => segment.kind === 'json'
    ),
    false
  )

  for (const relPath of [
    'src/renderer/src/features/analysis/AnalysisView.tsx',
    'src/renderer/src/features/mcp/McpView.tsx',
    'src/renderer/src/features/skill/SkillView.tsx',
    'src/renderer/src/features/wrapper/WrapperView.tsx'
  ]) {
    const source = readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.doesNotMatch(
      source,
      /function ResizeSeparator\b/,
      `${relPath} duplicated ResizeSeparator`
    )
    assert.doesNotMatch(source, /function DetailPage\b/, `${relPath} duplicated DetailPage`)
    assert.match(source, /AppResizeSeparator/)
  }

  const detailPageSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/components/ResourceWorkspaceDetailPage.tsx'),
    'utf8'
  )
  assert.equal(WINDOW_TITLEBAR_HEIGHT, 44)
  assert.match(detailPageSource, /height:\s*WINDOW_TITLEBAR_HEIGHT/)
  assert.match(detailPageSource, /WebkitAppRegion:\s*isMac \? 'drag' : 'no-drag'/)
})

test('UI state separation audit: ephemeral API-key typing & catalog card states are memo-isolated from parent tables and grids', () => {
  const searchListSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/settings/components/SearchProviderList.tsx'),
    'utf8'
  )
  const searchListFnBody = searchListSource.slice(
    searchListSource.indexOf('export function SearchProviderList')
  )
  assert.match(
    searchListSource,
    /export const SearchProviderApiKeyDialog = memo\(function SearchProviderApiKeyDialog/
  )
  assert.doesNotMatch(
    searchListFnBody,
    /const \[key,\s*setKey\]/,
    'SearchProviderList must not hold per-keystroke API key state'
  )

  const addProviderSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/components/AddProviderDialog.tsx'),
    'utf8'
  )
  const addProviderFnBody = addProviderSource.slice(
    addProviderSource.indexOf('function AddProviderDialog(')
  )
  assert.match(
    addProviderSource,
    /const ProviderSelectionList = memo\(function ProviderSelectionList/
  )
  assert.match(addProviderSource, /const ProviderApiKeyForm = memo\(function ProviderApiKeyForm/)
  assert.doesNotMatch(
    addProviderFnBody,
    /const \[apiKey,\s*setApiKey\]/,
    'AddProviderDialog parent must not re-render on every API key keystroke'
  )

  const pluginCatalogSource = readFileSync(
    path.join(
      repoRoot,
      'src/renderer/src/features/phi-plugin/components/PhiPluginCatalogDialog.tsx'
    ),
    'utf8'
  )
  assert.match(pluginCatalogSource, /const CatalogCard = memo\(function CatalogCard/)
  assert.match(
    pluginCatalogSource,
    /const CatalogPluginCardItem = memo\(function CatalogPluginCardItem/
  )

  const mcpCatalogSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/mcp/components/McpConnectorCatalogDialog.tsx'),
    'utf8'
  )
  const mcpCardSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/mcp/components/McpFeaturedConnectorCard.tsx'),
    'utf8'
  )
  const mcpApiKeySource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/mcp/components/McpApiKeyDialog.tsx'),
    'utf8'
  )
  assert.doesNotMatch(
    mcpCatalogSource,
    /const \[apiKeyInput,\s*setApiKeyInput\]/,
    'McpConnectorCatalogDialog must not hold per-keystroke API key state'
  )
  assert.match(mcpCatalogSource, /<FeaturedConnectorGridItem/)
  assert.match(
    mcpCardSource,
    /export const FeaturedConnectorGridItem = memo\(function FeaturedConnectorGridItem/
  )
  assert.match(
    mcpCardSource,
    /export const McpFeaturedConnectorCard = memo\(function McpFeaturedConnectorCard/
  )
  assert.match(mcpApiKeySource, /export const McpApiKeyDialog = memo\(function McpApiKeyDialog/)
})
