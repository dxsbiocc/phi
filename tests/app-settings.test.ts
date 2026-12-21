import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { beforeEach, afterEach } from 'node:test'

import {
  DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT,
  DEFAULT_GLOBAL_SECURITY_POLICY,
  DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED,
  DEFAULT_PREVENT_SLEEP_DURING_RUNS,
  DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
  DEFAULT_PROJECT_MEMORY_ENABLED,
  DEFAULT_PROJECT_PERMISSION_MODE
} from '../src/shared/appSettingsTypes'
import {
  getAppSettingsPath,
  configureSystemUiLanguage,
  readAppSettings,
  readAppUpdateSourceConfig,
  readLastSelectedModel,
  updateAppSettings,
  writeLastSelectedModel
} from '../src/main/agent/app-settings'
import { getDefaultPhiWorkspaceDir } from '../src/main/agent/runtime-paths'
import {
  classifyPathTrustZone,
  protectedHomeWriteDecision
} from '../src/main/agent/engine/phi-extension/lib/project-boundary'

beforeEach(() => configureSystemUiLanguage([]))
afterEach(() => configureSystemUiLanguage([]))

function withTempAgentDir(run: (agentDir: string) => void): void {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-app-settings-'))
  try {
    run(agentDir)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
}

test('app settings provide general preference defaults', () => {
  withTempAgentDir((agentDir) => {
    assert.deepEqual(readAppSettings(agentDir), {
      uiLanguage: 'en',
      themePalette: 'minimal',
      themeMode: 'system',
      noProjectTaskFolder: join(agentDir, 'workspace'),
      allowExternalFileRead: false,
      preventSleepDuringRuns: DEFAULT_PREVENT_SLEEP_DURING_RUNS,
      maxConcurrentRuns: 6,
      nextActionSuggestionsEnabled: DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED,
      projectMemoryEnabled: DEFAULT_PROJECT_MEMORY_ENABLED,
      defaultProjectMemoryEnabled: DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
      showCompatibleAgents: false,
      fileOpenConversationLayout: DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT,
      appUpdateSource: 'auto',
      appUpdateCustomMirrorUrl: '',
      wrapperMirrors: {},
      modelAvailability: { disabledProviders: [], disabledModels: [] },
      defaultProjectPermissionMode: DEFAULT_PROJECT_PERMISSION_MODE,
      globalSecurityPolicy: DEFAULT_GLOBAL_SECURITY_POLICY
    })
  })
})

test('app settings update general preferences while preserving unknown fields', () => {
  withTempAgentDir((agentDir) => {
    const settingsPath = getAppSettingsPath(agentDir)
    const noProjectTaskFolder = join(agentDir, 'custom-workspace')
    writeFileSync(settingsPath, JSON.stringify({ custom: { keep: true } }), 'utf-8')

    const settings = updateAppSettings(
      {
        noProjectTaskFolder,
        allowExternalFileRead: true,
        preventSleepDuringRuns: true,
        nextActionSuggestionsEnabled: false,
        showCompatibleAgents: true,
        fileOpenConversationLayout: 'tab'
      },
      agentDir
    )
    const raw = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>

    assert.deepEqual(settings, {
      uiLanguage: 'en',
      themePalette: 'minimal',
      themeMode: 'system',
      noProjectTaskFolder,
      allowExternalFileRead: true,
      preventSleepDuringRuns: true,
      maxConcurrentRuns: 6,
      nextActionSuggestionsEnabled: false,
      projectMemoryEnabled: DEFAULT_PROJECT_MEMORY_ENABLED,
      defaultProjectMemoryEnabled: DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
      showCompatibleAgents: true,
      fileOpenConversationLayout: 'tab',
      appUpdateSource: 'auto',
      appUpdateCustomMirrorUrl: '',
      wrapperMirrors: {},
      modelAvailability: { disabledProviders: [], disabledModels: [] },
      defaultProjectPermissionMode: DEFAULT_PROJECT_PERMISSION_MODE,
      globalSecurityPolicy: DEFAULT_GLOBAL_SECURITY_POLICY
    })
    assert.deepEqual(raw.custom, { keep: true })
    assert.equal(raw.noProjectTaskFolder, noProjectTaskFolder)
    assert.equal(raw.allowExternalFileRead, true)
    assert.equal(existsSync(noProjectTaskFolder), true)
  })
})

test('theme palette and mode persist and reject unsupported values', () => {
  withTempAgentDir((agentDir) => {
    const updated = updateAppSettings({ themePalette: 'plotdb', themeMode: 'dark' }, agentDir)
    assert.equal(updated.themePalette, 'plotdb')
    assert.equal(updated.themeMode, 'dark')
    assert.equal(readAppSettings(agentDir).themePalette, 'plotdb')
    assert.equal(readAppSettings(agentDir).themeMode, 'dark')
    assert.throws(
      () => updateAppSettings({ themePalette: 'unknown-palette' }, agentDir),
      /Unsupported theme palette/
    )
    assert.throws(
      () => updateAppSettings({ themeMode: 'sepia' }, agentDir),
      /Unsupported theme mode/
    )
  })
})

test('interface language persists independently and invalid updates leave settings unchanged', () => {
  withTempAgentDir((agentDir) => {
    const path = getAppSettingsPath(agentDir)
    writeFileSync(path, JSON.stringify({ custom: 'keep', uiLanguage: 'unsupported' }))
    assert.equal(readAppSettings(agentDir).uiLanguage, 'en')
    assert.equal(updateAppSettings({ uiLanguage: 'zh-CN' }, agentDir).uiLanguage, 'zh-CN')
    assert.equal(readAppSettings(agentDir).uiLanguage, 'zh-CN')
    const before = readFileSync(path, 'utf8')
    for (const value of [null, 'zh', '', 'EN', 1, {}]) {
      assert.throws(
        () => updateAppSettings({ uiLanguage: value }, agentDir),
        /Unsupported interface language/
      )
      assert.equal(readFileSync(path, 'utf8'), before)
    }
    assert.equal(updateAppSettings({ uiLanguage: 'en' }, agentDir).uiLanguage, 'en')
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).custom, 'keep')
  })
})

test('missing language follows the system without making unrelated saves a manual language choice', () => {
  withTempAgentDir((agentDir) => {
    const path = getAppSettingsPath(agentDir)
    configureSystemUiLanguage(['zh-Hans-CN', 'en-US'])
    assert.equal(readAppSettings(agentDir).uiLanguage, 'zh-CN')
    assert.equal(existsSync(path), false, 'detecting a default does not create settings')
    assert.equal(updateAppSettings({ preventSleepDuringRuns: true }, agentDir).uiLanguage, 'zh-CN')
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, 'utf8')), 'uiLanguage'), false)
    configureSystemUiLanguage(['en-US', 'zh-Hans-CN'])
    assert.equal(readAppSettings(agentDir).uiLanguage, 'en')
  })
})

test('a manual language choice survives system language changes and unrelated settings saves', () => {
  withTempAgentDir((agentDir) => {
    configureSystemUiLanguage(['zh-CN'])
    assert.equal(updateAppSettings({ uiLanguage: 'en' }, agentDir).uiLanguage, 'en')
    assert.equal(readAppSettings(agentDir).uiLanguage, 'en')
    assert.equal(updateAppSettings({ preventSleepDuringRuns: true }, agentDir).uiLanguage, 'en')
    configureSystemUiLanguage(['en-US'])
    assert.equal(updateAppSettings({ uiLanguage: 'zh-CN' }, agentDir).uiLanguage, 'zh-CN')
    assert.equal(readAppSettings(agentDir).uiLanguage, 'zh-CN')
    assert.equal(updateAppSettings({ preventSleepDuringRuns: false }, agentDir).uiLanguage, 'zh-CN')
  })
})

test('invalid or unreadable saved languages use the system default', () => {
  withTempAgentDir((agentDir) => {
    configureSystemUiLanguage(['zh-TW'])
    const path = getAppSettingsPath(agentDir)
    for (const value of ['unsupported', null, 1]) {
      writeFileSync(path, JSON.stringify({ uiLanguage: value }))
      assert.equal(readAppSettings(agentDir).uiLanguage, 'zh-CN')
    }
    writeFileSync(path, '{invalid')
    assert.equal(readAppSettings(agentDir).uiLanguage, 'zh-CN')
    configureSystemUiLanguage([])
    assert.equal(readAppSettings(agentDir).uiLanguage, 'en')
  })
})

test('app settings rejects invalid no-project task folders', () => {
  withTempAgentDir((agentDir) => {
    assert.throws(
      () => updateAppSettings({ noProjectTaskFolder: 'relative/path' }, agentDir),
      /无项目任务文件夹必须是绝对路径/
    )
  })
})

test('app settings rejects invalid file-open conversation layouts', () => {
  withTempAgentDir((agentDir) => {
    assert.throws(
      () => updateAppSettings({ fileOpenConversationLayout: 'floating' }, agentDir),
      /打开文件时的对话布局设置无效/
    )
  })
})

test('last model preference distinguishes no choice from persisted automatic selection', () => {
  withTempAgentDir((agentDir) => {
    assert.equal(readLastSelectedModel(agentDir), undefined)
    const model = { providerId: 'openai', modelId: 'gpt-test' }
    writeLastSelectedModel(model, agentDir)
    assert.deepEqual(readLastSelectedModel(agentDir), model)
    writeLastSelectedModel(null, agentDir)
    assert.equal(readLastSelectedModel(agentDir), null)
  })
})

test('last model preference preserves general settings and ignores malformed preferences', () => {
  withTempAgentDir((agentDir) => {
    const path = getAppSettingsPath(agentDir)
    writeFileSync(path, JSON.stringify({ custom: 'keep', lastSelectedModel: { modelId: 'bad' } }))
    assert.equal(readLastSelectedModel(agentDir), undefined)
    writeLastSelectedModel({ providerId: 'fixture', modelId: 'valid' }, agentDir)
    updateAppSettings({ allowExternalFileRead: true }, agentDir)
    assert.deepEqual(readLastSelectedModel(agentDir), { providerId: 'fixture', modelId: 'valid' })
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(raw.custom, 'keep')
    assert.equal(raw.allowExternalFileRead, true)
    writeFileSync(path, '{invalid')
    assert.equal(readLastSelectedModel(agentDir), undefined)
    assert.throws(() => writeLastSelectedModel(null, agentDir), /不是合法 JSON/)
    assert.equal(readFileSync(path, 'utf8'), '{invalid')
  })
})

test('legacy manual decision settings are inert and remain untouched when saving general preferences', () => {
  withTempAgentDir((agentDir) => {
    const path = getAppSettingsPath(agentDir)
    const original = {
      custom: { keep: true },
      decisionModel: { providerId: 'typesafe', modelId: 'old-jev' }
    }
    writeFileSync(path, JSON.stringify(original))
    assert.equal('decisionModel' in readAppSettings(agentDir), false)
    assert.deepEqual(readAppSettings(agentDir).modelAvailability, {
      disabledProviders: [],
      disabledModels: []
    })
    updateAppSettings(
      { decisionModel: { providerId: 'forged', modelId: 'ignored' }, preventSleepDuringRuns: true },
      agentDir
    )
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      ...original,
      preventSleepDuringRuns: true
    })
  })
})

test('app update source and custom mirror URL persist, normalize, and reject unsafe values', () => {
  withTempAgentDir((agentDir) => {
    const settingsPath = getAppSettingsPath(agentDir)

    const updated = updateAppSettings(
      {
        appUpdateSource: 'custom',
        appUpdateCustomMirrorUrl: '  https://cdn.example.test/phi/releases///  '
      },
      agentDir
    )
    assert.equal(updated.appUpdateSource, 'custom')
    assert.equal(updated.appUpdateCustomMirrorUrl, 'https://cdn.example.test/phi/releases')
    assert.deepEqual(readAppUpdateSourceConfig(agentDir), {
      appUpdateSource: 'custom',
      appUpdateCustomMirrorUrl: 'https://cdn.example.test/phi/releases'
    })
    assert.equal(readAppSettings(agentDir).appUpdateSource, 'custom')

    const before = readFileSync(settingsPath, 'utf8')
    for (const invalidSource of ['mirror', '', null, 123]) {
      assert.throws(
        () => updateAppSettings({ appUpdateSource: invalidSource }, agentDir),
        /应用更新源设置无效/
      )
      assert.equal(readFileSync(settingsPath, 'utf8'), before)
    }

    const insecureScheme = ['ht', 'tp://cdn.example.test/phi'].join('')
    const withCreds = ['https://', 'u1', ':', 'p1', '@cdn.example.test/phi'].join('')
    for (const unsafeMirror of [
      insecureScheme,
      withCreds,
      'https://cdn.example.test/phi?q=1',
      'https://cdn.example.test/phi#frag',
      'not-a-url'
    ]) {
      assert.throws(
        () => updateAppSettings({ appUpdateCustomMirrorUrl: unsafeMirror }, agentDir),
        /自定义镜像地址必须是有效的 https:\/\/ URL/
      )
      assert.equal(readFileSync(settingsPath, 'utf8'), before)
    }

    const cleared = updateAppSettings(
      { appUpdateSource: 'official-mirror', appUpdateCustomMirrorUrl: '   ' },
      agentDir
    )
    assert.equal(cleared.appUpdateSource, 'official-mirror')
    assert.equal(cleared.appUpdateCustomMirrorUrl, '')
  })
})

test('maxConcurrentRuns defaults to 6, persists valid values, and rejects out-of-range inputs', () => {
  withTempAgentDir((agentDir) => {
    assert.equal(readAppSettings(agentDir).maxConcurrentRuns, 6)

    const lowered = updateAppSettings({ maxConcurrentRuns: 4 }, agentDir)
    assert.equal(lowered.maxConcurrentRuns, 4)
    assert.equal(readAppSettings(agentDir).maxConcurrentRuns, 4)

    const raised = updateAppSettings({ maxConcurrentRuns: 16 }, agentDir)
    assert.equal(raised.maxConcurrentRuns, 16)
    assert.equal(readAppSettings(agentDir).maxConcurrentRuns, 16)

    for (const invalid of [0, -1, 17, 4.5, '4', null]) {
      assert.throws(
        () => updateAppSettings({ maxConcurrentRuns: invalid }, agentDir),
        /同时运行的对话上限必须是/
      )
    }

    const path = getAppSettingsPath(agentDir)
    writeFileSync(path, JSON.stringify({ maxConcurrentRuns: 999 }))
    assert.equal(readAppSettings(agentDir).maxConcurrentRuns, 6)
  })
})

test('default workspace for ~/.phi lives outside protected control plane', () => {
  const home = mkdtempSync(join(tmpdir(), 'phi-default-home-'))
  try {
    const agentDir = join(home, '.phi')
    const workspace = getDefaultPhiWorkspaceDir(agentDir, home)
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    assert.equal(workspace, join(home, 'Phi', 'workspace'))

    const target = join(workspace, 'results', 'biomnibench_grok46fast')
    assert.equal(
      classifyPathTrustZone(target, { cwd: workspace, agentDir, homeDir: home }, 'write'),
      'project'
    )
    assert.equal(
      classifyPathTrustZone(target, { cwd: workspace, agentDir, homeDir: home }, 'read'),
      'project'
    )
    assert.deepEqual(
      protectedHomeWriteDecision('bash', { command: `mkdir -p "${target}"` }, workspace, agentDir),
      { allowed: true }
    )

    // Control plane paths inside ~/.phi remain strictly protected.
    assert.equal(
      classifyPathTrustZone(
        join(agentDir, 'auth.json'),
        { cwd: workspace, agentDir, homeDir: home },
        'write'
      ),
      'protected'
    )
    assert.equal(
      protectedHomeWriteDecision('bash', { command: 'touch ~/.phi/auth.json' }, workspace, agentDir)
        .allowed,
      false
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
