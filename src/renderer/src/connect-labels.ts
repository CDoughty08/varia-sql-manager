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
  /** The entry main records a connect in: `entry`, else the first of several with these settings. */
  readonly recorded?: FormLabels
  /** The form still names the Object Explorer connection it was opened for, whose own labels it shows. */
  readonly opened?: boolean
}
export const labelPlace = (server: string) => server.trim().toLowerCase()
/** A saved entry's labels. */
export const entryLabels = (profile: { readonly options: FormLabels; readonly autoReconnect?: ConnectionDetails['autoReconnect'] } | undefined): FormLabels | undefined => profile && { ...profile.options, autoReconnect: profile.autoReconnect ?? 'inherit' }
const same = (field: FormLabel, a: unknown, b: unknown) => field === 'autoReconnect' ? (a ?? 'inherit') === (b ?? 'inherit') : (a || undefined) === (b || undefined)

/**
 * Whose labels the Connect form shows. A label the user set or cleared stays while the form is at that server, so it never
 * reaches another saved connection; every other label is the one saved for the settings the form names now, whatever it
 * named before. So a label nobody chose is never written over a saved one.
 */
export class ConnectLabels {
  /** The place each label was set or cleared for; '' when no server had been chosen yet. */
  private readonly edited = new Map<FormLabel, string>()
  /** Where the environment shown was taken from. */
  private environmentPlace: string | undefined
  constructor(private beginning: FormBeginning) { this.environmentPlace = beginning.place }
  /** Another connection's form: no label in it is the user's yet. */
  begin(beginning: FormBeginning): void { this.beginning = beginning; this.environmentPlace = beginning.place; this.edited.clear() }
  /** `unchosen`: the form still shows the server it starts with, so the label is for whichever one comes next. */
  edit(fields: readonly FormLabel[], place: string, unchosen = false): void {
    // An environment never carries over: a production server must not show a label meant for another.
    for (const field of fields) this.edited.set(field, unchosen && field !== 'environment' ? '' : place)
  }
  forget(field: FormLabel): void { this.edited.delete(field) }
  owns(field: FormLabel, place: string): boolean { return this.edited.get(field) === place }
  /** The labels to change now that the form is at `now`. */
  follow(form: FormLabels, now: FormNow): FormLabels {
    const patch: FormLabels = {}
    for (const field of formLabels) {
      const owner = this.edited.get(field)
      if (owner !== undefined && (owner === now.place || !now.recorded || owner === '' && field !== 'environment')) continue
      this.edited.delete(field)
      const value = this.shown(field, form, now)
      if (!same(field, value, form[field])) Object.assign(patch, { [field]: field === 'autoReconnect' ? value ?? 'inherit' : value })
    }
    if (now.recorded || now.place === this.beginning.place) this.environmentPlace = now.place
    else if (this.environmentPlace !== now.place) this.environmentPlace = undefined
    return patch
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
