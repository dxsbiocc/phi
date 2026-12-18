import { Box, Divider, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { memo, useCallback, useContext, useMemo } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useChatResourceMatcher } from '../../lib/chatResourceMentionContext'
import { createResourceMentionRemarkPlugin } from '../../lib/markdownResourceMentions'
import { remarkSoftBreaks } from '../../lib/markdownSoftBreaks'
import { ResourceMention } from '../ResourceMention'
import { MarkdownCodeBlock } from '../markdown/MarkdownCodeBlock'
import { MarkdownWebLink } from '../markdown/MarkdownWebLink'
import { WebLinkOpenContext } from '../markdown/WebLinkOpenContext'

type UserMessageMarkdownProps = {
  text: string
  onOpenWebUrl?: (url: string) => void
}

const SAFE_EXTERNAL_HREF_RE = /^(?:https?:|mailto:)/i

const listSx = {
  mt: 0,
  mb: 0.75,
  pl: 2.5,
  '&.contains-task-list': { listStyle: 'none', pl: 0.25 },
  '& ul, & ol': { mt: 0.25, mb: 0 },
  '& li': { mb: 0.35 },
  '& li:last-child': { mb: 0 },
  '& li > p': { my: 0 },
  '& li > p + p': { mt: 0.5 }
} as const

const containerSx = {
  fontSize: '0.95rem',
  lineHeight: 1.6,
  minWidth: 0,
  maxWidth: '100%',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  '& > :not(style) ~ p': { mt: 0.75 },
  '& > :not(style) ~ h1': { mt: 1.5 },
  '& > :not(style) ~ h2': { mt: 1.25 },
  '& > :not(style) ~ h3': { mt: 1.125 },
  '& > :not(style) ~ h4, & > :not(style) ~ h5, & > :not(style) ~ h6': { mt: 1 },
  '& > :not(style) ~ ul, & > :not(style) ~ ol': { mt: 0.5 },
  '& > :not(style) ~ blockquote': { mt: 0.75 },
  '& > :not(style) ~ [data-phi-user-code-block="true"]': { mt: 0.75 },
  '& > :not(style) ~ [data-phi-user-table="true"]': { mt: 0.75 },
  '& > :not(style) ~ hr': { mt: 1.25 },
  '& > :last-child': { mb: 0 },
  '& input[type="checkbox"]': { mr: 0.75, verticalAlign: 'middle' },
  '& a': {
    color: (theme) =>
      theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark
  }
} as const

const STATIC_COMPONENTS: Components = {
  p: ({ children }) => (
    <Typography
      variant="body1"
      sx={{
        mt: 0,
        mb: 0.75,
        fontSize: 'inherit',
        lineHeight: 'inherit',
        textAlign: 'justify',
        textJustify: 'inter-character'
      }}
    >
      {children}
    </Typography>
  ),
  h1: ({ children }) => (
    <Typography
      component="h1"
      sx={{ mt: 0, mb: 0.5, fontSize: '1.15rem', fontWeight: 700, lineHeight: 1.4 }}
    >
      {children}
    </Typography>
  ),
  h2: ({ children }) => (
    <Typography
      component="h2"
      sx={{ mt: 0, mb: 0.5, fontSize: '1.05rem', fontWeight: 700, lineHeight: 1.4 }}
    >
      {children}
    </Typography>
  ),
  h3: ({ children }) => (
    <Typography
      component="h3"
      sx={{ mt: 0, mb: 0.375, fontSize: '0.975rem', fontWeight: 700, lineHeight: 1.45 }}
    >
      {children}
    </Typography>
  ),
  h4: ({ children }) => (
    <Typography
      component="h4"
      sx={{ mt: 0, mb: 0.25, fontSize: '0.95rem', fontWeight: 600, lineHeight: 1.45 }}
    >
      {children}
    </Typography>
  ),
  h5: ({ children }) => (
    <Typography
      component="h5"
      sx={{ mt: 0, mb: 0.25, fontSize: '0.925rem', fontWeight: 600, lineHeight: 1.45 }}
    >
      {children}
    </Typography>
  ),
  h6: ({ children }) => (
    <Typography
      component="h6"
      sx={{ mt: 0, mb: 0.25, fontSize: '0.9rem', fontWeight: 600, lineHeight: 1.45 }}
    >
      {children}
    </Typography>
  ),
  ul: ({ className, children }) => (
    <Box component="ul" className={className} sx={listSx}>
      {children}
    </Box>
  ),
  ol: ({ className, children }) => (
    <Box component="ol" className={className} sx={listSx}>
      {children}
    </Box>
  ),
  li: ({ className, children }) => (
    <Typography
      component="li"
      className={className}
      sx={{
        fontSize: 'inherit',
        lineHeight: 'inherit',
        textAlign: 'justify',
        textJustify: 'inter-character'
      }}
    >
      {children}
    </Typography>
  ),
  strong: ({ children }) => (
    <Box component="strong" sx={{ fontWeight: 700 }}>
      {children}
    </Box>
  ),
  em: ({ children }) => (
    <Box component="em" sx={{ fontStyle: 'italic' }}>
      {children}
    </Box>
  ),
  del: ({ children }) => (
    <Box component="del" sx={{ textDecoration: 'line-through' }}>
      {children}
    </Box>
  ),
  img: ({ alt, src }) => <>{alt || src || ''}</>,
  hr: () => <Divider sx={{ mt: 0, mb: 0.75 }} />,
  pre: ({ children }) => (
    <Box data-phi-user-code-block="true" sx={{ mb: 0.75, '& > *': { my: 0 } }}>
      <MarkdownCodeBlock allowActions={false}>{children}</MarkdownCodeBlock>
    </Box>
  ),
  code: ({ className, children }) =>
    className ? (
      <Box
        component="code"
        className={className}
        sx={{ fontFamily: 'var(--font-mono)', fontSize: 'inherit' }}
      >
        {children}
      </Box>
    ) : (
      <Box
        component="code"
        sx={{
          fontFamily: 'var(--font-mono)',
          fontSize: '0.85em',
          px: 0.55,
          py: 0.15,
          borderRadius: 0.75,
          bgcolor: (theme) =>
            theme.palette.mode === 'dark'
              ? alpha(theme.palette.common.white, 0.1)
              : alpha(theme.palette.common.black, 0.06)
        }}
      >
        {children}
      </Box>
    ),
  blockquote: ({ children }) => (
    <Box
      component="blockquote"
      sx={{
        m: 0,
        mb: 0.75,
        pl: 1.5,
        borderLeft: 3,
        borderColor: (theme) =>
          alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.5 : 0.35),
        color: 'text.secondary',
        '& > :last-child': { mb: 0 }
      }}
    >
      {children}
    </Box>
  ),
  table: ({ children }) => (
    <Box data-phi-user-table="true" sx={{ mb: 0.75, overflowX: 'auto' }}>
      <Box
        component="table"
        sx={{
          borderCollapse: 'collapse',
          overflowWrap: 'normal',
          wordBreak: 'normal',
          '& th, & td': {
            border: 1,
            borderColor: 'divider',
            px: 1.25,
            py: 0.5,
            fontSize: '0.88rem',
            textAlign: 'left'
          },
          '& th': {
            whiteSpace: 'nowrap',
            bgcolor: (theme) =>
              theme.palette.mode === 'dark'
                ? alpha(theme.palette.common.white, 0.06)
                : alpha(theme.palette.common.black, 0.04),
            fontWeight: 700
          }
        }}
      >
        {children}
      </Box>
    </Box>
  ),
  th: ({ children }) => (
    <Box component="th" sx={{ fontWeight: 700 }}>
      {children}
    </Box>
  ),
  td: ({ children }) => <Box component="td">{children}</Box>
}

function UserMessageMarkdownImpl({
  text,
  onOpenWebUrl
}: UserMessageMarkdownProps): React.JSX.Element {
  const inheritedOpenWebUrl = useContext(WebLinkOpenContext)
  const webLinkOpener = onOpenWebUrl ?? inheritedOpenWebUrl ?? undefined
  const resourceMentions = useChatResourceMatcher()

  const remarkPlugins = useMemo(
    () => [
      remarkGfm,
      remarkSoftBreaks,
      createResourceMentionRemarkPlugin(resourceMentions, { matchInlineCode: false })
    ],
    [resourceMentions]
  )

  const urlTransform = useCallback(
    (value: string, key: string): string =>
      key === 'href' && resourceMentions.resolveHref(value) ? value : defaultUrlTransform(value),
    [resourceMentions]
  )

  const components = useMemo<Components>(
    () => ({
      ...STATIC_COMPONENTS,
      a: ({ href, children }) => {
        const resource = resourceMentions.resolveHref(href)
        if (resource) return <ResourceMention resource={resource} inheritColor />
        if (!href || !SAFE_EXTERNAL_HREF_RE.test(href)) return <>{children}</>
        return (
          <MarkdownWebLink href={href} onOpenWebUrl={webLinkOpener}>
            {children}
          </MarkdownWebLink>
        )
      }
    }),
    [resourceMentions, webLinkOpener]
  )

  return (
    <Box data-phi-user-markdown="true" sx={containerSx}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={urlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </Box>
  )
}

export const UserMessageMarkdown = memo(UserMessageMarkdownImpl)
