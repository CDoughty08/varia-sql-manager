import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import { verifiedCteRead } from '../../../shared/query-hints/cte-preview'
import {
  filterFlaggedStatements,
  matchesRunClassification,
  requiresTypedConfirmationTarget,
  resolveSafetyPolicy,
  type ClassifiedStatement,
  type SafetyPolicySettings
} from '../../../shared/safety/guardrails'
import { translateLineMapPosition, type LineMapSegment } from '../../../shared/statement-scope'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { EventBus } from '../core/events'
import type { Disposable } from '../core/types'
import { isLiveConnection, type ConnectionAvailability } from './connection-availability'
import type { ConnectionService } from './connections'
import type { DocumentService } from './documents'
import type { QueryService, SafetyGateResult, StatementExecuteOverride } from './queries'
import type { SafetyPromptService } from './safety-prompts'

export const safetyReadOnlyMarkerOwner = 'varia-safety-readonly'

type MarkerMonaco = Pick<typeof Monaco, 'MarkerSeverity'> & {
  editor: Pick<typeof Monaco.editor, 'setModelMarkers'>
}

export interface SafetyGuardDeps {
  readonly api: Partial<Pick<VariaApi, 'classifySafety'>>
  readonly monaco: MarkerMonaco
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'onDidChangeContent' | 'revision' | 'subscribe' | 'getSnapshot'>
  readonly connections: Pick<ConnectionService, 'get'>
  readonly queries: Pick<QueryService, 'getSnapshot' | 'subscribe' | 'clearReadOnlyBlocked'>
  readonly settings: { getSnapshot(): { readonly values: SettingsValues } }
  readonly safetyPrompts: Pick<SafetyPromptService, 'ask'>
  readonly events: EventBus
}

function safetySettingsOf(values: SettingsValues): SafetyPolicySettings {
  return {
    'queryExecution.safety.enabled': values['queryExecution.safety.enabled'],
    'queryExecution.safety.productionPrompt': values['queryExecution.safety.productionPrompt'],
    'queryExecution.safety.stagingPrompt': values['queryExecution.safety.stagingPrompt'],
    'queryExecution.safety.nonProdPrompt': values['queryExecution.safety.nonProdPrompt'],
    'queryExecution.safety.customEnvironmentRules': values['queryExecution.safety.customEnvironmentRules'],
    'queryExecution.safety.exemptTempObjects': values['queryExecution.safety.exemptTempObjects'],
    'queryExecution.safety.confirmDatabaseNameOnProd': values['queryExecution.safety.confirmDatabaseNameOnProd'],
    'queryExecution.safety.allowDeclareInReadOnly': values['queryExecution.safety.allowDeclareInReadOnly']
  }
}

export class SafetyGuardService implements Disposable {
  private disposed = false
  private readonly subscriptions: Disposable[] = []
  private readonly contentSubs = new Map<string, Disposable>()
  private readonly markedTabs = new Set<string>()
  private readonly lockState = new Map<string, boolean>()

  constructor(private readonly deps: SafetyGuardDeps) {
    const unsubDocs = deps.documents.subscribe(() => {
      if (this.disposed) return
      const snapshot = deps.documents.getSnapshot()
      const present = new Set<string>()
      for (const doc of snapshot.documents) {
        present.add(doc.id)
        const prev = this.lockState.get(doc.id)
        const next = !!doc.readOnlyLock
        this.lockState.set(doc.id, next)
        if (prev && !next) {
          this.clearMarkers(doc.id)
          deps.queries.clearReadOnlyBlocked(doc.id)
        }
      }
      for (const id of [...this.lockState.keys()]) {
        if (!present.has(id)) {
          this.lockState.delete(id)
          this.clearMarkers(id)
        }
      }
    })
    const unsubQueries = deps.queries.subscribe(() => {
      if (this.disposed) return
      const snapshot = deps.queries.getSnapshot()
      for (const [tabId, state] of Object.entries(snapshot)) {
        if (state.readOnlyBlocked?.statements.length) {
          this.applyMarkers(tabId, state.readOnlyBlocked.statements)
          this.watchTabContent(tabId)
        } else {
          this.unwatchTabContent(tabId)
          if (this.markedTabs.has(tabId)) this.clearMarkers(tabId)
        }
      }
      for (const tabId of [...this.markedTabs]) {
        if (!snapshot[tabId]?.readOnlyBlocked?.statements.length) this.clearMarkers(tabId)
      }
      for (const tabId of [...this.contentSubs.keys()]) {
        if (!snapshot[tabId]?.readOnlyBlocked?.statements.length) this.unwatchTabContent(tabId)
      }
    })
    this.subscriptions.push(
      { dispose: unsubDocs },
      { dispose: unsubQueries },
      deps.events.subscribe(event => {
        if (event.type === 'documents.closed') {
          this.unwatchTabContent(event.tabId)
          this.clearMarkers(event.tabId)
          this.lockState.delete(event.tabId)
        }
      })
    )
  }

  private watchTabContent(tabId: string): void {
    if (this.contentSubs.has(tabId)) return
    const sub = this.deps.documents.onDidChangeContent(tabId, () => {
      if (this.disposed) return
      this.unwatchTabContent(tabId)
      this.clearMarkers(tabId)
      this.deps.queries.clearReadOnlyBlocked(tabId)
    })
    this.contentSubs.set(tabId, sub)
  }

  private unwatchTabContent(tabId: string): void {
    const sub = this.contentSubs.get(tabId)
    if (!sub) return
    this.contentSubs.delete(tabId)
    sub.dispose()
  }

  async beforeExecute(
    tabId: string,
    sql: string,
    origin: { readonly line: number; readonly column: number },
    signal: AbortSignal,
    lineMap?: readonly LineMapSegment[],
    guard?: StatementExecuteOverride['lens']
  ): Promise<SafetyGateResult> {
    if (this.disposed || signal.aborted) return { allowed: false }
    const doc = this.deps.documents.get(tabId)
    if (!doc || doc.multiMode || !doc.connectionId) return { allowed: !guard }
    const connection = this.deps.connections.get(doc.connectionId)
    if (!isLiveConnection(connection as ConnectionAvailability | undefined)) return { allowed: !guard }
    if (guard && !guard.current()) return { allowed: false }
    if (guard && !this.deps.api.classifySafety) return { allowed: false, unverified: true }

    const capturedRevision = this.deps.documents.revision(tabId)
    const capturedDatabase = doc.database
    const capturedReadOnlyLock = !!doc.readOnlyLock
    const capturedGeneration = connection!.generation
    const capturedEnvironment = connection!.environment
    const isStillCurrent = (): boolean => {
      if (this.disposed || signal.aborted || (guard && !guard.current())) return false
      const current = this.deps.documents.get(tabId)
      if (!current || current.multiMode || current.connectionId !== connection!.id) return false
      if (current.database !== capturedDatabase || !!current.readOnlyLock !== capturedReadOnlyLock) return false
      if (this.deps.documents.revision(tabId) !== capturedRevision) return false
      const live = this.deps.connections.get(connection!.id)
      return isLiveConnection(live as ConnectionAvailability | undefined)
        && live!.generation === capturedGeneration
        && live!.environment === capturedEnvironment
    }

    const safety = safetySettingsOf(this.deps.settings.getSnapshot().values)
    const allowDeclareInReadOnly = !guard?.cte && safety['queryExecution.safety.allowDeclareInReadOnly']
    const classifySafety = this.deps.api.classifySafety
    const classifyStartLine = lineMap?.length ? 1 : origin.line
    const provider = connection!.providerId ?? 'sqlserver'
    const mapStatements = (statements: readonly ClassifiedStatement[]): ClassifiedStatement[] => {
      if (!lineMap?.length) return [...statements]
      return statements.map(stmt => {
        const mappedStart = translateLineMapPosition(lineMap, stmt.startLine, stmt.startColumn, origin.column)
        const mappedEnd = translateLineMapPosition(lineMap, stmt.endLine, stmt.endColumn, origin.column)
        const startLine = mappedStart?.line ?? stmt.startLine
        const startColumn = mappedStart?.column ?? stmt.startColumn
        const endLine = Math.max(startLine, mappedEnd?.line ?? startLine)
        const endColumn = mappedEnd ? (endLine === startLine ? Math.max(startColumn, mappedEnd.column) : mappedEnd.column) : stmt.endColumn
        return { ...stmt, startLine, startColumn, endLine, endColumn }
      })
    }

    // Generated previews require a second verified read even on an unlocked tab with prompts off.
    if (doc.readOnlyLock || guard?.cte) {
      if (!classifySafety) return { allowed: !guard }
      const request = {
        sql,
        connectionId: connection!.id,
        ...guard && { dialect: provider },
        startLine: classifyStartLine,
        allowDeclareInReadOnly,
        ...guard?.cte && { ctePreviewRows: guard.cte.rows }
      }
      const classified = await classifySafety(request)
      if (!isStillCurrent()) return { allowed: false }
      if (guard && (!classified.ok || !matchesRunClassification(classified.value, provider, guard.kind, classifyStartLine)))
        return { allowed: false, unverified: true }
      // Preview coordinates cannot create or clear markers on the source document.
      if (guard?.cte) return classified.ok && verifiedCteRead(request, classified.value)
        ? { allowed: true } : { allowed: false, unverified: true }
      if (!classified.ok) {
        const fallback: ClassifiedStatement = {
          category: 'unparsed',
          kind: 'Read-Only Check',
          startLine: origin.line,
          startColumn: origin.column,
          endLine: origin.line,
          endColumn: origin.column,
          batchNumber: 1,
          tempOnly: false,
          readOnlyAllowed: false,
          summary: classified.error,
          readOnlyReason: classified.error
        }
        return { allowed: false, blocked: [fallback], summary: classified.error }
      }
      const blocked = mapStatements(classified.value.statements.filter(stmt => !stmt.readOnlyAllowed))
      if (blocked.length > 0 || classified.value.hasSyntaxErrors) {
        const items = blocked.length > 0
          ? blocked
          : [{
              category: 'unparsed' as const,
              kind: 'Syntax Error',
              startLine: origin.line,
              startColumn: origin.column,
              endLine: origin.line,
              endColumn: origin.column,
              batchNumber: 1,
              tempOnly: false,
              readOnlyAllowed: false,
              summary: 'Syntax errors prevent Read-Only verification.',
              readOnlyReason: 'Syntax errors prevent Read-Only verification.'
            }]
        return {
          allowed: false,
          blocked: items,
          summary: items[0]?.readOnlyReason ?? 'Statement is blocked while Read-Only mode is locked.'
        }
      }
      this.clearMarkers(tabId)
      return { allowed: true }
    }

    if (!safety['queryExecution.safety.enabled'] || !classifySafety) return { allowed: true }
    const policy = resolveSafetyPolicy(connection!.environment, safety)
    if (!Object.values(policy).some(Boolean)) return { allowed: true }

    const classified = await classifySafety({
      sql,
      connectionId: connection!.id,
      ...guard && { dialect: provider },
      startLine: classifyStartLine,
      allowDeclareInReadOnly
    })
    if (!isStillCurrent()) return { allowed: false }
    if (guard && (!classified.ok || !matchesRunClassification(classified.value, provider, guard.kind, classifyStartLine)))
      return { allowed: false, unverified: true }
    let flagged: ClassifiedStatement[] = []
    if (!classified.ok) {
      if (!policy.unparsed) return { allowed: true }
      flagged = [{
        category: 'unparsed',
        kind: 'Unverified',
        startLine: origin.line,
        startColumn: origin.column,
        endLine: origin.line,
        endColumn: origin.column,
        batchNumber: 1,
        tempOnly: false,
        readOnlyAllowed: false,
        summary: classified.error
      }]
    } else {
      flagged = filterFlaggedStatements(mapStatements(classified.value.statements), policy, safety['queryExecution.safety.exemptTempObjects'])
      if (flagged.length === 0 && classified.value.hasSyntaxErrors && policy.unparsed) {
        flagged = [{
          category: 'unparsed',
          kind: 'Syntax Error',
          startLine: origin.line,
          startColumn: origin.column,
          endLine: origin.line,
          endColumn: origin.column,
          batchNumber: 1,
          tempOnly: false,
          readOnlyAllowed: false,
          summary: 'Script contains syntax errors.'
        }]
      }
    }

    if (flagged.length === 0) return { allowed: true }

    const targetDbOrProject = provider === 'bigquery'
      ? connection!.server
      : (doc.database || connection!.database)
    const requireTypedName = requiresTypedConfirmationTarget(
      flagged,
      connection!.environment,
      safety['queryExecution.safety.confirmDatabaseNameOnProd']
    ) ? targetDbOrProject : undefined

    const label = connection!.displayName || connection!.server
    const proceed = await this.deps.safetyPrompts.ask({
      tabId,
      groups: [{
        label,
        environment: connection!.environment,
        database: targetDbOrProject,
        provider,
        statements: flagged
      }],
      ...requireTypedName ? { requireTypedName } : {}
    }, signal, isStillCurrent)

    return { allowed: proceed && isStillCurrent() }
  }

  private applyMarkers(tabId: string, statements: readonly ClassifiedStatement[]): void {
    const model = this.deps.documents.getModel(tabId)
    if (!model || model.isDisposed()) return
    const lineCount = model.getLineCount()
    const markers: Monaco.editor.IMarkerData[] = statements.map(stmt => {
      const startLine = Math.min(Math.max(1, stmt.startLine), lineCount)
      const endLine = Math.min(Math.max(startLine, stmt.endLine), lineCount)
      const startCol = Math.min(Math.max(1, stmt.startColumn), model.getLineMaxColumn(startLine))
      const endCol = Math.min(Math.max(startCol, stmt.endColumn), model.getLineMaxColumn(endLine))
      return {
        severity: this.deps.monaco.MarkerSeverity.Error,
        message: stmt.readOnlyReason ?? `${stmt.kind} is blocked in Read-Only mode.`,
        startLineNumber: startLine,
        startColumn: startCol,
        endLineNumber: endLine,
        endColumn: endCol,
        source: 'Read-Only Lock'
      }
    })
    this.deps.monaco.editor.setModelMarkers(model, safetyReadOnlyMarkerOwner, markers)
    this.markedTabs.add(tabId)
  }

  clearMarkers(tabId: string): void {
    if (!this.markedTabs.delete(tabId)) return
    const model = this.deps.documents.getModel(tabId)
    if (model && !model.isDisposed()) {
      this.deps.monaco.editor.setModelMarkers(model, safetyReadOnlyMarkerOwner, [])
    }
  }

  dispose(): void {
    this.disposed = true
    for (const id of [...this.markedTabs]) this.clearMarkers(id)
    for (const sub of this.contentSubs.values()) sub.dispose()
    this.contentSubs.clear()
    for (const sub of this.subscriptions.splice(0)) sub.dispose()
    this.lockState.clear()
  }
}
