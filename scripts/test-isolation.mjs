/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { mkdirSync } from 'node:fs'
import path from 'node:path'

// Pass host execution infrastructure, not the developer's API keys, proxy
// credentials, auth-broker bindings, SSH agent sockets or SDK configuration.
// Deliberate fixture credentials belong in the individual test's child env.
const HOST_ENV = new Set([
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'OS',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'NUMBER_OF_PROCESSORS',
  'USER',
  'LOGNAME',
  'USERNAME',
  'USERDOMAIN',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'TZ',
  'TERM',
  'COLORTERM',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'CI',
  'NODE_ENV',
  'BUN_INSTALL',
  'PHI_BUN_PATH'
])

// Explicit, non-secret test inputs already supported by the suites. Do not
// enable them implicitly (nor set PHI_OFFLINE to silently skip integrations).
const TEST_ENV = new Set([
  'PHI_RUNTIME_INTEGRATION',
  'PHI_OFFLINE',
  'PHI_BUN_BOOTSTRAP_INTEGRATION',
  'PHI_BUN_BOOTSTRAP_ARCHIVE',
  'PHI_TEST_MANAGED_PYTHON',
  'PHI_TEST_MANAGED_UV',
  'PHI_COMPILED_KERNEL_EXECUTABLE',
  'PHI_WIRE_BASELINE',
  'PHI_WIRE_EVIDENCE'
])

/** A disposable local regression profile, not an operating-system network sandbox. */
export function isolatedTestEnvironment(root, source = process.env, platform = process.platform) {
  const keys = Object.keys(source)
  // Unlike ordinary fixture inputs, this opt-in explicitly carries the real
  // current OS user's password. Fail closed rather than forward it to every
  // test process or silently skip an explicitly requested password test.
  if (
    keys.some((key) =>
      platform === 'win32'
        ? key.toUpperCase() === 'PHI_SSH_BOOTSTRAP_E2E_PASSWORD'
        : key === 'PHI_SSH_BOOTSTRAP_E2E_PASSWORD'
    )
  ) {
    throw new Error(
      'The shared test gate does not forward PHI_SSH_BOOTSTRAP_E2E_PASSWORD; run the dedicated local SSH test separately.'
    )
  }

  const allowed = new Set([...HOST_ENV, ...TEST_ENV])
  const windowsAllowed = new Set([...allowed].map((key) => key.toLowerCase()))
  const env = {}
  // Inspect names first; never evaluate a disallowed entry's value.
  for (const key of keys) {
    if (!(platform === 'win32' ? windowsAllowed.has(key.toLowerCase()) : allowed.has(key))) continue
    const value = source[key]
    if (value !== undefined) env[key] = value
  }

  const home = path.join(root, 'home')
  const temp = path.join(root, 'tmp')
  const config = path.join(home, '.config')
  const cache = path.join(home, '.cache')
  const data = path.join(home, '.local', 'share')
  const state = path.join(home, '.local', 'state')
  const runtime = path.join(root, 'runtime')
  const appData = path.join(home, 'AppData', 'Roaming')
  const localAppData = path.join(home, 'AppData', 'Local')
  for (const directory of [
    home,
    temp,
    config,
    cache,
    data,
    state,
    runtime,
    appData,
    localAppData
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }

  // The existing test-loader creates a per-process PI_CODING_AGENT_DIR below
  // this temp root. A caller's real override is intentionally not inherited.
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    GIT_CONFIG_NOSYSTEM: '1'
  })
  if (platform === 'win32') {
    const drive = path.win32.parse(home).root.slice(0, -1)
    env.HOMEDRIVE = drive
    env.HOMEPATH = home.slice(drive.length)
  }
  return env
}
