import { posix } from 'node:path'

import type {
  PresentedFilesBatchResult,
  PresentedFileRejection
} from '../../../shared/presentedFileTypes'
import { remoteWorkspaceUri } from '../../../shared/remoteWorkspacePath'
import {
  RemoteProjectRootChangedError,
  resolveRemoteWorkspaceCandidatePath,
  resolveRemoteWorkspaceHostBinding,
  validRemoteAbsolutePath,
  type RemoteWorkspaceBoundaryDependencies
} from '../remote-workspace-boundary'
import { isRemotePathInside } from '../remote-path-containment'
import { shellQuote, type RemoteSshSession } from '../wrappers/remote-ssh-session'
import { parsePresentedFileDeclarations } from './presented-file-declarations'

type Identity = { sessionId: string; projectId: string }
type Candidate = {
  path: string
  relativePath: string
  viaAlias: boolean
  description?: string
}

export interface RemotePresentFilesDependencies extends RemoteWorkspaceBoundaryDependencies {
  signal?: AbortSignal
  requireModifiedSinceMsByPath?: ReadonlyMap<string, number>
}

// One fixed command checks the saved project root, then only the declared paths.
// Base64 arguments preserve exact UTF-8 filenames without shell interpolation and
// keep even a full batch of long, quote-heavy paths below Linux's argv limit.
const INSPECT_SCRIPT = `
use strict; use warnings;
use Cwd qw(realpath getcwd);
use File::Basename qw(dirname basename);
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK S_IFMT S_IFREG);
use MIME::Base64 qw(decode_base64);
my ($remote, $root, $alias, @paths) = map { decode_base64($_) } @ARGV;
sub root_ok { return chdir($remote) && (getcwd() // '') eq $root; }
sub project_path { my ($base, $rel) = @_; return ($base eq '/' ? '' : $base) . '/' . $rel; }
root_ok() or exit 30;
my $now = time();
for my $entry (@paths) {
  my $via = substr($entry, 0, 1, '');
  my ($mode, $rel) = split(/:/, $entry, 2);
  my $max_age;
  if ($mode eq 'N') { $max_age = undef; }
  elsif ($mode =~ /^M(\\d+)$/) { $max_age = int($1); }
  else { print "unmodified\\n"; next; }
  my $candidate = project_path($via eq 'A' ? $alias : $root, $rel);
  my $expected = project_path($root, $rel);
  my $real = realpath($candidate);
  if (!defined($real)) { print "missing\\n"; next; }
  if ($real ne $expected) { print "unsafe\\n"; next; }
  my $parent = dirname($expected);
  if (!chdir($parent) || (getcwd() // '') ne $parent) { print "unsafe\\n"; next; }
  my $name = basename($expected);
  my @before = lstat($name);
  if (!@before || ($before[2] & S_IFMT) != S_IFREG) { print "not_regular\\n"; next; }
  my $fh;
  if (!sysopen($fh, $name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) { print "unavailable\\n"; next; }
  my @info = stat($fh);
  close($fh);
  if (!@info || ($info[2] & S_IFMT) != S_IFREG || $before[0] != $info[0] || $before[1] != $info[1] || (getcwd() // '') ne $parent) { print "unsafe\\n"; next; }
  if (defined($max_age) && $info[9] < ($now - $max_age)) { print "unmodified\\n"; next; }
  print "ok\\t", $info[7], "\\n";
}
root_ok() or exit 30;
`

const REJECTION_REASONS = {
  missing: 'File does not exist or cannot be resolved',
  unsafe: 'File must be a regular non-symlink inside the current workspace',
  not_regular: 'Not a regular file',
  unavailable: 'File metadata is unavailable',
  unmodified: 'File was not modified during this run'
} as const

function encodeArgument(value: string): string {
  return shellQuote(Buffer.from(value, 'utf8').toString('base64'))
}

function buildInspectCommand(params: {
  remoteRoot: string
  canonicalRoot: string
  aliasRoot: string
  candidates: readonly Candidate[]
  requireModifiedSinceMsByPath?: ReadonlyMap<string, number>
  nowMs?: number
}): string {
  const {
    remoteRoot,
    canonicalRoot,
    aliasRoot,
    candidates,
    requireModifiedSinceMsByPath,
    nowMs = Date.now()
  } = params
  return [
    'perl -e',
    shellQuote(INSPECT_SCRIPT),
    '--',
    ...[remoteRoot, canonicalRoot, aliasRoot].map(encodeArgument),
    ...candidates.map(({ viaAlias, relativePath, path }) => {
      const sinceMs = requireModifiedSinceMsByPath?.get(path)
      let mode = 'N'
      if (sinceMs !== undefined) {
        const valid = Number.isFinite(sinceMs) && sinceMs > 0 && Number.isFinite(nowMs)
        mode = valid ? `M${Math.ceil(Math.max(0, (nowMs - sinceMs) / 1000)) + 2}` : 'X'
      }
      return encodeArgument(`${viaAlias ? 'A' : 'C'}${mode}:${relativePath}`)
    })
  ].join(' ')
}

function collectCandidates(
  requested: ReturnType<typeof parsePresentedFileDeclarations>['requested'],
  remoteRoot: string,
  canonicalRoot: string,
  aliasRoot: string,
  rejected: PresentedFileRejection[]
): Candidate[] {
  const candidates: Candidate[] = []
  const seen = new Set<string>()
  for (const item of requested) {
    try {
      const candidate = resolveRemoteWorkspaceCandidatePath(
        item.path,
        remoteRoot,
        canonicalRoot,
        'existing'
      )
      const viaAlias = isRemotePathInside(aliasRoot, candidate)
      const relativePath = posix.relative(viaAlias ? aliasRoot : canonicalRoot, candidate)
      const expected = posix.join(canonicalRoot, relativePath)
      if (!relativePath || item.path.endsWith('/') || item.path.endsWith('/.')) {
        throw new Error('Not a regular file')
      }
      if (!validRemoteAbsolutePath(expected) || !isRemotePathInside(canonicalRoot, expected)) {
        throw new Error('Presented file path must stay inside the remote workspace')
      }
      // Deduplicate equivalent declarations with the same lexical source. An alias
      // and its canonical path are checked independently, then deduplicated on success.
      if (seen.has(candidate)) throw new Error('Duplicate file declaration')
      seen.add(candidate)
      candidates.push({ ...item, relativePath, viaAlias })
    } catch (error) {
      rejected.push({
        path: item.path,
        reason: error instanceof Error ? error.message : 'Invalid file path'
      })
    }
  }
  return candidates
}

async function inspectBatch(
  session: RemoteSshSession,
  command: string,
  count: number,
  signal?: AbortSignal
): Promise<Array<number | string>> {
  if (!session.execBounded) throw new Error('Remote file metadata backend is unavailable')
  const result = await session.execBounded(command, {
    timeoutMs: 30_000,
    maxOutputBytes: 1024,
    signal
  })
  signal?.throwIfAborted()
  if (result.stdoutTruncated || result.stderrTruncated || result.signal !== null) {
    throw new Error('Remote file metadata inspection was interrupted')
  }
  if (result.code === 30) throw new RemoteProjectRootChangedError()
  if (result.code !== 0) throw new Error('Remote file metadata inspection failed')
  const lines = result.stdout.split('\n')
  if (lines.pop() !== '' || lines.length !== count)
    throw new Error('Invalid remote file metadata response')
  return lines.map((line) => {
    const match = /^ok\t(0|[1-9]\d*)$/.exec(line)
    if (match) {
      const bytes = Number(match[1])
      if (Number.isSafeInteger(bytes)) return bytes
    }
    if (Object.hasOwn(REJECTION_REASONS, line)) {
      return REJECTION_REASONS[line as keyof typeof REJECTION_REASONS]
    }
    throw new Error('Invalid remote file metadata response')
  })
}

function verifiedFiles(
  candidates: readonly Candidate[],
  results: readonly (number | string)[],
  canonicalRoot: string,
  hostAlias: string,
  rejected: PresentedFileRejection[]
): PresentedFilesBatchResult {
  const files: PresentedFilesBatchResult['files'] = []
  const seen = new Set<string>()
  for (const [index, item] of candidates.entries()) {
    const result = results[index]
    if (typeof result === 'string') {
      rejected.push({ path: item.path, reason: result })
      continue
    }
    if (seen.has(item.relativePath)) {
      rejected.push({ path: item.path, reason: 'Duplicate file declaration' })
      continue
    }
    seen.add(item.relativePath)
    files.push({
      path: remoteWorkspaceUri(hostAlias, posix.join(canonicalRoot, item.relativePath)),
      displayPath: item.relativePath,
      bytes: result,
      ...(item.description ? { description: item.description } : {})
    })
  }
  return { files, rejected }
}

export async function validateRemotePresentedFiles(
  identity: Identity,
  value: unknown,
  dependencies: RemotePresentFilesDependencies = {}
): Promise<PresentedFilesBatchResult> {
  const { requested, rejected } = parsePresentedFileDeclarations(value)
  if (!requested.length) return { files: [], rejected }
  const signal = dependencies.signal
  signal?.throwIfAborted()
  const binding = resolveRemoteWorkspaceHostBinding(identity, dependencies)
  const { remoteRoot, canonicalRoot, hostAlias } = binding
  const assertCurrent = (): void => {
    signal?.throwIfAborted()
    if (resolveRemoteWorkspaceHostBinding(identity, dependencies).cacheKey !== binding.cacheKey) {
      throw new Error('The SSH project binding changed')
    }
  }
  if (!validRemoteAbsolutePath(remoteRoot) || !validRemoteAbsolutePath(canonicalRoot)) {
    throw new Error('Invalid remote project root')
  }
  const aliasRoot = posix.normalize(remoteRoot).replace(/\/+$/, '') || '/'
  const candidates = collectCandidates(requested, remoteRoot, canonicalRoot, aliasRoot, rejected)
  if (!candidates.length) return { files: [], rejected }
  const session = dependencies.connectHost
    ? await dependencies.connectHost({
        ...identity,
        execTimeoutMs: dependencies.execTimeoutMs ?? 30_000,
        expectedBindingKey: binding.cacheKey
      })
    : await binding.config.connect()
  let results: Array<number | string>
  try {
    dependencies.onConnected?.(session)
    assertCurrent()
    // Build the command after SSH acquisition so mtime age budgets reflect
    // post-connect wall-clock time rather than SSH handshake latency.
    const command = buildInspectCommand({
      remoteRoot,
      canonicalRoot,
      aliasRoot,
      candidates,
      requireModifiedSinceMsByPath: dependencies.requireModifiedSinceMsByPath
    })
    results = await inspectBatch(session, command, candidates.length, signal)
  } finally {
    await session.close()
  }
  assertCurrent()
  return verifiedFiles(candidates, results, canonicalRoot, hostAlias, rejected)
}
