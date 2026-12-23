import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  annihilationStore,
  createPoofBurst,
  createVaporizeBurst,
  MAX_ACTIVE_BURSTS,
  MAX_PARTICLES_PER_BURST,
  stepAnnihilationBurst,
  type SampledParticleInput
} from '../src/renderer/src/lib/annihilation/annihilationEngine'
import { AnnihilationPortal } from '../src/renderer/src/components/AnnihilationPortal'

function syntheticSamples(count: number): SampledParticleInput[] {
  const list: SampledParticleInput[] = []
  for (let i = 0; i < count; i += 1) {
    const nx = (i % 40) / 39
    const ny = Math.floor(i / 40) / Math.max(1, Math.ceil(count / 40))
    list.push({
      x: 100 + nx * 240,
      y: 200 + ny * 48,
      nx,
      ny,
      r: 120,
      g: 180,
      b: 240,
      a: 220,
      size: 3
    })
  }
  return list
}

test('createVaporizeBurst enforces MAX_PARTICLES_PER_BURST cap and diagonal wavefront delays', () => {
  let seed = 1
  const deterministicRng = (): number => {
    seed = (seed * 16807) % 2147483647
    return (seed - 1) / 2147483646
  }

  const oversized = createVaporizeBurst(syntheticSamples(3200), { random: deterministicRng })
  assert.ok(oversized)
  assert.equal(oversized.count, MAX_PARTICLES_PER_BURST)
  assert.equal(oversized.mode, 'vaporize')

  // Bottom-left pixel (nx=0, ny=1) starts disintegrating earlier than top-right pixel (nx=1, ny=0)
  const pairBurst = createVaporizeBurst(
    [
      { x: 10, y: 50, nx: 0, ny: 1, r: 255, g: 255, b: 255, a: 255, size: 3 },
      { x: 210, y: 10, nx: 1, ny: 0, r: 255, g: 255, b: 255, a: 255, size: 3 }
    ],
    { random: () => 0 }
  )
  assert.ok(pairBurst)
  assert.equal(pairBurst.lifeMs[0], 0)
  assert.ok(pairBurst.lifeMs[1] < -200, 'top-right particle waits for diagonal wavefront')
})

test('stepAnnihilationBurst decays all vaporize and poof particles to completion with zero retention', () => {
  const vaporize = createVaporizeBurst(syntheticSamples(64), { random: () => 0.4 })
  assert.ok(vaporize)

  let ticks = 0
  let alive = true
  while (alive && ticks < 120) {
    alive = stepAnnihilationBurst(vaporize, 16)
    ticks += 1
  }
  assert.equal(alive, false, 'vaporize burst completes within ~1 second')
  assert.equal(vaporize.aliveCount, 0)

  const poof = createPoofBurst({ x: 320, y: 240 }, { darkTheme: true, random: () => 0.5 })
  let poofTicks = 0
  let poofAlive = true
  while (poofAlive && poofTicks < 80) {
    poofAlive = stepAnnihilationBurst(poof, 16)
    poofTicks += 1
  }
  assert.equal(poofAlive, false, 'poof burst dissipates cleanly')
  assert.equal(poof.aliveCount, 0)
})

test('annihilationStore bounds concurrent active bursts and emits idle/active transitions only on edges', () => {
  annihilationStore.clear()
  const transitions: boolean[] = []
  const unsubscribe = annihilationStore.subscribe((active) => transitions.push(active))

  try {
    for (let i = 0; i < MAX_ACTIVE_BURSTS + 3; i += 1) {
      annihilationStore.enqueue(createPoofBurst({ x: 100 + i * 10, y: 100 }))
    }
    assert.equal(annihilationStore.activeBurstCount, MAX_ACTIVE_BURSTS)
    assert.deepEqual(transitions, [true])

    annihilationStore.clear()
    assert.equal(annihilationStore.hasActiveBursts, false)
    assert.deepEqual(transitions, [true, false])
  } finally {
    unsubscribe()
    annihilationStore.clear()
  }
})

test('AnnihilationPortal renders null when idle/SSR and is wired into AppWindowChrome, SessionSidebar, and NotebookCell', () => {
  annihilationStore.clear()
  const idleMarkup = renderToStaticMarkup(createElement(AnnihilationPortal))
  assert.equal(idleMarkup, '')

  const chromeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/app-shell/AppWindowChrome.tsx'),
    'utf8'
  )
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/SessionSidebar.tsx'),
    'utf8'
  )
  const projectRowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/ProjectRow.tsx'),
    'utf8'
  )
  const notebookCellSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/analysis/notebook/NotebookCell.tsx'),
    'utf8'
  )

  assert.match(chromeSource, /<AnnihilationPortal \/>/)
  assert.match(sidebarSource, /triggerPoofAnnihilation\(point\)/)
  assert.match(sidebarSource, /triggerElementAnnihilation\(rowEl\)/)
  assert.match(sidebarSource, /triggerElementAnnihilation\(projectEl\)/)
  assert.match(projectRowSource, /triggerPoofAnnihilation\(point\)/)
  assert.match(notebookCellSource, /triggerElementAnnihilation\(shellRef\.current\)/)
})
