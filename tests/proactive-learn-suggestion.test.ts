import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS,
  detectProactiveLearnSuggestion,
  persistDismissedLearnTurnKey,
  readDismissedLearnTurnKeys
} from '../src/renderer/src/features/chat/lib/proactiveLearnSuggestion'
import type { ChatItem, ChatMessage, ToolCallItem } from '../src/renderer/src/types'

function userMsg(id: string, content: string): ChatMessage {
  return { id, role: 'user', content }
}

function assistantMsg(id: string, content: string): ChatMessage {
  return { id, role: 'assistant', content }
}

function toolMsg(id: string, toolName: string, status: 'running' | 'done' | 'error'): ToolCallItem {
  return {
    id,
    role: 'tool',
    toolName,
    argsPreview: '',
    argsJson: '{}',
    output: '',
    status
  }
}

test('detectProactiveLearnSuggestion triggers on failure followed by verified execution recovery', () => {
  const messages: ChatItem[] = [
    userMsg('u1', 'Run DESeq2 differential expression'),
    toolMsg('t1', 'bash', 'error'),
    toolMsg('t2', 'edit', 'done'),
    toolMsg('t3', 'bash', 'done'),
    assistantMsg('a1', 'Fixed the matrix transpose issue and generated results.')
  ]

  const suggestion = detectProactiveLearnSuggestion(messages)
  assert.ok(suggestion)
  assert.equal(suggestion.turnKey, 'u1:a1')
  assert.equal(suggestion.failedToolCount, 1)
  assert.equal(suggestion.prompt, '/learn')
})

test('detectProactiveLearnSuggestion triggers on repeated failures resolved by a final verified step', () => {
  const messages: ChatItem[] = [
    userMsg('u2', 'Build the conda environment and run QC'),
    toolMsg('t1', 'bash', 'error'),
    toolMsg('t2', 'bash', 'error'),
    toolMsg('t3', 'bash', 'done'),
    assistantMsg('a2', 'Resolved dependency conflict and QC succeeded.')
  ]

  const suggestion = detectProactiveLearnSuggestion(messages)
  assert.ok(suggestion)
  assert.equal(suggestion.failedToolCount, 2)
})

test('detectProactiveLearnSuggestion stays silent on normal clean runs or trivial read-only errors', () => {
  // Clean run without failures
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u1', 'Summarize data.csv'),
      toolMsg('t1', 'read', 'done'),
      toolMsg('t2', 'bash', 'done'),
      assistantMsg('a1', 'Summary complete.')
    ]),
    null
  )

  // Single read typo followed by read only (no execution/mutation recovery)
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u2', 'Open README'),
      toolMsg('t1', 'read', 'error'),
      toolMsg('t2', 'glob', 'done'),
      toolMsg('t3', 'read', 'done'),
      assistantMsg('a2', 'Here is the README.')
    ]),
    null
  )

  // Last tool still failed
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u3', 'Run pipeline'),
      toolMsg('t1', 'bash', 'error'),
      toolMsg('t2', 'bash', 'error'),
      assistantMsg('a3', 'Still blocked by missing input.')
    ]),
    null
  )
})

test('detectProactiveLearnSuggestion suppresses when user already ran /learn or agent already called learn/capability_validate', () => {
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u1', '/learn'),
      toolMsg('t1', 'bash', 'error'),
      toolMsg('t2', 'edit', 'done'),
      toolMsg('t3', 'bash', 'done'),
      assistantMsg('a1', 'Done.')
    ]),
    null
  )

  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u2', 'Fix build and save skill'),
      toolMsg('t1', 'bash', 'error'),
      toolMsg('t2', 'write', 'done'),
      toolMsg('t3', 'capability_validate', 'done'),
      assistantMsg('a2', 'Validated and reloaded.')
    ]),
    null
  )

  // /learn with leading file references must also suppress
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u3', '引用文件：`results/qc.tsv`\n/learn 总结排障'),
      toolMsg('t1', 'bash', 'error'),
      toolMsg('t2', 'edit', 'done'),
      toolMsg('t3', 'bash', 'done'),
      assistantMsg('a3', 'Distilled.')
    ]),
    null
  )

  // Read-only wrapper_search / notebook_read recovery must NOT trigger
  assert.equal(
    detectProactiveLearnSuggestion([
      userMsg('u4', 'Find fastqc wrapper'),
      toolMsg('t1', 'wrapper_search', 'error'),
      toolMsg('t2', 'wrapper_search', 'done'),
      toolMsg('t3', 'wrapper_inspect', 'done'),
      assistantMsg('a4', 'Found fastqc wrapper.')
    ]),
    null
  )
})

test('detectProactiveLearnSuggestion suppresses stale historical sessions outside recency window', () => {
  const nowMs = Date.parse('2026-12-22T10:30:00.000Z')
  const recentIso = new Date(nowMs - 5 * 60 * 1000).toISOString()
  const staleIso = new Date(nowMs - DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS - 60 * 1000).toISOString()

  const recentMessages: ChatItem[] = [
    { ...userMsg('u1', 'Fix QC script'), createdAt: recentIso },
    { ...toolMsg('t1', 'bash', 'error'), createdAt: recentIso },
    { ...toolMsg('t2', 'edit', 'done'), createdAt: recentIso },
    { ...toolMsg('t3', 'bash', 'done'), createdAt: recentIso },
    { ...assistantMsg('a1', 'Fixed.'), completedAt: recentIso }
  ]
  assert.ok(detectProactiveLearnSuggestion(recentMessages, { nowMs }))

  const staleMessages: ChatItem[] = [
    { ...userMsg('u2', 'Old project run'), createdAt: staleIso },
    { ...toolMsg('t1', 'bash', 'error'), createdAt: staleIso },
    { ...toolMsg('t2', 'edit', 'done'), createdAt: staleIso },
    { ...toolMsg('t3', 'bash', 'done'), createdAt: staleIso },
    { ...assistantMsg('a2', 'Done yesterday.'), completedAt: staleIso }
  ]
  assert.equal(detectProactiveLearnSuggestion(staleMessages, { nowMs }), null)
})

test('persistDismissedLearnTurnKey remembers multiple sessions across reloads', () => {
  const backing = new Map<string, string>()
  const fakeStorage = {
    get length() {
      return backing.size
    },
    clear() {
      backing.clear()
    },
    getItem(key: string) {
      return backing.get(key) ?? null
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null
    },
    removeItem(key: string) {
      backing.delete(key)
    },
    setItem(key: string, value: string) {
      backing.set(key, value)
    }
  } satisfies Storage

  persistDismissedLearnTurnKey('session-a:u1:a1', fakeStorage)
  persistDismissedLearnTurnKey('session-b:u2:a2', fakeStorage)

  const reloaded = readDismissedLearnTurnKeys(fakeStorage)
  assert.equal(reloaded.has('session-a:u1:a1'), true)
  assert.equal(reloaded.has('session-b:u2:a2'), true)
})
