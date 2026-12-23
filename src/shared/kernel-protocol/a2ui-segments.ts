import {
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIPath,
  type A2UIDataModel,
  type A2UIDataValue
} from './a2ui-guards'

export function compileSafePathSegments(path: string): readonly string[] | null {
  if (!isSafeA2UIPath(path)) return null
  return path.includes('.') ? path.split('.') : [path]
}

export function getAtA2UISegments(model: A2UIDataModel, segs: readonly string[]): unknown {
  if (segs.length === 1) {
    const s0 = segs[0]!
    const v0 = model[s0]
    return v0 !== undefined || Object.hasOwn(model, s0) ? v0 : undefined
  }
  let cursor: unknown = model
  for (let idx = 0; idx < segs.length; idx += 1) {
    const seg = segs[idx]!
    if (!isPlainA2UIRecord(cursor) || !Object.hasOwn(cursor, seg)) return undefined
    cursor = cursor[seg]
  }
  return cursor
}

function setNestedSegments(
  current: A2UIDataModel,
  segs: readonly string[],
  idx: number,
  value: A2UIDataValue
): A2UIDataModel {
  const key = segs[idx]!
  if (isForbiddenA2UIKey(key)) return current
  if (idx === segs.length - 1) {
    const prev = current[key]
    return Object.is(prev, value) && (prev !== undefined || Object.hasOwn(current, key))
      ? current
      : { ...current, [key]: value }
  }
  const existing = Object.hasOwn(current, key) ? current[key] : undefined
  const childRec = isPlainA2UIRecord(existing) ? (existing as A2UIDataModel) : {}
  const nextChild = setNestedSegments(childRec, segs, idx + 1, value)
  return nextChild === existing ? current : { ...current, [key]: nextChild }
}

export function setAtA2UISegments(
  model: A2UIDataModel,
  segs: readonly string[],
  value: A2UIDataValue
): A2UIDataModel {
  return setNestedSegments(model, segs, 0, value)
}

export function buildCompiledSegmentSetter(
  segs: readonly string[]
): (model: A2UIDataModel, value: A2UIDataValue) => A2UIDataModel {
  if (segs.length === 1) {
    const s0 = segs[0]!
    return (model, value) => {
      const prev = model[s0]
      return Object.is(prev, value) && (prev !== undefined || Object.hasOwn(model, s0))
        ? model
        : { ...model, [s0]: value }
    }
  }
  if (segs.length === 2) {
    const s0 = segs[0]!
    const s1 = segs[1]!
    return (model, value) => {
      const c1 = model[s0]
      if (typeof c1 === 'object' && c1 !== null && !Array.isArray(c1)) {
        const rec = c1 as A2UIDataModel
        const prev = rec[s1]
        if (Object.is(prev, value) && (prev !== undefined || Object.hasOwn(rec, s1))) return model
        return { ...model, [s0]: { ...rec, [s1]: value } }
      }
      return { ...model, [s0]: { [s1]: value } }
    }
  }
  return (model, value) => setNestedSegments(model, segs, 0, value)
}

export function setMutableA2UISegments(
  target: A2UIDataModel,
  segs: readonly string[],
  value: A2UIDataValue
): void {
  if (segs.length === 1) {
    target[segs[0]!] = value
    return
  }
  let cursor = target
  for (let idx = 0; idx < segs.length - 1; idx += 1) {
    const key = segs[idx]!
    let next = cursor[key]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      next = {}
      cursor[key] = next as A2UIDataModel
    }
    cursor = next as A2UIDataModel
  }
  cursor[segs[segs.length - 1]!] = value
}

function deleteNestedSegments(
  current: A2UIDataModel,
  segs: readonly string[],
  idx: number
): A2UIDataModel {
  const key = segs[idx]!
  if (!Object.hasOwn(current, key)) return current
  if (idx === segs.length - 1) {
    const next: A2UIDataModel = { ...current }
    delete next[key]
    return next
  }
  const existing = current[key]
  if (!isPlainA2UIRecord(existing)) return current
  const updatedChild = deleteNestedSegments(existing as A2UIDataModel, segs, idx + 1)
  if (updatedChild === existing) return current
  const next: A2UIDataModel = { ...current }
  if (Object.keys(updatedChild).length === 0) delete next[key]
  else next[key] = updatedChild
  return next
}

export function deleteAtA2UISegments(model: A2UIDataModel, segs: readonly string[]): A2UIDataModel {
  return deleteNestedSegments(model, segs, 0)
}

export function pathsOverlapFast(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length > b.length) return a.charCodeAt(b.length) === 46 && a.startsWith(b)
  return b.length > a.length && b.charCodeAt(a.length) === 46 && b.startsWith(a)
}
