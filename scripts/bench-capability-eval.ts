/**
 * Real-Catalog Request-Boundary Token, Stage-Disambiguation & Holdout Evaluation.
 *
 * Scans the real `phi-packages` repository (plugins, skills, connectors, modules,
 * subworkflows, workflows) with build-time structured routing metadata and measures:
 *   1. CapabilityIndexStore disk compression & cold/warm/hot load latency
 *   2. Real `@oh-my-pi/pi-natives` token counts (O200kBase, DeepSeekV3, Qwen3)
 *      at the model request boundary (`systemPrompt` + `liveResourceBlock` + `tools` JSON)
 *      comparing Baseline A vs Current across macOS/Linux Local, Windows Native,
 *      Windows+WSL2, and SSH Remote (verifying `RpcPromptPolicy <= 512 KB`)
 *   3. Full §4.3 stage-disambiguation control table across BOTH active `capability_search`
 *      (including 2-step `kind:shortName -> detail`) AND L1 `discoverTaskCapabilities`
 *      (verifying `<= 1,200` char budget)
 *   4. Independent 72-query real-catalog holdout benchmark (60 single-step module queries
 *      for one-sided 95% UCB over-scope check `<= 5%` + 12 stage-confusable queries for
 *      stage Hit@3 `>= 90%`) and hot-cache latency (`p95 < 2.0 ms`).
 */

import { countNativeTokens } from '../src/main/agent/engine/tokenizer'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { performance } from 'node:perf_hooks'
import yaml from 'js-yaml'

import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import {
  liveResourceBlock,
  toCatalogEntriesFromSnapshot
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import {
  DIRECT_NATIVE_MCP_THRESHOLD,
  projectCatalogPackagesForGroupedBlock,
  renderGroupedCapabilitiesBlock
} from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import { discoverTaskCapabilities } from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import { resolveExecutionProfile } from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import {
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt
} from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import {
  RPC_PROMPT_POLICY_MAX_BYTES,
  rpcPromptPolicy
} from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import {
  extractUseAvoidClauses,
  invalidateCapabilityIndex,
  loadOrBuildCapabilityIndex
} from '../src/main/agent/packages/capability-index-store'
import { formatCapabilitySearchResultForModel } from '../src/main/agent/packages/capability-search-state'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'
import { rankWrapperEntries } from '../src/main/agent/wrappers/composition/search'
import { extractWrapperRoutingMetadata } from '../src/main/agent/wrappers/packages/routing-metadata'

const PHI_PACKAGES_ROOT =
  process.env.PHI_PACKAGES_ROOT || '/Users/dengxsh/Downloads/Work/App/phi-packages/resources'

function readYamlSafe(filePath: string): Record<string, unknown> | undefined {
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

function readSkillFrontmatter(filePath: string): Record<string, unknown> {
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

function walkWrapperYamls(dir: string, acc: string[] = []): string[] {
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

function loadRealCatalog(root: string): {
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

interface TokenTriple {
  o200k: number
  deepseek: number
  qwen3: number
}

function measureTokens(text: string): TokenTriple {
  return {
    o200k: countNativeTokens(text, 'O200kBase'),
    deepseek: countNativeTokens(text, 'DeepSeekV3'),
    qwen3: countNativeTokens(text, 'Qwen3')
  }
}

function buildRepresentativeToolsSchemaJson(options: {
  specialists: ReadonlyArray<{ name: string; description: string }>
  mcpTools: ReadonlyArray<{ name: string; active: boolean; server: string; tool: string }>
  includeActivateTool: boolean
  baselineAllMcpActive: boolean
}): string {
  const capTools = buildCapabilityTools(async () => ({ candidates: [] }), {
    runtimeSessionId: 'bench-tools'
  }).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))

  const coreTools = [
    {
      name: 'bash',
      description: 'Execute a shell command in the workspace.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: { command: { type: 'string' }, timeout: { type: 'number' } }
      }
    },
    {
      name: 'read',
      description: 'Read file or internal skill:// / artifact:// resource.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer' },
          limit: { type: 'integer' }
        }
      }
    },
    {
      name: 'write',
      description: 'Write content to a file.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string' } }
      }
    },
    {
      name: 'Wrapper',
      description:
        'Delegate Nextflow module, subworkflow, or workflow contract inspection and execution to the Wrapper specialist.',
      parameters: {
        type: 'object',
        required: ['task'],
        properties: { task: { type: 'string' }, background: { type: 'boolean' } }
      }
    }
  ]

  const specialistTools = options.specialists.map((sp) => ({
    name: sp.name,
    description: sp.description,
    parameters: {
      type: 'object',
      required: ['task'],
      properties: { task: { type: 'string' }, background: { type: 'boolean' } }
    }
  }))

  const activeMcpSchemas = options.mcpTools
    .filter((m) => (options.baselineAllMcpActive ? true : m.active))
    .map((m) => ({
      name: m.name,
      description: `Invoke ${m.tool} on MCP connector ${m.server} for structured biomedical query and retrieval.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Primary query, identifier, or filter expression' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum records' },
          format: { type: 'string', enum: ['json', 'summary'], description: 'Response format' }
        }
      }
    }))

  const activateTool = options.includeActivateTool
    ? [
        {
          name: 'capability_activate',
          description: 'Activate deferred MCP servers and expose their native tools in session.',
          parameters: {
            type: 'object',
            required: ['servers'],
            properties: { servers: { type: 'array', items: { type: 'string' } } }
          }
        }
      ]
    : []

  return JSON.stringify([
    ...coreTools,
    ...capTools,
    ...activateTool,
    ...specialistTools,
    ...activeMcpSchemas
  ])
}

async function main(): Promise<void> {
  const tLoadStart = performance.now()
  const { packages, counts } = loadRealCatalog(PHI_PACKAGES_ROOT)
  const tLoadMs = performance.now() - tLoadStart

  console.log('=== 1. 真实 phi-packages 目录与结构化路由元数据统计 ===')
  console.log(`来源: ${PHI_PACKAGES_ROOT}`)
  console.log(
    `总计: ${packages.length} 包 | plugin=${counts.plugin}, skill=${counts.skill}, mcp=${counts.mcp}, wrapper=${counts.module + counts.subworkflow + counts.workflow} (module=${counts.module}, subworkflow=${counts.subworkflow}, workflow=${counts.workflow}) | 构建期提取耗时=${tLoadMs.toFixed(1)}ms`
  )

  const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-capability-eval-'))
  try {
    const cacheDir = join(tempAgentDir, 'cache')
    const websiteRoot = join(cacheDir, 'registries', 'phi-packages-website')
    const gen = '1'.repeat(64)
    mkdirSync(join(websiteRoot, 'generations', gen), { recursive: true })
    const domainPkgs = packages.filter((p) => p.type !== 'wrapper')
    const rawAllJson = JSON.stringify({ packages })
    const rawDomainJson = JSON.stringify({ packages: domainPkgs })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen })
    )
    writeFileSync(
      join(websiteRoot, 'generations', gen, 'index.json'),
      JSON.stringify({ schemaVersion: 1, packages })
    )

    const tCold0 = performance.now()
    const coldSnap = loadOrBuildCapabilityIndex(tempAgentDir)
    const tColdMs = performance.now() - tCold0

    invalidateCapabilityIndex(tempAgentDir)
    const tWarm0 = performance.now()
    const warmSnap = loadOrBuildCapabilityIndex(tempAgentDir)
    const tWarmMs = performance.now() - tWarm0

    const tHot0 = performance.now()
    const hotSnap = loadOrBuildCapabilityIndex(tempAgentDir)
    const tHotMs = performance.now() - tHot0

    const indexJsonBytes = statSync(join(cacheDir, 'capabilities', 'index.json')).size
    const metaJsonBytes = statSync(join(cacheDir, 'capabilities', 'metadata.json')).size
    const domainEntries = coldSnap.entries.filter((e) => e.type !== 'wrapper')
    const domainIndexBytes = Buffer.byteLength(JSON.stringify(domainEntries), 'utf8')

    console.log('\n=== 2. CapabilityIndexStore 落盘体积与冷/温/热加载耗时 ===')
    console.log(
      `全量目录 (${packages.length} 包): 原始 JSON=${Buffer.byteLength(rawAllJson, 'utf8')} B -> index.json=${indexJsonBytes} B (+ metadata.json=${metaJsonBytes} B) | 缩减=${((1 - indexJsonBytes / Buffer.byteLength(rawAllJson, 'utf8')) * 100).toFixed(1)}%`
    )
    console.log(
      `领域包 (${domainPkgs.length} 包, plugin+skill+mcp): 原始 JSON=${Buffer.byteLength(rawDomainJson, 'utf8')} B -> 轻量索引=${domainIndexBytes} B`
    )
    console.log(
      `加载耗时: 冷构建=${tColdMs.toFixed(1)}ms | 温启动读盘=${tWarmMs.toFixed(1)}ms (fromDisk=${warmSnap.fromDiskCache}) | 热内存命中=${tHotMs.toFixed(3)}ms (fromMemory=${hotSnap.fromMemoryCache})`
    )

    // === 3. 模型请求边界真实 Token 对比 (@oh-my-pi/pi-natives: O200kBase / DeepSeekV3 / Qwen3) ===
    const installedPlugins = packages.filter((p) => p.type === 'plugin').slice(0, 6)
    const specialists = installedPlugins.map((p) => ({
      name: p.entry || p.title.replace(/[^a-zA-Z0-9]/g, '') || p.id,
      description: p.summary,
      delegation: `Delegate ${p.title} analysis and interpretation tasks to this specialist.`,
      tools: ['bash', 'read', 'write'],
      skills: [] as string[],
      visibility: 'entry' as const,
      warnings: [] as string[],
      filePath: `/tmp/${p.id}.md`,
      source: 'phi' as const,
      systemPrompt: 'specialist prompt',
      invocation: 'tool' as const,
      origin: 'plugin' as const,
      pluginId: p.id
    }))
    const installedSkills = packages.filter((p) => p.type === 'skill').slice(0, 8)
    const installedModules = packages.filter((p) => p.wrapperKind === 'module').slice(0, 21)
    const installedWorkflows = packages.filter((p) => p.wrapperKind === 'workflow').slice(0, 3)
    const allInstalledWrappers = [...installedModules, ...installedWorkflows]
    const mcpServers = packages.filter((p) => p.type === 'mcp').slice(0, 6)
    const mcpTools = mcpServers.flatMap((s, serverIdx) =>
      Array.from({ length: 6 }, (_, i) => ({
        name: `mcp__${s.id.replace(/-/g, '_')}__tool_${i + 1}`,
        active: serverIdx < 2, // 12 active tools (<= DIRECT_NATIVE_MCP_THRESHOLD), 24 deferred tools
        server: s.id,
        tool: `tool_${i + 1}`,
        serverSummary: s.summary,
        executionLocality: s.executionLocality
      }))
    )

    const fakeLoader = {
      getSkills: () => ({
        skills: installedSkills.map((s) => ({
          name: s.id,
          description: s.summary,
          filePath: `/tmp/${s.id}/SKILL.md`,
          disableModelInvocation: false
        }))
      }),
      getAgentsFiles: () => ({ agentsFiles: [] })
    } as unknown as Parameters<typeof liveResourceBlock>[0]

    const fullCatalogSnap = buildCapabilityCatalogSnapshot(tempAgentDir)
    const snapshot = {
      personaMarkdown: '',
      phiAgents: specialists,
      skills: installedSkills.map((s) => ({
        name: s.id,
        description: s.summary,
        filePath: `/tmp/${s.id}/SKILL.md`,
        disableModelInvocation: false
      })),
      capabilityCatalog: {
        generation: fullCatalogSnap.generation,
        installedWrappers: allInstalledWrappers.map((w) => ({
          id: w.id,
          title: w.title,
          summary: w.summary,
          wrapperKind: w.wrapperKind,
          tools: w.tools,
          platforms: w.platforms,
          executionLocality: w.executionLocality
        })),
        catalogPackages: fullCatalogSnap.catalogPackages,
        installedPluginIds: installedPlugins.map((p) => p.id)
      }
    } as unknown as Parameters<typeof liveResourceBlock>[1]

    interface BoundaryRow {
      label: string
      promptBytes: number
      l0Bytes: number
      toolsBytes: number
      l0Tokens: TokenTriple
      promptTokens: TokenTriple
      toolsTokens: TokenTriple
      totalTokens: TokenTriple
      hasWorkflows: boolean
      extraNote?: string
    }

    const measureBoundary = (
      label: string,
      layout: 'legacy' | 'grouped',
      profile?: ReturnType<typeof resolveExecutionProfile>,
      isSshRemote = false
    ): BoundaryRow => {
      let baseBlocks: string[]
      let liveText: string
      let extraNote: string | undefined

      if (isSshRemote) {
        const sshCatalogPackages = fullCatalogSnap.catalogPackages
          .filter((p) => p.type !== 'wrapper' || p.wrapperKind === 'workflow')
          .slice(0, 256)
          .map((p) => ({
            id: p.id,
            type: p.type as 'wrapper' | 'skill' | 'mcp' | 'plugin',
            title: p.title,
            summary: p.summary,
            ...(p.tags ? { tags: p.tags.slice(0, 8) } : {}),
            ...(p.aliases ? { aliases: p.aliases.slice(0, 8) } : {}),
            ...(p.tools ? { tools: p.tools.slice(0, 8) } : {})
          }))
        const validatedPolicy = rpcPromptPolicy({
          schema: 1,
          nonce: 'bench-nonce-1',
          phiSessionId: 'phi-ssh-bench',
          projectId: 'proj-ssh-bench',
          projectRoot: '/data/work/project',
          contextRoot: '/data/work/project',
          hostAlias: 'gpu-cluster',
          generation: 1,
          workMode: 'direct',
          contextFiles: [],
          capabilities: {
            wrappers: allInstalledWrappers.map((w) => ({
              id: w.id,
              title: w.title.slice(0, 80),
              summary: w.summary.slice(0, 160),
              ...(w.tools ? { tools: w.tools.slice(0, 8) } : {})
            })),
            skills: installedSkills.map((s) => ({
              name: s.id,
              description: s.summary.slice(0, 160)
            })),
            specialists: specialists.map((sp) => ({
              name: sp.name,
              description: sp.description.slice(0, 160),
              delegation: sp.delegation.slice(0, 160)
            })),
            catalogPackages: sshCatalogPackages
          }
        })
        const policyBytes = Buffer.byteLength(JSON.stringify(validatedPolicy), 'utf8')
        extraNote = `RpcPromptPolicy=${policyBytes} B / ${RPC_PROMPT_POLICY_MAX_BYTES} B (${((policyBytes / RPC_PROMPT_POLICY_MAX_BYTES) * 100).toFixed(1)}%), pkgs=${sshCatalogPackages.length}`
        baseBlocks = buildPhiRemoteProjectSystemPrompt(
          ['BASE_DEFAULT_PROMPT'],
          '/Users/local/anchor',
          '/data/work/project',
          { workMode: 'direct' }
        )
        liveText = renderGroupedCapabilitiesBlock({
          executionProfile: profile,
          installedPlugins: validatedPolicy.capabilities?.specialists,
          installedSkills: validatedPolicy.capabilities?.skills,
          mcpTools: mcpTools.filter((m) => m.executionLocality !== 'desktop_host_bound'),
          installedWorkflows: validatedPolicy.capabilities?.wrappers,
          ...projectCatalogPackagesForGroupedBlock(sshCatalogPackages)
        })
      } else {
        baseBlocks = buildPhiMainSystemPrompt(['BASE_DEFAULT_PROMPT'], {
          workMode: 'direct',
          ...(profile ? { executionProfile: profile } : {})
        })
        liveText = liveResourceBlock(fakeLoader, snapshot, true, {
          capabilitiesLayout: layout,
          mcpTools,
          ...(profile ? { executionProfile: profile } : {})
        })
      }

      const fullPrompt = [...baseBlocks, liveText].join('\n\n')
      const capsMatch =
        liveText.match(/<phi_capabilities>[\s\S]*?<\/phi_capabilities>/)?.[0] ?? liveText
      const toolsJson = buildRepresentativeToolsSchemaJson({
        specialists,
        mcpTools,
        includeActivateTool: true,
        baselineAllMcpActive: layout === 'legacy'
      })

      const l0Tokens = measureTokens(capsMatch)
      const promptTokens = measureTokens(fullPrompt)
      const toolsTokens = measureTokens(toolsJson)
      return {
        label,
        promptBytes: Buffer.byteLength(fullPrompt, 'utf8'),
        l0Bytes: Buffer.byteLength(capsMatch, 'utf8'),
        toolsBytes: Buffer.byteLength(toolsJson, 'utf8'),
        l0Tokens,
        promptTokens,
        toolsTokens,
        totalTokens: {
          o200k: promptTokens.o200k + toolsTokens.o200k,
          deepseek: promptTokens.deepseek + toolsTokens.deepseek,
          qwen3: promptTokens.qwen3 + toolsTokens.qwen3
        },
        hasWorkflows: capsMatch.includes('[Workflows'),
        ...(extraNote ? { extraNote } : {})
      }
    }

    const baselineA = measureBoundary('Baseline A (Legacy macOS/Linux)', 'legacy')
    const currentMac = measureBoundary(
      'Current (macOS/Linux Local)',
      'grouped',
      resolveExecutionProfile({
        platform: 'darwin',
        hostKind: 'local',
        role: 'main',
        workMode: 'direct'
      })
    )
    const currentWinNative = measureBoundary(
      'Current (Windows Native, no WSL2)',
      'grouped',
      resolveExecutionProfile({
        platform: 'win32',
        hostKind: 'local',
        wslEnabled: false,
        role: 'main',
        workMode: 'direct'
      })
    )
    const currentWinWsl2 = measureBoundary(
      'Current (Windows + WSL2)',
      'grouped',
      resolveExecutionProfile({
        platform: 'win32',
        wslEnabled: true,
        role: 'main',
        workMode: 'direct'
      })
    )
    const currentSsh = measureBoundary(
      'Current (SSH Remote RPC)',
      'grouped',
      resolveExecutionProfile({
        platform: 'linux',
        hostKind: 'ssh',
        role: 'main',
        workMode: 'direct'
      }),
      true
    )

    console.log(
      `\n=== 3. 模型请求边界真实 Token 测量 (@oh-my-pi/pi-natives, MCP 阈值=${DIRECT_NATIVE_MCP_THRESHOLD}) ===`
    )
    for (const row of [baselineA, currentMac, currentWinNative, currentWinWsl2, currentSsh]) {
      const dPrompt = (
        ((row.promptTokens.o200k - baselineA.promptTokens.o200k) / baselineA.promptTokens.o200k) *
        100
      ).toFixed(1)
      const dTotal = (
        ((row.totalTokens.o200k - baselineA.totalTokens.o200k) / baselineA.totalTokens.o200k) *
        100
      ).toFixed(1)
      console.log(
        `${row.label.padEnd(35)} | L0=${row.l0Bytes}B (O200k=${row.l0Tokens.o200k}, DS=${row.l0Tokens.deepseek}, Qwen3=${row.l0Tokens.qwen3}) | sysPrompt=${row.promptTokens.o200k}/${row.promptTokens.deepseek}/${row.promptTokens.qwen3} (${dPrompt}%) | tools=${row.toolsTokens.o200k}/${row.toolsTokens.deepseek}/${row.toolsTokens.qwen3} | totalReq=${row.totalTokens.o200k}/${row.totalTokens.deepseek}/${row.totalTokens.qwen3} (${dTotal}%) | Workflows=${row.hasWorkflows}${row.extraNote ? ` | ${row.extraNote}` : ''}`
      )
      if (row !== baselineA && row.l0Tokens.o200k > 2000) {
        throw new Error(`L0 <phi_capabilities> exceeded 2,000 token budget: ${row.l0Tokens.o200k}`)
      }
    }
    if (currentWinNative.hasWorkflows) {
      throw new Error('Windows Native leaked [Workflows] into L0!')
    }
    if (!currentWinWsl2.hasWorkflows || !currentMac.hasWorkflows || !currentSsh.hasWorkflows) {
      throw new Error('Compatible environment omitted [Workflows] from L0!')
    }

    // === 4. §4.3 全对照组双入口评测 (Active capability_search + 2-Step Detail + L1 discoverTaskCapabilities) ===
    const registry: LocalRegistry = {
      id: 'phi-packages',
      dir: tempAgentDir,
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      kind: 'official',
      trust: 'official',
      packages
    }
    let loadRegistriesCalls = 0
    const svc = createCapabilityService({
      agentDir: tempAgentDir,
      appVersion: '1.0.0',
      cacheLocalByGeneration: true,
      listInstalled: () => [],
      loadRegistries: async () => {
        loadRegistriesCalls += 1
        return { registries: [registry], errors: [] }
      },
      confirm: async () => true
    })
    const ctx = { originSessionId: 'bench-capability', toolCallId: 'tc-bench' }

    const l1Catalog = toCatalogEntriesFromSnapshot(
      {
        personaMarkdown: '',
        phiAgents: [],
        capabilityCatalog: fullCatalogSnap
      },
      [],
      []
    )
    const runL1 = (prompt: string): ReturnType<typeof discoverTaskCapabilities> =>
      discoverTaskCapabilities({
        catalog: l1Catalog,
        context: {
          projectId: 'bench-proj',
          taskGoal: prompt,
          role: 'main',
          mode: 'direct',
          executionHost: 'local',
          platform: 'darwin',
          catalogGeneration: fullCatalogSnap.generation ?? 'gen0',
          permissionVersion: 1,
          envFingerprint: 'env0',
          registeredTools: ['capability_search', 'capability_install', 'Wrapper', 'read', 'bash']
        },
        mode: 'inject'
      })

    interface DualEntryCase {
      name: string
      prompt: string
      searchParams?: Record<string, unknown>
      checkL1: (d: ReturnType<typeof runL1>) => boolean
      checkSearch?: (r: Awaited<ReturnType<typeof svc.search>>) => boolean
    }

    const controlCases: DualEntryCase[] = [
      {
        name: '§4.3 只排序 BAM (samtools sort)',
        prompt: '用 samtools，只排序这个 BAM',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '用 samtools，只排序这个 BAM'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'module-nf-core-samtools-sort' &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) => r.candidates[0]?.id === 'module-nf-core-samtools-sort'
      },
      {
        name: '§4.3 排序+建索引+三份统计',
        prompt: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'subworkflow-nf-core-bam-sort-stats-samtools' &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) => r.candidates[0]?.id === 'subworkflow-nf-core-bam-sort-stats-samtools'
      },
      {
        name: '§4.3 已排序/索引 BAM 只补三份统计',
        prompt: 'BAM 已排序、索引可用，只补 stats、flagstat、idxstats',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: '已有排序和索引，只补三份统计',
          inputs: ['sorted BAM', 'index'],
          outputs: ['stats', 'flagstat', 'idxstats']
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'subworkflow-nf-core-bam-stats-samtools' &&
          !d.delivered.some(
            (c) => c.capability.id === 'subworkflow-nf-core-bam-sort-stats-samtools'
          ) &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) =>
          r.candidates[0]?.id === 'subworkflow-nf-core-bam-stats-samtools' &&
          !r.candidates.some((c) => c.id === 'subworkflow-nf-core-bam-sort-stats-samtools')
      },
      {
        name: '§4.3 只补 flagstat',
        prompt: '用 samtools 只补 flagstat',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '只补 flagstat'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'module-nf-core-samtools-flagstat' &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) => r.candidates[0]?.id === 'module-nf-core-samtools-flagstat'
      },
      {
        name: '§4.3 用 samtools 处理一下 BAM (家族概览)',
        prompt: '用 samtools 处理一下 BAM',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '用 samtools 处理一下 BAM'
        },
        checkL1: (d) => (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) =>
          r.familyOverview?.familyId === 'samtools' && (r.familyOverview?.totalVisible ?? 0) >= 30
      },
      {
        name: '§4.3 只出 FastQC 报告，不做剪切',
        prompt: '只出 FastQC 报告，不做剪切',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '只出 FastQC 报告，不做剪切'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'module-nf-core-fastqc' &&
          !d.delivered.some((c) => c.capability.id.includes('trim')) &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) =>
          r.candidates[0]?.id === 'module-nf-core-fastqc' &&
          !r.candidates.some((c) => c.id.includes('trim'))
      },
      {
        name: '§4.3 fastp 剪切 + 剪切后 FastQC',
        prompt: '需要 fastp 剪切和剪切后的 FastQC 报告',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '需要 fastp 剪切和剪切后的 FastQC 报告'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'subworkflow-nf-core-fastq-trim-fastp-fastqc' &&
          (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) => r.candidates[0]?.id === 'subworkflow-nf-core-fastq-trim-fastp-fastqc'
      },
      {
        name: '§4.3 只读讨论: FastQC 与 fastp 有什么区别',
        prompt: 'FastQC 和 fastp 在质控流程里有什么区别？',
        checkL1: (d) => d.delivered.length === 0 && d.injectedBlock === undefined
      },
      {
        name: '§2.3 双入口拼写纠错 samtols sort -> samtools-sort',
        prompt: '请运行 samtols sort 排序 BAM',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: 'samtols sort'
        },
        checkL1: (d) =>
          d.delivered[0]?.capability.id === 'module-nf-core-samtools-sort' &&
          !d.delivered.some((c) => c.capability.id.includes('bcftools')),
        checkSearch: (r) =>
          r.didYouMeanFamily === 'samtools' &&
          r.candidates[0]?.id === 'module-nf-core-samtools-sort' &&
          !r.candidates.some((c) => c.id.includes('bcftools'))
      },
      {
        name: '§2.3 10x 单细胞 FASTQ 上游比对和定量',
        prompt: '对10x单细胞fastq做上游比对和定量',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '对10x单细胞fastq做上游比对和定量'
        },
        checkL1: (d) => d.delivered[0]?.capability.id === 'workflow-nf-core-scrnaseq',
        checkSearch: (r) => r.candidates[0]?.id === 'workflow-nf-core-scrnaseq'
      },
      {
        name: '§4.3 同标题异类型 mafft-align (subworkflow)',
        prompt: 'mafft align sequence alignment',
        searchParams: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: 'mafft align'
        },
        checkL1: (d) => (d.injectedBlock?.length ?? 0) <= 1200,
        checkSearch: (r) => r.candidates[0]?.id === 'subworkflow-nf-core-mafft-align'
      }
    ]

    console.log('\n=== 4. §4.3 对照组双入口一致性验证 (L1 自动候选 + 主动搜索 + 2-Step Detail) ===')
    let dualPassed = 0
    for (const c of controlCases) {
      const l1 = runL1(c.prompt)
      const l1Ok = c.checkL1(l1)
      let searchOk = true
      let modelBytes = 0
      if (c.searchParams && c.checkSearch) {
        const sr = await svc.search(c.searchParams, ctx)
        searchOk = c.checkSearch(sr)
        const formatted = formatCapabilitySearchResultForModel(sr)
        modelBytes = Buffer.byteLength(formatted, 'utf8')
        if (Array.from(formatted).length > 4000) {
          throw new Error(`Active search output exceeded 4,000 chars: ${formatted.length}`)
        }
      }
      const ok = l1Ok && searchOk
      if (ok) dualPassed += 1
      console.log(
        `[${ok ? 'PASS' : 'FAIL'}] ${c.name.padEnd(46)} | L1=${l1Ok ? 'OK' : 'FAIL'} (${l1.injectedBlock?.length ?? 0} chars, top1=${l1.delivered[0]?.capability.id ?? 'NONE'}) | Search=${searchOk ? 'OK' : 'FAIL'} (${modelBytes} B)`
      )
    }

    const detailRes = await svc.search(
      { runtimeSessionId: 'bench-capability', detail: 'module:samtools-sort' },
      ctx
    )
    const detailText = formatCapabilitySearchResultForModel(detailRes)
    const detailOk =
      detailRes.detail?.id === 'module-nf-core-samtools-sort' &&
      Array.from(detailText).length <= 2000
    console.log(
      `[${detailOk ? 'PASS' : 'FAIL'}] 2-Step Detail 直查 ("module:samtools-sort")       | chars=${Array.from(detailText).length} <= 2000 | id=${detailRes.detail?.id}`
    )
    if (!detailOk || dualPassed !== controlCases.length) {
      throw new Error('Control group dual-entry verification failed!')
    }

    // === 5. 独立留出集评测 (60 单步模块查询测超范围误推 UCB <= 5% + 12 阶段易混查询测 Hit@3 >= 90%) ===
    const singleStepHoldout: Array<{ query: string; expectedId: string }> = [
      { query: 'samtools view filter BAM', expectedId: 'module-nf-core-samtools-view' },
      { query: 'samtools index BAM', expectedId: 'module-nf-core-samtools-index' },
      { query: 'samtools merge BAM files', expectedId: 'module-nf-core-samtools-merge' },
      { query: 'samtools stats on BAM', expectedId: 'module-nf-core-samtools-stats' },
      { query: 'samtools idxstats only', expectedId: 'module-nf-core-samtools-idxstats' },
      { query: 'samtools faidx fasta index', expectedId: 'module-nf-core-samtools-faidx' },
      { query: 'samtools mpileup', expectedId: 'module-nf-core-samtools-mpileup' },
      { query: 'samtools collate reads', expectedId: 'module-nf-core-samtools-collate' },
      { query: 'samtools fixmate', expectedId: 'module-nf-core-samtools-fixmate' },
      { query: 'samtools markdup', expectedId: 'module-nf-core-samtools-markdup' },
      { query: 'bcftools view filter VCF', expectedId: 'module-nf-core-bcftools-view' },
      { query: 'bcftools norm normalize indels', expectedId: 'module-nf-core-bcftools-norm' },
      { query: 'bcftools index VCF', expectedId: 'module-nf-core-bcftools-index' },
      { query: 'bcftools stats VCF', expectedId: 'module-nf-core-bcftools-stats' },
      { query: 'bcftools concat VCFs', expectedId: 'module-nf-core-bcftools-concat' },
      { query: 'bcftools merge VCFs', expectedId: 'module-nf-core-bcftools-merge' },
      { query: 'bcftools query extract fields', expectedId: 'module-nf-core-bcftools-query' },
      { query: 'bcftools annotate VCF', expectedId: 'module-nf-core-bcftools-annotate' },
      { query: 'bedtools intersect intervals', expectedId: 'module-nf-core-bedtools-intersect' },
      { query: 'bedtools merge overlapping', expectedId: 'module-nf-core-bedtools-merge' },
      { query: 'bedtools sort BED', expectedId: 'module-nf-core-bedtools-sort' },
      { query: 'bedtools genomecov coverage', expectedId: 'module-nf-core-bedtools-genomecov' },
      { query: 'bedtools bamtobed convert', expectedId: 'module-nf-core-bedtools-bamtobed' },
      { query: 'bedtools getfasta', expectedId: 'module-nf-core-bedtools-getfasta' },
      { query: 'bwa mem align reads', expectedId: 'module-nf-core-bwa-mem' },
      { query: 'bwa index reference fasta', expectedId: 'module-nf-core-bwa-index' },
      { query: 'bowtie2 build index', expectedId: 'module-nf-core-bowtie2-build' },
      { query: 'bowtie2 align fastq', expectedId: 'module-nf-core-bowtie2-align' },
      { query: 'bowtie align short reads', expectedId: 'module-nf-core-bowtie-align' },
      { query: 'hisat2 align rna reads', expectedId: 'module-nf-core-hisat2-align' },
      { query: 'hisat2 build genome index', expectedId: 'module-nf-core-hisat2-build' },
      { query: 'star genomegenerate index', expectedId: 'module-nf-core-star-genomegenerate' },
      { query: 'star align rna-seq reads', expectedId: 'module-nf-core-star-align' },
      { query: 'salmon quant transcript', expectedId: 'module-nf-core-salmon-quant' },
      { query: 'salmon index transcriptome', expectedId: 'module-nf-core-salmon-index' },
      { query: 'kallisto quant reads', expectedId: 'module-nf-core-kallisto-quant' },
      { query: 'kallisto index fasta', expectedId: 'module-nf-core-kallisto-index' },
      { query: 'minimap2 align long reads', expectedId: 'module-nf-core-minimap2-align' },
      { query: 'minimap2 index reference', expectedId: 'module-nf-core-minimap2-index' },
      { query: 'subread featurecounts count', expectedId: 'module-nf-core-subread-featurecounts' },
      { query: 'macs3 callpeak chip-seq', expectedId: 'module-nf-core-macs3-callpeak' },
      { query: 'picard markduplicates BAM', expectedId: 'module-nf-core-picard-markduplicates' },
      { query: 'picard sortsam BAM', expectedId: 'module-nf-core-picard-sortsam' },
      {
        query: 'picard collectmultiplemetrics',
        expectedId: 'module-nf-core-picard-collectmultiplemetrics'
      },
      { query: 'gatk4 markduplicates', expectedId: 'module-nf-core-gatk4-markduplicates' },
      { query: 'gatk4 haplotypecaller', expectedId: 'module-nf-core-gatk4-haplotypecaller' },
      { query: 'gatk4 baserecalibrator', expectedId: 'module-nf-core-gatk4-baserecalibrator' },
      { query: 'gatk4 applybqsr', expectedId: 'module-nf-core-gatk4-applybqsr' },
      { query: 'deeptools bamcoverage bigwig', expectedId: 'module-nf-core-deeptools-bamcoverage' },
      { query: 'deeptools computematrix', expectedId: 'module-nf-core-deeptools-computematrix' },
      { query: 'deeptools plotheatmap', expectedId: 'module-nf-core-deeptools-plotheatmap' },
      { query: 'seqkit stats fastq', expectedId: 'module-nf-core-seqkit-stats' },
      { query: 'seqkit grep sequences', expectedId: 'module-nf-core-seqkit-grep' },
      { query: 'mosdepth coverage depth', expectedId: 'module-nf-core-mosdepth' },
      { query: 'multiqc aggregate reports', expectedId: 'module-nf-core-multiqc' },
      { query: 'cutadapt trim adapters only', expectedId: 'module-nf-core-cutadapt' },
      { query: 'fastp adapter trimming single step', expectedId: 'module-nf-core-fastp' },
      { query: 'kraken2 kraken2 taxonomic', expectedId: 'module-nf-core-kraken2-kraken2' },
      { query: 'prokka genome annotation', expectedId: 'module-nf-core-prokka' },
      { query: 'iqtree phylogenetic tree', expectedId: 'module-nf-core-iqtree' }
    ]

    const stageConfusableHoldout: Array<{
      query: string
      inputs?: string[]
      outputs?: string[]
      wrapperKind?: 'module' | 'subworkflow' | 'workflow'
      expectedIds: string[]
    }> = [
      {
        query: '只用 samtools 排序 BAM，不要统计',
        expectedIds: ['module-nf-core-samtools-sort']
      },
      {
        query: '对未排序 BAM 做排序、建索引并生成 stats、flagstat、idxstats',
        expectedIds: ['subworkflow-nf-core-bam-sort-stats-samtools']
      },
      {
        query: '已有 sorted BAM 和 bai 索引，只跑 stats、flagstat、idxstats',
        wrapperKind: 'subworkflow',
        inputs: ['sorted BAM', 'bai'],
        outputs: ['stats', 'flagstat', 'idxstats'],
        expectedIds: ['subworkflow-nf-core-bam-stats-samtools']
      },
      {
        query: '只跑 samtools flagstat 单项指标',
        expectedIds: ['module-nf-core-samtools-flagstat']
      },
      {
        query: '只要 FastQC 质控，不要做接头剪切',
        expectedIds: ['module-nf-core-fastqc']
      },
      {
        query: '使用 fastp 去接头并输出剪切后 FastQC 报告',
        expectedIds: ['subworkflow-nf-core-fastq-trim-fastp-fastqc']
      },
      {
        query: '使用 trimgalore 剪切、umitools 提取 UMI 并做 FastQC',
        expectedIds: ['subworkflow-nf-core-fastq-fastqc-umitools-trimgalore']
      },
      {
        query: '对 10x 单细胞 RNA-seq 原始 FASTQ 做全流程定量',
        expectedIds: ['workflow-nf-core-scrnaseq']
      },
      {
        query: '对 bulk RNA-seq 原始 FASTQ 运行完整转录组定量流程',
        wrapperKind: 'workflow',
        expectedIds: ['workflow-nf-core-rnaseq', 'workflow-nf-core-rna-seq']
      },
      {
        query: 'picard markduplicates 并生成 BAM 统计报告 subworkflow',
        wrapperKind: 'subworkflow',
        expectedIds: [
          'subworkflow-nf-core-bam-markduplicates-picard',
          'subworkflow-nf-core-bam-stats-samtools'
        ]
      },
      {
        query: '只用 bwa mem 做单步比对，不跑后续去重流程',
        expectedIds: ['module-nf-core-bwa-mem']
      },
      {
        query: '只用 star align 做单步比对',
        expectedIds: ['module-nf-core-star-align']
      }
    ]

    // Warm slices once before steady-state hot-cache measurement
    for (const wk of [undefined, 'module', 'subworkflow', 'workflow'] as const) {
      await svc.search(
        {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          ...(wk ? { wrapperKind: wk } : {}),
          query: 'samtools view'
        },
        ctx
      )
    }

    let singleExactTop1 = 0
    let singleTop3 = 0
    let overScopeCount = 0
    const hotLatencies: number[] = []

    for (const item of singleStepHoldout) {
      const t0 = performance.now()
      const res = await svc.search(
        { runtimeSessionId: 'bench-capability', type: 'wrapper', query: item.query },
        ctx
      )
      hotLatencies.push(performance.now() - t0)
      const top1 = res.candidates[0]
      if (top1?.id === item.expectedId) singleExactTop1 += 1
      if (res.candidates.slice(0, 3).some((c) => c.id === item.expectedId)) singleTop3 += 1
      if (top1 && top1.wrapperKind !== 'module') {
        overScopeCount += 1
        console.log(`  [OVER-SCOPE] "${item.query}" -> ${top1.id} (${top1.wrapperKind})`)
      } else if (top1?.id !== item.expectedId) {
        console.log(
          `  [MISS-TOP1]  "${item.query}" -> got ${top1?.id ?? 'NONE'}, expected ${item.expectedId}`
        )
      }
    }

    let stageHitAt1 = 0
    let stageHitAt3 = 0
    for (const item of stageConfusableHoldout) {
      const t0 = performance.now()
      const res = await svc.search(
        {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: item.query,
          ...(item.wrapperKind ? { wrapperKind: item.wrapperKind } : {}),
          ...(item.inputs ? { inputs: item.inputs } : {}),
          ...(item.outputs ? { outputs: item.outputs } : {})
        },
        ctx
      )
      hotLatencies.push(performance.now() - t0)
      const top3Ids = res.candidates.slice(0, 3).map((c) => c.id)
      if (top3Ids[0] && item.expectedIds.includes(top3Ids[0])) stageHitAt1 += 1
      if (top3Ids.some((id) => item.expectedIds.includes(id))) stageHitAt3 += 1
      else {
        console.log(
          `  [STAGE-MISS] "${item.query}" -> top3=${top3Ids.join(', ')}, expected=${item.expectedIds.join('|')}`
        )
      }
    }

    const nSingle = singleStepHoldout.length
    const oneSided95Ucb =
      overScopeCount === 0 ? 1 - Math.pow(0.05, 1 / nSingle) : (overScopeCount + 2.75) / nSingle
    const stageHit3Rate = stageHitAt3 / stageConfusableHoldout.length

    hotLatencies.sort((a, b) => a - b)
    const p50 = hotLatencies[Math.floor(hotLatencies.length * 0.5)]!
    const p95 =
      hotLatencies[Math.min(hotLatencies.length - 1, Math.floor(hotLatencies.length * 0.95))]!

    const wrapperCatalog = packages
      .filter((p) => p.type === 'wrapper')
      .map((p) => ({ manifest: { id: p.id, name: p.title, summary: p.summary } }))
    const zhWrapper = rankWrapperEntries(wrapperCatalog, '单细胞')
    const zhOk = zhWrapper.entries.length < wrapperCatalog.length

    console.log('\n=== 5. 独立留出集与统计放行门槛汇总 ===')
    console.log(
      `单步模块留出集 (N=${nSingle}): Top-1=${singleExactTop1}/${nSingle} (${((singleExactTop1 / nSingle) * 100).toFixed(1)}%), Hit@3=${singleTop3}/${nSingle} (${((singleTop3 / nSingle) * 100).toFixed(1)}%) | 超范围首推=${overScopeCount}/${nSingle} (单侧 95% UCB=${(oneSided95Ucb * 100).toFixed(2)}% <= 5.00%)`
    )
    console.log(
      `阶段易混留出集 (N=${stageConfusableHoldout.length}): Top-1=${stageHitAt1}/${stageConfusableHoldout.length} (${((stageHitAt1 / stageConfusableHoldout.length) * 100).toFixed(1)}%), Hit@3=${stageHitAt3}/${stageConfusableHoldout.length} (${(stageHit3Rate * 100).toFixed(1)}% >= 90.0%)`
    )
    console.log(
      `热缓存延迟 (N=${hotLatencies.length}, 2,290 包实时检索): p50=${p50.toFixed(2)}ms, p95=${p95.toFixed(2)}ms (< 2.00ms) | 热路径磁盘重扫 loadRegistriesCalls=${loadRegistriesCalls}`
    )
    console.log(
      `已安装 wrapper_search 纯中文"单细胞"防退化: returned=${zhWrapper.entries.length}/${wrapperCatalog.length} (OK=${zhOk})`
    )

    if (oneSided95Ucb > 0.05) {
      throw new Error(`Over-scope 95% UCB ${(oneSided95Ucb * 100).toFixed(2)}% exceeded 5% gate!`)
    }
    if (stageHit3Rate < 0.9) {
      throw new Error(`Stage Hit@3 ${(stageHit3Rate * 100).toFixed(1)}% below 90% gate!`)
    }
    if (p95 >= 2.0) {
      throw new Error(`Hot-cache p95 ${p95.toFixed(2)}ms exceeded 2.0ms gate!`)
    }
    if (loadRegistriesCalls !== 0) {
      throw new Error(`Expected 0 loadRegistries calls on hot path, got ${loadRegistriesCalls}`)
    }
    if (!zhOk) {
      throw new Error('Pure Chinese wrapper_search degraded to listing all wrappers!')
    }
  } finally {
    invalidateCapabilityIndex(tempAgentDir)
    rmSync(tempAgentDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
