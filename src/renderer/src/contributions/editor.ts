import { editorGroupLimits } from '../../../shared/editor-groups'
import { documentProvider, isQueryDocument, isTextDocument, type QueryTab } from '../documents'
import type { CommandArgs, Disposable } from '../core/types'
import { windows } from '../core/windows'
import { revealQueryWorkspace } from '../services/workspace'
import { queryHintActions } from '../editor/query-hint-actions'
import type { Workbench } from '../core/workbench'
import { triggerEditorAction } from '../editor/actions'

// Monaco actions behind the Edit menu's editor commands. Monaco keeps dispatching their keys; the catalogue only labels
// them. Quick Find and Quick Replace choose their search text first, so they are editing commands (contributions/editing.ts).
const editorActions = [
  ['edit.toggleLineComment', 'editor.action.commentLine'], ['edit.commentLines', 'editor.action.addCommentLine'], ['edit.uncommentLines', 'editor.action.removeCommentLine'],
  ['edit.moveLinesUp', 'editor.action.moveLinesUpAction'], ['edit.moveLinesDown', 'editor.action.moveLinesDownAction'],
  ['edit.copyLinesUp', 'editor.action.copyLinesUpAction'], ['edit.copyLinesDown', 'editor.action.copyLinesDownAction'],
  ['edit.deleteLines', 'editor.action.deleteLines'], ['edit.duplicateSelection', 'editor.action.duplicateSelection'],
  ['edit.insertLineAbove', 'editor.action.insertLineBefore'], ['edit.insertLineBelow', 'editor.action.insertLineAfter'],
  ['edit.joinLines', 'editor.action.joinLines'], ['edit.sortLinesAscending', 'editor.action.sortLinesAscending'],
  ['edit.sortLinesDescending', 'editor.action.sortLinesDescending'], ['edit.removeDuplicateLines', 'editor.action.removeDuplicateLines'],
  ['edit.trimTrailingWhitespace', 'editor.action.trimTrailingWhitespace'],
  ['edit.addSelectionToNextMatch', 'editor.action.addSelectionToNextFindMatch'], ['edit.moveSelectionToNextMatch', 'editor.action.moveSelectionToNextFindMatch'],
  ['edit.changeAllOccurrences', 'editor.action.changeAll'], ['edit.addCursorAbove', 'editor.action.insertCursorAbove'],
  ['edit.addCursorBelow', 'editor.action.insertCursorBelow'], ['edit.addCursorsToLineEnds', 'editor.action.insertCursorAtEndOfEachLineSelected']
] as const

interface SharedTabDocs {
  getSnapshot(): { readonly documents: readonly { readonly id: string; readonly pinned?: boolean }[]; readonly activeId: string; readonly busy?: boolean }
  get(id: string): { readonly id: string; readonly pinned?: boolean } | undefined
  activate(id: string): void
  setPinned(id: string, pinned: boolean): boolean
  canPopOut?(id: string): boolean
  focusActive?(): void
}

/**
 * Document & editor-group commands: Monaco action wrappers, word wrap, insert or overtype, workspace-aware moving
 * between open documents in tab order, pinning, and editor groups' splits and moves (docs/editor-groups.md).
 */
export function editorContribution({ commands, documents, workspace, editorOptions, editorGroups, inputMode, tabRename, ssisDocuments, ssisEditorGroups, queryHints }: Pick<Workbench, 'commands' | 'documents' | 'editorOptions' | 'editorGroups' | 'inputMode' | 'tabRename'> & {
  readonly workspace?: Workbench['workspace']
  readonly queryHints?: Workbench['queryHints']
  readonly ssisDocuments?: Workbench['ssisDocuments']
  readonly ssisEditorGroups?: Workbench['ssisEditorGroups']
}): Disposable {
  const isSsis = (args?: CommandArgs): boolean =>
    (typeof commands.effectiveWorkspace === 'function' ? commands.effectiveWorkspace(args) : args?.state?.activeWorkspace) === 'ssis'
  const activeContext = (args?: CommandArgs) => {
    if (isSsis(args) && ssisDocuments && ssisEditorGroups) {
      return { ssis: true as const, docs: ssisDocuments as SharedTabDocs, groups: ssisEditorGroups }
    }
    return { ssis: false as const, docs: documents as SharedTabDocs, groups: editorGroups }
  }
  const tab = (args?: CommandArgs) => {
    const { docs } = activeContext(args)
    return args?.tabId ?? docs.getSnapshot().activeId
  }
  // The query editor stays drawn as its queries change, and keeps the keyboard. An SSIS document is hidden with whatever has it in there, so
  // the next one takes it, also from a menu or popover of its own in the page's body; a panel beside the documents keeps it.
  const documentHasKeyboard = () => {
    const at = windows.activeElement()
    return !at || at === at.ownerDocument.body || !!at.closest('[data-ssis-doc-panel], [data-ssis-doc-owner]')
  }
  const step = (args: CommandArgs | undefined, delta: 1 | -1) => {
    const { ssis, docs, groups } = activeContext(args)
    const { documents: list, activeId } = docs.getSnapshot()
    if (list.length < 2) return
    const index = Math.max(0, list.findIndex(document => document.id === activeId))
    const next = list[(index + delta + list.length) % list.length].id, fromTab = groups.focusedDocument() !== undefined
    const crossedWindow = groups.windowOf(activeId) !== groups.windowOf(next), follow = ssis && documentHasKeyboard()
    if (!ssis) revealQueryWorkspace(workspace, editorGroups, next)
    docs.activate(next)
    if (fromTab) groups.focusTab(next)
    else if (follow) groups.focusDocument(next)
    else if (crossedWindow) docs.focusActive?.()
  }
  // Go to Document N, as a browser's Ctrl+1 to Ctrl+9: the document at that place in tab order (each group's tabs in turn).
  const jump = (args: CommandArgs | undefined, index: number) => {
    const { ssis, docs, groups } = activeContext(args)
    const { documents: list, activeId } = docs.getSnapshot()
    const target = list[index]?.id
    if (target === undefined) return
    const fromTab = groups.focusedDocument() !== undefined
    const crossedWindow = groups.windowOf(activeId) !== groups.windowOf(target), follow = ssis && documentHasKeyboard()
    if (!ssis) revealQueryWorkspace(workspace, editorGroups, target)
    docs.activate(target)
    if (fromTab) groups.focusTab(target)
    else if (follow) groups.focusDocument(target)
    else if (crossedWindow || target === activeId) docs.focusActive?.()
  }
  const move = (args: CommandArgs | undefined, delta: 1 | -1) => {
    const { groups } = activeContext(args)
    groups.moveInGroup(tab(args), delta)
  }
  const canMove = (args: CommandArgs | undefined, delta: 1 | -1) => {
    const { groups } = activeContext(args)
    return groups.canMoveInGroup(tab(args), delta)
  }
  const secondTab = (args?: CommandArgs) => isSsis(args) ? 'Open a second tab first.' : undefined
  const moveHint = (args?: CommandArgs) => {
    const { ssis, groups } = activeContext(args)
    if (!ssis) return undefined
    return (groups.groupOf(tab(args))?.documents.length ?? 0) < 2
      ? secondTab(args) : 'Tabs stay within their group and cannot cross the boundary between pinned and unpinned tabs.'
  }
  // Split needs another tab in the document's own group, which the precondition (two documents anywhere) cannot see.
  const unsplittable = (args: CommandArgs | undefined) => {
    const { ssis, groups } = activeContext(args)
    return groups.groupOf(tab(args))?.documents.length === 1
      ? (ssis ? 'Open a second document in its editor group first.' : 'Open a second query in its editor group first.')
      : undefined
  }
  const hintCommand = (invoke: (id: string) => void, allowMuted = false, enabled?: (id: string) => boolean) => {
    const available = (id: string) => !!queryHints?.available(id) && (allowMuted || !queryHints.isMuted(id)) && (!enabled || enabled(id))
    return {
      capture: (args?: CommandArgs) => ({ ...args, tabId: tab(args) }),
      targetState: (args?: CommandArgs) => {
        const doc = documents.get(tab(args))
        return { activeDocumentIsQuery: !!doc && isQueryDocument(doc), activeDocumentProvider: documentProvider(doc), activeDocumentIsMultiServer: !!doc?.multiMode }
      },
      when: (args?: CommandArgs) => !isSsis(args) && available(tab(args)),
      run: (args?: CommandArgs) => {
        const id = tab(args)
        if (!isSsis(args) && available(id)) invoke(id)
      }
    }
  }
  const registrations = [
    commands.register('editor.describeOutputSchema', {
      ...hintCommand(() => {}),
      when: args => !isSsis(args) && !!queryHints?.canDescribe(tab(args)),
      run: async args => {
        const id = tab(args)
        if (!isSsis(args) && queryHints?.canDescribe(id)) await queryHints.describe(id)
      }
    }),
    commands.register('editor.activateQueryHint', {
      targetState: hintCommand(() => {}).targetState,
      capture: args => args,
      when: args => !isSsis(args) && !!queryHints?.available(tab(args)) && !queryHints.isMuted(tab(args)) && queryHintActions.valid(args),
      run: args => queryHintActions.accept(args)
    }),
    commands.register('editor.inspectQueryHints', hintCommand(id => {
      queryHints?.inspect(id, reason => commands.reportWarning(reason ?? 'There are no visible hints to inspect. Try Show Query Hints Now or check Query Hints in Options.'))
    })),
    commands.register('editor.showQueryHints', hintCommand(id => { queryHints?.toggleReveal(id) })),
    commands.register('editor.previewQueryCte', hintCommand(id => { queryHints?.previewCte(id) }, false, id => !!queryHints?.canPreviewCte(id))),
    commands.register('editor.traceQueryColumn', hintCommand(id => {
      const missing = () => commands.reportWarning('Place the caret on a column with a known source or destination.')
      if (!queryHints?.trace(id, missing)) missing()
    }, false, id => !!queryHints?.canTrace(id))),
    commands.register('editor.inspectQueryTrace', hintCommand(id => {
      const missing = () => commands.reportWarning('There are no column links to inspect at this position.')
      if (!queryHints?.inspectTrace(id, missing)) missing()
    }, false, id => !!queryHints && (queryHints.hasTrace(id) || queryHints.canTrace(id)))),
    commands.register('editor.nextQueryTrace', hintCommand(id => { queryHints?.stepTrace(id, 1) }, false, id => !!queryHints?.canStepTrace(id))),
    commands.register('editor.previousQueryTrace', hintCommand(id => { queryHints?.stepTrace(id, -1) }, false, id => !!queryHints?.canStepTrace(id))),
    commands.register('editor.returnQueryTrace', hintCommand(id => { queryHints?.returnTrace(id) }, false, id => !!queryHints?.hasTrace(id))),
    commands.register('editor.clearQueryTrace', hintCommand(id => { queryHints?.clearTrace(id) }, false, id => !!queryHints?.canClearTrace(id))),
    commands.register('editor.toggleQueryHints', hintCommand(id => { queryHints?.toggleMute(id) }, true)),
    commands.register('editor.setQueryHintMode', hintCommand(id => { queryHints?.chooseMode(id) }, true)),
    commands.register('editor.hideQueryHint', hintCommand(id => { queryHints?.chooseMode(id, 'off') }, true)),
    commands.register('editor.resetQueryHints', hintCommand(id => { queryHints?.restoreModes(id) }, true)),
    commands.register('editor.configureQueryHint', hintCommand(id => { queryHints?.configure(id) }, true)),
    ...editorActions.map(([id, action]) => commands.register(id, { run: () => triggerEditorAction(documents, action) })),
    commands.register('editor.toggleWordWrap', { run: () => editorOptions.toggleWordWrap() }),
    // Disabled when a Monaco upgrade took away what the toggle relies on.
    commands.register('editor.toggleOvertype', { when: () => inputMode.getSnapshot().available, run: () => inputMode.toggle() }),
    commands.register('document.next', {
      title: args => isSsis(args) ? 'Next Tab' : undefined,
      unavailable: secondTab,
      run: args => step(args, 1)
    }),
    commands.register('document.previous', {
      title: args => isSsis(args) ? 'Previous Tab' : undefined,
      unavailable: secondTab,
      run: args => step(args, -1)
    }),
    ...([1, 2, 3, 4, 5, 6, 7, 8] as const).map(place => commands.register(`document.goToQuery${place}`, {
      title: args => isSsis(args) ? `Go to Tab ${place}` : undefined,
      when: args => activeContext(args).docs.getSnapshot().documents.length >= place,
      // With a document open but not that many (the catalogue's hint says to open one).
      unavailable: args => {
        const { ssis, docs } = activeContext(args)
        return docs.getSnapshot().documents.length ? `Open ${place} ${ssis ? 'tabs' : 'queries'} first.` : ssis ? 'Open a tab first.' : undefined
      },
      run: args => jump(args, place - 1)
    })),
    commands.register('document.goToLastQuery', {
      title: args => isSsis(args) ? 'Go to Last Tab' : undefined,
      unavailable: args => isSsis(args) ? 'Open a tab first.' : undefined,
      run: args => jump(args, activeContext(args).docs.getSnapshot().documents.length - 1)
    }),
    commands.register('document.pin', {
      title: args => activeContext(args).docs.get(tab(args))?.pinned ? 'Unpin Tab' : 'Pin Tab',
      when: args => {
        const { ssis, docs } = activeContext(args)
        const doc = docs.get(tab(args))
        return !!doc && !docs.getSnapshot().busy && (ssis ? true : isTextDocument(doc as QueryTab))
      },
      run: args => {
        const { docs } = activeContext(args)
        const id = tab(args), doc = docs.get(id)
        if (doc) docs.setPinned(id, !doc.pinned)
      }
    }),
    commands.register('document.moveLeft', {
      title: args => isSsis(args) ? 'Move Tab Left' : undefined,
      unavailable: moveHint, when: args => canMove(args, -1), run: args => move(args, -1)
    }),
    commands.register('document.moveRight', {
      title: args => isSsis(args) ? 'Move Tab Right' : undefined,
      unavailable: moveHint, when: args => canMove(args, 1), run: args => move(args, 1)
    }),
    commands.register('editor.splitRight', {
      when: args => activeContext(args).groups.canSplit(tab(args)),
      unavailable: args => unsplittable(args),
      run: args => activeContext(args).groups.split(tab(args), 'right')
    }),
    commands.register('editor.splitDown', {
      when: args => activeContext(args).groups.canSplit(tab(args)),
      unavailable: args => unsplittable(args),
      run: args => activeContext(args).groups.split(tab(args), 'down')
    }),
    commands.register('editor.moveToNextGroup', {
      when: args => activeContext(args).groups.canMoveToGroup(tab(args), 1),
      run: args => activeContext(args).groups.moveToGroup(tab(args), 1)
    }),
    commands.register('editor.moveToPreviousGroup', {
      when: args => activeContext(args).groups.canMoveToGroup(tab(args), -1),
      run: args => activeContext(args).groups.moveToGroup(tab(args), -1)
    }),
    commands.register('editor.focusNextGroup', { run: args => activeContext(args).groups.focusGroup(1) }),
    commands.register('editor.focusPreviousGroup', { run: args => activeContext(args).groups.focusGroup(-1) }),
    commands.register('editor.joinGroups', {
      when: args => activeContext(args).groups.canJoin(args?.tabId),
      unavailable: args => activeContext(args).groups.count >= 2 ? 'Split the editor in this window first.' : undefined,
      run: args => activeContext(args).groups.join(args?.tabId)
    }),
    commands.register('editor.increaseTabRows', {
      when: args => activeContext(args).groups.canChangeTabRows(tab(args), 1),
      run: args => activeContext(args).groups.changeTabRows(tab(args), 1)
    }),
    commands.register('editor.decreaseTabRows', {
      when: args => activeContext(args).groups.canChangeTabRows(tab(args), -1),
      run: args => activeContext(args).groups.changeTabRows(tab(args), -1)
    }),
    commands.register('editor.moveToNewWindow', {
      when: args => activeContext(args).groups.canPopOut(tab(args)),
      unavailable: args => {
        const { ssis, docs, groups } = activeContext(args)
        const id = tab(args), doc = docs.get(id)
        if (ssis && doc && !docs.canPopOut?.(id)) return 'Moving SSIS documents into a new window is not available yet.'
        if (!ssis && doc && !isTextDocument(doc as QueryTab)) return 'Only queries and text documents can move into a new window.'
        if (groups.globalWindowCount() >= editorGroupLimits.windows) return `At most ${editorGroupLimits.windows} editor windows can be open at once.`
        const group = groups.groupOf(id)
        if (group && group.documents.length > 1 && groups.count >= editorGroupLimits.maxTotalGroups) return `At most ${editorGroupLimits.maxTotalGroups} editor groups can be open at once.`
        if (groups.isPoppedOut(id)) return 'Open a second document in this window first.'
        return undefined
      },
      run: args => activeContext(args).groups.popOut(tab(args))
    }),
    commands.register('editor.moveToMainWindow', {
      when: args => activeContext(args).groups.isPoppedOut(tab(args)),
      unavailable: args => activeContext(args).docs.get(tab(args)) ? 'Move an editor into a new window first.' : undefined,
      run: args => activeContext(args).groups.moveToMainWindow(tab(args))
    }),
    // The tab menu names its tab; F2 renames the focused tab (it runs only while one has focus); the palette, the active one.
    commands.register('document.rename', { when: args => !!documents.get(args?.tabId ?? documents.getSnapshot().activeId), run: args => { tabRename.start(args?.tabId ?? documents.getSnapshot().activeId) } })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
