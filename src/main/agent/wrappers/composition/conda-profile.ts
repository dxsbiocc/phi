import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { delimiter, dirname, join, posix } from 'node:path'

import { parse as parseYaml } from 'yaml'

import { writeMambarc } from '../../envs'
import { getMicromambaPath } from '../../envs/paths'
import { writeLinuxMambarc, type RuntimeSettings } from '../../envs/runtime'
import { wslRuntimeDirectory, type WslRuntime } from '../../envs/wsl'
import { isRecord } from '../../../../shared/guards'
import { condaChannelMirrorsFromBaseUrl } from '../../../../shared/wrapperMirrorTypes'

/**
 * `-profile conda` on the bundled micromamba (runtime foundation §5, step 5.2).
 *
 * Each wrapper process declares `conda "${moduleDir}/environment.yml"`. Under the conda
 * profile Nextflow solves and creates those per-process environments itself, at run time.
 * That is the one intended exception to "clients install from a lock and never solve":
 * the specs belong to the vendored nf-core modules, not to Phi, and Nextflow owns their
 * cache. What Phi controls is which solver runs and where its state lives:
 *
 * - `conda.useMicromamba = true`, and the bundled micromamba is the only `micromamba`
 *   on PATH. Nextflow has no config key for the executable's path; it runs `micromamba`
 *   by name, both for `env create` and in each task's activation hook.
 * - `conda.cacheDir` is `<runtime root>/nextflow-conda`.
 * - micromamba is isolated from the user's conda exactly like Phi's own calls:
 *   `MAMBA_ROOT_PREFIX` is the runtime root, and `MAMBARC` names Phi's mambarc. Setting
 *   `MAMBARC` replaces micromamba's rc search (`micromamba config sources` then lists only
 *   that file; checked with micromamba 2.9.0), so `~/.condarc` and `~/.mambarc` are not
 *   read. Every inherited `CONDA_*` / `MAMBA_*` / `CONDARC` variable is dropped first.
 *
 * The settings go into an extra `-c` config generated per run, so no wrapper's own
 * `nextflow.config` changes.
 */

export const NEXTFLOW_CONDA_CACHE_DIR = 'nextflow-conda'

export interface CondaProfileSetup {
  /** Text of the extra `-c` config file. */
  config: string
  /** Variables to apply on top of the launch environment. */
  env: Record<string, string>
  cacheDir: string
  micromamba: string
}

export interface PreparedNextflowProfile {
  /** Complete environment for the Nextflow child. */
  env: Record<string, string>
  /** Extra Nextflow config for `-profile conda`; absent for every other profile. */
  config?: string
}

export function condaProfileSetup(
  runtimeRoot: string,
  micromamba: string = getMicromambaPath()
): CondaProfileSetup {
  const cacheDir = join(runtimeRoot, NEXTFLOW_CONDA_CACHE_DIR)
  return {
    config: renderCondaProfileConfig(cacheDir),
    env: {
      MAMBA_ROOT_PREFIX: runtimeRoot,
      MAMBARC: join(runtimeRoot, 'mambarc'),
      MAMBA_NO_BANNER: '1'
    },
    cacheDir,
    micromamba
  }
}

function readExistingMambarcProxy(rcPath: string): RuntimeSettings['proxy'] | undefined {
  if (!existsSync(rcPath)) return undefined
  try {
    const parsed: unknown = parseYaml(readFileSync(rcPath, 'utf8'))
    if (!isRecord(parsed) || !isRecord(parsed.proxy_servers)) return undefined
    const http =
      typeof parsed.proxy_servers.http === 'string' ? parsed.proxy_servers.http : undefined
    const https =
      typeof parsed.proxy_servers.https === 'string' ? parsed.proxy_servers.https : undefined
    return http || https ? { ...(http ? { http } : {}), ...(https ? { https } : {}) } : undefined
  } catch {
    return undefined
  }
}

/** Creates the cache directory and updates Phi's mambarc while preserving any existing proxy settings. */
export function prepareCondaProfile(
  setup: CondaProfileSetup,
  runtimeRoot: string,
  condaMirrorBaseUrl?: string
): void {
  mkdirSync(setup.cacheDir, { recursive: true })
  const channelMirrors = condaChannelMirrorsFromBaseUrl(condaMirrorBaseUrl)
  const proxy = readExistingMambarcProxy(join(runtimeRoot, 'mambarc'))
  writeMambarc(runtimeRoot, {
    ...(channelMirrors ? { channelMirrors } : {}),
    ...(proxy ? { proxy } : {})
  })
}

/**
 * Applies Phi-owned runtime setup for a local Nextflow profile. Both composition and
 * plan-based runners call this so `-profile conda` cannot drift between launch paths.
 */
export function prepareNextflowProfile(
  profile: string,
  runtimeRoot: string,
  env: Record<string, string>,
  micromamba?: string,
  wsl?: WslRuntime,
  condaMirrorBaseUrl?: string
): PreparedNextflowProfile {
  if (profile !== 'conda') return { env }
  if (wsl) return prepareWslCondaProfile(wsl, env, condaMirrorBaseUrl)
  const setup = condaProfileSetup(runtimeRoot, micromamba)
  prepareCondaProfile(setup, runtimeRoot, condaMirrorBaseUrl)
  return { env: withCondaProfileEnv(env, setup), config: setup.config }
}

function prepareWslCondaProfile(
  wsl: WslRuntime,
  env: Record<string, string>,
  condaMirrorBaseUrl?: string
): PreparedNextflowProfile {
  const channelMirrors = condaChannelMirrorsFromBaseUrl(condaMirrorBaseUrl)
  const wslDir = wslRuntimeDirectory(wsl)
  if (existsSync(wslDir)) {
    const proxy = readExistingMambarcProxy(join(wslDir, 'mambarc.linux-x64'))
    writeLinuxMambarc(wslDir, wsl.linuxRoot, {
      ...(channelMirrors ? { channelMirrors } : {}),
      ...(proxy ? { proxy } : {})
    })
  }
  const cacheDir = posix.join(wsl.linuxRoot, NEXTFLOW_CONDA_CACHE_DIR)
  const setup = {
    config: renderCondaProfileConfig(cacheDir),
    env: {
      MAMBA_ROOT_PREFIX: wsl.linuxRoot,
      MAMBARC: posix.join(wsl.linuxRoot, 'mambarc.linux-x64'),
      MAMBA_NO_BANNER: '1',
      NXF_HOME: posix.join(wsl.linuxRoot, 'nextflow')
    },
    cacheDir,
    micromamba: wsl.linuxMicromamba
  }
  return { env: withCondaProfileEnv(env, setup, true), config: setup.config }
}

export function renderCondaProfileConfig(cacheDir: string): string {
  return [
    '// Generated by Phi for -profile conda: per-process environments use the bundled',
    "// micromamba and Phi's runtime cache instead of the user's conda.",
    'conda {',
    '    useMicromamba = true',
    `    cacheDir = ${groovyString(cacheDir)}`,
    '}',
    ''
  ].join('\n')
}

/**
 * The launch environment for a conda-profile run: inherited conda / mamba variables
 * removed, the setup's variables applied, and the bundled micromamba's directory first
 * on PATH. Returns a new object.
 */
export function withCondaProfileEnv(
  env: Record<string, string>,
  setup: CondaProfileSetup,
  linuxPaths = false
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (isCondaVariable(name)) continue
    next[name] = value
  }
  const micromambaDir = linuxPaths ? posix.dirname(setup.micromamba) : dirname(setup.micromamba)
  const separator = linuxPaths ? ':' : delimiter
  const rest = (env.PATH ?? '').split(separator).filter((entry) => entry && entry !== micromambaDir)
  return { ...next, ...setup.env, PATH: [micromambaDir, ...rest].join(separator) }
}

function isCondaVariable(name: string): boolean {
  return (
    name.startsWith('CONDA_') ||
    name.startsWith('MAMBA_') ||
    name === 'CONDARC' ||
    name === 'MAMBARC' ||
    name === '_CE_CONDA' ||
    name === '_CE_M'
  )
}

function groovyString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}
