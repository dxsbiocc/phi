import { useUiLanguage } from '../lib/i18n'
import { Box, Divider, Typography } from '@mui/material'
import {
  cloneElement,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode
} from 'react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { useMarkdownPlugins } from '../lib/markdownMathPlugins'
import {
  resolveStreamingMarkdownBlocks,
  type StreamingMarkdownBlocksState
} from '../lib/markdownStreamingBlocks'
import { MemoizedMarkdownBlock } from './markdown/MemoizedMarkdownBlock'
import { remotePathWithinProjectUri } from '../../../shared/remoteWorkspacePath'
import { useRemoteProjectFileContext } from '../lib/remoteProjectFileContext'
import {
  resolveStreamingMarkdownPathReferences,
  type StreamingMarkdownPathCacheState
} from '../lib/markdownBlockPathCache'
import type { LocalPathKind } from '../lib/markdownLocalPathReferences'
import { normalizeHexColor, paletteColorsFromText } from '../lib/markdownColors'
import { ColorPalette } from './markdown/MarkdownColorToken'
import { WebLinkOpenContext } from './markdown/WebLinkOpenContext'
import { useLocalPathKinds, useRemotePathKinds } from '../lib/markdownLocalPathPreview'
import { MarkdownCodeBlock } from './markdown/MarkdownCodeBlock'
import { rehypeClosedCodeFences } from '../lib/markdownCodeLanguage'
import { useChatResourceMatcher } from '../lib/chatResourceMentionContext'
import { createResourceMentionRemarkPlugin } from '../lib/markdownResourceMentions'
import { textFromNode } from '../lib/markdownText'
import {
  InlineCode,
  MarkdownAnchor,
  MarkdownInlineChildren
} from './markdown/MarkdownInlinePathComponents'
import { MarkdownImage } from './markdown/MarkdownImage'
import { MarkdownTable } from './markdown/MarkdownTable'
import {
  MarkdownBlockTextContext,
  MarkdownLocalPathKindsContext
} from './markdown/markdownPathContexts'

export type { LocalPathKind } from '../lib/markdownLocalPathReferences'

const MARKDOWN_ROOT_BASE_SX = {
  fontSize: '0.95rem',
  lineHeight: 1.7,
  minWidth: 0,
  maxWidth: '100%',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  '& > :first-of-type': { mt: 0 },
  '& > :last-child': { mb: 0 }
} as const
const MARKDOWN_BLOCK_ROOT_SX = {
  ...MARKDOWN_ROOT_BASE_SX,
  textAlign: 'left'
} as const
const MARKDOWN_INLINE_ROOT_SX = {
  ...MARKDOWN_ROOT_BASE_SX,
  display: 'inline'
} as const

function omitHexColorNodes(node: ReactNode): ReactNode {
  if (typeof node === 'string') {
    const next = node
      .replace(
        /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g,
        ''
      )
      .replace(/[ \t]{2,}/g, ' ')
    return next.trim() ? next : null
  }
  if (Array.isArray(node)) return node.map(omitHexColorNodes)
  if (!isValidElement<{ children?: ReactNode }>(node)) return node
  if (normalizeHexColor(textFromNode(node).trim())) return null
  if (node.props.children == null) return node
  return cloneElement(node, undefined, omitHexColorNodes(node.props.children))
}

function renderPaletteLine(colors: string[]): React.JSX.Element {
  return (
    <Box component="span" sx={{ display: 'block' }}>
      <ColorPalette colors={colors} />
    </Box>
  )
}

function listPaletteColors(children: ReactNode): string[] {
  const items = Array.isArray(children) ? children : children == null ? [] : [children]
  const leftover: string[] = []
  for (const item of items) {
    const text = textFromNode(item)
    if (paletteColorsFromText(text).length >= 3) continue
    leftover.push(text)
  }
  return paletteColorsFromText(leftover.join('\n'))
}

type MarkdownContentProps = {
  text: string
  cwd?: string
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  enableMath?: boolean // off by default -- see markdownMathPlugins.ts for why
  showColorPalettes?: boolean
  allowCodeActions?: boolean
  /** Render one inline sentence, e.g. a changelog bullet, without block wrappers. */
  inline?: boolean
  /** Enables O(1) append-only block anchor verification during live token streaming. */
  isStreaming?: boolean
}

function MarkdownContentImpl({
  text,
  cwd = '',
  onOpenLocalPath,
  onOpenWebUrl,
  enableMath = false,
  showColorPalettes = false,
  allowCodeActions = false,
  inline = false,
  isStreaming = false
}: MarkdownContentProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const inheritedOpenWebUrl = useContext(WebLinkOpenContext)
  const webLinkOpener = onOpenWebUrl ?? inheritedOpenWebUrl ?? undefined
  const remoteProject = useRemoteProjectFileContext()
  const onOpenLocalPathRef = useRef(onOpenLocalPath)
  useLayoutEffect(() => {
    onOpenLocalPathRef.current = onOpenLocalPath
  })
  const hasOnOpenLocalPath = Boolean(onOpenLocalPath)
  const stableOnOpenLocalPath = useMemo(
    () =>
      hasOnOpenLocalPath
        ? (absolutePath: string, pathKind: LocalPathKind): void => {
            onOpenLocalPathRef.current?.(absolutePath, pathKind)
          }
        : undefined,
    [hasOnOpenLocalPath]
  )
  const blocksCacheRef = useRef<StreamingMarkdownBlocksState | null>(null)
  /* eslint-disable react-hooks/refs -- Intentional render-time incremental caches for streaming Markdown blocks and path references. */
  const blockState = useMemo(() => {
    const nextState = resolveStreamingMarkdownBlocks(text, blocksCacheRef.current, {
      inline,
      appendOnlyHint: isStreaming
    })
    blocksCacheRef.current = nextState
    return nextState
  }, [inline, isStreaming, text])
  const blocks = blockState.blocks
  const pathCacheRef = useRef<StreamingMarkdownPathCacheState | null>(null)
  const pathReferencePaths = useMemo(() => {
    const nextPathState = resolveStreamingMarkdownPathReferences({
      blocks: blockState.blocks,
      frozenBlocks: blockState.frozenBlocks,
      cwd,
      remoteProject,
      previousState: pathCacheRef.current,
      isStreaming
    })
    pathCacheRef.current = nextPathState
    return nextPathState.paths
  }, [blockState, cwd, isStreaming, remoteProject])
  /* eslint-enable react-hooks/refs */
  const localStatPathKinds = useLocalPathKinds(cwd, pathReferencePaths, !remoteProject)
  const remoteStatPathKinds = useRemotePathKinds(remoteProject, pathReferencePaths)
  const localPathKinds = remoteProject ? remoteStatPathKinds : localStatPathKinds
  const { remarkPlugins, rehypePlugins } = useMarkdownPlugins(enableMath)
  const resourceMentions = useChatResourceMatcher()
  const plugins = useMemo(
    () => [...remarkPlugins, createResourceMentionRemarkPlugin(resourceMentions)],
    [remarkPlugins, resourceMentions]
  )
  const htmlPlugins = useMemo(
    () => (allowCodeActions ? [...rehypePlugins, rehypeClosedCodeFences] : rehypePlugins),
    [allowCodeActions, rehypePlugins]
  )
  const urlTransform = useCallback(
    (value: string, key: string): string =>
      key === 'href' && resourceMentions.resolveHref(value)
        ? value
        : remoteProject &&
            key === 'href' &&
            remotePathWithinProjectUri(value, remoteProject.hostAlias, remoteProject.canonicalRoot)
          ? value
          : defaultUrlTransform(value),
    [remoteProject, resourceMentions]
  )

  const components = useMemo<Components>(() => {
    const renderInline = (children: ReactNode): ReactNode => (
      <MarkdownInlineChildren
        cwd={cwd}
        onOpenLocalPath={stableOnOpenLocalPath}
        remoteProject={remoteProject}
      >
        {children}
      </MarkdownInlineChildren>
    )
    return {
      p: ({ children }) => {
        const needBlockText = !remoteProject
        const rawText = showColorPalettes || needBlockText ? textFromNode(children) : null
        const colors = showColorPalettes && rawText ? paletteColorsFromText(rawText) : []
        const content = colors.length > 0 ? omitHexColorNodes(children) : children
        const blockText = needBlockText
          ? colors.length > 0
            ? textFromNode(content)
            : rawText
          : null
        return (
          <MarkdownBlockTextContext.Provider value={blockText}>
            <Typography
              variant="body1"
              sx={{
                my: 1,
                fontSize: 'inherit',
                lineHeight: 'inherit'
              }}
            >
              {renderInline(content)}
              {colors.length > 0 && renderPaletteLine(colors)}
            </Typography>
          </MarkdownBlockTextContext.Provider>
        )
      },
      h1: ({ children }) => (
        <Typography variant="h6" component="h1" sx={{ mt: 2.5, mb: 1, fontWeight: 700 }}>
          {children}
        </Typography>
      ),
      h2: ({ children }) => (
        <Typography variant="subtitle1" component="h2" sx={{ mt: 2, mb: 1, fontWeight: 700 }}>
          {children}
        </Typography>
      ),
      h3: ({ children }) => (
        <Typography variant="subtitle2" component="h3" sx={{ mt: 1.5, mb: 0.5, fontWeight: 700 }}>
          {children}
        </Typography>
      ),
      ul: ({ children }) => {
        const colors = showColorPalettes ? listPaletteColors(children) : []
        return (
          <>
            {colors.length > 0 && <ColorPalette colors={colors} />}
            <Box component="ul" sx={{ my: 1, pl: 3, '& li': { mb: 0.5 } }}>
              {children}
            </Box>
          </>
        )
      },
      ol: ({ children }) => {
        const colors = showColorPalettes ? listPaletteColors(children) : []
        return (
          <>
            {colors.length > 0 && <ColorPalette colors={colors} />}
            <Box component="ol" sx={{ my: 1, pl: 3, '& li': { mb: 0.5 } }}>
              {children}
            </Box>
          </>
        )
      },
      li: ({ children }) => {
        const ownsPalette = !isValidElement(children)
        const needBlockText = !remoteProject
        const rawText =
          (showColorPalettes && ownsPalette) || needBlockText ? textFromNode(children) : null
        const colors =
          showColorPalettes && ownsPalette && rawText ? paletteColorsFromText(rawText) : []
        const content = colors.length > 0 ? omitHexColorNodes(children) : children
        const blockText = needBlockText
          ? colors.length > 0
            ? textFromNode(content)
            : rawText
          : null
        return (
          <MarkdownBlockTextContext.Provider value={blockText}>
            <Typography
              component="li"
              sx={{
                fontSize: 'inherit',
                lineHeight: 'inherit'
              }}
            >
              {renderInline(content)}
              {colors.length > 0 && renderPaletteLine(colors)}
            </Typography>
          </MarkdownBlockTextContext.Provider>
        )
      },
      strong: ({ children }) => (
        <Box component="strong" sx={{ fontWeight: 700 }}>
          {renderInline(children)}
        </Box>
      ),
      em: ({ children }) => (
        <Box component="em" sx={{ fontStyle: 'italic' }}>
          {renderInline(children)}
        </Box>
      ),
      a: ({ href, children }) => (
        <MarkdownAnchor
          href={href}
          cwd={cwd}
          remoteProject={remoteProject}
          resourceMentions={resourceMentions}
          stableOnOpenLocalPath={stableOnOpenLocalPath}
          webLinkOpener={webLinkOpener}
          renderInline={renderInline}
        >
          {children}
        </MarkdownAnchor>
      ),
      img: ({ src, alt }) => (
        <MarkdownImage src={src} alt={alt} cwd={cwd} onOpenLocalPath={stableOnOpenLocalPath} />
      ),
      hr: () => <Divider sx={{ my: 1.5 }} />,
      pre: ({ children, node }) => (
        <MarkdownCodeBlock allowActions={node?.properties['data-phi-code-closed'] === true}>
          {children}
        </MarkdownCodeBlock>
      ),
      code: ({ className, children }) =>
        className ? (
          <Box component="code" sx={{ fontFamily: 'var(--font-mono)', fontSize: 'inherit' }}>
            {children}
          </Box>
        ) : (
          <InlineCode
            cwd={cwd}
            onOpenLocalPath={stableOnOpenLocalPath}
            remoteProject={remoteProject}
          >
            {children}
          </InlineCode>
        ),
      blockquote: ({ children }) => (
        <Box
          component="blockquote"
          sx={{
            m: 0,
            my: 1,
            pl: 2,
            borderLeft: 3,
            borderColor: 'grey.700',
            color: 'text.secondary'
          }}
        >
          {children}
        </Box>
      ),
      table: ({ children }) => {
        const colors = showColorPalettes ? paletteColorsFromText(textFromNode(children)) : []
        return <MarkdownTable colors={colors}>{children}</MarkdownTable>
      },
      th: ({ children, style, align }) => {
        const textAlign =
          align === 'left' || align === 'center' || align === 'right' || align === 'justify'
            ? align
            : undefined
        return (
          <Box
            component="th"
            style={textAlign && !style?.textAlign ? { ...style, textAlign } : style}
            sx={{ fontWeight: 700 }}
          >
            {renderInline(children)}
          </Box>
        )
      },
      td: ({ children, style, align }) => {
        const textAlign =
          align === 'left' || align === 'center' || align === 'right' || align === 'justify'
            ? align
            : undefined
        return (
          <Box
            component="td"
            style={textAlign && !style?.textAlign ? { ...style, textAlign } : style}
          >
            {renderInline(children)}
          </Box>
        )
      },
      ...(inline
        ? {
            p: ({ children }: { children?: ReactNode }) => (
              <MarkdownBlockTextContext.Provider value={textFromNode(children)}>
                <>{renderInline(children)}</>
              </MarkdownBlockTextContext.Provider>
            )
          }
        : {})
    }
  }, [
    cwd,
    stableOnOpenLocalPath,
    webLinkOpener,
    remoteProject,
    showColorPalettes,
    resourceMentions,
    inline
  ])

  return (
    <MarkdownLocalPathKindsContext.Provider value={localPathKinds}>
      <Box
        component={inline ? 'span' : 'div'}
        sx={inline ? MARKDOWN_INLINE_ROOT_SX : MARKDOWN_BLOCK_ROOT_SX}
      >
        {blocks.map((block, index) => (
          <MemoizedMarkdownBlock
            key={index}
            content={block}
            urlTransform={urlTransform}
            remarkPlugins={plugins}
            rehypePlugins={htmlPlugins}
            components={components}
            language={uiLanguage}
          />
        ))}
      </Box>
    </MarkdownLocalPathKindsContext.Provider>
  )
}

function markdownContentPropsEqual(
  prev: MarkdownContentProps,
  next: MarkdownContentProps
): boolean {
  return (
    prev.text === next.text &&
    prev.cwd === next.cwd &&
    prev.onOpenWebUrl === next.onOpenWebUrl &&
    Boolean(prev.onOpenLocalPath) === Boolean(next.onOpenLocalPath) &&
    prev.enableMath === next.enableMath &&
    prev.allowCodeActions === next.allowCodeActions &&
    prev.showColorPalettes === next.showColorPalettes &&
    prev.inline === next.inline &&
    prev.isStreaming === next.isStreaming
  )
}

const MarkdownContent = memo(MarkdownContentImpl, markdownContentPropsEqual)

export default MarkdownContent
