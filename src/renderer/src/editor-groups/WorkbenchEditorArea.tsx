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

/** The window a tab is in, and how what that window shows takes the keyboard. */
export const PaneWindowContext = createContext<{ readonly windowId?: string; readonly status?: EditorStatusService; readonly focusShown?: () => void }>({})
const AdapterContext = createContext<TabDocumentAdapter | null>(null)
const ControllerContext = createContext<EditorAreaController | null>(null)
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
  const { windowId, focusShown } = useContext(PaneWindowContext)
  if (adapter.renderTab) return <>{adapter.renderTab(props.api.id, { props, api: props.api, containerApi: props.containerApi, windowId })}</>
  return <GenericDocumentTab headerProps={props} adapter={adapter} windowId={windowId} focusShown={focusShown!} />
}

/**
 * Docks a popout window's documents back: a click, or a drag onto another window. That drag is HTML5's, the only one that
 * crosses windows on Linux Wayland, which hides where they are.
 */
function WindowReturnButton({ controller, adapter, windowId }: { readonly controller: EditorAreaController; readonly adapter: TabDocumentAdapter; readonly windowId: string }) {
  return <button type="button" className="icon-button popout-dock" draggable data-query-popout-drag-handle={windowId}
    aria-label="Move Window Back into Main Window" title="Move window back into main window, or drag onto another window to dock there"
    onClick={() => controller.moveWindowToMain(windowId)}
    onDragStart={event => documentDrag.start(windowId, event.dataTransfer, adapter.workspace)}
    onDragEnd={() => { documentDrag.end(); controller.clearExternalDragGuides() }}><Icon name="window-return" /></button>
}

function WorkbenchGroupActions({ group, containerApi }: IDockviewHeaderActionsProps) {
  const adapter = useContext(AdapterContext)!
  const controller = useContext(ControllerContext)!
  const { windowId } = useContext(PaneWindowContext)
  const [corner, setCorner] = useState(false)
  useEffect(() => {
    const check = () => {
      const root = group.element.closest('.editor-groups-root')?.getBoundingClientRect(), box = group.element.getBoundingClientRect()
      setCorner(!!root && group.api.location.type === 'grid' && Math.abs(box.top - root.top) < 2 && Math.abs(box.right - root.right) < 2)
    }
    check()
    // A popout has no size yet while its styles load, and gaining one changes no layout.
    const sources = [containerApi.onDidLayoutChange(check), group.api.onDidLocationChange(check), group.api.onDidDimensionsChange(check)]
    return () => { for (const source of sources) source.dispose() }
  }, [group, containerApi])
  return <>
    <TabShelves group={group} windowId={windowId} adapter={adapter} />
    <div className="editor-group-actions">
      {adapter.renderGroupActions?.(group, windowId)}
      {corner && (windowId ? <WindowReturnButton controller={controller} adapter={adapter} windowId={windowId} /> : <PaneMenuButton pane="editor" workspace={adapter.workspace} />)}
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

// Dockview selects on press. Only a completed click on the same document tab, including its outer padding,
// should give the editor the keyboard. Dropping a pointer drag back on its source can also fire click.
function documentTabAt(target: EventTarget | null, workspace: TabDocumentAdapter['workspace']) {
  if (!isElement(target) || target.closest('.tab-close, .tab-pin, .tab-rename')) return
  const selector = workspace === 'ssis' ? '[data-tab-id]' : '[data-tab-id][data-query]'
  return target.closest('.dv-tab')?.querySelector<HTMLElement>(selector)?.dataset.tabId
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
  const paneContext = useMemo(() => ({ windowId, status: localStatus, focusShown: () => controller.focusShown(windowId) }), [controller, windowId, localStatus])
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
  useEffect(() => {
    const api = apiRef.current
    if (!api || !rootElement) return
    let pressed: string | undefined
    const cancel = () => { pressed = undefined }
    const down = (event: PointerEvent) => { pressed = event.button === 0 ? documentTabAt(event.target, adapter.workspace) : undefined }
    const click = (event: MouseEvent) => {
      const id = pressed
      cancel()
      if (id && event.button === 0 && event.detail > 0 && documentTabAt(event.target, adapter.workspace) === id && api.activePanel?.id === id) paneContext.focusShown()
    }
    const drag = api.onWillDragPanel(cancel)
    rootElement.addEventListener('pointerdown', down, true)
    rootElement.addEventListener('pointercancel', cancel, true)
    rootElement.addEventListener('click', click)
    return () => {
      drag.dispose()
      rootElement.removeEventListener('pointerdown', down, true)
      rootElement.removeEventListener('pointercancel', cancel, true)
      rootElement.removeEventListener('click', click)
    }
  }, [rootElement, paneContext, adapter.workspace])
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
      <ControllerContext.Provider value={controller}>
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
      </ControllerContext.Provider>
    </AdapterContext.Provider>
    {adapter.renderPaneOverlay?.(rootElement, windowId)}
  </div>
}

function DefaultPopoutWindow({ record, controller, adapter }: {
  readonly record: EditorPopoutRecord
  readonly controller: EditorAreaController
  readonly adapter: TabDocumentAdapter
}) {
  const activeTabId = useServiceSelector(adapter.editorGroups, snapshot => {
    const owned = snapshot.groups.filter(group => group.windowId === record.id)
    const activeGroup = owned.find(group => group.id === snapshot.activeGroup) ?? owned.find(group => group.activeInWindow) ?? owned[0]
    return activeGroup?.active ?? activeGroup?.documents[0] ?? ''
  })
  const activeDoc = useServiceSelector(adapter.store, snapshot => activeTabId ? snapshot.documents.find(doc => doc.id === activeTabId) : undefined)
  const titleText = adapter.popoutWindowTitle(activeDoc)
  useEffect(() => { record.title(titleText) }, [record, titleText])
  return <div className="popout-window query-popout-window" data-editor-popout-window={record.id} data-workspace={adapter.workspace === 'ssis' ? 'ssis-popout' : undefined}>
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
