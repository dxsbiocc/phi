import assert from 'node:assert/strict'
import test from 'node:test'

import {
  fileTreeRevealScrollCorrection,
  fileTreeRevealGeometry,
  fileTreeRevealPaths,
  normalizeAbsoluteTreePath,
  resolveFuzzyTreePath,
  shouldAutoRevealTreePath,
  shouldRestoreRememberedTreeScroll
} from '../src/renderer/src/features/file-preview/lib/fileTreeReveal'
import {
  createFileTreeVirtualRowOrder,
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualWindowIndex
} from '../src/renderer/src/lib/fileTreeVirtualization'
import type { FileTreeRowDescriptor } from '../src/renderer/src/features/file-preview/lib/fileTreeRows'

test('remote directory input normalizes to an absolute tree path', () => {
  assert.equal(normalizeAbsoluteTreePath('/data2//dana/'), '/data2/dana')
  assert.equal(normalizeAbsoluteTreePath('/data2/shared/../dana'), '/data2/dana')
  assert.equal(normalizeAbsoluteTreePath('/'), '/')
  assert.equal(normalizeAbsoluteTreePath('data2/dana'), null)
  assert.equal(normalizeAbsoluteTreePath('/../../outside'), null)
})

test('remote directory input expands every ancestor needed to reveal the selected row', () => {
  assert.deepEqual(fileTreeRevealPaths('/', '/data2/dana'), ['/', '/data2', '/data2/dana'])
  assert.deepEqual(fileTreeRevealPaths('/data2', '/data2/dana/project'), [
    '/data2',
    '/data2/dana',
    '/data2/dana/project'
  ])
  assert.deepEqual(fileTreeRevealPaths('/data2', '/data20/project'), [])
})

test('an explicit path reveal takes priority over remembered tree scroll', () => {
  assert.equal(shouldRestoreRememberedTreeScroll('/data2', false), false)
  assert.equal(shouldRestoreRememberedTreeScroll('', false), true)
  assert.equal(shouldRestoreRememberedTreeScroll('', true), false)
})

test('the same path is repositioned when its loaded tree layout changes', () => {
  assert.equal(shouldAutoRevealTreePath('/data2', '/data2', 'with-children', 'loading'), true)
  assert.equal(shouldAutoRevealTreePath('/data2', '/data2', 'stable', 'stable'), false)
  assert.equal(shouldAutoRevealTreePath('/data2', '', 'stable', ''), true)
  assert.equal(shouldAutoRevealTreePath('', '/data2', '', 'stable'), false)
})

test('virtual tree reveal corrects the estimated scroll using real row geometry', () => {
  assert.equal(
    fileTreeRevealScrollCorrection({
      containerTop: 100,
      containerHeight: 200,
      targetTop: 10,
      targetHeight: 32
    }),
    -174
  )
  assert.equal(
    fileTreeRevealScrollCorrection({
      containerTop: 100,
      containerHeight: 200,
      targetTop: 184,
      targetHeight: 32
    }),
    0
  )
})

test('partial remote paths fuzzy-match existing folders without probing a missing path', async () => {
  const calls: string[] = []
  const entries = new Map([
    ['/', [{ name: 'data', path: '/data' }]],
    [
      '/data',
      [
        { name: 'dana', path: '/data/dana' },
        { name: 'dhr', path: '/data/dhr' },
        { name: 'shared', path: '/data/shared' }
      ]
    ]
  ])

  const matched = await resolveFuzzyTreePath('/data/d', async (path) => {
    calls.push(path)
    return entries.get(path) ?? []
  })

  assert.equal(matched, '/data/dana')
  assert.deepEqual(calls, ['/', '/data'])
  assert.equal(calls.includes('/data/d'), false)
})

test('fuzzy path matching supports contains and subsequence matches without invalid reads', async () => {
  const entries = new Map([
    [
      '/',
      [
        { name: 'research-data', path: '/research-data' },
        { name: 'shared', path: '/shared' }
      ]
    ],
    ['/research-data', [{ name: 'dana', path: '/research-data/dana' }]]
  ])
  const list = async (path: string): Promise<readonly { name: string; path: string }[]> =>
    entries.get(path) ?? []

  assert.equal(await resolveFuzzyTreePath('/data/dna', list), '/research-data/dana')
  assert.equal(await resolveFuzzyTreePath('/missing', list), '/')
})

test('file tree reveal locates the exact virtual row geometry after expansion, filtering and measurement', () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => {
    const path = '/workspace/dir' + Math.floor(i / 200) + '/file' + i
    const row: FileTreeRowDescriptor = {
      id: path,
      kind: 'entry',
      entry: { path, name: 'file' + i, displayPath: path, kind: 'file' },
      depth: 2
    }
    return { id: path, row }
  })
  const path = rows[8000].id
  const heights = { [rows[0].id]: 90, [path]: 123, [rows[9000].id]: 200 }
  for (const items of [rows, rows.slice(7900, 8500).reverse(), rows.slice(0, 30), []]) {
    const order = createFileTreeVirtualRowOrder(items)
    const compact = createFileTreeMeasuredVirtualWindowIndex(order, heights)
    const dense = createFileTreeVirtualWindowIndex(items, heights)
    const row = items.findIndex((item) => item.id === path)
    assert.deepEqual(
      fileTreeRevealGeometry(compact, path),
      row < 0 ? null : { offset: dense.offsets[row], height: dense.heights[row] }
    )
    assert.equal(fileTreeRevealGeometry(compact, '/missing'), null)
  }
})

test('file tree reveal cannot confuse a status id collision with the requested file', () => {
  const path = '/workspace/dir-empty'
  const rows: Array<{ id: string; row: FileTreeRowDescriptor }> = [
    { id: path, row: { id: path, kind: 'empty', path: '/workspace/dir', depth: 2, isEmpty: true } },
    {
      id: path,
      row: {
        id: path,
        kind: 'entry',
        entry: { path, kind: 'file', name: 'dir-empty', displayPath: path },
        depth: 1
      }
    }
  ]
  const compact = createFileTreeMeasuredVirtualWindowIndex(createFileTreeVirtualRowOrder(rows), {
    [path]: 90
  })
  assert.deepEqual(fileTreeRevealGeometry(compact, path), { offset: 90, height: 90 })
  assert.equal(
    fileTreeRevealGeometry(
      createFileTreeMeasuredVirtualWindowIndex(createFileTreeVirtualRowOrder(rows.slice(0, 1)), {}),
      path
    ),
    null
  )
})
