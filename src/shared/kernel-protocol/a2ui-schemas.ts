import { z } from 'zod'
import type {
  A2UIDataModel,
  A2UIInteractionResult,
  A2UINode,
  A2UIReceiptDetails,
  A2UIReceiptEntry,
  A2UISurfacePayload
} from './a2ui-guards'
import {
  hasA2UIBindPathConflict,
  parseA2UIInteractionResultStrict,
  parseA2UINode,
  parseA2UIReceiptDetailsStrict,
  parseA2UIReceiptEntryStrict,
  parseA2UISurfacePayload,
  splitA2UIReasonIntoIssue,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord,
  withinA2UITreePrecheckBounds
} from './a2ui-runtime-validation'
import {
  deleteA2UIValueAtPath,
  evaluateA2UIVisibleWhenRule,
  findA2UIVisibleWhenCycle,
  getA2UIValueAtPath,
  hasA2UIPathDefined,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath
} from './a2ui-visibility'

export * from './a2ui-compiled-plan'
export * from './a2ui-guards'
export * from './a2ui-submission'
export {
  deleteA2UIValueAtPath,
  evaluateA2UIVisibleWhenRule,
  findA2UIVisibleWhenCycle,
  getA2UIValueAtPath,
  hasA2UIBindPathConflict,
  hasA2UIPathDefined,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen,
  parseA2UIInteractionResultStrict,
  parseA2UINode,
  parseA2UIReceiptDetailsStrict,
  parseA2UIReceiptEntryStrict,
  parseA2UISurfacePayload,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath,
  splitA2UIReasonIntoIssue,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord,
  withinA2UITreePrecheckBounds
}

/**
 * Thin Zod adapters delegating directly to the single canonical zero-Zod validators
 * in `a2ui-runtime-validation.ts` so main, kernel-protocol RPC, and renderer never drift.
 */
export const a2uiNodeSchema: z.ZodType<A2UINode> = z.unknown().transform((val, ctx) => {
  const res = parseA2UINode(val)
  if (!res.ok) {
    const issue = splitA2UIReasonIntoIssue(res.reason, 'root')
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
    return z.NEVER
  }
  return res.data
})

export const a2uiDataModelSchema: z.ZodType<A2UIDataModel> = z.unknown().superRefine((val, ctx) => {
  const err = validateA2UIDataModelRecord(val, 1, { keyCount: 0 })
  if (err) ctx.addIssue({ code: 'custom', message: err })
}) as z.ZodType<A2UIDataModel>

export const a2uiUserDataModelSchema: z.ZodType<A2UIDataModel> = z
  .unknown()
  .superRefine((val, ctx) => {
    const err = validateA2UIUserDataModelRecord(val, 1, { keyCount: 0 })
    if (err) ctx.addIssue({ code: 'custom', message: err })
  }) as z.ZodType<A2UIDataModel>

export const a2uiSurfacePayloadSchema: z.ZodType<A2UISurfacePayload> = z
  .unknown()
  .transform((val, ctx) => {
    const res = parseA2UISurfacePayload(val)
    if (!res.ok) {
      const issue = splitA2UIReasonIntoIssue(res.reason)
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
      return z.NEVER
    }
    return res.data
  })

export const a2uiReceiptEntrySchema: z.ZodType<A2UIReceiptEntry> = z
  .unknown()
  .transform((val, ctx) => {
    const parsed = parseA2UIReceiptEntryStrict(val)
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: 'Invalid A2UI receipt entry' })
      return z.NEVER
    }
    return parsed
  })

export const a2uiInteractionResultSchema: z.ZodType<A2UIInteractionResult> = z
  .unknown()
  .transform((val, ctx) => {
    const res = parseA2UIInteractionResultStrict(val)
    if (!res.ok) {
      const issue = splitA2UIReasonIntoIssue(res.reason)
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
      return z.NEVER
    }
    return res.data
  })

export const a2uiReceiptDetailsSchema: z.ZodType<A2UIReceiptDetails> = z
  .unknown()
  .transform((val, ctx) => {
    const parsed = parseA2UIReceiptDetailsStrict(val)
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: 'Invalid A2UI receipt details' })
      return z.NEVER
    }
    return parsed
  })
