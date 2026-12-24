import { afterEach, describe, expect, it } from 'vitest'
import { workbenchFixture } from './fixtures/workbench'

describe('results sort text commands', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { while (cleanups.length) cleanups.pop()!() })
  const setup = () => { const fixture = workbenchFixture(); cleanups.push(fixture.dispose); return fixture }

  it('keeps the mode with the query and goes back to Value when chosen again', async () => {
    const { commands, api, context, settings, documents, output } = setup()
    const other = documents.create('other.sql', '', 'master')
    const tab = documents.create('query.sql', '', 'master')
    await settings.choose('queryResults.grid.sortText', 'bytes')
    api.updateSettings.mockClear()
    await commands.execute('output.sortTextByBytes', undefined, 'toolbar')
    expect([commands.isToggled('output.sortTextByChars'), commands.isToggled('output.sortTextByBytes')]).toEqual([false, false])
    await commands.execute('output.sortTextByChars', undefined, 'toolbar')
    expect(output.get(tab.id).grid?.sortText).toBe('chars')
    expect([context.getState().resultsSortTextChars, context.getState().resultsSortTextBytes]).toEqual([true, false])
    await commands.execute('output.sortTextByBytes', undefined, 'palette')
    expect([commands.isToggled('output.sortTextByChars'), commands.isToggled('output.sortTextByBytes')]).toEqual([false, true])
    await commands.execute('output.sortTextByBytes', undefined, 'toolbar')
    expect(output.get(tab.id).grid?.sortText).toBe('value')
    expect(commands.isToggled('output.sortTextByBytes', { tabId: other.id })).toBe(true)
    expect(api.updateSettings).not.toHaveBeenCalled()
  })
  it('refuses a mode change only in the query building a sort', async () => {
    const { commands, results, documents, output } = setup()
    const a = documents.create('a.sql', '', 'master').id
    const b = documents.create('b.sql', '', 'master').id
    results.operations.begin(a, { kind: 'sort', target: 'Result 1', entry: 'e1' as never, cancel: () => {} })
    await commands.execute('output.sortTextByChars', { tabId: b }, 'toolbar')
    expect(output.get(b).grid?.sortText).toBe('chars')
    await commands.execute('output.sortTextByChars', { tabId: a }, 'toolbar')
    expect(output.get(a).grid?.sortText).toBeUndefined()
    expect(results.operations.getSnapshot()[a]?.announcement).toContain('Sorting Result 1.')
    expect(results.operations.getSnapshot()[b]?.announcement).toBeUndefined()
  })
  it('offer the grid\'s sort commands only where there is a column to sort', () => {
    const { commands } = setup()
    // No results tab, no active cell: nothing to sort or clear.
    for (const id of ['output.sortAscending', 'output.sortDescending', 'output.thenSortAscending', 'output.thenSortDescending', 'output.clearSort'] as const) expect(commands.isEnabled(id), id).toBe(false)
  })
})
