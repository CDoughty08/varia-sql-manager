// Pluggable expression-editor hook seam registered by PR 2B and consumed by PR 2C / PR 3C-1 without import cycles.

export interface SsisExpressionVariableRef {
  readonly scope: string
  readonly name: string
  readonly dataType: string
  readonly valuePreview?: string
  /** The saved package does not have it like this, so the backend gets its value, or its expression and `designValue`. */
  readonly unsaved?: true
  /** An unsaved one whose value stays masked: the backend gets no value for it, only that it is sensitive. */
  readonly sensitive?: true
  /** The expression the backend evaluates it with, itself with the unsaved values. `valuePreview` is what it gave last. */
  readonly expression?: string
  readonly designValue?: string
}

export interface SsisExpressionEditorRequest {
  readonly projectId: string
  readonly packageId?: string
  /** The RefId of the item the expression belongs to. Without one, or before the item is saved, the closest scope around it counts. */
  readonly scopeId?: string
  readonly targetLabel: string
  readonly propertyName: string
  readonly initialExpression: string
  /** The expression may assign a variable (`@[User::X] = ...`): an Expression Task or a For Loop's init and assign. */
  readonly allowAssignment?: boolean
  /** What the caller knows better than the saved package: the columns of a Data Flow or, with any other scope among them, the whole list. */
  readonly variables?: readonly SsisExpressionVariableRef[]
  /** Those of the saved package that are not among them any more, as `User::Name`. */
  readonly removedVariables?: readonly string[]
  /**
   * Reports the same variables again: with the previews they came without, as these are calculated, and with what is unsaved of
   * them once the package has been saved with other values.
   */
  readonly followScope?: (show: (scope: SsisExpressionRequestScope) => void) => () => void
}

export type SsisExpressionRequestScope = Pick<SsisExpressionEditorRequest, 'variables' | 'removedVariables'>

export interface SsisExpressionEditorResult {
  readonly accepted: boolean
  readonly expression: string
}

/** An open Expression Editor, for the editor whose item the expression belongs to. */
export interface SsisExpressionEditorControl {
  /** Brings it forward, saying that its text has to be applied or dropped first. */
  raise(): void
  /** Closes it as Cancel does. */
  close(): void
}

/** What an editor that opens expressions follows, so that it does not close or save without their text. */
export interface SsisExpressionEditorOwner {
  opened(control: SsisExpressionEditorControl): void
  /** After every edit: whether the text differs from the one it opened with. */
  edited(changed: boolean): void
}

export type SsisExpressionEditorHandler = (request: SsisExpressionEditorRequest, owner?: SsisExpressionEditorOwner) => Promise<SsisExpressionEditorResult>

let registeredHandler: SsisExpressionEditorHandler | undefined

/** Registers the active Expression Editor modal handler (PR 2B). Returns an unregister disposer. */
export function registerExpressionEditorHook(handler: SsisExpressionEditorHandler): () => void {
  registeredHandler = handler
  return () => {
    if (registeredHandler === handler) registeredHandler = undefined
  }
}

/** Returns the registered Expression Editor handler, or undefined before PR 2B registers it. */
export function getExpressionEditorHook(): SsisExpressionEditorHandler | undefined {
  return registeredHandler
}

/** Opens the registered Expression Editor if available; otherwise resolves cancelled without mutating the expression. */
export async function openExpressionEditor(request: SsisExpressionEditorRequest, owner?: SsisExpressionEditorOwner): Promise<SsisExpressionEditorResult> {
  if (!registeredHandler) return { accepted: false, expression: request.initialExpression }
  return owner ? registeredHandler(request, owner) : registeredHandler(request)
}
