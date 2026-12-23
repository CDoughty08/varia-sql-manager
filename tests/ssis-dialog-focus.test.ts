// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The Delete Package / Connection Manager dialog never took focus, so Escape and Tab reached the page behind it.
describe('SSIS delete confirmation focus', () => {
  const proto = HTMLElement.prototype
  const saved = Object.getOwnPropertyDescriptor(proto, 'getClientRects')
  // trapFocus skips controls with no layout box; happy-dom lays nothing out.
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    Object.defineProperty(proto, 'getClientRects', { configurable: true, value: () => [{}] })
  })
  afterEach(() => {
    if (saved) Object.defineProperty(proto, 'getClientRects', saved); else delete (proto as { getClientRects?: unknown }).getClientRects
    document.body.replaceChildren()
  })

  async function open(busy: boolean) {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { DeleteConfirmModal } = await import('../src/renderer/src/ssis-studio/SsisStudioModals')
    const opener = document.createElement('button')
    opener.textContent = 'Delete…'
    document.body.append(opener)
    opener.focus()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const onCancel = vi.fn()
    const render = (value: boolean) => act(async () => { root.render(createElement(DeleteConfirmModal, { kind: 'package', name: 'LoadCustomers', busy: value, onCancel, onConfirm: vi.fn() })) })
    await render(busy)
    const key = (init: KeyboardEventInit) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })) })
    const named = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === name)!
    return { act, opener, onCancel, render, key, named, unmount: () => act(async () => { root.unmount() }) }
  }

  it('starts on Cancel, closes on Escape and returns focus when it closes', async () => {
    const { opener, onCancel, key, unmount } = await open(false)
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    // Focus starts on Cancel, so the dialog must point at its warning for a screen reader to read it.
    const dialog = document.querySelector('[role="dialog"]')!
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toContain('permanently removes')
    await key({ key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()
    await unmount()
    expect(document.activeElement).toBe(opener)
  })

  it('keeps Tab inside the dialog', async () => {
    const { key, named, unmount } = await open(false)
    named('Delete').focus()
    await key({ key: 'Tab' })
    expect(document.activeElement).toBe(named('Close dialog'))
    await key({ key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(named('Delete'))
    await unmount()
  })

  // Cancel is disabled while SSIS is busy, so focusing it did nothing and focus stayed on the page behind.
  it('holds focus in the dialog while busy, then moves it to Cancel', async () => {
    const { render, unmount } = await open(true)
    expect(document.activeElement?.getAttribute('role')).toBe('dialog')
    await render(false)
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    await unmount()
  })
})

// Submitting disables the focused name field, so focus left the dialog and stayed on the page after a failed submit.
describe('SSIS package name dialog focus', () => {
  it('returns focus to the name field when a submit fails, and describes itself', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: PackageNameModal } = await import('../src/renderer/src/ssis-studio/PackageNameModal')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (busy: boolean, error = '') => act(async () => { root.render(createElement(PackageNameModal, { open: true, mode: 'create', projectName: 'OpsEtl', initialName: 'LoadCustomers', busy, error, onSubmit: vi.fn(), onClose: vi.fn() })) })
    await render(false)
    await act(async () => { vi.runAllTimers() })
    const input = document.querySelector('input')!
    expect(document.activeElement).toBe(input)
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toContain('OpsEtl')
    await render(true)
    // Chromium blurs the disabled field and the modal guard focuses the dialog.
    dialog.focus()
    await render(false, 'A package with that name exists.')
    expect(document.activeElement).toBe(input)
    await act(async () => { root.unmount() })
    vi.useRealTimers()
    document.body.replaceChildren()
  })
})

// These fields were disabled while the request ran, so focusing one on failure did nothing and typing went nowhere.
describe('SSIS dialogs after a failed submit', () => {
  afterEach(() => { document.body.replaceChildren() })

  async function mount(element: (react: typeof import('react')) => import('react').ReactElement) {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const react = await import('react')
    const { createRoot } = await import('react-dom/client')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await react.act(async () => { root.render(element(react)) })
    const type = (input: HTMLInputElement, value: string) => react.act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const submit = () => react.act(async () => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    return { act: react.act, type, submit, unmount: () => react.act(async () => { root.unmount() }) }
  }

  it('Unlock Project selects the rejected password and says in plain words that it was wrong', async () => {
    const { default: UnlockModal } = await import('../src/renderer/src/ssis-studio/UnlockModal')
    let reject: (error: Error) => void = () => {}
    const { act, type, submit, unmount } = await mount(({ createElement }) => createElement(UnlockModal, {
      project: { id: 'p1', name: 'Secure', protectionLevel: 'EncryptSensitiveWithPassword' } as never,
      otherLockedCount: 0,
      vaultAvailable: false,
      onUnlock: () => new Promise<void>((_, fail) => { reject = fail }),
      onUnloadInstead: async () => {},
      onClose: vi.fn()
    }))
    const input = document.querySelector<HTMLInputElement>('#ssis-unlock-password')!
    await type(input, 'not-it')
    await submit()
    expect(input.disabled).toBe(false)
    expect(input.readOnly).toBe(true)
    document.querySelector<HTMLButtonElement>('button[type="submit"]')!.focus()
    await act(async () => { reject(Object.assign(new Error('Failed to decrypt SSIS payload; the ciphertext is corrupted.'), { code: 'SSIS_INVALID_PASSWORD' })) })
    expect(document.activeElement).toBe(input)
    expect(input.readOnly).toBe(false)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'not-it'.length])
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe('That password did not unlock the project. Check it and try again.')
    await unmount()
  })

  it('Promote to Shared Script returns to the rejected name', async () => {
    const { default: PromoteSharedScriptModal } = await import('../src/renderer/src/ssis-studio/PromoteSharedScriptModal')
    let resolve: (result: { ok: boolean; error?: string }) => void = () => {}
    const { act, submit, unmount } = await mount(({ createElement }) => createElement(PromoteSharedScriptModal, {
      scriptName: 'Hash',
      kind: 'scriptTask',
      onPromote: () => new Promise<{ ok: boolean; error?: string }>(done => { resolve = done }),
      onClose: vi.fn()
    }))
    const input = document.querySelector<HTMLInputElement>('[aria-label="Shared Script Name"]')!
    await submit()
    expect(input.disabled).toBe(false)
    input.setSelectionRange(1, 1)
    document.querySelector<HTMLButtonElement>('button[type="submit"]')!.focus()
    await act(async () => { resolve({ ok: false, error: 'already exists' }) })
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Hash'.length])
    await unmount()
  })

  it('clears the failure of a package name as soon as the name is typed over', async () => {
    const [{ default: SsisStudioModals }, { SsisStudioService }, { WorkbenchProvider }] = await Promise.all([
      import('../src/renderer/src/ssis-studio/SsisStudioModals'), import('../src/renderer/src/ssis-studio/SsisStudioService'), import('../src/renderer/src/core/WorkbenchContext')
    ])
    const studio = new SsisStudioService({ platform: 'win32' } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    const publish = (next: object) => (studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), ...next })
    publish({ packageNameModal: { mode: 'create', projectId: 'p1', initialName: '' } })
    const { act, type, unmount } = await mount(({ createElement }) => createElement(WorkbenchProvider, { workbench: { ssisStudio: studio } as never, children: createElement(SsisStudioModals) }))
    await act(async () => { publish({ error: 'A package with that name exists.' }) })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('A package with that name exists.')
    await type(document.querySelector('input')!, 'Load')
    expect(studio.getSnapshot().error).toBe('')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('A package with that name exists.')
    await unmount()
    studio.dispose()
  })

  it('forgets the failure of a dialog that closes, so the next one does not open with it', async () => {
    const { SsisStudioService } = await import('../src/renderer/src/ssis-studio/SsisStudioService')
    const studio = new SsisStudioService({ platform: 'win32' } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    for (const close of [() => studio.closePackageNameModal(), () => studio.closeSolutionAppearanceModal()]) {
      ;(studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), error: 'A package with that name exists.' })
      close()
      expect(studio.getSnapshot().error).toBe('')
    }
    studio.dispose()
  })

  it('New SSIS Package shows a failure in the line that names the file, and lets it go when the name changes', async () => {
    const { default: PackageNameModal } = await import('../src/renderer/src/ssis-studio/PackageNameModal')
    let fail: (message: string) => void = () => {}
    const { act, type, unmount } = await mount(({ createElement, useState }) => createElement(function Dialog() {
      const [error, setError] = useState('')
      fail = setError
      return createElement(PackageNameModal, {
        open: true, mode: 'create', projectName: 'OpsEtl', initialName: '', busy: false, error, onSubmit: vi.fn(), onNameChange: () => setError(''), onClose: vi.fn()
      })
    }))
    const input = document.querySelector('input')!, body = document.querySelector('.ssis-modal-body')!
    const line = () => document.getElementById(input.getAttribute('aria-describedby')!)!.textContent
    const parts = body.querySelectorAll('.ssis-form-field > *').length + body.children.length
    expect(line()).toBe('File: .dtsx')
    await act(async () => { fail('A package with that name exists.') })
    expect(line()).toBe('A package with that name exists.')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    // The message takes the line's place, which is two lines tall either way: the dialog keeps its height.
    expect(body.querySelectorAll('.ssis-form-field > *').length + body.children.length).toBe(parts)
    await type(input, 'Load')
    expect(line()).toBe('File: Load.dtsx')
    expect(input.hasAttribute('aria-invalid')).toBe(false)
    await unmount()
  })
})
