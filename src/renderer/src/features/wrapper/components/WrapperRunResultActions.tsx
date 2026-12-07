import { useUiLanguage } from '../../../lib/i18n'
import { wrapperCopy } from '../lib/wrapperCopy'
import { IconButton, Tooltip } from '@mui/material'

import type { WrapperRun } from '../../../../../shared/wrapperTypes'
import type { LocalPathKind } from '../../../components/MarkdownContent'
import { PhiIcons } from '../../../icons'
import { resolveLocalPath } from '../../../lib/localPaths'
import { wrapperResultScopeForRun } from '../lib/resultFiles'

const OutputDirIcon = PhiIcons.entity.folder
const RunFilesIcon = PhiIcons.entity.directoryTree

export function WrapperRunResultActions({
  run,
  onOpenLocalPath,
  onOpenRemoteResult
}: {
  run: WrapperRun
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenRemoteResult?: (run: WrapperRun, path: string, kind: LocalPathKind) => void
}): React.JSX.Element {
  useUiLanguage()
  if (!run.remote) {
    return (
      <Tooltip title={wrapperCopy.openOutputDirectory}>
        <span>
          <IconButton
            size="small"
            aria-label={wrapperCopy.openOutputDirectory}
            onClick={() => {
              const path = resolveLocalPath(
                run.outDir.startsWith('/') ? run.outDir : `./${run.outDir}`,
                run.cwd
              )
              if (path) onOpenLocalPath?.(path, 'directory')
            }}
          >
            <OutputDirIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
    )
  }

  const outputScope = wrapperResultScopeForRun(run, 'output')
  const runScope = wrapperResultScopeForRun(run, 'run')
  return (
    <>
      <Tooltip
        title={
          outputScope ? wrapperCopy.openOutputDirectory : wrapperCopy.missingResultAuthorization
        }
      >
        <span>
          <IconButton
            size="small"
            aria-label={wrapperCopy.openOutputDirectory}
            disabled={!outputScope || !onOpenRemoteResult}
            onClick={() => {
              if (outputScope) onOpenRemoteResult?.(run, outputScope.root, 'directory')
            }}
          >
            <OutputDirIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      {runScope ? (
        <Tooltip title={wrapperCopy.viewRunFiles}>
          <span>
            <IconButton
              size="small"
              aria-label={wrapperCopy.viewRunFiles}
              disabled={!onOpenRemoteResult}
              onClick={() => onOpenRemoteResult?.(run, runScope.root, 'directory')}
            >
              <RunFilesIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
    </>
  )
}
