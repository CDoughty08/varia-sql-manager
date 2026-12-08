// Pure Inspector Router mapping SSIS Control Flow executables, Precedence Constraints,
// and Data Flow components to their Calm Pro native React editors or GenericPropertyGrid fallback (PR 3C-1).
// Zero React/DOM imports so Vitest can test every routing path deterministically.

import {
  dataFlowToolboxItemForKind,
  type SsisDataFlowComponentDto
} from '../../../../shared/ssis-studio/dataflow.ts'
import {
  toolboxItemForKind,
  type SsisExecutableDto
} from '../../../../shared/ssis-studio/graph.ts'
import type { IconId } from '../../../../shared/icons.ts'

export type ControlFlowEditorKind =
  | 'executeSql'
  | 'scriptTask'
  | 'forLoop'
  | 'forEachLoop'
  | 'dataFlowCanvas'
  | 'constraint'
  | 'genericPropertyGrid'

export type DataFlowEditorKind =
  | 'derivedColumn'
  | 'lookup'
  | 'conditionalSplit'
  | 'scriptComponent'
  | 'oleDbSource'
  | 'oleDbDestination'
  | 'flatFileSource'
  | 'flatFileDestination'
  | 'genericPropertyGrid'

export interface SsisEditorRoute<TKind extends string = string> {
  readonly editor: TKind
  readonly title: string
  readonly subtitle: string
  readonly icon: IconId
  readonly isNativeEditor: boolean
}

/** Routes a Control Flow executable (task or container) to its dedicated Calm Pro editor or GenericPropertyGrid fallback. */
export function resolveExecutableEditorRoute(
  exec: Pick<SsisExecutableDto, 'kind' | 'hasDataFlow' | 'creationName' | 'objectName'>,
  options?: { readonly forceModal?: boolean }
): SsisEditorRoute<ControlFlowEditorKind> {
  const item = toolboxItemForKind(exec.kind)

  if ((exec.kind === 'DataFlow' || exec.hasDataFlow) && !options?.forceModal) {
    return {
      editor: 'dataFlowCanvas',
      title: 'Data Flow Designer',
      subtitle: exec.objectName,
      icon: 'ssis-dataflow',
      isNativeEditor: true
    }
  }

  switch (exec.kind) {
    case 'ExecuteSql':
      return {
        editor: 'executeSql',
        title: 'Execute SQL Task Editor',
        subtitle: exec.objectName,
        icon: 'database',
        isNativeEditor: true
      }
    case 'ScriptTask':
      return {
        editor: 'scriptTask',
        title: 'Script Task Editor',
        subtitle: exec.objectName,
        icon: 'ssis-script',
        isNativeEditor: true
      }
    case 'ForLoop':
      return {
        editor: 'forLoop',
        title: 'For Loop Container Editor',
        subtitle: exec.objectName,
        icon: 'agent',
        isNativeEditor: true
      }
    case 'ForEachLoop':
      return {
        editor: 'forEachLoop',
        title: 'Foreach Loop Container Editor',
        subtitle: exec.objectName,
        icon: 'ssis-container',
        isNativeEditor: true
      }
    default:
      return {
        editor: 'genericPropertyGrid',
        title: `${item.label} Properties`,
        subtitle: exec.objectName,
        icon: item.icon,
        isNativeEditor: false
      }
  }
}

/** Routes a Precedence Constraint to the native ConstraintEditor. */
export function resolveConstraintEditorRoute(constraintName?: string): SsisEditorRoute<'constraint'> {
  return {
    editor: 'constraint',
    title: 'Precedence Constraint Editor',
    subtitle: constraintName || 'Precedence Constraint',
    icon: 'ssis-controlflow',
    isNativeEditor: true
  }
}

/** Routes a Data Flow component to its dedicated Calm Pro editor or GenericPropertyGrid fallback. */
export function resolveDataFlowEditorRoute(
  comp: Pick<SsisDataFlowComponentDto, 'kind' | 'role' | 'displayLabel' | 'name'>
): SsisEditorRoute<DataFlowEditorKind> {
  const item = dataFlowToolboxItemForKind(comp.kind, comp.role)

  switch (comp.kind) {
    case 'DerivedColumn':
      return {
        editor: 'derivedColumn',
        title: 'Derived Column Editor',
        subtitle: comp.name,
        icon: 'ssis-expression',
        isNativeEditor: true
      }
    case 'Lookup':
      return {
        editor: 'lookup',
        title: 'Lookup Transform Editor',
        subtitle: comp.name,
        icon: 'plan-filter',
        isNativeEditor: true
      }
    case 'ConditionalSplit':
      return {
        editor: 'conditionalSplit',
        title: 'Conditional Split Editor',
        subtitle: comp.name,
        icon: 'plan-parallel',
        isNativeEditor: true
      }
    case 'ScriptComponent':
      return {
        editor: 'scriptComponent',
        title: 'Script Component Editor',
        subtitle: comp.name,
        icon: 'ssis-script',
        isNativeEditor: true
      }
    case 'OleDbSource':
      return {
        editor: 'oleDbSource',
        title: 'OLE DB Source Editor',
        subtitle: comp.name,
        icon: 'database',
        isNativeEditor: true
      }
    case 'OleDbDestination':
      return {
        editor: 'oleDbDestination',
        title: 'OLE DB Destination Editor',
        subtitle: comp.name,
        icon: 'database',
        isNativeEditor: true
      }
    case 'FlatFileSource':
      return {
        editor: 'flatFileSource',
        title: 'Flat File Source Editor',
        subtitle: comp.name,
        icon: 'table',
        isNativeEditor: true
      }
    case 'FlatFileDestination':
      return {
        editor: 'flatFileDestination',
        title: 'Flat File Destination Editor',
        subtitle: comp.name,
        icon: 'table',
        isNativeEditor: true
      }
    default:
      return {
        editor: 'genericPropertyGrid',
        title: `${comp.displayLabel || item.label} Properties`,
        subtitle: comp.name,
        icon: item.icon,
        isNativeEditor: false
      }
  }
}
