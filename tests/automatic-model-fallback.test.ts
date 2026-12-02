import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isModelRequestError,
  promptWithAutomaticModelFallback
} from '../src/main/agent/session/automatic-model-fallback'
import type {
  RuntimeAgentSession,
  RuntimeModel,
  RuntimePromptOptions
} from '../src/main/agent/runtime/runtime-adapter'

function model(id: string): RuntimeModel {
  return { provider: 'fixture', id, name: id, reasoning: true }
}

type TestSession = Pick<RuntimeAgentSession, 'messages' | 'prompt' | 'setModel'> & {
  model: RuntimeModel
}
type PromptCall = { model: string; text: string; options?: RuntimePromptOptions }

function fixture(): {
  input: Parameters<typeof promptWithAutomaticModelFallback>[0]
  calls: PromptCall[]
  switches: string[]
  session: TestSession
  stop(): void
} {
  const first = model('first')
  const second = model('second')
  const third = model('third')
  let failure: string | undefined
  let current = true
  const calls: Array<{ model: string; text: string; options?: RuntimePromptOptions }> = []
  const switches: string[] = []
  const session = {
    model: first,
    messages: [] as unknown[],
    prompt: async (text: string, options?: RuntimePromptOptions): Promise<void> => {
      calls.push({ model: session.model.id, text, options })
      session.messages.push({ role: options?.synthetic ? 'developer' : 'user', content: text })
      failure = session.model.id === 'third' ? undefined : '429 rate limit'
    },
    setModel: async (next: RuntimeModel): Promise<void> => {
      session.model = next
    }
  }
  const input = {
    session,
    text: 'Finish the analysis',
    options: {
      hostRunId: 'run-1',
      images: [{ type: 'image' as const, data: 'image', mimeType: 'image/png' }]
    },
    automatic: true,
    isCurrent: () => current,
    recordedFailure: () => failure,
    clearFailure: () => {
      failure = undefined
    },
    candidates: async () => [first, second, second, third],
    onSwitch: (_from: RuntimeModel, to: RuntimeModel) => {
      switches.push(to.id)
    }
  }
  return {
    input,
    calls,
    switches,
    session,
    stop: () => {
      current = false
    }
  }
}

test('automatic mode tries distinct models until success within the same run and history', async () => {
  const f = fixture()
  await promptWithAutomaticModelFallback(f.input)
  assert.deepEqual(
    f.calls.map((call) => call.model),
    ['first', 'second', 'third']
  )
  assert.deepEqual(f.switches, ['second', 'third'])
  assert.equal(
    f.session.messages.filter((item) => (item as { role: string }).role === 'user').length,
    1
  )
  assert.ok(f.calls.slice(1).every((call) => call.options?.synthetic && !call.options.images))
  assert.ok(f.calls.every((call) => call.options?.hostRunId === 'run-1'))
  assert.equal(f.input.recordedFailure(), undefined)
})

test('an exhausted candidate list preserves the final model failure', async () => {
  const f = fixture()
  f.input.candidates = async () => [model('first'), model('second')]
  await promptWithAutomaticModelFallback(f.input)
  assert.equal(f.calls.length, 2)
  assert.equal(f.input.recordedFailure(), '429 rate limit')
})

test('fixed model selection does not silently change models', async () => {
  const f = fixture()
  f.input.automatic = false
  await promptWithAutomaticModelFallback(f.input)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.switches, [])
})

test('thrown provider failures before admission retry the original prompt with attachments', async () => {
  const f = fixture()
  f.session.prompt = async (text, options) => {
    f.calls.push({ model: f.session.model.id, text, options })
    if (f.session.model.id === 'first') throw new Error('401 Invalid Authentication')
  }
  await promptWithAutomaticModelFallback(f.input)
  assert.deepEqual(
    f.calls.map((call) => call.model),
    ['first', 'second']
  )
  assert.equal(f.calls[1].text, f.input.text)
  assert.equal(f.calls[1].options?.images?.length, 1)
})

test('tool approval failures are not retried with another model', async () => {
  const f = fixture()
  f.session.prompt = async () => {
    throw new Error('Permission denied for tool write')
  }
  await assert.rejects(promptWithAutomaticModelFallback(f.input), /Permission denied/)
  assert.deepEqual(f.switches, [])
})

test('cancel during candidate discovery does not select or start another model', async () => {
  const f = fixture()
  f.input.candidates = async () => {
    f.stop()
    return [model('second')]
  }
  await promptWithAutomaticModelFallback(f.input)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.switches, [])
})

test('cancel during model selection does not start its prompt', async () => {
  const f = fixture()
  f.session.setModel = async (next) => {
    f.session.model = next
    f.stop()
  }
  await promptWithAutomaticModelFallback(f.input)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.switches, [])
})

test('a rejected fallback model is skipped without repeating previously tried models', async () => {
  const f = fixture()
  f.session.setModel = async (next) => {
    if (next.id === 'second') throw new Error('404 model not found')
    f.session.model = next
  }
  await promptWithAutomaticModelFallback(f.input)
  assert.deepEqual(
    f.calls.map((call) => call.model),
    ['first', 'third']
  )
})

test('400/422 model capability mismatches still fall back to another model', async () => {
  const capabilityErrors = [
    '400 context_length_exceeded: maximum context length is 128000 tokens',
    '400 Unsupported parameter: thinking is not supported by this model',
    '400 reasoning_effort is not supported for this model',
    '422 Unprocessable Entity: image inputs are not supported by this model',
    '400 unsupported tool format for model',
    '400 prompt is too long: 210000 tokens > 200000 maximum',
    '422 Extra inputs are not permitted: reasoning_effort',
    "400 model 'gpt-foo' is invalid",
    '400 model gpt-foo is unknown',
    '400 invalid model: gpt-xyz',
    '400 model_not_found',
    '400 model gpt-foo does not exist'
  ]

  for (const errorText of capabilityErrors) {
    assert.equal(isModelRequestError(new Error(errorText)), true, `expected fallback: ${errorText}`)

    // Verify thrown path falls back
    const thrown = fixture()
    thrown.session.prompt = async (text, options) => {
      thrown.calls.push({ model: thrown.session.model.id, text, options })
      if (thrown.session.model.id === 'first') throw new Error(errorText)
    }
    await promptWithAutomaticModelFallback(thrown.input)
    assert.deepEqual(
      thrown.calls.map((c) => c.model),
      ['first', 'second'],
      `thrown capability error should fall back: ${errorText}`
    )

    // Verify recorded assistant error path also falls back
    const recorded = fixture()
    let recErr: string | undefined
    recorded.input.recordedFailure = () => recErr
    recorded.input.clearFailure = () => {
      recErr = undefined
    }
    recorded.session.prompt = async (text, options) => {
      recorded.calls.push({ model: recorded.session.model.id, text, options })
      recorded.session.messages.push({ role: 'user', content: text })
      recErr = recorded.session.model.id === 'first' ? errorText : undefined
    }
    await promptWithAutomaticModelFallback(recorded.input)
    assert.deepEqual(
      recorded.calls.map((c) => c.model),
      ['first', 'second'],
      `recorded capability error should fall back: ${errorText}`
    )
  }
})

test('deterministic 400/422 client payload and schema errors do not cascade across other models', async () => {
  const clientBugs = [
    '400 Bad Request: invalid tool call JSON schema',
    '400 Bad Request: model received invalid JSON arguments',
    '400 model produced invalid tool schema',
    '400 Bad Request: malformed JSON in request body',
    '400 invalid_request_error: messages.0.content: missing required field',
    '422 Unprocessable Entity: schema validation failed for tool arguments',
    '400 Bad Request: invalid JSON at position 502',
    '400 Bad Request',
    '422 Unprocessable Entity'
  ]

  for (const errorText of clientBugs) {
    assert.equal(
      isModelRequestError(new Error(errorText)),
      false,
      `must not classify as fallbackable model error: ${errorText}`
    )

    // Thrown path must rethrow without switching models
    const thrown = fixture()
    thrown.session.prompt = async (text, options) => {
      thrown.calls.push({ model: thrown.session.model.id, text, options })
      throw new Error(errorText)
    }
    await assert.rejects(promptWithAutomaticModelFallback(thrown.input))
    assert.equal(thrown.calls.length, 1, `thrown client bug must not cascade: ${errorText}`)
    assert.deepEqual(thrown.switches, [])

    // Recorded assistant error path must preserve failure without switching models
    const recorded = fixture()
    let recErr: string | undefined
    recorded.input.recordedFailure = () => recErr
    recorded.input.clearFailure = () => {
      recErr = undefined
    }
    recorded.session.prompt = async (text, options) => {
      recorded.calls.push({ model: recorded.session.model.id, text, options })
      recorded.session.messages.push({ role: 'user', content: text })
      recErr = errorText
    }
    await promptWithAutomaticModelFallback(recorded.input)
    assert.equal(recorded.calls.length, 1, `recorded client bug must not cascade: ${errorText}`)
    assert.deepEqual(recorded.switches, [])
    assert.equal(recorded.input.recordedFailure(), errorText)
  }
})

test('standard transport, auth, quota, 5xx, and opaque gateway failures fall back while aborts and approvals do not', async () => {
  for (const fallbackError of [
    '401 Invalid API key',
    '402 Payment Required',
    '403 Forbidden: region not supported',
    '404 model not found',
    '408 Request Timeout',
    '409 Conflict',
    '413 Payload Too Large',
    '429 rate limit exceeded',
    '500 Internal Server Error',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout',
    'fetch failed: ECONNRESET',
    'Model stream idle timeout',
    'Cursor stream ended before turnEnded'
  ]) {
    assert.equal(
      isModelRequestError(new Error(fallbackError)),
      true,
      `expected fallback: ${fallbackError}`
    )
  }

  for (const controlError of [
    'AbortError: The operation was aborted',
    'Model request aborted',
    'Request cancelled by user',
    'Permission denied for tool bash',
    'Tool approval rejected by user'
  ]) {
    assert.equal(
      isModelRequestError(new Error(controlError)),
      false,
      `must not fallback: ${controlError}`
    )
  }

  // Opaque sanitized gateway error recorded on assistant message must still fall back
  const f = fixture()
  let recErr: string | undefined
  f.input.recordedFailure = () => recErr
  f.input.clearFailure = () => {
    recErr = undefined
  }
  f.session.prompt = async (text, options) => {
    f.calls.push({ model: f.session.model.id, text, options })
    f.session.messages.push({ role: 'user', content: text })
    recErr = f.session.model.id === 'first' ? 'Model request failed' : undefined
  }
  await promptWithAutomaticModelFallback(f.input)
  assert.deepEqual(
    f.calls.map((c) => c.model),
    ['first', 'second']
  )
})
