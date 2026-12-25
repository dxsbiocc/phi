import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import type {
  WrapperCompositionCatalogItem,
  WrapperCompositionManifest
} from '../src/shared/wrapperCompositionManifestTypes'
import { WrapperSidebar } from '../src/renderer/src/features/wrapper/WrapperView'
import {
  filterWrappers,
  selectedWrappers,
  visibleWrapperTier
} from '../src/renderer/src/features/wrapper/lib/wrapperSidebar'
import { refreshPackageUpdatesNow } from '../src/renderer/src/features/messages/hooks/useMessages'
import type { PackageUpdateView } from '../src/shared/packageManagerTypes'

const catalog: WrapperCompositionManifest[] = [
  {
    id: 'nf-core/workflows/rnaseq',
    name: 'Transcriptome Analysis',
    summary: 'Quantify RNA-seq reads',
    params: {},
    outputs: {}
  },
  {
    id: 'local/modules/fastqc',
    name: 'Read Quality',
    summary: 'Inspect FASTQ quality',
    params: {},
    outputs: {}
  }
]

test('wrapper search matches display names, canonical ids, descriptions and provider', () => {
  assert.deepEqual(filterWrappers(catalog, '  TRANSCRIPTOME  '), [catalog[0]])
  assert.deepEqual(filterWrappers(catalog, 'rnaseq'), [catalog[0]])
  assert.deepEqual(filterWrappers(catalog, 'quantify'), [catalog[0]])
  assert.deepEqual(filterWrappers(catalog, 'local'), [catalog[1]])
  assert.deepEqual(filterWrappers(catalog, 'no-result'), [])
  assert.deepEqual(filterWrappers(catalog, '   '), catalog)
  assert.equal(catalog.length, 2)
})

test('wrapper search matches both canonical and localized tier names', () => {
  assert.deepEqual(filterWrappers(catalog, 'workflows'), [catalog[0]])
  assert.deepEqual(filterWrappers(catalog, '工作流'), [catalog[0]])
  assert.deepEqual(filterWrappers(catalog, '模块'), [catalog[1]])
})

test('search reveals a matching group while preserving manual collapse outside search', () => {
  const groups = [{ tier: 'workflows' }, { tier: 'modules' }]
  assert.equal(visibleWrapperTier(groups, 'modules', 'quality'), 'modules')
  assert.equal(visibleWrapperTier([groups[1]], 'workflows', 'quality'), 'modules')
  assert.equal(visibleWrapperTier(groups, null, 'quality'), 'workflows')
  assert.equal(visibleWrapperTier(groups, null, ''), null)
  assert.equal(visibleWrapperTier(groups, 'modules', ''), 'modules')
  assert.equal(visibleWrapperTier([], 'modules', 'no-result'), null)
})

test('wrapper sidebar exposes search and keeps a selected item beyond its initial page visible', () => {
  const modules = Array.from({ length: 30 }, (_, index) => ({
    ...catalog[1],
    id: `local/modules/m${String(index).padStart(2, '0')}`,
    name: `Module ${index}`
  }))
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(WrapperSidebar, {
        catalog: modules,
        selectedId: modules[25].id,
        isLoading: false,
        onSelect: () => undefined,
        onRefresh: () => undefined
      })
    )
  )
  assert.match(markup, /aria-label="Search Wrappers"/)
  assert.match(markup, /aria-label="Discover"/)
  assert.match(markup, /aria-haspopup="dialog"/)
  assert.match(markup, /title="m25"/)
  assert.doesNotMatch(markup, /title="m26"/)
  assert.match(markup, /4 more/)
  assert.match(markup, /No Wrappers in Workflows/)
  assert.match(markup, /No Wrappers in Subworkflows/)
})

test('wrapper sidebar excludes untouched bundled packages and keeps explicitly disabled choices', () => {
  const entries: WrapperCompositionCatalogItem[] = [
    {
      ...catalog[0],
      packageId: 'workflow-nf-core-rnaseq',
      packageSelected: false,
      packageEnabled: false
    },
    {
      ...catalog[1],
      packageId: 'module-nf-core-fastqc',
      enablementId: 'module-nf-core-fastqc',
      packageSelected: true,
      packageEnabled: false
    },
    { ...catalog[1], id: 'custom/modules/my-qc', enablementId: 'custom-qc', packageEnabled: true }
  ]
  assert.deepEqual(selectedWrappers(entries), entries.slice(1))
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(WrapperSidebar, {
        catalog: entries,
        selectedId: entries[1].id,
        isLoading: false,
        onSelect: () => undefined,
        onRefresh: () => undefined,
        onSetPackageEnabled: async () => true
      })
    )
  )
  assert.doesNotMatch(markup, /data-phi-catalog-row="workflow-nf-core-rnaseq"/)
  assert.match(markup, /data-phi-catalog-row="module-nf-core-fastqc"/)
  assert.match(markup, /data-phi-catalog-status="disabled"/)
  assert.match(markup, /data-phi-catalog-status="enabled"/)
  assert.match(markup, /aria-label="Enable fastqc"/)
  assert.match(markup, /aria-label="Disable my-qc"/)
  assert.match(markup, /aria-label="Uninstall fastqc"/)
  assert.match(markup, /aria-label="Uninstall my-qc"/)
  assert.match(markup, /1\/2 enabled/)
})

test('wrapper sidebar unifies summary into the update card and filters updatable entries', async () => {
  const entries: WrapperCompositionCatalogItem[] = [
    {
      ...catalog[0],
      packageId: 'workflow-nf-core-rnaseq',
      enablementId: 'workflow-nf-core-rnaseq',
      packageSelected: true,
      packageEnabled: true
    },
    {
      ...catalog[1],
      packageId: 'module-nf-core-fastqc',
      enablementId: 'module-nf-core-fastqc',
      packageSelected: true,
      packageEnabled: true
    }
  ]
  const pendingUpdate: PackageUpdateView = {
    id: 'module-nf-core-fastqc',
    type: 'wrapper',
    title: 'FastQC',
    currentVersion: '1.0.0',
    newVersion: '1.1.4',
    registryId: 'official-website',
    registryPath: '/tmp/registry',
    trust: 'official'
  }
  const previousWindow = (globalThis as { window?: unknown }).window
  try {
    ;(globalThis as { window?: unknown }).window = {
      api: {
        listPackageUpdates: async () => [pendingUpdate]
      }
    }
    await refreshPackageUpdatesNow()

    const withBanner = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(WrapperSidebar, {
          catalog: entries,
          selectedId: entries[0].id,
          isLoading: false,
          onSelect: () => undefined,
          onRefresh: () => undefined
        })
      )
    )
    assert.match(withBanner, /data-phi-wrapper-updates-banner="true"/)
    assert.match(withBanner, /2\/2 enabled/)
    assert.match(withBanner, /1 update/)
    assert.match(withBanner, /Updates only/)
    assert.match(withBanner, /Update all/)
    assert.match(withBanner, /data-phi-wrapper-update-dot="module-nf-core-fastqc"/)

    const filtered = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(WrapperSidebar, {
          catalog: entries,
          selectedId: entries[1].id,
          isLoading: false,
          showUpdatesOnly: true,
          onSelect: () => undefined,
          onRefresh: () => undefined
        })
      )
    )
    assert.match(filtered, /Show all/)
    assert.match(filtered, /data-phi-catalog-row="module-nf-core-fastqc"/)
    assert.doesNotMatch(filtered, /data-phi-catalog-row="workflow-nf-core-rnaseq"/)
  } finally {
    ;(globalThis as { window?: unknown }).window = {
      api: {
        listPackageUpdates: async () => []
      }
    }
    await refreshPackageUpdatesNow()
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = previousWindow
    }
  }
})
