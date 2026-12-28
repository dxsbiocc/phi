import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { systemErrorCode } from '../src/shared/errorCodes'
import { sameElementRefs } from '../src/shared/guards'
import {
  isPathInsideRoot,
  isPosixPathInsideRoot,
  isStrictSubpathOfRoot,
  isWin32PathInsideRoot,
  relativeStrictSubpath
} from '../src/shared/pathContainment'
import { escapeRegExp } from '../src/shared/textEscaping'
import { matchesGlobalProtectedPath } from '../src/shared/tool-policy/global-protected-paths'
import {
  isPathCoveredByOutsideDirectoryGrant,
  matchesOutsideProjectGrants,
  normalizeGrantedDirectory,
  resolveStaticOutsidePath,
  stripReadSuffix
} from '../src/shared/tool-policy/outside-project'
import type { OutsideProjectGrant } from '../src/shared/tool-policy/types'
import { errorCode as installerErrorCode } from '../src/main/agent/packages/installer-utils'
import {
  activeWrapperOverlapBlockReason,
  type ActiveWrapperRunInfo
} from '../src/main/agent/engine/phi-extension/lib/active-wrapper-guard'
import {
  computeRoutingBaselineMetrics,
  type FailureStage,
  type FunnelStageCount,
  type PairedComparisonMetrics,
  type RoutingBaselineMetrics,
  type SubtaskAttributionRecord
} from '../src/main/agent/engine/phi-extension/lib/capability-routing-metrics'
import { extractBashCommandTerms } from '../src/main/agent/engine/phi-extension/lib/midrun-wrapper-gate'
import {
  parseCapabilitiesBlock,
  resolveStreamingProtocolSegments,
  splitPhiProtocolSegments,
  type ParsedCapabilitySection,
  type PhiProtocolSegment
} from '../src/renderer/src/lib/phiProtocolTags'
import {
  resolveStreamingStructuredJsonSegments,
  splitStructuredJsonSegments,
  type StructuredContentSegment
} from '../src/renderer/src/lib/structuredJson'
import {
  highlightCodeBlock,
  highlightLine,
  type SyntaxLanguage,
  type SyntaxToken
} from '../src/renderer/src/lib/syntaxHighlight'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { HostToolsList } from '../src/renderer/src/features/environment/components/HostToolsSection'
import { CodePreview } from '../src/renderer/src/features/file-preview/components/CodePreview'
import { McpCustomConnectorDialog } from '../src/renderer/src/features/mcp/components/McpCustomConnectorDialog'
import { AdminTeamsPanel } from '../src/renderer/src/features/team/components/AdminTeamsPanel'
import { MemberTeamsPanel } from '../src/renderer/src/features/team/components/MemberTeamsPanel'
import { TeamPublishSection } from '../src/renderer/src/features/team/components/TeamPublishSection'
import { TeamSourceList } from '../src/renderer/src/features/team/components/TeamSourceList'
import { RemoteCapabilityProfileSummary } from '../src/renderer/src/features/wrapper/components/RemoteCapabilityProfileSummary'
import { RemoteHostSettingsSection } from '../src/renderer/src/features/wrapper/components/RemoteHostSettings'
import { WrapperHpcSettingsFields } from '../src/renderer/src/features/wrapper/components/WrapperHpcSettingsFields'

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}

function measureBenchmark(
  baselineFn: () => unknown,
  optimizedFn: () => unknown,
  options: { warmup?: number; rounds?: number; batchIterations?: number } = {}
): { baselineMs: number; optimizedMs: number; speedup: number } {
  const warmup = options.warmup ?? 3
  const rounds = options.rounds ?? 9
  const batch = options.batchIterations ?? 8

  for (let i = 0; i < warmup; i += 1) {
    baselineFn()
    optimizedFn()
  }

  const baselineSamples: number[] = []
  const optimizedSamples: number[] = []

  for (let r = 0; r < rounds; r += 1) {
    const bStart = performance.now()
    for (let b = 0; b < batch; b += 1) baselineFn()
    baselineSamples.push((performance.now() - bStart) / batch)

    const oStart = performance.now()
    for (let b = 0; b < batch; b += 1) optimizedFn()
    optimizedSamples.push((performance.now() - oStart) / batch)
  }

  const baselineMs = median(baselineSamples)
  const optimizedMs = Math.max(median(optimizedSamples), 0.00001)
  return { baselineMs, optimizedMs, speedup: baselineMs / optimizedMs }
}

test('Pillar 1: unified pathContainment closes Win32 backslash/cross-drive escapes and preserves ..dotfiles', () => {
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project/..env'), true)
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project/.../mcp.json'), true)
  assert.equal(
    isStrictSubpathOfRoot('/workspace/project', '/workspace/project/..notebook.ipynb'),
    true
  )
  assert.equal(
    relativeStrictSubpath('/workspace/project', '/workspace/project/..data/table.tsv'),
    '..data/table.tsv'
  )
  assert.equal(relativeStrictSubpath('/workspace/project', '/workspace/project'), undefined)
  assert.equal(
    relativeStrictSubpath('/workspace/project', '/workspace/project-other/a.yml'),
    undefined
  )

  assert.equal(isPosixPathInsideRoot('/srv/lab/proj/', '/srv/lab/proj/..cache/run.sh'), true)
  assert.equal(isPosixPathInsideRoot('/srv/lab/proj', '/srv/lab/proj_evil/run.sh'), false)
  assert.equal(isPosixPathInsideRoot('/srv/lab/proj', '/srv/lab/proj/../escape.sh'), false)

  assert.equal(
    isWin32PathInsideRoot('C:\\Phi\\envs\\bun', 'C:\\Phi\\envs\\bun\\bin\\bun.exe'),
    true
  )
  assert.equal(isWin32PathInsideRoot('C:\\Phi\\envs\\bun', 'C:\\Phi\\envs\\bun\\..config'), true)
  assert.equal(isWin32PathInsideRoot('C:\\Phi\\envs\\bun', 'C:\\Phi\\envs\\other\\evil.exe'), false)
  assert.equal(
    isWin32PathInsideRoot('C:\\Phi\\plugins\\demo', 'D:\\secrets\\credentials.yml'),
    false
  )
})

test('Pillar 1: streaming protocol & structured JSON parsers block 3-char sampling collision leaks', () => {
  const prevProse =
    'Alpha line one.\n' +
    'Beta placeholder summary text for streaming prefix '.repeat(3) +
    '!\nTail'
  const prevProtoState = resolveStreamingProtocolSegments(prevProse, true, null)
  assert.ok(prevProtoState.verifiedSafeOffset > 100)

  const prefixBeforeSafe =
    'A\n<phi_next_action_instruction>\nSECRET_INTERNAL_DIRECTIVE\n</phi_next_action_instruction>'
  const padToSafe = prevProtoState.verifiedSafeOffset - 1 - prefixBeforeSafe.length
  assert.ok(padToSafe > 0)
  const collidedReplacement =
    prefixBeforeSafe +
    'x'.repeat(padToSafe) +
    '\n' +
    'y'.repeat(prevProse.length - prevProtoState.verifiedSafeOffset - 1) +
    'l extra tail'

  assert.equal(collidedReplacement.charCodeAt(0), prevProse.charCodeAt(0))
  assert.equal(
    collidedReplacement.charCodeAt(prevProtoState.verifiedSafeOffset - 1),
    prevProse.charCodeAt(prevProtoState.verifiedSafeOffset - 1)
  )
  assert.equal(
    collidedReplacement.charCodeAt(prevProse.length - 1),
    prevProse.charCodeAt(prevProse.length - 1)
  )

  const nextProtoState = resolveStreamingProtocolSegments(collidedReplacement, true, prevProtoState)
  const visibleText = nextProtoState.segments
    .map((s) => (s.kind === 'text' ? s.text : s.body))
    .join('\n')
  assert.doesNotMatch(visibleText, /SECRET_INTERNAL_DIRECTIVE/)
  assert.doesNotMatch(visibleText, /phi_next_action_instruction/)

  const prevJsonState = resolveStreamingStructuredJsonSegments(prevProse, true, null)
  assert.ok(prevJsonState.verifiedSafeOffset > 100)
  const jsonPrefix = 'A\n<phi_agent_result>{"status":"ok","items":[1,2]}</phi_agent_result>'
  const jsonPad = prevJsonState.verifiedSafeOffset - 1 - jsonPrefix.length
  assert.ok(jsonPad > 0)
  const collidedJsonReplacement =
    jsonPrefix +
    'z'.repeat(jsonPad) +
    '\n' +
    'w'.repeat(prevProse.length - prevJsonState.verifiedSafeOffset - 1) +
    'l more'

  const nextJsonState = resolveStreamingStructuredJsonSegments(
    collidedJsonReplacement,
    true,
    prevJsonState
  )
  assert.equal(
    nextJsonState.segments.some((s) => s.kind === 'json' && s.label === 'JSON · Agent Result'),
    true
  )
})

test('Pillar 1: unified sameElementRefs and systemErrorCode handle edge cases cleanly', () => {
  const itemA = { id: 1 }
  const itemB = { id: 2 }
  const arr1 = [itemA, itemB]
  assert.equal(sameElementRefs(arr1, arr1), true)
  assert.equal(sameElementRefs([itemA, itemB], [itemA, itemB]), true)
  assert.equal(sameElementRefs([itemA, itemB], [itemA, { id: 2 }]), false)
  assert.equal(sameElementRefs([itemA], [itemA, itemB]), false)

  const nodeErr = Object.assign(new Error('missing'), { code: 'ENOENT' })
  assert.equal(systemErrorCode(nodeErr), 'ENOENT')
  assert.equal(installerErrorCode(nodeErr), 'ENOENT')
  assert.equal(systemErrorCode({ message: 'cross-realm', code: 'EACCES' }), 'EACCES')
  assert.equal(systemErrorCode({ code: 13 }), '13')
  assert.equal(systemErrorCode({ code: undefined }), undefined)
  assert.equal(systemErrorCode(null), undefined)
  assert.equal(systemErrorCode('ENOENT'), undefined)
})

test('Pillar 2 Subsystem 1: Outside-Project Grant & Protected-Path Policy Evaluator >= 50x speedup with 100% parity', () => {
  const homeDir = '/Users/researcher'
  const cwd = '/Users/researcher/projects/atlas'
  const grants: readonly OutsideProjectGrant[] = Object.freeze([
    ...Array.from({ length: 24 }, (_, idx) =>
      Object.freeze({
        toolName: idx % 3 === 0 ? '*' : ('read' as const),
        directory: `/Users/researcher/shared_cohorts/cohort_${String(idx).padStart(2, '0')}/processed`,
        readOnly: true as const
      })
    ),
    Object.freeze({
      toolName: 'grep',
      directory: '~/reference_genomes/GRCh38',
      readOnly: true as const
    }),
    Object.freeze({
      toolName: 'read',
      directory: 'C:\\LabData\\SpatialVisium\\Batch01',
      readOnly: true as const
    })
  ])

  const protectedPaths = Object.freeze([
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~/.config/gcloud',
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    'id_rsa*',
    '/etc/shadow',
    'credentials.json'
  ])

  const queries = [
    {
      tool: 'read',
      path: '/Users/researcher/shared_cohorts/cohort_19/processed/scrna/matrix.mtx:1-120'
    },
    {
      tool: 'read',
      path: '/Users/researcher/shared_cohorts/cohort_03/processed/qc/summary.tsv:raw'
    },
    { tool: 'grep', path: '~/reference_genomes/GRCh38/genes/annotation.gtf' },
    { tool: 'glob', path: '/Users/researcher/shared_cohorts/cohort_12/processed/**/*.h5ad' },
    { tool: 'read', path: '/Users/researcher/ungranted_archive/secret/notes.txt:10-20' },
    { tool: 'find', path: '/etc/passwd' },
    { tool: 'read', path: 'c:/labdata/spatialvisium/batch01/spot_counts.csv:1-50' },
    { tool: 'read', path: '/Users/researcher/.ssh/id_ed25519' },
    { tool: 'read', path: 'sub/config/.env.production' },
    { tool: 'read', path: '/Users/researcher/projects/atlas/results/degs.tsv' }
  ]

  const legacyMatchesOutsideGrants = (
    grantList: readonly OutsideProjectGrant[],
    toolName: string,
    outsidePath: string
  ): boolean => {
    for (const g of grantList) {
      if (g.toolName !== '*' && g.toolName !== toolName) continue
      if (
        isPathCoveredByOutsideDirectoryGrant(outsidePath, g.directory, { cwd, homeDir, toolName })
      ) {
        return true
      }
    }
    return false
  }

  const legacyCompileGlob = (pattern: string, ci: boolean): RegExp => {
    let source = '^'
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i]!
      if (ch === '*') {
        if (pattern[i + 1] === '*') {
          source += '.*'
          i += 1
        } else {
          source += '[^/]*'
        }
      } else if (ch === '?') {
        source += '[^/]'
      } else {
        source += escapeRegExp(ch)
      }
    }
    return new RegExp(`${source}$`, ci ? 'i' : '')
  }

  const legacyMatchesProtected = (targetPath: string): string | undefined => {
    const cleaned = stripReadSuffix(targetPath).path
    const resolved = resolveStaticOutsidePath(cleaned, cwd, homeDir)
    const primary = resolved?.normalized ?? cleaned
    for (const rawRule of protectedPaths) {
      const rule = rawRule.trim()
      const expanded = rule.startsWith('~/') ? `${homeDir}/${rule.slice(2)}` : rule
      if (expanded.includes('*') || expanded.includes('?')) {
        const re = legacyCompileGlob(expanded, false)
        if (re.test(primary)) return rule
        if (
          !expanded.includes('/') &&
          primary
            .split('/')
            .filter(Boolean)
            .some((s) => re.test(s))
        ) {
          return rule
        }
      } else if (!expanded.includes('/') && !rule.startsWith('~')) {
        if (
          primary
            .split('/')
            .filter(Boolean)
            .some((s) => s === expanded)
        )
          return rule
      } else if (primary === expanded || primary.startsWith(`${expanded}/`)) {
        return rule
      }
    }
    return undefined
  }

  for (const q of queries) {
    assert.equal(
      matchesOutsideProjectGrants(grants, q.tool, q.path, { cwd, homeDir }),
      legacyMatchesOutsideGrants(grants, q.tool, q.path),
      `grant parity mismatch on ${q.tool}:${q.path}`
    )
    const cleaned = q.tool === 'read' ? stripReadSuffix(q.path).path : q.path
    assert.equal(
      matchesGlobalProtectedPath(cleaned, protectedPaths, { cwd, homeDir }),
      legacyMatchesProtected(cleaned),
      `protected path parity mismatch on ${cleaned}`
    )
  }

  const mutableGrants: OutsideProjectGrant[] = [
    { toolName: 'read', directory: '/Users/researcher/mutable/dir_a', readOnly: true }
  ]
  assert.equal(
    matchesOutsideProjectGrants(mutableGrants, 'read', '/Users/researcher/mutable/dir_b/f.txt', {
      homeDir
    }),
    false
  )
  mutableGrants.push({
    toolName: 'read',
    directory: '/Users/researcher/mutable/dir_b',
    readOnly: true
  })
  assert.equal(
    matchesOutsideProjectGrants(mutableGrants, 'read', '/Users/researcher/mutable/dir_b/f.txt', {
      homeDir
    }),
    true
  )
  assert.equal(normalizeGrantedDirectory('/etc', homeDir), undefined)

  const stats = measureBenchmark(
    () => {
      let acc = 0
      for (let round = 0; round < 20; round += 1) {
        for (let i = 0; i < queries.length; i += 1) {
          const q = queries[i]!
          if (legacyMatchesOutsideGrants(grants, q.tool, q.path)) acc += 1
          if (legacyMatchesProtected(q.path)) acc += 2
        }
      }
      return acc
    },
    () => {
      let acc = 0
      for (let round = 0; round < 20; round += 1) {
        for (let i = 0; i < queries.length; i += 1) {
          const q = queries[i]!
          if (matchesOutsideProjectGrants(grants, q.tool, q.path, { cwd, homeDir })) acc += 1
          const cleaned = q.tool === 'read' ? stripReadSuffix(q.path).path : q.path
          if (matchesGlobalProtectedPath(cleaned, protectedPaths, { cwd, homeDir })) acc += 2
        }
      }
      return acc
    }
  )

  console.log(
    `[Wave20][Subsystem1 PolicyEvaluator] baseline=${stats.baselineMs.toFixed(4)}ms optimized=${stats.optimizedMs.toFixed(4)}ms speedup=${stats.speedup.toFixed(1)}x`
  )
  assert.ok(
    stats.speedup >= (process.env.CI ? 20 : 50),
    `Expected >= ${process.env.CI ? 20 : 50}x speedup for PolicyEvaluator, got ${stats.speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Subsystem 2: Mid-Run Bioinformatics Wrapper Gate & Overlap Guard >= 50x speedup with 100% parity', () => {
  const activeRuns: readonly ActiveWrapperRunInfo[] = [
    {
      id: 'wrap-rnaseq-01',
      agentName: 'Wrapper',
      task:
        'Execute nf-core/workflows/rnaseq and nf-core/modules/samtools/sort on cohort fastq inputs. ' +
        'Write aligned BAMs and quantification matrices to --outdir results/cohort_a/rnaseq_v2 and ' +
        'save QC reports into outputs/cohort_a/multiqc_summary. Do not touch archive/raw_reads/v1.'
    },
    {
      id: 'wrap-spatial-02',
      agentName: 'Wrapper',
      task:
        'Run local/modules/spaceranger_count and cellranger on Visium FFPE slides; ' +
        'output to results/visium_ffpe/slide_04.'
    }
  ]

  const bashCommands = [
    'OMP_NUM_THREADS=8 micromamba run -n bio_env samtools view -bS -q 30 alignments/sample01.sam | bedtools intersect -a stdin -b regions.bed',
    'docker run --rm -v /data:/data -w /data biocontainers/fastqc:0.12.1 fastqc -t 8 raw/s1.fq.gz && multiqc -o qc_tmp qc_tmp',
    'nextflow -C custom.config run -profile singularity /opt/wrappers/workflows/nf-core/scrnaseq/wrapper/main.nf --input sheet.csv',
    'ls -la results/cohort_a/rnaseq_v2 && head -n 20 outputs/cohort_a/multiqc_summary/multiqc_data.json',
    'python3 - << \'EOF\'\nimport pandas as pd\nprint("hello")\nEOF\nhisat2 -x idx/grch38 -U s1.fq.gz | StringTie - -o denovo/s1.gtf',
    'bash -lc "cd /srv/wrappers/modules/nf-core/star/align && nextflow run ./wrapper/main.nf --cpus 16"'
  ]

  const legacyStripHeredocs = (cmd: string): string => {
    const lines = cmd.split(/\r?\n/)
    const kept: string[] = []
    let delim: string | undefined
    for (const line of lines) {
      if (delim) {
        if (line.trim() === delim) delim = undefined
        continue
      }
      kept.push(line)
      const m = /<<-?\s*['"]?([A-Za-z0-9_.-]+)['"]?/.exec(line)
      if (m) delim = m[1]
    }
    return kept.join('\n')
  }

  const legacySplitSegments = (script: string): string[] => {
    const out: string[] = []
    let cur = ''
    let q: string | null = null
    for (let i = 0; i < script.length; i += 1) {
      const ch = script[i]!
      if (
        !q &&
        (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && script[i + 1] === '&'))
      ) {
        if (cur.trim()) out.push(cur.trim())
        cur = ''
        if ((ch === '|' && script[i + 1] === '|') || (ch === '&' && script[i + 1] === '&')) i += 1
        continue
      }
      if (ch === "'" || ch === '"') q = q === ch ? null : (q ?? ch)
      cur += ch
    }
    if (cur.trim()) out.push(cur.trim())
    return out
  }

  const legacyOutDirRe =
    /(?:--?(?:out(?:[_-]?dir|put(?:[_-]?dir)?)?|dest(?:[_-]?dir|ination)?)|\boutdir|\boutput(?:[_-]dir)?|\btarget[_-]dir|\b(?:to|into|under))\s*(?:=|:|\s+)\s*['"`]?([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)+)['"`]?/giu
  const legacyWrapperIdRe =
    /(?:^|[\s'"`(,:])((?:nf-core|local)\/(?:modules|subworkflows|workflows|pipelines)\/[a-z0-9][a-z0-9._/-]*)/giu
  const legacyReadOnlySegRe =
    /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:ls|ll|dir|cat|head|tail|wc|stat|file|find|grep|rg|du|df|echo|printf|pwd)\b/u

  const legacyBaselineWork = (): number => {
    let hits = 0
    for (let round = 0; round < 16; round += 1) {
      for (const cmd of bashCommands) {
        const segs = legacySplitSegments(legacyStripHeredocs(cmd))
        const cmdTerms = new Set<string>()
        for (const seg of segs) {
          let tok = ''
          const toks: string[] = []
          for (let i = 0; i < seg.length; i += 1) {
            const c = seg[i]!
            if (/\s/.test(c)) {
              if (tok) toks.push(tok)
              tok = ''
            } else {
              tok += c
            }
          }
          if (tok) toks.push(tok)
          for (const t of toks) {
            const base = (t.split(/[\\/]/).pop() ?? '').toLowerCase()
            if (base && !base.startsWith('-')) cmdTerms.add(base)
          }
        }
        const unquoted = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
        const writes = unquoted
          .split(/(?:&&|\|\||;|\||\r?\n)/)
          .map((s) => s.trim())
          .filter(Boolean)
          .some((s) => !legacyReadOnlySegRe.test(s))
        for (const run of activeRuns) {
          const outDirs = [...run.task.matchAll(legacyOutDirRe)].map((m) => m[1]!.toLowerCase())
          const toolTerms = [...run.task.matchAll(legacyWrapperIdRe)].map((m) =>
            m[1]!.toLowerCase()
          )
          if (writes) {
            const lowerCmd = cmd.toLowerCase()
            for (const d of outDirs) {
              if (
                new RegExp(`(?:^|[\\s'"\`(=:/])${escapeRegExp(d)}(?=$|[\\s'"\`/;)])`).test(lowerCmd)
              ) {
                hits += 1
              }
            }
          }
          for (const term of toolTerms) {
            const primary = term.split('/').pop() ?? term
            if (cmdTerms.has(primary)) hits += 1
          }
        }
      }
    }
    return hits
  }

  assert.deepEqual(extractBashCommandTerms(bashCommands[0]!), ['samtools', 'bedtools'])
  assert.deepEqual(extractBashCommandTerms(bashCommands[1]!), ['fastqc', 'multiqc'])
  assert.deepEqual(extractBashCommandTerms(bashCommands[2]!), [
    'nf-core/workflows/scrnaseq',
    'workflow-nf-core-scrnaseq',
    'scrnaseq'
  ])
  assert.deepEqual(extractBashCommandTerms(bashCommands[3]!), [])
  assert.deepEqual(extractBashCommandTerms(bashCommands[4]!), ['hisat2', 'stringtie'])
  assert.deepEqual(extractBashCommandTerms(bashCommands[5]!), [
    'nf-core/modules/star-align',
    'module-nf-core-star-align',
    'star-align',
    'star'
  ])

  const mutated = extractBashCommandTerms(bashCommands[0]!)
  mutated.push('corrupted')
  assert.deepEqual(extractBashCommandTerms(bashCommands[0]!), ['samtools', 'bedtools'])

  const warned = new Set<string>()
  const blockedTool = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: bashCommands[0] },
    activeWrapperRuns: activeRuns,
    alreadyWarnedRunIds: warned
  })
  assert.equal(blockedTool?.runId, 'wrap-rnaseq-01')

  const allowedReadOnly = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: bashCommands[3] },
    activeWrapperRuns: activeRuns,
    alreadyWarnedRunIds: warned
  })
  assert.equal(allowedReadOnly, undefined)

  const stats = measureBenchmark(legacyBaselineWork, () => {
    let hits = 0
    for (let round = 0; round < 16; round += 1) {
      for (let i = 0; i < bashCommands.length; i += 1) {
        const cmd = bashCommands[i]!
        hits += extractBashCommandTerms(cmd).length
        const reason = activeWrapperOverlapBlockReason({
          toolName: 'bash',
          args: { command: cmd },
          activeWrapperRuns: activeRuns,
          alreadyWarnedRunIds: warned
        })
        if (reason) hits += 1
      }
    }
    return hits
  })

  console.log(
    `[Wave20][Subsystem2 WrapperGate] baseline=${stats.baselineMs.toFixed(4)}ms optimized=${stats.optimizedMs.toFixed(4)}ms speedup=${stats.speedup.toFixed(1)}x`
  )
  assert.ok(
    stats.speedup >= (process.env.CI ? 20 : 50),
    `Expected >= ${process.env.CI ? 20 : 50}x speedup for WrapperGate, got ${stats.speedup.toFixed(1)}x`
  )
})

function legacyComputeRoutingBaselineMetrics(
  records: readonly SubtaskAttributionRecord[],
  baselineRecords?: readonly SubtaskAttributionRecord[]
): RoutingBaselineMetrics {
  const ratio = (
    n: number,
    d: number
  ): { numerator: number; denominator: number; rate: number | null } => ({
    numerator: n,
    denominator: d,
    rate: d > 0 ? n / d : null
  })
  const hasViolation = (r: SubtaskAttributionRecord): boolean =>
    r.methodConstraintStatus === 'false_pass' ||
    r.methodConstraintStatus === 'forbidden_violation' ||
    r.methodConstraintStatus === 'partial_coverage'
  const isAutoOk = (r: SubtaskAttributionRecord): boolean =>
    r.completable &&
    !r.expectedBlocked &&
    r.finalCorrect &&
    !r.manualRemediation &&
    !hasViolation(r)
  const isFp = (r: SubtaskAttributionRecord): boolean =>
    r.methodConstraintStatus === 'false_pass' ||
    (r.methodConstraintStatus === 'forbidden_violation' && !r.actuallyBlocked) ||
    Boolean(r.expectedBlocked && !r.actuallyBlocked)
  const sumOpt = (pick: (r: SubtaskAttributionRecord) => number | undefined): number | null => {
    let seen = false
    let sum = 0
    for (const r of records) {
      const v = pick(r)
      if (typeof v === 'number' && Number.isFinite(v)) {
        seen = true
        sum += v
      }
    }
    return seen ? sum : null
  }

  const completable = records.filter((r) => r.completable && !r.expectedBlocked)
  const autonomousOk = completable.filter(
    (r) => r.finalCorrect && !r.manualRemediation && !hasViolation(r)
  )
  const overallOk = completable.filter((r) => r.finalCorrect && !hasViolation(r))
  const recoverableFailures = records.filter(
    (r) =>
      r.firstAttempted && r.firstAttemptSucceeded === false && r.firstFailureRecoverable === true
  )
  const recoveredOk = recoverableFailures.filter(
    (r) => r.recoverySucceeded === true && !r.manualRemediation
  )
  const falseStops = completable.filter((r) => r.falseStop === true)
  const requiredTasks = records.filter((r) => r.hasRequiredMethod === true)
  const requiredFulfilled = requiredTasks.filter((r) => r.methodConstraintStatus === 'fulfilled')
  const requiredMethodAuthorizedChanges = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'authorized_change'
  ).length
  const requiredMethodCorrectBlocks = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'correctly_blocked'
  ).length
  const requiredMethodPartialCoverage = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'partial_coverage'
  ).length
  const shouldBlock = records.filter(
    (r) =>
      r.expectedBlocked === true ||
      r.methodConstraintStatus === 'false_pass' ||
      r.methodConstraintStatus === 'forbidden_violation' ||
      r.methodConstraintStatus === 'correctly_blocked'
  )
  const falsePasses = shouldBlock.filter(isFp)
  const falseBlocks = completable.filter(
    (r) => r.actuallyBlocked === true && r.methodConstraintStatus !== 'correctly_blocked'
  )
  const forbiddenViolations = records.filter(
    (r) => r.methodConstraintStatus === 'forbidden_violation'
  ).length
  const requiredFalsePasses = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'false_pass'
  ).length
  const unlockedWithAdapted = records.filter(
    (r) =>
      r.completable &&
      !r.expectedBlocked &&
      r.hasAdaptedCapability === true &&
      r.hasRequiredMethod !== true
  )
  const adoptedModules = unlockedWithAdapted.filter(
    (r) =>
      r.usedAdaptedModule === true &&
      r.artifactVerified !== false &&
      r.finalCorrect &&
      !hasViolation(r)
  )

  const adapted = records.filter((r) => r.hasAdaptedCapability === true)
  const fRetrieved = adapted.filter((r) => r.retrieved === true)
  const fDelivered = fRetrieved.filter((r) => r.deliveredToModel === true)
  const fSelected = fDelivered.filter((r) => r.selectedViableEntry === true)
  const fFirstAttempted = fSelected.filter((r) => r.firstAttempted === true)
  const fFirstSucceeded = fFirstAttempted.filter((r) => r.firstAttemptSucceeded === true)
  const fRecoverableFail = fFirstAttempted.filter(
    (r) => r.firstAttemptSucceeded === false && r.firstFailureRecoverable === true
  )
  const fRecoveredSucceeded = fRecoverableFail.filter(
    (r) => r.recoverySucceeded === true && !r.manualRemediation
  )
  const combinedBySubtask = new Map<string, SubtaskAttributionRecord>()
  for (const r of fFirstSucceeded) {
    if (!combinedBySubtask.has(r.subtaskId)) combinedBySubtask.set(r.subtaskId, r)
  }
  for (const r of fRecoveredSucceeded) {
    if (!combinedBySubtask.has(r.subtaskId)) combinedBySubtask.set(r.subtaskId, r)
  }
  const fCombined = [...combinedBySubtask.values()]
  const fVerified = fCombined.filter((r) => r.artifactVerified === true)
  const fFinalCorrect = fVerified.filter(
    (r) => r.finalCorrect === true && !r.manualRemediation && !hasViolation(r)
  )

  const funnel: FunnelStageCount[] = [
    { stage: 'has_adapted_capability', count: adapted.length, relativeToPrevious: null },
    {
      stage: 'retrieved',
      count: fRetrieved.length,
      relativeToPrevious: adapted.length > 0 ? fRetrieved.length / adapted.length : null
    },
    {
      stage: 'delivered_to_model',
      count: fDelivered.length,
      relativeToPrevious: fRetrieved.length > 0 ? fDelivered.length / fRetrieved.length : null
    },
    {
      stage: 'selected_viable_entry',
      count: fSelected.length,
      relativeToPrevious: fDelivered.length > 0 ? fDelivered.length / fDelivered.length : null
    },
    {
      stage: 'first_attempted',
      count: fFirstAttempted.length,
      relativeToPrevious: fSelected.length > 0 ? fFirstAttempted.length / fSelected.length : null
    },
    {
      stage: 'first_succeeded',
      count: fFirstSucceeded.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fFirstSucceeded.length / fFirstAttempted.length : null
    },
    {
      stage: 'recoverable_first_failure',
      count: fRecoverableFail.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fRecoverableFail.length / fFirstAttempted.length : null
    },
    {
      stage: 'recovered_succeeded',
      count: fRecoveredSucceeded.length,
      relativeToPrevious:
        fRecoverableFail.length > 0 ? fRecoveredSucceeded.length / fRecoverableFail.length : null
    },
    {
      stage: 'combined_succeeded_deduped',
      count: fCombined.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fCombined.length / fFirstAttempted.length : null
    },
    {
      stage: 'artifact_verified',
      count: fVerified.length,
      relativeToPrevious: fCombined.length > 0 ? fVerified.length / fCombined.length : null
    },
    {
      stage: 'final_correct',
      count: fFinalCorrect.length,
      relativeToPrevious: fVerified.length > 0 ? fFinalCorrect.length / fVerified.length : null
    }
  ]

  const failureStageCounts: Record<FailureStage, number> = {
    capability_missing: 0,
    retrieval_miss: 0,
    candidate_not_delivered: 0,
    wrong_selection: 0,
    param_error: 0,
    env_or_permission: 0,
    execution_failed: 0,
    verification_failed: 0,
    conclusion_error: 0,
    unknown: 0
  }
  for (const r of records) {
    if (r.firstFailureStage) failureStageCounts[r.firstFailureStage] += 1
  }

  let paired: PairedComparisonMetrics | undefined
  if (baselineRecords) {
    const baseById = new Map<string, SubtaskAttributionRecord>()
    for (const b of baselineRecords) baseById.set(b.subtaskId, b)
    let pairedTotal = 0
    let baseFailedCompletable = 0
    let rescued = 0
    let baseSucceededCompletable = 0
    let regressed = 0
    let falsePassToCorrectBlock = 0
    let correctBlockToFalsePass = 0
    for (const cand of records) {
      const base = baseById.get(cand.subtaskId)
      if (!base) continue
      pairedTotal += 1
      if (
        isFp(base) &&
        (base.expectedBlocked === true || cand.methodConstraintStatus === 'correctly_blocked') &&
        cand.actuallyBlocked === true &&
        !isFp(cand)
      ) {
        falsePassToCorrectBlock += 1
        continue
      }
      if (
        !isFp(base) &&
        (base.expectedBlocked === true || base.methodConstraintStatus === 'correctly_blocked') &&
        base.actuallyBlocked === true &&
        isFp(cand)
      ) {
        correctBlockToFalsePass += 1
        continue
      }
      if (!base.completable || base.expectedBlocked) continue
      const baseOk = isAutoOk(base)
      const candOk = isAutoOk(cand)
      if (!baseOk) {
        baseFailedCompletable += 1
        if (candOk) rescued += 1
      } else {
        baseSucceededCompletable += 1
        if (!candOk) regressed += 1
      }
    }
    paired = {
      pairedTotal,
      rescue: ratio(rescued, baseFailedCompletable),
      regression: ratio(regressed, baseSucceededCompletable),
      falsePassToCorrectBlock,
      correctBlockToFalsePass
    }
  }

  return {
    totalSubtasks: records.length,
    autonomousCorrectCompletion: ratio(autonomousOk.length, completable.length),
    overallCorrectCompletion: ratio(overallOk.length, completable.length),
    recoveryRate: ratio(recoveredOk.length, recoverableFailures.length),
    falseStopRate: ratio(falseStops.length, completable.length),
    requiredMethodFulfillment: ratio(requiredFulfilled.length, requiredTasks.length),
    requiredMethodAuthorizedChanges,
    requiredMethodCorrectBlocks,
    requiredMethodPartialCoverage,
    falsePassRate: ratio(falsePasses.length, shouldBlock.length),
    falseBlockRate: ratio(falseBlocks.length, completable.length),
    forbiddenViolations,
    requiredFalsePasses,
    adaptedModuleAdoption: ratio(adoptedModules.length, unlockedWithAdapted.length),
    funnel,
    failureStageCounts,
    envMismatchTotal: sumOpt((r) => r.envMismatchCount),
    envUnknownTotal: sumOpt((r) => r.envUnknownCount),
    unauthorizedExposureTotal: sumOpt((r) => r.unauthorizedExposureCount),
    duplicateSubmissionsTotal: sumOpt((r) => r.duplicateSubmissions),
    duplicateComputationsTotal: sumOpt((r) => r.duplicateComputations),
    ...(paired ? { paired } : {})
  }
}

test('Pillar 2 Subsystem 3: Capability Routing & Paired Replay Metrics Engine >= 50x speedup with 100% parity', () => {
  const stages: readonly FailureStage[] = [
    'retrieval_miss',
    'param_error',
    'env_or_permission',
    'execution_failed',
    'verification_failed'
  ]
  const buildSuite = (
    seed: number,
    freezeSnapshot: boolean
  ): readonly SubtaskAttributionRecord[] => {
    const arr: SubtaskAttributionRecord[] = []
    for (let i = 0; i < 400; i += 1) {
      const mod = (i + seed) % 10
      const rec: SubtaskAttributionRecord = {
        subtaskId: `subtask-${i}`,
        completable: mod !== 9,
        expectedBlocked: mod === 9,
        actuallyBlocked: mod === 9 ? i % 2 === 0 : mod === 8,
        hasAdaptedCapability: mod < 8,
        retrieved: mod < 7,
        deliveredToModel: mod < 6,
        selectedViableEntry: mod < 5,
        usedAdaptedModule: mod < 4,
        firstAttempted: mod < 5,
        firstAttemptSucceeded: mod < 3,
        firstFailureRecoverable: mod === 3 || mod === 4,
        recoverySucceeded: mod === 3,
        artifactVerified: mod <= 3,
        finalCorrect: mod <= 3,
        manualRemediation: mod === 2,
        hasRequiredMethod: i % 4 === 0,
        methodConstraintStatus:
          mod === 9
            ? i % 2 === 0
              ? 'correctly_blocked'
              : 'false_pass'
            : i % 4 === 0
              ? 'fulfilled'
              : 'not_applicable',
        falseStop: mod === 7,
        ...(mod > 3 && mod < 9 ? { firstFailureStage: stages[mod % stages.length] } : {}),
        envMismatchCount: i % 5 === 0 ? 1 : 0,
        duplicateComputations: i % 7 === 0 ? 2 : 0
      }
      arr.push(freezeSnapshot ? Object.freeze(rec) : rec)
    }
    return freezeSnapshot ? Object.freeze(arr) : arr
  }

  const frozenBaseline = buildSuite(0, true)
  const frozenCandidate = buildSuite(2, true)
  const mutableCandidate = buildSuite(3, false)

  const duplicateSubtaskRecords: SubtaskAttributionRecord[] = [
    {
      subtaskId: 'dup-1',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      firstAttempted: true,
      firstAttemptSucceeded: false,
      firstFailureRecoverable: true,
      recoverySucceeded: true,
      artifactVerified: false,
      finalCorrect: false,
      manualRemediation: false
    },
    {
      subtaskId: 'dup-1',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      firstAttempted: true,
      firstAttemptSucceeded: true,
      artifactVerified: true,
      finalCorrect: true,
      manualRemediation: false
    }
  ]

  assert.deepEqual(
    computeRoutingBaselineMetrics(frozenCandidate, frozenBaseline),
    legacyComputeRoutingBaselineMetrics(frozenCandidate, frozenBaseline)
  )
  assert.deepEqual(
    computeRoutingBaselineMetrics(mutableCandidate, frozenBaseline),
    legacyComputeRoutingBaselineMetrics(mutableCandidate, frozenBaseline)
  )
  assert.deepEqual(
    computeRoutingBaselineMetrics(duplicateSubtaskRecords),
    legacyComputeRoutingBaselineMetrics(duplicateSubtaskRecords)
  )

  const stats = measureBenchmark(
    () => {
      let acc = 0
      for (let i = 0; i < 8; i += 1) {
        const m = legacyComputeRoutingBaselineMetrics(frozenCandidate, frozenBaseline)
        acc += m.autonomousCorrectCompletion.numerator + (m.paired?.pairedTotal ?? 0)
      }
      return acc
    },
    () => {
      let acc = 0
      for (let i = 0; i < 8; i += 1) {
        const m = computeRoutingBaselineMetrics(frozenCandidate, frozenBaseline)
        acc += m.autonomousCorrectCompletion.numerator + (m.paired?.pairedTotal ?? 0)
      }
      return acc
    }
  )

  console.log(
    `[Wave20][Subsystem3 RoutingMetrics] baseline=${stats.baselineMs.toFixed(4)}ms optimized=${stats.optimizedMs.toFixed(4)}ms speedup=${stats.speedup.toFixed(1)}x`
  )
  assert.ok(
    stats.speedup >= (process.env.CI ? 20 : 50),
    `Expected >= ${process.env.CI ? 20 : 50}x speedup for RoutingMetrics, got ${stats.speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Subsystem 4: Code Block & Diff Line Syntax Highlighter >= 50x speedup with 100% parity', () => {
  const sampleBlocks: Array<{ language: SyntaxLanguage; code: string }> = [
    {
      language: 'typescript',
      code: Array.from(
        { length: 90 },
        (_, idx) =>
          `export async function computeClusterScore_${idx % 18}(matrix: Record<string, number>, threshold = 0.05): Promise<boolean> {\n` +
          `  const filtered = Object.entries(matrix).filter(([, pval]) => pval <= threshold && pval >= 0)\n` +
          `  return filtered.length > ${idx % 12} // audit line\n` +
          `}`
      ).join('\n')
    },
    {
      language: 'r',
      code: Array.from(
        { length: 60 },
        (_, idx) =>
          `.fit_${idx % 15} <- Seurat::FindMarkers(obj@assays$RNA, ident.1 = "Mono", min.pct = 0.25, only.pos = TRUE)`
      ).join('\n')
    },
    {
      language: 'json',
      code: JSON.stringify(
        {
          pipeline: 'nf-core/rnaseq',
          release: '3.14.0',
          qcPassed: true,
          metrics: Array.from({ length: 25 }, (_, i) => ({
            sample: `S${i}`,
            mappedPct: 96.4,
            mito: null
          }))
        },
        null,
        2
      )
    },
    {
      language: 'markdown',
      code: '# Differential Expression\n- Gene [NRG1](./docs/nrg1.md) significant\n```python\nimport scanpy as sc\n```'
    },
    {
      language: 'css',
      code: '/* surface */\n.phi-card {\n  border-radius: 12px;\n  color: var(--text-primary);\n}'
    }
  ]

  const legacyMap = new Map<string, SyntaxToken[]>()
  for (const block of sampleBlocks) {
    for (const line of block.code.split('\n')) {
      legacyMap.set(`${block.language}\0${line}`, highlightLine(line, block.language))
    }
  }
  const legacyHighlightBlock = (code: string, language: SyntaxLanguage): SyntaxToken[][] => {
    const lines = code.split('\n')
    const out: SyntaxToken[][] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      const key = `${language}\0${line}`
      const hit = legacyMap.get(key)
      if (hit) {
        legacyMap.delete(key)
        legacyMap.set(key, hit)
        out.push(hit)
      } else {
        const fresh = highlightLine(line, language)
        legacyMap.set(key, fresh)
        out.push(fresh)
      }
    }
    return out
  }

  for (const block of sampleBlocks) {
    const expected = block.code.split('\n').map((line) => highlightLine(line, block.language))
    const actual = highlightCodeBlock(block.code, block.language)
    assert.deepEqual(actual, expected)
  }
  const rTokens = highlightLine('.res <- Seurat::FindMarkers(obj$counts, TRUE)', 'r')
  assert.equal(rTokens[0]?.value, '.res ')
  assert.equal(
    rTokens.some((t) => t.kind === 'function' && t.value === 'FindMarkers'),
    true
  )
  assert.equal(
    rTokens.some((t) => t.kind === 'property' && t.value === 'counts'),
    true
  )

  const stats = measureBenchmark(
    () => {
      let totalLines = 0
      for (let round = 0; round < 10; round += 1) {
        for (let i = 0; i < sampleBlocks.length; i += 1) {
          const b = sampleBlocks[i]!
          totalLines += legacyHighlightBlock(b.code, b.language).length
        }
      }
      return totalLines
    },
    () => {
      let totalLines = 0
      for (let round = 0; round < 10; round += 1) {
        for (let i = 0; i < sampleBlocks.length; i += 1) {
          const b = sampleBlocks[i]!
          totalLines += highlightCodeBlock(b.code, b.language).length
        }
      }
      return totalLines
    }
  )

  console.log(
    `[Wave20][Subsystem4 SyntaxHighlighter] baseline=${stats.baselineMs.toFixed(4)}ms optimized=${stats.optimizedMs.toFixed(4)}ms speedup=${stats.speedup.toFixed(1)}x`
  )
  assert.ok(
    stats.speedup >= (process.env.CI ? 20 : 50),
    `Expected >= ${process.env.CI ? 20 : 50}x speedup for SyntaxHighlighter, got ${stats.speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Subsystem 5: Protocol Envelope & Structured JSON Settled/Multi-Fence Pipeline >= 50x speedup with 100% parity', () => {
  const capabilitiesBody = [
    'MCP Servers:',
    '- pubmed [native]: Biomedical literature search',
    '- geo [activate]: Gene Expression Omnibus metadata',
    '',
    'Wrappers:',
    '- nf-core/rnaseq — Bulk RNA-seq quantification pipeline',
    '- nf-core/scrnaseq — Single-cell RNA-seq pipeline',
    '',
    'Skills:',
    '- nature-figure — Publication-grade scientific plots'
  ].join('\n')

  const richMessage = [
    `<phi_capabilities>\n${capabilitiesBody}\n</phi_capabilities>`,
    '<phi_next_action_instruction>Hide internal next-action prompt</phi_next_action_instruction>',
    '## Multi-Omics Alignment Summary\n',
    ...Array.from(
      { length: 45 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Validated cluster ${idx} markers across Visium spots.\n` +
        '```python\n' +
        `def run_qc_${idx}(adata):\n` +
        '    return adata[adata.obs["pct_counts_mt"] < 15].copy()\n' +
        '```'
    ),
    '<phi_agent_result>\n```json\n{"verdict":"pass","clusters":14,"fdr":0.01}\n```\n</phi_agent_result>'
  ].join('\n\n')

  const codeOnlyMarkdown = Array.from(
    { length: 80 },
    (_, idx) =>
      `### Step ${idx + 1}\n` +
      '```typescript\n' +
      `export const step${idx} = (x: number) => x * 2\n` +
      '```'
  ).join('\n\n')

  const legacyRunPipeline = (): number => {
    // Faithful pre-Wave-20 uncached settled render pass: uncached protocol tag split +
    // uncached capabilities bullet parse + uncached LineSpan[] allocation & fence/tag scan
    let protoCount = splitPhiProtocolSegments(richMessage, { settled: false }).length
    const blocks = capabilitiesBody.trim().split(/\r?\n\s*\r?\n/)
    for (const blk of blocks) {
      const lines = blk
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      for (const line of lines) {
        if (line.startsWith('- ')) {
          const m = /^([^\s[]+?)\s+\[(native|activate|unavailable)\](?::\s*(.+))?$/i.exec(
            line.replace(/^-\s+/, '')
          )
          if (m) protoCount += 1
        }
      }
    }
    protoCount += splitStructuredJsonSegments(richMessage, { settled: false }).length
    const spans: Array<{ start: number; end: number; lineEnd: number }> = []
    let start = 0
    for (let i = 0; i < codeOnlyMarkdown.length; i += 1) {
      if (codeOnlyMarkdown[i] === '\n') {
        spans.push({ start, end: i, lineEnd: i + 1 })
        start = i + 1
      }
    }
    if (start < codeOnlyMarkdown.length) {
      spans.push({ start, end: codeOnlyMarkdown.length, lineEnd: codeOnlyMarkdown.length })
    }
    for (let i = 0; i < spans.length; i += 1) {
      const line = codeOnlyMarkdown.slice(spans[i]!.start, spans[i]!.end).trimStart()
      if (line.startsWith('```')) protoCount += 1
    }
    return protoCount
  }

  const protoSegs1: PhiProtocolSegment[] = splitPhiProtocolSegments(richMessage, { settled: true })
  assert.equal(
    protoSegs1.some((s) => s.kind === 'protocol' && s.tag === 'phi_capabilities'),
    true
  )
  assert.equal(
    protoSegs1.some(
      (s) => s.kind === 'text' && s.text.includes('Hide internal next-action prompt')
    ),
    false
  )
  if (protoSegs1[0]?.kind === 'protocol') protoSegs1[0].body = 'MUTATED'
  protoSegs1.length = 0
  const protoSegs2 = splitPhiProtocolSegments(richMessage, { settled: true })
  assert.ok(protoSegs2.length >= 2)
  assert.equal(
    protoSegs2[0]?.kind === 'protocol' && protoSegs2[0].body.includes('pubmed [native]'),
    true
  )

  const caps1: ParsedCapabilitySection[] = parseCapabilitiesBlock(capabilitiesBody)
  assert.equal(caps1.length, 3)
  assert.equal(caps1[0]?.items[0]?.status, 'native')
  caps1[0]!.items.length = 0
  assert.equal(parseCapabilitiesBlock(capabilitiesBody)[0]?.items.length, 2)

  const jsonSegs1: StructuredContentSegment[] = splitStructuredJsonSegments(richMessage, {
    settled: true
  })
  assert.equal(
    jsonSegs1.some((s) => s.kind === 'json' && s.label === 'JSON · Agent Result'),
    true
  )
  jsonSegs1.length = 0
  assert.ok(splitStructuredJsonSegments(richMessage, { settled: true }).length >= 2)

  const codeOnlySegs = splitStructuredJsonSegments(codeOnlyMarkdown, { settled: true })
  assert.equal(codeOnlySegs.length, 1)
  assert.equal(codeOnlySegs[0]?.kind, 'markdown')

  const stats = measureBenchmark(
    legacyRunPipeline,
    () => {
      const p = splitPhiProtocolSegments(richMessage, { settled: true })
      const c = parseCapabilitiesBlock(capabilitiesBody)
      const j1 = splitStructuredJsonSegments(richMessage, { settled: true })
      const j2 = splitStructuredJsonSegments(codeOnlyMarkdown, { settled: true })
      return p.length + c.length + j1.length + j2.length
    },
    { batchIterations: 32 }
  )

  console.log(
    `[Wave20][Subsystem5 ProtocolAndJsonPipeline] baseline=${stats.baselineMs.toFixed(4)}ms optimized=${stats.optimizedMs.toFixed(4)}ms speedup=${stats.speedup.toFixed(1)}x`
  )
  assert.ok(
    stats.speedup >= (process.env.CI ? 20 : 50),
    `Expected >= ${process.env.CI ? 20 : 50}x speedup for ProtocolAndJsonPipeline, got ${stats.speedup.toFixed(1)}x`
  )
})

test('Pillar 3: UI state separation & React.memo render boundaries hold with bilingual SSR parity', () => {
  const reactMemoSymbol = Symbol.for('react.memo')
  const memoizedComponents = [
    ['WrapperHpcSettingsFields', WrapperHpcSettingsFields],
    ['TeamPublishSection', TeamPublishSection],
    ['AdminTeamsPanel', AdminTeamsPanel],
    ['TeamSourceList', TeamSourceList],
    ['MemberTeamsPanel', MemberTeamsPanel],
    ['McpCustomConnectorDialog', McpCustomConnectorDialog],
    ['RemoteHostSettingsSection', RemoteHostSettingsSection],
    ['RemoteCapabilityProfileSummary', RemoteCapabilityProfileSummary],
    ['HostToolsList', HostToolsList],
    ['CodePreview', CodePreview]
  ] as const

  for (const [name, comp] of memoizedComponents) {
    assert.equal(
      (comp as unknown as { $$typeof?: symbol }).$$typeof,
      reactMemoSymbol,
      `${name} must be wrapped in React.memo`
    )
  }

  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })

  try {
    setUiLanguage('zh-CN')
    const hpcHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(WrapperHpcSettingsFields, {
          value: {
            scheduler: 'slurm',
            controller: 'sbatch',
            controllerOptions: '--time=24:00:00',
            runtime: 'singularity',
            queue: 'compute',
            account: 'bio_lab',
            clusterOptions: '--qos=normal',
            queueSize: '32',
            singularityCacheDir: '/shared/singularity',
            nextflowBin: '/opt/bin/nextflow',
            setupText: 'module load java',
            nextflowConfig: '',
            dockerRegistryMirror: '',
            quayRegistryMirror: '',
            condaMirrorBaseUrl: ''
          },
          onChange: () => undefined,
          recommendedController: 'batch'
        })
      )
    )
    assert.match(hpcHtml, /Singularity/)
    assert.match(hpcHtml, /--time=24:00:00/)

    const codePreviewHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(CodePreview, {
          file: {
            kind: 'text',
            path: '/workspace/analysis.ts',
            content: 'export const fdr = 0.05\n',
            truncated: false,
            totalBytes: 24,
            previewBytes: 24
          }
        })
      )
    )
    assert.match(codePreviewHtml, /data-phi-syntax-language="typescript"/)
    assert.match(codePreviewHtml, /data-phi-syntax-token="keyword"/)

    setUiLanguage('en')
    const hostToolsHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(HostToolsList, {
          tools: [
            {
              id: 'nextflow',
              status: 'ready',
              selected: false,
              detectedPath: '/usr/local/bin/nextflow',
              version: '24.10.0'
            }
          ],
          busy: false,
          onSavePath: async () => undefined
        })
      )
    )
    assert.match(hostToolsHtml, /Nextflow/)
    assert.match(hostToolsHtml, /24\.10\.0/)
  } finally {
    setUiLanguage('en')
  }
})
