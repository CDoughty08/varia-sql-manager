// Monaco modules the public API does not export. Only input-mode.ts and monaco-icons.ts in this folder import them, and
// tests/editor-status.test.ts (the input mode) and tests/monaco-keybindings.test.ts (the icon modules) check their shape, so an upgrade
// that changes them fails a test rather than the editor.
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
declare module 'monaco-editor/editor/standalone/browser/standaloneServices.js' {
  export const StandaloneServices: { get<T>(id: { readonly service?: T }): T }
}
declare module 'monaco-editor/editor/standalone/common/standaloneTheme.js' {
  export const IStandaloneThemeService: { readonly service?: { registerEditorContainer(node: HTMLElement): { dispose(): void } } }
}
