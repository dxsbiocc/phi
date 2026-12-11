import assert from 'node:assert/strict'
import test from 'node:test'

import { TabViewStateStore } from '../src/renderer/src/lib/tabViewState'

test('TabViewStateStore isolates expanded items by tab/session scope', () => {
  const store = new TabViewStateStore()
  store.setExpanded('session:a', 'proc:m1', true)
  store.setExpanded('session:a', 'tool:t1', true)
  store.setExpanded('session:b', 'proc:m1', false)

  assert.equal(store.isExpanded('session:a', 'proc:m1'), true)
  assert.equal(store.isExpanded('session:a', 'tool:t1'), true)
  assert.equal(store.isExpanded('session:b', 'proc:m1'), false)
  assert.equal(store.scopeCount, 1)
  assert.equal(store.expandedCount('session:a'), 2)
})

test('TabViewStateStore prunes collapsed entries and empty scopes to stay tiny in memory', () => {
  const store = new TabViewStateStore()
  store.setExpanded('session:a', 'proc:m1', true)
  assert.equal(store.scopeCount, 1)

  store.setExpanded('session:a', 'proc:m1', false)
  assert.equal(store.isExpanded('session:a', 'proc:m1'), false)
  assert.equal(store.expandedCount('session:a'), 0)
  assert.equal(store.scopeCount, 0)
})

test('TabViewStateStore deleteScope releases closed tab state without affecting open tabs', () => {
  const store = new TabViewStateStore()
  store.setExpanded('session:a', 'proc:m1', true)
  store.setExpanded('subagent:1', 'tool:t9', true)

  store.deleteScope('session:a')
  assert.equal(store.isExpanded('session:a', 'proc:m1'), false)
  assert.equal(store.isExpanded('subagent:1', 'tool:t9'), true)
  assert.equal(store.scopeCount, 1)

  store.clear()
  assert.equal(store.scopeCount, 0)
})

test('TabViewStateStore supports defaultExpanded=true items and prunes when restored to default', () => {
  const store = new TabViewStateStore()
  assert.equal(store.getExpanded('session:a', 'json:root'), undefined)

  // Explicitly collapsing a default-open item stores `false`.
  store.setExpanded('session:a', 'json:root', false, true)
  assert.equal(store.getExpanded('session:a', 'json:root'), false)
  assert.equal(store.expandedCount('session:a'), 1)

  // Re-expanding back to the default `true` prunes the entry to keep memory minimal.
  store.setExpanded('session:a', 'json:root', true, true)
  assert.equal(store.getExpanded('session:a', 'json:root'), undefined)
  assert.equal(store.scopeCount, 0)
})
