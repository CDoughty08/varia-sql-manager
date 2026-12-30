// Pure Inspector Router mapping SSIS Control Flow executables, Precedence Constraints,
// and Data Flow components to their Calm Pro native React editors or GenericPropertyGrid fallback (PR 3C-1).
// Zero React/DOM imports so Vitest can test every routing path deterministically.

import {
  dataFlowToolboxItemForKind,
  isMergeComponent,
  type SsisDataFlowComponentDto
} from '../../../../shared/ssis-studio/dataflow.ts'
import {
  toolboxItemForKind,
  type SsisExecutableDto
} from '../../../../shared/ssis-studio/graph.ts'
import type { IconId } from '../../../../shared/icons.ts'
import type { SsisPropertyDescriptor } from '../../../../shared/ssis-studio/properties-contracts.ts'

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

/** What each column of a component is for, where the columns can only be chosen in Visual Studio. */
const columnSettingsNotes: Partial<Record<SsisDataFlowComponentDto['kind'], string>> = {
  Sort: 'Sort keys belong to input columns, and this component has none yet. Choose them in Visual Studio; Varia then lists each column here.',
  MergeJoin: 'The join uses the sort keys of its two inputs. Its output columns cannot be chosen here yet: choose them in Visual Studio.',
  Aggregate: 'The columns to group by or aggregate cannot be added here yet. Choose them in Visual Studio; Varia then lists the operation of each column here.',
  UnionAll: 'How the columns of the inputs line up cannot be set here yet: set it in Visual Studio.',
  CopyColumn: 'The columns to copy cannot be chosen here yet: choose them in Visual Studio.'
}

/** What the property grid says when it cannot list settings the item needs; null when it can. */
export function unlistedSettingsNote(item: {
  readonly executable?: SsisExecutableDto
  readonly component?: SsisDataFlowComponentDto
  readonly descriptors: readonly SsisPropertyDescriptor[]
  /** Whether the editor offers the native SSIS editor. */
  readonly nativeEditor?: boolean
}): string | null {
  const { executable, component, descriptors } = item
  if (component) {
    if (resolveDataFlowEditorRoute(component).isNativeEditor) return null
    // The grid never has a column's data type, however many columns there are.
    if (component.kind === 'DataConversion') return 'The columns to convert and their data types cannot be set here yet: set them in Visual Studio.'
    // Nor a component's connection, whether the package has one or not.
    if (component.kind === 'AdoNetSource') return 'The connection and the columns of this source cannot be set here yet: set them in Visual Studio.'
    if (component.kind === 'AdoNetDestination') return 'The connection and the column mappings of this destination cannot be set here yet: set them in Visual Studio.'
    const columnNote = descriptors.some(({ id }) => /^dfCol:(?:in|out)\d+\.\d+:/.test(id)) ? undefined : columnSettingsNotes[isMergeComponent(component) ? 'UnionAll' : component.kind]
    if (columnNote) return columnNote
  }
  if (descriptors.some(({ category }) => category === 'Task Properties' || category === 'Component Properties' || category === 'Input & Output Properties')) return null
  if (executable) {
    if (executable.isContainer || resolveExecutableEditorRoute(executable).isNativeEditor) return null
    const native = item.nativeEditor ? ' The Windows SSIS editor below edits them on Windows.' : ''
    return executable.hasProtectedObjectData
      ? `The settings of this task are encrypted in the package, so only its common properties are listed.${native}`
      : `Only the common properties of this task are listed, not its own settings.${native}`
  }
  if (component) return 'Only the common properties of this component are listed. Settings of its own that the package does not have yet cannot be added here: set them in Visual Studio.'
  return null
}
