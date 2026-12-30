// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisProjectSummary, SsisVaultListResult } from '../src/shared/ssis-studio/contracts'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import ConnectionManagerEditor from '../src/renderer/src/ssis-studio/ConnectionManagerEditor'
import DeployModal from '../src/renderer/src/ssis-studio/DeployModal'
import ExpressionEditorModal from '../src/renderer/src/ssis-studio/ExpressionEditorModal'
import ImportSsisdbModal from '../src/renderer/src/ssis-studio/ImportSsisdbModal'
import NewProjectModal from '../src/renderer/src/ssis-studio/NewProjectModal'
import UnlockModal from '../src/renderer/src/ssis-studio/UnlockModal'
import VaultModal from '../src/renderer/src/ssis-studio/VaultModal'
import ConditionalSplitEditor from '../src/renderer/src/ssis-studio/editors/ConditionalSplitEditor'
import ConstraintEditor from '../src/renderer/src/ssis-studio/editors/ConstraintEditor'
import DerivedColumnEditor from '../src/renderer/src/ssis-studio/editors/DerivedColumnEditor'
import ExecuteSqlEditor from '../src/renderer/src/ssis-studio/editors/ExecuteSqlEditor'
import FlatFileEditor from '../src/renderer/src/ssis-studio/editors/FlatFileEditor'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import LookupEditor from '../src/renderer/src/ssis-studio/editors/LookupEditor'
import { ForEachLoopEditor, ForLoopEditor } from '../src/renderer/src/ssis-studio/editors/LoopEditors'
import OleDbEditor from '../src/renderer/src/ssis-studio/editors/OleDbEditor'
import { stylesheetRules } from './fixtures/css-rules'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const sampleProject: SsisProjectSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'EnterpriseWarehouse',
  projectKey: '11111111-1111-4111-8111-111111111111',
  relativePath: 'EnterpriseWarehouse/EnterpriseWarehouse.dtproj',
  isExternal: false,
  trusted: true,
  state: 'loaded',
  vaultUnlocked: false,
  startup: true,
  deploymentModel: 'Project',
  targetServerVersion: 'SQLServer2022',
  protectionLevel: 'EncryptSensitiveWithPassword',
  requiresPassword: true,
  hasProjectParams: true,
  projectParamCount: 2,
  sensitiveParamCount: 1,
  packages: [{
    id: '22222222-2222-4222-8222-222222222222',
    name: 'LoadSales.dtsx',
    relativePath: 'LoadSales.dtsx',
    entryPoint: true,
    protectionLevel: 'DontSaveSensitive',
    executableCount: 4,
    hasLayoutSidecar: true
  }],
  connectionManagers: [],
  externalScripts: [],
  variaLayouts: []
}

const sampleConnections: readonly SsisConnectionManagerView[] = [{
  id: 'proj:{AAAA}',
  projectId: sampleProject.id,
  projectName: sampleProject.name,
  scope: 'project',
  dtsId: '{AAAA}',
  name: 'DW_Prod',
  creationName: 'OLEDB',
  kind: 'oledb',
  delayValidation: false,
  retainSameConnection: false,
  sanitizedConnectionString: 'Data Source=sql01;Initial Catalog=DW;Provider=MSOLEDBSQL.1;',
  hasPassword: false,
  secretSlotOwnerId: 'proj:{aaaa}',
  parsedFields: { server: 'sql01', database: 'DW', provider: 'MSOLEDBSQL.1', integratedSecurity: true, encrypt: true },
  propertyExpressions: [],
  isSqlServerTarget: true
}]

const sampleColumns: readonly SsisDataFlowColumnDto[] = [{
  lineageId: 'lid-1',
  name: 'CustomerId',
  dataType: 'i4',
  formattedType: 'int32',
  componentId: 'c-src',
  componentName: 'Src',
  originComponentId: 'c-src',
  originComponentName: 'Src',
  isErrorColumn: false,
  isRenamed: false,
  hasBrokenLineage: false
}]

const sampleExec = (overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto => ({
  id: '{1111}',
  refId: 'Package\\Execute SQL Task',
  dtsId: '{1111}',
  objectName: 'Execute SQL Task',
  creationName: 'Microsoft.ExecuteSQLTask',
  executableType: 'Microsoft.ExecuteSQLTask',
  kind: 'ExecuteSql',
  isContainer: false,
  disabled: false,
  delayValidation: false,
  hasDataFlow: false,
  dataFlowComponentCount: 0,
  propertyExpressions: [{ name: 'TimeOut', expression: '@[User::TimeoutSec]' }],
  executables: [],
  precedenceConstraints: [],
  eventHandlers: [],
  ...overrides
})

const sampleComp = (overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto => ({
  id: 'Package\\DFT\\Comp',
  refId: 'Package\\DFT\\Comp',
  name: 'Comp',
  componentClassId: 'Microsoft.DerivedColumn',
  kind: 'DerivedColumn',
  role: 'Transform',
  displayLabel: 'Derived Column',
  inputs: [{ id: 'in-1', refId: 'in-1', name: 'Input', isErrorOut: false, columnCount: 1 }],
  outputs: [{ id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false, columnCount: 1 }],
  columns: [],
  ...overrides
})

const sampleConstraint: SsisPrecedenceConstraintDto = {
  id: 'pc-1',
  refId: 'Package.PrecedenceConstraints[Constraint]',
  dtsId: '{2222}',
  objectName: 'Constraint',
  fromRefId: 'Package\\Step A',
  toRefId: 'Package\\Step B',
  value: 'Success',
  evalOp: 'ExpressionAndConstraint',
  expression: '@[User::Rows] > 0',
  logicalAnd: true,
  disabled: false
}

const sampleVault: SsisVaultListResult = {
  available: true,
  entries: [{ id: 'v-1', projectName: 'EnterpriseWarehouse', projectKey: sampleProject.projectKey, savedAt: '2026-12-04T12:00:00.000Z' }]
}

describe('PR 3C-4 SSIS Studio dialog alignment, baseline & layout invariants', () => {
  it('keeps standard dialog footers alongside 22px label rows, compact 20px fx buttons and 30px form controls', () => {
    const rules = stylesheetRules().filter(rule => rule.at.length === 0)
    const declMap = (selector: string) => {
      const found = new Map<string, string>()
      for (const rule of rules) {
        const parts = rule.selector.split(',').map(p => p.trim())
        if (parts.includes(selector)) {
          for (const d of rule.declarations) found.set(d.property, d.value)
        }
      }
      return found
    }

    // The discard question of an SSIS editor takes the place of the footer the editor drew itself.
    expect(declMap('.ssis-editor-modal:has(> .ssis-ed-confirm) .ssis-ed-footer').get('display')).toBe('none')

    // Uniform 22px label baselines across editors and modals (excluding .ssis-checkbox-row labels inside .ssis-form-field)
    for (const sel of ['.ssis-ed-label', '.ssis-ed-label-row', '.ssis-form-field > label:not(.ssis-checkbox-row)']) {
      const decls = declMap(sel)
      expect(decls.get('height'), sel).toBe('22px')
      expect(decls.get('min-height'), sel).toBe('22px')
      expect(decls.get('align-items'), sel).toBe('center')
    }
    expect(declMap('.ssis-form-field > label').size).toBe(0)

    // Flex-growing SQL wrapper accommodates 22px label + 4px gap + 186px SQL box without overflow
    expect(declMap('.ssis-ed-field-grow').get('min-height')).toBe('212px')

    // Numeric input widths use clean specificity without !important and proper cascade order
    const baseNumIdx = rules.findIndex(r => r.selector === '.ssis-ed-table .ui-field.ssis-ed-num-sm')
    const dcNumIdx = rules.findIndex(r => r.selector === '.ssis-ed-dc-table .ui-field.ssis-ed-num-sm')
    expect(baseNumIdx).toBeGreaterThan(-1)
    expect(dcNumIdx).toBeGreaterThan(baseNumIdx)
    expect(declMap('.ssis-ed-table .ui-field.ssis-ed-num-sm').get('width')).toBe('64px')
    expect(declMap('.ssis-ed-dc-table .ui-field.ssis-ed-num-sm').get('width')).toBe('52px')

    // Compact 20px fx button fits strictly inside the 22px label row
    const fxBtn = declMap('.ssis-ed-fx-btn')
    expect(fxBtn.get('height')).toBe('20px')
    expect(fxBtn.get('line-height')).toBe('1')
    expect(fxBtn.get('box-sizing')).toBe('border-box')

    // Multi-column form grids align bottoms of controls cleanly
    for (const sel of ['.ssis-ed-grid-2', '.ssis-ed-grid-3', '.ssis-ed-grid-4', '.ssis-form-grid', '.ssis-cm-form-grid']) {
      expect(declMap(sel).get('align-items'), sel).toBe('end')
    }

    // Execution Tier is shorter than its neighbour, and only Transformation has the 20px Default badge.
    expect(declMap('.ssis-ed-grid-2.ssis-script-ed-fields').get('align-items')).toBe('start')
    expect(declMap('.ssis-script-ed-fields .ssis-ed-inline-add').get('padding-top')).toBe('0')
    expect(declMap('.ssis-script-ed-mode-grid.is-three .ssis-script-ed-mode-card-head').get('min-height')).toBe('20px')

    // The same actions as SQL Workbench, including the warning fill when the question replaces them.
    expect(declMap(':root').get('--varia-control')).toBe('26px')
    expect(declMap('.ui-button').get('--ui-control-height')).toBe('var(--varia-control)')
    expect(declMap('.ui-button').get('min-height')).toBe('var(--ui-control-height)')
    expect(declMap('.connection-footer').get('padding')).toBe('var(--varia-space-2) var(--varia-space-4)')
    expect(declMap('.connection-footer').has('background')).toBe(false)
    expect(declMap('.dialog-footer.is-wrap').get('flex-wrap')).toBe('wrap')
    for (const note of ['.ssis-bp-update-footer-note', '.ssis-port-mig-hint', '.ssis-rwf-footer-note']) {
      const status = declMap(`.dialog-footer > ${note}`)
      expect(status.get('min-width'), note).toBe('min(100%, 24ch)')
      expect(status.get('overflow-wrap'), note).toBe('anywhere')
    }
    expect(declMap('.ssis-ext-modal .dialog-footer > .options-staged').get('min-width')).toBe('max-content')
    expect(declMap('.dialog-footer.is-confirming').get('background')).toBe('var(--varia-statusPill-warningBackground)')
    expect(declMap('.dialog-footer.is-confirming').get('color')).toBe('var(--varia-statusPill-warningForeground)')
    const overrides = rules.filter(rule => rule.selector.includes('.ssis-')
      && /\.(?:dialog-footer|connection-footer|ssis-ed-footer)(?![\w-])/.test(rule.selector)
      && rule.declarations.some(d => /^(?:padding|background|border-top|height|min-height)/.test(d.property)))
    expect(overrides.map(rule => rule.selector)).toEqual([])

    // The larger buttons and fields in the form are independent of the footer.
    for (const sel of [
      '.ssis-ed-field > .ui-field:not(textarea)',
      '.ssis-ed-workbench-btn',
      '.ssis-ed-table .ui-field'
    ]) {
      const decls = declMap(sel)
      expect(decls.get('height'), sel).toBe('30px')
      expect(decls.get('box-sizing'), sel).toBe('border-box')
    }

    // Flex-growing diff table and import catalog list expand in resizable / maximizable OS windows
    expect(declMap('.ssis-diff-section').get('flex')).toBe('1 1 auto')
    expect(declMap('.dialog-window-root .ssis-diff-table-wrap').get('max-height')).toBe('none')
    expect(declMap('.dialog-window-root .ssis-import-catalog-list').get('max-height')).toBe('none')

    // Flex-column body containers ready for resizable / maximizable OS windows
    for (const sel of ['.ssis-ed-body', '.ssis-ed-stack', '.ssis-modal-body', '.ssis-expr-body', '.ssis-cm-editor-body']) {
      const decls = declMap(sel)
      expect(decls.get('display'), sel).toBe('flex')
      expect(decls.get('flex-direction'), sel).toBe('column')
      expect(decls.get('flex'), sel).toBe('1')
      expect(decls.get('min-height'), sel).toBe('0')
    }

    // Lopsided vertical checkbox column class is retired in favor of horizontal option strips
    expect(declMap('.ssis-ed-checks-col').size).toBe(0)
    expect(declMap('.ssis-ed-options-strip').get('display')).toBe('flex')
  })

  it('renders ExecuteSqlEditor with 3-column aligned settings row, horizontal Options strip, flex-growing SQL field, and valid table action cells', () => {
    const host = mount(createElement(ExecuteSqlEditor, {
      executable: sampleExec(),
      projectId: sampleProject.id,
      packageId: sampleProject.packages[0]!.id,
      connections: sampleConnections,
      onApply: vi.fn(),
      onCancel: vi.fn(),
      onOpenInSqlWorkbench: vi.fn(async () => {})
    }))

    expect(host.querySelectorAll('.connection-footer.dialog-footer')).toHaveLength(1)
    expect(host.querySelector('.ssis-ed-grid-4')).toBeNull()
    expect(host.querySelector('.ssis-ed-checks-col')).toBeNull()
    const grid3 = host.querySelector('.ssis-ed-grid-3')
    expect(grid3).not.toBeNull()
    expect(grid3?.querySelectorAll('.ssis-ed-field')).toHaveLength(3)

    const optionsStrip = host.querySelector('.ssis-ed-options-strip')
    expect(optionsStrip).not.toBeNull()
    expect(optionsStrip?.querySelectorAll('input[type="checkbox"]')).toHaveLength(3)
    expect(host.querySelector('.ssis-ed-field-grow')).not.toBeNull()

    // Switch to Expressions tab and confirm action buttons wrap inside <td class="ssis-ed-actions-cell">
    const exprTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Expressions'))!
    act(() => { exprTab.click() })
    expect(host.querySelector('td.ssis-ed-row-actions')).toBeNull()
    expect(host.querySelector('td.ssis-ed-actions-cell .ssis-ed-row-actions')).not.toBeNull()
  })

  it('renders SSIS dialogs and editor actions in a single shared footer with standard buttons', () => {
    const cases: readonly { readonly name: string; readonly el: ReturnType<typeof createElement> }[] = [
      {
        name: 'DerivedColumnEditor',
        el: createElement(DerivedColumnEditor, { component: sampleComp(), upstreamColumns: sampleColumns, packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'LookupEditor',
        el: createElement(LookupEditor, { component: sampleComp({ kind: 'Lookup' }), upstreamColumns: sampleColumns, connections: sampleConnections, onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'ConditionalSplitEditor',
        el: createElement(ConditionalSplitEditor, { component: sampleComp({ kind: 'ConditionalSplit' }), upstreamColumns: sampleColumns, packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'OleDbSource',
        el: createElement(OleDbEditor, { component: sampleComp({ kind: 'OleDbSource', role: 'Source' }), upstreamColumns: [], connections: sampleConnections, onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'OleDbDestination',
        el: createElement(OleDbEditor, { component: sampleComp({ kind: 'OleDbDestination', role: 'Destination' }), upstreamColumns: sampleColumns, connections: sampleConnections, onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'FlatFileSource',
        el: createElement(FlatFileEditor, { component: sampleComp({ kind: 'FlatFileSource', role: 'Source' }), upstreamColumns: [], connections: sampleConnections, onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'FlatFileDestination',
        el: createElement(FlatFileEditor, { component: sampleComp({ kind: 'FlatFileDestination', role: 'Destination' }), upstreamColumns: sampleColumns, connections: sampleConnections, onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'ForLoopEditor',
        el: createElement(ForLoopEditor, { executable: sampleExec({ kind: 'ForLoop' }), packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'ForEachLoopEditor',
        el: createElement(ForEachLoopEditor, { executable: sampleExec({ kind: 'ForEachLoop' }), packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'ConstraintEditor',
        el: createElement(ConstraintEditor, { constraint: sampleConstraint, fromLabel: 'Step A', toLabel: 'Step B', packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'GenericPropertyGrid (executable)',
        el: createElement(GenericPropertyGrid, { mode: 'executable', executable: sampleExec({ kind: 'FileSystem' }), packageId: 'p1', onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'GenericPropertyGrid (component)',
        el: createElement(GenericPropertyGrid, { mode: 'component', component: sampleComp({ kind: 'Aggregate' }), onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'ConnectionManagerEditor',
        el: createElement(ConnectionManagerEditor, { mode: 'edit', project: sampleProject, initialConnection: sampleConnections[0], trusted: true, onSave: vi.fn(async () => {}), onTest: vi.fn(async () => ({ ok: true, status: 'succeeded' as const, engine: 'sqlclient' as const, elapsedMs: 5, message: 'OK' })), onClose: vi.fn() })
      },
      {
        name: 'NewProjectModal',
        el: createElement(NewProjectModal, { initialMode: 'newSolution', canAddToSolution: true, openSolutionName: 'Contoso', vaultAvailable: true, onPickFolder: vi.fn(async () => null), onCreate: vi.fn(async () => {}), onClose: vi.fn() })
      },
      {
        name: 'VaultModal',
        el: createElement(VaultModal, { vault: sampleVault, busy: false, onForget: vi.fn(async () => {}), onForgetAll: vi.fn(async () => {}), onClose: vi.fn() })
      },
      {
        name: 'UnlockModal',
        el: createElement(UnlockModal, { project: sampleProject, otherLockedCount: 1, vaultAvailable: true, onUnlock: vi.fn(async () => {}), onUnloadInstead: vi.fn(async () => {}), onClose: vi.fn() })
      },
      {
        name: 'ExpressionEditorModal',
        el: createElement(ExpressionEditorModal, { request: { projectId: sampleProject.id, targetLabel: 'Task', propertyName: 'TimeOut', initialExpression: '' }, evaluate: vi.fn(async () => ({ valid: true, isNull: false, resultType: 'DT_I4', resultValue: '30', diagnostics: [], tokens: [], referencedVariables: [] })), onApply: vi.fn(), onCancel: vi.fn() })
      },
      {
        name: 'DeployModal',
        el: createElement(DeployModal, { projects: [sampleProject], connections: [], onTrustWorkspace: vi.fn(async () => {}), onBuild: vi.fn(async () => ({}) as never), onListCatalog: vi.fn(async () => ({}) as never), onDiff: vi.fn(async () => ({}) as never), onDeploy: vi.fn(async () => ({}) as never), onCancelRequest: vi.fn(async () => {}), onClose: vi.fn() })
      },
      {
        name: 'ImportSsisdbModal',
        el: createElement(ImportSsisdbModal, { connections: [], onListCatalog: vi.fn(async () => ({}) as never), onPickIspacFile: vi.fn(async () => null), onPickFolder: vi.fn(async () => null), onImport: vi.fn(async () => ({}) as never), onCancelRequest: vi.fn(async () => {}), onClose: vi.fn() })
      }
    ]

    for (const item of cases) {
      const host = mount(item.el)
      expect(host.querySelector('.ssis-ed-checks-col'), `${item.name} must not use lopsided .ssis-ed-checks-col`).toBeNull()
      expect(host.querySelector('td.ssis-ed-row-actions'), `${item.name} must wrap row actions inside td.ssis-ed-actions-cell`).toBeNull()
      expect(host.querySelectorAll('.connection-footer.dialog-footer'), item.name).toHaveLength(1)
      const footerButtons = host.querySelectorAll('.dialog-footer button')
      expect(footerButtons.length, `${item.name} footer buttons`).toBeGreaterThanOrEqual(2)
      for (const btn of footerButtons) {
        expect(btn.matches('.ui-button:not([data-control-size="dense"])'), `${item.name} standard footer button "${btn.textContent}"`).toBe(true)
      }
    }
  })
})

it('gives up a project card\'s version and the Variables filters before a name or a title', () => {
  const rules = stylesheetRules()
  const valueOf = (selector: string, property: string) => rules.find(rule => !rule.at.length && rule.selector === selector)?.declarations.find(item => item.property === property)?.value
  // The version wraps onto a second line the row does not show; the name's group may fill the first.
  expect(valueOf('.ssis-project-card-top', 'flex-wrap')).toBe('wrap')
  expect(valueOf('.ssis-project-card-top', 'overflow')).toBe('hidden')
  expect(valueOf('.ssis-project-card-top', 'height')).toBeDefined()
  expect(valueOf('.ssis-project-card-name', 'max-width')).toBe('100%')

  // At every width the pane has exactly one title. Only the package name gets an ellipsis beside the count.
  const hidden = rules.filter(rule => rule.declarations.some(item => item.property === 'display' && item.value === 'none' || item.property === 'visibility' && item.value === 'hidden'))
  const hidesLabel = hidden.filter(rule => /\.ssis-dock-title$|\.ssis-dock-pkg-name$|\.ssis-dock-title-group > \.ssis-pill/.test(rule.selector))
  expect(hidesLabel.map(rule => [rule.at, rule.selector])).toEqual([
    [[], ':is(.popout-window, .dock-pane[data-pane-tabbed]) .ssis-dock-title-group > .ssis-dock-title']
  ])
  const name = '.ssis-dock-title-group > .ssis-dock-pkg-name'
  expect([valueOf(name, 'overflow'), valueOf(name, 'text-overflow')]).toEqual(['hidden', 'ellipsis'])
  // Then Save is an icon, and in a pane docked at the side the filters have their own row, reached after the buttons above it.
  expect(rules.find(rule => rule.at[0] === '@container ssis-variables (width < 630px)' && rule.selector.endsWith('.reserved-label'))?.declarations).toContainEqual({ property: 'position', value: 'absolute' })
  const narrow = rules.filter(rule => rule.at[0] === '@container ssis-variables (width < 520px)')
  expect(narrow.find(rule => rule.selector.startsWith('.ssis-dock-bar'))?.declarations).toEqual(expect.arrayContaining([{ property: 'flex-wrap', value: 'wrap' }, { property: 'reading-flow', value: 'flex-visual' }]))
  expect(narrow.find(rule => rule.selector === '.ssis-vars-filters')?.declarations).toEqual(expect.arrayContaining([{ property: 'order', value: '1' }, { property: 'flex', value: '1 0 100%' }]))
})
