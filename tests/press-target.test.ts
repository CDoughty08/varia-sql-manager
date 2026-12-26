// @vitest-environment happy-dom
import { expect, it, onTestFinished } from 'vitest'
import { keepPressTargets } from '../src/renderer/src/editor/press-target'

type Created = Parameters<Parameters<typeof keepPressTargets>[0]['editor']['onDidCreateEditor']>[0]

/** An editor that draws one line, as Monaco does: a pending change replaces the line's element. */
function setup() {
  const container = document.createElement('div'), other = document.createElement('p')
  document.body.append(container, other)
  onTestFinished(() => { container.remove(); other.remove() })
  let pending = false, disposed = () => {}, renders = 0
  const draw = (text = 'text') => {
    container.innerHTML = `<div class="view-line"><span class="${text}"></span></div>`
  }
  draw()
  let next: string | undefined
  const editor = {
    getContainerDomNode: () => container,
    onDidDispose: (listener: () => void) => { disposed = listener; return { dispose() {} } },
    render: () => { renders++; if (pending) { pending = false; draw(next) } }
  } as unknown as Parameters<Created>[0]
  keepPressTargets({ editor: { onDidCreateEditor: listener => { listener(editor); return { dispose() {} } } } })
  const seen: EventTarget[] = []
  container.addEventListener('mousedown', event => seen.push(event.target!), true)
  const press = (at: () => Element | null) => {
    document.elementFromPoint = at
    container.querySelector('span')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 5, clientY: 5 }))
  }
  return { container, other, press, seen, draw, change: (text?: string) => { pending = true; next = text }, dispose: () => disposed(), renders: () => renders }
}

it('gives a press on a line that a pending change redraws the element drawn there now', () => {
  const { container, press, seen, change } = setup()
  const before = container.querySelector('span')
  change()
  press(() => container.querySelector('span'))
  expect(container.querySelector('span')).not.toBe(before)
  expect(seen).toEqual([container.querySelector('span')])
})

it('gives a press on the text its line when a hint is drawn there, and a press on a hint the hint', () => {
  const { container, press, seen, change, draw } = setup()
  change('query-hint-inline')
  press(() => container.querySelector('span'))
  expect(seen[0]).toBe(container.querySelector('.view-line'))
  draw('query-hint-gap')
  change('query-hint-inline')
  press(() => container.querySelector('span'))
  expect(seen[1]).toBe(container.querySelector('.query-hint-inline'))
})

it('leaves other presses alone', () => {
  const { container, other, press, seen, change, dispose, renders } = setup()
  const still = container.querySelector('span')
  press(() => other)
  expect(seen).toEqual([still])
  // Something outside the editor covers the point.
  change()
  press(() => other)
  expect(seen[1]).toBe(still)
  dispose()
  press(() => other)
  expect(renders()).toBe(2)
})
