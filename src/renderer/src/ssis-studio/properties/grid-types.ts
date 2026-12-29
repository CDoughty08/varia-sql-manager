// Props contract for the shared `<SsisPropertyGrid />` used by the docked Properties pane and by SsisEditorModal's
// `Properties Grid` toggle (GenericPropertyGrid). The grid is controlled: it renders `descriptors` from the shared
// engine (src/shared/ssis-studio/properties.ts) and reports edits; the host applies them (live history or a draft).
import type { SsisPropertyDescriptor } from '../../../../shared/ssis-studio/properties'

export interface SsisPropertyGridProps {
  readonly descriptors: readonly SsisPropertyDescriptor[]
  /** Identity of the inspected object; transient UI (focused row, inline add form) resets when it changes. */
  readonly targetKey: string
  readonly ariaLabel?: string
  /** Disables every editor (locked project, Restricted Mode for a write the trust matrix forbids, saving). */
  readonly readOnly?: boolean
  /**
   * Commits a value. `undefined` resets to the default (hover Reset). Text and number editors commit on Enter/blur
   * (Escape reverts); booleans and enums commit on change. Secret rows send the typed value once and never echo it.
   */
  readonly onChange: (descriptorId: string, nextValue: string | undefined) => void
  /** Why the host would not take a value, in words for the user; null when it would. Such a value never reaches `onChange`. */
  readonly checkValue?: (descriptorId: string, nextValue: string | undefined) => string | null
  /**
   * Whether nothing can be changed for the moment, which the host then tells the user. Resolves once it can. Text that was `typed` stays
   * in its field until then, and is committed if the field is still there with the value it had; `onTypedLost` gets the property if not.
   */
  readonly refuseEdit?: (typed?: boolean) => false | Promise<unknown>
  readonly onTypedLost?: (descriptor: SsisPropertyDescriptor) => void
  /** A property that must be set first: shows its row with the message and the focus in its field. Each new object asks again; without one, the value that is there can stay. */
  readonly asked?: { readonly id: string; readonly text: string }
  /** Opens Varia's Expression Editor for an expression-capable row (the inline `fx` trigger). Resolves to why its result was not taken, if it was not. */
  readonly onEditExpression?: (descriptor: SsisPropertyDescriptor) => void | Promise<string | null>
  /** Adds a custom XML attribute / custom project property; returns an error message, or null on success. */
  readonly onAddCustom?: (key: string, value: string) => string | null
  readonly onRemoveCustom?: (descriptor: SsisPropertyDescriptor) => void
  /** Label of the custom section's add action (`Add Attribute`, `Add Property`). Omit to hide the add form. */
  readonly addCustomLabel?: string
  /** `pane` (docked, fills height, description box at the bottom) or `modal` (inside SsisEditorModal). */
  readonly variant?: 'pane' | 'modal'
  /** Called with the descriptor whose row has focus (drives the description box). */
  readonly onFocusDescriptor?: (descriptor: SsisPropertyDescriptor | null) => void
}
