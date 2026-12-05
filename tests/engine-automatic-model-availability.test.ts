import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

async function runFixture(file: string, timeout: number): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'phi-auto-availability-'))
  const home = join(root, 'home')
  const agentDir = join(root, 'agent')
  await mkdir(home)
  await mkdir(agentDir)
  try {
    const { stdout } = await promisify(execFile)(
      resolveBunExecutable(),
      [
        '--preload',
        fileURLToPath(new URL('./helpers/local-sdk-fixture-preload.ts', import.meta.url)),
        fileURLToPath(new URL(file, import.meta.url))
      ],
      {
        cwd: root,
        timeout,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          TMPDIR: root,
          XDG_CONFIG_HOME: join(home, '.config'),
          XDG_CACHE_HOME: join(home, '.cache'),
          XDG_DATA_HOME: join(home, '.local/share'),
          PI_CODING_AGENT_DIR: agentDir,
          PHI_LOCAL_SDK_FIXTURE: '1',
          OMP_AUTH_BROKER_URL: '',
          OMP_AUTH_BROKER_TOKEN: ''
        }
      }
    )
    return stdout
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test(
  'automatic fixture uses actual SDK catalogue injection without network',
  { timeout: 30_000 },
  async () => {
    const stdout = await runFixture('./helpers/automaticModelAvailabilityCatalogFixture.ts', 25_000)
    assert.match(stdout, /PASS isolated catalogue discovery/)
  }
)

test(
  'automatic decision routing and worker availability use actual SDK selection and transports',
  { timeout: 90_000 },
  async () => {
    const stdout = await runFixture('./helpers/automaticModelAvailabilityFixture.ts', 80_000)
    assert.match(stdout, /PASS 12 automatic availability checks/)
  }
)
