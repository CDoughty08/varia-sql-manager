import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '../src/shared/commands/keybindings'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import DocumentFrame, { DocumentFrameView, DocumentHeader, FactLine, FrameSectionView, headerVerbs, placeAfterPath, useHeaderVerbs, VerbButton, type FrameSection, type HeaderVerb, type Verb } from '../src/renderer/src/kit/DocumentFrame'
import { frameLimits, initialFrameState, resizeScript, restoredSection, revealBy, revealSection, scriptLinesLabel, scriptPreview, scriptPreviewNote, scriptSizeKey, scrolledTo, saveVerbLabel, sectionKey, sectionLabel, selectSection, setScriptOpen, spySection, toggleSection, verbTooltip, type FrameState, worstProblem } from '../src/renderer/src/kit/document-frame'
import ScriptDrawer, { scriptDrawerActions, type ScriptContent } from '../src/renderer/src/kit/ScriptDrawer'
import { scriptDestinations, scriptDestinationSpecs } from '../src/shared/scripting/catalog'
import { contrastPairs } from '../src/shared/theme/contrast-pairs'
import { densityUse } from '../src/shared/theme/metrics'
import { colorRegistry } from '../src/shared/theme/registry'
import { computed } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const html = (element: ReactElement) => renderToStaticMarkup(element)
const rules = stylesheetRules()
const valueOf = (selector: string, property: string, at: readonly string[] = []) =>
  rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations).find(declaration => declaration.property === property)?.value
const forced = ['@media (forced-colors: active)']
const sections = [{ id: 'general', title: 'General' }, { id: 'files', title: 'Files' }, { id: 'options', title: 'Options' }]
const verb = (label: string, extra: Partial<HeaderVerb> = {}): HeaderVerb => ({ key: label, label, title: label, disabled: false, run: () => {}, ...extra })

describe('document frame state', () => {
  it('starts on the first section with the drawer closed, and keeps only known collapsed sections', () => {
    expect(initialFrameState(sections)).toEqual({ section: 'general', collapsed: [], scriptOpen: false, scriptSize: frameLimits.scriptDefault })
    expect(initialFrameState(sections, { collapsed: ['files', 'gone'], scriptOpen: true })).toEqual({ section: 'general', collapsed: ['files'], scriptOpen: true, scriptSize: frameLimits.scriptDefault })
    expect(initialFrameState([]).section).toBe('')
  })
  it('opens a collapsed section that is chosen, but not one that is only scrolled past', () => {
    const state: FrameState = { ...initialFrameState(sections), collapsed: ['options'] }
    expect(selectSection(state, sections, 'options')).toEqual({ ...state, section: 'options', collapsed: [] })
    expect(scrolledTo(state, 'options')).toEqual({ ...state, section: 'options' })
    // Nothing to change keeps the same object, so the document's service need not publish a snapshot.
    expect(selectSection(state, sections, 'general')).toBe(state)
    expect(selectSection(state, sections, 'nope')).toBe(state)
    expect(scrolledTo(state, 'general')).toBe(state)
    // A link that shows a section (the Activity Monitor's job link at History) opens it and counts a reveal each time, even when
    // it is already current, so the mounted frame scrolls to it again; an unknown section changes nothing.
    const revealed = revealSection(state, sections, 'options')
    expect(revealed).toEqual({ ...state, section: 'options', collapsed: [], reveal: 1 })
    expect(revealSection(revealed, sections, 'options').reveal).toBe(2)
    expect(revealSection(state, sections, 'nope')).toBe(state)
    expect(scrolledTo(state, '')).toBe(state)
    expect(toggleSection(toggleSection(state, 'files'), 'files')).toEqual(state)
    expect(toggleSection(state, 'options').collapsed).toEqual([])
  })
  it('scrolls a remounted frame to the section its list marks, unless that is the first, which shows unscrolled', () => {
    const state = initialFrameState(sections)
    expect(restoredSection({ ...state, section: 'options' }, sections)).toBe('options')
    expect(restoredSection({ ...state, section: 'files', collapsed: ['files'] }, sections)).toBe('files')
    expect(restoredSection(state, sections)).toBeUndefined()
    expect(restoredSection({ ...state, section: 'gone' }, sections)).toBeUndefined()
    expect(restoredSection({ ...state, section: '' }, [])).toBeUndefined()
  })
  it('keeps the drawer within its bounds, by pointer and by key', () => {
    const state = initialFrameState(sections)
    expect(setScriptOpen(state, false)).toBe(state)
    expect(setScriptOpen(state, true).scriptOpen).toBe(true)
    expect([0, 0.123456, 0.9, Number.NaN, Number.POSITIVE_INFINITY].map(size => resizeScript(state, size).scriptSize)).toEqual([0.15, 0.15, 0.7, frameLimits.scriptDefault, frameLimits.scriptDefault])
    expect(resizeScript(state, 0.456).scriptSize).toBe(0.46)
    expect(resizeScript(state, frameLimits.scriptDefault)).toBe(state)
    // Up makes the drawer taller (its splitter moves up), Down shorter; Home and End go to the ends.
    expect(['ArrowUp', 'ArrowDown', 'Home', 'End', 'ArrowLeft', 'Enter'].map(key => scriptSizeKey(0.35, key))).toEqual([0.4, 0.3, 0.15, 0.7, undefined, undefined])
    expect([scriptSizeKey(0.7, 'ArrowUp'), scriptSizeKey(0.15, 'ArrowDown')]).toEqual([0.7, 0.15])
  })
  it('moves through the section list as SSMS moves through its pages, without wrapping', () => {
    const ids = sections.map(section => section.id)
    expect(['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'Enter'].map(key => sectionKey(key, ids, 'files'))).toEqual(['options', 'general', 'general', 'options', undefined, undefined])
    // Across the top of a narrow document the list is a row: Right and Left move as Down and Up do.
    expect(['ArrowRight', 'ArrowLeft'].map(key => sectionKey(key, ids, 'files'))).toEqual(['options', 'general'])
    // At either end the key stays where it is (it is still the list's key, so it does not scroll anything).
    expect([sectionKey('ArrowDown', ids, 'options'), sectionKey('ArrowRight', ids, 'options'), sectionKey('ArrowUp', ids, 'general'), sectionKey('Home', ids, 'general'), sectionKey('End', ids, 'options')]).toEqual(['options', 'options', 'general', 'general', 'options'])
    // An item the list no longer has moves from the first.
    expect(sectionKey('ArrowDown', ids, 'gone')).toBe('files')
    expect(sectionKey('ArrowDown', [], '')).toBeUndefined()
  })
  it('scrolls the list only as far as it takes to show the current section whole', () => {
    // Inside the view: nothing. Above or before it: back to its start. Below or after: to its end, or its start if it is longer than the view.
    expect([revealBy(10, 30, 0, 100), revealBy(-15, 5, 0, 100), revealBy(90, 112, 0, 100), revealBy(40, 180, 50, 100), revealBy(0, 100, 0, 100)]).toEqual([0, -15, 12, -10, 0])
  })
  it('marks the section whose heading reached the top, and the chosen one where the end of the scroll stops it', () => {
    const tops = [0, 400, 900, 1000]
    const view = (scrollTop: number) => ({ scrollTop, clientHeight: 300, scrollHeight: 1200 })
    expect(spySection([], view(0))).toBe(-1)
    expect([0, 399, 400 - frameLimits.spyOffset, 380, 850].map(top => spySection(tops, view(top)))).toEqual([0, 1, 1, 1, 1])
    // At the end (900 + 300 = 1200) the last section is current, unless the person chose one still in view.
    expect(spySection(tops, view(900))).toBe(3)
    expect(spySection(tops, view(900), 2)).toBe(2)
    expect(spySection([0, 400, 900, 1150], { scrollTop: 800, clientHeight: 300, scrollHeight: 1100 }, 2)).toBe(2)
    // Scrolled slightly past the chosen section's heading at the bottom of the scroll: chosen === reached still holds.
    expect(spySection([0, 300, 580, 820], { scrollTop: 600, clientHeight: 400, scrollHeight: 1000 }, 2)).toBe(2)
    // A chosen section above the one the scroll reached, or one that is gone, does not hold.
    expect(spySection([0, 400, 900, 1000], { scrollTop: 900, clientHeight: 300, scrollHeight: 1200 }, 0)).toBe(3)
    expect(spySection(tops, view(900), 7)).toBe(3)
    // Away from the end, the scroll decides whatever was chosen unless keepChosen holds while its heading is still in view.
    expect(spySection(tops, view(450), 3)).toBe(1)
    expect(spySection(tops, { scrollTop: 850, clientHeight: 300, scrollHeight: 1500 }, 3, true)).toBe(3)
    // Once the chosen section's heading scrolls out of the viewport, keepChosen yields back to the scroll position.
    expect(spySection(tops, { scrollTop: 0, clientHeight: 300, scrollHeight: 1500 }, 3, true)).toBe(0)
    expect(spySection(tops, { scrollTop: 1050, clientHeight: 300, scrollHeight: 1500 }, 2, true)).toBe(3)
  })
})

describe('script preview', () => {
  it('counts lines as an editor does', () => {
    expect(scriptPreview('')).toEqual({ text: '', lines: 0, shownLines: 0, truncated: false })
    expect(scriptPreview('SELECT 1').lines).toBe(1)
    expect(scriptPreview('SELECT 1\r\nGO\r\n')).toEqual({ text: 'SELECT 1\r\nGO\r\n', lines: 2, shownLines: 2, truncated: false })
    expect(scriptLinesLabel(scriptPreview('a'))).toBe('1 line')
    expect(scriptLinesLabel(scriptPreview('a\nb\n\n'))).toBe('3 lines')
  })
  it('cuts a long script at a line end and says how much shows', () => {
    const limits = { previewCharacters: 20, previewLines: 3 }
    expect(scriptPreview('a\nb\nc\n', limits)).toEqual({ text: 'a\nb\nc\n', lines: 3, shownLines: 3, truncated: false })
    expect(scriptPreview('a\r\nb\r\nc\r\nd', limits)).toEqual({ text: 'a\r\nb\r\nc', lines: 4, shownLines: 3, truncated: true })
    expect(scriptPreview('0123456789\n0123456789\n0123', limits)).toEqual({ text: '0123456789', lines: 3, shownLines: 1, truncated: true })
    // One line longer than the limit is cut inside it.
    expect(scriptPreview('x'.repeat(30), limits)).toEqual({ text: 'x'.repeat(20), lines: 1, shownLines: 1, truncated: true })
    const big = Array.from({ length: frameLimits.previewLines + 10 }, (_, index) => `PRINT ${index}`).join('\n')
    const preview = scriptPreview(big)
    expect([preview.lines, preview.shownLines, preview.truncated, preview.text.length <= frameLimits.previewCharacters]).toEqual([5010, 5000, true, true])
    expect(scriptPreviewNote(preview)).toBe('Showing the first 5,000 lines of 5,010. Open in Query Window, Save Script As… and Copy take the whole script.')
    expect(scriptPreviewNote(scriptPreview('SELECT 1'))).toBeUndefined()
    const wide = scriptPreview(('y'.repeat(99) + '\n').repeat(3000))
    expect([wide.truncated, wide.text.length <= frameLimits.previewCharacters, wide.text.endsWith('y')]).toEqual([true, true, true])
  })
  it('names sections that need attention in words, and verbs with their keys', () => {
    expect(sectionLabel({ id: 'files', title: 'Files', problem: true })).toBe('Files (needs attention)')
    expect(sectionLabel({ id: 'files', title: 'Files' })).toBe('Files')
    expect(verbTooltip('Save', { text: 'Ctrl+S' })).toBe('Save (Ctrl+S)')
    expect(verbTooltip('Stop Operation', undefined)).toBe('Stop Operation')
  })
})

describe('document frame markup', () => {
  it('draws one header row: where the object is, its name and state, then its controls and verbs', () => {
    const markup = html(createElement(DocumentHeader, {
      id: 'doc-1', title: 'AdventureWorks', crumbs: [{ label: 'localhost', title: 'localhost (SQL Server 17.0)' }, { label: 'Databases' }], subtitle: 'Database',
      state: createElement('span', { className: 'status-pill' }, 'Unsaved changes'), tools: createElement('button', { type: 'button' }, 'Every 2 s'),
      verbs: [verb('Stop', { emphasis: 'danger', icon: 'debug-stop' }), verb('Refresh', { emphasis: 'outline', icon: 'refresh' }), verb('Split View'), verb('Save', { emphasis: 'primary', title: 'Save (Ctrl+S)' }), verb('Apply', { emphasis: 'primary', disabled: true })]
    }))
    expect(markup).toBe('<header class="document-header"><div class="document-heading">'
      + '<nav class="document-crumbs" aria-label="Location"><ol>'
      + '<li title="localhost (SQL Server 17.0)"><span class="document-crumb">localhost</span><span class="codicon codicon-chevron-right" data-icon="chevron-right" aria-hidden="true"></span></li>'
      // A truncated crumb keeps its full label in the tooltip when the document gives no other.
      + '<li title="Databases"><span class="document-crumb">Databases</span><span class="codicon codicon-chevron-right" data-icon="chevron-right" aria-hidden="true"></span></li></ol></nav>'
      // So is the title, on one line where the header is narrow.
      + '<h1 class="document-title" id="doc-1-title" title="AdventureWorks\nDatabase\nlocalhost (SQL Server 17.0)">AdventureWorks</h1><span class="document-subtitle" title="Database">Database</span><span class="status-pill">Unsaved changes</span></div>'
      + '<div class="document-actions" role="group" aria-label="AdventureWorks actions"><button type="button">Every 2 s</button>'
      + '<button type="button" class="document-verb danger" title="Stop"><span class="codicon codicon-debug-stop" data-icon="debug-stop" aria-hidden="true"></span><span class="document-verb-label">Stop</span></button>'
      + '<button type="button" class="document-verb outline" title="Refresh"><span class="codicon codicon-refresh" data-icon="refresh" aria-hidden="true"></span><span class="document-verb-label">Refresh</span></button>'
      + '<button type="button" class="document-verb" title="Split View">Split View</button>'
      // Only the first primary verb is filled.
      + '<button type="button" class="document-verb primary" title="Save (Ctrl+S)">Save</button>'
      + '<button type="button" class="document-verb" title="Apply" disabled="">Apply</button></div></header>')
    // A subtitle that only repeats the title or a step of the path is left out.
    for (const [title, subtitle] of [['New Alert', 'New Alert'], ['Job Activity Monitor', 'SQL Server Agent']])
      expect(html(createElement(DocumentHeader, { id: 'd', title: title!, subtitle, crumbs: [{ label: 'server-a' }, { label: 'SQL Server Agent' }] }))).not.toContain('document-subtitle')
    // No crumbs, no controls: the title alone.
    expect(html(createElement(DocumentHeader, { id: 'd', title: 'Activity Monitor' }))).toBe('<header class="document-header"><div class="document-heading"><h1 class="document-title" id="d-title" title="Activity Monitor">Activity Monitor</h1></div></header>')
  })
  it('names a split server once and keeps the full connection and source on the document title', () => {
    const label = 'sqlprod-cluster-node-01.corp.example.com\\INSTANCE2025'
    const markup = html(createElement(DocumentHeader, {
      id: 'restore', title: 'Restore Database', subtitle: 'from Finance', crumbs: [{ label, title: label + ' (reader)' }]
    }))
    expect(markup).toContain(`<li title="${label} (reader)" aria-label="${label}"><span class="document-crumb" aria-hidden="true">`)
    expect(markup).toContain(`title="Restore Database\nfrom Finance\n${label} (reader)"`)
  })
  it('keeps the verbs of New Database and Restore in a row of their own where they would wrap, as Stop alone would not', () => {
    const narrow = ['@container (max-width: 640px)']
    expect(valueOf('.document-header, .document-heading, .document-crumbs ol', 'flex-wrap', narrow)).toBe('wrap')
    expect(valueOf('.document-frame:is([data-new-database], [data-restore]) .document-actions', 'flex', narrow)).toBe('1 1 100%')
  })
  it('keeps room for the longest words of a verb whose label changes, and the worse of two problems', () => {
    expect([saveVerbLabel(true, 0), saveVerbLabel(true, 1), saveVerbLabel(true, 12), saveVerbLabel(false, 3)]).toEqual([
      { label: 'Save', reserve: 'Save · 10' }, { label: 'Save · 1 change', short: 'Save · 1', reserve: 'Save · 10' }, { label: 'Save · 12 changes', short: 'Save · 12', reserve: 'Save · 10' }, { label: 'Create' }
    ])
    // The button draws the number alone, which leaves the path and the title their room; its name says what it counts.
    const save = html(createElement(VerbButton, { className: 'document-verb', verb: { ...verb('Save'), icon: 'save', ...saveVerbLabel(true, 2) } }))
    expect(save).toContain('data-reserve="Save · 10"')
    expect(save).toContain('<span class="document-verb-label">Save · 2<span class="visually-hidden"> changes</span></span>')
    expect(valueOf('.document-verb[data-reserve]::after', 'content')).toContain('attr(data-reserve)')
    // One that keeps the focus while it cannot run looks as a disabled one does.
    expect(valueOf('.document-verb[aria-disabled="true"], .document-verb[aria-disabled="true"]:hover:not(:disabled)', 'opacity')).toBe('.4')
    expect([worstProblem(undefined, 'warning'), worstProblem('warning', 'error'), worstProblem(undefined)]).toEqual(['warning', 'error', undefined])
  })

  it('moves the title up to the last step of the path that shows', () => {
    const gapOf = (width: number, steps: readonly (readonly [top: number, right: number])[]) => {
      const set = vi.fn(), box = (top: number, right: number) => ({ getBoundingClientRect: () => ({ left: 100, top, bottom: top + 16, right: 100 + right }) })
      placeAfterPath({ ...box(0, width), querySelectorAll: () => steps.map(([top, right]) => box(top, right)), parentElement: { style: { setProperty: set } } } as unknown as HTMLElement)
      return set.mock.calls
    }
    expect(gapOf(200, [[0, 57], [0, 165], [0, 200]])).toEqual([['--document-path-gap', '0px']])
    // Steps without room are on the lines below.
    expect(gapOf(87, [[0, 57], [16, 108], [16, 143]])).toEqual([['--document-path-gap', '30px']])
    expect(gapOf(23, [[16, 57], [32, 108], [48, 40]])).toEqual([['--document-path-gap', '23px']])
  })
  it('makes verbs of catalogue commands, with the catalogue\'s words and icon unless the document names its own', () => {
    const ran: unknown[] = []
    const verbs = headerVerbs([{ command: 'file.save', emphasis: 'primary' }, { command: 'query.cancel', label: 'Stop', icon: 'debug-stop', emphasis: 'danger', args: { tabId: 't1' } }, { command: 'view.toggleResultsPane' }, { command: 'view.toggleResultsPane' }], {
      platform: 'win32', settings: defaultSettings, enabled: [true, false, true, true], toggled: [true, true, true, false],
      keyOf: id => id === 'file.save' ? { text: 'Ctrl+S' } : undefined, execute: (id, args) => ran.push([id, args])
    })
    expect(verbs.map(({ run: _run, ...verb }) => verb)).toEqual([
      { key: 'file.save-0', command: 'file.save', label: 'Save', title: 'Save (Ctrl+S)', icon: 'save', emphasis: 'primary', disabled: false },
      { key: 'query.cancel-1', command: 'query.cancel', label: 'Stop', title: 'Stop', icon: 'debug-stop', emphasis: 'danger', disabled: true },
      // Only a command with a toggled condition is a toggle button, pressed or not.
      { key: 'view.toggleResultsPane-2', command: 'view.toggleResultsPane', label: 'Toggle Results Pane', title: 'Toggle Results Pane', icon: 'output', emphasis: undefined, disabled: false, pressed: true },
      { key: 'view.toggleResultsPane-3', command: 'view.toggleResultsPane', label: 'Toggle Results Pane', title: 'Toggle Results Pane', icon: 'output', emphasis: undefined, disabled: false, pressed: false }
    ])
    verbs[1].run()
    expect(ran).toEqual([['query.cancel', { tabId: 't1' }]])
    const markup = html(createElement(DocumentHeader, { id: 'd', title: 'Activity Monitor', verbs: verbs.slice(2) }))
    expect(markup).toContain('<button type="button" class="document-verb" data-command="view.toggleResultsPane" title="Toggle Results Pane" aria-pressed="true">')
    expect(markup).toContain('<button type="button" class="document-verb" data-command="view.toggleResultsPane" title="Toggle Results Pane" aria-pressed="false">')
    expect(html(createElement(DocumentHeader, { id: 'd', title: 'x', verbs: verbs.slice(0, 1) }))).not.toContain('aria-pressed')
  })
  it('names a verb as the menus and palette do on this platform, with its setting filled in', () => {
    const label = (command: Verb['command'], platform: Platform, settings = defaultSettings) =>
      headerVerbs([{ command }], { platform, settings, enabled: [true], toggled: [false], keyOf: () => undefined, execute: () => {} })[0].label
    expect([label('file.revealInFolder', 'darwin'), label('file.revealInFolder', 'win32')]).toEqual(['Reveal in Finder', 'Open Containing Folder'])
    expect(label('explorer.selectTopRows', 'win32', { ...defaultSettings, 'objectExplorer.selectTopRows': 500 })).toBe('Select Top 500 Rows')
    expect(label('explorer.selectTopRows', 'linux')).toBe(`Select Top ${defaultSettings['objectExplorer.selectTopRows']} Rows`)
  })
  it('lists facts as terms and values, each with a tooltip, since a long value is cut', () => {
    expect(html(createElement(FactLine, { facts: [{ label: 'Folder', value: 'Warehouse' }, { label: 'Started', value: '22:41:07 +01:00', title: '2026-10-22 22:41:07 +01:00' }] })))
      .toBe('<dl class="document-facts"><div title="Folder Warehouse"><dt>Folder</dt><dd>Warehouse</dd></div><div title="2026-10-22 22:41:07 +01:00"><dt>Started</dt><dd>22:41:07 +01:00</dd></div></dl>')
  })
  it('draws sections in one column with their list, the current one marked and collapsed ones closed', () => {
    const frameSections: FrameSection[] = [
      { id: 'general', title: 'General', content: createElement('p', null, 'facts') },
      { id: 'files', title: 'Files', problem: true, content: createElement('p', null, 'files grid'), aside: createElement('span', { className: 'aside' }, '2 files') },
      { id: 'messages', title: 'Messages', collapsible: true, count: { text: '3', label: '3 messages' }, content: createElement('p', null, 'log') },
      { id: 'parameters', title: 'Parameters', collapsible: true, content: createElement('p', null, 'parameters') }
    ]
    const frame: FrameState = { ...initialFrameState(frameSections), section: 'files', collapsed: ['parameters'] }
    const markup = html(createElement(DocumentFrameView, { id: 'doc-2', title: 'AdventureWorks', sections: frameSections, frame, attributes: { 'data-designer': 'doc-2' } }))
    expect(markup.startsWith('<div class="document-frame" role="region" aria-labelledby="doc-2-title" data-document-frame="doc-2" data-designer="doc-2">')).toBe(true)
    expect(markup).toContain('<nav class="document-nav" aria-label="Sections">'
      // A title is cut to the list's width, so each item's tooltip carries it whole, and says when it needs attention.
      + '<button type="button" class="document-nav-item" data-section="general" tabindex="-1" title="General" aria-controls="doc-2-section-general"><span class="document-nav-title">General</span></button>'
      + '<button type="button" class="document-nav-item" data-section="files" tabindex="0" aria-current="location" aria-label="Files (needs attention)" title="Files (needs attention)" aria-controls="doc-2-section-files"><span class="document-nav-title">Files</span><span class="codicon codicon-error" data-icon="error" aria-hidden="true"></span></button>'
      + '<button type="button" class="document-nav-item" data-section="messages" tabindex="-1" title="Messages" aria-controls="doc-2-section-messages">')
    // The list is one tab stop, on the current section, or the first when the current one is not in the list.
    expect(markup.match(/data-section="\w+" tabindex="0"/g)).toEqual(['data-section="files" tabindex="0"'])
    const lost = html(createElement(DocumentFrameView, { id: 'doc-2', title: 'x', sections: frameSections, frame: { ...frame, section: 'gone' } }))
    expect(lost.match(/data-section="\w+" tabindex="0"/g)).toEqual(['data-section="general" tabindex="0"'])
    // The column is a tab stop of its own, so the page keys scroll a section taller than the view.
    expect(markup).toContain('<div class="document-content document-sections" role="region" aria-label="AdventureWorks sections" tabindex="0">')
    // A section is a named group, not a landmark: ten pages would add ten regions to the landmark list.
    expect(markup).toContain('<section class="document-section" id="doc-2-section-general" role="group" aria-labelledby="doc-2-section-general-heading" data-section="general"><div class="document-section-head">'
      + '<h2 class="document-section-title" id="doc-2-section-general-heading">General</h2></div><div class="document-section-body" id="doc-2-section-general-body"><p>facts</p></div></section>')
    expect(markup).toContain('<h2 class="document-section-title" id="doc-2-section-files-heading">Files</h2><span class="aside">2 files</span>')
    // A collapsible section's heading is a disclosure button; a collapsed one renders no body (a live one stops drawing).
    expect(markup).toContain('<h2 class="document-section-title" id="doc-2-section-messages-heading"><button type="button" aria-expanded="true" aria-controls="doc-2-section-messages-body">'
      + '<span class="codicon codicon-chevron-down" data-icon="chevron-down" aria-hidden="true"></span>Messages<span class="document-section-count"><span aria-hidden="true">3</span><span class="visually-hidden"> (3 messages)</span></span></button></h2></div><div class="document-section-body" id="doc-2-section-messages-body"><p>log</p></div>')
    expect(markup).toContain('<button type="button" aria-expanded="false" aria-controls="doc-2-section-parameters-body"><span class="codicon codicon-chevron-right" data-icon="chevron-right" aria-hidden="true"></span>Parameters</button></h2></div></section>')
    expect(markup).not.toContain('<p>parameters</p>')
    // A count sits right after the title, inside the heading, and reads as words there; an aside stays at the row's far end.
    expect(html(createElement(FrameSectionView, { id: 'p', section: { id: 'packages', title: 'Packages', count: { text: '2', label: '2 packages' }, aside: createElement('i'), content: null }, collapsed: false, onToggle: () => {} })))
      .toContain('<h2 class="document-section-title" id="p-section-packages-heading">Packages<span class="document-section-count"><span aria-hidden="true">2</span><span class="visually-hidden"> (2 packages)</span></span></h2><i></i></div>')
    expect(markup).not.toContain('document-script')
    // One section needs no list.
    expect(html(createElement(DocumentFrameView, { id: 'one', title: 'Folder', sections: frameSections.slice(0, 1), frame: initialFrameState(frameSections.slice(0, 1)) }))).not.toContain('document-nav')
    // Without sections the document draws its own body under the header (the Activity Monitor's tiles and grids).
    expect(html(createElement(DocumentFrameView, { id: 'am', title: 'Activity Monitor', facts: [{ label: 'Server', value: 'localhost' }], children: createElement('div', { className: 'tiles' }) })))
      .toBe('<div class="document-frame" role="region" aria-labelledby="am-title" data-document-frame="am"><header class="document-header"><div class="document-heading"><h1 class="document-title" id="am-title" title="Activity Monitor">Activity Monitor</h1></div></header>'
        + '<dl class="document-facts"><div title="Server localhost"><dt>Server</dt><dd>localhost</dd></div></dl><div class="document-content"><div class="tiles"></div></div></div>')
    // A banner (a failure, a note) sits between the facts and the content, above the section list too.
    const noticed = html(createElement(DocumentFrameView, { id: 'n', title: 'Loads', facts: [{ label: 'Folder', value: 'Finance' }], banner: createElement('p', null, 'Refresh failed.'), sections: frameSections, frame }))
    expect(noticed).toContain('</dl><div class="document-banner"><p>Refresh failed.</p></div><div class="document-body">')
    expect(html(createElement(DocumentFrameView, { id: 'n', title: 'Loads', sections: frameSections, frame }))).not.toContain('document-banner')
    // What an action said comes after the content, above the hint, so it moves nothing in it.
    const said = html(createElement(DocumentFrameView, { id: 'n', title: 'Loads', outcome: createElement('p', null, 'It failed.'), hint: createElement('p', null, 'A hint.'), sections: frameSections, frame }))
    const at = (text: string) => { const index = said.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index }
    expect(at('<div class="document-outcome"><p>It failed.</p></div>')).toBeGreaterThan(at('document-sections'))
    expect(at('A hint.')).toBeGreaterThan(at('It failed.'))
    expect(html(createElement(DocumentFrameView, { id: 'n', title: 'Loads', sections: frameSections, frame }))).not.toContain('document-outcome')
  })
  it('keeps the Script drawer\'s bar when it is closed, and shows each state of the script when it is open', () => {
    const drawer = (open: boolean, content: ScriptContent, notice?: string) => html(createElement(ScriptDrawer, { id: 'doc-3', open, size: 0.4, content, notice, onToggle: () => {}, onResize: () => {}, onDeliver: () => {} }))
    const closed = drawer(false, { state: 'ready', text: 'ALTER DATABASE [x] SET READ_ONLY\nGO\n' })
    expect(closed).toBe('<section class="document-script" aria-labelledby="doc-3-script-head"><div class="document-script-head">'
      + '<button type="button" id="doc-3-script-head" class="document-script-toggle" aria-expanded="false" aria-controls="doc-3-script"><span class="codicon codicon-chevron-right" data-icon="chevron-right" aria-hidden="true"></span>Script</button>'
      + '<span class="document-script-lines">2 lines</span><span class="document-script-notice" role="status"></span><div class="document-script-actions" role="group" aria-label="Script">'
      // Script As's destinations, in its order and with its icons.
      + '<button type="button" class="icon-button" aria-label="Open in Query Window" title="Open in Query Window" data-destination="newQuery"><span class="codicon codicon-file-code" data-icon="file-code" aria-hidden="true"></span></button>'
      + '<button type="button" class="icon-button" aria-label="Save Script As…" title="Save Script As…" data-destination="file"><span class="codicon codicon-save-as" data-icon="save-as" aria-hidden="true"></span></button>'
      + '<button type="button" class="icon-button" aria-label="Copy" title="Copy" data-destination="clipboard"><span class="codicon codicon-clippy" data-icon="clippy" aria-hidden="true"></span></button></div></div></section>')
    const open = drawer(true, { state: 'ready', text: 'ALTER DATABASE [x] SET READ_ONLY\nGO\n' }, 'Script copied to the clipboard.')
    expect(open).toContain('<section class="document-script" aria-labelledby="doc-3-script-head" data-open="" style="flex-basis:40%">'
      + '<div class="document-script-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize Script" tabindex="0" aria-valuenow="40" aria-valuemin="15" aria-valuemax="70"></div>')
    expect(open).toContain('aria-expanded="true"')
    expect(open).toContain('<span class="document-script-notice" role="status">Script copied to the clipboard.</span>')
    expect(open).toContain('<div class="document-script-body" id="doc-3-script"><textarea class="document-script-text" readOnly="" aria-label="Script Text" spellCheck="false" wrap="off">ALTER DATABASE [x] SET READ_ONLY\nGO\n</textarea></div>')
    // Nothing to deliver yet: the actions wait for a script, and their tooltips say why.
    for (const content of [{ state: 'idle', message: 'No changes to script.' }, { state: 'loading' }, { state: 'ready', text: '' }, { state: 'failed', error: { message: 'Could not script.', code: 'SCRIPT_FAILED' } }] as ScriptContent[]) {
      const markup = drawer(true, content)
      expect(markup.match(/class="icon-button"[^>]*disabled=""/g)?.length, content.state).toBe(3)
      expect(markup, content.state).not.toContain('document-script-lines')
    }
    expect(drawer(false, { state: 'idle', message: 'No changes to script.' })).toContain('title="Open in Query Window — No changes to script."')
    // A document whose deliver() builds the script on demand enables the buttons even while the drawer is closed.
    const onDemand = html(createElement(ScriptDrawer, { id: 'doc-3', open: false, size: 0.4, content: { state: 'idle', message: 'No changes to script.' }, canDeliver: true, onToggle: () => {}, onResize: () => {}, onDeliver: () => {} }))
    expect(onDemand).not.toContain('disabled=""')
    expect(onDemand).toContain('title="Open in Query Window"')
    const blocked = html(createElement(ScriptDrawer, { id: 'doc-3', open: false, size: 0.4, content: { state: 'idle', message: 'No changes to script.' }, canDeliver: false, disabledReason: 'No changes to script.', onToggle: () => {}, onResize: () => {}, onDeliver: () => {} }))
    expect(blocked.match(/class="icon-button"[^>]*disabled=""/g)?.length).toBe(3)
    expect(blocked).toContain('title="Copy — No changes to script."')
    expect(drawer(true, { state: 'idle', message: 'No changes to script.' })).toContain('<p class="document-script-empty">No changes to script.</p>')
    expect(drawer(true, { state: 'loading' })).toContain('<div class="skeleton" role="status"><span class="visually-hidden">Scripting…</span>')
    expect(drawer(true, { state: 'ready', text: '' })).toContain('<p class="document-script-empty">The script is empty.</p>')
    // A failed preview is a status, not an alert: it must not interrupt someone typing.
    expect(drawer(true, { state: 'failed', error: { message: 'Could not script.', code: 'SCRIPT_FAILED' } })).toContain('<p class="inline-error-message" role="status">Could not script.</p>')
    const long = drawer(true, { state: 'ready', text: 'PRINT 1\n'.repeat(frameLimits.previewLines + 1) })
    expect(long).toContain('<p class="document-script-note">Showing the first 5,000 lines of 5,001. Open in Query Window, Save Script As… and Copy take the whole script.</p>')
    // The drawer's words and icons are the scripting catalogue's.
    expect(scriptDrawerActions).toEqual(scriptDestinations.map(destination => ({ destination, label: scriptDestinationSpecs[destination].drawerTitle, icon: scriptDestinationSpecs[destination].icon })))
  })
  it('adds the drawer under the content when the document has a script, from the frame state', () => {
    const frame = { ...initialFrameState(sections), scriptOpen: true, scriptSize: 0.25 }
    const markup = html(createElement(DocumentFrameView, { id: 'doc-4', title: 'AdventureWorks', sections: sections.map(section => ({ ...section, content: section.title })), frame,
      script: { content: { state: 'ready', text: 'SELECT 1' }, onDeliver: () => {} } }))
    expect(markup).toMatch(/<\/div><\/div><section class="document-script" aria-labelledby="doc-4-script-head" data-open="" style="flex-basis:25%">/)
    // Without a frame state there is nowhere to keep the drawer's height, so there is no drawer.
    expect(html(createElement(DocumentFrameView, { id: 'doc-5', title: 'x', script: { content: { state: 'loading' }, onDeliver: () => {} } }))).not.toContain('document-script')
  })
})

describe('document frame verbs in a workbench', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
  /** The real command, context key and keybinding services, and the frame as documents use it (its default export). */
  function setup(options: { platform?: Platform; modal?: () => boolean; settings?: Partial<SettingsValues> } = {}) {
    const fixture = workbenchFixture(options)
    cleanups.push(fixture.dispose)
    const workbench = { ...fixture, platform: options.platform ?? 'win32' } as unknown as Workbench
    const render = (verbs: readonly Verb[]) => {
      let drawn: readonly HeaderVerb[] = []
      function Probe() { drawn = useHeaderVerbs(verbs); return null }
      const markup = html(createElement(WorkbenchProvider, { workbench, children: [createElement(DocumentFrame, { key: 'frame', id: 'doc', title: 'Doc', verbs }), createElement(Probe, { key: 'probe' })] }))
      return { markup, verbs: drawn }
    }
    return { ...fixture, render }
  }
  it('keeps a page\'s buttons as they stand on that page while a query in another group is the active document', async () => {
    const { render, connect, api, documents, commands, context, operations, activity, jobActivity } = setup()
    api.push(readyBackend())
    connect(connectionInfo('c1'))
    const pages = [
      { id: operations.open('c1', 'executions'), verbs: ['ssis.refreshOperations', 'ssis.pauseOperations'] as const },
      { id: activity.open('c1')!, verbs: ['activity.refresh', 'activity.togglePause', 'activity.toggleSplit'] as const },
      { id: jobActivity.open('c1')!, verbs: ['agent.refreshJobs'] as const }
    ]
    const drawn = ({ id, verbs }: typeof pages[number]) => render(verbs.map(command => ({ command, args: { tabId: id } }))).verbs
    const states = (page: typeof pages[number]) => drawn(page).map(({ command, disabled, pressed }) => [command, disabled, pressed])
    const onPage = pages.map(page => { documents.activate(page.id); return states(page) })
    expect(onPage.flat().filter(([, disabled]) => disabled)).toEqual([])
    const query = documents.create('Test.sql', 'SELECT 1', 'master')
    expect(pages.map(states)).toEqual(onPage)
    // The menus and keys go on acting on the query.
    expect(context.getState()).toMatchObject({ activeDocumentIsQuery: true, activeDocumentIsSsisOperations: false })
    expect(commands.isEnabled('ssis.pauseOperations')).toBe(false)
    // Pressed from the page, Pause pauses that page, and the button there says so.
    drawn(pages[0])[1].run()
    await vi.waitFor(() => expect(states(pages[0])[1]).toEqual(['ssis.pauseOperations', false, true]))
    expect(documents.getSnapshot().activeId).toBe(query.id)
    drawn(pages[1])[1].run()
    await vi.waitFor(() => expect(states(pages[1]).slice(0, 2)).toEqual([['activity.refresh', true, undefined], ['activity.togglePause', false, true]]))
  })
  it('draws each verb as its command stands: enabled or not, toggled as its context key says, with its key, run as the toolbar runs it', async () => {
    let modal = false
    const { render, output, documents, commands } = setup({ modal: () => modal })
    const verbs: Verb[] = [{ command: 'file.save', emphasis: 'primary' }, { command: 'view.toggleResultsPane' }]
    const first = render(verbs)
    // No document is open: Save cannot run, and the results pane is hidden.
    expect(first.markup).toContain('<button type="button" class="document-verb primary" data-command="file.save" title="Save (Ctrl+S)" disabled="">')
    expect(first.markup).toContain('<button type="button" class="document-verb" data-command="view.toggleResultsPane" title="Toggle Results Pane (Ctrl+R)" aria-pressed="false" disabled="">')
    const doc = documents.create('Test.sql', 'SELECT 1', 'master')
    output.show(doc.id)
    const hide = vi.spyOn(output, 'hide')
    const shown = render(verbs)
    expect(shown.markup).toContain('<button type="button" class="document-verb" data-command="view.toggleResultsPane" title="Toggle Results Pane (Ctrl+R)" aria-pressed="true">')
    const execute = vi.spyOn(commands, 'execute')
    shown.verbs[1].run()
    expect(execute).toHaveBeenLastCalledWith('view.toggleResultsPane', undefined, 'toolbar')
    await expect(execute.mock.results[0].value).resolves.toBe(true)
    expect(hide).toHaveBeenCalledOnce()
    // A verb is a user's action, so an open dialog holds it back, as it does the toolbar's.
    modal = true
    shown.verbs[1].run()
    await expect(execute.mock.results[1].value).resolves.toBe(false)
    expect(hide).toHaveBeenCalledOnce()
  })
  it('words its verbs for the workbench\'s platform and settings', () => {
    const verbs: Verb[] = [{ command: 'file.revealInFolder' }, { command: 'explorer.selectTopRows' }]
    expect(setup({ platform: 'darwin', settings: { 'objectExplorer.selectTopRows': 500 } }).render(verbs).verbs.map(verb => verb.label)).toEqual(['Reveal in Finder', 'Select Top 500 Rows'])
    expect(setup().render(verbs).verbs.map(verb => verb.label)).toEqual(['Open Containing Folder', `Select Top ${defaultSettings['objectExplorer.selectTopRows']} Rows`])
  })
})

describe('document frame styles and colors', () => {
  it('marks the current section by more than its fill, at once, hovered or not, and in the selection colors under forced colors', () => {
    const current = ['button', '.document-nav-item', '[aria-current="location"]', ':not(:disabled)']
    for (const state of [[], [':hover']]) {
      const style = computed([...current, ...state]), name = state.join('') || 'rest'
      // button:hover:not(:disabled) outranks a lone state rule; the current section must keep its fill and edge under the pointer.
      expect(style.get('background-color'), name).toBe('var(--varia-list-inactiveSelectionBackground)')
      expect(style.get('color'), name).toBe('var(--varia-list-inactiveSelectionForeground)')
      expect(style.get('box-shadow'), name).toBe('inset 2px 0 0 var(--varia-panelTitle-activeBorder)')
      expect(style.get('transition'), name).toBe('none')
      // Out of forcing, it sets every colour itself, so no theme colour reaches it.
      const strong = computed([...current, ...state], true)
      expect([strong.get('forced-color-adjust'), strong.get('background-color'), strong.get('color')], name).toEqual(['none', 'Highlight', 'HighlightText'])
    }
    expect(computed([...current, ':focus-visible'], true).get('outline-color')).toBe('2px solid HighlightText')
    expect(valueOf('.document-nav-item[aria-current="location"] > .codicon', 'color', forced)).toBe('HighlightText')
    // Forced colors would draw the transparent button border round every item.
    expect(computed(['button', '.document-nav-item'], true).get('border-style')).toBe('none')
    // The read-only script box and the splitter show keyboard focus.
    expect(valueOf('.document-script-text:focus-visible', 'outline')).toBe('2px solid var(--varia-focusBorder)')
    expect(valueOf('.document-script-splitter:hover, .document-script-splitter:focus-visible', 'background')).toBe('var(--varia-sash-hoverBorder)')
  })
  it('draws secondary verbs borderless, as Calm Pro does, with the neutral border for outline and danger verbs', () => {
    const ghost = computed(['button', '.document-verb', ':not(.primary)', ':not(:disabled)'])
    expect([ghost.get('border-color'), ghost.get('color')]).toEqual(['1px solid transparent', 'var(--varia-button-secondaryForeground)'])
    for (const emphasis of ['.outline', '.danger']) expect(computed(['button', '.document-verb', emphasis, ':not(.primary)', ':not(:disabled)']).get('border-color'), emphasis).toBe('var(--varia-button-border)')
    // The title in the strong text of the focused tab; fact values in plain text beside their muted labels.
    expect(computed(['h1', '.document-title']).get('color')).toBe('var(--varia-tab-activeForeground)')
    expect([valueOf('.document-facts dd', 'color'), valueOf('.document-facts dt', 'color')]).toEqual(['var(--varia-foreground)', 'var(--varia-descriptionForeground)'])
    expect(valueOf('.document-facts dd', 'font-weight')).toBeUndefined()
  })
  it('lets the splitter take a touch drag, and shows focus on the section column', () => {
    // Without it a touch or pen drag starts a pan, which cancels the pointer after its first move.
    expect(valueOf('.document-script-splitter', 'touch-action')).toBe('none')
    expect(valueOf('.document-sections:focus-visible', 'outline')).toBe('2px solid var(--varia-focusBorder)')
    // The column is each section's offsetParent, so scrolling it to a section's offsetTop brings that heading to its top.
    expect(valueOf('.document-sections', 'position')).toBe('relative')
  })
  it('keeps a danger verb in the error colour when hovered, and a pressed verb in the selection colours', () => {
    const danger = ['button', '.document-verb', '.danger', ':not(.primary)', ':not(:disabled)']
    for (const state of [[], [':hover']]) {
      const style = computed([...danger, ...state]), name = state.join('') || 'rest'
      // button:hover:not(:disabled) outranks a lone .danger rule: the words would turn neutral just as the pointer reaches Stop.
      expect([style.get('color'), style.get('border-color')], name).toEqual(['var(--varia-errorForeground)', 'var(--varia-button-border)'])
    }
    expect(computed([...danger, ':hover']).get('background-color')).toBe('var(--varia-button-secondaryHoverBackground)')
    const pressed = ['button', '.document-verb', '[aria-pressed="true"]', ':not(.primary)', ':not(:disabled)']
    for (const state of [[], [':hover']]) {
      const style = computed([...pressed, ...state]), name = state.join('') || 'rest'
      expect([style.get('background-color'), style.get('color'), style.get('border-color'), style.get('transition')], name)
        .toEqual(['var(--varia-list-inactiveSelectionBackground)', 'var(--varia-list-inactiveSelectionForeground)', 'var(--varia-panelTitle-activeBorder)', 'none'])
      const strong = computed([...pressed, ...state], true)
      expect([strong.get('forced-color-adjust'), strong.get('background-color'), strong.get('color'), strong.get('border-color')], name).toEqual(['none', 'Highlight', 'HighlightText', 'Highlight'])
    }
    // Off, a toggle verb is an ordinary one.
    expect(computed(['button', '.document-verb', '[aria-pressed="false"]', ':not(.primary)', ':not(:disabled)']).get('border-color')).toBe('1px solid transparent')
  })
  it('sizes its bars, buttons and rows from the density tokens', () => {
    expect(densityUse.bar).toContain('.document-script-head')
    expect(densityUse.control).toContain('.document-verb')
    expect(densityUse.row).toContain('.document-nav-item')
  })
  it('reuses existing keys, with pairs for every surface it draws on', () => {
    for (const key of ['breadcrumb.foreground', 'breadcrumb.separatorForeground'] as const) expect(colorRegistry[key].consumers, key).toContain('css')
    const has = (foreground: string, background: readonly string[], minimum: number) => contrastPairs.some(pair => pair.foreground === foreground && pair.minimum === minimum && pair.background.join() === background.join())
    expect(has('list.inactiveSelectionForeground', ['editor.background', 'list.inactiveSelectionBackground'], 4.5)).toBe(true)
    expect(has('panelTitle.activeBorder', ['editor.background', 'list.inactiveSelectionBackground'], 3)).toBe(true)
    expect(has('errorForeground', ['editor.background', 'list.inactiveSelectionBackground'], 3)).toBe(true)
    expect(has('errorForeground', ['editor.background', 'button.secondaryHoverBackground'], 4.5)).toBe(true)
    expect(has('focusBorder', ['editor.background', 'list.inactiveSelectionBackground'], 3)).toBe(true)
    expect(has('sash.hoverBorder', ['panel.background'], 3)).toBe(true)
    expect(colorRegistry['tab.activeForeground'].description).toContain('the title in the header of a document')
    expect(has('tab.activeForeground', ['editor.background'], 4.5)).toBe(true)
    expect(has('breadcrumb.separatorForeground', ['editor.background'], 4.5)).toBe(true)
  })
})
