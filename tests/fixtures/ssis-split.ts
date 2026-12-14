import { vi } from 'vitest'
import type { workbenchFixture } from './workbench'

/** Every open document is the selected tab of a separate, visible group. */
export function showInSeparateGroups({ documents, editorGroups }: ReturnType<typeof workbenchFixture>) {
  vi.spyOn(editorGroups, 'getSnapshot').mockImplementation(() => ({
    activeGroup: documents.getSnapshot().activeId ?? '',
    groups: documents.getSnapshot().documents.map(({ id }) => ({ id, active: id, documents: [id] }))
  }))
}
