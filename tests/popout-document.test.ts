// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { popoutStylesFallbackMs, preparePopoutDocument, unstyledBounds } from '../src/renderer/src/popouts/popout-document'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeChildWindow(): Window {
  const childDoc = document.implementation.createHTMLDocument('')
  const child = { document: childDoc, closed: false } as unknown as Window
  return child
}

describe('preparePopoutDocument (H23 FOUC guard & head MutationObserver filtering)', () => {
  it('hides the popout document while cloned external stylesheet links load and reveals once all settle', () => {
    const main = document.implementation.createHTMLDocument('Main')
    const linkA = main.createElement('link')
    linkA.setAttribute('rel', 'stylesheet')
    const linkB = main.createElement('link')
    linkB.setAttribute('rel', 'stylesheet')
    main.head.append(linkA, linkB)

    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Connect')
    cleanups.push(() => prepared.dispose())

    const clonedLinks = [...child.document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
    expect(clonedLinks).toHaveLength(2)
    expect(child.document.documentElement.style.opacity).toBe('0')
    expect(child.document.documentElement.style.overflow).toBe('hidden')
    expect(child.document.documentElement.style.visibility).toBe('')

    // Settling the first link keeps opacity and overflow held until the second settles too.
    clonedLinks[0].dispatchEvent(new Event('load'))
    expect(child.document.documentElement.style.opacity).toBe('0')
    expect(child.document.documentElement.style.overflow).toBe('hidden')

    // Error on the second link still reveals so a failed stylesheet never traps a hidden window.
    clonedLinks[1].dispatchEvent(new Event('error'))
    expect(child.document.documentElement.style.opacity).toBe('')
    expect(child.document.documentElement.style.overflow).toBe('')
  })

  it('reveals after popoutStylesFallbackMs if a cloned stylesheet link never emits load/error', async () => {
    vi.useFakeTimers()
    const main = document.implementation.createHTMLDocument('Main')
    const link = main.createElement('link')
    link.setAttribute('rel', 'stylesheet')
    main.head.append(link)

    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Options')
    cleanups.push(() => prepared.dispose())

    expect(child.document.documentElement.style.opacity).toBe('0')
    expect(child.document.documentElement.style.overflow).toBe('hidden')
    expect(child.document.documentElement.style.visibility).toBe('')
    // Theme/root attribute sync while waiting must not prematurely reveal the unstyled popout or restore scrollbars.
    main.documentElement.setAttribute('style', '--varia-dock-background: #111;')
    await Promise.resolve()
    await Promise.resolve()
    expect(child.document.documentElement.style.opacity).toBe('0')
    expect(child.document.documentElement.style.overflow).toBe('hidden')
    vi.advanceTimersByTime(popoutStylesFallbackMs - 1)
    expect(child.document.documentElement.style.opacity).toBe('0')
    expect(child.document.documentElement.style.overflow).toBe('hidden')
    vi.advanceTimersByTime(1)
    expect(child.document.documentElement.style.opacity).toBe('')
    expect(child.document.documentElement.style.overflow).toBe('')
    // After the fallback reveals the popout, subsequent root attribute changes must not re-hide it.
    main.documentElement.setAttribute('style', '--varia-dock-background: #222;')
    await Promise.resolve()
    await Promise.resolve()
    expect(child.document.documentElement.style.opacity).toBe('')
    expect(child.document.documentElement.style.overflow).toBe('')
  })

  it('holds its elements to the window\'s height until every cloned stylesheet has loaded, also past the fallback reveal', () => {
    vi.useFakeTimers()
    const main = document.implementation.createHTMLDocument('Main')
    for (let count = 0; count < 2; count++) {
      const link = main.createElement('link')
      link.setAttribute('rel', 'stylesheet')
      main.head.append(link)
    }
    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Object Explorer')
    cleanups.push(() => prepared.dispose())
    const bounded = () => [...child.document.head.querySelectorAll('style')].some(style => style.textContent === unstyledBounds)
    const [first, second] = child.document.head.querySelectorAll('link')

    expect(bounded()).toBe(true)
    first.dispatchEvent(new Event('load'))
    expect(bounded()).toBe(true)
    vi.advanceTimersByTime(popoutStylesFallbackMs)
    expect(child.document.documentElement.style.opacity).toBe('')
    expect(bounded()).toBe(true)
    second.dispatchEvent(new Event('load'))
    expect(bounded()).toBe(false)
  })

  it('takes the hold away with the frame, and holds nothing where the stylesheet is there already', () => {
    const main = document.implementation.createHTMLDocument('Main')
    const link = main.createElement('link')
    link.setAttribute('rel', 'stylesheet')
    main.head.append(link)
    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Object Explorer')
    expect(child.document.head.querySelector('style')?.textContent).toBe(unstyledBounds)
    prepared.dispose()
    expect(child.document.head.querySelector('style')).toBeNull()

    const loaded = makeChildWindow(), importNode = loaded.document.importNode.bind(loaded.document)
    loaded.document.importNode = ((node: Node, deep?: boolean) => Object.defineProperty(importNode(node, deep), 'sheet', { value: {} })) as Document['importNode']
    const ready = preparePopoutDocument(loaded, main, 'Object Explorer')
    cleanups.push(() => ready.dispose())
    expect(loaded.document.head.querySelector('style')).toBeNull()
    expect(loaded.document.documentElement.style.opacity).toBe('')
  })

  it('has the page\'s own style sheet end the hold', () => {
    expect(unstyledBounds).toContain('not style(--popout-styled: 1)')
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/^:root \{ --popout-styled: 1; \}$/m)
  })

  it('frees its elements when a stylesheet still loading leaves the main window', async () => {
    const main = document.implementation.createHTMLDocument('Main')
    const link = main.createElement('link')
    link.setAttribute('rel', 'stylesheet')
    main.head.append(link)
    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Object Explorer')
    cleanups.push(() => prepared.dispose())
    expect(child.document.head.querySelector('style')?.textContent).toBe(unstyledBounds)
    link.remove()
    await vi.waitFor(() => expect(child.document.head.querySelector('style, link')).toBeNull())
    expect(child.document.documentElement.style.opacity).toBe('')
  })

  it('does not hide visibility when main.head has only inline style elements', () => {
    const main = document.implementation.createHTMLDocument('Main')
    const style = main.createElement('style')
    style.textContent = '.popout-body { color: red; }'
    main.head.append(style)

    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'About')
    cleanups.push(() => prepared.dispose())

    expect(child.document.documentElement.style.opacity).toBe('')
    expect(child.document.documentElement.style.visibility).toBe('')
    expect([...child.document.head.querySelectorAll('style')].map(style => style.textContent)).toEqual(['.popout-body { color: red; }'])
  })

  it('ignores main document title mutations and only runs syncStyles on actual style/link changes', async () => {
    const main = document.implementation.createHTMLDocument('Query 1 - Varia')
    const style = main.createElement('style')
    style.textContent = 'body { margin: 0; }'
    main.head.append(style)

    const child = makeChildWindow()
    const prepared = preparePopoutDocument(child, main, 'Popout')
    cleanups.push(() => prepared.dispose())

    const querySpy = vi.spyOn(main.head, 'querySelectorAll')
    // Title changes on tab switch / dirty dot must not trigger syncStyles().
    main.title = 'Query 2 * - Varia'
    main.title = 'Query 3 - Varia'
    const titleEl = main.head.querySelector('title')!
    titleEl.textContent = 'Query 4 - Varia'
    await Promise.resolve()
    await Promise.resolve()
    expect(querySpy).not.toHaveBeenCalled()

    // Editing an inline <style> (HMR) or adding a new <style> DOES trigger syncStyles().
    style.textContent = 'body { margin: 4px; }'
    await Promise.resolve()
    await Promise.resolve()
    expect(querySpy).toHaveBeenCalledTimes(1)
    expect(child.document.head.querySelector('style')?.textContent).toBe('body { margin: 4px; }')

    // Adding a Monaco-owned style (<style data-monaco-style>) is ignored.
    querySpy.mockClear()
    const monacoStyle = main.createElement('style')
    monacoStyle.setAttribute('data-monaco-style', '')
    monacoStyle.textContent = '.monaco-editor {}'
    main.head.append(monacoStyle)
    await Promise.resolve()
    await Promise.resolve()
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('waits for the codicon icon font after stylesheets settle, and respects the fallback timeout (UI-243)', async () => {
    vi.useFakeTimers()
    const main = document.implementation.createHTMLDocument('Main')
    const link = main.createElement('link')
    link.setAttribute('rel', 'stylesheet')
    main.head.append(link)

    // 1. Stylesheet settles -> codicon face is unloaded -> stays held until fonts.load resolves.
    const child1 = makeChildWindow()
    let resolveFont!: () => void
    const load1 = vi.fn(() => new Promise<FontFace[]>(resolve => { resolveFont = () => resolve([]) }))
    Object.defineProperty(child1.document, 'fonts', {
      configurable: true,
      value: {
        [Symbol.iterator]: function* () { yield { family: '"codicon"', status: 'unloaded' } },
        load: load1
      }
    })
    const prep1 = preparePopoutDocument(child1, main, 'Connect')
    cleanups.push(() => prep1.dispose())
    expect(child1.document.documentElement.style.opacity).toBe('0')
    expect(child1.document.documentElement.style.overflow).toBe('hidden')
    expect(load1).not.toHaveBeenCalled()

    child1.document.head.querySelector('link')!.dispatchEvent(new Event('load'))
    expect(load1).toHaveBeenCalledWith('16px codicon')
    expect(child1.document.documentElement.style.opacity).toBe('0')
    expect(child1.document.documentElement.style.overflow).toBe('hidden')

    resolveFont()
    await Promise.resolve()
    await Promise.resolve()
    expect(child1.document.documentElement.style.opacity).toBe('')
    expect(child1.document.documentElement.style.overflow).toBe('')

    // 2. Inline <style> with an unloaded codicon font face still holds until loaded or fallback expires.
    const inlineMain = document.implementation.createHTMLDocument('Main')
    const style = inlineMain.createElement('style')
    style.textContent = '@font-face { font-family: "codicon"; }'
    inlineMain.head.append(style)
    const child2 = makeChildWindow()
    const load2 = vi.fn(() => new Promise<FontFace[]>(() => {}))
    Object.defineProperty(child2.document, 'fonts', {
      configurable: true,
      value: {
        [Symbol.iterator]: function* () { yield { family: 'codicon', status: 'loading' } },
        load: load2
      }
    })
    const prep2 = preparePopoutDocument(child2, inlineMain, 'Options')
    cleanups.push(() => prep2.dispose())
    expect(load2).toHaveBeenCalledWith('16px codicon')
    expect(child2.document.documentElement.style.opacity).toBe('0')
    expect(child2.document.documentElement.style.overflow).toBe('hidden')
    vi.advanceTimersByTime(popoutStylesFallbackMs)
    expect(child2.document.documentElement.style.opacity).toBe('')
    expect(child2.document.documentElement.style.overflow).toBe('')
  })

  describe('with a style sheet and the icon font both to wait for', () => {
    const unloadedFont = () => {
      const main = document.implementation.createHTMLDocument('Main'), link = main.createElement('link')
      link.setAttribute('rel', 'stylesheet')
      main.head.append(link)
      const child = makeChildWindow()
      let resolve!: () => void
      const load = vi.fn(() => new Promise<FontFace[]>(done => { resolve = () => done([]) }))
      Object.defineProperty(child.document, 'fonts', { configurable: true, value: { [Symbol.iterator]: function* () { yield { family: 'codicon', status: 'unloaded' } }, load } })
      const prepared = preparePopoutDocument(child, main, 'Options')
      cleanups.push(() => prepared.dispose())
      const { style } = child.document.documentElement
      return {
        prepared, load, style, fontLoads: () => resolve(),
        sheetLoads: () => child.document.head.querySelector('link')!.dispatchEvent(new Event('load')),
        held: () => [style.opacity, style.overflow].join(' ') === '0 hidden',
        shown: () => style.opacity === '' && style.overflow === '',
        bounded: () => [...child.document.head.querySelectorAll('style')].some(item => item.textContent === unstyledBounds)
      }
    }

    it('does not hide a window again for the font when its sheet loads after the fallback has shown it', () => {
      vi.useFakeTimers()
      const { load, sheetLoads, shown, bounded } = unloadedFont()
      vi.advanceTimersByTime(popoutStylesFallbackMs)
      expect([shown(), bounded()]).toEqual([true, true])
      sheetLoads()
      expect([shown(), bounded()]).toEqual([true, false])
      expect(load).not.toHaveBeenCalled()
    })

    it('frees the elements at the sheet and shows the window once the one limit for both has passed', () => {
      vi.useFakeTimers()
      const { load, sheetLoads, held, shown, bounded } = unloadedFont()
      vi.advanceTimersByTime(100)
      expect([held(), bounded()]).toEqual([true, true])
      sheetLoads()
      expect(load).toHaveBeenCalledTimes(1)
      expect([held(), bounded()]).toEqual([true, false])
      vi.advanceTimersByTime(popoutStylesFallbackMs - 101)
      expect(held()).toBe(true)
      vi.advanceTimersByTime(1)
      expect(shown()).toBe(true)
    })

    it('lets go of a window disposed while it waits for the font', async () => {
      vi.useFakeTimers()
      const { prepared, style, sheetLoads, fontLoads, held, shown } = unloadedFont()
      sheetLoads()
      expect(held()).toBe(true)
      prepared.dispose()
      expect(shown()).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      // The window is another frame's now: the font's answer leaves its styles alone.
      style.opacity = '0'
      style.overflow = 'hidden'
      fontLoads()
      await Promise.resolve()
      await Promise.resolve()
      expect(held()).toBe(true)
    })
  })
})
