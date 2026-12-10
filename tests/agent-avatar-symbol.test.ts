import assert from 'node:assert/strict'
import test from 'node:test'

import {
  greekSymbolForRunName,
  SPECIALIST_BADGE_KEYS,
  specialistBadgeForDisplayName
} from '../src/shared/agentAvatar'

test('Greek run names map to lowercase symbols without changing specialist names', () => {
  assert.equal(greekSymbolForRunName('Gamma'), 'γ')
  assert.equal(greekSymbolForRunName('Alpha 2'), 'α2')
  assert.equal(greekSymbolForRunName('Omega 12'), 'ω12')
  assert.equal(greekSymbolForRunName('Phi'), undefined)
  assert.equal(greekSymbolForRunName('Wrapper'), undefined)
  assert.equal(greekSymbolForRunName('Agent'), undefined)
  assert.equal(greekSymbolForRunName('unknown'), undefined)
})

test('only generated overflow suffixes are recognized as Greek run names', () => {
  assert.equal(greekSymbolForRunName('Alpha 1'), undefined)
  assert.equal(greekSymbolForRunName('Alpha 02'), undefined)
  assert.equal(greekSymbolForRunName('Alpha2'), undefined)
  assert.equal(greekSymbolForRunName(' Alpha 2'), undefined)
})

test('specialist badge resolver matches domain keywords and hashes unknown names deterministically', () => {
  assert.equal(specialistBadgeForDisplayName('Alpha'), undefined)
  assert.equal(specialistBadgeForDisplayName('Gamma 2'), undefined)
  assert.equal(specialistBadgeForDisplayName('Phi'), undefined)
  assert.equal(specialistBadgeForDisplayName('Agent'), undefined)
  assert.equal(specialistBadgeForDisplayName('unknown'), undefined)
  assert.equal(specialistBadgeForDisplayName('   '), undefined)

  assert.equal(specialistBadgeForDisplayName('ScientificAudit'), 'magnifier')
  assert.equal(specialistBadgeForDisplayName('SingleCellRNA'), 'dna')
  assert.equal(specialistBadgeForDisplayName('PaperPolisher'), 'quill')
  assert.equal(specialistBadgeForDisplayName('PipelineBuilder'), 'gear')
  assert.equal(specialistBadgeForDisplayName('StatPlotter'), 'chart')

  const first = specialistBadgeForDisplayName('Nova')
  assert.ok(first && SPECIALIST_BADGE_KEYS.includes(first))
  assert.equal(specialistBadgeForDisplayName('Nova'), first)
  assert.equal(specialistBadgeForDisplayName('  nova  '), first)
})
