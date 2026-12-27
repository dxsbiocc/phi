import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from 'node:fs'
import { dirname, join } from 'node:path'

import semver from 'semver'

import { getPhiAgentDir } from '../runtime-paths'

import { isRecord } from '../../../shared/guards'
export interface InstalledMcpState {
  version: string
  installedAt: string
}

export interface McpPackagesRegistry {
  version: 1
  packages: Record<string, InstalledMcpState>
}

export function mcpPackagesRegistryPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'packages', 'mcp-packages.json')
}

export function mcpPackagesDir(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'packages', 'mcp')
}

export function mcpVersionDir(id: string, version: string, agentDir = getPhiAgentDir()): string {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) throw new Error(`invalid MCP package id '${id}'`)
  if (!semver.valid(version)) throw new Error(`invalid MCP package version '${version}'`)
  return join(mcpPackagesDir(agentDir), id, version)
}

const mcpPackagesRegistryCache = new Map<
  string,
  {
    dev: number
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
    registry: McpPackagesRegistry
  }
>()

export function readMcpPackagesRegistry(agentDir = getPhiAgentDir()): McpPackagesRegistry {
  const file = mcpPackagesRegistryPath(agentDir)
  let stat: Stats
  try {
    stat = lstatSync(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      mcpPackagesRegistryCache.delete(file)
      return { version: 1, packages: {} }
    }
    throw error
  }
  const cached = mcpPackagesRegistryCache.get(file)
  if (
    cached &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    return structuredClone(cached.registry)
  }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      mcpPackagesRegistryCache.delete(file)
      return { version: 1, packages: {} }
    }
    if (error instanceof SyntaxError) throw new Error(`invalid MCP package registry JSON: ${file}`)
    throw error
  }
  if (!isMcpPackagesRegistry(value)) throw new Error(`invalid MCP package registry: ${file}`)
  mcpPackagesRegistryCache.set(file, {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    registry: value
  })
  return structuredClone(value)
}

export function writeMcpPackagesRegistry(
  registry: McpPackagesRegistry,
  agentDir = getPhiAgentDir()
): void {
  if (!isMcpPackagesRegistry(registry)) {
    throw new Error('refusing to write an invalid MCP package registry')
  }
  const target = mcpPackagesRegistryPath(agentDir)
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const temporary = join(
    parent,
    `.mcp-packages.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  )
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    renameSync(temporary, target)
    mcpPackagesRegistryCache.delete(target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file may not exist if the initial write failed.
    }
    throw error
  }
}

export function listActiveMcpPackages(
  agentDir = getPhiAgentDir()
): Array<{ id: string; version: string; dir: string }> {
  return Object.entries(readMcpPackagesRegistry(agentDir).packages)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([id, entry]) => {
      const dir = mcpVersionDir(id, entry.version, agentDir)
      return existsSync(join(dir, 'phi-package.yaml')) ? [{ id, version: entry.version, dir }] : []
    })
}

function isMcpPackagesRegistry(value: unknown): value is McpPackagesRegistry {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.packages)) return false
  return Object.entries(value.packages).every(
    ([id, entry]) =>
      /^[a-z][a-z0-9-]{1,63}$/.test(id) &&
      isRecord(entry) &&
      typeof entry.version === 'string' &&
      semver.valid(entry.version) !== null &&
      typeof entry.installedAt === 'string' &&
      Number.isFinite(Date.parse(entry.installedAt))
  )
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined
}
