import { Component, useLayoutEffect, useRef, type ReactNode } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { ssisDocumentSpecs } from '../../../shared/ssis/catalog.ts'
import { findInWindows } from '../core/focus'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import DocumentFrame, { type Verb } from '../kit/DocumentFrame'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import { StaleBadge } from '../kit/LivePill'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import { freshEnterOnly, usePanelFocus } from './CatalogPanel'
import CatalogProblem from './CatalogProblem'
import SsisEnvironmentEditor, { CatalogWriteStatus } from './SsisEnvironmentEditor'
import { ssisCrumbs, ssisFacts, ssisHeaderState, ssisSectionViews, ssisVariableList, truncatedNote } from './properties-view'
import type { SsisPropertiesState } from './SsisPropertiesService'

/** The DOM id prefix of a document's frame. */
export const ssisFrameId = (documentId: string) => `ssis-${documentId}`

/** A failed editor can be remounted without reloading other tabs or replaying a catalog write. */
class EnvironmentBoundary extends Component<{ documentId: string; children: ReactNode; stop?: ErrorAction }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  private retry = () => this.setState({ failed: false }, () => keepFocusIn(frameOf(this.props.documentId)))
  render() {
    if (!this.state.failed) return this.props.children
    return <EnvironmentFailure documentId={this.props.documentId}
      actions={[{ label: 'Retry', run: this.retry }, ...this.props.stop ? [this.props.stop] : []]} />
  }
}

function EnvironmentFailure({ documentId, actions }: { documentId: string; actions: ErrorAction[] }) {
  const panel = usePanelFocus(documentId, documentId)
  return <div data-ssis-document={documentId}>
    <div data-catalog-panel ref={element => { panel.current = element }} {...freshEnterOnly}>
      <CatalogProblem role="alert" copy={false} message="The environment editor stopped. Retry to reopen it, then re-enter any sensitive values." actions={actions} />
    </div>
  </div>
}

/**
 * An SSIS Catalog object's properties as a document (Folder, Project, Package or Environment Properties): the path to it,
 * its name, its state and Refresh, then its sections. Read-only; the model stays on screen while Refresh reads, and after
 * a failure, with the failure above it.
 */
export default function SsisProperties({ documentId }: { readonly documentId: string }) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  if (!state) return null
  const page = <PropertiesPage documentId={documentId} state={state} />
  return state.kind === 'ssisEnvironment'
    ? <EnvironmentBoundary key={documentId} documentId={documentId} stop={state.catalogEditor?.writing
      ? { label: 'Stop', run: () => service.stopCatalogAction(documentId), disabled: !service.canStopCatalogAction(documentId) }
      : undefined}>{page}</EnvironmentBoundary>
    : page
}

function PropertiesPage({ documentId, state }: { documentId: string; state: SsisPropertiesState }) {
  const { ssisProperties: service, commands } = useWorkbench()
  // Retry pressed from inside the document: once its read ends, focus stays in the document even if the notice went.
  const retried = useRef(false), loading = state.loading
  const retry = () => {
    const frame = frameOf(documentId)
    const active = frame?.ownerDocument.activeElement
    retried.current = !!active && !!frame?.contains(active)
    service.refresh(documentId)
  }
  useLayoutEffect(() => {
    if (!loading && retried.current) {
      retried.current = false
      keepFocusIn(frameOf(documentId))
    }
  }, [loading, documentId])
  const spec = ssisDocumentSpecs[state.kind], title = state.model?.name ?? state.target.name ?? ''
  const verbs: Verb[] = [{ command: 'ssis.refreshProperties', args: { tabId: documentId }, label: 'Refresh' }]
  const header = ssisHeaderState(state)
  const stateView = header?.kind === 'pill' ? <StatusPill tone={header.tone} label={header.label} title={header.title} /> : header?.kind === 'stale' ? <StaleBadge updatedAt={header.since} stale={{ since: header.since }} /> : header ? <StaleBadge updatedAt={header.at} /> : undefined
  const close = { label: 'Close', run: () => void commands.execute('file.close', { tabId: documentId }, 'toolbar') }
  const notice = hasNotice(state) ? <SsisNotice state={state} close={close} retry={retry} /> : undefined
  const sections = ssisSectionViews(state)
  const scriptText = service.scriptText(documentId)
  const scriptProp = state.model ? {
    script: {
      content: scriptText
        ? { state: 'ready' as const, text: scriptText }
        : { state: 'idle' as const, message: 'Open an environment edit, clone, folder action, or parameter binding panel to preview its T-SQL script.' },
      onDeliver: (destination: Parameters<typeof service.deliverScript>[1]) => void service.deliverScript(documentId, destination),
      notice: state.catalogEditor?.scriptNotice
    }
  } : {}
  const unreadProblem = state.error
    ? <CatalogProblem message={state.error.message} code={state.error.code} details={state.error.details}
        context={`Reading ${spec.title} on ${state.serverLabel}`} role={state.error.code === 'CANCELLED' ? 'status' : 'alert'}
        actions={state.gone ? [close] : state.error.retryable && !state.disconnected ? [{ label: 'Retry', run: retry, disabled: state.loading }] : []} />
    : state.disconnected && !state.gone
      ? <CatalogProblem role="status" icon="plug" copy={false} message={`${state.serverLabel} is not connected. Connect to it again to refresh these properties.`} actions={[close]} />
      : undefined
  // Keep Stop and clone results reachable while scrolling through a long form or variable list.
  const writeStatus = state.model?.view === 'environment' ? <CatalogWriteStatus documentId={documentId} notice={state.catalogEditor?.notice}
    writing={state.catalogEditor?.writing} canWrite={service.canWriteCatalog(documentId)} readOnly={service.catalogReadOnly(documentId)} /> : undefined
  const render = (tools?: ReactNode, lead?: ReactNode, variables?: ReactNode) => <DocumentFrame tools={tools} lead={lead} factsEnd={writeStatus} id={ssisFrameId(documentId)} title={displayText(title)} subtitle={spec.title} crumbs={ssisCrumbs(state)} state={stateView} verbs={verbs} facts={ssisFacts(state.model)}
    banner={state.model ? notice : undefined} attributes={{ 'data-ssis-document': documentId }}
    {...sections.length ? { sections: variables ? sections.map(section => section.id === 'variables' ? { ...section, content: variables } : section) : sections, frame: state.frame, onFrame: frame => service.setFrame(documentId, frame) } : {}}
    {...scriptProp}>
    {/* A first read retried keeps its failure (and Retry, which keeps focus) in place while it reads. */}
    {state.loading && !state.error ? <Skeleton rows={6} label={`Reading the ${spec.noun}`} /> : unreadProblem}
  </DocumentFrame>
  const list = ssisVariableList(state)
  return list && state.model?.view === 'environment'
    ? <SsisEnvironmentEditor documentId={documentId} model={state.model} {...list}>{render}</SsisEnvironmentEditor>
    : render()
}

const hasNotice = (state: SsisPropertiesState) => !!state.error || state.disconnected || truncatedNote(state) !== undefined
const frameOf = (documentId: string) => findInWindows(`[data-ssis-document="${CSS.escape(documentId)}"]`)
/**
 * Where focus goes when the control that had it left the document (Retry went with the notice after a good read): the
 * document's Refresh, else its column of sections. Focus that is still somewhere (on Retry, or moved on meanwhile) stays put.
 */
export function keepFocusIn(frame: HTMLElement | null): void {
  const doc = frame?.ownerDocument ?? document
  const active = doc.activeElement
  if (!frame || (active && active !== doc.body)) return
  const target = frame.querySelector<HTMLElement>('.document-actions [data-command="ssis.refreshProperties"]:not(:disabled, [aria-disabled="true"])') ?? frame.querySelector<HTMLElement>('.document-sections')
  target?.focus()
}

/**
 * What the document has to say above its content: why the last read failed, that it cannot read now, or that lists stop
 * short. Retry is offered for a failure a second read can get past while the server is connected; while a read runs it
 * stays in place, disabled, so focus on it stays there.
 */
export function SsisNotice({ state, close, retry }: { readonly state: SsisPropertiesState; readonly close: ErrorAction; readonly retry: () => void }) {
  const { error } = state, note = truncatedNote(state)
  const actions: ErrorAction[] = state.gone ? [close] : error?.retryable && !state.disconnected ? [{ label: 'Retry', run: retry, disabled: state.loading }] : []
  return <>
    {error && <InlineError message={error.message} code={error.code} details={error.details} context={`Reading ${ssisDocumentSpecs[state.kind].title} on ${state.serverLabel}`} actions={actions} />}
    {state.disconnected && !state.gone && <p className="ssis-properties-note" role="status">{state.serverLabel} is not connected. Connect to it again to refresh these properties.</p>}
    {note && <p className="ssis-properties-note">{note}</p>}
  </>
}
