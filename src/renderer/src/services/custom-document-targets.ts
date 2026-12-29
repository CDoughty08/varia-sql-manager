/** The target registry resolves a live backend handle to its durable target. Names and profile keys are never identity. */
export interface CustomDocumentTargetOptions {
  readonly targetIdOf?: (connectionId: string) => string | undefined
}

/** For a service whose pages follow a reconnect: without the resolver they would stay on the lost connection, so leaving it out is a type error. */
export type FollowingDocumentTargetOptions = Required<CustomDocumentTargetOptions>

/** A custom document keeps the target it opened on even while its live handle is absent or replaced. */
export class CustomDocumentTargets {
  private readonly bindings = new Map<string, { readonly connectionId: string; readonly targetId?: string }>()
  constructor(private readonly options: CustomDocumentTargetOptions) {}

  bind(id: string, connectionId: string): void {
    this.bindings.set(id, { connectionId, targetId: this.options.targetIdOf?.(connectionId) })
  }
  /** A kept document reopened on its target (hot exit, AutoRecover): no handle yet, so only that target's connections match it. */
  bindTarget(id: string, targetId: string): void {
    this.bindings.set(id, { connectionId: '', targetId })
  }
  canFollowTarget(id: string, targetId: string): boolean {
    const binding = this.bindings.get(id)
    return binding?.targetId !== undefined && binding.targetId === targetId
  }
  /** Invoked only after main authenticated equivalence; labels and settings alone never authorize migration. */
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean {
    const binding = this.bindings.get(id)
    if (!binding?.targetId || binding.targetId !== fromTargetId) return false
    this.bindings.set(id, { ...binding, targetId: toTargetId })
    return true
  }
  matchesConnection(id: string, connectionId: string | undefined): boolean {
    const binding = this.bindings.get(id)
    if (!binding || connectionId === undefined) return false
    // Legacy documents without durable identity stay on their original handle until explicitly reopened.
    return binding.targetId === undefined ? binding.connectionId === connectionId : binding.targetId === this.options.targetIdOf?.(connectionId)
  }
  /** Whether two documents opened on the same durable target (or the same connection when no target id exists). */
  sameTarget(leftId: string, rightId: string): boolean {
    const left = this.bindings.get(leftId), right = this.bindings.get(rightId)
    if (!left || !right) return false
    return left.targetId !== undefined || right.targetId !== undefined
      ? left.targetId !== undefined && left.targetId === right.targetId
      : !!left.connectionId && left.connectionId === right.connectionId
  }
  forget(id: string): void { this.bindings.delete(id) }
  clear(): void { this.bindings.clear() }
}
