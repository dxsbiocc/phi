import { basename } from 'node:path'

export function unquoteToken(token: string): string {
  if (token.length >= 2) {
    if (
      (token.startsWith("'") && token.endsWith("'")) ||
      (token.startsWith('"') && token.endsWith('"'))
    ) {
      return token.slice(1, -1)
    }
  }
  return token
}

function chainSeparatorLength(command: string, index: number): number {
  const ch = command[index]
  const next = command[index + 1]
  if (ch === '\n' || ch === ';') return 1
  if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) return 2
  if (ch === '&' && command[index - 1] !== '>' && next !== '>') return 1
  return 0
}

/** Quote-aware split of a shell command into pipeline chains (separated by `;`, `&&`, `||`, `\n`, `&`). */
export function splitCommandChains(command: string): string[] {
  const chains: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    const sepLen = !inSingle && !inDouble ? chainSeparatorLength(command, i) : 0
    if (sepLen > 0) {
      if (current.trim()) chains.push(current.trim())
      current = ''
      i += sepLen - 1
      continue
    }
    current += ch
  }
  if (current.trim()) chains.push(current.trim())
  return chains
}

function isPipeSeparator(chain: string, index: number): boolean {
  return chain[index] === '|' && chain[index - 1] !== '>' && chain[index + 1] !== '|'
}

/** Quote-aware split of a single chain into pipe stages (`|`, not `||` or `>|`). */
export function splitPipeStages(chain: string): string[] {
  const stages: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && isPipeSeparator(chain, i)) {
      if (current.trim()) stages.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) stages.push(current.trim())
  return stages
}

/** Quote-aware tokenization of a simple shell command. */
export function tokenizeSimpleCommand(stage: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

export function stripLeadingEnvAssignments(tokens: string[]): string[] {
  let idx = 0
  while (idx < tokens.length) {
    const t = tokens[idx]
    if (t === 'env' || t === 'command' || t === 'nohup' || t === 'time') {
      idx += 1
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1
      continue
    }
    break
  }
  return tokens.slice(idx)
}

/** Lowercased basename of a token once its surrounding quotes are removed. */
export function stageCommandBasename(token: string): string {
  return basename(unquoteToken(token)).toLowerCase()
}
