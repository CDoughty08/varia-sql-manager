import { describe, expect, it } from 'vitest'
import {
  bigQueryDefaults, bigQueryFormOptions, bigQueryReady, bigQueryRowDetail, bigQueryRowText, joinBytes, lastServerType, maxListedProjects, mergeProjects,
  projectError, serverOf, splitBytes, switchServerType, undoServerType, withAuthentication, advancedCostPrompt, bigQueryFormShape, savedCostPrompt, withoutCostPreferences,
  advancedCostThreshold, parseCostThreshold, savedCostThreshold, shownCostThreshold } from '../src/renderer/src/bigquery-connect-form'
import { bigQueryAdvancedSummary, bigQueryAdvancedValidationError, bigQueryAdvancedDraftFrom, accountText } from '../src/renderer/src/BigQueryConnectFields'

const keyFile = '6f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f'

describe('Connect dialog: Server type', () => {
  it('switches type remembering the one Undo returns to, and Undo forgets it', () => {
    const start = { type: 'sqlserver' as const }
    expect(switchServerType(start, 'sqlserver')).toBe(start)
    const switched = switchServerType(start, 'bigquery')
    expect(switched).toEqual({ type: 'bigquery', previous: 'sqlserver' })
    expect(undoServerType(switched)).toEqual({ type: 'sqlserver' })
    // Nothing to undo: the state stays as it is.
    expect(undoServerType(start)).toBe(start)
    // A switch back is a switch of its own, which Undo reverses in turn.
    expect(undoServerType(switchServerType(switched, 'sqlserver'))).toEqual({ type: 'bigquery' })
  })
  it('opens with the type of the connection used last, SQL Server when there is none', () => {
    expect(lastServerType([], [])).toBe('sqlserver')
    expect(lastServerType([{ lastConnected: '2026-11-01T10:00:00.000Z' }], [{ lastConnected: '2026-11-02T10:00:00.000Z' }])).toBe('bigquery')
    expect(lastServerType([{ lastConnected: '2026-11-03T10:00:00.000Z' }], [{ lastConnected: '2026-11-02T10:00:00.000Z' }, {}])).toBe('sqlserver')
    // Saved but never connected is not "used".
    expect(lastServerType([], [{}])).toBe('sqlserver')
  })
})

describe('Connect dialog: BigQuery fields', () => {
  it('forgets the key file when the authentication changes, and needs one for the file modes', () => {
    const form = { ...bigQueryDefaults(), project: 'varia-alpha' }
    expect(bigQueryReady(form)).toBe(true)
    const keyed = { ...withAuthentication(form, 'serviceAccountKey') }
    expect(bigQueryReady(keyed)).toBe(false)
    expect(bigQueryReady({ ...keyed, keyFile })).toBe(true)
    expect(withAuthentication({ ...keyed, keyFile }, 'externalAccount')).not.toHaveProperty('keyFile')
    expect(withAuthentication({ ...keyed, keyFile }, 'serviceAccountKey')).toHaveProperty('keyFile', keyFile)
  })
  it('checks the project id as BigQuery spells one', () => {
    expect(projectError('')).toBe('Enter a Google Cloud project ID to connect.')
    expect(projectError('varia-alpha')).toBeUndefined()
    expect(projectError('example.com:varia-alpha')).toBeUndefined()
    expect(projectError('bad')).toBe('Enter a Google Cloud project ID like my-project-123 (6 to 30 characters).')
    expect(projectError('Varia Alpha')).toBe('Use only lowercase letters, digits and hyphens in the project ID.')
    for (const invalid of ['1sales', 'sales-']) expect(projectError(invalid)).toBe('Start the project ID with a letter and end with a letter or digit.')
    expect(projectError('example.com:bad')).toBe('Enter a domain-scoped project ID like example.com:my-project-123.')
    expect(bigQueryReady({ ...bigQueryDefaults(), project: 'no' })).toBe(false)
  })
  it('sends the form trimmed, leaving empty fields out, and refuses what the schema refuses', () => {
    expect(bigQueryFormOptions({ provider: 'bigquery', project: ' varia-alpha ', authentication: 'gcloud', location: '', dataset: ' sales ', impersonateServiceAccount: ' ', displayName: ' ', keyFile }))
      .toEqual({ provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', dataset: 'sales' })
    expect(bigQueryFormOptions({ provider: 'bigquery', project: 'varia-alpha', authentication: 'serviceAccountKey', keyFile, location: 'EU', maximumBytesBilled: 1024, environment: 'Production', color: '#112233' }))
      .toEqual({ provider: 'bigquery', project: 'varia-alpha', authentication: 'serviceAccountKey', keyFile, location: 'EU', maximumBytesBilled: 1024, environment: 'Production', color: '#112233' })
    expect(() => bigQueryFormOptions({ provider: 'bigquery', project: 'varia-alpha', authentication: 'serviceAccountKey' })).toThrow('This authentication needs a key file.')
    expect(() => bigQueryFormOptions({ provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', dataset: 'sales-2024' })).toThrow('letters, numbers and underscores')
  })
  it('lists each project once across pages, sorted, up to the cap', () => {
    const merged = mergeProjects([{ id: 'varia-beta' }], [{ id: 'varia-alpha', friendlyName: 'Alpha' }, { id: 'varia-beta', friendlyName: 'Later spelling' }])
    expect(merged).toEqual([{ id: 'varia-alpha', friendlyName: 'Alpha' }, { id: 'varia-beta' }])
    const many = Array.from({ length: maxListedProjects + 5 }, (_, index) => ({ id: `varia-${String(index).padStart(6, '0')}` }))
    expect(mergeProjects([], many)).toHaveLength(maxListedProjects)
  })
  it.each([
    [1, '0.00000095367431640625'],
    [1000, '0.00095367431640625'],
    [262144, '0.25'],
    [2 ** 20 - 1, '0.99999904632568359375'],
    [2 ** 20 + 1, '1.00000095367431640625'],
    [12845056, '12.25'],
    [Number.MAX_SAFE_INTEGER, '8589934591.99999904632568359375']
  ] as const)('displays %i bytes exactly and accepts the displayed MiB again', (bytes, amount) => {
    const shown = splitBytes(bytes)
    expect(shown).toEqual({ amount, unit: 'MiB' })
    expect(joinBytes(shown.amount, shown.unit)).toEqual({ ok: true, bytes })
  })

  it('shows Maximum bytes billed in the largest whole binary unit and reads it back', () => {
    expect(splitBytes(undefined)).toEqual({ amount: '', unit: 'GiB' })
    expect(splitBytes(500 * 2 ** 30)).toEqual({ amount: '500', unit: 'GiB' })
    expect(splitBytes(2 * 2 ** 40)).toEqual({ amount: '2', unit: 'TiB' })
    expect(splitBytes(3 * 2 ** 20)).toEqual({ amount: '3', unit: 'MiB' })
    expect(joinBytes('', 'GiB')).toEqual({ ok: true })
    expect(joinBytes('1.5', 'GiB')).toEqual({ ok: true, bytes: 1.5 * 2 ** 30 })
    expect(joinBytes('ten', 'GiB').ok).toBe(false)
    expect(joinBytes('0', 'MiB').ok).toBe(false)
    expect(joinBytes('99999999999', 'TiB').ok).toBe(false)
  })
  it('describes a saved BigQuery entry by engine, dataset and sign-in, with the key file by name only', () => {
    const profile = { options: { provider: 'bigquery' as const, project: 'varia-alpha', dataset: 'sales', authentication: 'serviceAccountKey' as const, keyFile }, keyFileName: 'reader.json' }
    expect(bigQueryRowDetail(profile)).toBe('BigQuery · sales · Service account key file (reader.json)')
    expect(bigQueryRowDetail({ options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } })).toBe('BigQuery · <no default dataset> · gcloud credentials (ADC)')
    expect(bigQueryRowText(profile)).toContain('reader.json')
    expect(bigQueryRowText({ options: { ...profile.options, environment: 'Production' } })).toMatch(/Production.*PROD.*BigQuery/)
    expect(bigQueryRowText({ options: { ...profile.options, environment: 'Development' } })).toMatch(/Development.*DEV.*BigQuery/)
    expect(bigQueryRowText({ options: { ...profile.options, environment: 'QA-East' } })).toContain('QA-East')
    expect(serverOf(profile.options)).toBe('varia-alpha')
    expect(serverOf({ server: 'sql01', database: '', authentication: 'windows', trustServerCertificate: false })).toBe('sql01')
  })
  it('summarises Advanced and the account line', () => {
    expect(bigQueryAdvancedSummary({ ...bigQueryDefaults(), project: 'varia-alpha' })).toBe('')
    expect(bigQueryAdvancedSummary({ ...bigQueryDefaults(), project: 'varia-alpha', maximumBytesBilled: 1, impersonateServiceAccount: 'etl@varia-alpha.iam.gserviceaccount.com' })).toBe('2 properties set')
    // Don't ask again counts as a property set; the prompt left on (or turned back on) does not.
    expect(bigQueryAdvancedSummary({ ...bigQueryDefaults(), project: 'varia-alpha', costPrompt: false })).toBe('1 property set')
    expect(bigQueryAdvancedSummary({ ...bigQueryDefaults(), project: 'varia-alpha', costPrompt: true })).toBe('')
    // The form sends the choice when it names one, so Connect keeps or clears the saved entry's.
    expect(bigQueryFormOptions({ provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', costPrompt: false })).toMatchObject({ costPrompt: false })
    expect(bigQueryFormOptions({ provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' })).not.toHaveProperty('costPrompt')
  })
  it("shows the saved entry's cost-prompt choice and names one only when Advanced Properties changes it", () => {
    const form = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as const
    // The dialog's form never starts with a choice: a remembered true from an earlier connect cannot undo a later opt-out.
    expect(withoutCostPreferences({ ...form, costPrompt: true, costThreshold: 50 })).toEqual(form)
    const entries = [{ options: { ...form, dataset: 'other' } }, { options: { ...form, costPrompt: false as const } }]
    expect(savedCostPrompt(entries, form)).toBe(false)
    expect(savedCostPrompt(entries, { ...form, project: 'varia-beta' })).toBeUndefined()
    // Saved off, the box shows off: ticking it names true (turns the prompt back on); OK unchanged names nothing.
    expect(advancedCostPrompt(form, false, true)).toBe(true)
    expect(advancedCostPrompt(form, false, false)).toBeUndefined()
    // Saved on: unticking names false; left ticked names nothing, so the saved entry's choice stands.
    expect(advancedCostPrompt(form, undefined, false)).toBe(false)
    expect(advancedCostPrompt(form, undefined, true)).toBeUndefined()
    // A change made earlier in this dialog stays when OK leaves the box as it shows.
    expect(advancedCostPrompt({ ...form, costPrompt: true }, false, true)).toBe(true)
  })
  it("shows the saved entry's own threshold and names one only when Prompt above changes it", () => {
    const form = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as const
    // Entries with the same settings share it; another dataset is another connection.
    const entries = [{ options: { ...form, dataset: 'other', costThreshold: 7 } }, { options: { ...form, costThreshold: 50 } }]
    expect(savedCostThreshold(entries, form)).toBe(50)
    expect(savedCostThreshold(entries, { ...form, dataset: '' })).toBe(50)
    expect(savedCostThreshold(entries, { ...form, project: 'varia-beta' })).toBeUndefined()
    // The field shows the form's when it names one (0: Options', empty), else the saved one.
    expect(shownCostThreshold(form, 50)).toBe(50)
    expect(shownCostThreshold({ ...form, costThreshold: 20 }, 50)).toBe(20)
    expect(shownCostThreshold({ ...form, costThreshold: 0 }, 50)).toBeUndefined()
    // Typed: the field names what it shows, and empty names 0 (Options').
    expect(advancedCostThreshold(20)).toBe(20)
    expect(advancedCostThreshold(undefined)).toBe(0)
    // Whole GiB, 1 to 1,048,576, as the Options threshold.
    expect(parseCostThreshold('')).toEqual({ ok: true })
    expect(parseCostThreshold(' 25 ')).toEqual({ ok: true, value: 25 })
    expect(parseCostThreshold('1048576')).toEqual({ ok: true, value: 1_048_576 })
    expect(parseCostThreshold('1,048,576')).toEqual({ ok: true, value: 1_048_576 })
    for (const bad of ['0', '1048577', '1.5', '-3', '10 GiB', '99999999']) expect(parseCostThreshold(bad).ok, bad).toBe(false)
    expect(bigQueryAdvancedValidationError({ ...bigQueryAdvancedDraftFrom({}), threshold: '0' })).toContain('Prompt Above')
    expect(bigQueryAdvancedValidationError({ ...bigQueryAdvancedDraftFrom({}), threshold: '12' })).toBe('')
    expect(bigQueryAdvancedValidationError(bigQueryAdvancedDraftFrom({}))).toBe('')
    // The form sends one it names, so Connect and Save keep it, and 0 clears the saved one.
    expect(bigQueryFormOptions({ ...form, costThreshold: 20 })).toMatchObject({ costThreshold: 20 })
    expect(bigQueryFormOptions({ ...form, costThreshold: 0 })).toMatchObject({ costThreshold: 0 })
    expect(bigQueryFormOptions(form)).not.toHaveProperty('costThreshold')
    expect(bigQueryAdvancedSummary({ ...form, costThreshold: 20 })).toBe('1 property set')
    expect(bigQueryAdvancedSummary({ ...form, costThreshold: 0 })).toBe('')
    // Compared as it shows: naming the saved value, or nothing, is no change; another value or clearing it is.
    const saved = { ...form, costThreshold: 50 }
    expect(bigQueryFormShape(form, 'inherit', undefined, 50)).toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, costThreshold: 50 }, 'inherit')).toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, costThreshold: 20 }, 'inherit')).not.toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, costThreshold: 0 }, 'inherit')).not.toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, costThreshold: 0 }, 'inherit')).toBe(bigQueryFormShape(form, 'inherit'))
  })
  it('compares the form with the saved entry by value, the cost-prompt choice as it shows', () => {
    const saved = { provider: 'bigquery', project: 'varia-alpha', costPrompt: false, authentication: 'gcloud', displayName: 'Sales' } as const
    // Ticked and unticked again in Advanced Properties: the form names false at the end, the saved entry earlier.
    const form = { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', displayName: 'Sales', costPrompt: false } as const
    expect(bigQueryFormShape(form, 'inherit')).toBe(bigQueryFormShape(saved, 'inherit'))
    // The form naming none shows the saved choice.
    const { costPrompt: _costPrompt, ...unnamed } = form
    expect(bigQueryFormShape(unnamed, 'inherit', false)).toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, costPrompt: true }, 'inherit')).not.toBe(bigQueryFormShape(saved, 'inherit'))
    expect(bigQueryFormShape({ ...form, displayName: 'Other' }, 'inherit')).not.toBe(bigQueryFormShape(saved, 'inherit'))
    // Default dataset typed into and cleared again is no change, as the dialog compares it: the form names no choice and
    // shows the saved entry's.
    const cleared = { ...unnamed, dataset: '' }
    expect(savedCostPrompt([{ options: saved }], cleared)).toBe(false)
    expect(bigQueryFormShape(cleared, 'inherit', savedCostPrompt([{ options: saved }], cleared))).toBe(bigQueryFormShape(saved, 'inherit'))
    expect(savedCostPrompt([{ options: saved }], { ...unnamed, dataset: '  ' })).toBe(false)
    // A Custom environment still blank is no other connection.
    expect(savedCostPrompt([{ options: saved }], { ...cleared, environment: ' ' })).toBe(false)
    expect(accountText({ kind: 'user', account: 'ada@example.com' })).toBe('Signed in to gcloud as ada@example.com')
    expect(accountText({ kind: 'serviceAccount', account: 'reader@varia-alpha.iam.gserviceaccount.com', impersonated: 'etl@varia-alpha.iam.gserviceaccount.com' }))
      .toBe('Service account reader@varia-alpha.iam.gserviceaccount.com, acting as etl@varia-alpha.iam.gserviceaccount.com')
  })
})
