import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, type Plugin } from 'vite'
import {
  patchDockviewMultiWindow,
  patchMonacoDom,
  patchMonacoDomStylesheets,
  patchMonacoEditorService,
  patchMonacoHoverService,
  patchMonacoStandaloneLayoutService,
  patchMonacoStandaloneServices,
  patchedDockviewMultiWindow,
  patchedMonacoMultiWindow
} from '../electron.vite.config'

const monacoFiles = {
  window: 'node_modules/monaco-editor/esm/vs/base/browser/window.js',
  dom: 'node_modules/monaco-editor/esm/vs/base/browser/dom.js',
  domStylesheets: 'node_modules/monaco-editor/esm/vs/base/browser/domStylesheets.js',
  editorService: 'node_modules/monaco-editor/esm/vs/editor/browser/services/abstractCodeEditorService.js',
  standaloneServices: 'node_modules/monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js',
  standaloneLayoutService: 'node_modules/monaco-editor/esm/vs/editor/standalone/browser/standaloneLayoutService.js',
  hoverService: 'node_modules/monaco-editor/esm/vs/platform/hover/browser/hoverService.js'
} as const

const dockviewFile = 'node_modules/dockview-core/dist/package/main.esm.mjs'

function virtualEntry(id: string, code: string): Plugin {
  return {
    name: 'test-virtual-entry',
    resolveId: source => (source === id ? id : null),
    load: source => (source === id ? code : null)
  }
}

async function bundleChunks(plugins: Plugin[], input: string): Promise<string> {
  const built = await build({
    configFile: false,
    logLevel: 'silent',
    plugins,
    build: {
      write: false,
      minify: true,
      rolldownOptions: { input, preserveEntrySignatures: 'strict' }
    }
  })
  return [built]
    .flat()
    .flatMap(result => ('output' in result ? result.output : []))
    .flatMap(chunk => (chunk.type === 'chunk' ? [chunk.code] : []))
    .join('\n')
}

describe('multi-window Vite patches', () => {
  it('patches Monaco 0.58 dom.js to destructure and export registerWindow and fails closed on drift', () => {
    const raw = readFileSync(monacoFiles.dom, 'utf8')
    const patched = patchMonacoDom(raw)
    expect(patched).toContain('getWindowById, registerWindow, onDidRegisterWindow')
    expect(patched).toContain('onWillUnregisterWindow, prepend, registerWindow, ')
    expect(() => patchMonacoDom(raw.replace('onDidRegisterWindow, onWillUnregisterWindow', 'drifted'))).toThrow(/patchMonacoDom\(destructure\)/)
    expect(() => patchMonacoDom(raw.replace('onWillUnregisterWindow, prepend, ', 'drifted'))).toThrow(/patchMonacoDom\(export\)/)
  })

  it('patches Monaco 0.58 domStylesheets.js to tag global styles before append and clone on registerWindow', () => {
    const raw = readFileSync(monacoFiles.domStylesheets, 'utf8')
    const patched = patchMonacoDomStylesheets(raw)
    expect(patched).toContain("import { getWindows, onDidRegisterWindow, sharedMutationObserver } from './dom.js';")
    expect(patched).toContain('onDidRegisterWindow(({ window: targetWindow, disposables }) => {')
    const tagIndex = patched.indexOf("style.dataset.monacoStyle = '1'")
    const appendIndex = patched.indexOf('container.appendChild(style);')
    expect(tagIndex).toBeGreaterThan(-1)
    expect(appendIndex).toBeGreaterThan(tagIndex)
    expect(() => patchMonacoDomStylesheets(raw.replace('getWindows, sharedMutationObserver', 'drifted'))).toThrow(/patchMonacoDomStylesheets\(import\)/)
    expect(() => patchMonacoDomStylesheets(raw.replace('const globalStylesheets = new Map();', 'drifted'))).toThrow(/patchMonacoDomStylesheets\(onDidRegisterWindow\)/)
    expect(() => patchMonacoDomStylesheets(raw.replace('beforeAppend?.(style);', 'drifted'))).toThrow(/patchMonacoDomStylesheets\(tagGlobalStyle\)/)
  })

  it('narrows only the focused-editor scan to the input window and fails closed on drift', () => {
    const raw = readFileSync(monacoFiles.editorService, 'utf8')
    const patched = patchMonacoEditorService(raw)
    expect(patched).toMatch(/getFocusedCodeEditor\(\) \{\s+let editorWithWidgetFocus = null;\s+const editors = variaWindows\.editorsForInput\(this\.listCodeEditors\(\)\);/)
    expect(() => patchMonacoEditorService(raw.replace('const editors = this.listCodeEditors();', 'drifted'))).toThrow(/patchMonacoEditorService\(getFocusedCodeEditor\)/)
  })

  it('patches Monaco 0.58 standaloneServices.js _documentHasFocus() to read getActiveDocument() and fails closed on drift', () => {
    const raw = readFileSync(monacoFiles.standaloneServices, 'utf8')
    const patched = patchMonacoStandaloneServices(raw)
    expect(patched).toContain("import { addDisposableListener, EventType, getActiveDocument } from '../../../base/browser/dom.js';")
    expect(patched).toContain('return getActiveDocument().hasFocus();')
    expect(patched).not.toContain('return mainWindow.document.hasFocus();')
    expect(() => patchMonacoStandaloneServices(raw.replace('addDisposableListener, EventType', 'drifted'))).toThrow(/patchMonacoStandaloneServices\(import\)/)
    expect(() => patchMonacoStandaloneServices(raw.replace('return mainWindow.document.hasFocus();', 'drifted'))).toThrow(/patchMonacoStandaloneServices\(_documentHasFocus\)/)
  })

  it('patches Monaco 0.58 standaloneLayoutService.js getContainer(targetWindow) and fails closed on drift', () => {
    const raw = readFileSync(monacoFiles.standaloneLayoutService, 'utf8')
    const patched = patchMonacoStandaloneLayoutService(raw)
    expect(patched).toContain('getContainer(targetWindow)')
    expect(patched).toContain('ownerDocument?.defaultView === targetWindow')
    expect(patched).not.toContain('    getContainer() {\n        return this.activeContainer;\n    }')
    expect(() => patchMonacoStandaloneLayoutService(raw.replace('return this.activeContainer;', 'drifted'))).toThrow(/patchMonacoStandaloneLayoutService\(getContainer\)/)
  })

  it('patches Monaco 0.58 hoverService.js container to avoid split-pane overflow clipping and fails closed on drift', () => {
    const raw = readFileSync(monacoFiles.hoverService, 'utf8')
    const patched = patchMonacoHoverService(raw)
    expect(patched).toContain("targetElement?.closest?.('[aria-modal=\"true\"]')?.parentElement")
    expect(patched).toContain('getWindow(targetElement).document?.body')
    expect(() => patchMonacoHoverService(raw.replace('this._layoutService.getContainer(getWindow(targetElement))', 'drifted'))).toThrow(/patchMonacoHoverService\(container\)/)
  })

  it('patches Dockview 8.9.0 main.esm.mjs for popout windows and fails closed on every anchor', () => {
    const raw = readFileSync(dockviewFile, 'utf8')
    const patched = patchDockviewMultiWindow(raw)
    expect(patched).toContain('const win = element.ownerDocument?.defaultView ?? window;')
    expect(patched).toContain('const Observer = win.ResizeObserver ?? ResizeObserver;')
    expect(patched).toContain('win.requestAnimationFrame ? win.requestAnimationFrame(fn) : requestAnimationFrame(fn)')
    expect(patched).toContain('win.cancelAnimationFrame ? win.cancelAnimationFrame(id) : cancelAnimationFrame(id)')
    expect(patched).toContain('typeof target.nodeType === "number"')
    expect(patched).toContain('!("pointerId" in event)')
    expect(patched).toContain('(this.element.ownerDocument?.defaultView?.requestAnimationFrame ? this.element.ownerDocument.defaultView : window).requestAnimationFrame(')
    expect(patched).toContain('!!element && element.nodeType === 1')
    expect(patched).toContain('!target || target.nodeType !== 1')
    expect(patched).toContain('event.target.nodeType === 1')
    expect(patched).toContain('const doc = (element === null || element === void 0 ? void 0 : element.ownerDocument) ?? document;')
    expect(patched).toContain('currentElement.parentNode.nodeType === 11')
    expect(patched).toContain('rootNode.nodeType) === 9')
    expect(patched).toContain('e.pointerEvent?.view && e.pointerEvent.view !== this._tabsList.ownerDocument?.defaultView')
    expect(patched).toContain('constructor(root, win = root?.ownerDocument?.defaultView ?? globalThis.window)')
    expect(patched).toContain('this._window = newRoot?.ownerDocument?.defaultView ?? this._window;')
    expect(patched).toContain('new PopupService(this.element, container?.ownerDocument?.defaultView ?? globalThis.window)')
    expect(patched).toContain('this._group?.element?.ownerDocument?.defaultView) ?? globalThis.window')

    const mutations: readonly [string, string][] = [
      ['watchElementResize', 'function watchElementResize(element, cb)'],
      ['isEventWithin', 'target instanceof Node'],
      ['Tab.onDragStart', '!(event instanceof PointerEvent)'],
      ['isOverGroupHeader', 'element instanceof Element'],
      ['popoverZIndexFor', '!(target instanceof HTMLElement)'],
      ['createDismissableLayer.onFocusIn', '!(target instanceof Element)'],
      ['DropTargetAnchorContainer.getElements', 'event.target) instanceof HTMLElement'],
      ['isInDocument', 'currentElement.parentNode instanceof DocumentFragment'],
      ['allTagsNamesInclusiveOfShadowDoms', 'rootNode instanceof Document ? rootNode.documentElement'],
      ['disableTextSelection', 'rootNode instanceof Document ? rootNode : rootNode.ownerDocument'],
      ['Tabs.PointerDragController', 'this._reorder.handlePointerDragEnd(e);'],
      ['PointerDragController.dropped', 'onEnd(dragEvent, dropped);'],
      ['TabReorderController.handlePointerDragMove strip', 'if (!(!!elAtPoint && (this._tabsList.contains(elAtPoint) || '],
      ['TabReorderController.handlePointerDragMove', 'this._pointerInsideTabsList = true;'],
      ['TabReorderController.isPointInsideTabsList', 'return !!el && this._tabsList.contains(el);'],
      ['TabReorderController.handlePointerDragEnd', 'this._animState.sourceIndex !== -1 && this._animState.currentInsertionIndex !== null'],
      ['TabReorderController.handleWrappedDragOver', 'const index = this.computeWrappedInsertionIndex(clientX, clientY);'],
      ['TabReorderController.computeWrappedInsertionIndex', 'const entries = this._wrappedDragEntries();'],
      ['TabReorderController.stripEnd', 'for (const item of items) if (mainPointer < '],
      ['TabReorderController.rowEnd', 'return items[items.length - 1].index + 1;'],
      ['TabReorderController.ownShelfEnd', '\t_wrappedDragEntries() {'],
      ['TabReorderController.updateWrapDropIndicator', 'if (this._tabs[index].value.panel.id === sourceId) return;'],
      ['PopupService.constructor', 'constructor(root, win = globalThis.window)'],
      ['PopupService.updateRoot', 'updateRoot(newRoot) {'],
      ['DockviewComponent.popupService', 'this.popupService = new PopupService(this.element);'],
      ['groupApi.getWindow', 'this.location.type === "popout" ? this.location.getWindow() : globalThis.window']
    ]
    for (const [label, anchor] of mutations) {
      expect(() => patchDockviewMultiWindow(raw.replace(anchor, 'DRIFTED_ANCHOR')), label).toThrow(label)
    }
  })

  it('registers both multi-window plugins in electron.vite.config.ts renderer.plugins', () => {
    const config = readFileSync('electron.vite.config.ts', 'utf8')
    expect(config).toMatch(/renderer:\s*\{\s*plugins:\s*\[[^\]]*patchedMonacoMultiWindow\(\)[^\]]*patchedDockviewMultiWindow\(\)/)
  })

  describe('Vite 8 minified bundle verification (fail-closed)', () => {
    const monacoEntry = [
      `import * as monacoDom from ${JSON.stringify(resolve(monacoFiles.dom))}`,
      `export { ensureCodeWindow } from ${JSON.stringify(resolve(monacoFiles.window))}`,
      `export { createStyleSheet } from ${JSON.stringify(resolve(monacoFiles.domStylesheets))}`,
      `export { AbstractCodeEditorService } from ${JSON.stringify(resolve(monacoFiles.editorService))}`,
      `export { StandaloneServices } from ${JSON.stringify(resolve(monacoFiles.standaloneServices))}`,
      `export { EditorScopedLayoutService } from ${JSON.stringify(resolve(monacoFiles.standaloneLayoutService))}`,
      `export { HoverService } from ${JSON.stringify(resolve(monacoFiles.hoverService))}`,
      'export const useRegisterWindow = () => monacoDom.registerWindow'
    ].join('\n')

    function monacoPluginWithCustomTransform(override: (cleanId: string, code: string) => string | null | undefined): Plugin {
      const base = patchedMonacoMultiWindow()
      return {
        ...base,
        transform(code, id, options) {
          const cleanId = id.split('?')[0].replaceAll('\\', '/')
          const custom = override(cleanId, code)
          if (custom !== undefined) return custom === null ? null : { code: custom, map: null }
          return typeof base.transform === 'function' ? base.transform.call(this, code, id, options) : null
        }
      }
    }

    it('passes generateBundle when patchedMonacoMultiWindow transforms Monaco 0.58 modules', async () => {
      const code = await bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), patchedMonacoMultiWindow()], 'virtual:monaco-multiwindow')
      expect(code).toMatch(/\bregisterWindow\s*:\s*[\w$]+/)
      expect(code).toMatch(/\.dataset\.monacoStyle=["'`]1["'`]/)
      expect(code).toMatch(/\(\{\s*window\s*:\s*([\w$]+)\s*,\s*disposables\s*:\s*([\w$]+)\s*\}\)\s*=>\s*\{\s*if\s*\(\1\s*(?:!==\s*[\w$]+\)|===\s*[\w$]+\)\s*return;)\s*for\s*\(\s*(?:const|let)\s*\[\s*([\w$]+)\s*,\s*([\w$]+)\s*\]\s*of\s+[\w$]+\s*\)\s*\2\.add\([\w$]+\(\3,\s*\4,\s*\1\)\)/)
      expect(code).toMatch(/\.editorsForInput\(this\.listCodeEditors\(\)\)/)
      expect(code).toMatch(/_documentHasFocus\(\)\{return\s+[\w$]+\(\)\.hasFocus\(\)\}/)
      expect(code).toMatch(/getContainer\(([\w$]+)\)\{if\(!\1\)return\s+this\.activeContainer;/)
      expect(code).toMatch(/\.closest\?\.\(["'`]\[aria-modal="true"\]["'`]\)\?\.parentElement\?\?[\w$]+\([\w$]+\)\.document\?\.body/)
    }, 120_000)

    it('fails closed in generateBundle if Monaco transforms are skipped or Monaco is absent from bundle', async () => {
      const { transform: _, ...checkOnly } = patchedMonacoMultiWindow()
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), checkOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/unpatched Monaco/)
      await expect(bundleChunks([patchedMonacoMultiWindow()], 'src/shared/csp.ts')).rejects.toThrow(/missing patched Monaco multi-window markers/)
    }, 120_000)

    it('fails closed in generateBundle when dom.js alone is skipped (even with ensureCodeWindow present)', async () => {
      const skipDomOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/base/browser/dom.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipDomOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/unpatched Monaco dom\.js/)
    }, 120_000)

    it('fails closed in generateBundle when domStylesheets.js omits onDidRegisterWindow cloning or is skipped', async () => {
      const dropCloneSubscription = monacoPluginWithCustomTransform((cleanId, code) => {
        if (!cleanId.endsWith('/monaco-editor/esm/vs/base/browser/domStylesheets.js')) return undefined
        return code.replace(
          '    beforeAppend?.(style);\n    container.appendChild(style);',
          [
            '    beforeAppend?.(style);',
            '    if (container === mainWindow.document.head) {',
            "        style.dataset.monacoStyle = '1';",
            '    }',
            '    container.appendChild(style);'
          ].join('\n')
        )
      })
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), dropCloneSubscription], 'virtual:monaco-multiwindow')).rejects.toThrow(/onDidRegisterWindow stylesheet cloning in domStylesheets\.js/)

      const skipDomStylesheetsOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/base/browser/domStylesheets.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipDomStylesheetsOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/data-monaco-style="1" tagging in domStylesheets\.js/)
    }, 120_000)

    it('fails closed in generateBundle when standaloneServices.js or standaloneLayoutService.js alone is skipped', async () => {
      const skipEditorsOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/editor/browser/services/abstractCodeEditorService.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipEditorsOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/input-window routing in getFocusedCodeEditor/)

      const skipServicesOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipServicesOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/StandaloneKeybindingService\._documentHasFocus/)

      const skipLayoutOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/editor/standalone/browser/standaloneLayoutService.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipLayoutOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/StandaloneLayoutService\.getContainer/)

      const skipHoverOnly = monacoPluginWithCustomTransform(cleanId => (cleanId.endsWith('/monaco-editor/esm/vs/platform/hover/browser/hoverService.js') ? null : undefined))
      await expect(bundleChunks([virtualEntry('virtual:monaco-multiwindow', monacoEntry), skipHoverOnly], 'virtual:monaco-multiwindow')).rejects.toThrow(/viewport-mounted HoverService container in hoverService\.js/)
    }, 120_000)

    it('passes generateBundle when patchedDockviewMultiWindow transforms dockview-core 8.9.0', async () => {
      const code = await bundleChunks([patchedDockviewMultiWindow()], resolve(dockviewFile))
      expect(code).toMatch(/\.ownerDocument\?\.defaultView\?\?window/)
      expect(code).toMatch(/!\(["'`]pointerId["'`]\s*in\s+[\w$]+\)/)
      expect(code).toMatch(/\.pointerEvent\?\.view&&[\w$]+\.pointerEvent\.view!==this\._tabsList\.ownerDocument\?\.defaultView/)
      expect(code).toMatch(/[\w$]+\?\.dropped&&this\._animState/)
      expect(code).toMatch(/getWindow\(\)\{return\(this\.location\.type===["'`]popout["'`]/)
    }, 120_000)

    it('fails closed in generateBundle if Dockview transform is skipped or Dockview is absent from bundle', async () => {
      const { transform: _, ...checkOnly } = patchedDockviewMultiWindow()
      await expect(bundleChunks([checkOnly], resolve(dockviewFile))).rejects.toThrow(/unpatched Dockview/)
      await expect(bundleChunks([patchedDockviewMultiWindow()], 'src/shared/csp.ts')).rejects.toThrow(/missing patched Dockview multi-window markers/)
    }, 120_000)
  })
})
