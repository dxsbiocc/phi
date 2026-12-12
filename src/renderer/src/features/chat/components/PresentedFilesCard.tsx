import { chatCopy } from '../lib/chatCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, ButtonBase, Typography } from '@mui/material'
import { GoChevronRight } from 'react-icons/go'

import { fileIconForPath } from '../../../icons'
import type { PresentedFilesItem } from '../../../types'
import { formatBytes } from '../../../lib/toolOutputPresentation'
import { usePresentedFileOpen } from '../hooks/usePresentedFileOpen'

const ARTIFACT_KIND_LABELS: Record<string, string> = {
  get figure() {
    return chatCopy.figure
  },
  get table() {
    return chatCopy.table
  },
  get structure() {
    return chatCopy.structure
  },
  get molecule() {
    return chatCopy.molecule
  },
  get network() {
    return chatCopy.network
  },
  get report() {
    return chatCopy.report
  }
}

function artifactKindLabel(kind: string): string {
  return ARTIFACT_KIND_LABELS[kind] ?? kind
}

export function PresentedFilesCard({
  item,
  onOpenFile
}: {
  item: PresentedFilesItem
  onOpenFile?: (path: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const { openFile, errorFor } = usePresentedFileOpen(onOpenFile)
  return (
    <Box
      role="region"
      aria-label={chatCopy.deliveredFiles}
      sx={{
        my: 0.75,
        minWidth: 0,
        maxWidth: '100%',
        color: 'text.primary',
        '@container phi-chat (max-width: 560px)': { my: 0.5 }
      }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 0.75,
          mb: 0.75,
          '@container phi-chat (max-width: 560px)': { mb: 0.5 }
        }}
      >
        <Typography
          variant="subtitle2"
          sx={{
            fontWeight: 700,
            '@container phi-chat (max-width: 560px)': { fontSize: '0.78rem' }
          }}
        >
          {chatCopy.deliveredFiles}
        </Typography>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {chatCopy.deliveredFileCount(item.files.length)}
        </Typography>
      </Box>
      <Box
        sx={{
          display: 'grid',
          gap: 0.75,
          minWidth: 0,
          '@container phi-chat (max-width: 560px)': { gap: 0.5 }
        }}
      >
        {item.files.map((file) => {
          const icon = fileIconForPath(file.path)
          const FileIcon = icon.Icon
          const openError = errorFor(file.path)
          return (
            <ButtonBase
              key={file.path}
              type="button"
              data-phi-presented-file-row="true"
              aria-label={chatCopy.previewDeliveredFileValue(file.displayPath)}
              title={file.description ? `${file.path}\n${file.description}` : file.path}
              disabled={!onOpenFile}
              onClick={onOpenFile ? () => void openFile(file) : undefined}
              sx={{
                width: '100%',
                minHeight: 56,
                minWidth: 0,
                px: 1.25,
                py: 0.875,
                display: 'flex',
                alignItems: 'center',
                gap: 1.25,
                textAlign: 'left',
                color: 'text.primary',
                border: 1,
                borderColor: openError ? 'error.main' : 'divider',
                borderRadius: 1.75,
                bgcolor: 'background.paper',
                transition: 'border-color 150ms, background-color 150ms',
                '@container phi-chat (max-width: 560px)': {
                  minHeight: 44,
                  px: 0.75,
                  py: 0.5,
                  gap: 0.75,
                  borderRadius: 1.25
                },
                ...(onOpenFile
                  ? {
                      '&:hover': { borderColor: 'primary.main', bgcolor: 'action.hover' },
                      '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
                    }
                  : {})
              }}
            >
              <Box
                sx={{
                  width: 36,
                  height: 36,
                  flexShrink: 0,
                  borderRadius: 1.25,
                  bgcolor: 'action.hover',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  '@container phi-chat (max-width: 560px)': {
                    width: 28,
                    height: 28,
                    borderRadius: 0.75
                  }
                }}
              >
                <FileIcon
                  sx={{
                    color: icon.color,
                    fontSize: 22,
                    '@container phi-chat (max-width: 560px)': { fontSize: 18 }
                  }}
                />
              </Box>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography
                  noWrap
                  variant="body2"
                  sx={{
                    fontWeight: 600,
                    lineHeight: 1.3,
                    color: 'text.primary',
                    '@container phi-chat (max-width: 560px)': { fontSize: '0.76rem' }
                  }}
                >
                  {file.displayPath}
                </Typography>
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5,
                    minWidth: 0,
                    mt: 0.125,
                    '@container phi-chat (max-width: 560px)': { gap: 0.5, mt: 0 }
                  }}
                >
                  {file.artifact?.kind ? (
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{
                        flexShrink: 0,
                        color: 'text.secondary',
                        fontSize: '0.65rem',
                        '@container phi-chat (max-width: 560px)': { fontSize: '0.6rem' }
                      }}
                    >
                      {artifactKindLabel(file.artifact.kind)}
                    </Typography>
                  ) : null}
                  {file.description && (
                    <Typography
                      variant="caption"
                      noWrap
                      sx={{
                        minWidth: 0,
                        lineHeight: 1.35,
                        color: 'text.secondary',
                        '@container phi-chat (max-width: 560px)': { display: 'none' }
                      }}
                    >
                      {file.description}
                    </Typography>
                  )}
                  <Typography
                    variant="caption"
                    sx={{
                      flexShrink: 0,
                      whiteSpace: 'nowrap',
                      lineHeight: 1.35,
                      color: 'text.secondary',
                      '@container phi-chat (max-width: 560px)': { fontSize: '0.68rem' }
                    }}
                  >
                    <Box
                      component="span"
                      sx={{ '@container phi-chat (max-width: 560px)': { display: 'none' } }}
                    >
                      {file.description ? '· ' : ''}
                    </Box>
                    {formatBytes(file.bytes)}
                  </Typography>
                </Box>
                {openError ? (
                  <Typography variant="caption" sx={{ display: 'block', color: 'error.main' }}>
                    {chatCopy.deliveredFileUnavailable}
                    {openError}
                  </Typography>
                ) : null}
              </Box>
              {onOpenFile && (
                <Box
                  component="span"
                  sx={{
                    flexShrink: 0,
                    display: 'inline-flex',
                    opacity: 0.55,
                    '@container phi-chat (max-width: 560px)': { display: 'none' }
                  }}
                >
                  <GoChevronRight aria-hidden="true" size={16} />
                </Box>
              )}
            </ButtonBase>
          )
        })}
      </Box>
      <Typography
        variant="caption"
        noWrap
        title={chatCopy.thisOpensTheCurrentWorkspaceFileItsContentsMayHave}
        sx={{
          display: 'block',
          mt: 0.75,
          color: 'text.secondary',
          '@container phi-chat (max-width: 560px)': { mt: 0.5, fontSize: '0.67rem' }
        }}
      >
        {chatCopy.thisOpensTheCurrentWorkspaceFileItsContentsMayHave}
      </Typography>
    </Box>
  )
}
