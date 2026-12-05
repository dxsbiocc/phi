import {
  PLAN_STEP_CAPABILITIES,
  planStepAccessFromCapabilities,
  resolvePlanStepCapabilities,
  type PlanStep,
  type PlanStepAccess,
  type PlanStepCapability
} from '../../../../shared/planRunTypes'

export function readStepCapabilities(
  value: unknown,
  access: PlanStepAccess,
  label: string,
  errors: string[]
): PlanStepCapability[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push(`${label}.capabilities must be an array of read, compute, and/or write.`)
    return undefined
  }
  const accepted = new Set<PlanStepCapability>()
  for (const [index, item] of value.entries()) {
    if (!PLAN_STEP_CAPABILITIES.includes(item as PlanStepCapability)) {
      errors.push(`${label}.capabilities[${index}] must be read, compute, or write.`)
    } else if (accepted.has(item as PlanStepCapability)) {
      errors.push(`${label}.capabilities must not contain duplicates.`)
    } else {
      accepted.add(item as PlanStepCapability)
    }
  }
  const capabilities = PLAN_STEP_CAPABILITIES.filter((capability) => accepted.has(capability))
  if (!accepted.has('read')) errors.push(`${label}.capabilities must include read.`)
  if (planStepAccessFromCapabilities(capabilities) !== access) {
    errors.push(`${label}.access must be "write" exactly when capabilities includes "write".`)
  }
  return capabilities
}

/* These checks identify explicit, high-confidence contradictions in plan prose. They are
 * not a general natural-language classifier, proof of safety, or reason to grant capabilities.
 * Ambiguous requests still rely on the runtime tool boundary and review. */
const SCRIPT_EXECUTION_PATTERNS = [
  /\b(?:run|execute|invoke|launch|call|use|with|via|using)\s+(?:(?:a|an|the|custom|managed|existing|approved|local|remote)\s+){0,4}[`'"]?(?:python(?:\d+(?:\.\d+)?)?|rscript|bash|powershell|shell(?:\s+commands?)?|R(?:\s+(?:scripts?|code|interpreter))?|custom\s+scripts?|scripts?|notebooks?|eval)\b/giu,
  /\b(?:run|execute|launch|invoke)\s+["'`]?[^\s,;!?"'`]{1,160}\.(?:py|r|sh|ps1)\b/giu,
  /\b(?:python(?:\d+(?:\.\d+)?)?|rscript|bash|sh)\s+(?:-[a-zA-Z]+\b|[^\s,;!?"'`]{1,160}\.(?:py|r|sh))\b/giu,
  /\b(?:eval|bash)\s*\(/giu,
  /(?:运行|执行|调用|使用|通过)\s*[`'"]?(?:python(?:\d+(?:\.\d+)?)?|rscript|bash|shell|R\s*(?:脚本|代码)|自定义脚本|脚本)/giu
]
const WRAPPER_EXECUTION_PATTERNS = [
  /\b(?:run|execute|launch|invoke)\s+(?:(?:the|a|an|managed|custom|approved)\s+){0,4}[\w-]{1,60}\s+wrapper\b/giu,
  /\bwrapper_run\s*\(/giu,
  /\b(?:run|execute|invoke|launch|call|use|with|via|using)\s*[`'"]?wrapper_run\b/giu,
  /(?:运行|执行|调用|使用|通过)\s*[`'"]?wrapper_run\b/giu
]
const SKILL_EXECUTION_PATTERNS = [
  /\bskill_run\s*\(/giu,
  /\b(?:run|execute|invoke|launch|call|use|with|via|using)\s*[`'"]?skill_run\b/giu,
  /(?:运行|执行|调用|使用|通过)\s*[`'"]?skill_run\b/giu
]
const CUSTOM_EXECUTION_PATTERNS = [
  ...SCRIPT_EXECUTION_PATTERNS,
  ...WRAPPER_EXECUTION_PATTERNS,
  ...SKILL_EXECUTION_PATTERNS
]
const BOUNDED_COMPUTE_PATTERNS = [
  /\binspect_dataset\s*\(/giu,
  /\b(?:run|execute|invoke|call|use|with|via|using)\s+(?:the\s+)?[`'"]?inspect_dataset\b/giu,
  /(?:运行|执行|调用|使用|通过)\s*[`'"]?inspect_dataset\b/giu
]

const FILE_EXTENSION = String.raw`(?:csv|tsv|json|jsonl|txt|md|rst|html|pdf|docx?|xlsx?|png|jpe?g|svg|parquet|h5ad|h5|rds|rdata|py|r|sh|ipynb|gz|zip|log|ya?ml|xml|toml|bam|vcf|fastq|fasta|bed)`
const FILE_TARGET = String.raw`(?:["'\x60][^"'\x60\r\n]{1,240}\.${FILE_EXTENSION}["'\x60]|[^\s,;!?"'\x60]{1,240}\.${FILE_EXTENSION}\b)`
const WRITE_ACTION = String.raw`(?:write|save|create|generate|export|produce|emit|persist|update|overwrite|append|edit|modify|copy|move|delete|remove)`
const OUTPUT_MODIFIER = String.raw`(?:(?:the|a|an|new|updated|final|output|resulting|results?|derived|workspace|project|artifact|summary|analysis|report|QC)\s+){0,8}`
const WORKSPACE_WRITE_PATTERNS = [
  new RegExp(`\\b${WRITE_ACTION}\\s+${OUTPUT_MODIFIER}${FILE_TARGET}`, 'giu'),
  new RegExp(
    `\\b${WRITE_ACTION}\\s+${OUTPUT_MODIFIER}(?:files?|artifacts?|director(?:y|ies))\\b`,
    'giu'
  ),
  new RegExp(
    `\\b${WRITE_ACTION}\\s+[^;.!?\\n]{1,100}?\\s+(?:to|into|as|at|under)\\s+${FILE_TARGET}`,
    'giu'
  ),
  new RegExp(
    `${FILE_TARGET}\\s+(?:must be|should be)\\s+(?:written|saved|created|generated|exported|persisted)\\b`,
    'giu'
  ),
  /\b(?:write|save|persist|export)\s+[^;.!?\n]{0,80}?\b(?:to|on)\s+(?:the\s+)?disk\b/giu,
  new RegExp(
    `(?:写入|保存|创建|生成|导出|落盘|修改|编辑|更新|删除|覆盖)\\s*(?:到|至|为)?\\s*(?:${FILE_TARGET}|(?:新的?|结果|输出|项目|工作区)?文件)`,
    'giu'
  )
]

function explicitlyRequested(text: string, patterns: readonly RegExp[]): boolean {
  // Only examine the current clause for local negation. Retain periods within filenames.
  for (const clause of text.split(/(?:[.!?](?:\s|$)|[。！？；;\n])/u)) {
    for (const pattern of patterns) {
      for (const match of clause.matchAll(pattern)) {
        const prefix = clause.slice(0, match.index ?? 0)
        if (
          /^(?:with|via|using)\b/iu.test(match[0]) &&
          /\b(?:generated|produced|created|computed|calculated|written|processed|obtained)\s*$/iu.test(
            prefix
          )
        )
          continue
        if (
          /(?:\b(?:do not|don't|must not|should not|never|avoid|without|instead of|rather than|no need to|not)\b[^,]{0,60}$|(?:不要|禁止|不得|无需|不能|不必|避免)[^，,]{0,32}$)/iu.test(
            prefix
          )
        ) {
          continue
        }
        // A passive acceptance claim about pre-existing output is not a write instruction.
        if (
          /\b(?:verify|confirm|validate|inspect|check|read)\s+(?:that\s+)?(?:the\s+)?$/iu.test(
            prefix
          ) &&
          !/^(?:write|save|create|generate|export|produce|emit|persist|update|overwrite|append|edit|modify|copy|move|delete|remove)\b/iu.test(
            match[0]
          )
        ) {
          continue
        }
        return true
      }
    }
  }
  return false
}

// Exact Phi operation names whose registration can be checked without starting
// an agent. Ordinary prose such as "read the report" is not an exact tool call.
const NAMED_PHI_TOOLS = [
  'wrapper_search',
  'wrapper_inspect',
  'wrapper_status',
  'wrapper_wait',
  'wrapper_cancel',
  'capability_search',
  'capability_install',
  'find_skills',
  'env_diagnose',
  'env_build',
  'env_request'
] as const
const NAMED_PHI_TOOL_PATTERNS = NAMED_PHI_TOOLS.map((name) => ({
  name,
  patterns: [
    new RegExp(`\\b${name}\\s*\\(`, 'giu'),
    new RegExp(`\\b(?:run|execute|invoke|call|use|with|via|using)\\s+\\x60?${name}\\b`, 'giu'),
    new RegExp(`(?:运行|执行|调用|使用|通过)\\s*\\x60?${name}\\b`, 'giu')
  ]
}))

/** High-confidence operation requests used for toolbox admission, not intent inference. */
export function requestedPlanStepToolOperations(step: PlanStep): {
  boundedInspection: boolean
  scriptExecution: boolean
  wrapperExecution: boolean
  skillExecution: boolean
  namedTools: string[]
} {
  const clauses = [step.instructions, step.acceptance]
  const lower = clauses.join('\n').toLowerCase()
  const requests = (patterns: readonly RegExp[]): boolean =>
    clauses.some((clause) => explicitlyRequested(clause, patterns))
  return {
    boundedInspection: requests(BOUNDED_COMPUTE_PATTERNS),
    scriptExecution: requests(SCRIPT_EXECUTION_PATTERNS),
    wrapperExecution: requests(WRAPPER_EXECUTION_PATTERNS),
    skillExecution: requests(SKILL_EXECUTION_PATTERNS),
    namedTools: NAMED_PHI_TOOL_PATTERNS.filter(
      ({ name, patterns }) => lower.includes(name) && requests(patterns)
    ).map(({ name }) => name)
  }
}

/** Reject contradictions without treating a verification-only check of existing files as writing. */
export function validateStepCapabilityRequirements(step: PlanStep, errors: string[]): void {
  const capabilities = resolvePlanStepCapabilities(step)
  const compute = capabilities.includes('compute')
  const write = capabilities.includes('write')
  const label = `step "${step.id}"`
  if (step.agent === 'ScientificAudit' && (write || !compute)) {
    errors.push(
      `${label}: ScientificAudit must use read + compute only; remove write capability and retain bounded compute.`
    )
  }
  for (const field of ['instructions', 'acceptance'] as const) {
    const value = step[field]
    if ((!compute || !write) && explicitlyRequested(value, CUSTOM_EXECUTION_PATTERNS)) {
      errors.push(
        `${label}.${field} explicitly requests custom execution, which requires read + compute + write (access "write"); revise the step or use a bounded inspection tool.`
      )
    }
    if (!compute && explicitlyRequested(value, BOUNDED_COMPUTE_PATTERNS)) {
      errors.push(
        `${label}.${field} explicitly requests inspect_dataset, which requires compute capability.`
      )
    }
    if (!write && explicitlyRequested(value, WORKSPACE_WRITE_PATTERNS)) {
      errors.push(
        `${label}.${field} explicitly requests workspace file changes, which require write capability (access "write"); otherwise report the results without writing files.`
      )
    }
  }
}
