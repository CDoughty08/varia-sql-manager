import type { ProviderId } from '../../../shared/providers'
import type { ClassifiedStatement } from '../../../shared/safety/guardrails'
import { TabPromptQueue, type TabPrompt, type TabPromptQueueOptions } from './tab-prompts'

export interface SafetyTargetFlaggedGroup {
  readonly targetKey?: string
  readonly label: string
  readonly environment?: string
  readonly database?: string
  readonly provider: ProviderId
  readonly statements: readonly ClassifiedStatement[]
}

export interface SafetyPromptRequest {
  readonly tabId: string
  readonly groups: readonly SafetyTargetFlaggedGroup[]
  readonly requireTypedName?: string
}

export type PendingSafetyPrompt = TabPrompt<SafetyPromptRequest>

/**
 * The Environment-Aware Safety Guardrail confirmations waiting for an answer (`TabPromptQueue`): a query tab's shows over
 * its own editor (`QuerySafetyPrompt`), one whose tab cannot show it over the main window (`SafetyGuardDialog`).
 */
export class SafetyPromptService extends TabPromptQueue<SafetyPromptRequest, boolean> {
  constructor(options: TabPromptQueueOptions = {}) { super(false, options) }
}
