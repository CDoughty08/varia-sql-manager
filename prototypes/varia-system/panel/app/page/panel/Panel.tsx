// A panel drawn from a description. It knows kinds of controls, and nothing about any step.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import Icon from '../../../../../../src/renderer/src/Icon'
import DialogFooter from '../../../../../../src/renderer/src/kit/DialogFooter'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import PropertyField, { fieldAria, FieldHints, FieldHintStrip } from '../../../../../../src/renderer/src/kit/PropertyField'
import Segmented, { segmentedMaximum } from '../../../../../../src/renderer/src/kit/Segmented'
import Switch from '../../../../../../src/renderer/src/kit/Switch'
import type { IconId } from '../../../../../../src/shared/icons'
import type { Answer, Change, Context, DraftOf, Field, Fixed, Mapping, Page, Sample, Saved, Setting, Step, TargetColumn, Written } from '../../description'
import { caretAfter } from './caret'
import CodeBox from './CodeBox'
import ColumnPicker from './ColumnPicker'
import Combo, { listOf, Moves, type Source } from './Combo'
import Fields from './Fields'
import { useHistory } from './history'
import Mapper, { type AskState } from './Mapper'
import ModeButton from './ModeButton'
import { answerKey, asCode, columnsOf, contentOf, describedFor, differ, draftOf, errorOf, fits, isShown, changedTo, mappedBy, needsOf, unusedOf, valueOf, variableNow, type DescribedBy, type Facts, type Need } from './model'
import SampleView from './SampleView'
import TextView from './TextView'

let questions = 0
/** Asks the extension. A question that nobody waits for any more is taken back. */
async function ask<T>(method: string, draft: DraftOf, signal: AbortSignal, search?: { readonly text: string; readonly after?: string }): Promise<Answer<T>> {
  const id = ++questions, cancel = () => window.panel.cancel(id)
  signal.addEventListener('abort', cancel)
  try { return await window.panel.ask<T>({ id, method, draft, search }) } finally { signal.removeEventListener('abort', cancel) }
}

type Filter = 'all' | 'open' | 'errors'
const fieldOf = (setting: string) => document.querySelector<HTMLElement>(`[data-field="${CSS.escape(`setting-${setting}`)}"]`)
const focusable = 'input, [role="radio"][tabindex="0"], [role="gridcell"][tabindex="0"], [role="textbox"], textarea, button'

export default function Panel({ step, saved, context }: { readonly step: Step; readonly saved: Saved | null; readonly context: Context }) {
  const history = useHistory(saved?.values ?? {}), { values } = history
  const [answers, setAnswers] = useState<DescribedBy>(() => Object.fromEntries(step.settings.flatMap(setting => { const known = saved?.described[setting.id]; return known ? [[answerKey(setting, known.for), known]] : [] })))
  const [asking, setAsking] = useState<Readonly<Record<string, AskState>>>({})
  /** How often a new value was settled. A sample is read again then, and never because a panel opened. */
  const [settles, setSettles] = useState(0)
  const [filter, setFilter] = useState<Filter>('all'), kept = useRef(new Set<string>())
  const facts: Facts = useMemo(() => ({ step, values, context, answers }), [step, values, context, answers]), latest = useRef(facts)
  latest.current = facts
  // Each stay in a field is one typing. The number goes into the history.
  const visit = useRef(0), before = useRef(new Map<string, Written>())
  /** The field with typing in it that has not been left yet. Only that makes leaving a field a change. */
  const touched = useRef<string>(undefined)

  // All of this is a draft. Only OK and Apply write it into the step.
  const content = useMemo(() => contentOf(step, values, answers), [step, values, answers]), [applied, setApplied] = useState(content), changed = useMemo(() => differ(step, content, applied), [step, content, applied])
  /** OK or Apply was pressed. It may still wait for an answer of the extension that belongs into the step, such as the columns. */
  const [ending, setEnding] = useState<'ok' | 'apply'>(), [settling, setSettling] = useState(0), [did, setDid] = useState<{ readonly failed?: string }>(), [leaving, setLeaving] = useState(false)
  /** The step is being written. That cannot be taken back, so whoever wants to leave meanwhile is heard when it is done. */
  const [writing, setWriting] = useState<'ok' | 'apply'>(), [going, setGoing] = useState<'cancel' | 'leave'>()
  const now = useRef({ changed, ending, leaving, writing, going }), okButton = useRef<HTMLButtonElement>(null), keepButton = useRef<HTMLButtonElement>(null), back = useRef<{ readonly at: HTMLElement; readonly field: string | undefined }>(undefined)
  now.current = { changed, ending, leaving, writing, going }
  // A question about an earlier value may still be on its way, and take long. Nobody waits for that one.
  const belongs = step.settings.flatMap(setting => { const asked = describedFor(setting, step, values); return [`button ${setting.id}`, ...asked === undefined ? [] : [answerKey(setting, asked)]] })
  const waits = settling > 0 || belongs.some(key => asking[key]?.busy), held = ending === 'ok' || writing === 'ok' || leaving || going !== undefined
  const stopEnding = (failed?: string) => { setEnding(undefined); if (failed) { setDid({ failed }); if (!document.activeElement?.closest('.dialog-footer')) okButton.current?.focus() } }
  /** What went wrong while OK or Apply waited was not seen before, so nothing is applied until somebody presses again. */
  const failedMeanwhile = (why: string) => { if (now.current.ending && why !== 'gone') stopEnding('The extension reported an error, so nothing is applied yet. Press again to apply it like this.') }
  const finish = async (how: 'ok' | 'apply') => {
    setEnding(undefined)
    if (changed) {
      setWriting(how)
      const answer = await window.panel.save({ step: step.id, ...content })
      setWriting(undefined)
      if (!answer.ok) { stopEnding(answer.message); return }
      setApplied(content); setDid({})
    }
    if (how === 'ok') window.panel.close()
  }
  // What is pressed while the step is written comes after it, with what is in the panel then.
  useEffect(() => { if (ending && !waits && !writing) void finish(ending) }, [ending, waits, writing]) // eslint-disable-line
  useEffect(() => {
    if (!going || writing) return
    setGoing(undefined)
    // It could not be written. The panel says so and stays open.
    if (did?.failed) return
    if (going === 'leave' && changed) setLeaving(true); else window.panel.close()
  }, [going, writing]) // eslint-disable-line
  useEffect(() => { setDid(before => before?.failed ? undefined : before) }, [content])
  const press = (how: 'ok' | 'apply') => { if (writing === 'ok' || going) return; setDid(before => before?.failed ? undefined : before); setEnding(how) }

  /** Closes, or asks first if something is not applied. A text that was typed and not taken yet is taken by leaving its field. */
  const leave = () => {
    // OK closes it by itself, or says why not.
    if (now.current.leaving || now.current.going || now.current.writing === 'ok') return
    if (now.current.ending) stopEnding()
    const at = document.activeElement as HTMLElement | null
    back.current = at ? { at, field: at.closest<HTMLElement>('[data-field]')?.dataset.field?.slice('setting-'.length) } : undefined
    at?.blur()
    setTimeout(() => { if (now.current.writing) setGoing('leave'); else if (now.current.changed) setLeaving(true); else window.panel.close() })
  }
  const stay = () => { setLeaving(false) }
  const cancel = () => { if (writing === 'ok' || going) return; if (ending) stopEnding(); else if (writing) setGoing('cancel'); else window.panel.close() }
  useEffect(() => {
    if (leaving) { keepButton.current?.focus(); return }
    if (!back.current) return
    const { at, field } = back.current
    back.current = undefined
    if (now.current.ending) okButton.current?.focus(); else if (at.isConnected) at.focus(); else if (field) fieldOf(field)?.querySelector<HTMLElement>(focusable)?.focus()
  }, [leaving])
  useEffect(() => {
    const unapplied = () => now.current.changed || now.current.writing !== undefined || document.querySelector('[data-draft]') !== null
    const unload = (event: BeforeUnloadEvent) => { if (unapplied()) { event.preventDefault(); leave() } }
    const escape = (event: globalThis.KeyboardEvent) => {
      // An open list or menu, and a cell with typing in it, take the key themselves. A list of the browser does not say so.
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || document.querySelector('select:open')) return
      event.preventDefault()
      if (now.current.leaving) stay(); else if (now.current.ending) stopEnding(); else leave()
    }
    addEventListener('beforeunload', unload); addEventListener('keydown', escape)
    return () => { removeEventListener('beforeunload', unload); removeEventListener('keydown', escape) }
  }, []) // eslint-disable-line

  const describe = useCallback(async (setting: Setting, again: boolean) => {
    const now = latest.current, asked = describedFor(setting, step, now.values)
    if (!setting.describe || asked === undefined) return
    const key = answerKey(setting, asked)
    if (!again && now.answers[key]) return
    setAsking(all => ({ ...all, [key]: { busy: true } }))
    const answer = await ask<{ items: readonly TargetColumn[]; missing?: string | null }>(setting.describe.method, draftOf(now), new AbortController().signal)
    const missing = answer.ok ? answer.result.missing : undefined
    if (answer.ok && !missing) setAnswers(all => ({ ...all, [key]: { for: asked, items: answer.result.items } }))
    setAsking(all => ({ ...all, [key]: missing ? { failed: { why: 'missing', message: missingIs(missing) } } : answer.ok ? {} : { failed: answer } }))
    if ((missing || !answer.ok) && describedFor(setting, step, latest.current.values) === asked) failedMeanwhile(answer.ok ? 'missing' : answer.why)
  }, [step])
  const missingIs = (id: string) => `${step.settings.find(item => item.id === id)?.label ?? id} has no value that can be used.`
  /** Presses a button of the extension. Its answer is one change, unless somebody changed a setting that it was asked with. */
  const pressButton = async (setting: Setting) => {
    const key = `button ${setting.id}`, asked = draftOf(latest.current)
    setAsking(all => ({ ...all, [key]: { busy: true } }))
    const answer = await ask<Change>(setting.button!.method, asked, new AbortController().signal)
    const missing = answer.ok ? answer.result.missing : undefined, late = JSON.stringify(draftOf(latest.current)) !== JSON.stringify(asked)
    const value = answer.ok && !missing && !late ? changedTo(setting, answer.result.value) : undefined
    if (value !== undefined) { history.set(setting.id, { mode: 'fixed', value }); settled(setting.id) }
    setAsking(all => ({ ...all, [key]: !answer.ok ? { failed: answer } : missing ? { failed: { why: 'missing', message: missingIs(missing) } } : late ? { failed: { why: 'late', message: 'A setting was changed meanwhile, so nothing was done. Press again.' } } : { did: answer.result.message } }))
    if (!answer.ok || missing || late) failedMeanwhile(answer.ok ? 'missing' : answer.why)
  }
  /** A typed value is settled when its field is left. A change that was taken back is none. */
  const left = (id: string) => { if (touched.current === id) { touched.current = undefined; settled(id) } }
  /** A new value is settled. Columns that depend on it are read, as when somebody connects. */
  const settled = (id: string) => { setSettling(count => count + 1); setTimeout(() => { setSettling(count => count - 1); setSettles(times => times + 1); for (const setting of step.settings) if (setting.describe?.reads.includes(id)) void describe(setting, false) }) }

  const shown = step.settings.filter(setting => isShown(setting, step, values))
  /** Why the columns could not be read. An extension that is not here is no error of the setting. */
  const unread = (setting: Setting) => {
    const asked = valueOf(setting, values).mode === 'fixed' ? describedFor(setting, step, values) : undefined, failed = asked === undefined ? undefined : asking[answerKey(setting, asked)]?.failed
    return failed?.why === 'gone' ? undefined : failed?.message
  }
  const errors = new Map(shown.flatMap(setting => { const error = errorOf(setting, facts) ?? unread(setting); return error ? [[setting.id, error]] : [] }))
  const open = shown.filter(setting => valueOf(setting, values).mode !== 'fixed')
  // A row that was listed stays until the filter changes, so it does not vanish under the hands of whoever repairs it.
  for (const setting of filter === 'errors' ? shown.filter(item => errors.has(item.id)) : filter === 'open' ? open : []) kept.current.add(setting.id)
  const listed = filter === 'all' ? shown : shown.filter(setting => kept.current.has(setting.id))

  // What the header says: what is wrong first, and then which incoming columns fill nothing.
  const needs = needsOf(shown, errors, facts), mappers = shown.filter(setting => setting.control === 'mapper')
  const mapped = mappers.filter(setting => valueOf(setting, values).mode === 'fixed' && columnsOf(setting, facts))
  const unused = mapped.flatMap(setting => { const rows = mappedBy(setting, facts); return unusedOf(rows, context.incoming).map(({ name }, index): Need => ({ setting: setting.id, text: name, row: rows.length + index, place: name })) })
  const goTo = ({ setting, row }: Need) => {
    if (!listed.some(item => item.id === setting)) { kept.current = new Set(); setFilter('all') }
    // Its row may only be drawn now.
    requestAnimationFrame(() => { const field = fieldOf(setting); (field?.querySelector<HTMLElement>(row === undefined ? focusable : `[data-row="${row}"], [data-cell="${row} 0"]`) ?? field?.querySelector<HTMLElement>(focusable))?.focus() })
  }
  const need = (icon: IconId, text: string, found: readonly Need[]) => <div className="panel-need" data-kind={found.length ? icon : undefined}>
    <Icon name={found.length ? icon : 'check'} /><span title={text}>{text}</span>
    {found.length > 0 && <button type="button" onClick={() => goTo(found[0])}>Go to {found[0].place}</button>}
  </div>

  useEffect(() => {
    if (!history.last) return
    const field = fieldOf(history.last.setting)
    if (field && !field.contains(document.activeElement)) (field.querySelector<HTMLElement>(focusable) ?? field).focus()
  }, [history.last])
  /** The plain fields just before undo or redo. A new value puts the caret at its end, also after a change in the middle. */
  const fields = useRef<readonly { readonly field: HTMLInputElement; readonly text: string; readonly caret: number }[]>([])
  useLayoutEffect(() => {
    for (const { field, text, caret } of fields.current) if (field.value !== text) { const place = caretAfter(text, field.value, caret); field.setSelectionRange(place, place) }
    fields.current = []
  }, [history.moves])
  const goBack = (undo: boolean) => {
    fields.current = [...document.querySelectorAll<HTMLInputElement>('.panel-rows input.property-input')].map(field => ({ field, text: field.value, caret: field.selectionEnd ?? field.value.length }))
    touched.current = undefined
    if (undo) history.undo(); else history.redo()
  }
  const keyDown = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const key = event.key.toLowerCase(), undo = key === 'z' && !event.shiftKey, redo = key === 'y' || key === 'z' && event.shiftKey
    // A text that is not a value yet is taken back by the field itself.
    if (!undo && !redo || held || (event.target as HTMLElement).closest('[data-draft]')) return
    event.preventDefault(); event.stopPropagation()
    goBack(undo)
  }

  const control = (setting: Setting, now: Written, aria: object): ReactNode => {
    const id = `setting-${setting.id}`, type = (written: Written) => history.set(setting.id, written, `${setting.id} ${visit.current}`), pick = (value: Fixed) => { history.set(setting.id, { mode: 'fixed', value }); settled(setting.id) }
    if (now.mode === 'code') return <CodeBox key="code" value={now.text} language="csharp" label={`${setting.label}, C#`} lines={2} describedBy={(aria as { 'aria-describedby'?: string })['aria-describedby']} onChange={text => type({ mode: 'code', text })} />
    if (now.mode === 'variable') {
      return <Combo key="variable" id={id} value={now.text} label={`Variables for ${setting.label}`} aria={aria} placeholder={setting.modes && setting.whenEmpty || 'Name of a variable'} onType={text => type({ mode: 'variable', text })} onPick={item => history.set(setting.id, { mode: 'variable', text: item.value })}
        source={listOf(context.variables.filter(item => fits(item.type, setting.type)).map(item => ({ value: item.name, detail: variableNow(item.name, context) })))} />
    }
    const { value } = now, text = value as string
    const typed = (next: string) => { touched.current = setting.id; type({ mode: 'fixed', value: next }) }
    const combo = (source: Source, placeholder?: string) => <Combo key="fixed" id={id} value={text} label={setting.label} aria={aria} placeholder={placeholder} source={source} onType={typed}
      onPick={item => { typed(item.value) }} onDone={how => { if (how !== 'escape') left(setting.id) }} />
    switch (setting.control) {
      case 'switch': return <Switch id={id} checked={value as boolean} onChange={pick} states={{ on: 'Yes', off: 'No' }} {...aria} />
      case 'choice': return setting.choices!.length <= segmentedMaximum ? <Segmented id={id} labelledBy={`${id}-label`} segments={setting.choices!} value={text} onChange={pick} {...aria} />
        : <select id={id} className="property-input" value={text} onChange={event => pick(event.target.value)} {...aria}>{setting.choices!.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select>
      case 'connection': return combo(listOf(context.connections.filter(item => item.kind === setting.kind).map(item => ({ value: item.name }))), 'Pick a connection of the project')
      case 'picker': return combo(async (search, after, signal) => {
        const answer = await ask<Page>(setting.list!, draftOf(latest.current), signal, { text: search, after })
        return answer.ok && answer.result.missing ? { ok: true, result: { ...answer.result, missing: step.settings.find(item => item.id === answer.result.missing)?.label ?? answer.result.missing } } : answer
      }, 'Pick from the list, or type')
      case 'code': return <CodeBox key="fixed" value={text} language={setting.language ?? 'plaintext'} label={setting.label} lines={6} describedBy={(aria as { 'aria-describedby'?: string })['aria-describedby']} onChange={typed} />
      case 'columns': {
        const map = step.settings.find(item => item.id === setting.columnsOf?.map), rows = map ? mappedBy(map, facts).filter(row => !row.closed) : []
        return <ColumnPicker id={id} label={setting.label} chosen={value as readonly string[]} offered={rows.map(row => ({ value: row.name, detail: row.column?.type }))} aria={aria} onChange={pick} />
      }
      case 'mapper': {
        const asked = describedFor(setting, step, values), waits = asked === undefined ? setting.describe?.reads.map(item => step.settings.find(other => other.id === item)!).find(item => { const other = valueOf(item, values); return other.mode !== 'fixed' || other.value === '' }) : undefined
        return <Mapper id={id} label={setting.label} rows={mappedBy(setting, facts)} mapping={value as Mapping} incoming={context.incoming} known={columnsOf(setting, facts) !== undefined} waitsFor={waits && (valueOf(waits, values).mode === 'fixed' ? waits.label : `a fixed ${waits.label}`)}
          state={asked === undefined ? {} : asking[answerKey(setting, asked)] ?? {}} aria={aria} onChange={pick} onRefresh={() => void describe(setting, true)} />
      }
      case 'fields': return <Fields id={id} label={setting.label} setting={setting} fields={value as readonly Field[]} aria={aria} onChange={pick} />
      default: return <input id={id} className="property-input" type="text" placeholder={setting.whenEmpty} inputMode={setting.control === 'number' ? 'numeric' : undefined} spellCheck={false} maxLength={4000} value={text} onChange={event => typed(event.target.value)} onBlur={() => left(setting.id)} {...aria} />
    }
  }

  const changeMode = (setting: Setting, now: Written, mode: Written['mode']) => {
    if (now.mode === 'fixed') before.current.set(setting.id, now)
    const earlier = before.current.get(setting.id)
    history.set(setting.id, mode === 'fixed' ? earlier ?? { mode, value: valueOf(setting, {}).mode === 'fixed' ? (valueOf(setting, {}) as { value: Fixed }).value : '' }
      : { mode, text: mode === 'variable' ? '' : now.mode === 'fixed' ? asCode(setting, now.value) : now.text })
    // Whoever changes this wants to fill it in next.
    requestAnimationFrame(() => fieldOf(setting.id)?.querySelector<HTMLElement>(focusable)?.focus())
  }

  const pressable = (setting: Setting, name: string) => {
    const { busy, failed, did } = asking[`button ${setting.id}`] ?? {}
    return <div className="panel-button">
      <button type="button" aria-disabled={busy || undefined} onClick={() => { if (!busy) void pressButton(setting) }}><Icon name="refresh" spin={busy} />{name}</button>
      {failed ? failed.why === 'gone' ? <p className="mapper-note" role="status">{failed.message}</p> : <InlineError message={failed.message} copy={false} /> : <p className="mapper-note" role="status">{did}</p>}
    </div>
  }

  const row = (setting: Setting) => {
    const id = `setting-${setting.id}`, now = valueOf(setting, values), error = errorOf(setting, facts)
    const picked = now.mode === 'fixed' && setting.choices?.find(item => item.value === now.value)?.help
    const value = now.mode === 'variable' && !error ? now.text.trim() ? `now ${variableNow(now.text, context)}` : setting.whenEmpty : now.mode === 'code' && !error ? now.text.trim() ? setting.when ?? 'worked out just before the step starts' : setting.whenEmpty : undefined
    const note = value ?? ([picked, setting.fixed && `Always fixed. ${setting.fixed}`].filter(Boolean).join(' ') || undefined)
    const group = now.mode === 'fixed' && (setting.control === 'choice' && setting.choices!.length <= segmentedMaximum || setting.control === 'mapper' || setting.control === 'fields') || now.mode === 'code' || setting.control === 'code'
    return <div key={setting.id} className="panel-row" data-wide={now.mode !== 'fixed' ? undefined : setting.control === 'mapper' || setting.control === 'fields' || setting.control === 'code' || undefined}>
      <PropertyField id={id} label={setting.label} labelFor={!group} description={setting.help} note={note} error={error}>
        {control(setting, now, fieldAria(id, { description: setting.help, note, error }))}
        {setting.modes?.length === 1 ? <span className="mode-only" title="It is always C#">C#</span> : !setting.fixed && <ModeButton label={setting.label} mode={now.mode} offered={setting.modes} onChange={mode => changeMode(setting, now, mode)} />}
      </PropertyField>
      {setting.button && now.mode === 'fixed' && pressable(setting, setting.button.name)}
    </div>
  }
  const draft = useMemo(() => draftOf(facts), [facts]), askView = useCallback((method: string, of: DraftOf, signal: AbortSignal) => ask<{ text: string; unknown: readonly string[] }>(method, of, signal), [])
  const askSample = useCallback((method: string, of: DraftOf, signal: AbortSignal) => ask<Sample>(method, of, signal), [])
  const changedLabel = history.last && step.settings.find(item => item.id === history.last?.setting)?.label

  const wrong = `${errors.size} ${errors.size === 1 ? 'error' : 'errors'}`
  const says = ending && waits ? 'Waiting for the extension. Then it is applied.' : writing ? 'Writing the step.' : changed ? errors.size ? `Not applied yet. It can be applied, also with ${wrong}.` : 'Not applied yet.' : did && !did.failed ? errors.size ? `Applied, with ${wrong}.` : 'Applied.' : 'Nothing to apply.'

  return <FieldHints><Moves value={history.moves}><main className="panel" aria-label={step.name} onKeyDownCapture={keyDown} onFocusCapture={() => { visit.current++ }}>
    <header inert={held}>
      <h1>{step.icon && <Icon name={step.icon as IconId} />}{step.name}</h1>
      {step.help && <p>{step.help}</p>}
      <div className="panel-bar">
        <span id="filter-label" className="unseen">Settings to show</span>
        <Segmented id="filter" labelledBy="filter-label" value={filter} onChange={next => { kept.current = new Set(); setFilter(next as Filter) }} segments={[{ value: 'all', label: 'All' }, { value: 'open', label: `Not fixed (${open.length})` }, { value: 'errors', label: `Errors (${errors.size})` }]} />
        <span className="panel-undo">
          <button type="button" className="icon-button" aria-label="Undo" title="Undo (Ctrl+Z)" aria-disabled={!history.canUndo || undefined} onClick={() => goBack(true)}><Icon name="discard" /></button>
          <button type="button" className="icon-button" aria-label="Redo" title="Redo (Ctrl+Y)" aria-disabled={!history.canRedo || undefined} onClick={() => goBack(false)}><Icon name="redo" /></button>
        </span>
        <span className="unseen" role="status" key={history.moves}>{history.last && `${history.last.did}: ${changedLabel}`}</span>
      </div>
      {/* Always there, so nothing below it moves. */}
      <div role="group" aria-label="What is left to do">
        {need('error', needs.length ? `${needs[0].text}${needs.length > 1 ? ` And ${needs.length - 1} more.` : ''}` : 'Nothing is missing or wrong', needs)}
        {mappers.length > 0 && need('warning', !mapped.length ? 'Which incoming columns are used is not known yet' : unused.length ? `${unused.length} incoming ${unused.length === 1 ? 'column is' : 'columns are'} not used: ${unused.map(item => item.text).join(', ')}` : 'Every incoming column is used', unused)}
      </div>
    </header>
    <div className="panel-rows" inert={held}>
      {listed.map((setting, index) => <Fragment key={setting.id}>{setting.section && setting.section !== listed[index - 1]?.section && <h2>{setting.section}</h2>}{row(setting)}</Fragment>)}
      {!listed.length && <p className="mapper-note">{filter === 'errors' ? 'No errors.' : 'Every setting is fixed.'}</p>}
      {step.samples.map(sample => <SampleView key={sample.method} sample={sample} draft={draft} settles={settles} ask={askSample} missingIs={missingIs} />)}
      {step.views.map(view => <TextView key={view.method} view={view} draft={draft} typing={history.typing} ask={askView} />)}
    </div>
    <FieldHintStrip />
    {/* One of the two is always there, and both are as high, so nothing above moves. */}
    {leaving ? <DialogFooter className="is-confirming">
      <div role="alertdialog" aria-labelledby="leaving" className="panel-leaving">
        <span id="leaving" title="There are changes that are not applied.">There are changes that are not applied.</span>
        <button ref={keepButton} type="button" className="ui-button" data-control-variant="secondary" onClick={stay}>Keep editing</button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => window.panel.close()}>Discard</button>
        <button type="button" className="ui-button panel-main" onClick={() => { setLeaving(false); press('ok') }}>Apply and close</button>
      </div>
    </DialogFooter> : <DialogFooter>
      {did?.failed ? <span className="panel-state" data-failed="" role="alert" title={did.failed}><Icon name="error" /><span id="state">{did.failed}</span></span> : <span className="panel-state" title={says}><span id="state">{says}</span></span>}
      {/* Not on every key. A screen reader hears the rest from the buttons. */}
      <span className="unseen" role="status">{did?.failed ? '' : ending && waits || did && !changed ? says : ''}</span>
      <button ref={okButton} type="button" className="ui-button panel-main" aria-describedby="state" onClick={() => press('ok')}>OK</button>
      <button type="button" className="ui-button" data-control-variant="secondary" title="Close, and drop what is not applied" aria-disabled={writing === 'ok' || undefined} onClick={cancel}>Cancel</button>
      <button type="button" className="ui-button" data-control-variant="secondary" aria-describedby="state" aria-disabled={!changed || undefined} onClick={() => { if (changed) press('apply') }}>Apply</button>
    </DialogFooter>}
  </main></Moves></FieldHints>
}
