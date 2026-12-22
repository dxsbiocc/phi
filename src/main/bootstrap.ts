import './agent-env'
import { app, dialog } from 'electron'
import { configureMainProcessRuntimeChannel } from './runtime-channel'
import { writeAppLog } from './agent/app-logger'
import { readAppUiLanguage } from './agent/app-settings'
import { redactSensitiveText } from './agent/redaction'
import { nativeUiCopy } from './native-ui-copy'
import { DEFAULT_UI_LANGUAGE, systemUiLanguage, type UiLanguage } from '../shared/uiLanguage'

function startupLanguage(): UiLanguage {
  let fallback = DEFAULT_UI_LANGUAGE
  try {
    fallback = systemUiLanguage(app.getPreferredSystemLanguages())
  } catch {
    // System preferences may be unavailable during startup failure.
  }
  return readAppUiLanguage(fallback)
}

function startupDiagnostic(error: unknown): string {
  try {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    return redactSensitiveText(detail).slice(0, 500)
  } catch {
    return 'Could not read the startup error'
  }
}

async function reportStartupFailure(
  event: 'bootstrap_load_failed' | 'bootstrap_initialization_failed',
  error: unknown,
  stop: () => void
): Promise<void> {
  const diagnostic = startupDiagnostic(error)
  writeAppLog({ level: 'error', event, metadata: { error: diagnostic } })
  console.error(`[Phi] ${event}: ${diagnostic}`)
  try {
    await app.whenReady()
    const copy = nativeUiCopy(startupLanguage())
    await dialog.showMessageBox({
      title: 'Phi',
      type: 'error',
      message: copy.launchFailed,
      detail: copy.launchRecovery,
      buttons: [copy.close],
      noLink: true
    })
  } catch {
    console.error('[Phi] Could not show the startup dialog')
  } finally {
    stop()
  }
}

// Compatibility boundary: Electron derives userData and macOS "Phi Safe Storage" from this name.
app.setName('Phi')
const { hasSingleInstanceLock } = configureMainProcessRuntimeChannel(app, {
  quitOnLockFailure: false
})

if (!hasSingleInstanceLock) {
  // Exit before evaluating `./index` so a second instance never runs top-level side effects.
  app.exit(0)
} else {
  try {
    // The packaged entry must finish evaluating before Electron emits ready.
    // Wait for pre-ready registration in the main module, then observe startup separately.
    const { startup, stopAfterStartupFailure } = await import('./index')
    void startup.catch((error: unknown) =>
      reportStartupFailure('bootstrap_initialization_failed', error, stopAfterStartupFailure)
    )
  } catch (error) {
    void reportStartupFailure('bootstrap_load_failed', error, () => app.exit(1))
  }
}
