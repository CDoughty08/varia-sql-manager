// @vitest-environment happy-dom
// EndInput and PathText: a path or a file's name that does not fit shows its end, which tells one file from another.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cellText } from '../src/renderer/src/grid/row-copy'
import EndInput from '../src/renderer/src/kit/EndInput'
import ListBox from '../src/renderer/src/kit/ListBox'
import PathText from '../src/renderer/src/kit/PathText'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })

const folder = 'C:\\Program Files\\Microsoft SQL Server\\MSSQL17.MSSQLSERVER\\MSSQL\\Backup\\'

function mount(value: string, onBlur?: () => void) {
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  const show = (next: string) => act(() => { root.render(createElement(EndInput, { value: next, className: 'wide', placeholder: 'Sales.mdf', onBlur, onChange: () => {} })) })
  show(value)
  cleanups.push(() => { act(() => { root.unmount() }); container.remove() })
  return { input: container.querySelector('input')!, cell: container, show }
}

describe('a field that shows its value\'s end', () => {
  it('scrolls to the end when drawn, when its value changes and when it is left, and never while it is edited', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(400)
    const left = vi.fn(), { input, show } = mount(`${folder}Sales.bak`, left)
    expect([input.className, input.scrollLeft]).toEqual(['end-input wide', 400])
    input.scrollLeft = 0
    show(`${folder}Sales_log.trn`)
    expect(input.scrollLeft).toBe(400)
    act(() => input.focus())
    input.scrollLeft = 7
    show(`${folder}Sales_diff.bak`)
    expect(input.scrollLeft).toBe(7)
    act(() => input.blur())
    expect([input.scrollLeft, left.mock.calls.length]).toEqual([400, 1])
  })
  it('keeps a default name\'s own direction, and copies it without the marks that do', () => {
    const { input, cell } = mount('')
    expect(input.placeholder).toBe('\u2066Sales.mdf\u2069')
    expect(cellText(cell)).toBe('Sales.mdf')
  })
})

describe('a path in a list', () => {
  it('gives the folder and the file\'s name apart, so only the folder is cut', () => {
    const parts = (path: string) => [...renderToStaticMarkup(createElement(PathText, { path })).matchAll(/<bdi class="path-text-(folder|name)">([^<]*)/g)].map(([, part, text]) => [part, text])
    expect(parts(`${folder}Sales.bak`)).toEqual([['folder', folder], ['name', 'Sales.bak']])
    expect(parts('/var/opt/mssql/data/Sales.bak')).toEqual([['folder', '/var/opt/mssql/data/'], ['name', 'Sales.bak']])
    expect(parts('Sales.bak')).toEqual([['folder', ''], ['name', 'Sales.bak']])
  })
  it('names a list box\'s row by the whole path', () => {
    const list = (path?: boolean) => renderToStaticMarkup(createElement(ListBox, { id: 'media', labelledBy: 'caption', multiple: true, items: [{ value: 'a', label: `${folder}Sales.bak`, path }], selected: [], onChange: () => {} }))
    expect(list(true)).toContain(`aria-label="${folder}Sales.bak"`)
    expect(list(true)).toContain('<bdi class="path-text-name">Sales.bak</bdi>')
    expect(list()).not.toContain('path-text')
  })
})
