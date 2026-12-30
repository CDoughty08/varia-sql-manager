// Calm Pro native Data Flow Conditional Split Editor (PR 3C-1).
// Ordered conditional split branches with evaluation order up/down, live PR 2B fx ExpressionEditorModal, and Default Output Name.
import { useMemo } from 'react'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyConditionalSplitConfig,
  parseConditionalSplitConfig,
  type ConditionalSplitBranch,
  type ConditionalSplitConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExpressionVariableRef } from '../../../../shared/ssis-studio/expression-hook'
import DialogFooter from '../../kit/DialogFooter'
import Icon from '../../Icon'
import { uniqueName } from './unique-name'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface ConditionalSplitEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly projectId?: string
  readonly packageId: string
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export default function ConditionalSplitEditor({
  component,
  upstreamColumns,
  projectId,
  packageId,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: ConditionalSplitEditorProps) {
  const openExpression = useExpressionOpener()
  const [config, setConfig] = useItemState<ConditionalSplitConfig>(() => parseConditionalSplitConfig(component))

  const exprVars = useMemo<readonly SsisExpressionVariableRef[]>(
    () => upstreamColumns.map(col => ({
      scope: 'Column',
      name: col.name,
      dataType: col.formattedType
    })),
    [upstreamColumns]
  )

  const addBranch = () => {
    onDirtyChange?.(true)
    const next: ConditionalSplitBranch = {
      id: `cs-${crypto.randomUUID()}`,
      outputName: uniqueName('Case ', config.branches.length + 1, [...config.branches.map(branch => branch.outputName), config.defaultOutputName]),
      condition: ''
    }
    setConfig(prev => ({ ...prev, branches: [...prev.branches, next] }))
  }

  const updateBranch = (id: string, patch: Partial<ConditionalSplitBranch>) => {
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      branches: prev.branches.map(b => b.id === id ? { ...b, ...patch } : b)
    }))
  }

  const removeBranch = (id: string) => {
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      branches: prev.branches.filter(b => b.id !== id)
    }))
  }

  const moveBranch = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= config.branches.length) return
    onDirtyChange?.(true)
    setConfig(prev => {
      const next = [...prev.branches]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item!)
      return { ...prev, branches: next }
    })
  }

  const openBranchFx = async (branch: ConditionalSplitBranch) => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: component.refId,
      targetLabel: config.name || component.name,
      propertyName: branch.outputName || 'Condition',
      initialExpression: branch.condition,
      variables: exprVars
    })
    if (res.accepted) {
      updateBranch(branch.id, { condition: res.expression })
    }
  }

  const nameCheck = useObjectNameCheck(config.name, nameProblem)
  const buildUpdated = () => applyConditionalSplitConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Transform Name" ariaLabel="Conditional Split Name" value={config.name} check={nameCheck} onChange={name => setConfig(prev => ({ ...prev, name }))} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Default Output Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Default Output Name"
              maxLength={260}
              value={config.defaultOutputName}
              onChange={event => setConfig(prev => ({ ...prev, defaultOutputName: event.target.value }))}
            />
          </label>
        </div>

        <div className="ssis-ed-section-head">
          <div>
            <strong>Conditional Split Branches (evaluated top to bottom)</strong>
            <span className="ssis-ed-hint">The first branch whose Boolean SSIS expression evaluates to True receives the row.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addBranch}>
            <Icon name="add" />
            <span>Add Branch</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Output Name</th>
                <th>Condition Expression</th>
                <th aria-label="Reorder and Delete" />
              </tr>
            </thead>
            <tbody>
              {config.branches.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No conditional branches yet. All rows route to {config.defaultOutputName}.</td>
              </tr> : config.branches.map((branch, idx) => <tr key={branch.id}>
                <td className="ssis-ed-order-cell">
                  <span className="ssis-pill neutral">{idx + 1}</span>
                </td>
                <td>
                  <input
                    type="text"
                    className="ui-field"
                    aria-label={`Branch ${idx + 1}: Output Name`}
                    value={branch.outputName}
                    onChange={event => updateBranch(branch.id, { outputName: event.target.value })}
                  />
                </td>
                <td>
                  <div className="ssis-ed-expr-cell">
                    <input
                      type="text"
                      className="ui-field ssis-ed-mono"
                      aria-label={`Branch ${idx + 1}: Condition`}
                      placeholder="[Amount] > 0 && !ISNULL([CustomerKey])"
                      value={branch.condition}
                      onChange={event => updateBranch(branch.id, { condition: event.target.value })}
                    />
                    <button
                      type="button"
                      className={`ssis-ed-fx-btn${branch.condition ? ' has-expr' : ''}`}
                      aria-label={`Edit condition expression for ${branch.outputName || 'branch'}`}
                      title="Open SSIS Expression Editor"
                      onClick={() => { void openBranchFx(branch) }}
                    >
                      <Icon name="ssis-expression" />
                    </button>
                  </div>
                </td>
                <td className="ssis-ed-actions-cell">
                  <div className="ssis-ed-row-actions">
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Move ${branch.outputName} up`}
                      disabled={idx === 0}
                      onClick={() => moveBranch(idx, -1)}
                    >
                      <Icon name="arrow-up" />
                    </button>
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Move ${branch.outputName} down`}
                      disabled={idx === config.branches.length - 1}
                      onClick={() => moveBranch(idx, 1)}
                    >
                      <Icon name="arrow-down" />
                    </button>
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Delete ${branch.outputName}`}
                      onClick={() => removeBranch(branch.id)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <DialogFooter className="ssis-ed-footer" trailing={<>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </>} />
  </div>
}
