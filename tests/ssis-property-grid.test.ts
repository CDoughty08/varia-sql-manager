// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { registerExpressionEditorHook } from '../src/shared/ssis-studio/expression-hook'
import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'
import {
  MULTI_VALUE_PLACEHOLDER,
  type SsisPropertyDescriptor
} from '../src/shared/ssis-studio/properties'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import SsisPropertyGrid from '../src/renderer/src/ssis-studio/properties/SsisPropertyGrid'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  act(() => { root.render(element) })
  return {
    host,
    rerender: (next: ReturnType<typeof createElement>) => act(() => { root.render(next) })
  }
}

function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function pressKey(el: HTMLElement, key: string) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

function blurEl(el: HTMLElement) {
  el.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
  el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
}

function sampleDescriptors(): readonly SsisPropertyDescriptor[] {
  return [
    {
      id: 'exec:objectName',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: 'LoadSales',
      supportsExpression: true,
      expressionName: 'Name',
      description: 'Display name of the task.'
    },
    {
      id: 'exec:description',
      xmlKey: 'DTS:Description',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: 'Nightly ETL',
      defaultValue: '',
      supportsExpression: true,
      expressionName: 'Description',
      description: 'Optional description of the task.'
    },
    {
      id: 'exec:creationName',
      xmlKey: 'DTS:CreationName',
      label: 'CreationName',
      category: 'General',
      type: 'readonly',
      value: 'Microsoft.ExecuteSQLTask',
      readOnly: true,
      description: 'SSIS runtime class.'
    },
    {
      id: 'attr:DTS:MaxErrorCount',
      xmlKey: 'DTS:MaxErrorCount',
      label: 'MaximumErrorCount',
      category: 'Execution',
      type: 'number',
      value: '5',
      defaultValue: '1',
      min: 0,
      max: 100,
      supportsExpression: true,
      expressionName: 'MaximumErrorCount',
      description: 'Maximum errors before failing.'
    },
    {
      id: 'exec:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'Execution',
      type: 'boolean',
      value: 'False',
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DelayValidation',
      expression: '@[$Project::DelayVal]',
      description: 'Delays validation until runtime.'
    },
    {
      id: 'attr:DTS:TransactionOption',
      xmlKey: 'DTS:TransactionOption',
      label: 'TransactionOption',
      category: 'Transactions',
      type: 'enum',
      value: '1',
      defaultValue: '1',
      options: [
        { value: '0', label: '0 (NotSupported)' },
        { value: '1', label: '1 (Supported)' },
        { value: '2', label: '2 (Required)' }
      ],
      warning: 'Distributed transactions require MSDTC.',
      description: 'Transaction participation.'
    },
    {
      id: 'conn:password',
      xmlKey: 'Password',
      label: 'Password',
      category: 'Connection',
      type: 'secret',
      value: '',
      hasSecret: true,
      description: 'Write-only connection secret.'
    },
    {
      id: 'customAttr:DTS:Owner',
      xmlKey: 'DTS:Owner',
      label: 'DTS:Owner',
      category: 'Custom Attributes',
      type: 'string',
      value: 'DataEng',
      isCustom: true,
      description: 'Custom XML attribute.'
    }
  ]
}

function makeExec(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: '{11111111-1111-1111-1111-111111111111}',
    refId: 'Package\\Exec1',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    objectName: 'Exec1',
    creationName: 'Microsoft.ExecuteSQLTask',
    executableType: 'Microsoft.ExecuteSQLTask',
    kind: 'ExecuteSql',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    ...overrides
  }
}

function makeComponent(overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id: 'comp-1',
    refId: 'Package\\DFT\\Comp1',
    name: 'SourceOrders',
    description: 'Reads orders table',
    componentClassId: 'Microsoft.OLEDBSource',
    kind: 'OleDbSource',
    role: 'Source',
    displayLabel: 'OLE DB Source',
    inputs: [],
    outputs: [{ id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false, columnCount: 0 }],
    columns: [],
    properties: [
      { name: 'SqlCommand', value: 'SELECT 1', dataType: 'System.String' },
      { name: 'CommandTimeout', value: '30', dataType: 'System.Int32' }
    ],
    ...overrides
  }
}

describe('SsisPropertyGrid', () => {
  describe('a value typed while the package cannot be changed', () => {
    const start = (label: string, typed: string) => {
      let locked = true, free!: () => void
      const freed = new Promise<void>(resolve => { free = resolve })
      const applyValue = vi.fn(), onTypedLost = vi.fn(), refuseEdit = vi.fn(() => locked && freed)
      const grid = (more: { readonly descriptors?: readonly SsisPropertyDescriptor[]; readonly targetKey?: string } = {}) =>
        createElement(SsisPropertyGrid, { targetKey: 'exec:1', descriptors: sampleDescriptors(), onChange: applyValue, refuseEdit, onTypedLost, ...more })
      const view = mount(grid()), field = () => view.host.querySelector<HTMLInputElement>(`.ssis-props-val input[aria-label="${label}"]`)!
      act(() => { field().focus(); setFieldValue(field(), typed) })
      act(() => blurEl(field()))
      expect(refuseEdit.mock.lastCall).toEqual([true])
      expect(applyValue).not.toHaveBeenCalled()
      expect(field().value).toBe(typed)
      return { ...view, grid, field, applyValue, lost: () => onTypedLost.mock.calls.map(([item]) => (item as SsisPropertyDescriptor).label), end: () => act(async () => { locked = false; free() }) }
    }
    const changed = (id: string, change: Partial<SsisPropertyDescriptor>) => sampleDescriptors().map(item => item.id === id ? { ...item, ...change } : item)

    it.each([['Description', 'exec:description', 'Typed'], ['MaximumErrorCount', 'attr:DTS:MaxErrorCount', '7'], ['Password', 'conn:password', 'typed']])('stays in the field of %s and is applied once after that', async (label, id, typed) => {
      const { applyValue, lost, end } = start(label, typed)
      await end()
      expect(applyValue.mock.calls).toEqual([[id, typed]])
      expect(lost()).toEqual([])
    })

    it.each(['Description', 'MaximumErrorCount', 'Password'])('is not applied from the field of %s once it is taken back', async label => {
      const { field, applyValue, lost, end } = start(label, '7')
      act(() => pressKey(field(), 'Escape'))
      await end()
      expect(applyValue).not.toHaveBeenCalled()
      expect(lost()).toEqual([])
    })

    it('is reported when the property gets another value, and not when it gets the same one', async () => {
      const other = start('Description', 'Typed')
      other.rerender(other.grid({ descriptors: changed('exec:description', { value: 'Other' }) }))
      expect(other.field().value).toBe('Other')
      expect(other.lost()).toEqual(['Description'])
      await other.end()
      expect(other.applyValue).not.toHaveBeenCalled()
      const same = start('Description', 'Typed')
      same.rerender(same.grid({ descriptors: changed('exec:description', { value: 'Typed' }) }))
      expect(same.lost()).toEqual([])
    })

    it('is reported when its field goes, or can no longer be typed in', async () => {
      const gone = start('Description', 'Typed')
      gone.rerender(gone.grid({ descriptors: sampleDescriptors().filter(item => item.id !== 'exec:description') }))
      expect(gone.lost()).toEqual(['Description'])
      const locked = start('Description', 'Typed')
      locked.rerender(locked.grid({ descriptors: changed('exec:description', { expression: '@[User::Text]' }) }))
      await locked.end()
      expect(locked.lost()).toEqual(['Description'])
      expect(locked.field().value).toBe('Nightly ETL')
      expect([...gone.applyValue.mock.calls, ...locked.applyValue.mock.calls]).toEqual([])
    })
  })

  it('switches between Categorized and Alphabetical sort modes and collapses categories', () => {
    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't1',
      onChange: vi.fn()
    }))

    const catBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Categorized"]')!
    const azBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Alphabetical"]')!
    expect(catBtn.getAttribute('aria-pressed')).toBe('true')
    expect(azBtn.getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelectorAll('.ssis-props-category').length).toBeGreaterThanOrEqual(4)
    expect([...host.querySelectorAll('.ssis-props-cat-title')].map(title => title.textContent)).toContain('Custom attributes')

    // Collapse General category
    const generalHdr = [...host.querySelectorAll<HTMLButtonElement>('.ssis-props-cat-hdr')].find(b => b.textContent?.includes('General'))!
    expect(generalHdr.getAttribute('aria-expanded')).toBe('true')
    act(() => { generalHdr.click() })
    expect(generalHdr.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('input[aria-label="Name"]')).toBeNull()

    // Switch to Alphabetical: flat sorted list without category sections
    act(() => { azBtn.click() })
    expect(catBtn.getAttribute('aria-pressed')).toBe('false')
    expect(azBtn.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelectorAll('.ssis-props-category')).toHaveLength(0)

    const labels = [...host.querySelectorAll('.ssis-props-label')].map(el => el.textContent)
    const sorted = [...labels].sort((a, b) => (a ?? '').localeCompare(b ?? '', 'en', { sensitivity: 'base' }))
    expect(labels).toEqual(sorted)
  })

  it('filters with Filter Properties, Modified chip, and Expressions (fx) chip with accurate counts', () => {
    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't1',
      onChange: vi.fn()
    }))

    const chips = [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Filter Properties"] [role="radio"]')]
    const allChip = chips.find(b => b.textContent?.includes('All'))!
    const modChip = chips.find(b => b.textContent?.includes('Modified'))!
    const fxChip = host.querySelector<HTMLButtonElement>('button[aria-label*="Expressions"]')!

    expect(allChip.getAttribute('aria-checked')).toBe('true')
    expect(allChip.textContent).toContain('8')
    // Modified: Description (non-empty), MaximumErrorCount (5 != 1), DelayValidation (has fx), DTS:Owner (custom) => 4
    expect(modChip.textContent).toContain('4')
    expect(fxChip.textContent).toContain('fx')
    expect(fxChip.textContent).toContain('1')

    // Click Modified chip
    act(() => { modChip.click() })
    expect(modChip.getAttribute('aria-checked')).toBe('true')
    expect(host.querySelectorAll('.ssis-props-row')).toHaveLength(4)

    // Click fx chip
    act(() => { fxChip.click() })
    expect(fxChip.getAttribute('aria-checked')).toBe('true')
    const fxRows = [...host.querySelectorAll('.ssis-props-row')]
    expect(fxRows).toHaveLength(1)
    expect(fxRows[0]!.textContent).toContain('DelayValidation')

    // Back to All and search by XML key / expression / label
    act(() => { allChip.click() })
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter Properties"]')!
    act(() => { setFieldValue(search, 'MSDTC') })
    expect(host.querySelectorAll('.ssis-props-row')).toHaveLength(0)

    act(() => { setFieldValue(search, 'MaxErrorCount') })
    expect(host.querySelectorAll('.ssis-props-row')).toHaveLength(1)
    expect(host.querySelector('input[aria-label="MaximumErrorCount"]')).toBeTruthy()
  })

  it('commits string/number on Enter and blur, reverts on Escape, and rejects invalid numbers with aria-invalid', () => {
    const onChange = vi.fn()
    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't1',
      onChange
    }))

    // String commits on Enter
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    act(() => {
      setFieldValue(nameInput, 'LoadOrders')
      pressKey(nameInput, 'Enter')
    })
    expect(onChange).toHaveBeenCalledWith('exec:objectName', 'LoadOrders')

    // String commits on blur
    const descInput = host.querySelector<HTMLInputElement>('input[aria-label="Description"]')!
    act(() => {
      setFieldValue(descInput, 'Updated desc')
      blurEl(descInput)
    })
    expect(onChange).toHaveBeenCalledWith('exec:description', 'Updated desc')

    // Escape reverts without committing
    onChange.mockClear()
    act(() => {
      setFieldValue(descInput, 'Will revert')
      pressKey(descInput, 'Escape')
    })
    expect(descInput.value).toBe('Nightly ETL')
    expect(onChange).not.toHaveBeenCalled()

    // Invalid non-integer number shows aria-invalid while typing, then reverts and clears aria-invalid on commit
    const maxErrInput = host.querySelector<HTMLInputElement>('input[aria-label="MaximumErrorCount"]')!
    act(() => { setFieldValue(maxErrInput, 'abc') })
    expect(maxErrInput.getAttribute('aria-invalid')).toBe('true')
    act(() => { pressKey(maxErrInput, 'Enter') })
    expect(onChange).not.toHaveBeenCalled()
    expect(maxErrInput.value).toBe('5')
    expect(maxErrInput.getAttribute('aria-invalid')).toBeNull()

    // Out-of-range number (> max 100) marks invalid while typing, then reverts cleanly and clears aria-invalid on blur
    act(() => { setFieldValue(maxErrInput, '250') })
    expect(maxErrInput.getAttribute('aria-invalid')).toBe('true')
    act(() => { blurEl(maxErrInput) })
    expect(onChange).not.toHaveBeenCalled()
    expect(maxErrInput.value).toBe('5')
    expect(maxErrInput.getAttribute('aria-invalid')).toBeNull()

    // Valid integer within [0, 100] clears aria-invalid and commits
    act(() => {
      setFieldValue(maxErrInput, '12')
      pressKey(maxErrInput, 'Enter')
    })
    expect(maxErrInput.getAttribute('aria-invalid')).toBeNull()
    expect(onChange).toHaveBeenCalledWith('attr:DTS:MaxErrorCount', '12')
  })

  it('commits enum on change, supports hover Reset, bound expression strip & read-only value, and description box', () => {
    const onChange = vi.fn()
    const onEditExpression = vi.fn()
    const onFocusDescriptor = vi.fn()
    const { host, rerender } = mount(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't1',
      onChange,
      onEditExpression,
      onFocusDescriptor
    }))

    // Enum commits immediately on change
    const txSelect = host.querySelector<HTMLSelectElement>('select[aria-label="TransactionOption"]')!
    act(() => { setFieldValue(txSelect, '2') })
    expect(onChange).toHaveBeenCalledWith('attr:DTS:TransactionOption', '2')

    // Warning icon with title present on TransactionOption row
    const warnEl = host.querySelector<HTMLElement>('[data-descriptor-id="attr:DTS:TransactionOption"] .ssis-props-warn-icon')!
    expect(warnEl.getAttribute('title')).toBe('Distributed transactions require MSDTC.')

    // Focus row -> Property description box shows label, xmlKey, default, description, warning
    const txRow = host.querySelector<HTMLElement>('[data-descriptor-id="attr:DTS:TransactionOption"]')!
    act(() => { txRow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(onFocusDescriptor).toHaveBeenCalledWith(expect.objectContaining({ id: 'attr:DTS:TransactionOption' }))

    const descBox = host.querySelector<HTMLElement>('section[aria-label="Property description"]')!
    expect(descBox.textContent).toContain('TransactionOption')
    expect(descBox.textContent).toContain('DTS:TransactionOption')
    expect(descBox.textContent).toContain('Default: 1')
    expect(descBox.textContent).toContain('Transaction participation.')
    expect(descBox.textContent).toContain('Distributed transactions require MSDTC.')

    // Reset button on modified MaximumErrorCount calls onChange(id, undefined)
    const resetBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reset MaximumErrorCount"]')!
    act(() => { resetBtn.click() })
    expect(onChange).toHaveBeenCalledWith('attr:DTS:MaxErrorCount', undefined)

    // Expression-bound DelayValidation shows monospace strip `fx = ...`, is clickable, and value select is disabled
    const delaySelect = host.querySelector<HTMLSelectElement>('select[aria-label="DelayValidation"]')!
    expect(delaySelect.disabled).toBe(true)
    const fxStrip = host.querySelector<HTMLButtonElement>('.ssis-props-fx-strip')!
    expect(fxStrip.textContent).toBe('fx = @[$Project::DelayVal]')
    act(() => { fxStrip.click() })
    expect(onEditExpression).toHaveBeenCalledWith(expect.objectContaining({ id: 'exec:delayValidation' }))

    // Inline fx trigger button also calls onEditExpression
    const nameFxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for Name"]')!
    act(() => { nameFxBtn.click() })
    expect(onEditExpression).toHaveBeenCalledWith(expect.objectContaining({ id: 'exec:objectName' }))

    // Changing targetKey resets focused description box
    rerender(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't2',
      onChange,
      onEditExpression,
      onFocusDescriptor
    }))
    expect(descBox.textContent).toContain('Property description')
  })

  it('shows long text whole in a tooltip and in one line at rest, unspelled, and drops a refused value\'s message with its object', () => {
    const text = (id: string, value: string, over: object = {}): SsisPropertyDescriptor => ({ id, xmlKey: id, label: id, category: 'Task Properties', type: 'string', value, description: '', ...over })
    const grid = (targetKey: string, more: readonly SsisPropertyDescriptor[] = []) => createElement(SsisPropertyGrid, {
      descriptors: [text('Expression', '@[User::Tag] = 1', { multiline: true }), text('Message', 'Hello,\r\ndone', { multiline: true }), text('Path', 'C:\\Data'), ...more], targetKey, onChange: vi.fn(), checkValue: () => 'Too long.'
    })
    const { host, rerender } = mount(grid('t1'))
    const field = (label: string) => host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!
    for (const [label, title] of [['Expression', '@[User::Tag] = 1'], ['Message', 'Hello,\r\ndone'], ['Path', 'C:\\Data']] as const) {
      expect(field(label).getAttribute('spellcheck'), label).toBe('false')
      expect(field(label).title, label).toBe(title)
    }
    expect([...host.querySelectorAll('.ssis-props-lines')].map(item => [item.textContent, item.nextElementSibling])).toEqual([['Hello,\ndone', field('Message')]])

    act(() => { setFieldValue(field('Path') as HTMLInputElement, 'C:\\Data\\In') })
    expect(field('Path').title).toBe('')
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Path: Too long.')
    rerender(grid('t2'))
    expect(host.querySelector('[role="alert"]')).toBeNull()

    // Only names longer than those of tasks and components widen their column, and not an attribute's own.
    const widened = () => host.querySelector('.ssis-props-root')!.classList.contains('has-long-names')
    rerender(grid('t3', [text('IsDestinationPathVariable', ''), text('DTS:SomeVeryLongCustomAttributeName', '', { isCustom: true })]))
    expect(widened()).toBe(false)
    rerender(grid('p', [text('SuppressConfigurationWarnings', '')]))
    expect(widened()).toBe(true)
  })

  it('handles write-only secret inputs and mixed multi-select placeholders', () => {
    const onChange = vi.fn()
    const descriptors: readonly SsisPropertyDescriptor[] = [
      {
        id: 'sec:set',
        xmlKey: 'Password',
        label: 'Password',
        category: 'Connection',
        type: 'secret',
        value: '',
        hasSecret: true,
        description: 'Set secret.'
      },
      {
        id: 'sec:unset',
        xmlKey: 'ApiKey',
        label: 'ApiKey',
        category: 'Connection',
        type: 'secret',
        value: '',
        hasSecret: false,
        description: 'Unset secret.'
      },
      {
        id: 'multi:maxErr',
        xmlKey: 'DTS:MaxErrorCount',
        label: 'MaximumErrorCount',
        category: 'Execution',
        type: 'number',
        value: '',
        defaultValue: '1',
        min: 0,
        isMixed: true,
        description: 'Mixed number.'
      },
      {
        id: 'multi:disabled',
        xmlKey: 'DTS:Disabled',
        label: 'Disabled',
        category: 'General',
        type: 'boolean',
        value: '',
        defaultValue: 'False',
        isMixed: true,
        description: 'Mixed bool.'
      }
    ]

    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors,
      targetKey: 'mixed-1',
      onChange
    }))

    const setPwd = host.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
    const unsetPwd = host.querySelector<HTMLInputElement>('input[aria-label="ApiKey"]')!
    expect(setPwd.type).toBe('password')
    expect(setPwd.placeholder).toBe('(Set)')
    expect(unsetPwd.placeholder).toBe('(Not set)')

    // Secret sends typed value once on Enter and immediately clears
    act(() => {
      setFieldValue(setPwd, 's3cr3t!')
      pressKey(setPwd, 'Enter')
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('sec:set', 's3cr3t!')
    expect(setPwd.value).toBe('')

    // Mixed number shows (Multiple values) placeholder and empty value; untouched blur does not commit
    onChange.mockClear()
    const mixedNum = host.querySelector<HTMLInputElement>('input[aria-label="MaximumErrorCount"]')!
    expect(mixedNum.value).toBe('')
    expect(mixedNum.placeholder).toBe(MULTI_VALUE_PLACEHOLDER)
    act(() => { blurEl(mixedNum) })
    expect(onChange).not.toHaveBeenCalled()

    // Mixed boolean select shows (Multiple values) option and commits on selection
    const mixedBool = host.querySelector<HTMLSelectElement>('select[aria-label="Disabled"]')!
    expect(mixedBool.value).toBe('')
    expect(mixedBool.options[0]?.textContent).toBe(MULTI_VALUE_PLACEHOLDER)
    act(() => { setFieldValue(mixedBool, 'True') })
    expect(onChange).toHaveBeenCalledWith('multi:disabled', 'True')
  })

  it('supports adding and removing custom properties including the error path', () => {
    const onAddCustom = vi.fn((key: string) => key.trim() === 'bad' ? 'Invalid attribute name.' : null)
    const onRemoveCustom = vi.fn()
    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors: sampleDescriptors(),
      targetKey: 't1',
      onChange: vi.fn(),
      onAddCustom,
      onRemoveCustom,
      addCustomLabel: 'Add Attribute'
    }))

    // Remove existing custom attribute
    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove DTS:Owner"]')!
    act(() => { removeBtn.click() })
    expect(onRemoveCustom).toHaveBeenCalledWith(expect.objectContaining({ id: 'customAttr:DTS:Owner', xmlKey: 'DTS:Owner' }))

    // Error path keeps inputs and renders role="alert"; typing into value input clears alert, Escape clears both
    const keyInput = host.querySelector<HTMLInputElement>('input[aria-label="New Attribute Name"]')!
    const valInput = host.querySelector<HTMLInputElement>('input[aria-label="New Attribute Value"]')!
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Attribute'))!

    act(() => {
      setFieldValue(keyInput, 'bad')
      setFieldValue(valInput, '123')
    })
    act(() => { addBtn.click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Invalid attribute name.')
    expect(keyInput.value).toBe('bad')

    act(() => { setFieldValue(valInput, '456') })
    expect(host.querySelector('[role="alert"]')).toBeNull()

    act(() => { pressKey(valInput, 'Escape') })
    expect(keyInput.value).toBe('')
    expect(valInput.value).toBe('')

    // Success path clears inputs and alert
    act(() => {
      setFieldValue(keyInput, 'DTS:Team')
      setFieldValue(valInput, '123')
    })
    act(() => { addBtn.click() })
    expect(onAddCustom).toHaveBeenCalledWith('DTS:Team', '123')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(keyInput.value).toBe('')
    expect(valInput.value).toBe('')
  })

  it('offers fx trigger on expressionEditor descriptors (pc:expression) without locking direct text editing', () => {
    const onChange = vi.fn()
    const onEditExpression = vi.fn()
    const descriptors: readonly SsisPropertyDescriptor[] = [{
      id: 'pc:expression',
      xmlKey: 'DTS:Expression',
      label: 'Expression',
      category: 'Execution',
      type: 'string',
      value: '@[User::RowCount] > 0',
      defaultValue: '',
      expressionEditor: true,
      description: 'Boolean SSIS expression evaluated by this constraint.'
    }]
    const { host } = mount(createElement(SsisPropertyGrid, {
      descriptors,
      targetKey: 'pc-1',
      onChange,
      onEditExpression
    }))

    // Value input stays editable directly
    const exprInput = host.querySelector<HTMLInputElement>('input[aria-label="Expression"]')!
    expect(exprInput.disabled).toBe(false)
    expect(exprInput.readOnly).toBe(false)

    // Inline fx trigger is available and opens the Expression Editor
    const fxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for Expression"]')!
    expect(fxBtn).not.toBeNull()
    act(() => { fxBtn.click() })
    expect(onEditExpression).toHaveBeenCalledWith(expect.objectContaining({ id: 'pc:expression' }))

    // fx chip count stays 0 (direct expression values do not count as bound propertyExpressions)
    const fxChip = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('fx'))!
    expect(fxChip.textContent).toContain('0')
  })
})

describe('GenericPropertyGrid modal wrapper', () => {
  it('applies executable property edits, fx expressions, and custom attributes through the shared grid engine', async () => {
    const disposeFx = registerExpressionEditorHook(async () => ({
      accepted: true,
      expression: '@[User::DynamicDesc]'
    }))
    cleanups.push(disposeFx)

    const onApply = vi.fn()
    const onDirtyChange = vi.fn()
    const onOpenWinForms = vi.fn()
    const exec = makeExec({
      objectName: 'RunReport',
      attributes: { 'DTS:CustomTag': 'v1' }
    })

    const { host } = mount(createElement(GenericPropertyGrid, {
      mode: 'executable',
      executable: exec,
      packageId: 'pkg-1',
      onApply,
      onCancel: vi.fn(),
      onDirtyChange,
      onOpenWinForms
    }))

    // Edit Name and commit with Enter
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    act(() => {
      setFieldValue(nameInput, 'RunDailyReport')
      pressKey(nameInput, 'Enter')
    })
    expect(onDirtyChange).toHaveBeenCalledWith(true)

    // Bind fx expression on Description
    const descFxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for Description"]')!
    await act(async () => { descFxBtn.click(); await Promise.resolve() })
    expect(host.querySelector('.ssis-props-fx-strip')?.textContent).toBe('fx = @[User::DynamicDesc]')

    // Add a custom attribute
    const keyInput = host.querySelector<HTMLInputElement>('input[aria-label="New Attribute Name"]')!
    const valInput = host.querySelector<HTMLInputElement>('input[aria-label="New Attribute Value"]')!
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Attribute'))!
    act(() => {
      setFieldValue(keyInput, 'DTS:BatchId')
      setFieldValue(valInput, '42')
    })
    act(() => { addBtn.click() })

    // WinForms escape hatch works
    const wfBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Windows SSIS Editor'))!
    act(() => { wfBtn.click() })
    expect(onOpenWinForms).toHaveBeenCalledTimes(1)

    // Apply emits updated executable DTO
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    expect(onApply).toHaveBeenCalledTimes(1)
    const updated = onApply.mock.calls[0]![0] as SsisExecutableDto
    expect(updated.objectName).toBe('RunDailyReport')
    expect(updated.propertyExpressions).toContainEqual({ name: 'Description', expression: '@[User::DynamicDesc]' })
    expect(updated.attributes?.['DTS:BatchId']).toBe('42')
    expect(updated.attributes?.['DTS:CustomTag']).toBe('v1')
  })

  it('applies Data Flow component property edits and syncs sqlCommand', () => {
    const onApply = vi.fn()
    const comp = makeComponent()
    const { host } = mount(createElement(GenericPropertyGrid, {
      mode: 'component',
      component: comp,
      onApply,
      onCancel: vi.fn()
    }))

    const sqlInput = host.querySelector<HTMLInputElement>('input[aria-label="SqlCommand"]')!
    act(() => {
      setFieldValue(sqlInput, 'SELECT * FROM dbo.Orders')
      blurEl(sqlInput)
    })

    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    expect(onApply).toHaveBeenCalledTimes(1)
    const updated = onApply.mock.calls[0]![0] as SsisDataFlowComponentDto
    expect(updated.sqlCommand).toBe('SELECT * FROM dbo.Orders')
    expect(updated.properties?.find(p => p.name === 'SqlCommand')?.value).toBe('SELECT * FROM dbo.Orders')
  })
})
