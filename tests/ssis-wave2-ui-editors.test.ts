// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisBlueprintInstanceUpdateView, SsisBlueprintPreviewReapplyResult, SsisBlueprintSummaryView } from '../src/shared/ssis-studio/blueprints'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisSemanticDiffResultDto } from '../src/shared/ssis-studio/diff'
import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'
import type { SsisPluginsSnapshot } from '../src/shared/ssis-studio/plugins'
import type { SsisPortabilityReport } from '../src/shared/ssis-studio/portability'
import type { SsisRemoteExtensionInspectResponse, SsisRemoteHostsSnapshot } from '../src/shared/ssis-studio/remote-hosts'
import type { SsisScriptEditorSession } from '../src/shared/ssis-studio/script-lang'
import {
  applyDerivedColumnConfig,
  applyLookupConfig,
  extractScriptComponentConfig,
  parseForEachLoopConfig,
  parseLookupConfig,
  parseScriptTaskConfigResult,
  serializeForEachLoopConfig
} from '../src/shared/ssis-studio/editor-codecs'
import type { SsisLayoutSidecarDto } from '../src/shared/ssis-studio/graph'
import type {
  SsisScriptInspectTargetView,
  SsisSharedScriptIndexEntry
} from '../src/shared/ssis-studio/scripts'
import {
  addExecutableFromToolbox,
  rekeySidecarLayoutsOnRename
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  addDataFlowComponentFromToolbox,
  rekeySidecarScriptsOnComponentRename,
  renameDataFlowComponent,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import {
  resolveDataFlowEditorRoute,
  resolveExecutableEditorRoute
} from '../src/renderer/src/ssis-studio/editors/editor-router'
import ScriptReferencesEditor from '../src/renderer/src/ssis-studio/editors/ScriptReferencesEditor'
import SelectScriptComponentTypeModal from '../src/renderer/src/ssis-studio/editors/SelectScriptComponentTypeModal'
import PromoteSharedScriptModal from '../src/renderer/src/ssis-studio/PromoteSharedScriptModal'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { SsisRemoteHostSection } from '../src/renderer/src/settings/SsisRemoteHostSection'
import BlueprintInstantiateModal from '../src/renderer/src/ssis-studio/BlueprintInstantiateModal'
import BlueprintUpdateModal from '../src/renderer/src/ssis-studio/BlueprintUpdateModal'
import ConnectionManagerEditor from '../src/renderer/src/ssis-studio/ConnectionManagerEditor'
import DataViewerPanel from '../src/renderer/src/ssis-studio/DataViewerPanel'
import { ssisDataViewerAttachSpecSchema, ssisDataViewerExportSchema, type SsisDataViewerExportInput, type SsisDataViewerExportResult } from '../src/shared/ssis-studio/execution'
import DeployModal from '../src/renderer/src/ssis-studio/DeployModal'
import EnvMatrixTab from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import { makeLoadGroupKey, makeServerColumnKey } from '../src/renderer/src/ssis-studio/env-matrix-merge'
import ExpressionEditorModal from '../src/renderer/src/ssis-studio/ExpressionEditorModal'
import ImportSsisdbModal from '../src/renderer/src/ssis-studio/ImportSsisdbModal'
import PluginManagerModal from '../src/renderer/src/ssis-studio/PluginManagerModal'
import PortabilityDrawer from '../src/renderer/src/ssis-studio/PortabilityDrawer'
import RemoteExtensionEditorModal from '../src/renderer/src/ssis-studio/RemoteExtensionEditorModal'
import RemoteHostsModal from '../src/renderer/src/ssis-studio/RemoteHostsModal'
import SaveBlueprintModal from '../src/renderer/src/ssis-studio/SaveBlueprintModal'
import SchemaPropagationDrawer from '../src/renderer/src/ssis-studio/SchemaPropagationDrawer'
import ScriptEditorTab from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import SsisPerfImportModal from '../src/renderer/src/ssis-studio/SsisPerfImportModal'
import { emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import DerivedColumnEditor from '../src/renderer/src/ssis-studio/editors/DerivedColumnEditor'
import FlatFileEditor from '../src/renderer/src/ssis-studio/editors/FlatFileEditor'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import LookupEditor from '../src/renderer/src/ssis-studio/editors/LookupEditor'
import { ForEachLoopEditor } from '../src/renderer/src/ssis-studio/editors/LoopEditors'
import OleDbEditor from '../src/renderer/src/ssis-studio/editors/OleDbEditor'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const activeRoots: Root[] = []

function mount(element: ReturnType<typeof createElement>): { host: HTMLDivElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  activeRoots.push(root)
  act(() => { root.render(element) })
  return { host, root }
}

function setFieldValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

afterEach(() => {
  while (activeRoots.length > 0) {
    const r = activeRoots.pop()!
    act(() => { r.unmount() })
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Wave 2 CSS & Z-index contracts (H-19, M-17, M-30)', () => {
  it('enforces monotonic modal/drawer/overflow/expression z-index hierarchy and valid tokens', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles.css'), 'utf8')
    const zOf = (selector: string): number => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`${escaped}\\s*\\{[^}]*?z-index:\\s*(\\d+)`, 'g')
      let last: number | null = null
      let m: RegExpExecArray | null
      while ((m = re.exec(css)) !== null) last = Number(m[1])
      expect(last, `missing z-index for ${selector}`).not.toBeNull()
      return last!
    }

    const zModal = zOf('.modal-backdrop')
    const zEditor = zOf('.ssis-editor-backdrop')
    const zModalOverflow = zOf('.editor-overflow-widgets.monaco-editor.ssis-modal-overflow-widgets')
    const zMigration = zOf('.ssis-port-migration-backdrop')
    const zExpr = zOf('.ssis-expr-backdrop')
    const zWinForms = zOf('.ssis-winforms-dock')
    const zMenu = zOf('.menu-layer')

    expect(zWinForms).toBeLessThan(zModal)
    expect(zEditor).toBe(zModal)
    expect(zModal).toBeLessThan(zModalOverflow)
    expect(zModalOverflow).toBeLessThan(zMigration)
    expect(zMigration).toBeLessThan(zExpr)
    expect(zExpr).toBeLessThan(zMenu)

    // M-17: .ssis-ext-empty-filter is defined
    expect(css).toContain('.ssis-ext-empty-filter {')
    // M-30: .ssis-port-migration-backdrop uses dialog backdrop token (not widget-shadow)
    const migBlock = css.match(/\.ssis-port-migration-backdrop\s*\{[^}]*\}/)?.[0] ?? ''
    expect(migBlock).toContain('var(--varia-dialog-backdropBackground)')
    expect(migBlock).not.toContain('var(--varia-widget-shadow)')
  })
})

describe('Wave 2 codecs & component editors (H-20, H-21, H-22, H-27, M-28, M-29, L-06)', () => {
  it('H-20: classifies SMO and ADOSchemaRowset Foreach enumerators as Custom and preserves ObjectData verbatim', () => {
    const smoXml = `<DTS:ForEachEnumerator xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:CreationName="Microsoft.ForEachSMOEnumerator" DTS:ObjectName="SMO Enum">
      <DTS:ObjectData>
        <FEESMO EnumURN="Server/Database" />
      </DTS:ObjectData>
    </DTS:ForEachEnumerator>`
    const parsedSmo = parseForEachLoopConfig(smoXml)
    expect(parsedSmo.enumeratorKind).toBe('Custom')
    const roundTrippedSmo = serializeForEachLoopConfig(parsedSmo)
    expect(roundTrippedSmo).toContain('FEESMO')
    expect(roundTrippedSmo).not.toContain('ForEachFileEnumeratorProperties')

    const schemaXml = `<DTS:ForEachEnumerator xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:CreationName="Microsoft.ForEachADOSchemaRowsetEnumerator" DTS:ObjectName="Schema Enum">
      <DTS:ObjectData>
        <FEEADOSchema Schema="{c8b52229}" />
      </DTS:ObjectData>
    </DTS:ForEachEnumerator>`
    const parsedSchema = parseForEachLoopConfig(schemaXml)
    expect(parsedSchema.enumeratorKind).toBe('Custom')
    const roundTrippedSchema = serializeForEachLoopConfig(parsedSchema)
    expect(roundTrippedSchema).toContain('FEEADOSchema')
    expect(roundTrippedSchema).not.toContain('<FEEADO ')
  })

  it('H-21 & M-29: DerivedColumnEditor clears lineageId on Replace->Add, allows 8000 length for str, and preserves unknown SSIS types', () => {
    const comp: SsisDataFlowComponentDto = {
      id: 'dc-1',
      refId: 'Package\\DF\\DC',
      name: 'DC',
      componentClassId: 'Microsoft.DerivedColumn',
      role: 'Transform',
      kind: 'DerivedColumn',
      displayLabel: 'Derived Column',
      inputs: [],
      outputs: [],
      columns: [],
      properties: [],
      connections: [],
      inputDetails: [{
        id: 'dc-in',
        refId: 'Package\\DF\\DC.Inputs[Derived Column Input]',
        name: 'Derived Column Input',
        inputColumns: [{
          refId: 'in-col-1',
          name: 'ExistingCol',
          lineageId: 'Package\\DF\\Src.Outputs[Out].Columns[ExistingCol]',
          cachedName: 'ExistingCol',
          dataType: 'dbTime2',
          usageType: 'readWrite',
          properties: [{ name: 'Expression', value: '[ExistingCol]' }]
        }],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'dc-out',
        refId: 'Package\\DF\\DC.Outputs[Derived Column Output]',
        name: 'Derived Column Output',
        isErrorOut: false,
        outputColumns: [{
          refId: 'out-col-1',
          name: 'CustomTime',
          lineageId: 'Package\\DF\\DC.Outputs[Out].Columns[CustomTime]',
          dataType: 'dbTime2',
          scale: 7,
          properties: [{ name: 'Expression', value: 'GETDATE()' }]
        }],
        externalMetadataColumns: []
      }]
    }

    // M-29: unknown type dbTime2 stays selected in DerivedColumnEditor
    const onApply = vi.fn()
    const { host } = mount(createElement(DerivedColumnEditor, {
      component: comp,
      packageId: 'pkg-1',
      upstreamColumns: [{
        name: 'ExistingCol',
        lineageId: 'Package\\DF\\Src.Outputs[Out].Columns[ExistingCol]',
        dataType: 'wstr'
      } as never],
      onApply,
      onCancel: vi.fn()
    }))
    const selects = [...host.querySelectorAll<HTMLSelectElement>('select')]
    const typeSelect = selects.find(s => s.value === 'dbTime2')
    expect(typeSelect).toBeDefined()

    // H-21: codec refuses to propagate upstream lineageId onto newly added output columns
    const applied = applyDerivedColumnConfig(comp, {
      name: 'DC',
      description: '',
      entries: [{
        id: 'r1',
        name: 'NewCol',
        action: 'add',
        lineageId: 'Package\\DF\\Src.Outputs[Out].Columns[ExistingCol]',
        expression: '"abc"',
        dataType: 'str',
        length: 6000,
        codePage: 1252,
        errorRowDisposition: 'FailComponent',
        truncationRowDisposition: 'FailComponent'
      }]
    })
    const outCol = applied.outputDetails?.[0]?.outputColumns?.[0]
    expect(outCol?.lineageId).not.toBe('Package\\DF\\Src.Outputs[Out].Columns[ExistingCol]')
    expect(outCol?.length).toBe(6000)
  })

  it('reads the native Lookup match output and leaves an unchanged Lookup intact on Apply Changes', () => {
    const comp: SsisDataFlowComponentDto = {
      id: 'lookup', refId: 'lookup', name: 'Lookup Region', componentClassId: 'Microsoft.Lookup',
      role: 'Transform', kind: 'Lookup', displayLabel: 'Lookup', inputs: [], outputs: [], columns: [],
      properties: [{ name: 'NoMatchBehavior', value: '0' }, { name: 'SqlCommand', value: 'SELECT  * FROM Region;' }],
      inputDetails: [{ id: 'in', name: 'Lookup Input', inputColumns: [], externalMetadataColumns: [] }],
      outputDetails: [
        { id: 'miss', name: 'Lookup No Match Output', isErrorOut: false, outputColumns: [], externalMetadataColumns: [] },
        { id: 'err', name: 'Lookup Error Output', isErrorOut: true, outputColumns: [], externalMetadataColumns: [] },
        { id: 'match', name: 'Lookup Match Output', isErrorOut: false, errorRowDisposition: 'IgnoreFailure',
          outputColumns: [{ name: 'Region', lineageId: '102', errorRowDisposition: 'FailComponent' }], externalMetadataColumns: [] }
      ]
    }
    const onApply = vi.fn()
    const { host } = mount(createElement(LookupEditor, {
      component: comp, connections: [], upstreamColumns: [], onApply, onCancel: vi.fn()
    }))
    const behavior = host.querySelector<HTMLSelectElement>('[aria-label="No-Match Behavior"]')!
    const apply = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Apply Changes'))!
    expect(behavior.value).toBe('IgnoreFailure')
    act(() => { apply.click() })
    expect(onApply.mock.calls[0]?.[0]).toBe(comp)
    act(() => { setFieldValue(behavior, 'RedirectRowsToErrorOutput') })
    act(() => { apply.click() })
    const edited = onApply.mock.calls[1]?.[0] as SsisDataFlowComponentDto
    expect(edited.inputDetails).toEqual(comp.inputDetails)
    expect(edited.outputDetails).toEqual(comp.outputDetails!.map(o => o.id === 'match' ? { ...o, errorRowDisposition: 'RedirectRow' } : o))
    expect(edited.properties).toEqual(comp.properties)
    expect(parseLookupConfig(edited).noMatchBehavior).toBe('RedirectRowsToErrorOutput')
  })

  it('H-22 & M-29: Lookup preserves pass-through input columns, strips invalid facets on type change, clears RedirectRow on FailComponent, and updates comp.columns', () => {
    const comp: SsisDataFlowComponentDto = {
      id: 'lkp-1',
      refId: 'Package\\DF\\Lkp',
      name: 'Lookup',
      componentClassId: 'Microsoft.Lookup',
      role: 'Transform',
      kind: 'Lookup',
      displayLabel: 'Lookup',
      inputs: [],
      outputs: [],
      columns: [],
      properties: [{ name: 'NoMatchBehavior', value: '0' }],
      connections: [],
      inputDetails: [{
        id: 'lkp-in',
        refId: 'Package\\DF\\Lkp.Inputs[Lookup Input]',
        name: 'Lookup Input',
        errorRowDisposition: 'RedirectRow',
        inputColumns: [
          { refId: 'ic1', name: 'KeyId', lineageId: 'Src.KeyId', cachedName: 'KeyId', dataType: 'i4', usageType: 'readOnly', properties: [{ name: 'JoinToReferenceColumn', value: 'Id' }] },
          { refId: 'ic2', name: 'PassThroughNote', lineageId: 'Src.Note', cachedName: 'PassThroughNote', dataType: 'wstr', usageType: 'readOnly', properties: [] }
        ],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'lkp-match',
        refId: 'Package\\DF\\Lkp.Outputs[Lookup Match Output]',
        name: 'Lookup Match Output',
        isErrorOut: false,
        outputColumns: [{
          refId: 'oc1',
          name: 'RefText',
          lineageId: 'Lkp.RefText',
          dataType: 'str',
          length: 50,
          codePage: 1252,
          properties: [{ name: 'CopyFromReferenceColumn', value: 'RefText' }]
        }],
        externalMetadataColumns: []
      }]
    }

    const parsed = parseLookupConfig(comp)
    expect(parsed.noMatchBehavior).toBe('RedirectRowsToErrorOutput')

    const applied = applyLookupConfig(comp, {
      ...parsed,
      noMatchBehavior: 'FailComponent',
      outputs: [{
        ...parsed.outputs[0]!,
        dataType: 'i4'
      }]
    })
    // Pass-through input column preserved
    expect(applied.inputDetails?.[0]?.inputColumns.some(c => c.lineageId === 'Src.Note')).toBe(true)
    // RedirectRow cleared on FailComponent
    expect(applied.inputDetails?.[0]?.errorRowDisposition).toBeUndefined()
    expect(applied.outputDetails?.[0]?.errorRowDisposition).toBe('FailComponent')
    // Invalid string facets stripped when switching str -> i4
    const updatedOut = applied.outputDetails?.[0]?.outputColumns[0]
    expect(updatedOut?.dataType).toBe('i4')
    expect(updatedOut?.length).toBeUndefined()
    expect(updatedOut?.codePage).toBeUndefined()
    // comp.columns synchronized
    expect(applied.columns.some(c => c.name === 'RefText' && c.dataType === 'i4')).toBe(true)

    // M-29: LookupEditor keeps unknown type cy visible
    const cyComp: SsisDataFlowComponentDto = {
      ...comp,
      outputDetails: [{
        id: 'lkp-match',
        refId: 'Package\\DF\\Lkp.Outputs[Lookup Match Output]',
        name: 'Lookup Match Output',
        isErrorOut: false,
        outputColumns: [{ refId: 'oc-cy', name: 'Price', lineageId: 'Lkp.Price', dataType: 'cy', properties: [{ name: 'CopyFromReferenceColumn', value: 'Price' }] }],
        externalMetadataColumns: []
      }]
    }
    const { host } = mount(createElement(LookupEditor, {
      component: cyComp,
      connections: [],
      upstreamColumns: [],
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))
    const colsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Columns'))
    if (colsTab) act(() => { colsTab.click() })
    expect([...host.querySelectorAll<HTMLSelectElement>('select')].some(s => s.value === 'cy')).toBe(true)
  })

  it('H-27: OleDbEditor and FlatFileEditor preserve canonical lineageId when upstreamColumns is empty', () => {
    const canonicalLid = 'Package\\DF\\Src.Outputs[Out].Columns[CustomerId]'
    const oleComp: SsisDataFlowComponentDto = {
      id: 'dest-1',
      refId: 'Package\\DF\\Dest',
      name: 'Dest',
      componentClassId: 'Microsoft.OLEDBDestination',
      role: 'Destination',
      kind: 'OleDbDestination',
      displayLabel: 'OLE DB Destination',
      inputs: [],
      outputs: [],
      columns: [],
      properties: [],
      connections: [],
      inputDetails: [{
        id: 'dest-in',
        refId: 'Package\\DF\\Dest.Inputs[OLE DB Destination Input]',
        name: 'OLE DB Destination Input',
        inputColumns: [{ refId: 'ic-cust', name: 'CustomerId', lineageId: canonicalLid, cachedName: 'CustomerId', externalMetadataColumnId: 'ext-1', properties: [] }],
        externalMetadataColumns: [{ id: 'ext-1', refId: 'ext-1', name: 'CustomerId', dataType: 'i4' }]
      }]
    }
    const onOleApply = vi.fn()
    const oleMount = mount(createElement(OleDbEditor, {
      component: oleComp,
      connections: [],
      upstreamColumns: [],
      onApply: onOleApply,
      onCancel: vi.fn()
    }))
    const oleMapTab = [...oleMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Mappings'))
    if (oleMapTab) act(() => { oleMapTab.click() })
    const oleInput = oleMount.host.querySelector<HTMLInputElement>('input[value="CustomerId"]')!
    expect(oleInput).not.toBeNull()
    act(() => { setFieldValue(oleInput, 'CustomerIdRenamed') })
    const oleApplyBtn = [...oleMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply'))!
    act(() => { oleApplyBtn.click() })
    const lastOle = onOleApply.mock.calls.at(-1)?.[0] as SsisDataFlowComponentDto
    expect(lastOle.inputDetails?.[0]?.inputColumns[0]?.lineageId).toBe(canonicalLid)

    const ffComp: SsisDataFlowComponentDto = {
      ...oleComp,
      id: 'ff-1',
      componentClassId: 'Microsoft.FlatFileDestination',
      kind: 'FlatFileDestination',
      displayLabel: 'Flat File Destination'
    }
    const onFfApply = vi.fn()
    const ffMount = mount(createElement(FlatFileEditor, {
      component: ffComp,
      connections: [],
      upstreamColumns: [],
      onApply: onFfApply,
      onCancel: vi.fn()
    }))
    const ffMapTab = [...ffMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Mappings'))
    if (ffMapTab) act(() => { ffMapTab.click() })
    const ffInput = ffMount.host.querySelector<HTMLInputElement>('input[value="CustomerId"]')!
    act(() => { setFieldValue(ffInput, 'CustomerIdEdited') })
    const ffApplyBtn = [...ffMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply'))!
    act(() => { ffApplyBtn.click() })
    const lastFf = onFfApply.mock.calls.at(-1)?.[0] as SsisDataFlowComponentDto
    expect(lastFf.inputDetails?.[0]?.inputColumns[0]?.lineageId).toBe(canonicalLid)
  })

  it('L-06 & M-28: ForEachLoopEditor skips dirty on unmodified blur, GenericExecutableGrid rejects case-duplicate DTS attributes, and SsisEditorModal confirms WinForms switch when dirty', () => {
    const feExec: SsisExecutableDto = {
      id: 'fe-1',
      dtsId: '{fe}',
      refId: 'Package\\FE',
      objectName: 'FE',
      creationName: 'STOCK:FOREACHLOOP',
      kind: 'ForEachLoop',
      isContainer: true,
      hasDataFlow: false,
      disabled: false,
      delayValidation: false,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      dataFlowComponentCount: 0,
      forEachXml: `<DTS:ForEachEnumerator xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:CreationName="Microsoft.ForEachFileEnumerator" DTS:ObjectName="File Enum">
        <DTS:ObjectData><ForEachFileEnumeratorProperties><FEFEProperty Folder="C:\\data" /><FEFEProperty FileSpec="*.csv" /></ForEachFileEnumeratorProperties></DTS:ObjectData>
        <DTS:ForEachVariableMappings><DTS:ForEachVariableMapping DTS:VariableName="User::FilePath" DTS:ValueIndex="0" /></DTS:ForEachVariableMappings>
      </DTS:ForEachEnumerator>`
    }
    const onFeApply = vi.fn()
    const onFeDirty = vi.fn()
    const feMount = mount(createElement(ForEachLoopEditor, { executable: feExec, packageId: 'pkg-1', onApply: onFeApply, onCancel: vi.fn(), onDirtyChange: onFeDirty }))
    const vmTab = [...feMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Variable'))
    if (vmTab) act(() => { vmTab.click() })
    const idxInput = feMount.host.querySelector<HTMLInputElement>('input[aria-label*="Index"], input[type="number"]')
    if (idxInput) {
      act(() => { idxInput.dispatchEvent(new FocusEvent('blur', { bubbles: true })) })
    }
    expect(onFeApply).not.toHaveBeenCalled()
    expect(onFeDirty).not.toHaveBeenCalled()

    // GenericPropertyGrid rejects case-duplicate DTS attribute
    const onGridApply = vi.fn()
    const gridMount = mount(createElement(GenericPropertyGrid, {
      kind: 'executable',
      executable: { ...feExec, attributes: { 'DTS:CustomTag': '1' } },
      onApply: onGridApply,
      onCancel: vi.fn()
    } as never))
    const nameInput = gridMount.host.querySelector<HTMLInputElement>('input[placeholder*="Attribute name"], input[placeholder*="DTS:"]')!
    const addBtn = [...gridMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add'))!
    act(() => { setFieldValue(nameInput, 'customtag') })
    act(() => { addBtn.click() })
    expect(onGridApply).not.toHaveBeenCalled()
    expect(gridMount.host.querySelector('[role="alert"]')?.textContent).toMatch(/already exists/i)

    // SsisEditorModal confirms WinForms switch when dirty
    const onOpenWinForms = vi.fn()
    const modalMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: { ...feExec, isContainer: false, kind: 'Other' }, forceGeneric: true, onApply: vi.fn() },
      projectId: 'p1',
      packageId: 'pkg-1',
      connections: [],
      onClose: vi.fn(),
      onOpenWinForms
    }))
    const nameField = modalMount.host.querySelector<HTMLInputElement>('input[type="text"]')!
    act(() => { setFieldValue(nameField, 'FE_Edited') })
    const wfBtn = [...modalMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Windows SSIS Editor'))!
    act(() => { wfBtn.click() })
    expect(onOpenWinForms).not.toHaveBeenCalled()
    expect(modalMount.host.querySelector('.dialog-footer.is-confirming[role="alert"]')).not.toBeNull()
    const confirmWf = [...modalMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Discard & Open'))!
    act(() => { confirmWf.click() })
    expect(onOpenWinForms).toHaveBeenCalledTimes(1)
  })
})

describe('Wave 2 Modals, Drawers & Views (C-05, C-06, H-07, H-23..H-29, M-06, M-16..M-31, L-02..L-05)', () => {
  it('C-06: SsisPerfImportModal renders inside standard modal-backdrop + connection-modal framing', () => {
    const { host } = mount(createElement(SsisPerfImportModal, {
      open: true,
      packageId: 'pkg-1',
      packageName: 'Orders.dtsx',
      connections: [],
      onListCatalog: vi.fn(async () => []),
      onListRuns: vi.fn(async () => ({ catalogAvailable: true, runs: [], truncated: false })),
      onLoadRun: vi.fn(async () => ({}) as never),
      onImported: vi.fn(),
      onClose: vi.fn()
    }))
    expect(host.querySelector('.modal-backdrop')).not.toBeNull()
    expect(host.querySelector('.connection-modal.ssis-modal.ssis-perf-import-modal')).not.toBeNull()
    expect(host.querySelector('.connection-scroll.ssis-modal-body')).not.toBeNull()
    expect(host.querySelector('.connection-footer.dialog-footer')).not.toBeNull()
  })

  it('H-23: ConnectionManagerEditor omits Encrypt/TrustServerCertificate/Connect Timeout when absent on existing OLE DB connection', async () => {
    const existing: SsisConnectionManagerView = {
      id: 'cm-oracle',
      dtsId: '{cm-1}',
      projectId: 'p1',
      projectName: 'Proj1',
      name: 'OracleLegacy',
      creationName: 'OLEDB',
      kind: 'oledb',
      scope: 'project',
      delayValidation: false,
      retainSameConnection: false,
      secretSlotOwnerId: 'proj:cm-oracle',
      sanitizedConnectionString: 'Data Source=ORCL;Provider=OraOLEDB.Oracle;User ID=etl;',
      isSqlServerTarget: false,
      hasPassword: false,
      propertyExpressions: [],
      parsedFields: {
        provider: 'OraOLEDB.Oracle',
        server: 'ORCL',
        userId: 'etl',
        integratedSecurity: false
      }
    }
    const onSave = vi.fn(async (_input: unknown) => {})
    const { host } = mount(createElement(ConnectionManagerEditor, {
      project: {
        id: 'p1',
        name: 'Proj1',
        relativePath: 'Proj1.dtproj',
        state: 'loaded',
        startup: true,
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'DontSaveSensitive',
        deploymentModel: 'Project',
        packages: [],
        parameters: [],
        connections: []
      } as never,
      isStandalone: false,
      trusted: true,
      mode: 'edit',
      initialConnection: existing,
      onSave: onSave as never,
      onTest: vi.fn(async () => ({ ok: true, status: 'succeeded' as const, engine: 'sqlclient' as const, elapsedMs: 1, message: 'ok' })),
      onClose: vi.fn()
    }))
    const form = host.querySelector<HTMLFormElement>('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    const saved = onSave.mock.calls[0]![0] as { fields?: { encrypt?: boolean; trustServerCertificate?: boolean; timeoutSeconds?: number } }
    expect(saved.fields?.encrypt).toBeUndefined()
    expect(saved.fields?.trustServerCertificate).toBeUndefined()
    expect(saved.fields?.timeoutSeconds).toBeUndefined()
  })

  it('H-24 & M-19: DeployModal preserves in-flight deploy phase on connection updates and clears stale deployResult on target change', async () => {
    let resolveDeploy: ((val: unknown) => void) | null = null
    const onListCatalog = vi.fn(async () => ({
      server: 'srv1',
      catalogAvailable: true,
      folders: [{ folderId: 1, name: 'FolderA', projects: [{ projectId: 1, name: 'Proj1', folderName: 'FolderA', deployedLsn: 10 }] }],
      windowsAuthBlocked: false
    }))
    const onDeploy = vi.fn(() => new Promise<unknown>(res => { resolveDeploy = res }))
    const makeConn = (id: string, server: string) => ({
      id,
      server,
      database: 'SSISDB',
      displayName: server,
      status: 'connected' as const,
      options: { provider: 'mssql' as const, server, authentication: 'windows' as const }
    })
    const conn1 = makeConn('c1', 'SQL-A')
    const conn2 = makeConn('c2', 'SQL-B')
    const baseProps = {
      projects: [{
        id: 'p1',
        name: 'Proj1',
        relativePath: 'Proj1.dtproj',
        state: 'loaded' as const,
        startup: true,
        trusted: true,
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'DontSaveSensitive',
        deploymentModel: 'Project' as const,
        packages: [],
        parameters: [],
        connections: []
      }],
      connections: [conn1],
      onTrustWorkspace: vi.fn(async () => {}),
      onListCatalog,
      onBuild: vi.fn(),
      onDiff: vi.fn(),
      onDeploy,
      onCancelRequest: vi.fn(async () => {}),
      onClose: vi.fn()
    }
    const { host, root } = mount(createElement(DeployModal, baseProps as never))
    await act(async () => { await Promise.resolve() })
    expect(onListCatalog).toHaveBeenCalledTimes(1)

    // Start deploy (stays in flight)
    const deployBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Deploy Only'))!
    act(() => { deployBtn.click() })
    expect(onDeploy).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.ssis-deploy-progress .codicon-modifier-spin')).not.toBeNull()

    // Background connection list update while deploy is in flight must NOT call onListCatalog or reset phase!
    act(() => { root.render(createElement(DeployModal, { ...baseProps, connections: [conn1, conn2] } as never)) })
    expect(onListCatalog).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.ssis-deploy-progress')).not.toBeNull()

    // Finish deploy, then switch server -> stale deployResult banner clears (M-19)
    await act(async () => {
      resolveDeploy!({ ok: true, folderName: 'FolderA', projectName: 'Proj1', operationId: 99, projectVersionLsn: 11, warnings: [], tierBScripts: [] })
      await Promise.resolve()
    })
    expect(host.textContent).toContain('Deployed')
    const serverSelect = host.querySelector<HTMLSelectElement>('select[aria-label*="Target SQL Server"]') ?? host.querySelector<HTMLSelectElement>('select')!
    act(() => { setFieldValue(serverSelect, 'c2') })
    expect(host.textContent).not.toContain('LSN 11')
  })

  it('H-25, M-20, M-28: ExpressionEditorModal forwards request.variables, clears stale output/errors, fixes listbox ARIA, and guards dirty close', async () => {
    const evaluate = vi.fn(async (_input: { overrides?: Record<string, unknown> }) => ({
      valid: true,
      resultValue: '42',
      resultText: '42',
      resultType: 'DT_I4',
      isNull: false,
      tokens: [],
      referencedVariables: [],
      diagnostics: []
    }))
    const onCancel = vi.fn()
    const { host } = mount(createElement(ExpressionEditorModal, {
      request: {
        projectId: 'p1',
        targetLabel: 'Derived Column',
        propertyName: 'Expression',
        initialExpression: '[Amount] * 2',
        variables: [{ name: 'Amount', scope: 'Column', dataType: 'DT_I4', valuePreview: '21' }]
      },
      evaluate: evaluate as never,
      onApply: vi.fn(),
      onCancel
    }))
    await act(async () => { await new Promise(r => setTimeout(r, 260)) })
    expect(evaluate).toHaveBeenCalled()
    expect(evaluate.mock.calls[0]![0].overrides).toEqual(expect.objectContaining({
      '[Amount]': expect.objectContaining({ dataType: 'DT_I4', value: '21' })
    }))

    // M-20: listbox children have role="option"
    const listbox = host.querySelector('[role="listbox"]')!
    expect(listbox.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)

    // M-28: dirty close prompts confirmation
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    act(() => { setFieldValue(textarea, '[Amount] * 3') })
    const cancelBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Cancel')!
    act(() => { cancelBtn.click() })
    expect(onCancel).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).not.toBeNull()
  })

  it('H-26: ScriptEditorTab tracks dirty/save on varia.script.json, preserves Bindings drafts on toggle, enables contextmenu & editorOptions', async () => {
    const models = new Map<string, { value: string; listeners: (() => void)[]; uri: { toString(): string } }>()
    let createdOpts: Record<string, unknown> | undefined
    const bindEditor = vi.fn(() => ({ dispose: vi.fn() }))
    const fakeWorkbench = {
      monaco: {
        MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
        KeyCode: { F12: 70, KeyS: 49 },
        KeyMod: { CtrlCmd: 2048 },
        CompletionItemKind: { Method: 0, Property: 9, Field: 3, Constant: 14, Event: 10, Variable: 4, Module: 8, Interface: 7, Enum: 15, Struct: 6, Class: 5, Keyword: 17, Text: 18 },
        Uri: { parse: (s: string) => ({ toString: () => s }) },
        editor: {
          getModel: (uri: { toString(): string }) => models.get(uri.toString()) ?? null,
          createModel: (val: string, _lang: string, uri: { toString(): string }) => {
            const entry = { value: val, listeners: [] as (() => void)[], uri }
            const model = {
              uri,
              getValue: () => entry.value,
              setValue: (v: string) => { entry.value = v; entry.listeners.forEach(fn => fn()) },
              updateOptions: vi.fn(),
              isDisposed: () => false,
              dispose: vi.fn(),
              onDidChangeContent: (cb: () => void) => { entry.listeners.push(cb); return { dispose: () => {} } },
              getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 })
            }
            models.set(uri.toString(), model as never)
            return model
          },
          setModelMarkers: vi.fn(),
          create: (_el: HTMLElement, opts: Record<string, unknown>) => {
            createdOpts = opts
            return {
              getModel: () => opts.model,
              setModel: vi.fn(),
              getDomNode: () => { const d = document.createElement('div'); d.className = 'monaco-editor vs-dark'; return d },
              updateOptions: vi.fn(),
              getPosition: () => ({ lineNumber: 1, column: 1 }),
              setPosition: vi.fn(),
              revealPositionInCenter: vi.fn(),
              focus: vi.fn(),
              onDidChangeCursorPosition: () => ({ dispose: () => {} }),
              addAction: () => ({ dispose: () => {} }),
              dispose: vi.fn()
            }
          }
        },
        languages: {
          registerCompletionItemProvider: () => ({ dispose: () => {} }),
          registerHoverProvider: () => ({ dispose: () => {} })
        }
      },
      editorOptions: { monacoOptions: () => ({ fontSize: 15 }), bindEditor },
      ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })) }
    }
    const updateScriptDocument = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', version: 2, fileCount: 2 } }))
    const saveScriptFile = vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } }))
    const session: SsisScriptEditorSession = {
      sessionId: 's1',
      projectId: 'p1',
      packageName: 'Pkg.dtsx',
      scriptName: 'MyScript',
      kind: 'scriptTask',
      tier: 'tierA',
      targetServerVersion: 'SQLServer2022',
      sourcePath: 'scripts/MyScript',
      trusted: true,
      version: 1,
      files: [
        { projectId: 'primary', projectName: 'MyScript', isSharedLibrary: false, relativePath: 'ScriptMain.cs', displayPath: 'ScriptMain.cs', content: 'class A {}', readOnly: false, language: 'csharp' },
        { projectId: 'primary', projectName: 'MyScript', isSharedLibrary: false, relativePath: 'varia.script.json', displayPath: 'varia.script.json', content: '{"tier":"tierA"}', readOnly: false, language: 'json' }
      ],
      sharedLibraries: [],
      referenceCount: 1,
      referenceNames: []
    }
    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: fakeWorkbench as never,
      children: createElement(ScriptEditorTab, {
        session,
        api: {
          updateScriptDocument,
          saveScriptFile,
          scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', version: 1, items: [], truncated: false } })),
          scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', version: 1, items: [], isIncomplete: false } })),
          scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
          scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
          buildScriptTierA: vi.fn(),
          buildScriptTierB: vi.fn(),
          setScriptTier: vi.fn(),
          closeScriptSession: vi.fn(),
          scanScriptContract: vi.fn(),
          updateScriptBindings: vi.fn(),
          detachSharedScript: vi.fn()
        } as never,
        initialContractScan: {
          isShared: false,
          bindingHash: 'h1',
          contract: { inputs: [{ name: 'Region', clrType: 'string', required: true }], outputs: [], inputColumns: [], outputColumns: [] },
          variableBindings: {},
          inputColumnBindings: {},
          outputColumnBindings: {},
          diagnostics: [],
          availableVariables: ['User::Region'],
          availableInputColumns: [],
          availableOutputColumns: []
        } as never
      })
    }))

    expect(createdOpts?.contextmenu).toBe(true)
    expect(bindEditor).toHaveBeenCalledTimes(1)
    expect((createdOpts?.overflowWidgetsDomNode as HTMLElement).className).toContain('vs-dark')

    // Switch to varia.script.json and edit -> Save enables without Roslyn updateScriptDocument
    const jsonTab = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('varia.script.json'))!
    act(() => { jsonTab.click() })
    const jsonModel = [...models.entries()].find(([k]) => k.includes('varia.script.json'))![1] as unknown as { setValue(v: string): void }
    act(() => { jsonModel.setValue('{"tier":"tierB"}') })
    const saveBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Save*'))!
    expect(saveBtn.disabled).toBe(false)
    await act(async () => { saveBtn.click() })
    expect(saveScriptFile).toHaveBeenCalledWith(expect.objectContaining({ relativePath: 'varia.script.json', content: '{"tier":"tierB"}' }))
    expect(updateScriptDocument).not.toHaveBeenCalled()

    // Bindings toggle keeps draft alive without unmounting
    const bindInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind Input Variable Region"]')!
    act(() => { setFieldValue(bindInput, 'User::DraftRegion') })
    const bindingsBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Bindings')!
    act(() => { bindingsBtn.click() })
    act(() => { bindingsBtn.click() })
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Bind Input Variable Region"]')?.value).toBe('User::DraftRegion')
  })

  it('H-28 & M-30: PortabilityDrawer resets migrationApplying on close, renders openPlugins on cards, and disables verdict CTA when !onOpenPlugins', async () => {
    const report: SsisPortabilityReport = {
      scope: 'solution',
      targetPlatform: 'linux',
      scannedAtUtc: new Date().toISOString(),
      targetVerdict: {
        tier: 'partiallyPortable',
        headline: 'Needs remediation',
        explanation: 'Install plugin or migrate script.',
        blockers: [],
        warnings: [],
        infoNotes: [],
        recommendedActions: [
          { kind: 'migrateTierB', label: 'Migrate Scripts to Tier B', description: 'Migrate', scriptSourcePath: 'scripts/S' },
          { kind: 'openPlugins', label: 'Open Plugins', description: 'Plugins' }
        ]
      },
      summary: {
        totalFindings: 1,
        blockers: 0,
        warnings: 1,
        info: 0,
        autoMigratableScripts: 1,
        packagesScanned: 1,
        scriptProjectsScanned: 1,
        hybridEligible: false,
        hybridBlockedReasons: []
      } as never,
      findings: [{
        id: 'f1',
        ruleCode: 'PORT009',
        severity: 'warning',
        category: 'extension',
        tier: 'missingDependency',
        title: 'Custom extension',
        nodeName: 'BigQueryTask',
        message: 'Install plugin',
        remediation: { kind: 'openPlugins', label: 'Manage Plugins', description: 'Open plugins' }
      }]
    } as never
    const onApply = vi.fn(() => new Promise<never>(() => {}))
    const mockPreview = {
      scriptName: 'S',
      sourcePath: 'scripts/S',
      canApply: true,
      blockers: [],
      warnings: [],
      changes: ['Convert Dts.Variables'],
      files: [{ relativePath: 'ScriptMain.cs', originalContent: 'old', migratedContent: 'new', changed: true }]
    }
    const { host, root } = mount(createElement(PortabilityDrawer, {
      open: true,
      projectId: 'p1',
      workspaceTrusted: true,
      report,
      onClose: vi.fn(),
      onRefresh: vi.fn(),
      onPreviewTierBMigration: vi.fn(async () => mockPreview),
      onApplyTierBMigration: onApply
    } as never))

    // M-30: verdict openPlugins button disabled when !onOpenPlugins
    const verdictPluginsBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Plugins'))!
    expect(verdictPluginsBtn.disabled).toBe(true)

    // M-30: finding card renders openPlugins button when onOpenPlugins provided
    const onOpenPlugins = vi.fn()
    act(() => {
      root.render(createElement(PortabilityDrawer, {
        open: true,
        projectId: 'p1',
        workspaceTrusted: true,
        report,
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onOpenPlugins,
        onPreviewTierBMigration: vi.fn(async () => mockPreview),
        onApplyTierBMigration: onApply
      } as never))
    })
    const cardPluginsBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-port-open-plugins-btn"]')!
    expect(cardPluginsBtn).not.toBeNull()
    act(() => { cardPluginsBtn.click() })
    expect(onOpenPlugins).toHaveBeenCalledTimes(1)

    // H-28: start migration apply, close drawer while in flight, reopen -> not deadlocked
    const migrateBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Migrate Scripts to Tier B'))!
    await act(async () => { migrateBtn.click(); await Promise.resolve() })
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply Migration'))
    if (applyBtn) {
      act(() => { applyBtn.click() })
      act(() => { root.render(createElement(PortabilityDrawer, { open: false, report, onClose: vi.fn(), onRefresh: vi.fn() } as never)) })
      act(() => { root.render(createElement(PortabilityDrawer, { open: true, report, onClose: vi.fn(), onRefresh: vi.fn() } as never)) })
      const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="Close"]')!
      expect(closeBtn.disabled).toBe(false)
    }
  })

  it('H-29 & M-24: SemanticDiffView defaults Data-Flow-only diffs, resets filter across modes, reconciles baseRef change, and fixes badge tones', async () => {
    const dfOnlyResult: SsisSemanticDiffResultDto = {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      codeDocument: null,
      relativePath: 'Pkg.dtsx',
      beforeLabel: 'HEAD',
      afterLabel: 'Working Tree',
      addedCount: 0,
      modifiedCount: 1,
      removedCount: 1,
      hintsLoaded: false,
      wasEncrypted: false,
      controlFlowCanvas: null,
      dataFlowCanvases: [{
        taskId: 'df-1',
        taskName: 'Load Customers',
        components: [],
        paths: [],
        overlays: { c1: 'modified' }
      }],
      items: [
        { id: 'i-mod', category: 'dataFlowComponent', changeKind: 'modified', name: 'Derived Col', objectType: 'DerivedColumn', parentId: null, canvasNodeId: 'c1', dataFlowTaskId: 'df-1', summary: '', properties: [] },
        { id: 'i-rem', category: 'dataFlowComponent', changeKind: 'removed', name: 'Old Comp', objectType: 'Lookup', parentId: null, canvasNodeId: 'c2', dataFlowTaskId: 'df-1', summary: '', properties: [] }
      ]
    }
    const onGetContext = vi.fn(async (input?: { baseRef?: string }) => ({
      trusted: true,
      isGitRepo: true,
      gitAvailable: true,
      ghAvailable: false,
      remotes: [],
      currentBranch: 'main',
      refs: [{ name: 'refs/heads/main', shortName: 'main', kind: 'branch' as const, sha: '1111111' }, { name: 'refs/heads/dev', shortName: 'dev', kind: 'branch' as const, sha: '2222222' }],
      changedFiles: input?.baseRef === 'dev' ? [] : [{ relativePath: 'Pkg.dtsx', fileName: 'Pkg.dtsx', status: 'modified' as const, fileKind: 'dtsx' as const }]
    }))
    const { host } = mount(createElement(SemanticDiffView, {
      workspace: emptySsisWorkspace(),
      initialResult: dfOnlyResult,
      initialContext: {
        trusted: true,
        isGitRepo: true,
        gitAvailable: true,
        ghAvailable: false,
        remotes: [],
        currentBranch: 'main',
        refs: [{ name: 'refs/heads/main', shortName: 'main', kind: 'branch', sha: '1111111' }, { name: 'refs/heads/dev', shortName: 'dev', kind: 'branch', sha: '2222222' }],
        changedFiles: [{ relativePath: 'Pkg.dtsx', fileName: 'Pkg.dtsx', status: 'modified', fileKind: 'dtsx' }]
      },
      onGetContext,
      onCompare: vi.fn(async () => dfOnlyResult)
    }))

    // Data-Flow-only diff selects df-1 tab automatically
    const dfTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Load Customers'))!
    expect(dfTab.getAttribute('aria-selected')).toBe('true')

    // Badge tones: modified -> warn, removed -> error
    expect(host.querySelector('.ssis-diff-detail-hdr .ssis-pill.warn')).not.toBeNull()
    const remRow = [...host.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')].find(b => b.textContent?.includes('Old Comp'))!
    act(() => { remRow.click() })
    expect(host.querySelector('.ssis-diff-detail-hdr .ssis-pill.error')).not.toBeNull()

    // Filter with non-matching text shows distinct empty copy, then clears on mode switch
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Changed SSIS Files"]')!
    act(() => { setFieldValue(filterInput, 'zzz-no-match') })
    expect(host.textContent).toContain('No changed files match "zzz-no-match".')
    const branchTab = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('Branch vs Branch'))!
    act(() => { branchTab.click() })
    expect(filterInput.value).toBe('')

    // Back to workingTree and change baseRef to dev (empty changedFiles) -> clears stale diffResult
    const wtTab = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('Working Tree'))!
    act(() => { wtTab.click() })
    const baseSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Compare Against (Working Tree Base Revision)"]')!
    await act(async () => { setFieldValue(baseSelect, 'dev'); await Promise.resolve() })
    expect(host.textContent).toContain('No SSIS file selected')
  })

  it('M-06 & M-28: SsisRemoteHostSection keeps form mounted & preserves policy drafts during armPairing and confirms client Revoke', async () => {
    const statusPayload = {
      supported: true,
      enabled: true,
      installed: true,
      running: true,
      pairingArmed: false,
      policy: {
        bindAddress: '127.0.0.1',
        port: 47921,
        mode: 'userSession' as const,
        allowLanBind: false,
        allowRemoteWinForms: false,
        allowExecuteProcess: false,
        maxConcurrentRuns: 2,
        maxRunDurationSeconds: 1800,
        allowedRoots: ['C:\\EtlData']
      },
      pairedClients: [{ label: 'MacBook', thumbprintSha256: 'a'.repeat(64), expiresAtUtc: new Date(Date.now() + 86400000).toISOString() }],
      revokedCount: 0
    }
    let resolveArm: ((v: unknown) => void) | null = null
    const revokeSpy = vi.fn(async () => ({ ok: true as const, value: { ...statusPayload, pairedClients: [], revokedCount: 1 } }))
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: {
        getLocalRemoteHostStatus: vi.fn(async () => ({ ok: true as const, value: statusPayload })),
        armLocalRemoteHostPairing: vi.fn(() => new Promise(res => { resolveArm = res })),
        revokeLocalRemoteHostClient: revokeSpy
      }
    }
    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: { platform: 'win32' } as never,
      children: createElement(SsisRemoteHostSection)
    }))
    await act(async () => { await Promise.resolve() })

    // Edit port locally (unsaved draft)
    const portInput = host.querySelector<HTMLInputElement>('input[type="number"]')!
    act(() => { setFieldValue(portInput, '48888') })
    expect(portInput.value).toBe('48888')

    // Click Generate Pairing Code -> form stays mounted (no loading unmount flash), Remove Root disabled while busy, draft preserved
    const armBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-rhost-arm-pair-btn"]')!
    act(() => { armBtn.click() })
    expect(host.querySelector('.ssis-rhost-opts-loading')).toBeNull()
    const removeRootBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.getAttribute('aria-label')?.includes('EtlData'))!
    expect(removeRootBtn.disabled).toBe(true)

    await act(async () => {
      resolveArm!({ ok: true, value: { pairingUri: 'varia-pair://127.0.0.1:47921?fp=abc&token=xyz', expiresAtUtc: new Date().toISOString() } })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(host.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('48888')

    // M-28: Revoke requires two-step confirmation
    const revokeBtn = host.querySelector<HTMLButtonElement>(`[data-testid="ssis-rhost-revoke-${'a'.repeat(64)}"]`)!
    act(() => { revokeBtn.click() })
    expect(revokeSpy).not.toHaveBeenCalled()
    const confirmRevoke = host.querySelector<HTMLButtonElement>(`[data-testid="ssis-rhost-confirm-revoke-${'a'.repeat(64)}"]`)!
    await act(async () => { confirmRevoke.click(); await Promise.resolve() })
    expect(revokeSpy).toHaveBeenCalledTimes(1)
  })

  it('M-17 & M-28: RemoteExtensionEditorModal clears filter on tab click, preserves custom enum value, and confirms dirty close', () => {
    const data: SsisRemoteExtensionInspectResponse = {
      supported: true,
      targetId: 'remote:1',
      targetLabel: 'WIN-01',
      isRemote: true,
      remoteWinFormsModes: ['embedded-stream'],
      inspect: {
        ok: true,
        status: 'succeeded',
        targetKind: 'task',
        targetName: 'VendorTask',
        creationName: 'Vendor.Task',
        reflectionMode: 'managedDts',
        categories: ['General', 'Advanced'],
        properties: [
          { name: 'Mode', displayName: 'Mode', category: 'General', clrType: 'System.String', editorKind: 'enum', standardValues: ['Fast', 'Safe'], value: 'LegacyCustom', readOnly: false, isSensitive: false },
          { name: 'BatchSize', displayName: 'Batch Size', category: 'Advanced', clrType: 'System.Int32', editorKind: 'number', value: 100, readOnly: false, isSensitive: false }
        ]
      }
    }
    const onClose = vi.fn()
    const { host } = mount(createElement(RemoteExtensionEditorModal, {
      data,
      busy: false,
      onApply: vi.fn(async () => ({ ok: true, message: 'ok', diagnostics: [] })),
      onClose
    }))

    // Custom enum value preserved
    const modeSelect = host.querySelector<HTMLSelectElement>('#ssis-ext-prop-Mode')!
    expect(modeSelect.value).toBe('LegacyCustom')

    // Filtering deselects the category tabs; clicking a tab clears filter & activates that tab
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Extension Properties"]')!
    act(() => { setFieldValue(filterInput, 'Batch') })
    expect(host.querySelector('[data-testid="ssis-ext-cross-tab-badge"]')).not.toBeNull()
    expect(host.querySelectorAll('[role="tab"][aria-selected="true"]').length).toBe(0)
    const advTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Advanced'))!
    act(() => { advTab.click() })
    expect(filterInput.value).toBe('')
    expect(advTab.getAttribute('aria-selected')).toBe('true')

    // Dirty close prompts confirmation
    const batchInput = host.querySelector<HTMLInputElement>('#ssis-ext-prop-BatchSize')!
    act(() => { setFieldValue(batchInput, '250') })
    const closeBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Close')!
    act(() => { closeBtn.click() })
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).not.toBeNull()
  })

  it('M-18, M-26, L-05: Blueprint modals use .ui-button.primary, Refresh recomputes preview, and input column slots offer upstream picker', async () => {
    const bpSummary: SsisBlueprintSummaryView = {
      name: 'AuditBp',
      version: 2,
      kind: 'controlFlow',
      description: 'desc',
      folderPath: 'blueprints/AuditBp',
      updatedAtUtc: new Date().toISOString(),
      taskCount: 1,
      componentCount: 0,
      scripts: [],
      slots: { connections: [], parameters: [], variables: [], inputColumns: [] }
    } as never
    const saveMount = mount(createElement(SaveBlueprintModal, {
      kind: 'controlFlow',
      selectedLabels: ['Execute SQL Task'],
      onSave: vi.fn(async () => {}),
      onClose: vi.fn()
    }))
    const savePrimary = saveMount.host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(savePrimary.classList.contains('primary')).toBe(true)
    expect(savePrimary.getAttribute('data-control-variant')).toBeNull()

    const instMount = mount(createElement(BlueprintInstantiateModal, {
      blueprint: bpSummary,
      connections: [],
      onInstantiate: vi.fn(async () => {}),
      onClose: vi.fn()
    }))
    const instPrimary = instMount.host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(instPrimary.classList.contains('primary')).toBe(true)
    expect(instPrimary.getAttribute('data-control-variant')).toBeNull()

    let version = 2
    const makeInst = (v: number): SsisBlueprintInstanceUpdateView => ({
      packageId: 'pkg-1',
      packageName: 'Load.dtsx',
      projectId: 'proj-1',
      instanceId: 'inst-1',
      blueprintName: 'AuditBp',
      kind: 'dataFlow',
      installedVersion: '1.0.0',
      latestVersion: `${v}.0.0`,
      status: 'updateAvailable',
      hasLocalEdits: false,
      memberIds: ['m1'],
      slotBindings: {},
      missingRequiredSlots: {
        connections: [],
        parameters: [],
        variables: [],
        inputColumns: [{ name: 'CustomerKey', dataType: 'i4', required: true }]
      }
    })
    const onCheckUpdates = vi.fn(async () => ({ instances: [makeInst(version)] }))
    const onPreviewReapply = vi.fn(async (): Promise<SsisBlueprintPreviewReapplyResult> => ({
      canApply: true,
      warnings: [],
      missingRequiredSlots: { connections: [], parameters: [], variables: [], inputColumns: [] },
      semanticDiff: {
        fileKind: 'dtsx',
        fileStatus: 'modified',
        locked: false,
        lockedCode: null,
        lockedMessage: null,
        codeDocument: null,
        relativePath: 'Load.dtsx',
        addedCount: version,
        modifiedCount: 0,
        removedCount: 0,
        hintsLoaded: false,
        wasEncrypted: false,
        controlFlowCanvas: null,
        dataFlowCanvases: [],
        items: []
      }
    } as never))
    const updMount = mount(createElement(BlueprintUpdateModal, {
      upstreamColumnsByPackage: {
        'pkg-1': [{
          key: 'src:out:lid-1',
          componentId: 'src',
          componentName: 'OleDbSource',
          outputId: 'out',
          outputName: 'Output',
          lineageId: 'Package\\DF\\Src.Outputs[Out].Columns[CustomerKey]',
          columnName: 'CustomerKey',
          dataType: 'i4'
        }]
      },
      onCheckUpdates,
      onPreviewReapply,
      onReapply: vi.fn(),
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(onPreviewReapply).toHaveBeenCalledTimes(1)

    // L-05: Upstream column picker select rendered
    const colSelect = updMount.host.querySelector<HTMLSelectElement>('select[aria-label="Bind New Input Column Slot CustomerKey"]')!
    expect(colSelect).not.toBeNull()
    expect(colSelect.textContent).toContain('OleDbSource.CustomerKey (i4)')

    // M-26: Primary button has .primary without data-control-variant="primary"
    const applyPrimary = [...updMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Re-apply Selected Blueprint'))!
    expect(applyPrimary.classList.contains('primary')).toBe(true)
    expect(applyPrimary.getAttribute('data-control-variant')).toBeNull()

    // M-18: Clicking Refresh recomputes preview against latest blueprint version
    version = 3
    const refreshBtn = updMount.host.querySelector<HTMLButtonElement>('button[aria-label*="Refresh"], button[title*="Refresh"]')!
    await act(async () => { refreshBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(onPreviewReapply).toHaveBeenCalledTimes(2)
    expect(updMount.host.textContent).toContain('+3 added')
  })

  function mountDataViewer(packageName: string, pathName: string) {
    const mkViewer = (id: string, name: string) => ({
      viewerId: id,
      runId: 'run-1',
      taskId: 'df-1',
      pathId: `p-${id}`,
      pathName: name,
      state: 'streaming' as const,
      paused: false,
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      rows: [['1']],
      rowsSampled: 1,
      truncatedCells: 0,
      endOfRowset: false,
      lastSeq: 1,
      totalRowsSeen: 1,
      rowsCapped: false,
      columnsTruncated: false,
      bytesCapped: false,
      omittedRows: 0,
      optimizedOutCount: 0
    })
    const fakeWorkbench = {
      platform: 'win32',
      settings: { subscribe: () => () => {}, getSnapshot: () => ({ values: {} }) },
      theme: { subscribe: () => () => {}, getSnapshot: () => null },
      menus: { openForElement: vi.fn() },
      notifications: { notify: vi.fn(), dismissByKey: vi.fn() }
    }
    const onExport = vi.fn<(request: SsisDataViewerExportInput) => Promise<SsisDataViewerExportResult | null>>(async () => null)
    const onControl = vi.fn(async () => {})
    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: fakeWorkbench as never,
      children: createElement(DataViewerPanel, {
        open: true,
        packageName,
        runId: 'run-1',
        executionActive: true,
        attachedSpecs: [ssisDataViewerAttachSpecSchema.parse({ viewerId: 'v1', taskId: 'df-1', pathId: 'p-v1', pathName })],
        liveViewers: { v1: mkViewer('v1', pathName), v2: mkViewer('v2', 'PathB') },
        onControl,
        onExport,
        onClose: vi.fn()
      })
    }))
    const exportBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Export')!
    const notice = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
    const ask = () => act(() => { exportBtn.click() })
    const press = (role: string, name: string) => act(async () => { [...notice()!.querySelectorAll<HTMLButtonElement>(role)].find(b => b.textContent?.includes(name))!.click() })
    return { host, onExport, onControl, notify: fakeWorkbench.notifications.notify, exportBtn, notice, ask, press }
  }

  it.each([
    [121, '', 127], [122, '', 128], [123, '', 128], [125, '', 128], [260, '', 128],
    [120, '\u{1F4C8}', 128], [121, '\u{1F4C8}', 127]
  ] as const)('bounds the Data Viewer sample export name for a %i-character path plus "%s" without shortening its label', async (length, suffix, kept) => {
    const pathName = 'Ledger'.padEnd(length, 'x') + suffix
    const { host, onExport, notice, ask, press } = mountDataViewer('Daily', pathName)
    ask()
    expect(notice()!.textContent).toContain(pathName)
    await press('button', 'Choose File')
    expect(onExport).toHaveBeenCalledOnce()
    const request = onExport.mock.calls[0]![0]
    expect.soft(request.suggestedName).toBe(`Daily_${pathName}`.slice(0, kept))
    expect.soft(ssisDataViewerExportSchema.safeParse(request).success).toBe(true)
    expect(host.querySelector('[role="tab"][aria-selected="true"] .ssis-dv-tab-name')!.textContent).toBe(pathName)
  })

  it('M-21: DataViewerPanel asks about an export in a popover, closes it on viewer tab switch and reports in notifications', async () => {
    const { host, onExport, onControl, notify, exportBtn, notice, ask, press } = mountDataViewer('Pkg', 'PathA')
    const parts = () => [...host.querySelector('.ssis-dv-panel')!.children].map(part => part.className)
    const atRest = parts()

    // Open export confirm on PathA
    ask()
    expect(notice()!.textContent).toContain('Sensitive data notice')
    expect(document.activeElement?.textContent).toBe('Cancel')
    // It floats: the panel has the same parts, so the rows stay where they are.
    expect(host.contains(notice())).toBe(false)
    expect(parts()).toEqual(atRest)
    act(() => { (document.activeElement as HTMLElement).click() })
    expect(notice()).toBeNull()
    expect(document.activeElement).toBe(exportBtn)
    // Folded, it asks from the More Actions button, which the answer returns to.
    const bar = host.querySelector<HTMLElement>('.ssis-dv-bar')!
    let room = 900
    Object.defineProperties(bar, { clientWidth: { get: () => room }, scrollWidth: { get: () => exportBtn.hasAttribute('data-overflowed') ? 900 : 1000 } })
    act(() => { bar.dispatchEvent(new Event('change')) })
    expect(exportBtn.hasAttribute('data-overflowed')).toBe(true)
    const more = host.querySelector<HTMLButtonElement>('.ssis-dv-bar [data-overflow-trigger] > button')!
    ask()
    expect(notice()!.textContent).toContain('Sensitive data notice')
    act(() => { (document.activeElement as HTMLElement).click() })
    expect(document.activeElement).toBe(more)
    room = 1000
    act(() => { bar.dispatchEvent(new Event('change')) })

    // The format is chosen in the notice, which a folded Export button (More Actions) opens too.
    ask()
    await press('[role="radio"]', 'JSON')
    expect(notice()!.textContent).toContain('Export writes plaintext JSON')
    await press('button', 'Choose File')
    expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ viewerId: 'v1', format: 'json' }))
    // Export is off while it runs, so the focus goes to the rows. A canceled file dialog reports nothing.
    expect(document.activeElement?.getAttribute('role')).toBe('grid')
    expect(notify).not.toHaveBeenCalled()

    // How an export or a Pause ended is said in a notification.
    onExport.mockResolvedValueOnce({ rows: 1, format: 'json', fileName: 'a.json', capped: 0 } as SsisDataViewerExportResult)
    ask()
    await press('button', 'Choose File')
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 'success', message: 'Exported 1 row (JSON) to a.json.' }))
    onExport.mockResolvedValueOnce({ rows: 0, format: 'json', fileName: 'a.json', capped: 1, transposed: false, bytes: 2 })
    ask()
    await press('button', 'Choose File')
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      severity: 'warning', message: 'Exported 0 rows (JSON) to a.json. The export limit left out 1 row.'
    }))
    onExport.mockRejectedValueOnce(new Error('Disk full'))
    ask()
    await press('button', 'Choose File')
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 'error', message: 'Could not export the rows of PathA: Disk full' }))
    onControl.mockRejectedValueOnce(new Error('Host gone'))
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Pause"]')!.click() })
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 'error', message: 'Could not pause the Data Viewer on PathA: Host gone' }))
    expect(parts()).toEqual(atRest)
    ask()

    // Switch tab to PathB -> confirmation banner resets
    const tabB = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('PathB'))!
    act(() => { tabB.click() })
    expect(notice()).toBeNull()

    // Escape in the find box empties it first; only the next one closes the bar.
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Find in Data Viewer"]')!.click() })
    const box = () => host.querySelector<HTMLInputElement>('input[aria-label="Find in Data Viewer Rows"]')
    expect(parts()).toEqual(atRest)
    expect(box()!.closest('.ssis-dv-find-bar')!.parentElement!.className).toBe('ssis-dv-body')
    act(() => { box()!.focus() })
    const escape = () => act(() => { box()!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(box()!, 'x')
      box()!.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    expect(box()!.value).toBe('x')
    escape()
    expect(box()!.value).toBe('')
    escape()
    expect(box()).toBeNull()
    // The box had the focus; the rows have it next.
    expect(document.activeElement?.getAttribute('role')).toBe('grid')
  })

  it('M-25, M-28, M-31: RemoteHostsModal & PluginManagerModal spin only active button, confirm Remove, mask URI, and validate integer ports', () => {
    const profile = {
      id: 'h1',
      targetId: 'remote:h1',
      label: 'WIN-01',
      host: '10.0.1.2',
      port: 47921,
      transport: 'mtls' as const,
      serverFingerprintSha256: 'a'.repeat(64),
      clientThumbprintSha256: 'b'.repeat(64),
      pairedAtUtc: new Date().toISOString(),
      certExpiresAtUtc: new Date(Date.now() + 86400000).toISOString(),
      status: 'connected' as const
    }
    const onRemoveHost = vi.fn(async () => {})
    const rhMount = mount(createElement(RemoteHostsModal, {
      snapshot: { secretStorageAvailable: true, hosts: [profile] } as SsisRemoteHostsSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onPair: vi.fn(async () => profile),
      onTest: vi.fn(() => new Promise<never>(() => {})),
      onProbe: vi.fn(() => new Promise<never>(() => {})),
      onRenew: vi.fn(() => new Promise<never>(() => {})),
      onRemove: onRemoveHost,
      onClose: vi.fn()
    }))

    // M-25: clicking Re-Probe spins Re-Probe button ONLY (NOT Test Connection)
    const probeBtn = [...rhMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Re-Probe Capabilities'))!
    const testBtn = [...rhMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test Connection'))!
    act(() => { probeBtn.click() })
    expect(probeBtn.querySelector('.codicon-modifier-spin')).not.toBeNull()
    expect(testBtn.querySelector('.codicon-modifier-spin')).toBeNull()

    // Fresh instance for M-28 & M-31
    const rh2 = mount(createElement(RemoteHostsModal, {
      snapshot: { secretStorageAvailable: true, hosts: [profile] } as SsisRemoteHostsSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onPair: vi.fn(async () => profile),
      onTest: vi.fn(async () => ({ ok: true, hostId: 'h1', latencyMs: 1, status: 'connected' as const, message: 'ok' })),
      onProbe: vi.fn(async () => profile),
      onRenew: vi.fn(async () => profile),
      onRemove: onRemoveHost,
      onClose: vi.fn()
    }))
    // M-28: Remove requires Confirm Remove
    act(() => { rh2.host.querySelector<HTMLButtonElement>('[data-testid="ssis-remote-host-remove-h1"]')!.click() })
    expect(onRemoveHost).not.toHaveBeenCalled()
    expect(rh2.host.querySelector('[data-testid="ssis-remote-host-confirm-remove-h1"]')).not.toBeNull()

    // M-31: Pairing URI is masked (password) with autocomplete=off; manual invalid port blocks submit
    const pairTab = [...rh2.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Pair New Host'))!
    act(() => { pairTab.click() })
    const uriInput = rh2.host.querySelector<HTMLInputElement>('#ssis-pair-uri')!
    expect(uriInput.type).toBe('password')
    expect(uriInput.getAttribute('autocomplete')).toBe('off')

    const manualBtn = [...rh2.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Enter Fields Manually'))!
    act(() => { manualBtn.click() })
    const hostInput = rh2.host.querySelector<HTMLInputElement>('input[placeholder="127.0.0.1"]')!
    const portInput = rh2.host.querySelector<HTMLInputElement>('input[type="number"]')!
    const fpInput = rh2.host.querySelector<HTMLInputElement>('input[placeholder="SHA-256 fingerprint"]')!
    const tokInput = rh2.host.querySelector<HTMLInputElement>('input[placeholder="Paste single-use token"]')!
    act(() => {
      setFieldValue(hostInput, '10.0.1.5')
      setFieldValue(fpInput, 'a'.repeat(64))
      setFieldValue(tokInput, 'tok')
      setFieldValue(portInput, '70000')
    })
    const submitBtn = rh2.host.querySelector<HTMLButtonElement>('[data-testid="ssis-remote-hosts-submit-pair"]')!
    expect(submitBtn.disabled).toBe(true)
    act(() => { setFieldValue(portInput, '47921') })
    expect(submitBtn.disabled).toBe(false)

    // PluginManagerModal M-25 & M-28
    const onRemovePlugin = vi.fn(async () => {})
    const pluginSnapshot: SsisPluginsSnapshot = {
      hasWorkspace: true,
      workspaceTrusted: true,
      storeRoot: 'C:\\plugins',
      currentOs: 'win32',
      plugins: [{
        id: 'acme-bq',
        version: '1.0.0',
        displayName: 'Acme BQ',
        entryAssembly: 'Acme.dll',
        bundleSha256: 'a'.repeat(64),
        entryAssemblySha256: 'b'.repeat(64),
        pinStatus: 'unpinned',
        integrityStatus: 'verified',
        signatureStatus: 'unsigned',
        isSupportedOnCurrentOs: true,
        supportedOs: ['win32', 'linux'],
        creationNames: ['Acme.BigQueryTask'],
        ilPortability: { isCrossPlatformCompatible: true, findings: [], summary: 'Pure IL' } as never,
        externalTools: [{ name: 'bq', command: 'bq' } as never]
      }]
    }
    const pmMount = mount(createElement(PluginManagerModal, {
      snapshot: pluginSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onInstall: vi.fn(async () => null),
      onPin: vi.fn(() => new Promise<never>(() => {})),
      onProbeTools: vi.fn(() => new Promise<never>(() => {})),
      onRemove: onRemovePlugin,
      onClose: vi.fn()
    }))
    const pinBtn = pmMount.host.querySelector<HTMLButtonElement>('[data-testid="ssis-plugin-pin-btn-acme-bq"]')!
    const pmProbeBtn = [...pmMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Probe')!
    act(() => { pmProbeBtn.click() })
    expect(pmProbeBtn.querySelector('.codicon-modifier-spin')).not.toBeNull()
    expect(pinBtn.querySelector('.codicon-modifier-spin')).toBeNull()

    // Separate mount for two-step Remove confirmation
    const pm2 = mount(createElement(PluginManagerModal, {
      snapshot: pluginSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onInstall: vi.fn(async () => null),
      onPin: vi.fn(async () => pluginSnapshot.plugins[0]!),
      onProbeTools: vi.fn(async () => {}),
      onRemove: onRemovePlugin,
      onClose: vi.fn()
    }))
    act(() => { pm2.host.querySelector<HTMLButtonElement>('[data-testid="ssis-plugin-remove-btn-acme-bq"]')!.click() })
    expect(onRemovePlugin).not.toHaveBeenCalled()
    expect(pm2.host.querySelector('[data-testid="ssis-plugin-confirm-remove-btn-acme-bq"]')).not.toBeNull()
  })

  it('L-02 & L-03: ImportSsisdbModal blocks importing filtered-out project; SchemaPropagationDrawer resets severityFilter on new plan', async () => {
    const onImport = vi.fn()
    const impMount = mount(createElement(ImportSsisdbModal, {
      connections: [{
        id: 'c1',
        server: 'SQL1',
        database: 'SSISDB',
        displayName: 'SQL1',
        status: 'connected',
        options: { provider: 'mssql', server: 'SQL1', authentication: 'windows' }
      }] as never,
      onListCatalog: vi.fn(async () => ({
        server: 'SQL1',
        catalogAvailable: true,
        authMode: 'windows',
        engineEdition: 3,
        warnings: [],
        windowsAuthBlocked: false,
        folders: [{ folderId: 1, name: 'BI', projects: [{ projectId: 1, name: 'OrdersEtl', folderName: 'BI', objectVersionLsn: 1, packageCount: 1 }] }]
      })),
      onPickIspacFile: vi.fn(async () => null),
      onPickFolder: vi.fn(async () => ({ folderId: 'out-1', displayPath: 'C:\\out' } as never)),
      onImport,
      onCancelRequest: vi.fn(async () => {}),
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    // Filter out OrdersEtl -> submit button must be disabled
    const search = impMount.host.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => { setFieldValue(search, 'DoesNotMatchAnything') })
    const importBtn = impMount.host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(importBtn.disabled).toBe(true)

    // L-03: SchemaPropagationDrawer resets severityFilter on new plan
    const mkPlan = (srcId: string) => ({
      refreshedComponentId: srcId,
      refreshedComponentName: `Src_${srcId}`,
      warnings: [],
      changes: [{
        changeId: `c-${srcId}`,
        hopOrder: 1,
        componentId: 'Dest',
        componentName: 'Dest',
        componentKind: 'OleDbDestination',
        componentRole: 'Destination',
        changeKind: 'breakingRemovedColumn',
        severity: 'breaking' as const,
        defaultSelected: false,
        canApply: false,
        lineageId: 'l1',
        columnName: 'ColA',
        targetCollection: 'inputColumn',
        summary: 'Removed column ColA'
      }],
      summary: { totalChanges: 1, safeCount: 0, warningCount: 0, breakingCount: 1 }
    })
    const spMount = mount(createElement(SchemaPropagationDrawer, {
      plan: mkPlan('s1') as never,
      applying: false,
      error: '',
      onFocusComponent: vi.fn(),
      onApply: vi.fn(),
      onClose: vi.fn()
    }))
    const breakingFilter = [...spMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Breaking'))!
    act(() => { breakingFilter.click() })
    expect(breakingFilter.getAttribute('aria-checked')).toBe('true')

    act(() => {
      spMount.root.render(createElement(SchemaPropagationDrawer, {
        plan: mkPlan('s2') as never,
        applying: false,
        error: '',
        onFocusComponent: vi.fn(),
        onApply: vi.fn(),
        onClose: vi.fn()
      }))
    })
    const allFilter = [...spMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('All'))!
    expect(allFilter.getAttribute('aria-checked')).toBe('true')
  })

  it('C-05, H-07, M-16: EnvMatrixTab uses modal-backdrop framing, allows removing last column, and scopes Select Syncable to filtered rows', async () => {
    const loadRes = {
      catalogAvailable: true,
      catalogDatabase: 'SSISDB',
      localProjectName: 'Proj',
      localLocked: false,
      authMode: 'windows',
      engineEdition: 3,
      windowsAuthBlocked: false,
      windowsAuthMessage: null,
      catalogError: null,
      catalogErrorCode: null,
      folderName: 'BI',
      projectName: 'Proj',
      projectDeployed: true,
      folders: [{ folderId: 1, name: 'BI', projects: [{ projectId: 1, name: 'Proj' }] }],
      environments: [{ folderName: 'BI', environmentId: 101, environmentName: 'Dev', description: 'Dev', variableCount: 2 }],
      columns: [{ columnId: 'BI/Dev', folderName: 'BI', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R' as const, referenceId: 1, existsInCatalog: true, variableCount: 2 }],
      rows: [
        {
          rowId: '20:Proj:BatchSize',
          rowKind: 'parameter' as const,
          objectType: 20,
          objectName: 'Proj',
          parameterName: 'BatchSize',
          dataType: 'Int32',
          isSupportedType: true,
          sensitive: false,
          required: true,
          hasLocalDefinition: true,
          hasRemoteDefinition: true,
          localDisplayValue: '100',
          referencedVariableName: 'BatchSize',
          remoteValueType: 'R' as const,
          cells: [{ columnId: 'BI/Dev', folderName: 'BI', environmentName: 'Dev', status: 'MissingRequired' as const, variableName: null, variableDataType: null, variableSensitive: false, displayValue: null, valueMasked: false, isBoundReference: true, hasVariable: false, needsBinding: false, detail: 'Missing required variable' }]
        },
        {
          rowId: '20:Proj:RegionCode',
          rowKind: 'parameter' as const,
          objectType: 20,
          objectName: 'Proj',
          parameterName: 'RegionCode',
          dataType: 'String',
          isSupportedType: true,
          sensitive: false,
          required: true,
          hasLocalDefinition: true,
          hasRemoteDefinition: true,
          localDisplayValue: 'US',
          referencedVariableName: 'RegionCode',
          remoteValueType: 'R' as const,
          cells: [{ columnId: 'BI/Dev', folderName: 'BI', environmentName: 'Dev', status: 'MissingRequired' as const, variableName: null, variableDataType: null, variableSensitive: false, displayValue: null, valueMasked: false, isBoundReference: true, hasVariable: false, needsBinding: false, detail: 'Missing required variable' }]
        }
      ],
      summary: { totalParameters: 2, matched: 0, overrides: 0, missingRequired: 2, typeMismatches: 0, sensitivityMismatches: 0, unreferenced: 0, orphanVariables: 0 },
      warnings: []
    }
    const colSpec = {
      key: makeServerColumnKey('c1', 'BI', 'Proj', 'Dev'),
      connectionId: 'c1',
      serverLabel: 'SQL-DEV',
      folderName: 'BI',
      projectName: 'Proj',
      environmentName: 'Dev'
    }
    const groupKey = makeLoadGroupKey('c1', 'BI', 'Proj')
    const { host } = mount(createElement(EnvMatrixTab, {
      projectId: 'p1',
      projectName: 'Proj',
      trusted: true,
      connections: [{
        id: 'c1',
        server: 'SQL-DEV',
        database: 'SSISDB',
        displayName: 'SQL-DEV',
        status: 'connected',
        options: { provider: 'mssql', server: 'SQL-DEV', authentication: 'windows' }
      }] as never,
      initialColumns: [colSpec],
      initialResultsByGroup: { [groupKey]: loadRes as never },
      onLoadMatrix: vi.fn(async () => loadRes as never),
      onGenerateSyncScript: vi.fn(async () => ({
        script: 'EXEC ...',
        catalogDatabase: 'SSISDB',
        operationCount: 1,
        sensitivePlaceholderCount: 0,
        refusals: [],
        warnings: []
      })),
      onApplySync: vi.fn(async () => { throw new Error('Sync denied by server') }),
      onOpenSqlScript: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onPinEnvPreview: vi.fn()
    }))

    await act(async () => { await Promise.resolve() })
    // M-16: filter to BatchSize only, then click Select Syncable -> only 1 cell queued (NOT 2!)
    const filterInput = host.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => { setFieldValue(filterInput, 'BatchSize') })
    const selectAllBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Select Syncable'))!
    expect(selectAllBtn).toBeDefined()
    act(() => { selectAllBtn.click() })
    expect(host.textContent).toContain('Apply Sync (1)')

    // C-05: Open Apply Sync modal -> uses standard modal-backdrop + connection-modal framing & shows apply error inline
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply Sync (1)'))!
    act(() => { applyBtn.click() })
    expect(document.querySelector('.modal-backdrop .connection-modal.ssis-modal.ssis-env-apply-modal')).not.toBeNull()
    const confirmApply = [...document.querySelectorAll<HTMLButtonElement>('.ssis-env-apply-modal button')].find(b => b.textContent?.includes('Apply'))!
    await act(async () => { confirmApply.click(); await Promise.resolve() })
    expect(document.querySelector('.ssis-env-apply-modal [role="alert"]')?.textContent).toContain('Sync denied by server')

    // H-07: Remove Column button is NOT blocked at length === 1
    const removeColBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="Remove"]')!
    expect(removeColBtn.disabled).toBe(false)
  })

  it('H-25 (wide DF): ExpressionEditorModal caps ipcOverrides at 128 and prioritizes referenced columns + user overrides', async () => {
    vi.useFakeTimers()
    try {
      const evaluate = vi.fn(async () => ({
        valid: true,
        resultValue: '42',
        resultType: 'DT_I4',
        isNull: false,
        diagnostics: [],
        tokens: [],
        referencedVariables: []
      }))
      const wideCols = Array.from({ length: 160 }, (_, idx) => ({
        scope: 'Column' as const,
        name: `Col_${idx}`,
        dataType: 'DT_I4',
        valuePreview: String(idx)
      }))
      const { host } = mount(createElement(ExpressionEditorModal, {
        request: {
          projectId: 'proj-wide',
          targetLabel: 'Derived Column',
          propertyName: 'Expression',
          initialExpression: '[Col_155] + 1',
          packageId: 'pkg-wide',
          variables: wideCols
        },
        evaluate,
        onApply: vi.fn(),
        onCancel: vi.fn()
      }))
      await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve() })
      expect(evaluate).toHaveBeenCalled()
      const firstCall = (evaluate.mock.calls.at(-1) as unknown as [{ overrides?: Record<string, unknown> }])[0]
      const keys = Object.keys(firstCall.overrides ?? {})
      expect(keys.length).toBeLessThanOrEqual(128)
      expect(keys).toContain('[Col_155]')
      expect(firstCall.overrides?.['[Col_155]']).toMatchObject({ value: '155', dataType: 'DT_I4' })

      // Switching expression to reference [Col_159] prioritizes [Col_159] within the 128 cap
      const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
      act(() => { setFieldValue(textarea, '[Col_159] + 2') })
      await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve() })
      const secondCall = (evaluate.mock.calls.at(-1) as unknown as [{ overrides?: Record<string, unknown> }])[0]
      const keys2 = Object.keys(secondCall.overrides ?? {})
      expect(keys2.length).toBeLessThanOrEqual(128)
      expect(keys2).toContain('[Col_159]')
    } finally {
      vi.useRealTimers()
    }
  })

  it('H-23 (Oracle/non-SQL edit): ConnectionManagerEditor does not inject Integrated Security=SSPI when editing a connection without Integrated Security or User ID', async () => {
    const onSave = vi.fn(async () => {})
    const { host } = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit',
      project: { id: 'p1', name: 'Sales', projectFilePath: 'C:\\Sales.dtproj', packages: [] } as never,
      trusted: true,
      isStandalone: false,
      initialConnection: {
        id: 'cm-ora',
        dtsId: '{CM-ORA}',
        name: 'OracleSrc',
        scope: 'project',
        projectId: 'p1',
        projectName: 'Sales',
        secretSlotOwnerId: 'project:cm-ora',
        kind: 'oledb',
        creationName: 'OLEDB',
        description: '',
        delayValidation: false,
        retainSameConnection: false,
        hasPassword: false,
        isSqlServerTarget: false,
        parsedFields: { server: 'ORCL', provider: 'OraOLEDB.Oracle' },
        sanitizedConnectionString: 'Provider=OraOLEDB.Oracle;Data Source=ORCL;',
        propertyExpressions: []
      } as SsisConnectionManagerView,
      onSave,
      onTest: vi.fn(async () => ({ ok: true, message: 'OK', elapsedMs: 5 } as never)),
      onClose: vi.fn()
    }))
    const form = host.querySelector<HTMLFormElement>('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    const saved = (onSave.mock.calls[0] as unknown as [{ connectionString: string }])[0]
    expect(saved.connectionString).toContain('Provider=OraOLEDB.Oracle')
    expect(saved.connectionString).toContain('Data Source=ORCL')
    expect(saved.connectionString).not.toMatch(/Integrated Security\s*=\s*SSPI/i)
  })

  it('M-17 / M-28: RemoteExtensionEditorModal asks about unsaved changes in its footer, in place of its buttons', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles.css'), 'utf8')
    const extSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/ssis-studio/RemoteExtensionEditorModal.tsx'), 'utf8')
    expect(css).toMatch(/\.dialog-footer\.is-confirming\b/)
    expect(extSrc).not.toContain('ssis-editor-discard-banner')
    expect(extSrc).not.toContain('ssis-editor-discard-actions')

    const data: SsisRemoteExtensionInspectResponse = {
      supported: true,
      targetId: 'remote:1',
      targetLabel: 'WIN-BUILD',
      isRemote: true,
      remoteWinFormsModes: ['embedded-stream'],
      inspect: {
        ok: true,
        status: 'succeeded',
        targetKind: 'task',
        targetName: 'Custom Task',
        creationName: 'Vendor.CustomTask',
        reflectionMode: 'managedDts',
        categories: ['General'],
        properties: [{
          name: 'Endpoint',
          displayName: 'Endpoint',
          category: 'General',
          clrType: 'System.String',
          editorKind: 'text',
          value: 'https://a.example',
          readOnly: false,
          isSensitive: false
        }]
      }
    }
    const { host } = mount(createElement(RemoteExtensionEditorModal, {
      data,
      busy: false,
      onApply: vi.fn(async () => ({ ok: true, message: 'ok', diagnostics: [] })),
      onClose: vi.fn()
    }))
    const input = host.querySelector<HTMLInputElement>('#ssis-ext-prop-Endpoint')!
    act(() => { setFieldValue(input, 'https://b.example') })
    expect(host.querySelector('.dialog-footer.is-wrap > .options-staged')).toBeTruthy()
    const closeBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Close')!
    act(() => { closeBtn.click() })
    const footers = host.querySelectorAll<HTMLElement>('.dialog-footer')
    expect(footers).toHaveLength(1)
    expect(footers[0]!.matches('.is-confirming[role="alert"]')).toBe(true)
    expect([...footers[0]!.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Discard & Close', 'Keep Editing'])
    expect(document.activeElement?.textContent).toBe('Keep Editing')
  })

  it('L-05 (workbench auto-load): BlueprintUpdateModal auto-loads Data Flow upstream columns via workbench.ssisStudio when props omit them', async () => {
    const inst: SsisBlueprintInstanceUpdateView = {
      packageId: 'pkg-df-1',
      packageName: 'LoadSales.dtsx',
      projectId: 'proj-1',
      instanceId: 'inst-df-1',
      blueprintName: 'AuditColumns',
      kind: 'dataFlow',
      status: 'updateAvailable',
      installedVersion: '1.0.0',
      latestVersion: '2.0.0',
      hasLocalEdits: false,
      slotBindings: {},
      memberIds: ['comp-bp-1'],
      missingRequiredSlots: {
        connections: [],
        parameters: [],
        variables: [],
        inputColumns: [{ name: 'CustomerKey', required: true }]
      }
    }
    const previewRes: SsisBlueprintPreviewReapplyResult = {
      instanceId: 'inst-df-1',
      blueprintName: 'AuditColumns',
      kind: 'dataFlow',
      installedVersion: '1.0.0',
      latestVersion: '2.0.0',
      hasLocalEdits: false,
      canApply: false,
      warnings: [],
      missingRequiredSlots: inst.missingRequiredSlots,
      preservedSlotBindings: {},
      updatedMemberIds: ['comp-bp-1'],
      updatedContentHash: 'h-next',
      updatedInstanceSnapshotHash: 's-next',
      semanticDiff: {
        summary: { total: 0, added: 0, removed: 0, modified: 0, controlFlow: 0, dataFlow: 0, variables: 0, parameters: 0, connections: 0, scripts: 0 },
        items: []
      } as never
    }
    const loadPackageGraph = vi.fn(async () => ({
      packageId: 'pkg-df-1',
      executables: [{
        id: 'task-df-1',
        refId: 'Package\\DF Load',
        dtsId: '{DF-1}',
        objectName: 'DF Load',
        creationName: 'Microsoft.Pipeline',
        kind: 'DataFlow',
        isContainer: false,
        disabled: false,
        delayValidation: false,
        hasDataFlow: true,
        dataFlowComponentCount: 2,
        propertyExpressions: [],
        executables: [],
        precedenceConstraints: [],
        eventHandlers: []
      }]
    }))
    const loadDataFlow = vi.fn(async () => ({
      components: [
        {
          id: 'comp-src-1',
          refId: 'Package\\DF Load\\OLE DB Source',
          name: 'OLE DB Source',
          componentClassId: 'Microsoft.OLEDBSource',
          kind: 'OleDbSource',
          role: 'Source',
          displayLabel: 'OLE DB Source',
          inputs: [],
          outputs: [{ id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false, columnCount: 1 }],
          columns: [{
            lineageId: 'Package\\DF Load\\OLE DB Source.Outputs[Out].Columns[CustomerKey]',
            name: 'CustomerKey',
            formattedType: 'DT_I4',
            componentId: 'comp-src-1',
            componentName: 'OLE DB Source',
            originComponentId: 'comp-src-1',
            originComponentName: 'OLE DB Source',
            isErrorColumn: false,
            isRenamed: false,
            hasBrokenLineage: false
          }]
        },
        {
          id: 'comp-bp-1',
          refId: 'Package\\DF Load\\Audit Derived',
          name: 'Audit Derived',
          componentClassId: 'Microsoft.DerivedColumn',
          kind: 'DerivedColumn',
          role: 'Transform',
          displayLabel: 'Audit Derived',
          inputs: [],
          outputs: [],
          columns: []
        }
      ],
      paths: []
    }))
    const mockWorkbench = {
      ssisStudio: { loadPackageGraph, loadDataFlow }
    } as never

    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: mockWorkbench,
      children: createElement(BlueprintUpdateModal, {
        onCheckUpdates: vi.fn(async () => ({ instances: [inst] })),
        onPreviewReapply: vi.fn(async () => previewRes),
        onReapply: vi.fn(async () => ({}) as never),
        onClose: vi.fn()
      })
    }))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadPackageGraph).toHaveBeenCalledWith('pkg-df-1')
    expect(loadDataFlow).toHaveBeenCalledWith({ packageId: 'pkg-df-1', taskId: 'task-df-1' })
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label*="CustomerKey"]')
    expect(picker).not.toBeNull()
    const optionTexts = [...picker!.options].map(o => o.textContent ?? '')
    expect(optionTexts.some(t => t.includes('CustomerKey') && t.includes('OLE DB Source'))).toBe(true)
  })

  it('H-26 / M-28 (polish): ScriptEditorTab applies model settings to reconciled files; Escape cancels Confirm Remove before closing RemoteHostsModal and PluginManagerModal', async () => {
    // H-26: Newly reconciled file model receives updateOptions(modelOptions)
    const createdModels: Array<{ uri: { toString: () => string }; updateOptions: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; isDisposed: () => boolean; getValue: () => string; setValue: (v: string) => void; onDidChangeContent: () => { dispose: () => void } }> = []
    const modelMap = new Map<string, typeof createdModels[number]>()
    const mkModel = (content: string, uriStr: string) => {
      let value = content
      let disposed = false
      const m = {
        uri: { toString: () => uriStr },
        updateOptions: vi.fn(),
        dispose: vi.fn(() => { disposed = true }),
        isDisposed: () => disposed,
        getValue: () => value,
        setValue: (v: string) => { value = v },
        onDidChangeContent: () => ({ dispose: () => {} })
      }
      createdModels.push(m)
      modelMap.set(uriStr, m)
      return m
    }
    const mockWorkbench = {
      platform: 'win32',
      monaco: {
        KeyMod: { CtrlCmd: 2048 },
        KeyCode: { KeyS: 49, F12: 70 },
        MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
        Uri: { parse: (s: string) => ({ toString: () => s }) },
        editor: {
          getModel: (uri: { toString: () => string }) => modelMap.get(uri.toString()) ?? null,
          createModel: (content: string, _lang: string, uri: { toString: () => string }) => mkModel(content, uri.toString()),
          setModelMarkers: vi.fn(),
          create: () => ({
            getModel: () => createdModels[0] ?? null,
            setModel: vi.fn(),
            updateOptions: vi.fn(),
            addAction: () => ({ dispose: () => {} }),
            onDidChangeCursorPosition: () => ({ dispose: () => {} }),
            getDomNode: () => document.createElement('div'),
            dispose: vi.fn()
          })
        },
        languages: {
          registerCompletionItemProvider: () => ({ dispose: () => {} }),
          registerHoverProvider: () => ({ dispose: () => {} })
        }
      },
      settings: {
        getSnapshot: () => ({
          values: {
            'textEditor.transactSql.tabs.tabSize': 2,
            'textEditor.transactSql.tabs.indentSize': 2,
            'textEditor.transactSql.tabs.insertSpaces': true
          }
        }),
        subscribe: () => () => {}
      },
      editorOptions: {
        monacoOptions: () => ({}),
        bindEditor: () => ({ dispose: () => {} }),
        subscribe: () => () => {}
      },
      ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })) }
    } as never
    const scriptApi = {
      updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-reconcile', version: 2, fileCount: 2 } })),
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-reconcile', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-reconcile', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-reconcile', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-reconcile', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(),
      buildScriptTierB: vi.fn(),
      setScriptTier: vi.fn(),
      closeScriptSession: vi.fn(),
      scanScriptContract: vi.fn(),
      updateScriptBindings: vi.fn(),
      detachSharedScript: vi.fn()
    } as never
    const baseSession: SsisScriptEditorSession = {
      sessionId: 'sess-reconcile',
      projectId: 'p1',
      packageName: 'Pkg.dtsx',
      scriptName: 'ScriptTask',
      kind: 'scriptTask',
      tier: 'tierB',
      targetServerVersion: 'SQLServer2022',
      sourcePath: 'scripts/ScriptTask',
      trusted: true,
      version: 1,
      files: [{
        projectId: 'proj-s',
        projectName: 'ScriptTask',
        isSharedLibrary: false,
        relativePath: 'ScriptMain.cs',
        displayPath: 'ScriptMain.cs',
        content: 'class ScriptMain {}',
        language: 'csharp',
        readOnly: false
      }],
      sharedLibraries: [],
      referenceCount: 1,
      referenceNames: []
    }
    const scriptMount = mount(createElement(WorkbenchProvider, {
      workbench: mockWorkbench,
      children: createElement(ScriptEditorTab, {
        session: baseSession,
        api: scriptApi,
        onClose: vi.fn()
      })
    }))
    expect(createdModels.length).toBe(1)
    expect(createdModels[0]!.updateOptions).toHaveBeenCalled()

    // Reconcile with a newly added file in the same session -> new model must also receive updateOptions
    const nextSession: SsisScriptEditorSession = {
      ...baseSession,
      version: 2,
      files: [
        ...baseSession.files,
        {
          projectId: 'proj-s',
          projectName: 'ScriptTask',
          isSharedLibrary: false,
          relativePath: 'Helper.cs',
          displayPath: 'Helper.cs',
          content: 'class Helper {}',
          language: 'csharp',
          readOnly: false
        }
      ]
    }
    act(() => {
      scriptMount.root.render(createElement(WorkbenchProvider, {
        workbench: mockWorkbench,
        children: createElement(ScriptEditorTab, {
          session: nextSession,
          api: scriptApi,
          onClose: vi.fn()
        })
      }))
    })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(createdModels.length).toBe(2)
    expect(createdModels[1]!.updateOptions).toHaveBeenCalled()

    // M-28: Escape cancels pending Confirm Remove in RemoteHostsModal before closing modal
    const onCloseHosts = vi.fn()
    const hostProfile = {
      id: 'h1',
      targetId: 'remote:h1',
      label: 'WIN-SQL',
      host: '10.0.0.5',
      port: 47921,
      transport: 'mtls' as const,
      serverFingerprintSha256: 'a'.repeat(64),
      clientThumbprintSha256: 'b'.repeat(64),
      pairedAtUtc: '2026-01-01T00:00:00Z',
      certExpiresAtUtc: '2027-01-01T00:00:00Z',
      status: 'connected' as const
    }
    const rhMount = mount(createElement(RemoteHostsModal, {
      snapshot: { secretStorageAvailable: true, hosts: [hostProfile] } as SsisRemoteHostsSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onPair: vi.fn(async () => hostProfile),
      onTest: vi.fn(async () => ({ ok: true, hostId: 'h1', latencyMs: 1, status: 'connected' as const, message: 'ok' })),
      onProbe: vi.fn(async () => hostProfile),
      onRenew: vi.fn(async () => hostProfile),
      onRemove: vi.fn(async () => {}),
      onClose: onCloseHosts
    }))
    const rhDialog = rhMount.host.querySelector<HTMLElement>('[role="dialog"]')!
    act(() => { rhMount.host.querySelector<HTMLButtonElement>('[data-testid="ssis-remote-host-remove-h1"]')!.click() })
    expect(rhMount.host.querySelector('[data-testid="ssis-remote-host-confirm-remove-h1"]')).not.toBeNull()
    act(() => { rhDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(onCloseHosts).not.toHaveBeenCalled()
    expect(rhMount.host.querySelector('[data-testid="ssis-remote-host-confirm-remove-h1"]')).toBeNull()
    act(() => { rhDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(onCloseHosts).toHaveBeenCalledTimes(1)

    // M-28: Escape cancels pending Confirm Remove in PluginManagerModal before closing modal
    const onClosePlugins = vi.fn()
    const pluginEntry = {
      id: 'Acme.Ssis',
      version: '1.0.0',
      displayName: 'Acme SSIS',
      entryAssembly: 'Acme.Ssis.dll',
      bundleSha256: 'c'.repeat(64),
      entryAssemblySha256: 'd'.repeat(64),
      supportedOs: ['any'],
      creationNames: ['Acme.Task'],
      installedAtUtc: '2026-01-01T00:00:00Z',
      integrityStatus: 'verified' as const,
      signatureStatus: 'valid' as const,
      pinStatus: 'pinned' as const,
      ilPortability: { isCrossPlatformCompatible: true, summary: 'Pure IL', findings: [] },
      externalTools: [],
      components: []
    } as never
    const pmMount = mount(createElement(PluginManagerModal, {
      snapshot: { storeRoot: 'C:\\plugins', currentOs: 'win32', hasWorkspace: true, workspaceTrusted: true, plugins: [pluginEntry] } as SsisPluginsSnapshot,
      busy: false,
      onRefresh: vi.fn(async () => {}),
      onInstall: vi.fn(async () => null),
      onPin: vi.fn(async () => pluginEntry),
      onProbeTools: vi.fn(async () => ({ probed: 0, available: 0 } as never)),
      onRemove: vi.fn(async () => {}),
      onClose: onClosePlugins
    }))
    const pmDialog = pmMount.host.querySelector<HTMLElement>('[role="dialog"]')!
    const pmRemove = [...pmMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Remove')!
    act(() => { pmRemove.click() })
    expect(pmMount.host.textContent).toContain('Confirm Remove')
    act(() => { pmDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(onClosePlugins).not.toHaveBeenCalled()
    expect(pmMount.host.textContent).not.toContain('Confirm Remove')
    act(() => { pmDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(onClosePlugins).toHaveBeenCalledTimes(1)
  })
})

describe('Script Task & Script Component Wave 2 UX Editors, Graphs & Modals', () => {
  afterEach(() => {
    delete (window as unknown as { varia?: unknown }).varia
  })

  it('initializes ScriptTask ObjectDataXml with ST_<32-hex> and rekeys sidecar.scripts on rename while preserving VSTA fallback', () => {
    const emptyScope = {
      executables: [],
      precedenceConstraints: [],
      layout: { nodes: {}, annotations: [] }
    }
    const added = addExecutableFromToolbox(emptyScope, 'ScriptTask', { x: 100, y: 80 }, null, 'Package')
    expect(added.created.kind).toBe('ScriptTask')
    expect(added.created.objectDataXml).toBeDefined()

    const parsed = parseScriptTaskConfigResult(added.created.objectDataXml)
    expect(parsed.ok).toBe(true)
    expect(parsed.config.projectName).toMatch(/^ST_[0-9a-f]{32}$/)
    expect(parsed.config.language).toBe('CSharp')
    expect(parsed.config.entryPoint).toBe('Main')
    expect(parsed.config.vstaMajorVersion).toBe(17)
    expect(parsed.config.vstaMinorVersion).toBe(0)

    const sidecar = {
      schemaVersion: 1,
      packageName: 'Pkg',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: {},
      eventHandlers: {},
      scripts: {
        'Package\\Script Task': {
          targetId: 'Package\\Script Task',
          vstaProjectName: parsed.config.projectName,
          sourcePath: 'scripts/Pkg/Script Task'
        },
        'ST_fallbackkey00000000000000000000': {
          targetId: 'Package\\Script Task',
          vstaProjectName: 'ST_fallbackkey00000000000000000000',
          sourcePath: 'scripts/Pkg/Fallback'
        }
      }
    } as SsisLayoutSidecarDto & { readonly scripts: Record<string, Record<string, string>> }

    const rekeyed = rekeySidecarLayoutsOnRename(sidecar, 'Package\\Script Task', 'Package\\Normalize Payload') as typeof sidecar
    expect(rekeyed.scripts['Package\\Normalize Payload']?.targetId).toBe('Package\\Normalize Payload')
    expect(rekeyed.scripts['Package\\Normalize Payload']?.vstaProjectName).toBe(parsed.config.projectName)
    expect(rekeyed.scripts['Package\\Script Task']).toBeUndefined()
    // VSTAProjectName-keyed fallback stays keyed by VSTAProjectName while updating targetId
    expect(rekeyed.scripts['ST_fallbackkey00000000000000000000']?.targetId).toBe('Package\\Normalize Payload')
  })

  it('creates Data Flow ScriptComponent for Source, Transform, and Destination roles with SC_<32-hex> and rekeys sidecar.scripts on rename', () => {
    const baseDf: DataFlowModelState = {
      components: [],
      paths: [],
      layout: { nodes: {}, annotations: [] }
    }

    // Source: 0 inputs, 1 async Output 0
    const src = addDataFlowComponentFromToolbox(baseDf, 'ScriptComponent', { x: 40, y: 40 }, 'Package\\DFT', {
      scriptRole: 'Source',
      nameOverride: 'API Reader'
    })
    expect(src.created.name).toBe('API Reader')
    expect(src.created.role).toBe('Source')
    expect(src.created.componentClassId).toBe('Microsoft.ManagedComponentHost')
    expect(src.created.inputs).toHaveLength(0)
    expect(src.created.outputs).toHaveLength(1)
    expect(src.created.outputs[0]?.name).toBe('Output 0')
    expect(src.created.outputs[0]?.synchronousInputId).toBeUndefined()
    expect(src.created.properties?.find(p => p.name === 'UserComponentTypeName')?.value).toBe('Microsoft.ScriptComponentHost')
    expect(src.created.properties?.find(p => p.name === 'VSTAProjectName')?.value).toMatch(/^SC_[0-9a-f]{32}$/)
    expect(src.created.properties?.find(p => p.name === 'ScriptLanguage')?.value).toBe('CSharp')

    // Transform (default): Input 0 + sync Output 0 + Error Output
    const tx = addDataFlowComponentFromToolbox(src.state, 'ScriptComponent', { x: 300, y: 40 }, 'Package\\DFT')
    expect(tx.created.role).toBe('Transform')
    expect(tx.created.inputs).toHaveLength(1)
    expect(tx.created.inputs[0]?.name).toBe('Input 0')
    expect(tx.created.outputs.filter(o => !o.isErrorOut)).toHaveLength(1)
    expect(tx.created.outputs.find(o => !o.isErrorOut)?.synchronousInputId).toBe(tx.created.inputs[0]?.refId)
    expect(tx.created.outputs.some(o => o.isErrorOut)).toBe(true)

    // Destination: Input 0, 0 data outputs
    const dst = addDataFlowComponentFromToolbox(tx.state, 'ScriptComponent', { x: 560, y: 40 }, 'Package\\DFT', {
      scriptRole: 'Destination',
      nameOverride: 'Webhook Sink'
    })
    expect(dst.created.role).toBe('Destination')
    expect(dst.created.inputs).toHaveLength(1)
    expect(dst.created.outputs.filter(o => !o.isErrorOut)).toHaveLength(0)

    // Component rename + sidecar rekey helper
    const renamedDf = renameDataFlowComponent(dst.state, tx.created.id, 'Parse JSON')
    const renamedComp = renamedDf.components.find(c => c.id === tx.created.id)!
    expect(renamedComp.refId).toBe('Package\\DFT\\Parse JSON')

    const sidecar = {
      schemaVersion: 1,
      packageName: 'Pkg',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: { 'Package\\DFT': { nodes: { [tx.created.refId]: { x: 300, y: 40, width: 246, height: 56 } }, annotations: [] } },
      eventHandlers: {},
      scripts: {
        [tx.created.refId]: {
          targetId: tx.created.refId,
          vstaProjectName: tx.created.properties?.find(p => p.name === 'VSTAProjectName')?.value ?? ''
        }
      }
    } as SsisLayoutSidecarDto & { readonly scripts: Record<string, Record<string, string>> }

    const rekeyed = rekeySidecarScriptsOnComponentRename(sidecar, tx.created.refId, renamedComp.refId) as typeof sidecar
    expect(rekeyed.scripts[renamedComp.refId]?.targetId).toBe(renamedComp.refId)
    expect(rekeyed.scripts[tx.created.refId]).toBeUndefined()
  })

  it('routes ScriptTask and ScriptComponent to dedicated native editors in editor-router', () => {
    const taskRoute = resolveExecutableEditorRoute({
      kind: 'ScriptTask',
      hasDataFlow: false,
      creationName: 'Microsoft.ScriptTask',
      objectName: 'Normalize Payload'
    })
    expect(taskRoute.editor).toBe('scriptTask')
    expect(taskRoute.isNativeEditor).toBe(true)
    expect(taskRoute.icon).toBe('ssis-script')

    const compRoute = resolveDataFlowEditorRoute({
      kind: 'ScriptComponent',
      role: 'Transform',
      displayLabel: 'Script Component',
      name: 'Parse JSON'
    })
    expect(compRoute.editor).toBe('scriptComponent')
    expect(compRoute.isNativeEditor).toBe(true)
    expect(compRoute.icon).toBe('ssis-script')
  })

  it('ScriptReferencesEditor enforces Restricted Mode Verify disable while allowing offline Add, Verify in Trusted Mode, and Shared Lib linking', async () => {
    const verifyNuGetPackage = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        packageId: 'CsvHelper',
        version: '33.0.1',
        exists: true,
        targetFrameworks: ['net472', 'netstandard2.0', 'net8.0'],
        tierACompatible: true,
        tierBCompatible: true
      }
    }))
    const listSolutionCSharpLibraries = vi.fn(async () => ({
      ok: true as const,
      value: {
        libraries: [{
          name: 'Common.Etl',
          relativePath: 'src/Common.Etl/Common.Etl.csproj',
          directoryRelativePath: 'src/Common.Etl',
          targetFramework: 'netstandard2.0'
        }],
        truncated: false
      }
    }))
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: { verifyNuGetPackage, listSolutionCSharpLibraries }
    }

    // 1. Restricted Mode: Verify disabled, Add still works offline!
    const onChangePackages = vi.fn()
    const onChangeSharedLibraries = vi.fn()
    const restricted = mount(createElement(ScriptReferencesEditor, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      trusted: false,
      tier: 'tierA',
      isLinked: true,
      sharedUsageSummary: '3 packages',
      packages: [],
      sharedLibraries: [],
      onChangePackages,
      onChangeSharedLibraries
    }))
    await act(async () => { await Promise.resolve() })
    expect(restricted.host.textContent).toContain('shared-scripts/')
    expect(restricted.host.textContent).toContain('3 packages')

    const idInput = restricted.host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const verInput = restricted.host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    act(() => {
      setFieldValue(idInput, 'Newtonsoft.Json')
      setFieldValue(verInput, '13.0.3')
    })
    const verifyBtn = [...restricted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Verify'))!
    const addBtn = [...restricted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Add')!
    expect(verifyBtn.disabled).toBe(true)
    expect(addBtn.disabled).toBe(false)
    act(() => { addBtn.click() })
    expect(onChangePackages).toHaveBeenCalledWith([{ id: 'Newtonsoft.Json', version: '13.0.3' }])

    // 2. Trusted Mode: Verify invokes preload API and Link Library adds discovered .csproj
    const trustedMount = mount(createElement(ScriptReferencesEditor, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      trusted: true,
      tier: 'tierA',
      packages: [],
      sharedLibraries: [],
      onChangePackages,
      onChangeSharedLibraries
    }))
    await act(async () => { await Promise.resolve() })
    const tIdInput = trustedMount.host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const tVerInput = trustedMount.host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    act(() => {
      setFieldValue(tIdInput, 'CsvHelper')
      setFieldValue(tVerInput, '33.0.1')
    })
    const tVerifyBtn = [...trustedMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Verify'))!
    expect(tVerifyBtn.disabled).toBe(false)
    await act(async () => {
      tVerifyBtn.click()
      await Promise.resolve()
    })
    expect(verifyNuGetPackage).toHaveBeenCalledWith({ projectId: 'proj-1', packageId: 'CsvHelper', version: '33.0.1' })
    expect(trustedMount.host.textContent).toContain('Verified CsvHelper 33.0.1')

    const linkLibBtn = [...trustedMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Link Library'))!
    act(() => { linkLibBtn.click() })
    expect(onChangeSharedLibraries).toHaveBeenCalledWith([{
      path: 'src/Common.Etl/Common.Etl.csproj',
      targetFramework: 'netstandard2.0'
    }])
  })

  it('hosts ScriptTaskEditor in fixed-height SsisEditorModal: variables, Apply & Edit Script transactional error handling, VB.NET banner, and protected extract CTA', async () => {
    const inspectResult: SsisScriptInspectTargetView = {
      kind: 'scriptTask',
      targetId: 'Package\\Normalize Payload',
      displayName: 'Normalize Payload',
      vstaProjectName: 'ST_11112222333344445555666677778888',
      language: 'CSharp',
      entryPoint: 'Main',
      sourcePath: 'scripts/LoadOrders/Normalize Payload',
      externalized: false,
      hasBinary: false,
      isLinked: false,
      tier: 'tierA',
      readOnlyVariables: ['User::SourcePath'],
      readWriteVariables: [],
      packages: [],
      sharedLibraries: [],
      initialized: true
    }
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: {
        inspectScriptTarget: vi.fn(async () => ({ ok: true as const, value: inspectResult })),
        listSolutionCSharpLibraries: vi.fn(async () => ({ ok: true as const, value: { libraries: [], truncated: false } }))
      }
    }

    const scriptExec: SsisExecutableDto = {
      id: '{AAAA-1111}',
      refId: 'Package\\Normalize Payload',
      dtsId: '{AAAA-1111}',
      objectName: 'Normalize Payload',
      creationName: 'Microsoft.ScriptTask',
      executableType: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      isContainer: false,
      disabled: false,
      delayValidation: false,
      hasDataFlow: false,
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="ST_11112222333344445555666677778888" VSTAMajorVersion="17" VSTAMinorVersion="0" Language="CSharp" EntryPoint="Main" ReadOnlyVariables="User::SourcePath" /></DTS:ObjectData>'
    }

    const onApply = vi.fn()
    const onClose = vi.fn()
    const onEditScript = vi.fn()
      .mockRejectedValueOnce(new Error('Project is locked (encrypted password required).'))
      .mockResolvedValueOnce(undefined)

    const { host } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: scriptExec, onApply },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      trusted: true,
      availableVariables: [
        { name: 'User::SourcePath', dataType: 'String' },
        { name: 'User::RowCount', dataType: 'Int32' },
        { name: '$Project::ApiUrl', dataType: 'String', readOnly: true }
      ],
      sharedScripts: [] as readonly SsisSharedScriptIndexEntry[],
      onEditScript,
      onClose
    }))
    await act(async () => { await Promise.resolve() })

    const modal = host.querySelector<HTMLElement>('.ssis-editor-modal')!
    expect(modal.classList.contains('is-wide')).toBe(true)
    expect(modal.classList.contains('is-fixed-height')).toBe(true)

    // Switch to Variables tab and check User::RowCount as ReadWrite
    const varsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes('Variables'))!
    act(() => { varsTab.click() })
    const rwPicker = host.querySelector<HTMLElement>('[aria-label="ReadWriteVariables picker"]')!
    const rwCheckboxes = [...rwPicker.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    const rowCountBox = rwCheckboxes.find(cb => cb.parentElement?.textContent?.includes('User::RowCount'))!
    act(() => { rowCountBox.click() })

    // First click on Apply & Edit Script rejects -> modal stays open with inline error, but edits were committed synchronously!
    const applyAndEditBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
    await act(async () => {
      applyAndEditBtn.click()
      await Promise.resolve()
    })
    expect(onApply).toHaveBeenCalledTimes(1)
    const appliedExec = onApply.mock.calls[0]![0] as SsisExecutableDto
    expect(parseScriptTaskConfigResult(appliedExec.objectDataXml).config.readWriteVariables).toEqual(['User::RowCount'])
    expect(onClose).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Project is locked')

    // Second click resolves -> closes modal cleanly
    await act(async () => {
      applyAndEditBtn.click()
      await Promise.resolve()
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    // VB.NET ScriptTask shows read-only banner and disables Edit Script, while keeping the Windows SSIS editor enabled
    const vbExec: SsisExecutableDto = {
      ...scriptExec,
      id: '{BBBB-2222}',
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="ST_2222" Language="VisualBasic" EntryPoint="Main" /></DTS:ObjectData>'
    }
    const vbMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: vbExec, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onEditScript: vi.fn(),
      onOpenWinForms: vi.fn(),
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    expect(vbMount.host.textContent).toContain('Visual Basic (.vb)')
    const vbEditBtn = [...vbMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
    const vbWinFormsBtn = [...vbMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Windows SSIS Editor'))!
    expect(vbEditBtn.disabled).toBe(true)
    expect(vbWinFormsBtn.disabled).toBe(false)

    // Protected ObjectData shows Extract CTA
    const onExtractProtectedScript = vi.fn(async () => true)
    const protExec: SsisExecutableDto = {
      ...scriptExec,
      id: '{CCCC-3333}',
      objectDataXml: undefined,
      hasProtectedObjectData: true
    }
    const protMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: protExec, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onExtractProtectedScript,
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    const extractBtn = [...protMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Extract to Clean Git'))!
    await act(async () => {
      extractBtn.click()
      await Promise.resolve()
    })
    expect(onExtractProtectedScript).toHaveBeenCalledTimes(1)
  })

  it('SelectScriptComponentTypeModal selects role, name, tier and distinguishes Insert vs Create & Configure', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const { host } = mount(createElement(SelectScriptComponentTypeModal, {
      defaultName: 'Script Component',
      onConfirm,
      onCancel
    }))

    // Default role is Transform
    const radioCards = [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Script Component Role"] [role="radio"]')]
    expect(radioCards[1]?.getAttribute('aria-checked')).toBe('true')

    // Switch to Source, rename, and pick Tier B
    act(() => { radioCards[0]!.click() })
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Script Component Name"]')!
    act(() => { setFieldValue(nameInput, 'REST API Source') })
    const tierRadios = [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Execution Tier"] [role="radio"]')]
    act(() => { tierRadios[1]!.click() })

    const insertBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Insert on Canvas')!
    act(() => { insertBtn.click() })
    expect(onConfirm).toHaveBeenCalledWith({
      role: 'Source',
      name: 'REST API Source',
      tier: 'tierB',
      openEditor: false
    })

    const createCfgBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Create & Configure'))!
    act(() => { createCfgBtn.click() })
    expect(onConfirm).toHaveBeenLastCalledWith({
      role: 'Source',
      name: 'REST API Source',
      tier: 'tierB',
      openEditor: true
    })
  })

  it('hosts ScriptComponentEditor in SsisEditorModal: locks role when paths connected, edits input/output columns & connections, hides Input Columns for Source', async () => {
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: {
        inspectScriptTarget: vi.fn(async () => ({
          ok: true as const,
          value: {
            kind: 'scriptComponent' as const,
            targetId: 'Package\\DFT\\Parse JSON',
            displayName: 'Parse JSON',
            vstaProjectName: 'SC_aaaabbbbccccddddeeeeffff00001111',
            language: 'CSharp',
            entryPoint: 'Main',
            sourcePath: '',
            externalized: false,
            hasBinary: false,
            isLinked: false,
            tier: 'tierA' as const,
            readOnlyVariables: [],
            readWriteVariables: [],
            packages: [],
            sharedLibraries: [],
            initialized: true,
            role: 'Transform' as const
          }
        })),
        listSolutionCSharpLibraries: vi.fn(async () => ({ ok: true as const, value: { libraries: [], truncated: false } }))
      }
    }

    const comp: SsisDataFlowComponentDto = {
      id: 'Package\\DFT\\Parse JSON',
      refId: 'Package\\DFT\\Parse JSON',
      name: 'Parse JSON',
      componentClassId: 'Microsoft.ManagedComponentHost',
      kind: 'ScriptComponent',
      role: 'Transform',
      displayLabel: 'Script Component',
      inputs: [{ id: 'Package\\DFT\\Parse JSON.Inputs[Input 0]', refId: 'Package\\DFT\\Parse JSON.Inputs[Input 0]', name: 'Input 0', isErrorOut: false, columnCount: 0 }],
      outputs: [{ id: 'Package\\DFT\\Parse JSON.Outputs[Output 0]', refId: 'Package\\DFT\\Parse JSON.Outputs[Output 0]', name: 'Output 0', isErrorOut: false, synchronousInputId: 'Package\\DFT\\Parse JSON.Inputs[Input 0]', columnCount: 0 }],
      inputDetails: [{
        id: 'Package\\DFT\\Parse JSON.Inputs[Input 0]',
        refId: 'Package\\DFT\\Parse JSON.Inputs[Input 0]',
        name: 'Input 0',
        inputColumns: [],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'Package\\DFT\\Parse JSON.Outputs[Output 0]',
        refId: 'Package\\DFT\\Parse JSON.Outputs[Output 0]',
        name: 'Output 0',
        isErrorOut: false,
        synchronousInputId: 'Package\\DFT\\Parse JSON.Inputs[Input 0]',
        outputColumns: [],
        externalMetadataColumns: []
      }],
      columns: [],
      properties: [
        { name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost', dataType: 'System.String' },
        { name: 'VSTAProjectName', value: 'SC_aaaabbbbccccddddeeeeffff00001111', dataType: 'System.String' },
        { name: 'ScriptLanguage', value: 'CSharp', dataType: 'System.String' }
      ],
      connections: []
    }

    const onApply = vi.fn()
    const lockedMount = mount(createElement(SsisEditorModal, {
      target: {
        kind: 'component',
        component: comp,
        upstreamColumns: [{
          lineageId: 'Src.RawJson',
          name: 'RawJson',
          dataType: 'wstr',
          length: 4000,
          formattedType: 'wstr(4000)',
          componentId: 'Src',
          componentName: 'Src',
          originComponentId: 'Src',
          originComponentName: 'Src',
          isErrorColumn: false,
          isRenamed: false,
          hasBrokenLineage: false
        }],
        onApply
      },
      packageId: 'pkg-1',
      connections: [{
        id: 'conn-1',
        dtsId: '{CONN-1}',
        name: 'SalesDW',
        scope: 'project',
        kind: 'oledb',
        isSqlServerTarget: true
      } as SsisConnectionManagerView, {
        id: 'conn-2',
        dtsId: '{CONN-2}',
        name: 'Local',
        scope: 'package',
        kind: 'oledb',
        isSqlServerTarget: true
      } as SsisConnectionManagerView],
      hasConnectedPaths: true,
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })

    // Role select is locked because hasConnectedPaths === true
    const roleSelect = lockedMount.host.querySelector<HTMLSelectElement>('select[aria-label="Pipeline Role"]')!
    expect(roleSelect.disabled).toBe(true)
    expect(roleSelect.title).toContain('connected')

    // Input Columns tab: include RawJson and switch to ReadWrite
    const inTab = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes('Input Columns'))!
    act(() => { inTab.click() })
    const useCb = lockedMount.host.querySelector<HTMLInputElement>('input[aria-label="Include upstream column RawJson"]')!
    act(() => { useCb.click() })
    expect(lockedMount.host.textContent).toContain('Row.RawJson')
    const usageSel = lockedMount.host.querySelector<HTMLSelectElement>('select[aria-label="Usage Type for RawJson"]')!
    act(() => { setFieldValue(usageSel, 'readWrite') })

    // Inputs & Outputs tab: add output column
    const ioTab = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes('Inputs & Outputs'))!
    act(() => { ioTab.click() })
    const addOutColBtn = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Output Column'))!
    act(() => { addOutColBtn.click() })

    // Connections tab: add connection
    const connTab = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes('Connections'))!
    act(() => { connTab.click() })
    const addConnBtn = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Connection'))!
    act(() => { addConnBtn.click() })
    act(() => { addConnBtn.click() })
    const pickers = lockedMount.host.querySelectorAll<HTMLSelectElement>('select[aria-label^="Connection Manager for "]')
    act(() => { setFieldValue(pickers[1]!, 'Package.ConnectionManagers[Local]') })

    // Apply produces valid updated DTO
    const applyBtn = [...lockedMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
    await act(async () => {
      applyBtn.click()
      await Promise.resolve()
    })
    expect(onApply).toHaveBeenCalledTimes(1)
    const updatedComp = onApply.mock.calls[0]![0] as SsisDataFlowComponentDto
    const parsedBack = extractScriptComponentConfig(updatedComp)
    expect(parsedBack.inputColumns).toHaveLength(1)
    expect(parsedBack.inputColumns[0]?.usageType).toBe('readWrite')
    expect(parsedBack.outputs[0]?.columns).toHaveLength(1)
    expect(parsedBack.connections.map(connection => connection.connectionManagerId)).toEqual([
      '{CONN-1}:external', 'Package.ConnectionManagers[Local]'
    ])

    // Unlocked component can switch to Source, hiding Input Columns tab
    const unlockedMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'component', component: comp, upstreamColumns: [], onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      hasConnectedPaths: false,
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    const unlockedRole = unlockedMount.host.querySelector<HTMLSelectElement>('select[aria-label="Pipeline Role"]')!
    expect(unlockedRole.disabled).toBe(false)
    act(() => { setFieldValue(unlockedRole, 'Source') })
    const tabLabels = [...unlockedMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(t => t.textContent ?? '')
    expect(tabLabels.some(l => l.includes('Input Columns'))).toBe(false)
  })

  it('PromoteSharedScriptModal validates shared name, previews shared-scripts/<Name>, defaults removeLocalFolder to true, and surfaces ALREADY_EXISTS', async () => {
    const onPromote = vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'ALREADY_EXISTS', error: 'ALREADY_EXISTS' })
      .mockResolvedValueOnce({ ok: true })
    const onClose = vi.fn()

    const { host } = mount(createElement(PromoteSharedScriptModal, {
      scriptName: 'Normalize Payload',
      kind: 'scriptTask',
      packageName: 'LoadOrders.dtsx',
      sourcePath: 'scripts/LoadOrders/Normalize Payload',
      solutionName: 'SalesEtl.sln',
      onPromote,
      onClose
    }))

    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Shared Script Name"]')!
    const pathPreview = host.querySelector<HTMLInputElement>('input[aria-label="Shared Script Destination Path"]')!
    const removeCheck = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(nameInput.value).toBe('Normalize_Payload')
    expect(pathPreview.value).toBe('shared-scripts/Normalize_Payload')
    expect(removeCheck.checked).toBe(true)

    // Invalid name blocks submit
    act(() => { setFieldValue(nameInput, 'bad name/with slash') })
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submitBtn.disabled).toBe(true)

    // Valid name that hits server ALREADY_EXISTS stays open with clear message
    act(() => { setFieldValue(nameInput, 'AuditLogHelper') })
    expect(pathPreview.value).toBe('shared-scripts/AuditLogHelper')
    expect(submitBtn.disabled).toBe(false)
    await act(async () => {
      submitBtn.click()
      await Promise.resolve()
    })
    expect(onPromote).toHaveBeenCalledWith({ sharedName: 'AuditLogHelper', removeLocalFolder: true })
    expect(onClose).not.toHaveBeenCalled()
    expect(host.textContent).toContain('already exists in shared-scripts/')

    // Choosing a fresh name succeeds and closes modal
    act(() => { setFieldValue(nameInput, 'NormalizePayloadV2') })
    await act(async () => {
      submitBtn.click()
      await Promise.resolve()
    })
    expect(onPromote).toHaveBeenLastCalledWith({ sharedName: 'NormalizePayloadV2', removeLocalFolder: true })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Round 1 review regressions: preserves initialTier when unexternalized, locks tier when externalized, disables local card when linked, deduplicates output column names, and renders compact modals in-page', async () => {
    // 1. Unexternalized ScriptComponent with initialScriptTier='tierB' keeps Tier B after inspectScriptTarget returns tierA & externalized=false
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: {
        inspectScriptTarget: vi.fn(async () => ({
          ok: true as const,
          value: {
            kind: 'scriptComponent' as const,
            targetId: 'Package\\DFT\\TierBComp',
            displayName: 'TierBComp',
            vstaProjectName: 'SC_1234567890abcdef1234567890abcdef',
            language: 'CSharp',
            entryPoint: 'Main',
            sourcePath: '',
            externalized: false,
            hasBinary: false,
            isLinked: false,
            tier: 'tierA' as const,
            readOnlyVariables: [],
            readWriteVariables: [],
            packages: [],
            sharedLibraries: [],
            initialized: true,
            role: 'Transform' as const
          }
        })),
        listSolutionCSharpLibraries: vi.fn(async () => ({ ok: true as const, value: { libraries: [], truncated: false } }))
      }
    }

    const comp: SsisDataFlowComponentDto = {
      id: 'Package\\DFT\\TierBComp',
      refId: 'Package\\DFT\\TierBComp',
      name: 'TierBComp',
      componentClassId: 'Microsoft.ManagedComponentHost',
      kind: 'ScriptComponent',
      role: 'Transform',
      displayLabel: 'Script Component',
      inputs: [{ id: 'in-0', refId: 'in-0', name: 'Input 0', isErrorOut: false, columnCount: 0 }],
      outputs: [{ id: 'out-0', refId: 'out-0', name: 'Output 0', isErrorOut: false, synchronousInputId: 'in-0', columnCount: 0 }],
      inputDetails: [{ id: 'in-0', refId: 'in-0', name: 'Input 0', inputColumns: [], externalMetadataColumns: [] }],
      outputDetails: [{ id: 'out-0', refId: 'out-0', name: 'Output 0', isErrorOut: false, synchronousInputId: 'in-0', outputColumns: [], externalMetadataColumns: [] }],
      columns: [],
      properties: [{ name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost', dataType: 'System.String' }],
      connections: []
    }

    const tierBMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'component', component: comp, upstreamColumns: [], onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      initialScriptTier: 'tierB',
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    const tierRadios = [...tierBMount.host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Script Component Execution Tier"] [role="radio"]')]
    expect(tierRadios[1]?.getAttribute('aria-checked')).toBe('true')
    expect(tierRadios[0]?.disabled).toBe(false)

    // Output column deduplication after deleting OutputColumn1
    const ioTab = [...tierBMount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes('Inputs & Outputs'))!
    act(() => { ioTab.click() })
    const addOutBtn = [...tierBMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Output Column'))!
    act(() => { addOutBtn.click() })
    act(() => { addOutBtn.click() })
    const removeFirstBtn = tierBMount.host.querySelector<HTMLButtonElement>('button[aria-label="Remove Output Column OutputColumn1"]')!
    act(() => { removeFirstBtn.click() })
    act(() => { addOutBtn.click() })
    const outColNames = [...tierBMount.host.querySelectorAll<HTMLInputElement>('input[aria-label="Output Column Name"]')].map(i => i.value)
    expect(outColNames).toEqual(['OutputColumn2', 'OutputColumn3'])

    // 2. Externalized & linked ScriptTask disables tier switch and Package-Local Script card
    ;(window as unknown as { varia: unknown }).varia = {
      ssisStudio: {
        inspectScriptTarget: vi.fn(async () => ({
          ok: true as const,
          value: {
            kind: 'scriptTask' as const,
            targetId: 'Package\\LinkedTask',
            displayName: 'LinkedTask',
            vstaProjectName: 'ST_fedcba0987654321fedcba0987654321',
            language: 'CSharp',
            entryPoint: 'Main',
            sourcePath: 'shared-scripts/AuditLogHelper',
            externalized: true,
            hasBinary: false,
            isLinked: true,
            tier: 'tierB' as const,
            readOnlyVariables: [],
            readWriteVariables: [],
            packages: [],
            sharedLibraries: [],
            initialized: true
          }
        })),
        listSolutionCSharpLibraries: vi.fn(async () => ({ ok: true as const, value: { libraries: [], truncated: false } }))
      }
    }
    const linkedTask: SsisExecutableDto = {
      id: '{DDDD-4444}',
      refId: 'Package\\LinkedTask',
      dtsId: '{DDDD-4444}',
      objectName: 'LinkedTask',
      creationName: 'Microsoft.ScriptTask',
      executableType: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      isContainer: false,
      disabled: false,
      delayValidation: false,
      hasDataFlow: false,
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="ST_fedcba0987654321fedcba0987654321" Language="CSharp" EntryPoint="Main" /></DTS:ObjectData>'
    }
    const linkedMount = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: linkedTask, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    const taskTierRadios = [...linkedMount.host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Script Task Execution Tier"] [role="radio"]')]
    expect(taskTierRadios[1]?.getAttribute('aria-checked')).toBe('true')
    expect(taskTierRadios[0]?.disabled).toBe(true)
    expect(taskTierRadios[1]?.disabled).toBe(true)
    const modeRadios = [...linkedMount.host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Script Source Mode"] [role="radio"]')]
    expect(modeRadios[0]?.disabled).toBe(true)
    expect(modeRadios[1]?.getAttribute('aria-checked')).toBe('true')

    // 3. Compact modals render as centered in-page overlays (.modal-backdrop.ssis-editor-backdrop)
    const selectMount = mount(createElement(SelectScriptComponentTypeModal, {
      onConfirm: vi.fn(),
      onCancel: vi.fn()
    }))
    expect(selectMount.host.querySelector('.modal-backdrop.ssis-editor-backdrop > .ssis-editor-modal.is-compact')).not.toBeNull()

    const promoteMount = mount(createElement(PromoteSharedScriptModal, {
      scriptName: 'NormalizePayload',
      kind: 'scriptTask',
      onPromote: vi.fn(async () => ({ ok: true })),
      onClose: vi.fn()
    }))
    expect(promoteMount.host.querySelector('.modal-backdrop.ssis-editor-backdrop > .ssis-editor-modal.is-compact')).not.toBeNull()
  })
})
