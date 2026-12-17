import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import yaml from 'js-yaml'

import type { RegistryPackageEntry } from '../../src/main/agent/packages/installer-types'
import {
  extractUseAvoidClauses,
  extractWrapperRoutingMetadata
} from '../../src/main/agent/wrappers/packages/routing-metadata'

export function readYamlSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = yaml.load(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export function readSkillFrontmatter(filePath: string): Record<string, unknown> {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!match) return {}
    const parsed = yaml.load(match[1]!)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function walkWrapperYamls(dir: string, acc: string[] = []): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return acc
  }
  for (const name of entries) {
    if (name.startsWith('.') || name === 'tests' || name === 'node_modules') continue
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      const candidate = join(full, 'wrapper', 'wrapper.yaml')
      try {
        if (statSync(candidate).isFile()) {
          acc.push(candidate)
          continue
        }
      } catch {
        // descend
      }
      walkWrapperYamls(full, acc)
    }
  }
  return acc
}

export function loadRealCatalog(root: string): {
  packages: RegistryPackageEntry[]
  counts: Record<string, number>
} {
  const packages: RegistryPackageEntry[] = []
  const counts: Record<string, number> = {
    plugin: 0,
    skill: 0,
    mcp: 0,
    module: 0,
    subworkflow: 0,
    workflow: 0
  }

  const pluginsDir = join(root, 'plugins')
  for (const dir of readdirSync(pluginsDir).filter((d) => !d.startsWith('.'))) {
    const pluginRoot = join(pluginsDir, dir)
    const doc = readYamlSafe(join(pluginRoot, 'phi-package.yaml'))
    if (!doc) continue
    counts.plugin += 1
    const summary = String(doc.summary ?? '').trim()
    const clauses = extractUseAvoidClauses(summary)
    const comps =
      doc.components && typeof doc.components === 'object'
        ? (doc.components as { agents?: string[]; skills?: string[] })
        : undefined
    const firstAgent = comps?.agents?.[0]
    const entry = firstAgent ? basename(firstAgent).replace(/\.md$/i, '').trim() : undefined
    const aliases = [
      ...(typeof doc.toolPrefix === 'string' && doc.toolPrefix ? [doc.toolPrefix] : []),
      ...(comps?.skills ?? []).map((sk) => basename(sk).trim()).filter(Boolean)
    ]
    packages.push({
      type: 'plugin',
      id: String(doc.id ?? dir),
      version: String(doc.version ?? '1.0.0'),
      title: String(doc.title ?? dir),
      summary,
      category: typeof doc.category === 'string' ? doc.category : undefined,
      ...(entry ? { entry } : {}),
      ...(aliases.length > 0 ? { aliases: [...new Set(aliases)] } : {}),
      ...clauses,
      sha256: '0'.repeat(64),
      size: 1024,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  const skillsDir = join(root, 'skills')
  for (const dir of readdirSync(skillsDir).filter((d) => !d.startsWith('.'))) {
    const skillRoot = join(skillsDir, dir)
    const pkgYaml = readYamlSafe(join(skillRoot, 'phi-package.yaml'))
    const fm = readSkillFrontmatter(join(skillRoot, 'SKILL.md'))
    const rawSummary = String(pkgYaml?.summary ?? fm.description ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300)
    const clauses = extractUseAvoidClauses(rawSummary)
    const phi = fm.phi && typeof fm.phi === 'object' ? (fm.phi as Record<string, unknown>) : {}
    const attachTo = Array.isArray(phi.attachTo)
      ? phi.attachTo.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined
    counts.skill += 1
    packages.push({
      type: 'skill',
      id: String(pkgYaml?.id ?? fm.name ?? dir),
      version: String(pkgYaml?.version ?? '1.0.0'),
      title: String(pkgYaml?.title ?? fm.name ?? dir).slice(0, 80),
      summary: rawSummary,
      ...(attachTo && attachTo.length > 0 ? { attachTo } : {}),
      ...clauses,
      sha256: '0'.repeat(64),
      size: 512,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  const connectorsDir = join(root, 'connectors')
  for (const dir of readdirSync(connectorsDir).filter((d) => !d.startsWith('.'))) {
    const mcpRoot = join(connectorsDir, dir)
    const doc = readYamlSafe(join(mcpRoot, 'phi-package.yaml'))
    if (!doc) continue
    counts.mcp += 1
    const summary = String(doc.summary ?? '').trim()
    const clauses = extractUseAvoidClauses(summary)
    const conn =
      doc.connector && typeof doc.connector === 'object'
        ? (doc.connector as Record<string, unknown>)
        : {}
    const authRequired =
      conn.transport === 'http' && (conn.auth === 'oauth' || conn.auth === 'header')
    const authKind =
      conn.auth === 'oauth' ? 'oauth' : conn.auth === 'header' ? 'api-key' : undefined
    packages.push({
      type: 'mcp',
      id: String(doc.id ?? dir),
      version: String(doc.version ?? '1.0.0'),
      title: String(doc.title ?? dir),
      summary,
      authRequired,
      ...(authKind ? { authKind } : {}),
      ...(typeof conn.url === 'string' && conn.url.startsWith('https://')
        ? { authUrl: conn.url }
        : {}),
      ...clauses,
      sha256: '0'.repeat(64),
      size: 512,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  for (const kindDir of ['modules', 'subworkflows', 'workflows'] as const) {
    const kindKey =
      kindDir === 'modules' ? 'module' : kindDir === 'subworkflows' ? 'subworkflow' : 'workflow'
    const base = join(root, 'wrappers', kindDir)
    for (const ymlPath of walkWrapperYamls(base)) {
      const doc = readYamlSafe(ymlPath)
      if (!doc) continue
      const componentDir = dirname(dirname(ymlPath))
      const rel = relative(base, ymlPath).replace(/\/wrapper\/wrapper\.yaml$/, '')
      const rawId = typeof doc.id === 'string' && doc.id.trim() ? doc.id.trim() : rel
      const pkgId = `${kindKey}-${rawId
        .replace(/^nf-core\/(modules|subworkflows|workflows)\//, 'nf-core-')
        .replace(/^local\/(modules|subworkflows|workflows)\//, 'local-')
        .replace(/[/_]+/g, '-')}`
      const summary = String(doc.summary ?? '').trim()
      const files = new Map<string, Buffer>()
      files.set(`${rel}/wrapper/wrapper.yaml`, readFileSync(ymlPath))
      const metaYmlPath = join(componentDir, 'meta.yml')
      const metaYamlPath = join(componentDir, 'meta.yaml')
      if (existsSync(metaYmlPath)) files.set(`${rel}/meta.yml`, readFileSync(metaYmlPath))
      else if (existsSync(metaYamlPath)) files.set(`${rel}/meta.yaml`, readFileSync(metaYamlPath))
      counts[kindKey] += 1
      const routing = extractWrapperRoutingMetadata({
        id: pkgId,
        summary,
        kind: kindKey,
        root: rel,
        files,
        dependsOn: []
      })
      packages.push({
        type: 'wrapper',
        id: pkgId,
        version: '1.0.0',
        title: String(doc.name ?? rawId),
        summary,
        category: kindDir,
        ...routing,
        sha256: '0'.repeat(64),
        size: 1024,
        archive: `${pkgId}.tar.gz`
      } as RegistryPackageEntry)
    }
  }

  return { packages, counts }
}
