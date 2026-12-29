import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { onTestFinished } from 'vitest'
import { WorkbenchProvider } from '../../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../../src/renderer/src/core/workbench'
import { resolveBuiltin } from '../../src/shared/theme/resolve'
import { computed } from './css-cascade'
import { workbenchFixture } from './workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export const darkColors = resolveBuiltin('dark').colors

/** The workbench fixture with a theme, for components that draw charts. It goes with the test. */
export function themedWorkbench() {
  const fixture = workbenchFixture(), theme = { active: { colors: darkColors } }
  onTestFinished(() => fixture.dispose())
  return { fixture, workbench: { ...fixture, theme: { getSnapshot: () => theme, subscribe: () => () => {}, accent: () => undefined } } as unknown as Workbench }
}

/** A component in the page (happy-dom) until the test ends. */
export function mount<P extends object>(Component: ComponentType<P>, props: P, workbench: Workbench) {
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  const unmount = () => act(async () => { root.unmount(); host.remove() })
  onTestFinished(unmount)
  return {
    host, unmount,
    render: (next: P = props) => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Component, next) })) })
  }
}

/** What styles.css gives an element as it is drawn: its tag, classes, attributes and whether it is disabled. */
export function styleOf(element: Element): Map<string, string> {
  const attributes = [...element.attributes].filter(({ name }) => name !== 'class' && name !== 'style')
  return computed([element.tagName.toLowerCase(), ...[...element.classList].map(name => '.' + name),
    ...attributes.flatMap(({ name, value }) => [`[${name}]`, `[${name}="${value}"]`]), element.hasAttribute('disabled') ? ':disabled' : ':not(:disabled)'])
}
