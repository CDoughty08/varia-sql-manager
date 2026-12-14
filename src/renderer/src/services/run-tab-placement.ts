import type { ToastInput } from '../core/notifications'
import type { EditorGroupService } from './editor-groups'

interface Placement {
  readonly groups: EditorGroupService | undefined
  readonly sourceId: string
  readonly existingId?: string
  readonly create: () => string
  readonly activate: (id: string) => void
  /** The source still identifies the same run on the same connection. */
  readonly valid: () => boolean
  readonly notify?: (toast: ToastInput) => void
}

/** Open beside moves the run, never the source. A failed placement leaves one ordinary run tab. */
export function placeRunTab({ groups, sourceId, existingId, create, activate, valid, notify }: Placement): string {
  const source = groups?.groupOf(sourceId)
  const id = existingId ?? (groups && source && !source.windowId ? groups.withTargetGroup(source.id, create) : create())
  const fallback = () => notify?.({ severity: 'warning', message: 'Could not open beside the source. The run is still available in its own tab.' })
  if (!groups || !source || source.windowId || id === sourceId) {
    if (existingId) activate(id)
    fallback()
    return id
  }

  const sibling = () => {
    const current = groups.groupOf(sourceId)
    return valid() && current?.id === source.id && !current.hidden && !current.windowId
      && current.documents.includes(id) && (current.active === sourceId || current.active === id)
  }
  // Main-only documents skip OS popouts in EditorGroupService.moveToGroup.
  const opposite = () => {
    const main = groups.groupsInWindow(undefined)
    const index = main.findIndex(group => group.id === source.id)
    const delta = index === main.length - 1 ? -1 : 1
    return { delta, group: main[index + delta] } as const
  }
  const place = () => {
    const run = groups.groupOf(id)
    if (!valid() || !run || run.windowId) return fallback()
    if (run.id !== source.id) {
      if (existingId) {
        activate(id)
        groups.revealDocument(id)
      } else fallback()
      return
    }
    if (!sibling()) return fallback()
    const { group, delta } = opposite()
    const ready = () => {
      const destination = opposite()
      return sibling() && destination.group?.id === group?.id && destination.group?.active === group?.active
        && destination.delta === delta && (group ? groups.canMoveToGroup(id, delta) : groups.canSplit(id))
    }
    const move = () => {
      if (!ready()) return fallback()
      // Dockview would otherwise show the tab adjacent to the moving tab, which may be unrelated.
      if (groups.groupOf(id)?.active === id) activate(sourceId)
      if (!ready()) return fallback()
      try {
        if (group) groups.moveToGroup(id, delta)
        else groups.split(id, 'right')
      } catch { return fallback() }
      const placed = groups.groupOf(id)
      if (!placed || placed.id === source.id || placed.windowId) return fallback()
      activate(id)
      groups.revealDocument(id)
    }
    if (group?.documents.length) {
      notify?.({
        severity: 'info',
        message: 'Show the run beside the source? The current tab in the other group will stay open in the background.',
        actions: [{ label: 'Move beside', run: move }]
      })
    } else move()
  }
  if (groups.groupOf(id)) place()
  else {
    // Dockview can attach the new panel after creation. Stop listening if attachment never happens.
    const timeout = setTimeout(() => { unsubscribe(); fallback() }, 2000)
    const unsubscribe = groups.subscribe(() => {
      if (!groups.groupOf(id) && groups.groupOf(sourceId) && valid()) return
      unsubscribe()
      clearTimeout(timeout)
      queueMicrotask(place)
    })
  }
  return id
}
