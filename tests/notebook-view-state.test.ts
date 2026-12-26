import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import {
  indexedNotebookViewAnchor,
  indexedNotebookViewScrollTop,
  notebookActiveVirtualOutlineId,
  notebookViewStateKey,
  rememberNotebookViewState,
  notebookViewAnchor,
  notebookViewScrollTop,
  type NotebookViewState,
  type NotebookViewStateStore
} from '../src/renderer/src/features/analysis/lib/notebookViewState'
import * as viewStateLibrary from '../src/renderer/src/features/analysis/lib/notebookViewState'
import * as virtualization from '../src/renderer/src/features/analysis/lib/notebookVirtualization'
import * as sharedVirtualWindow from '../src/renderer/src/lib/virtualWindow'

const cells = Array.from({ length: 64 }, (_, index) => ({ id: `cell-${index}` }))
const rowHeights = Object.fromEntries(cells.map((cell, index) => [cell.id, 100 + (index % 4) * 70]))
const snapshot = (scrollTop = 4300): NotebookViewState => ({
  scrollTop,
  viewportHeight: 600,
  rowHeights,
  anchor: notebookViewAnchor(cells, rowHeights, scrollTop)
})

test('view state isolates files and remote/project scopes and bounds the session cache', () => {
  const store: NotebookViewStateStore = new Map()
  const first = notebookViewStateKey('remote-a', '/same/notebook.ipynb')!
  const second = notebookViewStateKey('remote-b', '/same/notebook.ipynb')!
  assert.notEqual(first, second)
  assert.notEqual(first, notebookViewStateKey('remote-a', '/same/other.ipynb'))
  assert.equal(notebookViewStateKey('remote-a', null), null)
  rememberNotebookViewState(store, first, snapshot())
  rememberNotebookViewState(store, second, snapshot(1200))
  assert.equal(store.get(first)?.scrollTop, 4300)
  assert.equal(store.get(second)?.scrollTop, 1200)
  for (let index = 0; index < 51; index++) {
    rememberNotebookViewState(store, `other-${index}`, snapshot(index))
  }
  assert.equal(store.size, 50)
  assert.equal(store.has(first), false)
})

test('a stable cell anchor follows row resizing and falls back safely when its cell disappears', () => {
  const saved = snapshot()
  assert.equal(notebookViewScrollTop(saved, cells, rowHeights), 4300)
  const taller = { ...rowHeights, 'cell-0': rowHeights['cell-0'] + 200 }
  assert.equal(notebookViewScrollTop(saved, cells, taller), 4500)
  assert.equal(notebookViewScrollTop(saved, [], {}), 4300)
})

test('indexed notebook anchors preserve half-open row boundaries and out-of-range positions', () => {
  const index = virtualization.createNotebookVirtualWindowIndex(cells, rowHeights)
  for (const offset of [
    -30,
    0,
    ...index.offsets.flatMap((top) => [top - 1, top, top + 1]),
    index.totalHeight + 500
  ]) {
    assert.deepEqual(
      indexedNotebookViewAnchor(index, offset),
      notebookViewAnchor(cells, rowHeights, offset)
    )
  }
  assert.equal(
    indexedNotebookViewAnchor(virtualization.createNotebookVirtualWindowIndex([], {}), 0),
    null
  )
})

test('indexed and fallback notebook geometry normalize stale cached measurements identically', () => {
  const measurements = { 'cell-0': 12, 'cell-1': 72.2, 'cell-2': Number.NaN }
  const index = virtualization.createNotebookVirtualWindowIndex(cells, measurements)
  for (const offset of [0, 47, 48, 119, 121, 341, 400]) {
    const anchor = indexedNotebookViewAnchor(index, offset)
    assert.deepEqual(anchor, notebookViewAnchor(cells, measurements, offset))
    assert.equal(
      notebookViewScrollTop({ ...snapshot(offset), anchor }, cells, measurements),
      offset
    )
  }
})

test('virtual outlines select the last heading at a cell offset and retain the first fallback', () => {
  const offsets = [0, 100, 300, 400, 700]
  const rows = [
    { id: 'a', cellIndex: 1 },
    { id: 'b', cellIndex: 1 },
    { id: 'c', cellIndex: 3 }
  ]
  assert.equal(notebookActiveVirtualOutlineId(rows, offsets, 99, 'a'), 'a')
  assert.equal(notebookActiveVirtualOutlineId(rows, offsets, 100, 'a'), 'b')
  assert.equal(notebookActiveVirtualOutlineId(rows, offsets, 399, 'a'), 'b')
  assert.equal(notebookActiveVirtualOutlineId(rows, offsets, 400, 'a'), 'c')
  assert.equal(notebookActiveVirtualOutlineId([], offsets, 400, 'a'), 'a')
})

test('the actual App cache scope isolates projects and remote hosts that share a file path', () => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync('src/renderer/src/App.tsx', 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  let expression: ts.Expression | undefined
  const memoBodyByName = new Map<string, ts.Expression>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(source) === 'useMemo'
    ) {
      const factory = node.initializer.arguments[0]
      if (factory && ts.isArrowFunction(factory) && !ts.isBlock(factory.body)) {
        memoBodyByName.set(node.name.text, factory.body)
      }
    }
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'notebookViewStateScope') {
      assert.ok(node.initializer && ts.isJsxExpression(node.initializer))
      expression = node.initializer.expression
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(expression)
  const resolvedExpression = ts.isIdentifier(expression)
    ? (memoBodyByName.get(expression.text) ?? expression)
    : expression
  const scopeExpression = resolvedExpression.getText(source)
  const scope = (projectId: string | null, hostAlias: string | null, cwd = '/same'): unknown =>
    runInNewContext(`(${scopeExpression})`, {
      activeProjectId: projectId,
      activeCwd: cwd,
      activeProjectLocation: hostAlias
        ? { kind: 'ssh', canonicalRoot: '/same' }
        : { kind: 'local' },
      activeProject: hostAlias ? { remoteHostAlias: hostAlias } : null
    })
  assert.notEqual(scope('project-a', 'host-a'), scope('project-b', 'host-a'))
  assert.notEqual(scope('project-a', 'host-a'), scope('project-a', 'host-b'))
  assert.notEqual(scope(null, null, '/one'), scope(null, null, '/two'))
  assert.equal(scope('project-a', 'host-a'), scope('project-a', 'host-a'))
})

function hookHarness(store: NotebookViewStateStore): {
  render: (
    path: string,
    ready?: boolean,
    displayedCells?: typeof cells
  ) => ReturnType<
    typeof import('../src/renderer/src/features/analysis/hooks/useNotebookViewState').useNotebookViewState
  >
  viewport: {
    scrollTop: number
    clientHeight: number
    scrollHeight: number
    getBoundingClientRect: () => { top: number }
  }
  unmount: () => void
  replayEffects: () => void
} {
  const slots: unknown[] = []
  const cleanups = new Map<number, () => void>()
  const setups = new Map<number, () => void | (() => void)>()
  let cursor = 0
  let pendingEffects: Array<() => void> = []
  const viewport = {
    scrollTop: 0,
    clientHeight: 600,
    scrollHeight: 15000,
    getBoundingClientRect: () => ({ top: 0 })
  }
  const list = { getBoundingClientRect: () => ({ top: 30 - viewport.scrollTop }) }
  const hooks = {
    useRef: (initial: unknown) => {
      const slot = cursor++
      return (slots[slot] ??= { current: initial })
    },
    useState: (initial: unknown) => {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial
      return [
        slots[slot],
        (update: unknown) => {
          slots[slot] = typeof update === 'function' ? update(slots[slot]) : update
        }
      ]
    },
    useCallback: (callback: unknown) => {
      cursor++
      return callback
    },
    useMemo: (factory: () => unknown, dependencies: unknown[]) => {
      const slot = cursor++
      const previous = slots[slot] as { dependencies: unknown[]; value: unknown } | undefined
      if (
        previous &&
        dependencies.every((value, index) => Object.is(value, previous.dependencies[index]))
      )
        return previous.value
      const next = { dependencies, value: factory() }
      slots[slot] = next
      return next.value
    },
    useLayoutEffect: (setup: () => void | (() => void), dependencies: unknown[]) => {
      const slot = cursor++
      const previous = slots[slot] as unknown[] | undefined
      if (previous && dependencies.every((value, index) => Object.is(value, previous[index])))
        return
      slots[slot] = dependencies
      setups.set(slot, setup)
      pendingEffects.push(() => {
        cleanups.get(slot)?.()
        const cleanup = setup()
        if (cleanup) cleanups.set(slot, cleanup)
        else cleanups.delete(slot)
      })
    }
  }
  const module = { exports: {} as Record<string, (...args: unknown[]) => unknown> }
  const code = ts.transpileModule(
    readFileSync('src/renderer/src/features/analysis/hooks/useNotebookViewState.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name: string) =>
      name === 'react'
        ? hooks
        : name === '../lib/notebookVirtualization'
          ? virtualization
          : name === '../../../lib/virtualWindow'
            ? sharedVirtualWindow
            : viewStateLibrary,
    Math,
    Map
  })
  const render = (
    path: string,
    ready = true,
    displayedCells = cells
  ): ReturnType<
    typeof import('../src/renderer/src/features/analysis/hooks/useNotebookViewState').useNotebookViewState
  > => {
    cursor = 0
    pendingEffects = []
    const result = module.exports.useNotebookViewState({
      store,
      scope: 'project-a',
      path,
      ready,
      cells: displayedCells,
      scrollViewportRef: { current: viewport },
      virtualListRef: { current: list }
    }) as ReturnType<
      typeof import('../src/renderer/src/features/analysis/hooks/useNotebookViewState').useNotebookViewState
    >
    pendingEffects.forEach((effect) => effect())
    return result
  }
  return {
    render,
    viewport,
    unmount: () => cleanups.forEach((cleanup) => cleanup()),
    replayEffects: () => {
      cleanups.forEach((cleanup) => cleanup())
      setups.forEach((setup, slot) => {
        const cleanup = setup()
        if (cleanup) cleanups.set(slot, cleanup)
      })
    }
  }
}

test('the view-state hook reuses its window index across scrolls and rebuilds on measurements', () => {
  const store: NotebookViewStateStore = new Map()
  const harness = hookHarness(store)
  const first = harness.render('/scroll.ipynb')
  const originalIndex = first.virtualWindowIndex
  harness.viewport.scrollTop = 4300
  first.captureViewState()
  const scrolled = harness.render('/scroll.ipynb')
  assert.equal(scrolled.virtualWindowIndex, originalIndex)
  scrolled.recordRowHeight('cell-0', 999)
  harness.viewport.scrollTop += 20
  scrolled.captureViewState()
  const measured = harness.render('/scroll.ipynb')
  assert.notEqual(measured.virtualWindowIndex, originalIndex)
  assert.equal(measured.virtualWindowIndex.heightAt(0), 999)
  assert.equal(measured.virtualWindowIndex.rowIndexById, originalIndex.rowIndexById)
  const state = store.get(notebookViewStateKey('project-a', '/scroll.ipynb')!)!
  assert.deepEqual(
    state.anchor,
    indexedNotebookViewAnchor(measured.virtualWindowIndex, state.scrollTop)
  )
})

test('the actual view-state hook restores A/B/A before scrolling and survives a normal-file unmount', () => {
  const store: NotebookViewStateStore = new Map()
  let harness = hookHarness(store)
  let result = harness.render('/a.ipynb')
  for (const [id, height] of Object.entries(rowHeights)) result.recordRowHeight(id, height)
  harness.viewport.scrollTop = 4330
  result.captureViewState()
  result = harness.render('/b.ipynb')
  assert.equal(harness.viewport.scrollTop, 0)
  harness.viewport.scrollTop = 1230
  result.captureViewState()
  result = harness.render('/a.ipynb')
  assert.equal(
    result.virtualViewport.scrollTop,
    4300,
    'virtual rows must be seeded before DOM restoration'
  )
  assert.equal(result.virtualRowHeights['cell-0'], 100)
  assert.equal(harness.viewport.scrollTop, 4330)
  harness.replayEffects()
  assert.equal(
    harness.viewport.scrollTop,
    4330,
    'StrictMode replay must retain the restored position'
  )
  harness.unmount()
  harness = hookHarness(store)
  result = harness.render('/a.ipynb', false)
  result.captureViewState()
  assert.equal(store.get(notebookViewStateKey('project-a', '/a.ipynb')!)?.scrollTop, 4300)
  result = harness.render('/a.ipynb')
  assert.equal(result.virtualViewport.scrollTop, 4300)
  assert.equal(harness.viewport.scrollTop, 4330)
  harness.viewport.scrollHeight = 500
  harness.render('/a.ipynb')
  harness.unmount()
  harness = hookHarness(store)
  harness.viewport.scrollHeight = 500
  harness.render('/a.ipynb')
  assert.equal(
    harness.viewport.scrollTop,
    0,
    'shrunk content must clamp inside the DOM scroll range'
  )
})

test('compact notebook anchors, outlines and restored positions match flat geometry after reorder and deletion', () => {
  const saved = snapshot()
  const reordered = [{ id: 'new-cell' }, ...cells.slice(15).reverse()]
  for (const displayed of [cells, reordered, [], cells.slice(0, 24)]) {
    const order = virtualization.createNotebookVirtualRowOrder(displayed)
    const compact = virtualization.createNotebookMeasuredVirtualWindowIndex(order, rowHeights)
    const flat = virtualization.createNotebookVirtualWindowIndex(displayed, rowHeights)
    const outline = displayed.flatMap((cell, cellIndex) =>
      cellIndex % 6 === 0
        ? [
            { id: cell.id, cellIndex },
            { id: cell.id + '-heading', cellIndex }
          ]
        : []
    )
    assert.equal(
      indexedNotebookViewScrollTop(saved, compact),
      notebookViewScrollTop(saved, displayed, rowHeights)
    )
    for (const offset of [
      -10,
      ...flat.offsets.flatMap((top) => [top - 1, top, top + 1]),
      flat.totalHeight + 500
    ]) {
      assert.deepEqual(
        indexedNotebookViewAnchor(compact, offset),
        notebookViewAnchor(displayed, rowHeights, offset)
      )
      assert.equal(
        notebookActiveVirtualOutlineId(outline, compact.offsetAt, offset, ''),
        notebookActiveVirtualOutlineId(outline, flat.offsets, offset, '')
      )
    }
  }
})

test('committed notebook view ignores delayed measurement/capture from replaced file leases and deleted rows', () => {
  const store: NotebookViewStateStore = new Map()
  const harness = hookHarness(store)
  const firstA = harness.render('/a.ipynb')
  firstA.recordRowHeight('cell-0', 321)
  const firstB = harness.render('/b.ipynb')
  firstB.recordRowHeight('cell-0', 654)
  firstA.recordRowHeight('cell-0', 777)
  firstA.captureViewState()
  const reopened = harness.render('/a.ipynb')
  assert.equal(reopened.virtualWindowIndex.heightAt(0), 321)
  // Returning to the same path does not revive its old asynchronous lease.
  firstA.recordRowHeight('cell-0', 888)
  firstB.recordRowHeight('cell-0', 999)
  assert.equal(harness.render('/a.ipynb').virtualWindowIndex.heightAt(0), 321)
  assert.equal(store.get(notebookViewStateKey('project-a', '/b.ipynb')!)?.rowHeights['cell-0'], 654)
  assert.equal(store.get(notebookViewStateKey('project-a', '/a.ipynb')!)?.rowHeightCount, 1)

  const reordered = cells.slice(1).reverse()
  const edited = harness.render('/a.ipynb', true, reordered)
  reopened.recordRowHeight('cell-0', 1000)
  reopened.recordRowHeight('cell-63', 1001) // still present, same committed view
  const updated = harness.render('/a.ipynb', true, reordered)
  assert.equal(updated.virtualWindowIndex.rowIndexById, edited.virtualWindowIndex.rowIndexById)
  assert.equal(updated.virtualWindowIndex.heightAt(0), 1001)
  assert.equal(Object.hasOwn(updated.virtualRowHeights, 'cell-0'), false)
  assert.equal(store.get(notebookViewStateKey('project-a', '/a.ipynb')!)?.rowHeightCount, 1)
  updated.recordRowHeight('cell-50', 350)
  updated.recordRowHeight('cell-50', 220)
  updated.recordRowHeight('cell-51', 220)
  assert.equal(store.get(notebookViewStateKey('project-a', '/a.ipynb')!)?.rowHeightCount, 1)
  const loading = harness.render('/a.ipynb', false, [])
  loading.recordRowHeight('cell-63', 1234)
  harness.unmount()
  reopened.recordRowHeight('cell-63', 1234)
  assert.equal(
    store.get(notebookViewStateKey('project-a', '/a.ipynb')!)?.rowHeights['cell-63'],
    1001
  )
})
