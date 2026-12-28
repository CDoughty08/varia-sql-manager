// Pure snapshot-signature helpers for keeping open SSIS native editors in sync with live canvas & Properties edits.
import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import type { SsisEditorModalTarget } from './SsisEditorModal'

function stableRecordEntries(
  record: Readonly<Record<string, string>> | undefined
): readonly (readonly [string, string])[] | undefined {
  if (!record) return undefined
  const keys = Object.keys(record).sort()
  if (keys.length === 0) return undefined
  return keys.map(key => [key, record[key] ?? ''] as const)
}

/**
 * Deterministic signature over the editable fields of an executable.
 * Excludes child collections (`executables`, `precedenceConstraints`, `eventHandlers`, `dataFlowComponentCount`)
 * so editing a child inside a container does not falsely flag the container's own editor as externally modified.
 */
export function executableEditorSignature(exec: SsisExecutableDto): string {
  return JSON.stringify({
    id: exec.id,
    refId: exec.refId,
    dtsId: exec.dtsId,
    objectName: exec.objectName,
    creationName: exec.creationName,
    executableType: exec.executableType ?? '',
    uiTypeName: exec.uiTypeName ?? '',
    kind: exec.kind,
    isContainer: exec.isContainer,
    description: exec.description ?? '',
    disabled: exec.disabled,
    delayValidation: exec.delayValidation,
    propertyExpressions: exec.propertyExpressions,
    objectDataXml: exec.objectDataXml ?? '',
    hasProtectedObjectData: !!exec.hasProtectedObjectData,
    attributes: stableRecordEntries(exec.attributes),
    forEachXml: exec.forEachXml ?? ''
  })
}

/**
 * Deterministic signature over the editable fields of a precedence constraint.
 * Excludes `refId`, `fromRefId`, and `toRefId` because `ConstraintEditor` does not edit them,
 * `SsisEditorModal` displays live endpoint labels, and `replaceConstraintInScope` always preserves live RefIds.
 */
export function constraintEditorSignature(pc: SsisPrecedenceConstraintDto): string {
  return JSON.stringify({
    id: pc.id,
    dtsId: pc.dtsId,
    objectName: pc.objectName,
    value: pc.value,
    evalOp: pc.evalOp,
    expression: pc.expression ?? '',
    logicalAnd: pc.logicalAnd,
    disabled: pc.disabled
  })
}

export function componentEditorSignature(comp: SsisDataFlowComponentDto): string {
  return JSON.stringify({
    id: comp.id,
    refId: comp.refId,
    name: comp.name,
    componentClassId: comp.componentClassId,
    uiTypeName: comp.uiTypeName ?? '',
    kind: comp.kind,
    role: comp.role,
    displayLabel: comp.displayLabel,
    description: comp.description ?? '',
    connectionManagerRef: comp.connectionManagerRef ?? '',
    sqlCommand: comp.sqlCommand ?? '',
    openRowset: comp.openRowset ?? '',
    inputs: comp.inputs,
    outputs: comp.outputs,
    columns: comp.columns,
    properties: comp.properties ?? [],
    connections: comp.connections ?? [],
    inputDetails: comp.inputDetails ?? [],
    outputDetails: comp.outputDetails ?? []
  })
}

export function editorTargetKey(target: SsisEditorModalTarget): string {
  if (target.kind === 'executable') return `exec:${target.executable.id || target.executable.refId}`
  if (target.kind === 'constraint') return `pc:${target.constraint.id || target.constraint.refId}`
  return `comp:${target.component.id || target.component.refId}`
}

export function editorTargetSignature(target: SsisEditorModalTarget): string {
  if (target.kind === 'executable') return executableEditorSignature(target.executable)
  if (target.kind === 'constraint') return constraintEditorSignature(target.constraint)
  return componentEditorSignature(target.component)
}

export function editorTargetNoun(target: SsisEditorModalTarget): string {
  if (target.kind === 'executable') return target.executable.isContainer ? 'container' : 'task'
  if (target.kind === 'constraint') return 'precedence constraint'
  return 'component'
}

export function editorTargetScopeNoun(target: SsisEditorModalTarget): string {
  return target.kind === 'component' ? 'Data Flow' : 'package'
}
