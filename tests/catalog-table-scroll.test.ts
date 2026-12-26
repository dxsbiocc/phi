import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const path = 'src/renderer/src/components/catalog/CatalogBrowseLayout.tsx'
const syntax = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
let resetEffect: ts.Expression | undefined
const visit = (node: ts.Node): void => {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(syntax) === 'useEffect' &&
    node.arguments[0]?.getText(syntax).includes('resultsRef')
  ) {
    resetEffect = node.arguments[0]
  }
  ts.forEachChild(node, visit)
}
visit(syntax)
assert.ok(resetEffect)
const effect = ts.transpileModule(`const reset = ${resetEffect.getText(syntax)}; reset();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText

test('catalog query, group or page changes reset the internal table scroller', () => {
  const table = { scrollTop: 180 }
  const results = {
    scrollTop: 0,
    querySelector: (selector: string) =>
      selector === '[data-phi-catalog-table-scroll]' ? table : null
  }
  runInNewContext(effect, { resultsRef: { current: results } })
  assert.equal(table.scrollTop, 0)
  assert.equal(results.scrollTop, 0)
})

test('catalog tables and browse layouts do not reserve classic scrollbar gutters', () => {
  const table = readFileSync('src/renderer/src/components/catalog/CatalogResultsTable.tsx', 'utf8')
  const layout = readFileSync('src/renderer/src/components/catalog/CatalogBrowseLayout.tsx', 'utf8')
  assert.doesNotMatch(table, /scrollbarGutter/)
  assert.match(table, /var\(--phi-workspace-bg-color/)
  assert.match(table, /borderCollapse: 'separate'/)
  assert.match(table, /width: '100%'/)
  assert.doesNotMatch(layout, /scrollbarGutter/)
  assert.doesNotMatch(layout, /bgcolor: 'background\.default'/)
  assert.match(layout, /workspaceChromeDividerColor/)
  assert.doesNotMatch(layout, /key=\{`\$\{selectedGroupId\}:\$\{page\}`\}/)
  assert.match(layout, /px: 3/)
  assert.match(layout, /pt: 1/)
  assert.match(layout, /pb: 2\.5/)
})

test('catalog dialogs share atmospheric surfaces, bloom transitions, and reduced-motion guards', () => {
  const paging = readFileSync('src/renderer/src/components/catalog/catalogPaging.ts', 'utf8')
  const motion = readFileSync('src/renderer/src/components/catalog/catalogMotion.ts', 'utf8')
  const grid = readFileSync('src/renderer/src/components/catalog/CatalogCardGrid.tsx', 'utf8')
  const table = readFileSync('src/renderer/src/components/catalog/CatalogResultsTable.tsx', 'utf8')
  const addButton = readFileSync('src/renderer/src/components/catalog/CatalogAddButton.tsx', 'utf8')
  const connectorCard = readFileSync(
    'src/renderer/src/features/mcp/components/ConnectorCatalogCardFrame.tsx',
    'utf8'
  )
  const pluginDialog = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginCatalogDialog.tsx',
    'utf8'
  )
  const connectorDialog = readFileSync(
    'src/renderer/src/features/mcp/components/McpConnectorCatalogDialog.tsx',
    'utf8'
  )
  const settingsDialog = readFileSync('src/renderer/src/components/SettingsDialog.tsx', 'utf8')
  const atmosphere = readFileSync('src/renderer/src/lib/workspaceAtmosphere.ts', 'utf8')
  assert.match(paging, /workspaceGlassDialogSurface/)
  assert.match(settingsDialog, /workspaceGlassDialogSurface/)
  assert.match(atmosphere, /backdropFilter: 'blur\(28px\) saturate\(1\.9\)'/)
  assert.match(atmosphere, /clampDarkSkyStop/)
  assert.match(paging, /DialogBloomTransition/)
  assert.match(motion, /cubic-bezier\(0\.22, 1, 0\.36, 1\)/)
  assert.match(motion, /translate3d\(0, -6px, 0\)/)
  assert.match(motion, /data-phi-catalog-card="true"\]:not\(:hover\)/)
  assert.match(motion, /scale\(1\.07\)/)
  assert.match(motion, /radial-gradient\(320px circle at var\(--phi-glow-x/)
  assert.match(motion, /prefers-reduced-motion: reduce/)
  const skeleton = readFileSync('src/renderer/src/components/catalog/CatalogSkeleton.tsx', 'utf8')
  const delayedLoading = readFileSync(
    'src/renderer/src/components/catalog/useDelayedLoading.ts',
    'utf8'
  )
  const skillDialog = readFileSync(
    'src/renderer/src/features/skill/components/SkillCatalogDialog.tsx',
    'utf8'
  )
  const wrapperDialog = readFileSync(
    'src/renderer/src/features/wrapper/components/WrapperCatalogDialog.tsx',
    'utf8'
  )
  const officialWrapper = readFileSync(
    'src/renderer/src/features/wrapper/components/OfficialWrapperCatalog.tsx',
    'utf8'
  )
  assert.match(grid, /IntersectionObserver/)
  assert.match(grid, /observer\.unobserve\(target\)/)
  assert.match(grid, /threshold: 0\.14/)
  assert.match(grid, /requestAnimationFrame/)
  assert.match(grid, /detach/)
  assert.match(grid, /--phi-glow-x/)
  assert.match(motion, /catalogCardActionButtonSx/)
  assert.match(delayedLoading, /CATALOG_SKELETON_DELAY_MS/)
  assert.match(delayedLoading, /useDelayedLoading/)
  assert.match(skeleton, /CatalogCardGridSkeleton/)
  assert.match(skeleton, /CatalogTableSkeletonRows/)
  assert.match(skeleton, /prefersReducedMotion/)
  assert.match(table, /catalogRowEnterKeyframes/)
  assert.match(table, /--phi-row-delay/)
  assert.match(table, /CatalogTableSkeletonRows/)
  assert.match(table, /prefers-reduced-motion: reduce/)
  assert.match(addButton, /prefers-reduced-motion: reduce/)
  assert.match(connectorCard, /catalogCardSurfaceSx/)
  assert.match(pluginDialog, /CatalogCardGrid/)
  assert.match(pluginDialog, /CatalogRevealCardSlot/)
  assert.match(pluginDialog, /CatalogCardGridSkeleton/)
  assert.match(connectorDialog, /CatalogCardGrid/)
  assert.match(connectorDialog, /CatalogRevealCardSlot/)
  assert.match(connectorDialog, /CatalogCardGridSkeleton/)
  assert.match(skillDialog, /loading=\{loading/)
  assert.match(wrapperDialog, /loading=\{loading && choices\.length === 0\}/)
  assert.match(officialWrapper, /loading=\{loading && !page\}/)
})

test('catalog browse header row stays fixed so list/detail does not shift the shell', () => {
  const layout = readFileSync('src/renderer/src/components/catalog/CatalogBrowseLayout.tsx', 'utf8')
  const paging = readFileSync('src/renderer/src/components/catalog/catalogPaging.ts', 'utf8')
  assert.match(layout, /md: '72px minmax\(0, 1fr\)'/)
  assert.match(layout, /height: 72/)
  assert.match(layout, /bgcolor: 'transparent'/)
  assert.doesNotMatch(layout, /catalogRailBg/)
  assert.match(paging, /width: 'min\(1120px, calc\(100vw - 96px\)\)'/)
  assert.match(paging, /minHeight: 'min\(720px, calc\(100vh - 96px\)\)'/)
  assert.match(paging, /borderRadius: SETTINGS_RADIUS\.shell/)
  assert.match(paging, /overflowY: 'hidden'/)
})

test('catalog reset tolerates loading and empty content without a table', () => {
  const results = { scrollTop: 0, querySelector: () => null }
  assert.doesNotThrow(() => runInNewContext(effect, { resultsRef: { current: results } }))
  assert.doesNotThrow(() => runInNewContext(effect, { resultsRef: { current: null } }))
})
