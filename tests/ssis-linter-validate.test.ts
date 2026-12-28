// @vitest-environment happy-dom
// PR 8C: ProblemsPanel interpolated COM Validate diagnostics + Offline Linter side-by-side & banner polish tests.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDiagnosticItem } from '../src/shared/ssis-studio/diagnostics'
import ProblemsPanel from '../src/renderer/src/ssis-studio/ProblemsPanel'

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

    const banner = el.querySelector('.ssis-problem-banner.is-error')
    expect(banner?.textContent).toContain('Src Orders')
    expect(banner?.textContent).toContain('(project mode, 84 ms)')
    expect(banner?.querySelector('span[title]')?.getAttribute('title')).toBe(summary)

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
})
