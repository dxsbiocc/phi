import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RemoteSshSession, RemoteStdioProcess } from '../remote-ssh-session'
import { shellQuote } from '../remote-ssh-session'
import type { FileTransferCoordinator, TransferEvent } from '../../transfer'
import { hashLocalFile } from '../../transfer/ssh-data-plane-local'
import type { RemoteHelperReadyMarkerIdentity } from '../../remote-helper-marker'

/**
 * Ships the assembled installed wrapper tree (`~/.phi/wrappers/tree`) to the cluster once per
 * version. Wrappers include sources by relative path — a subworkflow reaches
 * `../../../../modules/...` — so the remote needs the same tree layout, not just
 * one component. The tree is content-addressed: an unchanged tree is uploaded once
 * and shared by every run, and a changed one lands beside the old bundle so runs
 * still using it keep working.
 */

// `images` holds shared conda env files and Dockerfiles that modules reference by
// relative path (e.g. `../../../../images/differential-expression-r/environment.yml`).
const BUNDLE_ROOTS = ['modules', 'subworkflows', 'workflows', 'images']
/** Directories that are test fixtures or leftovers of local runs, never part of a runnable wrapper. */
const SKIPPED_DIRS = new Set(['tests', 'work', 'results', '.git', 'node_modules', '__pycache__'])
const SKIPPED_FILES = new Set(['.DS_Store', 'dag.mmd'])
const COMPLETE_MARKER = '.phi-bundle-complete'
const STALE_BUNDLE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
const ORPHAN_TEMP_MAX_AGE_SECONDS = 60 * 60
const LOCK_WAIT_MS = 300_000
const LOCK_POLL_MS = 500
const LOCK_STALE_SECONDS = 60
const LOCK_HEARTBEAT_MS = 10_000
const BUNDLE_COMMAND_TIMEOUT_MS = 180_000

interface BundleManifest {
  version: 1
  hash: string
  files: Array<{ path: string; size: number; sha256: string }>
}

/** Perl is already required by the remote workspace path checks; verify every file on the host. */
const VERIFY_PERL = String.raw`
use strict;
use warnings;
use JSON::PP qw(decode_json);
use Digest::SHA qw(sha256_hex);
use File::Find;
use Fcntl qw(S_IFMT S_IFREG S_IFDIR);
my ($root, $digest, $hash, @scope) = @ARGV;
# With a scope (relative directories), only files under it are read and checked for extras;
# the manifest itself is still verified in full. No scope means the whole bundle.
sub in_scope {
  my ($path) = @_;
  return 1 unless @scope;
  for my $prefix (@scope) { return 1 if $path eq $prefix || index($path, "$prefix/") == 0; }
  return 0;
}
my @root_stat = lstat($root);
exit 10 unless @root_stat;
exit 11 unless ($root_stat[2] & S_IFMT) == S_IFDIR && -r $root && -x $root;
my $marker = "$root/.phi-bundle-complete";
my @marker_stat = lstat($marker);
exit 10 unless @marker_stat;
exit 11 unless ($marker_stat[2] & S_IFMT) == S_IFREG && $marker_stat[7] <= 16777216;
open(my $marker_file, '<:raw', $marker) or exit 12;
local $/;
my $raw = <$marker_file>;
close($marker_file);
exit 11 unless sha256_hex($raw) eq $digest;
my $manifest = eval { decode_json($raw) };
exit 11 if $@ || ref($manifest) ne 'HASH' || $manifest->{version} != 1;
exit 11 unless $manifest->{hash} eq $hash && ref($manifest->{files}) eq 'ARRAY';
my %expected;
my %listed;
for my $file (@{$manifest->{files}}) {
  exit 11 unless ref($file) eq 'HASH';
  my $path = $file->{path};
  exit 11 unless defined($path) && $path ne '' && $path !~ m{^/|(?:^|/)\.\.(?:/|$)|\0};
  exit 11 if $listed{$path}++;
  next unless in_scope($path);
  $expected{$path} = 1;
  my $name = "$root/$path";
  my @st = lstat($name);
  exit 11 unless @st && ($st[2] & S_IFMT) == S_IFREG && $st[7] == $file->{size};
  open(my $content, '<:raw', $name) or exit 12;
  my $sha = Digest::SHA->new(256);
  $sha->addfile($content);
  close($content);
  exit 11 unless $sha->hexdigest eq $file->{sha256};
}
my %seen;
my $bad = 0;
eval { find({ no_chdir => 1, wanted => sub {
  my $name = $File::Find::name;
  return if $name eq $root;
  my $path = substr($name, length($root) + 1);
  return if $path eq '.phi-bundle-complete';
  my ($base) = $path =~ m{([^/]+)$};
  if (defined($base) && ($base eq '.nextflow' || index($base, '.nextflow.') == 0)) {
    $File::Find::prune = 1 if -d $name;
    return;
  }
  my @st = lstat($name);
  if (!@st) { $bad = 1; return; }
  my $kind = $st[2] & S_IFMT;
  if ($kind == S_IFREG) { $seen{$path} = 1; }
  elsif ($kind == S_IFDIR) { $bad = 1 unless -r $name && -x $name; }
  else { $bad = 1; }
}}, @scope ? (grep { -d $_ } map { "$root/$_" } @scope) : ($root)) };
exit 11 if $@ || $bad || keys(%seen) != keys(%expected);
for my $path (keys %expected) { exit 11 unless $seen{$path}; }
exit 0;
`

function isSkipped(
  name: string,
  isDirectory: boolean,
  inFixtures: boolean,
  parentRelDir = ''
): boolean {
  if (inFixtures) return name === '.DS_Store'
  if (name.startsWith('.nextflow')) return true
  if (isDirectory) {
    // Preserve Nextflow config directories such as `workflows/nf-core/quantms/conf/tests`.
    if (
      name === 'tests' &&
      (parentRelDir.endsWith('/conf') || parentRelDir.includes('/conf/'))
    ) {
      return false
    }
    return SKIPPED_DIRS.has(name)
  }
  return SKIPPED_FILES.has(name) || name.endsWith('.log')
}

/** A component's default params can point at its own fixtures (`tests/data/...`); those must ship. */
function usesTestFixtures(root: string, componentRel: string): boolean {
  const params = join(root, componentRel, 'wrapper', 'params.json')
  if (!existsSync(params)) return false
  try {
    return /["'](?:\.\/)?tests\//.test(readFileSync(params, 'utf-8'))
  } catch {
    return false
  }
}

/** Every file that belongs in the bundle, as sorted POSIX paths relative to `root`. */
export function collectBundleFiles(root: string): string[] {
  return collectScopedBundleFiles(root, BUNDLE_ROOTS)
}

/**
 * Collects runnable wrapper files only under the given relative POSIX directory prefixes
 * (e.g. a component's minimal dependency closure from `componentBundleScope`).
 */
export function collectScopedBundleFiles(root: string, roots: readonly string[]): string[] {
  const files = new Set<string>()
  const walk = (relDir: string, filesOnlyBelowData = false): void => {
    let entries
    try {
      entries = readdirSync(join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    if (!filesOnlyBelowData && usesTestFixtures(root, relDir)) walk(`${relDir}/tests/data`, true)
    for (const entry of entries) {
      if (isSkipped(entry.name, entry.isDirectory(), filesOnlyBelowData, relDir)) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(rel, filesOnlyBelowData)
      else if (entry.isFile()) files.add(rel)
    }
  }
  for (const bundleRoot of roots) {
    const normalized = bundleRoot.replace(/^\/+|\/+$/g, '')
    if (!normalized || normalized.split('/').includes('..')) continue
    walk(normalized)
  }
  return [...files].sort()
}

/** 12 hex chars over the file list and contents; timestamps and permissions do not count. */
export function hashBundleFiles(root: string, files: string[]): string {
  return bundleSnapshot(root, files).hash
}

function bundleSnapshot(
  root: string,
  files: string[]
): { hash: string; text: string; digest: string } {
  const identity = createHash('sha256')
  const entries = files.map((path) => {
    if (/[\r\n\0]/.test(path)) throw new Error(`Wrapper 文件名不能包含换行或 NUL: ${path}`)
    const fileHash = createHash('sha256')
    const descriptor = openSync(join(root, path), 'r')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let size = 0
    identity.update(`${path}\0`)
    try {
      for (;;) {
        const bytesRead = readSync(descriptor, buffer, 0, buffer.byteLength, null)
        if (bytesRead === 0) break
        const chunk = buffer.subarray(0, bytesRead)
        identity.update(chunk)
        fileHash.update(chunk)
        size += bytesRead
      }
    } finally {
      closeSync(descriptor)
    }
    identity.update('\0')
    return {
      path,
      size,
      sha256: fileHash.digest('hex')
    }
  })
  const hash = identity.digest('hex').slice(0, 12)
  const manifest: BundleManifest = {
    version: 1,
    hash,
    files: entries
  }
  const text = `${JSON.stringify(manifest)}\n`
  return { hash, text, digest: createHash('sha256').update(text).digest('hex') }
}

type BundleState = 'valid' | 'missing' | 'invalid'

async function verifyRemoteBundle(
  session: RemoteSshSession,
  bundleDir: string,
  hash: string,
  digest: string,
  scope: string[] = []
): Promise<BundleState> {
  const scopeArgs = scope.map((prefix) => ` ${shellQuote(prefix)}`).join('')
  const command = [
    'command -v perl >/dev/null 2>&1 || exit 12',
    `perl -e ${shellQuote(VERIFY_PERL)} -- ${shellQuote(bundleDir)} ${shellQuote(digest)} ${shellQuote(hash)}${scopeArgs}`
  ].join('\n')
  const result = session.execBounded
    ? await session.execBounded(command, {
        timeoutMs: BUNDLE_COMMAND_TIMEOUT_MS,
        maxOutputBytes: 8192
      })
    : await session.exec(command)
  if (result.code === 0) return 'valid'
  if (result.code === 10) return 'missing'
  if (result.code === 11) return 'invalid'
  throw new Error(
    `服务器无法核验 Wrapper bundle: ${(result.stderr || result.stdout).trim() || `退出码 ${result.code}`}`
  )
}

async function checkedExec(
  session: RemoteSshSession,
  command: string,
  action: string,
  timeoutMs?: number
): Promise<void> {
  const result =
    timeoutMs && session.execBounded
      ? await session.execBounded(command, { timeoutMs, maxOutputBytes: 8192 })
      : await session.exec(command)
  if (result.code !== 0) {
    throw new Error(
      `${action}: ${(result.stderr || result.stdout).trim() || `退出码 ${result.code}`}`
    )
  }
}

async function acquireBundleLock(
  session: RemoteSshSession,
  lockDir: string,
  bundleDir: string,
  hash: string,
  digest: string,
  token: string,
  scope: string[]
): Promise<boolean> {
  const deadline = Date.now() + LOCK_WAIT_MS
  const owner = `${lockDir}/owner`
  const command = [
    `if mkdir ${shellQuote(lockDir)} 2>/dev/null; then`,
    `  printf '%s' ${shellQuote(token)} > ${shellQuote(owner)} && exit 0`,
    `  rm -f ${shellQuote(owner)} 2>/dev/null || true`,
    `  rmdir ${shellQuote(lockDir)} 2>/dev/null || true`,
    '  exit 18',
    'fi',
    `test -d ${shellQuote(lockDir)} && exit 17`,
    'exit 18'
  ].join('\n')
  for (;;) {
    const result = await session.exec(command)
    if (result.code === 0) return true
    if (result.code !== 17) {
      throw new Error(`服务器无法取得 Wrapper bundle 上传锁: ${lockDir}`)
    }
    if ((await verifyRemoteBundle(session, bundleDir, hash, digest, scope)) === 'valid')
      return false
    const retired = `${lockDir}.stale-${token}`
    const reclaimed = await session.exec(
      `perl -e ${shellQuote(`my @s = lstat($ARGV[0]); exit(@s && time - $s[9] > ${LOCK_STALE_SECONDS} ? 0 : 1)`)} -- ${shellQuote(lockDir)} && mv ${shellQuote(lockDir)} ${shellQuote(retired)}`
    )
    if (reclaimed.code === 0) {
      await session.exec(`rm -rf ${shellQuote(retired)}`).catch(() => undefined)
      continue
    }
    if (Date.now() >= deadline) {
      throw new Error(`Wrapper bundle 上传锁等待超时，请检查服务器上是否有遗留锁: ${lockDir}`)
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS))
  }
}

async function assertBundleLock(
  session: RemoteSshSession,
  lockDir: string,
  token: string
): Promise<void> {
  await checkedExec(
    session,
    `test "$(cat ${shellQuote(`${lockDir}/owner`)} 2>/dev/null)" = ${shellQuote(token)}`,
    'Wrapper bundle 上传锁已失效'
  )
}

async function releaseBundleLock(
  session: RemoteSshSession,
  lockDir: string,
  token: string
): Promise<void> {
  await session
    .exec(
      `if test "$(cat ${shellQuote(`${lockDir}/owner`)} 2>/dev/null)" = ${shellQuote(token)}; then rm -rf ${shellQuote(lockDir)}; fi`
    )
    .catch(() => undefined)
}

function buildArchive(root: string, files: string[], archivePath: string): Promise<void> {
  const listPath = `${archivePath}.list`
  writeFileSync(listPath, `${files.join('\n')}\n`)
  return new Promise((resolve, reject) => {
    execFile(
      'tar',
      ['-czf', archivePath, '-C', root, '-T', listPath],
      // macOS tar otherwise adds ._ AppleDouble files that would land in the bundle.
      { env: { ...process.env, COPYFILE_DISABLE: '1' } },
      (error, _stdout, stderr) => {
        rmSync(listPath, { force: true })
        if (error) reject(new Error(`打包 wrapper 源码失败: ${stderr || error.message}`))
        else resolve()
      }
    )
  })
}

function ensurePrivateCache(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const metadata = lstatSync(path)
  const owner = typeof process.getuid === 'function' ? process.getuid() : null
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (owner !== null && metadata.uid !== owner)
  ) {
    throw new Error('Wrapper 上传缓存目录不安全')
  }
  chmodSync(path, 0o700)
}

export interface RemoteBundle {
  hash: string
  bundleDir: string
}

const PRUNE_STALE_BUNDLES_PERL = String.raw`
use strict;
use warnings;
use File::Path qw(remove_tree);
my ($bundles_dir, $keep_hash, $max_age, $orphan_age) = @ARGV;
opendir(my $dh, $bundles_dir) or exit 0;
my $now = time;
while (my $entry = readdir($dh)) {
  next if $entry eq '.' || $entry eq '..' || $entry eq $keep_hash;
  my $full = "$bundles_dir/$entry";
  if ($entry =~ /\.(?:corrupt|partial)-/ || $entry =~ /\.archive-[0-9a-f]{12}\.tar\.gz$/) {
    my @st = lstat($full);
    next unless @st && ($now - $st[9]) > $orphan_age;
    if (-d $full && !-l $full) { eval { remove_tree($full) }; }
    else { unlink($full); }
    next;
  }
  next unless $entry =~ /^[0-9a-f]{12}$/ && -d $full && !-l $full;
  next if -e "$full.lock";
  my $marker = "$full/.phi-bundle-complete";
  my @st = lstat(-f $marker ? $marker : $full);
  next unless @st && ($now - $st[9]) > $max_age;
  eval { remove_tree($full) };
}
closedir($dh);
exit 0;
`

async function touchBundleAccess(session: RemoteSshSession, bundleDir: string): Promise<void> {
  await session.exec(`touch ${shellQuote(`${bundleDir}/${COMPLETE_MARKER}`)} 2>/dev/null || true`).catch(() => undefined)
}

async function pruneStaleBundles(
  session: RemoteSshSession,
  bundlesDir: string,
  keepHash: string
): Promise<void> {
  await session
    .exec(
      `perl -e ${shellQuote(PRUNE_STALE_BUNDLES_PERL)} -- ${shellQuote(bundlesDir)} ${shellQuote(keepHash)} ${STALE_BUNDLE_MAX_AGE_SECONDS} ${ORPHAN_TEMP_MAX_AGE_SECONDS} 2>/dev/null || true`
    )
    .catch(() => undefined)
}

export async function ensureRemoteBundle(
  session: RemoteSshSession,
  input: {
    localRoot: string
    workspaceRoot: string
    /**
     * Optional remote shared bundles root (e.g. `/home/user/.phi/wrappers/bundles`).
     * Defaults to `<workspaceRoot>/wrappers/bundles` when omitted.
     */
    bundlesRoot?: string
    /**
     * Directories (relative to the bundle root) whose files this run reads. Only these are
     * re-hashed when checking a bundle, instead of every file: on cluster shared storage a
     * full pass over a few thousand files outlasts any sensible timeout. The manifest is
     * always checked in full, and a fresh upload is checked against the archive digest.
     */
    verifyScope?: string[]
    /**
     * When true and `verifyScope` is non-empty, only files inside `verifyScope` (the minimal
     * dependency closure) are hashed, archived, and synced instead of the entire wrapper tree.
     */
    minimalClosure?: boolean
    signal?: AbortSignal
    transferCoordinator?: FileTransferCoordinator
    transferHostKey?: string
    transferWorkspaceId?: string
    helperConnect?: () => Promise<RemoteStdioProcess>
    helperIdentity?: RemoteHelperReadyMarkerIdentity
    agentDir?: string
    onTransferEvent?: (event: TransferEvent) => void
    transferCacheDir?: string
  }
): Promise<RemoteBundle> {
  const scope = (input.verifyScope ?? []).filter(
    (prefix) => prefix !== '' && !prefix.startsWith('/') && !prefix.split('/').includes('..')
  )
  const files =
    input.minimalClosure && scope.length > 0
      ? collectScopedBundleFiles(input.localRoot, scope)
      : collectBundleFiles(input.localRoot)
  if (files.length === 0) throw new Error(`没有可上传的 wrapper 源码: ${input.localRoot}`)
  const manifest = bundleSnapshot(input.localRoot, files)
  const { hash } = manifest
  const bundlesDir = input.bundlesRoot
    ? input.bundlesRoot.replace(/\/+$/, '')
    : `${input.workspaceRoot.replace(/\/+$/, '')}/wrappers/bundles`
  const bundleDir = `${bundlesDir}/${hash}`
  const bundle = { hash, bundleDir }
  if ((await verifyRemoteBundle(session, bundleDir, hash, manifest.digest, scope)) === 'valid') {
    await touchBundleAccess(session, bundleDir)
    return bundle
  }

  await session.mkdirp(bundlesDir)
  const token = randomUUID()
  const lockDir = `${bundleDir}.lock`
  let ownsLock: boolean
  try {
    ownsLock = await acquireBundleLock(
      session,
      lockDir,
      bundleDir,
      hash,
      manifest.digest,
      token,
      scope
    )
  } catch (error) {
    await releaseBundleLock(session, lockDir, token)
    throw error
  }
  if (!ownsLock) {
    await touchBundleAccess(session, bundleDir)
    return bundle
  }
  let heartbeatBusy = false
  const heartbeat = setInterval(() => {
    if (heartbeatBusy) return
    heartbeatBusy = true
    void session
      .exec(
        `if test "$(cat ${shellQuote(`${lockDir}/owner`)} 2>/dev/null)" = ${shellQuote(token)}; then touch ${shellQuote(lockDir)}; fi`
      )
      .catch(() => undefined)
      .finally(() => {
        heartbeatBusy = false
      })
  }, LOCK_HEARTBEAT_MS)
  heartbeat.unref?.()
  let tmp: string | undefined
  const remoteArchive = `${bundleDir}.archive-${hash}.tar.gz`
  const partial = `${bundleDir}.partial-${token}`
  try {
    if ((await verifyRemoteBundle(session, bundleDir, hash, manifest.digest, scope)) === 'valid') {
      await touchBundleAccess(session, bundleDir)
      return bundle
    }
    const currentSnapshot = bundleSnapshot(input.localRoot, files)
    if (currentSnapshot.hash !== manifest.hash || currentSnapshot.digest !== manifest.digest) {
      throw new Error('Wrapper 源码在上传前发生变化，内容校验失败')
    }
    const cacheDir =
      input.transferCacheDir ??
      (input.agentDir
        ? join(input.agentDir, 'transfers', 'sources', 'bundles')
        : join(tmpdir(), `phi-bundle-transfer-${process.getuid?.() ?? 'user'}`))
    ensurePrivateCache(cacheDir)
    const localArchive = join(cacheDir, `${hash}.tar.gz`)
    if (!existsSync(localArchive)) {
      tmp = mkdtempSync(join(cacheDir, '.build-'))
      const candidate = join(tmp, `${hash}.tar.gz`)
      await buildArchive(input.localRoot, files, candidate)
      try {
        linkSync(candidate, localArchive)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const archiveDigest = await hashLocalFile(
      localArchive,
      8 * 1024 * 1024,
      undefined,
      input.signal
    )
    const transferIdentity = createHash('sha256')
      .update(input.transferHostKey ?? input.workspaceRoot)
      .update('\0')
      .update(bundleDir)
      .update('\0')
      .update(archiveDigest)
      .digest('hex')
    await session.uploadFile(localArchive, remoteArchive, {
      transferId: `bundle-${transferIdentity.slice(0, 40)}`,
      expectedSha256: archiveDigest,
      remoteRoot: bundlesDir,
      canonicalRoot: bundlesDir,
      hostKey: input.transferHostKey ?? `bundle-${transferIdentity.slice(0, 24)}`,
      workspaceId:
        input.transferWorkspaceId ?? createHash('sha256').update(input.workspaceRoot).digest('hex'),
      signal: input.signal,
      coordinator: input.transferCoordinator,
      helperConnect: input.helperConnect,
      helperIdentity: input.helperIdentity,
      agentDir: input.agentDir,
      onEvent: input.onTransferEvent,
      reuseVerifiedDestination: true,
      timeoutMs: BUNDLE_COMMAND_TIMEOUT_MS
    })
    await checkedExec(
      session,
      `test "$(perl -MDigest::SHA -e 'print Digest::SHA->new(256)->addfile($ARGV[0])->hexdigest' ${shellQuote(remoteArchive)})" = ${shellQuote(archiveDigest)}`,
      '上传的 wrapper 源码压缩包校验失败',
      BUNDLE_COMMAND_TIMEOUT_MS
    )
    await checkedExec(
      session,
      [
        'set -e',
        `mkdir ${shellQuote(partial)}`,
        `tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(partial)}`
      ].join('\n'),
      '远程解压 wrapper 源码失败',
      BUNDLE_COMMAND_TIMEOUT_MS
    )
    await session.writeTextFile(`${partial}/${COMPLETE_MARKER}`, manifest.text)
    if ((await verifyRemoteBundle(session, partial, hash, manifest.digest, scope)) !== 'valid') {
      throw new Error('远程 Wrapper bundle 文件清单或内容校验失败')
    }
    await assertBundleLock(session, lockDir, token)
    if ((await verifyRemoteBundle(session, bundleDir, hash, manifest.digest, scope)) === 'valid') {
      await touchBundleAccess(session, bundleDir)
      return bundle
    }
    const corrupt = `${bundleDir}.corrupt-${token}`
    await checkedExec(
      session,
      [
        'set -e',
        `test ! -e ${shellQuote(corrupt)} && test ! -L ${shellQuote(corrupt)}`,
        'moved_old=0',
        `if [ -e ${shellQuote(bundleDir)} ] || [ -L ${shellQuote(bundleDir)} ]; then mv ${shellQuote(bundleDir)} ${shellQuote(corrupt)}; moved_old=1; fi`,
        `if ! mv ${shellQuote(partial)} ${shellQuote(bundleDir)}; then`,
        `  if [ "$moved_old" = "1" ]; then mv ${shellQuote(corrupt)} ${shellQuote(bundleDir)} 2>/dev/null || true; fi`,
        '  exit 1',
        'fi',
        `if [ "$moved_old" = "1" ]; then rm -rf ${shellQuote(corrupt)}; fi`
      ].join('\n'),
      '远程发布 Wrapper bundle 失败'
    )
    if ((await verifyRemoteBundle(session, bundleDir, hash, manifest.digest, scope)) !== 'valid') {
      throw new Error('远程 Wrapper bundle 发布后校验失败')
    }
    // Best-effort cleanup of leftover `.corrupt-*` and >30-day unused bundles.
    await pruneStaleBundles(session, bundlesDir, hash)
  } finally {
    clearInterval(heartbeat)
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    await session
      .exec(`rm -rf ${shellQuote(partial)}; rm -f ${shellQuote(remoteArchive)}`)
      .catch(() => undefined)
    await releaseBundleLock(session, lockDir, token)
  }
  return bundle
}
