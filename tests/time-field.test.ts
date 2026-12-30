// @vitest-environment happy-dom
// TimeField: the Agent schedule editor's time parts take typed digits (3 then 0 in the minutes is 30, not 00, the bug a native
// time input had when the editor wrote its value back on every keystroke), step, clear, paste and AM/PM, and its picker sets,
// cancels and closes. DraftInput keeps the schedule's native date inputs' own typing state the same way.
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import ScheduleEditor from '../src/renderer/src/agent/ScheduleEditor'
import { draftChange, draftText, type FieldDraft } from '../src/renderer/src/kit/draft-field'
import DraftInput from '../src/renderer/src/kit/DraftInput'
import TimeField from '../src/renderer/src/kit/TimeField'
import {
  edgePart, eraseDigit, parseTimeText, partText, pickerColumns, pickerPlace, pickerStep, stepPart, timeParts, timeWords, typeDigit, typeMeridiem, withPart, type TimeClock, type TimePart
} from '../src/renderer/src/kit/time-field'
import { compare, selectorParts, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import { formatDate, freq, noEndDate, parseDate, schedulePresets, secondsOf, subday, timeOf, type AgentScheduleFields } from '../src/shared/agent/schedule'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const at = (h: number, m = 0, s = 0) => h * 3600 + m * 60 + s
/** Types digits into a part the way TimeField does, moving on when a part completes. */
function typeAll(value: number, keys: string, clock: TimeClock, parts: readonly TimePart[] = ['hours', 'minutes', 'seconds']) {
  let index = 0, digits = ''
  for (const key of keys) {
    const typed = typeDigit(value, parts[index]!, digits, key, clock)
    value = typed.value
    digits = typed.digits
    if (typed.advance) index = Math.min(parts.length - 1, index + 1)
  }
  return { value, index }
}

describe('time-field typing', () => {
  it('builds a part from its digits, so 3 then 0 in the minutes is 30 and the caret moves on', () => {
    const first = typeDigit(at(2), 'minutes', '', '3', '12')
    expect(first).toEqual({ value: at(2, 3), digits: '3', advance: false })
    expect(typeDigit(first.value, 'minutes', first.digits, '0', '12')).toEqual({ value: at(2, 30), digits: '', advance: true })
    expect(typeAll(at(0), '0230', '12')).toEqual({ value: at(2, 30), index: 2 })
    expect(typeAll(at(0), '023005', '24')).toEqual({ value: at(2, 30, 5), index: 2 })
  })

  it('moves on at once when no second digit could fit, and starts a part again past its highest', () => {
    expect(typeDigit(at(0), 'minutes', '', '7', '12')).toEqual({ value: at(0, 7), digits: '', advance: true })
    expect(typeDigit(at(0), 'hours', '', '2', '12')).toMatchObject({ advance: true })
    expect(typeDigit(at(0), 'hours', '', '2', '24')).toMatchObject({ digits: '2', advance: false })
    expect(typeDigit(at(0), 'hours', '1', '3', '12')).toMatchObject({ value: at(3), advance: true })
    expect(typeDigit(at(0), 'hours', '2', '5', '24')).toMatchObject({ value: at(5), advance: true })
  })

  it('keeps a 12-hour hour\'s AM or PM, waits on a 0, and reads 00 and 12 as 12', () => {
    expect(typeDigit(at(14), 'hours', '', '3', '12')).toMatchObject({ value: at(15), advance: true })
    expect(typeDigit(at(14), 'hours', '', '0', '12')).toEqual({ value: at(14), digits: '0', advance: false })
    expect(typeDigit(at(14), 'hours', '0', '0', '12')).toMatchObject({ value: at(12) })
    expect(typeDigit(at(3), 'hours', '1', '2', '12')).toMatchObject({ value: at(0) })
    expect(typeDigit(at(15), 'hours', '1', '2', '12')).toMatchObject({ value: at(12) })
    expect(typeDigit(at(3), 'meridiem', '', '5', '12')).toEqual({ value: at(3), digits: '', advance: false })
  })

  it('steps parts with Up and Down, wrapping minutes and seconds without carrying and hours through the day', () => {
    expect(stepPart(at(2, 59), 'minutes', 1, '12')).toBe(at(2, 0))
    expect(stepPart(at(2, 0, 0), 'seconds', -1, '12')).toBe(at(2, 0, 59))
    expect(stepPart(at(11), 'hours', 1, '12')).toBe(at(12))
    expect(stepPart(at(0), 'hours', -1, '12')).toBe(at(23))
    expect(stepPart(at(9, 15), 'meridiem', 1, '12')).toBe(at(21, 15))
    // Home and End go to the hour's range, 1 and 12, as its spin button says; AM/PM stays.
    expect(edgePart(at(15, 20), 'hours', false, '12')).toBe(at(13, 20))
    expect(edgePart(at(3, 20), 'hours', true, '12')).toBe(at(0, 20))
    expect(edgePart(at(3, 20), 'minutes', true, '12')).toBe(at(3, 59))
  })

  it('clears a part with Backspace, and erasing the digits typed puts back the value from before them', () => {
    expect(eraseDigit(at(2, 30), 'minutes', undefined, at(2, 30), '12')).toEqual({ value: at(2, 30), digits: '' })
    expect(eraseDigit(at(2, 35), 'minutes', '35', at(2, 45), '12')).toEqual({ value: at(2, 3), digits: '3' })
    expect(eraseDigit(at(2, 3), 'minutes', '3', at(2, 45), '12')).toEqual({ value: at(2, 45), digits: '' })
    expect(eraseDigit(at(14), 'meridiem', undefined, at(14), '12')).toEqual({ value: at(14), digits: undefined })
  })

  it('takes A and P for AM and PM on a 12-hour clock only', () => {
    expect(typeMeridiem(at(9), 'p', '12')).toBe(at(21))
    expect(typeMeridiem(at(21), 'A', '12')).toBe(at(9))
    expect(typeMeridiem(at(9), 'p', '24')).toBeUndefined()
    expect(typeMeridiem(at(9), 'x', '12')).toBeUndefined()
  })

  it('reads a pasted time in either clock, and refuses what is no time of day', () => {
    expect(parseTimeText('14:30')).toBe(at(14, 30))
    expect(parseTimeText(' 2:30 PM ')).toBe(at(14, 30))
    expect(parseTimeText('2:30:05 pm')).toBe(at(14, 30, 5))
    expect(parseTimeText('12:00 a.m.')).toBe(at(0))
    expect(parseTimeText('2 PM')).toBe(at(14))
    for (const text of ['24:00', '13:00 PM', '0:30 AM', '2:60', '2', 'noon', '']) expect(parseTimeText(text), text).toBeUndefined()
  })

  it('draws parts, words and picker columns as the clock has them', () => {
    expect(timeParts({ clock: '12', seconds: true })).toEqual(['hours', 'minutes', 'seconds', 'meridiem'])
    expect(timeParts({ clock: '24', seconds: false })).toEqual(['hours', 'minutes'])
    expect(partText(at(0, 5), 'hours', '12')).toBe('12')
    expect(partText(at(14), 'meridiem', '12')).toBe('PM')
    expect(timeWords(at(14, 30), { clock: '12', seconds: true })).toBe('2:30:00 PM')
    expect(timeWords(at(14, 30), { clock: '24', seconds: false })).toBe('14:30')
    const columns = pickerColumns(at(23, 5), { clock: '12', seconds: false })
    expect(columns.map(column => column.part)).toEqual(['hours', 'minutes', 'meridiem'])
    expect(columns[0]!.options.map(option => option.text).slice(0, 3)).toEqual(['12', '01', '02'])
    expect(columns[0]!.options.find(option => option.selected)?.text).toBe('11')
    // Down from 11 PM wraps to 12 PM in the hour column; AM/PM stays.
    expect(pickerStep(columns[0]!, 'down')).toBe(at(12, 5))
    expect(pickerStep(columns[1]!, 'end')).toBe(at(23, 59))
    expect(withPart(at(23, 5), 'meridiem', 0, '12')).toBe(at(11, 5))
    // Home and End in the hour column give 1 and 12, as they do in the field, though its options start at 12.
    expect(pickerStep(columns[0]!, 'home')).toBe(at(13, 5))
    expect(pickerStep(columns[0]!, 'end')).toBe(at(12, 5))
    expect(pickerStep(columns[2]!, 'home')).toBe(at(11, 5))
    expect(pickerStep(pickerColumns(at(9), { clock: '24', seconds: false })[0]!, 'end')).toBe(at(23))
  })

  it('places the picker under the field, over it with more room there, and always inside the window', () => {
    const card = { width: 200, height: 240 }, view = { width: 800, height: 600 }
    expect(pickerPlace({ top: 100, bottom: 126, left: 50 }, card, view)).toEqual({ top: 130, left: 50 })
    expect(pickerPlace({ top: 500, bottom: 526, left: 700 }, card, view)).toEqual({ top: 256, left: 592 })
    // A short window, with room neither under nor over the field: the card stays inside it, Set and Cancel included.
    expect(pickerPlace({ top: 20, bottom: 46, left: 10 }, card, { width: 800, height: 260 })).toEqual({ top: 12, left: 10 })
    expect(pickerPlace({ top: 100, bottom: 126, left: 10 }, card, { width: 800, height: 200 })).toEqual({ top: 8, left: 10 })
  })
})

describe('draft-field', () => {
  it('draws the element\'s own text while it stands for the value, so a native date input keeps its typing state', () => {
    let value = 20260101, draft: FieldDraft<number> | undefined
    // Typing a year digit by digit: the in-between years are refused, and the element's text is kept, not written over.
    for (const text of ['0002-01-01', '0020-01-01', '0202-01-01', '2027-01-01']) {
      const next = draftChange(text, value, parseDate)
      draft = next.draft
      if (next.commit !== undefined) value = next.commit
      expect(draftText(draft, value, formatDate)).toBe(text)
    }
    expect(value).toBe(20270101)
    expect(draftText(draft, 20280101, formatDate)).toBe('2028-01-01')
  })
})

describe('DraftInput', () => {
  it('draws the date it still holds once a cleared field is left, not a blank the save would not send', async () => {
    function Dated() {
      const [value, setValue] = useState(20260101)
      return createElement(DraftInput<number>, { type: 'date', 'aria-label': 'Start Date', value, format: formatDate, parse: parseDate, onCommit: setValue })
    }
    const host = await mount(createElement(Dated))
    const input = host.querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(input.value).toBe('')
    await act(async () => { input.focus(); input.blur() })
    expect(input.value).toBe('2026-01-01')
  })
})

const fields: AgentScheduleFields = {
  name: 'Nightly', enabled: true, freqType: freq.daily, freqInterval: 1, freqSubdayType: subday.once, freqSubdayInterval: 0, freqRelativeInterval: 0,
  freqRecurrenceFactor: 0, activeStartDate: 20260101, activeEndDate: noEndDate, activeStartTime: 0, activeEndTime: 235959
}

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element) })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return host
}
const key = async (target: Element, keyName: string, init: KeyboardEventInit = {}) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...init })) })
}
const typeKeys = async (doc: Document, keys: string) => { for (const keyName of keys) await key(doc.activeElement!, keyName) }
const part = (host: Element, field: string, name: string) => host.querySelector<HTMLInputElement>(`[role="group"][aria-label="${field}"] [role="spinbutton"][aria-label="${name}"]`)!
const shown = (host: Element, field: string) => [...host.querySelectorAll<HTMLInputElement>(`[role="group"][aria-label="${field}"] [role="spinbutton"]`)].map(input => input.value).join(' ')

function Editor({ seen, base, ended }: { readonly seen: number[]; readonly base?: AgentScheduleFields; readonly ended?: number[] }) {
  const [current, setCurrent] = useState(base ?? fields)
  return createElement(ScheduleEditor, {
    idPrefix: 't', fields: current, ...base ? { base } : {}, problems: [], now: { date: 20261122, time: 143000 },
    onChange: next => { seen.push(next.activeStartTime); ended?.push(next.activeEndDate); setCurrent(next) }
  })
}

describe('The schedule editor\'s fields', () => {
  it('keeps each phrase in one piece and room for the longest preset\'s sentence, so a preset moves nothing', async () => {
    const host = await mount(createElement(Editor, { seen: [] }))
    const sentence = () => host.querySelector<HTMLElement>('.agent-schedule-sentence')!
    // Each preset's own, since at a given width a shorter sentence can wrap onto more lines than the one with the most characters.
    const kept = () => [...sentence().querySelectorAll<HTMLElement>('[data-reserve][aria-hidden]')].map(item => item.dataset.reserve)
    expect(kept()).toHaveLength(schedulePresets.length + 4)
    // With each frequency's longest, for what is chosen without a preset.
    for (const words of ['every day every 15 minutes', 'on Sunday, Monday, Tuesday, Wednesday, Thursday, Friday, Saturday every 15', 'of that month every 15', 'on the second weekend day of that month every 15']) expect(kept().filter(item => item!.includes(words)), words).not.toEqual([])
    const weekdays = [...host.querySelectorAll<HTMLButtonElement>('button.chip')].find(chip => chip.textContent === 'Weekdays At…')!
    for (const preset of schedulePresets.filter(item => !item.more)) {
      await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button.chip')].find(chip => chip.textContent === preset.label)!.click() })
      // In the wording with an end date, the longer one, which No end date may bring at any time.
      expect(kept(), preset.id).toContain(sentence().textContent!.replace(/starting on (\S+)\.$/, 'between $1 and 2027-11-22.'))
    }
    await act(async () => { weekdays.click() })
    expect(sentence().textContent).toContain('Monday, Tuesday, Wednesday, Thursday, Friday')
    const value = (selector: string, property: string) => stylesheetRules().find(rule => rule.selector === selector)?.declarations.find(item => item.property === property)?.value
    expect([value('.agent-schedule-editor > .agent-schedule-sentence', 'display'), value('.agent-schedule-editor > .agent-schedule-sentence > :where(strong), .agent-schedule-editor > .agent-schedule-sentence > :where(span)', 'grid-area')]).toEqual(['grid', '1 / 1'])
    expect([value('.agent-schedule-sentence > [data-reserve]', 'visibility'), value('.agent-schedule-sentence > [data-reserve]::before', 'content')]).toEqual(['hidden', "attr(data-reserve) / ''"])
    // As bold as the sentence's own strong text: lighter words would wrap onto fewer lines.
    expect(value('.agent-schedule-sentence > [data-reserve]', 'font-weight')).toBe('bolder')
    expect([...host.querySelectorAll('.agent-schedule-phrase')].map(phrase => phrase.textContent)).toContain('everyweek(s) on')
    // Each row lies over its tallest variants, drawn as the row itself draws them, without a name or an id that could be taken for the row's own.
    // A chip's check is left out: it lies in room the chip keeps (`data-plain`, checked below).
    const shape = (row: Element): string => [...row.children].filter(item => !item.matches('button.chip > .codicon')).map(item => `${item.tagName}.${item.className}(${item.matches('.agent-schedule-type') ? '' : shape(item) || item.textContent})`).join()
    const rows = (field: string) => [...host.querySelectorAll(`[data-field="t-${field}"] .agent-schedule-rows > .agent-schedule-row`)]
    const type = host.querySelector<HTMLSelectElement>('#t-type')!
    const choose = async (value: number) => { await act(async () => { type.value = String(value); type.dispatchEvent(new Event('change', { bubbles: true })) }) }
    for (const value of [freq.weekly, freq.relative]) {
      await choose(value)
      const [live, ...room] = rows('type')
      expect(room.map(shape), String(value)).toContain(shape(live!))
    }
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('#t-daily [role="radio"]')].find(item => item.textContent === 'Every')!.click() })
    const [daily, ...dailyRoom] = rows('daily')
    expect(dailyRoom.map(shape)).toEqual([shape(daily!)])
    for (const room of host.querySelectorAll('.agent-schedule-row[data-kept]')) {
      expect(room.getAttribute('aria-hidden')).toBe('true')
      expect(room.querySelectorAll(':is(input, select, [role="group"], [role="radiogroup"]):is([aria-label]:not([aria-label=""]), [aria-labelledby]):not(.time-field-part)')).toHaveLength(0)
    }
    expect(new Set([...host.querySelectorAll('[id]')].map(item => item.id)).size).toBe(host.querySelectorAll('[id]').length)
    await act(async () => { weekdays.click() })
    // On, a preset or a day has its check in room every one of them keeps, so none widens.
    expect(weekdays.getAttribute('aria-pressed')).toBe('true')
    expect(weekdays.querySelector('.codicon-check')).not.toBeNull()
    expect([...host.querySelectorAll('button.chip')].filter(chip => !chip.matches('[data-plain]'))).toEqual([])
  })
})

describe('The schedule editor\'s end date', () => {
  const box = (host: Element) => host.querySelector<HTMLInputElement>('input[aria-label="End Date"]')!
  const none = (host: Element) => [...host.querySelectorAll('label')].find(item => item.textContent === 'No end date')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!

  it('is always there, off and empty while No end date is checked, and starts late enough not to end the schedule at once', async () => {
    const ended: number[] = []
    const host = await mount(createElement(Editor, { seen: [], ended }))
    expect([none(host).checked, box(host).disabled, box(host).value]).toEqual([true, true, ''])
    // The room of the sentence above is the same either way, so the box stays under the pointer.
    const room = () => [...host.querySelectorAll<HTMLElement>('.agent-schedule-sentence > [data-reserve]')].map(item => item.dataset.reserve), before = room()
    expect(before.some(words => words!.includes('between 2026-11-22 and 2027-11-22'))).toBe(true)
    await act(async () => { none(host).click() })
    expect(room()).toEqual(before)
    expect(ended).toEqual([20271122])
    expect([none(host).checked, box(host).disabled, box(host).value]).toEqual([false, false, '2027-11-22'])
    await act(async () => { none(host).click() })
    expect(ended).toEqual([20271122, noEndDate])
    expect([none(host).checked, box(host).disabled, box(host).value]).toEqual([true, true, ''])
  })

  it('goes back to the end date the schedule was read with, unless that is over', async () => {
    for (const [read, expected] of [[20270131, 20270131], [20261122, 20261122], [20261121, 20271122]] as const) {
      const ended: number[] = []
      const host = await mount(createElement(Editor, { seen: [], ended, base: { ...fields, activeEndDate: read } }))
      expect(none(host).checked).toBe(false)
      await act(async () => { none(host).click() })
      await act(async () => { none(host).click() })
      expect(ended).toEqual([noEndDate, expected])
    }
  })
})

describe('The schedule editor\'s time field', () => {
  it('takes 0 2 3 0 typed into the hours as 02:30, then P for PM, and saves msdb\'s hhmmss', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Editor, { seen }))
    expect(shown(host, 'At')).toBe('12 00 00 AM')
    await act(async () => { part(host, 'At', 'Hours').focus() })
    await typeKeys(document, '0230')
    expect(shown(host, 'At')).toBe('02 30 00 AM')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Seconds')
    await key(document.activeElement!, 'p')
    expect(shown(host, 'At')).toBe('02 30 00 PM')
    expect(seen.at(-1)).toBe(143000)
    // In between, 3 in the minutes made 02:03 and the 0 then made 02:30: never 02:00.
    expect(seen).toEqual([20000, 20300, 23000, 143000])
    expect(part(host, 'At', 'Minutes').getAttribute('aria-valuenow')).toBe('30')
    expect(host.querySelector('[role="group"][aria-label="At"]')?.getAttribute('aria-description')).toBe('2:30:00 PM')
  })

  it('shows digits still building a part, clears one with Backspace, and steps with the arrows', async () => {
    const host = await mount(createElement(Editor, { seen: [] }))
    const minutes = part(host, 'At', 'Minutes')
    await act(async () => { minutes.focus() })
    await key(minutes, '4')
    expect(minutes.value).toBe('04')
    expect(minutes.hasAttribute('data-typing')).toBe(true)
    await key(minutes, 'Backspace')
    await key(minutes, 'Backspace')
    expect(minutes.value).toBe('--')
    // A screen reader hears the part as blank, not the value it still holds.
    expect([minutes.getAttribute('aria-valuetext'), minutes.hasAttribute('aria-valuenow')]).toEqual(['blank', false])
    // A cleared part steps from its first value going up.
    await key(minutes, 'ArrowUp')
    expect(minutes.value).toBe('00')
    await key(minutes, 'ArrowDown')
    expect(minutes.value).toBe('59')
    await key(minutes, 'ArrowDown')
    expect(minutes.value).toBe('58')
    await key(minutes, 'ArrowLeft')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Hours')
  })

  it('puts back the value from before a digit when Backspace erases it, and ignores digits on AM/PM', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Editor, { seen }))
    const minutes = part(host, 'At', 'Minutes')
    await act(async () => { minutes.focus() })
    await key(minutes, '3')
    expect(seen.at(-1)).toBe(300)
    await key(minutes, 'Backspace')
    expect(minutes.value).toBe('--')
    expect(seen.at(-1)).toBe(0)
    await act(async () => { minutes.blur() })
    expect(minutes.value).toBe('00')
    // Escape undoes digits being typed, as erasing them does; a click to another part drops them, so the part starts again.
    await act(async () => { minutes.focus() })
    await key(minutes, '4')
    await key(minutes, 'Escape')
    expect(minutes.value).toBe('00')
    expect(seen.at(-1)).toBe(0)
    await key(minutes, '1')
    await act(async () => { part(host, 'At', 'Hours').focus() })
    expect(minutes.hasAttribute('data-typing')).toBe(false)
    await act(async () => { minutes.focus() })
    await key(minutes, '5')
    expect(minutes.value).toBe('05')
    const meridiem = part(host, 'At', 'AM or PM')
    await act(async () => { meridiem.focus() })
    await key(meridiem, '5')
    expect(meridiem.value).toBe('AM')
    expect(meridiem.hasAttribute('data-typing')).toBe(false)
  })

  it('draws the focused part as a selected cell: its focus rules outrank the part’s own', () => {
    const rules = stylesheetRules()
    const rank = (wanted: (selector: string) => boolean, at = '') => {
      const index = rules.findIndex(rule => rule.at.join(' ') === at && selectorParts(rule.selector).some(wanted) && rule.declarations.some(declaration => declaration.property === 'background'))
      const selector = selectorParts(rules[index]!.selector).find(wanted)!
      return { index, specificity: specificity(selector) }
    }
    const base = rank(selector => selector.includes('time-field-part') && !selector.includes(':focus') && !selector.includes('meridiem') && !selector.includes('typing'))
    const focus = rank(selector => selector.includes('time-field-part') && selector.endsWith(':focus'))
    const forced = rank(selector => selector.includes('time-field-part') && selector.endsWith(':focus'), '@media (forced-colors: active)')
    // The picker's lists are their options' offset parent, so centring the selected option measures from the list itself.
    expect(rules.some(rule => !rule.at.length && rule.selector === '.time-picker-list' && rule.declarations.some(declaration => declaration.property === 'position' && declaration.value === 'relative'))).toBe(true)
    for (const rule of [focus, forced]) expect(compare(rule.specificity, base.specificity) > 0 || (compare(rule.specificity, base.specificity) === 0 && rule.index > base.index)).toBe(true)
  })

  it('gives AM and PM room to be read whole, never an ellipsis', () => {
    const rule = stylesheetRules().find(item => !item.at.length && item.selector.includes('[data-part="meridiem"]'))!
    const value = (property: string) => rule.declarations.find(declaration => declaration.property === property)?.value
    expect(parseFloat(value('width')!)).toBeGreaterThanOrEqual(3.4)
    expect(value('text-overflow')).toBe('clip')
  })

  it('fades a disabled field once: its parts and button keep full opacity inside it', () => {
    const rules = stylesheetRules()
    const winner = (element: 'input' | 'button') => rules.filter(rule => !rule.at.length && rule.declarations.some(declaration => declaration.property === 'opacity'))
      .flatMap((rule, index) => selectorParts(rule.selector).filter(selector => selector.endsWith(':disabled') && (selector.includes(element) || selector.includes('time-field')))
        .map(selector => ({ index, selector, value: rule.declarations.find(declaration => declaration.property === 'opacity')!.value, specificity: specificity(selector) })))
    for (const element of ['input', 'button'] as const) {
      const all = winner(element), field = all.find(rule => rule.selector.startsWith('.time-field[data-disabled]'))!
      expect(field.value).toBe('1')
      // It outranks every other :disabled opacity rule that could match a part or the button (never a child of something else; a property row's, a plain button's).
      for (const other of all.filter(rule => !rule.selector.includes(' > '))) expect(compare(field.specificity, other.specificity) > 0).toBe(true)
    }
  })

  it('focuses the nearest part on a press on its padding or separators, so the focus never goes to nothing', async () => {
    const host = await mount(createElement(Editor, { seen: [] }))
    const field = host.querySelector<HTMLElement>('[role="group"][aria-label="At"]')!
    // Parts laid out 20 pixels apart; a press at x 45 is nearest the minutes, centred at 50.
    field.querySelectorAll<HTMLInputElement>('input').forEach((input, index) => Object.defineProperty(input, 'getBoundingClientRect', { value: () => ({ left: 20 * index + 5, right: 20 * index + 15 }) }))
    const separator = field.querySelectorAll('.time-field-separator')[1]!
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 45 })
    await act(async () => { separator.dispatchEvent(press) })
    expect(press.defaultPrevented).toBe(true)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Seconds')
    // A press on a part itself is the browser's to handle.
    const minutes = field.querySelector<HTMLInputElement>('[aria-label="Minutes"]')!
    const onPart = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => { minutes.dispatchEvent(onPart) })
    expect(onPart.defaultPrevented).toBe(false)
  })

  it('keeps only one part in the tab order and blocks other characters', async () => {
    const host = await mount(createElement(Editor, { seen: [] }))
    const parts = [...host.querySelectorAll<HTMLInputElement>('[role="group"][aria-label="At"] [role="spinbutton"]')]
    expect(parts.map(input => input.tabIndex)).toEqual([0, -1, -1, -1])
    const event = new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true })
    await act(async () => { parts[1]!.focus(); parts[1]!.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(parts.map(input => input.tabIndex)).toEqual([-1, 0, -1, -1])
  })
})

function Field({ seen, initial = at(9, 15) }: { readonly seen: number[]; readonly initial?: number }) {
  const [value, setValue] = useState(initial)
  return createElement('div', null, createElement(TimeField, { label: 'When', value, onChange: next => { seen.push(next); setValue(next) } }), createElement('button', { type: 'button' }, 'Elsewhere'))
}
const picker = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Choose a Time"]')
const option = (list: string, text: string) => [...picker()!.querySelectorAll<HTMLElement>(`[role="listbox"][aria-label="${list}"] [role="option"]`)].find(item => item.textContent === text)!

describe('The time picker', () => {
  it('opens from the clock button on the hour column, sets a clicked time at once, and Set keeps it', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Field, { seen }))
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!
    await act(async () => { button.click() })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(picker()).not.toBeNull()
    expect(picker()!.hasAttribute('aria-modal')).toBe(false)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Hours')
    expect(option('Hours', '09').getAttribute('aria-selected')).toBe('true')
    await act(async () => { option('AM or PM', 'PM').click() })
    await act(async () => { option('Minutes', '45').click() })
    expect(shown(host, 'When')).toBe('09 45 00 PM')
    await act(async () => { [...picker()!.querySelectorAll('button')].find(item => item.textContent === 'Set')!.click() })
    expect(picker()).toBeNull()
    expect(seen.at(-1)).toBe(at(21, 45))
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Minutes')
  })

  it('walks the columns with the arrow keys, and Escape puts the time it opened on back', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Field, { seen }))
    await act(async () => { part(host, 'When', 'Hours').focus() })
    await key(document.activeElement!, 'ArrowDown', { altKey: true })
    expect(picker()).not.toBeNull()
    await key(document.activeElement!, 'ArrowDown')
    expect(shown(host, 'When')).toBe('10 15 00 AM')
    await key(document.activeElement!, 'ArrowRight')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Minutes')
    await key(document.activeElement!, 'End')
    expect(shown(host, 'When')).toBe('10 59 00 AM')
    await key(document.activeElement!, 'Escape')
    expect(picker()).toBeNull()
    expect(shown(host, 'When')).toBe('09 15 00 AM')
    expect(seen.at(-1)).toBe(at(9, 15))
  })

  it('closes keeping the time on a press outside, and Enter keeps it too', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Field, { seen }))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowUp')
    await act(async () => { [...host.querySelectorAll('button')].find(item => item.textContent === 'Elsewhere')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
    expect(picker()).toBeNull()
    expect(shown(host, 'When')).toBe('08 15 00 AM')
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowUp')
    await key(document.activeElement!, 'Enter')
    expect(picker()).toBeNull()
    expect(seen.at(-1)).toBe(at(7, 15))
  })

  it('draws in the body, or in a modal dialog layer, and keeps Tab inside', async () => {
    const host = await mount(createElement(Field, { seen: [] }))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    // Out of the field's pane, whose container query would hold a fixed popover to it.
    expect(picker()!.parentElement).toBe(document.body)
    await key(document.activeElement!, 'Tab')
    expect(document.activeElement?.textContent).toBe('Set')
    await key(document.activeElement!, 'Tab')
    expect(document.activeElement?.textContent).toBe('Cancel')
    await key(document.activeElement!, 'Tab')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Hours')
    await key(document.activeElement!, 'Escape')
    const backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop'
    document.body.append(backdrop)
    cleanups.push(() => backdrop.remove())
    const dialog = await mount(createElement(Field, { seen: [] }))
    backdrop.append(dialog)
    await act(async () => { dialog.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    expect(picker()!.parentElement).toBe(backdrop)
  })

  it('closes on Escape from a part of the field, putting its time back, without the dialog behind taking it', async () => {
    const reached: string[] = []
    const host = await mount(createElement('form', { onKeyDown: (event: { key: string }) => reached.push(event.key) }, createElement(Field, { seen: [] })))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowDown')
    const hours = part(host, 'When', 'Hours')
    await act(async () => { hours.focus() })
    await key(hours, 'Escape')
    expect(picker()).toBeNull()
    expect(shown(host, 'When')).toBe('09 15 00 AM')
    expect(reached).toEqual([])
  })

  it('settles a press outside once, even one that ends in pointercancel, giving the focus to the column last used', async () => {
    const host = await mount(createElement(Field, { seen: [] }))
    const elsewhere = [...host.querySelectorAll('button')].find(item => item.textContent === 'Elsewhere')!
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await act(async () => { elsewhere.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
    await act(async () => { (document.activeElement as HTMLElement).blur(); document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })) })
    // A press the browser cancelled still gives the focus back, so a dialog behind keeps its keys.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Hours')
    // A later press that leaves the focus on the body is not the old press's to answer.
    await act(async () => { (document.activeElement as HTMLElement).blur(); document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
    expect(document.activeElement).toBe(document.body)
    // Open on the hours, move to the minutes column, press outside: the minutes take the focus once the press is over.
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowRight')
    await act(async () => { elsewhere.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
    await act(async () => { (document.activeElement as HTMLElement).blur(); document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Minutes')
  })

  it('keeps the time on Enter in a part while the picker is open, without the dialog behind taking it', async () => {
    const reached: string[] = []
    const seen: number[] = []
    const host = await mount(createElement('form', { onKeyDown: (event: { key: string }) => reached.push(event.key) }, createElement(Field, { seen })))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowDown')
    const minutes = host.querySelector<HTMLInputElement>('[aria-label="Minutes"]')!
    await act(async () => { minutes.focus() })
    expect(picker()).not.toBeNull()
    await key(minutes, 'Enter')
    expect(picker()).toBeNull()
    expect(seen.at(-1)).toBe(at(10, 15))
    expect(reached).not.toContain('Enter')
    // The focus stays on the part Enter was pressed in, not the column the picker opened on; Alt+Down does the same.
    expect(document.activeElement).toBe(minutes)
    await key(minutes, 'ArrowDown', { altKey: true })
    expect(picker()).not.toBeNull()
    const seconds = host.querySelector<HTMLInputElement>('[aria-label="Seconds"]')!
    await act(async () => { seconds.focus() })
    await key(seconds, 'ArrowDown', { altKey: true })
    expect(picker()).toBeNull()
    expect(document.activeElement).toBe(seconds)
  })

  it('sends whole minutes from a field without seconds, and puts back a stored time that has seconds exactly (pager duty)', async () => {
    const saved: number[] = []
    function Duty() {
      const [stored, setStored] = useState(235959)
      return createElement(TimeField, { label: 'End', seconds: false, value: secondsOf(stored), onChange: next => { const time = timeOf(next); saved.push(time); setStored(time) } })
    }
    const host = await mount(createElement(Duty))
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!
    const cancel = () => [...picker()!.querySelectorAll('button')].find(item => item.textContent === 'Cancel')!.click()
    // Cancel straight from the stored 23:59:59 puts it back as it was, seconds and all, so the document has no change to save.
    await act(async () => { button.click() })
    await act(async () => { option('Hours', '10').click() })
    expect(saved.at(-1)).toBe(225900)
    await act(async () => { cancel() })
    expect(saved.at(-1)).toBe(235959)
    // Opening and cancelling with no change sends nothing.
    const count = saved.length
    await act(async () => { button.click() })
    await act(async () => { cancel() })
    expect(saved.length).toBe(count)
    // Escape after a digit puts it back exactly too.
    const minutes = host.querySelector<HTMLInputElement>('[aria-label="Minutes"]')!
    await act(async () => { minutes.focus() })
    await key(minutes, '3')
    expect(saved.at(-1)).toBe(230300)
    await key(minutes, 'Escape')
    expect(saved.at(-1)).toBe(235959)
    // 3 then 0 is 30, not a fresh 0, though the stored time had seconds the field does not show; the edit is whole minutes.
    await key(minutes, '3')
    await key(minutes, '0')
    expect(saved.at(-1)).toBe(233000)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('AM or PM')
    // Once the focus leaves, the edit is over: setting 23:59 again later is an edit like any other, in whole minutes.
    await act(async () => { (document.activeElement as HTMLElement).blur() })
    await act(async () => { minutes.focus() })
    await key(minutes, '5')
    await key(minutes, '9')
    expect(saved.at(-1)).toBe(235900)
  })

  it('gives the focus back to the field when the window loses it with the picker open', async () => {
    const host = await mount(createElement(Field, { seen: [] }))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await act(async () => { window.dispatchEvent(new Event('blur')) })
    expect(picker()).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Hours')
  })

  it('keeps its keys from a dialog behind it, so Enter sets the time without pressing the dialog’s OK', async () => {
    const reached: string[] = []
    const host = await mount(createElement('form', { onKeyDown: (event: { key: string }) => reached.push(event.key) }, createElement(Field, { seen: [] })))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await key(document.activeElement!, 'ArrowDown')
    await key(document.activeElement!, 'Enter')
    expect(picker()).toBeNull()
    expect(reached).toEqual([])
  })

  it('stays open on a press on its headings or padding, with the focus still in its column', async () => {
    const host = await mount(createElement(Field, { seen: [] }))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    const heading = picker()!.querySelector('.time-picker-heading')!
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      heading.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
      heading.dispatchEvent(press)
    })
    // The browser moves no focus on a press it was told to leave alone, so the picker's blur handling never fires.
    expect(press.defaultPrevented).toBe(true)
    expect(picker()).not.toBeNull()
    expect(document.activeElement?.getAttribute('role')).toBe('listbox')
  })

  it('stays open on a press on the field’s own padding, with the focus still in its column', async () => {
    const host = await mount(createElement(Field, { seen: [] }))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    const separator = host.querySelector('.time-field-separator')!
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      separator.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
      separator.dispatchEvent(press)
    })
    expect(press.defaultPrevented).toBe(true)
    expect(picker()).not.toBeNull()
    expect(document.activeElement?.getAttribute('role')).toBe('listbox')
  })

  it('puts back a time set from outside while it was open, not the one it opened on', async () => {
    let set: (value: number) => void = () => {}
    function Outside() {
      const [value, setValue] = useState(at(9, 15))
      set = setValue
      return createElement(TimeField, { label: 'When', value, onChange: setValue })
    }
    const host = await mount(createElement(Outside))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Choose a Time"]')!.click() })
    await act(async () => { set(at(18, 0)) })
    await key(document.activeElement!, 'Escape')
    expect(shown(host, 'When')).toBe('06 00 00 PM')
  })

  it('takes a pasted time and ignores text that is no time', async () => {
    const seen: number[] = []
    const host = await mount(createElement(Field, { seen }))
    const hours = part(host, 'When', 'Hours')
    const paste = (text: string) => { const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown }; event.clipboardData = { getData: () => text }; hours.dispatchEvent(event) }
    await act(async () => { paste('4:05:06 pm') })
    expect(shown(host, 'When')).toBe('04 05 06 PM')
    await act(async () => { paste('soon') })
    expect(shown(host, 'When')).toBe('04 05 06 PM')
    expect(seen).toEqual([at(16, 5, 6)])
  })
})
