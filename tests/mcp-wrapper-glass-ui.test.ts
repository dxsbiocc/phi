import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Alert, ThemeProvider } from '@mui/material'

import type { FeaturedMcpConnector } from '../src/shared/mcpConnectorCatalog'
import type { WrapperCompositionManifest } from '../src/shared/wrapperCompositionManifestTypes'
import { createMinimalTheme } from '../src/renderer/src/minimalTheme'
import { createAppTheme } from '../src/renderer/src/theme'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { McpFeaturedConnectorDetails } from '../src/renderer/src/features/mcp/components/McpFeaturedConnectorDetails'
import { McpConnectorSetupStatus } from '../src/renderer/src/features/mcp/components/McpConnectorSetupStatus'
import { McpToolList } from '../src/renderer/src/features/mcp/components/McpToolList'
import { WrapperContractSections } from '../src/renderer/src/features/wrapper/components/WrapperContract'

const noop = (): void => undefined
const repoRoot = process.cwd()

afterEach(() => setUiLanguage('en'))

test('Composio and featured connector details render static auth/runtime notes without MuiAlert slabs', () => {
  setUiLanguage('zh-CN')
  const theme = createAppTheme('light')

  const composio: FeaturedMcpConnector = {
    id: 'composio',
    version: '1.0.0',
    name: 'Composio Connect',
    description: 'Connect to 1,000+ SaaS tools and developer apps',
    overview: 'Managed integration layer for AI agents.',
    publisher: 'Composio',
    category: '生产力',
    transport: 'http',
    signIn: '需要登录',
    oauthAuthorizationOrigin: 'https://backend.composio.dev',
    url: 'https://mcp.composio.dev/mcp',
    added: true
  }

  const composioHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(McpFeaturedConnectorDetails, {
        connector: composio,
        server: {
          id: 'composio',
          name: 'composio',
          url: 'https://mcp.composio.dev/mcp',
          managed: true,
          enabled: true,
          status: 'configured'
        },
        authStatus: 'authenticated',
        busy: false,
        toolNames: ['COMPOSIO_SEARCH_TOOLS'],
        toolsLoading: false,
        toolsError: null,
        onAdd: noop,
        onRemove: noop,
        onAuthorize: noop,
        onApiKey: noop,
        onEnabledChange: noop,
        onRetry: noop
      })
    )
  )

  assert.match(composioHtml, /登录 Composio 后可按需授权各个应用/)
  assert.match(composioHtml, /data-phi-mcp-inline-note="plain"/)
  assert.doesNotMatch(composioHtml, /MuiAlert-root/)

  const verifiedReadyHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(McpConnectorSetupStatus, {
        setup: {
          id: 'biomcp',
          phase: 'ready',
          revision: 1,
          updatedAt: '2026-12-26T00:00:00Z'
        }
      })
    )
  )
  assert.match(verifiedReadyHtml, /data-phi-mcp-inline-note="plain"/)
  assert.doesNotMatch(verifiedReadyHtml, /MuiAlert-root/)

  const toolErrorHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(McpToolList, {
        requiresSignIn: false,
        loading: false,
        names: null,
        error: 'timeout',
        onRetry: noop
      })
    )
  )
  assert.match(toolErrorHtml, /data-phi-mcp-inline-note="inset"/)
  assert.doesNotMatch(toolErrorHtml, /MuiAlert-root/)
})

test('Catalog dialogs route transient sourceNotice and sourceError through AppSnackbar instead of inline Alert banners', () => {
  const mcpCatalog = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/mcp/components/McpConnectorCatalogDialog.tsx'),
    'utf8'
  )
  assert.match(mcpCatalog, /useAppSnackbarMessage\(sourceError,\s*'error'/)
  assert.match(mcpCatalog, /useAppSnackbarMessage\(sourceNotice,\s*'info'/)
  assert.doesNotMatch(mcpCatalog, /<Alert\b/)

  const wrapperCatalog = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/wrapper/components/WrapperCatalogDialog.tsx'),
    'utf8'
  )
  assert.match(wrapperCatalog, /useAppSnackbarMessage\(sourceNotice,\s*'info'/)
})

test('Global MuiAlert theme uses translucent rgba fills and 1px hairline borders in both light and dark modes', () => {
  for (const mode of ['light', 'dark'] as const) {
    for (const theme of [createMinimalTheme(mode), createAppTheme(mode)]) {
      for (const severity of ['info', 'warning', 'error', 'success'] as const) {
        const html = renderToStaticMarkup(
          createElement(
            ThemeProvider,
            { theme },
            createElement(Alert, { severity }, 'Translucent glass alert')
          )
        )
        const bgMatches = [...html.matchAll(/background-color:\s*([^;}]+)/gi)].map((m) =>
          m[1].trim()
        )
        assert.ok(bgMatches.length > 0)
        assert.match(bgMatches[bgMatches.length - 1], /^rgba\(/i)
        assert.match(html, /border:\s*1px solid rgba\(/i)
      }
    }
  }
})

test('Wrapper parameter lists, options filter, and flow diagram use atmospheric glass tokens instead of opaque white surfaces', () => {
  setUiLanguage('zh-CN')
  const alphafoldManifest: WrapperCompositionManifest = {
    id: 'official/modules/alphafold',
    name: '3 Structure Prediction',
    summary: 'Predict biomolecular structures with AlphaFold 3.',
    params: {
      inputs: { kind: 'input', type: 'path_glob', required: false, description: 'Input JSONs' },
      model_dir: { kind: 'input', type: 'path', required: true, description: 'Model parameters' },
      opt1: { kind: 'option', type: 'string', required: false, description: 'Option 1' },
      opt2: { kind: 'option', type: 'string', required: false, description: 'Option 2' },
      opt3: { kind: 'option', type: 'string', required: false, description: 'Option 3' },
      opt4: { kind: 'option', type: 'string', required: false, description: 'Option 4' },
      opt5: { kind: 'option', type: 'string', required: false, description: 'Option 5' },
      opt6: { kind: 'option', type: 'string', required: false, description: 'Option 6' },
      opt7: { kind: 'option', type: 'string', required: false, description: 'Option 7' }
    },
    outputs: {
      structures: { type: 'dir', path: 'results/*.cif', primary: true }
    }
  }

  const lightHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createAppTheme('light') },
      createElement(WrapperContractSections, {
        manifest: alphafoldManifest,
        highlightedParamKey: 'input:model_dir'
      })
    )
  )

  assert.match(lightHtml, /data-phi-wrapper-contract-list="inputs"/)
  assert.match(lightHtml, /data-phi-wrapper-contract-list="options"/)
  assert.match(lightHtml, /data-phi-wrapper-options-filter="true"/)
  assert.match(lightHtml, /var\(--phi-workspace-border-color/)
  assert.match(lightHtml, /var\(--phi-workspace-divider-color/)
  assert.doesNotMatch(lightHtml, /rgba\(255,\s*255,\s*255,\s*0\.62\)/)

  for (const relPath of [
    'src/renderer/src/features/wrapper/components/WrapperContract.tsx',
    'src/renderer/src/features/wrapper/components/WrapperFlowDiagram.tsx',
    'src/renderer/src/features/wrapper/components/WrapperRunRemediationCard.tsx'
  ]) {
    const source = readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.doesNotMatch(source, /background\.paper/)
    assert.doesNotMatch(source, /0\.62\)/)
  }
})
