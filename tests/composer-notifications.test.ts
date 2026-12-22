import assert from 'node:assert/strict'
import test from 'node:test'

import {
  detectComposerSuggestions,
  HIGH_CONTEXT_USAGE_THRESHOLD_PERCENT
} from '../src/renderer/src/features/chat/lib/composerNotifications'
import type { ChatItem, ChatMessage, ToolCallItem } from '../src/renderer/src/types'

function userMsg(id: string, content: string, createdAt?: string): ChatMessage {
  return { id, role: 'user', content, ...(createdAt ? { createdAt } : {}) }
}

function assistantMsg(id: string, content: string, completedAt?: string): ChatMessage {
  return { id, role: 'assistant', content, ...(completedAt ? { completedAt } : {}) }
}

function toolMsg(
  id: string,
  toolName: string,
  status: 'running' | 'done' | 'error',
  extra?: Partial<ToolCallItem>
): ToolCallItem {
  return {
    id,
    role: 'tool',
    toolName,
    argsPreview: '',
    argsJson: '{}',
    output: '',
    status,
    ...extra
  }
}

test('detectComposerSuggestions surfaces high context usage when >= threshold and not compacting', () => {
  const messages: ChatItem[] = [userMsg('u1', 'Summarize results'), assistantMsg('a1', 'Done.')]

  const below = detectComposerSuggestions({
    messages,
    contextUsage: {
      tokens: 75_000,
      contextWindow: 100_000,
      percent: HIGH_CONTEXT_USAGE_THRESHOLD_PERCENT - 5
    }
  })
  assert.equal(below.length, 0)

  const compacting = detectComposerSuggestions({
    messages,
    contextCompacting: true,
    contextUsage: { tokens: 90_000, contextWindow: 100_000, percent: 90 }
  })
  assert.equal(compacting.length, 0)

  const high = detectComposerSuggestions({
    messages,
    contextUsage: { tokens: 86_000, contextWindow: 100_000, percent: 86 }
  })
  assert.equal(high.length, 1)
  assert.equal(high[0]?.kind, 'high_context_usage')
  if (high[0]?.kind === 'high_context_usage') {
    assert.equal(high[0].percent, 86)
  }
})

test('detectComposerSuggestions detects unvalidated Skill/Agent edits and suppresses once validated', () => {
  const nowMs = Date.parse('2026-12-22T11:00:00.000Z')
  const recentIso = new Date(nowMs - 2 * 60 * 1000).toISOString()

  const unvalidated = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Add QC skill', recentIso),
      toolMsg('t1', 'write', 'done', {
        argsPreview: '.phi/skills/qc-check/SKILL.md',
        argsJson: JSON.stringify({ path: '.phi/skills/qc-check/SKILL.md' }),
        completedAt: recentIso
      }),
      assistantMsg('a1', 'Created the skill file.', recentIso)
    ],
    options: { nowMs }
  })
  assert.equal(unvalidated.length, 1)
  assert.equal(unvalidated[0]?.kind, 'unvalidated_capability_edit')

  const validated = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Add QC skill', recentIso),
      toolMsg('t1', 'write', 'done', {
        argsPreview: '.phi/skills/qc-check/SKILL.md',
        completedAt: recentIso
      }),
      toolMsg('t2', 'capability_validate', 'done', { completedAt: recentIso }),
      assistantMsg('a1', 'Created and validated.', recentIso)
    ],
    options: { nowMs }
  })
  assert.equal(validated.length, 0)

  // Editing again AFTER capability_validate must still flag the new unvalidated edit
  const editedAfterValidate = detectComposerSuggestions({
    messages: [
      userMsg('u2', 'Refine QC skill', recentIso),
      toolMsg('t1', 'write', 'done', {
        argsPreview: '.phi/skills/qc-check/SKILL.md',
        completedAt: recentIso
      }),
      toolMsg('t2', 'capability_validate', 'done', { completedAt: recentIso }),
      toolMsg('t3', 'edit', 'done', {
        argsPreview: '.phi/skills/qc-check/SKILL.md',
        completedAt: recentIso
      }),
      assistantMsg('a2', 'Tweaked the skill after validation.', recentIso)
    ],
    options: { nowMs }
  })
  assert.equal(editedAfterValidate.length, 1)
  assert.equal(editedAfterValidate[0]?.kind, 'unvalidated_capability_edit')
  if (editedAfterValidate[0]?.kind === 'unvalidated_capability_edit') {
    assert.equal(editedAfterValidate[0].editedCount, 1)
  }
})

test('detectComposerSuggestions flags unrecovered environment errors but stays silent after verified recovery', () => {
  const nowMs = Date.parse('2026-12-22T11:00:00.000Z')
  const recentIso = new Date(nowMs - 60 * 1000).toISOString()

  const blockedEnv = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Run scanpy script', recentIso),
      toolMsg('t1', 'bash', 'error', {
        output: "Traceback: ModuleNotFoundError: No module named 'scanpy'",
        completedAt: recentIso
      }),
      assistantMsg('a1', 'Missing scanpy in current environment.', recentIso)
    ],
    options: { nowMs }
  })
  assert.equal(blockedEnv.length, 1)
  assert.equal(blockedEnv[0]?.kind, 'environment_failure')

  // When recovered via verified steps, /learn triggers instead of environment_failure
  const recovered = detectComposerSuggestions({
    messages: [
      userMsg('u2', 'Run scanpy script', recentIso),
      toolMsg('t1', 'bash', 'error', {
        output: "ModuleNotFoundError: No module named 'scanpy'",
        completedAt: recentIso
      }),
      toolMsg('t2', 'edit', 'done', { completedAt: recentIso }),
      toolMsg('t3', 'bash', 'done', { completedAt: recentIso }),
      assistantMsg('a2', 'Switched to bio env and succeeded.', recentIso)
    ],
    options: { nowMs }
  })
  assert.deepEqual(
    recovered.map((item) => item.kind),
    ['proactive_learn']
  )
})

test('detectComposerSuggestions can stack multiple independent suggestions without background job duplication', () => {
  const nowMs = Date.parse('2026-12-22T11:00:00.000Z')
  const recentIso = new Date(nowMs - 60 * 1000).toISOString()

  const stacked = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Fix skill and rerun', recentIso),
      toolMsg('t1', 'bash', 'error', { completedAt: recentIso }),
      toolMsg('t2', 'write', 'done', {
        argsPreview: '.phi/skills/deseq2/SKILL.md',
        completedAt: recentIso
      }),
      toolMsg('t3', 'bash', 'done', { completedAt: recentIso }),
      {
        id: 'bg1',
        role: 'assistant',
        content: 'Background job finished',
        backgroundJobNotice: { state: 'completed' },
        createdAt: recentIso
      },
      assistantMsg('a1', 'Fixed and updated the skill.', recentIso)
    ],
    contextUsage: { tokens: 170_000, contextWindow: 200_000, percent: 85 },
    options: { nowMs }
  })

  assert.deepEqual(
    stacked.map((item) => item.kind),
    ['proactive_learn', 'unvalidated_capability_edit', 'high_context_usage']
  )
})

test('detectComposerSuggestions stays quiet on interrupted runs and stale historical high-context sessions', () => {
  const nowMs = Date.parse('2026-12-22T11:30:00.000Z')
  const recentIso = new Date(nowMs - 60 * 1000).toISOString()
  const staleIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString()

  const interrupted = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Edit skill and run', recentIso),
      toolMsg('t1', 'write', 'done', {
        argsPreview: '.phi/skills/test/SKILL.md',
        completedAt: recentIso
      }),
      toolMsg('t2', 'bash', 'error', {
        output: "ModuleNotFoundError: No module named 'anndata'",
        completedAt: recentIso
      }),
      { id: 'r1', role: 'run', event: 'interrupted', createdAt: recentIso }
    ],
    options: { nowMs }
  })
  assert.equal(interrupted.length, 0)

  const staleHighCtx = detectComposerSuggestions({
    messages: [
      userMsg('u2', 'Old heavy analysis', staleIso),
      assistantMsg('a2', 'Done two hours ago.', staleIso)
    ],
    contextUsage: { tokens: 180_000, contextWindow: 200_000, percent: 90 },
    options: { nowMs }
  })
  assert.equal(staleHighCtx.length, 0)
})

test('detectComposerSuggestions avoids false positives on doc content and preserves env failure after read-only inspection', () => {
  const nowMs = Date.parse('2026-12-22T11:30:00.000Z')
  const recentIso = new Date(nowMs - 60 * 1000).toISOString()

  // Writing README.md whose body mentions .phi/skills/foo/SKILL.md must NOT trigger capability validation
  const docEdit = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Update README', recentIso),
      toolMsg('t1', 'write', 'done', {
        argsPreview: 'README.md',
        argsJson: JSON.stringify({
          path: 'README.md',
          content: 'Skills live under .phi/skills/foo/SKILL.md'
        }),
        completedAt: recentIso
      }),
      assistantMsg('a1', 'Updated README.', recentIso)
    ],
    options: { nowMs }
  })
  assert.equal(docEdit.length, 0)

  // A read-only tool after ModuleNotFoundError does NOT mean the environment is fixed
  const envThenRead = detectComposerSuggestions({
    messages: [
      userMsg('u2', 'Run scanpy script', recentIso),
      toolMsg('t1', 'bash', 'error', {
        output: "ModuleNotFoundError: No module named 'scanpy'",
        completedAt: recentIso
      }),
      toolMsg('t2', 'read', 'done', {
        argsPreview: 'requirements.txt',
        completedAt: recentIso
      }),
      assistantMsg('a2', 'scanpy is missing from requirements.txt.', recentIso)
    ],
    options: { nowMs }
  })
  assert.deepEqual(
    envThenRead.map((item) => item.kind),
    ['environment_failure']
  )
})

test('detectComposerSuggestions ignores system notices when computing turn recency and identity', () => {
  const nowMs = Date.parse('2026-12-22T11:30:00.000Z')
  const recentIso = new Date(nowMs - 30 * 1000).toISOString()
  const staleIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString()

  // A brand-new backgroundJobNotice appended to a stale session must NOT revive stale suggestions
  const staleWithFreshNotice = detectComposerSuggestions({
    messages: [
      userMsg('u1', 'Old troubleshooting run', staleIso),
      toolMsg('t1', 'bash', 'error', { completedAt: staleIso }),
      toolMsg('t2', 'edit', 'done', { completedAt: staleIso }),
      toolMsg('t3', 'bash', 'done', { completedAt: staleIso }),
      assistantMsg('a1', 'Fixed two hours ago.', staleIso),
      {
        id: 'bg-fresh',
        role: 'assistant',
        content: 'Background job completed',
        backgroundJobNotice: { state: 'completed' },
        createdAt: recentIso
      }
    ],
    contextUsage: { tokens: 175_000, contextWindow: 200_000, percent: 88 },
    options: { nowMs }
  })
  assert.equal(staleWithFreshNotice.length, 0)

  // A system notice appended to a fresh turn must NOT alter the turnKey used for dismissal persistence
  const freshWithNotice = detectComposerSuggestions({
    messages: [
      userMsg('u2', 'Recent troubleshooting run', recentIso),
      toolMsg('t1', 'bash', 'error', { completedAt: recentIso }),
      toolMsg('t2', 'edit', 'done', { completedAt: recentIso }),
      toolMsg('t3', 'bash', 'done', { completedAt: recentIso }),
      assistantMsg('a2', 'Fixed just now.', recentIso),
      {
        id: 'bg-after',
        role: 'assistant',
        content: 'Background job completed',
        backgroundJobNotice: { state: 'completed' },
        createdAt: recentIso
      }
    ],
    options: { nowMs }
  })
  assert.equal(freshWithNotice.length, 1)
  assert.equal(freshWithNotice[0]?.id, 'learn:u2:a2')
})
