// The saved description, as the reader writes it, and what the panel and the main process say to each other.

export type Control = 'text' | 'number' | 'switch' | 'duration' | 'choice' | 'picker' | 'code' | 'connection' | 'columns' | 'mapper' | 'fields' | 'none'
export interface ChoiceOf { readonly value: string; readonly label: string; readonly help?: string }
export interface Setting {
  readonly id: string
  readonly label: string
  readonly help?: string
  readonly section?: string
  readonly control: Control
  /** The type in C#, by which variables are offered. */
  readonly type: string
  readonly needed?: boolean
  readonly default?: string | number | boolean
  /** Why it can be neither a variable nor C#. */
  readonly fixed?: string
  /** What it can be, if it has no fixed value. The first one is where it starts. */
  readonly modes?: readonly ('variable' | 'code')[]
  /** When its C# runs, if not just before the step starts. */
  readonly when?: string
  /** It may stay empty, and this then holds. */
  readonly whenEmpty?: string
  /** It becomes a variable. */
  readonly variableName?: boolean
  readonly showIf?: { readonly setting: string; readonly values: readonly (string | number | boolean)[] }
  readonly range?: readonly [number, number]
  readonly kind?: string
  readonly language?: string
  readonly choices?: readonly ChoiceOf[]
  readonly list?: string
  readonly columnsOf?: { readonly map: string; readonly onlyFilled: boolean }
  readonly describe?: { readonly method: string; readonly reads: readonly string[] }
  /** For a list of columns. Digits in a name stand for any number. With a format, each column must say how it is written. */
  readonly types?: readonly { readonly name: string; readonly format?: string }[]
  readonly button?: { readonly name: string; readonly method: string }
}
export interface SampleOf { readonly method: string; readonly name: string; readonly help?: string }
export interface View { readonly method: string; readonly name: string; readonly language: string; readonly help?: string }
export interface Step { readonly id: string; readonly name: string; readonly icon?: string; readonly help?: string; readonly settings: readonly Setting[]; readonly samples: readonly SampleOf[]; readonly views: readonly View[] }

/** By hand only: `''` leaves the column empty. A column that is not here is matched by name. */
export type Mapping = Readonly<Record<string, string>>
/** One column of a list that the user wrote. */
export interface Field { readonly name: string; readonly type: string; readonly format?: string | null }
export type Fixed = string | boolean | readonly string[] | Mapping | readonly Field[]
export type Written = { readonly mode: 'fixed'; readonly value: Fixed } | { readonly mode: 'variable'; readonly text: string } | { readonly mode: 'code'; readonly text: string }
export type Values = Readonly<Record<string, Written>>

export interface TargetColumn {
  readonly name: string
  readonly type: string
  readonly whenEmpty?: string | null
  readonly closed?: string | null
  readonly openIf?: { readonly setting: string; readonly value: string; readonly otherwise: string } | null
}
/** The answer of a Describe method, with the values of the settings that it was asked for. */
export interface Described { readonly for: string; readonly items: readonly TargetColumn[] }
export interface Saved { readonly step: string; readonly values: Values; readonly described: Readonly<Record<string, Described>> }

/** What the graph around the step knows. */
export interface Variable { readonly name: string; readonly type: string; readonly value?: string; readonly origin: string }
export interface Incoming { readonly name: string; readonly type: string }
export interface Context { readonly connections: readonly { readonly name: string; readonly kind: string }[]; readonly variables: readonly Variable[]; readonly incoming: readonly Incoming[] }

export interface Item { readonly value: string; readonly detail?: string | null }
export interface Page { readonly items: readonly Item[]; readonly next?: string | null; readonly missing?: string | null }
export interface Shown { readonly text: string; readonly unknown: readonly string[] }
export interface SampleLine { readonly number: number; readonly raw: string; readonly values?: readonly (string | null)[] | null; readonly error?: string | null; readonly skipped?: string | null }
export interface Sample { readonly columns: readonly string[]; readonly lines: readonly SampleLine[]; readonly note?: string | null; readonly missing?: string | null }
/** What a button did. A value replaces that of its setting. */
export interface Change { readonly value?: unknown; readonly message: string; readonly missing?: string | null }
export interface DraftOf {
  readonly settings: Readonly<Record<string, { readonly value: unknown } | { readonly written: string } | { readonly wrong: string }>>
  readonly described: Readonly<Record<string, { readonly items: readonly TargetColumn[] }>>
  readonly incoming: readonly Incoming[]
}
export interface Question { readonly id: number; readonly method: string; readonly draft: DraftOf; readonly search?: { readonly text: string; readonly after?: string } }
/** `gone`: the extension is not there. `stopped`: it took too long or ended. `failed`: it says so itself. */
export type Answer<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly why: 'gone' | 'stopped' | 'failed'; readonly message: string }

export interface PanelApi {
  open(): Promise<{ readonly step: Step; readonly saved: Saved | null; readonly context: Context }>
  /** Writes the step. Nothing else does. */
  save(saved: Saved): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>
  /** Closes the window without asking. */
  close(): void
  ask<T>(question: Question): Promise<Answer<T>>
  cancel(id: number): void
}
declare global { interface Window { readonly panel: PanelApi } }
