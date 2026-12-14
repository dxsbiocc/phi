import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import StructuredJsonView from '../src/renderer/src/components/chat/StructuredJsonView'
import {
  hasNestedContainers,
  jsonContainerSummary,
  parseStructuredJson,
  splitStructuredJsonSegments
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

test('splitStructuredJsonSegments extracts specialist-reported and fenced JSON while keeping prose/code markdown', () => {
  const partialPayload = {
    originalQuestion: 'Which genes overlap?',
    status: 'partial',
    counts: [12, 430]
  }
  const partialText = `Specialist outcome: partial.\n\n${JSON.stringify(partialPayload, null, 2)}`
  assert.deepEqual(splitStructuredJsonSegments(partialText), [
    { kind: 'markdown', text: 'Specialist outcome: partial.' },
    {
      kind: 'json',
      value: partialPayload,
      raw: JSON.stringify(partialPayload, null, 2)
    }
  ])

  const blockedPayload = { reason: 'missing FASTQ', required: ['R1.fq.gz', 'R2.fq.gz'] }
  const blockedText = `Specialist outcome: blocked.\r\nMissing inputs: R1.fq.gz, R2.fq.gz\r\n\r\n${JSON.stringify(blockedPayload)}\r\n`
  assert.deepEqual(splitStructuredJsonSegments(blockedText), [
    {
      kind: 'markdown',
      text: 'Specialist outcome: blocked.\r\nMissing inputs: R1.fq.gz, R2.fq.gz'
    },
    {
      kind: 'json',
      value: blockedPayload,
      raw: JSON.stringify(blockedPayload)
    }
  ])

  const fencedText = [
    'Here are the summary metrics:',
    '',
    '```json',
    '{"sample":"S1","reads":1200}',
    '```',
    '',
    'Review the table above.'
  ].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(fencedText), [
    { kind: 'markdown', text: 'Here are the summary metrics:' },
    {
      kind: 'json',
      value: { sample: 'S1', reads: 1200 },
      raw: '{"sample":"S1","reads":1200}'
    },
    { kind: 'markdown', text: 'Review the table above.' }
  ])

  const escapedText = 'Result:\n\n{"note":"a } \\"}\\" b"}'
  assert.deepEqual(splitStructuredJsonSegments(escapedText), [
    { kind: 'markdown', text: 'Result:' },
    {
      kind: 'json',
      value: { note: 'a } "}" b' },
      raw: '{"note":"a } \\"}\\" b"}'
    }
  ])

  const truncatedText = 'Specialist outcome: partial.\n\n{"originalQuestion":"unterminated'
  assert.deepEqual(splitStructuredJsonSegments(truncatedText), [
    { kind: 'markdown', text: truncatedText }
  ])

  const ordinaryMarkdown = [
    'Set notation {1, 2} inline and footnote marker:',
    '',
    '[1]',
    '',
    '{}',
    '',
    '```python',
    '{"a": 1}',
    '```'
  ].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(ordinaryMarkdown), [
    { kind: 'markdown', text: ordinaryMarkdown }
  ])

  // CommonMark: 4-space indented fence-like line must not swallow following JSON
  const indentedFenceBeforeJson = ['    ```', '', '{"ok": true, "items": [1, 2]}'].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(indentedFenceBeforeJson), [
    { kind: 'markdown', text: '    ```' },
    {
      kind: 'json',
      value: { ok: true, items: [1, 2] },
      raw: '{"ok": true, "items": [1, 2]}'
    }
  ])

  // Mismatched braces and large repeated bracket-prefixed prose stay fast and accurate
  const prosePrefix = Array.from({ length: 1500 }, (_, i) => `[Step ${i}] running analysis`).join(
    '\n'
  )
  const payload = { status: 'done', count: 1500 }
  const bigMixed = `${prosePrefix}\n{]\n\n${JSON.stringify(payload)}`
  const startMs = Date.now()
  const bigSegments = splitStructuredJsonSegments(bigMixed)
  assert.ok(Date.now() - startMs < 500, 'scanner must stay linear on large bracketed prose')
  assert.equal(bigSegments.length, 2)
  assert.equal(bigSegments[0].kind, 'markdown')
  assert.deepEqual(bigSegments[1], {
    kind: 'json',
    value: payload,
    raw: JSON.stringify(payload)
  })
})

test('splitStructuredJsonSegments unwraps <phi_agent_result> blocks and suppresses unclosed streaming envelopes', () => {
  const payload = {
    status: 'completed',
    missingInputs: [],
    research: {
      subquestion: 'Which pathways are enriched?',
      answer: 'TNF signaling'
    }
  }
  const singleLine = `<phi_agent_result>${JSON.stringify(payload)}</phi_agent_result>\n\nSummary narrative here.`
  assert.deepEqual(splitStructuredJsonSegments(singleLine), [
    {
      kind: 'json',
      value: payload,
      raw: JSON.stringify(payload),
      label: 'JSON · Agent Result'
    },
    { kind: 'markdown', text: 'Summary narrative here.' }
  ])

  const multiLine = [
    '<phi_agent_result>',
    JSON.stringify(payload, null, 2),
    '</phi_agent_result>',
    '',
    '## Audit findings',
    'All checks passed.'
  ].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(multiLine), [
    {
      kind: 'json',
      value: payload,
      raw: JSON.stringify(payload, null, 2),
      label: 'JSON · Agent Result'
    },
    { kind: 'markdown', text: '## Audit findings\nAll checks passed.' }
  ])

  // Inline adjacent prose before and after <phi_agent_result> on the same line
  const inlineAdjacent = `Lead-in: <phi_agent_result>${JSON.stringify(payload)}</phi_agent_result>Existing audit outputs used.`
  assert.deepEqual(splitStructuredJsonSegments(inlineAdjacent), [
    { kind: 'markdown', text: 'Lead-in:' },
    {
      kind: 'json',
      value: payload,
      raw: JSON.stringify(payload),
      label: 'JSON · Agent Result'
    },
    { kind: 'markdown', text: 'Existing audit outputs used.' }
  ])

  // Streaming unclosed envelope must never leak raw <phi_agent_result> tags
  assert.deepEqual(splitStructuredJsonSegments('<phi_agent_result>{"status":"comp'), [])
  assert.deepEqual(splitStructuredJsonSegments('Working...\n\n<phi_agent_result>{"status":"comp'), [
    { kind: 'markdown', text: 'Working...' }
  ])
  assert.deepEqual(splitStructuredJsonSegments('Lead-in: <phi_agent_result>{"status":"comp'), [
    { kind: 'markdown', text: 'Lead-in:' }
  ])

  // Settled / truncated unclosed envelope must unwrap and preserve content instead of rendering blank
  assert.deepEqual(
    splitStructuredJsonSegments('<phi_agent_result>{"status":"comp\n\n... truncated', {
      settled: true
    }),
    [{ kind: 'markdown', text: '{"status":"comp\n\n... truncated' }]
  )

  // Inline code mentions and explanatory prose without a JSON payload must NEVER truncate the reply
  const inlineCodeMention = [
    'Subagents emit a `<phi_agent_result>` block at the end of their report.',
    '',
    'This second paragraph must remain fully visible.'
  ].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(inlineCodeMention), [
    { kind: 'markdown', text: inlineCodeMention }
  ])

  const proseMention = [
    'Use <phi_agent_result> only for structured handoffs.',
    'Do not wrap normal explanations in it.'
  ].join('\n')
  assert.deepEqual(splitStructuredJsonSegments(proseMention), [
    { kind: 'markdown', text: proseMention }
  ])

  // Custom label renders in StructuredJsonView header
  setUiLanguage('en')
  const html = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(StructuredJsonView, { value: payload, label: 'JSON · Agent Result' })
    )
  )
  assert.match(html, /JSON · Agent Result/)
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
