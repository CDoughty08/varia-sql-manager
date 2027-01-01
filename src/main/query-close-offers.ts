import type { MultiQueryTarget, QueryEvent } from '../shared/contracts'

/** Only a batch the backend still reports as stopping can ask for a destructive close. Keep the
 * session number from the backend for confirmation. No renderer argument ever supplies it. */
export class QueryCloseOffers {
  private readonly offers = new Map<string, { queryId: string; session: string }>()

  record(queryId: string, event: Extract<QueryEvent, { type: 'query.stopping' }>, targets?: readonly MultiQueryTarget[]): void {
    if (!event.closeId || !event.spid) return
    const label = targets?.find(target => target.targetKey === event.targetKey)?.label
    if (targets && !label) return
    this.offers.set(event.closeId, { queryId, session: `SQL Server session ${event.spid}${label ? ` on ${label}` : ''}` })
  }

  end(ids: readonly string[]): void {
    for (const id of ids) this.offers.delete(id)
  }

  async confirm(queryId: string, closeId: string, ask: (session: string) => Promise<boolean>): Promise<boolean> {
    const offer = this.offers.get(closeId)
    return !!offer && offer.queryId === queryId && await ask(offer.session) && this.offers.get(closeId)?.queryId === queryId
  }
}
