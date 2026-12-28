import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { explorerFault } from '../src/renderer/src/explorer/ExplorerErrorBoundary'
import { Chip, ChipGroup, ChipTag } from '../src/renderer/src/kit/Chip'
import EmptyState from '../src/renderer/src/kit/EmptyState'
import { copyStatus, copyText, errorDetailsText, formatAge, formatClock, formatDateClock, formatInterval, liveIcon, liveLabel, maxErrorDetails, staleLabel, updatedLabel, type LiveStatus } from '../src/renderer/src/kit/format'
import InlineError from '../src/renderer/src/kit/InlineError'
import { LivePill, StaleBadge } from '../src/renderer/src/kit/LivePill'
import Skeleton, { maxSkeletonRows } from '../src/renderer/src/kit/Skeleton'
import StatusPill, { toneIcons } from '../src/renderer/src/kit/StatusPill'
import Tile, { tileName } from '../src/renderer/src/kit/Tile'
import { contrastPairs } from '../src/shared/theme/contrast-pairs'
import { motion, reducedMotionRoot } from '../src/shared/theme/metrics'
import { colorRegistry, cssVariable, type ColorKey } from '../src/shared/theme/registry'
import { isStatusTone, statusTones, tileTones, toneKeys } from '../src/shared/theme/tones'
import { computed, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

const html = (element: ReactElement) => renderToStaticMarkup(element)
const rules = stylesheetRules()
const declarationsOf = (selector: string, at: readonly string[] = []) => rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations)
const valueOf = (selector: string, property: string, at: readonly string[] = []) => declarationsOf(selector, at).find(declaration => declaration.property === property)?.value
const forced = ['@media (forced-colors: active)']
const at = (hours: number, minutes: number, seconds: number) => new Date(2026, 9, 22, hours, minutes, seconds).getTime()

const onChip = ['button', '.chip', '[aria-pressed="true"]', ':not(:disabled)']

describe('states kit words', () => {
  it('says intervals and ages as people do', () => {
    expect([500, 1000, 1500, 2000, 30_000, 60_000, 90_000, 3_600_000, 5_400_000].map(formatInterval)).toEqual(['500 ms', '1 s', '1.5 s', '2 s', '30 s', '1 min', '1 min 30 s', '1 h', '1 h 30 min'])
    expect([0, 999, 1000, 12_400, 59_999, 60_000, 3_599_999, 3_600_000, 47 * 3_600_000, 48 * 3_600_000, -5].map(formatAge))
      .toEqual(['just now', 'just now', '1 s ago', '12 s ago', '59 s ago', '1 min ago', '59 min ago', '1 h ago', '47 h ago', '2 d ago', 'just now'])
    expect(formatClock(at(22, 44, 3))).toBe('22:44:03')
    expect(formatClock(new Date(2026, 0, 2, 7, 5, 9))).toBe('07:05:09')
    expect([formatDateClock(new Date(2026, 0, 2, 19, 5, 9).getTime()), formatDateClock(Number.NaN)]).toEqual(['2026-01-02 19:05:09', 'time unavailable'])
  })
  it('labels a live view by what it is doing', () => {
    expect(liveLabel({ state: 'live', intervalMs: 2000 })).toBe('Live · every 2 s')
    expect(liveLabel({ state: 'slowed', intervalMs: 2000, effectiveMs: 4000 })).toBe('Live · slowed to 4 s')
    // Slowed to no more than the chosen interval is just live.
    expect(liveLabel({ state: 'slowed', intervalMs: 2000, effectiveMs: 2000 })).toBe('Live · every 2 s')
    expect(liveLabel({ state: 'paused', intervalMs: 2000 })).toBe('Paused')
    expect(liveLabel({ state: 'paused', intervalMs: 2000, pausedBy: 'user', filtersWait: true })).toBe('Paused · filters apply on resume')
    // Its tooltip says why, also where a narrow header cuts the words.
    expect(html(createElement(LivePill, { state: 'paused', intervalMs: 2000, pausedBy: 'user', filtersWait: true }))).toContain('title="The rows shown do not answer the filters. They are read again when you resume."')
    // Every status the live layer reports has its own words, and only a collecting view shows the dot.
    const statuses: LiveStatus[] = [{ state: 'connecting', intervalMs: 2000 }, { state: 'paused', intervalMs: 2000, pausedBy: 'user' }, { state: 'paused', intervalMs: 2000, pausedBy: 'hidden' },
      { state: 'dormant', intervalMs: 2000, pausedBy: 'hidden' }, { state: 'lost', intervalMs: 2000 }, { state: 'ended', intervalMs: 2000, ended: 'sourceEnded' },
      { state: 'ended', intervalMs: 2000, ended: 'disconnected' }, { state: 'ended', intervalMs: 2000, ended: 'failed' }, { state: 'ended', intervalMs: 2000, ended: 'cancelled' }, { state: 'ended', intervalMs: 2000 }]
    expect(statuses.map(liveLabel)).toEqual(['Starting…', 'Paused', 'Paused while hidden', 'Stopped while hidden', 'Stopped · backend unavailable', 'Finished', 'Disconnected', 'Stopped · failed', 'Stopped', 'Stopped'])
    expect(statuses.map(liveIcon)).toEqual(['circle-outline', 'debug-pause', 'debug-pause', 'debug-pause', 'debug-disconnect', 'pass', 'debug-disconnect', 'debug-stop', 'debug-stop', 'debug-stop'])
    expect([liveIcon({ state: 'live', intervalMs: 2000 }), liveIcon({ state: 'slowed', intervalMs: 2000, effectiveMs: 4000 })]).toEqual([undefined, undefined])
    expect(updatedLabel(undefined, 10_000)).toBe('Waiting for data')
    expect(updatedLabel(at(22, 44, 0), at(22, 44, 12))).toBe('Updated 12 s ago')
    expect(staleLabel(at(22, 44, 3), at(22, 44, 10), at(22, 44, 13) + 200)).toBe('Stale since 22:44:03 · retrying in 4 s')
    expect(staleLabel(at(22, 44, 3), at(22, 44, 10), at(22, 44, 10))).toBe('Stale since 22:44:03 · retrying now')
    expect(staleLabel(at(22, 44, 3), at(22, 44, 10))).toBe('Stale since 22:44:03')
  })
  it('copies details with the context, code, message and SQL Server numbers, bounded', () => {
    expect(errorDetailsText({ message: 'Invalid object name \'dbo.Nope\'.', code: 'SQL_ERROR', details: { number: 208, class: 16, state: 1, server: 'localhost' }, context: 'Loading Tables on localhost' }))
      .toBe('Loading Tables on localhost\nCode: SQL_ERROR\nMessage: Invalid object name \'dbo.Nope\'.\nSQL Server: Msg 208, Level 16, State 1, Server localhost')
    expect(errorDetailsText({ message: 'The backend stopped.' })).toBe('Message: The backend stopped.')
    expect(errorDetailsText({ message: 'Failed.', code: 'BACKEND_ERROR', extra: '  System.IO.FileNotFoundException\n' })).toBe('Code: BACKEND_ERROR\nMessage: Failed.\n\nSystem.IO.FileNotFoundException')
    // The backend's exception types for BACKEND_ERROR (the generic sentence hides them), and a connect failure's reason.
    expect(errorDetailsText({ message: 'The backend operation failed.', code: 'BACKEND_ERROR', details: { exception: 'System.DllNotFoundException (0x80131524)' }, context: 'Connecting to localhost' }))
      .toBe('Connecting to localhost\nCode: BACKEND_ERROR\nMessage: The backend operation failed.\nException: System.DllNotFoundException (0x80131524)')
    expect(errorDetailsText({ message: 'Not trusted.', code: 'SQL_ERROR', details: { number: -2146893019, class: 20, state: 0, server: 'sql01', reason: 'certificate' } }))
      .toBe('Code: SQL_ERROR\nMessage: Not trusted.\nSQL Server: Msg -2146893019, Level 20, State 0, Server sql01\nReason: certificate')
    const long = errorDetailsText({ message: 'x'.repeat(40_000) })
    expect(long).toHaveLength(maxErrorDetails)
    expect(long.endsWith('…')).toBe(true)
    // Object Explorer's fault copies the fault and its component stack after the sentence.
    expect(errorDetailsText(explorerFault('Error: Object Explorer test fault.\n\nComponent stack:\n    at ExplorerTree')))
      .toBe('Message: Object Explorer stopped because of a rendering error.\n\nError: Object Explorer test fault.\n\nComponent stack:\n    at ExplorerTree')
  })
  it('say what Copy details did, for the details shown now only', async () => {
    const text = 'Message: Could not load Tables.'
    const copied = await copyText(async () => ({ ok: true }), text)
    expect(copied).toEqual({ text, ok: true })
    expect(copyStatus(copied, text)).toBe('Details copied.')
    // Main refused it (over its limit, or no clipboard), or the call failed: never "copied".
    const refused = await copyText(async () => ({ ok: false }), text)
    expect(copyStatus(refused, text)).toBe('The details could not be copied.')
    const rejected = await copyText(() => Promise.reject(new Error('IPC closed')), text)
    expect(rejected).toEqual({ text, ok: false })
    expect(copyStatus(rejected, text)).toBe('The details could not be copied.')
    // A different error replaced the copied one, or nothing was copied yet.
    expect(copyStatus(copied, 'Message: Could not load Views.')).toBe('')
    expect(copyStatus(undefined, text)).toBe('')
  })
})

describe('states kit components', () => {
  it('draw one empty state with at most one filled action', () => {
    const markup = html(createElement(EmptyState, { className: 'workspace-empty', icon: 'file-code', title: 'No open queries', detail: 'Open or create a query.',
      actions: [{ label: 'New query', run: () => {}, primary: true }, { label: 'Open SQL file', run: () => {}, primary: true }] }))
    expect(markup).toBe('<div class="empty-state workspace-empty"><span class="codicon codicon-file-code empty-state-icon" data-icon="file-code" aria-hidden="true"></span><p class="empty-state-title">No open queries</p>'
      + '<p class="empty-state-detail">Open or create a query.</p><div class="empty-state-actions"><button type="button" class="primary">New query</button><button type="button">Open SQL file</button></div></div>')
    expect(html(createElement(EmptyState, { detail: 'Results were closed.' }))).toBe('<div class="empty-state"><p class="empty-state-detail">Results were closed.</p></div>')
  })
  it('show an inline error as a live sentence with its actions and Copy details', () => {
    const markup = html(createElement(InlineError, { message: 'Could not load Tables.', code: 'TIMEOUT', actions: [{ label: 'Retry', run: () => {} }] }))
    expect(markup).toContain('<span class="codicon codicon-error" data-icon="error" aria-hidden="true"></span>')
    expect(markup).toContain('<p class="inline-error-message" role="alert">Could not load Tables.</p>')
    expect(markup).toContain('<button type="button">Retry</button><button type="button">Copy details</button><span class="inline-error-status" role="status"></span>')
    // The outer box is not a live region, so the copy outcome is announced once, by its own status.
    expect(markup.startsWith('<div class="inline-error">')).toBe(true)
    // What the person stopped is no failure: the stop icon in the warning color, never the error's.
    const stopped = html(createElement(InlineError, { message: 'The action was stopped.', code: 'CANCELLED', role: 'status', tone: 'warning' }))
    expect(stopped).toContain('data-tone="warning"')
    expect(stopped).toContain('codicon-stop-circle')
    expect(stopped).not.toContain('codicon-error')
    const quiet = html(createElement(InlineError, { message: 'Shown again.', role: 'status', copy: false }))
    expect(quiet).toBe('<div class="inline-error"><span class="codicon codicon-error" data-icon="error" aria-hidden="true"></span><div class="inline-error-body"><p class="inline-error-message" role="status">Shown again.</p></div></div>')
    // A note (why nothing here fixes it) is part of the live sentence, so it is read with it and lines up with it.
    expect(html(createElement(InlineError, { message: 'Not trusted.', note: 'Install a trusted certificate.', copy: false })))
      .toContain('<p class="inline-error-message" role="alert">Not trusted.<span class="inline-error-note">Install a trusted certificate.</span></p>')
  })
  it('draw bounded placeholder rows that say what is loading', () => {
    expect(html(createElement(Skeleton, { label: 'Loading databases' }))).toBe('<div class="skeleton" role="status"><span class="visually-hidden">Loading databases…</span>'
      + '<div class="skeleton-row" aria-hidden="true"></div><div class="skeleton-row" aria-hidden="true"></div><div class="skeleton-row" aria-hidden="true"></div></div>')
    const count = (rows: number) => html(createElement(Skeleton, { rows })).split('skeleton-row').length - 1
    expect([count(0), count(2.7), count(500)]).toEqual([1, 2, maxSkeletonRows])
  })
  it('draw status pills and tags with a word, a tone and the tone\'s glyph', () => {
    expect(html(createElement(StatusPill, { tone: 'running', label: 'RESTORING 42 %' })))
      .toBe('<span class="status-pill" data-tone="running"><span class="codicon codicon-loading" data-icon="loading" aria-hidden="true"></span><span class="status-pill-label">RESTORING 42 %</span></span>')
    // An environment tag has no glyph by default, and the small size fits tree rows and the status bar.
    expect(html(createElement(StatusPill, { tone: 'critical', label: 'PROD', variant: 'tag', size: 'small', title: 'Production environment' })))
      .toBe('<span class="status-pill tag small" data-tone="critical" title="Production environment"><span class="status-pill-label">PROD</span></span>')
    // A value at the label's end or start is set apart, so a narrow pill cuts the word beside it and never the number.
    expect(html(createElement(StatusPill, { tone: 'running', label: 'RESTORING 42 %', value: '42 %', icon: null })))
      .toBe('<span class="status-pill" data-tone="running"><span class="status-pill-label">RESTORING </span><span class="status-pill-value">42 %</span></span>')
    expect(html(createElement(StatusPill, { tone: 'running', label: '12 jobs running', value: '12', icon: null })))
      .toBe('<span class="status-pill" data-tone="running"><span class="status-pill-value">12</span><span class="status-pill-label"> jobs running</span></span>')
    // A value the label does not start or end with, or the whole label, changes nothing.
    for (const [label, value] of [['RESTORING 42 %', '7'], ['42 %', '42 %']]) expect(html(createElement(StatusPill, { tone: 'running', label, value, icon: null }))).not.toContain('status-pill-value')
    expect(html(createElement(StatusPill, { tone: 'success', label: 'Succeeded', icon: null }))).not.toContain('codicon')
    expect(html(createElement(StatusPill, { tone: 'neutral', label: 'Canceled', icon: 'circle-slash' }))).toContain('codicon-circle-slash')
    for (const tone of statusTones) expect(html(createElement(StatusPill, { tone, label: tone })), tone).toContain(`data-tone="${tone}"`)
    expect(Object.keys(toneIcons)).toEqual([...statusTones])
    expect([isStatusTone('critical'), isStatusTone('error'), isStatusTone(3)]).toEqual([true, false, false])
  })
  it('draw filter chips as toggle buttons whose on state is more than color', () => {
    const off = html(createElement(Chip, { label: 'Blocked', count: 1234, icon: 'lock', pressed: false, onToggle: () => {} }))
    expect(off).toBe('<button type="button" class="chip" aria-pressed="false"><span class="codicon codicon-lock" data-icon="lock" aria-hidden="true"></span><span>Blocked</span><span class="chip-count">1,234</span></button>')
    const on = html(createElement(Chip, { label: 'All', pressed: true, onToggle: () => {} }))
    expect(on).toBe('<button type="button" class="chip" data-plain="" aria-pressed="true"><span class="codicon codicon-check" data-icon="check" aria-hidden="true"></span><span>All</span></button>')
    // On, a chip is as wide as off: the check takes its icon's place, or the room a chip without one keeps.
    const blocked = html(createElement(Chip, { label: 'Blocked', icon: 'lock', pressed: true, onToggle: () => {} }))
    expect(blocked.match(/data-icon="[^"]+"/g)).toEqual(['data-icon="check"'])
    expect(html(createElement(Chip, { label: 'All', pressed: false, onToggle: () => {} }))).toContain(' data-plain=""')
    const css = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
    expect(css('.chip[data-plain]')['padding-inline']).toBe('calc(var(--chip-pad, 10px) + (var(--varia-glyph-sm) + var(--varia-space-1)) / 2)')
    // The check's own box and its gap (glyph-sm + space-1) are taken back by its margins.
    expect(css('.chip[data-plain] > .codicon:first-child')['margin-inline']).toBe('calc(-1px - var(--varia-glyph-sm)) calc(1px - var(--varia-space-1))')
    // A tag is no toggle: its one icon takes it off.
    expect(html(createElement(ChipTag, { label: 'Task: Load', title: 'Show every task', onRemove: () => {} })))
      .toBe('<button type="button" class="chip chip-tag" title="Show every task"><span>Task: Load</span><span class="codicon codicon-close" data-icon="close" aria-hidden="true"></span></button>')
    expect(html(createElement(ChipGroup, { label: 'Filter sessions', children: 'x' }))).toBe('<div class="chip-group" role="group" aria-label="Filter sessions">x</div>')
  })
  it('draw the live state and the data\'s age', () => {
    expect(html(createElement(LivePill, { state: 'live', intervalMs: 2000 }))).toBe('<span class="live-pill" data-state="live"><span class="live-dot" aria-hidden="true"></span><span>Live · every 2 s</span></span>')
    expect(html(createElement(LivePill, { state: 'paused', intervalMs: 2000 }))).toBe('<span class="live-pill" data-state="paused"><span class="codicon codicon-debug-pause" data-icon="debug-pause" aria-hidden="true"></span><span>Paused</span></span>')
    expect(html(createElement(LivePill, { state: 'connecting', intervalMs: 2000 }))).toBe('<span class="live-pill" data-state="connecting"><span class="codicon codicon-circle-outline" data-icon="circle-outline" aria-hidden="true"></span><span>Starting…</span></span>')
    expect(html(createElement(LivePill, { state: 'ended', intervalMs: 2000, ended: 'disconnected' }))).toBe('<span class="live-pill" data-state="ended"><span class="codicon codicon-debug-disconnect" data-icon="debug-disconnect" aria-hidden="true"></span><span>Disconnected</span></span>')
    expect(html(createElement(StaleBadge, { updatedAt: at(22, 44, 0), now: at(22, 44, 12) }))).toBe('<span class="stale-badge">Updated 12 s ago</span>')
    expect(html(createElement(StaleBadge, { updatedAt: at(22, 44, 0), stale: { since: at(22, 44, 3), retryAt: at(22, 44, 14) }, now: at(22, 44, 10) })))
      .toBe('<span class="stale-badge" data-stale=""><span class="codicon codicon-warning" data-icon="warning" aria-hidden="true"></span><span>Stale since 22:44:03 · retrying in 4 s</span></span>')
  })
  it('draw a metric tile named for what it says, with its threshold as a glyph and words', () => {
    expect(tileName({ caption: 'Waiting Tasks', value: '12', context: 'avg 4', tone: 'warning' })).toBe('Waiting Tasks: 12, avg 4, above its warning threshold')
    expect(tileName({ caption: '% Processor Time', value: '20', unit: '%' })).toBe('% Processor Time: 20 %')
    expect(tileName({ caption: 'Batch Requests/sec', unit: '/s' })).toBe('Batch Requests/sec: no data yet')
    const markup = html(createElement(Tile, { caption: 'Database I/O', value: '3.2', unit: 'MB/s', tone: 'critical', children: createElement('canvas') }))
    expect(markup).toBe('<div class="tile" role="group" aria-label="Database I/O: 3.2 MB/s, above its critical threshold" data-tone="critical"><div class="tile-caption" aria-hidden="true">'
      + '<span class="codicon codicon-error" data-icon="error" aria-hidden="true"></span><span class="tile-caption-text">Database I/O</span></div><p class="tile-value" aria-hidden="true">3.2<span class="tile-unit">MB/s</span></p>'
      + '<div class="tile-chart"><canvas></canvas></div></div>')
    expect(html(createElement(Tile, { caption: 'CPU', unit: '%' }))).toContain('<p class="tile-value" aria-hidden="true">—</p>')
  })
})

describe('states kit styles and colors', () => {
  it('give every tone a pill rule on its own keys', () => {
    for (const tone of statusTones) {
      const { background, foreground } = toneKeys(tone)
      expect(colorRegistry[background].consumers, background).toContain('css')
      expect(valueOf(`.status-pill[data-tone="${tone}"]`, 'background'), tone).toBe(`var(${cssVariable(background)})`)
      expect(valueOf(`.status-pill[data-tone="${tone}"]`, 'color'), tone).toBe(`var(${cssVariable(foreground)})`)
    }
    for (const tone of tileTones) expect(valueOf(`.tile[data-tone="${tone}"]`, 'border-color')).toBe(`var(${cssVariable(`tile.${tone}Border` as ColorKey)})`)
  })
  it('hold pill text to 4.5:1 on every surface E2 and E3 draw pills on', () => {
    // Environment tags go on the server node, tabs, the query bar and every status bar state; status chips on tree rows,
    // selected or not.
    const surfaces: ColorKey[][] = [['sideBar.background'], ['sideBar.background', 'list.activeSelectionBackground'], ['sideBar.background', 'list.inactiveSelectionBackground'],
      ['sideBar.background', 'list.hoverBackground'], ['sideBar.background', 'objectExplorer.activeConnectionBackground'], ['documentTabs.background'], ['editor.background'],
      ['statusBar.background'], ['statusBar.executingBackground'], ['statusBar.disconnectedBackground'], ['statusBar.errorBackground'], ['queryStatusBar.background'],
      ['queryStatusBar.executingBackground'], ['queryStatusBar.errorBackground']]
    for (const tone of statusTones) {
      const { background, foreground } = toneKeys(tone)
      for (const surface of surfaces) expect(contrastPairs, `${tone} on ${surface.join(' > ')}`).toContainEqual({ foreground, background: [...surface, background], minimum: 4.5 })
    }
  })
  it('hold placeholders back so a quick load never flashes one, without motion of their own', () => {
    expect(motion.delay.ms).toBe(300)
    // The output pane's text while a query that showed results runs again waits as long (OutputPane).
    for (const placeholder of ['.skeleton', '.output-waiting']) expect(valueOf(placeholder, 'animation'), placeholder).toBe('varia-appear var(--varia-motion-base) var(--varia-motion-ease) var(--varia-motion-delay) both')
    expect(declarationsOf('.skeleton-row::before').some(({ property }) => property.startsWith('animation'))).toBe(false)
  })
  it('pulse only a collecting live dot, and stop it under reduced motion', () => {
    expect(valueOf('.live-pill[data-state="live"] .live-dot', 'animation')).toContain('var(--varia-motion-pulse)')
    expect(valueOf(`${reducedMotionRoot} .live-pill[data-state="live"] .live-dot`, 'animation')).toBe('none')
    expect(declarationsOf('.live-dot').some(({ property }) => property.startsWith('animation'))).toBe(false)
    // Only the collecting states keep the plain label color; the rest are muted beside their glyph.
    expect(valueOf('.live-pill:not([data-state="live"], [data-state="slowed"])', 'color')).toBe('var(--varia-live-pausedForeground)')
  })
  it('keep an on chip filled under the pointer, as the keyboard leaves it', () => {
    expect(specificity('button:hover:not(:disabled)')).toEqual([0, 2, 1])
    expect(specificity('.a:has(> .b) > input:where(:not(.c, [d]))')).toEqual([0, 2, 1])
    expect(specificity('.chip[aria-pressed="true"]:hover:not(:disabled)')).toEqual([0, 4, 0])
    const rest = computed(onChip), hovered = computed([...onChip, ':hover'])
    expect(rest.get('background-color')).toBe('var(--varia-chip-activeBackground)')
    for (const property of ['background-color', 'color', 'border-color']) expect(hovered.get(property), property).toBe(rest.get(property))
    // Selection-like state changes at once, so hovering does not bring back the hover fade.
    expect(hovered.get('transition')).toBe('none')
    // An off chip still takes the shared hover fill.
    expect(computed(['button', '.chip', ':not(:disabled)', ':hover']).get('background-color')).toBe('var(--varia-button-secondaryHoverBackground)')
  })
  it('fills a pressed count tile as an on chip, so only the keyboard focus draws a ring', () => {
    const button = ['button', '.ssis-tile', ':not(:disabled)'], pressed = [...button, '[aria-pressed="true"]'], critical = ['[data-tone]', '[data-tone="critical"]', '[data-failed]']
    // One ring, the accent, on a plain count and on failures: the tone's second ring gives way, hovered or pressed.
    expect(computed(['.tile', ...critical], false, [button]).get('box-shadow')).toBe('inset 0 0 0 1px var(--varia-tile-criticalBorder)')
    for (const tone of [[], critical]) {
      for (const around of [pressed, [...pressed, ':hover'], [...button, ':hover']]) {
        const tile = computed(['.tile', ...tone], false, [around]), name = [...around, ...tone].join('')
        expect(tile.get('border-color'), name).toBe(computed(onChip).get('border-color'))
        expect(tile.get('box-shadow'), name).toBe('none')
        expect(tile.get('background-color'), name).toBe(around.includes('[aria-pressed="true"]') ? computed(onChip).get('background-color') : 'var(--varia-tile-background)')
      }
    }
    expect(computed(['button', '.ssis-tile', '[aria-pressed="true"]', ':focus-visible']).get('outline-color')).toBe('2px solid var(--varia-focusBorder)')
    // Under forced colors too: a fill, and every word and glyph on it in the system's own colour, whatever the count's tone.
    for (const around of [pressed, [...pressed, ':hover']]) {
      for (const tone of [[], critical, ['[data-tone]', '[data-tone="warning"]']]) {
        const tile = ['.tile', ...tone], style = computed(tile, true, [around]), name = [...around, ...tone].join('')
        expect(['forced-color-adjust', 'background-color', 'color', 'border-color', 'outline-color'].map(property => style.get(property)), name).toEqual(['none', 'Highlight', 'HighlightText', 'Highlight', undefined])
        expect(style.get('box-shadow'), name).toBe('none')
        for (const part of [['.tile-caption'], ['p', '.tile-value'], ['.tile-context']]) expect(computed(part, true, [around, tile]).get('color'), `${part.join('')} ${name}`).toBe('inherit')
        expect(computed(['.codicon'], true, [around, tile, ['.tile-caption']]).get('color'), `glyph ${name}`).toBe('inherit')
      }
    }
    // The button around that fill draws the focus ring, inside its edge, so the ring takes the text's colour to show on it.
    for (const state of [[':focus-visible'], [':hover', ':focus-visible']]) {
      const ring = computed([...pressed, ...state], true)
      expect([ring.get('outline-color'), ring.get('outline-offset')], state.join('')).toEqual(['HighlightText', '-3px'])
    }
  })
  it('keep the kit legible under forced colors', () => {
    expect(valueOf('.status-pill, .stale-badge[data-stale], .tile', 'border', forced)).toBe('1px solid CanvasText')
    expect(valueOf('[aria-selected="true"] .status-pill', 'color', forced)).toBe('inherit')
    // An on chip opts out of forcing, so no theme color may reach it at rest, hovered or focused: forced colors would not
    // replace it (Varia Dark's focus ring is 2.5:1 on a white Canvas).
    for (const state of [[], [':hover'], [':focus-visible'], [':hover', ':focus-visible']]) {
      const style = computed([...onChip, ...state], true), name = state.join('') || 'rest'
      expect(style.get('forced-color-adjust'), name).toBe('none')
      expect(style.get('background-color'), name).toBe('Highlight')
      expect(style.get('color'), name).toBe('HighlightText')
      for (const property of ['background-color', 'color', 'border-color', 'outline-color', 'box-shadow']) expect(style.get(property) ?? '', `${property} ${name}`).not.toContain('var(--varia-')
    }
    expect(computed([...onChip, ':focus-visible'], true).get('outline-color')).toBe('HighlightText')
    // The live dot opts out too, and its pulse ring is the theme's green, so the dot holds still.
    expect(valueOf('.live-dot, .skeleton-row::before, .inspector-kpi-wait::before', 'forced-color-adjust', forced)).toBe('none')
    expect(rules.find(rule => rule.at[0] === '@keyframes varia-pulse')?.declarations.some(({ value }) => value.includes('var(--varia-'))).toBe(true)
    expect(valueOf('.live-pill[data-state="live"] .live-dot', 'animation', forced)).toBe('none')
  })
})
