import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { ChatUserMessage } from '../src/renderer/src/components/chat/ChatUserMessage'
import { ResourceMentionsProvider } from '../src/renderer/src/components/ResourceMention'
import type { ChatResourceMention } from '../src/renderer/src/lib/chatResourceMentions'

function renderUserMessage(
  content: string,
  options: {
    resources?: readonly ChatResourceMention[]
    onOpenWebUrl?: (url: string) => void
  } = {}
): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        ResourceMentionsProvider,
        { resources: options.resources ?? [] },
        createElement(ChatUserMessage, {
          message: { id: 'user-md-1', role: 'user', content },
          onOpenWebUrl: options.onOpenWebUrl
        })
      )
    )
  )
}

test('user messages render standard markdown structure inside the bubble', () => {
  const markup = renderUserMessage(
    [
      'Complete the task using `./data/`.',
      '',
      '### Benchmark Rules',
      '1. Keep code in `./scripts/` with **strict** _isolation_ and ~~old~~ rules.',
      '2. Inspect [docs](https://example.com/docs).',
      '',
      '> Read-only input',
      '',
      '| Key | Value |',
      '| --- | --- |',
      '| gene | ITGAV |',
      '',
      '```python',
      'print("ok")',
      '```'
    ].join('\n'),
    { onOpenWebUrl: () => undefined }
  )

  assert.match(markup, /data-phi-user-markdown="true"/)
  assert.match(markup, /<h3[^>]*>Benchmark Rules<\/h3>/)
  assert.match(markup, /<ol[^>]*>/)
  assert.match(markup, /<strong[^>]*>strict<\/strong>/)
  assert.match(markup, /<em[^>]*>isolation<\/em>/)
  assert.match(markup, /<del[^>]*>old<\/del>/)
  assert.match(markup, /<code[^>]*>\.\/data\/<\/code>/)
  assert.match(markup, /<blockquote[^>]*>/)
  assert.match(markup, /<table[^>]*>/)
  assert.match(markup, /<th[^>]*>Key<\/th>/)
  assert.match(markup, /<td[^>]*>ITGAV<\/td>/)
  assert.match(markup, /data-phi-user-code-block="true"/)
  assert.match(markup, /data-phi-markdown-code-language="python"/)
  assert.match(markup, /href="https:\/\/example\.com\/docs"/)
  assert.match(markup, /data-phi-open-web-url="in-app"/)
})

test('user messages preserve single line breaks without corrupting fenced code', () => {
  const markup = renderUserMessage(
    [
      'Line 1',
      'Line 2',
      '',
      'Hard break  ',
      'Next line',
      '',
      '```sh',
      'echo a',
      'echo b',
      '```'
    ].join('\n')
  )

  assert.match(markup, /Line 1<br\/>\n?Line 2/)
  assert.match(markup, /Hard break<br\/>\n?Next line/)
  assert.doesNotMatch(markup, /<br\/>\n?<br\/>/)
  assert.match(markup, /echo a[\s\S]*\n[\s\S]*echo b/)
  assert.doesNotMatch(markup, /<pre[^>]*>[\s\S]*<br\/>[\s\S]*<\/pre>/)
})

test('user messages keep raw HTML escaped and omit heavy assistant-only expansions', () => {
  const markup = renderUserMessage(
    [
      'Use <sample_id> and <script>alert(1)</script>.',
      '',
      'Palette #ff0000 #00ff00 #0000ff and math $$x^2$$ and ![chart](https://example.com/chart.png)'
    ].join('\n')
  )

  assert.match(markup, /&lt;sample_id&gt;/)
  assert.match(markup, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(markup, /<script/)
  assert.doesNotMatch(markup, /<img/)
  assert.match(markup, /chart/)
  assert.doesNotMatch(markup, /data-phi-slot="markdown-color-palette"/)
  assert.doesNotMatch(markup, /katex/)
})

test('user messages render resource mentions in markdown prose while protecting code', () => {
  const resources: ChatResourceMention[] = [{ kind: 'skill', id: 'skill-1', name: 'grill-me' }]
  const markup = renderUserMessage('### 请使用 $grill-me\n示例：`grill-me`', { resources })

  assert.equal((markup.match(/data-phi-resource-mention="skill"/g) ?? []).length, 1)
  assert.match(markup, /<code[^>]*>grill-me<\/code>/)
})

test('user messages strip unsafe or relative links, preserve task list classes, and render plain fences', () => {
  const markup = renderUserMessage(
    [
      '[bad](javascript:alert(1)) and [rel](./data/a.tsv) and [ok](https://example.com)',
      '',
      '- [x] done item',
      '- [ ] todo item',
      '',
      '```',
      'plain fenced line',
      '```'
    ].join('\n')
  )

  assert.equal((markup.match(/<a\b/g) ?? []).length, 1)
  assert.match(markup, /href="https:\/\/example\.com"/)
  assert.match(markup, /bad and rel and/)
  assert.match(markup, /class="[^"]*contains-task-list[^"]*"/)
  assert.match(markup, /data-phi-markdown-code-language="plain"/)
  assert.match(markup, /plain fenced line/)
})

test('user messages stay left-aligned without inter-character justification on long paths', () => {
  const markup = renderUserMessage(
    [
      'DATA (already computed):',
      '',
      '- Merged table: /Users/example/.phi/workspace/results/biomnibench_public50_vs_official.csv'
    ].join('\n')
  )

  assert.match(markup, /text-align:left/)
  assert.doesNotMatch(markup, /text-align:justify/)
  assert.doesNotMatch(markup, /text-justify:inter-character/)
})
