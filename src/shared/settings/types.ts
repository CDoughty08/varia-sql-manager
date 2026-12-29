// Tools › Options definitions. Erasable TypeScript, like the command catalogue: only type imports from ../commands.
import type { Platform } from '../commands/keybindings'
import type { ProviderId } from '../providers'

/** When a changed value takes effect; the description pane says so for anything but 'immediately'. */
export type SettingApplies = 'immediately' | 'nextExecution' | 'newConnections'

/**
 * When a setting row on the same page is enabled:
 * - a boolean setting key (greyed while False);
 * - an enum setting key with the values that enable it;
 * - a set of per-use route keys with a default key (greyed unless at least one route resolves to `value`).
 */
export type SettingEnableRule =
  | string
  | { readonly key: string; readonly values: readonly string[] }
  | { readonly defaultKey: string; readonly routes: readonly string[]; readonly value: string }

interface SettingBase {
  /** A dotted id: `^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*){1,4}$`, at most 96 characters. */
  readonly key: string
  /** The page id (`settingPages`) whose rows show it. */
  readonly page: string
  /** The page section it shows in: one of its page's `sections` labels, or a free category on a page without them. */
  readonly group?: string
  /** The row's name in Options. */
  readonly label: string
  /** The full name where the label leans on its section ("Show outline" under Execution plan): salvage warnings and help guides use it. */
  readonly title?: string
  /** For the description pane and docs/settings.md. */
  readonly description: string
  /** Extra search terms. */
  readonly keywords?: readonly string[]
  /** Shown only on these platforms; the value is still validated and kept everywhere. */
  readonly platforms?: readonly Platform[]
  /** A boolean setting on the same page: the row is greyed while it is True. */
  readonly disabledWhen?: string
  /** When the row is enabled by another setting (or route group) on the same page; greyed otherwise. */
  readonly enabledBy?: SettingEnableRule
  /** Validated, persisted and documented, but not rendered or searched in Options (a menu toggle with no row of its own). */
  readonly hidden?: true
  /** The default is 'immediately'. */
  readonly applies?: SettingApplies
  /** A short note after the control, such as '0 = no limit'; after the unit when there is one. */
  readonly hint?: string
}
export interface BooleanSettingDef extends SettingBase {
  readonly type: 'boolean'
  readonly default: boolean
}
export interface IntegerSettingDef extends SettingBase {
  readonly type: 'integer'
  readonly min: number
  readonly max: number
  readonly default: number
  /** Shown after the input, such as 'seconds' or 'px'. */
  readonly unit?: string
}
export interface EnumSettingDef extends SettingBase {
  readonly type: 'enum'
  readonly values: readonly { readonly value: string; readonly label: string }[]
  readonly default: string
  readonly presentation?: 'select' | 'radio'
}
/** Free text, such as a proxy address: bounded, on one line, and matched whole by `pattern` when it has one. */
export interface TextSettingDef extends SettingBase {
  readonly type: 'text'
  readonly default: string
  readonly maxLength: number
  /** A regular expression's source the whole value must match; the default must match it too. */
  readonly pattern?: string
  /** What a value `pattern` refuses must be, after the label: 'must be an address such as …'. */
  readonly patternHint?: string
  /** Shown in the empty field. */
  readonly placeholder?: string
  /** A further check beyond `pattern`: a proxy address main can use (normalizeProxyServer in src/shared/network.ts). */
  readonly format?: 'proxyServer' | 'proxyBypass'
}
export type SettingDef = BooleanSettingDef | IntegerSettingDef | EnumSettingDef | TextSettingDef

/** A heading inside an Options page that groups its rows; the page's `sections` give their order. */
export interface SettingSection {
  readonly label: string
  /** One line under the heading. */
  readonly description?: string
}

/**
 * A node of the Options tree. One without a layout is a category: selecting it shows its first child page. A page with
 * a provider shows the provider's rows first, then its catalogue settings.
 */
export interface SettingPage {
  readonly id: string
  readonly title: string
  readonly parent?: string
  readonly layout?: 'form' | 'shortcuts'
  readonly provider?: 'theme'
  /** The engines its settings apply to; absent, SQL Server only (src/shared/providers.ts). Not `provider`, which draws rows. */
  readonly providers?: readonly ProviderId[]
  /** Shown in the description pane while no row is focused, and in docs/settings.md. */
  readonly description?: string
  /**
   * The page's sections in order. When given, every setting on the page names one as its `group`, and each has at least
   * one setting (tests/settings-catalog.test.ts). Pages of one or two settings leave them out and show a plain list.
   */
  readonly sections?: readonly SettingSection[]
}
