import type {
  JupyterKernelExecuteResult,
  NotebookVariableIntrospection
} from './analysis-jupyter-execution'
import type { JupyterServerConnection } from './analysis-jupyter-server'

export interface IntrospectKernelSummaryInput {
  connection: JupyterServerConnection
  sessionId: string
  kernelId: string
  language?: string
  limit?: number
}

export interface NotebookKernelVariableSummary {
  name: string
  datatype: string
  shape?: string
  length?: number
}

const VARIABLE_INTROSPECTION_SENTINEL = '__PHI_NOTEBOOK_VARIABLES__'
const KERNEL_SUMMARY_SENTINEL = '__PHI_KERNEL_SUMMARY__'

const PYTHON_LANGUAGE_TOKENS = new Set(['python', 'python3', 'py', 'ipython'])
const R_LANGUAGE_TOKENS = new Set(['r', 'ir', 'rscript'])

function classifyLanguageToken(token: string | undefined): 'python' | 'r' | 'other' | undefined {
  const normalized = token?.trim().toLocaleLowerCase()
  if (!normalized) return undefined
  if (PYTHON_LANGUAGE_TOKENS.has(normalized) || normalized.startsWith('python')) return 'python'
  if (R_LANGUAGE_TOKENS.has(normalized) || normalized.startsWith('ir-')) return 'r'
  return 'other'
}

function isExplicitUnsupportedLanguage(
  token: string | undefined,
  ignoreTokens: ReadonlySet<string>
): boolean {
  const normalized = token?.trim().toLocaleLowerCase()
  if (!normalized || ignoreTokens.has(normalized)) return false
  return classifyLanguageToken(normalized) === 'other'
}

const RAW_LANGUAGE_UNKNOWN = new Set(['unknown'])
const KERNEL_LANGUAGE_GENERIC = new Set(['unknown', 'other'])

function resolveCandidateList(candidates: readonly (string | undefined)[]): {
  matched?: 'python' | 'r'
  sawOther: boolean
} {
  let sawOther = false
  for (const candidate of candidates) {
    const kind = classifyLanguageToken(candidate)
    if (kind === 'python' || kind === 'r') return { matched: kind, sawOther }
    if (kind === 'other') sawOther = true
  }
  return { sawOther }
}

export function resolveIntrospectionLanguage(input: {
  kernelLanguage?: string
  kernelRawLanguage?: string
  kernelName?: string
  documentMetadata?: Record<string, unknown>
}): 'python' | 'r' | null {
  if (
    isExplicitUnsupportedLanguage(input.kernelRawLanguage, RAW_LANGUAGE_UNKNOWN) ||
    isExplicitUnsupportedLanguage(input.kernelLanguage, KERNEL_LANGUAGE_GENERIC)
  ) {
    return null
  }
  const live = resolveCandidateList([
    input.kernelLanguage,
    input.kernelRawLanguage,
    input.kernelName
  ])
  if (live.matched) return live.matched

  const kernelspec = jsonObject(input.documentMetadata?.kernelspec)
  const languageInfo = jsonObject(input.documentMetadata?.language_info)
  const metadata = resolveCandidateList([
    stringValue(kernelspec?.language),
    stringValue(languageInfo?.name)
  ])
  if (metadata.matched) return metadata.matched
  return live.sawOther || metadata.sawOther ? null : 'python'
}

function isRNotebookLanguage(language: string | undefined): boolean {
  return classifyLanguageToken(language) === 'r'
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function findLastSentinelLine(
  result: JupyterKernelExecuteResult,
  sentinel: string
): string | undefined {
  if (result.status === 'error') return undefined
  const text = result.outputs
    .filter((output) => output.outputType === 'stream' && (output.name ?? 'stdout') === 'stdout')
    .map((output) => output.text ?? '')
    .join('')
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith(sentinel)) return lines[i]
  }
  return undefined
}

function buildPythonKernelSummaryCode(limit: number): string {
  return [
    'exec(',
    JSON.stringify(
      [
        'import json, types',
        '_phi_skip = {"In", "Out", "get_ipython", "exit", "quit", "open", "display"}',
        'def _phi_shape(v):',
        '    try:',
        '        s = getattr(v, "shape", None)',
        '        if s is None or callable(s):',
        '            return None',
        '        if isinstance(s, tuple):',
        '            return " x ".join(str(p) for p in s)[:80]',
        '        return str(s)[:80]',
        '    except Exception:',
        '        return None',
        '_phi_items = []',
        'for _k, _v in list(_phi_ns.items()):',
        '    if not isinstance(_k, str) or _k.startswith("_") or _k in _phi_skip:',
        '        continue',
        '    try:',
        '        if isinstance(_v, (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, types.MethodType, type)):',
        '            continue',
        '        _entry = {"name": _k, "datatype": type(_v).__qualname__}',
        '        _sh = _phi_shape(_v)',
        '        if _sh:',
        '            _entry["shape"] = _sh',
        '        elif isinstance(_v, (dict, list, tuple, set, frozenset)):',
        '            _entry["length"] = len(_v)',
        '        _phi_items.append(_entry)',
        '    except Exception:',
        '        continue',
        '_phi_items.sort(key=lambda item: (0 if "shape" in item else 1, item["name"]))',
        `print("\\n${KERNEL_SUMMARY_SENTINEL}" + json.dumps({"variables": _phi_items[:_phi_limit]}, ensure_ascii=False))`
      ].join('\n')
    ),
    `, {"__builtins__": __builtins__, "_phi_ns": globals(), "_phi_limit": ${limit}})`
  ].join('')
}

function buildRKernelSummaryCode(limit: number): string {
  return [
    'local({',
    `  .phi_limit <- ${limit}L`,
    '  .phi_names <- ls(envir = .GlobalEnv, all.names = FALSE)',
    '  .phi_items <- list()',
    '  for (.nm in .phi_names) {',
    '    .entry <- tryCatch({',
    '      if (bindingIsActive(.nm, .GlobalEnv)) {',
    '        NULL',
    '      } else {',
    '        .val <- get(.nm, envir = .GlobalEnv, inherits = FALSE)',
    '        if (is.null(.val) || is.function(.val)) {',
    '          NULL',
    '        } else {',
    '          .item <- list(name = .nm, datatype = paste(class(.val)[1]))',
    '          .dims <- tryCatch(dim(.val), error = function(e) NULL)',
    '          if (!is.null(.dims) && length(.dims) > 0L) {',
    '            .item$shape <- substr(paste(.dims, collapse = " x "), 1L, 80L)',
    '          } else {',
    '            .len <- tryCatch(length(.val), error = function(e) NA_integer_)',
    '            if (is.numeric(.len) && length(.len) == 1L && !is.na(.len) && .len > 1L && .len <= 2147483647) {',
    '              .item$length <- as.integer(.len)',
    '            }',
    '          }',
    '          .item',
    '        }',
    '      }',
    '    }, error = function(e) NULL)',
    '    if (!is.null(.entry)) .phi_items[[length(.phi_items) + 1L]] <- .entry',
    '  }',
    '  if (length(.phi_items) > 1L) {',
    '    .has_shape <- vapply(.phi_items, function(x) if (!is.null(x$shape)) 0L else 1L, integer(1))',
    '    .ord <- order(.has_shape, vapply(.phi_items, function(x) x$name, character(1)))',
    '    .phi_items <- .phi_items[.ord]',
    '  }',
    '  if (length(.phi_items) > .phi_limit) .phi_items <- .phi_items[seq_len(.phi_limit)]',
    '  .phi_json_str <- function(s) {',
    '    if (is.null(s) || length(s) == 0L || is.na(s[[1]])) return("null")',
    '    s <- gsub("\\\\", "\\\\\\\\", as.character(s[[1]]), fixed = TRUE)',
    String.raw`    s <- gsub("\"", "\\\"", s, fixed = TRUE)`,
    '    s <- gsub("\\n", "\\\\n", s, fixed = TRUE)',
    '    s <- gsub("\\r", "\\\\r", s, fixed = TRUE)',
    '    s <- gsub("\\t", "\\\\t", s, fixed = TRUE)',
    '    s <- gsub("[[:cntrl:]]", " ", s)',
    '    paste0("\\"", s, "\\"")',
    '  }',
    '  .phi_item_json <- function(x) {',
    '    parts <- c(paste0("\\"name\\":", .phi_json_str(x$name)), paste0("\\"datatype\\":", .phi_json_str(x$datatype)))',
    '    if (!is.null(x$shape)) parts <- c(parts, paste0("\\"shape\\":", .phi_json_str(x$shape)))',
    '    if (!is.null(x$length)) parts <- c(parts, paste0("\\"length\\":", x$length))',
    '    paste0("{", paste(parts, collapse = ","), "}")',
    '  }',
    '  .json <- if (requireNamespace("jsonlite", quietly = TRUE)) {',
    '    tryCatch(as.character(jsonlite::toJSON(list(variables = .phi_items), auto_unbox = TRUE)), error = function(e) NULL)',
    '  } else NULL',
    '  if (is.null(.json) || length(.json) != 1L || is.na(.json)) {',
    '    .body <- paste(vapply(.phi_items, .phi_item_json, character(1)), collapse = ",")',
    '    .json <- paste0("{\\"variables\\":[", .body, "]}")',
    '  }',
    `  cat("\\n${KERNEL_SUMMARY_SENTINEL}", .json, "\\n", sep = "")`,
    '})'
  ].join('\n')
}

export function buildKernelSummaryIntrospectionCode(language?: string, limit = 20): string {
  const rawLimit = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : 20
  const bounded = Math.max(1, Math.min(50, rawLimit))
  return isRNotebookLanguage(language)
    ? buildRKernelSummaryCode(bounded)
    : buildPythonKernelSummaryCode(bounded)
}

export function parseKernelSummaryIntrospectionResult(
  result: JupyterKernelExecuteResult
): NotebookKernelVariableSummary[] {
  const line = findLastSentinelLine(result, KERNEL_SUMMARY_SENTINEL)
  if (!line) return []
  try {
    const parsed = JSON.parse(line.slice(KERNEL_SUMMARY_SENTINEL.length)) as unknown
    const record = jsonObject(parsed)
    const variables = Array.isArray(record?.variables) ? record.variables : []
    return variables
      .map((item): NotebookKernelVariableSummary | null => {
        const entry = jsonObject(item)
        const name = stringValue(entry?.name)
        const datatype = stringValue(entry?.datatype)
        if (!entry || !name || !datatype) return null
        const shape = stringValue(entry.shape)
        const length = numberValue(entry.length)
        return {
          name,
          datatype,
          ...(shape ? { shape } : {}),
          ...(length !== null && length >= 0 ? { length: Math.trunc(length) } : {})
        }
      })
      .filter((item): item is NotebookKernelVariableSummary => item !== null)
  } catch {
    return []
  }
}

export function parseNotebookVariableIntrospectionResult(
  result: JupyterKernelExecuteResult
): NotebookVariableIntrospection[] {
  const line = findLastSentinelLine(result, VARIABLE_INTROSPECTION_SENTINEL)
  if (!line) return []
  try {
    const parsed = JSON.parse(line.slice(VARIABLE_INTROSPECTION_SENTINEL.length)) as unknown
    const record = jsonObject(parsed)
    const variables = Array.isArray(record?.variables) ? record.variables : []
    return variables
      .map((item) => notebookVariableIntrospectionValue(item))
      .filter((item): item is NotebookVariableIntrospection => Boolean(item))
  } catch {
    return []
  }
}

function notebookVariableIntrospectionValue(value: unknown): NotebookVariableIntrospection | null {
  const record = jsonObject(value)
  const name = stringValue(record?.name)
  if (!record || !name) return null
  const columns = Array.isArray(record.columns)
    ? record.columns
        .map((column) => {
          const columnRecord = jsonObject(column)
          const columnName = stringValue(columnRecord?.name)
          if (!columnRecord || !columnName) return null
          const columnType = stringValue(columnRecord.type)
          return { name: columnName, ...(columnType ? { type: columnType } : {}) }
        })
        .filter((column): column is { name: string; type?: string } => Boolean(column))
    : undefined
  return {
    name,
    exists: record.exists === true,
    datatype: stringValue(record.datatype),
    shape: stringValue(record.shape),
    columns,
    preview: stringValue(record.preview),
    error: stringValue(record.error)
  }
}
