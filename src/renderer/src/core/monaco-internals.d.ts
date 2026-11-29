// Monaco modules the public API does not export. Only src/renderer/src/core/input-mode.ts imports them, and
// tests/editor-status.test.ts checks their shape, so an upgrade that changes them fails a test rather than the editor.
declare module 'monaco-editor/editor/common/inputMode.js' {
  /** Insert or overtype: one mode for every editor, which the cursor reads as it types. */
  export const InputMode: unknown
}

declare module 'monaco-editor/base/browser/window.js' {
  export function ensureCodeWindow(targetWindow: Window, fallbackWindowId: number): void
  export const mainWindow: Window
}

declare module 'monaco-editor/base/browser/dom.js' {
  export function registerWindow(targetWindow: Window): { dispose(): void }
}
