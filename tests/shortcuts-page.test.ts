// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectiveRules } from '../src/shared/commands/effective'
import { parseKeySpec, type Platform } from '../src/shared/commands/keybindings'
import { emptyShortcutFile, shortcutFileSchema, shortcutLimits, type ShortcutFile } from '../src/shared/commands/shortcut-schema'
import { createFakeShortcutsService, type FakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { commitOptions } from '../src/renderer/src/settings/options-form'
import type { CaptureSource } from '../src/renderer/src/settings/shortcuts/CaptureField'
import ShortcutsPage from '../src/renderer/src/settings/shortcuts/ShortcutsPage'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { defaultSettings } from '../src/shared/settings/catalog'
import { stylesheetRules } from './fixtures/css-rules'
import { deferred } from './fixtures/documents'

const shortcutsPageId = 'environment.shortcuts'
import * as gestureRowsModule from '../src/renderer/src/settings/shortcuts/gesture-rows'
import * as shortcutDraftModule from '../src/renderer/src/settings/shortcuts/shortcut-draft'
import {
  assignShortcut, commandRows, followStored, importSummary, mergeImport, removeEntries, removeRule, replaceImport, storable, resetAll, resetAllCounts, resetCommand, restoreRule, saveRevision, shortcutsToSave,
  stagedChanges, startShortcutEdit, storedKey, verdictFor, gestureClash, type ShortcutEdit
} from '../src/renderer/src/settings/shortcuts/shortcut-draft'

const file = (bindings: ShortcutFile['bindings'], extra: Partial<ShortcutFile> = {}): ShortcutFile => ({ ...emptyShortcutFile, bindings, ...extra })
const chords = (spec: string, platform: Platform = 'win32') => parseKeySpec(spec, platform)
const rowOf = (draft: ShortcutFile, id: string, platform: Platform = 'win32') => commandRows(draft, platform).find(row => row.id === id)!
const ruleOf = (draft: ShortcutFile, id: string, key: string, platform: Platform = 'win32') => effectiveRules(platform, draft).rules.find(rule => rule.command === id && rule.chords.join(' ') === chords(key, platform).join(' '))!

describe('Shortcuts draft', () => {
  it('writes recorded keys with mod, and a platform only for a modifier one platform alone has', () => {
    expect(storedKey(chords('ctrl+shift+e'), 'win32')).toEqual({ key: 'mod+shift+e' })
    expect(storedKey(chords('meta+shift+e', 'darwin'), 'darwin')).toEqual({ key: 'mod+shift+e' })
    expect(storedKey(chords('ctrl+e', 'darwin'), 'darwin')).toEqual({ key: 'ctrl+e', platform: 'darwin' })
    expect(storedKey(chords('meta+e'), 'linux')).toEqual({ key: 'meta+e', platform: 'linux' })
    expect(storedKey(chords('ctrl+k ctrl+q'), 'win32')).toEqual({ key: 'mod+k mod+q' })
    expect(storedKey(chords('f5'), 'win32')).toEqual({ key: 'f5' })
  })
  it('stages an assignment as an entry, Global without a scope, and lists it as the user\'s', () => {
    const draft = assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+shift+e'), 'global', 'win32')
    expect(draft.bindings).toEqual([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    const scoped = assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+shift+e'), 'queryEditor', 'win32')
    expect(scoped.bindings).toEqual([{ command: 'file.saveAs', key: 'mod+shift+e', scope: 'queryEditor' }])
    const row = rowOf(draft, 'file.saveAs')
    expect(row.changed).toBe(true)
    expect(row.bindings.map(binding => [binding.label.text, binding.source, binding.scopeTitle, binding.entry])).toEqual([['Ctrl+Shift+E', 'user', 'Global', 0]])
    // The same entry works on macOS as ⌘⇧E.
    expect(rowOf(draft, 'file.saveAs', 'darwin').bindings[0].label.text).toBe('⇧⌘E')
  })
  it('removes a default with a removal entry, a user shortcut by dropping its entry, and restores either way', () => {
    const removed = removeRule(emptyShortcutFile, ruleOf(emptyShortcutFile, 'file.new', 'ctrl+n'), 'win32')
    expect(removed.bindings).toEqual([{ command: 'file.new', key: 'mod+n', remove: true }])
    const row = rowOf(removed, 'file.new')
    expect(row.bindings.map(binding => binding.source)).toEqual(['removed'])
    expect(restoreRule(removed, row.bindings[0].rule, 'win32').bindings).toEqual([])
    // Assigning a removed default back restores it rather than adding an entry.
    expect(assignShortcut(removed, 'file.new', chords('ctrl+n'), 'global', 'win32').bindings).toEqual([])
    const added = assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+shift+e'), 'global', 'win32')
    expect(removeRule(added, ruleOf(added, 'file.saveAs', 'ctrl+shift+e'), 'win32').bindings).toEqual([])
    // Locked keys cannot be removed.
    expect(removeRule(emptyShortcutFile, ruleOf(emptyShortcutFile, 'edit.copy', 'ctrl+c'), 'win32')).toBe(emptyShortcutFile)
  })
  it('takes F5 from the editor or the output alone, and gives either back alone', () => {
    const scopes = (draft: ShortcutFile) => rowOf(draft, 'query.execute').bindings.filter(binding => binding.label.text === 'F5' && binding.source === 'default').map(binding => binding.scopeTitle)
    const ruleIn = (scope: string) => rowOf(emptyShortcutFile, 'query.execute').bindings.find(binding => binding.label.text === 'F5' && binding.scope === scope)!.rule
    const output = removeRule(emptyShortcutFile, ruleIn('queryOutput'), 'win32')
    expect(output.bindings).toEqual([{ command: 'query.execute', key: 'f5', scope: 'queryOutput', remove: true }])
    expect(scopes(output)).toEqual(['SQL Query Editor'])
    const both = removeRule(output, ruleIn('queryEditor'), 'win32')
    expect(scopes(both)).toEqual([])
    expect(scopes(restoreRule(both, ruleIn('queryOutput'), 'win32'))).toEqual(['Query Output'])
    // A removal from before the output had the key takes both, and each comes back by itself.
    const old = file([{ command: 'query.execute', key: 'f5', remove: true }])
    expect(scopes(old)).toEqual([])
    const editor = restoreRule(old, ruleIn('queryEditor'), 'win32')
    expect(scopes(editor)).toEqual(['SQL Query Editor'])
    expect(restoreRule(editor, ruleIn('queryOutput'), 'win32').bindings).toEqual([])
    // Another command takes F5 in the grid, in the editor, or by an import: Execute keeps it elsewhere.
    for (const scope of ['resultsGrid', 'global'] as const) {
      const taken = assignShortcut(emptyShortcutFile, 'file.new', chords('f5'), scope, 'win32', verdictFor(emptyShortcutFile, 'file.new', chords('f5'), scope, 'win32').conflicts)
      expect(effectiveRules('win32', taken).problems).toEqual([])
      expect(scopes(taken), scope).toEqual(['SQL Query Editor', 'Query Output'])
    }
    const { conflicts } = verdictFor(emptyShortcutFile, 'file.new', chords('f5'), 'queryEditor', 'win32')
    expect(scopes(assignShortcut(emptyShortcutFile, 'file.new', chords('f5'), 'queryEditor', 'win32', conflicts))).toEqual(['Query Output'])
    expect(scopes(mergeImport(emptyShortcutFile, file([{ command: 'file.new', key: 'f5', scope: 'queryEditor' }]), 'win32'))).toEqual(['Query Output'])
  })
  it('gives the Fleet monitor its F5 back when asked, though a shortcut of the user\'s holds the key', () => {
    const taken = assignShortcut(emptyShortcutFile, 'view.toggleResultsPane', chords('f5'), 'global', 'win32', verdictFor(emptyShortcutFile, 'view.toggleResultsPane', chords('f5'), 'global', 'win32').conflicts)
    const [fleet] = rowOf(taken, 'agent.refreshFleetJobs').bindings
    expect(fleet.source).toBe('removed')
    for (const next of [restoreRule(taken, fleet.rule, 'win32'), resetCommand(taken, 'agent.refreshFleetJobs', 'win32')]) {
      expect(rowOf(next, 'agent.refreshFleetJobs').bindings.map(binding => binding.source)).toEqual(['default'])
      expect(rowOf(next, 'view.toggleResultsPane').problem).toBe(true)
    }
    // A file from before that default: its removal is not one to ignore on import, and the row has none to restore.
    const older = file(taken.bindings.filter(binding => binding.command !== 'agent.refreshFleetJobs'))
    expect(rowOf(older, 'agent.refreshFleetJobs')).toMatchObject({ bindings: [], changed: false })
    expect(importSummary(older, taken, 'win32')).toMatchObject({ added: 1, ignored: 0 })
  })
  it('reassigns a conflicting key by removing it from the other command, or offers a narrower scope', () => {
    const verdict = verdictFor(emptyShortcutFile, 'file.saveAs', chords('ctrl+u'), 'global', 'win32')
    expect(verdict.verdict).toBe('conflict')
    expect(verdict.conflicts.map(rule => rule.command)).toEqual(['query.changeDatabase'])
    expect(verdict.narrowerScopes).toContain('queryEditor')
    const draft = assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+u'), 'global', 'win32', verdict.conflicts)
    expect(draft.bindings).toEqual([{ command: 'query.changeDatabase', key: 'mod+u', remove: true }, { command: 'file.saveAs', key: 'mod+u' }])
    expect(effectiveRules('win32', draft).problems).toEqual([])
    // A narrower scope shadows the Global key instead.
    expect(verdictFor(emptyShortcutFile, 'file.saveAs', chords('ctrl+u'), 'queryEditor', 'win32').verdict).toBe('shadow')
  })
  it('counts staged changes, resets a command and resets all but other platforms\' entries', () => {
    const stored = file([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    const draft = file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.closeAll', key: 'mod+shift+q' }, { command: 'file.closeAll', key: 'meta+q', platform: 'darwin' }], { gestures: { 'grid.addToSelection': 'alt' } })
    expect(stagedChanges(draft, stored)).toBe(3)
    expect(stagedChanges(stored, stored)).toBe(0)
    expect(resetCommand(draft, 'file.closeAll', 'win32').bindings).toEqual([stored.bindings[0], draft.bindings[2]])
    expect(resetAllCounts(draft, 'win32')).toEqual({ here: 2, elsewhere: 1, gestures: 1 })
    expect(resetAll(draft, 'win32')).toEqual({ ...draft, bindings: [draft.bindings[2]], gestures: {} })
    expect(resetAll(draft, 'win32', true).bindings).toEqual([])
  })
  it('previews an import and merges it, the file taking keys it conflicts on', () => {
    const draft = file([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    const incoming = file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.closeAll', key: 'mod+u' }], { gestures: { 'grid.addToSelection': 'alt' }, unknown: [{ command: 'query.fromTheFuture', key: 'f9' }] })
    const summary = importSummary(draft, incoming, 'win32')
    expect([summary.shortcuts, summary.added, summary.same, summary.unknown, summary.gestures, summary.yours, summary.clashes, summary.ignored, summary.fits]).toEqual([2, 1, 1, 1, 1, 1, 0, 0, { merge: true, replace: true }])
    expect(summary.conflicts.map(conflict => [conflict.label.text, conflict.command, conflict.with])).toEqual([['Ctrl+U', 'Close All', ['Change Database…']]])
    const merged = mergeImport(draft, incoming, 'win32')
    expect(merged.bindings).toEqual([draft.bindings[0], { command: 'query.changeDatabase', key: 'mod+u', remove: true }, { command: 'file.closeAll', key: 'mod+u' }])
    expect(merged.gestures).toEqual({ 'grid.addToSelection': 'alt' })
    expect(merged.unknown).toEqual(incoming.unknown)
    expect(effectiveRules('win32', merged).problems).toEqual([])
  })
  it('merges a platform-scoped entry\'s reassignment on that platform alone, and writes each removal once', () => {
    // #248: Close All takes Ctrl+U on Windows only, so Change Database keeps it on Linux and macOS.
    const scoped = mergeImport(emptyShortcutFile, file([{ command: 'file.closeAll', key: 'mod+u', platform: 'win32' }]), 'win32')
    expect(scoped.bindings).toEqual([{ command: 'query.changeDatabase', key: 'mod+u', platform: 'win32', remove: true }, { command: 'file.closeAll', key: 'mod+u', platform: 'win32' }])
    expect(effectiveRules('linux', scoped).rules.some(rule => rule.command === 'query.changeDatabase' && rule.chords.join(' ') === 'ctrl+u')).toBe(true)
    // #251: a removal the file already holds is not written again, so one Restore brings the key back.
    const both = mergeImport(emptyShortcutFile, file([{ command: 'query.changeDatabase', key: 'mod+u', remove: true }, { command: 'file.closeAll', key: 'mod+u' }]), 'win32')
    expect(both.bindings.filter(binding => binding.remove)).toHaveLength(1)
  })
  it('treats scope Global written or not as the same entry, and keeps the draft\'s scheme on Merge', () => {
    // #252
    const draft = file([{ command: 'file.saveAs', key: 'mod+shift+e' }], { scheme: 'mine' })
    const incoming = file([{ command: 'file.saveAs', key: 'mod+shift+e', scope: 'global' }])
    expect([importSummary(draft, incoming, 'win32').added, importSummary(draft, incoming, 'win32').same]).toEqual([0, 1])
    const merged = mergeImport(draft, incoming, 'win32')
    expect(merged.bindings).toEqual(draft.bindings)
    // #220: the file's default scheme does not replace the user's; Replace takes the file's.
    expect(merged.scheme).toBe('mine')
    expect(replaceImport(draft, incoming).scheme).toBe('default')
  })
  it('previews entries that clash within the file and removals that will be ignored', () => {
    // #222 and #253
    const incoming = file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.closeAll', key: 'mod+shift+e' }, { command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'edit.copy', key: 'mod+c', remove: true }, { command: 'file.new', key: 'f12', remove: true }])
    const summary = importSummary(emptyShortcutFile, incoming, 'win32')
    expect([summary.added, summary.clashes, summary.ignored]).toEqual([4, 1, 2])
    // Execute has F5 in the editor and the output, not in the grid.
    const removal = (scope: 'queryOutput' | 'resultsGrid') => importSummary(emptyShortcutFile, file([{ command: 'query.execute', key: 'f5', scope, remove: true }]), 'win32').ignored
    expect([removal('queryOutput'), removal('resultsGrid')]).toEqual([0, 1])
    expect(mergeImport(emptyShortcutFile, incoming, 'win32').bindings.filter(binding => binding.command === 'file.saveAs')).toHaveLength(1)
  })
  it('checks either mode against main\'s limits, Replace keeping the draft\'s unreadable records', () => {
    // #219 and #225
    const records = (from: number) => Array.from({ length: 200 }, (_, index) => ({ record: from + index }))
    const draft = file([], { unknown: records(0) }), incoming = file([], { unknown: records(1000) })
    expect(importSummary(draft, incoming, 'win32').fits).toEqual({ merge: false, replace: false })
    expect(storable(replaceImport(draft, incoming))).toBe(false)
    expect(importSummary(emptyShortcutFile, incoming, 'win32').fits).toEqual({ merge: true, replace: true })
  })
  it('keeps a key another platform refuses to this one, and Remove in the banner narrows an entry rather than deleting it', () => {
    // #249: macOS reserves ⌥ letters, so Alt+J recorded on Windows is written for Windows.
    expect(assignShortcut(emptyShortcutFile, 'file.saveAs', chords('alt+j'), 'global', 'win32').bindings).toEqual([{ command: 'file.saveAs', key: 'alt+j', platform: 'win32' }])
    expect(assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+shift+e'), 'global', 'win32').bindings).toEqual([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    const shared = file([{ command: 'file.saveAs', key: 'alt+j' }])
    expect(removeEntries(shared, [0], 'darwin').bindings).toEqual([{ command: 'file.saveAs', key: 'alt+j', platform: 'win32' }, { command: 'file.saveAs', key: 'alt+j', platform: 'linux' }])
    expect(removeEntries(file([{ command: 'file.saveAs', key: 'alt+j', platform: 'darwin' }]), [0], 'darwin').bindings).toEqual([])
  })
  it('Remove in the banner writes no copy the file already has, and leaves out the copies that would not fit', () => {
    // #293: the Windows copy is already there, so only the Linux one is written.
    const twice = file([{ command: 'file.saveAs', key: 'alt+j' }, { command: 'file.closeAll', key: 'f5' }, { command: 'file.saveAs', key: 'alt+j', platform: 'win32' }])
    expect(effectiveRules('darwin', twice).problems.map(problem => problem.index)).toContain(0)
    const narrowed = removeEntries(twice, [0], 'darwin').bindings
    expect(narrowed.filter(binding => binding.command === 'file.saveAs' && binding.platform === 'win32')).toHaveLength(1)
    expect(new Set(narrowed.map(binding => JSON.stringify(binding))).size).toBe(narrowed.length)
    // A scoped entry and a removal too, whose stored copies name the platform before the scope or `remove`.
    for (const entry of [{ command: 'file.saveAs', key: 'alt+j', scope: 'queryEditor' }, { command: 'query.execute', key: 'f5', remove: true }] as const) {
      const { command, key, ...rest } = entry
      const stored = removeEntries(file([entry, { command, key, platform: 'win32', ...rest }]), [0], 'darwin').bindings
      expect(stored.map(binding => binding.platform).sort(), command).toEqual(['linux', 'win32'])
      expect(shortcutFileSchema.shape.bindings.parse(stored).map(binding => JSON.stringify(binding))).toEqual(stored.map(binding => JSON.stringify(binding)))
    }
    // At the entry limit each narrowed entry would become two, and OK would fail with main's validation error: only the
    // copies that fit are written.
    const keys = ['mod+shift+alt', 'mod+alt', 'mod+shift', 'meta+alt', 'meta+shift'].flatMap(modifier => [...'abcdefghiklmnopqrstuvwxyz0123456789'].map(key => `${modifier}+${key}`))
    const fillers = (count: number): ShortcutFile['bindings'] => [...keys, ...keys.map(key => `mod+shift+j ${key}`), ...keys.map(key => `mod+alt+j ${key}`), ...keys.map(key => `meta+alt+j ${key}`), ...keys.map(key => `meta+shift+j ${key}`), ...keys.map(key => `mod+shift+alt+j ${key}`)]
      .slice(0, count).map(key => ({ command: 'file.closeAll', key, platform: 'linux' as const }))
    const shared = [{ command: 'file.saveAs', key: 'alt+j' }, { command: 'file.saveAs', key: 'alt+k' }] as const
    const full = file([...fillers(shortcutLimits.bindings - 2), ...shared])
    expect(full.bindings).toHaveLength(shortcutLimits.bindings)
    expect(storable(full)).toBe(true)
    const problems = effectiveRules('darwin', full).problems.map(problem => problem.index).filter(at => at >= shortcutLimits.bindings - 2)
    expect(problems).toHaveLength(2)
    const removed = removeEntries(full, problems, 'darwin')
    expect(storable(removed)).toBe(true)
    expect(removed.bindings).toEqual([...full.bindings.slice(0, -2), { ...shared[0], platform: 'win32' }, { ...shared[0], platform: 'linux' }])
    // One place free: the copies that fit are kept, and only the last is left out.
    const one = removeEntries(file([...fillers(shortcutLimits.bindings - 3), ...shared]), [shortcutLimits.bindings - 3, shortcutLimits.bindings - 2], 'darwin')
    expect(one.bindings).toHaveLength(shortcutLimits.bindings)
    expect(one.bindings.slice(-3)).toEqual([{ ...shared[0], platform: 'win32' }, { ...shared[0], platform: 'linux' }, { ...shared[1], platform: 'win32' }])
    // With room for the copies they are kept, up to the limit exactly.
    const room = file([...fillers(shortcutLimits.bindings - 4), ...shared])
    const kept = removeEntries(room, [shortcutLimits.bindings - 4, shortcutLimits.bindings - 3], 'darwin')
    expect(kept.bindings).toHaveLength(shortcutLimits.bindings)
    expect(storable(kept)).toBe(true)
    expect(kept.bindings.slice(-4)).toEqual(shared.flatMap(binding => [{ ...binding, platform: 'win32' }, { ...binding, platform: 'linux' }]))
  })
  it('finds a user rule by what it is when Reassign removes several', () => {
    // #221: the second conflict was resolved against the draft before the first removal.
    const draft = file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.closeAll', key: 'mod+shift+e', scope: 'queryEditor' }])
    const conflicts = [ruleOf(draft, 'file.saveAs', 'ctrl+shift+e'), ruleOf(draft, 'file.closeAll', 'ctrl+shift+e')]
    const next = assignShortcut(draft, 'file.saveAll', chords('ctrl+shift+e'), 'global', 'win32', conflicts)
    expect(next.bindings).toEqual([{ command: 'file.saveAll', key: 'mod+shift+e' }])
  })
  it('stages only files main can store: a key with both Ctrl and Win (⌃⌘) is written as pressed, for its platform', () => {
    expect(storedKey(chords('ctrl+meta+j'), 'win32')).toEqual({ key: 'ctrl+meta+j', platform: 'win32' })
    expect(storedKey(chords('ctrl+meta+f', 'darwin'), 'darwin')).toEqual({ key: 'ctrl+meta+f', platform: 'darwin' })
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      // Removing any default, macOS's ⌃⌘F full screen included, leaves a file the schema accepts.
      for (const rule of effectiveRules(platform, emptyShortcutFile).rules) {
        const removed = removeRule(emptyShortcutFile, rule, platform)
        expect(shortcutFileSchema.safeParse(removed).success, `${platform} ${rule.command} ${rule.chords.join(' ')}`).toBe(true)
      }
      const assigned = assignShortcut(emptyShortcutFile, 'file.saveAs', chords('ctrl+meta+j', platform), 'global', platform)
      expect(shortcutFileSchema.safeParse(assigned).success).toBe(true)
      expect(rowOf(assigned, 'file.saveAs', platform).bindings.filter(binding => binding.source === 'user')).toHaveLength(1)
    }
  })
  it('merges an import at the entry limit in one pass, not one effective-rules pass per entry', () => {
    const commands = ['file.saveAs', 'file.closeAll', 'file.saveAll', 'edit.nextBookmark', 'query.changeDatabase', 'view.toggleResultsPane', 'explorer.refresh', 'file.open', 'query.execute', 'file.new'] as const
    const keys = ['mod+alt', 'alt+shift', 'mod+alt+shift'].flatMap(mods => [...'abcdefghijklmnopqrstuvwxyz0123456789'].map(name => `${mods}+${name}`))
    const bindings = keys.flatMap(key => commands.map(command => ({ command, key }))).slice(0, shortcutLimits.bindings)
    const started = performance.now()
    const merged = mergeImport(file([{ command: 'file.saveAs', key: 'mod+shift+e' }]), file(bindings), 'win32')
    // It took about 100 s when each entry re-resolved the growing file; one pass takes well under a second.
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(merged.bindings.filter(binding => !binding.remove)).toHaveLength(shortcutLimits.bindings + 1)
  })
  it('keeps records this version cannot read when an import replaces the user\'s entries', () => {
    const future = { command: 'query.fromTheFuture', key: 'f9' }
    const draft = file([{ command: 'file.saveAs', key: 'mod+shift+e' }], { unknown: [future] })
    const incoming = file([{ command: 'file.closeAll', key: 'mod+shift+q' }], { unknown: [{ gesture: 'later' }, future] })
    const replaced = replaceImport(draft, incoming)
    expect(replaced.bindings).toEqual(incoming.bindings)
    expect(replaced.unknown).toEqual([{ gesture: 'later' }, future])
  })
})

describe('Options OK', () => {
  const targets = (log: string[], { settings, shortcuts }: { settings?: Error; shortcuts?: { error: string; code?: string } } = {}) => ({
    update: async () => { log.push('settings'); if (settings) throw settings },
    saveShortcuts: async () => { log.push('shortcuts'); return shortcuts ? { ok: false as const, ...shortcuts } as never : { ok: true as const, value: { revision: 2 } } }
  })
  it('saves settings first, then shortcuts, and skips what did not change', async () => {
    const log: string[] = []
    expect(await commitOptions(targets(log), { 'textEditor.sql.tabSize': 2 } as never, emptyShortcutFile)).toEqual({ ok: true })
    expect(log).toEqual(['settings', 'shortcuts'])
    log.length = 0
    expect(await commitOptions(targets(log), {} as never, emptyShortcutFile)).toEqual({ ok: true })
    expect(await commitOptions(targets(log), {} as never, undefined)).toEqual({ ok: true })
    expect(log).toEqual(['shortcuts'])
  })
  it('stops at a settings failure, and says the settings were saved when only shortcuts fail', async () => {
    const log: string[] = []
    expect(await commitOptions(targets(log, { settings: new Error('Disk full.') }), { 'textEditor.sql.tabSize': 2 } as never, emptyShortcutFile)).toEqual({ ok: false, stage: 'settings', message: 'Disk full.' })
    expect(log).toEqual(['settings'])
    const stale = await commitOptions(targets([], { shortcuts: { error: 'Stale.', code: 'STALE' } }), { 'textEditor.sql.tabSize': 2 } as never, emptyShortcutFile)
    expect(stale).toEqual({ ok: false, stage: 'shortcuts', stale: true, message: 'Your other settings were saved, but shortcuts were not: they changed in another window. Choose OK again to replace them with yours, or Cancel to keep the other window\'s.' })
    const failed = await commitOptions(targets([], { shortcuts: { error: 'The file is read-only.' } }), {} as never, emptyShortcutFile)
    expect(failed).toEqual({ ok: false, stage: 'shortcuts', message: 'Shortcuts were not saved: The file is read-only. Your changes are still here; choose OK to try again.' })
  })
  it('never lets an edited draft overwrite another window\'s save unless the user chooses to replace it', async () => {
    const service = createFakeShortcutsService()
    let edit = startShortcutEdit(service.getSnapshot())
    edit = { ...edit, draft: file([{ command: 'file.saveAs', key: 'mod+shift+e' }]) }
    // Another window saves while the dialog is open; main pushes it and the service follows, but the edit keeps its base.
    const theirs = file([{ command: 'file.closeAll', key: 'mod+shift+q' }])
    service.changeElsewhere(theirs)
    edit = followStored(edit, service.getSnapshot())
    expect(edit.base.revision).toBe(0)
    const commit = () => commitOptions({ update: async () => {}, saveShortcuts: next => service.save(next, saveRevision(edit)) }, {} as never, shortcutsToSave(edit))
    const first = await commit()
    expect(first).toMatchObject({ ok: false, stale: true })
    expect(service.stored().file).toBe(theirs)
    // The message offers OK again to replace them: only then does the save start from the newer revision.
    edit = followStored({ ...edit, replace: service.getSnapshot().revision }, service.getSnapshot())
    expect(await commit()).toEqual({ ok: true })
    expect(service.stored().file).toEqual(edit.draft)
  })
  it('replaces only the revision the user was told about, and offers no replace to a draft begun before the file loaded', async () => {
    // #224: a third save after the warning is not overwritten without a new warning.
    const service = createFakeShortcutsService()
    service.changeElsewhere(file([{ command: 'file.closeAll', key: 'mod+shift+q' }]))
    let edit: ShortcutEdit = { ...startShortcutEdit({ file: emptyShortcutFile, revision: 0 }), draft: file([{ command: 'file.saveAs', key: 'mod+shift+e' }]), replace: service.getSnapshot().revision }
    const later = file([{ command: 'file.closeAll', key: 'mod+shift+w' }])
    service.changeElsewhere(later)
    edit = followStored(edit, service.getSnapshot())
    expect(edit.replace).toBeUndefined()
    expect(saveRevision(edit)).toBe(0)
    expect(await service.save(edit.draft, saveRevision(edit))).toMatchObject({ ok: false, code: 'STALE' })
    expect(service.stored().file).toBe(later)
    const early = startShortcutEdit({ file: emptyShortcutFile, revision: 0, loaded: false })
    expect(early.early).toBe(true)
    const result = await commitOptions({ update: async () => {}, saveShortcuts: async () => ({ ok: false, error: 'Stale.', code: 'STALE' }) as never }, {} as never, emptyShortcutFile, { early: true })
    expect(result).toEqual({ ok: false, stage: 'shortcuts', message: 'Shortcuts were not saved: your saved shortcuts finished loading after you began editing, so your changes were made to the defaults. Choose Cancel and open Options again to edit them.' })
  })
  it('finds a gesture clash OK must refuse, on the platform it is on', () => {
    // Blank-strip New Query and tab Rename share a double-click but are separate pointer targets, so Options can save.
    for (const platform of ['win32', 'linux', 'darwin'] as const) expect(gestureClash(emptyShortcutFile, platform), platform).toBeUndefined()
    // #213: no choice the Mouse view offers clashes today, so the check guards future choices; the validator stands in.
    expect(gestureClash(file([], { gestures: { 'grid.addToSelection': 'alt' } }), 'win32')).toBeUndefined()
    const clashing = (_platform: Platform, choices: ReadonlyMap<string, unknown>) => choices.size ? [{ id: 'grid.addToSelection' as const, severity: 'error' as const, code: 'clash' as const, message: 'One press would do both.' }] : []
    expect(gestureClash(file([], { gestures: { 'grid.addToSelection': 'alt' } }), 'win32', clashing)).toBe('One press would do both.')
    expect(gestureClash(emptyShortcutFile, 'win32', clashing)).toBeUndefined()
  })
  it('lets an untouched draft follow the stored file, so OK saves nothing and stages nothing', () => {
    const service = createFakeShortcutsService({ file: file([{ command: 'file.saveAs', key: 'mod+shift+e' }]), revision: 3 })
    const edit = startShortcutEdit(service.getSnapshot())
    expect(shortcutsToSave(edit)).toBeUndefined()
    service.changeElsewhere(file([{ command: 'file.closeAll', key: 'mod+shift+q' }]))
    const followed = followStored(edit, service.getSnapshot())
    expect([followed.base.revision, followed.draft]).toEqual([4, service.getSnapshot().file])
    expect(shortcutsToSave(followed)).toBeUndefined()
    expect(followStored(followed, service.getSnapshot())).toBe(followed)
  })
})

// The page in a DOM, over the fake service, with the draft held as OptionsDialog holds it.
declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
describe('Shortcuts page', () => {
  let root: Root, host: HTMLElement, service: FakeShortcutsService, latest: ShortcutFile
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    service = createFakeShortcutsService()
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })
  let status = ''
  function Harness({ initial, capture, salvaged }: { initial: ShortcutFile; capture?: CaptureSource; salvaged?: string }) {
    const [draft, setDraft] = useState(initial)
    latest = draft
    return createElement(ShortcutsPage, { draft, stored: emptyShortcutFile, onChange: setDraft, platform: 'win32', files: service, capture, salvaged, onStatus: text => { status = text } })
  }
  const render = (initial: ShortcutFile = emptyShortcutFile, capture?: CaptureSource) => act(() => root.render(createElement(Harness, { initial, capture })))
  const q = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector) ?? document.body.querySelector<T>(`.shortcuts-scrim ${selector}, ${selector}.shortcuts-scrim`)
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button'), ...document.body.querySelectorAll<HTMLButtonElement>('.shortcuts-scrim button')].find(item => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name)
  const click = (element: Element | null | undefined) => act(() => { (element as HTMLElement).click() })
  const row = (id: string, index = 0) => q(`tr[data-row="${id}:${index}"]`)
  const press = (target: Element, init: KeyboardEventInit) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
  const search = (text: string) => act(() => {
    const input = q<HTMLInputElement>('input[aria-label="Search Shortcuts"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  it('shows the heading, the views, the scheme row and the table with the first command selected', async () => {
    await render()
    expect(q('h4')?.textContent).toBe('Keyboard and mouse shortcuts')
    expect([...host.querySelectorAll('[role="radio"]')].map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([['All', 'true'], ['Keyboard', 'false'], ['Mouse', 'false']])
    expect(q<HTMLSelectElement>('#shortcuts-scheme')!.selectedOptions[0].textContent).toBe('SQL Server (default)')
    expect(['Import…', 'Export…', 'Reset All…'].map(name => !!button(name))).toEqual([true, true, true])
    expect(q('table[role="grid"]')?.getAttribute('aria-label')).toBe('Shortcuts')
    expect(row('file.new')?.getAttribute('aria-selected')).toBe('true')
    expect(q('section')?.getAttribute('aria-label')).toBe('Shortcuts for New Query')
    expect(host.textContent).toContain('Shortcut currently used by:')
  })
  it('records a key, checks it as it is pressed, and stages it with Assign', async () => {
    await render()
    await search('file.saveAs')
    await click(row('file.saveAs', -1))
    const capture = q<HTMLInputElement>('#shortcuts-capture')!
    await press(capture, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true })
    expect(capture.value).toBe('Ctrl+Shift+E')
    expect(q('.shortcuts-message')?.textContent).toContain('Ctrl+Shift+E is not used.')
    button('Assign')!.focus()
    await click(button('Assign'))
    expect(latest.bindings).toEqual([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    // Assign is disabled again, so the box for the next key has the focus.
    expect(document.activeElement).toBe(capture)
    expect(row('file.saveAs')?.querySelector('[aria-label="Changed"]')).not.toBeNull()
    expect(capture.value).toBe('')
    // Tab is never recorded: it leaves the box.
    await press(capture, { key: 'Tab', code: 'Tab' })
    expect(capture.value).toBe('')
    // The row's Reset drops the staged entry.
    await click(button('Reset Ctrl+Shift+E for Save As…'))
    expect(latest.bindings).toEqual([])
  })
  it('names the scope at the buttons of a key the command has twice', async () => {
    await render()
    await search('query.execute')
    await click(row('query.execute'))
    expect([button('Remove F5'), !!button('Remove F5 (SQL Query Editor)'), !!button('Remove Ctrl+Enter')]).toEqual([undefined, true, true])
    await click(button('Remove F5 (Query Output)'))
    expect(latest.bindings).toEqual([{ command: 'query.execute', key: 'f5', scope: 'queryOutput', remove: true }])
    expect(!!button('Restore F5 (Query Output)')).toBe(true)
    await click(button('Reset F5 (Query Output) for Execute'))
    expect(latest.bindings).toEqual([])
  })
  it('keeps the focus beside a control its own action takes away or disables', async () => {
    const store = <T>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const workbench = { settings: store({ values: defaultSettings }), keybindings: { ...store(0), getRevision: () => 0, lookup: () => undefined } } as unknown as Workbench
    const initial = file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.saveAs', key: 'mod+alt+f9' }], { gestures: { 'grid.addToSelection': 'alt' } })
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { initial }) })))
    await search('file.saveAs')
    const press = async (name: string) => { button(name)!.focus(); await click(button(name)); return document.activeElement }
    expect(await press('Remove Ctrl+Alt+F9')).toBe(button('Remove Ctrl+Shift+E'))
    expect(await press('Remove Ctrl+Shift+E')).toBe(q('#shortcuts-scope'))
    // Reset in the table takes its row away: the command's other row has the focus, or the capture box when the filter leaves no row.
    await search('')
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { key: 'table', initial }) })))
    await search('file.saveAs')
    expect(await press('Reset Ctrl+Alt+F9 for Save As…')).toBe(row('file.saveAs'))
    expect(await press('Reset Ctrl+Shift+E for Save As…')).toBe(row('file.saveAs', -1))
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { key: 'filtered', initial: file([{ command: 'file.saveAs', key: 'mod+shift+e' }]) }) })))
    await search('@modified @kind:keyboard')
    expect(await press('Reset Ctrl+Shift+E for Save As…')).toBe(q('#shortcuts-capture'))
    expect(q('section')?.getAttribute('aria-label')).toBe('Shortcuts for Save As…')
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { key: 'mouse', initial }) })))
    await click([...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Mouse'))
    await search('')
    const reset = q<HTMLButtonElement>('.mouse-reset:not(:disabled)')!
    reset.focus()
    await click(reset)
    expect(document.activeElement).toBe(reset.closest('tr')!.querySelector('select'))
    expect(reset.disabled).toBe(true)

    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { key: 'command', initial }) })))
    await search('file.saveAs')
    expect(await press('Reset Command')).toBe(q('#shortcuts-scope'))
    expect(button('Reset Command')!.disabled).toBe(true)
    // A disabled button would drop the focus while the system's file dialog is open.
    for (const [name, method, cancelled] of [['Import…', 'importFile', { ok: true, value: { cancelled: true } }], ['Export…', 'exportFile', { ok: true, value: { cancelled: true } }]] as const) {
      const pending = deferred<typeof cancelled>()
      const call = vi.spyOn(service, method).mockReturnValue(pending.promise as never)
      expect(await press(name)).toBe(button(name))
      for (const other of ['Import…', 'Export…']) expect([button(other)!.getAttribute('aria-disabled'), button(other)!.disabled], other).toEqual(['true', false])
      await click(button(name))
      expect(call).toHaveBeenCalledTimes(1)
      await act(async () => { pending.resolve(cancelled) })
      expect(button(name)!.getAttribute('aria-disabled')).toBeNull()
      expect(document.activeElement).toBe(button(name))
    }
  })
  it('gives the focus to the search box when Clear filters goes with the empty table', async () => {
    await render()
    const clear = async () => { await act(() => { button('Clear filters')!.focus() }); await click(button('Clear filters')); return document.activeElement }
    const box = () => q<HTMLInputElement>('input[aria-label="Search Shortcuts"]')
    await search('no such command')
    expect(await clear()).toBe(box())
    expect(box()!.value).toBe('')
    // Recording keys had taken the box's place.
    await click(button('Record Keys'))
    await press(q('#shortcuts-record')!, { key: 'F9', code: 'F9', ctrlKey: true, altKey: true, shiftKey: true })
    expect(await clear()).toBe(box())
    expect(box()).not.toBeNull()
  })
  it('refuses a key Assign may not take, and opens the conflict sheet for one in use', async () => {
    await render()
    await search('file.saveAs')
    await click(row('file.saveAs', -1))
    const capture = q<HTMLInputElement>('#shortcuts-capture')!
    await press(capture, { key: 'Enter', code: 'Enter' })
    expect(q('.shortcuts-message[role="alert"]')?.textContent).toContain('cannot be a Global shortcut')
    expect(button('Assign')?.disabled).toBe(true)
    await press(capture, { key: 'u', code: 'KeyU', ctrlKey: true })
    expect(host.textContent).toContain('Change Database…')
    button('Assign')!.focus()
    await click(button('Assign'))
    const sheet = q('[role="alertdialog"]')!
    expect(sheet.querySelector('h4')?.textContent).toBe('Ctrl+U is already used')
    expect([...sheet.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Reassign', 'Use SQL Query Editor', 'Cancel'])
    // Escape cancels the sheet and nothing is staged.
    await press(sheet, { key: 'Escape', code: 'Escape' })
    expect(q('[role="alertdialog"]')).toBeNull()
    expect(document.activeElement).toBe(button('Assign'))
    expect(latest.bindings).toEqual([])
    await click(button('Assign'))
    await click(button('Reassign'))
    expect(document.activeElement).toBe(capture)
    expect(latest.bindings).toEqual([{ command: 'query.changeDatabase', key: 'mod+u', remove: true }, { command: 'file.saveAs', key: 'mod+u' }])
  })
  it('offers a scope change only when that lets the two-part shortcut through, then waits for Assign', async () => {
    await render()
    await search('query.execute')
    await click(row('query.execute'))
    const field = q<HTMLInputElement>('#shortcuts-capture')!
    const scope = q<HTMLSelectElement>('#shortcuts-scope')!
    const chord = async (key: string) => {
      await press(field, { key: 'k', code: 'KeyK', ctrlKey: true })
      await press(field, { key, code: 'Key' + key.toUpperCase(), ctrlKey: true })
    }
    expect(scope.value).toBe('global')
    await chord('c') // Comment Selection already owns it.
    expect(button('Use in SQL Query Editor')).toBeUndefined()
    await chord('j')
    expect(button('Assign')!.disabled).toBe(true)
    const change = button('Use in SQL Query Editor')
    expect(change).toBeDefined()
    await click(change)
    expect(scope.value).toBe('queryEditor')
    expect(document.activeElement).toBe(scope)
    expect(field.value).toBe('Ctrl+K Ctrl+J')
    expect(button('Use in SQL Query Editor')).toBeUndefined()
    expect(latest.bindings).toEqual([])
    await click(button('Assign'))
    expect(latest.bindings).toEqual([{ command: 'query.execute', key: 'mod+k mod+j', scope: 'queryEditor' }])
  })
  it('records through the workbench\'s capture when there is one, two-part chords included', async () => {
    let listener: ((chord: string) => void) | undefined, stopped = 0
    const capture: CaptureSource = onChord => { listener = onChord; return () => { stopped++; listener = undefined } }
    await render(emptyShortcutFile, capture)
    await search('file.saveAs')
    await click(row('file.saveAs', -1))
    const field = q<HTMLInputElement>('#shortcuts-capture')!
    await act(() => { field.focus() })
    expect(listener).toBeDefined()
    await act(() => listener!('ctrl+k ctrl+q'))
    expect(field.value).toBe('Ctrl+K Ctrl+Q')
    // A two-part shortcut works only in the query editor.
    expect(q('.shortcuts-message[role="alert"]')?.textContent).toContain('Two-part shortcuts must start with Ctrl+K')
    await act(() => { q<HTMLSelectElement>('#shortcuts-scope')!.value = 'queryEditor'; q('#shortcuts-scope')!.dispatchEvent(new Event('change', { bubbles: true })) })
    await click(button('Assign'))
    expect(latest.bindings).toEqual([{ command: 'file.saveAs', key: 'mod+k mod+q', scope: 'queryEditor' }])
    await act(() => { field.blur() })
    expect(stopped).toBe(1)
  })
  it('restarts the capture StrictMode stopped, keeps typed text out, and lets a Ctrl+K prompt lapse after 5 s', async () => {
    // #226, #184 and #256
    let listener: ((chord: string) => void) | undefined, prefix: ((chord: string) => void) | undefined
    const capture: CaptureSource = (onChord, options) => { listener = onChord; prefix = options.onPrefix; return () => { listener = undefined } }
    vi.useFakeTimers()
    try {
      await act(() => root.render(createElement(StrictMode, null, createElement(Harness, { initial: emptyShortcutFile, capture }))))
      await click(button('Record Keys'))
      const field = q<HTMLInputElement>('#shortcuts-record')!
      expect(document.activeElement).toBe(field)
      expect(listener).toBeDefined()
      const typed = new InputEvent('beforeinput', { data: 'é', inputType: 'insertCompositionText', bubbles: true, cancelable: true })
      field.dispatchEvent(typed)
      expect(typed.defaultPrevented).toBe(true)
      await act(() => prefix!('ctrl+k'))
      expect(field.value).toBe('Ctrl+K, …')
      await act(() => { vi.advanceTimersByTime(5000) })
      expect(field.value).toBe('')
    } finally { vi.useRealTimers() }
  })
  it('shows a locked command\'s reason and keeps it from being changed', async () => {
    await render()
    await search('edit.copy')
    await click(row('edit.copy'))
    expect(host.textContent).toContain('The clipboard keys stay with the system.')
    expect(q<HTMLFieldSetElement>('fieldset.shortcuts-new')!.disabled).toBe(true)
    expect(button('Remove Ctrl+C')).toBeUndefined()
  })
  it('refuses a file main could not read, and previews and merges one it could', async () => {
    await render()
    service.answerImport({ error: 'It is not a Varia shortcuts file, or it is larger than 128 KiB.' })
    await click(button('Import…'))
    await act(async () => {})
    expect(q('[role="alertdialog"] h4')?.textContent).toBe('This file cannot be imported')
    expect(q('[role="alertdialog"]')?.textContent).toContain('larger than 128 KiB. Nothing was changed.')
    await click(button('OK'))
    expect(latest).toBe(emptyShortcutFile)
    service.answerImport({ file: file([{ command: 'file.closeAll', key: 'mod+shift+q' }]) })
    await click(button('Import…'))
    await act(async () => {})
    expect(q('[role="dialog"] h4')?.textContent).toBe('Import shortcuts')
    await click(button('Import'))
    expect(latest.bindings).toEqual([{ command: 'file.closeAll', key: 'mod+shift+q' }])
    // Nothing is saved until OK.
    expect(service.saves).toEqual([])
  })
  it('keeps Enter on a sheet\'s radio from submitting Options, and gives focus back to the opener when a sheet closes', async () => {
    // #217 and #218
    await render()
    service.answerImport({ file: file([{ command: 'file.closeAll', key: 'mod+shift+q' }]) })
    const opener = button('Import…')!
    await act(async () => { opener.focus(); opener.click() })
    await act(async () => {})
    const radio = q<HTMLInputElement>('[role="dialog"] input[type="radio"]')!
    const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
    await act(() => { radio.dispatchEvent(enter) })
    expect(enter.defaultPrevented).toBe(true)
    await press(radio, { key: 'Escape', code: 'Escape' })
    expect(q('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
  it('exports the draft and resets all of it after asking', async () => {
    await render(file([{ command: 'file.closeAll', key: 'mod+shift+q' }, { command: 'file.closeAll', key: 'meta+q', platform: 'darwin' }]))
    await click(button('Export…'))
    await act(async () => {})
    expect(service.exports).toEqual([latest])
    // The dialog's footer says so; nothing is inserted above the table.
    expect(status).toBe('Exported 2 shortcuts and 0 gestures, without the defaults')
    expect(host.textContent).not.toContain('Exported')
    vi.spyOn(service, 'exportFile').mockResolvedValueOnce({ ok: false, error: 'The disk is full.' })
    await click(button('Export…'))
    await act(async () => {})
    expect(status).toBe('')
    expect(q('.shortcuts-sheet')?.textContent).toContain('Export failedThe disk is full.')
    await click(button('OK'))
    button('Reset All…')!.focus()
    await click(button('Reset All…'))
    expect(q('[role="alertdialog"]')?.textContent).toContain('1 entry for other platforms stay in the file')
    await click([...q('[role="alertdialog"]')!.querySelectorAll('button')].find(item => item.textContent === 'Reset All'))
    expect(latest.bindings).toEqual([{ command: 'file.closeAll', key: 'meta+q', platform: 'darwin' }])
    // Other platforms' entries can still be reset, so the button that asked has the focus back.
    expect(document.activeElement).toBe(button('Reset All…'))
    await click(button('Reset All…'))
    await click(q('[role="alertdialog"] input'))
    await click([...q('[role="alertdialog"]')!.querySelectorAll('button')].find(item => item.textContent === 'Reset All'))
    expect(document.activeElement).toBe(q('#shortcuts-scheme'))
  })
  it('keeps a table header\'s line with the header while the rows scroll under it', () => {
    // A collapsed border belongs to the table and scrolls away from a sticky header.
    const value = (selector: string, property: string) => stylesheetRules().filter(rule => !rule.at.length && rule.selector === selector).flatMap(rule => rule.declarations.filter(item => item.property === property).map(item => item.value))
    expect(value('.shortcuts-table table, .mouse-view', 'border-collapse')).toEqual(['separate'])
    expect(value('.shortcuts-table thead th', 'height')).toEqual(['var(--varia-row)'])
    expect(value('.shortcuts-table', 'scroll-padding-top')).toEqual(value('.shortcuts-table thead th', 'height'))
    for (const header of ['.shortcuts-table thead th', '.mouse-view thead th']) expect([value(header, 'position'), value(header, 'border-bottom')[0]]).toEqual([['sticky'], expect.stringMatching(/^1px solid /)])
  })
  it('keeps selected key caps legible against the selection, including user shortcuts with their own fill', () => {
    const selected = stylesheetRules().find(rule => rule.selector === '.shortcuts-table tr[aria-selected="true"] kbd')
    expect(selected?.declarations).toEqual(expect.arrayContaining([
      { property: 'color', value: 'inherit' },
      { property: 'background', value: 'transparent' },
      { property: 'border-color', value: expect.stringContaining('currentColor') }
    ]))
  })
  it('shortens only the notice chip in the heading\'s row, so the table keeps its place when a notice goes', () => {
    const has = (selector: string, property: string, value: string) => stylesheetRules().some(rule => !rule.at.length && rule.selector === selector && rule.declarations.some(item => item.property === property && item.value === value))
    expect(has('.shortcuts-title', 'flex', 'none')).toBe(true)
    expect(has('.shortcuts-title', 'white-space', 'nowrap')).toBe(true)
    expect(has('.shortcuts-head-main > .state-chip-trigger', 'flex', '0 1 auto')).toBe(true)
  })
  it('keeps the inspector\'s command highlighted when Show other platforms keeps one row a command', async () => {
    // #223
    // Keep both bindings free: Ctrl/⌘+Shift+R now belongs to Refresh Local Cache in the editor.
    await render(file([{ command: 'file.saveAs', key: 'mod+shift+e' }, { command: 'file.saveAs', key: 'mod+shift+j' }]))
    await search('file.saveAs')
    await click(row('file.saveAs', 1))
    await click([...host.querySelectorAll('label')].find(item => item.textContent === 'Show other platforms')!.querySelector('input'))
    expect(row('file.saveAs', 0)?.getAttribute('aria-selected')).toBe('true')
    expect(q('section')?.getAttribute('aria-label')).toBe('Shortcuts for Save As…')
  })
  it('shows a key the command has in two scopes once for each platform, as the user\'s when one of them is', async () => {
    // F5 is the editor's and the output's; the user has added Ctrl/⌘+Enter for the grid.
    await render(file([{ command: 'query.execute', key: 'mod+enter', scope: 'resultsGrid' }]))
    await search('query.execute')
    await click([...host.querySelectorAll('label')].find(item => item.textContent === 'Show other platforms')!.querySelector('input'))
    const cells = [...row('query.execute')!.querySelectorAll<HTMLElement>('td[data-copy]')].slice(1)
    const drawn = cells.map(cell => [...cell.querySelectorAll('.shortcuts-keys')].map(keys => `${keys.textContent} ${keys.getAttribute('data-source')}`))
    expect(cells.slice(0, 2).map(cell => cell.dataset.copy)).toEqual(Array(2).fill('Ctrl+Enter, F5, Ctrl+E'))
    expect(drawn.slice(0, 2)).toEqual(Array(2).fill(['Ctrl+Enter user', 'F5 default', 'Ctrl+E default']))
    expect([cells.length, drawn[2].filter(keys => keys === 'F5 default').length, drawn[2].filter(keys => keys.endsWith(' user')).length]).toEqual([3, 1, 1])
  })
  it('records keys without the search text it hides', async () => {
    // #228
    await render()
    await search('foo')
    await click(button('Record Keys'))
    expect([...host.querySelectorAll<HTMLButtonElement>('.chip')].every(chip => chip.disabled)).toBe(true)
    await press(q('#shortcuts-record')!, { key: 's', code: 'KeyS', ctrlKey: true })
    expect(host.textContent).not.toContain('No shortcut uses those keys.')
    expect(row('file.save')).not.toBeNull()
  })
  it('stays on the command it just edited when the filter no longer matches it', async () => {
    // #229
    await render()
    await search('@unbound file.saveAs')
    await click(row('file.saveAs', -1))
    await press(q<HTMLInputElement>('#shortcuts-capture')!, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true })
    await click(button('Assign'))
    expect(latest.bindings).toEqual([{ command: 'file.saveAs', key: 'mod+shift+e' }])
    expect(q('section')?.getAttribute('aria-label')).toBe('Shortcuts for Save As…')
    // A new filter lets it go.
    await search('@unbound')
    expect(q('section')?.getAttribute('aria-label')).not.toBe('Shortcuts for Save As…')
  })
  it('shows gesture rows without the empty message, and reaches them from the keyboard', async () => {
    // #254 and #255
    await render()
    await search('@kind:mouse')
    expect(host.textContent).not.toContain('No shortcuts match.')
    const gestures = [...host.querySelectorAll<HTMLElement>('tr.shortcuts-gesture')]
    expect(gestures.length).toBeGreaterThan(1)
    // #294: with no command row matching, the first gesture row is the grid's one tab stop.
    expect(host.querySelectorAll('tr[data-row]:not(.shortcuts-gesture)')).toHaveLength(0)
    expect(gestures.map(gesture => gesture.tabIndex)).toEqual([0, ...gestures.slice(1).map(() => -1)])
    await act(() => { gestures[0].focus() })
    await press(gestures[0], { key: 'ArrowDown', code: 'ArrowDown' })
    expect(document.activeElement).toBe(gestures[1])
    // Enter opens the Mouse view, which reads the workbench's settings.
    const store = <T>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const workbench = { settings: store({ values: defaultSettings }), keybindings: { ...store(0), getRevision: () => 0, lookup: () => undefined } } as unknown as Workbench
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { initial: emptyShortcutFile }) })))
    await press(host.querySelectorAll<HTMLElement>('tr.shortcuts-gesture')[1], { key: 'Enter', code: 'Enter' })
    expect(host.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('Mouse')
    // The row went with the table.
    expect(document.activeElement).toBe(host.querySelector('[role="radio"][aria-checked="true"]'))
  })
  it('keeps one tab stop on a gesture row when a search names only a gesture', async () => {
    // #294
    await render()
    await search('Insert Server Name')
    expect(host.querySelectorAll('tr[data-row]:not(.shortcuts-gesture)')).toHaveLength(0)
    const tabbable = [...host.querySelectorAll<HTMLElement>('tr[data-row]')].filter(item => item.tabIndex === 0)
    expect(tabbable.map(item => item.textContent)).toEqual([expect.stringContaining('Insert Server Name')])
    // A command row, once one matches, holds the stop again.
    await search('file.saveAs')
    expect([...host.querySelectorAll<HTMLElement>('tr.shortcuts-gesture')].every(item => item.tabIndex === -1)).toBe(true)
    expect([...host.querySelectorAll<HTMLElement>('tr[data-row]')].filter(item => item.tabIndex === 0)).toHaveLength(1)
  })
  it('shows the Options draft\'s multi-cursor modifier in both views, not the saved one', async () => {
    // #214, page side: the saved setting is Alt+Click; the dialog's draft says Ctrl+Click.
    const store = <T>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const workbench = { settings: store({ values: defaultSettings }), keybindings: { ...store(0), getRevision: () => 0, lookup: () => undefined } } as unknown as Workbench
    const page = createElement(ShortcutsPage, { draft: emptyShortcutFile, stored: emptyShortcutFile, onChange: () => {}, platform: 'win32', files: service, linked: { multiCursorModifier: 'ctrlCmd' } })
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: page })))
    const addCursor = () => [...host.querySelectorAll('tr')].find(item => item.cells[0]?.textContent?.trim() === 'Add Cursor')?.textContent
    expect(addCursor()).toContain('Ctrl+Click')
    await click([...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Mouse'))
    expect(addCursor()).toContain('Ctrl+Click')
  })
  it('lists entries that no longer apply, and removes them', async () => {
    // A chip in the heading's row holds what lasts, so the table keeps its place.
    await act(() => root.render(createElement(Harness, { initial: file([{ command: 'file.saveAs', key: 'mod+u' }]), salvaged: '' })))
    const chip = () => q<HTMLButtonElement>('.shortcuts-head .shortcuts-notice-chip')
    expect(chip()?.textContent).toBe('1 no longer applies, some not read')
    const popover = () => document.querySelector('.shortcuts-notices')
    const inPopover = (name: string) => [...popover()!.querySelectorAll('button')].find(item => item.textContent === name)
    await click(chip())
    expect(popover()?.textContent).toContain('1 shortcut no longer applies.')
    expect(popover()?.textContent).toContain('Some shortcuts could not be read.')
    inPopover('Remove')!.focus()
    await click(inPopover('Remove'))
    expect(latest.bindings).toEqual([])
    // The other notice stays open, with the focus on its button.
    expect(document.activeElement).toBe(inPopover('Dismiss'))
    expect(chip()?.textContent).toBe('Some not read')
    // The last notice takes the chip away and leaves the focus on the page.
    await click(inPopover('Dismiss'))
    expect(chip()).toBeNull()
    expect(document.activeElement?.id).toBe('shortcuts-scheme')
  })
  it('keeps one message slot of a fixed height for the hint, the lock and the verdict', async () => {
    await render()
    const slot = () => q('.shortcuts-inspector-message')!
    expect(slot().textContent).toContain('Tab leaves the box')
    await press(q('#shortcuts-capture')!, { key: 'o', code: 'KeyO', ctrlKey: true })
    expect(slot().textContent).toContain('Ctrl+O is already used by')
    expect(q('.shortcuts-used')?.textContent).toBe('Open File… (Global)')
    await search('edit.addCursorsToLineEnds')
    expect(slot().textContent).toContain('Editor key.')
    // Every message of the inspector is in it, and neither it nor the command's own list sets the pane's height.
    expect(host.querySelectorAll('.shortcuts-inspector .shortcuts-message')).toHaveLength(1)
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\.shortcuts-inspector-message \{ flex: none; height: calc\(2lh [^}]*overflow-y: auto; \}/)
    expect(css).toMatch(/\.shortcuts-current \{ contain: size; \}/)
  })
  it('shows gesture rows for @modified, @conflicts, @unbound, @source:, @scope:, @command: in All view and reflects gestures in chip counts', async () => {
    // On Linux, Alt+Drag for Insert Server Name produces a conflict warning; Off for Peek on Hover makes it unbound.
    const gestureDraft = file([], { gestures: { 'explorer.dropServerName': 'alt', 'explorer.peekHover': 'off' } })
    const baseUnbound = host.querySelectorAll('.chip').length
    expect(baseUnbound).toBe(0)
    await act(() => root.render(createElement(ShortcutsPage, { draft: gestureDraft, stored: emptyShortcutFile, onChange: () => {}, platform: 'linux', files: service })))
    const chipCount = (label: string) => {
      const chip = [...host.querySelectorAll<HTMLButtonElement>('.chip')].find(item => item.textContent?.includes(label))
      return Number(chip?.querySelector('.chip-count')?.textContent ?? NaN)
    }
    const baseRows = commandRows(emptyShortcutFile, 'linux')
    const baseUnboundCommands = baseRows.filter(row => !row.bindings.some(binding => binding.source !== 'removed')).length
    expect(chipCount('Modified')).toBe(2)
    expect(chipCount('Conflicts')).toBe(1)
    expect(chipCount('Unbound')).toBe(baseUnboundCommands + 1)

    const gestureTitles = () => [...host.querySelectorAll<HTMLElement>('tr.shortcuts-gesture .shortcuts-command-title')].map(el => el.textContent)
    const countText = () => q('.shortcuts-count')?.textContent
    expect(countText()).toContain('gestures')
    await search('@modified')
    expect(gestureTitles()).toEqual(expect.arrayContaining(['Insert Server Name', 'Peek on Hover']))
    expect(gestureTitles()).toHaveLength(2)
    expect(countText()).toBe('2 gestures')
    await search('@conflicts')
    expect(gestureTitles()).toEqual(['Insert Server Name'])
    expect(countText()).toBe('1 gesture')
    await search('@unbound')
    expect(gestureTitles()).toEqual(['Peek on Hover'])
    await search('@source:user')
    expect(gestureTitles()).toEqual(expect.arrayContaining(['Insert Server Name', 'Peek on Hover']))
    await search('@scope:grid')
    expect(gestureTitles().length).toBeGreaterThan(0)
    await search('@command:explorer.peek')
    expect(gestureTitles()).toEqual(['Peek on Hover'])

    // @kind:keyboard hides gestures, @kind:mouse @modified shows only modified gestures, and Record Keys with chords hides gestures.
    await search('@kind:keyboard')
    expect(gestureTitles()).toEqual([])
    expect(countText()).not.toContain('gesture')
    await search('@kind:mouse @modified')
    expect(gestureTitles()).toEqual(expect.arrayContaining(['Insert Server Name', 'Peek on Hover']))
    expect(host.querySelectorAll('tr[data-row]:not(.shortcuts-gesture)')).toHaveLength(0)
    await search('')
    await click(button('Record Keys'))
    await press(q('#shortcuts-record')!, { key: 's', code: 'KeyS', ctrlKey: true })
    expect(gestureTitles()).toEqual([])
    await click(button('Record Keys'))

    // Switching to Keyboard view excludes gestures from chip counts, status text, and table rows.
    await search('')
    await click([...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Keyboard'))
    expect(chipCount('Modified')).toBe(0)
    expect(chipCount('Conflicts')).toBe(0)
    expect(chipCount('Unbound')).toBe(baseUnboundCommands)
    expect(countText()).not.toContain('gesture')
    expect(host.querySelectorAll('tr.shortcuts-gesture')).toHaveLength(0)
  })
  it('memoizes commandRows across search keystrokes, hides Record Keys in Mouse view, and blocks scrim pointerdown', async () => {
    const spy = vi.spyOn(shortcutDraftModule, 'commandRows')
    const store = <T>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const workbench = { settings: store({ values: defaultSettings }), keybindings: { ...store(0), getRevision: () => 0, lookup: () => undefined } } as unknown as Workbench
    await act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness, { initial: emptyShortcutFile }) })))
    const initialCalls = spy.mock.calls.length
    expect(initialCalls).toBe(1)

    // Typing in search and selecting rows must not recompute commandRows (effectiveRules is memoized).
    await search('save')
    await search('save as')
    expect(spy.mock.calls.length).toBe(initialCalls)
    spy.mockRestore()

    // Entering Record Keys and switching to Mouse exits recording and hides Record Keys.
    await click(button('Record Keys'))
    expect(q('#shortcuts-record')).not.toBeNull()
    await click([...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Mouse'))
    expect(button('Record Keys')).toBeUndefined()
    expect(q('#shortcuts-record')).toBeNull()
    expect(q<HTMLInputElement>('input[aria-label="Search Shortcuts"]')?.value).toBe('save as')

    // Scrim blocks pointerdown/mousedown and styles.css fixes full-dialog coverage and dark-mode shadow token.
    await click(button('Export…'))
    await act(async () => {})
    service.answerImport({ error: 'Invalid.' })
    await click(button('Import…'))
    await act(async () => {})
    const scrim = q('.shortcuts-scrim')!
    expect(scrim).not.toBeNull()
    const pd = new Event('pointerdown', { bubbles: true, cancelable: true })
    scrim.dispatchEvent(pd)
    expect(pd.defaultPrevented).toBe(true)
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\.shortcuts-scrim\s*\{[^}]*position:\s*fixed;\s*inset:\s*0;/)
    expect(css).toMatch(/\.shortcuts-sheet\s*\{[^}]*box-shadow:\s*var\(--varia-shadow-popover\)\s+var\(--varia-widget-shadow\);/)
  })
})

// #250: the dialog itself, so dropping saveRevision, the followStored effect or the replace choice fails here.
describe('Options dialog over the shortcuts service', () => {
  let root: Root, host: HTMLElement
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })
  const mount = async (service: FakeShortcutsService, documents = { focusActive: vi.fn() }, platform: Platform = 'win32', targetRoot: Root = root) => {
    const settings = new SettingsService({
      getSettings: async () => ({ ok: true, value: { revision: 1, values: defaultSettings } }),
      updateSettings: async () => ({ ok: true, value: { revision: 1, values: defaultSettings } }),
      onSettingsChanged: () => () => {}
    } as never)
    settings.openDialog(shortcutsPageId)
    const workbench = { settings, platform, keybindings: { capture: () => () => {}, subscribe: () => () => {}, getRevision: () => 0, lookup: () => undefined }, documents } as unknown as Workbench
    await act(async () => targetRoot.render(createElement(WorkbenchProvider, { workbench, children: createElement(ShortcutsProvider, { shortcuts: service, children: createElement(OptionsDialog, { page: shortcutsPageId }) }) })))
    return settings
  }
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name)!
  const ok = () => act(async () => { button('OK').click() })
  const alert = () => host.querySelector('[role="alert"]')?.textContent ?? ''

  it('refuses to overwrite another window\'s save until the user chooses OK again, and then only that save', async () => {
    const service = createFakeShortcutsService()
    const settings = await mount(service)
    await act(async () => { button('Remove Ctrl+N').click() })
    const theirs = file([{ command: 'file.closeAll', key: 'mod+shift+q' }])
    await act(async () => service.changeElsewhere(theirs))
    await ok()
    expect(alert()).toContain('they changed in another window')
    expect(service.stored().file).toBe(theirs)
    // A third save after the warning is not the one the user agreed to replace: OK warns again.
    const later = file([{ command: 'file.closeAll', key: 'mod+shift+w' }])
    await act(async () => service.changeElsewhere(later))
    await ok()
    expect(service.stored().file).toBe(later)
    expect(settings.dialog.getSnapshot().open).toBe(true)
    await ok()
    expect(service.stored().file.bindings).toEqual([{ command: 'file.new', key: 'mod+n', remove: true }])
    expect(settings.dialog.getSnapshot().open).toBe(false)
  })
  it('gives focus to the active document when what opened the dialog is gone', async () => {
    // The status bar's Results discarded item opens Options and goes when its setting is turned off there.
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const documents = { focusActive: vi.fn() }
    await mount(createFakeShortcutsService(), documents)
    opener.remove()
    await act(async () => { button('Cancel').click() })
    expect(documents.focusActive).toHaveBeenCalledTimes(1)
  })
  it('lets an untouched draft follow another window\'s save, so OK saves nothing', async () => {
    const service = createFakeShortcutsService()
    await mount(service)
    const theirs = file([{ command: 'file.closeAll', key: 'mod+shift+q' }])
    await act(async () => service.changeElsewhere(theirs))
    const revision = service.stored().revision
    await ok()
    expect([service.stored().file, service.stored().revision]).toEqual([theirs, revision])
  })
  it('says in the footer what was exported, until another page is opened', async () => {
    await mount(createFakeShortcutsService())
    const outcome = () => host.querySelector('.options-outcome')!.textContent
    await act(async () => { button('Export…').click() })
    expect(outcome()).toBe('Exported 0 shortcuts and 0 gestures, without the defaults')
    await act(async () => { host.querySelector<HTMLElement>('[data-page="environment"]')!.click() })
    expect(outcome()).toBe('')
  })
  it('keeps the Unbound filter from Keyboard and clears it from the empty Mouse view', async () => {
    await mount(createFakeShortcutsService())
    const view = (name: string) => act(async () => { [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.textContent === name)!.click() })
    await view('Keyboard')
    await act(async () => { [...host.querySelectorAll<HTMLElement>('.chip')].find(item => item.textContent?.includes('Unbound'))!.click() })
    await view('Mouse')
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search Shortcuts"]')!
    expect(search.value.trim()).toBe('@unbound')
    expect(host.querySelector('.mouse-empty')?.textContent).toContain('No gestures match.')
    expect(button('Clear filters')).toBeDefined()
    await act(async () => { button('Clear filters').focus(); button('Clear filters').click() })
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)
    expect(host.querySelector('table[aria-label="Mouse gestures"]')).not.toBeNull()
    expect(button('Clear filters')).toBeUndefined()
  })

  it('wires onOpenPage from OptionsDialog into ShortcutsPage Mouse view for linked settings', async () => {
    const service = createFakeShortcutsService()
    await mount(service)
    const mouseRadio = [...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Mouse') as HTMLElement
    await act(async () => { mouseRadio.click() })
    const link = host.querySelector<HTMLButtonElement>('button.mouse-link')
    expect(link?.textContent).toBe('Text Editor › General')
    await act(async () => { link!.click() })
    expect(host.querySelector('.options-heading')?.textContent).toContain('Text Editor › General')
  })
  it('intercepts Cmd+W inside a Shortcuts modal sheet on macOS without closing Options or showing the confirm bar', async () => {
    const dialogDoc = document.implementation.createHTMLDocument('Options')
    const dialogHost = dialogDoc.createElement('div')
    dialogDoc.body.append(dialogHost)
    const dialogRoot = createRoot(dialogHost)
    try {
      const service = createFakeShortcutsService()
      const settings = await mount(service, { focusActive: vi.fn() }, 'darwin', dialogRoot)
      const removeBtn = [...dialogHost.querySelectorAll<HTMLButtonElement>('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === 'Remove ⌘N')!
      await act(async () => { removeBtn.click() })
      const resetAllBtn = [...dialogHost.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === 'Reset All…')!
      await act(async () => { resetAllBtn.click() })
      const sheet = dialogDoc.body.querySelector<HTMLElement>('.shortcuts-sheet')!
      expect(sheet).not.toBeNull()
      await act(async () => { sheet.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true })) })
      expect(dialogDoc.body.querySelector('.shortcuts-sheet')).toBeNull()
      expect(settings.dialog.getSnapshot().open).toBe(true)
      expect(dialogHost.textContent).not.toContain('Discard changes?')
    } finally {
      act(() => dialogRoot.unmount())
      dialogHost.remove()
    }
  })
  it('does not recompute gestureRows on unrelated OptionsDialog re-renders in All or Mouse view', async () => {
    const spy = vi.spyOn(gestureRowsModule, 'gestureRows')
    try {
      const service = createFakeShortcutsService()
      await mount(service)
      const afterAllMount = spy.mock.calls.length
      // Focusing another treeitem updates `treeFocus` in OptionsDialog without leaving the Shortcuts page.
      const envGroup = host.querySelector<HTMLElement>('[role="treeitem"][data-page="environment"]')!
      const textGroup = host.querySelector<HTMLElement>('[role="treeitem"][data-page="textEditor"]')!
      await act(async () => { envGroup.focus() })
      expect(envGroup.tabIndex).toBe(0)
      expect(spy.mock.calls.length).toBe(afterAllMount)

      const mouseRadio = [...host.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Mouse') as HTMLElement
      await act(async () => { mouseRadio.click() })
      const afterMouseMount = spy.mock.calls.length
      await act(async () => { textGroup.focus() })
      expect(textGroup.tabIndex).toBe(0)
      expect(spy.mock.calls.length).toBe(afterMouseMount)
    } finally {
      spy.mockRestore()
    }
  })
})
