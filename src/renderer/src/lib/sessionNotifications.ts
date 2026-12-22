import { redactProviderErrorMessage } from './providerErrors'

const REMOTE_METHOD_ERROR_PREFIX =
  /^Error invoking remote method ['"][^'"]+['"]:\s*(?:(?:[A-Za-z_$][\w$]*)?Error:\s*)?/u
const ERROR_PREFIX = /^(?:[A-Za-z_$][\w$]*)?Error:\s*/u

export function readableErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
  const trimmed = raw.trim()
  const cleaned = redactProviderErrorMessage(
    (trimmed || fallback).replace(REMOTE_METHOD_ERROR_PREFIX, '').replace(ERROR_PREFIX, '').trim()
  )
  return cleaned || fallback
}
