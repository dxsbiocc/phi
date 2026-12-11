import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { installPlugin } from '../src/main/agent/plugins/loader'
import { validatePlugin } from '../src/main/agent/plugins/validate'
import { buildTerminalEnv, resolveTerminalShell } from '../src/main/terminal/terminal-env'
import { terminalChildEnvironment } from '../src/main/terminal/terminal-host-process'
import { TerminalIpcCoordinator } from '../src/main/terminal/terminal-ipc'
import { buildSshTerminalLaunch } from '../src/main/terminal/terminal-launch'
import { registerAnalysisIpc } from '../src/main/ipc/analysis-ipc'
import { IPC } from '../src/shared/ipcChannels'
import {
  absoluteWorkspacePath,
  fileNameFromPath,
  isAbsoluteWorkspacePath,
  normalizeWorkspacePathForComparison,
  parentDirectoryFromPath
} from '../src/renderer/src/lib/workspacePaths'
import {
  notebookWorkspaceTabId,
  upsertReusableWorkspaceFileTab,
  type WorkspaceFileTab
} from '../src/renderer/src/useWorkspaceFileTabs'
import {
  fileTreeParentPath,
  fileTreePathInSubtree
} from '../src/renderer/src/features/file-preview/lib/fileTreeActions'
import {
  fileTreeRevealPaths,
  normalizeAbsoluteTreePath
} from '../src/renderer/src/features/file-preview/lib/fileTreeReveal'
import {
  compactPath,
  notebookTabLabel
} from '../src/renderer/src/features/analysis/lib/notebookViewModel'

const EXPLICIT_LOCK = [
  '# This file may be used to create an environment using:',
  '# $ conda create --name <env> --file <this file>',
  '@EXPLICIT',
  'https://conda.anaconda.org/conda-forge/noarch/tzdata-2024a-h0c530f3_0.conda#42e1294462c1e6e1c1a9f9c5533146c3'
].join('\n')

function writePluginFixture(dir: string, options: { includeWin32Lock?: boolean } = {}): void {
  mkdirSync(join(dir, 'skills', 'demo', 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'environments', 'viz', 'locks'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'demo', 'scripts', 'demo.py'), 'print("ok")\n', 'utf8')
  writeFileSync(
    join(dir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      'id: visualization-test',
      'type: plugin',
      'version: 1.0.0',
      'title: Visualization Test',
      'summary: Test plugin',
      'toolPrefix: vizt',
      'components:',
      '  skills:',
      '    - skills/demo',
      'environments:',
      '  viz:',
      '    spec: environments/viz/environment.yml'
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    join(dir, 'skills', 'demo', 'SKILL.md'),
    [
      '---',
      'name: demo',
      'description: Demo skill',
      'phi:',
      '  environment: plugin:viz',
      '  scripts:',
      '    - name: vizt_demo',
      '      description: Run demo script',
      '      run: [python, scripts/demo.py]',
      '      args:',
      '        type: object',
      '        properties: {}',
      '        additionalProperties: false',
      '      approval: read',
      '---',
      'Demo skill body.'
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    join(dir, 'environments', 'viz', 'environment.yml'),
    ['name: viz', 'channels:', '  - conda-forge', 'dependencies:', '  - tzdata'].join('\n'),
    'utf8'
  )
  const platforms = ['darwin-arm64', 'darwin-x64', 'linux-x64']
  if (options.includeWin32Lock) platforms.push('win32-x64')
  for (const platform of platforms) {
    writeFileSync(
      join(dir, 'environments', 'viz', 'locks', `${platform}.txt`),
      EXPLICIT_LOCK,
      'utf8'
    )
  }
}

test('Windows path utilities preserve drive paths and extract folder/file basenames', () => {
  const projectCwd = 'C:\\Users\\65194\\Downloads\\测试'
  const filePath = 'C:\\Users\\65194\\Downloads\\测试\\merge_sort.py'

  assert.equal(fileNameFromPath(projectCwd), '测试')
  assert.equal(fileNameFromPath(filePath), 'merge_sort.py')
  assert.equal(isAbsoluteWorkspacePath(filePath), true)
  assert.equal(absoluteWorkspacePath(projectCwd, filePath), filePath)
  assert.equal(
    absoluteWorkspacePath(projectCwd, 'sub/bubble_chart.ipynb'),
    'C:\\Users\\65194\\Downloads\\测试\\sub\\bubble_chart.ipynb'
  )
  assert.equal(parentDirectoryFromPath(filePath), projectCwd)
  assert.equal(parentDirectoryFromPath('C:\\Users'), 'C:\\')
  assert.equal(
    normalizeWorkspacePathForComparison('C:\\Users\\65194\\Downloads\\测试\\..\\测试\\a.ipynb'),
    'c:/Users/65194/Downloads/测试/a.ipynb'
  )
})

test('Windows notebook tabs deduplicate across slash styles and drive letter case', () => {
  const winPath = 'C:\\Users\\65194\\Downloads\\测试\\bubble_chart.ipynb'
  const mixedPath = 'c:/Users/65194/Downloads/测试/bubble_chart.ipynb'
  const id1 = notebookWorkspaceTabId('proj-1', winPath)
  const id2 = notebookWorkspaceTabId('proj-1', mixedPath)
  assert.equal(id1, id2)

  const initial: WorkspaceFileTab = {
    id: id1,
    path: winPath,
    name: fileNameFromPath(winPath),
    status: '',
    kind: 'notebook',
    pathKind: 'file',
    ownerProjectId: 'proj-1',
    ownerCwd: 'C:\\Users\\65194\\Downloads\\测试'
  }
  const tabsAfterFirst = upsertReusableWorkspaceFileTab([], initial)
  const tabsAfterSecond = upsertReusableWorkspaceFileTab(tabsAfterFirst, {
    ...initial,
    id: id2,
    path: mixedPath
  })
  assert.equal(tabsAfterSecond.length, 1)
  assert.equal(tabsAfterSecond[0].name, 'bubble_chart.ipynb')
})

test('Windows file tree and notebook view helpers handle backslashes', () => {
  const root = 'C:\\Users\\65194\\Downloads\\测试'
  const target = 'C:\\Users\\65194\\Downloads\\测试\\sub\\merge_sort.py'

  assert.equal(normalizeAbsoluteTreePath('C:/Users/65194/Downloads/测试/../测试'), root)
  assert.deepEqual(fileTreeRevealPaths(root, target), [
    root,
    'C:\\Users\\65194\\Downloads\\测试\\sub',
    target
  ])
  assert.equal(fileTreeParentPath(target), 'C:\\Users\\65194\\Downloads\\测试\\sub')
  assert.equal(fileTreePathInSubtree(target, root), true)
  assert.equal(notebookTabLabel(target), 'merge_sort.py')
  assert.equal(compactPath('sub\\nested\\bubble_chart.ipynb'), 'sub/.../bubble_chart.ipynb')
})

test('plugin install on win32-x64 rejects a conda plugin with no native win32-x64 lock instead of falling back to WSL2', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-win-plugin-'))
  try {
    const pluginDir = join(root, 'plugin-src')
    const agentDir = join(root, 'agent')
    const runtimeRoot = join(root, 'runtime')
    writePluginFixture(pluginDir, { includeWin32Lock: false })

    const validated = validatePlugin(pluginDir)
    assert.equal(validated.ok, true, JSON.stringify(validated.errors))

    assert.throws(
      () =>
        installPlugin(pluginDir, {
          agentDir,
          runtimeRoot,
          platform: 'win32-x64'
        }),
      /has no win32-x64 lock/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('plugin validate and install on win32-x64 uses native win32-x64 lock when shipped', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-win-plugin-native-'))
  try {
    const pluginDir = join(root, 'plugin-src')
    const agentDir = join(root, 'agent')
    const runtimeRoot = join(root, 'runtime')
    writePluginFixture(pluginDir, { includeWin32Lock: true })

    const validated = validatePlugin(pluginDir)
    assert.equal(validated.ok, true, JSON.stringify(validated.errors))
    assert.ok(validated.plugin?.environments.viz.locks['win32-x64'])

    const result = installPlugin(pluginDir, {
      agentDir,
      runtimeRoot,
      platform: 'win32-x64'
    })
    assert.equal(result.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows terminal shell resolves WSL2 when ready and PowerShell otherwise', () => {
  const wslLaunch = resolveTerminalShell(
    { SystemRoot: 'C:\\Windows' },
    () => false,
    () => '',
    {
      platform: 'win32',
      cwd: 'C:\\Users\\65194\\Downloads\\测试',
      probeWsl: () => ({
        status: 'ready',
        executable: 'C:\\Windows\\System32\\wsl.exe',
        distro: 'Ubuntu'
      })
    }
  )
  assert.equal(wslLaunch.application, 'C:\\Windows\\System32\\wsl.exe')
  assert.deepEqual(wslLaunch.args, ['-d', 'Ubuntu', '--cd', '/mnt/c/Users/65194/Downloads/测试'])
  assert.equal(wslLaunch.shellLabel, 'wsl:Ubuntu')

  const pwshLaunch = resolveTerminalShell(
    { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
    (path) => path === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    () => '',
    {
      platform: 'win32',
      probeWsl: () => ({ status: 'missing' })
    }
  )
  assert.equal(pwshLaunch.application, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  assert.deepEqual(pwshLaunch.args, ['-NoLogo'])

  const winPsLaunch = resolveTerminalShell(
    { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
    (path) => path === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    () => '',
    {
      platform: 'win32',
      probeWsl: () => ({ status: 'no-distro', executable: 'C:\\Windows\\System32\\wsl.exe' })
    }
  )
  assert.equal(
    winPsLaunch.application,
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  )
  assert.deepEqual(winPsLaunch.args, ['-NoLogo'])
})

test('Windows terminal environment allowlist strips secrets and preserves system vars', () => {
  const env = buildTerminalEnv(
    {
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\65194',
      Path: 'C:\\Windows\\System32',
      PI_CODING_AGENT_DIR: 'C:\\Users\\65194\\.phi',
      OPENAI_API_KEY: 'secret-key'
    },
    'win32'
  )
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.USERPROFILE, 'C:\\Users\\65194')
  assert.equal(env.Path, 'C:\\Windows\\System32')
  assert.equal(env.TERM, 'xterm-256color')
  assert.equal(env.PI_CODING_AGENT_DIR, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)

  const childEnv = terminalChildEnvironment(
    {
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\65194',
      OPENAI_API_KEY: 'secret-key'
    },
    'win32'
  )
  assert.equal(childEnv.SystemRoot, 'C:\\Windows')
  assert.equal(childEnv.USERPROFILE, 'C:\\Users\\65194')
  assert.equal(childEnv.OPENAI_API_KEY, undefined)
})

test('TerminalIpcCoordinator allows win32 and buildSshTerminalLaunch accepts Windows ssh.exe', async () => {
  let created = false
  const mainFrame = {}
  const sender = {
    mainFrame,
    isDestroyed: () => false,
    send: () => undefined
  }
  const event = { sender, senderFrame: mainFrame }
  const coordinator = new TerminalIpcCoordinator({
    platform: 'win32',
    getTrustedRenderer: () => sender,
    getManager: () =>
      ({
        list: async () => [],
        create: async () => {
          created = true
          return {
            terminalId: 'term-1',
            workspaceKey: 'ordinary',
            title: 'Terminal 1',
            host: 'local',
            initialCwd: 'C:\\Users\\65194',
            shell: 'powershell.exe',
            state: 'open',
            createdAt: new Date().toISOString(),
            cols: 80,
            rows: 24
          }
        }
      }) as never,
    getDraftService: () => ({}) as never
  })

  const result = await coordinator.create(event, {
    workspace: { kind: 'ordinary' },
    cols: 80,
    rows: 24,
    requestId: 'req_12345678'
  })
  assert.equal(result.ok, true)
  assert.equal(created, true)

  const sshLaunch = buildSshTerminalLaunch({
    connection: { host: 'gpu-node' },
    remoteRoot: '/home/user/project',
    localCwd: 'C:\\Users\\65194',
    hostLabel: 'gpu-node',
    sshExecutable: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
  })
  assert.equal(sshLaunch.application, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe')
})

test('closeNotebookSession closes an active virtual/missing notebook session like _scratch.ipynb', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  let closedPath: string | null = null
  const workspace = {
    workingDirectory: 'C:\\Users\\65194\\Downloads\\测试',
    location: { kind: 'local' as const, path: 'C:\\Users\\65194\\Downloads\\测试' }
  }

  registerAnalysisIpc({
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler)
      }
    } as never,
    notebooks: {
      resolveWorkspaceByCwd: () => workspace as never,
      operations: {
        openFile: async () => {
          throw new Error('ENOENT: _scratch.ipynb does not exist')
        },
        sessions: () =>
          ({
            projectSummary: () => ({
              activeSessionCount: 1,
              busySessionCount: 0,
              sessions: [
                {
                  projectCwd: workspace.workingDirectory,
                  notebookPath: '_scratch.ipynb',
                  state: 'idle'
                }
              ]
            }),
            closeSession: async (_cwd: string, targetPath: string) => {
              closedPath = targetPath
              return {
                projectCwd: workspace.workingDirectory,
                notebookPath: targetPath,
                state: 'disconnected'
              }
            }
          }) as never
      } as never
    } as never,
    jupyter: {} as never,
    generation: {} as never
  })

  const handler = handlers.get(IPC.analysis.closeNotebookSession)
  assert.ok(handler)
  const result = (await handler({}, workspace.workingDirectory, '_scratch.ipynb')) as {
    state: string
    notebookPath: string
  }
  assert.equal(closedPath, '_scratch.ipynb')
  assert.equal(result.state, 'disconnected')
})
