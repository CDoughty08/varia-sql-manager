/** The parts of an SSIS grid's session that a save shares with what happens while it runs. */
export interface SavingRows<Row> {
  readonly rows: readonly Row[]
  /** Counts the user's changes. */
  readonly dirtyRevision: number
  /** Counts the reads, each of which replaces the rows. */
  readonly loadSeq: number
}

/** What a session held when its save was sent. `newer` says whether the user changed something since, unless a read replaced it all. */
export function sentRows<Row>(session: SavingRows<Row>) {
  const { rows, dirtyRevision, loadSeq } = session
  return {
    rows,
    newer: () => session.loadSeq === loadSeq && session.dirtyRevision !== dirtyRevision,
    now: () => session.loadSeq === loadSeq ? session.rows : rows
  }
}

/**
 * The rows of a grid once its save was answered. Each keeps the `localKey` it was sent with, so the grid keeps its row, and the focus in it, when
 * the save gives it an id. What the user changed, added or removed since the rows were sent stays; `settle` corrects fields that depend on others.
 */
export function rowsAfterSave<Row extends { readonly localKey: string }>(
  saved: readonly Row[],
  sent: readonly Row[],
  now: readonly Row[],
  nameOf: (row: Row) => string,
  settle: (row: Row, versions: { readonly saved: Row; readonly sent: Row; readonly now: Row }) => Row
): Row[] {
  const keys = new Map(sent.map(row => [nameOf(row), row.localKey]))
  const before = new Map(sent.map(row => [row.localKey, row])), current = new Map(now.map(row => [row.localKey, row]))
  const kept = saved.flatMap(answer => {
    const row = { ...answer, localKey: keys.get(nameOf(answer)) ?? answer.localKey }
    const was = before.get(row.localKey), is = current.get(row.localKey)
    if (!was || was === is) return [row]
    if (!is) return []
    const changed = Object.fromEntries(Object.entries(is).filter(([field, value]) => value !== was[field as keyof Row]))
    return [settle({ ...row, ...changed }, { saved: row, sent: was, now: is })]
  })
  return [...kept, ...now.filter(row => !before.has(row.localKey))]
}
