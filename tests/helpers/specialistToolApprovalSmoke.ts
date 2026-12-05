import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { SessionManager, Settings } from '@oh-my-pi/pi-coding-agent'
import {
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager
} from '@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim'

import {
  createSpecialistExtensions,
  type PhiExtensionConfig
} from '../../src/main/agent/engine/phi-extension'
import { createInProcessExtensionHost } from '../../src/main/agent/engine/in-process/extension-host'
import { installSpecialistToolCallExtensions } from '../../src/main/agent/engine/in-process/specialist-tool-call-extensions'
import '../../src/main/agent/engine/in-process/main'
import { fixtureNetwork } from './local-sdk-fixture-preload'
import { createLocalSdkFixtureContext } from './local-sdk-fixture-context'

type ActiveTool = {
  name: string
  execute(id: string, input: unknown, signal: AbortSignal): Promise<unknown>
}

const root = process.env.PI_CODING_AGENT_DIR
if (!root || !process.env.PHI_LOCAL_SDK_FIXTURE) throw new Error('Disposable profile required')
let session: { dispose(): Promise<void> } | undefined
async function main(agentDir: string): Promise<void> {
  // Tool approval does not exercise inference. Supply a static auth-none model
  // explicitly so selecting a model never depends on the live user catalogue.
  writeFileSync(
    join(agentDir, 'models.yml'),
    JSON.stringify({
      providers: {
        'phi-approval-fixture': {
          api: 'openai-completions',
          auth: 'none',
          baseUrl: 'http://127.0.0.1:1/v1',
          models: [
            {
              id: 'synthetic',
              name: 'synthetic',
              reasoning: false,
              input: ['text'],
              contextWindow: 4096,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
            }
          ]
        }
      }
    })
  )
  const fixture = await createLocalSdkFixtureContext(agentDir)
  const { authStorage, modelRegistry } = fixture.ctx
  try {
    const model = modelRegistry.find('phi-approval-fixture', 'synthetic')
    assert.ok(model)

    const settings = await Settings.init({ cwd: agentDir, agentDir: agentDir })
    const config: PhiExtensionConfig = {
      cwd: agentDir,
      agentDir: agentDir,
      projectBound: false,
      enableToolApproval: true,
      sessionId: 'parent-session',
      agentRunId: 'specialist-run',
      useBrowserTextVault: false,
      phiAgents: []
    }
    const factories = createSpecialistExtensions(
      config,
      createInProcessExtensionHost({ cwd: agentDir })
    )
    const loader = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir: agentDir,
      settingsManager: SettingsManager.create(agentDir, agentDir),
      extensionFactories: factories
    })
    await loader.reload()
    const result = await createAgentSession({
      agentId: 'phi-specialist-approval-smoke',
      agentDisplayName: 'Specialist',
      cwd: agentDir,
      agentDir: agentDir,
      settings,
      authStorage,
      modelRegistry,
      model,
      sessionManager: SessionManager.inMemory(agentDir),
      resourceLoader: loader,
      toolNames: ['bash', 'edit', 'write', 'read'],
      restrictToolNames: true,
      allowRestrictedCustomTools: true,
      enableMCP: false,
      enableLsp: false
    })
    session = result.session
    assert.equal(result.session.model?.id, 'synthetic')
    const runner = result.session.extensionRunner
    assert.ok(runner)
    assert.equal(runner.hasHandlers('tool_call'), false)

    await installSpecialistToolCallExtensions(result.session, factories, agentDir)
    assert.equal(runner.hasHandlers('tool_call'), true)

    const activeTools = (result.session as unknown as { agent: { state: { tools: ActiveTool[] } } })
      .agent.state.tools
    const execute = async (name: string, input: unknown): Promise<void> => {
      const tool = activeTools.find((candidate) => candidate.name === name)
      assert.ok(tool, `missing ${name} tool`)
      await assert.rejects(
        tool.execute(`${name}-call`, input, new AbortController().signal),
        /specialist approval denied/
      )
    }

    const bashTarget = join(agentDir, 'bash-ran.txt')
    const writeTarget = join(agentDir, 'write-ran.txt')
    const editTarget = join(agentDir, 'edit-target.txt')
    writeFileSync(editTarget, 'before')
    await execute('bash', { command: `printf ran > ${JSON.stringify(bashTarget)}` })
    await execute('write', { path: writeTarget, content: 'written' })
    await execute('edit', { path: editTarget, old_string: 'before', new_string: 'after' })
    assert.equal(existsSync(bashTarget), false)
    assert.equal(existsSync(writeTarget), false)
    assert.equal(readFileSync(editTarget, 'utf8'), 'before')

    const read = activeTools.find((candidate) => candidate.name === 'read')
    assert.ok(read)
    await assert.rejects(
      read.execute(
        'remote-read-call',
        { path: 'ssh://unapproved-host/project/secret.txt' },
        new AbortController().signal
      ),
      /未经项目授权/
    )

    await result.session.dispose()
    session = undefined

    let disposed = false
    const brokenSession = {
      extensionRunner: {
        extensions: [] as unknown[],
        hasHandlers: () => false
      },
      async dispose(): Promise<void> {
        disposed = true
      }
    }
    await assert.rejects(
      installSpecialistToolCallExtensions(brokenSession, [() => undefined], agentDir),
      /specialist tool guards could not be installed/
    )
    assert.equal(disposed, true)
    assert.equal(fixtureNetwork.deniedRequests(), 0)

    await new Promise<void>((resolve, reject) => {
      process.stdout.write(
        `${JSON.stringify({ handlers: true, sideEffectsBlocked: true, remoteUrlBlocked: true, disposed })}\n`,
        (error) => (error ? reject(error) : resolve())
      )
    })
  } finally {
    await session?.dispose()
    fixture.close()
  }
}

void main(root).then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(1)
  }
)
