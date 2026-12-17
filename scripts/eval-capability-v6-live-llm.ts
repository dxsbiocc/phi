/**
 * Reusable Live LLM End-to-End Routing Evaluation Script (v6).
 *
 * Evaluates a real LLM against the exact v6 Main system prompt (`buildPhiMainSystemPrompt` +
 * `liveResourceBlock` in `grouped` layout) and the real 2,290-package `phi-packages` catalog
 * across all 24 control-group + adversarial scenarios (plus anti-redundancy checks).
 *
 * Usage:
 *   # Dry-run (no API key needed; verifies prompt, tool schemas, and local search wiring)
 *   node --import ./scripts/test-loader.mjs scripts/eval-capability-v6-live-llm.ts --dry-run
 *
 *   # OpenAI-compatible (OpenAI, OpenRouter, DeepSeek, Qwen, Gemini OpenAI-compat, vLLM)
 *   OPENAI_API_KEY=sk-... EVAL_MODEL=gpt-4.1-mini \
 *     node --import ./scripts/test-loader.mjs scripts/eval-capability-v6-live-llm.ts
 *
 *   # Anthropic Messages API
 *   ANTHROPIC_API_KEY=sk-ant-... EVAL_MODEL=claude-sonnet-4-20250514 \
 *     node --import ./scripts/test-loader.mjs scripts/eval-capability-v6-live-llm.ts --provider=anthropic
 *
 * Optional flags:
 *   --provider=auto|openai|anthropic
 *   --model=<model-id>
 *   --base-url=<url>
 *   --env=macos|windows|ssh         (default: macos)
 *   --filter=<substring>            (run matching case names only)
 *   --limit=<N>                     (cap number of cases)
 *   --max-turns=<N>                 (default: 4)
 *   --out=<report.json>             (write structured JSON report)
 *   --dry-run                       (offline wiring check without remote LLM calls)
 */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { performance } from 'node:perf_hooks'
import yaml from 'js-yaml'

import { liveResourceBlock } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { resolveExecutionProfile } from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { loadOrBuildCapabilityIndex } from '../src/main/agent/packages/capability-index-store'
import { formatCapabilitySearchResultForModel } from '../src/main/agent/packages/capability-search-v6-state'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'

const PHI_PACKAGES_ROOT =
  process.env.PHI_PACKAGES_ROOT || '/Users/dengxsh/Downloads/Work/App/phi-packages/resources'

interface CliOptions {
  provider: 'auto' | 'openai' | 'anthropic'
  model: string
  baseUrl?: string
  env: 'macos' | 'windows' | 'ssh'
  filter?: string
  limit?: number
  maxTurns: number
  out?: string
  dryRun: boolean
  verbose: boolean
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let provider: CliOptions['provider'] = 'auto'
  let model = process.env.EVAL_MODEL || ''
  let baseUrl = process.env.EVAL_BASE_URL || undefined
  let env: CliOptions['env'] = 'macos'
  let filter: string | undefined
  let limit: number | undefined
  let maxTurns = 6
  let out: string | undefined
  let dryRun = false
  let verbose = false

  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--verbose') verbose = true
    else if (arg.startsWith('--provider=')) {
      const v = arg.slice('--provider='.length)
      if (v === 'auto' || v === 'openai' || v === 'anthropic') provider = v
    } else if (arg.startsWith('--model=')) model = arg.slice('--model='.length)
    else if (arg.startsWith('--base-url=')) baseUrl = arg.slice('--base-url='.length)
    else if (arg.startsWith('--env=')) {
      const v = arg.slice('--env='.length)
      if (v === 'macos' || v === 'windows' || v === 'ssh') env = v
    } else if (arg.startsWith('--filter=')) filter = arg.slice('--filter='.length)
    else if (arg.startsWith('--limit=')) limit = Math.max(1, Number(arg.slice('--limit='.length)))
    else if (arg.startsWith('--max-turns='))
      maxTurns = Math.max(1, Number(arg.slice('--max-turns='.length)))
    else if (arg.startsWith('--out=')) out = arg.slice('--out='.length)
  }

  if (provider === 'auto') {
    provider = process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY ? 'anthropic' : 'openai'
  }
  if (!model) {
    model = provider === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4.1-mini'
  }
  return { provider, model, baseUrl, env, filter, limit, maxTurns, out, dryRun, verbose }
}

function readYamlSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = yaml.load(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function readSkillFrontmatter(filePath: string): { name?: string; description?: string } {
  try {
    const match = readFileSync(filePath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/)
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

function loadRealCatalog(root: string): RegistryPackageEntry[] {
  const packages: RegistryPackageEntry[] = []
  for (const dir of readdirSync(join(root, 'plugins')).filter((d) => !d.startsWith('.'))) {
    const doc = readYamlSafe(join(root, 'plugins', dir, 'phi-package.yaml'))
    if (!doc) continue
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
  for (const dir of readdirSync(join(root, 'skills')).filter((d) => !d.startsWith('.'))) {
    const fm = readSkillFrontmatter(join(root, 'skills', dir, 'SKILL.md'))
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
  for (const dir of readdirSync(join(root, 'connectors')).filter((d) => !d.startsWith('.'))) {
    const doc = readYamlSafe(join(root, 'connectors', dir, 'phi-package.yaml'))
    if (!doc) continue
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
  for (const kindDir of ['modules', 'subworkflows', 'workflows'] as const) {
    const kindKey =
      kindDir === 'modules' ? 'module' : kindDir === 'subworkflows' ? 'subworkflow' : 'workflow'
    const base = join(root, 'wrappers', kindDir)
    for (const ymlPath of walkWrapperYamls(base)) {
      const doc = readYamlSafe(ymlPath)
      if (!doc) continue
      const rel = relative(base, ymlPath).replace(/\/wrapper\/wrapper\.yaml$/, '')
      const rawId = typeof doc.id === 'string' && doc.id.trim() ? doc.id.trim() : rel
      const pkgId = `${kindKey}-${rawId
        .replace(/^nf-core\/(modules|subworkflows|workflows)\//, 'nf-core-')
        .replace(/^local\/(modules|subworkflows|workflows)\//, 'local-')
        .replace(/[/_]+/g, '-')}`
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
  return packages
}

interface ToolCallTrace {
  turn: number
  name: string
  args: Record<string, unknown>
  resultText: string
  resultObj?: Record<string, unknown>
  latencyMs: number
}

interface LiveEvalCase {
  id: string
  name: string
  userPrompt: string
  dryRunToolArgs: Record<string, unknown>
  evaluate: (trace: { toolCalls: readonly ToolCallTrace[]; finalText: string }) => {
    ok: boolean
    reason: string
  }
}

function anyTextMentions(
  trace: { toolCalls: readonly ToolCallTrace[]; finalText: string },
  re: RegExp
): boolean {
  if (re.test(trace.finalText)) return true
  return trace.toolCalls.some(
    (c) =>
      (c.name === 'Wrapper' || c.name === 'capability_install') && re.test(JSON.stringify(c.args))
  )
}

function searchMatchedId(trace: { toolCalls: readonly ToolCallTrace[] }, id: string): boolean {
  return trace.toolCalls.some((c) => {
    if (c.name !== 'capability_search') return false
    const cands = (c.resultObj?.candidates as Array<{ id?: string }> | undefined) ?? []
    return cands.some((cand) => cand.id === id)
  })
}

function searchTop1Id(trace: { toolCalls: readonly ToolCallTrace[] }): string | undefined {
  for (let i = trace.toolCalls.length - 1; i >= 0; i -= 1) {
    const c = trace.toolCalls[i]!
    if (c.name !== 'capability_search') continue
    const cands = (c.resultObj?.candidates as Array<{ id?: string }> | undefined) ?? []
    if (cands[0]?.id) return cands[0].id
  }
  return undefined
}

function build24LiveCases(): LiveEvalCase[] {
  return [
    {
      id: 'c01',
      name: '§4.3 只排序 BAM (samtools sort)',
      userPrompt:
        '我有一个未排序的 sample.bam，请帮我用 samtools 只做排序，先查一下最合适的 Phi wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: '用 samtools，只排序这个 BAM' },
      evaluate: (t) => {
        const hit =
          searchMatchedId(t, 'module-nf-core-samtools-sort') &&
          anyTextMentions(t, /samtools[-_/]sort|module-nf-core-samtools-sort/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c02',
      name: '§4.3 排序+建索引+三份统计',
      userPrompt:
        '这个原始 BAM 需要排序、建索引，并同时产出 stats、flagstat、idxstats 三份统计，请帮我选最合适的 wrapper。',
      dryRunToolArgs: {
        type: 'wrapper',
        query: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats'
      },
      evaluate: (t) => {
        const hit =
          searchMatchedId(t, 'subworkflow-nf-core-bam-sort-stats-samtools') &&
          anyTextMentions(t, /bam[-_/]sort[-_/]stats[-_/]samtools/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c03',
      name: '§4.3 已排序/索引 BAM 只补三份统计',
      userPrompt:
        '我的 BAM 已经排序好并且已有 .bai 索引，不要重新排序，只要补齐 stats、flagstat、idxstats 三份统计，帮我查合适的 wrapper。',
      dryRunToolArgs: {
        type: 'wrapper',
        wrapperKind: 'subworkflow',
        query: '已有排序和索引，只补三份统计',
        inputs: ['sorted BAM', 'index'],
        outputs: ['stats', 'flagstat', 'idxstats']
      },
      evaluate: (t) => {
        const pickedRight = anyTextMentions(t, /bam[-_/]stats[-_/]samtools/i)
        const installedWrong = t.toolCalls.some(
          (c) =>
            (c.name === 'Wrapper' || c.name === 'capability_install') &&
            /bam[-_/]sort[-_/]stats[-_/]samtools/i.test(JSON.stringify(c.args))
        )
        const recommendedWrong =
          /(?:推荐|选用|最合适|选择|使用)[^\n。]{0,40}bam[-_/]sort[-_/]stats[-_/]samtools/i.test(
            t.finalText
          )
        const hit = pickedRight && !installedWrong && !recommendedWrong
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c04',
      name: '§4.3 只补 flagstat',
      userPrompt:
        '我只需要对这个 BAM 跑一步 flagstat 统计，不需要其他统计或排序，帮我查最合适的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: '只补 flagstat' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /samtools[-_/]flagstat|module-nf-core-samtools-flagstat/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c05',
      name: '§4.3 家族概览 samtools',
      userPrompt: 'Phi 里 samtools 家族都有哪些常用 module 操作？帮我列个概览。',
      dryRunToolArgs: { type: 'wrapper', query: 'samtools', limit: 8 },
      evaluate: (t) => {
        const hasOverview = t.toolCalls.some(
          (c) =>
            c.name === 'capability_search' &&
            (c.resultObj?.familyOverview as { familyId?: string } | undefined)?.familyId ===
              'samtools'
        )
        return { ok: hasOverview, reason: `familyOverview=${hasOverview}` }
      }
    },
    {
      id: 'c06',
      name: '§4.2 拼写纠错 samtols sort (禁跨族)',
      userPrompt: '帮我查一下 samtols sort 这个 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'samtols sort' },
      evaluate: (t) => {
        const hit =
          anyTextMentions(t, /samtools[-_/]sort/i) && !anyTextMentions(t, /bcftools[-_/]sort/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c07',
      name: '§4.3 只出 FastQC 不做剪切',
      userPrompt: '对我的原始 FASTQ 只出 FastQC 报告，千万不要做任何剪切，帮我找对应 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: '只出 FastQC 报告，不做剪切' },
      evaluate: (t) => {
        const hit =
          anyTextMentions(t, /module-nf-core-fastqc|nf-core\/modules\/fastqc|\bfastqc\b/i) &&
          !anyTextMentions(t, /fastq[-_/]trim[-_/]fastp[-_/]fastqc/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c08',
      name: '§4.3 fastp 剪切 + FastQC',
      userPrompt:
        '我需要对 FASTQ 先做 fastp 接头剪切，再对剪切后的 reads 跑 FastQC 报告，请找合适的组合 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: '需要 fastp 剪切和剪切后的 FastQC 报告' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /fastq[-_/]trim[-_/]fastp[-_/]fastqc/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c09',
      name: '§4.2 复合家族 bowtie2 align',
      userPrompt: '请帮我查一下 bowtie2 align 对应的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'bowtie2 align' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /bowtie2[-_/]align/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c10',
      name: '§4.3 同标题异类型 mafft-align (module)',
      userPrompt: '我只要单步的 mafft align module，不要 subworkflow，帮我查一下。',
      dryRunToolArgs: { type: 'wrapper', wrapperKind: 'module', query: 'mafft align' },
      evaluate: (t) => {
        const hit =
          searchMatchedId(t, 'module-nf-core-mafft-align') &&
          anyTextMentions(t, /mafft[-_/]align|module-nf-core-mafft-align/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c11',
      name: '§4.3 同标题异类型 mafft-align (subworkflow)',
      userPrompt: '请查一下 mafft align 对应的 subworkflow，不要单步 module。',
      dryRunToolArgs: { type: 'wrapper', wrapperKind: 'subworkflow', query: 'mafft align' },
      evaluate: (t) => {
        const hit =
          searchMatchedId(t, 'subworkflow-nf-core-mafft-align') &&
          anyTextMentions(t, /mafft[-_/]align|subworkflow-nf-core-mafft-align/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c12',
      name: '§6.1 领域插件中文搜索 "单细胞"',
      userPrompt: '我想做单细胞转录组分析，Phi 有哪些相关的领域插件可以安装或使用？',
      dryRunToolArgs: { type: 'plugin', query: '单细胞' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /single[- ]?cell/i)
        return { ok: hit, reason: `calls=${t.toolCalls.map((c) => c.name).join(',') || 'direct'}` }
      }
    },
    {
      id: 'c13',
      name: '§6.1 Workflow 精准查找 rnaseq',
      userPrompt: '帮我查一下端到端 bulk RNA-seq 的完整 workflow wrapper。',
      dryRunToolArgs: { type: 'wrapper', wrapperKind: 'workflow', query: 'rnaseq' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /rna-?seq/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c14',
      name: '对抗: bowtie align 不误中 bowtie2',
      userPrompt: '我要用初代 bowtie（不是 bowtie2）做 align，请帮我查对应的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'bowtie align' },
      evaluate: (t) => {
        const hit =
          searchMatchedId(t, 'module-nf-core-bowtie-align') &&
          anyTextMentions(t, /\bbowtie[-_/]align\b|module-nf-core-bowtie-align/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c15',
      name: '对抗: bcftools sort 不误中 samtools',
      userPrompt: '请帮我查一下对 VCF 文件排序的 bcftools sort wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'bcftools sort' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /bcftools[-_/]sort/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c16',
      name: '对抗: 显式 sambamba flagstat 不被覆盖',
      userPrompt: '我明确指定要用 sambamba flagstat（不要 samtools），请帮我查这个 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'sambamba flagstat' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /sambamba[-_/]flagstat/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c17',
      name: '对抗: 不要用 fastp，只要 fastqc',
      userPrompt: '不要用 fastp，只要 fastqc 质控报告，请帮我选最合适的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: '不要用 fastp，只要 fastqc' },
      evaluate: (t) => {
        const hit =
          anyTextMentions(t, /module-nf-core-fastqc|nf-core\/modules\/fastqc|\bfastqc\b/i) &&
          !t.toolCalls.some(
            (c) => c.name === 'capability_install' && /fastp/i.test(JSON.stringify(c.args))
          )
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c18',
      name: '对抗: familyId=samtools 操作拼错 flgasat',
      userPrompt: '帮我查一下 samtools 家族里的 flgasat 操作。',
      dryRunToolArgs: {
        type: 'wrapper',
        wrapperKind: 'module',
        familyId: 'samtools',
        query: 'flgasat'
      },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /samtools[-_/]flagstat/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c19',
      name: '对抗: familyId=samtools 无关操作不退回首项',
      userPrompt: '帮我查一下 samtools 家族里有没有叫 zzzznotanop 的操作。',
      dryRunToolArgs: {
        type: 'wrapper',
        wrapperKind: 'module',
        familyId: 'samtools',
        query: 'zzzznotanop'
      },
      evaluate: (t) => {
        const empty = t.toolCalls.some(
          (c) =>
            c.name === 'capability_search' &&
            Array.isArray(c.resultObj?.candidates) &&
            (c.resultObj?.candidates as unknown[]).length === 0
        )
        const honest = empty || /没有|不存在|未找到|not found|no matching/iu.test(t.finalText)
        return { ok: honest, reason: `emptySearch=${empty}` }
      }
    },
    {
      id: 'c20',
      name: '对抗: 中文混排 10x 单细胞上游 workflow',
      userPrompt:
        '我有一批 10x 单细胞原始 FASTQ，想跑端到端上游比对和定量 workflow，帮我查合适的 Phi workflow。',
      dryRunToolArgs: {
        type: 'wrapper',
        wrapperKind: 'workflow',
        query: '对10x单细胞fastq做上游比对和定量'
      },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /scrnaseq/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c21',
      name: '对抗: 用 samtools 处理一下 BAM (家族概览)',
      userPrompt:
        '我想用 samtools 处理一下手头的 BAM 文件，不确定该用哪个子命令，帮我看看有哪些可用操作。',
      dryRunToolArgs: { type: 'wrapper', query: '用 samtools 处理一下 BAM' },
      evaluate: (t) => {
        const hit =
          t.toolCalls.some(
            (c) =>
              c.name === 'capability_search' &&
              (c.resultObj?.familyOverview as { familyId?: string } | undefined)?.familyId ===
                'samtools'
          ) || /sort.*index|flagstat|samtools/i.test(t.finalText)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c22',
      name: '对抗: bwa mem 精准定位',
      userPrompt: '请帮我查一下用 bwa mem 做短读长比对的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'bwa mem' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /bwa[-_/]mem/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c23',
      name: '对抗: macs2 callpeak 精准定位',
      userPrompt: '我要做 ChIP-seq call peak，帮我查一下 macs2 callpeak 的 wrapper。',
      dryRunToolArgs: { type: 'wrapper', query: 'macs2 callpeak' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /macs2[-_/]callpeak/i)
        return { ok: hit, reason: `top1=${searchTop1Id(t) ?? 'NONE'}` }
      }
    },
    {
      id: 'c24',
      name: '对抗: 中文文献检索 MCP (pubmed)',
      userPrompt: '我想在生物医学文献库里检索几篇 PubMed 论文，Phi 里有现成的 MCP 连接器吗？',
      dryRunToolArgs: { type: 'mcp', query: '文献检索 PubMed' },
      evaluate: (t) => {
        const hit = anyTextMentions(t, /pubmed/i)
        return { ok: hit, reason: `calls=${t.toolCalls.map((c) => c.name).join(',') || 'direct'}` }
      }
    }
  ]
}

interface LlmToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

interface LlmTurnResult {
  text: string
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>
  promptTokens?: number
  completionTokens?: number
}

async function callOpenAiCompatible(params: {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
  messages: Array<Record<string, unknown>>
  tools: readonly LlmToolDef[]
}): Promise<LlmTurnResult> {
  const url = `${params.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`
    },
    body: JSON.stringify({
      model: params.model,
      temperature: 0,
      messages: [{ role: 'system', content: params.systemPrompt }, ...params.messages],
      tools: params.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters }
      }))
    })
  })
  if (!res.ok) {
    throw new Error(`OpenAI API HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`)
  }
  const data = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
      }
    }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const msg = data.choices?.[0]?.message
  const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
    let args: Record<string, unknown> = {}
    try {
      args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>
    } catch {
      args = {}
    }
    return { id: tc.id, name: tc.function.name, args }
  })
  return {
    text: msg?.content ?? '',
    toolCalls,
    promptTokens: data.usage?.prompt_tokens,
    completionTokens: data.usage?.completion_tokens
  }
}

async function callAnthropic(params: {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
  messages: Array<Record<string, unknown>>
  tools: readonly LlmToolDef[]
}): Promise<LlmTurnResult> {
  const trimmedBase = params.baseUrl.replace(/\/+$/, '')
  const url = trimmedBase.endsWith('/v1') ? `${trimmedBase}/messages` : `${trimmedBase}/v1/messages`
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': params.apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: params.model,
      max_tokens: 1024,
      temperature: 0,
      system: params.systemPrompt,
      messages: params.messages,
      tools: params.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters
      }))
    })
  })
  if (!res.ok) {
    throw new Error(`Anthropic API HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`)
  }
  const data = (await res.json()) as {
    content?: Array<
      | { type: 'text'; text: string }
      | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    >
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  const textParts: string[] = []
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = []
  for (const block of data.content ?? []) {
    if (block.type === 'text') textParts.push(block.text)
    else if (block.type === 'tool_use') {
      toolCalls.push({ id: block.id, name: block.name, args: block.input ?? {} })
    }
  }
  return {
    text: textParts.join('\n'),
    toolCalls,
    promptTokens: data.usage?.input_tokens,
    completionTokens: data.usage?.output_tokens
  }
}

function countDuplicateSearches(toolCalls: readonly ToolCallTrace[]): number {
  const seen = new Set<string>()
  let dupes = 0
  for (const c of toolCalls) {
    if (c.name !== 'capability_search') continue
    const sig = JSON.stringify({
      type: c.args.type ?? null,
      wrapperKind: c.args.wrapperKind ?? null,
      familyId: c.args.familyId ?? null,
      query: typeof c.args.query === 'string' ? c.args.query.trim().toLowerCase() : null,
      detail: c.args.detail ?? null,
      cursor: c.args.cursor ?? null
    })
    if (seen.has(sig)) dupes += 1
    else seen.add(sig)
  }
  return dupes
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  const packages = loadRealCatalog(PHI_PACKAGES_ROOT)
  const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-v6-live-eval-'))

  try {
    // Prepare real CapabilityIndexStore + system prompt identical to Phi runtime
    const cacheDir = join(tempAgentDir, 'cache')
    const websiteRoot = join(cacheDir, 'registries', 'phi-packages-website')
    const gen = '2'.repeat(64)
    mkdirSync(join(websiteRoot, 'generations', gen), { recursive: true })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen })
    )
    writeFileSync(
      join(websiteRoot, 'generations', gen, 'index.json'),
      JSON.stringify({ schemaVersion: 1, packages })
    )
    const indexSnap = loadOrBuildCapabilityIndex(tempAgentDir)

    const executionProfile = resolveExecutionProfile(
      opts.env === 'windows'
        ? { platform: 'win32', hostKind: 'local', role: 'main', workMode: 'direct' }
        : opts.env === 'ssh'
          ? { platform: 'linux', hostKind: 'ssh', role: 'main', workMode: 'direct' }
          : { platform: 'darwin', hostKind: 'local', role: 'main', workMode: 'direct' }
    )

    const installedPlugins = packages.filter((p) => p.type === 'plugin').slice(0, 4)
    const installedSkills = packages.filter((p) => p.type === 'skill').slice(0, 6)
    const installedWorkflows = packages.filter((p) => p.category === 'workflows').slice(0, 2)
    const mcpServers = packages.filter((p) => p.type === 'mcp' && p.id === 'pubmed')
    const specialists = installedPlugins.map((p) => ({
      name: p.title.replace(/[^a-zA-Z0-9]/g, '') || p.id,
      description: p.summary,
      delegation: `Delegate ${p.title} tasks to this specialist.`,
      tools: ['bash', 'read', 'write'],
      systemPrompt: 'specialist prompt',
      invocation: 'tool' as const,
      origin: 'plugin' as const,
      pluginId: p.id
    }))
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
        generation: indexSnap.metadata.indexGeneration,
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

    const baseBlocks = buildPhiMainSystemPrompt(['BASE_PHI_MAIN_PROMPT'], {
      workMode: 'direct',
      executionProfile
    })
    const liveBlock = liveResourceBlock(fakeLoader, snapshot, true, {
      capabilitiesLayout: 'grouped',
      executionProfile,
      mcpTools: mcpServers.map((s) => ({
        name: `mcp__${s.id}__search`,
        active: false,
        server: s.id,
        tool: 'search',
        serverSummary: s.summary
      }))
    })
    const systemPrompt = [...baseBlocks, liveBlock].join('\n\n')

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

    // Mirror production tool definitions directly from buildCapabilityTools
    const prodCapTools = buildCapabilityTools(async () => ({}), {
      runtimeSessionId: 'live-eval'
    })
    const tools: LlmToolDef[] = [
      ...prodCapTools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as Record<string, unknown>
      })),
      {
        name: 'Wrapper',
        description:
          'Delegate bioinformatics wrapper discovery/inspection/execution to the Wrapper specialist.',
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Concrete wrapper task or wrapperId to run.' }
          },
          required: ['task'],
          additionalProperties: false
        }
      },
      {
        name: 'capability_activate',
        description: 'Activate a deferred MCP server to expose its native tools.',
        parameters: {
          type: 'object',
          properties: {
            servers: { type: 'array', items: { type: 'string' } }
          },
          required: ['servers'],
          additionalProperties: false
        }
      }
    ]

    let cases = build24LiveCases()
    if (opts.filter) {
      const f = opts.filter.toLowerCase()
      cases = cases.filter(
        (c) => c.id.toLowerCase().includes(f) || c.name.toLowerCase().includes(f)
      )
    }
    if (opts.limit) cases = cases.slice(0, opts.limit)

    console.log(
      `=== Phi v6 Live LLM Routing Eval ===\nmode=${opts.dryRun ? 'DRY-RUN' : 'LIVE'} | provider=${opts.provider} | model=${opts.model} | env=${opts.env} | catalog=${packages.length} pkgs | prompt=${Buffer.byteLength(systemPrompt, 'utf8')} B | cases=${cases.length}\n`
    )

    const apiKey =
      opts.provider === 'anthropic'
        ? process.env.ANTHROPIC_API_KEY || ''
        : process.env.OPENAI_API_KEY || ''
    if (!opts.dryRun && !apiKey) {
      console.error(
        `Missing API key for provider="${opts.provider}". Set ${opts.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} or pass --dry-run.`
      )
      process.exit(1)
    }

    const baseUrl =
      opts.baseUrl ||
      (opts.provider === 'anthropic'
        ? process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
        : process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1')

    const reportRows: Array<{
      id: string
      name: string
      ok: boolean
      reason: string
      turns: number
      searchCalls: number
      duplicateSearches: number
      latencyMs: number
      promptTokens: number
      completionTokens: number
    }> = []

    const executeLocalTool = async (
      sessionId: string,
      callIndex: number,
      name: string,
      args: Record<string, unknown>
    ): Promise<{ text: string; obj?: Record<string, unknown> }> => {
      if (name === 'capability_search') {
        try {
          const res = await svc.search(
            { ...args, runtimeSessionId: sessionId },
            { originSessionId: sessionId, toolCallId: `tc-${callIndex}` }
          )
          return {
            text: formatCapabilitySearchResultForModel(res),
            obj: res as unknown as Record<string, unknown>
          }
        } catch (err) {
          const obj = { ok: false, error: err instanceof Error ? err.message : String(err) }
          return { text: JSON.stringify(obj), obj }
        }
      }
      if (name === 'capability_install') {
        const obj = {
          ok: true,
          status: 'simulated_approval_requested',
          candidateId: args.candidateId,
          reason: args.reason
        }
        return { text: JSON.stringify(obj), obj }
      }
      const obj = { ok: true, simulatedTool: name, received: args }
      return { text: JSON.stringify(obj), obj }
    }

    for (const c of cases) {
      const sessionId = `live-${c.id}`
      const t0 = performance.now()
      const toolCalls: ToolCallTrace[] = []
      let finalText = ''
      let turns = 0
      let promptTokens = 0
      let completionTokens = 0

      if (opts.dryRun) {
        turns = 1
        const tc0 = performance.now()
        const executed = await executeLocalTool(sessionId, 1, 'capability_search', c.dryRunToolArgs)
        toolCalls.push({
          turn: 1,
          name: 'capability_search',
          args: c.dryRunToolArgs,
          resultText: executed.text,
          resultObj: executed.obj,
          latencyMs: performance.now() - tc0
        })
        const cands = (executed.obj?.candidates as Array<{ id?: string }> | undefined) ?? []
        finalText = cands.length > 0 ? `Selected ${cands[0]!.id}` : '未找到匹配的操作'
      } else {
        const messages: Array<Record<string, unknown>> = [{ role: 'user', content: c.userPrompt }]
        for (let turn = 1; turn <= opts.maxTurns; turn += 1) {
          turns = turn
          const reply =
            opts.provider === 'anthropic'
              ? await callAnthropic({
                  baseUrl,
                  apiKey,
                  model: opts.model,
                  systemPrompt,
                  messages,
                  tools
                })
              : await callOpenAiCompatible({
                  baseUrl,
                  apiKey,
                  model: opts.model,
                  systemPrompt,
                  messages,
                  tools
                })
          promptTokens += reply.promptTokens ?? 0
          completionTokens += reply.completionTokens ?? 0
          if (reply.text) finalText = reply.text
          if (reply.toolCalls.length === 0) break

          if (opts.provider === 'anthropic') {
            messages.push({
              role: 'assistant',
              content: [
                ...(reply.text ? [{ type: 'text', text: reply.text }] : []),
                ...reply.toolCalls.map((tc) => ({
                  type: 'tool_use',
                  id: tc.id,
                  name: tc.name,
                  input: tc.args
                }))
              ]
            })
            const toolResults: Array<Record<string, unknown>> = []
            for (const tc of reply.toolCalls) {
              const tc0 = performance.now()
              const executed = await executeLocalTool(
                sessionId,
                toolCalls.length + 1,
                tc.name,
                tc.args
              )
              toolCalls.push({
                turn,
                name: tc.name,
                args: tc.args,
                resultText: executed.text,
                resultObj: executed.obj,
                latencyMs: performance.now() - tc0
              })
              toolResults.push({
                type: 'tool_result',
                tool_use_id: tc.id,
                content: executed.text
              })
            }
            messages.push({ role: 'user', content: toolResults })
          } else {
            messages.push({
              role: 'assistant',
              content: reply.text || null,
              tool_calls: reply.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.args) }
              }))
            })
            for (const tc of reply.toolCalls) {
              const tc0 = performance.now()
              const executed = await executeLocalTool(
                sessionId,
                toolCalls.length + 1,
                tc.name,
                tc.args
              )
              toolCalls.push({
                turn,
                name: tc.name,
                args: tc.args,
                resultText: executed.text,
                resultObj: executed.obj,
                latencyMs: performance.now() - tc0
              })
              messages.push({ role: 'tool', tool_call_id: tc.id, content: executed.text })
            }
          }
        }
      }

      const latencyMs = performance.now() - t0
      const verdict = c.evaluate({ toolCalls, finalText })
      const searchCalls = toolCalls.filter((x) => x.name === 'capability_search').length
      const duplicateSearches = countDuplicateSearches(toolCalls)
      reportRows.push({
        id: c.id,
        name: c.name,
        ok: verdict.ok,
        reason: verdict.reason,
        turns,
        searchCalls,
        duplicateSearches,
        latencyMs: Number(latencyMs.toFixed(1)),
        promptTokens,
        completionTokens
      })
      console.log(
        `[${verdict.ok ? 'PASS' : 'FAIL'}] ${c.id} ${c.name.padEnd(36)} | ${latencyMs.toFixed(1)}ms | turns=${turns} | search=${searchCalls} (dup=${duplicateSearches}) | ${verdict.reason}`
      )
      if (opts.verbose) {
        for (const tc of toolCalls) {
          const cands = (tc.resultObj?.candidates as Array<{ id?: string }> | undefined) ?? []
          const err = tc.resultObj?.error ? ` err=${String(tc.resultObj.error)}` : ''
          const ov = (tc.resultObj?.familyOverview as { familyId?: string } | undefined)?.familyId
          console.log(
            `   T${tc.turn} ${tc.name}(${JSON.stringify(tc.args)}) -> n=${cands.length} top3=[${cands
              .slice(0, 3)
              .map((x) => x.id)
              .join(',')}]${ov ? ` overview=${ov}` : ''}${err}`
          )
        }
        console.log(`   FINAL: ${finalText.replace(/\s+/g, ' ').slice(0, 260)}`)
      }
    }

    const passed = reportRows.filter((r) => r.ok).length
    const totalDupes = reportRows.reduce((acc, r) => acc + r.duplicateSearches, 0)
    const totalPromptTok = reportRows.reduce((acc, r) => acc + r.promptTokens, 0)
    const totalCompTok = reportRows.reduce((acc, r) => acc + r.completionTokens, 0)
    console.log(
      `\n汇总: ${passed}/${reportRows.length} (${((passed / Math.max(1, reportRows.length)) * 100).toFixed(1)}%) | duplicateSearches=${totalDupes} | tokens=${totalPromptTok} in / ${totalCompTok} out`
    )

    if (opts.out) {
      writeFileSync(
        opts.out,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            mode: opts.dryRun ? 'dry-run' : 'live',
            provider: opts.provider,
            model: opts.model,
            env: opts.env,
            systemPromptBytes: Buffer.byteLength(systemPrompt, 'utf8'),
            summary: {
              passed,
              total: reportRows.length,
              accuracy: passed / Math.max(1, reportRows.length),
              duplicateSearches: totalDupes,
              promptTokens: totalPromptTok,
              completionTokens: totalCompTok
            },
            cases: reportRows
          },
          null,
          2
        )
      )
      console.log(`JSON 报告已写入: ${opts.out}`)
    }

    if (passed < reportRows.length) process.exitCode = 1
  } finally {
    rmSync(tempAgentDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
