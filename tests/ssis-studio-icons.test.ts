import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { commandCatalog } from '../src/shared/commands/catalog'

const studio = 'src/renderer/src/ssis-studio/'
const read = (file: string) => readFileSync(studio + file, 'utf8').replaceAll('\r\n', '\n')
/** The icons of the buttons with this visible text, '' for a button without one. */
const buttonIcons = (source: string, text: string) => [...source.matchAll(/<button\b(?:(?!<\/button>)[\s\S])*<\/button>/g)].map(match => match[0])
  .filter(button => button.includes(`<span>${text}</span>`)).map(button => /<Icon name="([^"]+)"/.exec(button)?.[1] ?? '')

describe('SSIS Studio icons', () => {
  it('uses one icon per action in menus, selection bars, the tray and the zoom bars', () => {
    const icon = (id: keyof typeof commandCatalog) => (commandCatalog[id] as { icon?: string }).icon
    const edit = icon('ssisCanvas.edit'), properties = icon('ssisCanvas.openProperties')
    expect(edit).toBe('edit')
    expect(properties).toBe('list-flat')
    expect(icon('ssisStudio.openProperties')).toBe(properties)
    expect(icon('ssisCanvas.rename')).toBeUndefined()

    const bars = [read('canvas/PackageDesignerTab.tsx'), read('canvas/DataFlowView.tsx')]
    for (const bar of bars) {
      for (const text of ['Edit…', 'Configure…']) expect(new Set(buttonIcons(bar, text)), text).toEqual(new Set([edit]))
      expect(new Set(buttonIcons(bar, 'Properties'))).toEqual(new Set([properties]))
      expect(new Set(buttonIcons(bar, 'Rename'))).toEqual(new Set(['']))
    }
    expect(buttonIcons(bars[0]!, 'Edit…')).toEqual([edit, edit])
    // The header of Properties has one for a connection and one for an item of a diagram.
    expect([...read('properties/SsisPropertiesPane.tsx').matchAll(/label: 'Edit…',\n\s*icon: '([^']+)'/g)].map(match => match[1])).toEqual([edit, edit])
    expect(buttonIcons(read('ConnectionManagersTray.tsx'), 'Properties')).toEqual([properties])

    // Select and Pan have icons of their own, the same on both canvases.
    const modes = (source: string) => [...source.matchAll(/title="((?:Select|Pan)\b[^"]*Mode[^"]*)"(?:(?!<\/button>)[\s\S])*?<Icon name="([^"]+)"/g)].map(match => match[2])
    for (const view of ['canvas/ControlFlowCanvasView.tsx', 'canvas/DataFlowView.tsx']) expect(modes(read(view)), view).toEqual(['cursor', 'move'])

    // The star means favorite.
    for (const [id, command] of Object.entries(commandCatalog)) if ((command as { icon?: string }).icon?.startsWith('star-')) expect((command as { title: string }).title, id).toMatch(/Favorite|\b(?:Star|Unstar)\b/)
    expect(buttonIcons(read('SolutionOverviewTab.tsx'), 'Set as Startup')).toEqual(['target'])
  })
})
