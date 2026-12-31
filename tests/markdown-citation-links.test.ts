import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import MarkdownContent from '../src/renderer/src/components/MarkdownContent'

function renderMarkdown(text: string): string {
  return renderToStaticMarkup(
    createElement(ThemeProvider, { theme: createTheme() }, createElement(MarkdownContent, { text }))
  ).replace(/<style[^>]*>[\s\S]*?<\/style>/g, '')
}

test('MarkdownContent auto-links plain DOI and PMID citations inside tables and prose', () => {
  const md = [
    '| 研究 | 出处 |',
    '| --- | --- |',
    '| Hassan 2009 | *Hepatology*; DOI 10.1002/hep.22793; PMID 19399911 |',
    '| Kornerup 2025 | *Hepatol Commun* 2025;9:e0841; DOI 10.1097/HC9.0000000000000841; PMID 41961637 |'
  ].join('\n')

  const html = renderMarkdown(md)
  assert.match(html, /href="https:\/\/doi\.org\/10\.1002\/hep\.22793"/)
  assert.match(html, />DOI 10\.1002\/hep\.22793<\/span><\/a>/)
  assert.match(html, /href="https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/19399911\/"/)
  assert.match(html, />PMID 19399911<\/span><\/a>/)
  assert.match(html, /href="https:\/\/doi\.org\/10\.1097\/HC9\.0000000000000841"/)
  assert.match(html, /href="https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/41961637\/"/)
})

test('MarkdownContent preserves balanced parentheses in DOIs and trims trailing punctuation', () => {
  const md = 'See (DOI: 10.1016/S0140-6736(20)30183-5; PMCID: PMC1234567; arXiv:2301.07041v2).'
  const html = renderMarkdown(md)

  assert.match(html, /href="https:\/\/doi\.org\/10\.1016\/S0140-6736\(20\)30183-5"/)
  assert.match(html, />DOI: 10\.1016\/S0140-6736\(20\)30183-5<\/span><\/a>; /)
  assert.match(html, /href="https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC1234567\/"/)
  assert.match(html, /href="https:\/\/arxiv\.org\/abs\/2301\.07041v2"/)
  assert.match(html, />arXiv:2301\.07041v2<\/span><\/a>\)\./)
})

test('MarkdownContent does not double-link existing anchors or linkify inside code', () => {
  const md = [
    '[DOI 10.1002/hep.22793](https://doi.org/10.1002/hep.22793)',
    '',
    'Inline `DOI 10.1002/hep.99999; PMID 12345678` stays plain.',
    '',
    '```txt',
    'DOI 10.1002/hep.88888',
    'PMID 87654321',
    '```'
  ].join('\n')

  const html = renderMarkdown(md)
  const doiMatches = html.match(/href="https:\/\/doi\.org\/10\.1002\/hep\.22793"/g) ?? []
  assert.equal(doiMatches.length, 1)
  assert.doesNotMatch(html, /hep\.99999"/)
  assert.doesNotMatch(html, /12345678\//)
  assert.doesNotMatch(html, /hep\.88888"/)
  assert.doesNotMatch(html, /87654321\//)
})

test('MarkdownContent does not swallow adjacent CJK text, CJK parens, or semicolon-delimited PMIDs', () => {
  const md = [
    '详见 DOI 10.1002/hep.22793，提示甲减与风险升高相关。',
    '参考 DOI 10.1016/j.cgh.2006.07.011（见表1）。',
    '合并写法：DOI 10.1097/HC9.0000000000000841;PMID 41961637'
  ].join('\n\n')

  const html = renderMarkdown(md)
  assert.match(html, /href="https:\/\/doi\.org\/10\.1002\/hep\.22793"/)
  assert.match(html, />DOI 10\.1002\/hep\.22793<\/span><\/a>，提示/)
  assert.match(html, /href="https:\/\/doi\.org\/10\.1016\/j\.cgh\.2006\.07\.011"/)
  assert.match(html, />DOI 10\.1016\/j\.cgh\.2006\.07\.011<\/span><\/a>（见表1）/)
  assert.match(html, /href="https:\/\/doi\.org\/10\.1097\/HC9\.0000000000000841"/)
  assert.match(html, /href="https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/41961637\/"/)
})
