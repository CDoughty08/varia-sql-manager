import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { focusOutput } from './output-focus'
import { stackReveals } from '../grid/result-picker'
import { outputOf } from '../menus/targets'
import { compareSources, fallbackText, type CompareChange } from '../results/CompareService'
import { entryOf, hasMultiSummary, setKey, slotOf, summaryEntryKey } from '../results/ResultsService'
import { captureTool, currentGrid, outputRun } from './output-target'

/**
 * Compare Results… (the picker) and Compare with Previous Result with its Exact Text form (CompareService): the menu's grid, else
 * the focused one, else the one used last, else the run's first (as the toolbar's buttons take it). Compare Results… opens the picker on that Table while another group's Table of the run shares a column with it;
 * Compare with Previous compares it at once with the nearest earlier one. Tables of rows that have every row only: never a
 * Pivot, a comparison, a plan set or a Peek grid. The picker is a popover beside what opened it: the toolbar's Compare
 * button (which passes itself as `anchor`), else the grid it opens on.
 */
export function compareContribution({ commands, compare, results, documents, menuTargets, output, queries, editorGroups }: Pick<Workbench, 'commands' | 'compare' | 'results' | 'documents' | 'menuTargets' | 'output' | 'queries'> & Partial<Pick<Workbench, 'editorGroups'>>): Disposable {
  const capture = (args?: CommandArgs) => captureTool({ results, documents, menuTargets }, args, 'grid')
  const gridOf = (args?: CommandArgs) => {
    const run = outputRun({ results, documents, menuTargets }, args)
    if (!run || run.view?.bare || run.tab.bare || args?.target && !run.grid) return undefined
    const key = run.grid?.key ?? run.tab.focused ?? results.focusedEntry(run.tabId)?.key ?? (hasMultiSummary(run.tab) ? summaryEntryKey : undefined)
    return key !== undefined ? { tabId: run.tabId, key } : undefined
  }
  const previousOf = (args?: CommandArgs) => { const target = gridOf(args); return target && compare.canCompare(target.tabId, target.key) ? target : undefined }
  // The popover is drawn in the Results panel, so it is offered only while that panel shows: opened unseen, it would wait
  // there and take the focus when the panel came back.
  const showing = (tabId: string) => output.onScreen(tabId, 'results')
  const hiddenText = 'Show the query’s results first.'
  const pickerOf = (args?: CommandArgs) => {
    const target = gridOf(args)
    return target && showing(target.tabId) && compare.canPick(target.tabId, target.key) ? target : undefined
  }
  /** The grid's comparison, with its state (its change in flight's, while one runs). */
  const comparisonOf = (args?: CommandArgs) => {
    const target = gridOf(args), slot = target ? slotOf(results.getSnapshot()[target.tabId], target.key) : undefined
    const state = target && slot?.view === 'comparison' ? compare.stateOf(target.tabId, slot.entry) : undefined
    return target && slot && state ? { ...target, slot, state } : undefined
  }
  const closedOf = (args?: CommandArgs) => { const target = comparisonOf(args); return target ? compare.closedReason(target.tabId, target.key) : undefined }
  // A change runs the comparison again: never while one of its inputs is closed (D10, which `unavailable` says).
  const changeable = (args?: CommandArgs) => { const target = comparisonOf(args); return target && compare.closedReason(target.tabId, target.key) === undefined ? target : undefined }
  const matchTarget = (args?: CommandArgs) => {
    const target = changeable(args)
    return target && showing(target.tabId) ? target : undefined
  }
  const change = (of: (state: NonNullable<ReturnType<typeof comparisonOf>>['state']) => CompareChange) => ({
    capture,
    when: (args?: CommandArgs) => !!changeable(args),
    unavailable: (args?: CommandArgs) => closedOf(args),
    run: async (args?: CommandArgs) => {
      const target = changeable(args)
      if (!target) return
      const outcome = await compare.replace(target.tabId, target.key, of(target.state))
      if (outcome && 'key' in outcome && outcome.key !== target.key) results.focusEntry(target.tabId, outcome.key)
    }
  })
  const goTo = (side: 0 | 1) => {
    const inputOf = (args?: CommandArgs) => {
      const target = comparisonOf(args)
      const snapshot = results.getSnapshot()
      const source = target ? compareSources(snapshot[target.tabId], target.slot.sources, snapshot, (id, set) => compare.hasBaseline(id, set))[side] : undefined
      return target && source?.entry !== undefined ? { tabId: source.tabId ?? target.tabId, key: source.entry } : undefined
    }
    return {
      capture,
      when: (args?: CommandArgs) => !!inputOf(args),
      unavailable: (args?: CommandArgs) => {
        const target = comparisonOf(args)
        const snapshot = results.getSnapshot()
        const source = target ? compareSources(snapshot[target.tabId], target.slot.sources, snapshot, (id, set) => compare.hasBaseline(id, set))[side] : undefined
        if (!source) return undefined
        if (source.baseline) return source.baselineOpen === false ? `${source.name} was unpinned` : `${source.name} is a pinned baseline`
        return source.entry === undefined ? `${source.name} is closed` : undefined
      },
      run: (args?: CommandArgs) => {
        const input = inputOf(args)
        if (!input) return
        const source = results.currentEntry(input.tabId, input.key)?.handle
        if (!source || !output.reveal(input.tabId, 'results', () => results.currentEntry(input.tabId, input.key)?.handle === source)) return
        results.focusEntry(input.tabId, input.key)
        focusOutput({ documents, results, queries, output, editorGroups }, input.tabId, { entry: input.key })
      }
    }
  }
  // Moving between differences reads the comparison, so it stays available while an input is closed; a comparison with no
  // change has nowhere to go.
  const unitsOf = (target: NonNullable<ReturnType<typeof comparisonOf>>) => compare.getSnapshot().info.get(setKey(target.slot.entry.descriptor))?.units ?? 0
  const navigation = (direction: 'next' | 'previous') => ({
    capture,
    when: (args?: CommandArgs) => { const target = comparisonOf(args); return !!target && unitsOf(target) > 0 },
    unavailable: (args?: CommandArgs) => { const target = comparisonOf(args); return target && unitsOf(target) === 0 ? 'No differences' : undefined },
    run: async (args?: CommandArgs) => {
      const target = comparisonOf(args)
      if (target && unitsOf(target) > 0) await compare.navigate(target.tabId, target.key, direction, { focus: true })
    }
  })
  /** Why there is no result to compare or pin: none yet, the run not over, or the one meant gone. */
  const missingReason = (args?: CommandArgs) => {
    const view = outputOf(args)
    if (view?.view === 'live') return undefined
    const target = gridOf(args), tabId = target?.tabId ?? view?.tabId ?? args?.tabId ?? documents.getSnapshot().activeId
    const tab = tabId ? results.getSnapshot()[tabId] : undefined
    if (tab?.status === 'running') return 'Wait for the query to finish first.'
    if (!tabId || !tab || tab.status === 'closed' || tab.sets.length === 0) return 'Execute a query that returns results first.'
    // No command acts on a grid the backend lost or replaced, so a menu or the palette names one here that `gridOf` leaves out.
    const key = target?.key ?? view?.entry ?? args?.outputEntry?.key
    return key !== undefined && key !== summaryEntryKey && !currentGrid(results, tabId, key, { result: (view ?? args?.outputEntry)?.result }) ? 'This result is no longer available. Execute the query again.' : undefined
  }
  /** Why a result cannot be compared: `alone` when nothing it could be compared with shares a column. */
  const comparingReason = (args: CommandArgs | undefined, alone: string) => {
    const missing = missingReason(args)
    if (missing) return missing
    const target = gridOf(args), tab = target && results.getSnapshot()[target.tabId]
    const entry = target && entryOf(tab?.sets, target.key)
    if (!entry || entry.descriptor.kind !== 'rows' || slotOf(tab, entry.key)?.view !== 'table') return 'Only a query result table can be compared. Select one first.'
    const { residence, state } = entry.handle.getSnapshot()
    if (residence === 'remote') return 'Load result into memory first.'
    return state === 'complete' ? alone : 'Wait for the result to finish loading first.'
  }
  const command = (options: { readonly exact?: boolean }) => ({
    capture,
    when: (args?: CommandArgs) => !!previousOf(args),
    unavailable: (args?: CommandArgs) => {
      if (previousOf(args)) return undefined
      const target = gridOf(args), tab = target && results.getSnapshot()[target.tabId]
      // The first result stands in for a run whose grids were never used, and nothing comes before it.
      const later = target && tab?.focused === undefined && tab?.sets.some(entry => compare.canCompare(target.tabId, entry.key))
      return comparingReason(args, later ? 'Click the result to compare first.' : 'No earlier result has a column in common with this one.')
    },
    run: async (args?: CommandArgs) => { const target = previousOf(args); if (target) await compare.compare(target.tabId, target.key, options) }
  })
  const registrations = [
    commands.register('output.compareWithPrevious', command({})),
    commands.register('output.compareWithPreviousExact', command({ exact: true })),
    commands.register('output.compare', {
      capture,
      when: (args?: CommandArgs) => !!pickerOf(args),
      unavailable: (args?: CommandArgs) => {
        const target = gridOf(args)
        if (pickerOf(args)) return undefined
        return target && compare.canPick(target.tabId, target.key) ? hiddenText : comparingReason(args, 'No other result has a column in common with this one.')
      },
      run: (args?: CommandArgs) => {
        const target = pickerOf(args)
        if (!target) return
        results.focusEntry(target.tabId, target.key)
        compare.open(target.tabId, target.key, args?.anchor ? 'toolbar' : 'grid')
      }
    }),
    commands.register('output.pinBaseline', {
      capture,
      when: (args?: CommandArgs) => {
        const target = gridOf(args)
        return !!target && showing(target.tabId) && compare.canPinBaseline(target.tabId, target.key).ok
      },
      unavailable: (args?: CommandArgs) => {
        const target = gridOf(args), missing = missingReason(args)
        if (missing || !target) return missing
        const check = compare.canPinBaseline(target.tabId, target.key)
        return !check.ok ? check.reason : showing(target.tabId) ? undefined : hiddenText
      },
      run: (args?: CommandArgs) => {
        const target = gridOf(args)
        if (!target || !showing(target.tabId)) return
        const check = compare.canPinBaseline(target.tabId, target.key)
        if (!check.ok) return
        results.focusEntry(target.tabId, target.key)
        compare.openPinPicker(target.tabId, target.key, args?.anchor ? 'toolbar' : 'grid')
      }
    }),
    // The focused comparison's toolbar controls, for More results tools and the palette (a narrow pane folds them there).
    commands.register('output.compareMatch', {
      // Drawn in the Results panel, it is offered only while that panel shows (as Compare is).
      capture,
      when: args => !!matchTarget(args),
      unavailable: args => closedOf(args),
      run: args => {
        const target = matchTarget(args)
        if (!target) return
        results.focusEntry(target.tabId, target.key)
        // Its grid is drawn first (a collapsed or scrolled-away stacked one opened and scrolled to; Tabs shows it), since
        // the menu is drawn by its toolbar and would otherwise wait unseen to show up later.
        stackReveals.request(target.tabId, target.key)
        compare.openMatchMenu(target.tabId, target.key, 'more')
      }
    }),
    commands.register('output.compareChangesOnly', change(state => ({ context: state.context === 0 ? -1 : 0 }))),
    commands.register('output.compareOneRow', {
      ...change(state => ({ layout: state.layout === 'entry' ? 'unified' : 'entry' })),
      when: args => { const target = changeable(args); return !!target && !(target.state.fallback && target.state.layout === 'unified') },
      unavailable: args => closedOf(args) ?? (comparisonOf(args)?.state.fallback ? fallbackText : undefined)
    }),
    commands.register('output.compareExactText', change(state => ({ exact: !state.exact }))),
    commands.register('output.compareSwapSides', change(() => ({ swap: true }))),
    commands.register('output.compareGoToOld', goTo(0)),
    commands.register('output.compareGoToNew', goTo(1)),
    commands.register('output.compareNextDifference', navigation('next')),
    commands.register('output.comparePreviousDifference', navigation('previous')),
    // The menu's row, else the active one; a partner only the chips hide is known at once, others when the backend answers.
    commands.register('output.compareGoToPossibleMatch', {
      capture,
      when: args => { const target = comparisonOf(args); return !!target && compare.partnerUnavailable(target.tabId, target.key, outputOf(args)?.row) === undefined },
      unavailable: args => { const target = comparisonOf(args); return target ? compare.partnerUnavailable(target.tabId, target.key, outputOf(args)?.row) : undefined },
      run: async args => {
        const target = comparisonOf(args), row = outputOf(args)?.row
        if (target) await compare.goToPossibleMatch(target.tabId, target.key, { ...row === undefined ? {} : { row }, focus: true })
      }
    })
  ]
  return { dispose: () => { for (const registration of registrations) registration.dispose() } }
}
