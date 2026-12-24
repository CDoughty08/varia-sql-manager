// Thin modal wrapper over the shared `<SsisPropertyGrid variant="modal" />` for SsisEditorModal.
import { useMemo, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import { openExpressionEditor } from '../../../../shared/ssis-studio/expression-hook'
import type { SsisExecutableDto } from '../../../../shared/ssis-studio/graph'
import {
  addCustomExecutableAttribute,
  applyDataFlowComponentPropertyChange,
  applyExecutableExpressionChange,
  applyExecutablePropertyChange,
  buildDataFlowComponentPropertyDescriptors,
  buildExecutablePropertyDescriptors,
  removeCustomExecutableAttribute,
  type SsisPropertyDescriptor
} from '../../../../shared/ssis-studio/properties'
import Icon from '../../Icon'
import { unlistedSettingsNote } from './editor-router'
import SsisPropertyGrid from '../properties/SsisPropertyGrid'

export interface GenericExecutablePropertyGridProps {
  readonly mode: 'executable'
  readonly executable: SsisExecutableDto
  readonly connections?: readonly SsisConnectionManagerView[]
  readonly projectId?: string
  readonly packageId: string
  readonly onApply: (updated: SsisExecutableDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

export interface GenericDataFlowPropertyGridProps {
  readonly mode: 'component'
  readonly component: SsisDataFlowComponentDto
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export type GenericPropertyGridProps = GenericExecutablePropertyGridProps | GenericDataFlowPropertyGridProps

export default function GenericPropertyGrid(props: GenericPropertyGridProps) {
  if (props.mode === 'component') {
    return <GenericDataFlowGrid {...props} />
  }
  return <GenericExecutableGrid {...props} />
}

function GenericExecutableGrid({
  executable,
  connections,
  projectId,
  packageId,
  onApply,
  onCancel,
  onDirtyChange,
  onOpenWinForms,
  winFormsDisabledReason
}: GenericExecutablePropertyGridProps) {
  const [draft, setDraft] = useState<SsisExecutableDto>(executable)
  const descriptors = useMemo(() => buildExecutablePropertyDescriptors(draft, connections), [draft, connections])

  const handleChange = (descriptorId: string, nextValue: string | undefined) => {
    setDraft(prev => {
      const next = applyExecutablePropertyChange(prev, descriptorId, nextValue)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
  }

  const handleEditExpression = (descriptor: SsisPropertyDescriptor) => {
    const exprName = (descriptor.expressionName ?? descriptor.label).trim()
    if (!exprName) return
    // The value itself is the expression, not a property expression that overrides it.
    const isValue = Boolean(descriptor.expressionEditor && !descriptor.supportsExpression)
    void openExpressionEditor({
      projectId: projectId ?? packageId,
      packageId,
      targetLabel: draft.objectName.trim() || executable.objectName,
      propertyName: exprName,
      initialExpression: isValue ? descriptor.value : (descriptor.expression ?? ''),
      ...(isValue && descriptor.expressionAssigns ? { allowAssignment: true } : {})
    }).then(res => {
      if (!res.accepted) return
      const trimmed = res.expression.trim()
      setDraft(prev => {
        const next = isValue
          ? applyExecutablePropertyChange(prev, descriptor.id, trimmed ? res.expression : undefined)
          : applyExecutableExpressionChange(prev, exprName, trimmed || undefined)
        if (next !== prev) onDirtyChange?.(true)
        return next
      })
    })
  }

  const handleAddCustom = (key: string, value: string): string | null => {
    try {
      const next = addCustomExecutableAttribute(draft, key, value)
      setDraft(next)
      onDirtyChange?.(true)
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  const handleRemoveCustom = (descriptor: SsisPropertyDescriptor) => {
    setDraft(prev => {
      const next = removeCustomExecutableAttribute(prev, descriptor.xmlKey)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
  }

  const note = unlistedSettingsNote({ executable, descriptors, nativeEditor: Boolean(onOpenWinForms) })
  return <div className="ssis-ed-shell">
    {note && <p className="ssis-ed-hint ssis-ed-unlisted">{note}</p>}
    <SsisPropertyGrid
      descriptors={descriptors}
      targetKey={executable.id}
      ariaLabel={`${draft.objectName || executable.objectName} properties`}
      variant="modal"
      onChange={handleChange}
      onEditExpression={handleEditExpression}
      onAddCustom={handleAddCustom}
      onRemoveCustom={handleRemoveCustom}
      addCustomLabel="Add Attribute"
    />

    <div className="ssis-ed-footer">
      {!executable.isContainer && onOpenWinForms && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!!winFormsDisabledReason}
        title={winFormsDisabledReason ?? 'Open native Windows SSIS WinForms editor (IDtsTaskUI)'}
        onClick={onOpenWinForms}
      >
        <Icon name="ssis-host" />
        <span>Open Native SSIS Editor (WinForms)...</span>
      </button>}
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={() => onApply(draft)}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}

function GenericDataFlowGrid({
  component,
  onApply,
  onCancel,
  onDirtyChange
}: GenericDataFlowPropertyGridProps) {
  const [draft, setDraft] = useState<SsisDataFlowComponentDto>(component)
  const descriptors = useMemo(() => buildDataFlowComponentPropertyDescriptors(draft), [draft])

  const handleChange = (descriptorId: string, nextValue: string | undefined) => {
    setDraft(prev => {
      const next = applyDataFlowComponentPropertyChange(prev, descriptorId, nextValue)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
  }

  const handleSave = () => {
    const props = draft.properties ?? []
    const sqlProp = props.find(p => p.name.toLowerCase() === 'sqlcommand')
    const rowsetProp = props.find(p => p.name.toLowerCase() === 'openrowset')
    onApply({
      ...draft,
      sqlCommand: sqlProp ? (sqlProp.value?.trim() || undefined) : draft.sqlCommand,
      openRowset: rowsetProp ? (rowsetProp.value?.trim() || undefined) : draft.openRowset
    })
  }

  const note = unlistedSettingsNote({ component, descriptors })
  return <div className="ssis-ed-shell">
    {note && <p className="ssis-ed-hint ssis-ed-unlisted">{note}</p>}
    <SsisPropertyGrid
      descriptors={descriptors}
      targetKey={component.id}
      ariaLabel={`${draft.name || component.name} properties`}
      variant="modal"
      onChange={handleChange}
    />

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}
