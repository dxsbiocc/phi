/**
 * Shared `<phi_agent_result>` JSON envelope parser.
 *
 * Unifies structured `<phi_agent_result>` extraction across deliverable ledger
 * recording (`run-artifact-ledger.ts`) and scientific audit claim classification
 * (`plan-audit-step.ts`), using a zero-allocation pre-screen so ordinary tool
 * outputs and prose strings without `<phi_agent_result>` pay zero regex or
 * full-string lowercasing overhead.
 */

import { isRecord } from './guards'

const PHI_AGENT_RESULT_ENVELOPE_RE =
  /<phi_agent_result\b[^>]*>\s*([\s\S]*?)\s*<\/phi_agent_result>/giu
const NON_PROSE_AGENT_RESULT_KEYS = new Set([
  'evidence',
  'artifacts',
  'deliverables',
  'files',
  'outputs',
  'paths',
  'status'
])
const MAX_PROSE_VISIT_DEPTH = 6

/**
 * Fast ASCII case-insensitive substring check for `<phi_agent_result` without
 * allocating a lowercase copy of multi-hundred-KB tool outputs.
 */
export function mayContainPhiAgentResult(text: string): boolean {
  const len = text.length
  if (len < 36) return false
  let lt = text.indexOf('<')
  while (lt !== -1 && lt <= len - 18) {
    const c1 = text.charCodeAt(lt + 1) | 32
    const c2 = text.charCodeAt(lt + 2) | 32
    const c3 = text.charCodeAt(lt + 3) | 32
    if (c1 === 112 && c2 === 104 && c3 === 105 && text.charCodeAt(lt + 4) === 95) {
      if (text.slice(lt + 1, lt + 17).toLowerCase() === 'phi_agent_result') {
        return true
      }
    }
    lt = text.indexOf('<', lt + 1)
  }
  return false
}

/**
 * Parses all well-formed JSON payloads enclosed in `<phi_agent_result>...</phi_agent_result>`
 * blocks within `text`. Malformed JSON blocks are silently skipped.
 */
export function parsePhiAgentResultPayloads(text: string | undefined): unknown[] {
  if (!text || !mayContainPhiAgentResult(text)) return []
  const payloads: unknown[] = []
  const re = new RegExp(PHI_AGENT_RESULT_ENVELOPE_RE.source, PHI_AGENT_RESULT_ENVELOPE_RE.flags)
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const rawJson = match[1]?.trim()
    if (!rawJson) continue
    try {
      payloads.push(JSON.parse(rawJson) as unknown)
    } catch {
      // Ignore malformed JSON inside agent result envelope.
    }
  }
  return payloads
}

function collectProseStrings(value: unknown, depth: number, out: string[]): void {
  if (depth > MAX_PROSE_VISIT_DEPTH || value === null || value === undefined) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectProseStrings(item, depth + 1, out)
    return
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (NON_PROSE_AGENT_RESULT_KEYS.has(key)) continue
      collectProseStrings(entry, depth + 1, out)
    }
  }
}

/**
 * Extracts prose/narrative string fields from `<phi_agent_result>` JSON blocks
 * while skipping pure file/status fields (`evidence`, `artifacts`, `deliverables`,
 * `files`, `outputs`, `paths`, `status`).
 */
export function extractPhiAgentResultProseStrings(text: string | undefined): string[] {
  const payloads = parsePhiAgentResultPayloads(text)
  if (payloads.length === 0) return []
  const results: string[] = []
  for (const payload of payloads) {
    collectProseStrings(payload, 0, results)
  }
  return results
}
