// Docked SSIS Studio Properties pane (F4 / Alt+Enter). Placeholder until the full pane lands in this PR.
import EmptyState from '../../kit/EmptyState'

export default function SsisPropertiesPane({ onRequestClose: _onRequestClose }: { readonly onRequestClose: () => void }) {
  return <section className="ssis-properties-pane" aria-label="Properties">
    <EmptyState className="ssis-properties-empty" icon="settings-gear" title="Nothing selected." detail="Select a project, package, task or connection to inspect its properties." />
  </section>
}
