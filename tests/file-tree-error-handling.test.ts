import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { readableErrorMessage } from '../src/renderer/src/lib/sessionNotifications'
import { filePreviewCopy } from '../src/renderer/src/features/file-preview/lib/filePreviewUiCopy'
import {
  flattenRootDirectoryRows,
  formatFileTreeErrorMessage,
  type DirectoryLoadState
} from '../src/renderer/src/features/file-preview/lib/fileTreeRows'
import { isRemoteConnectionUnavailable } from '../src/shared/projectLocation'

afterEach(() => setUiLanguage('en'))

test('readableErrorMessage strips Electron IPC prefix for both Error and custom Error subclasses', () => {
  assert.equal(
    readableErrorMessage(
      new Error(
        "Error invoking remote method 'remoteWorkspace:listDirectory': RemoteSshConnectionError: SSH connection failed."
      ),
      'fallback'
    ),
    'SSH connection failed.'
  )
  assert.equal(
    readableErrorMessage(
      new Error("Error invoking remote method 'workspace:listDirectory': Error: Disk full"),
      'fallback'
    ),
    'Disk full'
  )
  assert.equal(
    readableErrorMessage(new Error('RemoteSshConnectionError: Connection timed out'), 'fallback'),
    'Connection timed out'
  )
  assert.equal(
    readableErrorMessage(
      new Error("Error invoking remote method 'workspace:listDirectory': Error:   "),
      'fallback'
    ),
    'fallback'
  )
})

test('formatFileTreeErrorMessage converts raw SSH, auth, permission, and not-found errors into concise localized copy', () => {
  const rawSshIpcError = new Error(
    "Error invoking remote method 'remoteWorkspace:listDirectory': RemoteSshConnectionError: SSH connection failed. Use the same host alias in a terminal to check ~/.ssh/config and the connection status."
  )
  const rawAuthError = new Error(
    "Error invoking remote method 'remoteWorkspace:listDirectory': RemoteSshConnectionError: Authentication failed (publickey)."
  )
  const rawPermissionError = new Error(
    "Error invoking remote method 'workspace:listDirectory': Error: EACCES: permission denied, scandir '/root'"
  )
  const rawNotFoundError = new Error(
    "Error invoking remote method 'workspace:listDirectory': Error: ENOENT: no such file or directory, scandir '/tmp/missing'"
  )
  const rawStackError = new Error(
    "Error invoking remote method 'workspace:listDirectory': InternalError: boom\n    at listDirectory (/app/main.js:42:11)"
  )

  for (const language of ['en', 'zh-CN'] as const) {
    setUiLanguage(language)

    const sshMessage = formatFileTreeErrorMessage(rawSshIpcError)
    assert.equal(sshMessage, filePreviewCopy.directoryConnectionFailed)
    assert.ok(!sshMessage.includes('remoteWorkspace:listDirectory'))
    assert.ok(!sshMessage.includes('RemoteSshConnectionError'))

    assert.equal(formatFileTreeErrorMessage(rawAuthError), filePreviewCopy.directoryAuthFailed)
    assert.equal(
      formatFileTreeErrorMessage(rawPermissionError),
      filePreviewCopy.directoryPermissionDenied
    )
    assert.equal(formatFileTreeErrorMessage(rawNotFoundError), filePreviewCopy.directoryNotFound)
    assert.equal(
      formatFileTreeErrorMessage(
        new Error("EACCES: permission denied, scandir '/Users/alice/ppi_network'")
      ),
      filePreviewCopy.directoryPermissionDenied
    )
    assert.equal(
      formatFileTreeErrorMessage(
        new Error("ENOENT: no such file or directory, scandir '/Users/alice/offline_cache'")
      ),
      filePreviewCopy.directoryNotFound
    )
    assert.equal(
      formatFileTreeErrorMessage(
        new Error(
          "Error invoking remote method 'remoteWorkspace:listDirectory': RemoteSshConnectionError: Host 'gpu' not found in ~/.ssh/config"
        )
      ),
      filePreviewCopy.directoryConnectionFailed
    )
    assert.equal(formatFileTreeErrorMessage(rawStackError), filePreviewCopy.readDirectoryFailed)
    assert.equal(
      formatFileTreeErrorMessage(new Error('Folder is temporarily locked')),
      'Folder is temporarily locked'
    )
  }
})

test('flattenRootDirectoryRows suppresses duplicate root error when remote connection notice is active', () => {
  const rootPath = 'ssh://gpu/home/user/da-19-4'
  const subPath = `${rootPath}/results`
  const directories: Record<string, DirectoryLoadState> = {
    [rootPath]: { status: 'error', message: filePreviewCopy.directoryConnectionFailed }
  }

  assert.deepEqual(
    flattenRootDirectoryRows(rootPath, directories, new Set([rootPath]), '', true),
    []
  )

  const unsuppressed = flattenRootDirectoryRows(rootPath, directories, new Set([rootPath]), '')
  assert.equal(unsuppressed.length, 1)
  assert.equal(unsuppressed[0]?.kind, 'error')

  // Subfolder errors still render when the root listing succeeded.
  const nestedDirectories: Record<string, DirectoryLoadState> = {
    [rootPath]: {
      status: 'ready',
      listing: {
        path: rootPath,
        name: 'da-19-4',
        displayPath: '/home/user/da-19-4',
        rootPath,
        rootLabel: 'da-19-4',
        entries: [
          {
            path: subPath,
            name: 'results',
            displayPath: '/home/user/da-19-4/results',
            kind: 'directory'
          }
        ],
        truncated: false
      }
    },
    [subPath]: { status: 'error', message: filePreviewCopy.directoryPermissionDenied }
  }
  const nestedRows = flattenRootDirectoryRows(
    rootPath,
    nestedDirectories,
    new Set([rootPath, subPath]),
    '',
    true
  )
  assert.equal(nestedRows.length, 2)
  assert.equal(nestedRows[1]?.kind, 'error')
})

test('isRemoteConnectionUnavailable matches failed reachability phases only', () => {
  for (const phase of [
    'offline',
    'authentication_failed',
    'identity_failed',
    'permission_failed',
    'configuration_failed'
  ] as const) {
    assert.equal(isRemoteConnectionUnavailable(phase), true)
  }
  for (const phase of ['reachable', 'connecting', 'unchecked', undefined] as const) {
    assert.equal(isRemoteConnectionUnavailable(phase), false)
  }
})
