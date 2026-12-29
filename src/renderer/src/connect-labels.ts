import type { ConnectionOptions } from '../../shared/contracts'
import type { ConnectionDetails } from '../../shared/connection-targets'

/** What the Connect form shows about a connection beside its settings. */
export type FormLabels = Partial<Pick<ConnectionOptions, 'displayName' | 'color' | 'environment' | 'readOnly'> & Pick<ConnectionDetails, 'autoReconnect'>>
export type FormLabel = keyof FormLabels
const formLabels: readonly FormLabel[] = ['displayName', 'color', 'environment', 'readOnly', 'autoReconnect']

/** The settings a form names: their entry key (undefined while incomplete) and the server or project they are at. */
interface FormSettings { readonly key: string | undefined; readonly place: string }
/** What a form began with: the connection it was opened for, the entry chosen from the list, or Reset's blanks. */
export interface FormBeginning extends FormSettings { readonly labels: FormLabels }
export interface FormNow extends FormSettings {
  /** The saved entry these settings name. */
  readonly entry?: FormLabels
  /** The entry main records a connect in: `entry`, else the first of several with these settings; with none saved, the open
   *  connection that has them. */
  readonly recorded?: FormLabels
  /** The form still names the Object Explorer connection it was opened for, whose own labels it shows. */
  readonly opened?: boolean
}
export const labelPlace = (server: string) => server.trim().toLowerCase()
/** A saved entry's labels. */
export const entryLabels = (profile: { readonly options: FormLabels; readonly autoReconnect?: ConnectionDetails['autoReconnect'] } | undefined): FormLabels | undefined => profile && { ...profile.options, autoReconnect: profile.autoReconnect ?? 'inherit' }
const same = (field: FormLabel, a: FormLabels[FormLabel], b: FormLabels[FormLabel]) => {
  const plain = (value: FormLabels[FormLabel]) => field === 'autoReconnect' ? value ?? 'inherit' : field === 'color' && value ? String(value).toLowerCase() : value || undefined
  return plain(a) === plain(b)
}

/** A label the user set or cleared, and the connection it is for. */
interface LabelEdit {
  /** The server or project it was set at. */
  place: string
  /** What the form showed instead before it was set, or shows for the entry it was then given to. */
  from: FormLabels[FormLabel]
  /** The settings it was set for; undefined while they name no saved entry, so the first one they come to name takes it. */
  key: string | undefined
  /** Set before any server was chosen: for the first saved connection typed. */
  unplaced?: boolean
  /** It was unplaced, and that connection has it now. */
  settled?: boolean
  /** What it says, while the form shows another saved entry's instead. */
  aside?: { readonly value: FormLabels[FormLabel] }
}

/**
 * Whose labels the Connect form shows. A label the user set or cleared is for one connection: the saved entry the form
 * named then, else the first it comes to name at that server. It stays while the form names that entry or none, so it
 * never reaches another saved connection; every other label is the one saved for the settings the form names now, whatever
 * it named before. Once saved, a label is the entry's, no longer an edit (`begin`).
 */
export class ConnectLabels {
  private readonly edited = new Map<FormLabel, LabelEdit>()
  /** Where the environment shown was taken from. */
  private environmentPlace: string | undefined
  private now: FormNow | undefined
  /** The labels as the form last showed them. */
  private form: FormLabels
  constructor(private beginning: FormBeginning) { this.environmentPlace = beginning.place; this.form = beginning.labels }
  /** Another connection's form, or this one just saved: no label in it is an edit yet. */
  begin(beginning: FormBeginning): void { this.beginning = beginning; this.environmentPlace = beginning.place; this.form = beginning.labels; this.edited.clear() }
  /** `unchosen`: the form still shows the server it starts with, so the label is for whichever one comes next. */
  edit(fields: readonly FormLabel[], place: string, unchosen = false): void {
    for (const field of fields) {
      // An environment never carries over: a production server must not show a label meant for another.
      const unplaced = (unchosen || place === '') && field !== 'environment', before = this.edited.get(field)
      const from = before && !before.aside && before.place === place ? before.from : this.form[field]
      this.edited.set(field, { place, from, key: unplaced || this.now?.recorded ? this.now?.key : undefined, unplaced })
    }
  }
  /** The settings at `key` are the ones the form began with, not ones typed since. */
  beganAt(key: string | undefined): boolean { return key !== undefined && this.beginning.key === key }
  forget(field: FormLabel): void { this.edited.delete(field) }
  /** The entry they were changed on was removed: the labels stay as they are, with nothing left to save. Returns what makes them edits again, for its Undo. */
  settle(): () => void {
    const before = [...this.edited].map(([field, edit]) => [field, edit, edit.from] as const)
    for (const [field, edit] of this.edited) edit.from = edit.aside ? edit.aside.value : this.form[field]
    return () => { for (const [field, edit, from] of before) if (this.edited.get(field) === edit) edit.from = from }
  }
  /** The label shown is the user's own for the server or project at `place`, not a saved entry's. */
  owns(field: FormLabel, place: string): boolean { const edit = this.edited.get(field); return !!edit && !edit.aside && edit.place === place }
  /** The labels in `form` the user changed for the connection it names, a saved entry's they cleared or a label set before
   *  its server included. One set for another server, or back as it was, is not among them. */
  changed(form: FormLabels): FormLabel[] {
    return formLabels.filter(field => this.owns(field, this.now?.place ?? this.beginning.place) && !same(field, form[field], this.edited.get(field)!.from))
  }
  /** The labels to change now that the form is at `now`. */
  follow(form: FormLabels, now: FormNow): FormLabels {
    this.now = now
    const patch: FormLabels = {}
    const show = (field: FormLabel, value: FormLabels[FormLabel]) => {
      if (!same(field, value, form[field])) Object.assign(patch, { [field]: field === 'autoReconnect' ? value ?? 'inherit' : value })
    }
    for (const field of formLabels) {
      const edit = this.edited.get(field)
      if (edit && this.belongs(field, edit, form, now)) {
        if (edit.aside) { show(field, edit.aside.value); edit.aside = undefined }
        continue
      }
      // At the same server the form may only be passing this entry, as a longer database name is typed; at another it is gone.
      if (edit && edit.place === now.place) edit.aside ??= { value: form[field] }
      else this.edited.delete(field)
      show(field, this.shown(field, form, now))
    }
    if (now.recorded || now.place === this.beginning.place) this.environmentPlace = now.place
    else if (this.environmentPlace !== now.place) this.environmentPlace = undefined
    this.form = { ...form, ...patch }
    return patch
  }
  /** Whether the settings the form names now are the ones this label is for. */
  private belongs(field: FormLabel, edit: LabelEdit, form: FormLabels, now: FormNow): boolean {
    const here = edit.place === now.place, entry = () => this.shown(field, form, now)
    if (!now.recorded) return here || !edit.aside
    if (edit.unplaced && edit.key === now.key) return true
    // A server saved under a name this one starts with was only passed while typing it.
    const typedOn = edit.settled && !here && now.place.startsWith(edit.place)
    if (edit.unplaced || typedOn) Object.assign(edit, { place: now.place, key: now.key, from: entry(), unplaced: false, settled: true })
    else if (here && edit.key === undefined) Object.assign(edit, { key: now.key, from: entry() })
    return edit.place === now.place && edit.key === now.key
  }
  private shown(field: FormLabel, form: FormLabels, now: FormNow): FormLabels[FormLabel] {
    const { key, place, labels } = this.beginning, here = place === now.place
    if (here && key === now.key) {
      if (field === 'environment' && now.entry) return now.entry.environment
      if (field === 'autoReconnect') return labels.autoReconnect ?? now.recorded?.autoReconnect
      const blank = !labels.displayName && !labels.color && !labels.environment && !labels.readOnly
      return labels[field] || (now.opened ? undefined : (blank ? now.recorded : now.entry)?.[field])
    }
    if (now.recorded) return now.recorded[field]
    // A production server keeps its tag while its database or login is typed.
    if (field === 'environment') return (here ? labels.environment : undefined) ?? (this.environmentPlace === now.place ? form.environment : undefined)
    return here ? labels[field] : undefined
  }
}
