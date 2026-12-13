import { layoutPlans, type LayoutStatement } from './layout'

export type LayoutWorkerRequest = LayoutStatement[] | { readonly id: number; readonly statements: LayoutStatement[] }

self.onmessage = (event: MessageEvent<LayoutWorkerRequest>) => {
  const data = event.data
  const id = Array.isArray(data) ? undefined : data.id
  const statements = Array.isArray(data) ? data : data.statements
  try {
    const layout = layoutPlans(statements)
    self.postMessage(id === undefined ? { ok: true, layout } : { id, ok: true, layout })
  } catch {
    const error = 'The plan could not be laid out. Use the operator outline or open the XML source if available.'
    self.postMessage(id === undefined ? { ok: false, error } : { id, ok: false, error })
  }
}
