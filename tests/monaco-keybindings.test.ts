// @vitest-environment happy-dom
// The runtime checks below load the real Monaco, which needs a DOM; the drift checks only read files.
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { loadMonaco, loadMonacoFor, monacoKeyRows, omittedContextKeys, renderMonacoKeys, reviewedImports, type LoadedMonaco } from './fixtures/monaco-runtime'
import { monacoKeyRules, monacoRuleWhen } from '../src/shared/commands/monaco-keys.generated'
import { closePeekCardCommand, peekCardContextKey, registerPeekCardEscape } from '../src/renderer/src/languages/EditorPeekService'
import { markListed, registerSuggestEnter, suggestControllerId, suggestEnterNewLineCommand, suggestKeepsWordContextKey, watchSuggestFocus } from '../src/renderer/src/languages/suggest-enter'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { registerEditorBridge, shadowedMonacoChords, unbindShadowedMonacoChords } from '../src/renderer/src/editor/keybinding-bridge'
import { bridgeRules, defaultRules, nativeChordPrefixes, parseKeySpec, platforms, reservedReason, workbenchRules, type Platform } from '../src/shared/commands/keybindings'

/**
 * Keybinding drift against Monaco. The workbench dispatcher runs before Monaco (a capture listener on window), so a
 * workbench key that Monaco also binds silently takes it from the editor. This reads every keybinding in the Monaco
 * modules the renderer loads and fails when a workbench key collides without a reviewed reason.
 */
const monacoRoot = join('node_modules', 'monaco-editor', 'esm', 'vs')
/** Workbench keys Monaco also binds, each with the reason the workbench may have it. Unused entries fail the test. */
const monacoShadowAllowlist: Readonly<Record<string, string>> = {
  'mod+enter': 'query.execute owns it in the editor, as addAction did (⌘↩ is replace-all in the macOS find widget)',
  'mod+shift+enter': 'query.executeStatementAtCaret owns it in SQL editors and query bars; Monaco\'s editor.action.insertLineBefore remains runnable via F1 and remappable in Options › Shortcuts',
  'mod+shift+r': "edit.refreshIntelliSense (Refresh Local Cache) owns Ctrl+Shift+R / ⇧⌘R in SQL editors (SSMS standard); Monaco's Refactor action (editor.action.refactor) remains runnable via Quick Fix (Ctrl+. / ⌘.)",
  'f8': 'Show Object Explorer, as in SSMS; Monaco\'s next-problem has nothing to visit, because the SQL language reports no markers',
  'ctrl+e': 'Execute (Windows and Linux only, as in SSMS); Monaco binds ⌘E (find with selection) and ⌃E only on macOS',
  'ctrl+pageup': 'Previous Query (Windows and Linux only); Monaco binds ⌘PageUp only on macOS and Alt+PageUp elsewhere',
  'ctrl+pagedown': 'Next Query (Windows and Linux only); Monaco binds ⌘PageDown only on macOS and Alt+PageDown elsewhere',
  'shift+f10': "workbench.showContextMenu replaces Monaco's menu (contextmenu: false), so Shift+F10 opens the workbench's editor menu",
  'contextmenu': 'the context-menu key, likewise (Windows and Linux)',
  'delete': "Delete in Object Explorer's tree only (activePanel == 'explorer' && !textInputFocus && !searchHitsFocus), and Close Query on a focused document tab (documentTabFocus && !inputFocus); Monaco's deleteRight acts in editor text",
  'backspace': "Close Query on a focused document tab (documentTabFocus && !inputFocus), as Dockview's tabs close; Monaco's deleteLeft acts in editor text",
  'cmd+backspace': "Delete in Object Explorer's tree on macOS, as in Finder; Monaco's deleteWordLeft acts in editor text",
  'ctrl+g': 'Go To Line, as in SSMS (Windows and Linux); Monaco binds ⌘G (next match) only on macOS',
  'f4': "The table designer's Properties (designerFocus): its grid is outside the editor, so Monaco's next reference keeps F4 in editor text",
  'f12': "Go To Definition in a SQL editor (editorTextFocus || peekEditorFocus), as in SSMS: KeybindingService takes it first, and Monaco's revealDefinition would only open the provider's varia-object: URI, a model the standalone editor does not have",
  'alt+f12': "Peek in Object Explorer's tree (activePanel == 'explorer' && !inputFocus && !searchHitsFocus), as VS Code's Peek Definition, and Peek Definition in a SQL editor (editorTextFocus || peekEditorFocus), which KeybindingService takes before Monaco's peek",
  'space': "Peek and Toggle Server Selection on Space in Object Explorer's tree only (explorerFocus && !textInputFocus && !explorerTypeAhead, split by explorerServerFocus); Monaco's widgets keep Space in editor text",
  'ctrl+space': "Toggle Server Selection in Object Explorer's tree only (explorerFocus && !textInputFocus); Monaco's suggest widget keeps Ctrl+Space in editor text",
  'mod+c': "Copy in a results grid only (outputGridFocus): the grid is outside the editor, so Monaco's clipboard keeps the key in editor text",
  'mod+a': "Select All in a results grid or Messages only (outputGridFocus || messagesFocus), both outside the editor; Monaco's Select All keeps the key in editor text",
  'cmd+e': "Search Options in the Options dialog only (optionsDialogFocus, a modal key); Monaco's find with selection keeps ⌘E in editor text",
  'cmd+i': "Properties in Object Explorer only (activePanel == 'explorer' && !textInputFocus && !searchHitsFocus): Monaco's suggestion trigger keeps ⌘I in editor text",
  'mod+f': "Find in Results in a results grid only (outputGridFocus): the grid is outside the editor, so Monaco's find keeps the key in editor text",
  'alt+left': "Integration Services Go Back (Windows and Linux) only in its document outside text input (activeDocumentIsSsisOperations && !textInputFocus); Monaco's cursor word moves keep Alt+Left in editor text",
  'alt+right': "Integration Services Go Forward, likewise; Monaco keeps Alt+Right in editor text",
  'f3': "Find Next in Results in a results grid only (outputGridFocus); Monaco's next match keeps F3 in editor text",
  'shift+f3': "Find Previous in Results in a results grid only (outputGridFocus); Monaco's previous match keeps Shift+F3 in editor text",
  'cmd+g': "Find Next in Results on macOS in a results grid only (outputGridFocus); Monaco's ⌘G keeps it in editor text",
  'shift+cmd+g': "Find Previous in Results on macOS in a results grid only (outputGridFocus); Monaco's ⇧⌘G keeps it in editor text",
  'alt+down': "Filter Column Values in a results grid only (outputGridFocus), Excel's key for a column's filter list, and Move Down on a server in Object Explorer's tree (explorerFocus && !textInputFocus): and Move Step Down in a job's Steps section (agentStepsFocus, false in the step's command editor): all are outside editor text, so Monaco's hover scrolling and input history keep Alt+Down there",
  'alt+up': "Move Up on a server in Object Explorer's tree (explorerFocus && !textInputFocus) and Move Step Up in a job's Steps section (agentStepsFocus, false in the step's command editor): both are outside editor text, so Monaco's hover scrolling and input history keep Alt+Up in editor text",
  'ctrl+shift+alt+pagedown': "Next Result View outside text (!textInputFocus): Monaco's column selection by page (Windows only) keeps the key in editor text and inputs",
  'ctrl+shift+alt+pageup': "Previous Result View outside text (!textInputFocus), likewise",
  'enter': "Open Job in Job Activity Monitor's jobs grid only (activeDocumentIsJobActivity && liveGridFocus): the grid is outside the editor, so Monaco's Enter keeps it in editor text and its widgets",
  'shift+escape': "Close Activity Monitor (activityMonitorFocus), SSMS's key: the monitor is outside the editor, so Monaco's Shift+Escape (closing a widget, leaving a snippet) keeps it in editor text",
  'mod+shift+l': "Make Lowercase (SSMS, editorTextFocus) and Clear Filters in a results grid (outputGridFocus); Change All Occurrences keeps Ctrl+F2 / ⌘F2",
  'mod+[': "Toggle Brackets in a SQL editor (editorTextFocus) and Integration Services Go Back on macOS (!textInputFocus); Shift+Tab handles outdenting in editor text",
  'meta+]': "Integration Services Go Forward on macOS only outside text input (activeDocumentIsSsisOperations && !textInputFocus); Monaco's Indent Line keeps ⌘] in editor text",
  'shift+f12': "Find All SSIS References on ssisOnlyWorkspace only: Monaco's go-to-references keeps Shift+F12 in SQL Workbench editors",
  'mod+z': "Undo on SSIS Studio canvas only (ssisOnlyWorkspace, ssisCanvasFocus && !textInputFocus): Monaco keeps Undo in every text/script editor",
  'ctrl+y': "Redo on SSIS Studio canvas on Windows/Linux only (ssisOnlyWorkspace, ssisCanvasFocus && !textInputFocus): Monaco keeps Redo in every text/script editor",
  'mod+shift+z': "Redo on SSIS Studio canvas only (ssisOnlyWorkspace, ssisCanvasFocus && !textInputFocus): Monaco keeps Redo in every text/script editor",
  'up': "Nudge selected SSIS canvas nodes up (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Up in every editor and widget",
  'down': "Nudge selected SSIS canvas nodes down (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Down in every editor and widget",
  'left': "Nudge selected SSIS canvas nodes left (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Left in every editor and widget",
  'right': "Nudge selected SSIS canvas nodes right (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Right in every editor and widget",
  'shift+up': "Nudge selected SSIS canvas nodes up 32px (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Shift+Up in every editor",
  'shift+down': "Nudge selected SSIS canvas nodes down 32px (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Shift+Down in every editor",
  'shift+left': "Nudge selected SSIS canvas nodes left 32px (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Shift+Left in every editor",
  'shift+right': "Nudge selected SSIS canvas nodes right 32px (ssisOnlyWorkspace, ssisCanvasSurfaceFocus && !textInputFocus): Monaco keeps Shift+Right in every editor",
  'f7': "Edit Script on SSIS Studio canvas only (ssisOnlyWorkspace, ssisCanvasFocus && !textInputFocus): Monaco keeps F7 (Next Diff) in every editor",
  'alt+enter': "Show SSIS Properties on ssisOnlyWorkspace only (!editorFocus && !textInputFocus): Monaco's Find widget keeps Alt+Enter (select all matches) in every editor"
}

const keyNames: Readonly<Record<string, string>> = {
  Enter: 'enter', Escape: 'escape', Tab: 'tab', Space: 'space', Backspace: 'backspace', Delete: 'delete', Insert: 'insert', Home: 'home', End: 'end',
  PageUp: 'pageup', PageDown: 'pagedown', UpArrow: 'up', DownArrow: 'down', LeftArrow: 'left', RightArrow: 'right', PauseBreak: 'pause', ContextMenu: 'contextmenu',
  Slash: '/', Backslash: '\\', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Backquote: '`'
}
function keyName(code: string): string | undefined {
  const match = /^(?:Key([A-Z])|Digit([0-9])|(F[0-9]{1,2}))$/.exec(code)
  return match ? (match[1] ?? match[2] ?? match[3]).toLowerCase() : keyNames[code]
}

/** Every module reachable from `entries` through relative static imports. */
function moduleClosure(entries: readonly string[]): string[] {
  const seen = new Set<string>(), queue = [...entries]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const match of readFileSync(file, 'utf8').matchAll(/(?:^|[;\s])(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"](\.{1,2}\/[^'"]+\.js)['"]/g)) {
      const target = resolve(dirname(file), match[1])
      if (existsSync(target)) queue.push(target)
    }
  }
  return [...seen].sort()
}

const part = String.raw`(?:\d+ \/\* KeyMod\.\w+ \*\/\s*\|\s*)*\d+ \/\* KeyCode\.\w+ \*\/`
/**
 * The chords bound anywhere in `files`, in Monaco's `N /* KeyMod.X *\/ | N /* KeyCode.Y *\/` output, resolved for
 * `platform`. Bindings in `mac:`, `win:`, and `linux:` blocks are treated as applying everywhere, which over-reports
 * safely. CtrlCmd is Ctrl, or ⌘ on macOS; WinCtrl is the Windows/Super key, or Ctrl on macOS.
 */
function monacoChords(files: readonly string[], platform: Platform): Map<string, Set<string>> {
  const modifier: Readonly<Record<string, string>> = { CtrlCmd: platform === 'darwin' ? 'meta' : 'ctrl', WinCtrl: platform === 'darwin' ? 'ctrl' : 'meta', Shift: 'shift', Alt: 'alt' }
  const order = ['ctrl', 'shift', 'alt', 'meta']
  const chord = (source: string) => {
    const key = keyName(/KeyCode\.(\w+)/.exec(source)![1])
    if (!key) return undefined
    const pressed = new Set([...source.matchAll(/KeyMod\.(\w+)/g)].map(match => modifier[match[1]]))
    return [...order.filter(name => pressed.has(name)), key].join('+')
  }
  const found = new Map<string, Set<string>>()
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    if (!source.includes('primary:')) continue
    for (const match of source.matchAll(new RegExp(String.raw`KeyChord\(\s*(${part})\s*,\s*(${part})\s*\)|(${part})`, 'g'))) {
      const parts = match[3] ? [chord(match[3])] : [chord(match[1]), chord(match[2])]
      if (parts.some(value => value === undefined)) continue
      const text = parts.join(' ')
      if (!found.has(text)) found.set(text, new Set())
      found.get(text)!.add(relative(monacoRoot, file))
    }
    // folding.js registers Fold Level 1..7 with a loop (`KeyCode.Digit0 + i`).
    if (source.includes('21 /* KeyCode.Digit0 */ + i')) {
      const mod = platform === 'darwin' ? 'meta' : 'ctrl'
      for (let level = 1; level <= 7; level++) {
        const text = `${mod}+k ${mod}+${level}`
        if (!found.has(text)) found.set(text, new Set())
        found.get(text)!.add(relative(monacoRoot, file))
      }
    }
  }
  return found
}

const files = moduleClosure(reviewedImports.map(specifier => join(monacoRoot, specifier.slice('monaco-editor/'.length))))
const chordsByPlatform = new Map(platforms.map(platform => [platform, monacoChords(files, platform)]))

describe('Monaco keybinding drift', () => {
  it('reviews every Monaco module start.tsx imports', () => {
    const source = readFileSync(join('src', 'renderer', 'src', 'start.tsx'), 'utf8')
    const imports = [...source.matchAll(/^import\s+(?:[^'"]*\sfrom\s+)?['"](monaco-editor\/[^'"?]+)['"]/gm)].map(match => match[1])
    expect(imports).toEqual(reviewedImports)
  })
  it('reads the keys Monaco binds today', () => {
    const win = chordsByPlatform.get('win32')!, mac = chordsByPlatform.get('darwin')!
    for (const chord of ['ctrl+f', 'ctrl+h', 'f3', 'shift+f3', 'alt+enter', 'ctrl+/', 'shift+alt+a', 'ctrl+z', 'ctrl+y', 'ctrl+shift+z', 'alt+c', 'ctrl+enter', 'f8', 'ctrl+k ctrl+c', 'ctrl+k ctrl+u', 'ctrl+k ctrl+i']) {
      expect(win.has(chord), chord).toBe(true)
    }
    for (const chord of ['meta+f', 'alt+meta+f', 'meta+e', 'ctrl+e', 'ctrl+p', 'meta+k meta+c', 'shift+meta+z']) expect(mac.has(chord), chord).toBe(true)
    expect(files.length).toBeGreaterThan(100)
  })
  it.each(platforms)('leaves Monaco its keys on %s unless a collision is reviewed', platform => {
    const monaco = chordsByPlatform.get(platform)!
    const allowed = new Set(Object.keys(monacoShadowAllowlist).map(spec => parseKeySpec(spec, platform).join(' ')))
    const collisions = [...workbenchRules(defaultRules(platform))].flatMap(([chord, rules]) => monaco.has(chord) && !allowed.has(chord)
      ? [`${chord} (${rules.map(rule => rule.command).join(', ')}) is bound by ${[...monaco.get(chord)!].join(', ')}`] : [])
    expect(collisions).toEqual([])
  })
  it('keeps every allowlist entry in use', () => {
    for (const spec of Object.keys(monacoShadowAllowlist)) {
      const used = platforms.some(platform => {
        const chord = parseKeySpec(spec, platform).join(' ')
        return chordsByPlatform.get(platform)!.has(chord) && workbenchRules(defaultRules(platform)).has(chord)
      })
      expect(used, spec).toBe(true)
    }
  })
  it.each(platforms)("reserves Monaco's chord prefixes on %s", platform => {
    const prefixes = new Set([...chordsByPlatform.get(platform)!.keys()].filter(chord => chord.includes(' ')).map(chord => chord.split(' ')[0]))
    expect([...prefixes]).toEqual([platform === 'darwin' ? 'meta+k' : 'ctrl+k'])
    for (const prefix of prefixes) expect(reservedReason(prefix, platform), prefix).toBeDefined()
    // The dispatcher passes the key after these through to Monaco, so Monaco's chords keep working in editor text.
    expect([...nativeChordPrefixes(platform)]).toEqual([...prefixes])
  })
  it.each(platforms)('labels only keys Monaco really binds as native on %s', platform => {
    const monaco = chordsByPlatform.get(platform)!
    // Electron dispatches the keys of role-backed commands (Zoom In, Exit): their native menu items carry them.
    // Bridge rules are Varia's chords, which Monaco dispatches only because Varia registers them (registerEditorBridge).
    for (const rule of defaultRules(platform).filter(rule => rule.native && !rule.bridge && !commandDescriptor(rule.command).role)) expect(monaco.has(rule.chords.join(' ')), `${rule.command} ${rule.chords.join(' ')}`).toBe(true)
  })
  it.each(platforms)('bridge chords are free in Monaco or explicitly unbound on %s', platform => {
    // A Monaco contrib that binds a bridge chord (linesOperations' Ctrl+K Ctrl+X, folding's Ctrl+K Ctrl+L) must be
    // explicitly unbound in shadowedMonacoChords so Varia's SSMS chord wins without racing the contrib default.
    const monaco = chordsByPlatform.get(platform)!
    const mod = platform === 'darwin' ? 'meta' : 'ctrl'
    const unbound = new Set(shadowedMonacoChords.map(entry => entry.chords.map(chord => chord.replaceAll('mod', mod)).join(' ')))
    expect(bridgeRules(platform).filter(rule => monaco.has(rule.chords.join(' ')) && !unbound.has(rule.chords.join(' '))).map(rule => `${rule.command} ${rule.chords.join(' ')} is bound by ${[...monaco.get(rule.chords.join(' '))!].join(', ')}`)).toEqual([])
    for (const chord of unbound) expect(monaco.has(chord), `unused shadowedMonacoChords entry: ${chord}`).toBe(true)
  })
  it.each(platforms)('bridge chords start with the native chord prefix on %s', platform => {
    const rules = bridgeRules(platform)
    expect(rules.length).toBeGreaterThan(0)
    for (const rule of rules) expect([rule.chords.length, nativeChordPrefixes(platform).has(rule.chords[0])], rule.command).toEqual([2, true])
  })
  it("turns Monaco's own context menu off, so Shift+F10 and right-clicks show only the workbench's", () => {
    expect(readFileSync(join('src', 'renderer', 'src', 'editor', 'create-editor.ts'), 'utf8')).toMatch(/\bcontextmenu: false\b/)
    for (const platform of platforms) expect(workbenchRules(defaultRules(platform)).get('shift+f10')?.map(rule => [rule.command, rule.modal]), platform).toEqual([['workbench.showContextMenu', true]])
  })
  it('leaves Ctrl+R and ⌘R to the results pane toggle and Ctrl+Shift+R / ⇧⌘R to Refresh IntelliSense', () => {
    for (const platform of platforms) {
      const chord = platform === 'darwin' ? 'meta+r' : 'ctrl+r'
      expect(chordsByPlatform.get(platform)!.has(chord), platform).toBe(false)
      expect(workbenchRules(defaultRules(platform)).get(chord)?.map(rule => rule.command), platform).toEqual(['view.toggleResultsPane'])
      // Monaco's codeAction contrib binds Refactor to Ctrl+Shift+R (WinCtrl+Shift+R on macOS); Varia's capture dispatcher
      // gives mod+shift+r to edit.refreshIntelliSense (reviewed in monacoShadowAllowlist).
      const refresh = platform === 'darwin' ? 'shift+meta+r' : 'ctrl+shift+r'
      expect(workbenchRules(defaultRules(platform)).get(refresh)?.map(rule => rule.command), platform).toEqual(['edit.refreshIntelliSense'])
    }
  })
})

/**
 * Lane H (remapping Monaco's own keys) rests on these: Monaco 0.58's public `editor.addKeybindingRules` adds rules at
 * runtime, its Disposable takes exactly them away again, and a `-command` rule unbinds a default. Each check resolves
 * keys through Monaco's real StandaloneKeybindingService, as a key press in the editor would.
 */
describe('Monaco runtime keybinding rules', () => {
  let loaded: LoadedMonaco
  beforeAll(async () => { loaded = await loadMonaco() }, 120_000)

  /** The command Monaco would run for `keybinding` (one chord) with `context` keys set, or undefined. */
  function press(keybinding: number, context: Readonly<Record<string, boolean>>): string | undefined {
    const { services, internals } = loaded
    const [chord] = internals.decodeKeybinding(keybinding, internals.os)!.chords
    const node = document.createElement('div'), scoped = services.contextKey.createScoped(node)
    try {
      for (const [key, value] of Object.entries(context)) scoped.createKey(key, value)
      const result = services.keybinding.softDispatch({ ...chord }, node)
      return result.kind === 2 ? result.commandId : undefined
    } finally { scoped.dispose() }
  }
  /** Every key Monaco currently binds to `command`, as labels in its own format. */
  const keysOf = (command: string): string[] => (loaded.services.keybinding.getKeybindings() as { command: string; resolvedKeybinding?: { getUserSettingsLabel(): string } }[])
    .filter(item => item.command === command && item.resolvedKeybinding).map(item => item.resolvedKeybinding!.getUserSettingsLabel()).sort()
  const editor = { editorFocus: true, editorTextFocus: true, textInputFocus: true }

  it('draws the workbench\'s icons without an editor: Monaco writes their glyph rules only for its first one', async () => {
    // Its own Monaco, since another test's editor may have written the rules of the shared one already.
    vi.resetModules()
    const { drawMonacoIcons } = await import('../src/renderer/src/core/monaco-icons')
    const before = new Set(document.querySelectorAll('style.monaco-colors'))
    drawMonacoIcons()
    drawMonacoIcons()
    const rules = [...document.querySelectorAll('style.monaco-colors')].filter(rule => !before.has(rule))
    expect(rules).toHaveLength(1)
    expect(rules[0].textContent).toMatch(/\.codicon-close:before\s*{\s*content:/)
  })

  it('starts from the defaults', () => {
    const { KeyMod, KeyCode } = loaded.monaco
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBeUndefined()
    // The checks below add Ctrl/⌘+Alt+J, so it must be free on every platform (⌘⌥F, say, is Replace on macOS).
    for (const platform of platforms) {
      const free = platform === 'darwin' ? 'alt+meta+j' : 'ctrl+alt+j'
      expect(monacoKeyRules.some(rule => rule.keys[platform].some(chords => chords.join(' ') === free)), platform).toBe(false)
    }
    expect(keysOf('cancelSelection')).toEqual(['escape', 'shift+escape'])
  })

  it('triggers suggestions and lets the visible widget handle navigation, acceptance and dismissal', () => {
    const { KeyMod, KeyCode } = loaded.monaco
    const control = loaded.internals.os === 2 ? KeyMod.WinCtrl : KeyMod.CtrlCmd
    expect(press(control | KeyCode.Space, { ...editor, editorHasCompletionItemProvider: true })).toBe('editor.action.triggerSuggest')
    const suggestions = { ...editor, suggestWidgetVisible: true, suggestWidgetHasFocusedSuggestion: true, suggestWidgetMultipleSuggestions: true }
    expect(press(KeyCode.DownArrow, suggestions)).toBe('selectNextSuggestion')
    expect(press(KeyCode.Tab, suggestions)).toBe('acceptSelectedSuggestion')
    expect(press(KeyCode.Escape, suggestions)).toBe('hideSuggestWidget')
  })

  it('adds a rule and disposing it restores the default', () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco, before = keysOf('actions.find')
    const added = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, command: 'actions.find', when: 'editorFocus' }])
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBe('actions.find')
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
    expect(keysOf('actions.find')).toHaveLength(before.length + 1)
    added.dispose()
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBeUndefined()
    expect(keysOf('actions.find')).toEqual(before)
    // A second dispose is harmless.
    added.dispose()
    expect(keysOf('actions.find')).toEqual(before)
  })

  it("a `-command` rule with no key unbinds all of a default's keys until it is disposed", () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco, before = keysOf('actions.find')
    // keybinding 0 decodes to no key: a removal of every key the command has.
    const removed = api.addKeybindingRules([{ keybinding: 0, command: '-actions.find' }])
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBeUndefined()
    expect(keysOf('actions.find')).toEqual([])
    removed.dispose()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
    expect(keysOf('actions.find')).toEqual(before)
  })

  it('a `-command` rule with a key unbinds only that key', () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    const removed = api.addKeybindingRules([{ keybinding: KeyMod.Shift | KeyCode.Escape, command: '-cancelSelection' }])
    expect(keysOf('cancelSelection')).toEqual(['escape'])
    expect(press(KeyMod.Shift | KeyCode.Escape, { ...editor, editorHasSelection: true })).toBeUndefined()
    expect(press(KeyCode.Escape, { ...editor, editorHasSelection: true })).toBe('cancelSelection')
    removed.dispose()
    expect(keysOf('cancelSelection')).toEqual(['escape', 'shift+escape'])
  })

  it('a remap is one call (remove the default, add the new key) and one dispose undoes both', () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    const remap = api.addKeybindingRules([
      { keybinding: KeyMod.CtrlCmd | KeyCode.KeyF, command: '-actions.find' },
      { keybinding: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, command: 'actions.find', when: 'editorFocus || editorIsOpen' }
    ])
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBeUndefined()
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBe('actions.find')
    remap.dispose()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBeUndefined()
  })

  it("a removal matches a default only when its `when` is absent or implied by the default's", () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    // actions.find's default is `editorFocus || editorIsOpen`: a narrower removal clause leaves it bound, so lane H must
    // remove with no `when` or with the default's own clause (monacoKeyRules has it).
    const narrower = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyCode.KeyF, command: '-actions.find', when: 'editorTextFocus' }])
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
    narrower.dispose()
    const exact = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyCode.KeyF, command: '-actions.find', when: monacoRuleWhen(monacoKeyRules.find(rule => rule.command === 'actions.find')!, 'win32') }])
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBeUndefined()
    exact.dispose()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
  })

  it("disposing registrations out of order removes only each one's own rules", () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    const first = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, command: 'actions.find', when: 'editorFocus' }])
    const second = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyCode.KeyF, command: '-actions.find' }])
    first.dispose()
    expect(press(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ, editor)).toBeUndefined()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBeUndefined()
    second.dispose()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
  })

  it('a rule for another command on a default key wins over the default while it lasts', () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    const command = api.registerCommand('varia.test.find', () => undefined)
    const shadow = api.addKeybindingRules([{ keybinding: KeyMod.CtrlCmd | KeyCode.KeyF, command: 'varia.test.find', when: 'editorTextFocus' }])
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('varia.test.find')
    // Outside its `when` the default still answers.
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, { editorFocus: true })).toBe('actions.find')
    shadow.dispose()
    command.dispose()
    expect(press(KeyMod.CtrlCmd | KeyCode.KeyF, editor)).toBe('actions.find')
  })

  it("lets Escape close Peek's card in its editor only after every Monaco widget, snippet and operation that uses Escape", () => {
    const { KeyCode, editor: api } = loaded.monaco
    const closeCard = vi.fn()
    // A rule added through the API outranks every default, so its clause must step aside for each of Monaco's own Escapes.
    const escapes = loaded.rules.filter(rule => [rule.primary, ...rule.secondary ?? []].includes(KeyCode.Escape))
    const satisfying = (when: string | undefined) => Object.fromEntries((when?.split(' || ')[0] ?? '').split(' && ').filter(term => term && !term.startsWith('!') && !/[=<>~]/.test(term)).map(term => [term, true]))
    const registration = registerPeekCardEscape(loaded.monaco as never, { closeCard })
    try {
      expect(press(KeyCode.Escape, editor)).toBeUndefined()
      expect(press(KeyCode.Escape, { ...editor, [peekCardContextKey]: true })).toBe(closePeekCardCommand)
      // A selection clears after the card, as with VS Code's peek; every other Escape stays Monaco's while its widget is up.
      const afterCard = new Set(['cancelSelection', 'removeSecondaryCursors'])
      const kept: string[] = []
      for (const rule of escapes) {
        const context = { ...editor, ...satisfying(rule.when?.serialize()) }
        const monacos = press(KeyCode.Escape, context)
        const expected = monacos === undefined || afterCard.has(monacos) ? closePeekCardCommand : monacos
        if (expected !== closePeekCardCommand) kept.push(expected)
        expect(press(KeyCode.Escape, { ...context, [peekCardContextKey]: true }), rule.id).toBe(expected)
      }
      expect(kept).toEqual(expect.arrayContaining(['hideSuggestWidget', 'closeFindWidget', 'leaveEditorMessage', 'leaveSnippet', 'closeParameterHints']))
    } finally { registration.dispose() }
    expect(press(KeyCode.Escape, { ...editor, [peekCardContextKey]: true })).toBeUndefined()
    // The rule runs the card's close through Monaco's command registry, for the editor that has focus.
    const focused = { hasWidgetFocus: () => true }
    const added = registerPeekCardEscape({ editor: { registerCommand: api.registerCommand, addKeybindingRules: api.addKeybindingRules, getEditors: () => [{ hasWidgetFocus: () => false }, focused] } }, { closeCard })
    try { loaded.services.keybinding._commandService.executeCommand(closePeekCardCommand) } finally { added.dispose() }
    expect(closeCard).toHaveBeenCalledTimes(1)
    expect(closeCard).toHaveBeenCalledWith(focused)
  })

  it('lets Enter accept a suggestion, and start a new line instead while the typed word is complete', () => {
    const { KeyCode, editor: api } = loaded.monaco
    const suggesting = { ...editor, suggestWidgetVisible: true, suggestWidgetHasFocusedSuggestion: true, suggestWidgetMultipleSuggestions: true, acceptSuggestionOnEnter: true, suggestionMakesTextEdit: true }
    // Monaco's only Enter rule while the list is up is the one this rule overrides; anything else would need a reviewed step-aside.
    const listEnters = loaded.rules.filter(rule => [rule.primary, ...rule.secondary ?? []].includes(KeyCode.Enter) && rule.when?.serialize().includes('suggestWidgetVisible'))
    expect(listEnters.map(rule => rule.id)).toEqual(['acceptSelectedSuggestion'])
    expect(press(KeyCode.Enter, suggesting)).toBe('acceptSelectedSuggestion')
    const registration = registerSuggestEnter(loaded.monaco as never)
    try {
      expect(press(KeyCode.Enter, suggesting)).toBe('acceptSelectedSuggestion')
      expect(press(KeyCode.Enter, { ...suggesting, [suggestKeepsWordContextKey]: true })).toBe(suggestEnterNewLineCommand)
      // With no list, or nothing highlighted, or a read-only editor, Enter is Monaco's as before.
      expect(press(KeyCode.Enter, { ...editor, [suggestKeepsWordContextKey]: true })).toBeUndefined()
      expect(press(KeyCode.Enter, { ...suggesting, suggestWidgetHasFocusedSuggestion: false, [suggestKeepsWordContextKey]: true })).toBeUndefined()
      expect(press(KeyCode.Enter, { ...suggesting, editorReadonly: true, [suggestKeepsWordContextKey]: true })).toBe('acceptSelectedSuggestion')
      // Tab still accepts.
      expect(press(KeyCode.Tab, { ...suggesting, [suggestKeepsWordContextKey]: true })).toBe('acceptSelectedSuggestion')
    } finally { registration.dispose() }
    expect(press(KeyCode.Enter, { ...suggesting, [suggestKeepsWordContextKey]: true })).toBe('acceptSelectedSuggestion')
    // The first registered editor still reports focus in another window. Enter belongs to this window.
    const other = { getContainerDomNode: () => ({ ownerDocument: {} }), hasTextFocus: () => true, trigger: vi.fn() }
    const trigger = vi.fn(), focused = { getContainerDomNode: () => document.body, hasTextFocus: () => true, trigger }
    const added = registerSuggestEnter({ editor: { registerCommand: api.registerCommand, addKeybindingRules: api.addKeybindingRules, getEditors: () => [other, focused] as never } })
    try { loaded.services.keybinding._commandService.executeCommand(suggestEnterNewLineCommand) } finally { added.dispose() }
    expect(other.trigger).not.toHaveBeenCalled()
    expect(trigger.mock.calls).toEqual([['keyboard', 'hideSuggestWidget', undefined], ['keyboard', 'type', { text: '\n' }]])
  })

  it("keeps the Enter key in step with a real editor's focused suggestion, through the suggest widget Monaco's Smart reads", () => {
    const { monaco } = loaded
    const node = document.createElement('div')
    document.body.append(node)
    const model = monaco.editor.createModel('SELECT * FROM dbo.Orders o', 'sql')
    const editor = monaco.editor.create(node, { model, acceptSuggestionOnEnter: 'smart' })
    try {
      // The widget's events and the suggest model's state are internal: this fails when a Monaco upgrade moves them.
      const controller = editor.getContribution(suggestControllerId) as unknown as { widget: { value: { _onDidFocus: { fire(event: unknown): void }; _onDidHide: { fire(event: unknown): void } } }; model: { state: number } }
      const widget = controller.widget.value
      expect(typeof widget._onDidFocus.fire).toBe('function')
      expect(controller.model.state).toBe(0)
      watchSuggestFocus(monaco, model)
      watchSuggestFocus(monaco, model)
      editor.setPosition({ lineNumber: 1, column: 27 })
      const keyValue = () => (editor as unknown as { _contextKeyService: { getContextKeyValue(key: string): unknown } })._contextKeyService.getContextKeyValue(suggestKeepsWordContextKey)
      const alias = { label: 'ON', insertText: 'ON' } as Monaco.languages.CompletionItem, typed = { label: 'O', insertText: 'O' } as Monaco.languages.CompletionItem
      const order = { label: 'ORDER BY', insertText: 'ORDER BY' } as Monaco.languages.CompletionItem
      const names = { reserved: new Set(['ON']), plain: /^\w+$/, complete: new Set(['ON', 'ORDER']), types: new Set<string>(), openers: new Set<string>(), operandFollowers: new Set<string>(), statementStarters: new Set<string>() }
      markListed([alias, order], names, { site: { followers: ['ON', 'ORDER'], reserved: names.reserved } })
      markListed([typed], names)
      // The fields Monaco's own Smart reads from the focused item, beside the provider's suggestion; the word runs from its
      // edit's start to the caret.
      const at = { lineNumber: 1, column: 26 }, end = { lineNumber: 1, column: 27 }
      const focus = (completion: object, index: number) => widget._onDidFocus.fire({ item: { completion, editStart: at, editInsertEnd: end, editReplaceEnd: end, provider: {} }, index })
      const type = (text: string) => editor.executeEdits('test', [{ range: monaco.Range.fromPositions(editor.getPosition()!), text }])
      const replaceWord = (word: string) => {
        editor.executeEdits('test', [{ range: new monaco.Range(1, 26, 1, model.getLineMaxColumn(1)), text: word }])
        editor.setPosition({ lineNumber: 1, column: model.getLineMaxColumn(1) })
      }
      focus(typed, 4)
      expect(keyValue()).toBe(true)
      widget._onDidHide.fire(widget)
      expect(keyValue()).toBe(false)
      focus(alias, 0)
      expect(keyValue()).toBe(true)
      // Moving through the list accepts, also back on the first suggestion; typing starts over.
      focus(alias, 1)
      expect(keyValue()).toBe(false)
      focus(alias, 0)
      expect(keyValue()).toBe(false)
      // A new list at the same version (asked again after a caret move) starts over, whichever item it focuses.
      const relisted = { ...alias }
      markListed([relisted], names, { site: { followers: ['ON', 'ORDER'], reserved: names.reserved } })
      focus(relisted, 2)
      expect(keyValue()).toBe(true)
      type('x')
      focus(alias, 0)
      expect(keyValue()).toBe(true)
      // The word is read as it is now: `or` starts ORDER, which can follow.
      replaceWord('or')
      focus(order, 0)
      expect(keyValue()).toBe(false)
      // While Monaco waits for the next answer it keeps the old list in view: the key follows the word as typed at once.
      type('x')
      expect(keyValue()).toBe(true)
      replaceWord('or')
      focus(alias, 0)
      expect(keyValue()).toBe(true)
      // A list opened with Ctrl+Space accepts, as with Monaco's own Smart.
      replaceWord('o')
      focus(alias, 0)
      expect(keyValue()).toBe(true)
      Object.defineProperty(controller.model, 'state', { configurable: true, get: () => 1 })
      focus(alias, 0)
      expect(keyValue()).toBe(false)
      Reflect.deleteProperty(controller.model, 'state')
      // BigQuery's edit starts inside the backtick, and its reader marks the word quoted: a new line would split it.
      const quotedAlias = { label: 'ON', insertText: 'ON' } as Monaco.languages.CompletionItem
      markListed([quotedAlias], names, { site: { followers: ['ON', 'ORDER'], reserved: names.reserved }, quoted: true })
      editor.executeEdits('test', [{ range: model.getFullModelRange(), text: 'SELECT * FROM t `o`' }])
      editor.setPosition({ lineNumber: 1, column: 19 })
      widget._onDidFocus.fire({ item: { completion: quotedAlias, editStart: { lineNumber: 1, column: 18 }, editInsertEnd: { lineNumber: 1, column: 19 }, editReplaceEnd: { lineNumber: 1, column: 19 }, provider: {} }, index: 0 })
      expect(keyValue()).toBe(false)
      editor.executeEdits('test', [{ range: model.getFullModelRange(), text: 'SELECT * FROM dbo.Orders o' }])
      editor.setPosition({ lineNumber: 1, column: 27 })
      focus({ label: 'x', insertText: 'x' }, 0)
      expect(keyValue()).toBe(false)
      // With nothing typed, Enter keeps a new line, except just after a dot, where a member is about to be named.
      const empty = (text: string) => {
        editor.executeEdits('test', [{ range: model.getFullModelRange(), text }])
        const caret = { lineNumber: 1, column: text.length + 1 }
        editor.setPosition(caret)
        widget._onDidFocus.fire({ item: { completion: alias, editStart: caret, editInsertEnd: caret, editReplaceEnd: caret, provider: {} }, index: 0 })
        return keyValue()
      }
      expect(empty('SELECT `id`')).toBe(true)
      expect(empty('SELECT * FROM dbo.')).toBe(false)
      // A word after a dot is a member's name, so a keyword's spelling does not keep it; inside a backticked path it is
      // quoted too, so a new line would split the path.
      const typedAt = (text: string, start: number, completion: object) => {
        editor.executeEdits('test', [{ range: model.getFullModelRange(), text }])
        const caret = { lineNumber: 1, column: text.indexOf('|') + 1 }
        editor.executeEdits('test', [{ range: new monaco.Range(1, caret.column, 1, caret.column + 1), text: '' }])
        editor.setPosition(caret)
        widget._onDidFocus.fire({ item: { completion, editStart: { lineNumber: 1, column: start }, editInsertEnd: caret, editReplaceEnd: caret, provider: {} }, index: 0 })
        return keyValue()
      }
      const orderId = { label: 'OrderId', insertText: 'OrderId' } as Monaco.languages.CompletionItem
      markListed([orderId], names)
      expect(typedAt('SELECT order|', 8, orderId)).toBe(true)
      expect(typedAt('SELECT t.order|', 10, orderId)).toBe(false)
      const tableName = { label: 'orders', insertText: 'orders' } as Monaco.languages.CompletionItem
      markListed([tableName], names, { namesOnly: true, quoted: true })
      expect(typedAt('SELECT * FROM `p.sales.or|`', 24, tableName)).toBe(false)
      // A backtick in a string earlier on the line is no quote: the alias still keeps its letter.
      expect(typedAt("PRINT 'x`'; SELECT * FROM dbo.Orders o|", 39, alias)).toBe(true)
      // With Enter on On, Monaco's own rule always accepts; on Off it never does.
      editor.updateOptions({ acceptSuggestionOnEnter: 'on' })
      focus(alias, 0)
      expect(keyValue()).toBe(false)
    } finally { editor.dispose(); model.dispose(); node.remove() }
  })

  it('removes and restores a two-part default chord', () => {
    const { KeyMod, KeyCode, editor: api } = loaded.monaco
    const chord = KeyMod.chord(KeyMod.CtrlCmd | KeyCode.KeyK, KeyMod.CtrlCmd | KeyCode.KeyC), before = keysOf('editor.action.addCommentLine')
    expect(before).toHaveLength(1)
    const removed = api.addKeybindingRules([{ keybinding: chord, command: '-editor.action.addCommentLine' }])
    expect(keysOf('editor.action.addCommentLine')).toEqual([])
    removed.dispose()
    expect(keysOf('editor.action.addCommentLine')).toEqual(before)
  })

  it('unbinds colliding Monaco contrib chords so SSMS bridge chords win cleanly', () => {
    const platform: Platform = loaded.internals.os === 2 ? 'darwin' : loaded.internals.os === 3 ? 'linux' : 'win32'
    const unbind = unbindShadowedMonacoChords(loaded.monaco, platform)
    const bridge = registerEditorBridge(loaded.monaco, { execute: async () => true }, platform)
    try {
      expect(keysOf('editor.action.trimTrailingWhitespace')).toEqual([])
      expect(keysOf('editor.toggleFold')).toEqual([])
      expect(keysOf('varia.edit.insertSnippet')).toHaveLength(1)
      expect(keysOf('varia.edit.clearBookmarks')).toHaveLength(1)
    } finally {
      bridge.dispose()
      unbind.dispose()
    }
  })
})

// Regenerate after a Monaco upgrade or a change to start.tsx's Monaco imports: npx vitest run tests/monaco-keybindings.test.ts -u
describe('generated Monaco key table', () => {
  let loaded: LoadedMonaco, loads: Record<Platform, LoadedMonaco>
  beforeAll(async () => {
    loaded = await loadMonaco()
    // One at a time: each load fakes process.platform while Monaco's modules evaluate.
    loads = {} as Record<Platform, LoadedMonaco>
    for (const platform of platforms) loads[platform] = await loadMonacoFor(platform)
  }, 240_000)

  it('keeps src/shared/commands/monaco-keys.generated.ts in sync with the installed Monaco', async () => {
    await expect(renderMonacoKeys(monacoKeyRows(loads))).toMatchFileSnapshot('../src/shared/commands/monaco-keys.generated.ts')
  })
  it('lists the editor keys the Shortcuts page shows as Editor rows', () => {
    const key = (command: string, platform: Platform) => monacoKeyRules.filter(rule => rule.command === command).flatMap(rule => rule.keys[platform].map(chords => chords.join(' ')))
    expect(key('actions.find', 'win32')).toEqual(['ctrl+f'])
    expect(key('actions.find', 'darwin')).toEqual(['meta+f'])
    expect(key('editor.action.startFindReplaceAction', 'win32')).toEqual(['ctrl+h'])
    expect(key('editor.action.startFindReplaceAction', 'darwin')).toEqual(['alt+meta+f'])
    expect(key('editor.action.addCommentLine', 'linux')).toEqual(['ctrl+k ctrl+c'])
    expect(key('cursorColumnSelectLeft', 'linux')).toEqual([])
    expect(monacoKeyRules.find(rule => rule.command === 'actions.find')).toMatchObject({ title: 'Find', when: 'editorFocus || editorIsOpen' })
    expect(monacoKeyRules.find(rule => rule.command === 'cursorEnd')?.args).toEqual({ sticky: false })
  })
  it("records each platform's clause where Monaco folds the OS into it", () => {
    // wordOperations guards its keys with !(accessibilityModeEnabled && isWindows), which Monaco folds as it loads.
    const rule = monacoKeyRules.find(rule => rule.command === 'cursorWordLeft')!
    expect(platforms.map(platform => monacoRuleWhen(rule, platform))).toEqual(['textInputFocus && !accessibilityModeEnabled', 'textInputFocus', 'textInputFocus'])
    expect([loads.win32.internals.os, loads.linux.internals.os, loads.darwin.internals.os]).toEqual([1, 3, 2])
  })
  it('loads Monaco as the sandboxed renderer does, on its web branch', () => {
    for (const platform of platforms) expect(loads[platform].internals, platform).toMatchObject({ isWeb: true, isNative: false })
    expect(loaded.internals).toMatchObject({ isWeb: true, isNative: false })
    // In a browser Monaco binds no Cut, Copy or Paste keys (the page's own roles take them), so lane H must not list them.
    for (const command of ['editor.action.clipboardCutAction', 'editor.action.clipboardCopyAction', 'editor.action.clipboardPasteAction']) {
      for (const platform of platforms) expect(loads[platform].rules.some(rule => rule.id === command), `${command} on ${platform}`).toBe(false)
      expect(monacoKeyRules.some(rule => rule.command === command), command).toBe(false)
    }
  })
  it('leaves out keys for widgets Varia never opens and keys inside Monaco widgets', () => {
    const commands = new Set(monacoKeyRules.map(rule => rule.command))
    for (const command of ['quickInput.accept', 'acceptSelectedCodeAction', 'editor.action.scrollUpHover', 'editor.action.revealDefinition', 'goToNextReference', 'jumpToNextSnippetPlaceholder', 'history.showNext']) {
      expect(loaded.rules.some(rule => rule.id === command), `Monaco still registers ${command}`).toBe(true)
      expect(commands.has(command), command).toBe(false)
    }
    // Every omitted context key names one that some Monaco rule uses, so the list cannot go stale.
    const clauses = loaded.rules.map(rule => rule.when?.serialize() ?? '')
    for (const key of Object.keys(omittedContextKeys)) expect(clauses.some(clause => clause.split(/ \|\| | && /).includes(key)), key).toBe(true)
  })
  it.each(platforms)('agrees with the source parser on %s', platform => {
    // The parser over-reports (platform blocks apply everywhere), so every generated key must be among its chords.
    const parsed = chordsByPlatform.get(platform)!
    for (const rule of monacoKeyRules) for (const chords of rule.keys[platform]) expect(parsed.has(chords.join(' ')), `${rule.command} ${chords.join(' ')}`).toBe(true)
  })
})
