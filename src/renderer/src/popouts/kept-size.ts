/** How far from the size it was asked for a window can open: display scaling such as 125 % and the page's zoom round it, the same way each time. */
const rounding = 3

/** The width or height to remember for a window that now measures `now` and was opened at `asked`: the one asked for until the
 *  user resizes it, or a restored window would grow by the rounding at every start. */
export const keptSize = (now: number, asked: number): number => Math.abs(now - asked) <= rounding ? asked : now
