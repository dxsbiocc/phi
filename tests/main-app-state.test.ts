import assert from 'node:assert/strict'
import test from 'node:test'

import { AppCaches } from '../src/main/app-state/app-caches'
import { MainWindowState } from '../src/main/app-state/main-window-state'
import { SessionState } from '../src/main/app-state/session-state'
import { WorkspaceServicesState } from '../src/main/app-state/workspace-services-state'

function plainObject<T>(value: object): T {
  return value as unknown as T
}

test('MainWindowState owns window, splash, menu bar, and queued-action references', () => {
  const state = new MainWindowState()
  const mainWindow = plainObject<NonNullable<MainWindowState['mainWindow']>>({ id: 'main' })
  const staleWindow = plainObject<NonNullable<MainWindowState['mainWindow']>>({ id: 'stale' })
  const splash = plainObject<NonNullable<MainWindowState['startupSplashWindow']>>({ id: 'splash' })
  let menuBarDestroyed = 0
  const menuBarController = plainObject<NonNullable<MainWindowState['menuBarController']>>({
    destroy: () => {
      menuBarDestroyed += 1
    }
  })

  assert.equal(state.mainWindow, null)
  assert.equal(state.startupSplashWindow, null)
  assert.equal(state.menuBarController, null)
  assert.equal(state.consumeMenuBarAction(), null)

  state.setMainWindow(mainWindow)
  assert.equal(state.mainWindow, mainWindow)
  state.clearMainWindow(staleWindow)
  assert.equal(state.mainWindow, mainWindow)
  state.clearMainWindow(mainWindow)
  assert.equal(state.mainWindow, null)

  state.setStartupSplashWindow(splash)
  assert.equal(state.startupSplashWindow, splash)
  assert.equal(state.takeStartupSplashWindow(), splash)
  assert.equal(state.startupSplashWindow, null)
  assert.equal(state.takeStartupSplashWindow(), null)

  state.setMenuBarController(menuBarController)
  assert.equal(state.menuBarController, menuBarController)
  state.destroyMenuBarController()
  assert.equal(menuBarDestroyed, 1)
  assert.equal(state.menuBarController, null)

  state.queueMenuBarAction('new-chat')
  state.queueMenuBarAction('open-settings')
  assert.equal(state.consumeMenuBarAction(), 'open-settings')
  assert.equal(state.consumeMenuBarAction(), null)
})

test('MainWindowState cleanup starts once, preserves ordering, and can be reset', async () => {
  const state = new MainWindowState()
  const calls: string[] = []

  assert.equal(state.cleanupStarted, false)
  assert.equal(state.cleanupPromise, null)

  const first = state.beginCleanup(
    () => {
      calls.push('dispose-before-cleanup')
    },
    async () => {
      calls.push('cleanup')
    }
  )
  const second = state.beginCleanup(
    () => {
      calls.push('unexpected-second-dispose')
    },
    async () => {
      calls.push('unexpected-second-cleanup')
    }
  )

  assert.equal(state.cleanupStarted, true)
  assert.equal(state.cleanupPromise, first)
  assert.equal(second, first)
  assert.deepEqual(calls, ['dispose-before-cleanup'])

  await first
  assert.deepEqual(calls, ['dispose-before-cleanup', 'cleanup'])

  state.resetCleanup()
  assert.equal(state.cleanupStarted, false)
  assert.equal(state.cleanupPromise, null)
})

function disposalGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('WorkspaceServicesState joins concurrent and reentrant browser disposal before recreation', async () => {
  const state = new WorkspaceServicesState()
  const gate = disposalGate()
  let calls = 0
  let reentered: Promise<void> | undefined
  const unexpectedFailure = (): void => assert.fail('unexpected disposal failure')
  const registry = plainObject<NonNullable<WorkspaceServicesState['browserWorkspaceRegistry']>>({
    disposeAll: () => {
      calls += 1
      reentered = state.disposeBrowserWorkspaceRegistry(unexpectedFailure)
      return gate.promise
    }
  })
  assert.equal(state.browserWorkspaceRegistry, null)
  assert.equal(state.browserWorkspaceRegistryLifecycle, 'idle')
  await state.disposeBrowserWorkspaceRegistry(unexpectedFailure)
  state.setBrowserWorkspaceRegistry(registry)
  const disposal = state.disposeBrowserWorkspaceRegistry(unexpectedFailure)
  assert.equal(state.browserWorkspaceRegistry, registry)
  assert.equal(state.browserWorkspaceRegistryLifecycle, 'disposing')
  assert.equal(state.disposeBrowserWorkspaceRegistry(unexpectedFailure), disposal)
  assert.throws(() => state.setBrowserWorkspaceRegistry(registry), /unavailable/)
  await Promise.resolve()
  assert.equal(calls, 1)
  assert.equal(reentered, disposal)
  gate.resolve()
  await disposal
  assert.equal(state.browserWorkspaceRegistry, null)
  assert.equal(state.browserWorkspaceRegistryLifecycle, 'idle')
  state.setBrowserWorkspaceRegistry(registry)
  assert.equal(state.browserWorkspaceRegistry, registry)
})

for (const synchronous of [true, false]) {
  test(`WorkspaceServicesState retains a browser disposal failure tombstone (${synchronous ? 'sync' : 'async'})`, async () => {
    const state = new WorkspaceServicesState()
    let disposalCalls = 0
    let failures = 0
    const fail = (): void => {
      failures += 1
    }
    const registry = plainObject<NonNullable<WorkspaceServicesState['browserWorkspaceRegistry']>>({
      disposeAll: () => {
        disposalCalls += 1
        if (synchronous) throw new Error('dispose failed')
        return Promise.reject(new Error('dispose failed'))
      }
    })
    state.setBrowserWorkspaceRegistry(registry)
    const disposal = state.disposeBrowserWorkspaceRegistry(fail)
    assert.equal(state.disposeBrowserWorkspaceRegistry(fail), disposal)
    await disposal
    assert.equal(state.browserWorkspaceRegistryLifecycle, 'failed')
    assert.equal(state.browserWorkspaceRegistry, registry)
    assert.throws(() => state.setBrowserWorkspaceRegistry(registry), /unavailable/)
    await state.disposeBrowserWorkspaceRegistry(fail)
    assert.equal(disposalCalls, 1)
    assert.equal(failures, 1)
  })
}

test('WorkspaceServicesState joins retired terminal disposal and waits for both sides after a failure', async () => {
  const state = new WorkspaceServicesState()
  const gate = disposalGate()
  let calls = 0
  let failures = 0
  let settled = false
  const fail = (): void => {
    failures += 1
  }
  const manager = plainObject<NonNullable<WorkspaceServicesState['terminalManager']>>({
    dispose: () => {
      calls += 1
      return gate.promise
    }
  })
  const draftService = plainObject<NonNullable<WorkspaceServicesState['terminalDraftService']>>({
    dispose: () => {
      calls += 1
      throw new Error('draft disposal failed')
    }
  })
  state.setTerminalManager(manager)
  state.setTerminalDraftService(draftService)
  const disposal = state.disposeTerminalServices(fail)
  void disposal.then(() => {
    settled = true
  })
  assert.equal(state.terminalManager, null)
  assert.equal(state.terminalDraftService, null)
  // The last-window close and before-quit must wait on the same pair.
  assert.equal(state.disposeTerminalServices(fail), disposal)
  await Promise.resolve()
  assert.equal(calls, 2)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  gate.resolve()
  await disposal
  assert.equal(failures, 1)
  assert.equal(calls, 2)
  await state.disposeTerminalServices(fail)
  assert.equal(failures, 1)
})

test('WorkspaceServicesState joins terminal disposals from a reopened window without clearing the newer drain', async () => {
  const state = new WorkspaceServicesState()
  const firstGate = disposalGate()
  const secondGate = disposalGate()
  const manager = (
    promise: Promise<void>
  ): NonNullable<WorkspaceServicesState['terminalManager']> =>
    plainObject({ dispose: () => promise })
  const unexpectedFailure = (): void => assert.fail('unexpected disposal failure')
  state.setTerminalManager(manager(firstGate.promise))
  const first = state.disposeTerminalServices(unexpectedFailure)
  state.setTerminalManager(manager(secondGate.promise))
  const second = state.disposeTerminalServices(unexpectedFailure)
  assert.notEqual(first, second)
  assert.equal(state.disposeTerminalServices(unexpectedFailure), second)
  firstGate.resolve()
  await first
  assert.equal(state.disposeTerminalServices(unexpectedFailure), second)
  secondGate.resolve()
  await second
  assert.notEqual(state.disposeTerminalServices(unexpectedFailure), second)
})

test('AppCaches owns LaunchServices and package-update caches', async () => {
  const caches = new AppCaches()
  const launchServicesHandlers = Promise.resolve([{ LSHandlerContentTag: 'pdf' }])
  const packageUpdates = plainObject<AppCaches['cachedPackageUpdates']>([{ id: 'package-update' }])

  assert.equal(caches.macLaunchServicesHandlers, null)
  assert.deepEqual(caches.cachedPackageUpdates, [])

  caches.setMacLaunchServicesHandlers(launchServicesHandlers)
  assert.equal(caches.macLaunchServicesHandlers, launchServicesHandlers)
  assert.deepEqual(await caches.macLaunchServicesHandlers, [{ LSHandlerContentTag: 'pdf' }])

  caches.replaceCachedPackageUpdates(packageUpdates)
  assert.equal(caches.cachedPackageUpdates, packageUpdates)
  caches.clearCachedPackageUpdates()
  assert.deepEqual(caches.cachedPackageUpdates, [])
})

test('AppCaches records and clears the prevent-sleep blocker id', () => {
  const caches = new AppCaches()

  assert.equal(caches.preventSleepBlockerId, null)
  caches.setPreventSleepBlockerId(41)
  assert.equal(caches.preventSleepBlockerId, 41)
  caches.clearPreventSleepBlockerId()
  assert.equal(caches.preventSleepBlockerId, null)
  caches.clearPreventSleepBlockerId()
  assert.equal(caches.preventSleepBlockerId, null)
})

test('AppCaches stores and disposes the session-title generator without clearing it', () => {
  const caches = new AppCaches()
  let disposeCalls = 0
  const generator = plainObject<NonNullable<AppCaches['sessionTitleGenerator']>>({
    dispose: () => {
      disposeCalls += 1
    }
  })

  assert.equal(caches.sessionTitleGenerator, null)
  caches.setSessionTitleGenerator(generator)
  assert.equal(caches.sessionTitleGenerator, generator)
  caches.disposeSessionTitleGenerator()
  assert.equal(disposeCalls, 1)
  assert.equal(caches.sessionTitleGenerator, generator)
})

function createSessionState(): SessionState {
  return new SessionState({
    freshSessionCounter: 0,
    cwd: '/initial',
    selectedModel: { providerId: 'provider-a', modelId: 'model-a' },
    sessionKey: 'fresh:/initial:0'
  })
}

test('SessionState switches a fresh session in statement order and lets explicit permission win', () => {
  const state = createSessionState()
  const calls: string[] = []
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()

  state.switchTo(undefined, '/next', 'full', {
    createSessionKey: (path, cwd) => {
      calls.push(`create:${String(path)}:${cwd}:${state.freshSessionCounter}`)
      return `fresh:${cwd}:${state.freshSessionCounter}`
    },
    resolveSessionPermissionMode: (sessionKey, snapshot) => {
      calls.push(`resolve:${sessionKey}:${String(snapshot.path)}:${snapshot.cwd}`)
      return 'ask'
    },
    resolveSessionKeyAlias: (sessionKey) => {
      calls.push(`alias:${sessionKey}`)
      return `alias:${sessionKey}`
    },
    sessionPermissionModes: {
      set: (sessionKey, permissionMode) => {
        calls.push(`set:${sessionKey}:${permissionMode}`)
        permissionModes.set(sessionKey, permissionMode)
        return permissionModes
      }
    }
  })

  assert.equal(state.freshSessionCounter, 1)
  assert.equal(state.sessionPath, undefined)
  assert.equal(state.cwd, '/next')
  assert.equal(state.sessionKey, 'fresh:/next:1')
  assert.equal(state.permissionMode, 'full')
  assert.deepEqual(calls, [
    'create:undefined:/next:1',
    'resolve:fresh:/next:1:undefined:/next',
    'alias:fresh:/next:1',
    'set:alias:fresh:/next:1:full'
  ])
})

test('SessionState switches to a materialized path without advancing the fresh counter', () => {
  const state = createSessionState()
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()

  state.switchTo('/session.jsonl', '/project', 'full', {
    createSessionKey: (path, cwd) => `path:${path}:${cwd}`,
    resolveSessionPermissionMode: () => 'ask',
    resolveSessionKeyAlias: (sessionKey) => sessionKey,
    sessionPermissionModes: permissionModes
  })

  assert.equal(state.freshSessionCounter, 0)
  assert.equal(state.sessionPath, '/session.jsonl')
  assert.equal(state.cwd, '/project')
  assert.equal(state.sessionKey, 'path:/session.jsonl:/project')
  assert.equal(state.permissionMode, 'ask')
  assert.equal(permissionModes.size, 0)
})

test('SessionState re-keys only while the captured key is still canonical', () => {
  const state = createSessionState()
  const matches: Array<[string, string]> = []
  const sameCanonicalSessionKey = (left: string, right: string): boolean => {
    matches.push([left, right])
    return left === 'fresh:/initial:0' && right === 'fresh:/initial:0'
  }

  state.linkPhiManagedSessionKey('stale', '/phi/stale', 'phi:stale', sameCanonicalSessionKey)
  assert.equal(state.sessionPath, undefined)
  assert.equal(state.sessionKey, 'fresh:/initial:0')

  state.linkPhiManagedSessionKey(
    'fresh:/initial:0',
    '/phi/current',
    'phi:current',
    sameCanonicalSessionKey
  )
  assert.equal(state.sessionPath, '/phi/current')
  assert.equal(state.sessionKey, 'phi:current')

  state.linkMaterializedSessionKey('stale', 'path:stale', () => false)
  assert.equal(state.sessionKey, 'phi:current')
  state.linkMaterializedSessionKey('phi:current', 'path:current', (left, right) => left === right)
  assert.equal(state.sessionKey, 'path:current')
  assert.deepEqual(matches, [
    ['stale', 'fresh:/initial:0'],
    ['fresh:/initial:0', 'fresh:/initial:0']
  ])
})

test('SessionState records a prompt materialization only for the current canonical session', () => {
  const state = createSessionState()

  state.recordPromptRunMaterialization('stale', '/phi/stale', () => false)
  assert.equal(state.sessionPath, undefined)
  state.recordPromptRunMaterialization(
    'fresh:/initial:0',
    '/phi/current',
    (left, right) => left === right
  )
  assert.equal(state.sessionPath, '/phi/current')
})

test('SessionState updates a created-session path behind generation, canonical, and value guards', () => {
  const state = createSessionState()
  const calls: string[] = []
  const options = {
    isCurrentGeneration: (generation: number): boolean => generation === 4,
    sameCanonicalSessionKey: (left: string, right: string): boolean => left === right,
    uiSessionPathForKey: (_sessionKey: string, path: string | undefined): string | null => {
      calls.push(`path:${String(path)}`)
      return path ?? null
    },
    notifySessionChanged: (): void => {
      calls.push('notify')
    }
  }

  state.updateCreatedSessionPath('fresh:/initial:0', 3, '/stale-generation', options)
  state.updateCreatedSessionPath('stale', 4, '/stale-session', options)
  assert.deepEqual(calls, [])

  state.updateCreatedSessionPath('fresh:/initial:0', 4, undefined, options)
  assert.deepEqual(calls, ['path:undefined', 'notify'])
  state.updateCreatedSessionPath('fresh:/initial:0', 4, '/phi/current', options)
  assert.equal(state.sessionPath, '/phi/current')
  assert.deepEqual(calls, ['path:undefined', 'notify', 'path:/phi/current', 'notify'])
})

test('SessionState refreshes and applies permission modes at their original side-effect boundaries', () => {
  const state = createSessionState()
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()
  const calls: string[] = []

  state.refreshPermissionMode((sessionKey, snapshot) => {
    calls.push(`resolve:${sessionKey}:${String(snapshot.path)}:${snapshot.cwd}`)
    return 'ask'
  })
  assert.equal(state.permissionMode, 'ask')
  state.setPermissionMode('full')
  assert.equal(state.permissionMode, 'full')

  state.applyProjectPermissionMode(
    'project-a',
    plainObject({ workingDirectory: '/elsewhere' }),
    'auto',
    {
      findPhiManifestForSession: () => ({ projectId: 'project-a' }),
      resolveSessionKeyAlias: (sessionKey) => `alias:${sessionKey}`,
      sessionPermissionModes: permissionModes,
      notifySessionChanged: () => {
        calls.push('notify')
      }
    }
  )
  assert.equal(state.permissionMode, 'auto')
  assert.equal(permissionModes.get('alias:fresh:/initial:0'), 'auto')
  assert.deepEqual(calls, ['resolve:fresh:/initial:0:undefined:/initial', 'notify'])

  state.applyProjectPermissionMode(
    'project-b',
    plainObject({ workingDirectory: '/elsewhere' }),
    'ask',
    {
      findPhiManifestForSession: () => ({ projectId: 'project-a' }),
      resolveSessionKeyAlias: (sessionKey) => sessionKey,
      sessionPermissionModes: permissionModes,
      notifySessionChanged: () => {
        calls.push('unexpected-notify')
      }
    }
  )
  assert.equal(state.permissionMode, 'auto')
  assert.doesNotMatch(calls.join(','), /unexpected/)
})

test('SessionState model request counters are monotonic and stale remembers cannot overwrite newer ones', () => {
  const state = createSessionState()
  const calls: string[] = []
  const newer = { providerId: 'provider-b', modelId: 'model-b' }
  const stale = { providerId: 'provider-c', modelId: 'model-c' }

  assert.equal(state.nextModelSelectionRequest(), 1)
  assert.equal(state.nextModelSelectionRequest(), 2)
  state.rememberModelSelection(2, newer, (model) => {
    calls.push(`persist:${model?.modelId ?? 'automatic'}`)
  })
  state.rememberModelSelection(1, stale, (model) => {
    calls.push(`stale:${model?.modelId ?? 'automatic'}`)
  })

  assert.deepEqual(calls, ['persist:model-b'])
  assert.equal(state.selectedModel, newer)
  assert.equal(state.lastRememberedModelSelectionRequest, 2)
})

test('SessionState session-switch request counter is monotonic', () => {
  const state = createSessionState()

  assert.equal(state.sessionSwitchRequest, 0)
  assert.equal(state.nextSessionSwitchRequest(), 1)
  assert.equal(state.nextSessionSwitchRequest(), 2)
  assert.equal(state.sessionSwitchRequest, 2)
})
