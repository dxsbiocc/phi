import { z } from 'zod'
import {
  A2UI_MAX_OPTIONS,
  A2UI_MAX_TEXT_LENGTH,
  containsForbiddenHtmlOrScript,
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIPath,
  type A2UISelectOption,
  type A2UITableCellValue,
  type A2UITableColumn,
  type A2UITableRow,
  type A2UIVisibleWhen
} from './a2ui-guards'

export * from './a2ui-guards'

export const safeTextSchema = z
  .string()
  .max(A2UI_MAX_TEXT_LENGTH)
  .refine((val) => !containsForbiddenHtmlOrScript(val), {
    message: 'Raw HTML tags, comments, null bytes, or script URLs are forbidden in A2UI text'
  })

export const requiredSafeTextSchema = safeTextSchema.refine((val) => val.trim().length > 0, {
  message: 'Text must not be empty'
})

export const safeIdentifierSchema = z.string().min(1).max(64).refine(isSafeA2UIIdentifier, {
  message: 'Identifier must use safe ASCII characters and cannot be a prototype-pollution key'
})

export const a2uiPathSchema = z.string().min(1).max(128).refine(isSafeA2UIPath, {
  message:
    'Path must be 1-4 dot-separated identifier segments and must not contain __proto__, constructor, or prototype'
})

export const finiteNumberSchema = z.number().finite()
export const positiveFiniteNumberSchema = z.number().finite().positive()
const scalarComparisonValueSchema = z.union([safeTextSchema, finiteNumberSchema, z.boolean()])

export const a2uiVisibleWhenSchema: z.ZodType<A2UIVisibleWhen> = z.union([
  z
    .object({
      path: a2uiPathSchema,
      equals: scalarComparisonValueSchema
    })
    .strict(),
  z
    .object({
      path: a2uiPathSchema,
      in: z.array(scalarComparisonValueSchema).min(1).max(A2UI_MAX_OPTIONS)
    })
    .strict(),
  z
    .object({
      path: a2uiPathSchema,
      truthy: z.boolean()
    })
    .strict()
])

export const a2uiSelectOptionSchema: z.ZodType<A2UISelectOption> = z
  .object({
    value: requiredSafeTextSchema,
    label: requiredSafeTextSchema,
    description: safeTextSchema.optional()
  })
  .strict()

export const a2uiTableColumnSchema: z.ZodType<A2UITableColumn> = z
  .object({
    key: safeIdentifierSchema,
    label: requiredSafeTextSchema,
    align: z.enum(['left', 'center', 'right']).optional()
  })
  .strict()

const tableCellValueSchema: z.ZodType<A2UITableCellValue> = z.union([
  safeTextSchema,
  finiteNumberSchema,
  z.boolean(),
  z.null()
])

export const rawTableRowSchema: z.ZodType<A2UITableRow> = z.custom<A2UITableRow>(
  (val) => {
    if (!isPlainA2UIRecord(val)) return false
    const ownKeys = Reflect.ownKeys(val)
    for (const key of ownKeys) {
      if (typeof key !== 'string' || isForbiddenA2UIKey(key)) return false
      if (!tableCellValueSchema.safeParse(val[key]).success) return false
    }
    return typeof val.id === 'string' && isSafeA2UIIdentifier(val.id)
  },
  {
    message:
      'Each table row must be a plain object with a valid string "id" and safe scalar cell values'
  }
)
