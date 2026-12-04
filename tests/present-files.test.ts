import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { validatePresentedFiles } from '../src/main/agent/deliverables/present-files'
import { buildPresentFilesTool } from '../src/main/agent/deliverables/present-tool'
import { parsePresentedFileDeclarations } from '../src/main/agent/deliverables/presented-file-declarations'
import type { PhiToolContext } from '../src/main/agent/engine/types'
import { MAX_DELIVERABLE_CANDIDATES, MAX_PRESENTED_FILES } from '../src/shared/presentedFileTypes'

const toolContext: PhiToolContext = { cwd: '/workspace', recentUserImages: () => [] }

async function withWorkspace(run: (root: string, outside: string) => Promise<void>): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), 'phi-present-files-'))
  const root = join(base, 'workspace')
  const outside = join(base, 'private.txt')
  mkdirSync(root)
  writeFileSync(outside, 'private')
  try {
    await run(root, outside)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

test('presented files keep only bounded metadata for existing workspace files', async () => {
  await withWorkspace(async (root) => {
    mkdirSync(join(root, 'reports'))
    writeFileSync(join(root, 'reports', 'result.csv'), 'a,b\n1,2\n')
    const { files, rejected } = await validatePresentedFiles(root, [
      { path: 'reports/result.csv', description: '  Final\n result  ' }
    ])
    assert.deepEqual(rejected, [])
    assert.deepEqual(files, [
      {
        path: realpathSync(join(root, 'reports', 'result.csv')),
        displayPath: 'reports/result.csv',
        bytes: 8,
        description: 'Final result'
      }
    ])
    assert.equal(readFileSync(files[0].path, 'utf8'), 'a,b\n1,2\n')
    const absolute = await validatePresentedFiles(root, [{ path: files[0].path }])
    assert.equal(absolute.files[0].path, files[0].path)
  })
})

test('one invalid declaration does not hide the valid results; intermediate files are not scanned', async () => {
  await withWorkspace(async (root, outside) => {
    writeFileSync(join(root, 'one.txt'), 'one')
    writeFileSync(join(root, 'two.txt'), 'two')
    writeFileSync(join(root, 'intermediate.txt'), 'intermediate')
    symlinkSync(outside, join(root, 'linked.txt'))
    const { files, rejected } = await validatePresentedFiles(root, [
      { path: 'two.txt' },
      { path: 'missing.txt' },
      { path: outside },
      { path: 'linked.txt' },
      { path: '.' },
      { path: 'one.txt', description: 'first' },
      { path: './one.txt', description: 'duplicate' },
      { path: 'intermediate.txt', description: 123 }
    ])
    assert.deepEqual(
      files.map((file) => file.displayPath),
      ['two.txt', 'one.txt']
    )
    assert.equal(files[1].description, 'first')
    assert.equal(rejected.length, 6)
    const reasons = new Map(rejected.map((item) => [item.path, item.reason]))
    assert.match(reasons.get('missing.txt') ?? '', /does not exist/)
    assert.match(reasons.get(outside) ?? '', /outside/i)
    assert.match(reasons.get('linked.txt') ?? '', /regular file/i)
    assert.match(reasons.get('.') ?? '', /regular file/i)
    assert.match(reasons.get('./one.txt') ?? '', /duplicate/i)
    assert.match(reasons.get('intermediate.txt') ?? '', /description/i)
  })
})

test('bounded batch accepts up to 16 explicit declarations, independently of event size', async () => {
  await withWorkspace(async (root) => {
    const input = Array.from({ length: MAX_DELIVERABLE_CANDIDATES }, (_, index) => {
      const path = `file-${index}.txt`
      writeFileSync(join(root, path), String(index))
      return { path }
    })
    const result = await validatePresentedFiles(root, input)
    assert.equal(MAX_PRESENTED_FILES, 4)
    assert.deepEqual(
      result.files.map((file) => file.displayPath),
      input.map((file) => file.path)
    )
    assert.deepEqual(result.rejected, [])
    await assert.rejects(validatePresentedFiles(root, []), /1 to 16/)
    await assert.rejects(validatePresentedFiles(root, [...input, input[0]]), /1 to 16/)
    await assert.rejects(validatePresentedFiles(root, { files: input }), /1 to 16/)
  })
})

test('invalid paths and descriptions are rejected before filesystem access', () => {
  const { requested, rejected } = parsePresentedFileDeclarations([
    null,
    [],
    {},
    { path: 'a\0b' },
    { path: '\uD800' },
    { path: '测'.repeat(1366) },
    { path: 'bad.txt', description: 'a'.repeat(161) },
    { path: 'good.txt', description: '  final\n report  ' }
  ])
  assert.deepEqual(requested, [{ path: 'good.txt', description: 'final report' }])
  assert.equal(rejected.length, 7)
  assert.ok(rejected.every((item) => item.path.length < 100 && item.reason.length > 0))
})

test('explicit paths retain exact names and do not classify by extension or hidden prefix', async () => {
  await withWorkspace(async (root) => {
    writeFileSync(join(root, '.final'), 'final')
    writeFileSync(join(root, 'ordinary'), 'unrequested')
    const requested = ['.final']
    if (process.platform !== 'win32') {
      // A different filename must never be selected by trim() or newline processing.
      writeFileSync(join(root, 'ordinary '), 'selected')
      writeFileSync(join(root, 'final\nreport'), 'selected')
      requested.push('ordinary ', 'final\nreport')
    }
    const { files, rejected } = await validatePresentedFiles(
      root,
      requested.map((path) => ({ path }))
    )
    assert.deepEqual(
      files.map((file) => file.displayPath),
      requested
    )
    assert.deepEqual(rejected, [])
  })
})

test('directory syntax and parent traversal cannot be normalized into a different file', async () => {
  await withWorkspace(async (root) => {
    writeFileSync(join(root, 'result.txt'), 'result')
    const requested = ['result.txt/', 'result.txt/.', 'missing/../result.txt']
    if (process.platform === 'win32') requested.push('result.txt\\', 'result.txt\\.')
    const { files, rejected } = await validatePresentedFiles(
      root,
      requested.map((path) => ({ path }))
    )
    assert.deepEqual(files, [])
    assert.equal(rejected.length, requested.length)
  })
})

test('presented files reject parent links that escape the workspace and deduplicate canonical aliases', async () => {
  await withWorkspace(async (root, outside) => {
    symlinkSync(join(root, '..'), join(root, 'escape'))
    mkdirSync(join(root, 'reports'))
    writeFileSync(join(root, 'reports', 'result.txt'), 'report')
    symlinkSync(join(root, 'reports'), join(root, 'alias'))
    const { files, rejected } = await validatePresentedFiles(root, [
      { path: 'escape/private.txt' },
      { path: 'alias/result.txt' },
      { path: 'reports/result.txt' }
    ])
    assert.deepEqual(
      files.map((file) => file.displayPath),
      ['reports/result.txt']
    )
    assert.match(
      rejected.find((item) => item.path === 'escape/private.txt')?.reason ?? '',
      /outside/i
    )
    assert.match(
      rejected.find((item) => item.path === 'reports/result.txt')?.reason ?? '',
      /duplicate/i
    )
    assert.equal(readFileSync(outside, 'utf8'), 'private')
  })
})

test('workspace alias can resolve canonical declarations; an invalid workspace fails closed', async () => {
  await withWorkspace(async (root, outside) => {
    const alias = join(root, '..', 'workspace-alias')
    writeFileSync(join(root, 'report.txt'), 'report')
    symlinkSync(root, alias)
    const { files, rejected } = await validatePresentedFiles(alias, [
      { path: realpathSync(join(root, 'report.txt')) }
    ])
    assert.equal(files.length, 1)
    assert.deepEqual(rejected, [])
    const pinned = await validatePresentedFiles(
      alias,
      [{ path: 'report.txt' }],
      undefined,
      realpathSync(root)
    )
    assert.deepEqual(pinned.files, files)
    await assert.rejects(
      validatePresentedFiles(
        alias,
        [{ path: 'report.txt' }],
        undefined,
        realpathSync(join(root, '..'))
      ),
      /workspace root changed/i
    )
    await assert.rejects(validatePresentedFiles(outside, [{ path: 'report.txt' }]), /directory/i)
    await assert.rejects(validatePresentedFiles(join(root, 'missing'), [{ path: 'report.txt' }]))
  })
})

test('aborted local validation never delivers results', async () => {
  await withWorkspace(async (root) => {
    writeFileSync(join(root, 'report.txt'), 'report')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      validatePresentedFiles(root, [{ path: 'report.txt' }], controller.signal),
      /aborted/i
    )
  })
})

test('present_files records through the host before reporting success', async () => {
  const requests: unknown[] = []
  const files = [{ path: '/workspace/report.pdf', displayPath: 'report.pdf', bytes: 123 }]
  const tool = buildPresentFilesTool('runtime-1', async (request) => {
    requests.push(request)
    return { files }
  })
  const result = await tool.execute(
    'call-1',
    { files: [{ path: 'report.pdf' }] },
    undefined,
    toolContext
  )
  assert.equal(tool.name, 'present_files')
  assert.equal(tool.approval, 'read')
  assert.deepEqual(requests, [
    { runtimeSessionId: 'runtime-1', toolCallId: 'call-1', files: [{ path: 'report.pdf' }] }
  ])
  assert.deepEqual(result.details, { kind: 'presented_files', files })
  assert.equal(result.isError, undefined)
})

test('present_files reports partial successes and rejects all-invalid results', async () => {
  const files = [{ path: '/workspace/report.pdf', displayPath: 'report.pdf', bytes: 123 }]
  const rejected = [{ path: 'missing.pdf', reason: 'File does not exist' }]
  const partial = buildPresentFilesTool('runtime-1', async () => ({ files, rejected }))
  const result = await partial.execute('call-1', { files: [] }, undefined, toolContext)
  assert.equal(result.isError, undefined)
  assert.deepEqual(result.details, { kind: 'presented_files', files, rejected })
  const [partialContent] = result.content
  assert.ok(partialContent?.type === 'text')
  assert.match(partialContent.text, /Presented "report.pdf"/)
  assert.match(partialContent.text, /Not presented "missing.pdf": File does not exist/)
  const invalid = buildPresentFilesTool('runtime-1', async () => ({ files: [], rejected }))
  const invalidResult = await invalid.execute('call-2', { files: [] }, undefined, toolContext)
  assert.equal(invalidResult.isError, true)
  const [invalidContent] = invalidResult.content
  assert.ok(invalidContent?.type === 'text')
  assert.match(invalidContent.text, /Not presented "missing.pdf"/)
  assert.doesNotMatch(invalidContent.text, /^Presented/m)
})

test('present_files reports host validation failures as tool errors', async () => {
  const tool = buildPresentFilesTool('runtime-1', async () => {
    throw new Error('outside the current workspace')
  })
  const result = await tool.execute(
    'call-1',
    { files: [{ path: '../private.txt' }] },
    undefined,
    toolContext
  )
  assert.equal(result.isError, true)
  const [content] = result.content
  assert.ok(content?.type === 'text')
  assert.match(content.text, /outside the current workspace/)
})
