// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Legend, RunHistoryChart, RunHistoryTiles, shouldPlaceRunCardBelow } from '../src/renderer/src/ssis/RunHistory'
import { runHistory, type RunHistory } from '../src/renderer/src/ssis/run-page'
import { stylesheetRules } from './fixtures/css-rules'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

it('gives every run its whole column to point at, and a failure a bar no short run is', () => {
  const height = 112
  const ran = (id: number, status: number, seconds: number) => ({ id, status, started: '2026-12-10T01:00:00Z', ended: new Date(Date.parse('2026-12-10T01:00:00Z') + seconds * 1000).toISOString() })
  const history = runHistory([ran(1, 7, 7200), ran(2, 7, 1), ran(3, 4, 1), ran(4, 6, 1)], 1)
  // As text: the test's DOM drops a max() height.
  const chart = renderToStaticMarkup(createElement(RunHistoryChart, { history, height, label: 'Runs', onOpen: vi.fn() }))
  const least = (id: number) => new RegExp(`<button[^>]*data-run="${id}"[^>]*max\\((\\d+)px`).exec(chart)?.[1]
  expect([least(2), least(3), least(4)]).toEqual(['3', '8', '8'])
  expect(chart).toContain(`--ssis-history-height:${height}px`)
  const area = stylesheetRules().find(rule => rule.selector === '.ssis-history-bar::before')!.declarations
  expect(area).toContainEqual({ property: 'height', value: 'var(--ssis-history-plot)' })
  expect(stylesheetRules().find(rule => rule.selector === '.ssis-history-chart')!.declarations).toContainEqual({ property: '--ssis-history-plot', value: 'calc(var(--ssis-history-height) - 19px)' })
})

it('writes nothing over the bars: This run, and the numbers of the runs picked to compare, stand in the row over the plot', () => {
  const ran = (id: number, seconds: number) => ({ id, status: 7, started: '2026-12-10T01:00:00Z', ended: new Date(Date.parse('2026-12-10T01:00:00Z') + seconds * 1000).toISOString() })
  const history = runHistory([ran(3, 60), ran(2, 60), ran(1, 60)], 3)
  document.body.innerHTML = renderToStaticMarkup(createElement(RunHistoryChart, { history, height: 112, label: 'Runs', compareSelection: [2, 1], onOpen: vi.fn() }))
  expect([...document.querySelectorAll('.ssis-history-bar')].map(bar => bar.textContent)).toEqual(['1', '2', 'This run'])
  // The median is a line; its value is in the legend.
  expect(document.querySelector('.ssis-history-median')!.textContent).toBe('')
  const css = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
  expect(css('.ssis-history-mark')).toMatchObject({ position: 'absolute', bottom: 'var(--ssis-history-plot)' })
  expect(css('.ssis-history-chart')['margin-top']).toBe('calc(var(--varia-line-xs) + var(--varia-space-1))')
  // Over bars narrower than a digit the two numbers grow apart, with a gap: never 12.
  expect(css('.ssis-history-bar[data-compare-selected] > .ssis-history-mark')).toEqual({ 'padding-inline': 'var(--varia-space-0)' })
  expect(css('.ssis-history-bar[data-compare-selected="right"] > .ssis-history-mark')).toEqual({ right: 'auto', left: '0' })
  // A picked run is outlined inside its bar, the grid's run around it.
  // The outline is at most 2px and at most 15% of a bar, whose width is the plot's over their number: a thin bar still shows its colour.
  expect(css('.ssis-history-plot > .ssis-history-bar[data-compare-selected]')['box-shadow']).toBe('inset 0 0 0 min(2px, 15cqi / var(--ssis-history-bars)) var(--varia-foreground)')
  expect(document.querySelector('.ssis-history-chart')!.getAttribute('style')).toContain('--ssis-history-bars:3')
})

it('keeps the Median tile caption short and names the duration for assistive technology', () => {
  const history = runHistory([{ id: 1, status: 7, started: '2026-12-10T01:00:00Z', ended: '2026-12-10T01:01:00Z' }], 1)
  document.body.innerHTML = renderToStaticMarkup(createElement(RunHistoryTiles, { history }))
  const median = document.querySelector('[aria-label^="Median:"]')!
  expect(median.querySelector('.tile-context')!.textContent).toBe('of the succeeded runs')
  expect(median.getAttribute('aria-label')).toContain('usual duration of the succeeded runs')
})

it('names the median in the legend with its value, and not at all while no run succeeded', () => {
  const ran = (id: number, status: number) => ({ id, status, started: '2026-12-10T01:00:00Z', ended: '2026-12-10T01:01:00Z' })
  const legend = (status: number) => {
    document.body.innerHTML = renderToStaticMarkup(createElement(Legend, { history: runHistory([ran(3, status), ran(2, status), ran(1, status)], 3) }))
    return document.body.textContent
  }
  expect(legend(7)).toContain('Median 00:01:00')
  expect(legend(4)).toContain('Failed')
  expect(legend(4)).not.toContain('Median')
})

describe('RunHistory card placement regression coverage', () => {
  it('computes below-plot placement cleanly from plot headroom or fallback card rect', () => {
    expect(shouldPlaceRunCardBelow(40, 120, 80, { top: 200, bottom: 320, height: 120 })).toBe(false)
    expect(shouldPlaceRunCardBelow(40, 10, 80, { top: 124, bottom: 244, height: 120 })).toBe(false)
    expect(shouldPlaceRunCardBelow(40, 10, 80, { top: 123, bottom: 243, height: 120 })).toBe(true)
    expect(shouldPlaceRunCardBelow(40, 39, 80, { top: 0, bottom: 0, height: 0 })).toBe(true)
    expect(shouldPlaceRunCardBelow(40, 40, 80, { top: 0, bottom: 0, height: 0 })).toBe(false)
  })

  it('updates RunCard data-place on mount, .ssis-page scroll, and .ssis-page resize without remounting', () => {
    let clipTop = 0
    let clipHeight = 680
    let plotTop = 260
    const origRect = HTMLElement.prototype.getBoundingClientRect
    const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = []
    const origResizeObserver = window.ResizeObserver
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 1

    window.ResizeObserver = class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Set<Element> }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set() }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.add(target) }
      unobserve(target: Element) { this.entry.targets.delete(target) }
      disconnect() { this.entry.targets.clear() }
    } as unknown as typeof ResizeObserver
    window.requestAnimationFrame = cb => {
      const id = nextFrame++
      frames.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = id => { frames.delete(id) }
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains('ssis-page')) {
        return { top: clipTop, left: 0, width: 1000, height: clipHeight, right: 1000, bottom: clipTop + clipHeight, x: 0, y: clipTop, toJSON: () => ({}) }
      }
      if (this.classList.contains('ssis-history-plot')) {
        return { top: plotTop, left: 40, width: 800, height: 140, right: 840, bottom: plotTop + 140, x: 40, y: plotTop, toJSON: () => ({}) }
      }
      if (this.classList.contains('ssis-history-card')) {
        return { top: plotTop - 110, left: 100, width: 220, height: 100, right: 320, bottom: plotTop - 10, x: 100, y: plotTop - 110, toJSON: () => ({}) }
      }
      return origRect.call(this)
    }
    cleanups.push(() => {
      HTMLElement.prototype.getBoundingClientRect = origRect
      window.ResizeObserver = origResizeObserver
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    })

    const flushFrames = () => {
      act(() => {
        for (const [id, cb] of [...frames.entries()]) {
          frames.delete(id)
          cb(performance.now())
        }
      })
    }

    const triggerPageResize = () => {
      for (const observer of observers) {
        const hit = [...observer.targets].find(target => target.classList.contains('ssis-page'))
        if (hit) observer.callback([{ target: hit } as ResizeObserverEntry], {} as ResizeObserver)
      }
      flushFrames()
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    const history: RunHistory = {
      top: 120,
      median: 40,
      finished: 2,
      succeeded: 2,
      failed: 0,
      streak: 2,
      axis: [{ index: 0, text: 'Today' }],
      bars: [
        { id: 101, height: 0.35, outcome: 'succeeded', current: false, status: 7, seconds: 42, label: 'Run 101' },
        { id: 102, height: 0.45, outcome: 'succeeded', current: true, status: 7, seconds: 54, label: 'Run 102' }
      ]
    }

    act(() => {
      root.render(createElement(
        'div',
        { className: 'ssis-page' },
        createElement(RunHistoryChart, { history, height: 140, label: 'Daily.dtsx history', onOpen: vi.fn() })
      ))
    })

    const page = host.querySelector<HTMLElement>('.ssis-page')!
    const bar = host.querySelector<HTMLButtonElement>('.ssis-history-bar')!
    act(() => { bar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    expect(host.querySelector('.ssis-history-card')).toBeTruthy()
    act(() => { page.dispatchEvent(new Event('scroll')) })
    expect(host.querySelector('.ssis-history-card')).toBeNull()
    act(() => { bar.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })) })
    expect(host.querySelector('.ssis-history-card')).toBeTruthy()
    act(() => { bar.focus() })

    const card = host.querySelector<HTMLElement>('.ssis-history-card')!
    expect(card).toBeTruthy()
    expect(card.getAttribute('data-place')).toBeNull()

    // Scrolling .ssis-page so the plot sits near clipTop flips the existing card below without remounting.
    plotTop = 60
    act(() => { page.dispatchEvent(new Event('scroll')) })
    flushFrames()
    expect(card.getAttribute('data-place')).toBe('below')

    // Expanding .ssis-page / headroom restores above placement via ResizeObserver.
    clipHeight = 800
    plotTop = 260
    triggerPageResize()
    expect(card.getAttribute('data-place')).toBeNull()

    // Shrinking the viewport height drops headroom below cardHeight + 4 again -> data-place="below".
    clipHeight = 420
    plotTop = 80
    triggerPageResize()
    expect(card.getAttribute('data-place')).toBe('below')
    // Disconnected fixed tabs retain the detail cards but cannot navigate to another run.
    act(() => root.render(createElement('div', { className: 'ssis-page' },
      createElement(RunHistoryChart, { history, height: 140, label: 'Daily.dtsx history' }))))
    expect(bar.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(bar)
  })
})
