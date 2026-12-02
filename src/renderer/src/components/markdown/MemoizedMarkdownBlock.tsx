import { memo } from 'react'
import ReactMarkdown, { type Components, type UrlTransform } from 'react-markdown'
import type { PluggableList } from 'unified'
import type { UiLanguage } from '../../lib/i18n'

export interface MemoizedMarkdownBlockProps {
  content: string
  urlTransform: UrlTransform
  remarkPlugins: PluggableList
  rehypePlugins: PluggableList
  components: Components
  language: UiLanguage
}

/**
 * Memoized top-level Markdown block renderer.
 *
 * Renders `<ReactMarkdown>` directly without a wrapper element so adjacent block margins and
 * container selectors (`& > :first-of-type`, `& > :last-child`) match single-pass rendering.
 */
export const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
  content,
  urlTransform,
  remarkPlugins,
  rehypePlugins,
  components,
  language
}: MemoizedMarkdownBlockProps): React.JSX.Element {
  void language
  return (
    <ReactMarkdown
      skipHtml
      urlTransform={urlTransform}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
    >
      {content}
    </ReactMarkdown>
  )
})
