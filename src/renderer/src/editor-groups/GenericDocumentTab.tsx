import { useCallback, useEffect, useRef, useState } from 'react'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { isElement } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusWhenDrawn } from '../core/modal'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { useMenuTarget } from '../menus/useMenuTarget'
import type { TabRenameService } from '../services/tab-rename'
import TabRenameBox from '../TabRenameBox'
import type { TabDocumentAdapter } from './tab-document-host'
import TabCloseButton, { tabMiddleClick } from './TabCloseButton'

const accentVariable = (accent: string | undefined): Record<string, string> => accent ? { '--tab-accent': accent } : {}

/**
 * Shared 2-line Calm Pro document tab chrome for `WorkbenchEditorArea`: accent top hairline, icon, title (with optional
 * inline rename), metadata/subtitle slot, dirty dot, fixed 20 px pin & close slots, roving focus, tooltip, and
 * workspace-scoped `MenuService` target.
 */
export default function GenericDocumentTab({ headerProps, adapter, windowId, focusShown }: {
  readonly headerProps: IDockviewPanelHeaderProps
  readonly adapter: TabDocumentAdapter
  readonly windowId?: string
  readonly focusShown: () => void
}) {
  const { api, containerApi } = headerProps
  const workbench = useWorkbench(), id = api.id
  const item = useServiceSelector(adapter.store, snapshot => snapshot.documents.find(doc => doc.id === id))
  const storeBusy = useServiceSelector(adapter.store, snapshot => !!snapshot.busy)
  const renaming = useServiceSelector(
    adapter.tabRename ?? emptyRenameStore,
    snapshot => !!adapter.tabRename && snapshot.id === id
  )
  const tabAccent = useServiceSelector(workbench.theme, () => workbench.theme.accent(item?.accentColor))
  const element = useRef<HTMLDivElement | null>(null)
  const [selected, setSelected] = useState(api.isVisible)
  useEffect(() => {
    setSelected(api.isVisible)
    const visibility = api.onDidVisibilityChange(event => setSelected(event.isVisible))
    return () => visibility.dispose()
  }, [api])
  const menuTarget = useMenuTarget<HTMLDivElement>(() => adapter.contextMenuTarget(id, !!windowId))
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; menuTarget(node) }, [menuTarget])
  const tooltip = item?.tooltip ?? ''
  const description = item?.ariaDescription
  useEffect(() => {
    const update = () => {
      const host = element.current?.closest<HTMLElement>('.dv-tab')
      if (!host) return
      host.dataset.documentTab = ''
      host.title = tooltip
      if (description) host.setAttribute('aria-description', description)
      else host.removeAttribute('aria-description')
    }
    update()
    const layout = containerApi.onDidLayoutChange(update)
    return () => layout.dispose()
  }, [containerApi, description, tooltip])
  useEffect(() => {
    const node = element.current
    if (!node) return
    const own = (event: PointerEvent) => {
      if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin, .tab-rename')) event.stopPropagation()
    }
    node.addEventListener('pointerdown', own)
    return () => node.removeEventListener('pointerdown', own)
  }, [])
  if (!item) return null
  const pinLabel = `${item.pinned ? 'Unpin' : 'Pin'} ${item.name}`
  const customContent = adapter.renderTabContent?.(item, { props: headerProps, api, containerApi, windowId })
  const hasMetadata = customContent !== undefined && customContent !== null && customContent !== false
    ? true
    : !!item.subtitle
  const closing = { disabled: storeBusy, focusShown, close: () => adapter.close(id, 'toolbar') }
  return <div
    className={selected ? 'query-tab active' : 'query-tab'}
    ref={ref}
    data-tab-id={id}
    data-dirty={item.dirty || undefined}
    data-pinned={item.pinned || undefined}
    data-tab-accent={tabAccent ? '' : undefined}
    style={accentVariable(tabAccent)}
    {...tabMiddleClick(workbench.gestures, closing)}
    onDoubleClick={event => {
      if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin')) return
      if (windowId && workbench.gestures.matches('popout.returnToMain', event)) { adapter.editorGroups.moveToMainWindow(id); return }
      if (item.canRename && adapter.tabRename && workbench.gestures.matches('documentTabs.rename', event)) adapter.tabRename.start(id, event.currentTarget.closest<HTMLElement>('.dv-tab'))
    }}>
    <div className={renaming ? 'tab-select tab-renaming' : 'tab-select'}>
      <Icon name={item.icon} className="tab-icon" label={item.iconLabel} />
      <div className="tab-content">
        <div className="tab-title">
          {renaming && adapter.tabRename
            ? <TabRenameBox tabId={id} name={item.name} service={adapter.tabRename as TabRenameService} />
            : <>
                <span className="tab-name">{item.tabLabel ?? item.name}</span>
                {item.readOnly && <Icon name="lock" className="tab-readonly" label="Read-only" />}
                {item.busy && <Icon name="loading" spin className="tab-running" label="Running" />}
              </>}
        </div>
        {hasMetadata && <div className="tab-metadata">
          {customContent ?? <span className="tab-multi-summary" aria-hidden="true">{item.subtitle}</span>}
        </div>}
      </div>
      {item.dirty && <span className="dirty-dot" role="img" aria-label="Unsaved changes" />}
    </div>
    {item.canPin && <button
      type="button"
      className="tab-pin"
      tabIndex={-1}
      aria-label={pinLabel}
      title={pinLabel}
      disabled={storeBusy || !!item.pinDisabled}
      onMouseDown={event => {
        const page = event.currentTarget.ownerDocument, active = page.activeElement
        if (active && active !== page.body && !active.closest('.editor-groups .dv-tab')) event.preventDefault()
      }}
      onClick={() => {
        const page = element.current?.ownerDocument ?? document
        const active = page.activeElement
        const keepOnTab = !active || active === page.body || !!active.closest('.editor-groups .dv-tab')
        if (!adapter.setPinned(id, !item.pinned) || !keepOnTab) return
        const scopeRoot = element.current?.closest<HTMLElement>('.editor-groups-root') ?? page
        focusWhenDrawn(nextFrame, () => scopeRoot.querySelector<HTMLElement>(`.editor-groups .dv-tab [data-tab-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus(), { preserveUserInput: true })
      }}>
      <Icon name={item.pinned ? 'pinned' : 'pin'} />
    </button>}
    <TabCloseButton name={item.name} title={item.closeTitle} {...closing} />
  </div>
}

const emptyRenameStore = {
  getSnapshot: () => ({ id: '' }),
  subscribe: () => () => {}
}
