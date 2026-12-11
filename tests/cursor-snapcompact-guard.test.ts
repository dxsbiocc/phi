import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createContextImagePruningExtension } from '../src/main/agent/engine/phi-extension/extensions/context-image-pruning'
import {
  OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER,
  OMITTED_TOOL_IMAGE_PLACEHOLDER,
  stripCursorSnapcompactImages
} from '../src/main/agent/engine/phi-extension/lib/context-image-pruning'

const execFileAsync = promisify(execFile)

function imageBlock(tag: string): { type: 'image'; mimeType: string; data: string } {
  return { type: 'image', mimeType: 'image/png', data: `base64-${tag}` }
}

test('resolveCompactionMethodOrderForModel and syncAutoCompactionPolicyForModel gate snapcompact on cursor-agent', async () => {
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-cursor-snapcompact-')))
  const settingsModuleUrl = pathToFileURL(
    join(process.cwd(), 'node_modules/@oh-my-pi/pi-coding-agent/src/config/settings.ts')
  ).href
  const phiSettingsUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/settings.ts')
  ).href
  const marker = 'PHI_CURSOR_SNAPCOMPACT='
  const script = `
import { Settings } from ${JSON.stringify(settingsModuleUrl)}
import {
  applyAutoCompactionOverrides,
  createPhiSettings,
  resolveCompactionMethodOrderForModel,
  syncAutoCompactionPolicyForModel
} from ${JSON.stringify(phiSettingsUrl)}

const agentDir = ${JSON.stringify(agentDir)}
const defaultOrder = ['remote', 'snapcompact', 'handoff', 'shake', 'soft']
const pure = {
  cursor: resolveCompactionMethodOrderForModel(defaultOrder, 'cursor-agent'),
  anthropic: resolveCompactionMethodOrderForModel(defaultOrder, 'anthropic-messages'),
  onlySnapcompact: resolveCompactionMethodOrderForModel(['snapcompact'], 'cursor-agent'),
  empty: resolveCompactionMethodOrderForModel([], 'cursor-agent')
}

const settings = await Settings.loadIsolated({ cwd: agentDir, agentDir })
applyAutoCompactionOverrides(settings, { enabled: true, thresholdPercent: 80 })
const before = createPhiSettings(settings).compaction.read()
syncAutoCompactionPolicyForModel(settings, 'cursor-agent')
const onCursor = createPhiSettings(settings).compaction.read()
syncAutoCompactionPolicyForModel(settings, 'anthropic-messages')
const restored = createPhiSettings(settings).compaction.read()

console.log(${JSON.stringify(marker)} + JSON.stringify({ pure, before, onCursor, restored }))
`
  try {
    const { stdout } = await execFileAsync('bun', ['--eval', script], {
      cwd: process.cwd(),
      timeout: 30_000
    })
    const line = stdout.split('\n').find((item) => item.startsWith(marker))
    assert.ok(line, `Expected Bun scenario output, got:\n${stdout}`)
    const data = JSON.parse(line.slice(marker.length)) as {
      pure: {
        cursor: string[]
        anthropic: string[]
        onlySnapcompact: string[]
        empty: string[]
      }
      before: { methodOrder: string[]; thresholdPercent: number }
      onCursor: { methodOrder: string[]; thresholdPercent: number }
      restored: { methodOrder: string[]; thresholdPercent: number }
    }

    assert.deepEqual(data.pure.cursor, ['remote', 'handoff', 'shake', 'soft'])
    assert.deepEqual(data.pure.anthropic, ['remote', 'snapcompact', 'handoff', 'shake', 'soft'])
    assert.deepEqual(data.pure.onlySnapcompact, ['handoff', 'soft'])
    assert.deepEqual(data.pure.empty, [])

    assert.equal(data.before.methodOrder.includes('snapcompact'), true)
    assert.equal(data.onCursor.methodOrder.includes('snapcompact'), false)
    assert.equal(data.onCursor.thresholdPercent, 80)
    assert.deepEqual(data.restored.methodOrder, data.before.methodOrder)
    assert.equal(data.restored.thresholdPercent, 80)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('stripCursorSnapcompactImages strips snapcompact frames on cursor-agent while preserving text and user images', () => {
  const messages = [
    {
      role: 'compactionSummary',
      method: 'snapcompact',
      summary: 'Resume prior conversation.',
      blocks: [
        { type: 'text', text: 'Verbatim prefix' },
        imageBlock('frame-1'),
        imageBlock('frame-2'),
        imageBlock('frame-3'),
        { type: 'text', text: 'Verbatim suffix' }
      ]
    },
    {
      role: 'user',
      content: [{ type: 'text', text: 'Inspect this screenshot' }, imageBlock('user-shot')]
    },
    {
      role: 'toolResult',
      toolName: 'read',
      content: [imageBlock('tool-img')]
    }
  ]

  assert.equal(stripCursorSnapcompactImages(messages, 'anthropic-messages'), undefined)
  assert.equal(stripCursorSnapcompactImages(messages, undefined), undefined)

  const sanitized = stripCursorSnapcompactImages(messages, 'cursor-agent')
  assert.ok(sanitized)
  assert.deepEqual((sanitized[0] as { blocks: unknown[] }).blocks, [
    { type: 'text', text: 'Verbatim prefix' },
    { type: 'text', text: OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER },
    { type: 'text', text: 'Verbatim suffix' }
  ])
  assert.deepEqual(sanitized[1], messages[1])
  assert.deepEqual(sanitized[2], messages[2])
})

test('stripCursorSnapcompactImages strips legacy compactionSummary.images on cursor-agent', () => {
  const messages = [
    {
      role: 'compactionSummary',
      summary: 'Prior summary',
      images: [imageBlock('legacy-1'), imageBlock('legacy-2')]
    }
  ]
  const sanitized = stripCursorSnapcompactImages(messages, 'cursor-agent')
  assert.ok(sanitized)
  const first = sanitized[0] as Record<string, unknown>
  assert.equal('images' in first, false)
  assert.equal(first.summary, `Prior summary\n\n${OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER}`)
})

test('createContextImagePruningExtension strips snapcompact images for cursor-agent and still prunes old tool images', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const fakePi = {
    on(eventName: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(eventName, handler)
    }
  }
  createContextImagePruningExtension({ maxRetainedImages: 1 })(fakePi as never)
  const onContext = handlers.get('context')
  assert.ok(onContext)

  const result = onContext(
    {
      messages: [
        {
          role: 'compactionSummary',
          method: 'snapcompact',
          summary: 'Summary',
          blocks: [imageBlock('snap-1'), imageBlock('snap-2')]
        },
        { role: 'toolResult', content: [imageBlock('old-tool')] },
        { role: 'toolResult', content: [imageBlock('new-tool')] }
      ]
    },
    { model: { api: 'cursor-agent' } }
  ) as { messages: Array<Record<string, unknown>> }

  assert.ok(result)
  assert.deepEqual(result.messages[0].blocks, [
    { type: 'text', text: OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER }
  ])
  assert.deepEqual(result.messages[1].content, [
    { type: 'text', text: OMITTED_TOOL_IMAGE_PLACEHOLDER }
  ])
  assert.deepEqual(result.messages[2].content, [imageBlock('new-tool')])
})
