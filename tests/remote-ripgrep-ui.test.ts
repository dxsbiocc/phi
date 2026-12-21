import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it } from 'node:test'

import { ThemeProvider, createTheme } from '@mui/material/styles'

import { RemoteHostEnvironmentEditor } from '../src/renderer/src/features/wrapper/components/RemoteHostEnvironmentEditor'
import { HOST } from './helpers/remoteRuntimeRootUiFixtures'

describe('remote ripgrep settings UI', () => {
  it('keeps installation controls out of the simplified remote environment form', () => {
    const markup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(RemoteHostEnvironmentEditor, {
          host: { ...HOST, runtimeRoot: '~/.phi/runtime' },
          busy: false,
          onSave: () => undefined
        })
      )
    )

    assert.match(markup, /micromamba path/)
    assert.doesNotMatch(markup, /Install \/ update micromamba/)
    assert.doesNotMatch(markup, /Install ripgrep/)
    assert.doesNotMatch(markup, /The runtime root must/)
  })

  it('groups sections, collapses advanced tool overrides by default, and renders shared roots as rows', () => {
    const markup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(RemoteHostEnvironmentEditor, {
          host: {
            ...HOST,
            runtimeRoot: '~/.phi/runtime',
            sharedEnvRoots: ['/shared/phi-runtime', '/shared/lab-envs'],
            toolPaths: {
              nextflow: '/data/miniconda3/envs/nextflow/bin/nextflow',
              singularity: '/data/apptainer-env/bin/apptainer'
            }
          },
          busy: false,
          onSave: () => undefined
        })
      )
    )

    assert.match(markup, /Runtime &amp; Environments/)
    assert.match(markup, /Reference Data/)
    assert.match(markup, /Advanced: Tool path overrides/)
    assert.match(markup, /2 customized/)
    assert.match(markup, /aria-expanded="false"/)
    assert.match(markup, /\/shared\/phi-runtime/)
    assert.match(markup, /\/shared\/lab-envs/)
    assert.doesNotMatch(markup, /MuiChip-root/)
  })
})
