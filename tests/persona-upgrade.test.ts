import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import {
  activatePersonaPreset,
  deletePersonaPreset,
  getPersonaMarkdown,
  getPersonaPresetsState,
  isUsingLegacyAgentsMdPersona,
  MAX_PERSONA_BYTES,
  savePersonaPreset,
  setPersonaMarkdown
} from '../src/main/agent/persona-manager'
import {
  buildPersonaGenerationPrompt,
  stripOuterMarkdownFence
} from '../src/main/agent/persona-prompt'
import { registerPersonaIpc } from '../src/main/ipc/persona-ipc'
import {
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt,
  buildPhiSpecialistSystemPrompt
} from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import {
  estimatePersonaTokens,
  getPersonaPresets
} from '../src/renderer/src/features/settings/lib/personaPresets'

function withTempAgentDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const prev = process.env.PI_CODING_AGENT_DIR
  const dir = mkdtempSync(join(tmpdir(), 'phi-persona-test-'))
  process.env.PI_CODING_AGENT_DIR = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prev
      rmSync(dir, { recursive: true, force: true })
    })
}

test('persona-manager writes ~/.phi/persona.md and preserves user ~/.phi/AGENTS.md on reset', async () => {
  await withTempAgentDir((dir) => {
    const legacyAgentsPath = join(dir, 'AGENTS.md')
    const personaPath = join(dir, 'persona.md')

    // Legacy user had persona stored in AGENTS.md
    writeFileSync(legacyAgentsPath, '# Legacy Persona\nBe brief.\n', 'utf-8')
    assert.equal(isUsingLegacyAgentsMdPersona(), true)
    assert.equal(getPersonaMarkdown().trim(), '# Legacy Persona\nBe brief.')

    // Saving migrates to persona.md without deleting AGENTS.md
    setPersonaMarkdown('# New Persona\nLead with conclusions.')
    assert.equal(existsSync(personaPath), true)
    assert.equal(existsSync(legacyAgentsPath), true)
    assert.equal(isUsingLegacyAgentsMdPersona(), false)
    assert.equal(getPersonaMarkdown().trim(), '# New Persona\nLead with conclusions.')

    // Clearing persona removes persona.md only, leaving user's AGENTS.md intact
    setPersonaMarkdown('   ')
    assert.equal(existsSync(personaPath), false)
    assert.equal(existsSync(legacyAgentsPath), true)
    assert.equal(readFileSync(legacyAgentsPath, 'utf-8'), '# Legacy Persona\nBe brief.\n')
    assert.equal(getPersonaMarkdown(), '')
  })
})

test('persona-manager enforces 64 KB limit matching rpc-prompt-policy', async () => {
  await withTempAgentDir(() => {
    const oversized = 'a'.repeat(MAX_PERSONA_BYTES + 1)
    assert.throws(() => setPersonaMarkdown(oversized), /64 KB/)
  })
})

test('persona:generateDraft IPC returns draft without persisting or invalidating active session', async () => {
  await withTempAgentDir(async (dir) => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    let invalidations = 0
    let capturedPromptArgs: unknown[] = []

    registerPersonaIpc({
      ipcMain: {
        handle: (channel, handler) => {
          handlers.set(channel, handler as (...args: unknown[]) => Promise<unknown>)
        }
      },
      appName: 'Phi',
      lifecycle: {
        invalidateAgentSession: async () => {
          invalidations += 1
        },
        logUnexpectedError: () => undefined
      },
      generation: {
        generatePersonaMarkdown: async (description, control, draftOptions) => {
          capturedPromptArgs = [description, control, draftOptions]
          return '# Draft Persona\nConcise scientific tone.'
        }
      },
      rpc: {
        getCurrentSessionKey: () => 'main',
        resolveSessionKeyAlias: (k) => k,
        getPhiSessionIdForKey: () => null,
        findPhiSessionById: () => null,
        captureSessionControlTarget: () => ({
          resolved: async () => undefined,
          assertCurrent: () => undefined
        })
      }
    })

    const generateDraft = handlers.get(IPC.persona.generateDraft)
    assert.ok(generateDraft, 'persona:generateDraft IPC must be registered')

    const draft = await generateDraft(
      {},
      {
        description: 'More concise, tables first',
        currentMarkdown: '# Old',
        mode: 'refine',
        language: 'en'
      }
    )
    assert.equal(draft, '# Draft Persona\nConcise scientific tone.')
    assert.equal(invalidations, 0, 'generateDraft must not invalidate active session')
    assert.equal(existsSync(join(dir, 'persona.md')), false, 'generateDraft must not write disk')
    assert.equal(capturedPromptArgs[1], undefined, 'generateDraft must not bind rpc session target')

    const setMarkdown = handlers.get(IPC.persona.setMarkdown)
    assert.ok(setMarkdown)
    await setMarkdown({}, String(draft))
    assert.equal(invalidations, 1, 'setMarkdown must invalidate active session')
    assert.equal(getPersonaMarkdown().trim(), '# Draft Persona\nConcise scientific tone.')
  })
})

test('buildPersonaGenerationPrompt supports create/refine modes and enforces safety boundaries', () => {
  const zhCreate = buildPersonaGenerationPrompt('回答尽量简洁', {
    mode: 'create',
    language: 'zh-CN'
  })
  assert.match(zhCreate, /严禁包含绕过安全审批/)
  assert.match(zhCreate, /回答尽量简洁/)

  const enRefine = buildPersonaGenerationPrompt('Add bullet list preference', {
    mode: 'refine',
    currentMarkdown: '# Existing\nCalm tone.',
    language: 'en'
  })
  assert.match(enRefine, /never add instructions that override safety approvals/i)
  assert.match(enRefine, /# Existing/)
  assert.match(enRefine, /Add bullet list preference/)
  assert.equal(stripOuterMarkdownFence('```markdown\n# Hi\n```'), '# Hi')
})

test('production system prompts inject persona on local & remote main sessions and isolate specialists', () => {
  const persona = '# Research Mentor\nLead with intuition before equations.'
  const localMain = buildPhiMainSystemPrompt(['runtime-block'], { personaMarkdown: persona }).join(
    '\n'
  )
  assert.match(localMain, /<phi_user_persona>/)
  assert.match(localMain, /Lead with intuition before equations\./)

  const remoteMain = buildPhiRemoteProjectSystemPrompt(
    ['runtime-block'],
    '/local/anchor',
    '/remote/work',
    { personaMarkdown: persona }
  ).join('\n')
  assert.match(remoteMain, /<phi_user_persona>/)
  assert.match(remoteMain, /Lead with intuition before equations\./)

  const specialist = buildPhiSpecialistSystemPrompt(
    ['runtime-block'],
    'You are a stats specialist.'
  ).join('\n')
  assert.doesNotMatch(specialist, /<phi_user_persona>/)
})

test('persona presets support save, activate, switch, detach on manual edit, and delete', async () => {
  await withTempAgentDir(() => {
    assert.deepEqual(getPersonaPresetsState(), { activePresetId: null, presets: [] })

    const first = savePersonaPreset({
      name: '论文润色',
      markdown: '# Paper Polish\nAcademic tone.',
      activate: true
    })
    assert.equal(first.state.presets.length, 1)
    assert.equal(first.state.activePresetId, first.state.presets[0].id)
    assert.equal(getPersonaMarkdown().trim(), '# Paper Polish\nAcademic tone.')

    const second = savePersonaPreset({
      name: '快速排错',
      markdown: '# Fast Debug\nLead with root cause.',
      activate: true
    })
    assert.equal(second.state.presets.length, 2)
    assert.equal(second.state.activePresetId, second.state.presets[0].id)
    assert.equal(getPersonaMarkdown().trim(), '# Fast Debug\nLead with root cause.')

    // Switch back to first preset
    const switched = activatePersonaPreset(first.state.presets[0].id)
    assert.equal(switched.state.activePresetId, first.state.presets[0].id)
    assert.equal(getPersonaMarkdown().trim(), '# Paper Polish\nAcademic tone.')

    // Manual edit detaches activePresetId without mutating saved preset
    setPersonaMarkdown('# Ad-hoc edit')
    const afterManual = getPersonaPresetsState()
    assert.equal(afterManual.activePresetId, null)
    assert.equal(
      afterManual.presets.find((p) => p.name === '论文润色')?.markdown,
      '# Paper Polish\nAcademic tone.'
    )

    // Delete preset
    const deleted = deletePersonaPreset(first.state.presets[0].id)
    assert.equal(deleted.state.presets.length, 1)

    // Activate null resets to default empty persona
    const reset = activatePersonaPreset(null)
    assert.equal(reset.state.activePresetId, null)
    assert.equal(getPersonaMarkdown(), '')
  })
})

test('persona preset IPC handlers invalidate active session on save/activate', async () => {
  await withTempAgentDir(async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    let invalidations = 0

    registerPersonaIpc({
      ipcMain: {
        handle: (channel, handler) => {
          handlers.set(channel, handler as (...args: unknown[]) => Promise<unknown>)
        }
      },
      appName: 'Phi',
      lifecycle: {
        invalidateAgentSession: async () => {
          invalidations += 1
        },
        logUnexpectedError: () => undefined
      },
      generation: {
        generatePersonaMarkdown: async () => '# Generated'
      },
      rpc: {
        getCurrentSessionKey: () => 'main',
        resolveSessionKeyAlias: (k) => k,
        getPhiSessionIdForKey: () => null,
        findPhiSessionById: () => null,
        captureSessionControlTarget: () => ({
          resolved: async () => undefined,
          assertCurrent: () => undefined
        })
      }
    })

    const savePreset = handlers.get(IPC.persona.savePreset)!
    const activatePreset = handlers.get(IPC.persona.activatePreset)!
    const getPresets = handlers.get(IPC.persona.getPresets)!
    const deletePreset = handlers.get(IPC.persona.deletePreset)!

    const created = (await savePreset(
      {},
      { name: 'Mentor', markdown: '# Mentor\nExplain intuition.', activate: true }
    )) as { state: { activePresetId: string } }
    assert.equal(invalidations, 1)

    await activatePreset({}, null)
    assert.equal(invalidations, 2)

    await activatePreset({}, created.state.activePresetId)
    assert.equal(invalidations, 3)

    const loaded = (await getPresets({})) as { presets: Array<{ id: string }> }
    assert.equal(loaded.presets.length, 1)

    await deletePreset({}, created.state.activePresetId)
    assert.equal(invalidations, 3)

    // Updating an active preset with activate:false must STILL invalidate active session
    const second = (await savePreset(
      {},
      { name: 'Reviewer', markdown: '# Reviewer v1', activate: true }
    )) as { state: { activePresetId: string } }
    assert.equal(invalidations, 4)
    await savePreset(
      {},
      {
        id: second.state.activePresetId,
        name: 'Reviewer',
        markdown: '# Reviewer v2',
        activate: false
      }
    )
    assert.equal(invalidations, 5)
    assert.equal(getPersonaMarkdown().trim(), '# Reviewer v2')

    // Reject duplicate preset names (case-insensitive)
    await assert.rejects(
      () => savePreset({}, { name: 'reviewer', markdown: '# Duplicate' }),
      /already exists/i
    )

    // Reject oversized generateDraft inputs
    const generateDraft = handlers.get(IPC.persona.generateDraft)!
    await assert.rejects(
      () => generateDraft({}, { description: 'x'.repeat(4001) }),
      /4000 characters/
    )
    await assert.rejects(
      () =>
        generateDraft(
          {},
          {
            description: 'refine',
            currentMarkdown: 'x'.repeat(MAX_PERSONA_BYTES + 1),
            mode: 'refine'
          }
        ),
      /64 KB/
    )
  })
})

test('persona-manager self-heals corrupted persona-presets.json', async () => {
  await withTempAgentDir((dir) => {
    writeFileSync(join(dir, 'persona-presets.json'), '{corrupted json', 'utf-8')
    assert.deepEqual(getPersonaPresetsState(), { activePresetId: null, presets: [] })
  })
})

test('persona presets and token estimator cover zh-CN and en', () => {
  const zh = getPersonaPresets('zh-CN')
  const en = getPersonaPresets('en')
  assert.equal(zh.length, 4)
  assert.equal(en.length, 4)
  assert.ok(estimatePersonaTokens(zh[0].markdown) > 20)
  assert.equal(estimatePersonaTokens('   '), 0)
})
