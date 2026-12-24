import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement, type ReactElement, type ReactNode } from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import ts from 'typescript'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { WorkspaceSidebarMode } from '../src/renderer/src/lib/workspaceSidebar'

setUiLanguage('zh-CN')

type Panel = ReactElement<{
  'data-phi-retained-sidebar'?: WorkspaceSidebarMode
  sx?: { display: string }
  children?: ReactNode
}>

function sidebarHarness(): (
  mode: WorkspaceSidebarMode,
  open?: boolean,
  scopeKey?: string
) => Panel {
  const path = 'src/renderer/src/components/RetainedCatalogSidebars.tsx'
  const source = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }
  }).outputText
  let retained: unknown
  const exports: Record<string, unknown> = {}
  runInNewContext(source, {
    exports,
    require: (module: string) => {
      if (module === 'react/jsx-runtime') return jsxRuntime
      if (module === '@mui/material') return { Box: 'div' }
      if (module === 'react') {
        return {
          useState: (initial: unknown) => {
            retained ??= initial
            return [retained, (next: unknown) => (retained = next)]
          }
        }
      }
      throw new Error(`Unexpected import: ${module}`)
    }
  })
  const render = exports.RetainedCatalogSidebars as (props: {
    mode: WorkspaceSidebarMode
    open: boolean
    scopeKey: string
    renderPanel: (mode: WorkspaceSidebarMode, visible: boolean) => ReactNode
  }) => Panel
  return (mode, open = true, scopeKey = '/project-a') =>
    render({
      mode,
      open,
      scopeKey,
      renderPanel: (mode, visible) => createElement('section', { id: mode, 'data-active': visible })
    })
}

function retainedPanels(tree: Panel): Panel[] {
  return (tree.props.children as [Panel[], ReactNode])[0]
}

test('closing and revisiting catalogs keeps their mounted panel keys and state slots', () => {
  const render = sidebarHarness()
  const initial = retainedPanels(render('skills'))[0]
  const hidden = retainedPanels(render('skills', false))[0]
  assert.equal(hidden.key, initial.key)
  assert.equal(hidden.props.sx?.display, 'none')
  assert.equal(
    (hidden.props.children as ReactElement<{ 'data-active': boolean }>).props['data-active'],
    false
  )

  const switched = retainedPanels(render('plugins'))
  assert.equal(switched.length, 2)
  assert.equal(switched[0].key, initial.key)
  assert.equal(switched[0].props.sx?.display, 'none')
  assert.equal(switched[1].props.sx?.display, 'flex')

  const restored = retainedPanels(render('skills'))
  assert.equal(restored[0].key, initial.key)
  assert.equal(restored[0].props.sx?.display, 'flex')
  assert.equal(restored[1].props.sx?.display, 'none')
})

test('workspace changes discard previous catalog panels instead of carrying project browsing state', () => {
  const render = sidebarHarness()
  const original = retainedPanels(render('skills'))[0]
  render('plugins')
  const next = retainedPanels(render('skills', true, '/project-b'))
  assert.equal(next.length, 1)
  assert.notEqual(next[0].key, original.key)
  assert.equal(next[0].props['data-phi-retained-sidebar'], 'skills')
  assert.equal(retainedPanels(render('skills', false, '/project-c')).length, 0)
})

test('unvisited catalogs and filesystem or session controllers are not retained', () => {
  const render = sidebarHarness()
  assert.equal(retainedPanels(render('skills', false)).length, 0)
  render('skills')
  for (const mode of ['files', 'runtime', 'conversations', 'projects'] as const) {
    const tree = render(mode)
    assert.equal(retainedPanels(tree).length, 1)
    assert.equal(retainedPanels(tree)[0].props.sx?.display, 'none')
    const active = (tree.props.children as [Panel[], Panel])[1]
    assert.equal((active.props as { id?: string }).id, mode)
  }
})

function activityClick(mode: WorkspaceSidebarMode): { selected: string[]; refreshes: number } {
  const path = 'src/renderer/src/AppActivityBar.tsx'
  const syntax = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  let click: ts.ArrowFunction | undefined
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(syntax) === 'WorkspaceSidebarNavButton'
    ) {
      const attribute = node.attributes.properties.find(
        (property) => ts.isJsxAttribute(property) && property.name.getText(syntax) === 'onClick'
      )
      if (
        attribute &&
        ts.isJsxAttribute(attribute) &&
        attribute.initializer &&
        ts.isJsxExpression(attribute.initializer) &&
        attribute.initializer.expression &&
        ts.isArrowFunction(attribute.initializer.expression)
      )
        click = attribute.initializer.expression
    }
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  assert.ok(click)
  const code = ts.transpileModule(`const click = ${click.getText(syntax)}; click(event);`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const selected: string[] = []
  runInNewContext(code, {
    mode,
    event: {},
    onSelectWorkspaceSidebarMode: (sidebar: string) => selected.push(sidebar)
  })
  return { selected, refreshes: 0 }
}

for (const mode of [
  'conversations',
  'projects',
  'files',
  'runtime',
  'plugins',
  'skills',
  'mcp',
  'wrappers'
] as const) {
  test(`${mode} activity navigation routes directly through onSelectWorkspaceSidebarMode`, () => {
    assert.deepEqual(activityClick(mode), { selected: [mode], refreshes: 0 })
  })
}

function activityButton(): (props: Record<string, unknown>) => ReactElement<{
  title: string
  placement: string
  enterDelay: number
  describeChild?: boolean
  children: Panel
}> {
  const path = 'src/renderer/src/AppActivityBar.tsx'
  const syntax = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const declaration = syntax.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'WorkspaceSidebarNavButton'
  )
  assert.ok(declaration)
  const code = ts.transpileModule(`${declaration.getText(syntax)}\nWorkspaceSidebarNavButton`, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX
    }
  }).outputText
  const render = runInNewContext(code, {
    exports: {},
    require: (module: string) => {
      assert.equal(module, 'react/jsx-runtime')
      return jsxRuntime
    },
    useUiLanguage: getUiLanguage,
    activityBarTooltipDelayMs: 350,
    IconButton: 'button',
    Tooltip: 'tooltip',
    activityBarButtonSx: () => ({})
  }) as ReturnType<typeof activityButton>
  return render
}

test('activity bar nav buttons show lightweight right-placed text tooltips and blur on pointer click', () => {
  const render = activityButton()
  let blurred = 0
  let clicked = 0
  for (const active of [false, true]) {
    const tooltip = render({
      label: '技能',
      icon: 'span',
      active,
      onClick: () => clicked++
    })
    assert.equal(tooltip.type, 'tooltip')
    assert.equal(tooltip.props.title, '技能')
    assert.equal(tooltip.props.placement, 'right')
    assert.equal(tooltip.props.enterDelay, 350)
    assert.equal(tooltip.props.describeChild, undefined)
    const navButton = tooltip.props.children as ReactElement<{ 'aria-pressed'?: boolean }>
    assert.equal(navButton.props['aria-pressed'], active)
  }

  const button = render({
    label: '对话',
    icon: 'span',
    active: false,
    onClick: () => clicked++
  }).props.children as ReactElement<{
    onClick: (event: unknown) => void
  }>

  button.props.onClick({
    detail: 1,
    currentTarget: { blur: () => blurred++ }
  })
  assert.equal(blurred, 1)
  assert.equal(clicked, 1)
})

test('workspace activity buttons apply selected theme color to every icon implementation', () => {
  const activityBarSource = readFileSync('src/renderer/src/AppActivityBar.tsx', 'utf8')

  assert.match(activityBarSource, /function activityBarButtonSx\(active: boolean\)/)
  assert.match(activityBarSource, /color: active \? 'primary\.main' : 'text\.secondary'/)
  assert.match(activityBarSource, /'& svg': \{\s*color: 'inherit'\s*\}/)
  assert.match(
    activityBarSource,
    /mode: 'wrappers', label: resourceUi\.wrappers, icon: NavWrappersIcon/
  )
  assert.match(
    activityBarSource,
    /navigationItems\.find\(\(\{ mode \}\) => isWorkspaceSidebarModeExpanded\(mode\)\)\?\.mode \?\? null/
  )
  assert.match(activityBarSource, /active=\{activeMode === mode\}/)
  assert.match(
    activityBarSource,
    /prev\.isWorkspaceSidebarModeExpanded === next\.isWorkspaceSidebarModeExpanded/
  )
})
