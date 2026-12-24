import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { developmentCheckout } from './src/main/development-profile'
import { contentSecurityPolicy } from './src/shared/csp'

/** Production pages carry main's policy themselves, first in <head>, before any script; the dev server's page cannot. */
export const cspMeta: Plugin = {
  name: 'varia-csp-meta',
  apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy() }, injectTo: 'head-prepend' }]
}

const vendoredDomPurify = /\/monaco-editor\/esm\/vs\/base\/browser\/dompurify\/dompurify\.js$/
// DOMPurify's own statement of its version, as written, bundled or minified (Vite 8's minifier quotes it with backticks).
const domPurifyVersion = /\.version\s*=\s*["'`](\d+\.\d+\.\d+)["'`][,;]\s*[\w$]+\.removed\s*=\s*\[\]/g

/** The versions of every DOMPurify copy in `code`. */
export const domPurifyVersions = (code: string) => [...code.matchAll(domPurifyVersion)].map(match => match[1])

function replaceExact(code: string, target: string, replacement: string, label: string, expected = 1): string {
  const parts = code.split(target)
  const count = parts.length - 1
  if (count !== expected) {
    throw new Error(`${label}: expected ${expected} occurrence(s) of anchor, found ${count}.`)
  }
  return parts.join(replacement)
}

/**
 * Patches Monaco 0.58 `base/browser/dom.js` to destructure and export `registerWindow` from its multi-window registry.
 */
export function patchMonacoDom(code: string): string {
  let next = replaceExact(
    code,
    'const { getWindow, getDocument, getWindows, getWindowsCount, getWindowId, getWindowById, onDidRegisterWindow, onWillUnregisterWindow, onDidUnregisterWindow } = (function () {',
    'const { getWindow, getDocument, getWindows, getWindowsCount, getWindowId, getWindowById, registerWindow, onDidRegisterWindow, onWillUnregisterWindow, onDidUnregisterWindow } = (function () {',
    'patchMonacoDom(destructure)'
  )
  next = replaceExact(
    next,
    ', onDidRegisterWindow, onDidUnregisterWindow, onWillUnregisterWindow, prepend, ',
    ', onDidRegisterWindow, onDidUnregisterWindow, onWillUnregisterWindow, prepend, registerWindow, ',
    'patchMonacoDom(export)'
  )
  return next
}

/**
 * Patches Monaco 0.58 `base/browser/domStylesheets.js` to tag global `<style>` sheets (`data-monaco-style="1"`) before
 * appending to `<head>` and to clone pre-existing `globalStylesheets` whenever a popout window registers.
 */
export function patchMonacoDomStylesheets(code: string): string {
  let next = replaceExact(
    code,
    "import { getWindows, sharedMutationObserver } from './dom.js';",
    "import { getWindows, onDidRegisterWindow, sharedMutationObserver } from './dom.js';",
    'patchMonacoDomStylesheets(import)'
  )
  next = replaceExact(
    next,
    'const globalStylesheets = new Map();',
    [
      'const globalStylesheets = new Map();',
      'onDidRegisterWindow(({ window: targetWindow, disposables }) => {',
      '    if (targetWindow === mainWindow) {',
      '        return;',
      '    }',
      '    for (const [style, globalStylesheetClones] of globalStylesheets) {',
      '        disposables.add(cloneGlobalStyleSheet(style, globalStylesheetClones, targetWindow));',
      '    }',
      '});'
    ].join('\n'),
    'patchMonacoDomStylesheets(onDidRegisterWindow)'
  )
  next = replaceExact(
    next,
    '    beforeAppend?.(style);\n    container.appendChild(style);',
    [
      '    beforeAppend?.(style);',
      '    if (container === mainWindow.document.head) {',
      "        style.dataset.monacoStyle = '1';",
      '    }',
      '    container.appendChild(style);'
    ].join('\n'),
    'patchMonacoDomStylesheets(tagGlobalStyle)'
  )
  return next
}

/**
 * Monaco scans editors in registration order for typing, selection and other commands. Both windows can report focus
 * at once. Use the workbench’s input owner before that scan, leaving local editor focus, IME and suggestions intact.
 */
export function patchMonacoEditorService(code: string): string {
  const windows = resolve('src/renderer/src/core/windows.ts').replaceAll('\\', '/')
  return `import { windows as variaWindows } from ${JSON.stringify(windows)};\n` + replaceExact(
    code,
    'const editors = this.listCodeEditors();',
    'const editors = variaWindows.editorsForInput(this.listCodeEditors());',
    'patchMonacoEditorService(getFocusedCodeEditor)'
  )
}

/**
 * Patches Monaco 0.58 `editor/standalone/browser/standaloneServices.js` so `StandaloneKeybindingService._documentHasFocus()`
 * checks `getActiveDocument().hasFocus()` instead of `mainWindow.document.hasFocus()` (preserving chords in popouts).
 */
export function patchMonacoStandaloneServices(code: string): string {
  let next = replaceExact(
    code,
    "import { addDisposableListener, EventType } from '../../../base/browser/dom.js';",
    "import { addDisposableListener, EventType, getActiveDocument } from '../../../base/browser/dom.js';",
    'patchMonacoStandaloneServices(import)'
  )
  next = replaceExact(
    next,
    '    _documentHasFocus() {\n        return mainWindow.document.hasFocus();\n    }',
    '    _documentHasFocus() {\n        return getActiveDocument().hasFocus();\n    }',
    'patchMonacoStandaloneServices(_documentHasFocus)'
  )
  return next
}

/**
 * Patches Monaco 0.58 `editor/standalone/browser/standaloneLayoutService.js` so `getContainer(targetWindow)` resolves an
 * editor container belonging to `targetWindow` rather than always returning `this.activeContainer`.
 */
export function patchMonacoStandaloneLayoutService(code: string): string {
  return replaceExact(
    code,
    '    getContainer() {\n        return this.activeContainer;\n    }',
    [
      '    getContainer(targetWindow) {',
      '        if (!targetWindow) {',
      '            return this.activeContainer;',
      '        }',
      '        const activeCodeEditor = this._codeEditorService.getFocusedCodeEditor() ?? this._codeEditorService.getActiveCodeEditor();',
      '        if (activeCodeEditor?.getContainerDomNode()?.ownerDocument?.defaultView === targetWindow) {',
      '            return activeCodeEditor.getContainerDomNode();',
      '        }',
      '        const editors = this._codeEditorService.listCodeEditors();',
      '        const preferred = editors.find(e => !e.isSimpleWidget && e.getContainerDomNode()?.ownerDocument?.defaultView === targetWindow)',
      '            ?? editors.find(e => e.getContainerDomNode()?.ownerDocument?.defaultView === targetWindow);',
      '        return preferred?.getContainerDomNode() ?? targetWindow.document?.body ?? this.activeContainer;',
      '    }'
    ].join('\n'),
    'patchMonacoStandaloneLayoutService(getContainer)'
  )
}

/**
 * Patches Monaco 0.58 `platform/hover/browser/hoverService.js` so workbench tooltips mount in the target element's
 * window body (or enclosing dialog backdrop) instead of the active editor's `.editor-host`, avoiding Dockview
 * split-pane `overflow: hidden` clipping when hovering controls in an inactive or narrow split pane.
 */
export function patchMonacoHoverService(code: string): string {
  return replaceExact(
    code,
    [
      '        if (!options.container) {',
      '            const targetElement = isHTMLElement(options.target) ? options.target : options.target.targetElements[0];',
      '            options.container = this._layoutService.getContainer(getWindow(targetElement));',
      '        }'
    ].join('\n'),
    [
      '        if (!options.container) {',
      '            const targetElement = isHTMLElement(options.target) ? options.target : options.target.targetElements[0];',
      '            options.container = targetElement?.closest?.(\'[aria-modal="true"]\')?.parentElement',
      '                ?? getWindow(targetElement).document?.body',
      '                ?? this._layoutService.getContainer(getWindow(targetElement));',
      '        }'
    ].join('\n'),
    'patchMonacoHoverService(container)'
  )
}

/**
 * Patches Dockview 8.9.0 `main.esm.mjs` for same-renderer `about:blank` popouts: element-window resize observers and
 * animation frames, cross-realm DOM/event checks (including `isInDocument`, `allTagsNamesInclusiveOfShadowDoms`, and
 * `disableTextSelection`), per-window `Tabs` pointer-drag filtering, `PopupService` window tracking, and `groupApi.getWindow()`.
 * Also lets a tab drop on the empty part of a wrapped strip and on the actions beside it.
 */
export function patchDockviewMultiWindow(code: string): string {
  let next = replaceExact(
    code,
    [
      'function watchElementResize(element, cb) {',
      '\tconst pendingFrames = /* @__PURE__ */ new Set();',
      '\tconst observer = new ResizeObserver((entires) => {',
      '\t\t/**',
      '\t\t* Fast browser window resize produces Error: ResizeObserver loop limit exceeded.',
      "\t\t* The error isn't visible in browser console, doesn't affect functionality, but degrades performance.",
      '\t\t* See https://stackoverflow.com/questions/49384120/resizeobserver-loop-limit-exceeded/58701523#58701523',
      '\t\t*/',
      '\t\tlet ran = false;',
      '\t\tlet frame;',
      '\t\tframe = requestAnimationFrame(() => {',
      '\t\t\tran = true;',
      '\t\t\tif (frame !== void 0) pendingFrames.delete(frame);',
      '\t\t\tconst firstEntry = entires[0];',
      '\t\t\tcb(firstEntry);',
      '\t\t});',
      '\t\tif (!ran) pendingFrames.add(frame);',
      '\t});',
      '\tobserver.observe(element);',
      '\treturn { dispose: () => {',
      '\t\tobserver.unobserve(element);',
      '\t\tobserver.disconnect();',
      '\t\tfor (const frame of pendingFrames) cancelAnimationFrame(frame);',
      '\t\tpendingFrames.clear();',
      '\t} };',
      '}'
    ].join('\n'),
    [
      'function watchElementResize(element, cb) {',
      '\tconst win = element.ownerDocument?.defaultView ?? window;',
      '\tconst Observer = win.ResizeObserver ?? ResizeObserver;',
      '\tconst raf = (fn) => (win.requestAnimationFrame ? win.requestAnimationFrame(fn) : requestAnimationFrame(fn));',
      '\tconst caf = (id) => (win.cancelAnimationFrame ? win.cancelAnimationFrame(id) : cancelAnimationFrame(id));',
      '\tconst pendingFrames = /* @__PURE__ */ new Set();',
      '\tconst observer = new Observer((entires) => {',
      '\t\tlet ran = false;',
      '\t\tlet frame;',
      '\t\tframe = raf(() => {',
      '\t\t\tran = true;',
      '\t\t\tif (frame !== void 0) pendingFrames.delete(frame);',
      '\t\t\tconst firstEntry = entires[0];',
      '\t\t\tcb(firstEntry);',
      '\t\t});',
      '\t\tif (!ran) pendingFrames.add(frame);',
      '\t});',
      '\tobserver.observe(element);',
      '\treturn { dispose: () => {',
      '\t\tobserver.unobserve(element);',
      '\t\tobserver.disconnect();',
      '\t\tfor (const frame of pendingFrames) caf(frame);',
      '\t\tpendingFrames.clear();',
      '\t} };',
      '}'
    ].join('\n'),
    'patchDockviewMultiWindow(watchElementResize)'
  )
  next = replaceExact(
    next,
    'return target instanceof Node && elements.some((el) => el.contains(target));',
    'return !!target && typeof target.nodeType === "number" && elements.some((el) => el.contains(target));',
    'patchDockviewMultiWindow(isEventWithin)'
  )
  next = replaceExact(
    next,
    'if (!event.defaultPrevented && !(event instanceof PointerEvent) && ((_this$accessor$option2 = this.accessor.options.theme) === null || _this$accessor$option2 === void 0 ? void 0 : _this$accessor$option2.tabAnimation) === "smooth") requestAnimationFrame(() => {',
    'if (!event.defaultPrevented && !("pointerId" in event) && ((_this$accessor$option2 = this.accessor.options.theme) === null || _this$accessor$option2 === void 0 ? void 0 : _this$accessor$option2.tabAnimation) === "smooth") (this.element.ownerDocument?.defaultView?.requestAnimationFrame ? this.element.ownerDocument.defaultView : window).requestAnimationFrame(() => {',
    'patchDockviewMultiWindow(Tab.onDragStart)'
  )
  next = replaceExact(
    next,
    'return element instanceof Element && element.closest(GROUP_HEADER_SELECTOR) !== null;',
    'return !!element && element.nodeType === 1 && element.closest(GROUP_HEADER_SELECTOR) !== null;',
    'patchDockviewMultiWindow(isOverGroupHeader)'
  )
  next = replaceExact(
    next,
    'if (!(target instanceof HTMLElement)) return;',
    'if (!target || target.nodeType !== 1) return;',
    'patchDockviewMultiWindow(popoverZIndexFor)'
  )
  next = replaceExact(
    next,
    'if (!(target instanceof Element)) return;',
    'if (!target || target.nodeType !== 1) return;',
    'patchDockviewMultiWindow(createDismissableLayer.onFocusIn)'
  )
  next = replaceExact(
    next,
    'if ((event === null || event === void 0 ? void 0 : event.target) instanceof HTMLElement) {',
    'if ((event === null || event === void 0 ? void 0 : event.target) && event.target.nodeType === 1) {',
    'patchDockviewMultiWindow(DropTargetAnchorContainer.getElements)'
  )
  next = replaceExact(
    next,
    [
      'function isInDocument(element) {',
      '\tlet currentElement = element;',
      '\twhile (currentElement === null || currentElement === void 0 ? void 0 : currentElement.parentNode) if (currentElement.parentNode === document) return true;',
      '\telse if (currentElement.parentNode instanceof DocumentFragment) currentElement = currentElement.parentNode.host;',
      '\telse currentElement = currentElement.parentNode;',
      '\treturn false;',
      '}'
    ].join('\n'),
    [
      'function isInDocument(element) {',
      '\tconst doc = (element === null || element === void 0 ? void 0 : element.ownerDocument) ?? document;',
      '\tlet currentElement = element;',
      '\twhile (currentElement === null || currentElement === void 0 ? void 0 : currentElement.parentNode) if (currentElement.parentNode === doc || currentElement.parentNode === document) return true;',
      '\telse if (currentElement.parentNode.nodeType === 11) currentElement = currentElement.parentNode.host;',
      '\telse currentElement = currentElement.parentNode;',
      '\treturn false;',
      '}'
    ].join('\n'),
    'patchDockviewMultiWindow(isInDocument)'
  )
  next = replaceExact(
    next,
    'findIframesInNode(rootNode instanceof Document ? rootNode.documentElement : rootNode);',
    'findIframesInNode((rootNode === null || rootNode === void 0 ? void 0 : rootNode.nodeType) === 9 ? rootNode.documentElement : rootNode);',
    'patchDockviewMultiWindow(allTagsNamesInclusiveOfShadowDoms)'
  )
  next = replaceExact(
    next,
    'const doc = rootNode instanceof Document ? rootNode : rootNode.ownerDocument;',
    'const doc = (rootNode === null || rootNode === void 0 ? void 0 : rootNode.nodeType) === 9 ? rootNode : rootNode.ownerDocument;',
    'patchDockviewMultiWindow(disableTextSelection)'
  )
  next = replaceExact(
    next,
    [
      'PointerDragController.getInstance().onDragEnd((e) => {',
      '\t\t\tthis._reorder.handlePointerDragEnd(e);',
      '\t\t}), PointerDragController.getInstance().onDragMove((e) => {',
      '\t\t\tthis._reorder.handlePointerDragMove(e.clientX, e.clientY);',
      '\t\t}), addDisposableListener(this.element, "pointerdown", (event) => {'
    ].join('\n'),
    [
      'PointerDragController.getInstance().onDragEnd((e) => {',
      '\t\t\tif (e.pointerEvent?.view && e.pointerEvent.view !== this._tabsList.ownerDocument?.defaultView) return;',
      '\t\t\tthis._reorder.handlePointerDragEnd(e);',
      '\t\t}), PointerDragController.getInstance().onDragMove((e) => {',
      '\t\t\tif (e.pointerEvent?.view && e.pointerEvent.view !== this._tabsList.ownerDocument?.defaultView) return;',
      '\t\t\tthis._reorder.handlePointerDragMove(e.clientX, e.clientY);',
      '\t\t}), addDisposableListener(this.element, "pointerdown", (event) => {'
    ].join('\n'),
    'patchDockviewMultiWindow(Tabs.PointerDragController)'
  )
  // A tab dropped on the empty part of a wrapped strip (Varia's tab shelves), or on the count and buttons after it, lands last
  // in its own shelf there, pinned or not, whichever row is under the pointer. Dockview only commits drags that began in the strip, and never starts tracking
  // those in a wrapped one.
  next = replaceExact(
    next,
    [
      '\t\t\tthis._teardown();',
      '\t\t\tthis._dataDisposable = void 0;',
      '\t\t\tsetTimeout(() => dataDisposable === null || dataDisposable === void 0 ? void 0 : dataDisposable.dispose(), 0);',
      '\t\t\tonEnd === null || onEnd === void 0 || onEnd(dragEvent, dropped);',
      '\t\t\tthis._onDragEnd.fire(dragEvent);'
    ].join('\n'),
    [
      '\t\t\tthis._teardown();',
      '\t\t\tthis._dataDisposable = void 0;',
      '\t\t\tsetTimeout(() => dataDisposable === null || dataDisposable === void 0 ? void 0 : dataDisposable.dispose(), 0);',
      '\t\t\tonEnd === null || onEnd === void 0 || onEnd(dragEvent, dropped);',
      '\t\t\tdragEvent.dropped = dropped;',
      '\t\t\tthis._onDragEnd.fire(dragEvent);'
    ].join('\n'),
    'patchDockviewMultiWindow(PointerDragController.dropped)'
  )
  next = replaceExact(
    next,
    'if (!(!!elAtPoint && (this._tabsList.contains(elAtPoint) || ',
    'if (!(!!elAtPoint && (this._isInStrip(elAtPoint) || ',
    'patchDockviewMultiWindow(TabReorderController.handlePointerDragMove strip)'
  )
  next = replaceExact(
    next,
    '\t\treturn !!el && this._tabsList.contains(el);\n\t}',
    [
      '\t\treturn !!el && this._isInStrip(el);',
      '\t}',
      '\t_isInStrip(el) {',
      '\t\treturn (this._wrapMode && this._tabsList.parentElement || this._tabsList).contains(el);',
      '\t}'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.isPointInsideTabsList)'
  )
  next = replaceExact(
    next,
    [
      '\t\tthis._pointerInsideTabsList = true;',
      '\t\tthis.processDragOver(clientX, clientY);',
      '\t}'
    ].join('\n'),
    [
      '\t\tthis._pointerInsideTabsList = true;',
      '\t\tif (this._wrapMode) this._trackOwnTabOverSpace(!elAtPoint.closest(".dv-tab"));',
      '\t\tthis.processDragOver(clientX, clientY);',
      '\t}',
      '\t_trackOwnTabOverSpace(overSpace) {',
      '\t\tconst data = getPanelData();',
      '\t\tif (!data || !data.panelId || data.tabGroupId || data.viewId !== this.accessor.id || data.groupId !== this.group.id) return;',
      '\t\tif (!overSpace) {',
      '\t\t\tthis.clearWrapDropIndicator();',
      '\t\t\tthis._animState = null;',
      '\t\t} else if (!this._animState) {',
      '\t\t\tthis._animState = this._makeTabDragAnimState(data, this.getAverageTabSize());',
      '\t\t\tthis._animState.sourceIndex = this._tabs.findIndex((tab) => tab.value.panel.id === data.panelId);',
      '\t\t}',
      '\t}'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.handlePointerDragMove)'
  )
  next = replaceExact(
    next,
    'if (e && this._animState && this._animState.sourceIndex !== -1 && this._animState.currentInsertionIndex !== null && this.isPointInsideTabsList(e.clientX, e.clientY)) {',
    'if (e?.dropped && this._animState && (this._wrapMode ? getPanelData()?.viewId === this.accessor.id : this._animState.sourceIndex !== -1) && this._animState.currentInsertionIndex !== null && this.isPointInsideTabsList(e.clientX, e.clientY)) {',
    'patchDockviewMultiWindow(TabReorderController.handlePointerDragEnd)'
  )
  next = replaceExact(
    next,
    [
      '\t\tconst index = this.computeWrappedInsertionIndex(clientX, clientY);',
      '\t\tif (index === this._animState.currentInsertionIndex && this._animState.targetTabGroupId === null) return;'
    ].join('\n'),
    [
      '\t\tconst shownEnd = this._wrapRowEnd;',
      '\t\tconst index = this.computeWrappedInsertionIndex(clientX, clientY);',
      '\t\tif (index === this._animState.currentInsertionIndex && this._wrapRowEnd === shownEnd && this._animState.targetTabGroupId === null) return;'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.handleWrappedDragOver)'
  )
  next = replaceExact(
    next,
    [
      '\t\tconst isVertical = this._direction === "vertical";',
      '\t\tconst entries = this._wrappedDragEntries();'
    ].join('\n'),
    [
      '\t\tthis._wrapRowEnd = void 0;',
      '\t\tconst shelfEnd = getHitTestRoot(this._tabsList).elementFromPoint(clientX, clientY)?.closest(".dv-tab") ? void 0 : this._ownShelfEnd();',
      '\t\tif (shelfEnd !== void 0) return shelfEnd;',
      '\t\tconst isVertical = this._direction === "vertical";',
      '\t\tconst entries = this._wrappedDragEntries();'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.computeWrappedInsertionIndex)'
  )
  // The line is on the last of the shelf's tabs in view: the last one may be scrolled out, or in a list of the rest.
  next = replaceExact(
    next,
    '\t_wrappedDragEntries() {',
    [
      '\t_ownShelfEnd() {',
      '\t\tconst id = getPanelData()?.panelId, source = id && this.accessor.element.querySelector(`.dv-tab[data-tab-panel-id="${CSS.escape(id)}"]`);',
      '\t\tconst shelf = source ? source.dataset.tabShelf : void 0;',
      '\t\tif (!shelf) return void 0;',
      '\t\tconst own = this._tabs.map((tab, index) => ({ index, element: tab.value.element })).filter((tab) => tab.element.dataset.tabShelf === shelf);',
      '\t\tconst others = own.filter((tab) => tab.element !== source), end = others.length ? others : own;',
      '\t\tif (!end.length) return shelf === "pinned" ? 0 : this._tabs.length;',
      '\t\tconst view = this._tabsList.getBoundingClientRect();',
      '\t\tconst shown = end.filter((tab) => {',
      '\t\t\tconst rect = tab.element.getBoundingClientRect(), middle = rect.top + rect.height / 2;',
      '\t\t\treturn rect.right > view.left && rect.right <= view.right + 1 && middle > view.top && middle < view.bottom;',
      '\t\t});',
      '\t\tthis._wrapRowEnd = (shown.at(-1) ?? end.at(-1)).element;',
      '\t\treturn end.at(-1).index + 1;',
      '\t}',
      '\t_wrappedDragEntries() {'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.ownShelfEnd)'
  )
  // Before a tab scrolled out past the strip's end is after the last one in view, where the line can be seen.
  next = replaceExact(
    next,
    '\t\tfor (const item of items) if (mainPointer < mainStart(item.rect) + mainSize(item.rect) / 2) return item.index;',
    [
      '\t\tconst stripEnd = mainStart(this._tabsList.getBoundingClientRect()) + mainSize(this._tabsList.getBoundingClientRect());',
      '\t\tfor (const [at, item] of items.entries()) if (mainStart(item.rect) >= stripEnd - 1 || mainPointer < mainStart(item.rect) + mainSize(item.rect) / 2) {',
      '\t\t\tif (at > 0 && mainStart(item.rect) >= stripEnd - 1) this._wrapRowEnd = this._tabs[items[at - 1].index].value.element;',
      '\t\t\treturn item.index;',
      '\t\t}'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.stripEnd)'
  )
  next = replaceExact(
    next,
    '\t\treturn items[items.length - 1].index + 1;',
    '\t\tthis._wrapRowEnd = this._tabs[items[items.length - 1].index].value.element;\n\t\treturn items[items.length - 1].index + 1;',
    'patchDockviewMultiWindow(TabReorderController.rowEnd)'
  )
  next = replaceExact(
    next,
    [
      '\t\tif (index < count) {',
      '\t\t\tconst el = this._tabs[index].value.element;',
      '\t\t\tif (this._tabs[index].value.panel.id === sourceId) return;'
    ].join('\n'),
    [
      '\t\tif (this._wrapRowEnd) {',
      '\t\t\tif (this._tabs[index]?.value.panel.id === sourceId) return;',
      '\t\t\tthis._wrapIndicatorEl = this._wrapRowEnd;',
      '\t\t\tthis._wrapIndicatorEl.classList.add("dv-tab--reorder-after");',
      '\t\t} else if (index < count) {',
      '\t\t\tconst el = this._tabs[index].value.element;',
      '\t\t\tif (this._tabs[index].value.panel.id === sourceId) return;'
    ].join('\n'),
    'patchDockviewMultiWindow(TabReorderController.updateWrapDropIndicator)'
  )
  next = replaceExact(
    next,
    'constructor(root, win = globalThis.window) {',
    'constructor(root, win = root?.ownerDocument?.defaultView ?? globalThis.window) {',
    'patchDockviewMultiWindow(PopupService.constructor)'
  )
  next = replaceExact(
    next,
    [
      '\tupdateRoot(newRoot) {',
      '\t\tnewRoot.prepend(this._element);',
      '\t\tthis._root = newRoot;',
      '\t}'
    ].join('\n'),
    [
      '\tupdateRoot(newRoot) {',
      '\t\tnewRoot.prepend(this._element);',
      '\t\tthis._root = newRoot;',
      '\t\tthis._window = newRoot?.ownerDocument?.defaultView ?? this._window;',
      '\t}'
    ].join('\n'),
    'patchDockviewMultiWindow(PopupService.updateRoot)'
  )
  next = replaceExact(
    next,
    'this.popupService = new PopupService(this.element);',
    'this.popupService = new PopupService(this.element, container?.ownerDocument?.defaultView ?? globalThis.window);',
    'patchDockviewMultiWindow(DockviewComponent.popupService)'
  )
  next = replaceExact(
    next,
    [
      '\tgetWindow() {',
      '\t\treturn this.location.type === "popout" ? this.location.getWindow() : globalThis.window;',
      '\t}'
    ].join('\n'),
    [
      '\tgetWindow() {',
      '\t\treturn (this.location.type === "popout" ? this.location.getWindow() : this._group?.element?.ownerDocument?.defaultView) ?? globalThis.window;',
      '\t}'
    ].join('\n'),
    'patchDockviewMultiWindow(groupApi.getWindow)'
  )
  return next
}

const monacoMultiWindowTargets: readonly { suffix: string; patch: (code: string) => string }[] = [
  { suffix: '/monaco-editor/esm/vs/base/browser/dom.js', patch: patchMonacoDom },
  { suffix: '/monaco-editor/esm/vs/base/browser/domStylesheets.js', patch: patchMonacoDomStylesheets },
  { suffix: '/monaco-editor/esm/vs/editor/browser/services/abstractCodeEditorService.js', patch: patchMonacoEditorService },
  { suffix: '/monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js', patch: patchMonacoStandaloneServices },
  { suffix: '/monaco-editor/esm/vs/editor/standalone/browser/standaloneLayoutService.js', patch: patchMonacoStandaloneLayoutService },
  { suffix: '/monaco-editor/esm/vs/platform/hover/browser/hoverService.js', patch: patchMonacoHoverService }
]

const dockviewMultiWindowSuffix = '/dockview-core/dist/package/main.esm.mjs'

/**
 * Fail-closed Vite plugin applying Varia's Monaco 0.58 multi-window patches and asserting the minified bundle carries them.
 */
export function patchedMonacoMultiWindow(): Plugin {
  return {
    name: 'varia-patched-monaco-multiwindow',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?')[0].replaceAll('\\', '/')
      const target = monacoMultiWindowTargets.find(entry => cleanId.endsWith(entry.suffix))
      if (!target) return null
      return { code: target.patch(code), map: null }
    },
    generateBundle(_, bundle) {
      const code = Object.values(bundle).flatMap(chunk => chunk.type === 'chunk' ? [chunk.code] : []).join('\n')
      if ((/vscodeWindowId/.test(code) || /\bregisterWindow\([\w$]+\)\{/.test(code)) && !/\bregisterWindow\s*:\s*[\w$]+/.test(code)) {
        this.error('The bundle contains an unpatched Monaco dom.js missing registerWindow export.')
      }
      if (/_documentHasFocus\(\)\{return\s+[\w$]+\.document\.hasFocus\(\)\}/.test(code)) {
        this.error('The bundle contains an unpatched Monaco StandaloneKeybindingService._documentHasFocus() calling mainWindow.document.hasFocus().')
      }
      if (/getContainer\(\)\{return\s+this\.activeContainer\}/.test(code)) {
        this.error('The bundle contains an unpatched Monaco StandaloneLayoutService.getContainer() returning this.activeContainer.')
      }
      const missing: string[] = []
      if (!/\.dataset\.monacoStyle\s*=\s*["'`]1["'`]/.test(code)) missing.push('data-monaco-style="1" tagging in domStylesheets.js')
      if (!/\(\{\s*window\s*:\s*([\w$]+)\s*,\s*disposables\s*:\s*([\w$]+)\s*\}\)\s*=>\s*\{\s*if\s*\(\1\s*(?:!==\s*[\w$]+\)|===\s*[\w$]+\)\s*return;)\s*for\s*\(\s*(?:const|let)\s*\[\s*([\w$]+)\s*,\s*([\w$]+)\s*\]\s*of\s+[\w$]+\s*\)\s*\2\.add\([\w$]+\(\3,\s*\4,\s*\1\)\)/.test(code)) {
        missing.push('onDidRegisterWindow stylesheet cloning in domStylesheets.js')
      }
      if (!/\.editorsForInput\(this\.listCodeEditors\(\)\)/.test(code)) missing.push('input-window routing in getFocusedCodeEditor()')
      if (!/_documentHasFocus\(\)\{return\s+[\w$]+\(\)\.hasFocus\(\)\}/.test(code)) missing.push('getActiveDocument().hasFocus() in _documentHasFocus()')
      if (!/getContainer\(([\w$]+)\)\{if\(!\1\)return\s+this\.activeContainer;[\s\S]*?ownerDocument\?\.defaultView===\1/.test(code)) missing.push('targetWindow-aware StandaloneLayoutService.getContainer(targetWindow)')
      if (!/\.closest\?\.\(["'`]\[aria-modal="true"\]["'`]\)\?\.parentElement\?\?[\w$]+\([\w$]+\)\.document\?\.body/.test(code)) missing.push('viewport-mounted HoverService container in hoverService.js')
      if (!/vscodeWindowId/.test(code) || !/\bregisterWindow\s*:\s*[\w$]+/.test(code) || !/\.addEventListener\(["'`]beforeunload["'`]|EventType\.BEFORE_UNLOAD|["'`]beforeunload["'`]/.test(code)) {
        missing.push('registerWindow window registration in dom.js')
      }
      if (missing.length) {
        this.error(`The bundle is missing patched Monaco multi-window markers (${missing.join('; ')}): verify patchedMonacoMultiWindow() and Vite 8 minified output.`)
      }
    }
  }
}

/**
 * Fail-closed Vite plugin applying Varia's Dockview 8.9.0 multi-window patches and asserting the minified bundle carries them.
 */
export function patchedDockviewMultiWindow(): Plugin {
  return {
    name: 'varia-patched-dockview-multiwindow',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?')[0].replaceAll('\\', '/')
      if (!cleanId.endsWith(dockviewMultiWindowSuffix)) return null
      return { code: patchDockviewMultiWindow(code), map: null }
    },
    generateBundle(_, bundle) {
      const code = Object.values(bundle).flatMap(chunk => chunk.type === 'chunk' ? [chunk.code] : []).join('\n')
      if (/getWindow\(\)\{return\s+this\.location\.type===(?:["'`])popout(?:["'`])\?this\.location\.getWindow\(\):globalThis\.window\}/.test(code)) {
        this.error('The bundle contains an unpatched Dockview groupApi.getWindow() returning globalThis.window.')
      }
      if (/updateRoot\(([\w$]+)\)\{\1\.prepend\(this\._element\),this\._root=\1\}/.test(code)) {
        this.error('The bundle contains an unpatched Dockview PopupService.updateRoot() missing this._window update.')
      }
      if (/onDragEnd\(([\w$]+)=>\{this\._reorder\.handlePointerDragEnd\(\1\)\}\)/.test(code)) {
        this.error('The bundle contains an unpatched Dockview Tabs PointerDragController without window filtering.')
      }
      if (/!\([\w$]+\s+instanceof\s+PointerEvent\)/.test(code)) {
        this.error('The bundle contains an unpatched Dockview instanceof PointerEvent check.')
      }
      if (/\.parentNode\s+instanceof\s+DocumentFragment/.test(code)) {
        this.error('The bundle contains an unpatched Dockview instanceof DocumentFragment check in isInDocument().')
      }
      const missing: string[] = []
      if (!/\.ownerDocument\?\.defaultView\?\?window/.test(code) || !/\.ResizeObserver\?\?ResizeObserver/.test(code)) missing.push('window-scoped watchElementResize')
      if (!/!\(["'`]pointerId["'`]\s*in\s+[\w$]+\)/.test(code)) missing.push('cross-realm pointerId check')
      if (!/\.nodeType===11/.test(code) || !/\.nodeType===9\?[\w$]+\.documentElement:/.test(code)) missing.push('cross-realm isInDocument/Document checks')
      if (!/\.pointerEvent\?\.view&&[\w$]+\.pointerEvent\.view!==this\._tabsList\.ownerDocument\?\.defaultView/.test(code)) missing.push('Tabs PointerDragController view guard')
      if (!/[\w$]+\?\.dropped&&this\._animState/.test(code)) missing.push('tab drops on empty strip space')
      if (!/updateRoot\(([\w$]+)\)\{\1\.prepend\(this\._element\),this\._root=\1,this\._window=/.test(code)) missing.push('PopupService.updateRoot _window update')
      if (!/this\.popupService=new\s+[\w$]+\(this\.element,[\w$]+\?\.ownerDocument\?\.defaultView\?\?globalThis\.window\)/.test(code)) missing.push('DockviewComponent PopupService container window')
      if (!/getWindow\(\)\{return\(this\.location\.type===["'`]popout["'`]\?this\.location\.getWindow\(\):this\._group\?\.element\?\.ownerDocument\?\.defaultView\)\?\?globalThis\.window\}/.test(code)) missing.push('groupApi.getWindow() ownerDocument.defaultView')
      if (missing.length) {
        this.error(`The bundle is missing patched Dockview multi-window markers (${missing.join('; ')}): verify patchedDockviewMultiWindow() and Vite 8 minified output.`)
      }
    }
  }
}

/**
 * Monaco sanitises markdown (hovers, suggestion details) with a DOMPurify it vendors, 3.4.17 in Monaco 0.58, which no
 * package.json override reaches. This resolves that file to the installed dompurify package (the same 3.x API; package.json
 * and tests/dependency-floors.test.ts hold its version), and refuses a bundle that ships any other copy, or in which it reads no
 * copy at all: the renderer always ships Monaco's sanitiser, so finding none means the version pattern no longer matches the
 * minifier's output (as when Vite 8 began quoting it with backticks) and the check would otherwise pass without checking.
 */
export function patchedDomPurify(): Plugin {
  const installed = () => (JSON.parse(readFileSync('node_modules/dompurify/package.json', 'utf8')) as { version: string }).version
  return {
    name: 'varia-patched-dompurify',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !source.endsWith('dompurify.js')) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!resolved || !vendoredDomPurify.test(resolved.id.replaceAll('\\', '/'))) return null
      // From the project, not from Monaco's folder: the copy package.json pins.
      const patched = await this.resolve('dompurify', undefined, { ...options, skipSelf: true })
      if (!patched) throw new Error('The dompurify package that replaces the copy Monaco vendors is not installed.')
      return patched
    },
    generateBundle(_, bundle) {
      const expected = installed()
      let found = 0
      for (const [file, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk') continue
        const versions = domPurifyVersions(chunk.code), other = versions.filter(version => version !== expected)
        found += versions.length
        if (other.length) this.error(`${file} ships DOMPurify ${other.join(', ')}, not the installed ${expected}.`)
      }
      if (!found) this.error('The bundle names no DOMPurify version, so the DOMPurify check cannot run: the version pattern in electron.vite.config.ts no longer matches the built code, or the renderer no longer bundles the sanitiser Monaco uses.')
    }
  }
}

// Keep any previous in-tree profile out of both Chokidar and Rolldown.
const profileGlob = '**/.varia-dev/**'
const { host, port } = developmentCheckout(realpathSync.native(process.cwd()))
export const rendererDevServer = {
  host, port, strictPort: true,
  fs: { allow: [resolve('src'), resolve('node_modules')] },
  watch: { ignored: profileGlob, exclude: [profileGlob] }
}

export default defineConfig({
  main: {},
  preload: {
    build: { rolldownOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } }
  },
  renderer: {
    plugins: [react(), cspMeta, patchedDomPurify(), patchedMonacoMultiWindow(), patchedDockviewMultiWindow()],
    server: rendererDevServer,
    // electron-vite leaves the renderer unminified by default (about 8 MB of JavaScript to parse at startup).
    // One stylesheet, linked by the page, in the order the modules import it (Monaco's, then Dockview's, then
    // styles.css, which overrides both): the failure screen keeps its styles when the workbench chunk cannot load.
    build: { minify: true, cssCodeSplit: false },
    worker: { format: 'es' }
  }
})
