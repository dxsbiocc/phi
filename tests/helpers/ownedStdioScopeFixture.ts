import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnManagedChild } from '@oh-my-pi/pi-coding-agent/daemon/children'
import {
  buildServerSpec,
  connectToServer,
  disconnectServer
} from '@oh-my-pi/pi-coding-agent/mcp/client'
import { StdioUpstream } from '@oh-my-pi/pi-coding-agent/mcp/host/stdio-upstream'
import { OwnedStdioTransportScope } from '../../src/main/agent/engine/mcp/owned-stdio-transports'

const [root, node, server] = process.argv.slice(2)
function config(name: string): { type: 'stdio'; command: string; args: string[]; timeout: number } {
  return {
    type: 'stdio',
    command: node,
    args: [server, join(root, `${name}.json`), 'success'],
    timeout: 5000
  }
}
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function readPid(name: string): number {
  return (JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8')) as { pid: number }).pid
}
function alive(name: string): boolean {
  return pidAlive(readPid(name))
}

const first = new OwnedStdioTransportScope()
const second = new OwnedStdioTransportScope()
const unownedSpec = buildServerSpec(config('unowned'))
if (unownedSpec.transport !== 'stdio') throw new Error('expected stdio spec')
const unowned = new StdioUpstream(unownedSpec)
await unowned.connect(spawnManagedChild)
assert.equal(unowned.close, StdioUpstream.prototype.close, 'unowned close must remain unchanged')
const [a, b] = await Promise.all([
  first.run(() => connectToServer('first', config('first'), { live: true })),
  second.run(() => connectToServer('second', config('second'), { live: true }))
])
await Promise.all([disconnectServer(a), first.drain(), first.drain()])
assert.equal(alive('first'), false)
assert.equal(alive('second'), true)
assert.equal(alive('unowned'), true)
await disconnectServer(b)
await second.drain()
await unowned.close()

// Regression: identical command+args across two scopes and an unowned transport must stay isolated.
const sharedCfg = config('shared')
const sharedUnowned = await connectToServer('shared-unowned', sharedCfg, { live: true })
const sharedUnownedPid = readPid('shared')
const sameFirst = new OwnedStdioTransportScope()
const sameSecond = new OwnedStdioTransportScope()
await sameFirst.run(() => connectToServer('shared-a', sharedCfg, { live: true }))
const sharedAPid = readPid('shared')
await sameSecond.run(() => connectToServer('shared-b', sharedCfg, { live: true }))
const sharedBPid = readPid('shared')
assert.notEqual(sharedAPid, sharedBPid)
assert.notEqual(sharedAPid, sharedUnownedPid)
assert.notEqual(sharedBPid, sharedUnownedPid)
assert.equal(pidAlive(sharedAPid), true)
assert.equal(pidAlive(sharedBPid), true)
assert.equal(pidAlive(sharedUnownedPid), true)
await sameFirst.drain()
assert.equal(pidAlive(sharedAPid), false)
assert.equal(pidAlive(sharedBPid), true)
assert.equal(pidAlive(sharedUnownedPid), true)
await sameSecond.drain()
assert.equal(pidAlive(sharedBPid), false)
assert.equal(pidAlive(sharedUnownedPid), true)
await disconnectServer(sharedUnowned)
for (let i = 0; i < 40 && pidAlive(sharedUnownedPid); i += 1) {
  await Bun.sleep(25)
}
assert.equal(pidAlive(sharedUnownedPid), false)

const cancelled = new OwnedStdioTransportScope()
const pending = cancelled.run(() => connectToServer('cancelled', config('cancelled')))
void pending.catch(() => undefined)
await cancelled.drain()
await assert.rejects(pending, /closing|not connected/i)
if (existsSync(join(root, 'cancelled.json'))) assert.equal(alive('cancelled'), false)
await assert.rejects(
  cancelled.run(() => connectToServer('late', config('late'))),
  /closing/
)
assert.equal(existsSync(join(root, 'late.json')), false)
const unsupportedScope = new OwnedStdioTransportScope()
const currentConnect = StdioUpstream.prototype.connect
StdioUpstream.prototype.connect = async () => undefined
assert.throws(
  () => unsupportedScope.run(() => connectToServer('unsupported', config('unsupported'))),
  /Unsupported MCP SDK/
)
StdioUpstream.prototype.connect = currentConnect
assert.equal(existsSync(join(root, 'unsupported.json')), false)
process.stdout.write(
  JSON.stringify({ isolated: true, concurrentCloseAwaited: true, lateSpawnPrevented: true })
)
