import * as monacoDom from 'monaco-editor/base/browser/dom.js'
import { ensureCodeWindow } from 'monaco-editor/base/browser/window.js'
import type { Disposable } from './types'

let nextWindowId = 2

/**
 * Registers a popout `Window` with Monaco's multi-window registry (`dom.js`) so global stylesheets, active-document
 * focus checks, and overlay widgets operate across windows. Safe no-op in unpatched Vitest runs.
 */
export function registerMonacoWindow(target: Window): Disposable {
  const registerWindow = (monacoDom as { registerWindow?: (window: Window) => Disposable }).registerWindow
  if (typeof window === 'undefined' || typeof registerWindow !== 'function' || !target || target === window || target.closed || typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function' || typeof target.document?.hasFocus !== 'function') {
    return { dispose: () => {} }
  }
  const existing = (target as { vscodeWindowId?: unknown }).vscodeWindowId
  ensureCodeWindow(target, typeof existing === 'number' ? existing : nextWindowId++)
  return registerWindow(target)
}
