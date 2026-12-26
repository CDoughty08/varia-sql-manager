import type { editor } from 'monaco-editor'
import type { Disposable } from '../core/types'

/** Closes Monaco's hover, with one it waits to show and its provider request: `editor.action.hideHover` leaves a waiting one. */
export function hideContentHover(instance: Pick<editor.ICodeEditor, 'getContribution'>): void {
  const controller = instance.getContribution<Disposable & { _cancelScheduler?(): void, hideContentHover?(): void }>('editor.contrib.contentHover')
  controller?._cancelScheduler?.()
  controller?.hideContentHover?.()
}
