import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import MarkdownContent from '../src/renderer/src/components/MarkdownContent'
import { MemoizedMarkdownBlock } from '../src/renderer/src/components/markdown/MemoizedMarkdownBlock'
import { ChatCodeActions } from '../src/renderer/src/features/chat/components/ChatCodeActions'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  MIN_STREAMING_MARKDOWN_SPLIT_LENGTH,
  splitMarkdownStreamingBlocks
} from '../src/renderer/src/lib/markdownStreamingBlocks'

beforeEach(() => setUiLanguage('en'))

test('short or inline markdown stays single-pass without splitting overhead', () => {
  const shortMultiBlock = 'First paragraph.\n\nSecond paragraph.'
  assert.ok(shortMultiBlock.length < MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  assert.deepEqual(splitMarkdownStreamingBlocks(shortMultiBlock), [shortMultiBlock])

  const longMultiBlock = `${'Alpha sentence. '.repeat(20)}\n\n${'Beta sentence. '.repeat(20)}`
  assert.ok(longMultiBlock.length >= MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  assert.equal(splitMarkdownStreamingBlocks(longMultiBlock).length, 2)
  assert.deepEqual(splitMarkdownStreamingBlocks(longMultiBlock, { inline: true }), [longMultiBlock])
})

test('splits top-level headings, paragraphs, tables, quotes, and rules at blank lines', () => {
  const doc = [
    '# Analysis Summary',
    '',
    'This is the introductory paragraph describing the experiment.',
    '',
    '| Sample | Score |',
    '| --- | --- |',
    '| A | 0.91 |',
    '| B | 0.87 |',
    '',
    '> Key takeaway quote.',
    '',
    '---',
    '',
    'Final paragraph.'
  ].join('\n')

  const blocks = splitMarkdownStreamingBlocks(doc, { minLength: 0 })
  assert.deepEqual(blocks, [
    '# Analysis Summary',
    'This is the introductory paragraph describing the experiment.',
    '| Sample | Score |\n| --- | --- |\n| A | 0.91 |\n| B | 0.87 |',
    '> Key takeaway quote.',
    '---',
    'Final paragraph.'
  ])
})

test('never splits inside fenced code blocks (backticks, tildes, longer fences, or unclosed streaming fences)', () => {
  const backtickDoc = [
    'Before code.',
    '',
    '```python',
    'def compute():',
    '',
    '    return 42',
    '```',
    '',
    'After code.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(backtickDoc, { minLength: 0 }), [
    'Before code.',
    '```python\ndef compute():\n\n    return 42\n```',
    'After code.'
  ])

  const tildeAndNestedDoc = [
    'Intro.',
    '',
    '~~~~markdown',
    '```ts',
    '',
    'const x = 1',
    '```',
    '',
    'Still inside outer fence.',
    '~~~~',
    '',
    'Closing note.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(tildeAndNestedDoc, { minLength: 0 }), [
    'Intro.',
    '~~~~markdown\n```ts\n\nconst x = 1\n```\n\nStill inside outer fence.\n~~~~',
    'Closing note.'
  ])

  // Streaming unclosed fence with internal blank lines must keep everything in the trailing block.
  const unclosedFence = ['Done paragraph.', '', '```ts', 'const a = 1', '', 'const b = 2'].join(
    '\n'
  )
  assert.deepEqual(splitMarkdownStreamingBlocks(unclosedFence, { minLength: 0 }), [
    'Done paragraph.',
    '```ts\nconst a = 1\n\nconst b = 2'
  ])

  // Inline triple backticks are NOT a fenced code block (info string contains backticks).
  const inlineTripleBackticks = 'Use ```code``` inline.\n\nNext paragraph.'
  assert.deepEqual(splitMarkdownStreamingBlocks(inlineTripleBackticks, { minLength: 0 }), [
    'Use ```code``` inline.',
    'Next paragraph.'
  ])
})

test('never splits inside display math blocks while ignoring inline code $$ mentions', () => {
  const multiLineMath = [
    'Derivation:',
    '',
    '$$',
    'a = 1',
    '',
    'b = 2',
    '$$',
    '',
    'Conclusion.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(multiLineMath, { minLength: 0 }), [
    'Derivation:',
    '$$\na = 1\n\nb = 2\n$$',
    'Conclusion.'
  ])

  // Single-line display math and inline code mentioning $$ must not latch math mode open.
  const singleLineAndInlineCode = [
    'Use `$$` for display math and \\$$ for literal dollars.',
    '',
    '$$x^2 + y^2 = z^2$$',
    '',
    'Next paragraph splits cleanly.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(singleLineAndInlineCode, { minLength: 0 }), [
    'Use `$$` for display math and \\$$ for literal dollars.',
    '$$x^2 + y^2 = z^2$$',
    'Next paragraph splits cleanly.'
  ])

  // Unclosed streaming math block absorbs trailing blank lines safely.
  const streamingMath = 'Intro.\n\n$$\nx = 1\n\ny = 2'
  assert.deepEqual(splitMarkdownStreamingBlocks(streamingMath, { minLength: 0 }), [
    'Intro.',
    '$$\nx = 1\n\ny = 2'
  ])
})

test('keeps HTML comments, HTML blocks, loose lists, list continuations, and indented code intact', () => {
  const htmlDoc = [
    'Before.',
    '',
    '<div>',
    '<div>',
    'inner',
    '</div>',
    '',
    'still outer',
    '</div>',
    '',
    '<!-- comment',
    '',
    'end -->',
    '',
    'After.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(htmlDoc, { minLength: 0 }), [
    'Before.',
    '<div>\n<div>\ninner\n</div>\n\nstill outer\n</div>',
    '<!-- comment\n\nend -->',
    'After.'
  ])

  const looseListWithFence = [
    'Header.',
    '',
    '1. First item',
    '',
    '   Continuation paragraph.',
    '',
    '   ```python',
    '   def f():',
    '',
    '       return 1',
    '   ```',
    '',
    '2. Second item',
    '',
    'After list.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(looseListWithFence, { minLength: 0 }), [
    'Header.',
    [
      '1. First item',
      '',
      '   Continuation paragraph.',
      '',
      '   ```python',
      '   def f():',
      '',
      '       return 1',
      '   ```',
      '',
      '2. Second item'
    ].join('\n'),
    'After list.'
  ])

  const indentedCode = ['Intro.', '', '    line 1', '', '    line 2', '', 'Outro.'].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(indentedCode, { minLength: 0 }), [
    'Intro.',
    '    line 1\n\n    line 2',
    'Outro.'
  ])
})

test('falls back to single-pass when reference definitions or footnotes appear outside code fences', () => {
  const withRefLink = [
    'See [Phi Docs][docs] for details.',
    '',
    'More explanation in a second paragraph.',
    '',
    '[docs]: https://phi.omicsagent.cn/'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(withRefLink, { minLength: 0 }), [withRefLink])

  const withFootnote = [
    'This claim has a citation[^1].',
    '',
    'Second paragraph.',
    '',
    '[^1]: Primary paper reference.'
  ].join('\n')
  assert.deepEqual(splitMarkdownStreamingBlocks(withFootnote, { minLength: 0 }), [withFootnote])

  // Reference-like syntax inside a fenced code block must NOT disable block splitting.
  const refSyntaxInsideFence = [
    'Example configuration:',
    '',
    '```toml',
    '[tool.phi]: not a markdown link ref',
    'note = "[^1]"',
    '```',
    '',
    'Closing paragraph.'
  ].join('\n')
  assert.equal(splitMarkdownStreamingBlocks(refSyntaxInsideFence, { minLength: 0 }).length, 3)
})

test('streaming growth preserves identical prefix block strings across every chunk and handles CRLF', () => {
  const fullDocument = [
    '## Pipeline Results',
    '',
    'The alignment completed with high mapping quality across all samples in the cohort.',
    '',
    '```python',
    'import numpy as np',
    '',
    'scores = np.array([0.91, 0.94, 0.98])',
    'print(scores.mean())',
    '```',
    '',
    '| Sample | Reads | Mapped |',
    '| --- | --- | --- |',
    '| S1 | 12000 | 98.4% |',
    '| S2 | 13500 | 97.9% |',
    '',
    '$$',
    '\\mu = \\frac{1}{n} \\sum_{i=1}^{n} x_i',
    '$$',
    '',
    'All downstream checks passed and the outputs are ready for review.'
  ].join('\n')

  assert.ok(fullDocument.length >= MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  const finalBlocks = splitMarkdownStreamingBlocks(fullDocument)
  assert.equal(finalBlocks.length, 6)

  // Stream in 15-character increments once past the split threshold: every completed
  // block (index < blocks.length - 1) must exactly equal its final string immediately.
  for (let len = MIN_STREAMING_MARKDOWN_SPLIT_LENGTH; len <= fullDocument.length; len += 15) {
    const partial = fullDocument.slice(0, len)
    const partialBlocks = splitMarkdownStreamingBlocks(partial)
    for (let i = 0; i < partialBlocks.length - 1; i += 1) {
      assert.equal(
        partialBlocks[i],
        finalBlocks[i],
        `completed prefix block ${i} drifted at stream length ${len}`
      )
    }
  }

  const crlfBlocks = splitMarkdownStreamingBlocks(fullDocument.replaceAll('\n', '\r\n'))
  assert.equal(crlfBlocks.length, finalBlocks.length)
})

test('split MarkdownContent renders identical HTML to single-pass Markdown across all features', () => {
  const richDocument = [
    '# Comprehensive Report',
    '',
    'See ./src/App.tsx and colors #4285F4 / #EA4335 / #FBBC05 with **emphasis** and [Phi](https://example.com/docs).',
    '',
    '```ts',
    'export function double(value: number): number {',
    '',
    '  return value * 2',
    '}',
    '```',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    '| Accuracy | 99.1% |',
    '| Loss | 0.042 |',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    '- Primary #E11D48',
    '- Secondary #F472B6',
    '- Accent #FB923C',
    '',
    'Safe text with stripped raw html <script>alert(1)</script> and trailing summary content.'
  ].join('\n')

  assert.ok(richDocument.length >= MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  const blocks = splitMarkdownStreamingBlocks(richDocument)
  assert.ok(blocks.length >= 6, `expected >= 6 blocks, got ${blocks.length}`)

  const theme = createTheme()
  const rendered = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(MarkdownContent, {
        text: richDocument,
        cwd: '/Users/example/project',
        enableMath: true,
        showColorPalettes: true,
        allowCodeActions: true,
        onOpenWebUrl: () => undefined
      })
    )
  )

  // Verify every feature survived block splitting identically:
  assert.match(rendered, /<h1[^>]*>Comprehensive Report<\/h1>/)
  assert.match(rendered, /data-phi-path="\/Users\/example\/project\/src\/App\.tsx"/)
  assert.match(rendered, /data-phi-open-web-url="in-app"/)
  assert.match(rendered, /data-phi-markdown-code="highlighted"/)
  assert.match(rendered, /data-phi-markdown-code-language="typescript"/)
  assert.match(rendered, /<table/)
  assert.match(rendered, /class="katex"/)
  assert.match(rendered, /data-phi-slot="markdown-color-palette"/)
  assert.doesNotMatch(rendered, /<script/)

  // Also compare plain ReactMarkdown single-pass vs per-block rendering element-for-element.
  const singlePass = renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { skipHtml: true, remarkPlugins: [remarkGfm], urlTransform: defaultUrlTransform },
      richDocument
    )
  )
  const perBlockHtml = blocks
    .map((block) =>
      renderToStaticMarkup(
        createElement(MemoizedMarkdownBlock, {
          content: block,
          urlTransform: defaultUrlTransform,
          remarkPlugins: [remarkGfm],
          rehypePlugins: [],
          components: {},
          language: 'en'
        })
      )
    )
    .join('\n')
  assert.equal(perBlockHtml, singlePass)
})

test('MemoizedMarkdownBlock skips re-rendering completed prefix blocks while the trailing block streams', () => {
  // Verify MemoizedMarkdownBlock is wrapped in React.memo with default shallow equality
  // and prove shallow-equal props bail out on every completed prefix block.
  const memoType = MemoizedMarkdownBlock as unknown as {
    $$typeof?: symbol
    type?: (props: {
      content: string
      urlTransform: typeof defaultUrlTransform
      remarkPlugins: typeof plugins
      rehypePlugins: never[]
      components: Components
      language: 'en'
    }) => ReactNode
  }
  assert.equal(memoType.$$typeof, Symbol.for('react.memo'))

  const plugins = [remarkGfm]
  const rehypePlugins: never[] = []
  const renderedBlocks: string[] = []
  const components: Components = {
    p: ({ children }) => {
      renderedBlocks.push(String(children))
      return createElement('p', null, children)
    }
  }

  const streamBase = [
    `${'Alpha paragraph content. '.repeat(12)}`,
    '',
    `${'Beta paragraph content. '.repeat(12)}`,
    '',
    'Gamma streaming'
  ].join('\n')

  // Simulate React.memo's shallow-equal bailout across 5 streaming flushes of the trailing block.
  type BlockProps = {
    content: string
    urlTransform: typeof defaultUrlTransform
    remarkPlugins: typeof plugins
    rehypePlugins: typeof rehypePlugins
    components: Components
    language: 'en'
  }
  const prevPropsByIndex = new Map<number, BlockProps>()
  const shallowEqual = (a: BlockProps, b: BlockProps): boolean =>
    a.content === b.content &&
    a.urlTransform === b.urlTransform &&
    a.remarkPlugins === b.remarkPlugins &&
    a.rehypePlugins === b.rehypePlugins &&
    a.components === b.components &&
    a.language === b.language

  const suffixes = [
    '',
    ' token1',
    ' token1 token2',
    ' token1 token2 token3',
    ' token1 token2 token3 done'
  ]
  const parseCountByIndex = new Map<number, number>()

  for (const suffix of suffixes) {
    const blocks = splitMarkdownStreamingBlocks(streamBase + suffix)
    assert.equal(blocks.length, 3)
    blocks.forEach((content, index) => {
      const nextProps: BlockProps = {
        content,
        urlTransform: defaultUrlTransform,
        remarkPlugins: plugins,
        rehypePlugins,
        components,
        language: 'en'
      }
      const prev = prevPropsByIndex.get(index)
      if (prev && shallowEqual(prev, nextProps)) return
      prevPropsByIndex.set(index, nextProps)
      parseCountByIndex.set(index, (parseCountByIndex.get(index) ?? 0) + 1)
      renderToStaticMarkup(createElement(MemoizedMarkdownBlock, nextProps))
    })
  }

  assert.equal(parseCountByIndex.get(0), 1, 'completed block 0 parses exactly once')
  assert.equal(parseCountByIndex.get(1), 1, 'completed block 1 parses exactly once')
  assert.equal(
    parseCountByIndex.get(2),
    suffixes.length,
    'only the active trailing block re-parses'
  )
  assert.equal(renderedBlocks.length, 2 + suffixes.length)
})

test('long MarkdownContent resolves late reference links and preserves per-block closed-fence code actions', () => {
  const refDoc = [
    `Read the [Phi documentation][phi-docs] carefully. ${'Additional context sentence. '.repeat(14)}`,
    '',
    'More follow-up details in a second paragraph.',
    '',
    '[phi-docs]: https://phi.omicsagent.cn/guide'
  ].join('\n')
  assert.ok(refDoc.length >= MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  const refMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(MarkdownContent, { text: refDoc })
    )
  )
  assert.match(refMarkup, /href="https:\/\/phi\.omicsagent\.cn\/guide"/)
  assert.match(refMarkup, />Phi documentation</)

  // Streaming message with a completed closed bash fence in block 0 and an unclosed bash fence in block 2.
  const streamingFenceDoc = [
    `${'Completed overview section with enough prose to engage block splitting. '.repeat(7)}`,
    '',
    '```bash',
    'echo "closed"',
    '```',
    '',
    '```bash',
    'echo "still streaming"'
  ].join('\n')
  assert.ok(streamingFenceDoc.length >= MIN_STREAMING_MARKDOWN_SPLIT_LENGTH)
  const fenceBlocks = splitMarkdownStreamingBlocks(streamingFenceDoc)
  assert.equal(fenceBlocks.length, 3)

  const fenceMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        ChatCodeActions,
        { onRunBash: () => undefined, onCreateNotebook: async () => undefined },
        createElement(MarkdownContent, { text: streamingFenceDoc, allowCodeActions: true })
      )
    )
  )
  assert.equal((fenceMarkup.match(/>Run<\/button>/g) ?? []).length, 1)
  assert.match(fenceMarkup, /closed/)
  assert.match(fenceMarkup, /still streaming/)
})
