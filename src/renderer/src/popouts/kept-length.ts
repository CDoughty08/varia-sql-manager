/** How long after opening a child window main, the OS and the zoom may still be settling its bounds. */
const openingMs = 1000
/** How far a length may differ before it counts as the user's change: display scaling rounds DIPs as a window moves. */
const roundingDip = 2

/**
 * One saved width, height or coordinate of a child window: the value it opened with until the user changes it. Display
 * scaling opens a window a few pixels off what was asked for and a zoom changes its CSS size, so saving what the page
 * measures each time made windows grow, shrink or move a little on every opening.
 */
export class KeptLength {
  private kept: number
  private settled?: number
  private readonly openedAt = performance.now()
  /** The user changed it after the window had settled. */
  changed = false
  /** `opened` is the value to keep, in the unit saved. `expected` is what the window should report for it in screen DIPs,
   *  within `below` and `above` (its frame, and rounding). */
  constructor(private readonly opened: number, private readonly expected: number, private readonly below: number, private readonly above: number) { this.kept = opened }

  /** The value to save now. Read it at least once soon after the window opened, so a later change is told from its frame. `reported` is the window's own figure in screen DIPs, which a page zoom does not change;
   *  `measured` is the same in the unit saved. */
  read(reported: number, measured: number): number {
    const opening = performance.now() - this.openedAt < openingMs
    if (opening || this.settled === undefined) {
      const asOpened = reported >= this.expected - this.below && reported <= this.expected + this.above
      this.kept = asOpened ? this.opened : measured
      this.settled = asOpened || !opening ? reported : undefined
    } else if (Math.abs(reported - this.settled) > roundingDip) {
      this.settled = reported
      this.kept = measured
      this.changed = true
    }
    return this.kept
  }
}
