// Thin modal wrapper over the shared `<SsisPropertyGrid variant="modal" />` for SsisEditorModal.
import { useMemo, useRef, useState, type MouseEvent } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import { parseForLoopConfig } from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto } from '../../../../shared/ssis-studio/graph'
import {
  addCustomExecutableAttribute,
  applyDataFlowComponentPropertyChange,
  applyExecutableExpressionChange,
  applyExecutablePropertyChange,
  buildDataFlowComponentPropertyDescriptors,
  buildExecutablePropertyDescriptors,
  executablePropertyProblem,
  hasPropertyExpression,
  removeCustomExecutableAttribute,
  type SsisPropertyDescriptor
} from '../../../../shared/ssis-studio/properties'
import DialogFooter from '../../kit/DialogFooter'
import Icon from '../../Icon'
import { missingLoopCondition } from './FieldProblem'
import { unlistedSettingsNote } from './editor-router'
import type { SsisNameProblem } from './ObjectNameField'
import SsisPropertyGrid from '../properties/SsisPropertyGrid'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface GenericExecutablePropertyGridProps {
  readonly mode: 'executable'
  readonly executable: SsisExecutableDto
  readonly connections?: readonly SsisConnectionManagerView[]
  readonly projectId?: string
  readonly packageId: string
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisExecutableDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

export interface GenericDataFlowPropertyGridProps {
  readonly mode: 'component'
  readonly component: SsisDataFlowComponentDto
  readonly nameProblem?: SsisNameProblem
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

type AskedValue = { readonly id: string; readonly text: string }

/** The value that Apply last refused, for as long as it would be refused: a name can become free without a change in this editor. */
function useAskedValue(refusal: () => AskedValue | null) {
  const [asked, setAsked] = useState<AskedValue>()
  if (asked && refusal()?.id !== asked.id) setAsked(undefined)
  return [asked, setAsked] as const
}

/**
 * A press on Apply takes the focus from the field that is being edited, which gives up a value it cannot have. Applying
 * then would close the editor over the message about that value.
 */
function useApplyGuard(checkValue: (descriptorId: string, nextValue: string | undefined) => string | null, apply: () => boolean) {
  const pressed = useRef<'taken' | 'refused' | null>(null)
  return {
    checkValue: (descriptorId: string, nextValue: string | undefined) => {
      const problem = checkValue(descriptorId, nextValue)
      if (problem !== null && pressed.current) pressed.current = 'refused'
      return problem
    },
    applyButton: {
      onMouseDown: () => { pressed.current = 'taken' },
      onClick: (event: MouseEvent) => {
        // A click from the keyboard has no press, and the field was left before it.
        const refused = event.detail > 0 && pressed.current === 'refused'
        pressed.current = null
        if (!refused) apply()
      }
    }
  }
}

function GenericExecutableGrid({
  executable,
  connections,
  projectId,
  packageId,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange,
  onOpenWinForms,
  winFormsDisabledReason
}: GenericExecutablePropertyGridProps) {
  const openExpression = useExpressionOpener()
  const [draft, setDraft] = useItemState<SsisExecutableDto>(() => executable)
  const descriptors = useMemo(() => buildExecutablePropertyDescriptors(draft, connections), [draft, connections])

  const handleChange = (descriptorId: string, nextValue: string | undefined) => {
    setDraft(prev => {
      const next = applyExecutablePropertyChange(prev, descriptorId, nextValue)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
  }

  // The draft as it is once an Expression Editor closes, not as it was when that opened.
  const draftRef = useRef(draft)
  draftRef.current = draft
  const refusal = (): AskedValue | null => {
    const { kind, attributes, objectName } = draftRef.current
    // Another task can have taken the name since it was typed.
    const nameTaken = nameProblem?.(objectName)
    if (nameTaken) return { id: 'exec:objectName', text: nameTaken }
    return kind === 'ForLoop' && !parseForLoopConfig(attributes).evalExpression.trim() && !hasPropertyExpression(draftRef.current, 'EvalExpression')
      ? { id: 'forLoop:evalExpression', text: missingLoopCondition }
      : null
  }
  const [asked, setAsked] = useAskedValue(refusal)
  const apply = (): boolean => {
    const refused = refusal()
    if (refused) setAsked(refused)
    else onApply(draftRef.current)
    return !refused
  }
  useRegisterSsisEditorApply(apply, () => draft)
  const { checkValue, applyButton } = useApplyGuard((descriptorId, nextValue) => descriptorId === 'exec:objectName'
    ? nameProblem?.(nextValue ?? '') ?? null
    : executablePropertyProblem(draftRef.current, descriptorId, nextValue), apply)

  const handleEditExpression = async (descriptor: SsisPropertyDescriptor): Promise<string | null> => {
    const exprName = (descriptor.expressionName ?? descriptor.label).trim()
    if (!exprName) return null
    // The value itself is the expression, not a property expression that overrides it.
    const isValue = Boolean(descriptor.expressionEditor && !descriptor.supportsExpression)
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: executable.refId,
      targetLabel: draft.objectName.trim() || executable.objectName,
      propertyName: exprName,
      initialExpression: isValue ? descriptor.value : (descriptor.expression ?? ''),
      ...(isValue && descriptor.expressionAssigns ? { allowAssignment: true } : {})
    })
    if (!res.accepted) return null
    const trimmed = res.expression.trim(), value = trimmed ? res.expression : undefined
    const problem = isValue ? checkValue(descriptor.id, value) : null
    if (problem !== null) return problem
    setDraft(prev => {
      const next = isValue
        ? applyExecutablePropertyChange(prev, descriptor.id, value)
        : applyExecutableExpressionChange(prev, exprName, trimmed || undefined)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
    return null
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
      asked={asked}
      ariaLabel={`${draft.objectName || executable.objectName} properties`}
      variant="modal"
      onChange={handleChange}
      checkValue={checkValue}
      onEditExpression={handleEditExpression}
      onAddCustom={handleAddCustom}
      onRemoveCustom={handleRemoveCustom}
      addCustomLabel="Add Attribute"
    />

    <DialogFooter className="ssis-ed-footer" wrap>
      {!executable.isContainer && onOpenWinForms && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!!winFormsDisabledReason}
        title={winFormsDisabledReason ?? 'Open the Windows SSIS editor (IDtsTaskUI)'}
        onClick={onOpenWinForms}
      >
        <Icon name="ssis-host" />
        <span>Open Windows SSIS Editor…</span>
      </button>}
      <span className="dialog-footer-spacer" />
      <button type="button" className="ui-button primary" {...applyButton}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </DialogFooter>
  </div>
}

function GenericDataFlowGrid({
  component,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: GenericDataFlowPropertyGridProps) {
  const [draft, setDraft] = useItemState<SsisDataFlowComponentDto>(() => component)
  const descriptors = useMemo(() => buildDataFlowComponentPropertyDescriptors(draft), [draft])

  const handleChange = (descriptorId: string, nextValue: string | undefined) => {
    setDraft(prev => {
      const next = applyDataFlowComponentPropertyChange(prev, descriptorId, nextValue)
      if (next !== prev) onDirtyChange?.(true)
      return next
    })
  }

  const buildUpdated = (): SsisDataFlowComponentDto => {
    const props = draft.properties ?? []
    const sqlProp = props.find(p => p.name.toLowerCase() === 'sqlcommand')
    const rowsetProp = props.find(p => p.name.toLowerCase() === 'openrowset')
    return {
      ...draft,
      sqlCommand: sqlProp ? (sqlProp.value?.trim() || undefined) : draft.sqlCommand,
      openRowset: rowsetProp ? (rowsetProp.value?.trim() || undefined) : draft.openRowset
    }
  }
  const refusal = (): AskedValue | null => {
    const nameTaken = nameProblem?.(draft.name)
    return nameTaken ? { id: 'dfComp:name', text: nameTaken } : null
  }
  const [asked, setAsked] = useAskedValue(refusal)
  const handleSave = (): boolean => {
    const refused = refusal()
    if (refused) setAsked(refused)
    else onApply(buildUpdated())
    return !refused
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  const { checkValue, applyButton } = useApplyGuard((descriptorId, nextValue) => descriptorId === 'dfComp:name' ? nameProblem?.(nextValue ?? '') ?? null : null, handleSave)

  const note = unlistedSettingsNote({ component, descriptors })
  return <div className="ssis-ed-shell">
    {note && <p className="ssis-ed-hint ssis-ed-unlisted">{note}</p>}
    <SsisPropertyGrid
      descriptors={descriptors}
      targetKey={component.id}
      asked={asked}
      ariaLabel={`${draft.name || component.name} properties`}
      variant="modal"
      onChange={handleChange}
      checkValue={checkValue}
    />

    <DialogFooter className="ssis-ed-footer" trailing={<>
      <button type="button" className="ui-button primary" {...applyButton}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </>} />
  </div>
}
