import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HIDDEN_PHI_PROTOCOL_TAGS,
  parseCapabilitiesBlock,
  splitPhiProtocolSegments,
  stripPhiProtocolBlocks
} from '../src/renderer/src/lib/phiProtocolTags'
import { splitStructuredJsonSegments } from '../src/renderer/src/lib/structuredJson'
import { messageContentTitleText } from '../src/shared/sessionTitle'

test('splitPhiProtocolSegments extracts <phi_capabilities> into a protocol segment', () => {
  const input = [
    'Before context.',
    '',
    '<phi_capabilities>',
    'MCP Servers:',
    '- github [native]: GitHub issues and PRs',
    '- pubmed [activate]: Biomedical literature search',
    '- broken [unavailable]: Missing token',
    '',
    'Wrappers:',
    '- fastqc — Quality control for FASTQ files',
    '',
    'Skills:',
    '- nature-figure — Publication-grade scientific figures',
    '',
    'Specialists:',
    '- explorer — Fast codebase inspection',
    '</phi_capabilities>',
    '',
    'After context.'
  ].join('\n')

  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.equal(segments.length, 3)
  assert.deepEqual(segments[0], { kind: 'text', text: 'Before context.' })
  assert.equal(segments[1].kind, 'protocol')
  if (segments[1].kind === 'protocol') {
    assert.equal(segments[1].tag, 'phi_capabilities')
    const parsed = parseCapabilitiesBlock(segments[1].body)
    assert.equal(parsed.length, 4)
    assert.equal(parsed[0].kind, 'mcp')
    assert.deepEqual(parsed[0].items, [
      { name: 'github', status: 'native', detail: 'GitHub issues and PRs' },
      { name: 'pubmed', status: 'activate', detail: 'Biomedical literature search' },
      { name: 'broken', status: 'unavailable', detail: 'Missing token' }
    ])
    assert.equal(parsed[1].kind, 'wrappers')
    assert.deepEqual(parsed[1].items, [
      { name: 'fastqc', detail: 'Quality control for FASTQ files' }
    ])
    assert.equal(parsed[2].kind, 'skills')
    assert.equal(parsed[3].kind, 'specialists')
  }
  assert.deepEqual(segments[2], { kind: 'text', text: 'After context.' })
})

test('splitPhiProtocolSegments extracts attributes on <phi_task_candidates>', () => {
  const input = [
    'Run the analysis.',
    '<phi_task_candidates generation="v1">',
    '{"candidates":[{"id":"wrapper:fastqc"}]}',
    '</phi_task_candidates>'
  ].join('\n')

  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.equal(segments.length, 2)
  assert.deepEqual(segments[0], { kind: 'text', text: 'Run the analysis.' })
  assert.deepEqual(segments[1], {
    kind: 'protocol',
    tag: 'phi_task_candidates',
    attributes: { generation: 'v1' },
    body: '{"candidates":[{"id":"wrapper:fastqc"}]}'
  })
})

test('splitPhiProtocolSegments hides internal directive tags completely', () => {
  for (const tag of HIDDEN_PHI_PROTOCOL_TAGS) {
    const input = `Visible reply.\n\n<${tag}>\ninternal directive payload\n</${tag}>`
    const segments = splitPhiProtocolSegments(input, { settled: true })
    assert.deepEqual(
      segments,
      [{ kind: 'text', text: 'Visible reply.' }],
      `tag ${tag} should be hidden`
    )
  }
})

test('splitPhiProtocolSegments leaves <phi_agent_result> untouched for splitStructuredJsonSegments', () => {
  const input = [
    'Summary:',
    '<phi_agent_result>',
    '{"status":"ok","count":3}',
    '</phi_agent_result>'
  ].join('\n')

  const protocolSegments = splitPhiProtocolSegments(input, { settled: true })
  assert.equal(protocolSegments.length, 1)
  assert.equal(protocolSegments[0].kind, 'text')
  if (protocolSegments[0].kind === 'text') {
    const jsonSegments = splitStructuredJsonSegments(protocolSegments[0].text, { settled: true })
    assert.equal(jsonSegments.length, 2)
    assert.equal(jsonSegments[0].kind, 'markdown')
    assert.equal(jsonSegments[1].kind, 'json')
    if (jsonSegments[1].kind === 'json') {
      assert.equal(jsonSegments[1].label, 'JSON · Agent Result')
      assert.deepEqual(jsonSegments[1].value, { status: 'ok', count: 3 })
    }
  }
})

test('splitPhiProtocolSegments preserves fenced code blocks and inline code spans verbatim', () => {
  const input = [
    'Use `<phi_capabilities>` to inspect capabilities.',
    '',
    '```xml',
    '<phi_capabilities>',
    'MCP Servers:',
    '- demo [native]: example',
    '</phi_capabilities>',
    '```'
  ].join('\n')

  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.deepEqual(segments, [{ kind: 'text', text: input }])
})

test('splitPhiProtocolSegments suppresses unclosed block-level and partial opening tags during streaming', () => {
  const streaming = 'Hello\n\n<phi_capabilities>\nMCP Servers:\n- github [native]'
  assert.deepEqual(splitPhiProtocolSegments(streaming, { settled: false }), [
    { kind: 'text', text: 'Hello' }
  ])

  const partialOpen = 'Hello\n\n<phi_capabil'
  assert.deepEqual(splitPhiProtocolSegments(partialOpen, { settled: false }), [
    { kind: 'text', text: 'Hello' }
  ])

  const partialWithAttrs = 'Hello\n\n<phi_task_candidates generation="v1"'
  assert.deepEqual(splitPhiProtocolSegments(partialWithAttrs, { settled: false }), [
    { kind: 'text', text: 'Hello' }
  ])

  const strayInline = 'The <phi_capabilities> tag is mentioned inline without closing.'
  assert.deepEqual(splitPhiProtocolSegments(strayInline, { settled: true }), [
    { kind: 'text', text: strayInline }
  ])

  const unclosedHidden = 'Hello\n\n<phi_next_action_instruction>\nChoose one'
  assert.deepEqual(splitPhiProtocolSegments(unclosedHidden, { settled: true }), [
    { kind: 'text', text: 'Hello' }
  ])
})

test('adversarial: same-line tag followed by multiline tag, self-closing tags, and whitespace closing tags', () => {
  const input = [
    '<phi_steer>one</phi_steer> <phi_task_candidates generation="v1">',
    '{"ok":true}',
    '</phi_task_candidates >',
    '<phi_auto_work_mode />',
    '<phi_capability_hint />'
  ].join('\n')

  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.deepEqual(segments, [
    { kind: 'protocol', tag: 'phi_steer', attributes: {}, body: 'one' },
    {
      kind: 'protocol',
      tag: 'phi_task_candidates',
      attributes: { generation: 'v1' },
      body: '{"ok":true}'
    },
    { kind: 'protocol', tag: 'phi_capability_hint', attributes: {}, body: '' }
  ])
})

test('adversarial: nested same-name tags and closing tag inside inline code span balance correctly', () => {
  const nested =
    '<phi_steer>Outer <phi_steer>Inner</phi_steer> and `</phi_steer>` literal</phi_steer>'
  const segments = splitPhiProtocolSegments(nested, { settled: true })
  assert.deepEqual(segments, [
    {
      kind: 'protocol',
      tag: 'phi_steer',
      attributes: {},
      body: 'Outer <phi_steer>Inner</phi_steer> and `</phi_steer>` literal'
    }
  ])
})

test('adversarial: Unicode case-folding expansion (Turkish İ) does not shift tag offsets', () => {
  const input = 'İstanbul İİİ\n\n<phi_steer>keep exact body</phi_steer>\n\nAfter'
  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.deepEqual(segments, [
    { kind: 'text', text: 'İstanbul İİİ' },
    { kind: 'protocol', tag: 'phi_steer', attributes: {}, body: 'keep exact body' },
    { kind: 'text', text: 'After' }
  ])
})

test('adversarial: lone unclosed backtick earlier on the line does not suppress protocol tag extraction', () => {
  const input = 'Note: stray ` backtick <phi_auto_work_mode>auto</phi_auto_work_mode> done'
  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.deepEqual(segments, [{ kind: 'text', text: 'Note: stray ` backtick done' }])
})

test('adversarial: preserves leading indentation of markdown blocks around hidden tags', () => {
  const input = [
    '<phi_auto_work_mode>auto</phi_auto_work_mode>',
    '',
    '    const indentedCode = true'
  ].join('\n')
  const segments = splitPhiProtocolSegments(input, { settled: true })
  assert.deepEqual(segments, [{ kind: 'text', text: '    const indentedCode = true' }])
})

test('adversarial: parseCapabilitiesBlock returns empty array for non-list prose so fallback renders', () => {
  assert.deepEqual(parseCapabilitiesBlock('Plain note without any bullet items.'), [])
  assert.deepEqual(parseCapabilitiesBlock('{"raw":"json"}'), [])
})

test('stripPhiProtocolBlocks removes protocol envelopes for clipboard copy', () => {
  const input = [
    'Main answer.',
    '<phi_capabilities>\nSkills:\n- foo — bar\n</phi_capabilities>',
    '<phi_auto_work_mode>auto</phi_auto_work_mode>',
    'Closing line.'
  ].join('\n\n')

  assert.equal(stripPhiProtocolBlocks(input), 'Main answer.\n\nClosing line.')
})

test('messageContentTitleText strips complete and truncated <phi_*> blocks while preserving inline user mentions', () => {
  const content = [
    '<phi_capabilities>',
    'MCP Servers:',
    '- github [native]: GitHub',
    '</phi_capabilities>',
    '<phi_task_candidates generation="v1">{"candidates":[]}</phi_task_candidates>',
    'Analyze single-cell RNA-seq clusters'
  ].join('\n')
  assert.equal(messageContentTitleText(content), 'Analyze single-cell RNA-seq clusters')

  const truncatedBlock = 'My question\n<phi_capabilities>\nMCP Servers:\n- github [native]'
  assert.equal(messageContentTitleText(truncatedBlock), 'My question')

  const userAskingAboutTag = '<phi_capabilities> 这种tag包裹的内容是不是需要自定义一个组件进行展示'
  assert.equal(messageContentTitleText(userAskingAboutTag), userAskingAboutTag)
})
