import assert from 'node:assert/strict'
import test from 'node:test'

import { formatNotebookCellSourceAsync } from '../src/main/agent/notebook/analysis-notebook-formatting'
import { LocalHost } from '../src/main/agent/workspace-host/local-host'
import { spreadsheetPreviewModel } from '../src/renderer/src/lib/spreadsheetPreview'

test('spreadsheetPreviewModel stops early on 150k-row CSV without stack overflow', () => {
  const header = 'gene,log2fc,pvalue,padj\n'
  const row = 'TP53,2.15,1e-8,3e-6\n'
  const content = header + row.repeat(150_000)

  const startedAt = performance.now()
  const model = spreadsheetPreviewModel({
    kind: 'text',
    path: '/tmp/large-expression.csv',
    name: 'large-expression.csv',
    content,
    bytes: content.length,
    previewBytes: content.length,
    truncated: false,
    mimeType: 'text/csv',
    editable: false
  })
  const elapsedMs = performance.now() - startedAt

  assert.ok(model)
  assert.equal(model.format, 'csv')
  assert.equal(model.rows.length, 250)
  assert.equal(model.columnCount, 4)
  assert.equal(model.rowsTruncated, true)
  assert.equal(model.columnsTruncated, false)
  assert.ok(elapsedMs < 500, `expected early-stop parse < 500ms, got ${elapsedMs.toFixed(1)}ms`)
})

test('formatNotebookCellSourceAsync falls back from missing ruff to black asynchronously', async () => {
  const seenCommands: string[] = []
  const result = await formatNotebookCellSourceAsync(
    {
      projectCwd: '/tmp',
      source: 'x=1\n',
      language: 'python'
    },
    {
      runner: async (command) => {
        seenCommands.push(command)
        if (command === 'ruff') {
          return { status: null, stdout: '', stderr: '', errorCode: 'ENOENT' }
        }
        return { status: 0, stdout: 'x = 1\n', stderr: '' }
      }
    }
  )

  assert.deepEqual(seenCommands, ['ruff', 'python'])
  assert.equal(result.formatter, 'black')
  assert.equal(result.changed, true)
  assert.equal(result.source, 'x = 1\n')
})

test('LocalHost.capabilities caches PATH-based probe without spawning subprocesses', () => {
  const host = new LocalHost(process.cwd())
  const first = host.capabilities()
  const second = host.capabilities()

  assert.equal(first, second)
  assert.equal(first.fs.state, 'available')
  assert.equal(first.exec.state, 'available')
})
