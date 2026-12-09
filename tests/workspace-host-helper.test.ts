import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { after, afterEach, before, test } from 'node:test'

import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe'
import {
  HelperWorkspaceHost,
  openHelperWorkspaceHost
} from '../src/main/agent/workspace-host/helper-host'
import {
  HelperRpcCancelledError,
  HelperRpcTimeoutError
} from '../src/main/agent/workspace-host/helper-rpc'
import {
  FileTransferManager,
  FileTransferRegistry,
  HelperTransferDataPlane
} from '../src/main/agent/transfer'
import type { TransferDataPlane } from '../src/main/agent/transfer/data-plane'
import { createWorkspaceHostRemoteSession } from '../src/main/agent/workspace-host/remote-session'
import { SshHost } from '../src/main/agent/workspace-host/ssh-host'
import type {
  RemoteExecResult,
  RemoteStdioProcess
} from '../src/main/agent/wrappers/remote-ssh-session'
import { createLocalShellSession, installSetsidShim } from './helpers/localShellSession'
import { completeProbeOutput } from './helpers/probeFixture'
import { runWorkspaceHostContract } from './workspace-host-contract'

const execFileAsync = promisify(execFile)
const hosts = new Set<SshHost>()
let buildDirectory = ''
let helperPath = ''
let helperVersion = ''
let restoreSetsid = (): void => undefined

function helperProfile(): ReturnType<typeof parseHostCapabilityProbe> {
  return parseHostCapabilityProbe(
    completeProbeOutput(`
platform.os=Linux
platform.arch=x86_64
storage.home_writable=1
storage.home_executable=1
`)
  )
}

before(async () => {
  buildDirectory = await mkdtemp(join(tmpdir(), 'phi-helper-contract-build-'))
  helperPath = join(buildDirectory, 'phi-helper')
  helperVersion = (await readFile(join(process.cwd(), 'helper', 'VERSION'), 'utf8')).trim()
  await execFileAsync(
    process.execPath,
    [join(process.cwd(), 'scripts', 'helper-toolchain.mjs'), 'build', '-o', helperPath, '.'],
    {
      cwd: join(process.cwd(), 'helper'),
      env: { ...process.env, CGO_ENABLED: '0' },
      maxBuffer: 16 * 1024 * 1024
    }
  )
  const shimDirectory = join(buildDirectory, 'shim')
  await mkdir(shimDirectory)
  restoreSetsid = installSetsidShim(shimDirectory)
})

afterEach(async () => {
  const closing = [...hosts].map((host) => host.close())
  hosts.clear()
  await Promise.all(closing)
})

after(async () => {
  restoreSetsid()
  await rm(buildDirectory, { recursive: true, force: true })
})

async function createHelperHost(root: string): Promise<SshHost> {
  const canonicalRoot = await realpath(root)
  const remoteHome = join(buildDirectory, 'remote-home', basename(root))
  const agentDir = join(buildDirectory, 'agent', basename(root))
  const sessionFactory = async (): Promise<ReturnType<typeof createLocalShellSession>> => {
    const session = createLocalShellSession(canonicalRoot)
    const execute = session.exec.bind(session)
    session.exec = (command: string): Promise<RemoteExecResult> => {
      if (command.includes('__PHI_HELPER_HOME__')) {
        return Promise.resolve({
          stdout: `__PHI_HELPER_HOME__${remoteHome}\n`,
          stderr: '',
          code: 0,
          signal: null
        })
      }
      return execute(command)
    }
    return session
  }
  const profile = helperProfile()
  const host = new SshHost({
    remoteRoot: root,
    canonicalRoot,
    connect: sessionFactory,
    helper: {
      profile,
      profileKey: { hostAlias: 'local-helper', projectRoot: canonicalRoot },
      artifact: {
        version: helperVersion,
        localPath: helperPath,
        sha256: createHash('sha256')
          .update(await readFile(helperPath))
          .digest('hex')
      },
      agentDir
    }
  })
  hosts.add(host)
  return host
}

// The helper ships for Linux servers only, and its installer uses GNU tools (stat -c,
// sha256sum); this machine can stand in for such a server only when it runs Linux itself.
const LINUX_SERVER_STAND_IN = process.platform === 'linux'

if (LINUX_SERVER_STAND_IN) runWorkspaceHostContract(createHelperHost)

test(
  'legacy remote session reads text through the helper-backed WorkspaceHost',
  {
    skip: !LINUX_SERVER_STAND_IN && 'the helper installs on Linux servers only'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'phi-helper-remote-session-'))
    try {
      const canonicalRoot = await realpath(root)
      const host = await createHelperHost(root)
      await host.fs.writeAtomic('message.txt', 'helper adapter')
      const session = createWorkspaceHostRemoteSession(host, canonicalRoot)

      assert.equal(await session.readTextFile('message.txt'), 'helper adapter')
      await session.close()
      await host.close()
      hosts.delete(host)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)

test('TS helper data plane interoperates with the Go helper for upload and download', async () => {
  const localRoot = await mkdtemp(join(tmpdir(), 'phi-helper-data-plane-local-'))
  const remoteRoot = await mkdtemp(join(tmpdir(), 'phi-helper-data-plane-remote-'))
  const canonicalRoot = await realpath(remoteRoot)
  const session = createLocalShellSession(remoteRoot)
  const fallback: TransferDataPlane = {
    id: 'ssh',
    destinationKey: (request) => `fallback:${request.transferId}`,
    async open() {
      throw new Error('capable Go helper unexpectedly selected pure SSH fallback')
    }
  }
  const plane = new HelperTransferDataPlane({
    hostId: 'contract-host',
    workspaceId: 'contract-workspace',
    remoteRoot,
    canonicalRoot,
    connect: () =>
      session.openStdio!(
        `${JSON.stringify(helperPath)} serve --root ${JSON.stringify(canonicalRoot)}`
      ),
    fallback
  })
  try {
    const content = Buffer.concat([Buffer.alloc(1024 * 1024, 0x71), Buffer.from([0, 0xff])])
    const expectedHash = createHash('sha256').update(content).digest('hex')
    const source = join(localRoot, 'source.bin')
    await writeFile(source, content)
    const upload = await new FileTransferManager({
      registry: new FileTransferRegistry(join(localRoot, 'upload-registry.json')),
      dataPlanes: [plane]
    }).enqueue({
      transferId: 'go-upload',
      direction: 'upload',
      hostKey: 'contract-host',
      dataPlaneId: plane.id,
      source: { kind: 'local-path', path: source },
      destination: {
        kind: 'remote-workspace-path',
        hostId: 'contract-host',
        workspaceId: 'contract-workspace',
        relativePath: 'result.bin'
      },
      expectedSha256: expectedHash
    }).completion
    assert.equal(upload.sha256, expectedHash)
    assert.deepEqual(await readFile(join(remoteRoot, 'result.bin')), content)

    const destination = join(localRoot, 'downloaded.bin')
    const download = await new FileTransferManager({
      registry: new FileTransferRegistry(join(localRoot, 'download-registry.json')),
      dataPlanes: [plane]
    }).enqueue({
      transferId: 'go-download',
      direction: 'download',
      hostKey: 'contract-host',
      dataPlaneId: plane.id,
      source: {
        kind: 'remote-workspace-path',
        hostId: 'contract-host',
        workspaceId: 'contract-workspace',
        relativePath: 'result.bin'
      },
      destination: { kind: 'local-path', path: destination }
    }).completion
    assert.equal(download.sha256, expectedHash)
    assert.deepEqual(await readFile(destination), content)
  } finally {
    await session.close()
    await rm(localRoot, { recursive: true, force: true })
    await rm(remoteRoot, { recursive: true, force: true })
  }
})

test('HelperWorkspaceHost cancels in-flight commands through the Go helper and keeps the connection healthy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phi-helper-cancel-e2e-'))
  const canonicalRoot = await realpath(root)
  const session = createLocalShellSession(canonicalRoot)
  const disconnects: Error[] = []
  const host = await openHelperWorkspaceHost({
    session,
    remotePath: helperPath,
    remoteRoot: root,
    root: canonicalRoot,
    profile: helperProfile(),
    glob: async () => [],
    onDisconnect: (error) => disconnects.push(error)
  })
  try {
    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted'))
    const preResult = await host.exec.run([process.execPath, '-e', 'process.exit(1)'], {
      cwd: '.',
      signal: preAborted.signal
    })
    assert.equal(preResult.code, null)
    assert.equal(preResult.terminationReason, 'cancelled')

    const controller = new AbortController()
    const pending = host.exec.run([process.execPath, '-e', 'setTimeout(() => undefined, 10_000)'], {
      cwd: '.',
      signal: controller.signal
    })
    const abortTimer = setTimeout(() => controller.abort(), 80)
    abortTimer.unref?.()
    const cancelled = await pending
    clearTimeout(abortTimer)

    assert.equal(cancelled.code, null)
    assert.ok(cancelled.signal)
    assert.equal(cancelled.terminationReason, 'cancelled')
    assert.equal(disconnects.length, 0)

    const followUp = await host.exec.run(
      [process.execPath, '-e', 'process.stdout.write("healthy")'],
      { cwd: '.' }
    )
    assert.equal(followUp.code, 0)
    assert.equal(followUp.stdout, 'healthy')
    assert.equal(disconnects.length, 0)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

interface FakeHelperFrame {
  jsonrpc: string
  id: number
  method: string
  params: Record<string, unknown>
}

function encodeHelperFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.byteLength)
  return Buffer.concat([header, payload])
}

function createFakeHelperHost(rpcOptions?: { defaultTimeoutMs?: number }): {
  host: HelperWorkspaceHost
  frames: FakeHelperFrame[]
  respond: (id: number, result: unknown) => void
  respondError: (id: number, message: string) => void
} {
  const requests = new PassThrough()
  const responses = new PassThrough()
  const stderr = new PassThrough()
  const closed = Promise.withResolvers<{ code: number | null; signal: string | null }>()
  const frames: FakeHelperFrame[] = []
  let buffer = Buffer.alloc(0)
  requests.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.byteLength >= 4) {
      const length = buffer.readUInt32BE(0)
      if (buffer.byteLength < length + 4) return
      const payload = buffer.subarray(4, length + 4)
      buffer = buffer.subarray(length + 4)
      frames.push(JSON.parse(payload.toString('utf8')) as FakeHelperFrame)
    }
  })
  const proc: RemoteStdioProcess = {
    stdin: requests,
    stdout: responses,
    stderr,
    closed: closed.promise,
    async close() {
      requests.end()
      responses.end()
      stderr.end()
      closed.resolve({ code: 0, signal: null })
    }
  }
  const host = new HelperWorkspaceHost({
    session: createLocalShellSession(),
    process: proc,
    profile: helperProfile(),
    glob: async () => [],
    roots: { remoteRoot: '/workspace', canonicalRoot: '/workspace' },
    rpcOptions
  })
  return {
    host,
    frames,
    respond: (id, result) => {
      responses.write(encodeHelperFrame({ jsonrpc: '2.0', id, result }))
    },
    respondError: (id, message) => {
      responses.write(encodeHelperFrame({ jsonrpc: '2.0', id, error: { code: -32000, message } }))
    }
  }
}

test('HelperWorkspaceHost uses 5-minute timeout for writeAtomic and recursive remove unless defaultTimeoutMs is overridden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const defaultFixture = createFakeHelperHost()
  try {
    const statPending = defaultFixture.host.fs.stat('a.txt')
    const nonRecursiveRemovePending = defaultFixture.host.fs.remove('file.txt')
    const writePending = defaultFixture.host.fs.writeAtomic('large.bin', Buffer.from('payload'))
    const recursiveRemovePending = defaultFixture.host.fs.remove('tree', { recursive: true })

    // Attach rejection handlers eagerly so mock-timer ticks do not surface unhandled rejections.
    const statRejection = assert.rejects(statPending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.stat')
      assert.equal(error.timeoutMs, 60_000)
      return true
    })
    const nonRecursiveRejection = assert.rejects(nonRecursiveRemovePending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.remove')
      assert.equal(error.timeoutMs, 60_000)
      return true
    })

    // At 60s, fs.stat and non-recursive fs.remove time out, while writeAtomic and recursive fs.remove stay alive.
    t.mock.timers.tick(60_000)
    await statRejection
    await nonRecursiveRejection

    let writeSettled = false
    let recursiveSettled = false
    void writePending.then(
      () => {
        writeSettled = true
      },
      () => {
        writeSettled = true
      }
    )
    void recursiveRemovePending.then(
      () => {
        recursiveSettled = true
      },
      () => {
        recursiveSettled = true
      }
    )
    await Promise.resolve()
    assert.equal(writeSettled, false)
    assert.equal(recursiveSettled, false)

    // Still alive just before 5 minutes, then times out at 300_000ms.
    const writeRejection = assert.rejects(writePending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.writeAtomic')
      assert.equal(error.timeoutMs, 5 * 60_000)
      return true
    })
    const recursiveRejection = assert.rejects(recursiveRemovePending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.remove')
      assert.equal(error.timeoutMs, 5 * 60_000)
      return true
    })
    t.mock.timers.tick(4 * 60_000 - 1)
    await Promise.resolve()
    assert.equal(writeSettled, false)
    assert.equal(recursiveSettled, false)

    t.mock.timers.tick(1)
    await writeRejection
    await recursiveRejection
  } finally {
    await defaultFixture.host.close()
  }

  // Explicit rpcOptions.defaultTimeoutMs must override the 5-minute large-FS timeout.
  const customFixture = createFakeHelperHost({ defaultTimeoutMs: 25 })
  try {
    const writePending = customFixture.host.fs.writeAtomic('small.bin', 'x')
    const recursivePending = customFixture.host.fs.remove('dir', { recursive: true })
    const writeRejection = assert.rejects(writePending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.writeAtomic')
      assert.equal(error.timeoutMs, 25)
      return true
    })
    const recursiveRejection = assert.rejects(recursivePending, (error) => {
      assert.ok(error instanceof HelperRpcTimeoutError)
      assert.equal(error.method, 'fs.remove')
      assert.equal(error.timeoutMs, 25)
      return true
    })
    t.mock.timers.tick(25)
    await writeRejection
    await recursiveRejection
  } finally {
    await customFixture.host.close()
  }
})

test('HelperWorkspaceHost.exec.spawnBackground terminates a racing remote process on in-flight abort without orphaning it', async () => {
  const fixture = createFakeHelperHost()
  try {
    // 1. Pre-aborted signal never dispatches a frame.
    const preController = new AbortController()
    const preReason = new Error('pre-aborted spawn')
    preController.abort(preReason)
    await assert.rejects(
      fixture.host.exec.spawnBackground(['sleep', '60'], {
        cwd: '.',
        signal: preController.signal
      }),
      (error) => error === preReason
    )
    assert.equal(fixture.frames.length, 0)

    // 2. In-flight abort rejects immediately and terminates late-arriving handleId.
    const abortController = new AbortController()
    const abortReason = new Error('cancel racing spawn')
    const pending = fixture.host.exec.spawnBackground(['sleep', '60'], {
      cwd: '.',
      signal: abortController.signal
    })
    assert.equal(fixture.frames.length, 1)
    assert.equal(fixture.frames[0]?.method, 'exec.spawnBackground')
    const spawnRequestId = fixture.frames[0]!.id
    assert.equal(getEventListeners(abortController.signal, 'abort').length, 1)

    abortController.abort(abortReason)
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof HelperRpcCancelledError)
      assert.equal(error.stage, 'in-flight')
      assert.equal(error.dispatched, true)
      assert.equal(error.cause, abortReason)
      return true
    })
    assert.equal(getEventListeners(abortController.signal, 'abort').length, 0)
    assert.equal(fixture.frames.filter((entry) => entry.method === 'exec.cancel').length, 0)

    // Remote finishes spawning after the caller aborted; host must issue exec.terminate for the handle.
    fixture.respond(spawnRequestId, { handleId: 'bg-orphan-1', pid: 4242 })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const terminateFrame = fixture.frames.find((entry) => entry.method === 'exec.terminate')
    assert.ok(
      terminateFrame,
      'expected late-settlement exec.terminate for racing background handle'
    )
    assert.deepEqual(terminateFrame.params, { handleId: 'bg-orphan-1' })
    fixture.respond(terminateFrame.id, {
      stdout: '',
      stderr: '',
      code: null,
      signal: 'SIGTERM',
      truncated: false
    })

    // 3. Normal completion with an AbortSignal removes its listener and does not terminate.
    const okController = new AbortController()
    const okPending = fixture.host.exec.spawnBackground(['sleep', '1'], {
      cwd: '.',
      signal: okController.signal
    })
    const okFrame = fixture.frames.at(-1)!
    assert.equal(okFrame.method, 'exec.spawnBackground')
    fixture.respond(okFrame.id, { handleId: 'bg-healthy-2', pid: 5151 })
    const handle = await okPending
    assert.equal(handle.pid, 5151)
    assert.equal(getEventListeners(okController.signal, 'abort').length, 0)
    okController.abort(new Error('abort after spawn settled'))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(
      fixture.frames.filter(
        (entry) => entry.method === 'exec.terminate' && entry.params.handleId === 'bg-healthy-2'
      ).length,
      0
    )

    // 4. Late error response after in-flight abort causes no unhandled rejection.
    const errController = new AbortController()
    const errPending = fixture.host.exec.spawnBackground(['bad-bin'], {
      cwd: '.',
      signal: errController.signal
    })
    const errFrame = fixture.frames.at(-1)!
    errController.abort(new Error('cancel before spawn error'))
    await assert.rejects(errPending, HelperRpcCancelledError)
    fixture.respondError(errFrame.id, 'exec failed')
    await new Promise<void>((resolve) => setImmediate(resolve))
  } finally {
    await fixture.host.close()
  }
})
