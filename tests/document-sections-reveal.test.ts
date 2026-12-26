// @vitest-environment happy-dom
// AG-16: a link opens a document at a section it lists only once loaded (a job's History); the column scrolls there when it appears.
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { DocumentSections, type FrameSection } from '../src/renderer/src/kit/DocumentFrame'
import { initialFrameState, pendingReveal, revealSection, type FrameState } from '../src/renderer/src/kit/document-frame'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const general: FrameSection = { id: 'general', title: 'General', content: 'General' }
const history: FrameSection = { id: 'history', title: 'History', content: 'History' }

/** happy-dom lays nothing out: each section heading sits 300px below the one before it. */
function laidOut(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get(this: HTMLElement) { return this.id.endsWith('history') ? 300 : 0 } })
  return () => { if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetTop', descriptor) }
}

describe('DocumentSections reveal', () => {
  it('waits for a revealed section the frame does not list yet, then scrolls to it', async () => {
    cleanups.push(laidOut())
    const all = [general, history]
    const frame: FrameState = revealSection(initialFrameState(all), all, 'history')
    expect(pendingReveal(frame, [general])).toBe('history')
    expect(pendingReveal(frame, all)).toBeUndefined()
    expect(pendingReveal(initialFrameState(all), [general])).toBeUndefined()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const render = (sections: readonly FrameSection[]) => createElement(DocumentSections, { id: 'job-1', title: 'Nightly', sections, frame, onFrame: () => {} })
    // Loading: only General is listed, so nothing scrolls yet.
    await act(async () => { root.render(render([general])) })
    const column = host.querySelector<HTMLElement>('.document-content')!
    expect(column.scrollTop).toBe(0)
    // Loaded: History is listed and the column scrolls its heading to the top.
    await act(async () => { root.render(render(all)) })
    expect(column.scrollTop).toBe(300)
  })

  it('scrolls a mounted frame to a section the owner reveals again (a second link to an open job)', async () => {
    cleanups.push(laidOut())
    const all = [general, history]
    const start = initialFrameState(all)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const render = (frame: FrameState) => createElement(DocumentSections, { id: 'job-2', title: 'Nightly', sections: all, frame, onFrame: () => {} })
    await act(async () => { root.render(render(start)) })
    const column = host.querySelector<HTMLElement>('.document-content')!
    expect(column.scrollTop).toBe(0)
    await act(async () => { root.render(render(revealSection(start, all, 'history'))) })
    expect(column.scrollTop).toBe(300)
  })

  it('goes to the top for the first section when an introduction comes before it', async () => {
    cleanups.push(laidOut())
    const all = [history, general]
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const render = (lead?: string) => createElement(DocumentSections, { id: 'guide', title: 'Guide', lead, sections: all, frame: initialFrameState(all), onFrame: () => {} })
    const column = () => host.querySelector<HTMLElement>('.document-content')!
    const choose = async () => { await act(async () => { host.querySelector<HTMLButtonElement>('nav [data-section="history"]')!.click() }) }
    await act(async () => { root.render(render('What this guide covers')) })
    expect(column().firstChild?.textContent).toBe('What this guide covers')
    column().scrollTop = 900
    await choose()
    expect(column().scrollTop).toBe(0)
    // Without one the heading goes to the top, as for every other section.
    await act(async () => { root.render(render()) })
    await choose()
    expect(column().scrollTop).toBe(300)
  })

  it('goes to the top for a collapsed first section too, once it has opened', async () => {
    cleanups.push(laidOut())
    const all = [history, general]
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    let current = initialFrameState(all, { collapsed: ['history'] })
    const Guide = () => {
      const [frame, setFrame] = useState(current)
      current = frame
      return createElement(DocumentSections, { id: 'guide', title: 'Guide', lead: 'What this guide covers', sections: all, frame, onFrame: setFrame })
    }
    await act(async () => { root.render(createElement(Guide)) })
    const column = host.querySelector<HTMLElement>('.document-content')!
    column.scrollTop = 900
    await act(async () => { host.querySelector<HTMLButtonElement>('nav [data-section="history"]')!.click() })
    expect(current.collapsed).toEqual([])
    expect(column.scrollTop).toBe(0)
  })
})
