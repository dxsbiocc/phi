import { Fragment, useContext, type ReactNode } from 'react'
import {
  remotePathWithinProjectUri,
  tokenizeRemoteWorkspaceUris
} from '../../../../shared/remoteWorkspacePath'
import { useChatResourceMatcher } from '../../lib/chatResourceMentionContext'
import { useUiLanguage } from '../../lib/i18n'
import { tokenizeLocalPaths } from '../../lib/localPaths'
import { normalizeHexColor, tokenizeMarkdownColors } from '../../lib/markdownColors'
import {
  inlineCodeBareFilePath,
  inlineCodeFilePath,
  isInlinePreviewImagePath,
  isLocalPathHref,
  localHrefToPath,
  matchedBareFileReference,
  matchedRemoteProjectPathReference,
  stripLineReference,
  tokenizeBareFileReferences,
  tokenizeRemoteProjectBareFileReferences,
  type LocalPathKind
} from '../../lib/markdownLocalPathReferences'
import { textFromNode } from '../../lib/markdownText'
import { smilesExpressionFromInlineCode } from '../../lib/moleculeExpressions'
import {
  useRemoteProjectFileContext,
  type RemoteProjectFileContextValue
} from '../../lib/remoteProjectFileContext'
import { ResourceMention } from '../ResourceMention'
import { LocalPathButton } from './LocalPathButton'
import { ColorCode, InlineCodeShell, MarkdownColorTokenView } from './MarkdownColorToken'
import { MarkdownImage } from './MarkdownImage'
import { MarkdownSmilesTokenView } from './MarkdownSmilesToken'
import { MarkdownWebLink } from './MarkdownWebLink'
import {
  MarkdownBlockTextContext,
  MarkdownLocalPathKindsContext,
  renderableLocalPath
} from './markdownPathContexts'

const STANDALONE_PUNCTUATION_EDGE = /^[\s\p{P}]+/u
const STANDALONE_PUNCTUATION_END = /[\s\p{P}]+$/u

function stripStandalonePunctuation(value: string): string {
  return value
    .trim()
    .replace(STANDALONE_PUNCTUATION_EDGE, '')
    .replace(STANDALONE_PUNCTUATION_END, '')
    .trim()
}

function isStandalonePathReference(blockText: string | null, referenceText: string): boolean {
  if (blockText === null) return false
  const reference = stripStandalonePunctuation(referenceText)
  return reference.length > 0 && stripStandalonePunctuation(blockText) === reference
}

function LocalPathReference({
  text,
  absolutePath,
  pathKind,
  cwd,
  onOpenLocalPath
}: {
  text: string
  absolutePath: string
  pathKind: LocalPathKind
  cwd: string
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
}): React.JSX.Element {
  const remoteProject = useRemoteProjectFileContext()
  const blockText = useContext(MarkdownBlockTextContext)
  const isStandalone = isStandalonePathReference(blockText, text)
  if (
    !remoteProject &&
    pathKind === 'file' &&
    isStandalone &&
    isInlinePreviewImagePath(absolutePath)
  ) {
    return (
      <MarkdownImage src={absolutePath} alt={text} cwd={cwd} onOpenLocalPath={onOpenLocalPath} />
    )
  }
  return (
    <LocalPathButton
      text={text}
      absolutePath={absolutePath}
      pathKind={pathKind}
      onOpenLocalPath={onOpenLocalPath}
    />
  )
}

interface DecoratedTextOptions {
  text: string
  cwd: string
  keyPrefix: string
  localPathKinds: ReadonlyMap<string, LocalPathKind>
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  remoteProject?: RemoteProjectFileContextValue | null
}

function renderDecoratedBareTokens(
  rawText: string,
  prefix: string,
  opts: DecoratedTextOptions
): ReactNode[] {
  const tokens = opts.remoteProject
    ? tokenizeRemoteProjectBareFileReferences(
        rawText,
        opts.cwd,
        opts.remoteProject,
        opts.localPathKinds
      )
    : tokenizeBareFileReferences(rawText, opts.cwd, opts.localPathKinds)
  const out: ReactNode[] = []
  tokens.forEach((fileToken, fileIndex) => {
    if (fileToken.kind === 'path') {
      out.push(
        <LocalPathReference
          key={`${prefix}-file-${fileIndex}-${fileToken.absolutePath}`}
          text={fileToken.text}
          absolutePath={fileToken.absolutePath}
          pathKind={fileToken.pathKind}
          cwd={opts.cwd}
          onOpenLocalPath={opts.onOpenLocalPath}
        />
      )
      return
    }
    if (!fileToken.text.includes('#')) {
      out.push(fileToken.text)
      return
    }
    tokenizeMarkdownColors(fileToken.text).forEach((colorToken, colorIndex) => {
      out.push(
        colorToken.kind === 'text' ? (
          colorToken.text
        ) : (
          <MarkdownColorTokenView
            key={`${prefix}-color-${fileIndex}-${colorIndex}`}
            token={colorToken}
          />
        )
      )
    })
  })
  return out
}

function renderDecoratedText(opts: DecoratedTextOptions): ReactNode[] {
  const { text, cwd, keyPrefix, localPathKinds, onOpenLocalPath, remoteProject } = opts
  const nodes: ReactNode[] = []
  const remoteTokens = remoteProject
    ? tokenizeRemoteWorkspaceUris(text, remoteProject.hostAlias, remoteProject.canonicalRoot)
    : [{ kind: 'text' as const, text }]
  remoteTokens.forEach((remoteToken, remoteIndex) => {
    if (remoteToken.kind === 'path') {
      const renderablePath = renderableLocalPath(
        remoteToken.text,
        remoteToken.path,
        cwd,
        localPathKinds,
        remoteProject
      )
      nodes.push(
        renderablePath ? (
          <LocalPathButton
            key={`${keyPrefix}-remote-${remoteIndex}`}
            text={remoteToken.text}
            absolutePath={renderablePath.absolutePath}
            pathKind={renderablePath.pathKind}
            onOpenLocalPath={onOpenLocalPath}
          />
        ) : (
          remoteToken.text
        )
      )
      return
    }
    tokenizeLocalPaths(remoteToken.text, cwd).forEach((token, pathIndex) => {
      if (token.kind === 'path') {
        const renderablePath = renderableLocalPath(
          token.text,
          token.absolutePath,
          cwd,
          localPathKinds,
          remoteProject
        )
        nodes.push(
          renderablePath ? (
            <LocalPathReference
              key={`${keyPrefix}-path-${remoteIndex}-${pathIndex}-${token.absolutePath}`}
              text={token.text}
              absolutePath={renderablePath.absolutePath}
              pathKind={renderablePath.pathKind}
              cwd={cwd}
              onOpenLocalPath={onOpenLocalPath}
            />
          ) : (
            token.text
          )
        )
        return
      }
      nodes.push(
        ...renderDecoratedBareTokens(token.text, `${keyPrefix}-${remoteIndex}-${pathIndex}`, opts)
      )
    })
  })
  return nodes
}

function DecoratedTextSpan({
  text,
  cwd,
  onOpenLocalPath,
  remoteProject
}: {
  text: string
  cwd: string
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  remoteProject?: RemoteProjectFileContextValue | null
}): React.JSX.Element {
  const localPathKinds = useContext(MarkdownLocalPathKindsContext)
  return (
    <>
      {renderDecoratedText({
        text,
        cwd,
        keyPrefix: 'inline',
        localPathKinds,
        onOpenLocalPath,
        remoteProject
      })}
    </>
  )
}

export function MarkdownInlineChildren({
  children,
  cwd,
  onOpenLocalPath,
  remoteProject
}: {
  children?: ReactNode
  cwd: string
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  remoteProject?: RemoteProjectFileContextValue | null
}): React.JSX.Element {
  if (typeof children === 'string') {
    return (
      <DecoratedTextSpan
        text={children}
        cwd={cwd}
        onOpenLocalPath={onOpenLocalPath}
        remoteProject={remoteProject}
      />
    )
  }
  if (Array.isArray(children)) {
    return (
      <>
        {children.map((child, index) => (
          <Fragment key={index}>
            <MarkdownInlineChildren
              cwd={cwd}
              onOpenLocalPath={onOpenLocalPath}
              remoteProject={remoteProject}
            >
              {child}
            </MarkdownInlineChildren>
          </Fragment>
        ))}
      </>
    )
  }
  return <>{children}</>
}

export function InlineCode({
  children,
  cwd,
  onOpenLocalPath,
  remoteProject
}: {
  children?: ReactNode
  cwd: string
  onOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  remoteProject?: RemoteProjectFileContextValue | null
}): React.JSX.Element {
  useUiLanguage()
  const localPathKinds = useContext(MarkdownLocalPathKindsContext)
  const codeText = textFromNode(children)
  const color = normalizeHexColor(codeText)
  if (color) return <ColorCode color={color} />
  const explicitRemotePath = remoteProject
    ? remotePathWithinProjectUri(codeText, remoteProject.hostAlias, remoteProject.canonicalRoot)
    : null
  const localPath = explicitRemotePath ?? inlineCodeFilePath(codeText, cwd)
  if (localPath) {
    const renderablePath = renderableLocalPath(
      codeText,
      localPath,
      cwd,
      localPathKinds,
      remoteProject
    )
    if (renderablePath) {
      return (
        <LocalPathReference
          text={codeText}
          absolutePath={renderablePath.absolutePath}
          pathKind={renderablePath.pathKind}
          cwd={cwd}
          onOpenLocalPath={onOpenLocalPath}
        />
      )
    }
  }

  const bareLocalPath = inlineCodeBareFilePath(codeText, cwd)
  const bareReference = bareLocalPath
    ? remoteProject
      ? matchedRemoteProjectPathReference(
          stripLineReference(codeText.trim()),
          bareLocalPath,
          cwd,
          remoteProject,
          localPathKinds
        )
      : matchedBareFileReference(stripLineReference(codeText.trim()), cwd, localPathKinds)
    : null
  if (bareReference) {
    return (
      <LocalPathReference
        text={codeText}
        absolutePath={bareReference.absolutePath}
        pathKind={bareReference.pathKind}
        cwd={cwd}
        onOpenLocalPath={onOpenLocalPath}
      />
    )
  }

  const smiles = smilesExpressionFromInlineCode(codeText)
  if (smiles) return <MarkdownSmilesTokenView smiles={smiles} />

  return <InlineCodeShell>{children}</InlineCodeShell>
}

export function MarkdownAnchor({
  href,
  children,
  cwd,
  remoteProject,
  resourceMentions,
  stableOnOpenLocalPath,
  webLinkOpener,
  renderInline
}: {
  href?: string
  children?: ReactNode
  cwd: string
  remoteProject?: RemoteProjectFileContextValue | null
  resourceMentions: ReturnType<typeof useChatResourceMatcher>
  stableOnOpenLocalPath?: (absolutePath: string, pathKind: LocalPathKind) => void
  webLinkOpener?: (url: string) => void
  renderInline: (children: ReactNode) => ReactNode
}): React.JSX.Element {
  const localPathKinds = useContext(MarkdownLocalPathKindsContext)
  const resource = resourceMentions.resolveHref(href)
  if (resource) return <ResourceMention resource={resource} />
  if (remoteProject && !href) return <InlineCodeShell>{children}</InlineCodeShell>
  if (remoteProject && typeof href === 'string') {
    const remotePath = remotePathWithinProjectUri(
      href,
      remoteProject.hostAlias,
      remoteProject.canonicalRoot
    )
    if (remotePath) {
      const renderablePath = renderableLocalPath(
        href,
        remotePath,
        cwd,
        localPathKinds,
        remoteProject
      )
      if (!renderablePath) return <>{children}</>
      return (
        <LocalPathButton
          text={textFromNode(children) || href}
          absolutePath={renderablePath.absolutePath}
          pathKind={renderablePath.pathKind}
        />
      )
    }
    if (href.startsWith('ssh://')) return <InlineCodeShell>{children}</InlineCodeShell>
  }
  const localPath = localHrefToPath(href, cwd)
  if (localPath) {
    const label = textFromNode(children)
    const renderablePath = renderableLocalPath(
      href ?? label,
      localPath,
      cwd,
      localPathKinds,
      remoteProject
    )
    if (renderablePath) {
      return (
        <LocalPathReference
          text={label}
          absolutePath={renderablePath.absolutePath}
          pathKind={renderablePath.pathKind}
          cwd={cwd}
          onOpenLocalPath={stableOnOpenLocalPath}
        />
      )
    }
    return <>{renderInline(children)}</>
  }
  if (isLocalPathHref(href)) return <>{renderInline(children)}</>
  if (!href) return <>{renderInline(children)}</>

  return (
    <MarkdownWebLink href={href} onOpenWebUrl={webLinkOpener}>
      {children}
    </MarkdownWebLink>
  )
}
