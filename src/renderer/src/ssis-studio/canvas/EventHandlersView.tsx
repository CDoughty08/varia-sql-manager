// Event Handlers sub-tab: executable target picker, event type picker (OnError, etc.),
// and full reuse of SsisCanvasEngine + ControlFlowGraph + Minimap + Toolbox (PR 3A).
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ssisStandardEventTypes,
  type SsisCanvasLayoutDto,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisExecutableKind
} from '../../../../shared/ssis-studio/graph'
import type { SsisExtensionTaskView } from '../../../../shared/ssis-studio/extensions'
import Icon from '../../Icon'
import ToolbarOverflow, { overflowItem } from '../ToolbarOverflow'
import type { CanvasCamera } from './canvas-overlays'
import { listEventHandlerTargets, type DragReparentTarget, type Point } from './ControlFlowGraph'
import ControlFlowCanvasView, { type ControlFlowCanvasHandle } from './ControlFlowCanvasView'

export interface EventHandlersViewProps {
  readonly packageId: string
  readonly packageName: string
  readonly packageRefId: string
  readonly packageEventHandlers: readonly SsisEventHandlerDto[]
  readonly executables: readonly SsisExecutableDto[]
  readonly selectedTargetId: string
  readonly selectedEventName: string
  readonly eventHandlerLayouts: Readonly<Record<string, SsisCanvasLayoutDto>>
  /** See ControlFlowCanvasView. */
  readonly fileReads?: number
  readonly selectedNodes: ReadonlySet<string>
  readonly selectedConstraints: ReadonlySet<string>
  readonly interactionMode: 'select' | 'pan'
  readonly showMinimap: boolean
  readonly onMinimapFits?: (fits: boolean) => void
  readonly active?: boolean
  readonly onSelectTargetId: (targetId: string) => void
  readonly onSelectEventName: (eventName: string) => void
  readonly onCreateHandler: (targetId: string, targetRefId: string, eventName: string) => void
  readonly onDeleteHandler: (targetId: string, eventName: string) => void
  readonly onInteractionModeChange: (mode: 'select' | 'pan') => void
  readonly onSelectNodes: (ids: ReadonlySet<string>) => void
  readonly onSelectConstraint: (id: string | null) => void
  readonly onToggleContainerCollapse: (containerId: string) => void
  readonly onCommitDrag: (dx: number, dy: number, reparentTarget?: DragReparentTarget, draggedIds?: ReadonlySet<string>) => void
  readonly onConnect: (fromNodeId: string, toNodeId: string) => void
  readonly onDropToolboxItem: (kind: SsisExecutableKind, position: Point, parentContainerId: string | null) => void
  readonly onDropExtensionTask?: (extension: SsisExtensionTaskView, position: Point, parentContainerId: string | null) => void
  readonly resolveTaskIcon?: (executable: SsisExecutableDto) => string | undefined
  readonly onDoubleClickNode: (nodeId: string) => void
  readonly onDoubleClickConstraint: (constraintId: string) => void
  readonly onViewportChanged: (camera: CanvasCamera, scopeKey: string) => void
  readonly getInitialCamera?: (scopeKey: string) => CanvasCamera | undefined
  readonly onCameraLiveChanged?: (camera: CanvasCamera, scopeKey: string) => void
  readonly canvasHandleRef?: React.MutableRefObject<ControlFlowCanvasHandle | null>
  readonly renamingNodeId?: string | null
  readonly onCommitRename?: (nodeId: string, nextName: string) => boolean | void
  readonly onCancelRename?: () => void
  readonly topHud?: ReactNode
}

const emptyCanvasLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

export default function EventHandlersView({
  packageId,
  packageName,
  packageRefId,
  packageEventHandlers,
  executables,
  selectedTargetId,
  selectedEventName,
  eventHandlerLayouts,
  fileReads,
  selectedNodes,
  selectedConstraints,
  interactionMode,
  showMinimap,
  onMinimapFits,
  active = true,
  onSelectTargetId,
  onSelectEventName,
  onCreateHandler,
  onDeleteHandler,
  onInteractionModeChange,
  onSelectNodes,
  onSelectConstraint,
  onToggleContainerCollapse,
  onCommitDrag,
  onConnect,
  onDropToolboxItem,
  onDropExtensionTask,
  resolveTaskIcon,
  onDoubleClickNode,
  onDoubleClickConstraint,
  onViewportChanged,
  getInitialCamera,
  onCameraLiveChanged,
  canvasHandleRef,
  renamingNodeId = null,
  onCommitRename,
  onCancelRename,
  topHud
}: EventHandlersViewProps) {
  const targets = useMemo(
    () => listEventHandlerTargets(packageName, packageRefId, packageEventHandlers, executables),
    [packageName, packageRefId, packageEventHandlers, executables]
  )

  const activeTarget = targets.find(t => t.targetId === selectedTargetId) ?? targets[0]!
  const activeHandler = activeTarget.eventHandlers.find(
    eh => eh.eventName.toLowerCase() === selectedEventName.toLowerCase()
  )

  const existingEventNames = useMemo(
    () => new Set(activeTarget.eventHandlers.map(eh => eh.eventName)),
    [activeTarget.eventHandlers]
  )

  const targetText = (target: typeof activeTarget) => `${target.label}${target.eventHandlers.length > 0 ? ` (${target.eventHandlers.length})` : ''}`
  const eventText = (name: string) => existingEventNames.has(name) ? `${name} (active)` : name

  const eventOptions = useMemo(() => {
    const all = new Set<string>(ssisStandardEventTypes)
    for (const eh of activeTarget.eventHandlers) all.add(eh.eventName)
    return [...all]
  }, [activeTarget.eventHandlers])

  const handlerScopeKey = activeHandler?.refId || `${activeTarget.targetRefId}.EventHandlers[${selectedEventName}]`
  const handlerLayout = useMemo(() => {
    const direct = eventHandlerLayouts[handlerScopeKey] ?? (activeHandler ? eventHandlerLayouts[activeHandler.id] : undefined)
    if (direct) return direct
    const wantedScope = handlerScopeKey.toLowerCase()
    const wantedId = activeHandler?.id.toLowerCase()
    for (const [key, layout] of Object.entries(eventHandlerLayouts)) {
      const lower = key.toLowerCase()
      if (lower === wantedScope || (wantedId && lower === wantedId)) return layout
    }
    return emptyCanvasLayout
  }, [eventHandlerLayouts, handlerScopeKey, activeHandler])
  // M-02: Once an Event Handler canvas has mounted, keep its PixiJS WebGL context alive across handler dropdown switches.
  const [canvasEverMounted, setCanvasEverMounted] = useState(!!activeHandler)
  useEffect(() => {
    if (activeHandler && !canvasEverMounted) setCanvasEverMounted(true)
  }, [activeHandler, canvasEverMounted])

  const taskCount = activeHandler?.executables.length ?? 0, taskUnit = taskCount === 1 ? 'task' : 'tasks'

  return <div className="ssis-eh-view">
    <div className="ssis-eh-bar" role="toolbar" aria-label="Event handler scope">
      <label className="ssis-eh-field">
        <span>Executable</span>
        <select
          title={targetText(activeTarget)}
          aria-label="Event handler executable target"
          value={activeTarget.targetId}
          onChange={event => onSelectTargetId(event.target.value)}
        >
          {targets.map(target => <option key={target.targetId} value={target.targetId}>
            {`${'  '.repeat(target.depth)}${targetText(target)}`}
          </option>)}
        </select>
      </label>

      <label className="ssis-eh-field">
        <span>Event handler</span>
        <select
          title={eventText(selectedEventName)}
          aria-label="Event handler type"
          value={selectedEventName}
          onChange={event => onSelectEventName(event.target.value)}
        >
          {eventOptions.map(name => <option key={name} value={name}>
            {eventText(name)}
          </option>)}
        </select>
      </label>

      {activeHandler ? <>
        <span className="ssis-pill accent" title={`${taskCount} ${taskUnit}`}>
          <Icon name="zap" />
          <span>{taskCount}<span className="ssis-eh-count-unit"> {taskUnit}</span></span>
        </span>
        <button
          type="button"
          {...overflowItem}
          className="ui-button ssis-eh-delete"
          data-control-variant="secondary"
          title={`Delete ${selectedEventName} event handler`}
          onClick={() => onDeleteHandler(activeTarget.targetId, activeHandler.eventName)}
        >
          <Icon name="trash" />
          <span>Delete Handler</span>
        </button>
      </> : <button
        type="button"
        className="ui-button primary ssis-eh-create"
        title={`Create ${selectedEventName} event handler`}
        onClick={() => onCreateHandler(activeTarget.targetId, activeTarget.targetRefId, selectedEventName)}
      >
        <Icon name="add" />
        <span>Create Handler</span>
      </button>}
      <ToolbarOverflow />
    </div>

    {(activeHandler || canvasEverMounted) && <div
      style={activeHandler ? { display: 'flex', flex: 1, minHeight: 0, minWidth: 0, width: '100%', height: '100%' } : { display: 'none' }}
      hidden={!activeHandler}
    >
      <ControlFlowCanvasView
        packageId={packageId}
        scopeKey={handlerScopeKey}
        executables={activeHandler?.executables ?? []}
        precedenceConstraints={activeHandler?.precedenceConstraints ?? []}
        layout={handlerLayout}
        fileReads={fileReads}
        selectedNodes={selectedNodes}
        selectedConstraints={selectedConstraints}
        interactionMode={interactionMode}
        showMinimap={showMinimap}
        onMinimapFits={onMinimapFits}
        active={active && !!activeHandler}
        onInteractionModeChange={onInteractionModeChange}
        onSelectNodes={onSelectNodes}
        onSelectConstraint={onSelectConstraint}
        onToggleContainerCollapse={onToggleContainerCollapse}
        onCommitDrag={onCommitDrag}
        onConnect={onConnect}
        onDropToolboxItem={onDropToolboxItem}
        onDropExtensionTask={onDropExtensionTask}
        resolveTaskIcon={resolveTaskIcon}
        onDoubleClickNode={onDoubleClickNode}
        onDoubleClickConstraint={onDoubleClickConstraint}
        onViewportChanged={onViewportChanged}
        initialCamera={getInitialCamera?.(handlerScopeKey)}
        onCameraLiveChanged={onCameraLiveChanged}
        canvasHandleRef={canvasHandleRef}
        renamingNodeId={renamingNodeId}
        onCommitRename={onCommitRename}
        onCancelRename={onCancelRename}
        topHud={topHud}
        emptyMessage={`Drag tasks from the SSIS Toolbox onto this ${activeHandler?.eventName ?? selectedEventName} canvas, or double-click a task to insert.`}
      />
    </div>}
    {!activeHandler && <div className="ssis-eh-empty">
      <div className="ssis-eh-empty-card">
        <div className="ssis-eh-empty-icon" aria-hidden="true">
          <Icon name="zap" />
        </div>
        <h3>No {selectedEventName} handler on {activeTarget.label}</h3>
        <p>
          Create an <code>{selectedEventName}</code> event handler to run recovery, logging, or notification tasks
          whenever this event fires on <strong>{activeTarget.label}</strong>.
        </p>
        <button
          type="button"
          className="ui-button primary"
          onClick={() => onCreateHandler(activeTarget.targetId, activeTarget.targetRefId, selectedEventName)}
        >
          <Icon name="add" />
          <span>Create <span className="ssis-eh-empty-event">{selectedEventName} Event </span>Handler</span>
        </button>
      </div>
    </div>}
  </div>
}
