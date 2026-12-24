import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import Icon from '../../Icon'
import { useRowMenuTarget } from './row-menu-target'
import { TreeIndent } from './SolutionTreeRows'

export function SharedScriptsSection({
  entries,
  rootId,
  baseDepth = 0,
  folderKey = 'folder:shared-scripts',
  expanded,
  selectedNodeKey,
  tabIndexFor,
  onSelectNode,
  onToggleNode,
  onOpenSharedEntry,
  unavailable
}: {
  readonly entries: readonly SsisSharedScriptIndexEntry[]
  readonly rootId?: string
  readonly baseDepth?: number
  readonly folderKey?: string
  readonly expanded: boolean
  readonly selectedNodeKey: string | null
  readonly tabIndexFor: (key: string) => number
  readonly onSelectNode: (key: string) => void
  readonly onToggleNode: (key: string) => void
  readonly onOpenSharedEntry: (entry: SsisSharedScriptIndexEntry) => void
  /** Why nothing here can be opened, when the solution has no loaded project. */
  readonly unavailable?: string
}) {
  const rowMenuRef = useRowMenuTarget()
  return <div className="ssis-tree-group ssis-shared-scripts-group" role="group">
    <div
      className={`ssis-tree-row ssis-shared-scripts-header${selectedNodeKey === folderKey ? ' is-selected' : ''}`}
      ref={rowMenuRef}
      role="treeitem"
      tabIndex={tabIndexFor(folderKey)}
      data-ssis-node-key={folderKey}
      {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
      aria-expanded={expanded}
      aria-selected={selectedNodeKey === folderKey}
      data-ssis-node-kind="folder"
      data-ssis-folder-kind="sharedScripts"
      title="Linked Shared Scripts (shared-scripts/)"
      onClick={() => { onSelectNode(folderKey); onToggleNode(folderKey) }}
    >
      <TreeIndent depth={baseDepth} />
      <span className="ssis-tree-tw" aria-hidden="true">
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
      </span>
      <span className="ssis-tree-ico is-shared-folder" aria-hidden="true">
        <Icon name="folder-library" />
      </span>
      <span className="ssis-tree-lbl">Shared Scripts</span>
      <span className="ssis-tree-meta">{entries.length}</span>
    </div>
    {expanded && entries.map(entry => {
      const key = rootId ? `shared-script:${rootId}:${entry.sourcePath}` : `shared-script:${entry.sourcePath}`
      return <div
        key={key}
        className={`ssis-tree-row ssis-shared-script-row${selectedNodeKey === key ? ' is-selected' : ''}`}
        ref={rowMenuRef}
        role="treeitem"
        tabIndex={tabIndexFor(key)}
        data-ssis-node-key={key}
        {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
        aria-selected={selectedNodeKey === key}
        data-ssis-node-kind="script"
        data-ssis-relative-path={entry.sourcePath}
        title={`${entry.sourcePath} · ${entry.tier === 'tierB' ? 'Tier B' : 'Tier A'} (${entry.usageSummary})`}
        onClick={() => onSelectNode(key)}
        onDoubleClick={() => onOpenSharedEntry(entry)}
      >
        <TreeIndent depth={baseDepth + 1} />
        <span className="ssis-tree-tw" aria-hidden="true" />
        <span className="ssis-tree-ico is-shared-script" aria-hidden="true"><Icon name="references" /></span>
        <span className="ssis-tree-lbl">{entry.name}</span>
        <span className="ssis-tree-badges">
          <span className="ssis-tree-acts">
            <button
              type="button"
              className="ui-button icon-button"
              title={unavailable ?? 'Edit Script'}
              disabled={unavailable !== undefined}
              aria-label={`Edit ${entry.name}`}
              onClick={ev => { ev.stopPropagation(); onOpenSharedEntry(entry) }}
            >
              <Icon name="edit" />
            </button>
          </span>
          <span className="ssis-tree-pill is-shared-usage" title={entry.usageSummary}>
            {entry.packageCount > 0
              ? `${entry.packageCount} ${entry.packageCount === 1 ? 'pkg' : 'pkgs'} / ${entry.projectCount} ${entry.projectCount === 1 ? 'proj' : 'projs'}`
              : 'Unused'}
          </span>
        </span>
      </div>
    })}
  </div>
}

export function BlueprintsSection({
  blueprints,
  rootId,
  baseDepth = 0,
  folderKey = 'folder:blueprints',
  expanded,
  selectedNodeKey,
  tabIndexFor,
  onSelectNode,
  onToggleNode,
  onInsertBlueprint,
  onDeleteBlueprint,
  onCheckBlueprintUpdates,
  unavailable
}: {
  readonly blueprints: readonly SsisBlueprintSummaryView[]
  readonly rootId?: string
  readonly baseDepth?: number
  readonly folderKey?: string
  readonly expanded: boolean
  readonly selectedNodeKey: string | null
  readonly tabIndexFor: (key: string) => number
  readonly onSelectNode: (key: string) => void
  readonly onToggleNode: (key: string) => void
  readonly onInsertBlueprint: (bp: SsisBlueprintSummaryView) => void
  readonly onDeleteBlueprint: (name: string) => void
  readonly onCheckBlueprintUpdates: (filter?: { readonly packageId?: string; readonly blueprintName?: string }) => void
  /** Why nothing here can be used, when the solution has no loaded project. */
  readonly unavailable?: string
}) {
  const rowMenuRef = useRowMenuTarget()
  return <div className="ssis-tree-group ssis-blueprints-group" role="group" aria-label="Blueprints">
    <div
      className={`ssis-tree-row ssis-blueprints-header${selectedNodeKey === folderKey ? ' is-selected' : ''}`}
      ref={rowMenuRef}
      role="treeitem"
      tabIndex={tabIndexFor(folderKey)}
      data-ssis-node-key={folderKey}
      {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
      aria-expanded={expanded}
      aria-selected={selectedNodeKey === folderKey}
      data-ssis-node-kind="folder"
      data-ssis-folder-kind="blueprints"
      title="Cross-Project Control Flow & Data Flow Blueprints (blueprints/)"
      onClick={() => { onSelectNode(folderKey); onToggleNode(folderKey) }}
    >
      <TreeIndent depth={baseDepth} />
      <span className="ssis-tree-tw" aria-hidden="true">
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
      </span>
      <span className="ssis-tree-ico is-blueprint-folder" aria-hidden="true">
        <Icon name="layers" />
      </span>
      <span className="ssis-tree-lbl">Blueprints</span>
      <span className="ssis-tree-badges">
        <span className="ssis-tree-acts">
          <button
            type="button"
            className="ui-button icon-button"
            title={unavailable ?? 'Check for Blueprint Updates…'}
            disabled={unavailable !== undefined}
            aria-label="Check for Blueprint Updates"
            onClick={ev => { ev.stopPropagation(); onCheckBlueprintUpdates() }}
          >
            <Icon name="sync" />
          </button>
        </span>
        <span className="ssis-tree-meta">{blueprints.length}</span>
      </span>
    </div>
    {expanded && blueprints.map(bp => {
      const key = rootId ? `blueprint:${rootId}:${bp.name}` : `blueprint:${bp.name}`
      const slotTotal = bp.slots.connections.length
        + bp.slots.parameters.length
        + bp.slots.variables.length
        + bp.slots.inputColumns.length
      return <div
        key={key}
        className={`ssis-tree-row ssis-blueprint-row${selectedNodeKey === key ? ' is-selected' : ''}`}
        ref={rowMenuRef}
        role="treeitem"
        tabIndex={tabIndexFor(key)}
        data-ssis-node-key={key}
        {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
        aria-selected={selectedNodeKey === key}
        data-ssis-node-kind="blueprint"
        data-ssis-blueprint-name={bp.name}
        title={`${bp.name} (v${bp.version}) · ${bp.kind === 'controlFlow' ? 'Control Flow' : 'Data Flow'} · ${bp.nodeCount} ${bp.nodeCount === 1 ? 'node' : 'nodes'}${slotTotal > 0 ? ` · ${slotTotal} ${slotTotal === 1 ? 'slot' : 'slots'}` : ''}${bp.description ? ` — ${bp.description}` : ''}`}
        onClick={() => onSelectNode(key)}
        onDoubleClick={() => { if (!unavailable) onInsertBlueprint(bp) }}
      >
        <TreeIndent depth={baseDepth + 1} />
        <span className="ssis-tree-tw" aria-hidden="true" />
        <span className="ssis-tree-ico is-blueprint-item" aria-hidden="true">
          <Icon name={bp.kind === 'controlFlow' ? 'ssis-controlflow' : 'ssis-dataflow'} />
        </span>
        <span className="ssis-tree-lbl">{bp.name}</span>
        <span className="ssis-tree-badges">
          <span className="ssis-tree-acts">
            <button
              type="button"
              className="ui-button icon-button"
              title={unavailable ?? `Check for updates to ${bp.name}…`}
              disabled={unavailable !== undefined}
              aria-label={`Check updates for ${bp.name}`}
              onClick={ev => { ev.stopPropagation(); onCheckBlueprintUpdates({ blueprintName: bp.name }) }}
            >
              <Icon name="sync" />
            </button>
            <button
              type="button"
              className="ui-button icon-button"
              title={unavailable ?? `Insert ${bp.name} into active canvas`}
              disabled={unavailable !== undefined}
              aria-label={`Insert ${bp.name}`}
              onClick={ev => { ev.stopPropagation(); onInsertBlueprint(bp) }}
            >
              <Icon name="insert" />
            </button>
            <button
              type="button"
              className="ui-button icon-button"
              aria-label={`Delete blueprint ${bp.name}`}
              title={unavailable ?? `Delete blueprint ${bp.name}`}
              disabled={unavailable !== undefined}
              onClick={ev => { ev.stopPropagation(); onDeleteBlueprint(bp.name) }}
            >
              <Icon name="trash" />
            </button>
          </span>
          <span className={`ssis-tree-pill ${bp.kind === 'controlFlow' ? 'is-bp-cf' : 'is-bp-df'}`}>
            {bp.kind === 'controlFlow' ? 'CF' : 'DF'}
          </span>
        </span>
      </div>
    })}
  </div>
}
