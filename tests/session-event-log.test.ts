import assert from 'node:assert/strict'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import { statManifestFile } from '../src/main/agent/session/manifest-cache'
import {
  iterateSessionEventLog,
  iterateSessionEventLogRecords,
  recoverSessionEventAppendBoundary
} from '../src/main/agent/session/session-event-log'

function withHistory(callback: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'phi-event-log-'))
  try {
    callback(join(dir, 'messages.jsonl'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function event(eventId: string, content: string): Record<string, unknown> {
  return {
    eventId,
    sessionId: 'id',
    createdAt: '2026-09-07T00:00:00.000Z',
    type: 'user_message',
    content
  }
}

test('chunked history reading preserves all records across multibyte and line boundaries', () => {
  withHistory((path) => {
    const expected = [
      event('first', '中🙂\n escaped newline'),
      event('large', 'a'.repeat(65530) + '🙂中文'.repeat(30000)),
      event('last', 'complete final line without LF')
    ]
    writeFileSync(path, `\r\n${expected.map((row) => JSON.stringify(row)).join('\r\n\n')}\n   `)
    assert.deepEqual([...iterateSessionEventLog(path, 'id')], expected)
    assert.deepEqual([...iterateSessionEventLog(path + '.missing', 'id')], [])

    const invalid = `${JSON.stringify(expected[0])}\n{"type":\n`
    writeFileSync(path, `${invalid}${JSON.stringify(expected[1])}\n`)
    assert.throws(() => [...iterateSessionEventLog(path, 'id')], SyntaxError)

    writeFileSync(
      path,
      `${JSON.stringify(expected[0])}\n{"type":"user_message","content":"${'中'.repeat(40000)}`
    )
    assert.deepEqual([...iterateSessionEventLog(path, 'id')], [expected[0]])
  })
})

test('indexed numeric offsets preserve exact UTF-8 record boundaries and range replay', () => {
  withHistory((path) => {
    const expected = [
      event('first', '中文🙂'),
      event('large', `${'a'.repeat(65530)}${'🙂中'.repeat(30000)}`),
      event('last', 'line\\newline\ntext')
    ]
    const raw = Buffer.from(
      `\n\r\n${expected.map((row) => JSON.stringify(row)).join('\r\n\n')}\r\n`
    )
    writeFileSync(path, raw)
    const records = [...iterateSessionEventLogRecords(path, 'id')]
    assert.deepEqual(
      records.map((record) => record.event),
      expected
    )
    for (const [index, record] of records.entries()) {
      assert.ok(Number.isSafeInteger(record.start) && Number.isSafeInteger(record.end))
      assert.equal(raw[record.end - 1], 10)
      assert.deepEqual(
        JSON.parse(raw.subarray(record.start, record.end).toString('utf-8')),
        expected[index]
      )
      assert.deepEqual(
        [
          ...iterateSessionEventLogRecords(path, 'id', {
            start: BigInt(record.start),
            end: BigInt(record.end)
          })
        ],
        [record]
      )
    }
  })
})

test('early history traversal reads one bounded chunk and closes its file', () => {
  withHistory((path) => {
    const first = event('first', 'hello')
    writeFileSync(
      path,
      `${JSON.stringify(first)}\n${JSON.stringify(event('large', 'x'.repeat(8 * 1024 * 1024)))}\n`
    )
    const originalRead = fs.readSync
    const originalOpen = fs.openSync
    const originalClose = fs.closeSync
    let fd: number | undefined
    let bytes = 0
    let closed = false
    const open = mock.method(fs, 'openSync', (...args: Parameters<typeof originalOpen>) => {
      const opened = originalOpen(...args)
      if (args[0] === path) fd = opened
      return opened
    })
    const read = mock.method(fs, 'readSync', (...args: Parameters<typeof originalRead>) => {
      const count = originalRead(...args)
      if (args[0] === fd) bytes += count
      return count
    })
    const close = mock.method(fs, 'closeSync', (...args: Parameters<typeof originalClose>) => {
      originalClose(...args)
      if (args[0] === fd) closed = true
    })
    const originalBulk = fs.readFileSync
    const bulk = mock.method(fs, 'readFileSync', (...args: Parameters<typeof originalBulk>) => {
      assert.notEqual(args[0], path, 'must not load the entire log')
      return originalBulk(...args)
    })
    syncBuiltinESMExports()
    try {
      for (const row of iterateSessionEventLog(path, 'id')) {
        assert.deepEqual(row, first)
        break
      }
      assert.ok(bytes > 0 && bytes <= 65536, `read ${bytes} bytes before early return`)
      assert.equal(closed, true)
    } finally {
      open.mock.restore()
      read.mock.restore()
      close.mock.restore()
      bulk.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('torn append repair only reads the suffix and preserves its exact bytes', () => {
  withHistory((path) => {
    const body = `${JSON.stringify(event('large', 'x'.repeat(8 * 1024 * 1024)))}\n`
    const torn = Buffer.from('{"content":"未完成')
    writeFileSync(path, body)
    fs.appendFileSync(path, torn)
    const originalRead = fs.readSync
    const read = mock.method(fs, 'readSync', (...args: Parameters<typeof originalRead>) =>
      originalRead(...args)
    )
    let recovered: { separator: string; repaired: boolean }
    syncBuiltinESMExports()
    try {
      recovered = recoverSessionEventAppendBoundary(path, statManifestFile(path), 'id')
      const bytes = read.mock.calls.reduce((sum, call) => sum + (call.result as number), 0)
      assert.ok(bytes <= 65537, `read ${bytes} bytes instead of suffix only`)
    } finally {
      read.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(recovered, { separator: '', repaired: true })
    assert.equal(readFileSync(path, 'utf-8'), body)
    const recoveryPath = fs
      .readdirSync(join(path, '..'))
      .find((name) => name.startsWith('messages.jsonl.torn-tail-'))
    assert.ok(recoveryPath)
    assert.deepEqual(readFileSync(join(path, '..', recoveryPath)), torn)
  })
})

test('reverse tail scanning handles records spanning several read windows', () => {
  withHistory((path) => {
    const first = `${JSON.stringify(event('first', 'hello'))}\n`
    const last = JSON.stringify(event('last', '🙂中文'.repeat(30000)))
    writeFileSync(path, first + last)
    assert.deepEqual(recoverSessionEventAppendBoundary(path, statManifestFile(path), 'id'), {
      separator: '\n',
      repaired: false
    })
    assert.equal(readFileSync(path, 'utf-8'), first + last)

    const torn = Buffer.from(last.slice(0, -2))
    writeFileSync(path, first)
    fs.appendFileSync(path, torn)
    assert.deepEqual(recoverSessionEventAppendBoundary(path, statManifestFile(path), 'id'), {
      separator: '',
      repaired: true
    })
    assert.equal(readFileSync(path, 'utf-8'), first)
    const recoveryPath = fs
      .readdirSync(join(path, '..'))
      .find((name) => name.startsWith('messages.jsonl.torn-tail-'))
    assert.ok(recoveryPath)
    assert.deepEqual(readFileSync(join(path, '..', recoveryPath)), torn)
  })
})
