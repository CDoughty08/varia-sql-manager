import { describe, expect, it, vi } from 'vitest'
import { ssisSavePackageVariablesSchema, type SsisPackageVariablesSnapshot, type SsisProjectParamSaveItem, type SsisProjectParamsSnapshot, type SsisVariableSaveItem } from '../src/shared/ssis-studio/expressions'
import { ProjectParamsSessionStore } from '../src/renderer/src/ssis-studio/params/ProjectParamsSessionStore'
import { stalePreviews } from '../src/renderer/src/ssis-studio/variables/variable-previews'
import { VariablesSessionStore } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'

/** Holds each save until the test answers it, and answers as the backend does: with what was sent, and ids for what had none. */
function heldSaves<Input, Snapshot>(answer: (input: Input, count: number) => Snapshot) {
  const sent: Input[] = [], waiting: (() => void)[] = [], dirty: { revision?: number }[] = []
  return {
    sent,
    dirty: () => dirty.length > 0,
    save: (input: Input) => new Promise<Snapshot>(resolve => { sent.push(input); waiting.push(() => resolve(answer(input, sent.length))) }),
    answer: async () => { waiting.shift()!(); await new Promise(resolve => setImmediate(resolve)) },
    host: {
      registerDirtyDocument: (doc: { revision?: number }) => { dirty.push(doc); return { dispose: () => { if (dirty.includes(doc)) dirty.splice(dirty.indexOf(doc), 1) } } },
      markDocumentClean: () => { dirty.length = 0 }
    }
  }
}

function variables(more: { readonly refuseEdit?: () => boolean } = {}) {
  const view = (item: SsisVariableSaveItem, id: string) => ({
    ...item, id, dtsId: id, scopeName: item.scopeId, scopeKind: 'package' as const, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)', value: item.value ?? '', hasValue: true, evaluatedPreview: `saved ${item.value}`, evaluationError: null
  })
  const item = (name: string): SsisVariableSaveItem => ({ scopeId: 'Package', namespace: 'User', name, dataType: 8, value: name, sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' })
  const snapshot = (items: SsisPackageVariablesSnapshot['variables'], fileSha256: string): SsisPackageVariablesSnapshot => ({
    packageName: 'Load', protectionLevel: 'DontSaveSensitive', scopes: [{ id: 'Package', name: 'Package', kind: 'package', path: 'Package' }], variables: items, systemVariables: [], projectParameters: [], packageParameters: [], fileSha256
  })
  const saves = heldSaves((input: { variables: readonly SsisVariableSaveItem[]; baseSha256?: string }, count) =>
    snapshot(input.variables.map(({ previous: _previous, ...v }) => view(v as SsisVariableSaveItem, v.dtsId ?? `{NEW-${v.name}}`)), `sha-${count}`))
  const store = new VariablesSessionStore({
    ...saves.host, ...more, saveVariables: saves.save,
    loadVariables: async () => snapshot([view(item('First'), '{1}'), view(item('Second'), '{2}'), view(item('Third'), '{3}')], 'sha-0')
  })
  return { saves, store, load: () => store.load(undefined, 'p', 'Load.dtsx'), session: () => store.get('p')! }
}

function parameters() {
  const saves = heldSaves((input: { parameters: readonly SsisProjectParamSaveItem[]; protectionLevel?: SsisProjectParamsSnapshot['protectionLevel'] }): SsisProjectParamsSnapshot => ({
    projectKey: 'k', protectionLevel: input.protectionLevel!, requiresPassword: true, locked: false,
    parameters: input.parameters.map(({ previousName: _previous, clearSecret, ...p }) => ({ ...p, id: p.id ?? `{NEW-${p.name}}`, dataTypeName: 'String', value: p.sensitive ? null : p.value ?? '', hasValue: p.sensitive ? !clearSecret : !!p.value }))
  }))
  const secrets: string[] = []
  const store = new ProjectParamsSessionStore({
    ...saves.host, saveParams: saves.save, setSecret: async input => { secrets.push(`${input.secretName}=${input.value}`); return true },
    loadParams: async () => ({
      projectKey: 'k', protectionLevel: 'EncryptSensitiveWithPassword', requiresPassword: true, locked: false,
      parameters: ['First', 'Second', 'Secret'].map((name, index) => ({ id: `{${index + 1}}`, name, dataType: 18, dataTypeName: 'String', sensitive: name === 'Secret', required: false, hasValue: true, value: name === 'Secret' ? null : name, description: '' }))
    })
  })
  return { saves, secrets, store, load: () => store.load('p', 'Sales'), session: () => store.get('p')! }
}

describe('changes made while an SSIS grid is saved', () => {
  it('keeps what is typed, added and removed in Package Variables, and saves it next', async () => {
    const { saves, store, load, session } = variables()
    await load()
    const added = store.addVariable('p')!
    store.updateRow('p', added, { name: 'Base' })
    const save = store.save('p')
    store.updateRow('p', added, { name: 'BaseABC' })
    store.updateRow('p', '{1}', { value: 'typed', evaluatedPreview: 'typed' })
    store.removeVariable('p', '{2}')
    const later = store.addVariable('p')!
    // The key again, before the answer: one save at a time, or the second would be based on the file as it was before the first.
    const again = store.save('p')
    expect(saves.sent).toHaveLength(1)
    await saves.answer()
    expect(await save).toBe(true)

    expect(session().rows.map(row => [row.localKey, row.dtsId, row.name, row.value, row.evaluatedPreview])).toEqual([
      ['{1}', '{1}', 'First', 'typed', 'typed'],
      ['{3}', '{3}', 'Third', 'Third', 'saved Third'],
      [added, '{NEW-Base}', 'BaseABC', '', 'saved '],
      [later, undefined, 'Variable_2', '', '']
    ])
    expect([session().dirty, saves.dirty()]).toEqual([true, true])
    expect(saves.sent[1]).toMatchObject({ baseSha256: 'sha-1', variables: [{ name: 'First' }, { name: 'Third' }, { dtsId: '{NEW-Base}', name: 'BaseABC', previous: { scopeId: 'Package', namespace: 'User', name: 'Base' } }, { name: 'Variable_2' }] })
    expect(saves.sent[1]!.variables[1]).not.toHaveProperty('previous')
    expect(ssisSavePackageVariablesSchema.safeParse({ packageId: '22222222-2222-4222-8222-222222222222', variables: saves.sent[1]!.variables }).success).toBe(true)

    await saves.answer()
    expect(await again).toBe(true)
    expect([session().dirty, saves.dirty(), session().rows.map(row => row.name)]).toEqual([false, false, ['First', 'Third', 'BaseABC', 'Variable_2']])
  })

  it('refuses every change of Package Variables while a shared script is linked in the package, and takes them after that', async () => {
    let linking = false
    const refuseEdit = vi.fn(() => linking), { store, load, session } = variables({ refuseEdit })
    await load()
    const before = session().rows
    linking = true
    store.updateRow('p', '{1}', { value: 'typed' })
    store.removeVariable('p', '{2}')
    expect(store.addVariable('p')).toBeUndefined()
    expect(refuseEdit.mock.calls).toEqual([['p'], ['p'], ['p']])
    expect(session().rows).toEqual(before)
    expect(session().dirty).toBe(false)
    linking = false
    store.updateRow('p', '{1}', { value: 'typed' })
    expect(session().rows[0]!.value).toBe('typed')
  })

  it('leaves the previews of Package Variables as the save gave them, but for what was changed meanwhile', async () => {
    const { saves, store, load, session } = variables()
    await load()
    const sum = store.addVariable('p')!, stale = () => stalePreviews(session().snapshot!, session().rows)
    const row = () => session().rows.find(item => item.localKey === sum)!
    /** As the pane does once the backend has answered. */
    const calculate = (evaluatedPreview: string) => {
      const basis = stale()[0]!.basis
      store.showPreviews('p', session().rows.map(item => item.localKey === sum ? { ...item, evaluatedPreview, previewBasis: basis } : item))
    }
    store.updateRow('p', sum, { name: 'Sum', value: 'x', expression: '@[User::First]', evaluateAsExpression: true })
    expect(stale().map(item => item.row.name)).toEqual(['Sum'])
    let save = store.save('p')
    // Calculated from what was sent.
    calculate('First')
    await saves.answer()
    await save
    expect([row().evaluatedPreview, row().previewBasis, session().dirty]).toEqual(['saved x', undefined, false])
    // The row keeps the key it had before it was in the file, and its preview is still that of the file.
    expect(stale()).toEqual([])

    store.updateRow('p', '{1}', { value: '5' })
    save = store.save('p')
    store.updateRow('p', '{1}', { value: '6' })
    calculate('6')
    expect(stale()).toEqual([])
    await saves.answer()
    await save
    expect([row().evaluatedPreview, row().previewBasis, session().dirty]).toEqual(['6', null, true])
    expect(stale().map(item => item.row.name)).toEqual(['Sum'])
  })

  it('keeps what is typed, added and removed in Project.params, and saves it next', async () => {
    const { saves, store, load, session } = parameters()
    await load()
    const added = store.addRow('p')!
    store.updateRow('p', added, { name: 'Base' })
    const save = store.save('p')
    store.updateRow('p', added, { name: 'BaseABC' })
    store.updateRow('p', '{1}', { value: '', hasValue: false })
    store.removeRow('p', '{2}')
    store.clearRowSecret('p', '{3}')
    store.setProtectionLevel('p', 'DontSaveSensitive')
    await saves.answer()
    expect(await save).toBe(true)

    expect(session().rows.map(row => [row.localKey, row.id, row.originalName, row.name, row.value, row.hasValue, row.clearSecret])).toEqual([
      ['{1}', '{1}', 'First', 'First', '', false, false],
      ['{3}', '{3}', 'Secret', 'Secret', null, false, true],
      [added, '{NEW-Base}', 'Base', 'BaseABC', '', false, false]
    ])
    expect([session().dirty, saves.dirty(), session().protectionLevel]).toEqual([true, true, 'DontSaveSensitive'])
    const next = store.save('p')
    await saves.answer()
    expect(await next).toBe(true)
    expect(saves.sent[1]).toMatchObject({ protectionLevel: 'DontSaveSensitive', parameters: [{ name: 'First', value: '' }, { name: 'Secret', clearSecret: true }, { id: '{NEW-Base}', name: 'BaseABC', previousName: 'Base' }] })
    expect([session().dirty, saves.dirty()]).toEqual([false, false])
  })

  it('does not send a second save after the first one failed', async () => {
    const { store, load } = variables()
    await load()
    let fail!: (error: Error) => void
    const saveVariables = () => new Promise<never>((_, reject) => { fail = reject })
    store.updateRow('p', '{1}', { name: 'Typed' })
    const save = store.save('p', { saveVariables }), again = store.save('p')
    fail(new Error('The file is in use.'))
    expect(await Promise.all([save, again])).toEqual([false, false])
    expect(store.get('p')).toMatchObject({ dirty: true, saving: false, error: 'The file is in use.' })
  })

  it('counts a value saved in the clear as no secret, and sets a secret only after the save', async () => {
    const { saves, secrets, store, load, session } = parameters()
    await load()
    store.updateRow('p', '{3}', { sensitive: false, value: '', hasValue: false, clearSecret: true })
    const save = store.save('p')
    // As the Sensitive box does for a parameter that had a secret in the file.
    store.updateRow('p', '{3}', { sensitive: true, value: null, hasValue: true, clearSecret: false })
    const staged = store.stageSecret('p', '{3}', 'new')
    await Promise.resolve()
    expect(secrets).toEqual([])
    expect(session().rows[2]).toMatchObject({ hasValue: true })
    await saves.answer()
    expect([await save, await staged, secrets]).toEqual([true, true, ['Secret=new']])
    expect(session().rows[2]).toMatchObject({ sensitive: true, hasValue: true, secretStaged: true, stagedSecretName: 'Secret' })
    expect(session().dirty).toBe(true)
  })

  it('shows a row made sensitive during its save as unset', async () => {
    const { saves, store, load, session } = parameters()
    await load()
    store.updateRow('p', '{3}', { sensitive: false, value: '', hasValue: false, clearSecret: true })
    const save = store.save('p')
    store.updateRow('p', '{3}', { sensitive: true, value: null, hasValue: true, clearSecret: false })
    await saves.answer()
    await save
    expect(session().rows[2]).toMatchObject({ sensitive: true, hasValue: false, secretStaged: false })
  })

  it('takes no secret for a stored parameter under the name of a deleted one until that is saved', async () => {
    const { secrets, store, load, session } = parameters()
    await load()
    store.updateRow('p', '{2}', { sensitive: true })
    store.removeRow('p', '{3}')
    store.updateRow('p', '{2}', { name: 'Secret' })
    expect(await store.stageSecret('p', '{2}', 'new')).toBe(false)
    expect(session().error).toBe('Secret still belongs to the parameter you deleted until Project.params is saved. Save it first, then set the secret value.')
    expect(secrets).toEqual([])
  })
})
