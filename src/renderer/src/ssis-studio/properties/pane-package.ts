import { useServiceSelector, useWorkbench } from '../../core/WorkbenchContext'
import type { EditorGroupSnapshot } from '../../services/editor-groups'
import type { SsisDocument } from '../ssis-document-types'

/** Where the package a pane describes is, seen from the pane's own window. */
export type PanePackagePlace = 'front' | 'behind' | 'otherWindow'

/**
 * Properties and Column Lineage follow the last selection in any window, and Package Variables stays with the last package
 * whatever comes to the front, so what they show can belong to a package that is not the document in front beside them. A pane in a window of its own has no document beside it, so it always names its package.
 */
export function panePackagePlace(
  packageId: string,
  documents: readonly Pick<SsisDocument, 'id' | 'packageId'>[],
  { groups, activeGroup }: EditorGroupSnapshot,
  paneInOwnWindow: boolean
): PanePackagePlace {
  if (paneInOwnWindow) return 'behind'
  const isOf = (id: string | undefined) => documents.some(doc => doc.id === id && doc.packageId === packageId)
  const beside = groups.filter(group => !group.windowId)
  const front = beside.find(group => group.id === activeGroup) ?? beside.find(group => group.activeInWindow) ?? beside[0]
  if (isOf(front?.active)) return 'front'
  const opened = groups.filter(group => group.documents.some(isOf))
  return opened.length > 0 && opened.every(group => group.windowId) ? 'otherWindow' : 'behind'
}

export function usePanePackagePlace(pane: 'properties' | 'columnLineage' | 'variables', packageId: string | undefined): PanePackagePlace {
  const { ssisDocuments, ssisEditorGroups, ssisPanes } = useWorkbench()
  const ownWindow = useServiceSelector(ssisPanes, () => ssisPanes.location(pane) === 'window')
  const documents = useServiceSelector(ssisDocuments, s => s.documents)
  return useServiceSelector(ssisEditorGroups, groups => packageId ? panePackagePlace(packageId, documents, groups, ownWindow) : 'front')
}
