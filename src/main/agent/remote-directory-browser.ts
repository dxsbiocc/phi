import { posix } from 'node:path'

import type {
  RemoteDirectoryCreateRequest,
  RemoteDirectoryCreateResult,
  RemoteDirectoryListRequest,
  RemoteDirectoryListing
} from '../../shared/remoteDirectoryBrowser'
import { readAppUiLanguage } from './app-settings'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './remote-hosts'
import {
  shellQuote,
  type RemoteConnectionConfig,
  type RemoteSshSession
} from './wrappers/remote-ssh-session'
import { connectSharedSshSession } from './wrappers/shared-ssh-connection'

const PROTOCOL = 'phi-directory-list-v1'
const CREATE_PROTOCOL = 'phi-directory-create-v1'
const MAX_ENTRIES = 1_000
const MAX_PATH_BYTES = 4_096
const MAX_OUTPUT_BYTES = 1024 * 1024
const LIST_TIMEOUT_MS = 15_000

export interface RemoteDirectoryBrowserDependencies {
  agentDir?: string
  sshConfigPath?: string
  connectImpl?: (config: RemoteConnectionConfig) => Promise<RemoteSshSession>
}

function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    posix.isAbsolute(value) &&
    !value.includes('\0') &&
    Buffer.byteLength(value, 'utf-8') <= MAX_PATH_BYTES
  )
}

function isValidHostProfileId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value.trim()) &&
    value === value.trim() &&
    value.length <= 512 &&
    !/[\r\n\0]/.test(value)
  )
}

function isValidDirectoryName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    !/\uFFFD|[\uD800-\uDFFF]/u.test(value) &&
    ![...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) &&
    Buffer.byteLength(value, 'utf-8') <= 255
  )
}

function validateRequest(input: unknown): RemoteDirectoryListRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('远程目录请求无效')
  }
  const request = input as Record<string, unknown>
  if (Object.keys(request).some((key) => key !== 'hostProfileId' && key !== 'path')) {
    throw new Error('远程目录请求包含未知字段')
  }
  if (!isValidHostProfileId(request.hostProfileId)) {
    throw new Error('SSH 服务器档案 ID 无效')
  }
  if (!isAbsolutePath(request.path)) throw new Error('远程目录必须是有效的绝对路径')
  return { hostProfileId: request.hostProfileId, path: request.path }
}

function validateCreateRequest(input: unknown): RemoteDirectoryCreateRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('远程新建目录请求无效')
  }
  const request = input as Record<string, unknown>
  if (
    Object.keys(request).some(
      (key) => key !== 'hostProfileId' && key !== 'parentPath' && key !== 'name'
    )
  ) {
    throw new Error('远程新建目录请求包含未知字段')
  }
  if (!isValidHostProfileId(request.hostProfileId)) {
    throw new Error('SSH 服务器档案 ID 无效')
  }
  if (!isAbsolutePath(request.parentPath)) throw new Error('远程父目录必须是有效的绝对路径')
  if (!isValidDirectoryName(request.name)) throw new Error('文件夹名称无效')
  if (Buffer.byteLength(posix.join(request.parentPath, request.name), 'utf-8') > MAX_PATH_BYTES) {
    throw new Error('远程目录路径超出长度限制')
  }
  return {
    hostProfileId: request.hostProfileId,
    parentPath: request.parentPath,
    name: request.name
  }
}

/** Shell quoting and NUL records preserve spaces, quotes, and newlines in directory names. */
export function buildRemoteDirectoryListCommand(path: string): string {
  if (!isAbsolutePath(path)) throw new Error('远程目录必须是有效的绝对路径')
  const script = [
    'set -eu',
    'export LC_ALL=C',
    `cd -P -- ${shellQuote(path)}`,
    '[ -r . ] && [ -x . ] || exit 20',
    `printf '%s\\0%s\\0' ${shellQuote(PROTOCOL)} "$PWD"`,
    'count=0',
    'truncated=0',
    'for entry in ./* ./.[!.]* ./..?*; do',
    '  [ -d "$entry" ] || continue',
    `  if [ "$count" -ge ${MAX_ENTRIES} ]; then truncated=1; break; fi`,
    '  printf \'%s\\0\' "${entry#./}"',
    '  count=$((count + 1))',
    'done',
    'printf \'\\0%s\\0\' "$truncated"'
  ].join('\n')
  return `bash -c ${shellQuote(script)}`
}

function parseListing(stdout: string, hostProfileId: string): RemoteDirectoryListing {
  if (stdout.includes('\uFFFD')) throw new Error('远程目录列表格式无效')
  if (Buffer.byteLength(stdout, 'utf-8') > MAX_OUTPUT_BYTES) {
    throw new Error('远程目录列表超出大小限制')
  }
  const records = stdout.split('\0')
  const path = records[1]
  const end = records.length - 1
  const truncated = records[end - 1]
  if (
    records.length < 5 ||
    records[0] !== PROTOCOL ||
    records[end] !== '' ||
    records[end - 2] !== '' ||
    (truncated !== '0' && truncated !== '1') ||
    !isAbsolutePath(path) ||
    posix.normalize(path) !== path
  ) {
    throw new Error('远程目录列表格式无效')
  }
  const names = records.slice(2, end - 2)
  if (
    names.length > MAX_ENTRIES ||
    new Set(names).size !== names.length ||
    names.some(
      (name) =>
        !name ||
        name === '.' ||
        name === '..' ||
        name.includes('/') ||
        Buffer.byteLength(name, 'utf-8') > 255
    )
  ) {
    throw new Error('远程目录列表格式无效')
  }
  return {
    hostProfileId,
    path,
    directories: names
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({ name, path: posix.join(path, name) })),
    truncated: truncated === '1'
  }
}

/** Resolves only saved/discovered SSH profiles; never falls back to local filesystem access. */
export async function listRemoteProjectDirectories(
  input: unknown,
  dependencies: RemoteDirectoryBrowserDependencies = {}
): Promise<RemoteDirectoryListing> {
  const request = validateRequest(input)
  const profile = getRemoteHostProfile(
    request.hostProfileId,
    dependencies.agentDir,
    dependencies.sshConfigPath
  )
  if (!profile) throw new Error('SSH 服务器档案不存在或不可用')
  const config: RemoteConnectionConfig = {
    ...remoteConnectionConfigForProfile(profile),
    readyTimeoutMs: 15_000,
    execTimeoutMs: LIST_TIMEOUT_MS
  }
  const session = dependencies.connectImpl
    ? await dependencies.connectImpl(config)
    : await connectSharedSshSession(config, undefined, { allowCommandOverflow: true })
  try {
    const command = buildRemoteDirectoryListCommand(request.path)
    const result = session.execBounded
      ? await session.execBounded(command, {
          timeoutMs: LIST_TIMEOUT_MS,
          maxOutputBytes: MAX_OUTPUT_BYTES
        })
      : await session.exec(command)
    if (
      ('stdoutTruncated' in result && result.stdoutTruncated) ||
      ('stderrTruncated' in result && result.stderrTruncated)
    ) {
      throw new Error('远程目录列表超出大小限制')
    }
    if (result.code !== 0) throw new Error('无法读取远程目录，请检查目录路径和访问权限')
    return parseListing(result.stdout, request.hostProfileId)
  } finally {
    await session.close()
  }
}

export function buildRemoteDirectoryCreateCommand(parentPath: string, name: string): string {
  if (!isAbsolutePath(parentPath)) throw new Error('远程父目录必须是有效的绝对路径')
  if (!isValidDirectoryName(name)) throw new Error('文件夹名称无效')
  const script = [
    'set -eu',
    'export LC_ALL=C',
    `cd -P -- ${shellQuote(parentPath)} || exit 21`,
    '[ -w . ] && [ -x . ] || exit 22',
    'parent="$PWD"',
    `name=${shellQuote(name)}`,
    '[ ! -e "$name" ] && [ ! -L "$name" ] || exit 23',
    'mkdir -- "$name" || exit 24',
    'cd -P -- "$name" || exit 24',
    `printf '%s\\0%s\\0%s\\0' ${shellQuote(CREATE_PROTOCOL)} "$parent" "$PWD"`
  ].join('\n')
  return `bash -c ${shellQuote(script)}`
}

function parseCreateResult(
  stdout: string,
  hostProfileId: string,
  expectedName: string
): RemoteDirectoryCreateResult {
  if (stdout.includes('\uFFFD')) throw new Error('远程新建目录响应格式无效')
  if (Buffer.byteLength(stdout, 'utf-8') > MAX_OUTPUT_BYTES) {
    throw new Error('远程新建目录响应超出大小限制')
  }
  const records = stdout.split('\0')
  const parentPath = records[1]
  const createdPath = records[2]
  if (
    records.length !== 4 ||
    records[0] !== CREATE_PROTOCOL ||
    records[3] !== '' ||
    !isAbsolutePath(parentPath) ||
    !isAbsolutePath(createdPath) ||
    posix.normalize(parentPath) !== parentPath ||
    posix.normalize(createdPath) !== createdPath ||
    posix.join(parentPath, expectedName) !== createdPath
  ) {
    throw new Error('远程新建目录响应格式无效')
  }
  return {
    hostProfileId,
    parentPath,
    path: createdPath,
    name: expectedName
  }
}

function createDirectoryErrorMessage(code: number | null, isZh: boolean): string {
  if (code === 21) {
    return isZh
      ? '父目录不存在或无法访问。'
      : 'Parent directory was not found or cannot be accessed.'
  }
  if (code === 22) {
    return isZh
      ? '当前账号没有在此目录新建文件夹的权限。'
      : 'You do not have permission to create folders in this directory.'
  }
  if (code === 23) {
    return isZh ? '同名文件或文件夹已存在。' : 'A file or folder with this name already exists.'
  }
  return isZh
    ? '无法在服务器上新建文件夹，请检查路径权限后重试。'
    : 'Unable to create folder on server. Check permissions and try again.'
}

/** Creates a single child directory on the SSH host without following or overwriting existing entries. */
export async function createRemoteProjectDirectory(
  input: unknown,
  dependencies: RemoteDirectoryBrowserDependencies = {}
): Promise<RemoteDirectoryCreateResult> {
  const request = validateCreateRequest(input)
  const isZh = readAppUiLanguage(undefined, dependencies.agentDir) === 'zh-CN'
  const profile = getRemoteHostProfile(
    request.hostProfileId,
    dependencies.agentDir,
    dependencies.sshConfigPath
  )
  if (!profile) {
    throw new Error(
      isZh ? 'SSH 服务器档案不存在或不可用' : 'SSH server profile was not found or is unavailable.'
    )
  }
  const config: RemoteConnectionConfig = {
    ...remoteConnectionConfigForProfile(profile),
    readyTimeoutMs: 15_000,
    execTimeoutMs: LIST_TIMEOUT_MS
  }
  const session = dependencies.connectImpl
    ? await dependencies.connectImpl(config)
    : await connectSharedSshSession(config, undefined, { allowCommandOverflow: true })
  try {
    const command = buildRemoteDirectoryCreateCommand(request.parentPath, request.name)
    const result = session.execBounded
      ? await session.execBounded(command, {
          timeoutMs: LIST_TIMEOUT_MS,
          maxOutputBytes: MAX_OUTPUT_BYTES
        })
      : await session.exec(command)
    if (
      ('stdoutTruncated' in result && result.stdoutTruncated) ||
      ('stderrTruncated' in result && result.stderrTruncated)
    ) {
      throw new Error('远程新建目录响应超出大小限制')
    }
    if (result.code !== 0) {
      throw new Error(createDirectoryErrorMessage(result.code, isZh))
    }
    return parseCreateResult(result.stdout, request.hostProfileId, request.name)
  } finally {
    await session.close()
  }
}
