import { describe, expect, it, vi } from 'vitest'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import type { CommandArgs } from '../src/renderer/src/core/types'
import { queryHintActions, type QueryHintAction } from '../src/renderer/src/editor/query-hint-actions'
import { WildcardHints } from '../src/renderer/src/editor/query-hint-wildcards'
import type { QueryHintStar } from '../src/renderer/src/editor/query-hint-stars'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'

describe('actions from a query hint', () => {
  it('requires an exact, current and unconsumed grant, even during dispatch', async () => {
    const action = vi.fn()
    let live = true
    let replay: CommandArgs | undefined
    await queryHintActions.execute({
      async execute(id, args) {
        expect(id).toBe('editor.activateQueryHint')
        replay = args
        expect(Object.isFrozen(args)).toBe(true)
        expect(queryHintActions.valid(args)).toBe(true)
        expect(queryHintActions.valid({ ...args })).toBe(false)
        await queryHintActions.accept({ ...args })
        expect(action).not.toHaveBeenCalled()
        await Promise.all([queryHintActions.accept(args), queryHintActions.accept(args)])
        return true
      }
    }, 'a', () => live, action)
    expect(queryHintActions.valid(replay)).toBe(false)
    await queryHintActions.accept(replay)
    await queryHintActions.execute({
      async execute(_id, args) {
        live = false
        await queryHintActions.accept(args)
        return false
      }
    }, 'a', () => live, action)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('revokes an unused grant after failed dispatch', async () => {
    let replay: CommandArgs | undefined
    const action = vi.fn()
    await expect(queryHintActions.execute({
      async execute(_id, args) { replay = args; throw Error('dispatch failed') }
    }, 'a', () => true, action)).rejects.toThrow('dispatch failed')
    expect(queryHintActions.valid(replay)).toBe(false)
    await queryHintActions.accept(replay)
    expect(action).not.toHaveBeenCalled()
  })
})

function fixture(budget = new HintCacheBudget(), nested = false) {
  type Context = ConstructorParameters<typeof WildcardHints>[0]
  const star: QueryHintStar['star'] = { id: nested ? 2 : 1, scope: nested ? 1 : 0, kind: 'star', span: { start: 7, end: 8 } }
  const invoke = vi.fn(async () => {})
  const site = { star, qualified: false, columns: [{ name: 'a', sql: 't.a', type: 'int' }, { name: 'a', sql: 'u.a' }], invoke }
  const resolve = vi.fn(async () => [site])
  const quickInput = new QuickInputService({ capture: () => null, restore: vi.fn() })
  const repaint = vi.fn()
  let visible = true, live = true
  const owner = new WildcardHints({
    budget,
    editor: { getVisibleRanges: () => visible ? [{ startLineNumber: 1, endLineNumber: 1 }] : [], focus: vi.fn() } as unknown as Context['editor'],
    model: { getPositionAt: (offset: number) => ({ column: offset + 1, lineNumber: 1 }), getValueLength: () => 16 } as Context['model'],
    facts: {
      version: 1, provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
      items: [{ kind: 'scope', id: 0, span: { start: 0, end: 15 } },
        ...(nested ? [{ kind: 'scope' as const, id: 1, parent: 0, span: { start: 2, end: 10 } }] : []), star]
    },
    resolver: { resolveQueryHintStars: resolve }, quickInput, current: () => live, repaint
  })
  const actions: QueryHintAction[] = []
  const labels = (prefs: Partial<SettingsValues> = {}, caret = 7) => owner.labels({
    ...defaultSettings, 'textEditor.queryHints.enabled': true,
    'textEditor.queryHints.starPreview.mode': 'always', 'textEditor.queryHints.starPreview.maxColumns': 1,
    'textEditor.queryHints.starAction.mode': 'always', 'textEditor.queryHints.starCount.mode': 'always', ...prefs
  }, { provider: 'sqlserver' }, caret, [], actions)
  return { site, owner, quickInput, actions, invoke, labels, resolve, repaint,
    hide: () => { visible = false; owner.refresh() }, rebind: () => { live = false } }
}

describe('wildcard hint lifetimes', () => {
  it('groups a nested count with its output list and statement while leaving both actions unaligned', async () => {
    const f = fixture(undefined, true)
    f.owner.refresh()
    await Promise.resolve()
    const labels = f.labels({ 'textEditor.queryHints.starCount.mode': 'statement' }, 14)
    expect(labels.map(({ kind, projection, statementScope, action }) => [kind, projection, statementScope, action])).toEqual([
      ['starCount', 1, 0, undefined], ['starPreview', undefined, undefined, 0], ['starAction', undefined, undefined, 1]
    ])
    expect(f.resolve).toHaveBeenCalledTimes(1)
    f.owner.dispose()
  })

  it('filters each surface independently, bounds the preview and clears it when scrolled away', async () => {
    const f = fixture()
    f.owner.refresh()
    await Promise.resolve()
    f.owner.refresh()
    expect(f.resolve).toHaveBeenCalledTimes(1)
    expect(f.labels({ 'textEditor.queryHints.starCount.mode': 'statement' }, 15)
      .some(label => label.label.includes('2 columns'))).toBe(true)
    expect(f.labels({ 'textEditor.queryHints.starCount.mode': 'statement' }, 16)
      .some(label => label.label.includes('2 columns'))).toBe(false)
    expect(f.labels({ 'textEditor.queryHints.starPreview.bare': false, 'textEditor.queryHints.starAction.mode': 'off' })
      .map(label => label.label)).toEqual(['2 columns · duplicate names'])
    const labels = f.labels({ 'textEditor.queryHints.starCount.mode': 'off' })
    expect(labels.map(label => label.label)).toEqual(['Preview columns', 'Expand *'])
    await f.actions[labels[0].action!]()
    expect(f.quickInput.getSnapshot().rows).toHaveLength(1)
    expect(f.quickInput.getSnapshot().visible).toBe(true)
    f.hide()
    expect(f.quickInput.getSnapshot().visible).toBe(false)
    await f.actions[labels[1].action!]()
    expect(f.resolve).toHaveBeenCalledTimes(1)
    expect(f.invoke).not.toHaveBeenCalled()
    expect(f.labels()).toEqual([])
  })

  it('requires an identical fresh replacement and the same editor after revalidation', async () => {
    const f = fixture()
    f.owner.refresh()
    await Promise.resolve()
    const run = f.actions[f.labels().at(-1)!.action!]
    f.resolve.mockResolvedValueOnce([{ ...f.site, columns: [...f.site.columns].reverse() }])
    await run()
    expect(f.invoke).not.toHaveBeenCalled()
    await run()
    expect(f.invoke).toHaveBeenCalledTimes(1)
    const done = run()
    f.rebind()
    await done
    expect(f.invoke).toHaveBeenCalledTimes(1)
  })

  it('charges repeated columns to the workbench budget and retires stale actions on eviction', async () => {
    const budget = new HintCacheBudget(512)
    const f = fixture(budget)
    f.owner.refresh()
    await Promise.resolve()
    const run = f.actions[f.labels().at(-1)!.action!]
    expect(budget.retain({}, { text: 'x'.repeat(450) }, () => {})).toBe(true)
    expect(f.labels()).toEqual([])
    await run()
    expect(f.invoke).not.toHaveBeenCalled()
    f.owner.refresh()
    expect(f.resolve).toHaveBeenCalledTimes(1)
    const tiny = fixture(new HintCacheBudget(1))
    tiny.owner.refresh()
    await Promise.resolve()
    expect(tiny.labels()).toEqual([])
  })

  it('releases derived mappings together with their visible columns and base graph', async () => {
    const budget = new HintCacheBudget(2048)
    const f = fixture(budget)
    const original = f.owner.graph
    f.owner.refresh(100)
    expect(f.owner.resolving).toBe(true)
    await Promise.resolve()
    const derived = f.owner.graph
    expect(derived.items.map(item => item.kind)).toEqual(['scope', 'output', 'output'])
    expect(f.owner.current(derived, original)).toBe(true)
    expect(f.owner.current(derived, undefined)).toBe(false)
    expect(budget.retain({}, { text: 'x'.repeat(1950) }, () => {})).toBe(true)
    expect(f.owner.current(derived, original)).toBe(false)
    expect(f.owner.graph).toBe(original)
    expect(f.labels()).toEqual([])
    f.owner.refresh(100)
    expect(f.resolve).toHaveBeenCalledTimes(1)
  })

  it('discards a late expansion after disposal', async () => {
    const f = fixture()
    f.owner.refresh()
    f.owner.dispose()
    await Promise.resolve()
    expect(f.repaint).not.toHaveBeenCalled()
    expect(f.labels()).toEqual([])
  })
})
