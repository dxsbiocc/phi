import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import StructuredJsonView from '../src/renderer/src/components/chat/StructuredJsonView'
import {
  hasNestedContainers,
  jsonContainerSummary,
  parseStructuredJson
} from '../src/renderer/src/lib/structuredJson'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  PHI_ENV_REQUEST_DESCRIPTION,
  buildEnvRequestTool
} from '../src/main/agent/content/env-request-tool'

test('parseStructuredJson accepts valid JSON objects and arrays and rejects primitives or prose', () => {
  assert.deepEqual(parseStructuredJson('{"a":1,"b":[true,null,"ok"]}'), {
    a: 1,
    b: [true, null, 'ok']
  })
  assert.deepEqual(parseStructuredJson('  [1, {"k": "v"}]  '), [1, { k: 'v' }])
  assert.equal(parseStructuredJson(''), null)
  assert.equal(parseStructuredJson('plain prose'), null)
  assert.equal(parseStructuredJson('"just a string"'), null)
  assert.equal(parseStructuredJson('42'), null)
  assert.equal(parseStructuredJson('true'), null)
  assert.equal(parseStructuredJson('null'), null)
  assert.equal(parseStructuredJson('{"truncated": true'), null)
  assert.equal(parseStructuredJson('{"a": 1}\n... (preview truncated)'), null)
})

test('jsonContainerSummary and hasNestedContainers report structure accurately', () => {
  assert.deepEqual(jsonContainerSummary({ a: 1, b: 2 }), { kind: 'object', count: 2 })
  assert.deepEqual(jsonContainerSummary([1, 2, 3]), { kind: 'array', count: 3 })
  assert.equal(hasNestedContainers({ a: 1, b: 'text', emptyObj: {}, emptyArr: [] }), false)
  assert.equal(hasNestedContainers({ a: 1, nested: { x: 1 } }), true)
  assert.equal(hasNestedContainers([{ x: 1 }]), true)
})

test('StructuredJsonView renders localized headers and typed values cleanly', () => {
  const value = {
    status: 'completed',
    count: 430,
    verified: true,
    note: null,
    empty: '',
    evidence: ['a.tsv', 'b.txt']
  }

  setUiLanguage('en')
  const enHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(StructuredJsonView, { value })
    )
  )
  assert.match(enHtml, /data-phi-structured-json="true"/)
  assert.match(enHtml, /6 keys/)
  assert.match(enHtml, /Tree/)
  assert.match(enHtml, /Raw/)
  assert.match(enHtml, /Expand all/)
  assert.match(enHtml, /430/)
  assert.match(enHtml, /true/)
  assert.match(enHtml, /null/)

  setUiLanguage('zh-CN')
  const zhHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(StructuredJsonView, { value })
    )
  )
  assert.match(zhHtml, /6 个字段/)
  assert.match(zhHtml, /树形/)
  assert.match(zhHtml, /源码/)
  assert.match(zhHtml, /全部展开/)
  setUiLanguage('en')
})

test('env_request tool description instructs bundling all packages in a single call', () => {
  assert.match(PHI_ENV_REQUEST_DESCRIPTION, /single call/i)
  assert.match(PHI_ENV_REQUEST_DESCRIPTION, /conda-forge and bioconda/i)
  const tool = buildEnvRequestTool(async () => ({}), {
    runtimeSessionId: 'rt-1',
    requireEnvironment: true
  })
  const props = (tool.parameters as { properties: { packages: { description: string } } })
    .properties
  assert.match(props.packages.description, /one request/i)
})
