import { afterEach, describe, expect, it } from 'vitest'
import { menuForTarget } from '../src/renderer/src/menus/targets'
import { profileWidthBounds } from '../src/renderer/src/results/ColumnProfilePanel'
import { settingDef } from '../src/shared/settings/catalog'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
const fixture = () => {
  const made = workbenchFixture()
  cleanups.push(() => made.dispose())
  return made
}

describe('column profile side', () => {
  it('docks on the right by default, with a width setting the sash keeps within its range', () => {
    expect(settingDef('queryResults.grid.columnProfilePosition')).toMatchObject({ type: 'enum', default: 'right' })
    expect(settingDef('queryResults.grid.columnProfileWidth')).toMatchObject({
      type: 'integer', default: profileWidthBounds.defaultWidth, min: profileWidthBounds.minWidth, max: profileWidthBounds.maxWidth
    })
    // The grid keeps at least half the results.
    expect(profileWidthBounds.maxShare).toBe(0.5)
  })
  it("offers the move to the other side in the panel's menu, and the toolbar's ⋯ menu checks Column Profile on Left", async () => {
    const { menus, commands, settings } = fixture()
    expect(menuForTarget.columnProfile).toBe('output.profile.context')
    const target = { kind: 'columnProfile', tabId: 't1' } as const
    const titles = () => menus.resolve('output.profile.context', target).map(item => item.kind === 'separator' ? '-' : item.title)
    const onLeft = () => menus.resolve('output.tools', { kind: 'resultsTools', tabId: 't1' }).find(item => item.kind === 'command' && item.id === 'output.toggleProfileLeft')
    expect(titles()).toEqual(['Move to Left', '-', 'Selected Columns Only', '-', 'Close Column Profile'])
    expect(onLeft()).toMatchObject({ title: 'Column Profile on Left', checked: false })

    await commands.execute('output.moveProfileLeft', undefined, 'menu')
    expect(settings.getSnapshot().values['queryResults.grid.columnProfilePosition']).toBe('left')
    expect(titles()).toEqual(['Move to Right', '-', 'Selected Columns Only', '-', 'Close Column Profile'])
    expect(onLeft()).toMatchObject({ checked: true })

    // The head's Move button and the palette run the toggle.
    await commands.execute('output.toggleProfileLeft', undefined, 'toolbar')
    expect(settings.getSnapshot().values['queryResults.grid.columnProfilePosition']).toBe('right')
    await commands.execute('output.toggleProfileLeft', undefined, 'palette')
    expect(settings.getSnapshot().values['queryResults.grid.columnProfilePosition']).toBe('left')
    await commands.execute('output.moveProfileRight', undefined, 'menu')
    expect(settings.getSnapshot().values['queryResults.grid.columnProfilePosition']).toBe('right')
  })
})
