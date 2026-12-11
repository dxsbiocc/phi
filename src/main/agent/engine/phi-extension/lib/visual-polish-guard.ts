import { isAbsolute, resolve } from 'node:path'

/**
 * Detects and bounds unbounded "edit script -> render -> inspect PNG -> tweak"
 * polish loops inside specialist subagent runs (where every tool call succeeds
 * so error-based loop guards never fire).
 */

export const VISUAL_POLISH_WARN_CYCLES = 3
export const VISUAL_POLISH_BLOCK_CYCLES = 5
export const VISUAL_POLISH_WARN_IMAGE_READS = 10
export const VISUAL_POLISH_BLOCK_IMAGE_READS = 18

const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/iu
const SCRIPT_MUTATION_TOOLS = new Set(['edit', 'write', 'multi_edit', 'patch', 'apply_patch'])

export interface VisualPolishGuardOptions {
  cwd?: string
  warnCycles?: number
  blockCycles?: number
  warnImageReads?: number
  blockImageReads?: number
}

export interface VisualPolishToolCallInput {
  toolName: string
  args: unknown
}

export interface VisualPolishToolResultInput {
  toolName: string
  args: unknown
  content: unknown
  isError: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractTargetPath(args: unknown, cwd?: string): string | undefined {
  if (!isRecord(args)) return undefined
  for (const key of ['path', 'file_path', 'filePath']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) {
      const trimmed = value.trim()
      const resolved = cwd && !isAbsolute(trimmed) ? resolve(cwd, trimmed) : trimmed
      return resolved.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    }
  }
  return undefined
}

function isRasterImagePath(filePath: string | undefined): boolean {
  return Boolean(filePath && RASTER_IMAGE_EXT_RE.test(filePath))
}

function contentHasImageBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some((block) => isRecord(block) && block.type === 'image')
}

export class VisualPolishLoopGuard {
  private readonly cwd?: string
  private readonly warnCycles: number
  private readonly blockCycles: number
  private readonly warnImageReads: number
  private readonly blockImageReads: number

  private imageReadCount = 0
  private polishCycles = 0
  private pendingRepeatedScriptEdit = false
  private hardBlocked = false
  private lastWarnedCycle = 0
  private warnedByImageCount = false
  private readonly editedPaths = new Set<string>()
  private readonly iteratedScriptPaths = new Set<string>()

  constructor(options: VisualPolishGuardOptions = {}) {
    this.cwd = options.cwd?.trim() || undefined
    this.warnCycles = options.warnCycles ?? VISUAL_POLISH_WARN_CYCLES
    this.blockCycles = options.blockCycles ?? VISUAL_POLISH_BLOCK_CYCLES
    this.warnImageReads = options.warnImageReads ?? VISUAL_POLISH_WARN_IMAGE_READS
    this.blockImageReads = options.blockImageReads ?? VISUAL_POLISH_BLOCK_IMAGE_READS
  }

  reset(): void {
    this.imageReadCount = 0
    this.polishCycles = 0
    this.pendingRepeatedScriptEdit = false
    this.hardBlocked = false
    this.lastWarnedCycle = 0
    this.warnedByImageCount = false
    this.editedPaths.clear()
    this.iteratedScriptPaths.clear()
  }

  checkBeforeToolCall(input: VisualPolishToolCallInput): string | undefined {
    if (!this.hardBlocked) return undefined
    const targetPath = extractTargetPath(input.args, this.cwd)
    const isImageRead = input.toolName === 'read' && isRasterImagePath(targetPath)
    const isRepeatedScriptEdit =
      SCRIPT_MUTATION_TOOLS.has(input.toolName) &&
      (targetPath === undefined || this.iteratedScriptPaths.has(targetPath))

    if (!isImageRead && !isRepeatedScriptEdit) return undefined

    return (
      `Phi visual polish guard blocked further visual iteration (${this.polishCycles} edit-to-inspect cycles, ` +
      `${this.imageReadCount} image reads in this specialist run). ` +
      'Do NOT crop, re-read figures, or make further micro-adjustments to the plotting script. ' +
      'Return your final report immediately with the exact rendered output paths.'
    )
  }

  recordToolResult(input: VisualPolishToolResultInput): string | undefined {
    if (input.isError) return undefined
    if (SCRIPT_MUTATION_TOOLS.has(input.toolName)) {
      this.recordScriptMutation(input.args)
      return undefined
    }
    if (!this.isImageInspection(input)) return undefined
    return this.recordImageInspection()
  }

  private recordScriptMutation(args: unknown): void {
    const targetPath = extractTargetPath(args, this.cwd) ?? '<patch>'
    if (this.imageReadCount > 0 && this.editedPaths.has(targetPath)) {
      this.pendingRepeatedScriptEdit = true
      this.iteratedScriptPaths.add(targetPath)
    }
    this.editedPaths.add(targetPath)
  }

  private isImageInspection(input: VisualPolishToolResultInput): boolean {
    if (contentHasImageBlock(input.content)) return true
    return input.toolName === 'read' && isRasterImagePath(extractTargetPath(input.args, this.cwd))
  }

  private recordImageInspection(): string | undefined {
    this.imageReadCount += 1
    if (this.pendingRepeatedScriptEdit) {
      this.polishCycles += 1
      this.pendingRepeatedScriptEdit = false
    }

    if (this.polishCycles >= this.blockCycles || this.imageReadCount >= this.blockImageReads) {
      this.hardBlocked = true
      return (
        `Visual polish guard limit reached (${this.polishCycles} edit-to-inspect cycles, ` +
        `${this.imageReadCount} image inspections). ` +
        'Stop all further figure edits, cropping, and image re-reads now; ' +
        'further visual tweaking will be blocked. Return your final report immediately.'
      )
    }

    const hitCycleWarn =
      this.polishCycles >= this.warnCycles && this.polishCycles > this.lastWarnedCycle
    const hitReadWarn = this.imageReadCount >= this.warnImageReads && !this.warnedByImageCount

    if (!hitCycleWarn && !hitReadWarn) return undefined
    if (hitCycleWarn) this.lastWarnedCycle = this.polishCycles
    if (hitReadWarn) this.warnedByImageCount = true
    return (
      `Visual polish guard warning: you have completed ${this.polishCycles} edit-to-inspect cycle(s) ` +
      `and ${this.imageReadCount} image inspections in this run. ` +
      'Stop micro-adjusting layout, leader lines, or local crops—unless there is a fatal rendering defect ' +
      '(broken data, unreadable/missing plot, or wrong colors), finalize the requested outputs and return your report now.'
    )
  }
}
