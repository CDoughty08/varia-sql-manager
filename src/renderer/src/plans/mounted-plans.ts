import { planLimits, type PlanStatement } from '../../../shared/plans'

// Independent of the reusable parse/layout caches. A comparison needs two complete graphs at once,
// even when both sides use the same model. Reserve the full shape, including collapsed nodes.
export const mountedLimits = {
  viewers: 32, nodes: 2 * planLimits.nodes, statements: 2 * planLimits.statements,
  units: 2 * planLimits.replyBytes, layoutNodes: 2 * planLimits.nodes
} as const

type Model = readonly PlanStatement[]
interface Cost { nodes: number; statements: number; units: number }
interface Claim { models: Cost[]; layoutNodes: number }

/** Numeric charges only. The registry must never be a second owner of the model or the layout. */
export class MountedPlans {
  private readonly models = new WeakMap<Model, Cost>()
  private readonly owners = new Map<PlanReservation, Claim>()

  measure(statements: Model, units = 0): Cost {
    let cost = this.models.get(statements)
    if (!cost) {
      cost = { nodes: statements.reduce((sum, s) => sum + s.nodes.length, 0), statements: statements.length, units }
      this.models.set(statements, cost)
    }
    return cost
  }

  private totals(claims: Iterable<Claim>) {
    let viewers = 0, nodes = 0, statements = 0, units = 0, layoutNodes = 0
    const seen = new Set<Cost>()
    for (const claim of claims) {
      viewers++
      layoutNodes += claim.layoutNodes
      for (const cost of claim.models) {
        if (seen.has(cost)) continue
        seen.add(cost)
        nodes += cost.nodes
        statements += cost.statements
        units += cost.units
      }
    }
    return { viewers, nodes, statements, units, layoutNodes }
  }

  get stats() { return this.totals(this.owners.values()) }

  release(owner: PlanReservation) { this.owners.delete(owner) }

  reserve(owner: PlanReservation, views: readonly Model[][], interim = false): boolean {
    const models = views.flat().filter(s => s.length).map(s => this.measure(s))
    // Once admitted, an active viewer can grow as samples arrive. A new automatic
    // viewer still has to wait, and cannot displace a visible graph on first load.
    const canReplace = owner.active && (owner.requested || this.owners.has(owner))
    if (!interim) owner.requested = false
    if (!models.length) { this.release(owner); return true }
    // One viewer can display a blend of live and completed statements, capped by completedPlanView.
    const layoutNodes = views.reduce((sum, view) =>
      sum + Math.min(planLimits.nodes, view.reduce((count, s) => count + this.measure(s).nodes, 0)), 0)
    const claim = { models, layoutNodes }
    const previous = this.owners.get(owner)
    if (previous && previous.layoutNodes === layoutNodes && previous.models.length === models.length &&
      previous.models.every((cost, index) => cost === models[index])) return true

    // Decide atomically before displacing anyone. A single valid multi-source query can exceed the
    // serialized-text allowance. It can still be inspected alone under the existing input limits.
    const kept = new Map(this.owners)
    kept.delete(owner)
    const fits = () => {
      if (!kept.size) return true
      const totals = this.totals([...kept.values(), claim])
      return totals.viewers <= mountedLimits.viewers && totals.nodes <= mountedLimits.nodes &&
        totals.statements <= mountedLimits.statements && totals.units <= mountedLimits.units &&
        totals.layoutNodes <= mountedLimits.layoutNodes
    }
    const victims: PlanReservation[] = []
    for (const visible of [false, true]) {
      if (visible && !canReplace) break
      if (fits()) break
      const candidates = [...kept].filter(([other]) => other.active === visible)
      candidates.sort(([, a], [, b]) => b.layoutNodes - a.layoutNodes)
      for (const [other] of candidates) {
        if (fits()) break
        kept.delete(other)
        victims.push(other)
      }
    }
    if (!fits()) { owner.pause(); return false }
    // A shared model or a different dimension of the limit can make an earlier
    // removal redundant. Restore visible views first, before notifying anyone.
    for (const victim of victims.reverse()) {
      kept.set(victim, this.owners.get(victim)!)
      if (!fits()) kept.delete(victim)
    }
    this.release(owner)
    this.owners.set(owner, claim)
    for (const victim of victims) if (!kept.has(victim)) victim.pause()
    return true
  }
}

/** A displaced viewer stays paused until the user asks for it, so adjacent views cannot evict
 * each other in an automatic parse loop. One reservation owns either a viewer or both Compare sides. */
export class PlanReservation {
  private readonly listeners = new Set<() => void>()
  private paused = false
  active = false
  requested = false

  constructor(private readonly budget: MountedPlans) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  isPaused = () => this.paused
  release = () => { this.budget.release(this) }
  reserve(...views: Model[][]): boolean { return !this.paused && this.budget.reserve(this, views) }

  // While capturing XML the live graph can arrive first. The user's Load action covers the
  // complete model, so an intermediate claim must not consume permission to replace another view.
  reserveInterim(view: Model[]): boolean { return !this.paused && this.budget.reserve(this, [view], true) }

  pause() {
    this.release()
    this.paused = true
    this.requested = false
    for (const listener of this.listeners) listener()
  }

  load = () => {
    if (!this.paused) return
    this.paused = false
    this.requested = true
    for (const listener of this.listeners) listener()
  }
}
