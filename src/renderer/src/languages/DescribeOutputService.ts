import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import { describeLimits, describeOutputRequestSchema, describeOutputResultSchema, matchesDescribeRequest, type DescribedSchema } from '../../../shared/query-hints/describe'
import { hintLabelSchema, type QueryHintDataType } from '../../../shared/query-hints/facts'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { isQueryDocument } from '../documents'
import { HintCacheBudget } from './HintCacheBudget'

type Dependencies = Pick<Workbench, 'documents' | 'queries' | 'connections' | 'backend' | 'sqlLanguage' | 'objectSearch' | 'settings' | 'quickInput' | 'notifications'> &
  { api: Pick<VariaApi, 'languageDescribeOutput' | 'languageCancel'> }

export interface DescribeOwner {
  id: string
  editor: editor.IStandaloneCodeEditor
  /** The controller still owns this editor, binding and authorized hint action. */
  current(): boolean
}

interface Ticket {
  owner: DescribeOwner
  model: editor.ITextModel
  key: string
  settingsRevision: number
  subscriptions: Disposable[]
  picker?: number
  sent?: string
  schema?: DescribedSchema
}

function formatType(type: QueryHintDataType) {
  const facets = type.capacity ? [type.capacity.size] : [type.precision, type.scale].filter(value => value !== undefined)
  return type.base + (facets.length ? '(' + facets.join(', ') + ')' : '')
}

/** Only an explicit action may capture a document for transmission. Keep one short-lived result, no query text,
 * no cache keyed by text, and no observer that can reissue a provider request. */
export class DescribeOutputService extends SnapshotStore<number> implements Disposable {
  private ticket?: Ticket
  private readonly stops: (() => void)[]
  private disposed = false

  constructor(private readonly deps: Dependencies, readonly hintBudget = new HintCacheBudget()) {
    super(0)
    const { documents, queries, connections, backend, sqlLanguage, settings } = deps
    this.stops = [documents, queries, connections, backend, sqlLanguage, settings, deps.objectSearch].map(store => store.subscribe(() => {
      if (this.ticket && !this.valid(this.ticket)) this.invalidate()
    }))
  }

  private capture(owner: DescribeOwner, allowSelection = false) {
    if (this.disposed || !owner.current()) return
    const { id, editor } = owner
    const { documents, settings, queries, sqlLanguage, connections, backend } = this.deps
    const doc = documents.get(id), model = editor.getModel(), selections = editor.getSelections()
    const prefs = settings.getSnapshot()
    const state = backend.getSnapshot().state
    const query = queries.getSnapshot()[id]
    if (!doc || !isQueryDocument(doc) || doc.multiMode || (doc.provider ?? 'sqlserver') !== 'sqlserver' ||
        !doc.connectionId || !model || model.isDisposed() || editor.inComposition || model.getValueLength() === 0 ||
        model.getValueLength() > describeLimits.characters || !allowSelection && (selections?.length !== 1 || !selections[0].isEmpty()) ||
        !prefs.values['textEditor.queryHints.enabled'] || prefs.revision <= 0 || state.status !== 'ready' ||
        documents.getSnapshot().activeId !== id || documents.getModel(id) !== model || !documents.activeEditors(id).includes(editor) ||
        query?.running || query?.session || query?.transaction || query?.bigQuerySession) return
    const binding = sqlLanguage.hintBinding(model)
    const connection = connections.get(doc.connectionId)
    if (!binding || binding.documentId !== id || binding.context.providerId !== 'sqlserver' ||
        !connection || !connections.isLiveSqlServer(connection.id) || binding.context.connectionId !== connection.id ||
        binding.generation !== state.generation || connection.generation !== state.generation ||
        doc.targetId && doc.targetId !== connection.targetId) return
    const database = binding.context.database ?? connection.database
    if (database !== (doc.database || connection.database) || !hintLabelSchema.max(128).safeParse(database).success ||
        !hintLabelSchema.safeParse(connection.server).success) return
    const target = {
      connectionId: connection.id, generation: connection.generation, bindingRevision: connection.bindingRevision ?? 0,
      database, sessionId: id, version: model.getVersionId()
    }
    // Ordinary rebuilds change the local graph without publishing an index reset.
    const index = this.deps.objectSearch.getSnapshot().indexes[connection.id]
    const status = index?.status
    const key = JSON.stringify([target, doc.targetId, connection.server, binding.key, binding.epoch, queries.executionVersion(id),
      index?.requestId, status?.state, status?.builtAt, status?.indexed, status?.objects, status?.stale, status?.staleMark])
    return { target, key, model, server: connection.server, settingsRevision: prefs.revision }
  }

  available(owner: DescribeOwner) { return !!this.capture(owner) }

  private valid(ticket: Ticket) {
    if (ticket !== this.ticket) return false
    const current = this.capture(ticket.owner, !!ticket.schema)
    // Freeze preferences through consent and dispatch. Afterward, formatting and inline visibility
    // only change how we present the same schema. The owner still enforces Off and tab mute.
    return current?.model === ticket.model && current.key === ticket.key &&
      (ticket.schema !== undefined || current.settingsRevision === ticket.settingsRevision)
  }

  evidence(owner: DescribeOwner): DescribedSchema | undefined {
    const ticket = this.ticket
    if (ticket?.schema && ticket.owner.id === owner.id && ticket.owner.editor === owner.editor &&
        owner.current() && this.valid(ticket)) {
      this.hintBudget.touch(ticket)
      return ticket.schema
    }
  }

  async describe(owner: DescribeOwner): Promise<void> {
    const captured = this.capture(owner)
    if (!captured) return
    this.invalidate()
    const { api, quickInput, notifications } = this.deps
    const { model, target, key, server, settingsRevision } = captured
    const { editor } = owner
    const cancel = () => this.invalidate(editor)
    const ticket: Ticket = { owner, model, key, settingsRevision, subscriptions: [] }
    this.ticket = ticket
    ticket.subscriptions.push(
      model.onWillDispose(cancel), model.onDidChangeContent(cancel), editor.onWillChangeModel(cancel), editor.onDidDispose(cancel),
      editor.onDidChangeCursorSelection(() => { if (!ticket.schema) cancel() })
    )
    try {
      editor.focus()
      if (!this.valid(ticket)) return
      const title = 'Describe output schema'
      const destination = server + ' · ' + target.database
      // Quote ambiguous names and keep long targets visible even while filtering.
      const wrapTarget = destination.length > 40 || [server, target.database].some(name => name.trim() !== name || name.includes('  ') || name.includes('·'))
      const fullTarget = 'Server "' + server.replaceAll('"', '""') + '" · Database "' + target.database.replaceAll('"', '""') + '"'
      const approval = quickInput.pick({
        // The question is the title, which stays while the choices are filtered.
        purpose: 'queryHints', title: title + ': send the entire document, including literals, for metadata only?', ariaLabel: title, placeholder: 'Filter choices',
        sort: 'none', noun: 'choices', activeId: 'cancel',
        items: [
          { id: 'cancel', label: 'Cancel', description: 'Keep the query local' },
          { id: 'send', label: 'Send to SQL Server', description: wrapTarget ? 'Request output metadata only' : destination,
            tooltip: fullTarget, ariaLabel: 'Send the entire document, including literals, for metadata only. ' + fullTarget }
        ]
      })
      ticket.picker = quickInput.getSnapshot().session
      if (wrapTarget && this.ticket === ticket) {
        // HTML collapses consecutive spaces that can distinguish two database names.
        const text = fullTarget.replace(/ {2,}/g, spaces => '\u00a0'.repeat(spaces.length))
        quickInput.setAnswer({ items: [], message: { severity: 'info', text } })
      }
      const consent = await approval
      ticket.picker = undefined
      if (consent?.id !== 'send' || !this.valid(ticket) || quickInput.visible) return
      const abort = new AbortController()
      const closing = this.deps.sqlLanguage.waitForDocumentClose(owner.id, abort.signal)
      if (closing) {
        ticket.subscriptions.push({ dispose: () => abort.abort() })
        if (!await closing || !this.valid(ticket) || quickInput.visible) return
      }
      const request = describeOutputRequestSchema.safeParse({ ...target, requestId: crypto.randomUUID(), text: model.getValue() })
      if (!this.valid(ticket)) return
      if (!request.success) {
        notifications.notify({ severity: 'warning', message: 'No text was sent. Enter one SELECT statement and remove any invalid characters.' })
        return
      }
      ticket.sent = request.data.requestId
      const response = await api.languageDescribeOutput(request.data)
      ticket.sent = undefined
      if (!this.valid(ticket) || quickInput.visible) return
      const result = response.ok && describeOutputResultSchema.safeParse(response.value)
      if (!result || !result.success || result.data.status !== 'available' || !matchesDescribeRequest(result.data, request.data)) {
        notifications.notify({ severity: 'warning', message: 'SQL Server could not verify the output schema. Use one supported SELECT and check metadata permissions.' })
        return
      }
      if (!this.hintBudget.retain(ticket, result.data, () => {
        if (this.ticket === ticket) this.invalidate()
      })) return
      if (!this.valid(ticket)) {
        this.hintBudget.release(ticket)
        return
      }
      ticket.schema = result.data
      this.publish(this.getSnapshot() + 1)
      if (this.valid(ticket) && !quickInput.visible) this.inspect(ticket, result.data)
    } catch {
      if (this.valid(ticket)) notifications.notify({ severity: 'warning', message: 'Output schema unavailable. Check the connection and try again.' })
    } finally {
      if (this.ticket === ticket && !ticket.schema) this.invalidate()
    }
  }

  private inspect(ticket: Ticket, schema: DescribedSchema) {
    const { quickInput } = this.deps
    const title = 'SQL Server output schema'
    quickInput.show({
      purpose: 'queryHints', title, ariaLabel: title, placeholder: 'Filter by column or type', sort: 'none',
      noun: 'columns', matchOnDescription: true,
      items: schema.columns.map(({ ordinal, span, type, nullable, name }) => {
        const label = ordinal + ' · ' + (name ?? 'Unnamed column')
        const description = formatType(type) + (nullable === undefined ? '' : nullable ? ' · May be null' : ' · Not null')
        return { id: String(ordinal), label, span, description, tooltip: label + ' · ' + description }
      }),
      onDidAccept: ({ span }) => {
        if (!this.valid(ticket)) return
        const position = ticket.model.getPositionAt(span.start)
        ticket.owner.editor.setPosition(position)
        ticket.owner.editor.revealPositionInCenterIfOutsideViewport(position)
        ticket.owner.editor.focus()
      },
      onDidHide: () => { ticket.picker = undefined }
    })
    ticket.picker = quickInput.getSnapshot().session
  }

  invalidate(editor?: editor.IStandaloneCodeEditor) {
    const ticket = this.ticket
    if (!ticket || editor && editor !== ticket.owner.editor) return
    this.ticket = undefined
    this.hintBudget.release(ticket)
    for (const sub of ticket.subscriptions) sub.dispose()
    const { quickInput, api } = this.deps
    if (ticket.picker === quickInput.getSnapshot().session) quickInput.hide('blur')
    if (ticket.sent) void api.languageCancel([ticket.sent]).catch(() => {})
    if (ticket.schema) this.publish(this.getSnapshot() + 1)
  }

  dispose() {
    this.disposed = true
    for (const stop of this.stops) stop()
    this.invalidate()
    this.clearListeners()
  }
}
