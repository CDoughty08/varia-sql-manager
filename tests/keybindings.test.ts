import { describe, expect, it } from 'vitest'
import type { CommandId, KeybindingSpec } from '../src/shared/commands/catalog'
import { contextRecord, type ContextKeys } from '../src/shared/commands/context-keys'
import {
  ariaLabel, bridgeRules, chordFromEvent, defaultRules, formatLabel, keybindingLabel, KeySpecError, parseKeySpec, platforms, primaryRule, reservedChords, reservedReason,
  resolveKeybinding, specForPlatform, toAccelerator, toPlatform, workbenchRules, type KeyEventLike, type Platform
} from '../src/shared/commands/keybindings'
import { applicationMenus, menuAccelerator, menuCommandIds } from '../src/shared/commands/menus'
import { evaluateWhen } from '../src/shared/commands/when'

const event = (key: string, code: string, modifiers: Partial<Pick<KeyEventLike, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing' | 'keyCode'>> = {}, altGraph = false): KeyEventLike =>
  ({ key, code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...modifiers, getModifierState: (name: string) => name === 'AltGraph' && altGraph })
const letter = (character: string) => `Key${character.toUpperCase()}`
/** The command a key press runs on `platform` in a context, as the dispatcher will resolve it. */
const commandFor = (input: KeyEventLike, platform: Platform, values: Partial<ContextKeys> = {}): CommandId | undefined => {
  const chord = chordFromEvent(input, platform)
  const context = contextRecord(platform, values)
  return chord === undefined ? undefined : workbenchRules(defaultRules(platform)).get(chord)?.find(rule => !rule.when || evaluateWhen(rule.when, context))?.command
}

describe('editor group and tab keys', () => {
  it('reopens the last closed query with Ctrl+Shift+T or Cmd+Shift+T', () => {
    for (const platform of platforms) expect(commandFor(event('T', 'KeyT', { shiftKey: true, ...platform === 'darwin' ? { metaKey: true } : { ctrlKey: true } }), platform)).toBe('file.reopenClosed')
  })
  it('give the browser tab keys to results in the Results pane while there are two or more, and to queries otherwise', () => {
    for (const platform of platforms) {
      const primary = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true }
      const grid = { activePanel: 'output', outputGridFocus: true, resultsFocus: true, multipleResults: true } as const
      const picker = { inputFocus: true, textInputFocus: true, resultsFocus: true, multipleResults: true } as const
      const editorText = { activePanel: 'editor', editorFocus: true, editorTextFocus: true, multipleResults: true } as const
      // Messages and the plan are output panes too, but keep the query keys; so does a Results pane with one result.
      const messages = { activePanel: 'output', messagesFocus: true, multipleResults: true } as const
      const single = { activePanel: 'output', outputGridFocus: true, resultsFocus: true } as const
      for (const [digit, place] of [['1', 'goToResult1'], ['8', 'goToResult8'], ['9', 'goToLastResult']] as const) {
        const query = digit === '9' ? 'document.goToLastQuery' : `document.goToQuery${digit}`
        expect(commandFor(event(digit, `Digit${digit}`, primary), platform, grid), `${platform} ${digit}`).toBe(`output.${place}`)
        expect(commandFor(event(digit, `Digit${digit}`, primary), platform, picker), `${platform} ${digit} in the picker`).toBe(`output.${place}`)
        for (const [name, context] of [['editor', editorText], ['messages', messages], ['one result', single]] as const) expect(commandFor(event(digit, `Digit${digit}`, primary), platform, context), `${platform} ${digit} ${name}`).toBe(query)
      }
      // Ctrl+Alt+Page Down steps results from anywhere; Ctrl+Page Down only in the Results pane (queries otherwise, and
      // not at all on macOS, which has no Ctrl+Page Down for queries either).
      const darwin = platform === 'darwin'
      expect(commandFor(event('PageDown', 'PageDown', { ctrlKey: true, altKey: true }), platform, { activePanel: 'editor', editorFocus: true })).toBe('output.nextResult')
      expect(commandFor(event('PageDown', 'PageDown', { ctrlKey: true }), platform, grid)).toBe(darwin ? undefined : 'output.nextResult')
      expect(commandFor(event('PageDown', 'PageDown', { ctrlKey: true }), platform, messages)).toBe(darwin ? undefined : 'document.next')
      expect(commandFor(event('PageDown', 'PageDown', { ctrlKey: true }), platform, single)).toBe(darwin ? undefined : 'document.next')
      expect(commandFor(event('PageUp', 'PageUp', { ctrlKey: true }), platform, { activePanel: 'editor', editorFocus: true })).toBe(darwin ? undefined : 'document.previous')
      expect(commandFor(event('O', 'KeyO', { shiftKey: true, ...primary }), platform)).toBe('output.goToResult')
    }
  })
  it('close a focused tab with Delete or Backspace, which stay text keys elsewhere, and leave AltGr arrows alone', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(commandFor(event('Delete', 'Delete'), platform, { documentTabFocus: true, activePanel: 'editor' })).toBe('file.close')
      expect(commandFor(event('Backspace', 'Backspace'), platform, { documentTabFocus: true, activePanel: 'editor' })).toBe('file.close')
      // The rename box is inside the tab: its Delete edits the name.
      expect(commandFor(event('Delete', 'Delete'), platform, { documentTabFocus: true, inputFocus: true, activePanel: 'editor' })).toBeUndefined()
      expect(commandFor(event('Backspace', 'Backspace'), platform, { editorTextFocus: true, activePanel: 'editor' })).toBeUndefined()
    }
    expect(commandFor(event('ArrowRight', 'ArrowRight', { ctrlKey: true, altKey: true }), 'win32')).toBe('editor.moveToNextGroup')
    // Windows reports AltGr as Ctrl+Alt; AltGr+Right is a layout's own key, never Move Editor into Next Group.
    expect(commandFor(event('ArrowRight', 'ArrowRight', { ctrlKey: true, altKey: true }, true), 'win32')).toBeUndefined()
    expect(commandFor(event('ArrowLeft', 'ArrowLeft', { ctrlKey: true, altKey: true }, true), 'linux')).toBeUndefined()
  })
})

describe('key specs', () => {
  it('parse into canonical chords per platform', () => {
    expect(parseKeySpec('mod+shift+p', 'win32')).toEqual(['ctrl+shift+p'])
    expect(parseKeySpec('mod+shift+p', 'linux')).toEqual(['ctrl+shift+p'])
    expect(parseKeySpec('mod+shift+p', 'darwin')).toEqual(['shift+meta+p'])
    expect(parseKeySpec('meta+alt+shift+ctrl+x', 'win32')).toEqual(['ctrl+shift+alt+meta+x'])
    expect(parseKeySpec('cmd+option+f', 'darwin')).toEqual(['alt+meta+f'])
    expect(parseKeySpec('Ctrl+Shift+P', 'win32')).toEqual(['ctrl+shift+p'])
    expect(parseKeySpec('mod+k mod+c', 'win32')).toEqual(['ctrl+k', 'ctrl+c'])
    expect(parseKeySpec('mod+k mod+c', 'darwin')).toEqual(['meta+k', 'meta+c'])
    expect(parseKeySpec('ctrl+mod+p', 'darwin')).toEqual(['ctrl+meta+p'])
    for (const key of ['f1', 'f24', 'pageup', 'contextmenu', 'pause', '/', '\\', ',', '.', ';', "'", '[', ']', '-', '=', '`', '0', 'space']) expect(parseKeySpec(`alt+${key}`, 'win32'), key).toEqual([`alt+${key}`])
  })
  it('reject repeated modifiers, missing or unknown keys, and more than two parts', () => {
    const invalid: [string, Platform][] = [['mod+mod+p', 'win32'], ['ctrl+mod+p', 'linux'], ['cmd+meta+p', 'darwin'], ['ctrl+', 'win32'], ['ctrl++', 'win32'], ['', 'win32'],
      ['ctrl+foo', 'win32'], ['f25', 'win32'], ['hyper+a', 'win32'], ['a b c', 'win32'], ['ctrl+k+c', 'win32']]
    for (const [spec, platform] of invalid) expect(() => parseKeySpec(spec, platform), spec).toThrow(KeySpecError)
    expect(parseKeySpec(' ctrl+k  ctrl+c ', 'win32')).toEqual(['ctrl+k', 'ctrl+c'])
  })
  it('allow two-part chords only on native keybindings', () => {
    expect(() => resolveKeybinding('file.new', { key: 'mod+k mod+n' }, 'win32')).toThrow(/only native keybindings may be chords/)
    expect(resolveKeybinding('file.new', { key: 'mod+k mod+n', native: true }, 'darwin')).toMatchObject({ chords: ['meta+k', 'meta+n'], native: true, allowRepeat: false })
  })
  it('allow bridge chords only as native mod+k chords without a when clause', () => {
    for (const platform of platforms) {
      const prefix = platform === 'darwin' ? 'meta+k' : 'ctrl+k'
      expect(resolveKeybinding('edit.toggleBookmark', { key: 'mod+k mod+k', native: true, bridge: true }, platform)).toMatchObject({ chords: [prefix, prefix], native: true, bridge: true })
    }
    const invalid: [KeybindingSpec, RegExp][] = [
      [{ key: 'mod+k mod+k', bridge: true }, /must be native/],
      [{ key: 'mod+shift+k', native: true, bridge: true }, /must have two parts/],
      [{ key: 'mod+j mod+k', native: true, bridge: true }, /chord prefix/],
      [{ key: 'ctrl+k ctrl+k', native: true, bridge: true }, /chord prefix/],
      [{ key: 'mod+k mod+k', native: true, bridge: true, when: 'editorTextFocus' }, /cannot have a when clause/]
    ]
    // ctrl+k is the prefix on Windows and Linux but not on macOS, where it is ⌘K.
    for (const [spec, message] of invalid) expect(() => resolveKeybinding('edit.toggleBookmark', spec, spec.key === 'ctrl+k ctrl+k' ? 'darwin' : 'win32'), spec.key).toThrow(message)
    expect(resolveKeybinding('edit.commentLines', { key: 'mod+k mod+c', native: true }, 'win32')?.bridge).toBe(false)
  })
  it("list the bridge rules: Varia's own editor chords", () => {
    for (const platform of platforms) {
      expect(bridgeRules(platform).map(rule => rule.command), platform).toEqual(['editor.splitDown', 'editor.focusNextGroup', 'editor.focusPreviousGroup', 'edit.toggleBookmark', 'edit.previousBookmark', 'edit.nextBookmark', 'edit.clearBookmarks', 'edit.insertSnippet', 'edit.surroundWith', 'edit.formatSelection', 'edit.formatWithProfile'])
      expect(bridgeRules(platform).map(rule => rule.chords[1].split('+').at(-1)), platform).toEqual(['\\', 'right', 'left', 'k', 'p', 'n', 'l', 'x', 's', 'f', 'f'])
    }
  })
  it('apply platform overrides, null meaning unbound', () => {
    const spec = { key: 'mod+e', win: 'ctrl+shift+e', mac: null }
    expect(specForPlatform(spec, 'win32')).toBe('ctrl+shift+e')
    expect(specForPlatform(spec, 'linux')).toBe('mod+e')
    expect(specForPlatform(spec, 'darwin')).toBeUndefined()
    expect(specForPlatform({ win: 'ctrl+e', linux: 'ctrl+e' }, 'darwin')).toBeUndefined()
    expect(resolveKeybinding('file.new', { key: 'f5', when: 'editorFocus', allowRepeat: true }, 'linux')).toMatchObject({ chords: ['f5'], whenSource: 'editorFocus', allowRepeat: true, native: false, when: { type: 'key', key: 'editorFocus' } })
  })
  it('map unknown platforms to Linux', () => {
    expect(['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'sunos', 'aix', undefined, 7].map(toPlatform)).toEqual(['win32', 'darwin', 'linux', 'linux', 'linux', 'linux', 'linux', 'linux', 'linux'])
  })
})

describe('key events', () => {
  it('read letters from the layout, or the physical key when the layout types something else', () => {
    expect(chordFromEvent(event('n', 'KeyN', { ctrlKey: true }), 'win32')).toBe('ctrl+n')
    expect(chordFromEvent(event('N', 'KeyN', { ctrlKey: true, shiftKey: true }), 'win32')).toBe('ctrl+shift+n')
    expect(chordFromEvent(event('a', 'KeyQ', { ctrlKey: true }), 'win32')).toBe('ctrl+a')
    expect(chordFromEvent(event('q', 'KeyA', { ctrlKey: true }), 'linux')).toBe('ctrl+q')
    expect(chordFromEvent(event('ы', 'KeyS', { ctrlKey: true }), 'win32')).toBe('ctrl+s')
    expect(chordFromEvent(event('π', 'KeyP', { altKey: true }), 'darwin')).toBe('alt+p')
    expect(chordFromEvent(event('p', 'KeyP', { metaKey: true, shiftKey: true }), 'darwin')).toBe('shift+meta+p')
    expect(chordFromEvent(event('ü', 'BracketLeft', { ctrlKey: true }), 'win32')).toBe('ctrl+[')
  })
  it('read digits and punctuation from the physical key, so Shift does not change them', () => {
    expect(chordFromEvent(event('!', 'Digit1', { ctrlKey: true, shiftKey: true }), 'win32')).toBe('ctrl+shift+1')
    expect(chordFromEvent(event('&', 'Digit1', { ctrlKey: true }), 'win32')).toBe('ctrl+1')
    expect(chordFromEvent(event('/', 'Slash', { ctrlKey: true }), 'linux')).toBe('ctrl+/')
    expect(chordFromEvent(event('?', 'Slash', { shiftKey: true }), 'win32')).toBe('shift+/')
    expect(chordFromEvent(event('/', 'Digit7', { shiftKey: true }), 'win32')).toBe('shift+7')
    expect(chordFromEvent(event('5', 'Numpad5'), 'win32')).toBe('5')
    expect(chordFromEvent(event('+', 'NumpadAdd'), 'win32')).toBeUndefined()
  })
  it('name the other keys', () => {
    expect(chordFromEvent(event('F5', 'F5'), 'win32')).toBe('f5')
    expect(chordFromEvent(event('F24', 'F24', { shiftKey: true }), 'win32')).toBe('shift+f24')
    expect(chordFromEvent(event('ArrowUp', 'ArrowUp', { altKey: true }), 'win32')).toBe('alt+up')
    expect(chordFromEvent(event('End', 'Numpad1'), 'win32')).toBe('end')
    expect(chordFromEvent(event(' ', 'Space', { ctrlKey: true }), 'win32')).toBe('ctrl+space')
    expect(chordFromEvent(event(' ', 'Space', { altKey: true }), 'darwin')).toBe('alt+space')
    expect(chordFromEvent(event('Enter', 'NumpadEnter', { ctrlKey: true }), 'win32')).toBe('ctrl+enter')
    expect(chordFromEvent(event('Pause', 'Pause', { altKey: true }), 'win32')).toBe('alt+pause')
    expect(chordFromEvent(event('Cancel', 'Pause', { ctrlKey: true }), 'win32')).toBe('ctrl+pause')
    expect(chordFromEvent(event('Tab', 'Tab', { ctrlKey: true, shiftKey: true }), 'linux')).toBe('ctrl+shift+tab')
    expect(chordFromEvent(event('ContextMenu', 'ContextMenu'), 'win32')).toBe('contextmenu')
    expect(chordFromEvent(event('Escape', 'Escape'), 'darwin')).toBe('escape')
  })
  it('ignore composition, dead keys, and modifier-only presses', () => {
    expect(chordFromEvent(event('a', 'KeyA', { ctrlKey: true, isComposing: true }), 'win32')).toBeUndefined()
    expect(chordFromEvent(event('a', 'KeyA', { ctrlKey: true, keyCode: 229 }), 'win32')).toBeUndefined()
    expect(chordFromEvent(event('Process', 'KeyA'), 'win32')).toBeUndefined()
    expect(chordFromEvent(event('Dead', 'BracketLeft', { shiftKey: true }), 'linux')).toBeUndefined()
    expect(chordFromEvent(event('Unidentified', 'KeyA'), 'linux')).toBeUndefined()
    for (const [key, code] of [['Control', 'ControlLeft'], ['Shift', 'ShiftRight'], ['Alt', 'AltLeft'], ['Meta', 'MetaLeft'], ['AltGraph', 'AltRight'], ['CapsLock', 'CapsLock']]) {
      expect(chordFromEvent(event(key, code, { ctrlKey: true, shiftKey: true }), 'win32'), key).toBeUndefined()
    }
  })
  it('drop Ctrl and Alt for AltGr on Windows and Linux, but not for ⌥ on macOS', () => {
    expect(chordFromEvent(event('@', 'KeyQ', { ctrlKey: true, altKey: true }, true), 'win32')).toBe('q')
    expect(chordFromEvent(event('€', 'KeyE', { ctrlKey: true, altKey: true, shiftKey: true }, true), 'linux')).toBe('shift+e')
    expect(chordFromEvent(event('n', 'KeyN', { ctrlKey: true, altKey: true }), 'win32')).toBe('ctrl+alt+n')
    expect(chordFromEvent(event('π', 'KeyP', { altKey: true }, true), 'darwin')).toBe('alt+p')
  })
  it('produce chords that parse back unchanged', () => {
    const samples = [event('N', 'KeyN', { ctrlKey: true, shiftKey: true, altKey: true, metaKey: true }), event('!', 'Digit1', { shiftKey: true }), event('PageDown', 'PageDown', { ctrlKey: true }), event('?', 'Slash', { metaKey: true, shiftKey: true })]
    for (const platform of platforms) for (const sample of samples) {
      const chord = chordFromEvent(sample, platform)!
      expect(parseKeySpec(chord, platform), chord).toEqual([chord])
    }
  })
})

describe('keybinding labels', () => {
  const table: [Record<Platform, string>, Record<Platform, [label: string, aria: string, accelerator: string | undefined]>][] = [
    [{ win32: 'ctrl+shift+p', linux: 'ctrl+shift+p', darwin: 'shift+meta+p' }, {
      win32: ['Ctrl+Shift+P', 'Control+Shift+P', 'Ctrl+Shift+P'], linux: ['Ctrl+Shift+P', 'Control+Shift+P', 'Ctrl+Shift+P'], darwin: ['⇧⌘P', 'Shift+Command+P', 'Cmd+Shift+P']
    }],
    [{ win32: 'f5', linux: 'f5', darwin: 'f5' }, { win32: ['F5', 'F5', 'F5'], linux: ['F5', 'F5', 'F5'], darwin: ['F5', 'F5', 'F5'] }],
    [{ win32: 'ctrl+enter', linux: 'ctrl+enter', darwin: 'meta+enter' }, {
      win32: ['Ctrl+Enter', 'Control+Enter', 'Ctrl+Enter'], linux: ['Ctrl+Enter', 'Control+Enter', 'Ctrl+Enter'], darwin: ['⌘↩', 'Command+Enter', 'Cmd+Enter']
    }],
    [{ win32: 'alt+pause', linux: 'alt+pause', darwin: 'alt+pause' }, { win32: ['Alt+Pause', 'Alt+Pause', undefined], linux: ['Alt+Pause', 'Alt+Pause', undefined], darwin: ['⌥Pause', 'Option+Pause', undefined] }],
    [{ win32: 'ctrl+tab', linux: 'ctrl+tab', darwin: 'ctrl+tab' }, { win32: ['Ctrl+Tab', 'Control+Tab', 'Ctrl+Tab'], linux: ['Ctrl+Tab', 'Control+Tab', 'Ctrl+Tab'], darwin: ['⌃⇥', 'Control+Tab', 'Ctrl+Tab'] }],
    [{ win32: 'ctrl+shift+alt+meta+x', linux: 'ctrl+shift+alt+meta+x', darwin: 'ctrl+shift+alt+meta+x' }, {
      win32: ['Ctrl+Shift+Alt+Win+X', 'Control+Shift+Alt+Windows+X', 'Ctrl+Shift+Alt+Super+X'], linux: ['Ctrl+Shift+Alt+Super+X', 'Control+Shift+Alt+Super+X', 'Ctrl+Shift+Alt+Super+X'],
      darwin: ['⌃⌥⇧⌘X', 'Control+Option+Shift+Command+X', 'Cmd+Ctrl+Alt+Shift+X']
    }],
    [{ win32: 'ctrl+/', linux: 'ctrl+/', darwin: 'meta+/' }, { win32: ['Ctrl+/', 'Control+Slash', 'Ctrl+/'], linux: ['Ctrl+/', 'Control+Slash', 'Ctrl+/'], darwin: ['⌘/', 'Command+Slash', 'Cmd+/'] }],
    [{ win32: 'shift+pagedown', linux: 'shift+pagedown', darwin: 'shift+pagedown' }, {
      win32: ['Shift+PageDown', 'Shift+Page Down', 'Shift+PageDown'], linux: ['Shift+PageDown', 'Shift+Page Down', 'Shift+PageDown'], darwin: ['⇧⇟', 'Shift+Page Down', 'Shift+PageDown']
    }],
    [{ win32: 'contextmenu', linux: 'shift+f10', darwin: 'escape' }, { win32: ['Menu', 'Context Menu', undefined], linux: ['Shift+F10', 'Shift+F10', 'Shift+F10'], darwin: ['⎋', 'Escape', 'Escape'] }]
  ]
  it.each(table)('show %o per platform', (chords, expected) => {
    for (const platform of platforms) {
      const chord = chords[platform]
      expect([formatLabel(chord, platform), ariaLabel(chord, platform), toAccelerator([chord], platform)], `${platform} ${chord}`).toEqual(expected[platform])
    }
  })
  it('join two-part chords and never make accelerators of them', () => {
    expect(keybindingLabel(['ctrl+k', 'ctrl+c'], 'win32')).toEqual({ parts: ['Ctrl+K', 'Ctrl+C'], text: 'Ctrl+K Ctrl+C', aria: 'Control+K, then Control+C' })
    expect(keybindingLabel(['meta+k', 'meta+c'], 'darwin')).toEqual({ parts: ['⌘K', '⌘C'], text: '⌘K ⌘C', aria: 'Command+K, then Command+C' })
    expect(toAccelerator(['ctrl+k', 'ctrl+c'], 'win32')).toBeUndefined()
    expect(toAccelerator([], 'win32')).toBeUndefined()
  })
  it('give every menu command with a primary keybinding an accelerator, only with ⌘ on macOS', () => {
    // Electron has no accelerator name for Pause, so Cancel's menu item shows no key.
    const unnamed = new Set(['win32 query.cancel', 'linux query.cancel'])
    for (const platform of platforms) for (const id of menuCommandIds) {
      const rule = primaryRule(id, platform), accelerator = menuAccelerator(id, platform)
      // macOS menus would take keys without ⌘ before the page does.
      const shown = rule && !unnamed.has(`${platform} ${id}`) && (platform !== 'darwin' || rule.chords[0].includes('meta+'))
      if (shown) expect(accelerator, `${platform} ${id}`).toMatch(platform === 'darwin' ? /^Cmd(\+(Ctrl|Alt|Shift))*\+[^+]+$/ : /^((Ctrl|Alt|Shift|Super)\+)*[^+]+$/)
      else expect(accelerator, `${platform} ${id}`).toBeUndefined()
    }
    expect((['query.execute', 'window.explorer', 'document.next', 'document.previous'] as const).map(id => menuAccelerator(id, 'darwin'))).toEqual([undefined, undefined, undefined, undefined])
    expect(menuAccelerator('query.execute', 'win32')).toBe('F5')
  })
})

describe('default keybindings', () => {
  it('resolve once per platform, in catalogue order', () => {
    expect(defaultRules('win32')).toBe(defaultRules('win32'))
    expect(Object.isFrozen(defaultRules('darwin'))).toBe(true)
    const native = ['edit.find', 'edit.replace', 'edit.toggleLineComment', 'edit.commentLines', 'edit.uncommentLines', 'edit.moveLinesUp', 'edit.moveLinesDown', 'edit.copyLinesUp', 'edit.copyLinesDown', 'edit.deleteLines', 'edit.addSelectionToNextMatch', 'edit.moveSelectionToNextMatch', 'edit.changeAllOccurrences', 'edit.addCursorAbove', 'edit.addCursorBelow', 'edit.addCursorsToLineEnds']
    const macNative = ['edit.find', 'edit.replace', 'edit.toggleLineComment', 'edit.commentLines', 'edit.uncommentLines', 'edit.moveLinesUp', 'edit.moveLinesDown', 'edit.copyLinesUp', 'edit.copyLinesDown', 'edit.deleteLines', 'edit.joinLines', 'edit.addSelectionToNextMatch', 'edit.moveSelectionToNextMatch', 'edit.changeAllOccurrences', 'edit.addCursorAbove', 'edit.addCursorBelow', 'edit.addCursorsToLineEnds']
    const bookmarksAndSnippets = ['edit.toggleBookmark', 'edit.previousBookmark', 'edit.nextBookmark', 'edit.clearBookmarks', 'edit.quickFix', 'edit.insertSnippet', 'edit.surroundWith', 'edit.refreshIntelliSense', 'edit.goToDefinition', 'edit.peekDefinition', 'edit.toggleBrackets', 'edit.formatDocument', 'edit.formatSelection', 'edit.formatWithProfile', 'edit.nextSqlIssue', 'edit.previousSqlIssue']
    const editing = ['edit.findNext', 'edit.findPrevious', 'edit.goToLine', 'edit.makeUppercase', 'edit.makeLowercase', ...bookmarksAndSnippets]
    // macOS has ⌘G and F3 for Find Next, as Monaco does.
    const macEditing = ['edit.findNext', 'edit.findNext', 'edit.findPrevious', 'edit.findPrevious', 'edit.goToLine', 'edit.makeUppercase', 'edit.makeLowercase', ...bookmarksAndSnippets]
    const clipboard = ['edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll'], display = ['view.zoomIn', 'view.zoomIn', 'view.zoomOut', 'view.resetZoom', 'view.toggleFullScreen', 'developer.toggleDevTools']
    // Search in results in a grid: Ctrl+F, then F3 and Shift+F3 (on macOS also ⌘G and ⇧⌘G, as Find Next has).
    // Alt+Down in a grid opens the header funnel's popover for the active cell's column; Ctrl/⌘+Shift+L clears its filters.
    // Ctrl+Alt+Page Down and Up step through the results, with Shift through a result's views; in the output panes also
    // Ctrl+Page Down and Up (not on macOS, as for queries) and Ctrl/⌘+1 to 9. Ctrl/⌘+Shift+O opens Go to Result.
    const resultJumps = ['output.goToResult1', 'output.goToResult2', 'output.goToResult3', 'output.goToResult4', 'output.goToResult5', 'output.goToResult6', 'output.goToResult7', 'output.goToResult8', 'output.goToLastResult']
    const resultTabs = ['output.nextResult', 'output.nextResult', 'output.previousResult', 'output.previousResult', ...resultJumps, 'output.nextResultView', 'output.previousResultView', 'output.goToResult']
    const macResultTabs = ['output.nextResult', 'output.previousResult', ...resultJumps, 'output.nextResultView', 'output.previousResultView', 'output.goToResult']
    // Ctrl/⌘+1 to 9 pick query tabs outside the output panes and object inspectors.
    const queryJumps = ['document.goToQuery1', 'document.goToQuery2', 'document.goToQuery3', 'document.goToQuery4', 'document.goToQuery5', 'document.goToQuery6', 'document.goToQuery7', 'document.goToQuery8', 'document.goToLastQuery']
    const inspectorJumps = ['inspector.goToTab1', 'inspector.goToTab2', 'inspector.goToTab3', 'inspector.goToTab4', 'inspector.goToTab5', 'inspector.goToTab6', 'inspector.goToTab7', 'inspector.goToTab8', 'inspector.goToLastTab']
    const output = ['output.copy', 'output.copyWithHeaders', 'output.selectAll', 'output.saveResultsAs', 'output.find', 'output.findNext', 'output.findPrevious', 'output.filterColumnValues', 'output.clearFilters', 'output.highlightRows', 'output.compareNextDifference', 'output.comparePreviousDifference', ...resultTabs]
    const macOutput = ['output.copy', 'output.copyWithHeaders', 'output.selectAll', 'output.saveResultsAs', 'output.find', 'output.findNext', 'output.findNext', 'output.findPrevious', 'output.findPrevious', 'output.filterColumnValues', 'output.clearFilters', 'output.highlightRows', 'output.compareNextDifference', 'output.comparePreviousDifference', ...macResultTabs]
    // A Search Objects result's Copy Name (the clipboard's key, which the list runs) and Copy Fully Qualified Name.
    const search = ['search.copyName', 'search.copyQualifiedName', 'plan.copyOperator']
    const ssisCanvasCommon = ['ssisCanvas.save', 'ssisCanvas.delete', 'ssisCanvas.delete', 'ssisCanvas.selectAll', 'ssisCanvas.zoomFit', 'ssisCanvas.zoomIn', 'ssisCanvas.zoomOut', 'ssisCanvas.resetZoom', 'ssisCanvas.runPackage', 'ssisCanvas.stopExecution', 'ssisCanvas.nudgeUp', 'ssisCanvas.nudgeDown', 'ssisCanvas.nudgeLeft', 'ssisCanvas.nudgeRight', 'ssisCanvas.nudgeUpLarge', 'ssisCanvas.nudgeDownLarge', 'ssisCanvas.nudgeLeftLarge', 'ssisCanvas.nudgeRightLarge', 'ssisCanvas.selectNext', 'ssisCanvas.selectPrevious', 'ssisCanvas.rename', 'ssisCanvas.editScript', 'ssisCanvas.edit', 'ssis.findInSolution', 'ssis.findAllReferences', 'ssisDataViewer.find']
    const ssisCanvas = ['ssisCanvas.undo', 'ssisCanvas.redo', 'ssisCanvas.redo', ...ssisCanvasCommon]
    const macSsisCanvas = ['ssisCanvas.undo', 'ssisCanvas.redo', ...ssisCanvasCommon]
    const groups = ['editor.splitRight', 'editor.splitDown', 'editor.moveToNextGroup', 'editor.moveToPreviousGroup', 'editor.focusNextGroup', 'editor.focusPreviousGroup']
    const monitor = ['activity.refresh', 'activity.nextPane', 'activity.previousPane', 'activity.close']
    for (const platform of ['win32', 'linux'] as const) {
      expect(defaultRules(platform).map(rule => rule.command)).toEqual(['file.new', 'file.open', 'file.save', 'file.saveAll', 'file.close', 'file.close', 'file.close', 'file.close', 'file.reopenClosed', 'window.close', 'edit.undo', 'edit.redo', 'edit.redo', ...clipboard,
        'window.explorer', 'view.toggleResultsPane', 'window.switchPane', 'window.switchPane', 'query.execute', 'query.execute', 'query.execute', 'query.execute', 'query.executeStatementAtCaret', 'query.cancel', 'query.parse', 'query.includeActualPlan', 'query.estimatePlan', 'query.includeClientStatistics', 'workbench.showCommands', 'workbench.showCommands', 'workbench.showContextMenu',
        'workbench.showContextMenu', 'workspace.toggle', 'workbench.quickOpen', 'explorer.refresh', 'explorer.focusSearch', 'explorer.focusSearch', 'explorer.moveServerUp', 'explorer.moveServerDown', 'explorer.rename', 'explorer.delete', 'tableDesigner.properties', 'ssis.refreshOperations', 'ssis.openExecution', 'ssis.goBack', 'ssis.goForward', 'agent.refreshJobs', 'agent.refreshFleetJobs', 'agent.openJob', 'agentJob.moveStepUp', 'agentJob.moveStepDown', 'agentJob.editStep', 'agentJob.deleteStep', 'bigquery.jobDetails', 'bigquery.refreshJobs', 'ssis.refreshProperties', 'explorer.peek', 'explorer.peek', 'explorer.toggleMultiSelect', 'explorer.toggleMultiSelect', 'explorer.openPeekTab', 'explorer.openPeekTab', 'peek.refresh',
        'query.changeDatabase', 'document.next', 'document.next', 'document.previous', 'document.previous', ...queryJumps, ...inspectorJumps, 'document.moveLeft', 'document.moveRight', 'document.rename', ...groups, 'editor.toggleWordWrap', 'editor.toggleOvertype', ...native, ...editing, ...monitor, 'options.focusSearch', ...display, ...output, 'ssisWindow.properties', 'ssisWindow.properties', ...platform === 'win32' ? ['workbench.search'] : [], 'view.queryHistory', ...search, ...ssisCanvas])
    }
    expect(defaultRules('darwin').map(rule => rule.command)).toEqual(['file.new', 'file.open', 'file.save', 'file.saveAs', 'file.saveAll', 'file.close', 'file.close', 'file.close', 'file.reopenClosed', 'edit.undo', 'edit.redo', ...clipboard, 'window.explorer', 'view.toggleResultsPane', 'window.switchPane', 'window.switchPane',
      'query.execute', 'query.execute', 'query.execute', 'query.executeStatementAtCaret', 'query.parse', 'query.estimatePlan', 'workbench.showCommands', 'workbench.showCommands', 'workbench.showContextMenu', 'workspace.toggle', 'workbench.quickOpen', 'explorer.refresh', 'explorer.focusSearch', 'explorer.focusSearch', 'explorer.moveServerUp', 'explorer.moveServerDown', 'explorer.rename', 'explorer.delete', 'explorer.delete', 'explorer.properties', 'tableDesigner.properties', 'ssis.refreshOperations', 'ssis.openExecution', 'ssis.goBack', 'ssis.goForward', 'agent.refreshJobs', 'agent.refreshFleetJobs', 'agent.openJob', 'agentJob.moveStepUp', 'agentJob.moveStepDown', 'agentJob.editStep', 'agentJob.deleteStep', 'agentJob.deleteStep', 'bigquery.jobDetails', 'bigquery.refreshJobs', 'ssis.refreshProperties', 'explorer.peek', 'explorer.peek', 'explorer.toggleMultiSelect', 'explorer.openPeekTab', 'explorer.openPeekTab', 'peek.refresh', 'query.changeDatabase',
      'document.next', 'document.previous', ...queryJumps, ...inspectorJumps, 'document.moveLeft', 'document.moveRight', 'document.rename', ...groups, ...macNative, ...macEditing, 'activity.open', ...monitor,
      'preferences.options', 'options.focusSearch', ...display, ...macOutput, 'ssisWindow.properties', 'ssisWindow.properties', 'view.queryHistory', ...search, ...macSsisCanvas])
    expect(defaultRules('win32').find(rule => rule.command === 'window.close')?.chords).toEqual(['alt+f4'])
    expect(defaultRules('linux').find(rule => rule.command === 'window.close')?.chords).toEqual(['ctrl+q'])
    // Space in Object Explorer peeks objects and toggles server selection when a server row has focus; Ctrl+Space toggles on Win/Linux only.
    for (const platform of platforms) {
      expect(commandFor(event(' ', 'Space'), platform, { explorerFocus: true, explorerServerFocus: false })).toBe('explorer.peek')
      expect(commandFor(event(' ', 'Space'), platform, { explorerFocus: true, explorerServerFocus: true })).toBe('explorer.toggleMultiSelect')
      expect(commandFor(event(' ', 'Space'), platform, { explorerFocus: true, explorerTypeAhead: true, explorerServerFocus: true })).toBeUndefined()
      expect(commandFor(event(' ', 'Space', { ctrlKey: true }), platform, { explorerFocus: true })).toBe(platform === 'darwin' ? undefined : 'explorer.toggleMultiSelect')
    }
  })
  it('pick the first one-chord rule as the primary, native or not', () => {
    expect(primaryRule('edit.redo', 'win32')).toMatchObject({ chords: ['ctrl+y'], native: true })
    expect(primaryRule('edit.redo', 'darwin')).toMatchObject({ chords: ['shift+meta+z'], native: true })
    expect(primaryRule('query.execute', 'linux')).toMatchObject({ chords: ['f5'], whenSource: 'editorFocus || queryBarFocus', native: false })
    expect(primaryRule('file.saveAs', 'darwin')?.chords).toEqual(['shift+meta+s'])
    expect(primaryRule('window.explorer', 'win32')?.chords).toEqual(['f8'])
    expect(primaryRule('file.close', 'linux')?.chords).toEqual(['ctrl+w'])
    expect(primaryRule('query.cancel', 'win32')?.chords).toEqual(['alt+pause'])
    expect(primaryRule('query.cancel', 'darwin')).toBeUndefined()
    // Two-part chords have no single-key label or accelerator.
    expect(primaryRule('edit.commentLines', 'win32')).toBeUndefined()
    expect(primaryRule('window.editor', 'win32')).toBeUndefined()
  })
  it('leave native keys out of the dispatch table', () => {
    for (const platform of platforms) {
      const table = workbenchRules(defaultRules(platform))
      expect([...table.values()].flat().every(rule => !rule.native && rule.chords.length === 1), platform).toBe(true)
      const undoChord = platform === 'darwin' ? 'meta+z' : 'ctrl+z'
      expect(table.get(undoChord)?.map(rule => rule.command), platform).toEqual(['ssisCanvas.undo'])
      expect(table.get(undoChord)?.[0]?.whenSource, platform).toBe('ssisCanvasFocus && !textInputFocus')
      expect([...table.values()].flat().some(rule => rule.command === 'edit.undo' || rule.command === 'edit.redo'), platform).toBe(false)
    }
  })
  // Before PR2, main's before-input-event and bindFileShortcuts mapped Ctrl/⌘ letters through fileShortcut (this table),
  // and Monaco's addAction bound F5 and Ctrl/⌘+Enter in the editor; the catalogue must give the same commands. Ctrl/⌘
  // letters it left alone stay unbound, except the keys PR2 and PR3 add: the palette, Change Database, and the results
  // pane toggle (SSMS) everywhere, and the SSMS Execute key in the editor on Windows and Linux.
  it('match the legacy file shortcuts and editor actions', () => {
    const legacy: Readonly<Record<string, CommandId>> = { n: 'file.new', o: 'file.open', s: 'file.save', w: 'file.close' }
    // SSMS's Save All took Ctrl+Shift+S from Save As, which keeps ⇧⌘S on macOS (where Save All is ⌥⌘S).
    const saveKeys: Readonly<Record<Platform, CommandId>> = { win32: 'file.saveAll', linux: 'file.saveAll', darwin: 'file.saveAs' }
    // Ctrl/⌘+Shift+F focuses Object Explorer's search box; Ctrl/⌘+Shift+T reopens a closed query; Ctrl/⌘+Shift+O is Go to
    // Result (VS Code's Go to Symbol key).
    const palette: Readonly<Record<string, CommandId>> = { p: 'workbench.quickOpen', 'shift+p': 'workbench.showCommands', u: 'query.changeDatabase', r: 'view.toggleResultsPane', 'shift+f': 'explorer.focusSearch', 'shift+t': 'file.reopenClosed', 'shift+o': 'output.goToResult' }
    // Go To Line is Ctrl+G in the editor; Make Uppercase and Lowercase need its text focused, which editorFocus alone is not.
    const added: Readonly<Record<Platform, Readonly<Record<string, CommandId>>>> = { win32: { e: 'query.execute', g: 'edit.goToLine', m: 'query.includeActualPlan', l: 'query.estimatePlan' }, linux: { e: 'query.execute', g: 'edit.goToLine', m: 'query.includeActualPlan', l: 'query.estimatePlan' }, darwin: { l: 'query.estimatePlan' } }
    // SSMS's search box key; Linux and macOS quit with it.
    const search: Readonly<Record<Platform, Readonly<Record<string, CommandId>>>> = { win32: { q: 'workbench.search' }, linux: {}, darwin: {} }
    for (const platform of platforms) {
      const primary = platform === 'darwin' ? 'metaKey' : 'ctrlKey'
      for (const character of 'abcdefghijklmnopqrstuvwxyz') for (const shiftKey of [false, true]) {
        const input = event(shiftKey ? character.toUpperCase() : character, letter(character), { [primary]: true, shiftKey })
        const name = `${shiftKey ? 'shift+' : ''}${character}`
        expect(commandFor(input, platform), `${platform} ${name}`).toBe(name === 'shift+s' ? saveKeys[platform] : legacy[name] ?? palette[name] ?? search[platform][name])
        if (!shiftKey) expect(commandFor(input, platform, { editorFocus: true }), `${platform} ${name} in the editor`).toBe(legacy[name] ?? palette[name] ?? search[platform][name] ?? added[platform][name])
        for (const extra of ['altKey', platform === 'darwin' ? 'ctrlKey' : 'metaKey']) {
          // ⌥⌘S is Save All on macOS, and ⌥⌘A the Activity Monitor (SSMS's Ctrl+Alt+A, which AltGr takes elsewhere).
          const saveAll = platform === 'darwin' && extra === 'altKey' && !shiftKey ? ({ s: 'file.saveAll', a: 'activity.open' } as Record<string, CommandId>)[character] : undefined
          expect(commandFor(event(character, letter(character), { [primary]: true, shiftKey, [extra]: true }), platform), `${platform} ${extra} ${character}`).toBe(saveAll)
        }
      }
      const enter = event('Enter', 'Enter', { [primary]: true }), f5 = event('F5', 'F5')
      const open = event('Enter', 'Enter')
      expect(commandFor(open, platform, { activeDocumentIsSsisOperations: true, liveGridFocus: true, ssisPlace: 'list' })).toBe('ssis.openExecution')
      expect(commandFor(open, platform, { activeDocumentIsSsisOperations: true, liveGridFocus: true, ssisPlace: 'execution' })).toBeUndefined()
      expect(commandFor(open, platform, { activeDocumentIsJobActivity: true, liveGridFocus: true })).toBe('agent.openJob')
      expect(commandFor(open, platform, { activeDocumentIsJobHistory: true, liveGridFocus: true })).toBe('bigquery.jobDetails')
      expect(commandFor(f5, platform, { editorFocus: true })).toBe('query.execute')
      expect(commandFor(enter, platform, { editorFocus: true, inputFocus: true })).toBe('query.execute')
      // F5 runs the query from its output (a grid, Messages, a plan's button or box), as SSMS does; Enter there is the output's.
      for (const focus of [{ outputGridFocus: true, resultsFocus: true }, { messagesFocus: true }, { planOutlineFocus: true }, { inputFocus: true, textInputFocus: true }, {}]) {
        expect(commandFor(f5, platform, { activePanel: 'output', ...focus })).toBe('query.execute')
        expect(commandFor(enter, platform, { activePanel: 'output', ...focus })).toBeUndefined()
      }
      // The query's bar shows F5 on Execute: its keys run the query from the bar's buttons and lists too.
      for (const focus of [{ activePanel: 'editor', queryBarFocus: true }, { activePanel: 'editor', queryBarFocus: true, inputFocus: true }] as const) {
        expect(commandFor(f5, platform, focus)).toBe('query.execute')
        expect(commandFor(enter, platform, focus)).toBe('query.execute')
      }
      expect(commandFor(f5, platform, { activePanel: 'editor' })).toBeUndefined()
      expect(commandFor(enter, platform, {})).toBeUndefined()
    }
    expect(commandFor(event('n', 'KeyN', { ctrlKey: true, altKey: true }), 'win32')).toBeUndefined()
    expect(commandFor(event('n', 'KeyN', { ctrlKey: true, metaKey: true }), 'linux')).toBeUndefined()
    expect(commandFor(event('n', 'KeyN', { ctrlKey: true }), 'darwin')).toBeUndefined()
  })
})

describe('reserved keys', () => {
  it('list canonical chords only', () => {
    for (const platform of platforms) for (const chord of reservedChords(platform).keys()) expect(parseKeySpec(chord, platform), `${platform} ${chord}`).toEqual([chord])
  })
  it('cover every menu mnemonic and the editor chord prefix', () => {
    for (const platform of ['win32', 'linux'] as const) {
      for (const menu of applicationMenus) expect(reservedReason(`alt+${menu.mnemonic}`, platform), menu.id).toBe('opens a menu')
      expect(reservedReason('ctrl+k', platform)).toBeDefined()
    }
    expect(reservedReason('meta+k', 'darwin')).toBeDefined()
  })
  it('protect AltGr on Windows and Linux and ⌥ typing on macOS', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(reservedReason('ctrl+alt+n', platform)).toBe('AltGr types characters with Ctrl+Alt')
      expect(reservedReason('ctrl+shift+alt+e', platform)).toBe('AltGr types characters with Ctrl+Alt')
      expect(reservedReason('ctrl+alt+f5', platform)).toBeUndefined()
      expect(reservedReason('alt+z', platform)).toBeUndefined()
    }
    for (const chord of ['alt+p', 'shift+alt+2', 'alt+/', 'alt+space']) expect(reservedReason(chord, 'darwin'), chord).toBe('⌥ types characters on macOS')
    for (const chord of ['alt+f5', 'alt+meta+n', 'ctrl+alt+p', 'alt+enter']) expect(reservedReason(chord, 'darwin'), chord).toBeUndefined()
    expect(reservedReason('ctrl+alt+n', 'darwin')).toBeUndefined()
  })
  it('follow Electron and Monaco per platform', () => {
    expect(reservedReason('ctrl+q', 'linux')).toBeDefined()
    expect(reservedReason('ctrl+q', 'win32')).toBeUndefined()
    expect(reservedReason('ctrl+shift+a', 'linux')).toBeDefined()
    expect(reservedReason('ctrl+shift+a', 'win32')).toBeUndefined()
    expect(reservedReason('meta+q', 'darwin')).toBeDefined()
    expect(reservedReason('ctrl+e', 'darwin')).toBe('an emacs editing key')
    expect(reservedReason('ctrl+e', 'win32')).toBeUndefined()
  })
})
