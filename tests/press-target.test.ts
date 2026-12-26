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
  const draw = () => { const line = document.createElement('span'); container.replaceChildren(line); return line }
  draw()
  const editor = {
    getContainerDomNode: () => container,
    onDidDispose: (listener: () => void) => { disposed = listener; return { dispose() {} } },
    render: () => { renders++; if (pending) { pending = false; draw() } }
  } as unknown as Parameters<Created>[0]
  keepPressTargets({ editor: { onDidCreateEditor: listener => { listener(editor); return { dispose() {} } } } })
  const seen: EventTarget[] = []
  container.addEventListener('mousedown', event => seen.push(event.target!))
  const press = (at: () => Element | null) => {
    document.elementFromPoint = at
    container.firstElementChild!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 5, clientY: 5 }))
  }
  return { container, other, press, seen, change: () => { pending = true }, dispose: () => disposed(), renders: () => renders }
}

it('gives a press on a line that a pending change redraws the element drawn there now', () => {
  const { container, press, seen, change } = setup()
  const before = container.firstElementChild
  change()
  press(() => container.firstElementChild)
  expect(container.firstElementChild).not.toBe(before)
  expect(seen).toEqual([container.firstElementChild])
})

it('leaves other presses alone', () => {
  const { container, other, press, seen, change, dispose, renders } = setup()
  const still = container.firstElementChild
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
