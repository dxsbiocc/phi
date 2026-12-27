import { createHash, randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { gzipSync } from 'node:zlib'

import { shellQuote } from '../wrappers/remote-ssh-session'
import type { RemoteRuntimeWorkspace } from './types'
import type { RemoteSkillBundle, RemoteSkillBundleFile } from './skill-bundle'

const SCRIPT_TIMEOUT_MS = 10 * 60_000
const SCRIPT_OUTPUT_BYTES = 64 * 1024
const MARKER = '.phi-skill-bundle'
const TAR_BLOCK_SIZE = 512

export interface ValidationReply {
  status: 'reusable' | 'repair' | 'unsafe'
  reason?: string
}

export interface RemoteSkillValidationEntry {
  bundle: RemoteSkillBundle
  files: readonly RemoteSkillBundleFile[]
}

export async function validateRemoteSkillBundle(
  workspace: RemoteRuntimeWorkspace,
  bundle: RemoteSkillBundle,
  files: readonly RemoteSkillBundleFile[],
  signal?: AbortSignal
): Promise<ValidationReply> {
  const result = await workspace.execWithInput(buildValidationScript(bundle, files), {
    signal,
    timeoutMs: SCRIPT_TIMEOUT_MS,
    maxOutputBytes: SCRIPT_OUTPUT_BYTES
  })
  signal?.throwIfAborted()
  if (result.terminationReason === 'timeout')
    throw new Error('Remote Skill bundle verification timed out')
  if (result.code !== 0) {
    throw new Error(
      `Remote Skill bundle verification failed: ${result.stderr.trim() || `exit code ${result.code}`}`
    )
  }
  return validationReply(result.stdout)
}

export async function validateRemoteSkillBundlesBatch(
  workspace: RemoteRuntimeWorkspace,
  entries: readonly RemoteSkillValidationEntry[],
  signal?: AbortSignal
): Promise<Map<string, ValidationReply>> {
  const replies = new Map<string, ValidationReply>()
  if (entries.length === 0) return replies
  if (entries.length === 1) {
    const [only] = entries
    replies.set(
      only.bundle.hash,
      await validateRemoteSkillBundle(workspace, only.bundle, only.files, signal)
    )
    return replies
  }
  const result = await workspace.execWithInput(buildBatchValidationScript(entries), {
    signal,
    timeoutMs: SCRIPT_TIMEOUT_MS,
    maxOutputBytes: SCRIPT_OUTPUT_BYTES
  })
  signal?.throwIfAborted()
  if (result.terminationReason === 'timeout')
    throw new Error('Remote Skill bundle verification timed out')
  if (result.code !== 0) {
    throw new Error(
      `Remote Skill bundle verification failed: ${result.stderr.trim() || `exit code ${result.code}`}`
    )
  }
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parsed = JSON.parse(line) as { hash?: string; status?: string; reason?: string }
    if (
      typeof parsed.hash !== 'string' ||
      !['reusable', 'repair', 'unsafe'].includes(parsed.status ?? '')
    ) {
      throw new Error('Remote Skill bundle verification returned an invalid status')
    }
    replies.set(parsed.hash, {
      status: parsed.status as ValidationReply['status'],
      ...(parsed.reason ? { reason: parsed.reason } : {})
    })
  }
  for (const entry of entries) {
    if (!replies.has(entry.bundle.hash)) {
      throw new Error('Remote Skill bundle verification returned an incomplete batch reply')
    }
  }
  return replies
}

export async function publishRemoteSkillBundle(
  workspace: RemoteRuntimeWorkspace,
  bundle: RemoteSkillBundle,
  files: readonly RemoteSkillBundleFile[],
  signal?: AbortSignal
): Promise<void> {
  const result = await workspace.execWithInput(buildPublishScript(bundle, files), {
    signal,
    timeoutMs: SCRIPT_TIMEOUT_MS,
    maxOutputBytes: SCRIPT_OUTPUT_BYTES
  })
  signal?.throwIfAborted()
  if (result.terminationReason === 'timeout')
    throw new Error('Remote Skill bundle upload timed out')
  if (result.code === 42)
    throw new Error('Remote Skill bundle destination contains an unsafe symlink')
  if (result.code !== 0) {
    throw new Error(
      `Remote Skill bundle upload failed: ${result.stderr.trim() || `exit code ${result.code}`}`
    )
  }
}

function encodePaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let total = bodyBytes + String(bodyBytes).length
  while (String(total).length + bodyBytes !== total) {
    total = bodyBytes + String(total).length
  }
  return Buffer.from(`${total}${body}`, 'utf8')
}

function createTarHeader(
  name: string,
  size: number,
  mode: number,
  typeflag: '0' | '5' | 'x'
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156) // checksum placeholder spaces
  header.write(typeflag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')

  let checksum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) checksum += header[i]
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function padTarPayload(payload: Buffer): Buffer {
  const rem = payload.length % TAR_BLOCK_SIZE
  if (rem === 0) return payload
  return Buffer.concat([payload, Buffer.alloc(TAR_BLOCK_SIZE - rem, 0)])
}

function tarEntryChunks(
  entryPath: string,
  content: Buffer,
  mode: number,
  isDir: boolean
): Buffer[] {
  const chunks: Buffer[] = []
  const normalizedPath = isDir ? `${entryPath.replace(/\/+$/u, '')}/` : entryPath
  const pathBytes = Buffer.byteLength(normalizedPath, 'utf8')
  const needsPax = pathBytes > 100 || /[^\x20-\x7E]/u.test(normalizedPath)
  const fallbackName = needsPax
    ? `pax-${createHash('sha256').update(normalizedPath).digest('hex').slice(0, 24)}`
    : normalizedPath

  if (needsPax) {
    const paxPayload = encodePaxRecord('path', normalizedPath)
    chunks.push(createTarHeader(`PaxHeaders/${fallbackName}`, paxPayload.length, 0o644, 'x'))
    chunks.push(padTarPayload(paxPayload))
  }

  chunks.push(createTarHeader(fallbackName, isDir ? 0 : content.length, mode, isDir ? '5' : '0'))
  if (!isDir && content.length > 0) {
    chunks.push(padTarPayload(content))
  }
  return chunks
}

/** Build a deterministic POSIX tar.gz archive for a validated Skill bundle. */
export function buildSkillBundleTarGz(files: readonly RemoteSkillBundleFile[]): Buffer {
  const chunks: Buffer[] = []
  const directories = nestedDirectories(files)
  for (const dir of directories) {
    chunks.push(...tarEntryChunks(dir, Buffer.alloc(0), 0o700, true))
  }
  for (const file of files) {
    chunks.push(
      ...tarEntryChunks(file.relativePath, file.content, file.executable ? 0o755 : 0o600, false)
    )
  }
  // End-of-archive marker: two 512-byte zero blocks.
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0))
  return gzipSync(Buffer.concat(chunks), { level: 6 })
}

function bundleRootDir(bundle: RemoteSkillBundle): string {
  return bundle.rootDir ?? bundle.absoluteDir
}

function singleBundleValidationChecks(
  bundle: RemoteSkillBundle,
  files: readonly RemoteSkillBundleFile[]
): string[] {
  const directories = nestedDirectories(files)
  const targetDir = bundleRootDir(bundle)
  const parent = posix.dirname(targetDir)
  return [
    `phi_parent=${shellQuote(parent)}`,
    `phi_target=${shellQuote(targetDir)}`,
    `phi_hash=${shellQuote(bundle.hash)}`,
    '[ -e "$phi_parent" ] || phi_repair missing-parent',
    '[ ! -L "$phi_parent" ] || phi_unsafe parent-symlink',
    '[ -d "$phi_parent" ] || phi_unsafe parent-type',
    '[ "$(phi_mode "$phi_parent")" = 700 ] || phi_repair parent-mode',
    '[ -e "$phi_target" ] || phi_repair missing-target',
    '[ ! -L "$phi_target" ] || phi_unsafe target-symlink',
    '[ -d "$phi_target" ] || phi_unsafe target-type',
    "phi_links=$(find \"$phi_target\" -type l -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '[ "$phi_links" = 0 ] || phi_unsafe nested-symlink',
    `[ "$(phi_mode "$phi_target")" = 700 ] || phi_repair root-mode`,
    ...validationEntryLines(bundle, directories, files),
    `phi_expected=${directories.length + files.length + 1}`,
    "phi_actual=$(find \"$phi_target\" -mindepth 1 -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '[ "$phi_actual" = "$phi_expected" ] || phi_repair file-set'
  ]
}

function buildValidationScript(
  bundle: RemoteSkillBundle,
  files: readonly RemoteSkillBundleFile[]
): string {
  const lines = [
    'set -u',
    'phi_repair() { printf \'{"status":"repair","reason":"%s"}\\n\' "$1"; exit 0; }',
    'phi_unsafe() { printf \'{"status":"unsafe","reason":"%s"}\\n\' "$1"; exit 0; }',
    ...hashAndModeFunctions(),
    ...singleBundleValidationChecks(bundle, files),
    'printf \'{"status":"reusable"}\\n\''
  ]
  return `${lines.join('\n')}\n`
}

function buildBatchValidationScript(entries: readonly RemoteSkillValidationEntry[]): string {
  const lines = ['set -u', ...hashAndModeFunctions()]
  for (const entry of entries) {
    lines.push('(')
    lines.push(
      `phi_repair() { printf '{"hash":"%s","status":"repair","reason":"%s"}\\n' ${shellQuote(entry.bundle.hash)} "$1"; exit 0; }`
    )
    lines.push(
      `phi_unsafe() { printf '{"hash":"%s","status":"unsafe","reason":"%s"}\\n' ${shellQuote(entry.bundle.hash)} "$1"; exit 0; }`
    )
    lines.push(...singleBundleValidationChecks(entry.bundle, entry.files))
    lines.push(`printf '{"hash":"%s","status":"reusable"}\\n' ${shellQuote(entry.bundle.hash)}`)
    lines.push(')')
  }
  return `${lines.join('\n')}\n`
}

function validationEntryLines(
  bundle: RemoteSkillBundle,
  directories: readonly string[],
  files: readonly RemoteSkillBundleFile[]
): string[] {
  const targetDir = bundleRootDir(bundle)
  const marker = posix.join(targetDir, MARKER)
  const lines = [
    `phi_marker=${shellQuote(marker)}`,
    '[ -f "$phi_marker" ] && [ ! -L "$phi_marker" ] || phi_repair marker-type',
    '[ "$(wc -c < "$phi_marker" | tr -d \' \')" = 65 ] || phi_repair marker-size',
    '[ "$(cat "$phi_marker")" = "$phi_hash" ] || phi_repair marker-content',
    '[ "$(phi_mode "$phi_marker")" = 600 ] || phi_repair marker-mode',
    "phi_bad_dirs=$(find \"$phi_target\" -type d ! -perm 700 -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '[ "$phi_bad_dirs" = 0 ] || phi_repair directory-mode'
  ]
  for (const directory of directories) {
    const dirPath = shellQuote(posix.join(targetDir, directory))
    lines.push(`[ -d ${dirPath} ] && [ ! -L ${dirPath} ] || phi_repair directory-type`)
  }
  for (const file of files) {
    const filePath = shellQuote(posix.join(targetDir, file.relativePath))
    lines.push(`[ -f ${filePath} ] && [ ! -L ${filePath} ] || phi_repair file-type`)
    lines.push(
      file.executable
        ? `[ -x ${filePath} ] || phi_repair file-mode`
        : `[ ! -x ${filePath} ] || phi_repair file-mode`
    )
  }
  // Verify exact file permissions across the whole tree in 1 fast find pass instead of O(N) stat forks.
  lines.push(
    "phi_bad_plain=$(find \"$phi_target\" -type f ! -perm 600 ! -perm 755 -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '[ "$phi_bad_plain" = 0 ] || phi_repair file-mode'
  )
  if (files.length > 0) {
    // Batch-verify all file digests in one process (compatible with GNU, BusyBox, and BSD/macOS).
    const manifestLines = files.map(
      (file) => `${file.contentHash}  ${posix.join(targetDir, file.relativePath)}`
    )
    const delimiter = `PHI_SKILL_SHA_${randomUUID().replace(/-/gu, '')}`
    lines.push('if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then')
    lines.push(
      '  phi_check_batch() { if command -v sha256sum >/dev/null 2>&1; then sha256sum -c - >/dev/null 2>&1; else shasum -a 256 -c - >/dev/null 2>&1; fi; }'
    )
    lines.push(`  phi_check_batch <<'${delimiter}' || phi_repair file-content`)
    lines.push(...manifestLines)
    lines.push(delimiter)
    lines.push('else')
    for (const file of files) {
      const filePath = shellQuote(posix.join(targetDir, file.relativePath))
      lines.push(`  [ "$(phi_sha ${filePath})" = ${file.contentHash} ] || phi_repair file-content`)
    }
    lines.push('fi')
  }
  return lines
}

function buildPublishScript(
  bundle: RemoteSkillBundle,
  files: readonly RemoteSkillBundleFile[]
): string {
  const targetDir = bundleRootDir(bundle)
  const parent = posix.dirname(targetDir)
  const suffix = randomUUID()
  const stage = posix.join(parent, `.${bundle.hash}.phi-upload-${suffix}`)
  const trash = posix.join(parent, `.${bundle.hash}.phi-trash-${suffix}`)
  const lockDir = posix.join(parent, `.${bundle.hash}.phi-lock`)
  const archive = posix.join(parent, `.${bundle.hash}.phi-archive-${suffix}.tar.gz`)
  const tarGz = buildSkillBundleTarGz(files)
  const archiveSha = createHash('sha256').update(tarGz).digest('hex')
  const archiveDelimiter = `PHI_SKILL_ARCHIVE_${suffix.replace(/-/gu, '')}`

  const lines = [
    'set -eu',
    'umask 077',
    `phi_parent=${shellQuote(parent)}`,
    `phi_target=${shellQuote(targetDir)}`,
    `phi_hash=${shellQuote(bundle.hash)}`,
    `phi_stage=${shellQuote(stage)}`,
    `phi_trash=${shellQuote(trash)}`,
    `phi_lock=${shellQuote(lockDir)}`,
    'phi_lock_held=0',
    `phi_archive=${shellQuote(archive)}`,
    ...hashAndModeFunctions(),
    ...decodeFunction(),
    'if [ ! -e "$phi_parent" ] && [ ! -L "$phi_parent" ]; then mkdir -m 700 "$phi_parent" 2>/dev/null || true; fi',
    '[ ! -L "$phi_parent" ] || exit 42',
    '[ -d "$phi_parent" ] || exit 43',
    'chmod 700 "$phi_parent"',
    '[ ! -e "$phi_stage" ] && [ ! -L "$phi_stage" ] || exit 43',
    'mkdir -m 700 "$phi_stage"',
    'phi_release_lock() { if [ "$phi_lock_held" = 1 ]; then rmdir "$phi_lock" 2>/dev/null || true; phi_lock_held=0; fi; }',
    'phi_cleanup() { phi_release_lock; rm -rf -- "$phi_stage" "$phi_archive" "$phi_trash"; }',
    'phi_abort() { phi_cleanup; exit 130; }',
    'trap phi_cleanup EXIT',
    'trap phi_abort HUP INT TERM',
    `phi_decode "$phi_archive" <<'${archiveDelimiter}'`,
    wrappedBase64(tarGz),
    archiveDelimiter,
    `[ "$(phi_sha "$phi_archive")" = ${archiveSha} ] || exit 45`,
    'tar -xzf "$phi_archive" -C "$phi_stage"',
    'rm -f -- "$phi_archive"',
    "phi_stage_links=$(find \"$phi_stage\" -type l -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '[ "$phi_stage_links" = 0 ] || exit 42'
  ]

  // Normalize permissions in batched chmod calls (O(1) forks instead of O(N)).
  lines.push('find "$phi_stage" -type d -exec chmod 700 {} +')
  const execTargets = files
    .filter((f) => f.executable)
    .map((f) => shellQuote(posix.join(stage, f.relativePath)))
  const plainTargets = files
    .filter((f) => !f.executable)
    .map((f) => shellQuote(posix.join(stage, f.relativePath)))
  const CHMOD_BATCH = 200
  for (let i = 0; i < execTargets.length; i += CHMOD_BATCH) {
    lines.push(`chmod 755 ${execTargets.slice(i, i + CHMOD_BATCH).join(' ')}`)
  }
  for (let i = 0; i < plainTargets.length; i += CHMOD_BATCH) {
    lines.push(`chmod 600 ${plainTargets.slice(i, i + CHMOD_BATCH).join(' ')}`)
  }

  lines.push(...publishTail(bundle, stage))
  return `${lines.join('\n')}\n`
}

function hashAndModeFunctions(): string[] {
  return [
    'phi_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }',
    'phi_sha() {',
    '  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk \'{print $1}\';',
    '  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk \'{print $1}\';',
    '  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | sed \'s/^.*= //\';',
    '  else return 44; fi',
    '}'
  ]
}

function decodeFunction(): string[] {
  return [
    'phi_decode() {',
    '  if command -v base64 >/dev/null 2>&1; then',
    '    if printf Zg== | base64 -d >/dev/null 2>&1; then base64 -d > "$1"; else base64 -D > "$1"; fi',
    '  elif command -v openssl >/dev/null 2>&1; then openssl base64 -d > "$1";',
    '  else return 44; fi',
    '}'
  ]
}

function publishTail(bundle: RemoteSkillBundle, stage: string): string[] {
  const stageMarker = shellQuote(posix.join(stage, MARKER))
  return [
    `printf '%s\\n' ${shellQuote(bundle.hash)} > ${stageMarker}`,
    `chmod 600 ${stageMarker}`,
    'phi_wait=0',
    'while ! mkdir -m 700 "$phi_lock" 2>/dev/null; do',
    '  phi_wait=$((phi_wait + 1))',
    '  if [ "$phi_wait" -eq 1 ] || [ $((phi_wait % 50)) -eq 0 ]; then',
    '    if [ -d "$phi_lock" ] && [ ! -L "$phi_lock" ] && [ -n "$(find "$phi_lock" -maxdepth 0 -mmin +5 2>/dev/null)" ]; then',
    '      rmdir "$phi_lock" 2>/dev/null || true',
    '    fi',
    '  fi',
    '  [ "$phi_wait" -le 300 ] || exit 47',
    '  sleep 0.1',
    'done',
    'phi_lock_held=1',
    '[ ! -L "$phi_target" ] || exit 42',
    'if [ -d "$phi_target" ]; then',
    "  phi_links=$(find \"$phi_target\" -type l -exec sh -c 'for phi_path do printf x; done' sh {} + | wc -c | tr -d ' ')",
    '  [ "$phi_links" = 0 ] || exit 42',
    'fi',
    'if [ -e "$phi_target" ]; then mv "$phi_target" "$phi_trash"; fi',
    'if ! mv "$phi_stage" "$phi_target"; then',
    '  if [ -e "$phi_trash" ] && [ ! -e "$phi_target" ]; then mv "$phi_trash" "$phi_target" 2>/dev/null || true; fi',
    '  exit 46',
    'fi',
    'phi_release_lock',
    'rm -rf -- "$phi_trash"',
    'trap - EXIT HUP INT TERM',
    'printf \'{"status":"published"}\\n\''
  ]
}

function nestedDirectories(files: readonly RemoteSkillBundleFile[]): string[] {
  const directories = new Set<string>()
  for (const file of files) {
    let current = posix.dirname(file.relativePath)
    while (current !== '.') {
      directories.add(current)
      current = posix.dirname(current)
    }
  }
  return [...directories].sort((left, right) => left.split('/').length - right.split('/').length)
}

function wrappedBase64(content: Buffer): string {
  const b64 = content.toString('base64')
  if (b64.length <= 76) return b64
  const chunks: string[] = []
  for (let offset = 0; offset < b64.length; offset += 76) {
    chunks.push(b64.slice(offset, offset + 76))
  }
  return chunks.join('\n')
}

function validationReply(stdout: string): ValidationReply {
  const value = JSON.parse(stdout.trim()) as Partial<ValidationReply>
  if (!['reusable', 'repair', 'unsafe'].includes(value.status ?? '')) {
    throw new Error('Remote Skill bundle verification returned an invalid status')
  }
  return value as ValidationReply
}
