// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { guardNumberWheel, type NumberWheelTarget } from '../src/renderer/src/core/number-wheel'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  vi.restoreAllMocks()
})

describe('number input wheel guard (fe-kit-menus-settings-3)', () => {
  it('blurs a focused <input type="number"> on wheel without calling preventDefault, and leaves unfocused or non-number inputs alone', () => {
    const guard = guardNumberWheel(window)
    cleanups.push(() => guard.dispose())

    const numberInput = document.createElement('input')
    numberInput.type = 'number'
    numberInput.value = '10'
    const otherNumber = document.createElement('input')
    otherNumber.type = 'number'
    otherNumber.value = '20'
    const textInput = document.createElement('input')
    textInput.type = 'text'
    textInput.value = 'hello'
    document.body.append(numberInput, otherNumber, textInput)
    cleanups.push(() => { numberInput.remove(); otherNumber.remove(); textInput.remove() })

    // Focused number input blurs on wheel, leaving the wheel event un-cancelled (passive scrolling).
    numberInput.focus()
    expect(document.activeElement).toBe(numberInput)
    const wheel = new Event('wheel', { bubbles: true, cancelable: true })
    numberInput.dispatchEvent(wheel)
    expect(wheel.defaultPrevented).toBe(false)
    expect(document.activeElement).not.toBe(numberInput)

    // Unfocused number input does not get blur() called.
    const blurOther = vi.spyOn(otherNumber, 'blur')
    otherNumber.dispatchEvent(new Event('wheel', { bubbles: true, cancelable: true }))
    expect(blurOther).not.toHaveBeenCalled()

    // Focused text input stays focused on wheel.
    textInput.focus()
    expect(document.activeElement).toBe(textInput)
    textInput.dispatchEvent(new Event('wheel', { bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(textInput)

    // After dispose, wheel no longer blurs focused number inputs.
    guard.dispose()
    numberInput.focus()
    numberInput.dispatchEvent(new Event('wheel', { bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(numberInput)
  })

  it('works across child DialogWindow / popout documents using ownerDocument and tagName without instanceof HTMLElement, keeping focus on an enclosing modal', () => {
    // Stand-in for a cross-window element whose prototype is NOT window.HTMLElement.
    const childTarget = new EventTarget() as unknown as NumberWheelTarget & EventTarget
    const guard = guardNumberWheel(childTarget)
    cleanups.push(() => guard.dispose())

    const childBody = { nodeType: 1, tagName: 'BODY' }
    const childDoc = { activeElement: childBody as unknown, body: childBody }
    const childModal = {
      nodeType: 1,
      tagName: 'FORM',
      tabIndex: -1,
      hasAttribute: (name: string) => name === 'tabindex' || name === 'aria-modal',
      contains: (other: unknown) => other === childModal || other === childInput,
      closest: () => null,
      focus: vi.fn(() => { childDoc.activeElement = childModal })
    }
    const childInput = {
      nodeType: 1,
      tagName: 'INPUT',
      type: 'number',
      ownerDocument: childDoc,
      focus: vi.fn(() => { childDoc.activeElement = childInput }),
      closest: vi.fn((selector: string) => selector === '[aria-modal="true"]' ? childModal : null),
      blur: vi.fn(() => { childDoc.activeElement = childBody })
    }
    childInput.focus()
    expect(childInput instanceof HTMLElement).toBe(false)

    const event = new Event('wheel', { cancelable: true })
    Object.defineProperty(event, 'target', { value: childInput })
    childTarget.dispatchEvent(event)

    expect(childInput.blur).toHaveBeenCalledTimes(1)
    expect(childModal.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(childDoc.activeElement).toBe(childModal)
    expect(event.defaultPrevented).toBe(false)
  })

  it('registers with passive capture options and is attached to both main window and attachWindow in workbench.ts', () => {
    const addSpy = vi.fn()
    const removeSpy = vi.fn()
    const guard = guardNumberWheel({ addEventListener: addSpy, removeEventListener: removeSpy })
    expect(addSpy).toHaveBeenCalledWith('wheel', expect.any(Function), { capture: true, passive: true })
    guard.dispose()
    expect(removeSpy).toHaveBeenCalledWith('wheel', expect.any(Function), { capture: true })

    const workbench = readFileSync(join('src', 'renderer', 'src', 'core', 'workbench.ts'), 'utf8')
    expect(workbench.match(/guardNumberWheel\(window\)/g)).toHaveLength(1)
    expect(workbench).toMatch(/attachWindow: \(?target[^)]*\)? => \{\n\s+const attached = \[[^\]]*guardNumberWheel\(target\)/)
  })
})
