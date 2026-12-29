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
  /** The last `read` took what was measured. */
  measured = false
  /** `opened` is the value to keep, in the unit saved. `expected` is what the window should report for it in screen DIPs,
   *  within `below` and `above` (its frame, and rounding). */
  constructor(private opened: number, private readonly expected: number, private readonly below: number, private readonly above: number) { this.kept = opened }

  /** The value to save now. Read it at least once soon after the window opened, so a later change is told from its frame. `reported` is the window's own figure in screen DIPs, which a page zoom does not change;
   *  `measured` is the same in the unit saved. */
  read(reported: number, measured: number): number {
    const opening = performance.now() - this.openedAt < openingMs
    if (opening || this.settled === undefined) {
      const asOpened = reported >= this.expected - this.below && reported <= this.expected + this.above
      this.kept = asOpened ? this.opened : measured
      this.measured = !asOpened
      this.settled = asOpened || !opening ? reported : undefined
    } else if (Math.abs(reported - this.settled) > roundingDip) {
      this.settled = reported
      this.kept = measured
      this.measured = this.changed = true
    } else this.measured = false
    return this.kept
  }

  /** Keeps `value` for the length as it is now, though the user did not change it. */
  keep(value: number): void { this.kept = this.opened = value }
}

/**
 * A window's width and height kept in CSS pixels. A zoom alone changes neither, but once one is measured at another zoom
 * the other is too: each means a different length on the screen at each zoom.
 */
export class KeptSize {
  constructor(private readonly width: KeptLength, private readonly height: KeptLength, private measuredAt: number) {}
  /** The zoom at which the size kept is the window's length on the screen. */
  get zoom(): number { return this.measuredAt }
  /** The user changed either after the window had settled. */
  get changed(): boolean { return this.width.changed || this.height.changed }
  /** `reported` is in screen DIPs and `measured` in CSS pixels at `zoom`, as for `KeptLength.read`. */
  read(reported: { readonly width: number; readonly height: number }, measured: { readonly width: number; readonly height: number }, zoom: number): { width: number; height: number } {
    const size = { width: this.width.read(reported.width, measured.width), height: this.height.read(reported.height, measured.height) }
    if (zoom === this.measuredAt || !(this.width.measured || this.height.measured)) return size
    this.measuredAt = zoom
    if (!this.width.measured) this.width.keep(size.width = measured.width)
    if (!this.height.measured) this.height.keep(size.height = measured.height)
    return size
  }
}
