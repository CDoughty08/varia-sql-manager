// Temporary PR 1 testMode hook (start.tsx, scripts/popout-smoke.mjs): proves editable Monaco 0.58.0 and multi-group
// <DockviewReact disableFloatingGroups> inside an about:blank popout; replaced by real query popouts in PR 2.
import { createRoot, type Root } from 'react-dom/client'
import { DockviewReact, themeDark, themeLight, type DockviewApi, type IDockviewPanelProps } from 'dockview-react'
import { useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import type { Workbench } from '../core/workbench'
import { WorkbenchProvider } from '../core/WorkbenchContext'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { preparePopoutDocument, type PopoutDocument } from './popout-document'

export interface PopoutTestState {
  readonly groupCount: number
  readonly dockview: { readonly width: number; readonly height: number }
  readonly groups: readonly { readonly id: string; readonly width: number; readonly height: number; readonly sameWindow: boolean }[]
  readonly editorValue: string | undefined
}

export interface PopoutTestHook {
  open(initialText?: string): boolean
  split(): number
  state(): PopoutTestState | undefined
  close(): void
}

function SmokeEditorPanel({ params }: IDockviewPanelProps<{ readonly workbench: Workbench; readonly model: editor.ITextModel }>) {
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const created: QueryEditorInstance = createQueryEditor(params.workbench, el, {
      inEditorPane: false,
      ariaLabel: 'Popout smoke SQL editor'
    })
    created.instance.setModel(params.model)
    return () => {
      created.dispose()
    }
  }, [params.workbench, params.model])
  return <div ref={hostRef} className="editor-host" style={{ width: '100%', height: '100%' }} />
}

function SmokeSecondaryPanel() {
  return <div role="region" aria-label="Secondary popout group" style={{ width: '100%', height: '100%' }}>Secondary</div>
}

const components = {
  smokeEditor: SmokeEditorPanel,
  smokeSecondary: SmokeSecondaryPanel
}

export function popoutTestHook(workbench: Workbench): PopoutTestHook {
  let child: Window | null = null
  let frame: PopoutDocument | undefined
  let attached: { dispose(): void } | undefined
  let reactRoot: Root | undefined
  let api: DockviewApi | undefined
  let model: editor.ITextModel | undefined
  let onPageHide: (() => void) | undefined

  const cleanup = () => {
    const win = child
    const hide = onPageHide
    const root = reactRoot
    const currentModel = model
    const currentAttached = attached
    const currentFrame = frame
    child = null
    onPageHide = undefined
    reactRoot = undefined
    api = undefined
    model = undefined
    attached = undefined
    frame = undefined
    if (win && hide) try { win.removeEventListener('pagehide', hide) } catch {}
    try { root?.unmount() } catch {}
    try { currentModel?.dispose() } catch {}
    try { currentAttached?.dispose() } catch {}
    try { currentFrame?.dispose() } catch {}
    if (win && !win.closed) try { win.close() } catch {}
  }

  return {
    open(initialText = ''): boolean {
      cleanup()
      const availLeft = (window.screen as { availLeft?: number }).availLeft ?? 0
      const availTop = (window.screen as { availTop?: number }).availTop ?? 0
      const width = Math.min(600, Math.max(360, window.screen.availWidth - 160))
      const height = Math.min(400, Math.max(260, window.screen.availHeight - 160))
      const left = Math.round(Math.max(availLeft, Math.min(window.screenX + 40, availLeft + window.screen.availWidth - width - 140)))
      const top = Math.round(Math.max(availTop, Math.min(window.screenY + 40, availTop + window.screen.availHeight - height - 80)))
      child = window.open('about:blank', 'varia-popout-' + crypto.randomUUID(), `left=${left},top=${top},width=${width},height=${height}`)
      if (!child) return false
      try {
        frame = preparePopoutDocument(child, document, 'Popout Multi-Window Smoke')
        attached = workbench.attachWindow(child)
        onPageHide = cleanup
        child.addEventListener('pagehide', onPageHide)
        model = workbench.monaco.editor.createModel(initialText, 'sql')
        const themeType = workbench.theme.getSnapshot().active.type
        const dockTheme = themeType === 'light'
          ? { ...themeLight, name: 'varia-light', className: 'dockview-theme-light varia-dock' }
          : { ...themeDark, name: 'varia-dark', className: 'dockview-theme-dark varia-dock' }
        reactRoot = createRoot(frame.root)
        const currentModel = model
        reactRoot.render(
          <WorkbenchProvider workbench={workbench}>
            <div style={{ flex: 1, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <DockviewReact
                className="dock-workbench"
                theme={dockTheme}
                components={components}
                defaultRenderer="always"
                disableFloatingGroups
                dndStrategy="pointer"
                proportionalLayout={false}
                onReady={event => {
                  api = event.api
                  api.addPanel({
                    id: 'smoke-editor',
                    title: 'SQL Smoke',
                    component: 'smokeEditor',
                    renderer: 'always',
                    params: { workbench, model: currentModel }
                  })
                }}
              />
            </div>
          </WorkbenchProvider>
        )
        return true
      } catch {
        cleanup()
        return false
      }
    },
    split(): number {
      if (!api) return 0
      if (!api.getPanel('smoke-secondary')) {
        api.addPanel({
          id: 'smoke-secondary',
          title: 'Secondary',
          component: 'smokeSecondary',
          renderer: 'always',
          position: { referencePanel: 'smoke-editor', direction: 'right' }
        })
      }
      return api.groups.length
    },
    state(): PopoutTestState | undefined {
      if (!api || !child || child.closed) return undefined
      return {
        groupCount: api.groups.length,
        dockview: { width: api.width, height: api.height },
        groups: api.groups.map(group => ({
          id: group.id,
          width: group.api.width,
          height: group.api.height,
          sameWindow: group.api.getWindow() === child
        })),
        editorValue: model?.getValue()
      }
    },
    close: cleanup
  }
}
