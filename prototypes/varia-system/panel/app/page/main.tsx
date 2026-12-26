import { createRoot } from 'react-dom/client'
import * as monaco from 'monaco-editor/editor/editor.api.js'
// Every language the editor knows. Which one a box uses stands in the description.
import 'monaco-editor/basic-languages/monaco.contribution.js'
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js'
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js'
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard.js'
import 'monaco-editor/features/codicon/register.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import '../../../../../src/renderer/src/styles.css'
import './panel.css'
import { toMonacoTheme } from '../../../../../src/shared/theme/monaco'
import { colorKeys, cssVariable } from '../../../../../src/shared/theme/registry'
import { resolveBuiltin } from '../../../../../src/shared/theme/resolve'
import Panel from './panel/Panel'

self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

const dark = matchMedia('(prefers-color-scheme: dark)')
const paint = () => {
  const theme = resolveBuiltin(dark.matches ? 'dark' : 'light'), page = document.documentElement
  for (const key of colorKeys) page.style.setProperty(cssVariable(key), theme.colors[key])
  page.style.colorScheme = theme.type
  page.dataset.themeType = theme.type
  monaco.editor.defineTheme('varia', toMonacoTheme(theme))
  monaco.editor.setTheme('varia')
}
paint()
// The editor writes the rules of the icon font only once it is used, and most panels open without a code box.
void monaco.editor.colorizeElement(document.createElement('pre'), { mimeType: 'text/plain', theme: 'varia' })
dark.addEventListener('change', paint)

const { step, saved, context } = await window.panel.open()
document.title = step.name
createRoot(document.getElementById('root')!).render(<Panel step={step} saved={saved} context={context} />)
