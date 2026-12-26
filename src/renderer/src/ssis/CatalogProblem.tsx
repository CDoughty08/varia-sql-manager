import type { IconId } from '../../../shared/icons'
import EmptyState from '../kit/EmptyState'
import type { ErrorReport } from '../kit/format'
import InlineError from '../kit/InlineError'

/** The two failures a catalog page names; any other says its own sentence and offers its details. */
const named: Readonly<Record<string, { readonly icon: IconId; readonly title: string }>> = {
  CATALOG_MISSING: { icon: 'warning', title: 'No SSIS Catalog' },
  PERMISSION_DENIED: { icon: 'lock', title: 'No access to the SSIS Catalog' }
}

interface Props extends ErrorReport {
  /** `alert` for a failure the person just met; `status` for a view that stopped. */
  readonly role: 'alert' | 'status'
  /** Reads the catalog again, while that can be done. */
  readonly onRefresh?: () => void
}

/**
 * Why a catalog page has nothing to show, centred where its content would be whatever the reason, with Refresh (named as the
 * header's is) unless there is no catalog: that needs one created, not another read.
 */
export default function CatalogProblem({ role, onRefresh, ...report }: Props) {
  const actions = onRefresh && report.code !== 'CATALOG_MISSING' ? [{ label: 'Refresh', run: onRefresh }] : []
  const spec = report.code ? named[report.code] : undefined
  return <div className="ssis-catalog-problem">
    {spec ? <EmptyState icon={spec.icon} title={spec.title} detail={<span role={role}>{report.message}</span>} actions={actions} />
      : <InlineError {...report} role={role} tone={report.code === 'CANCELLED' ? 'warning' : 'error'} actions={actions} />}
  </div>
}
