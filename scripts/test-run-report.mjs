/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawn } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { isolatedTestEnvironment } from './test-isolation.mjs'

const POLL_MS = 200
const READ_BYTES = 64 * 1024
/** Keep the tail only: enough to find failing files, not the whole suite log. */
const OUTPUT_TAIL_BYTES = 4 * 1024 * 1024

/**
 * Runs node with its output going to a file and forwards that file as it grows. `--test-force-exit`
 * ends the runner with process.exit(), which on a pipe drops whatever has not been taken yet and
 * can cost the end of the report. Writes to a file are synchronous, so the runner's own output is
 * safe — but force-exit can still fire before the runner drains its test children's pipes, so the
 * tail (results, even totals) may never reach the file. The gate treats a missing summary as
 * unproven and reruns the lane instead of trusting a truncated report.
 */
function makeTreeWritable(targetPath) {
  let stats
  try {
    stats = lstatSync(targetPath)
  } catch {
    return
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return
  try {
    chmodSync(targetPath, 0o700)
  } catch {
    // Best-effort permission restoration before cleanup retry.
  }
  let entries
  try {
    entries = readdirSync(targetPath)
  } catch {
    return
  }
  for (const entry of entries) {
    makeTreeWritable(path.join(targetPath, entry))
  }
}

function removeReportDir(directory) {
  const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }
  try {
    rmSync(directory, options)
  } catch (error) {
    if (error?.code !== 'EACCES' && error?.code !== 'EPERM') throw error
    makeTreeWritable(directory)
    rmSync(directory, options)
  }
}

export function runWithReportFile(
  args,
  { cwd, onOutput, environment = process.env, temporaryRoot = tmpdir() }
) {
  const directory = mkdtempSync(path.join(temporaryRoot, 'phi-test-report-'))
  const reportPath = path.join(directory, 'report.log')
  let env
  let writer
  let reader
  const cleanup = () => {
    try {
      if (writer !== undefined) closeSync(writer)
    } finally {
      try {
        if (reader !== undefined) closeSync(reader)
      } finally {
        removeReportDir(directory)
      }
    }
  }
  try {
    env = isolatedTestEnvironment(directory, environment)
    writer = openSync(reportPath, 'a')
    reader = openSync(reportPath, 'r')
  } catch (error) {
    cleanup()
    throw error
  }
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.allocUnsafe(READ_BYTES)
  let tail = ''
  const forward = () => {
    let count = readSync(reader, buffer)
    while (count > 0) {
      const chunk = Buffer.from(buffer.subarray(0, count))
      onOutput(chunk)
      tail = `${tail}${decoder.write(chunk)}`.slice(-OUTPUT_TAIL_BYTES)
      count = readSync(reader, buffer)
    }
  }
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', writer, writer] })
      closeSync(writer)
      writer = undefined
    } catch (error) {
      try {
        child?.kill()
        cleanup()
      } finally {
        reject(error)
      }
      return
    }
    let finished = false
    let outputError
    const poll = setInterval(() => {
      if (outputError) return
      try {
        forward()
      } catch (error) {
        outputError = error
        child.kill()
      }
    }, POLL_MS)
    const finish = (code, signal) => {
      if (finished) return
      finished = true
      clearInterval(poll)
      let failure
      try {
        if (outputError) throw outputError
        forward()
      } catch (error) {
        failure = error
      }
      try {
        cleanup()
      } catch (error) {
        failure ??= error
      }
      if (failure) reject(failure)
      else resolve({ code: code ?? 1, signal, tail })
    }
    child.once('error', () => finish(1, null))
    child.once('exit', finish)
  })
}
