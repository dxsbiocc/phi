import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'

import type { ResourceSharingMode, SharedAssetRecord } from '../../../shared/sharedReferenceTypes'
import { shellQuote, type RemoteSshSession } from '../wrappers/remote-ssh-session'
import { resolveUpstreamAssetIdFromPath, type InputFingerprintResult } from './fingerprint'
import {
  assertValidAssetFingerprint,
  assertValidAssetKind,
  isSafePayloadRelativePath,
  parseSharedAssetRecord
} from './local-store'

const ASSET_BLOCK_START = '===PHI_ASSET_START==='
const ASSET_BLOCK_END = '===PHI_ASSET_END==='

export interface RemoteSharedAssetHit {
  record: SharedAssetRecord
  assetDir: string
  payloadPath: string
}

export interface CommitRemoteSharedAssetInput {
  writableRoot: string
  sharingMode: ResourceSharingMode
  record: SharedAssetRecord
  sourceRemotePath: string
  linkSourceToAsset?: boolean
  txId?: string
}

function assertRemotePosixPath(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed) || !trimmed.startsWith('/')) {
    throw new Error(`${fieldName} must be an absolute POSIX path without NUL/newlines`)
  }
  if (trimmed.split('/').some((segment) => segment === '..')) {
    throw new Error(`${fieldName} must not contain ".." segments`)
  }
  const normalized = posix.normalize(trimmed)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

export function remoteAssetsRoot(writableRoot: string): string {
  return posix.join(assertRemotePosixPath(writableRoot, 'writableRoot'), 'assets')
}

export function remoteAssetDir(writableRoot: string, kind: string, fingerprint: string): string {
  return posix.join(
    remoteAssetsRoot(writableRoot),
    assertValidAssetKind(kind),
    assertValidAssetFingerprint(fingerprint)
  )
}

export function remoteAssetPayloadDir(
  writableRoot: string,
  kind: string,
  fingerprint: string
): string {
  return posix.join(remoteAssetDir(writableRoot, kind, fingerprint), 'payload')
}

export function remoteAssetManifestPath(
  writableRoot: string,
  kind: string,
  fingerprint: string
): string {
  return posix.join(remoteAssetDir(writableRoot, kind, fingerprint), 'asset.json')
}

export function remoteRegistryPath(writableRoot: string): string {
  return posix.join(assertRemotePosixPath(writableRoot, 'writableRoot'), 'registry.json')
}

function resolveRemotePayloadPath(payloadDir: string, payloadRelativePath: string): string {
  if (!isSafePayloadRelativePath(payloadRelativePath)) {
    throw new Error(`Unsafe payloadRelativePath: ${payloadRelativePath}`)
  }
  return payloadRelativePath === '.'
    ? payloadDir
    : posix.join(payloadDir, payloadRelativePath.replace(/\\/g, '/'))
}

export function buildLookupRemoteSharedAssetCommand(
  writableRoot: string,
  kind: string,
  fingerprint: string
): string {
  const assetDir = remoteAssetDir(writableRoot, kind, fingerprint)
  return [
    `asset_dir=${shellQuote(assetDir)}`,
    'manifest="$asset_dir/asset.json"',
    'payload="$asset_dir/payload"',
    'if [ ! -f "$manifest" ] || [ ! -d "$payload" ]; then exit 3; fi',
    'rel=$(sed -n \'s/.*"payloadRelativePath"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$manifest" | head -n 1)',
    'if [ -z "$rel" ]; then exit 4; fi',
    'if [ "$rel" = "." ]; then target="$payload"; else target="$payload/$rel"; fi',
    'if [ ! -e "$target" ]; then exit 5; fi',
    'cat "$manifest"'
  ].join('\n')
}

export async function lookupRemoteSharedAsset(
  session: RemoteSshSession,
  writableRoot: string,
  kind: string,
  fingerprint: string
): Promise<RemoteSharedAssetHit | undefined> {
  const command = buildLookupRemoteSharedAssetCommand(writableRoot, kind, fingerprint)
  const result = await session.exec(command)
  if (result.code !== 0) return undefined
  try {
    const parsed = parseSharedAssetRecord(JSON.parse(result.stdout))
    if (!parsed || parsed.kind !== kind || parsed.fingerprint !== fingerprint) return undefined
    const assetDir = remoteAssetDir(writableRoot, kind, fingerprint)
    const payloadDir = posix.join(assetDir, 'payload')
    return {
      record: parsed,
      assetDir,
      payloadPath: resolveRemotePayloadPath(payloadDir, parsed.payloadRelativePath)
    }
  } catch {
    return undefined
  }
}

export function buildListRemoteSharedAssetsCommand(writableRoot: string): string {
  const assetsRoot = remoteAssetsRoot(writableRoot)
  return [
    `assets_root=${shellQuote(assetsRoot)}`,
    '[ -d "$assets_root" ] || exit 0',
    'for manifest in "$assets_root"/*/*/asset.json; do',
    '  [ -f "$manifest" ] || continue',
    '  asset_dir=$(dirname "$manifest")',
    '  payload="$asset_dir/payload"',
    '  [ -d "$payload" ] || continue',
    '  rel=$(sed -n \'s/.*"payloadRelativePath"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$manifest" | head -n 1)',
    '  [ -n "$rel" ] || continue',
    '  if [ "$rel" = "." ]; then target="$payload"; else target="$payload/$rel"; fi',
    '  [ -e "$target" ] || continue',
    `  printf '%s\\n' ${shellQuote(ASSET_BLOCK_START)}`,
    '  cat "$manifest"',
    `  printf '\\n%s\\n' ${shellQuote(ASSET_BLOCK_END)}`,
    'done'
  ].join('\n')
}

export function parseListedRemoteSharedAssets(stdout: string): SharedAssetRecord[] {
  const records: SharedAssetRecord[] = []
  const chunks = stdout.split(ASSET_BLOCK_START).slice(1)
  for (const chunk of chunks) {
    const endIdx = chunk.indexOf(ASSET_BLOCK_END)
    if (endIdx < 0) continue
    const rawJson = chunk.slice(0, endIdx).trim()
    if (!rawJson) continue
    try {
      const parsed = parseSharedAssetRecord(JSON.parse(rawJson))
      if (parsed) records.push(parsed)
    } catch {
      // Skip corrupt entries; asset.json per asset stays isolated.
    }
  }
  return records.sort((a, b) => a.assetId.localeCompare(b.assetId))
}

export async function listRemoteSharedAssets(
  session: RemoteSshSession,
  writableRoot: string
): Promise<SharedAssetRecord[]> {
  const result = await session.exec(buildListRemoteSharedAssetsCommand(writableRoot))
  if (result.code !== 0) {
    throw new Error(
      `Failed to list remote shared assets: ${result.stderr || `exit ${result.code}`}`
    )
  }
  return parseListedRemoteSharedAssets(result.stdout)
}

function buildRemoteRegistryRebuildSnippet(): string {
  const py = [
    'import glob, json, os, sys, datetime',
    'root = sys.argv[1]; tmp = sys.argv[2]',
    'assets = {}',
    'for m in sorted(glob.glob(os.path.join(root, "assets", "*", "*", "asset.json"))):',
    '  try:',
    '    with open(m, "r", encoding="utf-8") as mf:',
    '      rec = json.load(mf)',
    '    aid = rec.get("assetId"); rel = rec.get("payloadRelativePath")',
    '    if not aid or not rel: continue',
    '    p = os.path.join(os.path.dirname(m), "payload")',
    '    tgt = p if rel == "." else os.path.join(p, rel)',
    '    if os.path.exists(tgt): assets[aid] = rec',
    '  except Exception: pass',
    'doc = {"version": 1, "updatedAt": datetime.datetime.utcnow().isoformat() + "Z", "assets": assets}',
    'with open(tmp, "w", encoding="utf-8") as f: json.dump(doc, f, indent=2); f.write("\\n")',
    'os.replace(tmp, os.path.join(root, "registry.json"))'
  ].join('\n')
  return `(command -v python3 >/dev/null 2>&1 && python3 -c ${shellQuote(py)} "$root" "$root/.registry.$tx_id.tmp") >/dev/null 2>&1 || true`
}

function buildCommitStageLines(
  payloadRelativePath: string,
  sharingMode: 'user' | 'group'
): string[] {
  // Always dereference symlinks (-L) so Nextflow publishDir symlinks into ephemeral work/
  // become self-contained immutable files inside the shared asset store.
  const copyLines =
    payloadRelativePath === '.'
      ? ['cp -RL "$source_path/." "$staging_dir/payload/"']
      : [
          'mkdir -p "$(dirname "$staging_dir/payload/$rel_path")"',
          'cp -RL "$source_path" "$staging_dir/payload/$rel_path"'
        ]
  // Lock children read-only before mv; top-level staging_dir keeps u+w for cross-parent rename (".."), then final_dir loses write bits immediately after mv.
  const permCommand =
    sharingMode === 'group'
      ? 'chmod -R g+rX "$staging_dir" && chmod -R a-w "$staging_dir/payload" "$staging_dir/asset.json"'
      : 'chmod -R go-rwx "$staging_dir" && chmod -R a-w "$staging_dir/payload" "$staging_dir/asset.json"'
  return [
    ...copyLines,
    'printf \'%s\\n\' "$manifest_json" > "$staging_dir/asset.json"',
    permCommand
  ]
}

export function buildCommitRemoteSharedAssetCommand(input: CommitRemoteSharedAssetInput): string {
  if (input.sharingMode === 'disabled') {
    throw new Error('Cannot commit remote shared asset when sharingMode is "disabled"')
  }
  const checked = parseSharedAssetRecord(input.record)
  if (!checked) throw new Error('Invalid SharedAssetRecord for remote commit')
  const root = assertRemotePosixPath(input.writableRoot, 'writableRoot')
  const sourcePath = assertRemotePosixPath(input.sourceRemotePath, 'sourceRemotePath')
  const kindDir = posix.join(root, 'assets', checked.kind)
  const finalDir = remoteAssetDir(root, checked.kind, checked.fingerprint)
  const relPath = checked.payloadRelativePath.replace(/\\/g, '/')
  const txId = (input.txId ?? randomUUID()).replace(/[^a-zA-Z0-9._-]/g, '_')
  const umaskLine = input.sharingMode === 'group' ? 'umask 002' : 'umask 077'
  const manifestJson = JSON.stringify(checked, null, 2)
  const shouldLink = input.linkSourceToAsset !== false

  const lines = [
    'set -eu',
    umaskLine,
    `root=${shellQuote(root)}`,
    `kind_dir=${shellQuote(kindDir)}`,
    `final_dir=${shellQuote(finalDir)}`,
    `source_path=${shellQuote(sourcePath)}`,
    `rel_path=${shellQuote(relPath)}`,
    `tx_id=${shellQuote(txId)}`,
    `manifest_json=${shellQuote(manifestJson)}`,
    `lock_dir="$root/.locks/${checked.fingerprint}.lock"`,
    'staging_dir="$root/.staging/$tx_id"',
    'if [ "$rel_path" = "." ]; then final_payload="$final_dir/payload"; else final_payload="$final_dir/payload/$rel_path"; fi',
    'mkdir -p "$kind_dir" "$root/.locks" "$root/.staging"',
    'lock_acquired=0',
    'cleanup() {',
    '  if [ -d "$staging_dir" ]; then chmod -R u+w "$staging_dir" 2>/dev/null || true; rm -rf "$staging_dir" 2>/dev/null || true; fi',
    '  if [ "$lock_acquired" = "1" ]; then rm -rf "$lock_dir" 2>/dev/null || true; fi',
    '}',
    'trap cleanup EXIT INT TERM',
    'if [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then',
    '  if [ ! -e "$source_path" ]; then echo "source path missing: $source_path" >&2; exit 2; fi',
    '  if mkdir "$lock_dir" 2>/dev/null; then',
    '    lock_acquired=1',
    '    printf \'%s\\n\' "$$" > "$lock_dir/pid"',
    '  elif [ -d "$lock_dir" ] && [ -n "$(find "$lock_dir" -maxdepth 0 -mmin +360 2>/dev/null)" ]; then',
    '    stale_dir="$root/.locks/.stale-$tx_id"',
    '    if mv "$lock_dir" "$stale_dir" 2>/dev/null; then rm -rf "$stale_dir" 2>/dev/null || true; fi',
    '    if mkdir "$lock_dir" 2>/dev/null; then',
    '      lock_acquired=1',
    '      printf \'%s\\n\' "$$" > "$lock_dir/pid"',
    '    elif [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then',
    '      echo "asset lock busy: $lock_dir" >&2; exit 11',
    '    fi',
    '  elif [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then',
    '    echo "asset lock busy: $lock_dir" >&2; exit 11',
    '  fi',
    '  if [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then',
    '    mkdir -p "$staging_dir/payload"',
    ...buildCommitStageLines(relPath, input.sharingMode).map((line) => `    ${line}`),
    '    if mv "$staging_dir" "$final_dir" 2>/dev/null; then',
    '      chmod a-w "$final_dir"',
    '    elif [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then',
    '      echo "atomic mv failed: $final_dir" >&2; exit 12',
    '    fi',
    '  fi',
    'fi',
    'if [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]; then echo "committed asset verification failed" >&2; exit 13; fi'
  ]

  if (shouldLink) {
    lines.push(
      'if [ "$source_path" != "$final_payload" ] && [ ! "$source_path" -ef "$final_payload" ] && [ -e "$final_payload" ]; then',
      '  rm -rf "$source_path"',
      '  ln -s "$final_payload" "$source_path"',
      'fi'
    )
  }

  lines.push(buildRemoteRegistryRebuildSnippet(), 'cat "$final_dir/asset.json"')
  return lines.join('\n')
}

export async function commitRemoteSharedAsset(
  session: RemoteSshSession,
  input: CommitRemoteSharedAssetInput
): Promise<RemoteSharedAssetHit> {
  const command = buildCommitRemoteSharedAssetCommand(input)
  const result = await session.exec(command)
  if (result.code !== 0) {
    throw new Error(
      `Failed to commit remote shared asset ${input.record.assetId}: ${result.stderr || `exit ${result.code}`}`
    )
  }
  const parsed = parseSharedAssetRecord(JSON.parse(result.stdout))
  if (!parsed) throw new Error('Remote commit returned invalid asset.json payload')
  const assetDir = remoteAssetDir(input.writableRoot, parsed.kind, parsed.fingerprint)
  const payloadDir = posix.join(assetDir, 'payload')
  return {
    record: parsed,
    assetDir,
    payloadPath: resolveRemotePayloadPath(payloadDir, parsed.payloadRelativePath)
  }
}

export function buildLinkRemoteOutputCommand(
  targetRemotePath: string,
  assetPayloadRemotePath: string
): string {
  const target = assertRemotePosixPath(targetRemotePath, 'targetRemotePath')
  const payload = assertRemotePosixPath(assetPayloadRemotePath, 'assetPayloadRemotePath')
  return [
    'set -eu',
    `target=${shellQuote(target)}`,
    `payload=${shellQuote(payload)}`,
    'if [ ! -e "$payload" ]; then echo "shared asset payload missing: $payload" >&2; exit 2; fi',
    'if [ "$target" = "$payload" ] || [ "$target" -ef "$payload" ]; then exit 0; fi',
    'mkdir -p "$(dirname "$target")"',
    'rm -rf "$target"',
    'ln -s "$payload" "$target"'
  ].join('\n')
}

export async function linkRemoteOutputToSharedAsset(
  session: RemoteSshSession,
  targetRemotePath: string,
  assetPayloadRemotePath: string
): Promise<void> {
  const result = await session.exec(
    buildLinkRemoteOutputCommand(targetRemotePath, assetPayloadRemotePath)
  )
  if (result.code !== 0) {
    throw new Error(
      `Failed to link remote output to shared asset: ${result.stderr || `exit ${result.code}`}`
    )
  }
}

export function buildFingerprintRemoteInputCommand(remotePath: string): string {
  const target = assertRemotePosixPath(remotePath, 'remotePath')
  return [
    'set -eu',
    `p=${shellQuote(target)}`,
    'if [ ! -e "$p" ]; then exit 3; fi',
    "hash_stdin() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | awk '{print $1}'; else shasum -a 256 | awk '{print $1}'; fi; }",
    'real=$(realpath "$p" 2>/dev/null || readlink -f "$p" 2>/dev/null || printf \'%s\' "$p")',
    'printf \'REALPATH:%s\\n\' "$real"',
    'if [ -f "$p" ]; then',
    '  size=$(stat -L -c "%s" "$p" 2>/dev/null || stat -L -f "%z" "$p")',
    '  if [ "$size" -le 67108864 ]; then',
    '    h=$(hash_stdin < "$p")',
    '    printf \'file:%s:%s\\n\' "$size" "$h"',
    '  else',
    '    mid=$(( (size - 1048576) / 2 ))',
    '    tail_off=$(( size - 1048576 ))',
    '    h=$( { printf \'%s\\n\' "$size"; dd if="$p" bs=1048576 count=1 2>/dev/null; dd if="$p" bs=1048576 skip=$(( mid / 1048576 )) count=1 2>/dev/null; dd if="$p" bs=1048576 skip=$(( tail_off / 1048576 )) count=1 2>/dev/null; } | hash_stdin )',
    '    printf \'file-sampled:%s:%s\\n\' "$size" "$h"',
    '  fi',
    'elif [ -d "$p" ]; then',
    '  h=$(LC_ALL=C ls -laL "$p" | hash_stdin)',
    '  printf \'dir:%s\\n\' "$h"',
    'fi'
  ].join('\n')
}

export async function fingerprintRemoteInputPath(
  session: RemoteSshSession,
  remotePath: string,
  assetsRoot?: string
): Promise<InputFingerprintResult> {
  if (assetsRoot) {
    const assetId = resolveUpstreamAssetIdFromPath(remotePath, assetsRoot, { posixMode: true })
    if (assetId) return { token: `asset:${assetId}`, upstreamAssetId: assetId }
  }
  const result = await session.exec(buildFingerprintRemoteInputCommand(remotePath))
  if (result.code !== 0) return { token: remotePath }
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const realLine = lines.find((line) => line.startsWith('REALPATH:'))
  if (assetsRoot && realLine) {
    const realPath = realLine.slice('REALPATH:'.length)
    const assetId = resolveUpstreamAssetIdFromPath(realPath, assetsRoot, { posixMode: true })
    if (assetId) return { token: `asset:${assetId}`, upstreamAssetId: assetId }
  }
  const token = lines.find((line) => !line.startsWith('REALPATH:'))
  return token ? { token } : { token: remotePath }
}

export function buildDeleteRemoteSharedAssetCommand(
  writableRoot: string,
  kind: string,
  fingerprint: string,
  txId?: string
): string {
  const root = assertRemotePosixPath(writableRoot, 'writableRoot')
  const checkedKind = assertValidAssetKind(kind)
  const checkedFp = assertValidAssetFingerprint(fingerprint)
  const assetDir = remoteAssetDir(root, checkedKind, checkedFp)
  const safeTxId = (txId ?? randomUUID()).replace(/[^a-zA-Z0-9._-]/g, '_')

  return [
    'set -eu',
    `root=${shellQuote(root)}`,
    `asset_dir=${shellQuote(assetDir)}`,
    `tx_id=${shellQuote(safeTxId)}`,
    `lock_dir="$root/.locks/${checkedFp}.lock"`,
    'if [ ! -d "$asset_dir" ]; then exit 3; fi',
    'mkdir -p "$root/.locks"',
    'lock_acquired=0',
    'cleanup() {',
    '  if [ "$lock_acquired" = "1" ]; then rm -rf "$lock_dir" 2>/dev/null || true; fi',
    '}',
    'trap cleanup EXIT INT TERM',
    'if mkdir "$lock_dir" 2>/dev/null; then',
    '  lock_acquired=1',
    '  printf \'%s\\n\' "$$" > "$lock_dir/pid"',
    'elif [ -d "$lock_dir" ] && [ -n "$(find "$lock_dir" -maxdepth 0 -mmin +360 2>/dev/null)" ]; then',
    '  stale_dir="$root/.locks/.stale-$tx_id"',
    '  if mv "$lock_dir" "$stale_dir" 2>/dev/null; then rm -rf "$stale_dir" 2>/dev/null || true; fi',
    '  if mkdir "$lock_dir" 2>/dev/null; then',
    '    lock_acquired=1',
    '    printf \'%s\\n\' "$$" > "$lock_dir/pid"',
    '  else',
    '    echo "asset lock busy: $lock_dir" >&2; exit 11',
    '  fi',
    'else',
    '  echo "asset lock busy: $lock_dir" >&2; exit 11',
    'fi',
    'if [ ! -d "$asset_dir" ]; then exit 3; fi',
    'chmod -R u+w "$asset_dir" 2>/dev/null || true',
    'rm -rf "$asset_dir"',
    buildRemoteRegistryRebuildSnippet()
  ].join('\n')
}

export async function deleteRemoteSharedAsset(
  session: RemoteSshSession,
  writableRoot: string,
  kind: string,
  fingerprint: string
): Promise<boolean> {
  const command = buildDeleteRemoteSharedAssetCommand(writableRoot, kind, fingerprint)
  const result = await session.exec(command)
  if (result.code === 0) return true
  if (result.code === 3) return false
  if (result.code === 11) {
    throw new Error('Asset is currently being built and cannot be deleted')
  }
  throw new Error(
    `Failed to delete remote shared asset ${kind}/${fingerprint}: ${result.stderr.trim() || `exit ${result.code}`}`
  )
}
