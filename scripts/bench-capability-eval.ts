/**
 * Real-catalog Prompt Bytes & Retrieval Evaluation Script.
 *
 * Scans the real local `phi-packages` repository (plugins, skills, connectors,
 * modules, subworkflows, workflows) and measures:
 *   1. CapabilityIndexStore size & cold/warm/hot latency
 *   2. Main system prompt + liveResourceBlock UTF-8 bytes (Legacy vs Grouped
 *      on macOS/Linux local, Windows native without WSL2, and SSH remote)
 *   3. Real-catalog typed wrapper & capability retrieval accuracy + latency
 *      across all control-group scenarios.
 */

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { performance } from 'node:perf_hooks'
import yaml from 'js-yaml'

import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { resolveExecutionProfile } from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import { liveResourceBlock } from '../src/main/agent/engine/in-process/live-resource-prompt'
import {
  loadOrBuildCapabilityIndex,
  readPersistedCapabilityIndex
} from '../src/main/agent/packages/capability-index-store'
import { formatCapabilitySearchResultForModel } from '../src/main/agent/packages/capability-search-state'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'
import { rankWrapperEntries } from '../src/main/agent/wrappers/composition/search'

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

function readSkillFrontmatter(filePath: string): { name?: string; description?: string } {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!match) return {}
    const parsed = yaml.load(match[1]!)
    if (!parsed || typeof parsed !== 'object') return {}
    const rec = parsed as Record<string, unknown>
    return {
      name: typeof rec.name === 'string' ? rec.name : undefined,
      description: typeof rec.description === 'string' ? rec.description : undefined
    }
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

  // 1. Plugins
  const pluginsDir = join(root, 'plugins')
  for (const dir of readdirSync(pluginsDir).filter((d) => !d.startsWith('.'))) {
    const doc = readYamlSafe(join(pluginsDir, dir, 'phi-package.yaml'))
    if (!doc) continue
    counts.plugin += 1
    packages.push({
      type: 'plugin',
      id: String(doc.id ?? dir),
      version: String(doc.version ?? '1.0.0'),
      title: String(doc.title ?? dir),
      summary: String(doc.summary ?? '').trim(),
      category: typeof doc.category === 'string' ? doc.category : undefined,
      sha256: '0'.repeat(64),
      size: 1024,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  // 2. Skills
  const skillsDir = join(root, 'skills')
  for (const dir of readdirSync(skillsDir).filter((d) => !d.startsWith('.'))) {
    const fm = readSkillFrontmatter(join(skillsDir, dir, 'SKILL.md'))
    counts.skill += 1
    packages.push({
      type: 'skill',
      id: fm.name || dir,
      version: '1.0.0',
      title: fm.name || dir,
      summary: (fm.description || '').trim(),
      sha256: '0'.repeat(64),
      size: 512,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  // 3. Connectors (MCP)
  const connectorsDir = join(root, 'connectors')
  for (const dir of readdirSync(connectorsDir).filter((d) => !d.startsWith('.'))) {
    const doc = readYamlSafe(join(connectorsDir, dir, 'phi-package.yaml'))
    if (!doc) continue
    counts.mcp += 1
    packages.push({
      type: 'mcp',
      id: String(doc.id ?? dir),
      version: String(doc.version ?? '1.0.0'),
      title: String(doc.title ?? dir),
      summary: String(doc.summary ?? '').trim(),
      sha256: '0'.repeat(64),
      size: 512,
      archive: `${dir}.tar.gz`
    } as RegistryPackageEntry)
  }

  // 4. Wrappers (modules, subworkflows, workflows)
  for (const kindDir of ['modules', 'subworkflows', 'workflows'] as const) {
    const kindKey =
      kindDir === 'modules' ? 'module' : kindDir === 'subworkflows' ? 'subworkflow' : 'workflow'
    const base = join(root, 'wrappers', kindDir)
    const yamls = walkWrapperYamls(base)
    for (const ymlPath of yamls) {
      const doc = readYamlSafe(ymlPath)
      if (!doc) continue
      const rel = relative(base, ymlPath).replace(/\/wrapper\/wrapper\.yaml$/, '')
      const rawId = typeof doc.id === 'string' && doc.id.trim() ? doc.id.trim() : rel
      // Canonical package ID matching registry-builder convention: e.g. module-nf-core-samtools-sort
      const pkgId = `${kindKey}-${rawId
        .replace(/^nf-core\/(modules|subworkflows|workflows)\//, 'nf-core-')
        .replace(/^local\/(modules|subworkflows|workflows)\//, 'local-')
        .replace(/[/_]+/g, '-')}`
      counts[kindKey] += 1
      packages.push({
        type: 'wrapper',
        id: pkgId,
        version: '1.0.0',
        title: String(doc.name ?? rawId),
        summary: String(doc.summary ?? '').trim(),
        category: kindDir,
        sha256: '0'.repeat(64),
        size: 1024,
        archive: `${pkgId}.tar.gz`
      } as RegistryPackageEntry)
    }
  }

  return { packages, counts }
}

async function main(): Promise<void> {
  const tLoadStart = performance.now()
  const { packages, counts } = loadRealCatalog(PHI_PACKAGES_ROOT)
  const tLoadMs = performance.now() - tLoadStart

  console.log('=== 1. 真实 phi-packages 目录统计 ===')
  console.log(`来源: ${PHI_PACKAGES_ROOT}`)
  console.log(
    `总计: ${packages.length} 包 | plugin=${counts.plugin}, skill=${counts.skill}, mcp=${counts.mcp}, wrapper=${counts.module + counts.subworkflow + counts.workflow} (module=${counts.module}, subworkflow=${counts.subworkflow}, workflow=${counts.workflow}) | 扫描耗时=${tLoadMs.toFixed(1)}ms`
  )

  // === 2. CapabilityIndexStore 体积与冷/温/热耗时 ===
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

    const tWarm0 = performance.now()
    const warmPersisted = readPersistedCapabilityIndex(tempAgentDir)
    const tWarmMs = performance.now() - tWarm0
    const warmSnap = { fromDiskCache: Boolean(warmPersisted) }

    const tHot0 = performance.now()
    const hotSnap = loadOrBuildCapabilityIndex(tempAgentDir)
    const tHotMs = performance.now() - tHot0

    const indexJsonBytes = statSync(join(cacheDir, 'capabilities', 'index.json')).size
    const metaJsonBytes = statSync(join(cacheDir, 'capabilities', 'metadata.json')).size
    const domainEntries = coldSnap.entries.filter((e) => e.type !== 'wrapper')
    const domainIndexBytes = Buffer.byteLength(JSON.stringify(domainEntries), 'utf8')

    console.log('\n=== 2. CapabilityIndexStore 体积与延迟 ===')
    console.log(
      `全量目录 (${packages.length} 包): 原始 JSON=${Buffer.byteLength(rawAllJson, 'utf8')} B -> index.json=${indexJsonBytes} B (+ metadata.json=${metaJsonBytes} B) | 压缩率=${((1 - indexJsonBytes / Buffer.byteLength(rawAllJson, 'utf8')) * 100).toFixed(1)}%`
    )
    console.log(
      `领域包 (${domainPkgs.length} 包, plugin+skill+mcp): 原始 JSON=${Buffer.byteLength(rawDomainJson, 'utf8')} B -> 轻量索引=${domainIndexBytes} B | 压缩率=${((1 - domainIndexBytes / Buffer.byteLength(rawDomainJson, 'utf8')) * 100).toFixed(1)}%`
    )
    console.log(
      `加载耗时: 冷构建=${tColdMs.toFixed(1)}ms (fromDisk=${coldSnap.fromDiskCache}) | 温磁盘加载=${tWarmMs.toFixed(1)}ms (fromDisk=${warmSnap.fromDiskCache}) | 热内存命中=${tHotMs.toFixed(3)}ms (fromMemory=${hotSnap.fromMemoryCache})`
    )

    // === 3. 系统提示词字节数对比 (Legacy vs Grouped 跨平台) ===
    const installedPlugins = packages.filter((p) => p.type === 'plugin').slice(0, 6)
    const specialists = installedPlugins.map((p) => ({
      name: p.title.replace(/[^a-zA-Z0-9]/g, '') || p.id,
      description: p.summary,
      delegation: `Delegate ${p.title} tasks to this specialist.`,
      tools: ['bash', 'read', 'write'],
      systemPrompt: 'specialist prompt',
      invocation: 'tool',
      origin: 'plugin',
      pluginId: p.id
    }))
    const installedSkills = packages.filter((p) => p.type === 'skill').slice(0, 8)
    const installedWorkflows = packages.filter((p) => p.category === 'workflows').slice(0, 3)
    const mcpServers = packages.filter((p) => p.type === 'mcp').slice(0, 4)
    const mcpTools = mcpServers.flatMap((s) =>
      Array.from({ length: 7 }, (_, i) => ({
        name: `mcp__${s.id.replace(/-/g, '_')}__tool_${i + 1}`,
        active: i < 3,
        server: s.id,
        tool: `tool_${i + 1}`,
        serverSummary: s.summary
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

    const snapshot = {
      phiAgents: specialists,
      skills: installedSkills.map((s) => ({
        name: s.id,
        description: s.summary,
        filePath: `/tmp/${s.id}/SKILL.md`,
        disableModelInvocation: false
      })),
      capabilityCatalog: {
        generation: coldSnap.metadata.indexGeneration,
        installedWrappers: installedWorkflows.map((w) => ({
          id: w.id,
          title: w.title,
          summary: w.summary,
          wrapperKind: 'workflow' as const
        })),
        catalogPackages: packages
          .filter((p) => p.type !== 'wrapper' || p.category === 'workflows')
          .map((p) => ({
            type: p.type,
            id: p.id,
            title: p.title,
            summary: p.summary,
            category: p.category,
            ...(p.category === 'workflows' ? { wrapperKind: 'workflow' as const } : {})
          })),
        installedPluginIds: installedPlugins.map((p) => p.id)
      }
    } as unknown as Parameters<typeof liveResourceBlock>[1]

    const measureScenario = (
      label: string,
      layout: 'legacy' | 'grouped',
      profile?: ReturnType<typeof resolveExecutionProfile>
    ): {
      label: string
      totalBytes: number
      liveBytes: number
      agentsBytes: number
      capsBytes: number
      estTokens: number
      hasWorkflows: boolean
    } => {
      const baseBlocks = buildPhiMainSystemPrompt(['BASE_DEFAULT_PROMPT'], {
        workMode: 'direct',
        ...(profile ? { executionProfile: profile } : {})
      })
      const live = liveResourceBlock(fakeLoader, snapshot, true, {
        capabilitiesLayout: layout,
        mcpTools,
        ...(profile ? { executionProfile: profile } : {})
      })
      const fullPrompt = [...baseBlocks, live].join('\n\n')
      const agentsMatch = live.match(/<phi_agents>\n[\s\S]*?<\/phi_agents>/)?.[0] ?? ''
      const capsMatch = live.match(/<phi_capabilities>\n[\s\S]*?<\/phi_capabilities>/)?.[0] ?? ''
      const hasWorkflows = capsMatch.includes('[Workflows')
      return {
        label,
        totalBytes: Buffer.byteLength(fullPrompt, 'utf8'),
        liveBytes: Buffer.byteLength(live, 'utf8'),
        agentsBytes: Buffer.byteLength(agentsMatch, 'utf8'),
        capsBytes: Buffer.byteLength(capsMatch, 'utf8'),
        estTokens: Math.round(fullPrompt.length / 4),
        hasWorkflows
      }
    }

    const legacyM = measureScenario('Legacy (macOS/Linux)', 'legacy')
    const groupedMac = measureScenario(
      'Grouped (macOS local)',
      'grouped',
      resolveExecutionProfile({
        platform: 'darwin',
        hostKind: 'local',
        role: 'main',
        workMode: 'direct'
      })
    )
    const groupedWin = measureScenario(
      'Grouped (Windows native, no WSL2)',
      'grouped',
      resolveExecutionProfile({
        platform: 'win32',
        hostKind: 'local',
        role: 'main',
        workMode: 'direct'
      })
    )
    const groupedSsh = measureScenario(
      'Grouped (SSH remote)',
      'grouped',
      resolveExecutionProfile({
        platform: 'linux',
        hostKind: 'ssh',
        role: 'main',
        workMode: 'direct'
      })
    )

    console.log(
      '\n=== 3. 系统提示词字节数与去重对比 (6 installed plugins, 8 skills, 4 MCP/28 tools, 3 workflows + full installable domain/workflow catalog) ==='
    )
    for (const row of [legacyM, groupedMac, groupedWin, groupedSsh]) {
      const deltaPct = (((row.totalBytes - legacyM.totalBytes) / legacyM.totalBytes) * 100).toFixed(
        1
      )
      console.log(
        `${row.label.padEnd(38)} | total=${row.totalBytes} B (~${row.estTokens} tok, ${deltaPct}%) | live=${row.liveBytes} B | <phi_agents>=${row.agentsBytes} B | <phi_capabilities>=${row.capsBytes} B | Workflows=${row.hasWorkflows}`
      )
    }

    // === 4. 全量真实目录检索评测 ===
    const registry: LocalRegistry = {
      id: 'phi-packages',
      dir: tempAgentDir,
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      kind: 'official',
      trust: 'official',
      packages
    }
    const svc = createCapabilityService({
      agentDir: tempAgentDir,
      appVersion: '1.0.0',
      listInstalled: () => [],
      loadRegistries: async () => ({ registries: [registry], errors: [] }),
      confirm: async () => true
    })
    const ctx = { originSessionId: 'bench-capability', toolCallId: 'tc-bench' }

    interface EvalCase {
      name: string
      params: Record<string, unknown>
      check: (res: Awaited<ReturnType<typeof svc.search>>) => { ok: boolean; note: string }
    }

    const cases: EvalCase[] = [
      {
        name: '§4.3 只排序 BAM (samtools sort)',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '用 samtools，只排序这个 BAM'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-samtools-sort',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'} (${r.candidates[0]?.wrapperKind})`
        })
      },
      {
        name: '§4.3 排序+建索引+三份统计',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'subworkflow-nf-core-bam-sort-stats-samtools',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '§4.3 已排序/索引 BAM 只补三份统计',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: '已有排序和索引，只补三份统计',
          inputs: ['sorted BAM', 'index'],
          outputs: ['stats', 'flagstat', 'idxstats']
        },
        check: (r) => ({
          ok:
            r.candidates[0]?.id === 'subworkflow-nf-core-bam-stats-samtools' &&
            !r.candidates.some((c) => c.id === 'subworkflow-nf-core-bam-sort-stats-samtools'),
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}, excludedSort=${!r.candidates.some((c) => c.id === 'subworkflow-nf-core-bam-sort-stats-samtools')}`
        })
      },
      {
        name: '§4.3 只补 flagstat',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: '只补 flagstat' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-samtools-flagstat',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '§4.3 家族概览 samtools',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: 'samtools',
          limit: 8
        },
        check: (r) => ({
          ok:
            r.familyOverview?.familyId === 'samtools' &&
            (r.familyOverview?.totalVisible ?? 0) >= 30 &&
            r.nextCursor === undefined,
          note: `family=${r.familyOverview?.familyId}, total=${r.familyOverview?.totalVisible}, hasCursor=${Boolean(r.nextCursor)}`
        })
      },
      {
        name: '§4.2 拼写纠错 samtols sort (禁跨族)',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'samtols sort' },
        check: (r) => ({
          ok:
            r.didYouMeanFamily === 'samtools' &&
            r.candidates[0]?.id === 'module-nf-core-samtools-sort' &&
            !r.candidates.some((c) => c.id.includes('bcftools')),
          note: `didYouMean=${r.didYouMeanFamily}, top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '§4.3 只出 FastQC 不做剪切',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '只出 FastQC 报告，不做剪切'
        },
        check: (r) => ({
          ok:
            r.candidates[0]?.id === 'module-nf-core-fastqc' &&
            !r.candidates.some((c) => c.id.includes('trim')),
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}, excludedTrim=${!r.candidates.some((c) => c.id.includes('trim'))}`
        })
      },
      {
        name: '§4.3 fastp 剪切 + FastQC',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '需要 fastp 剪切和剪切后的 FastQC 报告'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'subworkflow-nf-core-fastq-trim-fastp-fastqc',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '§4.2 复合家族 bowtie2 align',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'bowtie2 align' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-bowtie2-align',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'} (family=${r.candidates[0]?.familyId})`
        })
      },
      {
        name: '§4.3 同标题异类型 mafft-align (module)',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'module',
          query: 'mafft align'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-mafft-align',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'} (${r.candidates[0]?.wrapperKind})`
        })
      },
      {
        name: '§4.3 同标题异类型 mafft-align (subworkflow)',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: 'mafft align'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'subworkflow-nf-core-mafft-align',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'} (${r.candidates[0]?.wrapperKind})`
        })
      },
      {
        name: '§6.1 领域插件中文搜索 "单细胞"',
        params: { runtimeSessionId: 'bench-capability', type: 'plugin', query: '单细胞' },
        check: (r) => ({
          ok: r.candidates.some((c) => c.id === 'single-cell'),
          note: `top3=${r.candidates
            .slice(0, 3)
            .map((c) => c.id)
            .join(', ')}`
        })
      },
      {
        name: '§6.1 Workflow 精准查找 rnaseq',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'workflow',
          query: 'rnaseq'
        },
        check: (r) => ({
          ok: /rna-?seq/i.test(r.candidates[0]?.id ?? ''),
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: bowtie align 不误中 bowtie2',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'bowtie align' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-bowtie-align',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: bcftools sort 不误中 samtools',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'bcftools sort' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-bcftools-sort',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: 显式 sambamba flagstat 不被覆盖',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: 'sambamba flagstat'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-sambamba-flagstat',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: 不要用 fastp，只要 fastqc',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '不要用 fastp，只要 fastqc'
        },
        check: (r) => ({
          ok:
            r.candidates[0]?.id === 'module-nf-core-fastqc' &&
            !r.candidates.some((c) => c.id.includes('fastp')),
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}, excludedFastp=${!r.candidates.some((c) => c.id.includes('fastp'))}`
        })
      },
      {
        name: '对抗: familyId=samtools 操作拼错 flgasat',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'module',
          familyId: 'samtools',
          query: 'flgasat'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-samtools-flagstat',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: familyId=samtools 无关操作不退回首项',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'module',
          familyId: 'samtools',
          query: 'zzzznotanop'
        },
        check: (r) => ({
          ok: r.candidates.length === 0,
          note: `count=${r.candidates.length}`
        })
      },
      {
        name: '对抗: 中文混排 10x 单细胞上游 workflow',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          wrapperKind: 'workflow',
          query: '对10x单细胞fastq做上游比对和定量'
        },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'workflow-nf-core-scrnaseq',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: 用 samtools 处理一下 BAM (家族概览)',
        params: {
          runtimeSessionId: 'bench-capability',
          type: 'wrapper',
          query: '用 samtools 处理一下 BAM'
        },
        check: (r) => ({
          ok:
            r.familyOverview?.familyId === 'samtools' &&
            (r.familyOverview?.totalVisible ?? 0) >= 30,
          note: `family=${r.familyOverview?.familyId ?? 'NONE'}, total=${r.familyOverview?.totalVisible ?? 0}`
        })
      },
      {
        name: '对抗: bwa mem 精准定位',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'bwa mem' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-bwa-mem',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: macs2 callpeak 精准定位',
        params: { runtimeSessionId: 'bench-capability', type: 'wrapper', query: 'macs2 callpeak' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'module-nf-core-macs2-callpeak',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      },
      {
        name: '对抗: 中文文献检索 MCP (pubmed)',
        params: { runtimeSessionId: 'bench-capability', type: 'mcp', query: '文献检索 PubMed' },
        check: (r) => ({
          ok: r.candidates[0]?.id === 'pubmed',
          note: `top1=${r.candidates[0]?.id ?? 'NONE'}`
        })
      }
    ]

    console.log('\n=== 4. 全量真实目录检索评测 (2,200+ 包实时检索) ===')
    const latencies: number[] = []
    let passed = 0
    for (const c of cases) {
      const t0 = performance.now()
      const res = await svc.search(c.params, ctx)
      const ms = performance.now() - t0
      latencies.push(ms)
      const { ok, note } = c.check(res)
      if (ok) passed += 1
      const modelBytes = Buffer.byteLength(formatCapabilitySearchResultForModel(res), 'utf8')
      console.log(
        `[${ok ? 'PASS' : 'FAIL'}] ${c.name.padEnd(40)} | ${ms.toFixed(1)}ms | model=${modelBytes} B | ${note}`
      )
    }

    // Pure Chinese wrapper_search non-degradation check on all real wrappers
    const wrapperCatalog = packages
      .filter((p) => p.type === 'wrapper')
      .map((p) => ({ manifest: { id: p.id, name: p.title, summary: p.summary } }))
    const zhWrapper = rankWrapperEntries(wrapperCatalog, '单细胞')
    const zhOk = zhWrapper.entries.length < wrapperCatalog.length
    console.log(
      `[${zhOk ? 'PASS' : 'FAIL'}] wrapper_search 纯中文"单细胞"不退化列出全部      | returned=${zhWrapper.entries.length}/${wrapperCatalog.length}`
    )

    latencies.sort((a, b) => a - b)
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]!
    console.log(
      `\n汇总: ${passed}/${cases.length} 检索用例通过 | p50=${p50.toFixed(1)}ms, p95=${p95.toFixed(1)}ms`
    )
  } finally {
    rmSync(tempAgentDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
