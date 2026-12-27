import { Box } from '@mui/material'
import { useContext, useEffect, useState } from 'react'
import { remotePathWithinProjectUri } from '../../../../shared/remoteWorkspacePath'
import { useUiLanguage } from '../../lib/i18n'
import {
  isLocalPathHref,
  localHrefToPath,
  type LocalPathKind
} from '../../lib/markdownLocalPathReferences'
import { useRemoteProjectFileContext } from '../../lib/remoteProjectFileContext'
import type { FilePreview } from '../../types'
import { LocalPathButton } from './LocalPathButton'
import { InlineCodeShell } from './MarkdownColorToken'
import { MarkdownLocalPathKindsContext, renderableLocalPath } from './markdownPathContexts'
import { markdownCopy } from './markdownUiCopy'

const BUNDLED_VIZ_PREVIEW_RE = /\/skills\/omics-visualization\/scripts\/[^/]+\/[^/]+\/preview\.png$/

function LocalMarkdownImagePreview({
  localPath,
  alt,
  pathKind,
  preview,
  onOpenLocalPath
}: {
  localPath: string
  alt?: string
  pathKind: LocalPathKind
  preview: FilePreview | null
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
}): React.JSX.Element {
  const bundledTemplatePreview = BUNDLED_VIZ_PREVIEW_RE.test(localPath.replaceAll('\\', '/'))
  const handleClick = (): void => {
    if (onOpenLocalPath) {
      onOpenLocalPath(localPath, 'file')
      return
    }
    void window.api.revealPath(localPath).catch((error) => {
      console.error('Failed to reveal markdown image:', error)
    })
  }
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
          onClick={handleClick}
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
        <LocalPathButton
          text={alt || localPath}
          absolutePath={localPath}
          pathKind={pathKind}
          onOpenLocalPath={onOpenLocalPath}
        />
      )}
    </Box>
  )
}

export function MarkdownImage({
  src,
  alt,
  cwd,
  localPathKinds: localPathKindsProp,
  onOpenLocalPath
}: {
  src?: string
  alt?: string
  cwd: string
  localPathKinds?: ReadonlyMap<string, LocalPathKind>
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
}): React.JSX.Element | null {
  useUiLanguage()
  const contextLocalPathKinds = useContext(MarkdownLocalPathKindsContext)
  const localPathKinds = localPathKindsProp ?? contextLocalPathKinds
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

  if (!pathKind) return <InlineCodeShell>{alt || localPath}</InlineCodeShell>
  return (
    <LocalMarkdownImagePreview
      localPath={localPath}
      alt={alt}
      pathKind={pathKind}
      preview={preview}
      onOpenLocalPath={onOpenLocalPath}
    />
  )
}
