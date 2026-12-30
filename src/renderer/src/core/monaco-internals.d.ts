// Monaco internals used by the workbench. Editor status, windows, theme service and keybinding tests check them on upgrades.
declare module 'monaco-editor/editor/standalone/common/themes.js' {
  type Theme = import('monaco-editor/editor/editor.api.js').editor.IStandaloneThemeData
  export const hc_black: Theme
  export const hc_light: Theme
}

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
