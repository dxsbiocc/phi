import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  getEnablementSnapshot,
  isEnabled,
  readEnablementState,
  setEnabled
} from '../src/main/agent/enablement'
import { listInstalledPlugins } from '../src/main/agent/plugins/loader'
import { writePluginRegistry } from '../src/main/agent/plugins/store'
import { readDirectSkills } from '../src/main/agent/runtime/direct-skills'
import {
  listWrapperCompositionCatalog,
  resetWrapperCompositionCatalogCache
} from '../src/main/agent/wrappers/composition/discovery'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-cache-isolation-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

test('enablement state cache serves repeated reads, clones mutable state, and invalidates on setEnabled', async () => {
  await withTempDir((agentDir) => {
    const projectA = join(agentDir, 'proj-a')
    mkdirSync(projectA, { recursive: true })

    let missingWarnings = 0
    const logger = {
      info: () => undefined,
      warn: () => {
        missingWarnings += 1
      }
    }
    assert.equal(isEnabled({ key: 'skill:demo', source: 'user' }, { agentDir, logger }), true)
    assert.equal(missingWarnings, 1)

    setEnabled('skill:demo', false, { agentDir, logger })
    assert.equal(isEnabled({ key: 'skill:demo', source: 'user' }, { agentDir, logger }), false)
    assert.equal(
      isEnabled({ key: 'skill:demo', source: 'user' }, { agentDir, projectDir: projectA, logger }),
      false
    )

    // Mutating returned snapshot/state objects must never corrupt the internal cache.
    const leaked = readEnablementState({ agentDir, logger })
    leaked.global['skill:demo'] = true
    assert.equal(isEnabled({ key: 'skill:demo', source: 'user' }, { agentDir, logger }), false)

    setEnabled('skill:demo', true, { agentDir, projectDir: projectA, logger })
    assert.equal(
      isEnabled({ key: 'skill:demo', source: 'user' }, { agentDir, projectDir: projectA, logger }),
      true
    )
    assert.equal(
      getEnablementSnapshot({ agentDir, projectDir: projectA }).project['skill:demo'],
      true
    )
  })
})

test('readDirectSkills caches parsed SKILL.md by stat fingerprint and invalidates on file edit', async () => {
  await withTempDir((dir) => {
    const skillDir = join(dir, 'fast-skill')
    mkdirSync(skillDir, { recursive: true })
    const skillFile = join(skillDir, 'SKILL.md')
    writeFileSync(
      skillFile,
      '---\nname: fast-skill\ndescription: Initial summary\nphi:\n  attachTo:\n    - main\n---\n# Fast\n',
      'utf8'
    )

    const first = readDirectSkills([skillFile])
    assert.equal(first.length, 1)
    assert.equal(first[0]?.description, 'Initial summary')
    // Mutating caller array must not mutate cached attachTo.
    first[0]?.attachTo?.push('mutated')
    const second = readDirectSkills([skillFile])
    assert.deepEqual(second[0]?.attachTo, ['main'])

    const bump = new Date(Date.now() + 5_000)
    writeFileSync(
      skillFile,
      '---\nname: fast-skill\ndescription: Updated summary on disk\n---\n# Fast\n',
      'utf8'
    )
    utimesSync(skillFile, bump, bump)

    const updated = readDirectSkills([skillFile])
    assert.equal(updated[0]?.description, 'Updated summary on disk')
  })
})

test('wrapper composition discovery reuses scanned tree across project scopes while honoring per-project enablement', async () => {
  await withTempDir((agentDir) => {
    resetWrapperCompositionCatalogCache()
    const projectA = join(agentDir, 'project-a')
    const projectB = join(agentDir, 'project-b')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })

    const wrapperDir = join(agentDir, 'wrappers', 'custom', 'modules', 'local', 'demo', 'wrapper')
    mkdirSync(wrapperDir, { recursive: true })
    const yamlPath = join(wrapperDir, 'wrapper.yaml')
    writeFileSync(
      yamlPath,
      [
        'id: local/modules/demo',
        'name: demo',
        'summary: Fast wrapper scan check',
        'params: {}',
        'outputs:',
        '  report:',
        '    type: path',
        '    path: results/report.txt',
        '    primary: true'
      ].join('\n'),
      'utf8'
    )

    const globalEntries = listWrapperCompositionCatalog({ agentDir })
    assert.equal(globalEntries.length, 1)
    const enablementId = globalEntries[0]!.enablementId!

    setEnabled(`wrapper:${enablementId}`, false, { agentDir, projectDir: projectA })

    // Switching across global -> projectA -> projectB -> global must reflect each scope accurately.
    assert.equal(listWrapperCompositionCatalog({ agentDir, projectDir: projectA }).length, 0)
    assert.equal(listWrapperCompositionCatalog({ agentDir, projectDir: projectB }).length, 1)
    assert.equal(listWrapperCompositionCatalog({ agentDir }).length, 1)
  })
})

test('listInstalledPlugins caches validated plugins and invalidates when a plugin file changes on disk', async () => {
  await withTempDir((agentDir) => {
    const pluginDir = join(agentDir, 'packages', 'plugin', 'demo-plugin', '1.0.0')
    mkdirSync(join(pluginDir, 'skills', 'demo-skill'), { recursive: true })
    const manifestPath = join(pluginDir, 'phi-package.yaml')
    writeFileSync(
      manifestPath,
      [
        'schemaVersion: 1',
        'id: demo-plugin',
        'type: plugin',
        'version: 1.0.0',
        'title: Demo Plugin',
        'summary: Initial plugin description',
        'toolPrefix: demo',
        'components:',
        '  skills:',
        '    - skills/demo-skill'
      ].join('\n'),
      'utf8'
    )
    writeFileSync(
      join(pluginDir, 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo plugin skill\n---\n# Demo\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'demo-plugin': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

    const first = listInstalledPlugins({ agentDir })
    assert.equal(first.length, 1)
    assert.equal(first[0]?.manifest.summary, 'Initial plugin description')

    const second = listInstalledPlugins({ agentDir })
    assert.equal(second[0]?.manifest.summary, 'Initial plugin description')

    const bump = new Date(Date.now() + 5_000)
    writeFileSync(
      manifestPath,
      readFileSync(manifestPath, 'utf8').replace(
        'Initial plugin description',
        'Updated plugin description'
      ),
      'utf8'
    )
    utimesSync(manifestPath, bump, bump)

    const updated = listInstalledPlugins({ agentDir })
    assert.equal(updated[0]?.manifest.summary, 'Updated plugin description')
  })
})

test('ChatView delegates draft input and idle-only transcript subscription to memoized ChatComposerDock', () => {
  const chatViewSource = readFileSync('src/renderer/src/features/chat/ChatView.tsx', 'utf8')
  const dockSource = readFileSync(
    'src/renderer/src/features/chat/components/ChatComposerDock.tsx',
    'utf8'
  )

  // ChatView must not subscribe to draftInputs directly (preventing keystroke re-renders of ChatMessageList).
  assert.doesNotMatch(chatViewSource, /state\.draftInputs/)
  assert.match(chatViewSource, /<ChatComposerDock\b/)

  // ChatComposerDock must be React.memo-ized and freeze transcript subscription while isGenerating is true.
  assert.match(dockSource, /export const ChatComposerDock = memo\(/)
  assert.match(dockSource, /isGenerating\s*\?\s*EMPTY_COMPOSER_MESSAGES/)
})
