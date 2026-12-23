import { StandaloneServices } from 'monaco-editor/editor/standalone/browser/standaloneServices.js'
import { IStandaloneThemeService } from 'monaco-editor/editor/standalone/common/standaloneTheme.js'

/**
 * Writes Monaco's icon rules (every codicon's glyph) into the page. Monaco does so itself only with its first editor, so a
 * workbench that starts on a document without one (a restored job) would draw no icon until a query tab is opened.
 */
export function drawMonacoIcons(): void {
  StandaloneServices.get(IStandaloneThemeService).registerEditorContainer(document.body)
}
