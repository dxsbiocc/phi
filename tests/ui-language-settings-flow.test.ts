import assert from 'node:assert/strict'
import test from 'node:test'
import type { PhiAppSettings, PhiAppSettingsPatch } from '../src/shared/appSettingsTypes'
import { createAppSettingsController } from '../src/renderer/src/lib/app-shell/useAppSettings'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'

function snapshot(
  uiLanguage: PhiAppSettings['uiLanguage'] = 'en',
  patch: PhiAppSettingsPatch = {}
): PhiAppSettings {
  return {
    uiLanguage,
    noProjectTaskFolder: '/workspace',
    allowExternalFileRead: false,
    preventSleepDuringRuns: false,
    nextActionSuggestionsEnabled: true,
    showCompatibleAgents: false,
    fileOpenConversationLayout: 'sidebar',
    ...patch
  }
}

interface SettingsHarness {
  load: () => () => void
  save: (patch: PhiAppSettingsPatch) => Promise<void>
  writes: Array<{
    patch: PhiAppSettingsPatch
    resolve: (value: PhiAppSettings) => void
    reject: (error: Error) => void
  }>
  resolveRead: (value: PhiAppSettings) => void
  errors: string[]
  saving: boolean[]
  published: PhiAppSettings[]
  visible: () => PhiAppSettings
  refreshedAgents: () => number
}

function harness(): SettingsHarness {
  const writes: Array<{
    patch: PhiAppSettingsPatch
    resolve: (value: PhiAppSettings) => void
    reject: (error: Error) => void
  }> = []
  const errors: string[] = []
  const saving: boolean[] = []
  const published: PhiAppSettings[] = []
  let refreshedAgents = 0
  let visible = snapshot()
  let resolveRead!: (value: PhiAppSettings) => void
  const read = new Promise<PhiAppSettings>((resolve) => {
    resolveRead = resolve
  })
  const controller = createAppSettingsController({
    initial: visible,
    readUiLanguage: getUiLanguage,
    api: {
      updateAppSettings: (patch: PhiAppSettingsPatch) =>
        new Promise<PhiAppSettings>((resolve, reject) => writes.push({ patch, resolve, reject })),
      getAppSettings: () => read
    },
    publish: (value) => {
      visible = value
      published.push(value)
      setUiLanguage(value.uiLanguage)
    },
    refreshPromptAgents: async () => {
      refreshedAgents++
    },
    setSaving: (value) => saving.push(value),
    notifyError: (_error, message) => errors.push(message)
  })
  return {
    ...controller,
    writes,
    resolveRead,
    errors,
    saving,
    published,
    visible: () => visible,
    refreshedAgents: () => refreshedAgents
  }
}

test.afterEach(() => setUiLanguage('en'))

test('language selection applies immediately and sends only the preference to persistence', async () => {
  const f = harness()
  const saved = f.save({ uiLanguage: 'zh-CN' })
  assert.equal(getUiLanguage(), 'zh-CN')
  assert.deepEqual(f.writes[0].patch, { uiLanguage: 'zh-CN' })
  f.writes[0].resolve(snapshot('zh-CN'))
  await saved
  assert.equal(getUiLanguage(), 'zh-CN')
  assert.equal(f.saving.at(-1), false)
})

test('a failed preference write restores the previous interface language', async () => {
  const f = harness()
  const saved = f.save({ uiLanguage: 'zh-CN' })
  f.writes[0].reject(new Error('settings write unavailable'))
  await saved
  assert.equal(getUiLanguage(), 'en')
  assert.deepEqual(f.errors, ['Could not save general settings'])
})

test('a stale failed save cannot undo a newer successful language selection', async () => {
  const f = harness()
  const first = f.save({ uiLanguage: 'zh-CN' })
  const second = f.save({ uiLanguage: 'en' })
  f.writes[1].resolve(snapshot('en'))
  await second
  f.writes[0].reject(new Error('late failure'))
  await first
  assert.equal(getUiLanguage(), 'en')
  assert.deepEqual(f.errors, [])
  assert.equal(f.saving.at(-1), false)
})

test('a late startup settings read cannot overwrite the user selection', async () => {
  const f = harness()
  const dispose = f.load()
  const saved = f.save({ uiLanguage: 'zh-CN' })
  f.writes[0].resolve(snapshot('zh-CN'))
  await saved
  f.resolveRead(snapshot('en'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(getUiLanguage(), 'zh-CN')
  dispose()
})

test('failure of a concurrent field save cannot revert an already-confirmed other field', async () => {
  const f = harness()
  const first = f.save({ preventSleepDuringRuns: true })
  const second = f.save({ allowExternalFileRead: true })
  f.writes[0].resolve(snapshot('en', { preventSleepDuringRuns: true }))
  await first
  assert.equal(f.visible().allowExternalFileRead, true)
  f.writes[1].reject(new Error('permission write failed'))
  await second
  assert.equal(f.visible().preventSleepDuringRuns, true)
  assert.equal(f.visible().allowExternalFileRead, false)
  assert.equal(f.errors.length, 1)
})

test('a last failed write preserves still-pending earlier fields until their own result', async () => {
  const f = harness()
  const first = f.save({ preventSleepDuringRuns: true })
  const second = f.save({ allowExternalFileRead: true })
  f.writes[1].reject(new Error('permission write failed'))
  await second
  assert.equal(f.visible().preventSleepDuringRuns, true)
  assert.equal(f.visible().allowExternalFileRead, false)
  assert.equal(f.saving.at(-1), true)
  f.writes[0].reject(new Error('late sleep write failure'))
  await first
  assert.equal(f.visible().preventSleepDuringRuns, false)
  assert.equal(f.saving.at(-1), false)
})

test('newest authoritative disjoint snapshot updates compatible-agent list even after superseding an earlier response', async () => {
  const f = harness()
  const first = f.save({ showCompatibleAgents: true })
  const second = f.save({ fileOpenConversationLayout: 'tab' })
  assert.equal(f.refreshedAgents(), 0)
  f.writes[1].resolve(
    snapshot('en', { showCompatibleAgents: true, fileOpenConversationLayout: 'tab' })
  )
  await second
  f.writes[0].resolve(snapshot('en', { showCompatibleAgents: true }))
  await first
  assert.equal(f.refreshedAgents(), 1)
  assert.equal(f.visible().fileOpenConversationLayout, 'tab')
  assert.equal(f.visible().showCompatibleAgents, true)
})

test('a pending user selection overlays the startup snapshot; failure restores actual loaded settings', async () => {
  const f = harness()
  const dispose = f.load()
  const saved = f.save({ uiLanguage: 'zh-CN' })
  f.resolveRead(snapshot('en', { noProjectTaskFolder: '/real/project' }))
  await Promise.resolve()
  assert.equal(f.visible().noProjectTaskFolder, '/real/project')
  assert.equal(getUiLanguage(), 'zh-CN')
  f.writes[0].reject(new Error('preference failed'))
  await saved
  assert.equal(f.visible().noProjectTaskFolder, '/real/project')
  assert.equal(getUiLanguage(), 'en')
  dispose()
})

test('confirming an unchanged optimistic value does not publish another settings snapshot', async () => {
  const f = harness()
  const saved = f.save({ uiLanguage: 'zh-CN' })
  f.writes[0].resolve(snapshot('zh-CN'))
  await saved
  assert.equal(f.published.length, 1)
})

test('a disposed startup read cannot mutate the shell', async () => {
  const f = harness()
  const dispose = f.load()
  dispose()
  f.resolveRead(snapshot('zh-CN'))
  await Promise.resolve()
  assert.equal(f.published.length, 0)
  assert.equal(getUiLanguage(), 'en')
})

test('a failed new selection restores the preference received from another window', async () => {
  const f = harness()
  setUiLanguage('zh-CN')
  const saving = f.save({ uiLanguage: 'en' })
  assert.equal(getUiLanguage(), 'en')
  f.writes[0].reject(new Error('preference failed'))
  await saving
  assert.equal(getUiLanguage(), 'zh-CN')
})
