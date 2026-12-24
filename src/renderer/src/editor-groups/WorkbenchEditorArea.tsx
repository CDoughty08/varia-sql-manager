import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { DockviewReact, themeDark, themeLight, type DockviewApi, type DockviewReadyEvent, type IDockviewHeaderActionsProps, type IDockviewPanelHeaderProps, type IDockviewPanelProps, type IWatermarkPanelProps } from 'dockview-react'
import { tabEmphasisInputFromSettings, tabEmphasisPresentation } from '../../../shared/theme/tab-emphasis'
import type { ThemeType } from '../../../shared/theme/types'
import { isElement } from '../core/focus'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'
import { documentDrag } from '../popouts/drag'
import type { EditorStatusService } from '../services/editor-status'
import { EditorAreaController } from './EditorAreaController'
import GenericDocumentTab from './GenericDocumentTab'
import TabShelves from './TabShelves'
import type { EditorPopoutRecord, TabDocumentAdapter } from './tab-document-host'

export const PaneWindowContext = createContext<{ readonly windowId?: string; readonly status?: EditorStatusService }>({})
const AdapterContext = createContext<TabDocumentAdapter | null>(null)
const RestoredContext = createContext(false)

const areaThemes = {
  dark: { ...themeDark, name: 'varia-dark-groups', className: 'dockview-theme-dark varia-dock editor-groups' },
  light: { ...themeLight, name: 'varia-light-groups', className: 'dockview-theme-light varia-dock editor-groups' }
} satisfies Record<ThemeType, typeof themeDark>

function WorkbenchPanel({ api }: IDockviewPanelProps) {
  const adapter = useContext(AdapterContext)!
  const { windowId, status } = useContext(PaneWindowContext)
  return <>{adapter.renderPanel(api.id, { api, windowId, status })}</>
}

function WorkbenchTab(props: IDockviewPanelHeaderProps) {
  const adapter = useContext(AdapterContext)!
  const { windowId } = useContext(PaneWindowContext)
  if (adapter.renderTab) return <>{adapter.renderTab(props.api.id, { props, api: props.api, containerApi: props.containerApi, windowId })}</>
  return <GenericDocumentTab headerProps={props} adapter={adapter} windowId={windowId} />
}

function WorkbenchGroupActions({ group, containerApi }: IDockviewHeaderActionsProps) {
  const adapter = useContext(AdapterContext)!
  const { windowId } = useContext(PaneWindowContext)
  const [corner, setCorner] = useState(false)
  useEffect(() => {
    if (windowId) { setCorner(false); return }
    const check = () => {
      const root = group.element.closest('.editor-groups-root')?.getBoundingClientRect(), box = group.element.getBoundingClientRect()
      setCorner(!!root && group.api.location.type === 'grid' && Math.abs(box.top - root.top) < 2 && Math.abs(box.right - root.right) < 2)
    }
    check()
    const layout = containerApi.onDidLayoutChange(check), location = group.api.onDidLocationChange(check)
    return () => { layout.dispose(); location.dispose() }
  }, [group, containerApi, windowId])
  return <>
    <TabShelves group={group} windowId={windowId} adapter={adapter} />
    <div className="editor-group-actions">
      {adapter.renderGroupActions?.(group, windowId)}
      {!windowId && corner && <PaneMenuButton pane="editor" workspace={adapter.workspace} />}
    </div>
  </>
}

function WorkbenchWatermark({ group }: IWatermarkPanelProps) {
  const adapter = useContext(AdapterContext)!
  const restored = useContext(RestoredContext)
  const { windowId } = useContext(PaneWindowContext)
  return <>{adapter.renderWatermark({ group, windowId, restored })}</>
}

const components = { document: WorkbenchPanel }
const tabComponents = { document: WorkbenchTab }

/** The document tabs' look from Options (Editor Tab and Status Bar): one for both workspaces and every window. */
function useTabPresentation() {
  const { settings } = useWorkbench()
  const read = () => tabEmphasisInputFromSettings(settings.getSnapshot().values)
  const key = useServiceSelector(settings, () => JSON.stringify(read()))
  return useMemo(() => tabEmphasisPresentation(read()), [settings, key])
}

/** Shared Dockview editor surface rendered inside Main Window (`windowId === undefined`) and every OS popout window. */
export function WorkbenchEditorPane({ controller, adapter, windowId, localStatus, onPaneVersion }: {
  readonly controller: EditorAreaController
  readonly adapter: TabDocumentAdapter
  readonly windowId?: string
  readonly localStatus?: EditorStatusService
  readonly onPaneVersion?: (version: number) => void
}) {
  const workbench = useWorkbench()
  const themeType = useServiceSnapshot(workbench.theme).active.type
  const tabPresentation = useTabPresentation()
  const root = useRef<HTMLDivElement>(null)
  const apiRef = useRef<DockviewApi | null>(null)
  const [restored, setRestored] = useState(false)
  const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null)
  const paneVersionRef = useRef(0)
  const paneContext = useMemo(() => ({ windowId, status: localStatus }), [windowId, localStatus])
  const bumpVersion = useCallback(() => {
    paneVersionRef.current += 1
    onPaneVersion?.(paneVersionRef.current)
  }, [onPaneVersion])
  // Handles React StrictMode remounts where dockview-react's useKeptInstance keeps apiRef alive without re-firing onReady.
  useEffect(() => {
    if (apiRef.current && root.current && !controller.hasPane(windowId)) {
      controller.registerPane(windowId, apiRef.current, root.current, localStatus)
      bumpVersion()
    }
    return () => controller.unregisterPane(windowId)
  }, [bumpVersion, controller, windowId, localStatus])
  const onReady = useCallback((event: DockviewReadyEvent) => {
    apiRef.current = event.api
    controller.registerPane(windowId, event.api, root.current!, localStatus)
    setRestored(true)
    setRootElement(root.current)
    bumpVersion()
  }, [bumpVersion, controller, windowId, localStatus])
  const activatePane = useCallback((event: React.FocusEvent) => {
    if (isElement(event.target) && event.target.closest('.dv-tab, .tab-close, .tab-pin, .tab-rename')) return
    controller.activateWindow(windowId, event.target)
  }, [controller, windowId])
  const activateOnPrimaryPress = useCallback((event: React.PointerEvent) => {
    if (event.button !== 0) return
    if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin, .tab-rename')) return
    controller.activateWindow(windowId, event.target)
  }, [controller, windowId])
  useLayoutEffect(() => {
    const groups = root.current?.querySelector<HTMLElement>('.editor-groups')
    if (!groups) return
    for (const [attr, value] of Object.entries(tabPresentation.attributes)) groups.setAttribute(attr, value)
    for (const [prop, value] of Object.entries(tabPresentation.cssVariables)) groups.style.setProperty(prop, value)
  }, [tabPresentation, themeType, restored])
  useEffect(() => {
    const groups = root.current?.querySelector<HTMLElement>('.editor-groups')
    if (!groups) return
    for (const [attr, value] of Object.entries(tabPresentation.attributes)) groups.setAttribute(attr, value)
    for (const [prop, value] of Object.entries(tabPresentation.cssVariables)) groups.style.setProperty(prop, value)
  }, [tabPresentation, themeType, restored])
  // Before a popout's sheets load, Dockview's percentage height would follow its own children.
  // An inline zero breaks that feedback loop until the workspace flex layout fills the available height.
  const style: CSSProperties = tabPresentation.cssVariables
  return <div className="editor-groups-root" data-editor-workspace={adapter.workspace} {...tabPresentation.attributes}
    style={windowId ? { ...style, height: 0 } : style} ref={root} onPointerDown={activateOnPrimaryPress} onFocus={activatePane}>
    <AdapterContext.Provider value={adapter}>
      <PaneWindowContext.Provider value={paneContext}>
        <RestoredContext.Provider value={restored}>
          <DockviewReact
            className="editor-groups-dock"
            theme={areaThemes[themeType]}
            components={components}
            tabComponents={tabComponents}
            defaultTabComponent={WorkbenchTab}
            disableTabsOverflowList
            disableFloatingGroups
            scrollbars="native"
            rightHeaderActionsComponent={WorkbenchGroupActions}
            watermarkComponent={WorkbenchWatermark}
            defaultRenderer="onlyWhenVisible"
            dndStrategy="pointer"
            onReady={onReady}
          />
        </RestoredContext.Provider>
      </PaneWindowContext.Provider>
    </AdapterContext.Provider>
    {adapter.renderPaneOverlay?.(rootElement, windowId)}
  </div>
}

function DefaultPopoutWindow({ record, controller, adapter }: {
  readonly record: EditorPopoutRecord
  readonly controller: EditorAreaController
  readonly adapter: TabDocumentAdapter
}) {
  const { gestures } = useWorkbench()
  const activeTabId = useServiceSelector(adapter.editorGroups, snapshot => {
    const owned = snapshot.groups.filter(group => group.windowId === record.id)
    const activeGroup = owned.find(group => group.id === snapshot.activeGroup) ?? owned.find(group => group.activeInWindow) ?? owned[0]
    return activeGroup?.active ?? activeGroup?.documents[0] ?? ''
  })
  const activeDoc = useServiceSelector(adapter.store, snapshot => activeTabId ? snapshot.documents.find(doc => doc.id === activeTabId) : undefined)
  const returnPhrase = useServiceSelector(gestures, () => gestures.phrase('popout.returnToMain'))
  const titleText = adapter.popoutWindowTitle(activeDoc)
  useEffect(() => { record.title(titleText) }, [record, titleText])
  const activateWindow = () => { controller.activateWindow(record.id) }
  const activateOnPrimaryPress = (event: React.PointerEvent) => { if (event.button === 0) activateWindow() }
  return <div className="popout-window query-popout-window" data-editor-popout-window={record.id} data-workspace={adapter.workspace === 'ssis' ? 'ssis-popout' : undefined}>
    <div className="popout-header query-popout-header" onPointerDown={activateOnPrimaryPress} onFocus={activateWindow}>
      <span
        className="query-popout-title"
        draggable
        data-query-popout-drag-handle={record.id}
        title={`Drag onto another window to dock; ${returnPhrase} to move back into main window`}
        onDoubleClick={event => { if (gestures.matches('popout.returnToMain', event)) controller.moveWindowToMain(record.id) }}
        onDragStart={event => documentDrag.start(record.id, event.dataTransfer, adapter.workspace)}
        onDragEnd={() => { documentDrag.end(); controller.clearExternalDragGuides() }}>
        {activeDoc ? `${activeDoc.dirty ? '● ' : ''}${activeDoc.name}` : 'Editor'}
      </span>
      <button
        type="button"
        className="icon-button popout-dock"
        aria-label="Move window back into main window"
        title="Move window back into main window"
        onClick={() => controller.moveWindowToMain(record.id)}>
        <Icon name="window" />
      </button>
    </div>
    <main className="workspace query-popout-workspace">
      <WorkbenchEditorPane controller={controller} adapter={adapter} windowId={record.id} localStatus={record.status} />
    </main>
    {adapter.renderPopoutFooter?.(record)}
  </div>
}

/**
 * Shared inner document-tab engine for any workspace (`sql` or `ssis`). Owns Main Window's Dockview plus all OS popout
 * windows for `adapter`, rendering document tabs through `TabShelves` (headers never auto-hide while >= 1 tab is open).
 */
export default function WorkbenchEditorArea({ adapter, controller: externalController, renderMainPane }: {
  readonly adapter: TabDocumentAdapter
  readonly controller?: EditorAreaController
  readonly renderMainPane?: (controller: EditorAreaController) => React.ReactNode
}) {
  const workbench = useWorkbench()
  const [internalController] = useState(() => externalController ?? new EditorAreaController(workbench, adapter))
  const controller = externalController ?? internalController
  const [popouts, setPopouts] = useState<readonly EditorPopoutRecord[]>([])
  useLayoutEffect(() => {
    controller.attachLifecycle()
    const unsubscribe = controller.subscribePopouts(setPopouts)
    const unload = () => controller.setUnloading()
    window.addEventListener('pagehide', unload)
    return () => {
      window.removeEventListener('pagehide', unload)
      unsubscribe()
      controller.dispose()
    }
  }, [controller])
  const anyPopout = popouts.length > 0
  useEffect(() => {
    if (!anyPopout) return
    const poll = setInterval(() => controller.pollPopouts(), 1000)
    return () => clearInterval(poll)
  }, [anyPopout, controller])
  return <>
    {renderMainPane ? renderMainPane(controller) : <WorkbenchEditorPane controller={controller} adapter={adapter} />}
    {popouts.map(record => {
      const pane = <WorkbenchEditorPane controller={controller} adapter={adapter} windowId={record.id} localStatus={record.status} />
      const content = adapter.renderPopoutWindow
        ? adapter.renderPopoutWindow(record, controller, pane)
        : <DefaultPopoutWindow record={record} controller={controller} adapter={adapter} />
      return createPortal(content, record.root, record.id)
    })}
  </>
}
