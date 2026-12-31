// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import ConnectDialog from '../src/renderer/src/ConnectDialog'
import type { ConnectIncomingRequest } from '../src/renderer/src/connect-form'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { ConnectionLibrary } from '../src/shared/connections'
import type { BigQueryConnectionOptions, ProviderConnectionOptions, VariaApi } from '../src/shared/contracts'
import type { BigQueryConnectionProfile, BigQueryProfileInput } from '../src/shared/bigquery-connections'
import { connectionDefaults, connectionKey } from '../src/shared/connections'
import { bigQueryTargetOptions } from '../src/shared/connection-targets'
import { detailsOf } from '../src/renderer/src/services/connections'
import { readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
/** Unmounts the dialogs open so far: `click` finds a button in the whole page. */
const closeAll = () => cleanups.splice(0).reverse().forEach(cleanup => cleanup())
afterEach(() => { closeAll(); vi.restoreAllMocks() })
const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const keyFile = '6f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f'
const invalidProject = 'Enter a Google Cloud project ID like my-project-123 (6 to 30 characters).'

async function mount(setup: { initial?: ProviderConnectionOptions; bigQuery?: BigQueryConnectionProfile[]; sqlLastConnected?: string; initialEngine?: 'sqlserver' | 'bigquery'; opened?: BigQueryConnectionOptions } = {}) {
  const workbench = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  workbench.api.push(readyBackend())
  // The Object Explorer connection the dialog is opened for.
  if (setup.opened) workbench.connections.connectionTargets.restore({ version: 1, targets: [{ id: id(50), options: bigQueryTargetOptions(setup.opened), details: detailsOf(setup.opened, 'inherit'), inExplorer: true, resumeWanted: false }] })
  let bigQuery: BigQueryConnectionProfile[] = setup.bigQuery ?? []
  const sql: ConnectionLibrary = { version: 1, profiles: setup.sqlLastConnected ? [{ id: id(9), options: { ...connectionDefaults('win32'), server: 'sql01' }, favorite: false, registered: false, lastConnected: setup.sqlLastConnected }] : [] }
  const api = {
    loadConnectionLibrary: vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({ ok: true, value: { library: sql, savedPasswords: [], windowsIdentity: 'DOMAIN\\reader', passwordStorage: { available: true }, bigQuery: { profiles: bigQuery } } })),
    saveConnectionProfile: vi.fn<VariaApi['saveConnectionProfile']>(async value => {
      // Main keeps a SQL Server profile in its own library, never among the BigQuery ones.
      if (value.options.provider !== 'bigquery') return { ok: true, value: { library: sql, savedPasswords: [], bigQuery: { profiles: bigQuery } } }
      const input = value as BigQueryProfileInput, existing = bigQuery.find(profile => input.id ? profile.id === input.id : connectionKey(profile.options) === connectionKey(input.options))
      const saved: BigQueryConnectionProfile = { id: existing?.id ?? id(70), options: input.options, favorite: input.favorite ?? existing?.favorite ?? false, ...input.saved ? { saved: true } : {}, autoReconnect: input.autoReconnect }
      bigQuery = existing ? bigQuery.map(profile => profile === existing ? saved : profile) : [...bigQuery, saved]
      return { ok: true, value: { library: sql, savedPasswords: [], bigQuery: { profiles: bigQuery } } }
    }),
    removeConnectionProfile: vi.fn<VariaApi['removeConnectionProfile']>(async value => { bigQuery = bigQuery.filter(profile => profile.id !== value); return { ok: true, value: { library: sql, savedPasswords: [], bigQuery: { profiles: bigQuery } } } }),
    bigQueryAccount: vi.fn<VariaApi['bigQueryAccount']>(async () => ({ ok: true, value: { kind: 'user', account: 'ada@example.com' } })),
    bigQueryProjects: vi.fn<VariaApi['bigQueryProjects']>(async params => params.pageToken
      ? { ok: true, value: { projects: [{ id: 'varia-gamma' }] } }
      : { ok: true, value: { projects: [{ id: 'varia-beta', friendlyName: 'Beta' }, { id: 'varia-alpha', friendlyName: 'Alpha' }], nextPageToken: 'page-2' } }),
    pickKeyFile: vi.fn<VariaApi['pickKeyFile']>(async () => ({ ok: true, value: { keyFile, name: 'reader.json' } })),
    confirmFederationSource: vi.fn<VariaApi['confirmFederationSource']>(async () => ({ ok: true, value: undefined })),
    discoverDatabases: vi.fn<VariaApi['discoverDatabases']>(async () => ({ ok: true, value: [{ name: 'sales', isSystem: false, isSnapshot: false, location: 'EU' }, { name: 'staging', isSystem: false, isSnapshot: false }] }))
  }
  workbench.api.connect.mockImplementation(async (value, context) => {
    const options = value as BigQueryConnectionOptions
    return { ok: true, value: { id: id(100), targetId: context!.targetId, server: options.project, database: options.dataset ?? '', generation: 1, serverVersion: 'BigQuery', login: 'ada@example.com', providerId: 'bigquery', principalId: 'bigquery:user:ada@example.com',
      authentication: { principal: { provider: 'bigquery', project: options.project, principal: 'bigquery:user:ada@example.com' } } } }
  })
  const original = Object.getOwnPropertyDescriptor(window, 'varia')
  Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, ...api } })
  const onConnected = vi.fn<ComponentProps<typeof ConnectDialog>['onConnected']>(async () => {}), onClose = vi.fn()
  const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
  const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
  const render = (incomingRequest?: ConnectIncomingRequest) => act(async () => root.render(createElement(WorkbenchProvider, { workbench: renderer, children: createElement(ConnectDialog, { initial: setup.opened ?? setup.initial ?? connectionDefaults('win32'), initialTargetId: setup.opened && id(50), initialEngine: setup.initialEngine, incomingRequest, onConnected, onClose }) })))
  await render()
  cleanups.push(() => {
    act(() => root.unmount()); workbench.dispose(); host.remove()
    if (original) Object.defineProperty(window, 'varia', original)
    else Reflect.deleteProperty(window, 'varia')
  })
  const $ = <T extends Element>(selector: string) => host.querySelector<T>(selector)
  const button = (label: string) => {
    const found = [...document.body.querySelectorAll('button')].find(value => value.textContent?.trim() === label || value.getAttribute('aria-label') === label)
    if (!found) throw new Error('Missing button: ' + label)
    return found
  }
  const click = async (label: string) => { await act(async () => button(label).click()) }
  const set = async (selector: string, value: string) => {
    const element = $<HTMLInputElement | HTMLSelectElement>(selector)!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!
      setter.call(element, value)
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    })
  }
  const serverType = () => $<HTMLButtonElement>('#connect-server-type [aria-checked="true"]')?.dataset.value
  const setServerType = async (type: 'sqlserver' | 'bigquery') => { await act(async () => $<HTMLButtonElement>(`#connect-server-type [data-value="${type}"]`)!.click()) }
  return { ...workbench, host, request: render, $, button, click, set, serverType, setServerType, api, connect: workbench.api.connect, onConnected, onClose, library: () => bigQuery, text: () => document.body.textContent ?? '' }
}

describe('Connect dialog: BigQuery', () => {
  it('limits the Connect suggestion chevrons to the two list fields for each server type', async () => {
    const view = await mount()
    const suggestions = () => [...view.host.querySelectorAll<HTMLInputElement>('.connect-dialog input.ui-field[list]')].map(input => [input.id, input.getAttribute('list')])
    expect(suggestions()).toEqual([['connect-server', 'known-servers'], ['connect-database', 'available-databases']])
    await view.setServerType('bigquery')
    expect(suggestions()).toEqual([['connect-bq-project', 'bq-projects'], ['connect-bq-dataset', 'bq-datasets']])
  })

  it('swaps the field block for BigQuery, keeps each type\'s fields across switches, and Undo restores the previous type', async () => {
    const view = await mount()
    await view.set('#connect-server', 'sql01.example')
    await view.setServerType('bigquery')
    expect(view.$('#connect-server')).toBeNull()
    expect(view.$('#connect-bq-project')).not.toBeNull()
    // Encrypt, TLS, SqlClient's Advanced Properties and the connection string are SQL Server's.
    for (const selector of ['#connect-encrypt', '#connect-hostname']) expect(view.$(selector), selector).toBeNull()
    expect([...view.host.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).not.toContain('Connection String')
    await view.click('Undo')
    expect(view.serverType()).toBe('sqlserver')
    expect(view.$<HTMLInputElement>('#connect-server')!.value).toBe('sql01.example')
    // Undo is offered only for the switch just made: not after itself, nor once a field is edited.
    expect(() => view.button('Undo')).toThrow('Missing button')
    await view.setServerType('bigquery')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(() => view.button('Undo')).toThrow('Missing button')
    await view.setServerType('sqlserver')
    await view.setServerType('bigquery')
    expect(view.$<HTMLInputElement>('#connect-bq-project')!.value).toBe('varia-alpha')
  })

  it('says the type changed above the footer, out of the fields\' way, only while it is still news', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' }
    const view = await mount({ bigQuery: [saved], sqlLastConnected: '2026-11-11T10:00:00.000Z' })
    const note = () => [...view.host.querySelectorAll('[role="status"]')].find(item => item.textContent?.startsWith('Server type changed to '))
    const row = () => [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-alpha'))!
    await view.setServerType('bigquery')
    expect(note()?.textContent).toContain('Server type changed to BigQuery; the SQL Server fields are kept.')
    expect(note()?.closest('.connect-outcome')).not.toBeNull()
    await view.click('Reset')
    expect(note()).toBeUndefined()
    await view.setServerType('sqlserver')
    expect(note()?.textContent).toContain('Server type changed to SQL Server; the BigQuery fields are kept.')
    // Back at the type it was before, nothing has changed any more.
    await view.setServerType('bigquery')
    expect(note()).toBeUndefined()
    await view.setServerType('sqlserver')
    // A row of the other type switches too, but there it is the connection chosen that says so.
    await act(async () => row().click())
    expect([view.serverType(), note()]).toEqual(['bigquery', undefined])
    // An edit in either type's fields ends it.
    await view.setServerType('sqlserver')
    await view.set('#connect-server', 'sql02.example')
    expect(note()).toBeUndefined()
    // So does acting on the form: a test or a connect has its own answer to give there.
    for (const [action, project] of [['Test Connection', 'varia-beta'], ['Connect', 'varia-gamma']]) {
      await view.setServerType('bigquery')
      await view.set('#connect-bq-project', project)
      await view.setServerType('sqlserver')
      await view.set('#connect-server', project + '.example')
      await view.setServerType('bigquery')
      expect(note(), action).toBeDefined()
      await view.click(action)
      expect(note(), action).toBeUndefined()
    }
    // The same with SQL Server as the type shown.
    for (const [action, server] of [['Test Connection', 'sql03.example'], ['Save', 'sql04.example'], ['Connect', 'sql05.example']]) {
      await view.setServerType('sqlserver')
      await view.set('#connect-server', server)
      await view.setServerType('bigquery')
      await view.set('#connect-bq-project', server.replace('.', '-'))
      await view.setServerType('sqlserver')
      expect(note(), action).toBeDefined()
      await view.click(action)
      expect(note(), action).toBeUndefined()
    }
  })

  it('shows all the labels of the saved connection a typed project names, and takes them back for another project', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Alpha billing', color: '#e66b73', environment: 'Production' }, favorite: false }
    const view = await mount({ bigQuery: [saved], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const labels = () => [view.$<HTMLInputElement>('#connect-name')!.value, view.$<HTMLSelectElement>('#connect-environment')!.value]
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(labels()).toEqual(['Alpha billing', 'Production'])
    await view.click('Cancel')
    expect(document.body.querySelector('.sub-dialog')).toBeNull()
    expect(view.onClose).toHaveBeenCalledOnce()
    await view.set('#connect-bq-project', 'varia-alphabet')
    expect(labels()).toEqual(['', ''])
    // A name typed for that project is not the saved one's; one typed before any project is for whichever comes.
    await view.set('#connect-name', 'Mine')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(labels()).toEqual(['Alpha billing', 'Production'])
    await view.click('Reset')
    await view.set('#connect-name', 'Mine')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(labels()).toEqual(['Mine', 'Production'])
  })

  it("shows an open connection's labels when its project is typed and History has no entry for it", async () => {
    const options: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Alpha billing', environment: 'Production' }
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const authentication = { principal: { provider: 'bigquery' as const, project: 'varia-alpha', principal: 'bigquery:user:ada@example.com' } }
    await act(async () => {
      const attempt = view.connections.beginConnect(options, 1, id(50), detailsOf(options, 'inherit'))!
      view.connections.accept({ id: id(100), targetId: id(50), generation: 1, server: 'varia-alpha', database: '', serverVersion: 'BigQuery', providerId: 'bigquery', authentication }, options, id(50), authentication, attempt)
    })
    await view.set('#connect-bq-project', 'varia-alpha')
    expect([view.$<HTMLInputElement>('#connect-name')!.value, view.$<HTMLSelectElement>('#connect-environment')!.value]).toEqual(['Alpha billing', 'Production'])
  })

  it("shows and connects with the labels of the saved connection a chosen one's edited project names", async () => {
    const saved = (value: number, project: string, displayName: string, environment: string, autoReconnect: 'on' | 'off'): BigQueryConnectionProfile => ({ id: id(value), options: { provider: 'bigquery', project, authentication: 'gcloud', displayName, environment }, favorite: true, autoReconnect })
    const view = await mount({ bigQuery: [saved(1, 'varia-alpha', 'Alpha billing', 'Development', 'off'), saved(2, 'varia-beta', 'Beta ledger', 'Production', 'on')], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const labels = () => ['#connect-name', '#connect-environment', '#connect-auto-reconnect'].map(selector => view.$<HTMLInputElement | HTMLSelectElement>(selector)!.value)
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-alpha'))!
    await act(async () => row.click())
    expect(labels()).toEqual(['Alpha billing', 'Development', 'off'])
    const selected = () => [...view.host.querySelectorAll('.connection-list-row.selected')].map(item => item.textContent?.includes('varia-alpha'))
    expect(selected()).toEqual([true])
    // A Custom label still blank hides no other label of the connection.
    await view.set('#connect-environment', 'custom')
    expect(labels()).toEqual(['Alpha billing', 'custom', 'off'])
    await view.set('#connect-environment', 'Development')
    await view.set('#connect-bq-project', 'varia-beta')
    expect(selected()).toEqual([])
    expect(labels()).toEqual(['Beta ledger', 'Production', 'on'])
    await view.set('#connect-bq-project', 'varia-gamma')
    expect(labels()).toEqual(['', '', 'inherit'])
  })

  it('opens with the type used last, and shows the account gcloud signs in as', async () => {
    const profile: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' }
    const view = await mount({ bigQuery: [profile], sqlLastConnected: '2026-11-09T10:00:00.000Z' })
    expect(view.serverType()).toBe('bigquery')
    await vi.waitFor(() => expect(view.host.querySelector('.bq-account')?.textContent).toContain('Signed in to gcloud as ada@example.com'))
    expect(view.api.bigQueryAccount).toHaveBeenLastCalledWith({ authentication: 'gcloud' })
  })

  it('stays on the engine it was opened for (F5 on a T-SQL tab, Activity Monitor), whatever History used last', async () => {
    const profile: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' }
    const view = await mount({ bigQuery: [profile], sqlLastConnected: '2026-11-09T10:00:00.000Z', initialEngine: 'sqlserver' })
    await vi.waitFor(() => expect(view.api.loadConnectionLibrary).toHaveBeenCalled())
    await act(async () => {})
    expect(view.serverType()).toBe('sqlserver')
  })

  it('asks Google nothing while SQL Server shows: the account line is read once BigQuery is chosen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    cleanups.push(() => vi.useRealTimers())
    const view = await mount()
    // Past the account line's 250 ms debounce, with timers under the test's control (no real wait).
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await settle()
    expect(view.api.bigQueryAccount).not.toHaveBeenCalled()
    // The arrow keys only move to BigQuery: passing over it must not sign in or swap the form.
    const type = (value: string) => view.$<HTMLButtonElement>(`#connect-server-type [data-value="${value}"]`)!
    await act(async () => {
      type('sqlserver').focus()
      type('sqlserver').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await settle()
    expect([document.activeElement === type('bigquery'), view.serverType()]).toEqual([true, 'sqlserver'])
    expect(view.api.bigQueryAccount).not.toHaveBeenCalled()
    await view.setServerType('bigquery')
    await settle()
    expect(view.api.bigQueryAccount).toHaveBeenCalledTimes(1)
    await view.click('Undo')
    await settle()
    expect(view.api.bigQueryAccount).toHaveBeenCalledTimes(1)
  })

  it('says why the account could not be read and checks again on request', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    view.api.bigQueryAccount.mockResolvedValueOnce({ ok: false, error: 'No Google credentials were found. Run gcloud auth application-default login to sign in, or choose a service account key.', code: 'AUTH_EXPIRED' })
    await vi.waitFor(() => expect(view.host.querySelector('.bq-account')?.textContent).toContain('gcloud auth application-default login'))
    await view.click('Check again')
    await vi.waitFor(() => expect(view.host.querySelector('.bq-account')?.textContent).toContain('ada@example.com'))
  })

  it.each([true, false])('explains an invalid project before any missing credential and clears the error on correction (key selected: %s)', async hasKey => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.set('#connect-bq-auth', 'serviceAccountKey')
    if (hasKey) await view.click('Browse…')
    const project = view.$('#connect-bq-project')!
    const actions = ['Connect', 'Save', 'Test Connection'].map(view.button)
    const expectDisabled = (reason: string) => {
      const footer = view.$('.connect-unavailable-note')!
      expect(footer.textContent).toBe(reason)
      for (const button of actions) {
        expect(button.disabled).toBe(true)
        expect(button.title).toBe(reason)
        expect(document.getElementById(button.getAttribute('aria-describedby')!)).toBe(footer)
      }
    }

    await view.set('#connect-bq-project', '')
    expect(project.hasAttribute('aria-invalid')).toBe(false)
    expect(project.hasAttribute('aria-describedby')).toBe(false)
    expectDisabled('Enter a Google Cloud project ID to connect.')

    await view.set('#connect-bq-project', 'bad')
    expect(project.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(project.getAttribute('aria-describedby')!)?.textContent).toBe(invalidProject)
    expectDisabled(invalidProject)

    await view.set('#connect-bq-project', 'varia-beta')
    expect(project.hasAttribute('aria-invalid')).toBe(false)
    expect(project.hasAttribute('aria-describedby')).toBe(false)
    if (!hasKey) {
      expectDisabled('Choose a BigQuery credential to connect.')
      await view.click('Browse…')
    }
    expect(view.$('.connect-unavailable-note')).toBeNull()
    for (const button of actions) {
      expect(button.disabled).toBe(false)
      expect(button.hasAttribute('aria-describedby')).toBe(false)
      expect(button.title).not.toBe(invalidProject)
    }
  })

  it('picks a key file through main, naming it by file name only, and asks about a federation token file first', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.set('#connect-bq-auth', 'serviceAccountKey')
    expect(view.button('Connect').disabled).toBe(true)
    await view.click('Browse…')
    expect(view.api.pickKeyFile).toHaveBeenCalledWith('serviceAccountKey')
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('reader.json')
    await vi.waitFor(() => expect(view.api.bigQueryAccount).toHaveBeenLastCalledWith({ authentication: 'serviceAccountKey', keyFile }))
    expect(view.button('Connect').disabled).toBe(false)
    // Another mode's file is not this one's.
    await view.set('#connect-bq-auth', 'externalAccount')
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('')
    view.api.pickKeyFile.mockResolvedValueOnce({ ok: true, value: { keyFile, name: 'federation.json', source: '/var/run/token', sourceConfirmed: false } })
    await view.click('Browse…')
    expect(view.text()).toContain('/var/run/token')
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('')
    await view.click('Use It')
    expect(view.api.confirmFederationSource).toHaveBeenCalledWith(keyFile, '/var/run/token')
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('federation.json')
    // A confirmed source does not ask again; Cancel on an unconfirmed one keeps no file.
    await view.set('#connect-bq-auth', 'serviceAccountKey')
    await view.set('#connect-bq-auth', 'externalAccount')
    view.api.pickKeyFile.mockResolvedValueOnce({ ok: true, value: { keyFile, name: 'federation.json', source: '/var/run/other', sourceConfirmed: false } })
    await view.click('Browse…')
    const prompt = [...document.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(value => value.textContent?.trim() === 'Cancel')!
    await act(async () => prompt.click())
    expect(document.querySelector('.sub-dialog')).toBeNull()
    expect(view.onClose).not.toHaveBeenCalled()
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('')
    expect(view.api.confirmFederationSource).toHaveBeenCalledTimes(1)
  })

  it('lists projects across pages for the Project combo and Browse, reports how many loaded, and lists datasets with their locations', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    await view.click('Load Projects')
    await vi.waitFor(() => expect([...view.host.querySelectorAll('#bq-projects option')].map(option => (option as HTMLOptionElement).value)).toEqual(['varia-alpha', 'varia-beta', 'varia-gamma']))
    expect(view.api.bigQueryProjects).toHaveBeenLastCalledWith({ authentication: 'gcloud', pageToken: 'page-2' })
    expect(view.$('#connect-bq-project-note')?.textContent).toBe('3 projects loaded.')
    await view.click('Browse')
    const beta = [...view.host.querySelectorAll<HTMLButtonElement>('.discovered-server')].find(row => row.textContent?.includes('varia-beta'))!
    await act(async () => beta.click())
    expect(view.$<HTMLInputElement>('#connect-bq-project')!.value).toBe('varia-beta')
    await view.click('Load Datasets')
    expect(view.api.discoverDatabases).toHaveBeenLastCalledWith({ provider: 'bigquery', project: 'varia-beta', authentication: 'gcloud' }, expect.objectContaining({ requestId: expect.any(String) }))
    await vi.waitFor(() => expect([...view.host.querySelectorAll('#bq-datasets option')].map(option => (option as HTMLOptionElement).value)).toEqual(['sales', 'staging']))
    await view.set('#connect-bq-dataset', 'sales')
    expect(view.host.textContent).toContain('2 datasets available. This dataset is in EU.')
  })

  it('keeps the datasets listed, or still loading, while a saved connection\'s Location comes and goes with the name typed', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud', location: 'EU' }, favorite: true }
    const view = await mount({ bigQuery: [saved], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const listed = () => [view.host.querySelectorAll('#bq-datasets option').length, view.$<HTMLSelectElement>('#connect-bq-location')!.value, view.text().includes('2 datasets available.')]
    await view.set('#connect-bq-project', 'varia-alpha')
    let answer!: () => void
    const datasets = await view.api.discoverDatabases({} as never)
    view.api.discoverDatabases.mockClear()
    view.api.discoverDatabases.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve(datasets) }))
    await view.click('Load Datasets')
    await view.set('#connect-bq-dataset', 'sales')
    expect(listed()).toEqual([0, 'EU', false])
    await act(async () => answer())
    expect(listed()).toEqual([2, 'EU', true])
    await view.set('#connect-bq-dataset', 'sales_x')
    expect(listed()).toEqual([2, '', true])
    await view.set('#connect-bq-location', 'US')
    expect(listed()).toEqual([2, 'US', true])
    expect(view.api.discoverDatabases).toHaveBeenCalledOnce()
    // Another project's datasets are not these.
    await view.set('#connect-bq-project', 'varia-beta')
    expect(listed()[0]).toBe(0)
  })

  it('connects through the connection owner with BigQuery\'s options and no password, then hands the receipt on', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.set('#connect-bq-dataset', 'sales')
    await view.set('#connect-bq-location', 'EU')
    await view.click('Connect')
    const [options, context] = view.connect.mock.calls[0]!
    expect(options).toEqual({ provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', dataset: 'sales', location: 'EU' })
    expect(context).toMatchObject({ mode: 'interactive', credentialIntent: 'preserve', targetId: expect.any(String) })
    expect(context).not.toHaveProperty('remember')
    expect(context).not.toHaveProperty('profileId')
    expect(view.onConnected).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'bigquery', server: 'varia-alpha' }), options, 'inherit', expect.anything(), expect.any(String), expect.anything(), [])
    expect(view.connectionTargets.getSnapshot()[0]?.options).toMatchObject({ provider: 'bigquery', project: 'varia-alpha' })
  })

  it('sets the cost cap and impersonation in Advanced without offering Extra projects', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.click('Advanced')
    expect(view.$('#bq-extra-project')).toBeNull()
    await view.set('#bq-max-bytes', '500')
    await view.set('#bq-impersonate', 'etl@varia-alpha.iam.gserviceaccount.com')
    expect(view.button('Advanced (2 set)').querySelector('.connect-tab-badge')?.textContent).toBe('2')
    await view.click('Connect')
    expect(view.connect.mock.calls[0]![0]).toMatchObject({ maximumBytesBilled: 500 * 2 ** 30, impersonateServiceAccount: 'etl@varia-alpha.iam.gserviceaccount.com' })
    expect(view.connect.mock.calls[0]![0]).not.toHaveProperty('extraProjects')
  })

  it('lists BigQuery entries in History beside SQL Server\'s: choose, favourite, save and remove', async () => {
    const profile: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'serviceAccountKey', keyFile }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z', keyFileName: 'reader.json' }
    const view = await mount({ bigQuery: [profile] })
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-alpha'))!
    expect(row.textContent).toContain('BigQuery · sales · Service account key file (reader.json)')
    await act(async () => row.click())
    expect(view.serverType()).toBe('bigquery')
    expect(view.$<HTMLInputElement>('#connect-bq-keyfile')!.value).toBe('reader.json')
    await view.click('Favorite varia-alpha')
    expect(view.api.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: profile.id, favorite: true, options: profile.options }))
    await view.set('#connect-bq-dataset', 'staging')
    await view.click('Save')
    expect(view.api.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: profile.id, saved: true, options: { ...profile.options, dataset: 'staging' } }))
    expect(view.host.textContent).toContain('Saved to History.')
    await view.click('Remove Saved varia-alpha')
    expect(view.api.removeConnectionProfile).toHaveBeenCalledWith(profile.id)
    expect(view.library()).toEqual([])
  })

  it("keeps a saved connection's Location and cost cap when only its project was typed", async () => {
    const cap = 2 ** 30
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Prod', location: 'EU', maximumBytesBilled: cap }, favorite: true, autoReconnect: 'inherit' }
    const other: BigQueryConnectionProfile = { ...saved, id: id(2), options: { ...saved.options, project: 'varia-beta', displayName: 'Beta', location: 'US', maximumBytesBilled: 4 * cap } }
    const view = await mount({ bigQuery: [saved, other], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const prompt = () => document.body.querySelector('.sub-dialog')?.textContent
    const inPrompt = (label: string) => act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(item => item.textContent === label)!.click())
    const stored = (value = 1) => { const { location, maximumBytesBilled, displayName } = view.library().find(profile => profile.id === id(value))!.options; return [displayName, location, maximumBytesBilled] }
    // Nothing was changed: neither for a project typed into an empty form, nor over another connection's.
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.click('Cancel')
    expect([prompt(), view.onClose.mock.calls.length]).toEqual([undefined, 1])
    await act(async () => [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('Beta'))!.click())
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.click('Cancel')
    expect([prompt(), view.onClose.mock.calls.length]).toEqual([undefined, 2])
    // Saving the one label changed keeps both, and the form then shows them.
    await view.click('Reset')
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.set('#connect-name', 'Production')
    await view.click('Cancel')
    expect(prompt()).toContain('Save changes to Prod?')
    await inPrompt('Save')
    expect(stored()).toEqual(['Production', 'EU', cap])
    expect(view.$<HTMLSelectElement>('#connect-bq-location')!.value).toBe('EU')
    await view.click('Advanced (1 set)')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('1')
    // Set or cleared here, they are changes like any other.
    await view.click('Reset Form')
    await view.click('Connection Properties')
    await view.set('#connect-bq-project', 'varia-beta')
    await view.click('Advanced (1 set)')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('4')
    await view.set('#bq-max-bytes', '2')
    await view.set('#bq-max-bytes', '')
    await view.click('Cancel')
    expect(prompt()).toContain('Save changes to Beta?')
    await inPrompt('Save')
    expect(stored(2)).toEqual(['Beta', 'US', undefined])
    await view.click('Connection Properties')
    await view.set('#connect-bq-location', '')
    await view.click('Save')
    expect(stored(2)).toEqual(['Beta', undefined, undefined])
  })

  it("connects with a typed connection's own Location and cost cap, and records them in the entry they came from", async () => {
    const cap = 2 ** 30, plain: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }
    const first: BigQueryConnectionProfile = { id: id(1), options: { ...plain, displayName: 'First' }, favorite: true }
    const saved: BigQueryConnectionProfile = { id: id(2), options: { ...plain, displayName: 'Second', location: 'EU', maximumBytesBilled: cap }, favorite: true }
    const typed = async (profiles: BigQueryConnectionProfile[]) => {
      closeAll()
      const view = await mount({ bigQuery: profiles, initial: { ...plain, project: '' } })
      await view.set('#connect-bq-project', 'varia-alpha')
      return view
    }
    const sent = (view: Awaited<ReturnType<typeof mount>>) => { const [options, context] = view.connect.mock.calls.at(-1)!, { location, maximumBytesBilled } = options as BigQueryConnectionOptions; return [location, maximumBytesBilled, context!.selectedProfileId] }
    const alone = await typed([saved])
    await alone.click('Test Connection')
    expect(alone.api.discoverDatabases.mock.calls.at(-1)![0]).toMatchObject({ location: 'EU', maximumBytesBilled: cap })
    await alone.click('Connect')
    expect(sent(alone)).toEqual(['EU', cap, id(2)])
    // Of several entries with these settings, the one the labels name.
    const alias = await typed([first, saved])
    await alias.set('#connect-name', 'Second')
    await alias.click('Connect')
    expect(sent(alias)).toEqual(['EU', cap, id(2)])
    // Set or cleared here, they are the user's.
    const own = await typed([saved])
    await own.set('#connect-bq-location', 'US')
    await own.click('Advanced (1 set)')
    await own.set('#bq-max-bytes', '2')
    await own.set('#bq-max-bytes', '')
    await own.click('Connect')
    expect(sent(own)).toEqual(['US', undefined, id(2)])
    // A connection the dialog was opened for connects with what it shows, so it comes back as itself.
    closeAll()
    const opened = await mount({ bigQuery: [saved], opened: { ...plain, location: 'US' } })
    await opened.click('Connect')
    expect(sent(opened)).toEqual(['US', undefined, id(2)])
    expect(opened.connect.mock.calls[0]![1]!.targetId).toBe(id(50))
    // Saving it writes the Location it shows, and leaves the cap it never had to the entry.
    closeAll()
    const kept = await mount({ bigQuery: [saved], opened: { ...plain, location: 'US' } })
    await kept.click('Save')
    expect(kept.library()[0]!.options).toMatchObject({ location: 'US', maximumBytesBilled: cap })
  })

  it('connects and tests with the Location and cost cap it shows, whichever saved connection it was before', async () => {
    const cap = 2 ** 30
    const saved = (value: number, project: string, own: Partial<BigQueryConnectionOptions> = {}): BigQueryConnectionProfile => ({ id: id(value), options: { provider: 'bigquery', project, authentication: 'gcloud', displayName: project, ...own }, favorite: true, autoReconnect: 'inherit' })
    const view = await mount({ bigQuery: [saved(1, 'varia-alpha', { location: 'EU', maximumBytesBilled: 2 * cap }), saved(2, 'varia-beta'), saved(3, 'varia-gamma', { location: 'US', maximumBytesBilled: 512 * 2 ** 20 })], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const choose = (name: string) => act(async () => [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes(name))!.click())
    const tab = (name: string) => act(async () => [...view.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(value => value.textContent?.startsWith(name))!.click())
    /** What the form shows, after checking that Test Connection and Connect send exactly that. */
    const used = async () => {
      await tab('Connection Properties')
      const location = view.$<HTMLSelectElement>('#connect-bq-location')!.value
      await tab('Advanced')
      const amount = view.$<HTMLInputElement>('#bq-max-bytes')!.value, unit = view.$<HTMLSelectElement>('.bq-unit')!.value
      const shown = { location: location || undefined, maximumBytesBilled: amount ? Number(amount) * (unit === 'MiB' ? 2 ** 20 : cap) : undefined }
      await view.click('Test Connection')
      await view.click('Connect')
      for (const options of [view.api.discoverDatabases.mock.calls.at(-1)![0], view.connect.mock.calls.at(-1)![0]] as BigQueryConnectionOptions[]) expect({ location: options.location, maximumBytesBilled: options.maximumBytesBilled }).toEqual(shown)
      await tab('Connection Properties')
      return [location, amount, unit]
    }
    await choose('varia-alpha')
    await view.set('#connect-bq-project', 'varia-beta')
    expect(await used()).toEqual(['', '', 'GiB'])
    await view.set('#connect-bq-project', 'varia-gamma')
    expect(await used()).toEqual(['US', '512', 'MiB'])
    // A project not saved yet is the chosen connection's settings under another name.
    await view.set('#connect-bq-project', 'varia-new')
    expect(await used()).toEqual(['EU', '2', 'GiB'])
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(await used()).toEqual(['EU', '2', 'GiB'])
    // Typed on through a saved project's name, nothing of it stays.
    await view.click('Reset Form')
    await view.set('#connect-bq-project', 'varia-gamma')
    await view.set('#connect-bq-project', 'varia-gamma-2')
    expect(await used()).toEqual(['', '', 'GiB'])
    // The user's own stay, and an amount still being typed is one of them.
    await view.set('#connect-bq-location', 'asia-east1')
    await tab('Advanced')
    await view.set('#bq-max-bytes', '5x')
    await tab('Connection Properties')
    await view.set('#connect-bq-project', 'varia-alpha')
    await tab('Advanced')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('5x')
    await view.set('#bq-max-bytes', '5')
    expect(await used()).toEqual(['asia-east1', '5', 'GiB'])
  })

  it('says that a filled-in Environment was cleared, so Connect does not put the saved one back', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', environment: 'Production' }, favorite: true }
    for (const clear of [true, false]) {
      closeAll()
      const view = await mount({ bigQuery: [saved], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
      await view.set('#connect-bq-project', 'varia-alpha')
      expect(view.$<HTMLSelectElement>('#connect-environment')!.value).toBe('Production')
      if (clear) await view.set('#connect-environment', '')
      await view.click('Connect')
      const [options, context] = view.connect.mock.calls[0]!
      expect([(options as BigQueryConnectionOptions).environment, context!.setsEnvironment]).toEqual(clear ? [undefined, true] : ['Production', undefined])
    }
  })

  it("forgets a Location and cost cap set before another connection was chosen, so Save writes neither over a third's", async () => {
    const cap = 2 ** 30
    const saved = (value: number, project: string, location: string): BigQueryConnectionProfile => ({ id: id(value), options: { provider: 'bigquery', project, authentication: 'gcloud', displayName: project, location, maximumBytesBilled: value * cap }, favorite: true, autoReconnect: 'inherit' })
    const view = await mount({ bigQuery: [saved(1, 'varia-alpha', 'EU'), saved(2, 'varia-beta', 'US')], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    await view.set('#connect-bq-project', 'varia-new')
    await view.set('#connect-bq-location', 'asia-east1')
    await view.click('Advanced')
    await view.set('#bq-max-bytes', '9')
    await act(async () => [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-beta'))!.click())
    await view.click("Don't Save")
    await view.click('Connection Properties')
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.set('#connect-name', 'Production')
    await view.click('Save')
    expect(view.library().map(({ options }) => [options.displayName, options.location, options.maximumBytesBilled])).toEqual([['Production', 'EU', cap], ['varia-beta', 'US', 2 * cap]])
  })

  it('saves to the entry Cancel names when several have its settings', async () => {
    const saved = (value: number, displayName: string): BigQueryConnectionProfile => ({ id: id(value), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName }, favorite: true, autoReconnect: 'inherit' })
    const view = await mount({ bigQuery: [saved(1, 'First'), saved(2, 'Second')], initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Second' } })
    await view.set('#connect-bq-location', 'EU')
    await view.click('Cancel')
    expect(document.body.querySelector('.sub-dialog')?.textContent).toContain('Save changes to Second?')
    await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(item => item.textContent === 'Save')!.click())
    expect(view.library().map(profile => [profile.options.displayName, profile.options.location])).toEqual([['First', undefined], ['Second', 'EU']])
  })

  it('asks before Cancel drops a name typed before its project, or a filled-in one cleared after it', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Alpha' }, favorite: true }
    for (const [name, first] of [['Mine', true], ['', false]] as const) {
      const view = await mount({ bigQuery: [saved], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
      if (first) await view.set('#connect-name', name)
      await view.set('#connect-bq-project', 'varia-alpha')
      expect(view.$<HTMLInputElement>('#connect-name')!.value).toBe(first ? name : 'Alpha')
      if (!first) await view.set('#connect-name', name)
      await view.click('Cancel')
      expect(document.body.querySelector('.sub-dialog')?.textContent).toContain('Save changes to Alpha?')
      expect(view.onClose).not.toHaveBeenCalled()
      await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(item => item.textContent === 'Cancel')!.click())
    }
  })

  it('forgets a label edited before Reset', async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Alpha' }, favorite: true }
    const view = await mount({ bigQuery: [saved] })
    await act(async () => view.host.querySelector<HTMLButtonElement>('.connection-choice')!.click())
    await view.set('#connect-name', 'Mine')
    await view.click('Reset')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(view.$<HTMLInputElement>('#connect-name')!.value).toBe('Alpha')
  })

  it('keeps naming the connection it was opened for while a Custom environment is still blank', async () => {
    const options: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }
    const view = await mount({ bigQuery: [{ id: id(1), options: { ...options, displayName: 'Alpha' }, favorite: true }], opened: { ...options, environment: 'Development' } })
    const name = () => view.$<HTMLInputElement>('#connect-name')!.value
    expect(name()).toBe('')
    // It shows its own labels, not those of the saved connection with its settings.
    await view.set('#connect-environment', 'custom')
    expect([view.$<HTMLSelectElement>('#connect-environment')!.value, name()]).toEqual(['custom', ''])
  })

  it("keeps a saved label with its project, and takes a Reconnect request's own", async () => {
    const saved = (value: number, project: string, displayName: string): BigQueryConnectionProfile => ({ id: id(value), options: { provider: 'bigquery', project, authentication: 'gcloud', displayName }, favorite: true, autoReconnect: 'inherit' })
    const view = await mount({ bigQuery: [saved(1, 'varia-alpha', 'Alpha'), saved(2, 'varia-beta', 'Beta'), { ...saved(3, 'varia-alpha', 'Alpha sales'), options: { ...saved(3, 'varia-alpha', 'Alpha sales').options, dataset: 'sales' } }], initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const name = () => view.$<HTMLInputElement>('#connect-name')!.value
    const names = () => view.library().map(profile => profile.options.displayName)
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.set('#connect-name', 'New alpha')
    // Closing asks about the entry the settings typed by hand name.
    await view.click('Cancel')
    expect(document.body.querySelector('.sub-dialog')?.textContent).toContain('Save changes to Alpha?')
    await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(item => item.textContent === 'Cancel')!.click())
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.querySelector('strong')?.textContent === 'Alpha')!
    await act(async () => row.click())
    await view.click("Don't Save")
    await view.set('#connect-name', 'New alpha')
    await view.click('Save')
    await view.set('#connect-bq-dataset', 'sales')
    expect(name()).toBe('Alpha sales')
    await view.click('Save')
    await view.set('#connect-bq-dataset', '')
    await view.set('#connect-bq-project', 'varia-beta')
    expect(name()).toBe('Beta')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(name()).toBe('New alpha')
    expect(names()).toEqual(['New alpha', 'Beta', 'Alpha sales'])
    // A Reconnect request is another connection's form, whatever was edited here for the same project.
    await view.set('#connect-name', 'Edited')
    await view.request({ seq: 1, kind: 'reconnect', reconnecting: id(90), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'On the server' } })
    await view.click("Don't Save")
    expect(name()).toBe('On the server')
    await view.set('#connect-bq-project', 'varia-beta')
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(name()).toBe('On the server')
  })

  it('has a line for what each list says, tall enough for all of it, and warns when one is refused or cannot load', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const row = (field: string) => view.$(field)!.closest('.property-row')!.nextElementSibling!
    const note = (field: string) => { const item = row(field).querySelector('.field-note')!; return [item.textContent, item.getAttribute('data-tone'), item.querySelector('[data-icon]')?.getAttribute('data-icon') === (item.getAttribute('data-tone') ?? 'warning')] }
    const room = (field: string) => [...row(field).querySelectorAll('.connect-note-space > [data-note]')].map(item => item.getAttribute('data-note'))
    const fields = ['#connect-bq-project', '#connect-bq-dataset']
    for (const field of fields) expect([row(field).className, note(field)]).toEqual(['property-row connect-note-row', ['', null, false]])
    await view.set('#connect-bq-project', 'BAD Project!')
    expect(note('#connect-bq-project')).toEqual(['Use only lowercase letters, digits and hyphens in the project ID.', 'error', true])
    expect(view.$('#connect-bq-project')!.getAttribute('aria-describedby')).toBe(row('#connect-bq-project').querySelector('.field-note')!.id)
    expect(room('#connect-bq-project')).toEqual(expect.arrayContaining([
      invalidProject, 'Use only lowercase letters, digits and hyphens in the project ID.',
      'Start the project ID with a letter and end with a letter or digit.', 'Enter a domain-scoped project ID like example.com:my-project-123.'
    ]))
    await view.set('#connect-bq-project', 'varia-alpha')
    view.api.bigQueryProjects.mockResolvedValueOnce({ ok: true, value: { projects: [] } })
    await view.click('Load Projects')
    expect(note('#connect-bq-project').slice(1)).toEqual([null, false])
    expect(room('#connect-bq-project')).toContain(note('#connect-bq-project')[0])
    view.api.bigQueryProjects.mockResolvedValueOnce({ ok: false, error: 'Access denied.' })
    await view.click('Load Projects')
    expect(note('#connect-bq-project')).toEqual(['Could not load projects: Access denied. You can type a project id.', 'warning', true])
    view.api.discoverDatabases.mockResolvedValueOnce({ ok: true, value: [] })
    await view.click('Load Datasets')
    expect(note('#connect-bq-dataset').slice(1)).toEqual([null, false])
    expect(room('#connect-bq-dataset')).toContain(note('#connect-bq-dataset')[0])
    view.api.discoverDatabases.mockResolvedValueOnce({ ok: false, error: 'Access denied.' })
    await view.click('Load Datasets')
    expect(note('#connect-bq-dataset')).toEqual(['Could not load datasets: Access denied. You can type a dataset name.', 'warning', true])
    view.api.discoverDatabases.mockRejectedValueOnce(new Error('The backend stopped.'))
    await view.click('Load Datasets')
    expect(note('#connect-bq-dataset')).toEqual(['Could not load datasets: The backend stopped. You can type a dataset name.', 'warning', true])
    // So are settings that cannot be asked with.
    const asked = view.api.discoverDatabases.mock.calls.length
    await view.set('#connect-bq-dataset', 'not a dataset!')
    await view.click('Load Datasets')
    expect(view.api.discoverDatabases).toHaveBeenCalledTimes(asked)
    expect([note('#connect-bq-dataset')[0] !== '', ...note('#connect-bq-dataset').slice(1)]).toEqual([true, 'warning', true])
    // The same failure where Browse lists the projects.
    view.api.bigQueryProjects.mockResolvedValueOnce({ ok: false, error: 'Access denied.' })
    await view.click('Browse')
    expect(view.host.querySelector('#connection-sources .field-note[data-tone="warning"]')?.textContent).toContain('Could not load projects')
    // It is read out once: by the form's line, or by Browse's own while the form shows something else.
    const readOut = () => [...view.host.querySelectorAll('[role="status"]')].filter(item => item.textContent?.startsWith('Could not load projects')).map(item => !!item.closest('#connection-sources'))
    expect(readOut()).toEqual([false])
    await view.set('#connect-bq-project', 'BAD Project!')
    expect(readOut()).toEqual([true])
    await view.set('#connect-bq-project', 'varia-alpha')
    expect(readOut()).toEqual([false])
    await view.click('Advanced')
    expect(readOut()).toEqual([true])
  })

  it('has room for the account line before it says who signs in, whichever credential does', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    const line = () => view.$('.bq-account')!, room = () => [...line().parentElement!.querySelectorAll('[data-note]')].map(item => item.getAttribute('data-note'))
    expect(line().parentElement!.className).toBe('connect-note-space')
    expect(room()).toEqual(['Checking the account…', 'Signed in to gcloud as firstname.lastname@example.com'])
    await view.set('#connect-bq-auth', 'serviceAccountKey')
    expect(room()).toContain(line().textContent)
    expect(room()).toContain('Checking the account…')
    expect(room().at(-1)).toMatch(/^Service account .+gserviceaccount\.com$/)
  })

  it("says why Save in the close prompt is refused once, under the field to correct", async () => {
    const saved: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, favorite: true }
    const view = await mount({ bigQuery: [saved], initial: saved.options })
    await view.click('Advanced')
    await view.set('#bq-max-bytes', '-5')
    const reason = view.$('#connect-advanced-error')!.textContent!
    await view.click('Connection Properties')
    await view.click('Cancel')
    await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(item => item.textContent === 'Save')!.click())
    expect(view.api.saveConnectionProfile).not.toHaveBeenCalled()
    expect(reason).not.toBe('')
    expect(view.text().split(reason)).toHaveLength(2)
    // Its field is there to correct.
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('bq-max-bytes'))
  })

  it('asks before closing a new BigQuery connection that was filled in and never saved', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    await view.set('#connect-bq-project', 'varia-alpha')
    await view.click('Cancel')
    expect(view.text()).toContain('Save varia-alpha to History?')
    expect(view.onClose).not.toHaveBeenCalled()
    await view.click("Don't Save")
    expect(view.onClose).toHaveBeenCalled()
  })

  it('keeps Reconnect on startup per type across a switch, Reset and Undo', async () => {
    const profile: BigQueryConnectionProfile = { id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z', autoReconnect: 'off' }
    const view = await mount({ bigQuery: [profile], sqlLastConnected: '2026-11-11T10:00:00.000Z' })
    expect(view.serverType()).toBe('sqlserver')
    await view.set('#connect-auto-reconnect', 'on')
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-alpha'))!
    await act(async () => row.click())
    expect(view.$<HTMLSelectElement>('#connect-auto-reconnect')!.value).toBe('off')
    // Reset clears the shown type's value only.
    await view.click('Reset')
    expect(view.$<HTMLSelectElement>('#connect-auto-reconnect')!.value).toBe('inherit')
    await view.setServerType('sqlserver')
    expect(view.$<HTMLSelectElement>('#connect-auto-reconnect')!.value).toBe('on')
    // An edit makes SQL Server the type to go back to.
    await view.set('#connect-server', 'sql02.example')
    await view.setServerType('bigquery')
    await view.click('Undo')
    expect([view.serverType(), view.$<HTMLSelectElement>('#connect-auto-reconnect')!.value]).toEqual(['sqlserver', 'on'])
    // Changed for a saved BigQuery connection, it stays as changed, for Connect and Save alike.
    await act(async () => row.click())
    await view.set('#connect-auto-reconnect', 'on')
    expect(view.$<HTMLSelectElement>('#connect-auto-reconnect')!.value).toBe('on')
    await view.click('Connect')
    expect(view.connect.mock.calls.at(-1)![1]).toMatchObject({ autoReconnect: 'on' })
    await view.click('Save')
    expect(view.api.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: profile.id, autoReconnect: 'on' }))
  })

  it('asks about unsaved edits in the type not shown before closing, showing that type', async () => {
    const view = await mount()
    await view.set('#connect-server', 'sql02.example')
    await view.setServerType('bigquery')
    await view.click('Cancel')
    expect(view.text()).toContain('Save sql02.example to History?')
    expect(view.serverType()).toBe('sqlserver')
    expect(view.onClose).not.toHaveBeenCalled()
    await view.click("Don't Save")
    expect(view.onClose).toHaveBeenCalledTimes(1)
  })

  it('disables Connect when BigQuery Advanced validation fails and re-enables once fixed', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.click('Advanced')
    await view.set('#bq-max-bytes', '-5')
    expect(view.button('Connect').disabled).toBe(true)
    expect(view.button('Save').disabled).toBe(true)
    // Each button it turns off says why.
    const reason = view.$('#connect-advanced-error')!.textContent
    for (const label of ['Connect', 'Save', 'Test Connection', 'Add Favorite']) expect([view.button(label).disabled, view.button(label).title, view.button(label).getAttribute('aria-describedby')]).toEqual([true, reason, 'connect-advanced-error'])
    await view.set('#bq-max-bytes', '100')
    expect(view.button('Connect').disabled).toBe(false)
  })

  it('keeps BigQuery Advanced validation errors and invalid drafts across tab switches instead of connecting with a prefix', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.click('Advanced')
    // Typing a valid prefix followed by an invalid suffix must keep Connect disabled even after switching tabs.
    await view.set('#bq-impersonate', 'svc@proj.iam')
    await view.set('#bq-impersonate', 'svc@proj.iam.')
    expect(view.button('Connect').disabled).toBe(true)
    // Said once, in the error color right under the field, which points at it.
    const alerts = [...view.host.querySelectorAll('[role="alert"]')].filter(alert => alert.textContent)
    expect(alerts.map(alert => [alert.id, !!alert.closest('.connect-outcome')])).toEqual([['connect-advanced-error', false]])
    expect([alerts[0].getAttribute('data-tone'), alerts[0].closest('.property-row')!.previousElementSibling!.contains(view.$('#bq-impersonate'))]).toEqual(['error', true])
    expect(view.$('#bq-impersonate')!.getAttribute('aria-describedby')).toBe('connect-advanced-error')
    // Each field has its own; the buttons name the first.
    await view.set('#bq-max-bytes', 'abc')
    expect([...view.host.querySelectorAll('.connect-advanced-panel [role="alert"]')].map(alert => [alert.id, alert.closest('.property-row')!.previousElementSibling!.querySelector('input')!.id])).toEqual([['connect-advanced-error', 'bq-max-bytes'], ['bq-impersonate-note', 'bq-impersonate']])
    await view.set('#bq-max-bytes', '')
    await view.click('Connection Properties')
    // Another tab has no field to show it under.
    expect(view.$('#connect-advanced-error')!.closest('.connect-outcome')).not.toBeNull()
    expect(view.button('Connect').disabled).toBe(true)
    expect(view.button('Save').disabled).toBe(true)
    expect(view.button('Test Connection').disabled).toBe(true)
    expect(view.host.querySelector('.connect-outcome')?.textContent).toContain('service account as its email address')
    await view.click('Advanced (1 set)')
    expect(view.$<HTMLInputElement>('#bq-impersonate')!.value).toBe('svc@proj.iam.')
    await view.set('#bq-impersonate', 'svc@proj.iam.gserviceaccount.com')
    expect(view.button('Connect').disabled).toBe(false)
  })

  it.each([
    { amount: '12.25', bytes: 12_845_056 },
    { amount: '0.25', bytes: 262_144 },
    { amount: '0.00000095367431640625', bytes: 1 },
    { amount: '8589934591.99999904632568359375', bytes: Number.MAX_SAFE_INTEGER }
  ])('shows the exact $amount MiB cap on reselect and resaves the same bytes without edits', async ({ amount, bytes }) => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.click('Advanced')
    await view.set('.bq-unit', 'MiB')
    await view.set('#bq-max-bytes', amount)
    await view.click('Save')
    const saved = view.api.saveConnectionProfile
    expect(saved.mock.calls[0]?.[0].options).toMatchObject({ project: 'varia-alpha', maximumBytesBilled: bytes })

    // Clear the in-progress draft so the amount comes from the saved byte count.
    await view.click('Reset Form')
    await act(async () => view.$<HTMLButtonElement>('.connection-choice')!.click())
    await view.click('Advanced (1 set)')
    const field = view.$<HTMLInputElement>('#bq-max-bytes')!
    expect.soft(field.value).toBe(amount)
    expect(field.title).toBe(bytes === 1 ? '1 byte' : `${bytes.toLocaleString('en-US')} bytes`)
    expect.soft(field.maxLength).toBeGreaterThanOrEqual(amount.length)
    expect(view.$<HTMLSelectElement>('.bq-unit')!.value).toBe('MiB')
    await view.click('Save')
    expect(saved).toHaveBeenCalledTimes(2)
    expect(saved.mock.calls[1]?.[0]).toMatchObject({
      id: view.library()[0]!.id, options: { project: 'varia-alpha', maximumBytesBilled: bytes }
    })
  })

  it('does not rewrite Maximum bytes billed amount or unit while typing', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })
    await view.click('Advanced')
    await view.set('#bq-max-bytes', '1024')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('1024')
    expect(view.$<HTMLSelectElement>('.bq-unit')!.value).toBe('GiB')
    await view.set('#bq-max-bytes', '0.5')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('0.5')
    expect(view.$<HTMLSelectElement>('.bq-unit')!.value).toBe('GiB')
    await view.set('#bq-max-bytes', '1.3')
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('1.3')
    expect(view.$<HTMLSelectElement>('.bq-unit')!.value).toBe('GiB')
  })

  it("shows the saved entry's own Prompt Above threshold for a live connection's settings, and names one only when changed", async () => {
    const options = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as const
    const profile: BigQueryConnectionProfile = { id: id(3), options: { ...options, costThreshold: 50 }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' }
    // Opened on a live connection's settings, which never carry the threshold: the field shows the saved entry's.
    const view = await mount({ initial: options, bigQuery: [profile] })
    await view.click('Advanced (1 set)')
    const field = () => view.$<HTMLInputElement>('#bq-cost-threshold')!
    expect(field().value).toBe('50')
    expect(field().placeholder).toBe('Options default (10 GiB)')
    // Left as it shows, Connect names none, so the saved one stands.
    await view.click('Connect')
    expect(view.connect.mock.calls.at(-1)![0]).not.toHaveProperty('costThreshold')
    // Out of range: an alert, and nothing named.
    await view.set('#bq-cost-threshold', '0')
    expect(view.text()).toContain('Enter Prompt Above as a whole number of GiB')
    expect([field().getAttribute('aria-invalid'), field().getAttribute('aria-describedby')]).toEqual(['true', 'connect-advanced-error'])
    await view.set('#bq-cost-threshold', '20')
    expect(view.text()).not.toContain('Enter Prompt Above')
    await view.click('Connect')
    expect(view.connect.mock.calls.at(-1)![0]).toMatchObject({ costThreshold: 20 })
    // Emptied: back to the Options threshold (0 clears the saved one).
    await view.set('#bq-cost-threshold', '')
    expect(view.button('Advanced').textContent).not.toContain('set')
    await view.click('Connect')
    expect(view.connect.mock.calls.at(-1)![0]).toMatchObject({ costThreshold: 0 })
  })

  it('does not ask on Cancel when Prompt Above is typed back to the saved threshold', async () => {
    const alpha = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as const
    const profiles: BigQueryConnectionProfile[] = [
      { id: id(4), options: { ...alpha, costThreshold: 50 }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' },
      { id: id(5), options: { ...alpha, project: 'varia-beta', costThreshold: 100 }, favorite: false, lastConnected: '2026-11-09T10:00:00.000Z' }
    ]
    const view = await mount({ initial: alpha, bigQuery: profiles })
    await view.click('Advanced (1 set)')
    // Typed back to the saved value: no change, so closing does not ask.
    await view.set('#bq-cost-threshold', '5')
    await view.set('#bq-cost-threshold', '50')
    await view.click('Cancel')
    expect(view.onClose).toHaveBeenCalled()
  })
  it('sends what Prompt Above shows after the settings change to another entry with its own saved threshold', async () => {
    const alpha = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as const
    const profiles: BigQueryConnectionProfile[] = [
      { id: id(4), options: { ...alpha, costThreshold: 50 }, favorite: false, lastConnected: '2026-11-10T10:00:00.000Z' },
      { id: id(5), options: { ...alpha, project: 'varia-beta', costThreshold: 100 }, favorite: false, lastConnected: '2026-11-09T10:00:00.000Z' }
    ]
    const second = await mount({ initial: alpha, bigQuery: profiles })
    await second.click('Advanced (1 set)')
    await second.set('#bq-cost-threshold', '5')
    await second.set('#bq-cost-threshold', '50')
    // Now the settings become varia-beta's (saved 100): the field still shows 50, and Connect sends 50, not nothing.
    await second.click('Connection Properties')
    await second.set('#connect-bq-project', 'varia-beta')
    await second.click('Advanced (1 set)')
    expect(second.$<HTMLInputElement>('#bq-cost-threshold')!.value).toBe('50')
    await second.click('Connect')
    expect(second.connect.mock.calls.at(-1)![0]).toMatchObject({ project: 'varia-beta', costThreshold: 50 })
  })
  it("resets BigQuery cost prompt back to asking when Advanced's Reset runs on a saved Don't ask again entry", async () => {
    const profile: BigQueryConnectionProfile = {
      id: id(2),
      options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', costPrompt: false, maximumBytesBilled: 50 * 2 ** 30, costThreshold: 40 },
      favorite: false, lastConnected: '2026-11-10T10:00:00.000Z'
    }
    const view = await mount({ bigQuery: [profile] })
    const connectedWith = vi.spyOn(view.bigQueryCost as unknown as { connectedWith: (options: unknown, saved?: boolean) => void }, 'connectedWith')
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('.connection-choice')].find(value => value.textContent?.includes('varia-alpha'))!
    await act(async () => row.click())
    await view.click('Advanced (3 set)')
    expect(view.$<HTMLInputElement>('#bq-cost-threshold')!.value).toBe('40')
    const box = () => [...view.host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.parentElement?.textContent?.includes('cost threshold'))!
    expect(box().checked).toBe(false)
    const reset = () => view.$<HTMLButtonElement>('.connect-advanced-toolbar button')!
    expect(reset().textContent).toBe('Reset')
    reset().focus()
    await act(async () => reset().click())
    expect(box().checked).toBe(true)
    // With nothing left to reset the button is off, and the keyboard is still in the dialog.
    expect(reset().disabled).toBe(true)
    expect(view.host.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true)
    expect(view.$<HTMLInputElement>('#bq-max-bytes')!.value).toBe('')
    expect(view.$<HTMLInputElement>('#bq-cost-threshold')!.value).toBe('')
    await view.click('Save')
    expect(view.api.saveConnectionProfile).toHaveBeenLastCalledWith(expect.objectContaining({ options: expect.objectContaining({ costPrompt: true, costThreshold: 0 }) }))
    // A live connection with these settings follows what Save named at once.
    expect(connectedWith).toHaveBeenLastCalledWith(expect.objectContaining({ costPrompt: true, costThreshold: 0 }), true)
  })
  it("offers BigQuery Advanced's Reset when the prompt box is all that is set", async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }, bigQuery: [{ id: id(2), options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', costPrompt: false }, favorite: false }] })
    await view.click('Advanced (1 set)')
    const reset = () => view.$<HTMLButtonElement>('.connect-advanced-toolbar button')!
    expect(reset().disabled).toBe(false)
    await act(async () => reset().click())
    expect(reset().disabled).toBe(true)
  })
  it("offers BigQuery Advanced's Reset only once something is set, and keeps each note under its field", async () => {
    const view = await mount({ bigQuery: [] })
    await view.click('BigQuery')
    await view.click('Advanced')
    const reset = () => view.$<HTMLButtonElement>('.connect-advanced-toolbar button')!
    expect(reset().disabled).toBe(true)
    await view.set('#bq-cost-threshold', '5')
    expect(reset().disabled).toBe(false)
    await view.set('#bq-cost-threshold', '')
    expect(reset().disabled).toBe(true)
    // A note is a row of the grid like the field above it, starting at the fields' edge.
    const notes = [...view.host.querySelectorAll('.connect-advanced-toolbar ~ * .field-note')]
    expect(notes.length).toBeGreaterThan(2)
    expect(notes.filter(note => !note.closest('.connect-note-row')).map(note => note.textContent)).toEqual([])
  })
  it('focuses #connect-bq-project directly without jumping from #connect-server when fresh dialog loads BigQuery as last used (H30)', async () => {
    const recentBq: BigQueryConnectionProfile = {
      id: id(20),
      options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' },
      favorite: false, lastConnected: '2026-11-12T10:00:00.000Z'
    }
    const view = await mount({ bigQuery: [recentBq], sqlLastConnected: '2026-11-10T10:00:00.000Z' })
    expect(view.$('#connect-bq-project')).not.toBeNull()
    expect(document.activeElement).toBe(view.$('#connect-bq-project'))
  })
  it('trims Browse filters and shows explicit empty states when filter excludes all projects or servers (M9)', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    await view.click('Browse')
    // Wait for projects to populate via Refresh.
    await view.click('Refresh')
    expect(view.host.querySelectorAll('.discovered-server').length).toBeGreaterThan(0)
    // Leading/trailing whitespace is trimmed when filtering BigQuery projects.
    await view.set('.connection-filter input', '  varia-alpha  ')
    const matchedProjects = [...view.host.querySelectorAll<HTMLButtonElement>('.discovered-server')].map(el => el.textContent)
    expect(matchedProjects).toHaveLength(1)
    expect(matchedProjects[0]).toContain('varia-alpha')
    // Non-matching filter renders explicit empty state instead of blank space.
    await view.set('.connection-filter input', '   no-such-project   ')
    expect(view.host.querySelectorAll('.discovered-server')).toHaveLength(0)
    expect(view.host.querySelector('.connection-empty')?.textContent).toBe('No matching projects.')

    // SQL Server Browse: trims filter and shows "No matching servers." when all discovered servers are filtered out.
    const discover = vi.fn(async () => ({
      ok: true as const,
      value: { servers: [{ server: 'SQL-LOCAL-01', version: '16.0', scope: 'local' as const }, { server: 'SQL-DEV-02', version: '16.0', scope: 'local' as const }] }
    }))
    ;(window.varia as unknown as { discoverServers: typeof discover }).discoverServers = discover
    await view.click('SQL Server')
    await view.set('.connection-filter input', '')
    await view.click('Refresh')
    expect(discover).toHaveBeenCalled()
    await view.set('.connection-filter input', '  sql-local  ')
    expect(view.host.querySelectorAll('.discovered-server')).toHaveLength(1)
    await view.set('.connection-filter input', '  no-such-server  ')
    expect(view.host.querySelectorAll('.discovered-server')).toHaveLength(0)
    expect(view.host.querySelector('.connection-empty')?.textContent).toBe('No matching servers.')
  })

  it('omits misleading live-apply copy on BigQuery Advanced and reports singular project count (UI-154, UI-255)', async () => {
    const view = await mount({ initial: { provider: 'bigquery', project: '', authentication: 'gcloud' } })
    view.api.bigQueryProjects.mockResolvedValueOnce({ ok: true, value: { projects: [{ id: 'varia-one', friendlyName: 'One' }] } })
    await view.click('Load Projects')
    await vi.waitFor(() => expect(view.$('#connect-bq-project-note')?.textContent).toBe('1 project loaded.'))
    await view.click('Advanced')
    expect(view.text()).not.toContain('Changes apply live')
    expect(view.$<HTMLButtonElement>('.connect-advanced-toolbar button')!.disabled).toBe(true)
  })
})
