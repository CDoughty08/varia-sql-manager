import { afterEach, describe, expect, it } from 'vitest'
import { argsFor, menuForTarget } from '../src/renderer/src/menus/targets'
import { profileWidthBounds, profileWidthIn } from '../src/renderer/src/results/ColumnProfilePanel'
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
    // The grid keeps at least half the results: the width drawn (and the sash's value) is held to half of the room the
    // results leave beside Pivot, and never under the minimum; unmeasured, only the setting's range applies.
    expect(profileWidthIn(600, 2000)).toBe(600)
    expect(profileWidthIn(600, 800)).toBe(400)
    expect(profileWidthIn(600, 800, 280)).toBe(260)
    // Profile and Preview leave 160 px for the grid, even beside Pivot at its minimum.
    expect(profileWidthIn(600, 600, 0, true)).toBe(220)
    expect(profileWidthIn(600, 860, 280, true)).toBe(200)
    expect(profileWidthIn(600, 1600, 280, true)).toBe(600)
    expect(profileWidthIn(600, 300)).toBe(200)
    expect(profileWidthIn(900, undefined)).toBe(800)
    expect(profileWidthIn(Number.NaN, undefined)).toBe(300)
  })
  it("offers the move to the other side in the panel's menu, and the toolbar's ⋯ menu checks Column Profile: Dock on Left", async () => {
    const { menus, commands, settings, documents } = fixture()
    const tabId = documents.create('query.sql', '', 'master').id
    expect(menuForTarget.columnProfile).toBe('output.profile.context')
    const target = { kind: 'columnProfile', tabId } as const
    const titles = () => menus.resolve('output.profile.context', target).map(item => item.kind === 'separator' ? '-' : item.title)
    // Close is a plain item, never drawn as a ticked checkbox; Selected Columns Only is a toggle.
    const checks = () => menus.resolve('output.profile.context', target).flatMap(item => item.kind === 'command' ? [[item.title, item.checked]] : [])
    const onLeft = () => menus.resolve('output.tools', { kind: 'resultsTools', tabId }).find(item => item.kind === 'command' && item.id === 'output.toggleProfileLeft')
    expect(titles()).toEqual(['Move to Left', '-', 'Selected Columns Only', '-', 'Close Column Profile'])
    expect(onLeft()).toMatchObject({ title: 'Column Profile: Dock on Left', checked: false })
    expect(checks()).toEqual([['Move to Left', undefined], ['Selected Columns Only', false], ['Close Column Profile', undefined]])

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
    await settings.choose('queryResults.grid.columnProfile', true)
    await commands.execute('output.closeColumnProfile', argsFor(target), 'menu')
    expect(commands.isToggled('output.toggleColumnProfile', { tabId })).toBe(false)
    expect(settings.getSnapshot().values['queryResults.grid.columnProfile']).toBe(true)
  })
})
