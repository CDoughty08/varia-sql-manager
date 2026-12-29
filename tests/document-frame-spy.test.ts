// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { DocumentFrameView, type FrameSection } from '../src/renderer/src/kit/DocumentFrame'
import { initialFrameState, type FrameState } from '../src/renderer/src/kit/document-frame'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

describe('DocumentFrame section spy while working in a bottom section', () => {
  it('keeps References marked when a form inside it grows the page, and releases on wheel, scrollbar or focus in another section', async () => {
    let scrollHeight = 1000
    let scrollTop = 0
    const tops = [0, 300, 580, 820]
    let currentState: FrameState | undefined
    const flushFrame = () => act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())) })

    function Host() {
      const [expanded, setExpanded] = useState(false)
      const sections: FrameSection[] = [
        { id: 'general', title: 'General', content: createElement('button', { type: 'button', id: 'btn-general' }, 'General action') },
        { id: 'packages', title: 'Packages', content: createElement('p', null, 'Packages') },
        { id: 'parameters', title: 'Parameters', content: createElement('p', null, 'Parameters') },
        {
          id: 'references', title: 'References',
          content: createElement('div', null,
            createElement('button', { type: 'button', id: 'btn-add-ref', onClick: () => setExpanded(true) }, 'Add reference'),
            expanded ? createElement('div', { id: 'ref-panel' }, 'Browse environments') : null
          )
        }
      ]
      const [frame, setFrame] = useState<FrameState>(() => initialFrameState(sections))
      currentState = frame
      return createElement(DocumentFrameView, { id: 'doc', title: 'Loads', sections, frame, onFrame: setFrame })
    }

    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    act(() => root.render(createElement(Host)))

    const column = host.querySelector<HTMLElement>('.document-sections')!
    Object.defineProperties(column, {
      clientHeight: { configurable: true, get: () => 400 },
      clientWidth: { configurable: true, get: () => 600 },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value } }
    })
    column.getBoundingClientRect = () => new DOMRect(0, 0, 616, 400)
    for (const [index, section] of [...column.querySelectorAll<HTMLElement>(':scope > [data-section]')].entries()) {
      Object.defineProperty(section, 'offsetTop', { configurable: true, get: () => tops[index] })
    }

    // Choosing References scrolls to the max (600) where Parameters is at the top (580) and References heading is at 820 (in view).
    const navButton = (id: string) => host.querySelector<HTMLButtonElement>(`.document-nav-item[data-section="${id}"]`)!
    act(() => {
      navButton('references').click()
      scrollTop = 600
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('references')

    // Clicking Add reference inside References grows the page (scrollHeight increases so !atEnd) and the browser scrolls down slightly.
    const addButton = host.querySelector<HTMLButtonElement>('#btn-add-ref')!
    act(() => {
      addButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 120, clientY: 200 }))
      addButton.focus()
      addButton.click()
      scrollHeight = 1350
      scrollTop = 640
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('references')

    // Moving focus to a control inside General releases the hold so subsequent scroll follows the top heading.
    const generalButton = host.querySelector<HTMLButtonElement>('#btn-general')!
    act(() => {
      generalButton.focus()
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('parameters')

    // Choosing References again and turning the wheel releases the hold immediately.
    act(() => {
      navButton('references').click()
      scrollTop = 640
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('references')
    act(() => {
      column.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -40 }))
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('parameters')

    // Choosing References again and pressing the column's scrollbar track (clientX >= clientWidth) also releases the hold.
    act(() => {
      navButton('references').click()
      scrollTop = 640
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('references')
    act(() => {
      column.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 608, clientY: 120 }))
      column.dispatchEvent(new Event('scroll'))
    })
    await flushFrame()
    expect(currentState?.section).toBe('parameters')
  })
})
