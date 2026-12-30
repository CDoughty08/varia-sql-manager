// @vitest-environment happy-dom
// PR 8C: ProblemsPanel interpolated COM Validate diagnostics + Offline Linter side-by-side & banner polish tests.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDiagnosticItem } from '../src/shared/ssis-studio/diagnostics'
import { countMergedDiagnostics, mergeSsisDiagnostics } from '../src/shared/ssis-studio/diagnostics'
import ProblemsPanel from '../src/renderer/src/ssis-studio/ProblemsPanel'
import { ExecutionOutputDock } from '../src/renderer/src/ssis-studio/RunBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanupRoots: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanupRoots.splice(0)) fn()
})

function mountUi(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(element) })
  cleanupRoots.push(() => {
    act(() => { root.unmount() })
    container.remove()
  })
  return container
}

describe('PR 8C — ProblemsPanel interpolated Validate diagnostics & banner polish', () => {
  const linterItems: SsisDiagnosticItem[] = [
    {
      code: 'SSIS001',
      severity: 'warning',
      source: 'linter',
      message: 'Avoid SELECT * in OLE DB Source "Src Orders". Specify an explicit column list.',
      nodeId: 'df-src-orders',
      objectName: 'Src Orders',
      surface: 'dataFlow',
      parentTaskId: 'task-df-orders',
      ruleTitle: 'Avoid SELECT * in Data Flow Sources'
    },
    {
      code: 'SSIS007',
      severity: 'warning',
      source: 'linter',
      message: 'Execute SQL Task "Truncate Stage" does not have a non-zero TimeOut configured.',
      nodeId: 'task-trunc',
      objectName: 'Truncate Stage',
      surface: 'controlFlow',
      ruleTitle: 'Configure Execute SQL Task Timeout'
    },
    {
      code: 'SSIS012',
      severity: 'info',
      source: 'linter',
      message: 'Executable "Archive Legacy Batch" is disabled.',
      nodeId: 'task-archive',
      objectName: 'Archive Legacy Batch',
      surface: 'controlFlow',
      ruleTitle: 'Disabled Executable Present'
    }
  ]

  const interpolatedValidateItems: SsisDiagnosticItem[] = [
    {
      code: '0xC001001C',
      severity: 'error',
      source: 'validate',
      message: 'The object "Src Orders" references ID "{99999999-9999-4999-8999-999999999999}", but no object in the package has this ID.',
      nodeId: 'df-src-orders',
      refId: 'Package\\Load Orders\\Src Orders',
      objectName: 'Src Orders',
      subComponent: 'Src Orders',
      errorCode: -1073676260
    }
  ]

  it('displays interpolated COM Validate diagnostics alongside Offline Linter diagnostics with full tooltips and zero %1/%2', () => {
    const onJump = vi.fn()
    const summary = 'The object "Src Orders" references ID "{99999999-9999-4999-8999-999999999999}", but no object in the package has this ID.'

    const el = mountUi(createElement(ProblemsPanel, {
      packageName: 'LoadOrders',
      linterDiagnostics: linterItems,
      validationDiagnostics: interpolatedValidateItems,
      linting: false,
      validating: false,
      validationSummary: summary,
      validationStatus: 'failed',
      validationMode: 'project',
      validationElapsedMs: 84,
      onRefreshLint: () => {},
      onValidatePackage: () => {},
      onClearValidation: () => {},
      canJumpToDiagnostic: () => true,
      onJumpToDiagnostic: onJump
    }))

    expect(el.textContent).not.toContain('%1')
    expect(el.textContent).not.toContain('%2')

    // Validation result renders as a toolbar chip (zero flow banners above .ssis-problems-list).
    expect(el.querySelector('.ssis-problems-banners')).toBeNull()
    const chip = el.querySelector<HTMLButtonElement>('.ssis-problem-status-chip')
    expect(chip).not.toBeNull()
    expect(chip?.closest('.ssis-problems-toolbar')).not.toBeNull()
    expect(chip?.textContent).toBe('Failed · 1 error')
    expect(chip?.getAttribute('title')).toBe(`${summary} (project mode, 84 ms)`)
    act(() => { chip?.click() })
    const popover = document.querySelector('.ssis-problem-status-popover')
    expect(popover?.textContent).toContain(summary)
    expect(popover?.textContent).toContain('(project mode, 84 ms)')

    const rows = [...el.querySelectorAll('[role="listitem"]')]
    expect(rows.length).toBe(4)
    expect(rows[0]?.textContent).toContain('0xC001001C')
    expect(rows[0]?.textContent).toContain('Validate')
    expect(rows[0]?.querySelector('.ssis-problem-msg')?.getAttribute('title')).toBe(interpolatedValidateItems[0]?.message)
    expect(rows[1]?.textContent).toContain('SSIS001')
    expect(rows[1]?.textContent).toContain('Linter')
    expect(rows[2]?.textContent).toContain('SSIS007')
    expect(rows[3]?.textContent).toContain('SSIS012')

    act(() => { (rows[0] as HTMLButtonElement).click() })
    expect(onJump).toHaveBeenCalledWith(interpolatedValidateItems[0])
  })

  it('exposes Clear live validation results button when a fallback validationSummary banner is shown with zero diagnostic rows', () => {
    const onClear = vi.fn()
    const fallbackSummary = 'SSIS failed to load the package (HRESULT 0xC001001C: missing referenced object ID). Check the package XML or Validate diagnostics for broken object references.'

    const el = mountUi(createElement(ProblemsPanel, {
      packageName: 'BrokenPkg',
      linterDiagnostics: linterItems,
      validationDiagnostics: [],
      linting: false,
      validating: false,
      validationSummary: fallbackSummary,
      validationStatus: 'failed',
      validationMode: 'package',
      validationElapsedMs: 31,
      onRefreshLint: () => {},
      onValidatePackage: () => {},
      onClearValidation: onClear,
      canJumpToDiagnostic: () => true,
      onJumpToDiagnostic: () => {}
    }))

    expect(el.textContent).toContain('0xC001001C')
    expect(el.textContent).not.toContain('%1')
    expect(el.textContent).not.toContain('%2')

    const clearBtn = el.querySelector('button[aria-label="Clear live validation results"]') as HTMLButtonElement | null
    expect(clearBtn).toBeTruthy()
    act(() => { clearBtn?.click() })
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('never merges the findings of two tasks, and pairs the exact ones first', () => {
    const finding = (source: 'validate' | 'linter', nodeId?: string): SsisDiagnosticItem => ({ code: 'SSIS004', severity: 'warning', source, message: 'Task missing logging.', objectName: 'Load', ...(nodeId ? { nodeId } : {}) })
    const merge = (validate: (string | undefined)[], linter: (string | undefined)[]) =>
      mergeSsisDiagnostics(validate.map(id => finding('validate', id)), linter.map(id => finding('linter', id)), 'Pkg').map(row => `${row.item.nodeId ?? '-'}: ${row.sources.join('+')}`).sort()
    expect(merge(['a'], ['b'])).toEqual(['a: validate', 'b: linter'])
    expect(merge(['a', 'b'], ['b'])).toEqual(['a: validate', 'b: validate+linter'])
    // A finding without an id takes only what no exact pair needs.
    expect(merge([undefined, 'b'], ['b', 'a'])).toEqual(['a: validate+linter', 'b: validate+linter'])
  })

  it('keeps the room of the validation chip, and says each new result, error and notice once', () => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    const base = {
      packageName: 'LoadSales', linterDiagnostics: [], validationDiagnostics: [], linting: false, validating: false, onRefreshLint: () => {}, onValidatePackage: () => {}, onClearValidation: () => {},
      canJumpToDiagnostic: () => true, onJumpToDiagnostic: () => {}
    }
    const render = (more: object = {}) => act(() => root.render(createElement(ProblemsPanel, { ...base, ...more })))
    const toolbar = () => [...host.querySelector('.ssis-problems-toolbar')!.children].map(item => item.className || item.tagName)
    const live = () => [...host.querySelectorAll<HTMLElement>('.visually-hidden:is([role="status"], [role="alert"])')]
    render()
    const before = toolbar(), regions = live()
    expect(regions.map(item => item.textContent)).toEqual(['', '', '', ''])
    const result = { validationSummary: "Local .NET validation succeeded for 'LoadSales'.", validationStatus: 'succeeded' }
    render(result)
    expect(toolbar()).toEqual(before)
    expect(live()).toEqual(regions)
    expect(regions.map(item => item.textContent)).toEqual([result.validationSummary, '', '', ''])
    render({ ...result, validationStale: true, truncated: true, lintError: 'The rules file is not valid.' })
    expect(live()).toEqual(regions)
    expect(regions.map(item => item.textContent)).toEqual([result.validationSummary, expect.stringContaining('Package changed'), expect.stringContaining('2,000'), 'The rules file is not valid.'])
    // An open popover repeats none of it.
    act(() => { host.querySelectorAll<HTMLButtonElement>('button.ssis-problem-status-chip').forEach(chip => chip.click()) })
    expect([...document.querySelectorAll('[role="status"], [role="alert"]')].filter(item => !regions.includes(item as HTMLElement) && item.textContent)).toEqual([])
    // Once every notice is gone, the next result does not open it again.
    render()
    render(result)
    expect(host.querySelector('button.ssis-problem-status-chip')?.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.ssis-problem-status-popover')).toBeNull()
    // Buttons fold from the end: Validate is the last to go.
    expect([...host.querySelectorAll<HTMLElement>('[data-overflow-item]')].map(item => item.textContent || item.title)[0]).toContain('Validate')
    act(() => root.unmount())
    host.remove()
  })

  it('merges duplicate Validate and Linter findings into one row with both source labels and avoids doubling badge or toolbar counts', () => {
    const sharedLinter: SsisDiagnosticItem[] = [
      { code: 'SSIS004', severity: 'warning', source: 'linter', message: 'Task missing logging.', nodeId: 't-1', objectName: 'StageSales', surface: 'controlFlow' },
      { code: 'SSIS004', severity: 'warning', source: 'linter', message: 'Task missing logging.', nodeId: 't-2', objectName: 'LoadSales', surface: 'controlFlow' },
      { code: 'SSIS005', severity: 'warning', source: 'linter', message: 'DelayValidation is disabled.', nodeId: 'pkg-1', objectName: 'LoadSales', surface: 'package' },
      { code: 'SSIS006', severity: 'info', source: 'linter', message: 'Connection uses default timeout.', nodeId: 'c-1', objectName: 'SalesDb', surface: 'connections' }
    ]
    const validateWithDupes: SsisDiagnosticItem[] = [
      ...sharedLinter.map(item => ({ ...item, source: 'validate' as const })),
      { code: 'PORT001', severity: 'info', source: 'validate', message: 'Package runs natively on local .NET engine.', objectName: 'LoadSales', surface: 'package' },
      { code: 'PORT002', severity: 'info', source: 'validate', message: 'All connection managers supported.', objectName: 'SalesDb', surface: 'connections' }
    ]

    const merged = mergeSsisDiagnostics(validateWithDupes, sharedLinter, 'LoadSales')
    const counts = countMergedDiagnostics(merged)
    expect(counts).toEqual({ total: 6, errors: 0, warnings: 3, infos: 3, linterCount: 4, validateCount: 6 })

    const el = mountUi(createElement(ProblemsPanel, {
      packageName: 'LoadSales',
      linterDiagnostics: sharedLinter,
      validationDiagnostics: validateWithDupes,
      linting: false,
      validating: false,
      validationSummary: "Local .NET validation succeeded for 'LoadSales' (3 warnings, 3 info).",
      validationStatus: 'succeeded',
      validationMode: 'package',
      validationElapsedMs: 12,
      onRefreshLint: () => {},
      onValidatePackage: () => {},
      canJumpToDiagnostic: () => true,
      onJumpToDiagnostic: () => {}
    }))

    // Zero flow banners above the list; toolbar chip shows real plurals and keeps its clickable trigger while collapsing its label first.
    expect(el.querySelector('.ssis-problems-banners')).toBeNull()
    const chip = el.querySelector<HTMLButtonElement>('.ssis-problem-status-chip')!
    expect(chip.textContent).toBe('Valid · 3 warnings')
    expect(chip.hasAttribute('data-overflow-text')).toBe(false)

    // 6 merged rows (not 10), and the 4 shared rows display both Validate and Linter labels.
    const list = el.querySelector('.ssis-problems-list')
    expect(list?.classList.contains('has-merged-sources')).toBe(true)
    const rows = [...el.querySelectorAll('[role="listitem"]')]
    expect(rows).toHaveLength(6)
    const bothSourceRows = rows.filter(r => r.textContent?.includes('Validate') && r.textContent?.includes('Linter'))
    expect(bothSourceRows).toHaveLength(4)

    // Severity counts reflect merged rows (Warnings 3, not Warnings 6).
    expect(el.textContent).toContain('All 6')
    expect(el.textContent).toContain('Warnings 3')
    expect(el.textContent).toContain('Info 3')
    expect(el.textContent).toContain('Linter 4')
    expect(el.textContent).toContain('Validate 6')

    // Filtering to a single-source row (e.g. searching PORT001) keeps has-merged-sources so columns never shift horizontally.
    const searchInput = el.querySelector<HTMLInputElement>('input[aria-label="Filter problems"]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'PORT001')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.querySelectorAll('[role="listitem"]')).toHaveLength(1)
    expect(list?.classList.contains('has-merged-sources')).toBe(true)
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Filtering by Linter still shows the 4 merged rows; Validate shows all 6.
    const linterBtn = [...el.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find(b => b.textContent?.includes('Linter 4'))!
    act(() => { linterBtn.click() })
    expect(el.querySelectorAll('[role="listitem"]')).toHaveLength(4)

    // ExecutionOutputDock Problems tab badge also uses merged counts (3 warnings, not 6).
    const dock = mountUi(createElement(ExecutionOutputDock, {
      open: true,
      activeTab: 'problems',
      status: 'idle',
      packageName: 'LoadSales',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      linterDiagnostics: sharedLinter,
      validationDiagnostics: validateWithDupes,
      onClear: () => {},
      onClose: () => {}
    }))
    const problemsTab = [...dock.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.getAttribute('title') === 'Problems')!
    expect(problemsTab.querySelector('.ssis-sub-tab-count')?.textContent).toBe('3')
  })
})
