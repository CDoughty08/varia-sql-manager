import { isSsisDocumentKind, ssisVerbs, ssisVerbSpecs } from '../../../shared/ssis/catalog.ts'
import { durationText, isExecutionId, secondsBetween, statusLabel } from '../../../shared/ssis/execution.ts'
import { operationsPresets, operationsPresetSpecs, type OperationsPreset } from '../../../shared/ssis/operations'
import type { SsisPackageRun } from '../../../shared/ssis/schema.ts'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { explorerNodeOf, outputOf, type ExplorerMenuNode, type LiveRowAction } from '../menus/targets'
import type { QuickPickItem } from '../quickinput/QuickInputService'
import { operationsText } from '../ssis/SsisOperationsService'
import { ssisTime } from '../ssis/properties-view'

/**
 * The SSIS Catalog's verbs (src/shared/ssis/catalog.ts): Properties on a folder, project, package or environment opens
 * its properties document, acting on the node its menu was opened for, else the selected one (the palette, Enter and a
 * double-click on a package or environment), on a live server. Refresh reads the document whose header runs it
 * (`tabId`), else the active one.
 *
 * The Integration Services document (src/shared/ssis/operations.ts, ./execution.ts): Active Operations, All Executions, All
 * Validations and All Operations open a connection's document at its list with their filters; on the SSISDB node they act on
 * its server, from View or the palette on the server of the Object Explorer selection, else of the active document, else the
 * only connected one. A package's Executions and Last Execution open it at the package's runs or its newest run. The document's own
 * commands (Open, Back, Forward, Refresh, …) act on the document whose menu or header runs them (`tabId`), else the active one.
 */
export function ssisContribution({ commands, explorer, ssisProperties, ssisCatalogProperties, ssisExecute, ssisExplorer, ssisPlaces, operations, documents, connections, settings, quickInput }: Pick<Workbench, 'commands' | 'explorer' | 'ssisProperties' | 'ssisCatalogProperties' | 'ssisExecute' | 'ssisExplorer' | 'ssisPlaces' | 'operations' | 'documents' | 'connections' | 'settings' | 'quickInput'>): Disposable {
  const nodeOf = (args?: CommandArgs): ExplorerMenuNode | undefined => args?.target ? explorerNodeOf(args) : explorer.menuNode(explorer.getSnapshot().selected)
  const connectionFor = (args?: CommandArgs): string | undefined => {
    const node = explorerNodeOf(args)
    if (node) return node.kind === 'ssisCatalog' && !node.lost && connections.isLiveSqlServer(node.connectionId) ? node.connectionId : undefined
    const selected = explorer.menuNode(explorer.getSnapshot().selected)
    if (selected && !selected.lost && connections.isLiveSqlServer(selected.connectionId)) return selected.connectionId
    const active = documents.active?.connectionId
    if (active && connections.isLiveSqlServer(active)) return active
    const live = connections.liveSqlServer()
    return live.length === 1 ? live[0].id : undefined
  }
  // A package node's folder, project and name, on a live server.
  const packageOf = (args?: CommandArgs) => {
    const node = nodeOf(args)
    const target = node && !node.lost && node.kind === 'ssisPackage' && node.ref.type === 'object' ? node.ref.object : undefined
    return node && target?.name && target.ssisFolder && target.ssisProject && connections.isLiveSqlServer(node.connectionId)
      ? { connectionId: node.connectionId, folder: target.ssisFolder, project: target.ssisProject, name: target.name } : undefined
  }
  // Execute Package also applies to the active Package Properties document or an Operations package/execution page.
  const executablePackageOf = (args?: CommandArgs) => {
    const fromTree = packageOf(args)
    if (fromTree) return fromTree
    if (args?.target) return undefined
    const activeId = args?.tabId ?? documents.getSnapshot().activeId
    if (!activeId) return undefined
    const prop = ssisProperties.get(activeId)
    if (prop && prop.kind === 'ssisPackage' && !prop.disconnected && !prop.gone && prop.target.ssisFolder && prop.target.ssisProject && prop.target.name && connections.isLiveSqlServer(prop.connectionId)) {
      return { connectionId: prop.connectionId, folder: prop.target.ssisFolder, project: prop.target.ssisProject, name: prop.target.name }
    }
    const op = operations.get(activeId)
    if (op?.connectionId && connections.isLiveSqlServer(op.connectionId)) {
      const place = operations.place(activeId)
      if (place?.kind === 'package') return { connectionId: op.connectionId, folder: place.folder, project: place.project, name: place.package }
      if (place?.kind === 'execution') {
        const overview = ssisPlaces.run(place.key)?.model?.overview
        if (overview) return { connectionId: op.connectionId, folder: overview.folder, project: overview.project, name: overview.package }
      }
    }
    return undefined
  }
  const onPackage = (action: (target: NonNullable<ReturnType<typeof packageOf>>) => unknown) => ({
    when: (args?: CommandArgs) => !!packageOf(args),
    run: (args?: CommandArgs) => {
      const target = packageOf(args)
      if (!target) return
      action(target)
      documents.focusActive()
    }
  })
  const documentOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return operations.get(id) ? id : undefined }
  // A candidate is an unverified snapshot. Never compare its local ID against a fallback catalog.
  const compareConnection = (args?: CommandArgs): string | undefined => {
    if (args?.tabId || (documents.active?.kind === 'ssisCandidate' && !explorerNodeOf(args))) return
    return connectionFor(args)
  }
  const open = (preset: OperationsPreset) => ({
    when: (args?: CommandArgs) => !!connectionFor(args),
    run: (args?: CommandArgs) => {
      const connectionId = connectionFor(args)
      if (!connectionId) return
      operations.open(connectionId, preset)
      documents.focusActive()
    }
  })
  const on = (action: (id: string) => unknown, when: (id: string) => boolean = () => true) => ({
    when: (args?: CommandArgs) => { const id = documentOf(args); return !!id && when(id) },
    run: async (args?: CommandArgs) => { const id = documentOf(args); if (id && when(id)) await action(id) }
  })
  const variableRow = (args?: CommandArgs) => {
    const menu = outputOf(args)
    return menu?.live?.rows?.kind === 'ssisVariable' && menu.rowKey !== undefined && menu.element.isConnected
      ? { rows: menu.live.rows, key: menu.rowKey } : undefined
  }
  const referenceRows = (args?: CommandArgs) => {
    const menu = outputOf(args)
    return menu?.live?.rows?.kind === 'ssisReference' ? menu.live.rows : undefined
  }
  const projectDocument = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return documents.get(id)?.kind === 'ssisProject' ? id : undefined }
  const referenceAction = (action: Extract<LiveRowAction, 'addReference' | 'removeReference'>) => ({
    when: (args?: CommandArgs) => {
      const rows = referenceRows(args)
      if (rows || args?.target) return !!rows?.can(action)
      const id = projectDocument(args)
      return !!id && (action === 'addReference' ? ssisProperties.canEditReferences(id) : ssisProperties.canRemoveReference(id))
    },
    run: (args?: CommandArgs) => {
      const rows = referenceRows(args)
      if (rows || args?.target) return rows?.run(action)
      const id = projectDocument(args)
      if (!id) return
      if (action === 'addReference') ssisProperties.openAddReference(id)
      else ssisProperties.askRemoveReference(id)
      // From the palette, focus is wherever it was before: the document shows the form or question with focus in it.
      documents.activate(id)
      documents.focusActive()
    }
  })
  const registrations = [
    ...ssisVerbs.map(verb => {
      const spec = ssisVerbSpecs[verb]
      const target = (args?: CommandArgs) => {
        const node = nodeOf(args)
        return node && !node.lost && node.kind !== 'folder' && spec.kinds.includes(node.kind) && node.ref.type === 'object' && connections.isLiveSqlServer(node.connectionId) ? node : undefined
      }
      return commands.register(spec.command, {
        when: args => !!target(args),
        run: args => {
          const node = target(args)
          if (!node) return
          ssisProperties.open(node)
          // The document's focus waits a frame for it to mount (the workbench's provider focus), after a menu returns focus to the tree.
          documents.focusActive()
        }
      })
    }),
    // SSISDB › Properties (Catalog Properties), on the node its menu was opened for, else the selected one, on a live server.
    commands.register('ssis.catalogProperties', {
      when: args => { const node = nodeOf(args); return !!node && !node.lost && node.kind === 'ssisCatalog' && connections.isLiveSqlServer(node.connectionId) },
      run: args => {
        const node = nodeOf(args)
        if (!node || node.lost || node.kind !== 'ssisCatalog' || !connections.isLiveSqlServer(node.connectionId)) return
        ssisCatalogProperties.open(node)
        documents.focusActive()
      }
    }),
    ...([
      ['ssisCatalogProperties.apply', (id: string) => ssisCatalogProperties.canApply(id), (id: string) => ssisCatalogProperties.apply(id)],
      ['ssisCatalogProperties.discard', (id: string) => ssisCatalogProperties.canDiscard(id), (id: string) => ssisCatalogProperties.discard(id)],
      ['ssisCatalogProperties.refresh', (id: string) => ssisCatalogProperties.canRefresh(id), (id: string) => ssisCatalogProperties.refresh(id)],
      ['ssisCatalogProperties.stop', (id: string) => ssisCatalogProperties.canStop(id), (id: string) => ssisCatalogProperties.stop(id)]
    ] as const).map(([command, can, act]) => {
      const catalogDocument = (args?: CommandArgs) => { const id = args?.tabId ?? documents.getSnapshot().activeId; return id && ssisCatalogProperties.get(id) ? id : undefined }
      return commands.register(command, {
        when: args => { const id = catalogDocument(args); return !!id && can(id) },
        run: async args => { const id = catalogDocument(args); if (id && can(id)) await act(id) }
      })
    }),
    // Add and Remove Reference: from the References list's menu, its rows' actions (the list knows its document); from the
    // palette or a button, the document whose header runs them (`tabId`), else the active one.
    ...(['editVariableValue', 'editVariableProperty', 'deleteVariable'] as const).map(action => commands.register(`ssis.${action}` as const, {
      when: args => { const row = variableRow(args); return !!row?.rows.can(action, row.key) },
      run: args => { const row = variableRow(args); if (row?.rows.can(action, row.key)) row.rows.run(action, row.key) }
    })),
    ...(['addReference', 'removeReference'] as const).map(action => commands.register(action === 'addReference' ? 'ssis.addReference' : 'ssis.removeReference', referenceAction(action))),
    commands.register('ssis.newFolder', {
      when: args => {
        const node = nodeOf(args)
        if (node && !node.lost && (node.kind === 'ssisCatalog' || node.kind === 'ssisFolder') && connections.isLiveSqlServer(node.connectionId)) return true
        if (args?.target) return false
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const cat = ssisCatalogProperties.get(activeId)
        if (cat && !cat.disconnected && connections.isLiveSqlServer(cat.connectionId)) return true
        const prop = ssisProperties.get(activeId)
        return !!prop && prop.kind === 'ssisFolder' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)
      },
      run: args => {
        const node = nodeOf(args)
        if (node && !node.lost && node.kind === 'ssisCatalog' && connections.isLiveSqlServer(node.connectionId)) {
          ssisCatalogProperties.openNewFolder(node)
          documents.focusActive()
          return
        }
        if (node && !node.lost && node.kind === 'ssisFolder' && connections.isLiveSqlServer(node.connectionId)) {
          ssisProperties.openWithPanel(node, 'newFolder')
          documents.focusActive()
          return
        }
        if (args?.target) return
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const cat = ssisCatalogProperties.get(activeId)
        if (cat && !cat.disconnected && connections.isLiveSqlServer(cat.connectionId)) {
          ssisCatalogProperties.setCreatingFolder(cat.id, true)
          documents.activate(cat.id)
          documents.focusActive()
          return
        }
        const prop = ssisProperties.get(activeId)
        if (prop && prop.kind === 'ssisFolder' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)) {
          ssisProperties.requestPanel(prop.id, 'newFolder')
          documents.activate(prop.id)
          documents.focusActive()
        }
      }
    }),
    commands.register('ssis.newEnvironment', {
      when: args => {
        const node = nodeOf(args)
        if (node && !node.lost && connections.isLiveSqlServer(node.connectionId)) {
          if (node.kind === 'ssisFolder' && node.ref.type === 'object') return true
          if (node.kind === 'folder' && node.folder === 'ssisEnvironments' && node.ref.type === 'folder' && node.ref.owner.kind === 'ssisFolder' && node.ref.owner.name) return true
        }
        if (args?.target) return false
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        return !!prop && prop.kind === 'ssisFolder' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)
      },
      run: args => {
        const node = nodeOf(args)
        if (node && !node.lost && connections.isLiveSqlServer(node.connectionId)) {
          if (node.kind === 'ssisFolder' && node.ref.type === 'object') {
            ssisProperties.openWithPanel(node, 'newEnvironment')
            documents.focusActive()
            return
          }
          if (node.kind === 'folder' && node.folder === 'ssisEnvironments' && node.ref.type === 'folder' && node.ref.owner.kind === 'ssisFolder' && node.ref.owner.name) {
            const folderNode: ExplorerMenuNode = {
              id: node.id,
              connectionId: node.connectionId,
              lost: false,
              kind: 'ssisFolder',
              label: node.ref.owner.name,
              ref: { type: 'object', object: node.ref.owner }
            }
            ssisProperties.openWithPanel(folderNode, 'newEnvironment')
            documents.focusActive()
            return
          }
        }
        if (args?.target) return
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        if (prop && prop.kind === 'ssisFolder' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)) {
          ssisProperties.requestPanel(prop.id, 'newEnvironment')
          documents.activate(prop.id)
          documents.focusActive()
        }
      }
    }),
    commands.register('ssis.cloneEnvironment', {
      when: args => {
        const node = nodeOf(args)
        if (node && !node.lost && node.kind === 'ssisEnvironment' && node.ref.type === 'object' && connections.isLiveSqlServer(node.connectionId)) return true
        if (args?.target) return false
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        return !!prop && prop.kind === 'ssisEnvironment' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)
      },
      run: args => {
        const node = nodeOf(args)
        if (node && !node.lost && node.kind === 'ssisEnvironment' && node.ref.type === 'object' && connections.isLiveSqlServer(node.connectionId)) {
          ssisProperties.openWithPanel(node, 'cloneEnv')
          documents.focusActive()
          return
        }
        if (args?.target) return
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        if (prop && prop.kind === 'ssisEnvironment' && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)) {
          ssisProperties.requestPanel(prop.id, 'cloneEnv')
          documents.activate(prop.id)
          documents.focusActive()
        }
      }
    }),
    commands.register('ssis.editParameterBinding', {
      when: args => {
        const node = nodeOf(args)
        if (node && !node.lost && (node.kind === 'ssisProject' || node.kind === 'ssisPackage') && node.ref.type === 'object' && connections.isLiveSqlServer(node.connectionId)) return true
        if (args?.target) return false
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        return !!prop && (prop.kind === 'ssisProject' || prop.kind === 'ssisPackage') && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)
      },
      run: args => {
        const node = nodeOf(args)
        if (node && !node.lost && (node.kind === 'ssisProject' || node.kind === 'ssisPackage') && node.ref.type === 'object' && connections.isLiveSqlServer(node.connectionId)) {
          ssisProperties.openWithPanel(node, 'editBinding')
          documents.focusActive()
          return
        }
        if (args?.target) return
        const activeId = args?.tabId ?? documents.getSnapshot().activeId
        const prop = ssisProperties.get(activeId)
        if (prop && (prop.kind === 'ssisProject' || prop.kind === 'ssisPackage') && !prop.disconnected && !prop.gone && connections.isLiveSqlServer(prop.connectionId)) {
          ssisProperties.requestPanel(prop.id, 'editBinding')
          documents.activate(prop.id)
          documents.focusActive()
        }
      }
    }),
    commands.register('ssis.refreshProperties', {
      when: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; return isSsisDocumentKind(documents.get(id)?.kind) && ssisProperties.canRefresh(id) },
      run: args => ssisProperties.refresh(args?.tabId ?? documents.getSnapshot().activeId)
    }),
    ...operationsPresets.map(preset => commands.register(operationsPresetSpecs[preset].command, open(preset))),
    commands.register('ssis.stopOperation', {
      ...on(id => operations.requestStop(id), id => operations.stoppable(id)),
      unavailable: args => { const id = documentOf(args); return id ? operations.stopRefused(id) : undefined }
    }),
    commands.register('ssis.refreshOperations', {
      ...on(id => operations.refreshPlace(id), id => operations.placeRefreshable(id)),
      unavailable: args => { const id = documentOf(args); return id && operations.actionPlace(id)?.kind === 'list' && operations.paused(id) ? operationsText.resumeFirst : undefined }
    }),
    commands.register('ssis.pauseOperations', on(id => operations.togglePause(id), id => operations.pausable(id))),
    ...([
      ['ssis.copyOperations', () => settings.getSnapshot().values['queryResults.grid.copyColumnHeaders']],
      ['ssis.copyOperationsWithHeaders', () => true]
    ] as const).map(([command, headers]) => commands.register(command, {
      ...on(id => operations.copy(id, headers()), id => operations.copyable(id)),
      unavailable: args => { const id = documentOf(args); return id && operations.listFocused(id) ? operationsText.copyNothing : undefined }
    })),
    // Open on an execution's row drills to its run page in place; Back and Forward walk the document's places.
    commands.register('ssis.openExecution', {
      // Enter opens the highlighted row, which a refresh may have moved the highlight to; a button acts on the chosen one only.
      capture: args => { const id = args?.tabId || args?.target ? undefined : documentOf(args); if (id) operations.chooseHighlighted(id); return args },
      ...on(async id => {
        const execution = await operations.selectedExecution(id)
        if (execution) operations.go(id, { kind: 'execution', executionId: execution.executionId })
      }, id => operations.executionSelected(id))
    }),
    commands.register('ssis.openRunTab', on(id => operations.openSelectedTab(id), id => operations.canOpenTab(id))),
    commands.register('ssis.openRunBeside', on(id => operations.openSelectedTab(id, true), id => operations.canOpenTab(id))),
    commands.register('ssis.compareExecutions', {
      when: args => {
        const docId = documentOf(args)
        if (docId) {
          const op = operations.get(docId)
          if (!op?.connectionId || !operations.connected(docId) || !connections.isLiveSqlServer(op.connectionId)) return false
          // When invoked on the Operations list context menu, require a real execution row (not Validation/Deploy).
          if (args?.target && operations.place(docId)?.kind === 'list') {
            return operations.executionSelected(docId)
          }
          return true
        }
        return !!compareConnection(args)
      },
      run: async args => {
        const docId = documentOf(args)
        if (args?.tabId && !docId) return
        // Keep the row menu bound to its list. The preview toolbar and palette follow the focused run.
        const sourcePlace = () => docId ? (args?.target ? operations.place(docId) : operations.actionPlace(docId)) : undefined
        const place = sourcePlace()
        if (docId && (!place || !operations.connected(docId))) return
        const connectionId = docId ? operations.get(docId)?.connectionId : compareConnection(args)
        if (!connectionId || !connections.isLiveSqlServer(connectionId)) return
        const connection = connections.get(connectionId)
        if (!connection || connection.id !== connectionId) return
        // Execution IDs are local to a catalog. A reconnect can reuse the handle while either picker is open.
        const { targetId: sourceTargetId, generation } = connection
        const placeKey = place?.key
        const sourceCurrent = () => {
          const live = connections.get(connectionId)
          return live?.id === connectionId && live.targetId === sourceTargetId && live.generation === generation
            && connections.isLiveSqlServer(connectionId)
            && (!docId || (documentOf(args) === docId && operations.connected(docId)
              && operations.get(docId)?.connectionId === connectionId && sourcePlace()?.key === placeKey))
        }

        // Gather known runs and optional pre-selected target execution ID from context.
        let knownRuns: readonly SsisPackageRun[] = []
        let loadRuns: ((signal: AbortSignal) => Promise<readonly SsisPackageRun[]>) | undefined
        let fixedRightId: number | undefined
        if (args?.ssisExecutionId !== undefined && isExecutionId(args.ssisExecutionId)) {
          fixedRightId = args.ssisExecutionId
        }
        if (docId) {
          if (place?.kind === 'execution') {
            const runModel = ssisPlaces.run(place.key)?.model
            if (runModel) knownRuns = runModel.runs
            if (fixedRightId === undefined) fixedRightId = place.executionId
          } else if (place?.kind === 'package') {
            const pkgModel = ssisPlaces.package(place.key)?.model
            if (pkgModel) knownRuns = pkgModel.runs
          } else if (place?.kind === 'list') {
            let selected: Awaited<ReturnType<typeof operations.selectedExecution>> | undefined
            if (fixedRightId === undefined) {
              if (args?.target) {
                selected = await operations.selectedExecution(docId)
                if (!selected) return
                fixedRightId = selected.executionId
              } else if (operations.executionSelected(docId)) {
                selected = await operations.selectedExecution(docId)
                if (!selected) return
                fixedRightId = selected.executionId
              }
            } else if (operations.executionSelected(docId)) {
              const maybe = await operations.selectedExecution(docId)
              if (maybe && maybe.executionId === fixedRightId) selected = maybe
            }
            if (!sourceCurrent()) return
            if (selected?.folder && selected.project && selected.package && typeof ssisPlaces.fetchPackageRuns === 'function') {
              const { folder, project, package: pkg } = selected
              loadRuns = signal => ssisPlaces.fetchPackageRuns(connectionId, folder, project, pkg, { signal, throwOnError: true })
            }
          }
        }

        const runItem = (run: SsisPackageRun): QuickPickItem => {
          const dur = durationText(secondsBetween(run.started, run.ended))
          return {
            id: String(run.id),
            label: `Execution #${run.id}`,
            description: `${statusLabel(run.status)}${dur ? ` · ${dur}` : ''}${run.started ? ` · ${ssisTime(run.started)}` : ''}`,
            icon: 'git-compare'
          }
        }

        const parsePair = (text: string): readonly [number, number] | undefined => {
          const nums = text.trim().match(/\d+/g)?.map(n => Number.parseInt(n, 10)).filter(isExecutionId)
          return nums && nums.length === 2 && nums[0] !== nums[1] ? [nums[0]!, nums[1]!] : undefined
        }

        const pickSingleExecution = (
          title: string,
          placeholder: string,
          excludeId: number | undefined,
          onPicked: (pickedId: number, secondId?: number) => void
        ) => {
          let loadedItems: readonly QuickPickItem[] = loadRuns ? [] : knownRuns.filter(r => r.id !== excludeId).map(runItem)
          let loading = Boolean(loadRuns)
          let latestQuery = ''
          let pickerOpen = true

          const manualItemsFor = (raw: string): readonly QuickPickItem[] => {
            const trimmed = raw.trim()
            const pair = excludeId === undefined ? parsePair(trimmed) : undefined
            if (pair) {
              return [{ id: `pair:${pair[0]}:${pair[1]}`, label: `Compare Execution #${pair[0]} vs #${pair[1]}`, description: 'Baseline vs Target', icon: 'git-compare' }]
            }
            if (!/^\d+$/.test(trimmed)) return []
            const parsed = Number.parseInt(trimmed, 10)
            if (!isExecutionId(parsed) || parsed === excludeId) return []
            const id = String(parsed)
            const exact = loadedItems.find(item => item.id === id)
            return [
              exact ?? { id, label: `Execution #${id}`, description: 'Enter execution ID directly', icon: 'git-compare' },
              ...loadedItems.filter(item => item.id !== id && item.id.includes(trimmed))
            ]
          }

          const answer = (raw: string) => quickInput.setAnswer({
            items: manualItemsFor(raw), busy: loading,
            replaceItems: /^\d+$/.test(raw.trim()) || excludeId === undefined && !!parsePair(raw)
          })

          const items: readonly QuickPickItem[] | ((signal: AbortSignal) => Promise<readonly QuickPickItem[]>) = loadRuns
            ? async (signal: AbortSignal) => {
                const clearBusy = () => {
                  if (!loading) return
                  loading = false
                  if (pickerOpen && typeof quickInput.setAnswer === 'function') {
                    answer(latestQuery)
                  }
                }
                signal.addEventListener('abort', clearBusy, { once: true })
                try {
                  if (!sourceCurrent()) return []
                  const runs = await loadRuns!(signal)
                  if (signal.aborted || !pickerOpen || !sourceCurrent()) return []
                  knownRuns = runs
                  loadedItems = runs.filter(r => r.id !== excludeId).map(runItem)
                  return loadedItems
                } finally {
                  signal.removeEventListener('abort', clearBusy)
                  clearBusy()
                }
              }
            : loadedItems

          quickInput.show<QuickPickItem>({
            ariaLabel: title,
            title,
            placeholder,
            noun: 'executions',
            sort: 'none',
            matchOnDescription: true,
            items,
            onDidChangeValue: raw => {
              latestQuery = raw
              answer(raw)
            },
            onDidHide: () => {
              pickerOpen = false
            },
            onDidAccept: item => {
              if (!sourceCurrent()) {
                commands.reportWarning('The SSIS page or connection changed. Start the comparison again.')
                return
              }
              if (item.id.startsWith('pair:')) {
                const [, a, b] = item.id.split(':')
                const leftId = Number.parseInt(a!, 10)
                const rightId = Number.parseInt(b!, 10)
                if (isExecutionId(leftId) && isExecutionId(rightId)) onPicked(leftId, rightId)
                return
              }
              const pickedId = Number.parseInt(item.id, 10)
              if (isExecutionId(pickedId)) onPicked(pickedId)
            }
          })
          // Show busy immediately while package runs are fetched so menu clicks give instant feedback.
          if (loading && pickerOpen && typeof quickInput.setAnswer === 'function') {
            quickInput.setAnswer({ items: [], busy: true })
          }
        }

        if (fixedRightId !== undefined) {
          pickSingleExecution(
            `Compare Execution #${fixedRightId} With…`,
            `Pick a baseline execution or type an execution ID to compare against #${fixedRightId}`,
            fixedRightId,
            baselineId => {
              operations.openCompare(connectionId, baselineId, fixedRightId!, docId)
              documents.focusActive()
            }
          )
          return
        }

        pickSingleExecution(
          'Compare SSISDB Executions — Step 1 of 2 (Baseline)',
          'Pick baseline execution, or type two IDs (e.g. 48210 48213)',
          undefined,
          (baselineId, maybeTargetId) => {
            if (maybeTargetId !== undefined) {
              operations.openCompare(connectionId, baselineId, maybeTargetId, docId)
              documents.focusActive()
              return
            }
            pickSingleExecution(
              `Compare Execution #${baselineId} With… — Step 2 of 2 (Target)`,
              `Pick target execution or type an execution ID to compare against #${baselineId}`,
              baselineId,
              targetId => {
                operations.openCompare(connectionId, baselineId, targetId, docId)
                documents.focusActive()
              }
            )
          }
        )
      }
    }),
    commands.register('ssis.goBack', on(id => operations.step(id, -1), id => operations.canGoBack(id))),
    commands.register('ssis.goForward', on(id => operations.step(id, 1), id => operations.canGoForward(id))),
    commands.register('ssis.executePackage', {
      when: args => !!executablePackageOf(args),
      run: args => {
        const target = executablePackageOf(args)
        if (!target) return
        ssisExecute.open({ connectionId: target.connectionId, folder: target.folder, project: target.project, package: target.name })
        documents.focusActive()
      }
    }),
    commands.register('ssis.runExecutePackage', {
      when: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; return documents.get(id)?.kind === 'ssisExecutePackage' && ssisExecute.canExecute(id) },
      run: async args => { const id = args?.tabId ?? documents.getSnapshot().activeId; if (id) await ssisExecute.execute(id) }
    }),
    commands.register('ssis.stopExecutePackage', {
      when: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; return documents.get(id)?.kind === 'ssisExecutePackage' && ssisExecute.canStop(id) },
      run: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; if (id) ssisExecute.stop(id) }
    }),
    commands.register('ssis.refreshExecutePackage', {
      when: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; return documents.get(id)?.kind === 'ssisExecutePackage' && ssisExecute.canRefresh(id) },
      run: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; if (id) ssisExecute.refresh(id) }
    }),
    commands.register('ssis.packageExecutions', onPackage(target => operations.openPackage(target.connectionId, target.folder, target.project, target.name))),
    commands.register('ssis.lastRun', onPackage(target => operations.openLastRun(target.connectionId, target.folder, target.project, target.name))),
    commands.register('ssis.currentExecution', {
      when: args => {
        const target = packageOf(args)
        return !!target && ssisExplorer.runningExecutionId(target.connectionId, target.folder, target.project, target.name) !== undefined
      },
      run: args => {
        const target = packageOf(args)
        if (!target) return
        const runningId = ssisExplorer.runningExecutionId(target.connectionId, target.folder, target.project, target.name)
        if (runningId !== undefined) operations.openExecution(target.connectionId, runningId)
        else operations.openLastRun(target.connectionId, target.folder, target.project, target.name)
        documents.focusActive()
      }
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
