import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { commandDescriptor } from '../../../shared/commands/catalog'
import type { LayoutAcknowledgement, LayoutLoad } from '../../../shared/layouts'
import type { SqlLayoutUpgradeReport } from '../../../shared/sql-layout-upgrade'
import { returnFocusTo } from '../core/focus'
import { mainDocument, observeIntersection, observeModalMutations, requestFrame } from '../core/windows'
import { useWorkbench } from '../core/WorkbenchContext'
import type { Workbench } from '../core/workbench'
import { documentPage, type PageVisibility } from '../live/LiveService'
import DialogFooter from '../kit/DialogFooter'
import { DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

const summary = ({ reset, dropped, outputMoved }: SqlLayoutUpgradeReport) => [
  'Varia upgraded workspace-layouts.json.',
  reset === 'all' ? 'The file could not be read as a supported layout. Varia restored the default window layout.' :
    reset === 'current' ? 'Varia reset the current window layout.' : '',
  dropped.length ? `Varia skipped ${dropped.length} saved layout${dropped.length === 1 ? '' : 's'}.` : '',
  outputMoved ? 'Query output now moves with each editor. Its previous panel positions have changed.' : '',
  'The original file is unchanged.'
].filter(Boolean).join(' ')

// Queue membership alone cannot prove delivery. A toast may be tucked, preempted, in a minimized
// window or behind a modal. Only the mounted card in a visible window can acknowledge the report.
function watchPresentation(element: HTMLElement, main: PageVisibility, presented: () => void) {
  const doc = element.ownerDocument
  const page = doc === mainDocument() ? main : documentPage(doc)
  let visible = false
  const check = () => {
    if (!visible || !element.isConnected || page.hidden() || doc.querySelector('[aria-modal="true"]')) return
    presented()
    stop()
  }
  const position = observeIntersection(element, entries => {
    visible = !!entries.at(-1)?.isIntersecting
    check()
  })
  const stopPage = page.subscribe(check)
  const modal = observeModalMutations(doc, check)
  function stop() { visible = false; position.dispose(); stopPage(); modal.dispose() }
  return stop
}

export function applyLayoutUpgrade({ output, live, notifications, commands }: Workbench, loaded: LayoutLoad, showDetails: (report: SqlLayoutUpgradeReport) => void) {
  const { pending, readOnly } = loaded
  if (!pending || readOnly) return
  const { id, seed, report } = pending
  const acknowledge = (part: LayoutAcknowledgement['part']) => {
    // A crash or failed write leaves that part pending for the next load.
    void window.varia.acknowledgeLayoutUpgrade({ id, part }).catch(() => {})
  }
  if (seed !== undefined && output.splitDefaults.seedBelow(seed)) acknowledge('seed')
  if (!report) return
  let delivered = false
  const presented = () => {
    if (delivered) return
    delivered = true
    acknowledge('report')
  }
  notifications.notify({
    key: 'global:layout-upgrade',
    severity: report.reset || report.dropped.length ? 'warning' : 'info',
    autoHide: false,
    message: summary(report),
    onMount: element => delivered ? undefined : watchPresentation(element, live.page, presented),
    actions: [
      { label: 'Details', run: () => { presented(); showDetails(report) } },
      { label: 'Results guide', run: () => { presented(); void commands.execute('help.openGuide', { guideId: 'results' }, 'toolbar') } }
    ]
  })
}

export function LayoutUpgradeDetails({ report, previousFocus, close }: { report: SqlLayoutUpgradeReport; previousFocus: HTMLElement | null; close: () => void }) {
  const { commands } = useWorkbench()
  useEffect(() => () => returnFocusTo(previousFocus), [previousFocus])
  return createPortal(<div className="modal-backdrop">
    <section className="connection-modal layout-dialog" role="dialog" aria-modal="true" aria-labelledby="layout-upgrade-title" onKeyDown={event => {
      trapFocus(event)
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    }}>
      <DialogHeading id="layout-upgrade-title" title="Window layout upgrade" closeLabel="Close layout upgrade" onClose={close} />
      <div className="connection-scroll">
        <p>{summary(report)}</p>
        {report.dropped.length > 0 && <>
          <h3>Skipped layouts</h3>
          <ul style={{ overflowWrap: 'anywhere' }}>{report.dropped.map((name, index) => <li key={index}><bdi>{name}</bdi></li>)}</ul>
        </>}
        <p>To keep results on a second monitor, move the query tab into a new window. Choose Window › {commandDescriptor('view.toggleOutputPosition').title} to put output beside the editor when space allows.</p>
      </div>
      <DialogFooter wrap trailing={<>
        <button className="ui-button" data-control-variant="secondary" onClick={() => {
          close()
          requestFrame(() => { void commands.execute('help.openGuide', { guideId: 'results' }, 'toolbar') })
        }}>Results guide</button>
        <button className="ui-button" data-control-variant="secondary" autoFocus onClick={close}>Close</button>
      </>} />
    </section>
  </div>, document.body)
}
