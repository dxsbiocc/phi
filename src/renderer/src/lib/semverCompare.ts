const MAX_SEMVER_LENGTH = 256
const NUMERIC_IDENTIFIER = /^(?:0|[1-9][0-9]*)$/
const DIGITS_ONLY = /^[0-9]+$/
const PRERELEASE_IDENTIFIER = /^(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)$/
const BUILD_IDENTIFIER = /^[a-zA-Z0-9-]+$/

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: ReadonlyArray<string | number>
  version: string
}

function parseCorePart(core: string): [number, number, number] | null {
  const parts = core.split('.')
  if (parts.length !== 3) return null
  const numbers: number[] = []
  for (const part of parts) {
    if (!NUMERIC_IDENTIFIER.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > Number.MAX_SAFE_INTEGER) return null
    numbers.push(value)
  }
  return [numbers[0], numbers[1], numbers[2]]
}

function parsePrereleasePart(prePart: string): Array<string | number> | null {
  const parts = prePart.split('.')
  const identifiers: Array<string | number> = []
  for (const part of parts) {
    if (!PRERELEASE_IDENTIFIER.test(part)) return null
    if (DIGITS_ONLY.test(part)) {
      const num = Number(part)
      identifiers.push(num >= 0 && num < Number.MAX_SAFE_INTEGER ? num : part)
    } else {
      identifiers.push(part)
    }
  }
  return identifiers
}

function isValidBuildPart(buildPart: string): boolean {
  return buildPart.split('.').every((part) => BUILD_IDENTIFIER.test(part))
}

function parseSemver(version: string): ParsedSemver | null {
  if (typeof version !== 'string' || version.length > MAX_SEMVER_LENGTH) return null
  const trimmed = version.trim()
  const withoutPrefix = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed
  const plusIndex = withoutPrefix.indexOf('+')
  const beforeBuild = plusIndex >= 0 ? withoutPrefix.slice(0, plusIndex) : withoutPrefix
  if (plusIndex >= 0 && !isValidBuildPart(withoutPrefix.slice(plusIndex + 1))) return null

  const dashIndex = beforeBuild.indexOf('-')
  const corePart = dashIndex >= 0 ? beforeBuild.slice(0, dashIndex) : beforeBuild
  const core = parseCorePart(corePart)
  if (!core) return null

  const prerelease = dashIndex >= 0 ? parsePrereleasePart(beforeBuild.slice(dashIndex + 1)) : []
  if (!prerelease) return null

  const [major, minor, patch] = core
  const formatted = `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}`
  return { major, minor, patch, prerelease, version: formatted }
}

function compareNumber(left: number, right: number): -1 | 0 | 1 {
  return left === right ? 0 : left < right ? -1 : 1
}

function compareIdentifiers(left: string | number, right: string | number): -1 | 0 | 1 {
  if (typeof left === 'number' && typeof right === 'number') {
    return compareNumber(left, right)
  }
  const leftStr = String(left)
  const rightStr = String(right)
  const leftNumeric = DIGITS_ONLY.test(leftStr)
  const rightNumeric = DIGITS_ONLY.test(rightStr)
  if (leftNumeric && rightNumeric) {
    return compareNumber(Number(leftStr), Number(rightStr))
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
  return leftStr === rightStr ? 0 : leftStr < rightStr ? -1 : 1
}

function comparePrerelease(
  left: ReadonlyArray<string | number>,
  right: ReadonlyArray<string | number>
): -1 | 0 | 1 {
  if (left.length > 0 && right.length === 0) return -1
  if (left.length === 0 && right.length > 0) return 1
  const limit = Math.max(left.length, right.length)
  for (let index = 0; index < limit; index += 1) {
    const leftItem = left[index]
    const rightItem = right[index]
    if (leftItem === undefined) return -1
    if (rightItem === undefined) return 1
    if (leftItem !== rightItem) return compareIdentifiers(leftItem, rightItem)
  }
  return 0
}

/** Returns the canonical SemVer 2.0.0 string, or null if invalid (matches `semver.valid`). */
export function validSemver(version: string | null | undefined): string | null {
  if (typeof version !== 'string') return null
  return parseSemver(version)?.version ?? null
}

/** Compares two strict SemVer 2.0.0 strings (matches `semver.compare`). */
export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  const parsedLeft = parseSemver(left)
  if (!parsedLeft) throw new TypeError(`Invalid Version: ${left}`)
  const parsedRight = parseSemver(right)
  if (!parsedRight) throw new TypeError(`Invalid Version: ${right}`)
  if (parsedLeft.version === parsedRight.version) return 0
  return (
    compareNumber(parsedLeft.major, parsedRight.major) ||
    compareNumber(parsedLeft.minor, parsedRight.minor) ||
    compareNumber(parsedLeft.patch, parsedRight.patch) ||
    comparePrerelease(parsedLeft.prerelease, parsedRight.prerelease)
  )
}

/** Returns true when `left` is strictly greater than `right` (matches `semver.gt`). */
export function gtSemver(left: string, right: string): boolean {
  return compareSemver(left, right) > 0
}
