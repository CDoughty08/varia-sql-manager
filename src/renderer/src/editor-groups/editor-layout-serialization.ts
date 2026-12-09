import { positionToDirection, type DockviewApi } from 'dockview-react'
import { captureEditorGroups, editorGroupLimits, layoutViews, windowGroupId, type EditorGroupsLayout, type EditorPopoutWindow, type EditorTabRows } from '../../../shared/editor-groups'
import type { FrozenPopoutSnapshot } from './EditorPopoutCoordinator'
import { appendViewsToLastLeaf, boundCapturedMultiWindow, groupsOf } from './layout-bounds'
import { addOptions } from './pane-dom'

export interface CaptureMultiWindowInput {
  readonly mainApi: DockviewApi
  readonly snapshots: readonly FrozenPopoutSnapshot[]
  readonly activeId: string
  readonly getTabRows: (groupKey: string) => EditorTabRows
  readonly place: (id: string) => number | undefined
}

/** Captures Main Window + every OS editor popout into a single bounded `EditorGroupsLayout` for Hot Exit. */
export function captureMultiWindowLayout({ mainApi, snapshots, activeId, getTabRows, place }: CaptureMultiWindowInput): EditorGroupsLayout | undefined {
  const claimed = new Set<number>()
  const unclaimedPlace = (id: string): number | undefined => {
    const value = place(id)
    return value !== undefined && !claimed.has(value) ? value : undefined
  }
  const markClaimed = (layout: EditorGroupsLayout) => { for (const view of layoutViews(layout)) claimed.add(view) }
  const mainLayout = captureEditorGroups(mainApi.toJSON(), unclaimedPlace, group => getTabRows(windowGroupId(undefined, group)))
  if (mainLayout) markClaimed(mainLayout)

  const clampDim = (value: number | undefined, fallback: number) =>
    Math.min(32_000, Math.max(0, Math.round(typeof value === 'number' && Number.isFinite(value) ? value : fallback)))
  const capturedWindows: EditorPopoutWindow[] = []
  for (const snapshot of snapshots) {
    let sub: EditorGroupsLayout | undefined
    if (snapshot.layout) {
      const allowed = new Set(snapshot.documents)
      const windowPlace = (id: string) => allowed.has(id) ? unclaimedPlace(id) : undefined
      try { sub = captureEditorGroups(snapshot.layout, windowPlace, group => snapshot.tabRows.get(group) ?? { pinned: 1, unpinned: 1 }) }
      catch { sub = undefined }
      if (sub) {
        const inSub = new Set(layoutViews(sub))
        const extras: number[] = []
        for (const docId of snapshot.documents) {
          const mapped = unclaimedPlace(docId)
          if (mapped !== undefined && !inSub.has(mapped) && !extras.includes(mapped)) extras.push(mapped)
        }
        if (extras.length) sub = { ...sub, root: appendViewsToLastLeaf(sub.root, extras) }
      }
    }
    if (!sub) {
      const seenInWindow = new Set<number>()
      const views: number[] = []
      for (const docId of snapshot.documents) {
        const mapped = unclaimedPlace(docId)
        if (mapped !== undefined && !seenInWindow.has(mapped)) { seenInWindow.add(mapped); views.push(mapped) }
      }
      if (views.length) {
        const active = snapshot.active === undefined ? undefined : unclaimedPlace(snapshot.active)
        const rows = snapshot.tabRows.values().next().value
        sub = {
          root: { type: 'branch', children: [{ type: 'leaf', views, ...active !== undefined && views.includes(active) ? { active } : {}, ...rows && (rows.pinned !== 1 || rows.unpinned !== 1) ? { tabRows: rows } : {} }] },
          orientation: 'HORIZONTAL',
          width: snapshot.bounds.width,
          height: snapshot.bounds.height,
          activeGroup: 0
        }
      }
    }
    if (!sub) continue
    markClaimed(sub)
    capturedWindows.push({
      id: snapshot.id,
      root: sub.root,
      orientation: sub.orientation,
      width: clampDim(sub.width, snapshot.bounds.width),
      height: clampDim(sub.height, snapshot.bounds.height),
      ...sub.activeGroup !== undefined ? { activeGroup: sub.activeGroup } : {},
      bounds: snapshot.bounds
    })
  }

  if (!mainLayout && !capturedWindows.length) return undefined
  const base: EditorGroupsLayout = mainLayout
    ? {
        ...mainLayout,
        width: clampDim(mainLayout.width, 800),
        height: clampDim(mainLayout.height, 600),
        ...capturedWindows.length ? { windows: capturedWindows } : {}
      }
    : {
        root: { type: 'branch', children: [] },
        orientation: 'HORIZONTAL',
        width: clampDim(mainApi.width, 800),
        height: clampDim(mainApi.height, 600),
        windows: capturedWindows
      }
  return boundCapturedMultiWindow(base, place(activeId))
}

/** Builds `EditorGroupInfo` entries for an unmounted popout window whose `pendingInit` has not hydrated yet. */
export function pendingPopoutGroups(record: import('./tab-document-host').EditorPopoutRecord): import('../services/editor-groups').EditorGroupInfo[] {
  const pendingDocs = record.pendingInit?.documents
  if (!pendingDocs?.length) return []
  const pendingSet = new Set(pendingDocs)
  const pendingGroups = (record.pendingInit?.layout ? groupsOf(record.pendingInit.layout, record.id) : [])
    .map(group => {
      const docs = group.documents.filter(docId => pendingSet.has(docId))
      const active = group.active && docs.includes(group.active) ? group.active : docs[0]
      return { ...group, documents: docs, ...active ? { active } : {} }
    })
    .filter(group => group.documents.length > 0)
  if (pendingGroups.length) {
    const placed = new Set(pendingGroups.flatMap(group => group.documents))
    const extras = pendingDocs.filter(docId => !placed.has(docId))
    if (extras.length) {
      const last = pendingGroups[pendingGroups.length - 1]
      pendingGroups[pendingGroups.length - 1] = { ...last, documents: [...last.documents, ...extras] }
    }
    return pendingGroups
  }
  return [{
    id: windowGroupId(record.id, 'pending'),
    documents: [...pendingDocs],
    ...record.pendingInit?.active ? { active: record.pendingInit.active } : {},
    windowId: record.id
  }]
}

/** Places `ordered` documents into `targetPane` according to an optional drop target while enforcing group caps. */
export function placeDocumentsInPane(options: {
  readonly targetPane: import('./EditorPopoutCoordinator').PaneRuntime
  readonly ordered: readonly string[]
  readonly activeId: string | undefined
  readonly drop?: { readonly group?: import('dockview-react').DockviewGroupPanel; readonly position?: import('dockview-react').Position; readonly edge?: boolean; readonly index?: number }
  readonly getDocument: (id: string) => { readonly name: string } | undefined
  readonly totalGroupCount: () => number
  readonly reportWarning: (message: string) => void
  readonly groupCapWarning?: (scope: 'window' | 'total') => string
  readonly guard: (panel: import('dockview-react').IDockviewPanel) => void
}): void {
  const { targetPane, ordered, activeId, drop } = options
  const valid = ordered.filter(docId => !!options.getDocument(docId) && !targetPane.api.getPanel(docId))
  if (!valid.length) {
    if (activeId && targetPane.api.getPanel(activeId)) targetPane.api.getPanel(activeId)?.api.setActive()
    return
  }
  let direction: 'above' | 'below' | 'left' | 'right' | 'within' =
    drop?.position === 'top' ? 'above'
      : drop?.position === 'bottom' ? 'below'
        : drop?.position === 'left' ? 'left'
          : drop?.position === 'right' ? 'right'
            : 'within'
  let landingGroup: import('dockview-react').DockviewGroupPanel | undefined
  const checkGroupCap = (): boolean => {
    if (targetPane.api.groups.length < editorGroupLimits.groups && options.totalGroupCount() < editorGroupLimits.maxTotalGroups) return true
    const scope = targetPane.api.groups.length >= editorGroupLimits.groups ? 'window' : 'total'
    options.reportWarning(
      options.groupCapWarning?.(scope)
      ?? (scope === 'window'
        ? `The editor shows at most ${editorGroupLimits.groups} editor groups per window.`
        : `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`)
    )
    return false
  }
  if (drop?.edge && direction !== 'within' && targetPane.api.groups.length > 0 && drop.position) {
    landingGroup = checkGroupCap() ? targetPane.api.addGroup({ direction: positionToDirection(drop.position) }) : targetPane.api.activeGroup
    direction = 'within'
  } else if (drop?.group && targetPane.api.groups.includes(drop.group)) {
    if (direction !== 'within' && !checkGroupCap()) direction = 'within'
    landingGroup = drop.group
  } else {
    landingGroup = targetPane.api.activeGroup
    direction = 'within'
  }
  const firstId = valid[0]
  const firstDoc = options.getDocument(firstId)!
  const firstPosition = landingGroup
    ? { referenceGroup: landingGroup, direction, ...drop?.index !== undefined ? { index: drop.index } : {} }
    : undefined
  const firstPanel = targetPane.api.addPanel({ ...addOptions(firstId, firstDoc.name), ...firstPosition ? { position: firstPosition } : {}, inactive: firstId !== activeId })
  options.guard(firstPanel)
  const groupForRest = firstPanel.group
  for (const docId of valid.slice(1)) {
    const doc = options.getDocument(docId)!
    const panel = targetPane.api.addPanel({ ...addOptions(docId, doc.name), position: { referenceGroup: groupForRest, direction: 'within' }, inactive: docId !== activeId })
    options.guard(panel)
  }
  if (activeId && targetPane.api.getPanel(activeId)) targetPane.api.getPanel(activeId)?.api.setActive()
  else firstPanel.api.setActive()
}

/** Hydrates a newly mounted OS popout pane's Dockview layout and panels from `record.pendingInit`. */
export function hydratePendingPopoutPane(options: {
  readonly api: DockviewApi
  readonly windowId: string
  readonly init: NonNullable<import('./tab-document-host').EditorPopoutRecord['pendingInit']>
  readonly documents: readonly { readonly id: string; readonly name: string }[]
  readonly ownerOf: (id: string) => string | undefined
  readonly addPanel: (id: string, name: string, inactive: boolean) => void
  readonly guard: (panel: import('dockview-react').IDockviewPanel) => void
  readonly setRestoring: (value: boolean) => void
}): void {
  const { api, windowId, init } = options
  const byId = new Map(options.documents.map(doc => [doc.id, doc]))
  options.setRestoring(!!init.layout)
  try {
    if (init.layout) {
      try {
        api.fromJSON(init.layout, { reuseExistingPanels: true })
        for (const panel of api.panels) options.guard(panel)
      } catch {
        for (const docId of init.documents) {
          const doc = byId.get(docId)
          if (!doc || options.ownerOf(docId) !== windowId || api.getPanel(docId)) continue
          options.addPanel(docId, doc.name, docId !== init.active)
        }
      }
    }
    options.setRestoring(false)
    for (const docId of init.documents) {
      const doc = byId.get(docId)
      if (!doc || options.ownerOf(docId) !== windowId || api.getPanel(docId)) continue
      options.addPanel(docId, doc.name, docId !== init.active)
    }
    for (const panel of [...api.panels]) {
      if (!byId.has(panel.id) || options.ownerOf(panel.id) !== windowId) api.removePanel(panel)
    }
    if (init.active && api.getPanel(init.active)) api.getPanel(init.active)?.api.setActive()
  } finally {
    options.setRestoring(false)
  }
}
