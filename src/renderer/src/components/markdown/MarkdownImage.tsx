import { Box } from '@mui/material'
import { useEffect, useState } from 'react'
import { remotePathWithinProjectUri } from '../../../../shared/remoteWorkspacePath'
import { useUiLanguage } from '../../lib/i18n'
import { canStatLocalPaths } from '../../lib/markdownLocalPathPreview'
import {
  isLocalPathHref,
  localHrefToPath,
  localPathKindForReference,
  matchedRemoteProjectPathReference,
  type LocalPathKind
} from '../../lib/markdownLocalPathReferences'
import {
  useRemoteProjectFileContext,
  type RemoteProjectFileContextValue
} from '../../lib/remoteProjectFileContext'
import type { FilePreview } from '../../types'
import { LocalPathButton } from './LocalPathButton'
import { InlineCodeShell } from './MarkdownColorToken'
import { markdownCopy } from './markdownUiCopy'

function normalizeDirectoryPath(path: string): string {
  return path.replace(/\/+$/, '')
}

function isPathInsideDirectory(path: string, directory: string): boolean {
  const normalizedDirectory = normalizeDirectoryPath(directory)
  if (!normalizedDirectory) return false
  return path === normalizedDirectory || path.startsWith(`${normalizedDirectory}/`)
}

// eslint-disable-next-line react-refresh/only-export-components -- Shared path resolution helper for MarkdownContent and MarkdownImage.
export function renderableLocalPath(
  text: string,
  absolutePath: string,
  cwd: string,
  localPathKinds: ReadonlyMap<string, LocalPathKind>,
  remoteProject?: RemoteProjectFileContextValue | null
): { absolutePath: string; pathKind: LocalPathKind } | null {
  if (remoteProject) {
    return matchedRemoteProjectPathReference(text, absolutePath, cwd, remoteProject, localPathKinds)
  }
  const confirmedKind = localPathKinds.get(absolutePath)
  if (confirmedKind) return { absolutePath, pathKind: confirmedKind }
  if (canStatLocalPaths()) return null
  const pathKind = localPathKindForReference(
    text,
    absolutePath,
    cwd,
    isPathInsideDirectory(absolutePath, cwd)
  )
  return { absolutePath, pathKind }
}

export function MarkdownImage({
  src,
  alt,
  cwd,
  localPathKinds,
  onOpenLocalPath
}: {
  src?: string
  alt?: string
  cwd: string
  localPathKinds: ReadonlyMap<string, LocalPathKind>
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
}): React.JSX.Element | null {
  useUiLanguage()
  const remoteProject = useRemoteProjectFileContext()
  const explicitRemotePath =
    remoteProject && src
      ? remotePathWithinProjectUri(src, remoteProject.hostAlias, remoteProject.canonicalRoot)
      : null
  const localPath = explicitRemotePath ?? localHrefToPath(src, cwd)
  const renderablePath = localPath
    ? renderableLocalPath(src || localPath, localPath, cwd, localPathKinds, remoteProject)
    : null
  const pathKind = renderablePath?.pathKind ?? null
  const [previewState, setPreviewState] = useState<{ path: string; preview: FilePreview } | null>(
    null
  )
  const preview = previewState?.path === localPath ? previewState.preview : null
  const bundledTemplatePreview = Boolean(
    localPath
      ?.replaceAll('\\', '/')
      .match(/\/skills\/omics-visualization\/scripts\/[^/]+\/[^/]+\/preview\.png$/)
  )

  useEffect(() => {
    if (
      remoteProject ||
      !localPath ||
      pathKind !== 'file' ||
      typeof window === 'undefined' ||
      !window.api?.previewFile
    ) {
      return
    }

    let cancelled = false

    window.api
      .previewFile(localPath)
      .then((result) => {
        if (!cancelled) setPreviewState({ path: localPath, preview: result })
      })
      .catch((error) => {
        console.error('Failed to preview markdown image:', error)
      })

    return () => {
      cancelled = true
    }
  }, [localPath, pathKind, remoteProject])

  if (remoteProject) {
    return renderablePath ? (
      <LocalPathButton
        text={alt || src || renderablePath.absolutePath}
        absolutePath={renderablePath.absolutePath}
        pathKind={renderablePath.pathKind}
      />
    ) : (
      <InlineCodeShell>{alt || src || ''}</InlineCodeShell>
    )
  }

  if (!localPath) {
    if (!src) return null
    if (isLocalPathHref(src)) return <InlineCodeShell>{alt || src}</InlineCodeShell>
    return (
      <Box
        component="img"
        src={src}
        alt={alt ?? ''}
        sx={{
          display: 'block',
          maxWidth: '100%',
          maxHeight: 360,
          my: 1,
          borderRadius: 1,
          objectFit: 'contain'
        }}
      />
    )
  }

  if (!pathKind) {
    return <InlineCodeShell>{alt || localPath}</InlineCodeShell>
  }

  const fallback = (
    <LocalPathButton
      text={alt || localPath}
      absolutePath={localPath}
      pathKind={pathKind}
      onOpenLocalPath={onOpenLocalPath}
    />
  )

  return (
    <Box
      component="span"
      data-phi-slot="local-markdown-image"
      data-phi-path={localPath}
      data-phi-example-preview={bundledTemplatePreview || undefined}
      sx={{ display: 'block', my: 1, maxWidth: '100%' }}
    >
      {preview?.kind === 'image' ? (
        <Box
          component="button"
          type="button"
          aria-label={markdownCopy.openFileAt(localPath)}
          onClick={() => {
            if (onOpenLocalPath) {
              onOpenLocalPath(localPath, 'file')
              return
            }

            void window.api.revealPath(localPath).catch((error) => {
              console.error('Failed to reveal markdown image:', error)
            })
          }}
          sx={{
            display: 'block',
            p: 0,
            maxWidth: '100%',
            border: 0,
            bgcolor: 'transparent',
            cursor: 'pointer',
            textAlign: 'left',
            '&:focus-visible': {
              outline: '2px solid',
              outlineColor: 'primary.main',
              outlineOffset: 2
            }
          }}
        >
          <Box
            component="img"
            src={preview.dataUrl}
            alt={alt ?? preview.name}
            sx={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: 360,
              objectFit: 'contain',
              borderRadius: 1,
              border: 1,
              borderColor: 'divider',
              bgcolor: bundledTemplatePreview ? '#fff' : 'background.default'
            }}
          />
        </Box>
      ) : (
        fallback
      )}
    </Box>
  )
}
