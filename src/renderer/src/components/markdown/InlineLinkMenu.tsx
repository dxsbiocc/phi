import { markdownCopy } from './markdownUiCopy'
import { showAppSnackbar } from '../../lib/appSnackbar'
import { useUiLanguage } from '../../lib/i18n'
import type { ReactNode } from 'react'
import { ListItemIcon, ListItemText, Menu, MenuItem } from '@mui/material'

export type InlineLinkMenuAction = {
  id: string
  label: string
  icon: ReactNode
  disabled?: boolean
  onSelect: () => void | Promise<void>
}

export function InlineLinkMenu({
  id,
  kind,
  position,
  actions,
  onClose
}: {
  id: string
  kind: 'file' | 'web' | 'resource'
  position: { top: number; left: number } | null
  actions: InlineLinkMenuAction[]
  onClose: () => void
}): React.JSX.Element {
  useUiLanguage()
  const run = (action: InlineLinkMenuAction): void => {
    if (position === null) return
    onClose()
    const report = (): void => showAppSnackbar(markdownCopy.actionFailed(action.label), 'error')
    try {
      void Promise.resolve(action.onSelect()).catch(report)
    } catch {
      report()
    }
  }

  return (
      <Menu
        id={id}
        data-phi-inline-link-menu={kind}
        open={position !== null}
        onClose={onClose}
        anchorReference="anchorPosition"
        anchorPosition={position ?? undefined}
        slotProps={{
          list: {
            dense: true,
            'aria-label':
              kind === 'file'
                ? markdownCopy.fileLinkActions
                : kind === 'web'
                  ? markdownCopy.webLinkActions
                  : markdownCopy.resourceActions
          },
          paper: {
            elevation: 0,
            sx: {
              minWidth: 176,
              borderRadius: 1.5,
              boxShadow: (theme) => theme.customShadows?.dropdown ?? theme.shadows[4]
            }
          }
        }}
      >
        {actions.map((action) => (
          <MenuItem key={action.id} disabled={action.disabled} onClick={() => run(action)}>
            <ListItemIcon sx={{ minWidth: 28 }}>{action.icon}</ListItemIcon>
            <ListItemText
              primary={action.label}
              slotProps={{ primary: { sx: { fontSize: 14 } } }}
            />
          </MenuItem>
        ))}
    </Menu>
  )
}
