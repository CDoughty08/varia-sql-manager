import type { CommandArgs } from '../core/types'

export type AgentDocumentKey = 'activeDocumentIsAgentJob' | 'activeDocumentIsAgentAlert' | 'activeDocumentIsAgentOperator' | 'activeDocumentIsAgentOperators' | 'activeDocumentIsAgentSchedules'
  | 'activeDocumentIsAgentProxy' | 'activeDocumentIsCredential' | 'activeDocumentIsLogViewer' | 'activeDocumentIsAgentOverview' | 'activeDocumentIsJobActivity' | 'activeDocumentIsFleetJobActivity'

/** The command arguments of an Agent document's header buttons: a document in another group or window is checked as itself, not as the
 *  active one, which may be of another kind or engine. */
export const agentDocumentArgs = (tabId: string, key: AgentDocumentKey): CommandArgs => ({ tabId, state: { [key]: true, activeDocumentProvider: 'sqlserver' } })
