// Calm Pro native Precedence Constraint Editor (PR 3C-1).
// Edits EvaluationOperation, Value (Success/Failure/Completion), Expression + live fx hook, and Logical AND/OR.
import {
  applyConstraintConfig,
  parseConstraintConfig,
  type ConstraintEditorConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import { constraintScopeId } from '../../../../shared/ssis-studio/expression-scope'
import {
  ssisConstraintEvalOps,
  ssisConstraintValues,
  type SsisConstraintEvalOp,
  type SsisConstraintValue,
  type SsisPrecedenceConstraintDto
} from '../../../../shared/ssis-studio/graph'
import DialogFooter from '../../kit/DialogFooter'
import Icon from '../../Icon'
import FieldProblem, { useRequiredExpression } from './FieldProblem'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface ConstraintEditorProps {
  readonly constraint: SsisPrecedenceConstraintDto
  readonly fromLabel?: string
  readonly toLabel?: string
  readonly projectId?: string
  readonly packageId: string
  readonly onApply: (updated: SsisPrecedenceConstraintDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

const evalOpLabels: Readonly<Record<SsisConstraintEvalOp, string>> = {
  Constraint: 'Constraint',
  Expression: 'Expression',
  ExpressionAndConstraint: 'Expression and Constraint',
  ExpressionOrConstraint: 'Expression or Constraint'
}

export default function ConstraintEditor({
  constraint,
  fromLabel,
  toLabel,
  projectId,
  packageId,
  onApply,
  onCancel,
  onDirtyChange
}: ConstraintEditorProps) {
  const openExpression = useExpressionOpener()
  const [config, setConfig] = useItemState<ConstraintEditorConfig>(() => parseConstraintConfig(constraint))

  const expressionEnabled = config.evalOp !== 'Constraint'
  const valueEnabled = config.evalOp !== 'Expression'
  const required = useRequiredExpression<HTMLTextAreaElement>(config.expression, expressionEnabled, 'Enter the expression that decides whether the constraint is met.')

  const handleOpenFx = async () => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: constraintScopeId(constraint.refId),
      targetLabel: config.objectName || 'Precedence Constraint',
      propertyName: 'Expression',
      initialExpression: config.expression
    })
    if (res.accepted) {
      onDirtyChange?.(true)
      setConfig(prev => ({
        ...prev,
        expression: res.expression,
        evalOp: prev.evalOp === 'Constraint' ? 'ExpressionAndConstraint' : prev.evalOp
      }))
    }
  }

  const buildUpdated = () => applyConstraintConfig(constraint, config)
  const handleSave = (): boolean => {
    if (required.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-flow-pill">
          <span className="ssis-pill neutral">{fromLabel || constraint.fromRefId}</span>
          <Icon name="arrow-right" />
          <span className="ssis-pill neutral">{toLabel || constraint.toRefId}</span>
        </div>

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">Constraint Name</span>
          <input
            type="text"
            className="ui-field"
            aria-label="Precedence Constraint Name"
            maxLength={260}
            value={config.objectName}
            onChange={event => setConfig(prev => ({ ...prev, objectName: event.target.value }))}
          />
        </label>

        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Evaluation Operation</span>
            <select
              className="ui-field"
              aria-label="Evaluation Operation"
              value={config.evalOp}
              onChange={event => setConfig(prev => ({ ...prev, evalOp: event.target.value as SsisConstraintEvalOp }))}
            >
              {ssisConstraintEvalOps.map(op => <option key={op} value={op}>{evalOpLabels[op]}</option>)}
            </select>
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Value</span>
            <select
              className="ui-field"
              aria-label="Constraint Outcome Value"
              disabled={!valueEnabled}
              value={config.value}
              onChange={event => setConfig(prev => ({ ...prev, value: event.target.value as SsisConstraintValue }))}
            >
              {ssisConstraintValues.map(val => <option key={val} value={val}>{val}</option>)}
            </select>
          </label>
        </div>

        <div className="ssis-ed-field ssis-ed-checked-field">
          <span className="ssis-ed-label-row">
            <span className="ssis-ed-label">Expression</span>
            <button
              type="button"
              className={`ssis-ed-fx-btn${config.expression ? ' has-expr' : ''}`}
              disabled={!expressionEnabled}
              title="Open SSIS Expression Editor"
              onClick={() => { void handleOpenFx() }}
            >
              <Icon name="ssis-expression" />
              <span>Expression…</span>
            </button>
          </span>
          <textarea
            ref={required.fieldRef}
            className="ui-field ssis-ed-mono ssis-ed-expr-area"
            aria-label="Precedence Constraint Expression"
            aria-required={expressionEnabled}
            aria-invalid={required.problem ? true : undefined}
            aria-describedby={required.problem ? required.errorId : undefined}
            disabled={!expressionEnabled}
            placeholder="e.g. @[User::RowCount] > 0"
            spellCheck={false}
            value={config.expression}
            onChange={event => setConfig(prev => ({ ...prev, expression: event.target.value }))}
          />
          {required.problem && <FieldProblem id={required.errorId} text={required.problem} refused={required.refused} />}
        </div>

        <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Multiple Constraints</div>
          <div className="ssis-ed-radio-group" role="radiogroup" aria-label="Multiple constraint logic">
            <label className="ssis-ed-radio">
              <input
                type="radio"
                name="logicalAnd"
                checked={config.logicalAnd}
                onChange={() => setConfig(prev => ({ ...prev, logicalAnd: true }))}
              />
              <span><strong>Logical AND</strong> — All incoming constraints must evaluate to True (solid line)</span>
            </label>
            <label className="ssis-ed-radio">
              <input
                type="radio"
                name="logicalAnd"
                checked={!config.logicalAnd}
                onChange={() => setConfig(prev => ({ ...prev, logicalAnd: false }))}
              />
              <span><strong>Logical OR</strong> — One incoming constraint must evaluate to True (dashed line)</span>
            </label>
          </div>
        </div>

        <div className="ssis-ed-options-strip" role="group" aria-label="Constraint options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={config.disabled}
              onChange={event => setConfig(prev => ({ ...prev, disabled: event.target.checked }))}
            />
            <span>Disabled</span>
          </label>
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
