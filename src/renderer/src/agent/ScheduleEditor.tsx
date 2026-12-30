// The schedule editor (docs/sql-server-agent.md › Schedules section) that the job document's Schedules section and the Schedules
// document share: SSMS's own fields (Frequency, Daily frequency, Duration) with presets that only fill them, SSMS's sentence, the next five
// runs in server time and, where the caller has one, the free-slot check. Pure drawing: every change goes back through onChange as whole
// fields, and problems come from scheduleProblems.
import { agentLimits, frequencyTypes, relativeDays, relativeIntervals, weekDays, type AgentPlatform } from '../../../shared/agent/catalog.ts'
import {
  dateOfDay, dayNumber, defaultSchedule, endOfDay, formatDate, formatRun, freq, idleOffered, matchingPreset, nextRuns, noEndDate, noRunsReason, parseDate, sameTiming, secondsOf, schedulePresets, scheduleSentence, scheduleText, subday, timeOf, withFrequency,
  type AgentMoment, type AgentScheduleFields, type ScheduleField, type ScheduleProblem
} from '../../../shared/agent/schedule.ts'
import Icon from '../Icon'
import { Chip, ChipGroup } from '../kit/Chip'
import DraftInput from '../kit/DraftInput'
import TimeField from '../kit/TimeField'
import PropertyField, { fieldAria } from '../kit/PropertyField'
import Segmented from '../kit/Segmented'
import Switch from '../kit/Switch'

export interface ScheduleEditorProps {
  /** Unique per editor on screen: every control's id starts with it. */
  readonly idPrefix: string
  readonly fields: AgentScheduleFields
  /** The fields as read (undefined for a new schedule): changed fields are marked. */
  readonly base?: AgentScheduleFields
  readonly onChange: (fields: AgentScheduleFields) => void
  readonly disabled?: boolean
  readonly problems: readonly ScheduleProblem[]
  /** The server's clock: presets start from its date and next runs count from it. */
  readonly now: AgentMoment
  /** The free-slot check in words, when the caller can make one. */
  readonly freeSlot?: string
  /** Shown under the next runs (Also used by, Copy for this job only). */
  readonly aside?: React.ReactNode
  /** The server's platform: Managed Instance offers no CPU-idle frequency or preset (a schedule already idle still shows it). */
  readonly platform?: AgentPlatform
  /** Agent's own next run for the schedule as read, where known: its every-n cycle counts from it while the timing is unchanged. */
  readonly anchor?: AgentMoment
  /** The focus left the Name of a new schedule, which then says when it is empty. */
  readonly onLeaveName?: () => void
}

const recurringTypes: readonly number[] = [freq.daily, freq.weekly, freq.monthly, freq.relative]
const subdayUnits = [{ code: subday.hours, label: 'hour(s)', field: 'Every How Many Hour(s)' }, { code: subday.minutes, label: 'minute(s)', field: 'Every How Many Minute(s)' }, { code: subday.seconds, label: 'second(s)', field: 'Every How Many Second(s)' }]
const shortDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
/** A count as typed, capped at the field's highest; empty or not a whole number is 0, which its problem names, so clearing a field to
 *  type another number never turns it into the lowest one first. */
const number = (text: string, _low: number, high: number) => { const value = text.trim() === '' ? 0 : Number(text); return Number.isInteger(value) ? Math.min(high, Math.max(0, value)) : 0 }

/** A field's problems: its first error, else its warnings joined. */
function textOf(problems: readonly ScheduleProblem[], ...fields: ScheduleField[]): { error?: string; note?: string } {
  const own = problems.filter(problem => fields.includes(problem.field))
  const error = own.find(problem => problem.severity === 'error')?.message
  const warnings = own.filter(problem => problem.severity === 'warning').map(problem => problem.message)
  return { ...error ? { error } : {}, ...warnings.length ? { note: warnings.join(' ') } : {} }
}

interface RowProps {
  readonly fields: AgentScheduleFields
  readonly set: (patch: Partial<AgentScheduleFields>) => void
  readonly disabled?: boolean
  /** Drawn only for its room: unseen, unnamed and out of reach. */
  readonly room?: boolean
}
const roomOf = (room?: boolean) => room ? { 'data-kept': '', 'aria-hidden': true } : {}
const namedIn = (room?: boolean) => (label: string) => room ? {} : { 'aria-label': label }

/** Occurs: the frequency's list (`children`) and the words and fields of the one chosen. */
function FrequencyRow({ fields, set, disabled, room, children }: RowProps & { readonly children: React.ReactNode }) {
  const named = namedIn(room)
  return <span className="agent-schedule-row" {...roomOf(room)}>
    {children}
    {fields.freqType === freq.daily && <span className="agent-schedule-phrase">
      <span>every</span>
      <input className="property-input agent-schedule-number" type="number" min={1} max={100} {...named('Every How Many Days')} value={fields.freqInterval} disabled={disabled}
        onChange={event => set({ freqInterval: number(event.target.value, 1, 100) })} /><span>day(s)</span>
    </span>}
    {fields.freqType === freq.weekly && <>
      <span className="agent-schedule-phrase">
        <span>every</span>
        <input className="property-input agent-schedule-number" type="number" min={1} max={99} {...named('Every How Many Weeks')} value={fields.freqRecurrenceFactor} disabled={disabled}
          onChange={event => set({ freqRecurrenceFactor: number(event.target.value, 1, 99) })} /><span>week(s) on</span>
      </span>
      <ChipGroup label={room ? '' : 'Days of the week'}>
        {weekDays.map((day, index) => <Chip key={day.code} label={shortDays[index]} title={day.label} pressed={(fields.freqInterval & day.code) !== 0} disabled={disabled}
          onToggle={() => set({ freqInterval: fields.freqInterval ^ day.code })} />)}
      </ChipGroup>
    </>}
    {fields.freqType === freq.monthly && <span className="agent-schedule-phrase">
      <span>on day</span>
      <input className="property-input agent-schedule-number" type="number" min={1} max={31} {...named('Day of the Month')} value={fields.freqInterval} disabled={disabled}
        onChange={event => set({ freqInterval: number(event.target.value, 1, 31) })} />
    </span>}
    {fields.freqType === freq.relative && <span className="agent-schedule-phrase">
      <span>on the</span>
      <select className="property-input" {...named('Which')} value={fields.freqRelativeInterval} disabled={disabled} onChange={event => set({ freqRelativeInterval: Number(event.target.value) })}>
        {relativeIntervals.map(item => <option key={item.code} value={item.code}>{item.label.toLowerCase()}</option>)}
      </select>
      <select className="property-input" {...named('Day')} value={fields.freqInterval} disabled={disabled} onChange={event => set({ freqInterval: Number(event.target.value) })}>
        {relativeDays.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
      </select>
    </span>}
    {(fields.freqType === freq.monthly || fields.freqType === freq.relative) && <span className="agent-schedule-phrase">
      <span>of every</span>
      <input className="property-input agent-schedule-number" type="number" min={1} max={99} {...named('Every How Many Months')} value={fields.freqRecurrenceFactor} disabled={disabled}
        onChange={event => set({ freqRecurrenceFactor: number(event.target.value, 1, 99) })} /><span>month(s)</span>
    </span>}
    {fields.freqType === freq.once && <>
      <span className="agent-schedule-phrase">
        <span>on</span>
        <DraftInput className="property-input" type="date" {...named('Date')} value={fields.activeStartDate} format={formatDate} parse={parseDate} disabled={disabled}
          onCommit={date => set({ activeStartDate: date })} />
      </span>
      <span className="agent-schedule-phrase">
        <span>at</span>
        <TimeField label={room ? '' : 'Time'} value={secondsOf(fields.activeStartTime)} disabled={disabled} onChange={seconds => set({ activeStartTime: timeOf(seconds) })} />
      </span>
    </>}
  </span>
}

/** Daily frequency: once at a time, or every so often between two. */
function DailyRow({ id, fields, set, disabled, room }: RowProps & { readonly id: string }) {
  const named = namedIn(room)
  const unit = subdayUnits.find(item => item.code === fields.freqSubdayType)
  return <span className="agent-schedule-row" {...roomOf(room)}>
    <Segmented id={id} {...room ? {} : { labelledBy: `${id}-label` }} value={fields.freqSubdayType === subday.once ? 'once' : 'every'} disabled={disabled}
      segments={[{ value: 'once', label: 'Once At' }, { value: 'every', label: 'Every' }]}
      onChange={value => set(value === 'once' ? { freqSubdayType: subday.once, freqSubdayInterval: 0 } : { freqSubdayType: subday.hours, freqSubdayInterval: 1, activeStartTime: 0, activeEndTime: endOfDay })} />
    {fields.freqSubdayType === subday.once
      ? <TimeField label={room ? '' : 'At'} value={secondsOf(fields.activeStartTime)} disabled={disabled} onChange={seconds => set({ activeStartTime: timeOf(seconds) })} />
      : <>
        <span className="agent-schedule-phrase">
          <input className="property-input agent-schedule-number" type="number" min={1} max={fields.freqSubdayType === subday.hours ? 24 : fields.freqSubdayType === subday.minutes ? 1_440 : 86_400}
            {...named(unit?.field ?? 'Every How Many Units')} value={fields.freqSubdayInterval} disabled={disabled} onChange={event => set({ freqSubdayInterval: number(event.target.value, 1, 86_400) })} />
          <select className="property-input" {...named('Unit')} value={fields.freqSubdayType} disabled={disabled} onChange={event => set({ freqSubdayType: Number(event.target.value) })}>
            {subdayUnits.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
          </select>
        </span>
        <span className="agent-schedule-phrase">
          <span>from</span>
          <TimeField label={room ? '' : 'Starting At'} value={secondsOf(fields.activeStartTime)} disabled={disabled} onChange={seconds => set({ activeStartTime: timeOf(seconds) })} />
        </span>
        <span className="agent-schedule-phrase">
          <span>to</span>
          <TimeField label={room ? '' : 'Ending At'} value={secondsOf(fields.activeEndTime)} disabled={disabled} onChange={seconds => set({ activeEndTime: timeOf(seconds) })} />
        </span>
      </>}
  </span>
}

// Under each row lie its tallest variants, unseen: how many lines they take depends on the width and the font, and the room they keep means
// that no preset or frequency moves the fields below. Which days, numbers and times they show changes no width.
const roomFields = defaultSchedule(20000103)
const roomType = <select className="property-input agent-schedule-type" disabled tabIndex={-1} />
const frequencyRoom = [freq.weekly, freq.relative].map(type => <FrequencyRow key={type} fields={withFrequency(roomFields, type, 20000103)} set={() => {}} disabled room>{roomType}</FrequencyRow>)
const dailyRoom = { ...roomFields, freqSubdayType: subday.hours, freqSubdayInterval: 1 }

/** The fields with an end date whether or not they have one: "between X and Y" is the longer wording, so its room is kept for both. */
const ending = (fields: AgentScheduleFields, base: AgentScheduleFields | undefined, today: number): AgentScheduleFields =>
  fields.activeEndDate >= noEndDate ? { ...fields, activeEndDate: firstEndDate(fields, base, today) } : fields

/** The longest sentence of each frequency: repeating in the day, weekly on all seven days and "the second weekend day" of a month. */
const longestSentences = (fields: AgentScheduleFields, today: number) => recurringTypes.map(type => scheduleSentence({
  ...withFrequency(fields, type, today), freqSubdayType: subday.minutes, freqSubdayInterval: 15, activeStartTime: 0, activeEndTime: endOfDay,
  ...type === freq.weekly ? { freqInterval: 127 } : type === freq.relative ? { freqRelativeInterval: 2, freqInterval: 10 } : {}
}))

/** The end date a schedule gets when it stops having none: the one it was read with, unless that is over (the schedule
 *  still runs on the end date itself), else a year on, so that saving it before choosing another does not end the schedule at once. */
function firstEndDate(fields: AgentScheduleFields, base: AgentScheduleFields | undefined, today: number): number {
  const from = Math.max(fields.activeStartDate, today)
  return base && base.activeEndDate !== noEndDate && base.activeEndDate >= from ? base.activeEndDate : Math.min(dateOfDay(dayNumber(from) + 365), noEndDate - 1)
}

export default function ScheduleEditor({ idPrefix, fields, base, onChange, disabled, problems, now, freeSlot, aside, platform, anchor, onLeaveName }: ScheduleEditorProps) {
  const idle = idleOffered(platform) || fields.freqType === freq.idle
  const presets = schedulePresets.filter(preset => idleOffered(platform) || preset.id !== 'idle')
  const id = (key: string) => `${idPrefix}-${key}`
  const set = (patch: Partial<AgentScheduleFields>) => onChange({ ...fields, ...patch })
  const changed = (...keys: (keyof AgentScheduleFields)[]) => !!base && keys.some(key => base[key] !== fields[key])
  const chosen = matchingPreset(fields)
  const recurring = recurringTypes.includes(fields.freqType)
  const name = { description: 'Jobs that share the schedule show it; names need not be unique.', ...textOf(problems, 'name') }
  const frequency = { description: 'How often the schedule repeats.', ...textOf(problems, 'frequency', 'interval', 'days') }
  const daily = { description: 'When in the day it runs: once, or every so often between two times.', ...textOf(problems, 'dailyFrequency', 'startTime', 'endTime') }
  const duration = { description: 'The dates the schedule is used between.', ...textOf(problems, 'startDate', 'endDate') }
  // Agent keeps a saved schedule's every-n cycle; saving any change (Enabled included) restarts it, so only the schedule as saved keeps it.
  const runs = nextRuns(fields, now, 5, anchor && base && sameTiming(fields, base) && fields.enabled === base.enabled ? anchor : undefined)
  const reason = runs.length ? undefined : noRunsReason(fields, now)
  const occurs = frequencyTypes.find(type => type.code === fields.freqType)?.label
  const kept = ending(fields, base, now.date)
  return <div className="agent-schedule-editor">
    {/* Every preset's sentence and each frequency's longest lie hidden under it, so it is as tall as the one that wraps most at this width: neither choosing one nor No end date moves any of the fields. */}
    <p className="agent-schedule-sentence" aria-live="polite"><strong>{scheduleSentence(fields)}</strong>
      {[...presets.map(preset => scheduleSentence(preset.apply(kept, now.date))), ...longestSentences(kept, now.date)].map((sentence, index) => <span key={index} data-reserve={sentence} aria-hidden="true" />)}</p>
    <div className="properties-fields">
      {/* Every schedule keeps the room for the error, so creating one and going between a new one and a saved one move no field. */}
      <PropertyField id={id('name')} label="Name" changed={changed('name')} {...name} {...onLeaveName ? { onLeave: onLeaveName } : {}} reserve={scheduleText.nameRequired}>
        <input id={id('name')} data-schedule-name className="property-input" type="text" maxLength={agentLimits.nameChars} spellCheck={false} value={fields.name} disabled={disabled}
          data-changed={changed('name') || undefined} {...fieldAria(id('name'), { ...name, changed: changed('name') })} onChange={event => set({ name: event.target.value })} />
      </PropertyField>
      <PropertyField id={id('enabled')} label="Enabled" changed={changed('enabled')} description="A disabled schedule starts no job.">
        <Switch id={id('enabled')} checked={fields.enabled} disabled={disabled} changed={changed('enabled')} states={{ on: 'Runs on this schedule', off: 'Disabled' }}
          onChange={checked => set({ enabled: checked })} />
      </PropertyField>
      <PropertyField id={id('presets')} labelFor={false} label="Start From" description="A preset fills the fields below; it is not stored.">
        <span className="agent-schedule-presets">
          <ChipGroup label="Presets">
            {presets.filter(preset => !preset.more).map(preset =>
              <Chip key={preset.id} label={preset.label} pressed={chosen === preset.id} disabled={disabled} onToggle={() => onChange(preset.apply(fields, now.date))} />)}
          </ChipGroup>
          <select className="property-input" aria-label="More Presets" value="" disabled={disabled}
            onChange={event => { const preset = presets.find(item => item.id === event.target.value); if (preset) onChange(preset.apply(fields, now.date)) }}>
            <option value="">More…</option>
            {presets.filter(preset => preset.more).map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          </select>
        </span>
      </PropertyField>
      <PropertyField id={id('type')} label="Occurs" changed={changed('freqType', 'freqInterval', 'freqRecurrenceFactor', 'freqRelativeInterval')} {...frequency}>
        <span className="agent-schedule-rows">
          <FrequencyRow fields={fields} set={set} disabled={disabled}>
            <select id={id('type')} className="property-input agent-schedule-type" title={occurs} value={fields.freqType} disabled={disabled} {...fieldAria(id('type'), frequency)}
              onChange={event => onChange(withFrequency(fields, Number(event.target.value), now.date))}>
              {frequencyTypes.filter(type => idle || type.code !== freq.idle).map(type => <option key={type.code} value={type.code}>{type.label}</option>)}
            </select>
          </FrequencyRow>
          {recurring && frequencyRoom}
        </span>
      </PropertyField>
      {recurring && <PropertyField id={id('daily')} labelFor={false} label="Daily Frequency" changed={changed('freqSubdayType', 'freqSubdayInterval', 'activeStartTime', 'activeEndTime')} {...daily}>
        <span className="agent-schedule-rows">
          <DailyRow id={id('daily')} fields={fields} set={set} disabled={disabled} />
          <DailyRow id={id('daily-room')} fields={dailyRoom} set={() => {}} disabled room />
        </span>
      </PropertyField>}
      {recurring && <PropertyField id={id('start')} label="Duration" changed={changed('activeStartDate', 'activeEndDate')} {...duration}>
        <span className="agent-schedule-row">
          <DraftInput id={id('start')} className="property-input" type="date" aria-label="Start Date" value={fields.activeStartDate} format={formatDate} parse={parseDate} disabled={disabled}
              onCommit={date => set({ activeStartDate: date })} />
          <span className="agent-schedule-phrase">
            <span>to</span>
            <DraftInput className="property-input" type="date" aria-label="End Date" value={fields.activeEndDate} format={date => date === noEndDate ? '' : formatDate(date)} parse={parseDate}
              disabled={disabled || fields.activeEndDate === noEndDate} onCommit={date => set({ activeEndDate: date })} />
          </span>
          <label className="agent-schedule-phrase"><input type="checkbox" checked={fields.activeEndDate === noEndDate} disabled={disabled}
            onChange={event => set({ activeEndDate: event.target.checked ? noEndDate : firstEndDate(fields, base, now.date) })} />No end date</label>
        </span>
      </PropertyField>}
    </div>
    <div className="agent-schedule-facts">
      <section aria-label="Next 5 runs">
        <h4>Next 5 runs <span className="field-note">server time</span></h4>
        {runs.length ? <ol className="agent-schedule-runs">{runs.map(run => <li key={`${run.date}-${run.time}`}>{formatRun(run)}</li>)}</ol> : <p className="field-note">{reason}</p>}
        {freeSlot && <p className="field-note"><Icon name={freeSlot.startsWith('Nothing') ? 'check' : 'warning'} />{freeSlot}</p>}
      </section>
      {aside}
    </div>
  </div>
}
