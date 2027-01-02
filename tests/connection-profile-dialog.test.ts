// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import ConnectDialog, { sqlRowText } from '../src/renderer/src/ConnectDialog'
import ConnectionDetailsDialog from '../src/renderer/src/ConnectionDetailsDialog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { ConnectionLibrary, ConnectionProfile, ConnectionProfileInput } from '../src/shared/connections'
import type { BigQueryConnectionProfile } from '../src/shared/bigquery-connections'
import type { ConnectionOptions, VariaApi } from '../src/shared/contracts'
import { connectionDefaults, connectionKey } from '../src/shared/connections'
import { connectionFolderLimits, connectionFolderMemberKey } from '../src/shared/connection-folders'
import { connectionTargetOptions } from '../src/shared/connection-targets'
import { ConnectionAuthenticationGuard } from '../src/main/connection-authentication'
import { readyBackend, workbenchFixture } from './fixtures/workbench'
import { deferred } from './fixtures/documents'
import { acceptConnectionReceipt } from '../src/renderer/src/services/connection-receipts'
import { detailsOf } from '../src/renderer/src/services/connections'
import { executePendingQuery, finishConnectionDetails, needsDetailsConfirmation, withChangedDetails, type OpenedConnection } from '../src/renderer/src/services/connection-opening'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); vi.restoreAllMocks() })
const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const profile = (name: string, value: number, autoReconnect?: ConnectionProfile['autoReconnect']): ConnectionProfile => ({ id: id(value), options: { ...connectionDefaults('win32'), server: `server-${value}`, displayName: name }, favorite: true, registered: false, autoReconnect })

async function mount(initialAutoReconnect?: 'inherit' | 'on' | 'off', setup: {
  initial?: ConnectionOptions; initialTargetId?: string; holdLibrary?: boolean
  profiles?: ConnectionProfile[]; savedPasswords?: string[]; rejectedPasswords?: string[]; noPasswordStorage?: boolean; bigQueryProfiles?: BigQueryConnectionProfile[]
  beforeRender?: (workbench: ReturnType<typeof workbenchFixture>) => Promise<void> | void
} = {}) {
  const workbench = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  workbench.api.push(readyBackend())
  await setup.beforeRender?.(workbench)
  let library: ConnectionLibrary = { version: 1, profiles: setup.profiles ?? [profile('Off profile', 1, 'off'), profile('On profile', 2, 'on'), profile('Older profile', 3), { ...profile('Local profile', 4, 'off'), options: connectionDefaults('win32') }] }
  const held = deferred<void>()
  const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => {
    if (setup.holdLibrary) await held.promise
    return { ok: true, value: { library, savedPasswords: setup.savedPasswords ?? [], ...(setup.rejectedPasswords?.length ? { rejectedPasswords: setup.rejectedPasswords } : {}), windowsIdentity: 'DOMAIN\\reader', passwordStorage: setup.noPasswordStorage ? { available: false, reason: 'no-keyring' } : { available: true }, bigQuery: { profiles: setup.bigQueryProfiles ?? [] } } }
  })
  const saveConnectionProfile = vi.fn<VariaApi['saveConnectionProfile']>(async value => {
    const input = value as ConnectionProfileInput
    // As main's upsert: without an id, the first entry with these settings.
    const target = input.id ?? library.profiles.find(value => connectionKey(value.options) === connectionKey(input.options))?.id
    library = { ...library, profiles: library.profiles.map(value => value.id === target ? { ...value, options: input.options, autoReconnect: input.autoReconnect, favorite: input.favorite ?? value.favorite, registered: input.registered ?? value.registered } : value) }
    return { ok: true, value: { library, savedPasswords: setup.savedPasswords ?? [] } }
  })
  workbench.api.connect.mockImplementation(async (value, context) => { const options = value as ConnectionOptions; return { ok: true, value: { id: id(100), targetId: context!.targetId, server: options.server, database: options.database, generation: 1, serverVersion: '17', authentication: { principal: { provider: 'sqlserver', authentication: options.authentication, id: 'sid:fixture' } } } } })
  const previewConnection = vi.fn<VariaApi['previewConnection']>(async options => ({ ok: true, value: { connectionString: `Server=${options.server};` } }))
  const original = Object.getOwnPropertyDescriptor(window, 'varia')
  Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, loadConnectionLibrary, saveConnectionProfile, previewConnection } })
  const onConnected = vi.fn<ComponentProps<typeof ConnectDialog>['onConnected']>(async () => {}), onClose = vi.fn(), onAcceptRequest = vi.fn<NonNullable<ComponentProps<typeof ConnectDialog>['onAcceptRequest']>>()
  const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
  const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
  let key = 0
  const reopen = async (preference = initialAutoReconnect, extra: Partial<ComponentProps<typeof ConnectDialog>> = {}) => {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: renderer, children: createElement(ConnectDialog, { key: extra.raise !== undefined || extra.incomingRequest !== undefined ? key : ++key, initial: extra.initial ?? setup.initial ?? connectionDefaults('win32'), initialTargetId: extra.initialTargetId ?? setup.initialTargetId, initialAutoReconnect: preference, onAcceptRequest, onConnected, onClose, ...extra }) })))
  }
  cleanups.push(() => {
    act(() => root.unmount()); workbench.dispose(); host.remove()
    if (original) Object.defineProperty(window, 'varia', original)
    else Reflect.deleteProperty(window, 'varia')
  })
  await reopen()
  const button = (label: string) => {
    const found = [...host.querySelectorAll('button')].find(value => value.textContent?.trim() === label || value.getAttribute('aria-label') === label)
    if (!found) throw new Error('Missing button: ' + label)
    return found
  }
  const choose = async (name: string) => {
    const found = [...host.querySelectorAll('button')].find(value => value.querySelector('strong')?.textContent === name)
    if (!found) throw new Error('Missing saved profile: ' + name)
    await act(async () => found.click())
  }
  /** Answers the question about unsaved edits. */
  const answer = async (label: 'Save' | "Don't Save" | 'Cancel') => {
    await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(value => value.textContent === label)!.click())
  }
  const select = () => host.querySelector<HTMLSelectElement>('#connect-auto-reconnect')!
  const preference = async (value: 'inherit' | 'on' | 'off') => {
    await act(async () => { select().value = value; select().dispatchEvent(new Event('change', { bubbles: true })) })
  }
  const releaseLibrary = async () => { await act(async () => held.resolve()) }
  return { ...workbench, host, button, choose, answer, select, preference, reopen, saveConnectionProfile, onAcceptRequest, onConnected, closed: onClose, releaseLibrary, profiles: () => library.profiles }
}

describe('saved profile startup reconnect preference', () => {
  const aliases = () => {
    const first = profile('First alias', 1, 'off'), second = { ...profile('Second alias', 2, 'on'), options: { ...first.options, displayName: 'Second alias' } }
    return [first, second]
  }

  it.each(['new', 'reuse'] as const)('keeps the selected Windows alias after Save for a %s transport', async mode => {
    const profiles = aliases(), targetId = id(50), handle = id(100), options = profiles[0].options
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'sid:fixture' } }
    const info = { id: handle, targetId, generation: 1, server: options.server, database: options.database, serverVersion: '17', authentication }
    const view = await mount(undefined, { profiles, beforeRender: workbench => {
      if (mode === 'reuse') {
        const attempt = workbench.connections.beginConnect(options, 1, targetId, detailsOf(options, 'off'))!
        workbench.connections.accept(info, options, targetId, authentication, attempt)
      }
    } })
    if (mode === 'reuse') view.api.connect.mockResolvedValue({ ok: true, value: info })
    view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
      const opened = await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
      expect(opened).toBeDefined()
      expect(needsDetailsConfirmation(opened!)).toBe(mode === 'reuse')
      finishConnectionDetails(view.connections, opened!, mode === 'reuse' ? 'current' : 'selected')
    })
    await view.choose('Second alias')
    await act(async () => view.button('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: profiles[1].id, autoReconnect: 'on' }))
    await act(async () => view.button('Connect').click())
    const context = view.api.connect.mock.calls[0]?.[1]
    expect(context).toMatchObject({ selectedProfileId: profiles[1].id, autoReconnect: 'on' })
    expect(context).not.toHaveProperty('profileId')
    expect(view.profiles().map(value => value.autoReconnect)).toEqual(['off', 'on'])
    expect(view.connectionTargets.getSnapshot()).toHaveLength(1)
    expect(view.connectionTargets.getSnapshot()[0].details.autoReconnect).toBe(mode === 'reuse' ? 'off' : 'on')
    expect(view.onConnected).toHaveBeenCalledOnce()
  })

  it.each(['connect', 'save'] as const)('hydrates the named initial alias and keeps its metadata owner through %s', async action => {
    const profiles = aliases(), view = await mount(undefined, { profiles, initial: profiles[1].options })
    expect(view.select().value).toBe('on')
    if (action === 'save') {
      await act(async () => view.button('Add Favorite').click())
      expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: profiles[1].id, autoReconnect: 'on' }))
    }
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[1]).toMatchObject({ selectedProfileId: profiles[1].id, autoReconnect: 'on' })
    expect(view.profiles().map(value => value.autoReconnect)).toEqual(['off', 'on'])
  })

  it('clears both selected alias and credential-source hints on Reset', async () => {
    const profiles = aliases().map(value => ({ ...value, options: { ...value.options, authentication: 'sql' as const, username: 'reader' } }))
    const view = await mount(undefined, { profiles, savedPasswords: [profiles[0].id] })
    await view.choose('Second alias')
    await act(async () => view.button('Reset').click())
    expect(view.select().value).toBe('inherit')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[1]).not.toHaveProperty('selectedProfileId')
    expect(view.api.connect.mock.calls[0]?.[1]).not.toHaveProperty('profileId')
    expect(view.api.connect.mock.calls[0]?.[1]).toMatchObject({ autoReconnect: 'inherit' })
  })

  it('keeps selected SQL alias metadata separate from another profile supplying its saved password', async () => {
    const profiles = aliases().map(value => ({ ...value, options: { ...value.options, authentication: 'sql' as const, username: 'reader' } }))
    const view = await mount(undefined, { profiles, savedPasswords: [profiles[0].id] })
    await view.choose('Second alias')
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')?.placeholder).toBe('••••••••')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[1]).toMatchObject({ selectedProfileId: profiles[1].id, profileId: profiles[0].id, autoReconnect: 'on', remember: true })
    expect((view.api.connect.mock.calls[0]?.[0] as ConnectionOptions).password).toBe('')
    expect(view.profiles().map(value => value.autoReconnect)).toEqual(['off', 'on'])
  })

  it.each(['on', 'off'] as const)('hydrates the ordinary matching initial form from saved %s policy before Connect or save', async policy => {
    const selected = profile(policy === 'off' ? 'Off profile' : 'On profile', policy === 'off' ? 1 : 2, policy)
    const view = await mount(undefined, { initial: selected.options })
    expect(view.select().value).toBe(policy)
    await act(async () => view.button('Add Favorite').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ autoReconnect: policy }))
    await act(async () => view.button('Connect').click())
    expect(view.api.connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ autoReconnect: policy }))
    expect(view.onConnected.mock.calls[0]?.[2]).toBe(policy)
  })

  it.each(['edit', 'reset', 'target', 'explicit-inherit'] as const)('does not let a late matching profile overwrite %s ownership', async owner => {
    const view = await mount(owner === 'explicit-inherit' ? 'inherit' : undefined, { initial: profile('Off profile', 1, 'off').options, initialTargetId: owner === 'target' ? id(50) : undefined, holdLibrary: true })
    if (owner === 'edit') await view.preference('on')
    if (owner === 'reset') await act(async () => view.button('Reset').click())
    await view.releaseLibrary()
    expect(view.select().value).toBe(owner === 'edit' ? 'on' : 'inherit')
  })
  it('saves the displayed preference and restores it when reopening and selecting that profile', async () => {
    const view = await mount('on')
    expect(view.select().value).toBe('on')
    await view.choose('Off profile')
    expect(view.select().value).toBe('off')
    await view.preference('on')
    await act(async () => view.button('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: id(1), autoReconnect: 'on' }))
    await view.reopen('inherit')
    await view.choose('Off profile')
    expect(view.select().value).toBe('on')
  })

  it('uses each selected profile policy, defaults older profiles to inherit, and Reset clears target-specific policy', async () => {
    const view = await mount('off')
    expect(view.select().value).toBe('off')
    await view.choose('On profile')
    expect(view.select().value).toBe('on')
    await view.choose('Older profile')
    expect(view.select().value).toBe('inherit')
    await view.preference('off')
    await view.choose('On profile')
    await view.answer("Don't Save")
    expect(view.select().value).toBe('on')
    await act(async () => view.button('Reset').click())
    expect(view.select().value).toBe('inherit')
  })

  it('preserves another profile policy when favoriting its row and sends the selected policy on form registration and Connect', async () => {
    const view = await mount()
    await view.choose('On profile')
    await act(async () => view.button('Unfavorite Off profile').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: id(1), autoReconnect: 'off', favorite: false }))
    expect(view.select().value).toBe('on')
    await view.preference('off')
    await act(async () => view.button('Register Server').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: id(2), autoReconnect: 'off', registered: true }))
    await act(async () => view.button('Connect').click())
    expect(view.api.connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mode: 'interactive', autoReconnect: 'off' }))
    expect(view.onConnected).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'off', expect.anything(), expect.any(String), expect.any(AbortSignal), [])
  })

  it('keeps a matching profile policy on ordinary live reuse while Keep Current preserves the target policy', async () => {
    const options = profile('Off profile', 1, 'off').options, targetId = id(50), handle = id(100)
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'sid:fixture' } }
    const info = { id: handle, targetId, generation: 1, server: options.server, database: options.database, serverVersion: '17', authentication }
    const view = await mount(undefined, { initial: options, beforeRender: workbench => {
      const attempt = workbench.connections.beginConnect(options, 1, targetId, detailsOf(options, 'on'))!
      workbench.connections.accept(info, options, targetId, authentication, attempt)
    } })
    view.api.connect.mockResolvedValue({ ok: true, value: info })
    view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
      const opened = await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
      expect(opened).toBeDefined()
      expect(needsDetailsConfirmation(opened!)).toBe(true)
      finishConnectionDetails(view.connections, opened!, 'current')
    })
    await act(async () => view.button('Connect').click())
    expect(view.api.connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ autoReconnect: 'off' }))
    expect(view.connectionTargets.get(targetId)?.details.autoReconnect).toBe('on')
    expect(view.onConnected).toHaveBeenCalledOnce()
  })

  it('submits explicit main reuse after query-only Disconnect and F5, then reattaches and executes only that query', async () => {
    const options = profile('Off profile', 1, 'off').options, targetId = id(50), handle = id(100), requested: string[] = []
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'sid:fixture' } }
    const info = { id: handle, targetId, generation: 1, server: options.server, database: options.database, serverVersion: '17', authentication }
    let pendingId = '', siblingId = ''
    const view = await mount('on', { initial: options, initialTargetId: targetId, beforeRender: async workbench => {
      const attempt = workbench.connections.beginConnect(options, 1, targetId, detailsOf(options, 'on'))!
      workbench.connections.accept(info, options, targetId, authentication, attempt)
      pendingId = workbench.documents.create('pending.sql', 'SELECT 1', 'Sales', handle).id
      siblingId = workbench.documents.create('sibling.sql', 'SELECT 2', 'Archive', handle).id
      await workbench.targets.changeConnection(pendingId, undefined)
      await workbench.targets.changeConnection(siblingId, undefined)
      workbench.documents.activate(pendingId)
      workbench.events.subscribe(event => { if (event.type === 'query.connectRequested') requested.push(event.tabId) })
      expect(await workbench.commands.execute('query.execute', undefined, 'keybinding')).toBe(true)
    } })
    expect(requested).toEqual([pendingId])
    const execute = vi.spyOn(view.queries, 'execute').mockResolvedValue()
    view.api.connect.mockResolvedValue({ ok: true, value: info })
    view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
      const opened = await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
      expect(opened?.targetId).toBe(targetId)
      view.targets.attachTarget(targetId, handle, true)
      await executePendingQuery({ ...view, tabId: pendingId, opened: opened! })
    })
    await act(async () => view.button('Connect').click())
    expect(view.api.connect).toHaveBeenCalledOnce()
    expect(view.api.connect.mock.calls[0][1]).toMatchObject({ mode: 'interactive', expectedPrincipal: authentication.principal })
    expect(view.api.connect.mock.calls[0][1]?.targetId).not.toBe(targetId)
    expect(view.connectionTargets.getSnapshot()).toHaveLength(1)
    expect(execute).toHaveBeenCalledExactlyOnceWith(pendingId)
    expect(view.documents.get(pendingId)).toMatchObject({ connectionId: handle, targetId, attachWanted: true, database: 'Sales' })
    expect(view.documents.get(siblingId)).toMatchObject({ connectionId: undefined, targetId, attachWanted: false, database: 'Archive' })
  })
})

describe('Reset and the form environment', () => {
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  it('forgets the environment the user set before Reset, so typing that server again shows and keeps its saved label', async () => {
    const saved: ConnectionProfile = { id: id(9), options: { ...connectionDefaults('win32'), server: 'sql-prod-01', environment: 'Production' }, favorite: false, registered: false }
    const view = await mount(undefined, { profiles: [saved] })
    const server = () => view.host.querySelector<HTMLInputElement>('#connect-server')!
    const environment = () => view.host.querySelector<HTMLSelectElement>('#connect-environment')!
    await type(server(), 'sql-prod-01')
    expect(environment().value).toBe('Production')
    await act(async () => { environment().value = 'Staging'; environment().dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => view.button('Reset').click())
    // Typed again after Reset, the server shows its saved label once more, and Connect does not claim the form set one.
    await type(server(), 'sql-prod-01')
    expect(environment().value).toBe('Production')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect).toHaveBeenCalledTimes(1)
    expect(view.api.connect.mock.calls[0]?.[1]).not.toHaveProperty('setsEnvironment')
  })
})

const pick = async (view: Awaited<ReturnType<typeof mount>>, selector: string, value: string) => {
  const field = view.host.querySelector<HTMLSelectElement | HTMLInputElement>(selector)!
  await act(async () => {
    if (field instanceof HTMLInputElement) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    else field.value = value
    field.dispatchEvent(new Event(field instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }))
  })
}
/** What the line above the footer says, its tone, and whether it has the warning icon. */
const notice = (view: Awaited<ReturnType<typeof mount>>) => { const note = view.host.querySelector('.connect-outcome .field-note[role="status"]')!; return [note.textContent, note.getAttribute('data-tone'), !!note.querySelector('[data-icon="warning"]')] }
const text = (view: Awaited<ReturnType<typeof mount>>) => view.host.textContent ?? ''
const prompt = () => document.body.querySelector<HTMLElement>('.sub-dialog')
const promptButton = (label: string) => [...prompt()!.querySelectorAll('button')].find(value => value.textContent === label)!
describe('saving connection details', () => {
  const live = (options: ConnectionOptions, details = detailsOf(options, 'off')) => (workbench: ReturnType<typeof workbenchFixture>) => {
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'sid:fixture' } }
    const attempt = workbench.connections.beginConnect(options, 1, id(50), details)!
    workbench.connections.accept({ id: id(100), targetId: id(50), generation: 1, server: options.server, database: options.database, serverVersion: '17', authentication }, options, id(50), authentication, attempt)
  }

  it('applies a saved name, color and environment to the live Explorer connection at once', async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved], beforeRender: live(saved.options) })
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    await pick(view, 'input[type="color"]', '#e51400')
    await pick(view, '#connect-environment', 'Production')
    await pick(view, '#connect-auto-reconnect', 'on')
    expect(view.connections.get(id(50))).toMatchObject({ displayName: 'Off profile' })
    await act(async () => view.button('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id, autoReconnect: 'on' }))
    expect(view.connections.get(id(50))).toMatchObject({ displayName: 'Renamed', color: '#e51400', environment: 'Production' })
    expect(view.connectionTargets.get(id(50))?.details).toEqual({ displayName: 'Renamed', color: '#e51400', environment: 'Production', autoReconnect: 'on' })
  })

  it('leaves Explorer connections for another server alone', async () => {
    const saved = profile('Off profile', 1, 'off'), other = profile('Other', 2, 'off')
    const view = await mount(undefined, { profiles: [saved, other], beforeRender: live(other.options) })
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    await act(async () => view.button('Save').click())
    expect(view.connections.get(id(50))).toMatchObject({ displayName: 'Other' })
  })

  it('asks before Cancel, Close or Escape drops edits to a saved connection', async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved] })
    await view.choose('Off profile')
    await pick(view, '#connect-environment', 'Production')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save changes to Off profile?')
    // Cancel in the prompt keeps editing; the form keeps its edit.
    await act(async () => promptButton('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.host.querySelector<HTMLSelectElement>('#connect-environment')!.value).toBe('Production')
    await act(async () => view.host.querySelector('form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(prompt()).not.toBeNull()
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id, options: expect.objectContaining({ environment: 'Production' }) }))
    expect(view.closed).toHaveBeenCalledOnce()
  })

  it("closes without saving on Don't Save, and without asking when nothing changed or the edits are saved", async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved] })
    await view.choose('Off profile')
    await act(async () => view.button('Close Connection Dialog').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledTimes(1)
    await pick(view, '#connect-name', 'Renamed')
    await act(async () => view.button('Close Connection Dialog').click())
    await act(async () => promptButton("Don't Save").click())
    expect(view.closed).toHaveBeenCalledTimes(2)
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
    await pick(view, '#connect-name', 'Saved name')
    await act(async () => view.button('Save').click())
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledTimes(3)
  })

  it('leaves a live connection-only label alone when a save changes no labels', async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved], beforeRender: live(saved.options, { ...detailsOf(saved.options, 'off'), environment: 'Staging' }) })
    await view.choose('Off profile')
    await act(async () => view.button('Register Server').click())
    await act(async () => view.button('Unfavorite Off profile').click())
    expect(view.saveConnectionProfile).toHaveBeenCalledTimes(2)
    expect(view.connections.get(id(50))).toMatchObject({ environment: 'Staging' })
  })

  it('asks about edits to an alias the form found by its labels, and saves them to that alias', async () => {
    const first = profile('First alias', 1, 'off'), second = { ...profile('Second alias', 2, 'on'), options: { ...first.options, displayName: 'Second alias' } }
    const view = await mount(undefined, { profiles: [first, second], initial: second.options })
    await pick(view, '#connect-name', 'Renamed alias')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save changes to Second alias?')
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: second.id, options: expect.objectContaining({ displayName: 'Renamed alias' }) }))
  })

  it('keeps the environment main kept when Connect saves edited details from a form without one', async () => {
    const plain = profile('First alias', 1, 'off'), first = { ...plain, options: { ...plain.options, environment: 'Production' } }, second = { ...profile('Second alias', 2, 'on'), options: { ...first.options, displayName: 'Second alias' } }
    const view = await mount(undefined, { profiles: [first, second], initial: { ...first.options, displayName: '', environment: undefined } })
    view.api.connect.mockImplementation(async (value, context) => { const options = value as ConnectionOptions; return { ok: true, value: { id: id(100), targetId: context!.targetId, server: options.server, database: options.database, generation: 1, serverVersion: '17', environment: 'Production', authentication: { principal: { provider: 'sqlserver', authentication: options.authentication, id: 'sid:fixture' } } } } })
    await pick(view, '#connect-name', 'Named now')
    await act(async () => view.button('Connect').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ options: expect.objectContaining({ displayName: 'Named now', environment: 'Production' }) }))
  })

  const aliasPair = () => {
    const first = profile('First alias', 1, 'off'), second = { ...profile('Second alias', 2, 'on'), options: { ...first.options, displayName: 'Second alias' } }
    return [first, second] as const
  }

  it('saves other settings on a prefilled form as a new entry instead of overwriting the one it began from', async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved], initial: saved.options })
    await pick(view, '#connect-database', 'OtherDb')
    await act(async () => view.button('Add Favorite').click())
    expect(view.saveConnectionProfile.mock.calls.at(-1)?.[0].id).toBeUndefined()
  })

  it('forgets label edits when the server changes, so Connect asks again for the new server', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Edited')
    await pick(view, '#connect-server', 'server-2')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
  })

  it('does not treat a name typed back to where it began as a change', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Edited')
    await pick(view, '#connect-name', 'Off profile')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
  })

  it('tracks the alias when Reconnect on startup is the first edit, and Connect saves to that alias', async () => {
    const [first, second] = aliasPair(), view = await mount(undefined, { profiles: [first, second], initial: second.options })
    await pick(view, '#connect-auto-reconnect', 'off')
    await pick(view, '#connect-name', 'Renamed alias')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save changes to Second alias?')
    await act(async () => promptButton('Cancel').click())
    await act(async () => view.button('Connect').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: second.id, options: expect.objectContaining({ displayName: 'Renamed alias' }) }))
  })

  it('does not ask when only a password changed on a form that began unlike its entry', async () => {
    const saved: ConnectionProfile = { ...profile('Saved name', 1, 'off'), options: { ...profile('Saved name', 1).options, authentication: 'sql', username: 'reader' } }
    const view = await mount(undefined, { profiles: [saved], initial: { ...saved.options, displayName: 'Connection name' } })
    await pick(view, '#connect-password', 'secret')
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
  })

  it('applies only the labels a save changed, keeping a connection-only environment', async () => {
    const saved = profile('Off profile', 1, 'off'), view = await mount(undefined, { profiles: [saved], beforeRender: live(saved.options, { ...detailsOf(saved.options, 'off'), environment: 'Staging' }) })
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    await act(async () => view.button('Save').click())
    expect(view.connections.get(id(50))).toMatchObject({ displayName: 'Renamed', environment: 'Staging' })
  })

  it('saves labels from Connect to the entry main recorded, not a chosen entry whose settings changed', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, '#connect-database', 'OtherDb')
    await pick(view, '#connect-name', 'Other database')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual(['displayName'])
    expect(view.saveConnectionProfile.mock.calls.at(-1)?.[0]).toMatchObject({ id: undefined, options: expect.objectContaining({ database: 'OtherDb', displayName: 'Other database' }) })
  })

  it('reports a failed History save after Connect where Connect reports history warnings', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    view.saveConnectionProfile.mockResolvedValueOnce({ ok: false, error: 'The settings file is locked.' })
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[0]).toMatchObject({ historyWarning: 'Connected, but the changed name, color or environment could not be saved to History.' })
  })

  it('does not offer to save edits onto another entry the changed settings now match', async () => {
    const first = profile('First', 1, 'off'), other = { ...profile('Other', 2, 'off'), options: { ...first.options, database: 'OtherDb', displayName: 'Other' } }
    const view = await mount(undefined, { profiles: [first, other], initial: first.options })
    await pick(view, '#connect-database', 'OtherDb')
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
  })

  it('counts only labels the user edited, not an entry label filled in after editing began', async () => {
    const master = profile('Master', 1, 'off'), sales = { ...profile('Sales', 2, 'off'), options: { ...master.options, database: 'sales', displayName: 'Sales', environment: 'Production' } }
    const view = await mount(undefined, { profiles: [master, sales], initial: master.options })
    await pick(view, '#connect-database', 'sales')
    expect(view.host.querySelector<HTMLSelectElement>('#connect-environment')!.value).toBe('Production')
    await pick(view, '#connect-name', 'Sales reporting')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual(['displayName'])
  })

  it("saves only the changed labels from Connect, keeping the entry's others", async () => {
    const saved = profile('Saved name', 1, 'off'), view = await mount(undefined, { profiles: [saved], initial: { ...saved.options, displayName: 'Connection name' } })
    await pick(view, 'input[type="color"]', '#e51400')
    await act(async () => view.button('Connect').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id, options: expect.objectContaining({ displayName: 'Saved name', color: '#e51400' }), autoReconnect: 'off' }))
  })

  it('asks about and saves to the same alias when the labels are retyped to match another', async () => {
    const [first, second] = aliasPair(), view = await mount(undefined, { profiles: [first, second], initial: second.options })
    await pick(view, '#connect-name', 'First alias')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save changes to Second alias?')
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: second.id }))
  })

  it('applies only the changed labels when a save without an id updates the entry with these settings', async () => {
    const first = profile('First', 1, 'off'), other = { ...profile('Other', 2, 'off'), options: { ...first.options, database: 'OtherDb', displayName: 'Other' } }
    const view = await mount(undefined, { profiles: [first, other], initial: first.options, beforeRender: live(other.options, { ...detailsOf(other.options, 'off'), environment: 'Staging' }) })
    await pick(view, '#connect-database', 'OtherDb')
    await pick(view, '#connect-name', 'Renamed other')
    await act(async () => view.button('Save').click())
    expect(view.saveConnectionProfile.mock.calls.at(-1)?.[0].id).toBeUndefined()
    expect(view.connections.get(id(50))).toMatchObject({ displayName: 'Renamed other', environment: 'Staging' })
  })

  it('sends main the alias the edits began on, so the reconnect policy lands with the labels', async () => {
    const [first, second] = aliasPair(), view = await mount(undefined, { profiles: [first, second], initial: second.options })
    await pick(view, '#connect-name', 'Renamed alias')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[1]).toMatchObject({ selectedProfileId: second.id })
  })

  it('keeps nothing in History when Stop ends a connect that main then answers', async () => {
    const view = await mount()
    const onStop = vi.fn()
    await view.reopen(undefined, { onStop })
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    const answer = deferred<Awaited<ReturnType<VariaApi['connect']>>>()
    view.api.connect.mockImplementationOnce(() => answer.promise)
    await act(async () => view.button('Connect').click())
    expect(view.host.querySelector('.connect-outcome [role="status"] [data-icon="loading"].codicon-modifier-spin')).not.toBeNull()
    await act(async () => view.button('Stop').click())
    expect(onStop).toHaveBeenCalledOnce()
    await act(async () => answer.resolve({ ok: true, value: { id: id(100), server: 'server-1', database: '', generation: 1, serverVersion: '17', authentication: { principal: { provider: 'sqlserver', authentication: 'windows', id: 'sid:fixture' } } } }))
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
  })

  it('stops the attempt when Escape is pressed in the filter box, and keeps the filter', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, 'input[aria-label="Filter Connections"]', 'Off')
    const filter = view.host.querySelector<HTMLInputElement>('input[aria-label="Filter Connections"]')!
    const escape = () => act(async () => { filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    const answer = deferred<Awaited<ReturnType<VariaApi['connect']>>>()
    view.api.connect.mockImplementationOnce(() => answer.promise)
    await act(async () => view.button('Connect').click())
    const cancels = view.api.cancelConnectionRequests.mock.calls.length
    await escape()
    expect(view.api.cancelConnectionRequests.mock.calls.length).toBe(cancels + 1)
    expect(filter.value).toBe('Off')
    await act(async () => answer.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' }))
    // With nothing to stop, Escape clears the box.
    await escape()
    expect(filter.value).toBe('')
  })

  it('holds Stop and Escape while Connect writes the changed labels to History', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await pick(view, '#connect-name', 'Renamed')
    const write = deferred<Awaited<ReturnType<VariaApi['saveConnectionProfile']>>>()
    view.saveConnectionProfile.mockImplementationOnce(() => write.promise)
    await act(async () => { view.button('Connect').click() })
    expect(view.saveConnectionProfile).toHaveBeenCalledOnce()
    expect(view.button('Stop').disabled).toBe(true)
    const cancels = view.api.cancelConnectionRequests.mock.calls.length
    await act(async () => view.host.querySelector('form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(view.api.cancelConnectionRequests.mock.calls.length).toBe(cancels)
    await act(async () => write.resolve({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [] } }))
    expect(view.onConnected).toHaveBeenCalledOnce()
  })

  it('gives a new connection the same labels Connect records in History', async () => {
    const chosen = profile('Chosen', 1, 'on'), reporting = { ...profile('Reporting', 2, 'off'), options: { ...chosen.options, database: 'OtherDb', displayName: 'Reporting', color: '#00aa00' } }
    const view = await mount(undefined, { profiles: [chosen, reporting] })
    await view.choose('Chosen')
    await pick(view, '#connect-database', 'OtherDb')
    await pick(view, 'input[type="color"]', '#e51400')
    await act(async () => view.button('Connect').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: reporting.id, options: expect.objectContaining({ displayName: 'Reporting', color: '#e51400' }), autoReconnect: 'off' }))
    expect(view.onConnected.mock.calls[0]?.[1]).toMatchObject({ displayName: 'Reporting', color: '#e51400' })
    expect(view.onConnected.mock.calls[0]?.[2]).toBe('off')
  })

  it('tells Connect which details the user edited, so a reused connection takes them without asking again', async () => {
    const view = await mount()
    await view.choose('Off profile')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
    await view.choose('On profile')
    await pick(view, 'input[type="color"]', '#e51400')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[1]?.[6]).toEqual(['color'])
    // Main records no labels when it reuses a live connection: the dialog saves them to that History entry itself.
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: id(2), options: expect.objectContaining({ color: '#e51400' }), autoReconnect: 'on' }))
  })
})

describe('changed details on a reused connection', () => {
  const opened = (reused: boolean): OpenedConnection => ({
    id: 'handle', targetId: 'target', generation: 1, bindingRevision: 0, reused,
    current: { displayName: 'Old', color: '#111111', environment: 'Staging', autoReconnect: 'off' },
    selected: { displayName: 'New', color: '#222222', environment: 'Production', autoReconnect: 'on' }
  })
  it('applies only the changed fields to a reused connection and keeps its other labels', () => {
    expect(withChangedDetails(opened(true), ['displayName']).selected).toEqual({ displayName: 'New', color: '#111111', environment: 'Staging', autoReconnect: 'off' })
  })
  it('leaves a new connection with every selected detail', () => {
    expect(withChangedDetails(opened(false), ['displayName']).selected).toEqual(opened(false).selected)
  })
})

describe('Save and Test Connection', () => {
  const sqlProfile = (): ConnectionProfile => ({ ...profile('Sql profile', 7), options: { ...connectionDefaults('win32'), server: 'server-7', displayName: 'Sql profile', authentication: 'sql', username: 'reader' } })
  const type = async (view: Awaited<ReturnType<typeof mount>>, selector: string, value: string) => {
    const field = view.host.querySelector<HTMLInputElement>(selector)!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  const discover = (answer: Awaited<ReturnType<VariaApi['discoverDatabases']>>) => {
    const fn = vi.fn<VariaApi['discoverDatabases']>(async () => answer)
    ;(window as unknown as { varia: VariaApi }).varia.discoverDatabases = fn
    return fn
  }
  const remember = (view: Awaited<ReturnType<typeof mount>>) => [...view.host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(box => box.parentElement?.textContent === 'Remember password')!

  describe('restored SQL login without a saved password', () => {
    const principal = { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sid:fixture' }
    const restored = () => ({
      id: id(50), inExplorer: true, resumeWanted: true, options: connectionTargetOptions(sqlProfile().options),
      details: { autoReconnect: 'inherit' as const }, expectedPrincipal: principal
    })

    it.each([true, false])('reconnects the matching root and its attached tabs after a successful password retry (resumeWanted %s)', async resumeWanted => {
      const saved = sqlProfile(), target = { ...restored(), resumeWanted }
      let query = '', detached = ''
      const view = await mount(undefined, { profiles: [saved], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [target] })
        const tab = { kind: 'sql' as const, eol: 'lf' as const, dirty: true, text: 'SELECT 1', server: target.options.server, database: 'Sales', targetId: target.id }
        query = workbench.documents.reopen({ ...tab, name: 'query.sql', attachWanted: true }).id
        detached = workbench.documents.reopen({ ...tab, name: 'detached.sql', attachWanted: false }).id
      } })
      view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
        const opened = await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
        if (!opened) return
        const live = finishConnectionDetails(view.connections, opened, 'current')
        if (live?.targetId) view.targets.attachTarget(live.targetId, live.id, true)
      })
      await view.choose('Sql profile')
      view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', connectionFailure: 'credentials-required' })
      await type(view, '#connect-password', 'invalid')
      await act(async () => view.button('Update Credentials and Reconnect').click())
      expect(view.documents.get(query)?.connectionId).toBeUndefined()
      expect(view.connectionTargets.getSnapshot()).toHaveLength(1)
      await type(view, '#connect-password', 'typed')
      await act(async () => view.button('Update Credentials and Reconnect').click())
      expect(view.api.connect).toHaveBeenCalledTimes(2)
      for (const [, context] of view.api.connect.mock.calls) {
        expect(context).toMatchObject({ targetId: target.id, expectedPrincipal: principal, credentialIntent: 'update-credentials', remember: false })
      }
      expect(view.connectionTargets.getSnapshot()).toHaveLength(1)
      expect(view.connectionTargets.get(target.id)?.lifecycle.state).toBe('connected')
      expect(view.documents.get(query)).toMatchObject({ targetId: target.id, connectionId: id(100), database: 'Sales' })
      expect(view.documents.get(detached)?.connectionId).toBeUndefined()
    })

    it('matches equivalent defaults without a History entry but refuses a different authenticated account', async () => {
      const target = restored(), initial = { ...sqlProfile().options, provider: 'sqlserver' as const, encrypt: undefined }
      const view = await mount(undefined, { initial, profiles: [], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [target] })
      } })
      view.api.connect.mockResolvedValueOnce({ ok: true, value: {
        id: id(100), targetId: target.id, server: initial.server, database: initial.database, generation: 1, serverVersion: '17',
        authentication: { principal: { ...principal, id: 'sid:changed' } }
      } })
      view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
        await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
      })
      await type(view, '#connect-password', 'typed')
      await act(async () => view.button('Update Credentials and Reconnect').click())
      expect(view.api.connect.mock.calls[0][1]).toMatchObject({ targetId: target.id, expectedPrincipal: principal })
      expect(view.connectionTargets.get(target.id)).toMatchObject({ lifecycle: { state: 'disconnected', reason: 'identity-changed' }, expectedPrincipal: principal })
      expect(view.api.acceptConnectionRequest).not.toHaveBeenCalled()
    })

    it.each(['typed', 'saved'] as const)('uses the original pinned server spelling and SID after a case-only edit (%s password)', async source => {
      const target = restored(), saved = sqlProfile()
      const prior = { ...target, options: { ...target.options, server: 'tcp:127.0.0.1,14522' } }
      const profile = { ...saved, options: { ...saved.options, server: 'TCP:127.0.0.1,14522' } }
      const workspace = { version: 1 as const, targets: [prior] }
      const guard = new ConnectionAuthenticationGuard()
      guard.restore(workspace)
      const view = await mount(undefined, { profiles: [profile], savedPasswords: source === 'saved' ? [profile.id] : [],
        beforeRender: workbench => { workbench.connectionTargets.restore(workspace) } })
      await view.choose('Sql profile')
      if (source === 'typed') await type(view, '#connect-password', 'typed')
      await act(async () => view.button(source === 'typed' ? 'Update Credentials and Reconnect' : 'Connect').click())
      const [sent, context] = view.api.connect.mock.calls[0]
      expect(sent).toMatchObject({ server: prior.options.server })
      expect(context).toMatchObject({ targetId: prior.id, credentialIntent: 'update-credentials', expectedPrincipal: principal })
      expect(guard.prepare(sent, context)).toMatchObject({ targetId: prior.id, expectedPrincipal: principal })
      expect(() => guard.prepare(profile.options, context)).toThrow('identity changed')
      if (source === 'saved') expect(context).toMatchObject({ profileId: profile.id, remember: true })
    })

    it.each(['wanted', 'open tab', 'recent History', 'credential', 'last listed'] as const)('selects the best duplicate SQL root by %s', async priority => {
      const saved = { ...sqlProfile(), lastConnected: '2026-11-01T12:00:00.000Z' }
      const credential = { profileId: saved.id, revision: id(11) }
      const first = { ...restored(), ...(priority === 'credential' ? { credential, resumeWanted: false } : {}),
        ...(priority === 'recent History' ? { profileId: saved.id } : {}) }
      const second = { ...restored(), id: id(51), resumeWanted: priority !== 'wanted' }
      const view = await mount(undefined, { profiles: [saved], savedPasswords: priority === 'credential' ? [saved.id] : [], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [first, second] })
        if (priority === 'wanted' || priority === 'open tab' || priority === 'credential')
          workbench.documents.reopen({ name: 'query.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1',
            targetId: priority === 'open tab' ? first.id : second.id, attachWanted: true })
      } })
      await view.choose('Sql profile')
      if (priority !== 'credential') await type(view, '#connect-password', 'typed')
      await act(async () => view.button(priority === 'credential' ? 'Connect' : 'Update Credentials and Reconnect').click())
      expect(view.api.connect.mock.calls[0][1]).toMatchObject({ targetId: priority === 'last listed' ? second.id : first.id, expectedPrincipal: principal })
      if (priority === 'credential') expect(view.api.connect.mock.calls[0][1]?.credential).toEqual(credential)
      expect(view.connectionTargets.getSnapshot()).toHaveLength(2)
    })

    it('also sends the prior account for an explicitly submitted blank password', async () => {
      const target = restored(), view = await mount(undefined, { initial: sqlProfile().options, profiles: [], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [target] })
      } })
      await act(async () => view.button('Connect').click())
      expect(view.api.connect.mock.calls[0][1]).toMatchObject({ targetId: target.id, expectedPrincipal: principal, credentialIntent: 'preserve' })
    })

    it.each([
      ['another profile', [{ ...restored(), profileId: id(51) }]],
      ['a remembered credential', [{ ...restored(), credential: { profileId: id(51), revision: id(52) } }]],
      ['an unverified account', [{ ...restored(), expectedPrincipal: undefined }]],
      ['a hidden root', [{ ...restored(), inExplorer: false }]],
      ['another login', [{ ...restored(), options: { ...restored().options, username: 'writer' } }]],
      ['another database', [{ ...restored(), options: { ...restored().options, database: 'Sales' } }]],
      ['different TLS settings', [{ ...restored(), options: { ...restored().options, trustServerCertificate: true } }]]
    ] as const)('leaves the previous target alone for %s', async (_, targets) => {
      const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], beforeRender: workbench => {
        workbench.documents.reopen({ name: 'query.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', targetId: id(50), attachWanted: true })
        workbench.connectionTargets.restore({ version: 1, targets })
      } })
      await view.choose('Sql profile')
      await type(view, '#connect-password', 'typed')
      await act(async () => view.button('Connect').click())
      const context = view.api.connect.mock.calls[0][1]
      expect(targets.map(target => target.id)).not.toContain(context?.targetId)
      expect(context).not.toHaveProperty('expectedPrincipal')
      expect(view.connectionTargets.get(id(50))?.lifecycle.state).toBe('disconnected')
    })

    it('does not infer a reconnect from a typed Entra password', async () => {
      const initial = { ...sqlProfile().options, authentication: 'entraPassword' as const }
      const target = { ...restored(), options: connectionTargetOptions(initial), expectedPrincipal: { ...principal, authentication: initial.authentication } }
      const view = await mount(undefined, { initial, profiles: [], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [target] })
      } })
      await type(view, '#connect-password', 'typed')
      await act(async () => view.button('Connect').click())
      expect(view.api.connect.mock.calls[0][1]?.targetId).not.toBe(target.id)
      expect(view.api.connect.mock.calls[0][1]).not.toHaveProperty('expectedPrincipal')
    })

    it.each([undefined, id(8), id(7)])('requires the selected alias when two profiles match, with prior profile %s', async profileId => {
      const saved = sqlProfile(), alias = { ...saved, id: id(8), options: { ...saved.options, displayName: 'Alias' } }
      const target = { ...restored(), profileId }
      const view = await mount(undefined, { profiles: [saved, alias], beforeRender: workbench => {
        workbench.connectionTargets.restore({ version: 1, targets: [target] })
      } })
      await view.choose('Sql profile')
      await type(view, '#connect-password', 'typed')
      const reuse = profileId === saved.id
      await act(async () => view.button(reuse ? 'Update Credentials and Reconnect' : 'Connect').click())
      const context = view.api.connect.mock.calls[0][1]
      expect(context?.selectedProfileId).toBe(saved.id)
      expect(context?.targetId === target.id).toBe(reuse)
    })
  })

  describe.each(['', '   '])('missing SQL Server name %j', server => {
    it.each(['Load Databases', 'Test Connection', 'Save', 'Connect', 'Add Favorite', 'Register Server'])('focuses Server Name before %s and proceeds once corrected', async action => {
      const initial = { ...connectionDefaults('win32'), server, authentication: 'sql' as const, username: 'reader' }
      const view = await mount(undefined, { initial, profiles: [] })
      const databases = discover({ ok: true, value: [] })
      const field = view.host.querySelector<HTMLInputElement>('#connect-server')!
      const press = () => act(async () => {
        const button = view.button(action)
        button.focus()
        button.click()
      })
      expect(field.value).toBe(server)
      expect(field.hasAttribute('aria-invalid')).toBe(false)
      await press()
      expect(databases).not.toHaveBeenCalled()
      expect(view.api.connect).not.toHaveBeenCalled()
      expect(view.saveConnectionProfile).not.toHaveBeenCalled()
      expect(field.getAttribute('aria-invalid')).toBe('true')
      const error = document.getElementById(field.getAttribute('aria-describedby')!)!
      expect(error.textContent).toBe('Enter a server name.')
      expect(document.activeElement).toBe(field)

      await type(view, '#connect-server', 'sql-dev')
      expect(field.hasAttribute('aria-invalid')).toBe(false)
      expect(field.hasAttribute('aria-describedby')).toBe(false)
      await press()
      const sent = ['Save', 'Add Favorite', 'Register Server'].includes(action) ? view.saveConnectionProfile.mock.calls[0]?.[0].options
        : action === 'Connect' ? view.api.connect.mock.calls[0]?.[0]
          : databases.mock.calls[0]?.[0]
      expect(sent).toMatchObject({ server: 'sql-dev', authentication: 'sql', username: 'reader' })
    })
  })

  it('checks a typed password with the server before Save remembers it, and saves nothing when the check fails', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    expect(remember(view).checked).toBe(true)
    await type(view, '#connect-password', 'new-secret')
    expect(text(view)).toContain('Save checks this password with the server, then remembers it.')
    const failing = discover({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', details: { number: 18456, state: 8, class: 14 } })
    view.saveConnectionProfile.mockClear()
    await act(async () => view.button('Save').click())
    expect(failing).toHaveBeenCalledWith(expect.objectContaining({ password: 'new-secret' }), expect.objectContaining({ remember: true }))
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
    expect(text(view)).toContain('Login failed.')
    const passing = discover({ ok: true, value: [] })
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [saved.id], passwordSaved: true, passwordReplaced: true } }))
    await act(async () => view.button('Save').click())
    expect(passing).toHaveBeenCalledOnce()
    expect(view.saveConnectionProfile).toHaveBeenCalledWith(expect.objectContaining({ id: saved.id, saved: true, rememberPassword: true, options: expect.objectContaining({ password: 'new-secret' }) }))
    expect(text(view)).toContain('Saved to History. The new password is remembered.')
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')!.value).toBe('')
  })

  it('forgets the saved password when Remember password is unchecked and saved, as Connect does', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    await act(async () => remember(view).click())
    expect(text(view)).toContain('Save or Connect forgets the saved password.')
    await type(view, '#connect-password', 'typed')
    expect(text(view)).toContain('Save forgets the saved password and does not keep this one.')
    const check = discover({ ok: true, value: [] })
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [], passwordForgotten: true } }))
    await act(async () => view.button('Save').click())
    expect(check).not.toHaveBeenCalled()
    expect(view.saveConnectionProfile).toHaveBeenCalledWith(expect.objectContaining({ id: saved.id, forgetPassword: true }))
    expect(view.saveConnectionProfile.mock.calls.at(-1)?.[0]).not.toHaveProperty('rememberPassword')
    expect(text(view)).toContain('The saved password was forgotten, and the typed one was not kept.')
    // One that main could not remove is still there, which is a warning.
    const kept = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await kept.choose('Sql profile')
    await act(async () => remember(kept).click())
    await act(async () => kept.button('Save').click())
    expect(notice(kept)).toEqual(['Saved to History, but the saved password could not be removed.', 'warning', true])
  })

  it('says Object Explorer connections using the old password will need the new one', async () => {
    const saved = sqlProfile(), targetId = id(60)
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sid:reader' }, credential: { profileId: saved.id, revision: id(61) } }
    const view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id], beforeRender: workbench => {
      const attempt = workbench.connections.beginConnect(saved.options, 1, targetId, detailsOf(saved.options, 'inherit'))!
      workbench.connections.accept({ id: id(62), targetId, generation: 1, server: saved.options.server, database: '', serverVersion: '17', authentication }, saved.options, targetId, authentication, attempt)
    } })
    await view.choose('Sql profile')
    await type(view, '#connect-password', 'new-secret')
    expect(text(view)).toContain('Save remembers it. Connections that use the old one will ask for it.')
    // After Save, the notice says they need it only when main replaced the password.
    discover({ ok: true, value: [] })
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [saved.id], passwordSaved: true, passwordReplaced: true } }))
    await act(async () => view.button('Save').click())
    expect(notice(view)).toEqual(['Saved to History. The new password is remembered; Object Explorer connections that used the old one will need it entered when they next connect.', 'warning', true])
    await type(view, '#connect-password', 'new-secret')
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [saved.id], passwordSaved: true, passwordReplaced: false } }))
    await act(async () => view.button('Save').click())
    expect(text(view)).toContain('Saved to History. The password is remembered.')
    expect(text(view)).not.toContain('will need it entered')
  })

  it("closes on the close prompt's Save when Remember password was the user's choice", async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved] })
    await view.choose('Sql profile')
    await pick(view, '#connect-name', 'Renamed')
    await type(view, '#connect-password', 'typed')
    await act(async () => view.button('Cancel').click())
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id, options: expect.objectContaining({ displayName: 'Renamed' }) }))
    expect(view.closed).toHaveBeenCalledOnce()
  })

  it("says when saving other certificate settings forgot the remembered password, and the close prompt's Save stays open", async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    await act(async () => [...view.host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(box => box.parentElement?.textContent === 'Trust server certificate')!.click())
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [] } }))
    await act(async () => view.button('Cancel').click())
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id, options: expect.objectContaining({ trustServerCertificate: true }) }))
    expect(text(view)).toContain('The saved password was for the old settings, so it was forgotten')
    expect(notice(view).slice(1)).toEqual(['warning', true])
    expect(view.closed).not.toHaveBeenCalled()
  })

  it('waits for a running Load databases before Test Connection signs in, and Stop ends both', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    let answer!: (value: Awaited<ReturnType<VariaApi['discoverDatabases']>>) => void
    const calls = vi.fn<VariaApi['discoverDatabases']>(() => new Promise(resolve => { answer = resolve }))
    ;(window as unknown as { varia: VariaApi }).varia.discoverDatabases = calls
    await act(async () => view.button('Load Databases').click())
    await act(async () => view.button('Test Connection').click())
    expect(calls).toHaveBeenCalledOnce()
    // Load databases finds the remembered password rejected: the form forgets it, and Test does not sign in again
    // without one (another failed login would count toward a lockout policy).
    await act(async () => answer({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', passwordForgotten: true }))
    expect(calls).toHaveBeenCalledOnce()
    expect(remember(view).checked).toBe(false)
    expect(notice(view)).toEqual(['The saved password was rejected, so it has been removed. Enter the password.', 'warning', true])
    // With a typed password, Test signs in once Load databases has finished.
    await type(view, '#connect-password', 'typed')
    await act(async () => view.button('Load Databases').click())
    await act(async () => view.button('Test Connection').click())
    expect(calls).toHaveBeenCalledTimes(2)
    await act(async () => answer({ ok: true, value: [] }))
    expect(calls).toHaveBeenCalledTimes(3)
    expect(calls.mock.calls[2][0]).toMatchObject({ password: 'typed' })
    await act(async () => answer({ ok: true, value: [] }))
    expect(text(view)).toContain('Connected to server-7')
    // Stop while Test waits cancels the Load databases quietly and sends no Test.
    await act(async () => view.button('Load Databases').click())
    const loading = calls.mock.calls[3][1]?.requestId
    await act(async () => view.button('Test Connection').click())
    await act(async () => view.button('Stop').click())
    expect(view.api.cancelConnectionRequests).toHaveBeenCalledWith([loading])
    await act(async () => answer({ ok: false, error: 'Canceled.', code: 'CANCELLED' }))
    expect(calls).toHaveBeenCalledTimes(4)
    expect(text(view)).toContain('Test canceled.')
    expect(text(view)).not.toContain('Could not load databases')
  })

  it('drops what the last action said once Reset, a folder change or a load moves on, and keeps a save\'s answer while databases load', async () => {
    const view = await mount()
    let name = 'On profile'
    const save = async () => {
      await view.choose(name)
      await pick(view, '#connect-name', name += '*')
      await act(async () => view.button('Save').click())
      expect(text(view)).toContain('Saved to History.')
    }
    const press = (name: string) => act(async () => view.button(name).click())
    await save()
    // Focusing Database Name loads its list: the save's answer stays.
    discover({ ok: true, value: [] })
    await act(async () => view.host.querySelector<HTMLInputElement>('#connect-database')!.focus())
    expect(text(view)).toContain('No databases are visible to this login.')
    expect(text(view)).toContain('Saved to History.')
    await press('Reset')
    expect(text(view)).not.toContain('Saved to History.')
    // So do the settings beside the fields that only change what Save or Connect does.
    await pick(view, '#connect-auth', 'sql')
    await pick(view, '#connect-user', 'reader')
    const again = async () => { await act(async () => view.button('Save').click()); expect(text(view)).toContain('Saved to History.') }
    await again()
    await act(async () => remember(view).click())
    expect(text(view)).not.toContain('Saved to History.')
    await again()
    await view.preference('off')
    expect(text(view)).not.toContain('Saved to History.')
    await press('Reset')
    await save()
    await press('New Connection Folder')
    await pick(view, 'input[aria-label="New Folder Name"]', 'Production')
    await press('Create')
    expect(text(view)).not.toContain('Saved to History.')
    await save()
    const folder = view.host.querySelector<HTMLSelectElement>('#connect-folder')!
    await pick(view, '#connect-folder', [...folder.options].find(option => option.textContent === 'Production')!.value)
    expect(text(view)).not.toContain('Saved to History.')
    await press('Reset')
    await save()
    await press('Rename Folder Production')
    await pick(view, '.connect-folder-input', 'Live')
    await act(async () => view.host.querySelector<HTMLButtonElement>('.connect-folder-input ~ .primary')!.click())
    expect(text(view)).not.toContain('Saved to History.')
    await save()
    await press('Delete Folder Live')
    expect(text(view)).not.toContain('Saved to History.')
    // So does an Advanced value out of range, though it never reaches the options.
    await save()
    await press('Advanced')
    await pick(view, '#advanced-packetSize', '100')
    expect(text(view)).not.toContain('Saved to History.')
    await pick(view, '#advanced-packetSize', '8192')
    await press('Connection Properties')
    // A stopped test is over once the list loads.
    const held = deferred<Awaited<ReturnType<VariaApi['discoverDatabases']>>>()
    vi.mocked(window.varia.discoverDatabases).mockReturnValueOnce(held.promise)
    await press('Test Connection')
    expect(view.host.querySelector('.connect-outcome [role="status"] [data-icon="loading"].codicon-modifier-spin')).not.toBeNull()
    await press('Stop')
    await act(async () => held.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' }))
    expect(text(view)).toContain('Test canceled.')
    discover({ ok: true, value: [] })
    await press('Load Databases')
    expect(text(view)).not.toContain('Test canceled.')
  })

  it('describes the Password field only by a note that is there, whatever Save does with the password', async () => {
    const saved = sqlProfile()
    const described = (view: Awaited<ReturnType<typeof mount>>) => {
      const ids = view.host.querySelector('#connect-password')!.getAttribute('aria-describedby')?.split(' ') ?? []
      for (const id of ids) expect(view.host.querySelector('#' + id), id).not.toBeNull()
      return ids
    }
    for (const noPasswordStorage of [true, false]) for (const profiles of [[saved], []]) {
      const view = await mount(undefined, { profiles, noPasswordStorage, initial: { ...saved.options, displayName: '' } })
      expect(described(view)).toEqual([])
      await pick(view, '#connect-password', 'typed')
      expect(described(view)).toEqual(noPasswordStorage ? [] : ['connect-password-save-note'])
      if (noPasswordStorage) continue
      await act(async () => remember(view).click())
      expect(described(view)).toEqual(['connect-password-save-note'])
    }
  })

  it('has room for every note its lines can show, so none moves the fields below', async () => {
    const view = await mount(undefined, { profiles: [], initial: sqlProfile().options })
    const row = () => view.host.querySelector('#connect-password')!.closest('.property-row')!.parentElement!.querySelector('.connect-note-space')!
    const room = () => [...row().querySelectorAll('[data-note]')].map(item => item.getAttribute('data-note'))
    expect(room()).toHaveLength(7)
    await pick(view, '#connect-password', 'typed')
    expect(room()).toContain(row().querySelector('.field-note')!.textContent)
    await act(async () => remember(view).click())
    expect(room()).toContain(row().querySelector('.field-note')!.textContent)
    discover({ ok: true, value: [] })
    await act(async () => view.button('Load Databases').click())
    const databases = [...view.host.querySelectorAll('.connect-note-space')].find(item => item.textContent?.includes('No databases are visible'))!
    expect([...databases.querySelectorAll('[data-note]')].map(item => item.getAttribute('data-note'))).toContain(databases.querySelector('.field-note')!.textContent)
    // A list that did not load is a warning beside the field, in the same line.
    const note = () => databases.querySelector('.field-note')!
    expect([note().getAttribute('data-tone'), note().querySelector('[data-icon]')]).toEqual([null, null])
    discover({ ok: false, error: 'Login failed.', code: 'SQL_ERROR' })
    await act(async () => view.button('Load Databases').click())
    expect(note().textContent).toBe('Could not load databases: Login failed. You can enter a database name manually.')
    expect([note().getAttribute('data-tone'), note().querySelector('[data-icon="warning"]') !== null]).toEqual(['warning', true])
    // The room is not read out, and says nothing to anyone.
    expect([...view.host.querySelectorAll('[data-note]')].filter(item => item.getAttribute('aria-hidden') !== 'true' || item.textContent)).toEqual([])
  })

  it('keeps the password panel\'s buttons and an invalid Advanced field in view', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    const shown: (Element | string)[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { shown.push(this) })
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Password must be changed.', code: 'SQL_ERROR', details: { number: 18488, state: 1, class: 14, server: saved.options.server } })
    await act(async () => view.button('Connect').click())
    expect(shown).toContain(view.host.querySelector('.connect-change-password'))
    expect(view.host.querySelector('.connect-failure .inline-error-body .connect-error-details')).not.toBeNull()
    await pick(view, '#connect-new-password', 'New#Strong1')
    await pick(view, '#connect-confirm-password', 'New#Strong1')
    shown.length = 0
    view.api.changePassword.mockResolvedValueOnce({ ok: false, error: 'Password validation failed.', code: 'SQL_ERROR', details: { number: 18466, state: 1, class: 14, server: saved.options.server } })
    await act(async () => view.button('Change Password & Connect').click())
    expect(shown).toContain(view.button('Change Password & Connect').parentElement)
    expect(view.host.querySelector('.connect-change-password-error .inline-error-body .connect-error-details')).not.toBeNull()
    await act(async () => view.host.querySelector<HTMLButtonElement>('.connect-change-password-actions button:last-child')!.click())
    await act(async () => view.button('Advanced').click())
    shown.length = 0
    const size = view.host.querySelector<HTMLInputElement>('#advanced-packetSize')!
    size.focus()
    await pick(view, '#advanced-packetSize', '100')
    expect(shown).toContain(size)
  })

  it('shows one folder name field at a time', async () => {
    const view = await mount(), fields = () => [...view.host.querySelectorAll('.connect-folder-input')].map(field => field.getAttribute('aria-label'))
    const press = (name: string) => act(async () => view.button(name).click())
    await press('New Connection Folder')
    await pick(view, 'input[aria-label="New Folder Name"]', 'Production')
    await press('Create')
    await press('New Connection Folder')
    expect(fields()).toEqual(['New Folder Name'])
    await press('Rename Folder Production')
    expect(fields()).toHaveLength(1)
    expect(fields()).not.toContain('New Folder Name')
    await press('New Connection Folder')
    expect(fields()).toEqual(['New Folder Name'])
  })

  it('warns when Save could not keep what was asked, and only then', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved] })
    await view.choose('Sql profile')
    await act(async () => view.button('Save').click())
    expect(notice(view)).toEqual(['Saved to History.', null, false])
    discover({ ok: true, value: [] })
    await pick(view, '#connect-password', 'typed')
    if (!remember(view).checked) await act(async () => remember(view).click())
    await act(async () => view.button('Save').click())
    expect(notice(view)).toEqual(['Saved to History, but the password could not be remembered.', 'warning', true])
  })

  it('says a remembered password was forgotten only when the saved settings changed', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    await pick(view, '#connect-name', 'Renamed')
    // Storage unavailable after the dialog loaded lists no passwords; the settings are the same, so none was forgotten.
    view.saveConnectionProfile.mockImplementationOnce(async () => ({ ok: true, value: { library: { version: 1, profiles: view.profiles() }, savedPasswords: [] } }))
    await act(async () => view.button('Save').click())
    expect(text(view)).toContain('Saved to History.')
    expect(text(view)).not.toContain('was for the old')
  })

  it('offers to trust the certificate and test again after a failed test, without connecting', async () => {
    const view = await mount()
    await type(view, '#connect-server', 'cert-server')
    const failing = discover({ ok: false, error: 'The certificate chain was issued by an authority that is not trusted.', code: 'SQL_ERROR', details: { number: -2146893019, state: 0, class: 20, server: 'cert-server', reason: 'certificate' } })
    await act(async () => view.button('Test Connection').click())
    expect(failing).toHaveBeenCalledOnce()
    const passing = discover({ ok: true, value: [{ name: 'master', isSystem: true, isSnapshot: false }] })
    await act(async () => view.button('Trust server certificate and test').click())
    expect(passing).toHaveBeenCalledWith(expect.objectContaining({ trustServerCertificate: true }), expect.anything())
    expect(view.api.connect).not.toHaveBeenCalled()
    expect(text(view)).toContain('Connected to cert-server')
  })

  it('tests again with the password remembered for the trusted settings after Trust server certificate', async () => {
    const trusted = { ...sqlProfile(), options: { ...sqlProfile().options, trustServerCertificate: true } }
    const view = await mount(undefined, { profiles: [trusted], savedPasswords: [trusted.id], initial: { ...trusted.options, displayName: '', trustServerCertificate: false } })
    discover({ ok: false, error: 'The certificate chain was issued by an authority that is not trusted.', code: 'SQL_ERROR', details: { number: -2146893019, state: 0, class: 20, server: 'server-7', reason: 'certificate' } })
    await act(async () => view.button('Test Connection').click())
    const passing = discover({ ok: true, value: [] })
    await act(async () => view.button('Trust server certificate and test').click())
    expect(passing).toHaveBeenCalledWith(expect.objectContaining({ trustServerCertificate: true, password: '' }), expect.objectContaining({ profileId: trusted.id }))
  })

  it('warns that trusting the certificate needs the password again when it was remembered for the old settings', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    const failing = discover({ ok: false, error: 'The certificate chain was issued by an authority that is not trusted.', code: 'SQL_ERROR', details: { number: -2146893019, state: 0, class: 20, server: 'server-7', reason: 'certificate' } })
    await act(async () => view.button('Test Connection').click())
    await act(async () => view.button('Trust server certificate and test').click())
    expect(failing).toHaveBeenCalledOnce()
    expect(notice(view)).toEqual(['Trust server certificate is now checked. The saved password is kept for the old settings only, so enter the password, then test the connection.', 'warning', true])
  })

  it('warns when the library loads with a warning, and when a connection string cannot be copied or a folder is full', async () => {
    const view = await mount(undefined, { beforeRender: workbench => {
      expect(workbench.connectionFolders.createFolder('Full').ok).toBe(true)
      const folderId = workbench.connectionFolders.getSnapshot().folders[0]!.id
      for (let item = 0; item < connectionFolderLimits.maxItemsPerFolder; item++) workbench.connectionFolders.assignConnection(connectionFolderMemberKey({ options: { ...connectionDefaults('win32'), server: `full-${item}` } })!, folderId)
    } })
    const varia = (window as unknown as { varia: VariaApi }).varia
    varia.previewConnection = vi.fn<VariaApi['previewConnection']>(async () => ({ ok: true, value: { connectionString: 'Server=server-2;' } }))
    await view.choose('On profile')
    await act(async () => view.button('Connection String').click())
    await vi.waitFor(() => expect(view.button('Copy').disabled).toBe(false))
    for (const refuse of [async () => ({ ok: false as const, error: 'Busy.' }), async () => { throw new Error('Busy.') }]) {
      varia.writeClipboardText = vi.fn<VariaApi['writeClipboardText']>(refuse)
      await act(async () => view.button('Copy').click())
      expect(notice(view)).toEqual(['Could not copy connection string.', 'warning', true])
      await view.choose('Off profile')
      await view.choose('On profile')
      expect(view.host.querySelector('.connect-outcome [role="status"]')).toBeNull()
      await vi.waitFor(() => expect(view.button('Copy').disabled).toBe(false))
    }
    await act(async () => view.button('Connection Properties').click())
    await pick(view, '#connect-folder', view.connectionFolders.getSnapshot().folders[0]!.id)
    await act(async () => view.button('Save').click())
    const refused = view.host.querySelector('.connect-outcome [role="alert"]')!
    expect([refused.textContent, refused.getAttribute('data-tone'), !!refused.querySelector('[data-icon="warning"]')]).toEqual([`At most ${connectionFolderLimits.maxItemsPerFolder} connections can be placed in a single folder.`, 'warning', true])
    const load = vi.mocked(varia.loadConnectionLibrary).getMockImplementation()!
    vi.mocked(varia.loadConnectionLibrary).mockImplementationOnce(async () => { const loaded = await load(); return loaded.ok ? { ...loaded, value: { ...loaded.value, warning: 'History was unreadable and was set aside.' } } : loaded })
    await view.reopen()
    expect(notice(view)).toEqual(['History was unreadable and was set aside.', 'warning', true])
  })

  it('distinguishes an invalid value from warnings by color and icon', async () => {
    const look = (note: Element | null | undefined) => [note?.getAttribute('data-tone'), !!note?.querySelector('[data-icon="warning"]')]
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id], rejectedPasswords: [saved.id] })
    const varia = (window as unknown as { varia: VariaApi }).varia
    // A saved password refused before.
    await view.choose('Sql profile')
    expect(look(view.host.querySelector('#connect-password-rejected'))).toEqual(['warning', true])
    // An Advanced value out of range.
    await act(async () => view.button('Advanced').click())
    await pick(view, '#advanced-packetSize', '100')
    const invalid = view.host.querySelector('#connect-advanced-error')!
    expect([invalid.getAttribute('data-tone'), !!invalid.querySelector('[data-icon="error"]')]).toEqual(['error', true])
    // Browse: a search that failed, and one that found some with a warning.
    for (const [answer, says] of [[{ ok: false, error: 'No network.' }, 'No network.'], [{ ok: true, value: { servers: [], warning: 'The search was cut short.' } }, 'The search was cut short.']] as const) {
      varia.discoverServers = vi.fn(async () => answer) as unknown as VariaApi['discoverServers']
      await view.reopen()
      await act(async () => view.button('Browse').click())
      const note = [...view.host.querySelectorAll('#connection-sources .field-note')].find(item => item.textContent === says)
      expect(look(note)).toEqual(['warning', true])
    }
    for (const failure of [{ passwordForgotten: true }, { credentialRejected: true }] as const) {
      // One forgotten or refused by the connect it opens for says so from the start, while History still loads.
      const opening = await mount(undefined, { profiles: [saved], holdLibrary: true })
      await opening.reopen(undefined, { initial: saved.options, initialFailure: { ok: false, error: 'Login failed.', code: 'SQL_ERROR', ...failure } })
      expect(notice(opening).slice(1)).toEqual(['warning', true])
      await opening.releaseLibrary()
      expect(notice(opening).slice(1)).toEqual(['warning', true])
    }
  })

  it('warns when a changed password was not kept in History and the connect after it is stopped', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    for (const historyWarning of ['History could not be saved.', undefined]) {
      await view.choose('Sql profile')
      view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Password must be changed.', code: 'SQL_ERROR', details: { number: 18488, state: 1, class: 14, server: saved.options.server } })
        .mockResolvedValueOnce({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
      view.api.changePassword.mockResolvedValueOnce({ ok: true, value: { changed: true, ...historyWarning ? { historyWarning } : {} } })
      await act(async () => view.button('Connect').click())
      await pick(view, '#connect-new-password', 'New#Strong1')
      await pick(view, '#connect-confirm-password', 'New#Strong1')
      await act(async () => view.button('Change Password & Connect').click())
      expect(notice(view)).toEqual(historyWarning ? [`${historyWarning} Connection canceled.`, 'warning', true] : ['Your password was changed, and the connection attempt was canceled.', null, false])
    }
  })

  it('keeps a line under Remember password where passwords cannot be kept only for what a remembered one can say there', async () => {
    const saved = sqlProfile(), line = (view: Awaited<ReturnType<typeof mount>>) => {
      const row = view.host.querySelector('#connect-remember-note')!.closest('.property-row')!.previousElementSibling!
      return row.classList.contains('connect-note-row')
    }
    expect(line(await mount(undefined, { profiles: [], noPasswordStorage: true, initial: saved.options }))).toBe(false)
    expect(line(await mount(undefined, { profiles: [saved], savedPasswords: [saved.id], noPasswordStorage: true, initial: saved.options }))).toBe(true)
  })

  it("says why Save in the close prompt is refused once, above the footer", async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], initial: saved.options })
    await act(async () => view.button('Advanced').click())
    await pick(view, '#advanced-packetSize', '100')
    await act(async () => view.button('Connection Properties').click())
    await pick(view, '#connect-name', 'Renamed')
    await act(async () => view.button('Cancel').click())
    await act(async () => promptButton('Save').click())
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
    expect(view.host.querySelector('.connect-outcome')!.textContent!.split('Packet Size must be between 512 and 32767.')).toHaveLength(2)
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('advanced-packetSize'))
  })

  it('shows the connection string once the preview debounce expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    cleanups.push(() => vi.useRealTimers())
    const view = await mount()
    await act(async () => view.button('Connection String').click())
    const preview = view.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Connection String Preview"]')!
    await act(async () => { await vi.advanceTimersByTimeAsync(199) })
    expect(window.varia.previewConnection).not.toHaveBeenCalled()
    expect(preview.value).toBe('Preparing connection string…')
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(window.varia.previewConnection).toHaveBeenCalledTimes(1)
    expect(preview.value).toBe('Server=localhost;')
  })

  it('warns when a pasted connection string has nothing to fill in', async () => {
    const view = await mount()
    await act(async () => view.button('Connection String').click())
    const paste = view.host.querySelector<HTMLTextAreaElement>('#connect-paste-string')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(paste, 'nothing here')
      paste.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => view.button('Parse & Fill Form').click())
    expect(notice(view)[0]).toContain('No recognized connection string settings were found.')
    expect(notice(view).slice(1)).toEqual(['warning', true])
  })

  it('replaces the saved-password indicator with a rejection notice once at the field, focuses Password, and keeps it in the footer on other tabs (UI-183)', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    expect(text(view)).toContain('Password saved (leave empty to keep using)')
    discover({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', credentialRejected: true })
    await act(async () => view.button('Test Connection').click())
    const expectedNotice = 'The saved password was rejected. Enter the password to try again.'
    expect(text(view)).not.toContain('Password saved (leave empty to keep using)')
    expect(view.host.querySelector('#connect-password-rejected')?.textContent).toContain(expectedNotice)
    // Shown once at the Password field on Connection Properties, not duplicated in the footer.
    expect(view.host.querySelector('.connect-outcome > p[role="status"]')).toBeNull()
    expect(view.host.querySelector('.connect-outcome')?.textContent).not.toContain(expectedNotice)
    expect(document.activeElement?.id).toBe('connect-password')
    // Switching to Advanced or Connection String shows it in the footer since the Password field is not visible.
    await act(async () => view.button('Advanced').click())
    expect(notice(view)).toEqual([expectedNotice, 'warning', true])
    await act(async () => view.button('Connection String').click())
    expect(notice(view)).toEqual([expectedNotice, 'warning', true])
    await act(async () => view.button('Connection Properties').click())
    expect(view.host.querySelector('.connect-outcome > p[role="status"]')).toBeNull()
    // Reopening the dialog with an initialFailure carrying credentialRejected shows the sentence once at the field on Connection Properties, and in the footer on Advanced.
    await view.reopen(undefined, {
      initial: saved.options,
      initialFailure: { ok: false, error: 'Login failed.', code: 'SQL_ERROR', credentialRejected: true }
    })
    expect(text(view)).not.toContain('Password saved (leave empty to keep using)')
    expect(view.host.querySelector('#connect-password-rejected')?.textContent).toContain(expectedNotice)
    expect(view.host.querySelector('.connect-outcome > p[role="status"]')).toBeNull()
    expect(view.host.querySelector('.connect-outcome')?.textContent).not.toContain(expectedNotice)
    await act(async () => view.button('Advanced').click())
    expect(view.host.querySelector('.connect-outcome > p[role="status"]')?.textContent).toContain(expectedNotice)
  })

  it('focuses the Password field after passwordForgotten too, and restores Connect instead of Cancel when rejected on Advanced tab (UI-183)', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', passwordForgotten: true })
    await act(async () => view.button('Connect').click())
    expect(document.activeElement?.id).toBe('connect-password')
    expect(view.host.querySelector('.connect-outcome [role="status"]')?.textContent).toContain('The saved password was rejected, so it has been removed.')

    // On Advanced tab where #connect-password is not mounted, saved-password rejection during Connect must restore focus
    // to Connect rather than leaving focus stranded on Cancel, while keeping the rejection notice in the footer.
    const saved2 = sqlProfile(), view2 = await mount(undefined, { profiles: [saved2], savedPasswords: [saved2.id] })
    await view2.choose('Sql profile')
    await act(async () => view2.button('Advanced').click())
    view2.api.connect.mockResolvedValueOnce({ ok: false, error: 'Login failed.', code: 'SQL_ERROR', credentialRejected: true })
    await act(async () => view2.button('Connect').click())
    expect(document.activeElement).toBe(view2.button('Connect'))
    expect(notice(view2)).toEqual(['The saved password was rejected. Enter the password to try again.', 'warning', true])
  })

  it('leaves the focus in Database Name when the list it loads finds the saved password refused, and moves it for a press of Load databases or a check that waited for it', async () => {
    const saved = sqlProfile(), refused = { ok: false, error: 'Login failed.', code: 'SQL_ERROR', credentialRejected: true } as const
    const open = async () => { const view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] }); await view.choose('Sql profile'); return view }
    const hold = () => { const held = deferred<Awaited<ReturnType<VariaApi['discoverDatabases']>>>(); (window.varia as unknown as { discoverDatabases: VariaApi['discoverDatabases'] }).discoverDatabases = vi.fn(() => held.promise); return held }
    let view = await open(), held = hold()
    await act(async () => view.host.querySelector<HTMLInputElement>('#connect-database')!.focus())
    await pick(view, '#connect-database', 'my')
    await act(async () => held.resolve(refused))
    expect(view.host.querySelector('#connect-password-rejected')).not.toBeNull()
    expect(document.activeElement?.id).toBe('connect-database')
    // Another change of the form does not move it later either.
    await pick(view, '#connect-database', 'mydb')
    expect(document.activeElement?.id).toBe('connect-database')

    view = await open(); held = hold()
    await act(async () => { view.button('Load Databases').focus(); view.button('Load Databases').click() })
    await act(async () => held.resolve(refused))
    expect(document.activeElement?.id).toBe('connect-password')

    // Test Connection waits for the list still loading, and does not sign in with the refused password again.
    view = await open(); held = hold()
    await act(async () => view.host.querySelector<HTMLInputElement>('#connect-database')!.focus())
    await act(async () => view.button('Test Connection').click())
    await act(async () => held.resolve(refused))
    expect(window.varia.discoverDatabases).toHaveBeenCalledTimes(1)
    expect(document.activeElement?.id).toBe('connect-password')
  })

  it('focuses the missing password on Reconnect, checking History before assuming it is missing', async () => {
    const saved = sqlProfile(), initialTargetId = id(50)
    const view = await mount(undefined, { initialTargetId, initial: saved.options, profiles: [saved] })
    expect(document.activeElement?.id).toBe('connect-password')
    await view.reopen(undefined, { initial: { ...saved.options, username: '' } })
    expect(document.activeElement?.id).toBe('connect-server')
    await view.reopen(undefined, { initial: { ...saved.options, server: '' } })
    expect(document.activeElement?.id).toBe('connect-server')
    const remembered = await mount(undefined, { initialTargetId, initial: saved.options, profiles: [saved], savedPasswords: [saved.id], holdLibrary: true })
    expect(document.activeElement?.id).not.toBe('connect-password')
    await remembered.releaseLibrary()
    expect(document.activeElement?.id).toBe('connect-server')
  })

  it('keeps focus a person chose before Reconnect finished loading saved passwords', async () => {
    const view = await mount(undefined, { initial: sqlProfile().options, initialTargetId: id(50), holdLibrary: true })
    const login = view.host.querySelector<HTMLInputElement>('#connect-user')!
    await act(async () => login.focus())
    await view.releaseLibrary()
    expect(document.activeElement).toBe(login)
  })

  it("opens on Password after a refused reconnect, and keeps the library's warning without the sentence the field shows", async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id], rejectedPasswords: [saved.id] })
    const load = window.varia.loadConnectionLibrary
    ;(window.varia as unknown as { loadConnectionLibrary: VariaApi['loadConnectionLibrary'] }).loadConnectionLibrary = async () => {
      const result = await load()
      return result.ok ? { ok: true, value: { ...result.value, warning: 'Some connections could not be read.' } } : result
    }
    for (const failure of [{ credentialRejected: true }, { passwordForgotten: true }] as const) {
      await view.reopen(undefined, { initial: saved.options, initialFailure: { ok: false, error: 'Login failed.', code: 'SQL_ERROR', ...failure } })
      expect(document.activeElement?.id).toBe('connect-password')
    }
    await view.reopen(undefined, { initial: saved.options, initialFailure: { ok: false, error: 'Login failed.', code: 'SQL_ERROR', credentialRejected: true } })
    expect(view.host.querySelector('#connect-password-rejected')).not.toBeNull()
    expect(notice(view)).toEqual(['Some connections could not be read.', 'warning', true])
    await act(async () => view.button('Advanced').click())
    expect(notice(view)[0]).toBe('The saved password was rejected. Enter the password to try again. Some connections could not be read.')
    // Any other failure keeps the usual start.
    await view.reopen(undefined, { initial: saved.options, initialFailure: { ok: false, error: 'No such host.', code: 'SQL_ERROR' } })
    expect(document.activeElement?.id).toBe('connect-server')
  })

  it('shows the rejected-credential notice immediately when opening a profile with a persisted rejected saved password', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id], rejectedPasswords: [saved.id] })
    await view.choose('Sql profile')
    expect(text(view)).not.toContain('Password saved (leave empty to keep using)')
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')?.placeholder).not.toBe('••••••••')
    expect(view.host.querySelector('#connect-password-rejected')?.textContent).toContain('The saved password was rejected. Enter the password to try again.')
  })

  it.each([18487, 18488] as const)('presents inline Change Password on SQL error %s, validates mismatch/empty, supports Escape, and auto-connects on success', async errorNumber => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    const setValue = async (selector: string, value: string) => {
      const input = view.host.querySelector<HTMLInputElement>(selector)!
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
    }
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({
      ok: false,
      error: errorNumber === 18487 ? "Login failed for user 'reader'. Reason: The password of the account has expired." : "Login failed for user 'reader'. Reason: The password of the account must be changed.",
      code: 'SQL_ERROR',
      details: { number: errorNumber, state: 1, class: 14, server: saved.options.server }
    })
    await act(async () => view.button('Connect').click())
    const panel = view.host.querySelector<HTMLElement>('.connect-change-password')!
    expect(panel).toBeTruthy()
    expect(panel.textContent).toContain(errorNumber === 18487 ? 'Password expired' : 'Password must be changed')
    expect(panel.textContent).toContain(`reader on ${saved.options.server}`)
    expect(panel.textContent).toContain('Using the saved password as the current password.')
    // What a field needs is said once, in a line kept for it, on that field; Enter only goes to the field.
    const field = (name: string) => view.host.querySelector<HTMLInputElement>(`#connect-${name}-password`)!
    const enter = (name: string) => act(async () => { field(name).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    const notes = () => [...panel.querySelectorAll('[role="alert"]')].map(item => item.textContent)
    const invalid = () => [...panel.querySelectorAll('[aria-invalid="true"]')].map(item => [item.id, item.getAttribute('aria-describedby')])
    const noteRow = () => panel.querySelector('.connect-note-row')
    expect([notes(), !!noteRow()]).toEqual([[], true])
    // Each field is as wide before its text can be shown: its button is there, off.
    const eyes = () => ['New', 'Confirm'].map(name => view.button(`Show ${name} Password`).disabled)
    expect(eyes()).toEqual([true, true])
    await setValue('#connect-new-password', 'N')
    expect(eyes()).toEqual([false, true])
    await setValue('#connect-new-password', '')
    await setValue('#connect-confirm-password', 'N')
    expect(eyes()).toEqual([true, false])
    await setValue('#connect-confirm-password', '')
    await enter('new')
    expect([notes(), invalid(), document.activeElement?.id]).toEqual([['Enter a new password.'], [['connect-new-password', 'connect-change-password-note']], 'connect-new-password'])
    await setValue('#connect-new-password', 'New#Strong1')
    expect(notes()).toEqual([])
    await enter('new')
    expect([notes(), invalid(), document.activeElement?.id]).toEqual([['Confirm the new password.'], [['connect-confirm-password', 'connect-change-password-note']], 'connect-confirm-password'])
    await setValue('#connect-confirm-password', 'Different#2')
    field('new').focus()
    await enter('new')
    expect([notes(), invalid(), document.activeElement?.id]).toEqual([['The new passwords do not match.'], [['connect-confirm-password', 'connect-change-password-note']], 'connect-confirm-password'])
    expect(noteRow()?.contains(panel.querySelector('[role="alert"]'))).toBe(true)
    expect(panel.querySelector('#connect-change-password-note[data-tone="error"] [data-icon="error"]')).not.toBeNull()
    expect(panel.querySelector('.inline-error')).toBeNull()
    expect(view.button('Change Password & Connect').disabled).toBe(true)
    // Escape dismisses only the inline Change Password panel without closing ConnectDialog.
    await act(async () => { panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(view.host.querySelector('.connect-change-password')).toBeNull()
    expect(view.closed).not.toHaveBeenCalled()
    // Trigger again, fill matching new password, and verify changePassword -> automatic connect.
    view.api.connect.mockResolvedValueOnce({
      ok: false,
      error: 'Password must be changed.',
      code: 'SQL_ERROR',
      details: { number: errorNumber, state: 1, class: 14, server: saved.options.server }
    })
    await act(async () => view.button('Connect').click())
    await setValue('#connect-new-password', 'New#Strong1')
    await setValue('#connect-confirm-password', 'New#Strong1')
    expect(view.button('Change Password & Connect').disabled).toBe(false)
    view.api.changePassword.mockResolvedValueOnce({ ok: true, value: { changed: true } })
    await act(async () => view.button('Change Password & Connect').click())
    expect(view.api.changePassword).toHaveBeenCalledWith(
      { options: expect.objectContaining({ server: saved.options.server, username: 'reader', authentication: 'sql' }), newPassword: 'New#Strong1' },
      expect.objectContaining({ profileId: saved.id, remember: true })
    )
    expect(view.api.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ server: saved.options.server, username: 'reader', password: 'New#Strong1' }),
      expect.objectContaining({ remember: true })
    )
    expect(view.onConnected).toHaveBeenCalledOnce()
  })

  it('says a stopped password change in its line, and a refused one as an error with its details', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Password must be changed.', code: 'SQL_ERROR', details: { number: 18488, state: 1, class: 14, server: saved.options.server } })
    await act(async () => view.button('Connect').click())
    const panel = view.host.querySelector<HTMLElement>('.connect-change-password')!
    await pick(view, '#connect-new-password', 'New#Strong1')
    await pick(view, '#connect-confirm-password', 'New#Strong1')
    view.api.changePassword.mockResolvedValueOnce({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
    await act(async () => view.button('Change Password & Connect').click())
    expect([panel.querySelector('.connect-note-row')?.textContent, panel.querySelector('.inline-error')]).toEqual(['Password change canceled.', null])
    expect(document.activeElement?.id).toBe('connect-new-password')
    view.api.changePassword.mockResolvedValueOnce({ ok: false, error: 'Password validation failed.', code: 'SQL_ERROR', details: { number: 18466, state: 1, class: 14, server: saved.options.server } })
    await act(async () => view.button('Change Password & Connect').click())
    expect(panel.querySelector('.connect-note-row')?.textContent).toBe('')
    expect(panel.querySelector('.inline-error')?.textContent).toContain('Password validation failed.')
    expect(panel.querySelector('.inline-error')?.textContent).toContain('Copy details')
    // Back in the field to correct, not on the button that was Stop.
    expect(document.activeElement?.id).toBe('connect-new-password')
    // So it is when the change could not be asked for at all.
    view.api.changePassword.mockRejectedValueOnce(new Error('The backend is gone.'))
    view.button('Change Password & Connect').focus()
    await act(async () => view.button('Change Password & Connect').click())
    expect(panel.querySelector('.inline-error')?.textContent).toContain('The backend is gone.')
    expect(document.activeElement?.id).toBe('connect-new-password')
  })

  it.each(['refused', 'broken'] as const)('clearly informs the user when Change Password succeeds but the follow-up connect still fails: %s', async how => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    const setValue = async (selector: string, value: string) => {
      const input = view.host.querySelector<HTMLInputElement>(selector)!
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
    }
    await view.choose('Sql profile')
    view.api.connect
      .mockResolvedValueOnce({ ok: false, error: 'Password must be changed.', code: 'SQL_ERROR', details: { number: 18488, state: 1, class: 14, server: saved.options.server } })
    if (how === 'refused') view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Cannot open database requested by the login.', code: 'SQL_ERROR', details: { number: 4060, state: 1, class: 11, server: saved.options.server } })
    else view.api.connect.mockRejectedValueOnce(new Error('Cannot open database requested by the login.'))
    view.api.changePassword.mockResolvedValueOnce({ ok: true, value: { changed: true } })
    await act(async () => view.button('Connect').click())
    await setValue('#connect-new-password', 'New#Strong1')
    await setValue('#connect-confirm-password', 'New#Strong1')
    await act(async () => view.button('Change Password & Connect').click())
    expect(view.host.querySelector('.connect-change-password')).toBeNull()
    expect(notice(view)).toEqual(['Your password was changed, but connecting failed.', 'warning', true])
    expect(text(view)).toContain('Cannot open database requested by the login.')
    // Newly changed password stays in the form so the user can retry without re-entering or losing it.
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')?.value).toBe('New#Strong1')
  })

  it('reveals and focuses Current Password when changePassword returns credentialRejected, disables tabs/password while open, and renders a single Stop button while changing', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    const setValue = async (selector: string, value: string) => {
      const input = view.host.querySelector<HTMLInputElement>(selector)!
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
    }
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({
      ok: false, error: 'Password must be changed.', code: 'SQL_ERROR',
      details: { number: 18488, state: 1, class: 14, server: saved.options.server }
    })
    await act(async () => view.button('Connect').click())
    // While inline Change Password is open, outer Password and non-active tabs are disabled.
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')?.disabled).toBe(true)
    expect(view.host.querySelector<HTMLButtonElement>('[role="tab"][aria-label^="Advanced"]')?.disabled).toBe(true)
    expect(view.button('Connection String').disabled).toBe(true)
    await setValue('#connect-new-password', 'New#Strong1')
    await setValue('#connect-confirm-password', 'New#Strong1')
    // While in flight, only one Stop button is rendered (inline panel; footer remains Cancel).
    let settleChange!: (value: Awaited<ReturnType<typeof view.api.changePassword>>) => void
    view.api.changePassword.mockReturnValueOnce(new Promise(resolve => { settleChange = resolve }))
    await act(async () => view.button('Change Password & Connect').click())
    const stopButtons = [...view.host.querySelectorAll('button')].filter(button => button.textContent === 'Stop')
    expect(stopButtons).toHaveLength(1)
    expect(stopButtons[0].closest('.connect-change-password')).toBeTruthy()
    expect(view.host.querySelector('.connect-failure')).toBeNull()
    expect(stopButtons[0].dataset.reserveLabel).toBe('Cancel')
    const changing = view.button('Changing password…')
    expect([changing.dataset.reserveLabel, changing.dataset.reserveBusyLabel]).toEqual(['Change Password & Connect', 'Changing password…'])
    // Saved password rejected during changePassword: panel reveals Current Password instead of deadlocking on saved mode.
    await act(async () => {
      settleChange({ ok: false, error: "Login failed for user 'reader'.", code: 'SQL_ERROR', details: { number: 18456, state: 1, class: 14, server: saved.options.server }, credentialRejected: true })
    })
    const currentInput = view.host.querySelector<HTMLInputElement>('#connect-current-password')
    expect(currentInput).toBeTruthy()
    expect(document.activeElement).toBe(currentInput)
    expect(view.host.querySelector('.connect-change-password-error')?.textContent).toContain("Login failed for user 'reader'.")
    expect(view.host.querySelector('.connect-change-password')?.textContent).not.toContain('Using the saved password as the current password.')
    // Entering current password + updated Database Name merges Database Name and succeeds.
    const eye = () => view.button('Show Current Password').disabled
    expect(eye()).toBe(true)
    await setValue('#connect-current-password', 'TypedCurrent#1')
    expect(eye()).toBe(false)
    await setValue('#connect-database', 'Sales')
    view.api.changePassword.mockResolvedValueOnce({ ok: true, value: { changed: true, historyWarning: 'Password changed, but the saved password could not be updated.' } })
    const connecting = deferred<Awaited<ReturnType<typeof view.api.connect>>>()
    view.api.connect.mockReturnValueOnce(connecting.promise)
    await act(async () => view.button('Change Password & Connect').click())
    // Said as a warning at once, while it connects.
    const warned = [...view.host.querySelectorAll('.connect-outcome [role="status"]')].find(note => note.textContent?.includes('the saved password could not be updated. Connecting…'))
    expect([warned?.getAttribute('data-tone'), !!warned?.querySelector('[data-icon="warning"]')]).toEqual(['warning', true])
    await act(async () => connecting.resolve({ ok: false, error: 'Database offline.', code: 'SQL_ERROR', details: { number: 942, state: 4, class: 14, server: saved.options.server } }))
    expect(view.api.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ server: saved.options.server, database: 'Sales', password: 'New#Strong1' }),
      expect.anything()
    )
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')?.value).toBe('New#Strong1')
    expect(notice(view)).toEqual([expect.stringContaining('Password changed, but the saved password could not be updated.'), 'warning', true])
  })

  it('reconnects a disconnected matching target in place after Change Password instead of leaving a stale offline target', async () => {
    const saved = sqlProfile(), view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    const setValue = async (selector: string, value: string) => {
      const input = view.host.querySelector<HTMLInputElement>(selector)!
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
    }
    const targetId = crypto.randomUUID()
    await act(async () => {
      view.connections.connectionTargets.restore({
        version: 1,
        targets: [{
          id: targetId,
          options: { server: saved.options.server, database: saved.options.database, authentication: 'sql', username: 'reader', trustServerCertificate: saved.options.trustServerCertificate, encrypt: saved.options.encrypt },
          details: { autoReconnect: 'inherit' },
          inExplorer: true,
          resumeWanted: false,
          credential: { profileId: saved.id, revision: crypto.randomUUID() }
        }]
      })
    })
    await view.choose('Sql profile')
    view.api.connect.mockResolvedValueOnce({
      ok: false, error: 'Password must be changed.', code: 'SQL_ERROR',
      details: { number: 18488, state: 1, class: 14, server: saved.options.server }
    })
    await act(async () => view.button('Connect').click())
    await setValue('#connect-new-password', 'Rotated#Pass1')
    await setValue('#connect-confirm-password', 'Rotated#Pass1')
    view.api.changePassword.mockResolvedValueOnce({ ok: true, value: { changed: true } })
    await act(async () => view.button('Change Password & Connect').click())
    expect(view.api.changePassword).toHaveBeenCalledWith(
      expect.objectContaining({ newPassword: 'Rotated#Pass1' }),
      expect.objectContaining({ targetId, profileId: saved.id })
    )
    expect(view.api.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ server: saved.options.server, password: 'Rotated#Pass1' }),
      expect.objectContaining({ targetId, credentialIntent: 'update-credentials' })
    )
  })
})

describe('a server typed by hand that a saved connection already names', () => {
  const labelled = (): ConnectionProfile => {
    const plain = profile('Sales production', 1, 'off')
    return { ...plain, options: { ...plain.options, server: 'sql-prod', color: '#e66b73', environment: 'Production', readOnly: true } }
  }
  const blank = () => ({ ...connectionDefaults('win32'), server: '' })
  const field = <T extends HTMLElement>(view: Awaited<ReturnType<typeof mount>>, selector: string) => view.host.querySelector<T>(selector)!
  const name = (view: Awaited<ReturnType<typeof mount>>) => field<HTMLInputElement>(view, '#connect-name').value

  it('shows all the saved labels, so closing asks nothing and Connect changes none', async () => {
    const saved = labelled()
    const view = await mount(undefined, { profiles: [saved], initial: blank() })
    await pick(view, '#connect-server', 'sql-prod')
    expect(name(view)).toBe('Sales production')
    expect(field<HTMLSelectElement>(view, '#connect-environment').value).toBe('Production')
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
    await act(async () => view.button('Connect').click())
    const { displayName, color, environment, readOnly } = saved.options
    expect(view.onConnected.mock.calls[0]?.[1]).toMatchObject({ displayName, color, environment, readOnly })
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
    expect(view.saveConnectionProfile).not.toHaveBeenCalled()
  })

  it("shows an open connection's labels once its History entry is gone, so Connect does not offer to clear them", async () => {
    const saved = labelled(), targetId = id(50), authentication = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'sid:fixture' } }
    const info = { id: id(100), targetId, generation: 1, server: 'sql-prod', database: saved.options.database, serverVersion: '17', authentication }
    const view = await mount(undefined, { profiles: [], initial: blank(), beforeRender: workbench => {
      const attempt = workbench.connections.beginConnect(saved.options, 1, targetId, detailsOf(saved.options, 'off'))!
      workbench.connections.accept(info, saved.options, targetId, authentication, attempt)
    } })
    view.api.connect.mockResolvedValue({ ok: true, value: info })
    const reviews: boolean[] = []
    view.onConnected.mockImplementation(async (receipt, chosen, preference, attempt, requestId) => {
      const opened = await acceptConnectionReceipt({ ...view, api: view.api, info: receipt, options: chosen, details: detailsOf(chosen, preference), attempt, requestId })
      reviews.push(needsDetailsConfirmation(opened!))
      finishConnectionDetails(view.connections, opened!, 'current')
    })
    await pick(view, '#connect-server', 'sql-prod')
    expect([name(view), field<HTMLSelectElement>(view, '#connect-environment').value, view.select().value]).toEqual(['Sales production', 'Production', 'off'])
    await act(async () => view.button('Connect').click())
    expect(reviews).toEqual([false])
    // One cleared by hand is still the user's choice, and another server shows none of them.
    await pick(view, '#connect-name', '')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[1]?.[6]).toEqual(['displayName'])
    await pick(view, '#connect-server', 'sql-other')
    expect([name(view), field<HTMLSelectElement>(view, '#connect-environment').value]).toEqual(['', ''])
  })

  it('keeps the other saved labels while a Custom environment is still blank', async () => {
    const profiles = [labelled()], view = await mount(undefined, { profiles, initial: blank() })
    await pick(view, '#connect-server', 'sql-prod')
    const before = shown(view)
    expect(before).toEqual(['Sales production', 'Red', 'Production', true, 'off'])
    await pick(view, '#connect-environment', 'custom')
    const custom = before.with(2, 'custom')
    expect(shown(view)).toEqual(custom)
    for (const label of [' ', 'UAT']) {
      await pick(view, '#connect-environment-custom', label)
      expect(shown(view)).toEqual(custom)
    }
  })

  it('keeps naming the connection it was opened for while a Custom environment is still blank', async () => {
    const target: ConnectionOptions = { ...labelled().options, authentication: 'sql', username: 'reader' }
    const view = await mount('off', {
      profiles: [], initial: target, initialTargetId: id(50),
      beforeRender: workbench => { workbench.connections.connectionTargets.restore({ version: 1, targets: [{ id: id(50), options: connectionTargetOptions(target), details: detailsOf(target, 'off'), inExplorer: true, resumeWanted: false }] }) }
    })
    await pick(view, '#connect-password', 'typed')
    expect(view.button('Update Credentials and Reconnect')).toBeDefined()
    await pick(view, '#connect-environment', 'custom')
    expect(view.button('Update Credentials and Reconnect')).toBeDefined()
  })

  it("shows a server's saved name when it is chosen in Browse after a name was typed", async () => {
    const view = await mount(undefined, { profiles: [labelled()], initial: blank() })
    ;(window as unknown as { varia: VariaApi }).varia.discoverServers = vi.fn<VariaApi['discoverServers']>(async () => ({ ok: true, value: { servers: [{ server: 'sql-prod', version: '17' }] } as never }))
    await pick(view, '#connect-name', 'Mine')
    await act(async () => view.button('Browse').click())
    await act(async () => view.button('Refresh').click())
    await act(async () => view.host.querySelector<HTMLButtonElement>('.discovered-server')!.click())
    expect(name(view)).toBe('Sales production')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[0]).toMatchObject({ server: 'sql-prod', displayName: 'Sales production' })
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
  })

  it('takes the labels back when the server becomes another one', async () => {
    const view = await mount(undefined, { profiles: [labelled()], initial: blank() })
    await pick(view, '#connect-server', 'sql-prod')
    await pick(view, '#connect-server', 'sql-prod-2')
    expect(name(view)).toBe('')
    await act(async () => view.button('Connect').click())
    const options = view.api.connect.mock.calls[0]?.[0] as ConnectionOptions
    expect([options.color, options.environment, options.readOnly].filter(Boolean)).toEqual([])
  })

  it('keeps a name typed before the server, and one cleared after it', async () => {
    const view = await mount(undefined, { profiles: [labelled()], initial: blank() })
    await pick(view, '#connect-name', 'My name')
    await pick(view, '#connect-server', 'sql-prod')
    expect(name(view)).toBe('My name')
    await pick(view, '#connect-server', 'sql-prod-2')
    expect(name(view)).toBe('My name')
    await act(async () => view.button('Reset').click())
    await pick(view, '#connect-server', 'sql-prod')
    expect(name(view)).toBe('Sales production')
    await pick(view, '#connect-name', '')
    await pick(view, '#connect-database', 'Other')
    await pick(view, '#connect-database', '')
    expect(name(view)).toBe('')
  })

  const entry = (value: number, server: string, database: string, labels: Partial<ConnectionOptions>, autoReconnect: ConnectionProfile['autoReconnect'] = 'off'): ConnectionProfile =>
    ({ id: id(value), options: { ...connectionDefaults('win32'), server, database, ...labels }, favorite: true, registered: false, autoReconnect })
  const dev = () => entry(1, 'sql-prod', 'Dev', { displayName: 'Dev DB', color: '#111111', environment: 'Development', readOnly: true })
  const ledger = () => entry(2, 'sql-prod', 'Sales', { displayName: 'Production Ledger', color: '#e66b73', environment: 'Production' }, 'on')
  const shown = (view: Awaited<ReturnType<typeof mount>>) => [name(view), view.host.querySelector('.connect-swatch-btn[aria-pressed="true"]')?.getAttribute('title') ?? field<HTMLInputElement>(view, '#connect-color-custom').value, field<HTMLSelectElement>(view, '#connect-environment').value, field<HTMLInputElement>(view, '#connect-read-only').checked, view.select().value]

  it.each(['chosen', 'opened', 'reconnected'] as const)("takes another saved connection's labels when a %s one's settings come to name it", async how => {
    const profiles = [dev(), ledger()], target = how === 'reconnected' ? { initialTargetId: id(50) } : {}
    const view = await mount(how === 'reconnected' ? 'off' : undefined, {
      profiles, initial: how === 'chosen' ? blank() : profiles[0].options, ...target,
      beforeRender: workbench => { if (how === 'reconnected') workbench.connections.beginConnect(profiles[0].options, 1, id(50), detailsOf(profiles[0].options, 'off')) }
    })
    if (how === 'chosen') await view.choose('Dev DB')
    const before = shown(view)
    expect(before.filter((_, index) => index !== 1)).toEqual(['Dev DB', 'Development', true, 'off'])
    // Through the text typed on the way, and back again.
    for (const database of ['S', 'Sales', 'Dev', 'Sales']) await pick(view, '#connect-database', database)
    await pick(view, '#connect-database', 'Dev')
    expect(shown(view)).toEqual(before)
    await pick(view, '#connect-database', 'Sales')
    expect(shown(view).filter((_, index) => index !== 1)).toEqual(['Production Ledger', 'Production', false, 'on'])
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[0]).toMatchObject({ database: 'Sales', displayName: 'Production Ledger', color: '#e66b73', environment: 'Production' })
    expect(view.api.connect.mock.calls[0]?.[1]).toMatchObject({ selectedProfileId: id(2), autoReconnect: 'on' })
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
  })

  it('saves and asks about the entry the settings name now, never the row chosen before', async () => {
    const view = await mount(undefined, { profiles: [dev(), ledger()], initial: blank() })
    await view.choose('Dev DB')
    expect([...view.host.querySelectorAll('.connection-list-row.selected strong')].map(row => row.textContent)).toEqual(['Dev DB'])
    await pick(view, '#connect-database', 'Sales')
    // The highlighted row is the one the form is about: Dev DB's no longer is.
    expect(view.host.querySelectorAll('.connection-list-row.selected')).toHaveLength(0)
    await pick(view, '#connect-name', 'Ledger')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save changes to Production Ledger?')
    await act(async () => promptButton('Save').click())
    expect(view.profiles().map(value => [value.options.database, value.options.displayName, value.options.color])).toEqual([['Dev', 'Dev DB', '#111111'], ['Sales', 'Ledger', '#e66b73']])
  })

  it.each(['cleared', 'typed'] as const)('leaves a name %s for one server behind when another saved one is typed', async how => {
    const a = entry(1, 'sql-a', '', { displayName: 'Prod A', color: '#111111' }), b = entry(2, 'sql-b', '', { displayName: 'Prod B' })
    for (const chosen of [false, true]) {
      const view = await mount(undefined, { profiles: [a, b], initial: blank() })
      if (chosen) await view.choose('Prod A')
      else await pick(view, '#connect-server', 'sql-a')
      await pick(view, '#connect-name', how === 'cleared' ? '' : 'Mine')
      await pick(view, '#connect-server', 'sql-')
      await pick(view, '#connect-server', 'sql-b')
      await act(async () => view.button('Connect').click())
      const options = view.api.connect.mock.calls[0]?.[0] as ConnectionOptions
      expect([options.displayName, options.color ?? '']).toEqual(['Prod B', ''])
    }
  })

  it.each(['saved', 'not saved'] as const)("leaves a label set for one saved connection there when the settings name another, %s", async how => {
    const view = await mount(undefined, { profiles: [dev(), ledger()], initial: blank() })
    const rows = () => view.profiles().map(value => [value.options.displayName, value.options.environment])
    await view.choose('Dev DB')
    const base = shown(view)
    await pick(view, '#connect-name', 'Dev renamed')
    await pick(view, '#connect-environment', 'Staging')
    await view.preference('on')
    const mine = shown(view)
    if (how === 'saved') await act(async () => view.button('Save').click())
    const kept = rows()[0]
    expect(kept).toEqual(how === 'saved' ? ['Dev renamed', 'Staging'] : ['Dev DB', 'Development'])
    await pick(view, '#connect-database', 'Sales')
    expect(shown(view).filter((_, index) => index !== 1)).toEqual(['Production Ledger', 'Production', false, 'on'])
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    // Settings no entry has, reached through that one, and the first entry's own again have the label as it was left.
    for (const database of ['Sales 2', 'Sales', 'Dev']) await pick(view, '#connect-database', database)
    expect(shown(view)).toEqual(mine)
    expect(mine).not.toEqual(base)
    await pick(view, '#connect-database', 'Sales')
    await act(async () => view.button('Connect').click())
    expect(view.api.connect.mock.calls[0]?.[0]).toMatchObject({ displayName: 'Production Ledger', environment: 'Production' })
    expect(view.api.connect.mock.calls[0]?.[1]).not.toHaveProperty('setsEnvironment')
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
    await act(async () => view.button('Save').click())
    expect(rows()).toEqual([kept, ['Production Ledger', 'Production']])
  })

  it.each(['Save', 'Connect'] as const)('shows the label %s wrote when another saved server was typed on the way back to it', async action => {
    const a = entry(1, 'sql-a', '', { displayName: 'Prod A', color: '#111111' }), b = entry(2, 'sql-b', '', { displayName: 'Prod B' })
    const view = await mount(undefined, { profiles: [a, b], initial: blank() })
    await view.choose('Prod A')
    await pick(view, '#connect-name', 'New A')
    await view.preference('on')
    // A connection that could not open its tab leaves the dialog there, its labels in History.
    view.onConnected.mockRejectedValueOnce(new Error('Not opened.'))
    await act(async () => view.button(action).click())
    const mine = shown(view)
    await pick(view, '#connect-server', 'sql-b')
    expect(name(view)).toBe('Prod B')
    await pick(view, '#connect-server', 'sql-a')
    expect(shown(view)).toEqual(mine)
    await act(async () => view.button('Save').click())
    expect(view.profiles().map(value => [value.options.displayName, value.autoReconnect])).toEqual([['New A', 'on'], ['Prod B', 'off']])
  })

  it('gives a name typed before any server to the first saved one typed, and to no other', async () => {
    const servers = [entry(1, 'sql-1', '', { displayName: 'One' }), entry(2, 'sql-10', '', { displayName: 'Ten' }), entry(3, 'sql-2', '', { displayName: 'Two' })]
    for (const save of [true, false]) {
      const view = await mount(undefined, { profiles: servers, initial: blank() })
      await pick(view, '#connect-name', 'Mine')
      // On the way to the server meant, the text is another saved one's name.
      for (const server of ['sql-1', 'sql-10']) await pick(view, '#connect-server', server)
      expect(name(view)).toBe('Mine')
      if (save) await act(async () => view.button('Save').click())
      await pick(view, '#connect-server', 'sql-2')
      expect(name(view)).toBe('Two')
      await act(async () => view.button('Save').click())
      expect(view.profiles().map(value => value.options.displayName)).toEqual(['One', save ? 'Mine' : 'Ten', 'Two'])
    }
  })

  it("gives an environment chosen before any server up to the saved connection typed, so none shows another's", async () => {
    for (const own of [undefined, 'Production']) {
      const view = await mount(undefined, { profiles: [entry(1, 'sql-1', '', { displayName: 'One', environment: own })], initial: blank() })
      await pick(view, '#connect-environment', 'Development')
      // One not saved keeps it.
      await pick(view, '#connect-server', 'sql')
      expect(field<HTMLSelectElement>(view, '#connect-environment').value).toBe('Development')
      await pick(view, '#connect-server', 'sql-1')
      expect(field<HTMLSelectElement>(view, '#connect-environment').value).toBe(own ?? '')
      await act(async () => view.button('Cancel').click())
      expect([prompt(), view.closed.mock.calls.length]).toEqual([null, 1])
    }
  })

  it('does not count a color typed in another case as a change', async () => {
    const view = await mount(undefined, { profiles: [entry(1, 'sql-1', '', { displayName: 'One', color: '#E51400' })], initial: blank() })
    await pick(view, '#connect-server', 'sql-1')
    await pick(view, '#connect-color-custom', '#123456')
    await pick(view, '#connect-color-custom', '#e51400')
    await act(async () => view.button('Connect').click())
    expect(view.onConnected.mock.calls[0]?.[6]).toEqual([])
  })

  it('asks before Cancel drops a name typed before its server, as one typed after it, and Connect counts it', async () => {
    for (const first of [true, false]) {
      const view = await mount(undefined, { profiles: [labelled()], initial: blank() })
      const steps = [() => pick(view, '#connect-name', 'Mine'), () => pick(view, '#connect-server', 'sql-prod')]
      for (const step of first ? steps : steps.reverse()) await step()
      await act(async () => view.button('Cancel').click())
      expect(prompt()?.textContent).toContain('Save changes to Sales production?')
      expect(view.closed).not.toHaveBeenCalled()
      await act(async () => promptButton('Cancel').click())
      await act(async () => view.button('Connect').click())
      expect(view.onConnected.mock.calls[0]?.[6]).toEqual(['displayName'])
      // The entry's own name typed first changes nothing.
      const same = await mount(undefined, { profiles: [labelled()], initial: blank() })
      await pick(same, '#connect-name', 'Sales production')
      await pick(same, '#connect-server', 'sql-prod')
      await act(async () => same.button('Cancel').click())
      expect(prompt()).toBeNull()
      await act(async () => same.button('Connect').click())
      expect(same.onConnected.mock.calls[0]?.[6]).toEqual([])
    }
  })

  it.each(['database first', 'server first'] as const)('counts a label cleared after the form filled it in as a change, %s', async order => {
    const cleared = {
      displayName: (view: Awaited<ReturnType<typeof mount>>) => pick(view, '#connect-name', ''),
      environment: (view: Awaited<ReturnType<typeof mount>>) => pick(view, '#connect-environment', ''),
      readOnly: (view: Awaited<ReturnType<typeof mount>>) => act(async () => field<HTMLInputElement>(view, '#connect-read-only').click())
    }
    for (const [label, clear] of Object.entries(cleared)) {
      const saved = labelled(), view = await mount(undefined, { profiles: [{ ...saved, options: { ...saved.options, database: 'Ledger' } }], initial: blank() })
      const steps = [() => pick(view, '#connect-server', 'sql-prod'), async () => { for (const text of ['Ledge', 'Ledger']) await pick(view, '#connect-database', text) }]
      for (const step of order === 'server first' ? steps : steps.reverse()) await step()
      expect(name(view)).toBe('Sales production')
      await clear(view)
      await act(async () => view.button('Connect').click())
      expect(view.onConnected.mock.calls[0]?.[6]).toEqual([label])
      expect(view.saveConnectionProfile).toHaveBeenCalledOnce()
    }
  })

  it('drops the labels it filled in with the server, also after another label was edited', async () => {
    const view = await mount(undefined, { profiles: [labelled()], initial: blank() })
    await pick(view, '#connect-server', 'sql-prod')
    await pick(view, '#connect-name', 'Mine')
    await pick(view, '#connect-server', 'dev-9')
    expect(shown(view)).toEqual(['Mine', 'Default', '', false, 'inherit'])
    // An environment set for one server is not another's, nor claimed again for the first once it was replaced.
    await pick(view, '#connect-environment', 'Development')
    await pick(view, '#connect-server', 'sql-prod')
    expect(field<HTMLSelectElement>(view, '#connect-environment').value).toBe('Production')
    await pick(view, '#connect-server', 'dev-9')
    await act(async () => view.button('Connect').click())
    expect((view.api.connect.mock.calls[0]?.[0] as ConnectionOptions).environment).toBeUndefined()
    expect(view.api.connect.mock.calls[0]?.[1]).not.toHaveProperty('setsEnvironment')
  })

  it('keeps the production tag while a database is typed, and shows the entry Connect records in among several alike', async () => {
    const twin = { ...labelled(), id: id(2), options: { ...labelled().options, displayName: 'Twin', color: '#111111' } }
    const view = await mount(undefined, { profiles: [labelled(), twin], initial: blank() })
    await pick(view, '#connect-server', 'sql-prod')
    expect(name(view)).toBe('Sales production')
    await pick(view, '#connect-database', 'Other')
    expect([name(view), field<HTMLSelectElement>(view, '#connect-environment').value]).toEqual(['', 'Production'])
  })
})

describe('the lines kept for notes', () => {
  it('has the password and database lines there before they say anything, under what they are about', async () => {
    const view = await mount(undefined, { profiles: [], initial: { ...connectionDefaults('win32'), server: 'sql-new', authentication: 'sql', username: 'reader' } })
    const rows = () => [...view.host.querySelectorAll('.connect-form-scroll [role="tabpanel"]:not([hidden]) .property-row, .connect-form-scroll .property-grid:not([hidden]) .property-row')].map(row => row.className)
    const before = rows()
    expect(before.filter(name => name.includes('connect-note-row')).length).toBeGreaterThanOrEqual(2)
    // The field is as wide before its text can be shown: the button is there, off.
    const eye = () => view.button('Show Password')
    expect([eye().disabled, eye().parentElement!.contains(view.host.querySelector('#connect-password'))]).toEqual([true, true])
    await pick(view, '#connect-password', 'typed')
    expect(eye().disabled).toBe(false)
    expect(rows()).toEqual(before)
    const note = view.host.querySelector('#connect-password-save-note')!
    expect(note.textContent).not.toBe('')
    // Under Remember password, which decides what it says.
    expect(note.closest('.property-row')!.previousElementSibling!.textContent).toBe('Remember password')
    expect(view.host.querySelector('#connect-password')!.getAttribute('aria-describedby')).toBe('connect-password-save-note')
  })
})

describe('closing with a new, unsaved connection', () => {
  const prompt = () => document.body.querySelector<HTMLElement>('.sub-dialog')
  const promptButton = (label: string) => [...prompt()!.querySelectorAll('button')].find(value => value.textContent === label)!
  const type = async (view: Awaited<ReturnType<typeof mount>>, selector: string, value: string) => {
    const field = view.host.querySelector<HTMLInputElement>(selector)!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  it('asks before dropping a filled-in connection; Don\'t Save closes and Cancel keeps editing', async () => {
    const view = await mount()
    await type(view, '#connect-server', 'brand-new')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save brand-new to History?')
    await act(async () => promptButton('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).not.toHaveBeenCalled()
    await act(async () => view.button('Cancel').click())
    await act(async () => promptButton("Don't Save").click())
    expect(view.closed).toHaveBeenCalledOnce()
  })

  it('asks after Trust server certificate changed an opened form the user did not otherwise edit', async () => {
    const view = await mount(undefined, { initial: { ...connectionDefaults('win32'), server: 'cert-server' } })
    const varia = (window as unknown as { varia: VariaApi }).varia
    varia.discoverDatabases = vi.fn<VariaApi['discoverDatabases']>(async () => ({ ok: false, error: 'The certificate chain was issued by an authority that is not trusted.', code: 'SQL_ERROR', details: { number: -2146893019, state: 0, class: 20, server: 'cert-server', reason: 'certificate' } }))
    await act(async () => view.button('Test Connection').click())
    varia.discoverDatabases = vi.fn<VariaApi['discoverDatabases']>(async () => ({ ok: true, value: [] }))
    await act(async () => view.button('Trust server certificate and test').click())
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save cert-server to History?')
  })

  it('asks for a new connection whose Custom environment label is still blank', async () => {
    // Opened blank, as on Linux and macOS, where the default server is empty.
    const view = await mount(undefined, { profiles: [], initial: { ...connectionDefaults('win32'), server: '' } })
    await type(view, '#connect-server', 'label-server')
    await pick(view, '#connect-environment', 'custom')
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save label-server to History?')
  })

  it('does not ask for a typed password alone, a form typed back to how it opened, or settings a saved entry has', async () => {
    const initial = { ...connectionDefaults('win32'), server: 'fresh', authentication: 'sql' as const, username: 'reader' }
    let view = await mount(undefined, { initial })
    await type(view, '#connect-password', 'typed-only')
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
    view = await mount(undefined, { initial })
    await type(view, '#connect-server', 'elsewhere')
    await type(view, '#connect-server', 'fresh')
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
    // Several entries share these settings and the empty labels name none of them: their Save would overwrite one.
    const first = profile('First alias', 1), second = { ...profile('Second alias', 2), options: { ...first.options, displayName: 'Second alias' } }
    view = await mount(undefined, { profiles: [first, second] })
    await type(view, '#connect-server', first.options.server)
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
  })

  it.each(['its settings alone', 'an alias'] as const)('does not offer to save back an entry the user removed while editing it, with %s', async how => {
    const removed = profile('Off profile', 1, 'off'), alias = { ...profile('Alias', 5), options: { ...removed.options, displayName: 'Alias' } }
    const view = await mount(undefined, { profiles: [removed, ...how === 'an alias' ? [alias] : []] })
    await view.choose('Off profile')
    await type(view, '#connect-name', 'Edited')
    const remaining = view.profiles().filter(value => value.options.displayName !== 'Off profile')
    ;(window as unknown as { varia: VariaApi }).varia.removeConnectionProfile = vi.fn<VariaApi['removeConnectionProfile']>(async () => ({ ok: true, value: { library: { version: 1, profiles: remaining }, savedPasswords: [] } }))
    await act(async () => view.button('Remove Saved Off profile').click())
    await act(async () => view.button('Cancel').click())
    expect(prompt()).toBeNull()
    expect(view.closed).toHaveBeenCalledOnce()
  })
})

describe('Connect v2 sidebar deduplication, filter clear and Undo', () => {
  it('counts and locates a folder favorite without duplicating its selectable row (UI-664)', async () => {
    const saved = { ...profile('Ledger', 11), favorite: false, saved: true }
    const member = connectionFolderMemberKey({ options: saved.options })!
    const view = await mount(undefined, { profiles: [saved], beforeRender: ({ connectionFolders }) => {
      connectionFolders.createFolder('Accounting', id(21))
      connectionFolders.assignConnection(member, id(21))
    } })
    const favorites = () => view.host.querySelector('.connect-ungrouped-drop details')!.textContent!
    expect(favorites()).toContain('No favorite connections')
    await view.choose('Ledger')
    const star = view.button('Favorite Ledger')
    star.focus()
    await act(async () => star.click())
    expect(favorites()).toContain('Favorites (1)')
    expect(favorites()).toContain('In folder Accounting (1)')
    expect(favorites()).not.toContain('No favorite connections')
    expect(view.host.querySelectorAll('.connection-choice')).toHaveLength(1)
    expect(view.host.querySelectorAll('.connection-list-row.selected')).toHaveLength(1)
    const unstar = view.button('Unfavorite Ledger')
    expect(document.activeElement).toBe(unstar)
    await act(async () => unstar.click())
    expect(favorites()).toContain('Favorites (0)')
    expect(favorites()).toContain('No favorite connections')
    expect(favorites()).not.toContain('Accounting')
    expect(view.connectionFolders.folderIdOf(member)).toBe(id(21))
    expect(document.activeElement).toBe(view.button('Favorite Ledger'))
  })

  it('names a collapsed folder and counts only matching SQL and BigQuery favorites (UI-664)', async () => {
    const sql = profile('Accounts', 12), other = profile('Local', 13)
    const bq: BigQueryConnectionProfile = { id: id(14), favorite: true, options: { provider: 'bigquery', project: 'archive-ledger', authentication: 'gcloud' } }
    const view = await mount(undefined, { profiles: [sql, other], bigQueryProfiles: [bq], beforeRender: ({ connectionFolders }) => {
      connectionFolders.createFolder('Finance', id(22))
      for (const entry of [sql, bq]) connectionFolders.assignConnection(connectionFolderMemberKey({ options: entry.options })!, id(22))
      connectionFolders.setCollapsed(id(22), true)
    } })
    const favorites = () => view.host.querySelector('.connect-ungrouped-drop details')!.textContent!
    expect(favorites()).toContain('Favorites (3)')
    expect(favorites()).toContain('In folder Finance (2)')
    expect(favorites()).toContain('Local')
    const filter = 'input[aria-label="Filter Connections"]'
    const field = view.host.querySelector<HTMLInputElement>(filter)!
    const local = view.host.querySelector<HTMLButtonElement>('.connect-ungrouped-drop .connection-choice')!
    // Happy DOM gives even the hidden children of a closed details element a client rectangle.
    expect(view.host.querySelector<HTMLDetailsElement>('.connect-folder-section')!.open).toBe(false)
    for (const row of view.host.querySelectorAll<HTMLElement>('details:not([open]) .connection-choice')) {
      row.getClientRects = () => [] as unknown as DOMRectList
    }
    field.focus()
    await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement).toBe(local)
    await pick(view, filter, 'archive')
    expect(favorites()).toContain('Favorites (1)')
    expect(favorites()).toContain('In folder Finance (1)')
    expect(favorites()).not.toContain('No matching')
    expect(view.host.querySelector<HTMLDetailsElement>('.connect-folder-section')!.open).toBe(false)
    await pick(view, filter, 'absent')
    expect(favorites()).toContain('Favorites (0)')
    expect(favorites()).toContain('No matching favorite connections')
    expect(favorites()).not.toContain('Finance')
  })

  const mouse = (target: Element, type: string, detail: number) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })) })
  it('keeps the end of a server\'s own name, and of a BigQuery project, in the lists and leads the second line with its domain', async () => {
    const own = (value: number, server: string, displayName = ''): ConnectionProfile => ({ ...profile('', value, 'inherit'), options: { ...connectionDefaults('win32'), server, displayName, authentication: 'sql', username: 'reader' } })
    const view = await mount(undefined, { profiles: [own(20, 'PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local'), own(21, 'PROD-SQLCLUSTER-EU-WEST-02.corp.contoso.local', 'Reporting'), own(22, 'sql-07')],
      bigQueryProfiles: ['', 'Shop'].map((displayName, index) => ({ id: id(30 + index), options: { provider: 'bigquery', project: 'contoso-analytics-warehouse-prod', authentication: 'gcloud', ...displayName ? { displayName } : {} }, favorite: false, lastConnected: '2026-11-12T10:00:00.000Z' })) })
    const rows = [...view.host.querySelectorAll('.connection-choice')].map(row => ({ parts: [...row.querySelectorAll('strong .middle-ellipsis > span')].map(part => part.textContent), spoken: row.querySelector('strong .visually-hidden')?.textContent, detail: row.querySelector('small')!.textContent }))
    expect(rows).toEqual(expect.arrayContaining([
      { parts: ['PROD-SQLCLUSTER-EU', '-WEST-01'], spoken: 'PROD-SQLCLUSTER-EU-WEST-01', detail: 'corp.contoso.local · reader' },
      { parts: [], spoken: undefined, detail: 'PROD-SQLCLUSTER-EU-WEST-02.corp.contoso.local · reader' },
      { parts: [], spoken: undefined, detail: 'reader' },
      expect.objectContaining({ parts: ['contoso-analytics-wareho', 'use-prod'], spoken: 'contoso-analytics-warehouse-prod' }),
      { parts: [], spoken: undefined, detail: expect.stringMatching(/^contoso-analytics-warehouse-prod · /) }
    ]))
  })
  it('deduplicates Favorites out of Recent Connections, clears filter via the clear button, and restores removed recent profiles with recency and password notice on Undo', async () => {
    const fav = { ...profile('Primary Prod', 10, 'inherit'), lastConnected: '2026-11-12T10:00:00.000Z' }
    const recentOnly: ConnectionProfile = {
      ...profile('Staging Db', 11, 'inherit'),
      options: { ...connectionDefaults('win32'), server: 'server-11', displayName: 'Staging Db', authentication: 'sql', username: 'reader' },
      favorite: false, lastConnected: '2026-11-11T10:00:00.000Z'
    }
    const view = await mount(undefined, { profiles: [fav, recentOnly], savedPasswords: [recentOnly.id] })
    const choices = () => [...view.host.querySelectorAll('.connection-choice strong')].map(el => el.textContent)
    expect(choices()).toEqual(['Primary Prod', 'Staging Db'])
    const filter = view.host.querySelector<HTMLInputElement>('.connection-filter input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, 'Primary')
      filter.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(choices()).toEqual(['Primary Prod'])
    await act(async () => view.button('Clear Search').click())
    expect(filter.value).toBe('')
    expect(choices()).toEqual(['Primary Prod', 'Staging Db'])
    ;(window as unknown as { varia: VariaApi }).varia.removeConnectionProfile = vi.fn<VariaApi['removeConnectionProfile']>(async () => ({ ok: true, value: { library: { version: 1, profiles: [fav] }, savedPasswords: [] } }))
    await act(async () => view.button('Remove Saved Staging Db').click())
    expect(choices()).toEqual(['Primary Prod'])
    view.saveConnectionProfile.mockResolvedValueOnce({ ok: true, value: { library: { version: 1, profiles: [fav, recentOnly] }, savedPasswords: [] } })
    await act(async () => view.button('Undo').click())
    const restoredCall = view.saveConnectionProfile.mock.calls.at(-1)?.[0] as ConnectionProfileInput
    expect(restoredCall).toMatchObject({ registered: false, favorite: false, lastConnected: recentOnly.lastConnected, options: recentOnly.options })
    expect(restoredCall.saved).toBeUndefined()
    expect(view.host.textContent).toContain('The saved password was removed; enter it again to remember it.')
  })

  describe('unsaved edits and the list of saved connections', () => {
    const server = (view: Awaited<ReturnType<typeof mount>>) => view.host.querySelector<HTMLInputElement>('#connect-server')!.value
    const row = (view: Awaited<ReturnType<typeof mount>>, name: string) => [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.querySelector('strong')?.textContent === name)!
    /** main's library with removals, as `saveConnectionProfile` adds without an id. */
    const removable = (view: Awaited<ReturnType<typeof mount>>, start: ConnectionProfile[], bigQuery: BigQueryConnectionProfile[] = []) => {
      let profiles = start, projects = bigQuery, added = 90
      const answer = () => ({ ok: true as const, value: { library: { version: 1 as const, profiles }, savedPasswords: [], bigQuery: { profiles: projects } } })
      ;(window as unknown as { varia: VariaApi }).varia.removeConnectionProfile = vi.fn<VariaApi['removeConnectionProfile']>(async removed => {
        profiles = profiles.filter(item => item.id !== removed); projects = projects.filter(item => item.id !== removed)
        return answer()
      })
      view.saveConnectionProfile.mockImplementation(async value => {
        if ('provider' in value.options && value.options.provider === 'bigquery') {
          projects = [...projects, { id: id(added++), options: value.options, favorite: !!value.favorite, lastConnected: '2026-11-12T10:00:00.000Z' }]
          return answer()
        }
        const input = value as ConnectionProfileInput
        profiles = [...profiles, { id: id(added++), options: input.options, favorite: !!input.favorite, registered: !!input.registered, autoReconnect: input.autoReconnect }]
        return answer()
      })
    }

    it('restores a removed connection without touching the form, unless the form showed it as saved', async () => {
      const profiles = [profile('First', 1), profile('Second', 2)], view = await mount(undefined, { profiles })
      removable(view, profiles)
      await pick(view, '#connect-server', 'my-new-server')
      await pick(view, '#connect-auth', 'sql')
      await pick(view, '#connect-user', 'report_user')
      await pick(view, '#connect-password', 'typed-secret')
      await act(async () => view.button('Remove Saved Second').click())
      await act(async () => view.button('Undo').click())
      expect(notice(view)[0]).toBe('Restored Second.')
      expect(row(view, 'Second')).toBeDefined()
      expect([server(view), ...['#connect-user', '#connect-password'].map(name => view.host.querySelector<HTMLInputElement>(name)!.value)]).toEqual(['my-new-server', 'report_user', 'typed-secret'])
      await act(async () => view.button('Reset').click())
      // The form of the removed entry itself goes back to being that entry.
      await view.choose('First')
      await act(async () => view.button('Remove Saved First').click())
      await act(async () => view.button('Undo').click())
      expect(row(view, 'First').closest('.connection-list-row')!.classList.contains('selected')).toBe(true)
    })

    it('gives a removed connection back to the form that shows it with what was typed, which its row still asks about', async () => {
      const profiles = [profile('First', 1), profile('Second', 2)], view = await mount(undefined, { profiles })
      removable(view, profiles)
      const value = (name: string) => view.host.querySelector<HTMLInputElement>(name)!.value
      await view.choose('First')
      await pick(view, '#connect-auth', 'sql')
      await pick(view, '#connect-user', 'report_user')
      await pick(view, '#connect-password', 'typed-secret')
      await pick(view, '#connect-name', 'Renamed')
      await act(async () => view.button('Remove Saved First').click())
      await act(async () => view.button('Undo').click())
      expect(notice(view)[0]).toBe('Restored First.')
      expect(['#connect-server', '#connect-user', '#connect-password', '#connect-name'].map(value)).toEqual(['server-1', 'report_user', 'typed-secret', 'Renamed'])
      expect(row(view, 'First').closest('.connection-list-row')!.classList.contains('selected')).toBe(true)
      await view.choose('Second')
      expect(prompt()?.textContent).toContain('Save changes to First?')
      await view.answer('Cancel')
      expect(['#connect-server', '#connect-password', '#connect-name'].map(value)).toEqual(['server-1', 'typed-secret', 'Renamed'])
      // The label is an edit of the restored entry as well.
      await view.choose('Second')
      await view.answer('Save')
      expect(view.saveConnectionProfile.mock.calls.at(-1)![0]).toMatchObject({ options: { server: 'server-1', displayName: 'Renamed' } })
    })

    it('does the same for BigQuery projects, one for each press on the bin', async () => {
      const project = (name: string, n: number): BigQueryConnectionProfile => ({ id: id(30 + n), favorite: false, lastConnected: '2026-11-12T10:00:00.000Z', options: { provider: 'bigquery', project: `varia-${name.toLowerCase()}`, authentication: 'gcloud', displayName: name } })
      const projects = [project('Alpha', 0), project('Beta', 1)], view = await mount(undefined, { profiles: [], bigQueryProfiles: projects })
      removable(view, [], projects)
      const typed = () => [view.host.querySelector<HTMLInputElement>('#connect-bq-project')!.value, view.host.querySelector<HTMLInputElement>('#connect-name')!.value]
      await view.choose('Alpha')
      await pick(view, '#connect-name', 'Renamed')
      // The second press of a double-click lands on the row that slid under the pointer.
      await mouse(view.button('Remove Saved Beta'), 'click', 1)
      await mouse(view.button('Remove Saved Alpha'), 'click', 2)
      expect([!!row(view, 'Beta'), !!row(view, 'Alpha')]).toEqual([false, true])
      await act(async () => view.button('Undo').click())
      expect([notice(view)[0], !!row(view, 'Beta'), typed()]).toEqual(['Restored Beta.', true, ['varia-alpha', 'Renamed']])
      await act(async () => view.button('Remove Saved Alpha').click())
      await act(async () => view.button('Undo').click())
      expect([notice(view)[0], typed()]).toEqual(['Restored Alpha.', ['varia-alpha', 'Renamed']])
      expect(row(view, 'Alpha').closest('.connection-list-row')!.classList.contains('selected')).toBe(true)
      await view.choose('Beta')
      expect(prompt()?.textContent).toContain('Save changes to Alpha?')
      await view.answer('Cancel')
      expect(typed()).toEqual(['varia-alpha', 'Renamed'])
    })

    it('asks before another saved connection replaces unsaved edits, and keeps the form on Cancel', async () => {
      const view = await mount(undefined, { profiles: [profile('First', 1), profile('Second', 2)] })
      await pick(view, '#connect-server', 'my-new-server')
      await view.choose('Second')
      expect(prompt()?.textContent).toContain('Save my-new-server to History?')
      expect(prompt()?.textContent).toContain('before switching connections')
      await view.answer('Cancel')
      expect([prompt(), server(view)]).toEqual([null, 'my-new-server'])
      await view.choose('Second')
      await view.answer("Don't Save")
      expect([server(view), view.saveConnectionProfile.mock.calls.length, view.closed.mock.calls.length]).toEqual(['server-2', 0, 0])
      // An untouched form is left without a question; an edited saved entry is saved first, and the row chosen again has the edits.
      await view.choose('First')
      expect([prompt(), server(view)]).toEqual([null, 'server-1'])
      await pick(view, '#connect-name', 'Renamed')
      await view.choose('First')
      expect(prompt()?.textContent).toContain('Save changes to First?')
      await view.answer('Save')
      expect(view.profiles()[0].options.displayName).toBe('Renamed')
      expect([server(view), view.host.querySelector<HTMLInputElement>('#connect-name')!.value]).toEqual(['server-1', 'Renamed'])
    })

    it('connects after the answer when the press was a double-click or Enter, and never answers with the second press', async () => {
      const view = await mount(undefined, { profiles: [profile('First', 1), profile('Second', 2)] })
      await pick(view, '#connect-server', 'my-new-server')
      const double = async () => {
        await mouse(row(view, 'Second'), 'click', 1)
        // The question opened under the pointer, so the second press lands on one of its buttons.
        const under = [...prompt()!.querySelectorAll('button')].find(item => item.textContent === "Don't Save")!
        await mouse(under, 'mousedown', 2)
        await mouse(under, 'click', 2)
        await mouse(under, 'dblclick', 2)
        expect(prompt()).not.toBeNull()
      }
      await double()
      expect(view.api.connect).not.toHaveBeenCalled()
      await view.answer('Cancel')
      expect([view.api.connect.mock.calls.length, server(view)]).toEqual([0, 'my-new-server'])
      await double()
      await view.answer("Don't Save")
      expect(view.api.connect).toHaveBeenCalledOnce()
      expect(view.api.connect.mock.calls[0][0]).toMatchObject({ server: 'server-2' })
      await pick(view, '#connect-server', 'another-server')
      await act(async () => row(view, 'First').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
      // Enter held down repeats on the question's own Save, which it must not press.
      const held = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true })
      await act(async () => { promptButton('Save').dispatchEvent(held) })
      expect([held.defaultPrevented, !!prompt(), view.saveConnectionProfile.mock.calls.length]).toEqual([true, true, 0])
      expect(view.api.connect).toHaveBeenCalledOnce()
      await view.answer("Don't Save")
      expect(view.api.connect.mock.calls[1][0]).toMatchObject({ server: 'server-1' })
      // A later double-click in the question is not the row's.
      await pick(view, '#connect-server', 'third-server')
      await view.choose('Second')
      const text = prompt()!.querySelector('p')!
      await mouse(text, 'mousedown', 1)
      await mouse(text, 'click', 1)
      await mouse(text, 'dblclick', 2)
      await view.answer("Don't Save")
      expect([server(view), view.api.connect.mock.calls.length]).toEqual(['server-2', 2])
    })

    it('deletes one folder on a double-click of its bin, and Undo puts it back in place with its connections', async () => {
      const profiles = [profile('First', 1), profile('Second', 2)], keys = profiles.map(item => connectionFolderMemberKey({ options: item.options }))
      const view = await mount(undefined, { profiles })
      const names = () => view.connectionFolders.getSnapshot().folders.map(folder => folder.name)
      const alpha = '10000000-0000-4000-8000-000000000001'
      await act(async () => {
        view.connectionFolders.createFolder('Alpha', alpha)
        view.connectionFolders.createFolder('Beta'); view.connectionFolders.createFolder('Gamma')
        view.connectionFolders.assignConnection(keys[1], alpha); view.connectionFolders.assignConnection(keys[0], alpha)
      })
      const before = view.connectionFolders.getSnapshot()
      await mouse(view.button('Delete Folder Alpha'), 'click', 1)
      await mouse(view.button('Delete Folder Beta'), 'click', 2)
      expect(names()).toEqual(['Beta', 'Gamma'])
      expect(notice(view)[0]).toBe('Deleted Alpha. Undo')
      await act(async () => view.button('Undo').click())
      const { folders: _folders, ...members } = before
      expect(names()).toEqual(['Alpha', 'Beta', 'Gamma'])
      expect(view.connectionFolders.getSnapshot()).toMatchObject(members)
      expect(notice(view)[0]).toBe('Restored Alpha.')
      // A name taken meanwhile (Object Explorer shares the folders) is said, and nothing changes.
      await act(async () => view.button('Delete Folder Alpha').click())
      await act(async () => { view.connectionFolders.createFolder('alpha') })
      await act(async () => view.button('Undo').click())
      expect(names()).toEqual(['Beta', 'Gamma', 'alpha'])
      expect(text(view)).toContain('Could not restore Alpha. A folder with this name already exists.')
      // Nor does the second press of a double-click remove the connection that slid under the pointer.
      removable(view, profiles)
      await mouse(view.button('Remove Saved First'), 'click', 1)
      await mouse(view.button('Remove Saved Second'), 'click', 2)
      expect(row(view, 'Second')).toBeDefined()
    })
  })

  it('opens no browser sign-in when Database Name gets the focus, and stops one from its button or with Escape', async () => {
    const view = await mount(undefined, { profiles: [], initial: { ...connectionDefaults('win32'), server: 'entra-server', authentication: 'entraMfa' } })
    const calls = vi.fn<VariaApi['discoverDatabases']>(() => new Promise(() => {}))
    ;(window as unknown as { varia: VariaApi }).varia.discoverDatabases = calls
    const database = view.host.querySelector<HTMLInputElement>('#connect-database')!
    await act(async () => database.focus())
    expect(calls).not.toHaveBeenCalled()
    for (const stop of ['button', 'Escape']) {
      vi.mocked(view.api.cancelConnectionRequests).mockClear()
      await act(async () => view.button('Load Databases').click())
      const requestId = calls.mock.calls.at(-1)![1]?.requestId
      expect(text(view)).toContain('Loading databases… Complete the sign-in in your web browser.')
      expect(view.button('Stop Loading Databases').disabled).toBe(false)
      if (stop === 'button') await act(async () => view.button('Stop Loading Databases').click())
      else await act(async () => database.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
      expect(view.api.cancelConnectionRequests).toHaveBeenCalledWith([requestId])
      expect(text(view)).toContain('Loading databases canceled.')
      expect(view.button('Load Databases').disabled).toBe(false)
      expect([prompt(), view.closed.mock.calls.length]).toEqual([null, 0])
    }
    // A double-click on Load databases starts one sign-in: its second press lands on Stop, which it does not mean.
    vi.mocked(view.api.cancelConnectionRequests).mockClear()
    await mouse(view.button('Load Databases'), 'click', 1)
    await mouse(view.button('Stop Loading Databases'), 'click', 2)
    expect([calls.mock.calls.length, vi.mocked(view.api.cancelConnectionRequests).mock.calls.length]).toEqual([3, 0])
    await mouse(view.button('Stop Loading Databases'), 'click', 1)
    expect(view.api.cancelConnectionRequests).toHaveBeenCalledTimes(1)
    // Other sign-ins still load the list on focus.
    await pick(view, '#connect-auth', 'windows')
    await act(async () => { database.blur() })
    await act(async () => database.focus())
    expect(calls).toHaveBeenCalledTimes(4)
  })

  it('asks before an incoming Reconnect request drops unsaved edits, ignores requests while locked, and clears typed passwords on connection string paste', async () => {
    const view = await mount()
    await pick(view, '#connect-server', 'in-progress-server')
    // Plain raise never clobbers edits.
    await view.reopen(undefined, { raise: 2, initial: { ...connectionDefaults('win32'), server: 'ignored-on-raise' } })
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('in-progress-server')
    // Incoming Reconnect with unsaved edits asks first; a second request while that prompt is open reports a busy notice instead of vanishing silently.
    const reconnectTarget = { ...connectionDefaults('win32'), server: 'reconnected-server', authentication: 'sql' as const, username: 'reader' }
    await view.reopen(undefined, { raise: 3, incomingRequest: { seq: 1, kind: 'reconnect', reconnecting: id(88), options: reconnectTarget, autoReconnect: 'off' } })
    expect(prompt()?.textContent).toContain('Save in-progress-server to History?')
    expect(view.onAcceptRequest).not.toHaveBeenCalled()
    await view.reopen(undefined, { raise: 4, incomingRequest: { seq: 2, kind: 'monitor', pendingMonitor: true } })
    expect(prompt()?.textContent).toContain('open Activity Monitor again')
    expect(view.onAcceptRequest).not.toHaveBeenCalled()
    await act(async () => promptButton('Cancel').click())
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('in-progress-server')
    expect(view.onAcceptRequest).not.toHaveBeenCalled()
    // Choosing Don't Save loads the requested target and notifies App via onAcceptRequest.
    await view.reopen(undefined, { raise: 5, incomingRequest: { seq: 3, kind: 'reconnect', reconnecting: id(88), options: reconnectTarget, autoReconnect: 'off' } })
    await act(async () => promptButton("Don't Save").click())
    expect(view.onAcceptRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 3, kind: 'reconnect', reconnecting: id(88) }))
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('reconnected-server')
    expect(view.select().value).toBe('off')
    // While Connect is in flight (locked), a later F5 / reconnect request is ignored and shows a status notice so pendingExecute never switches tabs silently.
    const inflight = deferred<Awaited<ReturnType<VariaApi['connect']>>>()
    view.api.connect.mockImplementationOnce(() => inflight.promise)
    await act(async () => view.button('Connect').click())
    await view.reopen(undefined, { raise: 6, incomingRequest: { seq: 4, kind: 'execute', pendingExecute: { tabId: 'tab-b', kind: 'batch', cancel: () => {}, resume: async () => {} }, reconnecting: id(99), options: { ...connectionDefaults('win32'), server: 'prod-server' } } })
    expect(view.onAcceptRequest).toHaveBeenCalledTimes(1)
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('reconnected-server')
    expect(view.host.querySelector('.connect-outcome')?.textContent).toContain('run the query again')
    await act(async () => view.button('Stop').click())
    await act(async () => inflight.resolve({ ok: false, error: 'Canceled', code: 'CANCELLED' }))
    // Notice stays visible after Stop until the user interacts with the form again.
    expect(view.host.querySelector('.connect-outcome')?.textContent).toContain('run the query again')
    // Connection string paste clears typed passwords.
    await pick(view, '#connect-password', 'old-secret')
    expect(view.host.querySelector('.connect-outcome')?.textContent ?? '').not.toContain('run the query again')
    await act(async () => view.button('Connection String').click())
    const pasteBox = view.host.querySelector<HTMLTextAreaElement>('#connect-paste-string')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(pasteBox, 'Server=other-server;User ID=new_reader;')
      pasteBox.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => view.button('Parse & Fill Form').click())
    expect(notice(view)[1]).toBeNull()
    await act(async () => view.button('Connection Properties').click())
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('other-server')
    expect(view.host.querySelector<HTMLInputElement>('#connect-password')!.value).toBe('')
  })

  it('prompts only for the server type an incoming request overwrites, preserving unsaved edits on the other type', async () => {
    const view = await mount()
    // Make an unsaved BigQuery edit while leaving SQL Server clean.
    await act(async () => view.host.querySelector<HTMLButtonElement>('#connect-server-type [data-value="bigquery"]')!.click())
    await pick(view, '#connect-bq-project', 'unsaved-bq-project')
    // Incoming SQL Server Reconnect only overwrites SQL Server, so it applies without asking about BigQuery.
    const sqlTarget = { ...connectionDefaults('win32'), server: 'sql-reconnect-target', authentication: 'windows' as const }
    await view.reopen(undefined, { raise: 2, incomingRequest: { seq: 1, kind: 'reconnect', reconnecting: id(77), options: sqlTarget } })
    expect(prompt()).toBeNull()
    expect(view.onAcceptRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 1, kind: 'reconnect', reconnecting: id(77) }))
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('sql-reconnect-target')
    // Closing the dialog still asks about the untouched unsaved BigQuery edit.
    await act(async () => view.button('Cancel').click())
    expect(prompt()?.textContent).toContain('Save unsaved-bq-project to History?')
    await act(async () => promptButton('Cancel').click())
    // Switching back shows BigQuery's unsaved draft is intact.
    expect(view.host.querySelector<HTMLInputElement>('#connect-bq-project')!.value).toBe('unsaved-bq-project')
    // If SQL Server ALSO has unsaved edits, an incoming SQL Server Reconnect asks ONLY about SQL Server and keeps BigQuery intact.
    await act(async () => view.host.querySelector<HTMLButtonElement>('#connect-server-type [data-value="sqlserver"]')!.click())
    await pick(view, '#connect-server', 'unsaved-sql-draft')
    const sqlTarget2 = { ...connectionDefaults('win32'), server: 'sql-reconnect-target-2', authentication: 'windows' as const }
    await view.reopen(undefined, { raise: 3, incomingRequest: { seq: 2, kind: 'reconnect', reconnecting: id(78), options: sqlTarget2 } })
    expect(prompt()?.textContent).toContain('Save unsaved-sql-draft to History?')
    await act(async () => promptButton("Don't Save").click())
    // Must apply immediately without prompting about BigQuery's unsaved edit.
    expect(prompt()).toBeNull()
    expect(view.onAcceptRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 2, kind: 'reconnect', reconnecting: id(78) }))
    expect(view.host.querySelector<HTMLInputElement>('#connect-server')!.value).toBe('sql-reconnect-target-2')
  })

  it('validates SQL Server Advanced numeric fields without polluting options, persisting errors across tabs', async () => {
    const view = await mount()
    const previewConnection = vi.fn<VariaApi['previewConnection']>(async () => ({ ok: true, value: { connectionString: 'Server=localhost;' } }))
    ;(window as unknown as { varia: VariaApi }).varia.previewConnection = previewConnection
    await act(async () => view.button('Advanced').click())
    await pick(view, '#advanced-packetSize', '100')
    expect(view.button('Connect').disabled).toBe(true)
    expect(view.button('Save').disabled).toBe(true)
    expect(view.button('Test Connection').disabled).toBe(true)
    expect(view.button('Modified 0').textContent).toBe('Modified 0')
    // One message, above the footer whose buttons it disables, that the field and the buttons point at.
    const alerts = [...view.host.querySelectorAll('[role="alert"]')].filter(alert => alert.textContent)
    expect(alerts.map(alert => [alert.id, !!alert.closest('.connect-outcome'), alert.textContent])).toEqual([['connect-advanced-error', true, 'Packet Size must be between 512 and 32767.']])
    expect(view.host.querySelector('#connect-advanced-error[data-tone="error"] [data-icon="error"]')).not.toBeNull()
    for (const described of [view.host.querySelector('#advanced-packetSize')!, view.button('Connect'), view.button('Save'), view.button('Test Connection'), view.button('Add Favorite'), view.button('Register Server')]) expect(described.getAttribute('aria-describedby')).toBe('connect-advanced-error')
    for (const blocked of ['Connect', 'Save', 'Test Connection', 'Add Favorite', 'Register Server']) expect(view.button(blocked).title).toBe('Packet Size must be between 512 and 32767.')
    // Another action's error stands beside it: Connect is still off because of the field.
    view.saveConnectionProfile.mockResolvedValueOnce({ ok: false, error: 'The disk is full.' })
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label^="Unfavorite"], button[aria-label^="Favorite"]')!.click())
    expect(view.host.querySelector('.connect-failure')?.textContent).toContain('The disk is full.')
    expect(view.host.querySelector('#connect-advanced-error')?.textContent).toBe('Packet Size must be between 512 and 32767.')
    // Switching tabs keeps the validation guard active and surfaces the warning in the outcome area.
    await act(async () => view.button('Connection Properties').click())
    expect(view.button('Connect').disabled).toBe(true)
    expect(view.host.querySelector('.connect-outcome [role="alert"]')?.textContent).toContain('Packet Size must be between 512 and 32767.')
    const refusal = (name: string) => [view.button(name).disabled, view.button(name).title, view.button(name).getAttribute('aria-describedby')]
    expect(refusal('Load Databases')).toEqual([true, 'Packet Size must be between 512 and 32767.', 'connect-advanced-error'])
    // Connection String preview must not send invalid Advanced options to main.
    await act(async () => view.button('Connection String').click())
    await vi.waitFor(() => expect(view.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Connection String Preview"]')!.value).toContain('Packet Size must be between 512 and 32767.'))
    expect(refusal('Copy')).toEqual([true, 'Packet Size must be between 512 and 32767.', 'connect-advanced-error'])
    expect(previewConnection).not.toHaveBeenCalled()
    // Switching back keeps the typed invalid text; fixing it re-enables Connect and commits the valid value.
    await act(async () => view.button('Advanced').click())
    expect(view.host.querySelector<HTMLInputElement>('#advanced-packetSize')!.value).toBe('100')
    await pick(view, '#advanced-connectTimeout', '')
    expect(view.button('Connect').disabled).toBe(true)
    await pick(view, '#advanced-packetSize', '8192')
    expect(view.button('Connect').disabled).toBe(true)
    await pick(view, '#advanced-connectTimeout', '20')
    expect(view.button('Connect').disabled).toBe(false)
    expect(view.button('Modified 2').textContent).toBe('Modified 2')
  })

  it('marks the selected custom connection color and leaves exactly one check as focus and colors change', async () => {
    const view = await mount()
    await view.choose('Off profile')
    const picker = view.host.querySelector<HTMLInputElement>('#connect-color-custom')!
    const check = () => {
      const checks = view.host.querySelectorAll('.connect-swatches [data-icon="check"]')
      expect(checks).toHaveLength(1)
      return checks[0].parentElement
    }
    const red = view.button('Red Connection Color')
    expect(check()).toBe(view.button('Default Connection Color'))
    await act(async () => { red.click(); picker.focus() })
    expect(document.activeElement).toBe(picker)
    expect(check()).toBe(red)
    expect(picker.getAttribute('aria-label')).toBe('Custom Connection Color')
    await pick(view, '#connect-color-custom', '#101010')
    await act(async () => { red.focus() })
    expect(document.activeElement).toBe(red)
    expect(check()).toBe(picker.parentElement)
    expect(picker.getAttribute('aria-label')).toBe('Custom Connection Color, selected')
    expect(view.host.querySelector('.connect-swatch-btn[aria-pressed="true"]')).toBeNull()
    await act(async () => view.button('Save').click())
    expect(view.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ options: expect.objectContaining({ color: '#101010' }) }))
    await act(async () => view.button('Default Connection Color').click())
    expect(check()).toBe(view.button('Default Connection Color'))
    expect(picker.getAttribute('aria-label')).toBe('Custom Connection Color')
  })

  it('uses connectionPickerColor, accurate saved-password wording, and live target subscription for the live dot', async () => {
    const saved: ConnectionProfile = {
      ...profile('Live Server', 30, 'inherit'),
      options: { ...connectionDefaults('win32'), server: 'live-sql', displayName: 'Live Server', authentication: 'sql', username: 'reader', color: '#e66b73' }
    }
    const view = await mount(undefined, { profiles: [saved], savedPasswords: [saved.id] })
    await view.choose('Live Server')
    const picker = view.host.querySelector<HTMLInputElement>('#connect-color-custom')!
    expect(picker.value).toMatch(/^#[\da-f]{6}$/i)
    expect(view.host.textContent).toContain('Password saved (leave empty to keep using)')
    expect(view.host.textContent).not.toContain('Saved in system keyring')
    expect(view.host.querySelector('.connect-live-dot')).toBeNull()
    // Updating connectionTargets reactively lights up the live dot.
    const authentication = { principal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sid:live' } }
    await act(async () => {
      const attempt = view.connections.beginConnect(saved.options, 1, id(300), detailsOf(saved.options, 'inherit'))!
      view.connections.accept({ id: id(301), targetId: id(300), generation: 1, server: saved.options.server, database: saved.options.database, serverVersion: '17', authentication }, saved.options, id(300), authentication, attempt)
    })
    expect(view.host.querySelector('.connect-live-dot')).not.toBeNull()
  })

  it('keeps focus on a row star button after favoriting moves that row from Recent Connections into Favorites', async () => {
    const recent = { ...profile('Recent Move', 21, 'inherit'), favorite: false, lastConnected: '2026-11-11T10:00:00.000Z' }
    const view = await mount(undefined, { profiles: [recent] })
    const star = view.button('Favorite Recent Move')
    star.focus()
    expect(document.activeElement).toBe(star)
    await act(async () => star.click())
    const moved = view.button('Unfavorite Recent Move')
    expect(document.activeElement).toBe(moved)
  })
  it('parks focus on the dialog and restores it to Remove favorite after Add favorite completes asynchronously', async () => {
    const saved = { ...profile('Deferred Fav', 22, 'inherit'), favorite: false, saved: true }
    const view = await mount(undefined, { profiles: [saved] })
    await view.choose('Deferred Fav')
    const favButton = view.button('Add Favorite')
    favButton.getClientRects = () => [{} as DOMRect] as unknown as DOMRectList
    favButton.focus()
    expect(document.activeElement).toBe(favButton)
    const pending = deferred<Awaited<ReturnType<VariaApi['saveConnectionProfile']>>>()
    view.saveConnectionProfile.mockImplementationOnce(() => pending.promise)
    await act(async () => favButton.click())
    const dialogEl = view.host.querySelector<HTMLElement>('[role="dialog"]')!
    expect(favButton.disabled).toBe(true)
    expect(document.activeElement).toBe(dialogEl)
    const updated = { ...saved, favorite: true }
    await act(async () => pending.resolve({ ok: true, value: { library: { version: 1, profiles: [updated] }, savedPasswords: [] } }))
    expect(document.activeElement).toBe(view.button('Remove Favorite'))
  })
  it('filters SQL Server and BigQuery connections by environment name/badge and engine, and shows zero-match empty states', async () => {
    const prodFav: ConnectionProfile = { id: id(30), options: { ...connectionDefaults('win32'), server: 'db-alpha', displayName: 'Primary', environment: 'Production' }, favorite: true, registered: true }
    const devRecent: ConnectionProfile = { id: id(31), options: { ...connectionDefaults('win32'), server: 'db-beta', displayName: 'Sandbox', environment: 'Development' }, favorite: false, registered: false, lastConnected: '2026-11-11T10:00:00.000Z' }
    const customRecent: ConnectionProfile = { id: id(32), options: { ...connectionDefaults('win32'), server: 'db-gamma', displayName: 'Regional', environment: 'QA-East' }, favorite: false, registered: false, lastConnected: '2026-11-10T10:00:00.000Z' }
    expect(sqlRowText(prodFav)).toMatch(/Production.*PROD.*SQL Server/)
    expect(sqlRowText(devRecent)).toMatch(/Development.*DEV.*SQL Server/)
    expect(sqlRowText(customRecent)).toContain('QA-East')

    const view = await mount(undefined, { profiles: [prodFav, devRecent, customRecent] })
    const filterInput = view.host.querySelector<HTMLInputElement>('input[aria-label="Filter Connections"]')!
    const setFilter = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filterInput, text)
        filterInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const shownNames = () => [...view.host.querySelectorAll('.connection-choice strong')].map(el => el.textContent)

    // Filter by visible environment badge label (PROD, DEV), full name, custom label, and engine name.
    await setFilter('PROD')
    expect(shownNames()).toEqual(['Primary'])
    await setFilter('dev')
    expect(shownNames()).toEqual(['Sandbox'])
    await setFilter('QA-East')
    expect(shownNames()).toEqual(['Regional'])
    await setFilter('SQL Server')
    expect(shownNames()).toEqual(['Primary', 'Sandbox', 'Regional'])

    // Zero-match filter shows "No matching ..." instead of "No favorite/recent connections".
    await setFilter('zzz-no-match')
    expect(shownNames()).toEqual([])
    const empties = [...view.host.querySelectorAll('.connection-empty')].map(el => el.textContent)
    expect(empties).toEqual(['No matching favorite connections', 'No matching recent connections'])

    // Browse -> Registered Servers zero-match state shows "No matching registered servers.".
    await act(async () => view.button('Browse').click())
    const scope = view.host.querySelector<HTMLSelectElement>('#browse-scope')!
    await act(async () => { scope.value = 'registered'; scope.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(view.host.querySelector('.connection-empty')?.textContent).toBe('No matching registered servers.')
    await setFilter('PROD')
    expect(shownNames()).toEqual(['Primary'])
  })

  it('returns focus to Connect instead of Cancel when ConnectionDetailsDialog is cancelled (UI-177)', async () => {
    const saved = profile('Review profile', 41)
    const workbench = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    workbench.api.push(readyBackend())
    const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({
      ok: true, value: { library: { version: 1, profiles: [saved] }, savedPasswords: [], windowsIdentity: 'DOMAIN\\reader', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
    }))
    const original = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, loadConnectionLibrary } })
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
    cleanups.push(() => {
      act(() => root.unmount()); workbench.dispose(); host.remove()
      if (original) Object.defineProperty(window, 'varia', original)
      else Reflect.deleteProperty(window, 'varia')
    })
    let openReview!: () => void
    function Harness() {
      const [reviewOpen, setReviewOpen] = useState(false)
      openReview = () => setReviewOpen(true)
      const current = { displayName: 'Current', environment: 'Production', color: '#336699', autoReconnect: 'inherit' as const }
      const selected = { displayName: 'Selected', environment: 'Staging', color: '#336699', autoReconnect: 'inherit' as const }
      return createElement(WorkbenchProvider, {
        workbench: renderer,
        children: createElement(ConnectDialog, {
          initial: saved.options,
          reviewOpen,
          review: reviewOpen ? createElement(ConnectionDetailsDialog, { current, selected, server: saved.options.server, database: saved.options.database, onChoose: () => setReviewOpen(false) }) : undefined,
          onConnected: async () => {},
          onClose: vi.fn()
        })
      })
    }
    await act(async () => { root.render(createElement(Harness)) })
    const btn = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label)!
    // Simulate focus on Stop/Cancel when ConnectionDetailsDialog opens during Connect.
    btn('Cancel').focus()
    await act(async () => { openReview() })
    const reviewDialog = host.querySelector<HTMLElement>('.connection-details-dialog')!
    expect(reviewDialog).not.toBeNull()
    await act(async () => { reviewDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(host.querySelector('.connection-details-dialog')).toBeNull()
    expect(document.activeElement).toBe(btn('Connect'))
    // Immediately after Escape (even before any macrotask timer fires), focusing Cancel stays on Cancel instead of bouncing back.
    btn('Cancel').focus()
    expect(document.activeElement).toBe(btn('Cancel'))
  })

  it('keeps long folder names ellipsized with visible count and title, and reserves Advanced badge space at 0 (UI-196, UI-227)', async () => {
    const view = await mount()
    await act(async () => view.button('New Connection Folder').click())
    const longName = 'A folder with a really rather long name for the finance department servers'
    await pick(view, '.connect-folder-input', longName)
    await act(async () => view.button('Create').click())
    const title = view.host.querySelector<HTMLElement>('.connect-folder-title')!
    expect(title.title).toBe(longName)
    expect(title.querySelector('.connect-folder-name')?.textContent).toBe(longName)
    expect(title.querySelector('.connect-folder-count')?.textContent).toBe('(0)')
    // Action buttons stay outside .connect-folder-title so they keep their own tooltips.
    expect(title.querySelector('.connect-folder-actions')).toBeNull()
    // Advanced tab badge is always mounted with data-empty at 0 (hidden in place so Connection String never shifts).
    const advTab = view.button('Advanced')
    const badge = advTab.querySelector<HTMLElement>('.connect-tab-badge')!
    expect(badge).not.toBeNull()
    expect(badge.hasAttribute('data-empty')).toBe(true)
    expect(badge.textContent).toBe('')
    await act(async () => advTab.click())
    await pick(view, '#advanced-commandTimeout', '33')
    const activeBadge = view.button('Advanced (1 set)').querySelector<HTMLElement>('.connect-tab-badge')!
    expect(activeBadge.hasAttribute('data-empty')).toBe(false)
    expect(activeBadge.textContent).toBe('1')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.connect-folder-name \{[^}]*text-overflow: ellipsis;/m)
    expect(css).toMatch(/^\.connect-folder-count \{[^}]*flex-shrink: 0;/m)
    expect(css).toMatch(/^\.connect-tab-badge\[data-empty\] \{ visibility: hidden; \}/m)
  })

  it('uses singular grammar when Load databases finds 1 database (UI-154)', async () => {
    const view = await mount()
    await pick(view, '#connect-server', 'sql-one')
    ;(window.varia as unknown as { discoverDatabases: VariaApi['discoverDatabases'] }).discoverDatabases = vi.fn(async () => ({ ok: true as const, value: [{ name: 'master', state: 'ONLINE', isSystem: true, isSnapshot: false }] }))
    await act(async () => view.button('Load Databases').click())
    expect(text(view)).toContain('1 database available.')
    expect(text(view)).not.toContain('1 databases available.')
  })
})
