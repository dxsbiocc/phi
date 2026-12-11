import assert from 'node:assert/strict'
import test from 'node:test'

import {
  OMITTED_TOOL_IMAGE_PLACEHOLDER,
  VISUAL_POLISH_BLOCK_CYCLES,
  VISUAL_POLISH_BLOCK_IMAGE_READS,
  VISUAL_POLISH_WARN_CYCLES,
  VisualPolishLoopGuard,
  createContextImagePruningExtension,
  createSpecialistExecutionGuardExtension,
  pruneOldToolResultImages
} from '../src/main/agent/engine/phi-extension'

function imageBlock(id: string): { type: 'image'; data: string; mimeType: string } {
  return { type: 'image', data: `base64-${id}`, mimeType: 'image/png' }
}

function toolResultWithImages(
  id: string,
  images: Array<{ type: 'image'; data: string; mimeType: string }>
): Record<string, unknown> {
  return {
    role: 'toolResult',
    toolCallId: `tc-${id}`,
    toolName: 'read',
    isError: false,
    content: [{ type: 'text', text: `Read ${id}.png` }, ...images]
  }
}

test('pruneOldToolResultImages returns undefined when tool image count is within limit', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'check' }, imageBlock('user-1')] },
    toolResultWithImages('1', [imageBlock('t1')]),
    toolResultWithImages('2', [imageBlock('t2')]),
    toolResultWithImages('3', [imageBlock('t3')]),
    toolResultWithImages('4', [imageBlock('t4')])
  ]
  assert.equal(pruneOldToolResultImages(messages, 4), undefined)
})

test('pruneOldToolResultImages keeps newest N tool images and never prunes user images', () => {
  const original = [
    { role: 'user', content: [{ type: 'text', text: 'ref' }, imageBlock('user-ref')] },
    toolResultWithImages('1', [imageBlock('t1')]),
    toolResultWithImages('2', [imageBlock('t2'), imageBlock('t3')]),
    { role: 'assistant', content: [{ type: 'text', text: 'tweaking' }] },
    toolResultWithImages('3', [imageBlock('t4')]),
    toolResultWithImages('4', [imageBlock('t5')])
  ]

  const pruned = pruneOldToolResultImages(original, 2)
  assert.ok(pruned)
  // Original array and messages remain unmutated.
  assert.equal(
    ((original[1] as { content: unknown[] }).content[1] as { type: string }).type,
    'image'
  )

  // User image is untouched.
  assert.deepEqual((pruned[0] as { content: unknown[] }).content[1], imageBlock('user-ref'))

  // Older tool images (t1, t2, t3) are replaced with placeholder text.
  assert.deepEqual((pruned[1] as { content: unknown[] }).content[1], {
    type: 'text',
    text: OMITTED_TOOL_IMAGE_PLACEHOLDER
  })
  assert.deepEqual((pruned[2] as { content: unknown[] }).content[1], {
    type: 'text',
    text: OMITTED_TOOL_IMAGE_PLACEHOLDER
  })
  assert.deepEqual((pruned[2] as { content: unknown[] }).content[2], {
    type: 'text',
    text: OMITTED_TOOL_IMAGE_PLACEHOLDER
  })

  // Most recent 2 tool images (t4, t5) are preserved verbatim.
  assert.deepEqual((pruned[4] as { content: unknown[] }).content[1], imageBlock('t4'))
  assert.deepEqual((pruned[5] as { content: unknown[] }).content[1], imageBlock('t5'))
})

test('createContextImagePruningExtension hooks the context event', () => {
  let contextHandler:
    ((event: { messages: unknown[] }) => { messages: unknown[] } | undefined) | undefined
  const fakePi = {
    on(eventName: string, handler: (...args: unknown[]) => unknown) {
      if (eventName === 'context') {
        contextHandler = handler as typeof contextHandler
      }
    }
  }
  createContextImagePruningExtension({ maxRetainedImages: 1 })(fakePi as never)
  assert.ok(contextHandler)

  const out = contextHandler({
    messages: [
      toolResultWithImages('1', [imageBlock('old')]),
      toolResultWithImages('2', [imageBlock('new')])
    ]
  })
  assert.ok(out)
  assert.equal(
    ((out.messages[0] as { content: unknown[] }).content[1] as { type: string }).type,
    'text'
  )
  assert.equal(
    ((out.messages[1] as { content: unknown[] }).content[1] as { type: string }).type,
    'image'
  )
})

test('VisualPolishLoopGuard warns and then hard-blocks repeated script edit -> image inspect loops', () => {
  const guard = new VisualPolishLoopGuard()

  // Initial edit + inspect (cycle 0)
  assert.equal(
    guard.recordToolResult({
      toolName: 'edit',
      args: { path: './visualizations/builders.R' },
      content: [],
      isError: false
    }),
    undefined
  )
  assert.equal(
    guard.recordToolResult({
      toolName: 'read',
      args: { path: 'figures/06a.png' },
      content: [imageBlock('06a')],
      isError: false
    }),
    undefined
  )

  // Cycles 1..VISUAL_POLISH_BLOCK_CYCLES
  let warnNotice: string | undefined
  let limitNotice: string | undefined
  for (let cycle = 1; cycle <= VISUAL_POLISH_BLOCK_CYCLES; cycle += 1) {
    assert.equal(
      guard.checkBeforeToolCall({
        toolName: 'edit',
        args: { path: 'visualizations/builders.R' }
      }),
      undefined
    )
    guard.recordToolResult({
      toolName: 'edit',
      args: { path: 'visualizations/builders.R' },
      content: [],
      isError: false
    })
    const notice = guard.recordToolResult({
      toolName: 'read',
      args: { path: `qa/p${cycle}.png` },
      content: [imageBlock(`p${cycle}`)],
      isError: false
    })
    if (cycle === VISUAL_POLISH_WARN_CYCLES) warnNotice = notice
    if (cycle === VISUAL_POLISH_BLOCK_CYCLES) limitNotice = notice
  }

  assert.match(warnNotice ?? '', /Visual polish guard warning/i)
  assert.match(limitNotice ?? '', /Visual polish guard limit reached/i)

  // Subsequent raster image reads and iterated script edits are hard-blocked.
  assert.match(
    guard.checkBeforeToolCall({ toolName: 'read', args: { path: 'qa/p9.png' } }) ?? '',
    /Phi visual polish guard blocked/i
  )
  assert.match(
    guard.checkBeforeToolCall({
      toolName: 'edit',
      args: { path: 'visualizations/builders.R' }
    }) ?? '',
    /Phi visual polish guard blocked/i
  )

  // Non-image reads and bash checks are NOT blocked so the agent can wrap up cleanly.
  assert.equal(
    guard.checkBeforeToolCall({ toolName: 'read', args: { path: 'figures/caption.md' } }),
    undefined
  )
  assert.equal(
    guard.checkBeforeToolCall({ toolName: 'bash', args: { command: 'ls figures/' } }),
    undefined
  )
})

test('VisualPolishLoopGuard does not false-positive on creating distinct multi-figure scripts', () => {
  const guard = new VisualPolishLoopGuard()
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(
      guard.recordToolResult({
        toolName: 'write',
        args: { path: `scripts/fig${i}.R` },
        content: [],
        isError: false
      }),
      undefined
    )
    assert.equal(
      guard.recordToolResult({
        toolName: 'read',
        args: { path: `figures/fig${i}.png` },
        content: [imageBlock(`fig${i}`)],
        isError: false
      }),
      undefined
    )
  }
  assert.equal(
    guard.checkBeforeToolCall({ toolName: 'read', args: { path: 'figures/fig7.png' } }),
    undefined
  )
})

test('VisualPolishLoopGuard hard-blocks excessive image reads even without edit tool calls', () => {
  const guard = new VisualPolishLoopGuard()
  let lastNotice: string | undefined
  for (let i = 1; i <= VISUAL_POLISH_BLOCK_IMAGE_READS; i += 1) {
    lastNotice = guard.recordToolResult({
      toolName: 'read',
      args: { path: `/tmp/crop_${i}.png` },
      content: [imageBlock(`crop-${i}`)],
      isError: false
    })
  }
  assert.match(lastNotice ?? '', /Visual polish guard limit reached/i)
  assert.match(
    guard.checkBeforeToolCall({ toolName: 'read', args: { path: '/tmp/crop_next.png' } }) ?? '',
    /Phi visual polish guard blocked/i
  )
})

test('createSpecialistExecutionGuardExtension enforces visual polish guard and resets on before_agent_start', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const fakePi = {
    on(eventName: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(eventName, handler)
    },
    getActiveTools: () => ['read', 'edit', 'bash']
  }

  createSpecialistExecutionGuardExtension()(fakePi as never)
  const onStart = handlers.get('before_agent_start')!
  const onToolCall = handlers.get('tool_call')!
  const onToolResult = handlers.get('tool_result')!

  const ctx = { sessionManager: {} }
  onStart({}, ctx)

  for (let i = 1; i <= VISUAL_POLISH_BLOCK_IMAGE_READS; i += 1) {
    onToolResult(
      {
        toolCallId: `img-${i}`,
        toolName: 'read',
        input: { path: `qa/p${i}.png` },
        content: [imageBlock(`p${i}`)],
        isError: false
      },
      ctx
    )
  }

  const blocked = onToolCall(
    { toolCallId: 'img-blocked', toolName: 'read', input: { path: 'qa/p99.png' } },
    ctx
  ) as { block?: boolean; reason?: string } | undefined
  assert.equal(blocked?.block, true)
  assert.match(blocked?.reason ?? '', /visual polish guard/i)

  // Starting a fresh run resets the guard.
  onStart({}, ctx)
  const afterReset = onToolCall(
    { toolCallId: 'img-fresh', toolName: 'read', input: { path: 'qa/fresh.png' } },
    ctx
  )
  assert.equal(afterReset, undefined)
})

test('pruneOldToolResultImages falls back to default limit on non-finite maxRetainedImages', () => {
  const messages = [
    toolResultWithImages('1', [imageBlock('t1')]),
    toolResultWithImages('2', [imageBlock('t2')])
  ]
  assert.equal(pruneOldToolResultImages(messages, Number.NaN), undefined)
  assert.equal(pruneOldToolResultImages(messages, Number.POSITIVE_INFINITY), undefined)
})

test('VisualPolishLoopGuard normalizes relative and absolute paths under cwd and counts non-read image tools', () => {
  const guard = new VisualPolishLoopGuard({
    cwd: '/work/project',
    warnCycles: 1,
    blockCycles: 2
  })

  // First edit uses absolute path, inspect via custom vision tool returning an image block
  guard.recordToolResult({
    toolName: 'edit',
    args: { path: '/work/project/viz/builders.R' },
    content: [],
    isError: false
  })
  guard.recordToolResult({
    toolName: 'viz_preview',
    args: {},
    content: [imageBlock('v1')],
    isError: false
  })

  // Second edit uses relative path -> matches the same script under cwd -> cycle 1 (warn)
  guard.recordToolResult({
    toolName: 'edit',
    args: { path: 'viz/builders.R' },
    content: [],
    isError: false
  })
  const warn = guard.recordToolResult({
    toolName: 'read',
    args: { path: 'qa/p1.png' },
    content: [imageBlock('p1')],
    isError: false
  })
  assert.match(warn ?? '', /Visual polish guard warning/i)

  // Third edit uses ./ relative path -> cycle 2 (hard block)
  guard.recordToolResult({
    toolName: 'edit',
    args: { path: './viz/builders.R' },
    content: [],
    isError: false
  })
  const limit = guard.recordToolResult({
    toolName: 'read',
    args: { path: 'qa/p2.png' },
    content: [imageBlock('p2')],
    isError: false
  })
  assert.match(limit ?? '', /Visual polish guard limit reached/i)

  // Subsequent edit with absolute path is hard-blocked
  assert.match(
    guard.checkBeforeToolCall({
      toolName: 'edit',
      args: { path: '/work/project/viz/builders.R' }
    }) ?? '',
    /Phi visual polish guard blocked/i
  )
})
