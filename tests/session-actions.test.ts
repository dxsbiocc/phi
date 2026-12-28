import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { SessionRow } from '../src/renderer/src/components/session-sidebar/SessionRow'
import { editableSessionTitle, sessionTitle } from '../src/renderer/src/lib/sessionSidebarShared'
import type { SessionSummary } from '../src/renderer/src/types'

const session: SessionSummary = {
  id: 'session-a',
  path: 'session-a',
  created: '2026-09-06T00:00:00.000Z',
  modified: '2026-09-06T00:00:00.000Z',
  messageCount: 1,
  firstMessage: '测试模型是否可用',
  status: 'idle',
  unreadKind: null
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('conversation actions have a separate menu trigger beside the row', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(SessionRow, {
        session,
        isActive: false,
        nowMs: Date.now(),
        onSelect: () => undefined,
        onRename: () => undefined,
        onDelete: () => undefined
      })
    )
  )
  const rowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/SessionRow.tsx'),
    'utf8'
  )

  assert.match(markup, /data-phi-session-row-shell="true"/)
  assert.match(markup, /aria-label="更多会话操作"/)
  assert.doesNotMatch(markup, /aria-label="重命名"|aria-label="删除"/)
  assert.ok(
    rowSource.indexOf('className="session-actions"') > rowSource.indexOf('</ListItemButton>')
  )
  assert.match(
    rowSource,
    /const stopPointerDown = \(event: PointerEvent<HTMLButtonElement>\): void => event\.stopPropagation\(\)/
  )
  assert.match(rowSource, /onPointerDown=\{stopPointerDown\}/)
  const triggerStyles = rowSource
    .split('const sessionActionButtonSx = {')[1]
    ?.split('const sessionMenuItemSx')[0]
  assert.ok(triggerStyles)
  assert.doesNotMatch(triggerStyles, /border:|borderColor:|background\.paper|action\.selected/)
})

test('rename dialog edits the full title while the sidebar stays concise', () => {
  const longName = '长标题'.repeat(40)
  const namedSession = { ...session, name: longName }
  const dialogSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/session-actions/SessionRenamePanel.tsx'),
    'utf8'
  )

  assert.equal(editableSessionTitle(namedSession), longName)
  assert.notEqual(sessionTitle(namedSession), longName)
  assert.match(dialogSource, /data-phi-session-rename-dialog="true"/)
  assert.match(dialogSource, /aria-label=\{navigationCopy.newConversationTitle\}/)
})

test('opening conversation more-actions or context dialogs highlights the targeted row and keeps its trigger visible', () => {
  const inactiveMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme({ palette: { mode: 'dark' } }) },
      createElement(SessionRow, {
        session,
        isActive: false,
        isContextTarget: false,
        nowMs: Date.now(),
        onSelect: () => undefined,
        onRename: () => undefined,
        onDelete: () => undefined
      })
    )
  )
  assert.doesNotMatch(inactiveMarkup, /data-phi-session-context-open="true"/)
  assert.doesNotMatch(inactiveMarkup, /data-phi-session-target="true"/)

  const contextOpenMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme({ palette: { mode: 'dark' } }) },
      createElement(SessionRow, {
        session,
        isActive: false,
        isContextTarget: true,
        nowMs: Date.now(),
        onSelect: () => undefined,
        onRename: () => undefined,
        onDelete: () => undefined
      })
    )
  )
  assert.match(contextOpenMarkup, /data-phi-session-context-open="true"/)
  assert.match(contextOpenMarkup, /data-phi-session-target="true"/)
  assert.match(contextOpenMarkup, /opacity:1;pointer-events:auto/)
  assert.match(contextOpenMarkup, /padding-right:34px/)
  assert.doesNotMatch(contextOpenMarkup, /background-color:transparent !important/)

  const compare = (
    SessionRow as unknown as {
      compare: (left: Record<string, unknown>, right: Record<string, unknown>) => boolean
    }
  ).compare
  const baseProps = {
    session,
    isActive: false,
    isContextTarget: false,
    onSelect: () => undefined,
    onRename: () => undefined,
    onDelete: () => undefined
  }
  assert.equal(compare(baseProps, { ...baseProps, isContextTarget: true }), false)

  const sortableSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/SortableSidebarRows.tsx'),
    'utf8'
  )
  const sessionRowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/SessionRow.tsx'),
    'utf8'
  )
  assert.match(sortableSource, /<SessionRow[\s\S]{0,120}dragHandleProps=\{dragHandleProps\}/)
  assert.doesNotMatch(
    sortableSource
      .split('export function SortableSessionRow')[1]
      ?.split('type SortableProjectRowProps')[0] ?? '',
    /\{\.\.\.\(dragDisabled \? \{\} : listeners\)\}/
  )
  assert.ok(
    sessionRowSource.indexOf('{...dragHandleProps}') >
      sessionRowSource.indexOf('<ListItemButton') &&
      sessionRowSource.indexOf('{...dragHandleProps}') <
        sessionRowSource.indexOf('className="session-actions"') &&
      sessionRowSource.indexOf('{...dragHandleProps}') < sessionRowSource.indexOf('<Menu'),
    'dragHandleProps must sit on ListItemButton without wrapping session-actions IconButton or Menu/Dialog portals'
  )
  assert.match(sessionRowSource, /&:has\(\.session-actions :focus-visible\) \.session-actions/)
  assert.doesNotMatch(sessionRowSource, /&:focus-within \.session-actions/)

  const pinnedContextMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme({ palette: { mode: 'dark' } }) },
      createElement(SessionRow, {
        session,
        isActive: false,
        isPinned: true,
        isContextTarget: true,
        nowMs: Date.now(),
        onSelect: () => undefined,
        onRename: () => undefined,
        onDelete: () => undefined
      })
    )
  )
  assert.match(pinnedContextMarkup, /data-phi-session-pinned="true"[^>]*opacity:0/)
})
