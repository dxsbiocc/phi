import assert from 'node:assert/strict'
import { createElement, type ComponentType, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/** Inspect event handlers in a component's element tree while honoring its React hooks. */
export function componentTree(render: () => ReactElement): ReactElement {
  let tree: ReactElement | undefined
  function Capture(): null {
    tree = render()
    return null
  }
  renderToStaticMarkup(createElement(Capture))
  assert.ok(tree)
  return tree
}

/**
 * Evaluates a function component or `React.memo`-wrapped function component one level deep
 * while honoring its React hooks, returning its immediate rendered ReactElement tree.
 */
export function shallowComponentTree<P extends object>(
  Component: ComponentType<P>,
  props: P
): ReactElement {
  const fn =
    typeof Component === 'object' &&
    Component !== null &&
    'type' in Component &&
    typeof (Component as { type?: unknown }).type === 'function'
      ? (Component as unknown as { type: (p: P) => ReactElement }).type
      : (Component as unknown as (p: P) => ReactElement)
  return componentTree(() => fn(props))
}
