// @vitest-environment happy-dom
// Typing into the schedule editor's time and date fields. A native time input keeps its own per-segment typing state (3 then 0 builds 30)
// that any value written into the element resets, so the editor must never write back while the user types: formatTime drops ":00"
// seconds, and writing "02:03" over the element's "02:03:00" after the 3 turned the next 0 into 00 instead of 30.
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import ScheduleEditor from '../src/renderer/src/agent/ScheduleEditor'
import { dutyTime, timeText } from '../src/renderer/src/agent/OperatorDocument'
import { draftChange, draftText, type FieldDraft } from '../src/renderer/src/kit/draft-field'
import { formatTime, freq, noEndDate, parseTime, subday, type AgentScheduleFields } from '../src/shared/agent/schedule'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

/** The element's text after each keystroke of typing 3 then 0 into the minutes of 02:00:00, as Chromium reports it with step=1. */
const typedMinutes = ['02:03:00', '02:30:00']

describe('draft-field', () => {
  it('draws the element\'s own text while it stands for the value, so typing 3 then 0 into minutes gives 30', () => {
    let value = 20000, draft: FieldDraft<number> | undefined
    for (const text of typedMinutes) {
      const next = draftChange(text, value, parseTime)
      draft = next.draft
      if (next.commit !== undefined) value = next.commit
      // The text drawn is the element's own, so React writes nothing into it and the segment's typing state survives.
      expect(draftText(draft, value, formatTime)).toBe(text)
    }
    expect(value).toBe(23000)
    // What the old code drew after the 3: a different text, which reset the segment.
    expect(formatTime(20300)).toBe('02:03')
  })

  it('keeps a half-cleared field as typed and commits nothing until it is complete again', () => {
    const next = draftChange('', 23000, parseTime)
    expect(next.commit).toBeUndefined()
    expect(draftText(next.draft, 23000, formatTime)).toBe('')
  })

  it('draws the parent\'s value once it changes from outside or refuses the commit', () => {
    const typed = draftChange('02:30:00', 20000, parseTime)
    expect(draftText(typed.draft, 40000, formatTime)).toBe('04:00')
    expect(draftText(typed.draft, 20000, formatTime)).toBe('02:00')
  })

  it('reads operator duty hours only once both parts are typed', () => {
    expect(dutyTime('08:30')).toBe(83000)
    expect(dutyTime('')).toBeUndefined()
    expect(timeText(83000)).toBe('08:30')
  })
})

const fields: AgentScheduleFields = {
  name: 'Nightly', enabled: true, freqType: freq.daily, freqInterval: 1, freqSubdayType: subday.once, freqSubdayInterval: 0, freqRelativeInterval: 0,
  freqRecurrenceFactor: 0, activeStartDate: 20260101, activeEndDate: noEndDate, activeStartTime: 20000, activeEndTime: 235959
}

function Harness({ seen }: { readonly seen: number[] }) {
  const [current, setCurrent] = useState(fields)
  return createElement(ScheduleEditor, {
    idPrefix: 't', fields: current, problems: [], now: { date: 20261122, time: 143000 },
    onChange: next => { seen.push(next.activeStartTime); setCurrent(next) }
  })
}

// Chromium keeps "02:03:00" as typed into a step=1 field, while happy-dom normalizes it to "02:03"; store time text raw, as Chromium does,
// and count every write so a write-back (what resets Chromium's segment typing) shows.
const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
const raw = new WeakMap<HTMLInputElement, string>()
const writes: string[] = []
function chromiumTimeValues(): () => void {
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    configurable: true,
    get(this: HTMLInputElement) { return this.type === 'time' && raw.has(this) ? raw.get(this)! : native.get!.call(this) },
    set(this: HTMLInputElement, text: string) { if (this.type === 'time') { raw.set(this, text); writes.push(text) } native.set!.call(this, text) }
  })
  return () => Object.defineProperty(HTMLInputElement.prototype, 'value', native)
}
/** A keystroke: the element's text changes without a write through React, then the input event. */
const type = (input: HTMLInputElement, text: string) => {
  raw.set(input, text)
  native.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('The schedule editor\'s time field', () => {
  it('leaves the element\'s text alone while minutes are typed, so 3 then 0 gives 30', async () => {
    cleanups.push(chromiumTimeValues())
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const seen: number[] = []
    await act(async () => { root.render(createElement(Harness, { seen })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const at = host.querySelector<HTMLInputElement>('input[aria-label="At"]')!
    expect(at.type).toBe('time')
    writes.length = 0
    for (const text of typedMinutes) {
      await act(async () => { type(at, text) })
      // The old editor wrote "02:03" back here, which reset Chromium's segment typing so the 0 replaced the 3.
      expect(at.value).toBe(text)
    }
    expect(writes).toEqual([])
    expect(seen).toEqual([20300, 23000])
  })
})
