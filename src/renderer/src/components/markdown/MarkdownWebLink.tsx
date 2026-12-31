import { markdownCopy } from './markdownUiCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Link, Tooltip } from '@mui/material'
import { useRef, type MouseEvent, type ReactNode } from 'react'
import { FiGlobe } from 'react-icons/fi'
import { PhiIcons } from '../../icons'
import { accessibleLinkColor, accessibleLinkHoverColor } from '../../minimalTheme'
import { describeWebLink, openWebUrlFromClick } from '../../lib/markdownWebLinks'
import { textFromNode } from '../../lib/markdownText'
import { InlineLinkMenu, type InlineLinkMenuAction } from './InlineLinkMenu'
import { inlineLinkLabelSx, useInlineLinkMenu } from './useInlineLinkMenu'
import { WebLinkHoverCard } from './WebLinkHoverCard'
import { WebLinkFetchedIcon } from './WebLinkSiteIcon'

export function MarkdownWebLink({
  href,
  children,
  onOpenWebUrl
}: {
  href?: string
  children: ReactNode
  onOpenWebUrl?: (url: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const anchorRef = useRef<HTMLAnchorElement | null>(null)
  const text = textFromNode(children)
  const presentation = href ? describeWebLink(href, text) : null
  const interactions = useInlineLinkMenu(href ?? '')
  const opensInApp = Boolean(presentation && onOpenWebUrl)
  const openLink = (): void => {
    interactions.tooltip.onClose()
    if (!href) return
    if (onOpenWebUrl) onOpenWebUrl(href)
    else anchorRef.current?.click()
  }
  const actions: InlineLinkMenuAction[] =
    href && presentation
      ? [
          {
            id: 'open',
            label: opensInApp ? markdownCopy.openInPhi : markdownCopy.openLink,
            icon: <FiGlobe aria-hidden size={16} />,
            onSelect: openLink
          },
          {
            id: 'open-external',
            label: markdownCopy.openInDefaultBrowser,
            icon: <PhiIcons.action.openExternal sx={{ fontSize: 16 }} />,
            onSelect: () => window.api.openWebUrl(href)
          },
          {
            id: 'copy-url',
            label: markdownCopy.copyLink,
            icon: <PhiIcons.action.copy sx={{ fontSize: 16 }} />,
            onSelect: () => navigator.clipboard.writeText(href)
          },
          {
            id: 'copy-text',
            label: markdownCopy.copyLinkText,
            icon: <PhiIcons.action.copy sx={{ fontSize: 16 }} />,
            onSelect: () => navigator.clipboard.writeText(presentation.label)
          }
        ]
      : []

  return (
    <>
      <Tooltip
        describeChild
        title={
          presentation && href ? (
            <WebLinkHoverCard
              url={href}
              label={presentation.label}
              site={presentation.site}
              active={interactions.tooltip.open}
              onOpen={openLink}
            />
          ) : (
            ''
          )
        }
        placement="top-start"
        enterDelay={350}
        leaveDelay={150}
        slotProps={{
          tooltip: {
            sx: {
              p: 0,
              bgcolor: 'background.paper',
              borderRadius: 2,
              boxShadow: 3,
              maxWidth: 'none'
            }
          }
        }}
        {...interactions.tooltip}
      >
        <Link
          ref={anchorRef}
          href={href}
          target="_blank"
          rel="noreferrer"
          data-phi-open-web-url={opensInApp ? 'in-app' : undefined}
          data-phi-web-link-site={presentation?.site}
          aria-description={presentation ? href : undefined}
          aria-haspopup={presentation ? 'menu' : undefined}
          aria-controls={interactions.position ? interactions.menuId : undefined}
          aria-expanded={presentation ? interactions.position !== null : undefined}
          onContextMenu={presentation ? interactions.onContextMenu : undefined}
          onKeyDown={presentation ? interactions.onKeyDown : undefined}
          onClick={
            presentation
              ? (event: MouseEvent<HTMLAnchorElement>) => {
                  interactions.tooltip.onClose()
                  if (!href || !onOpenWebUrl) return
                  openWebUrlFromClick(href, event, onOpenWebUrl)
                }
              : undefined
          }
          sx={{
            color: accessibleLinkColor,
            '&:hover': { color: accessibleLinkHoverColor },
            ...(presentation
              ? {
                  display: 'inline-flex',
                  alignItems: 'center',
                  verticalAlign: 'baseline',
                  maxWidth: '100%',
                  gap: 0.4,
                  font: 'inherit'
                }
              : {})
          }}
        >
          {presentation && href ? (
            <>
              <WebLinkFetchedIcon url={href} site={presentation.site} />
              <Box component="span" sx={inlineLinkLabelSx}>
                {presentation.label === text ? children : presentation.label}
              </Box>
            </>
          ) : (
            children
          )}
        </Link>
      </Tooltip>
      <InlineLinkMenu
        id={interactions.menuId}
        kind="web"
        position={interactions.position}
        actions={actions}
        onClose={interactions.closeMenu}
      />
    </>
  )
}
