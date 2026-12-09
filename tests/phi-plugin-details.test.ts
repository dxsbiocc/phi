import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import type { ValidatedSkill } from '../src/main/agent/content/skill'
import {
  buildPhiPluginListItem,
  PLUGIN_DETAIL_IPC_STRING_LIMITS
} from '../src/main/agent/plugins/details'
import type { LoadedPlugin } from '../src/main/agent/plugins/loader'
import type { PhiPluginUsedEnvironment } from '../src/shared/phiPluginTypes'

function agent(name: string, environment?: string): PhiAgentDefinition {
  return {
    name,
    description: `${name} description`,
    tools: ['read'],
    skills: [],
    ...(environment ? { environment } : {}),
    visibility: 'entry',
    warnings: [],
    systemPrompt: 'Prompt.',
    source: 'phi',
    filePath: `/agents/${name}.md`
  }
}

function skill(name: string, description = `${name} description`): ValidatedSkill {
  return {
    dir: `/skills/${name}`,
    name,
    description,
    body: 'Instructions.',
    frontmatter: { name, description }
  }
}

function localEnvironmentSkill(name: string): ValidatedSkill {
  const item = skill(name)
  return {
    ...item,
    phi: { environment: './environment.yml' },
    frontmatter: { ...item.frontmatter, phi: { environment: './environment.yml' } },
    environment: { kind: 'path', path: './environment.yml' }
  }
}

function barePlugin(overrides: Partial<LoadedPlugin> = {}): LoadedPlugin {
  return {
    id: 'detail-fixture',
    version: '1.0.0',
    enabled: true,
    source: 'local',
    installedAt: '2026-10-07T00:00:00.000Z',
    dir: '/plugins/detail-fixture',
    manifest: {
      schemaVersion: 1,
      id: 'detail-fixture',
      type: 'plugin',
      version: '1.0.0',
      title: 'Detail fixture',
      summary: 'Fixture summary.',
      toolPrefix: 'detl',
      components: { agents: [], skills: [] }
    },
    agents: [],
    skills: [],
    environments: {},
    toolPrefix: 'detl',
    components: { agents: [], skills: [] },
    ...overrides
  }
}

function environmentIdentities(
  environments: PhiPluginUsedEnvironment[] | undefined
): Array<Omit<PhiPluginUsedEnvironment, 'channels' | 'dependencyManifest' | 'sharedNote'>> {
  return (environments ?? []).map((entry) => ({
    ref: entry.ref,
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    scope: entry.scope,
    skillNames: entry.skillNames,
    agentNames: entry.agentNames,
    ...(entry.warnings ? { warnings: entry.warnings } : {})
  }))
}

test('installed document plugin details expose skill and script ownership and shared Python consumers', () => {
  const documentSkills = [
    { name: 'document-input', tools: [{ name: 'inspect', approval: 'read' as const }] },
    {
      name: 'document-output',
      tools: [{ name: 'render', approval: 'write' as const }]
    },
    { name: 'document-review', tools: [{ name: 'summarize', approval: 'read' as const }] }
  ]
  const skills = documentSkills.map(({ name, tools }) => ({
    ...skill(name),
    phi: {
      environment: 'phi:python@1',
      scripts: tools.map((tool) => ({
        ...tool,
        description: `${tool.name} fixture`,
        run: ['python', './scripts/fixture.py'],
        args: { type: 'object', additionalProperties: false }
      }))
    }
  }))
  const item = buildPhiPluginListItem(barePlugin({ skills }), {
    isSkillEnabled: (name) => name !== 'document-review'
  })

  assert.equal(item.skillDetails?.length, skills.length)
  assert.ok(item.skillDetails?.every((entry) => entry.description.length > 0))
  assert.equal(item.skillDetails?.find((entry) => entry.name === 'document-review')?.enabled, false)
  assert.ok(
    item.skillDetails?.every((entry) => entry.environmentRef === 'phi:python@1'),
    JSON.stringify(item.skillDetails)
  )
  assert.equal(item.scriptToolDetails?.length, 3)
  assert.ok(item.scriptToolDetails?.every((entry) => entry.description.length > 0))
  assert.deepEqual(
    item.scriptToolDetails?.map(({ name, approval, skillName }) => ({
      name,
      approval,
      skillName
    })),
    [
      { name: 'detl_inspect', approval: 'read', skillName: 'document-input' },
      { name: 'detl_render', approval: 'write', skillName: 'document-output' },
      { name: 'detl_summarize', approval: 'read', skillName: 'document-review' }
    ]
  )
  assert.deepEqual(environmentIdentities(item.usedEnvironments), [
    {
      ref: 'phi:python@1',
      name: 'phi-python',
      scope: 'builtin',
      skillNames: ['document-input', 'document-output', 'document-review'],
      agentNames: []
    }
  ])
  assert.deepEqual(item.usedEnvironments?.[0]?.channels, ['conda-forge'])
  assert.ok(
    item.usedEnvironments?.[0]?.dependencyManifest?.dependencies.some(
      (entry) => entry.name === 'python' && entry.kind === 'conda'
    )
  )
  assert.deepEqual(item.skills, ['document-input', 'document-output', 'document-review'])
  assert.deepEqual(
    item.scriptTools,
    item.scriptToolDetails?.map((entry) => entry.name)
  )
  assert.deepEqual(item.agents, [])
  assert.deepEqual(item.environments, [])
})

test('details group agents and skills sharing the same declared environment', () => {
  const declared = skill('environment-skill')
  declared.phi = { environment: 'phi:r@1' }
  const item = buildPhiPluginListItem(
    barePlugin({ skills: [declared], agents: [agent('EnvironmentSpecialist', 'phi:r@1')] })
  )
  assert.deepEqual(environmentIdentities(item.usedEnvironments), [
    {
      ref: 'phi:r@1',
      name: 'phi-r',
      scope: 'builtin',
      skillNames: ['environment-skill'],
      agentNames: ['EnvironmentSpecialist']
    }
  ])
  assert.equal(item.skillDetails?.[0]?.environmentWarning, undefined)
})

test('fallback warnings, unused private declarations and empty references stay truthful', () => {
  const promptOnly = skill('prompt-only')
  const fallback: ValidatedSkill = {
    ...skill('fallback'),
    phi: {
      scripts: [
        {
          name: 'run',
          description: 'Script without declared environment',
          approval: 'read',
          run: ['python', './scripts/run.py'],
          args: { type: 'object', additionalProperties: false }
        }
      ]
    }
  }
  const unusedPrivate = {
    name: 'private-env',
    spec: 'environments/private-env/environment.yml',
    specPath: '/plugins/detail-fixture/environments/private-env/environment.yml',
    locks: {} as never,
    environment: {
      name: 'private-env',
      channels: ['conda-forge'],
      dependencies: ['python=3.12'],
      description: 'Private fixture environment.'
    }
  }
  const item = buildPhiPluginListItem(
    barePlugin({
      agents: [agent('Zulu'), agent('Alpha')],
      skills: [promptOnly, fallback],
      environments: { 'private-env': unusedPrivate }
    })
  )

  assert.deepEqual(
    item.agentDetails?.map((entry) => entry.name),
    ['Alpha', 'Zulu']
  )
  assert.deepEqual(item.skillDetails, [
    {
      name: 'fallback',
      description: 'fallback description',
      enabled: true,
      environmentRef: 'phi:python@1',
      environmentWarning: 'skill fallback declares no environment'
    },
    {
      name: 'prompt-only',
      description: 'prompt-only description',
      enabled: true
    }
  ])
  assert.deepEqual(environmentIdentities(item.usedEnvironments), [
    {
      ref: 'phi:python@1',
      name: 'phi-python',
      scope: 'builtin',
      skillNames: ['fallback'],
      agentNames: [],
      warnings: ['skill fallback declares no environment']
    },
    {
      ref: 'plugin:private-env',
      name: 'private-env',
      description: 'Private fixture environment.',
      scope: 'private',
      skillNames: [],
      agentNames: []
    }
  ])

  const noReferences = buildPhiPluginListItem(
    barePlugin({ agents: [agent('Solo')], skills: [promptOnly] })
  )
  assert.deepEqual(environmentIdentities(noReferences.usedEnvironments), [])
})

test('details are stable, bounded and disabled with their plugin', () => {
  const longDescription = 'd'.repeat(PLUGIN_DETAIL_IPC_STRING_LIMITS.description + 25)
  const zeta: ValidatedSkill = {
    ...skill('zeta', longDescription),
    phi: { environment: 'phi:python@1' }
  }
  const alpha: ValidatedSkill = {
    ...skill('alpha'),
    phi: { environment: 'phi:python@1' }
  }
  const item = buildPhiPluginListItem(
    barePlugin({
      enabled: false,
      agents: [agent('Zulu'), agent('Alpha')],
      skills: [zeta, alpha]
    }),
    { isSkillEnabled: () => true }
  )

  assert.deepEqual(
    item.agentDetails?.map((entry) => entry.name),
    ['Alpha', 'Zulu']
  )
  assert.deepEqual(
    item.skillDetails?.map((entry) => entry.name),
    ['alpha', 'zeta']
  )
  assert.ok(item.skillDetails?.every((entry) => entry.enabled === false))
  assert.equal(
    item.skillDetails?.find((entry) => entry.name === 'zeta')?.description.length,
    PLUGIN_DETAIL_IPC_STRING_LIMITS.description
  )
  assert.deepEqual(item.usedEnvironments?.[0]?.skillNames, ['alpha', 'zeta'])
})

test('skill-local environments with the same declared ref remain owner-specific', () => {
  const item = buildPhiPluginListItem(
    barePlugin({ skills: [localEnvironmentSkill('beta'), localEnvironmentSkill('alpha')] })
  )

  assert.deepEqual(environmentIdentities(item.usedEnvironments), [
    {
      ref: './environment.yml',
      name: 'alpha',
      scope: 'skill',
      skillNames: ['alpha'],
      agentNames: []
    },
    {
      ref: './environment.yml',
      name: 'beta',
      scope: 'skill',
      skillNames: ['beta'],
      agentNames: []
    }
  ])
})
