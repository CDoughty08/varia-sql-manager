/**
 * A popout window's document as the workbench uses it: the main document's style sheets and root attributes (the theme's
 * `--varia-*` variables, color scheme, density and theme type live there) copied in and kept in sync, and an empty root to
 * render the window's frame into. The popout is a same-origin `about:blank` child, so it inherits the page's CSP and the
 * copied `<link>`s and `<style>`s load under it as they do in the main document.
 */
export interface PopoutDocument {
  readonly root: HTMLElement
  setTitle(title: string): void
  dispose(): void
}

/** Root attributes the popout keeps for itself: its own window's focus. */
const ownAttributes: ReadonlySet<string> = new Set(['data-window-focus'])
const styleSelector = 'style:not([data-monaco-style]), link[rel="stylesheet"]'

/** Maximum wait before revealing a popout if a cloned `<link rel="stylesheet">` or the icon font never finishes loading. */
export const popoutStylesFallbackMs = 150
/**
 * Holds a popout's elements to its height until the cloned `<link>`s have loaded. A windowed list without its style sheet is
 * as tall as all its rows, so a focus or a frame that laid it out by then made it draw every one of them, which froze
 * every window (the page has one thread for all of them). styles.css sets `--popout-styled`, so the hold ends in the style
 * pass that applies it: a frame before the link's `load` would otherwise clamp a restored scroll position.
 */
export const unstyledBounds = '@container not style(--popout-styled: 1) { * { max-height: 100vh !important; } }'
const iconFont = '16px codicon'
const iconFontFamily = 'codicon'

function needsIconFont(doc: Document): boolean {
  const fonts = doc.fonts
  if (!fonts || typeof fonts.load !== 'function') return false
  let found = false
  for (const face of fonts) {
    if (face.family.replace(/['"]/g, '') !== iconFontFamily) continue
    found = true
    if (face.status === 'loaded') return false
  }
  return found
}

/** Current page zoom factor (e.g. 1.0 at 100%, 1.2 at +1 level). */
export function pageZoomFactor(): number {
  const raw = typeof window !== 'undefined' && typeof window.varia?.zoomFactor === 'function' ? window.varia.zoomFactor() : 1
  return Number.isFinite(raw) && raw > 0 ? raw : 1
}

const isStyleElement = (node: Node): node is Element =>
  node.nodeType === 1 && (node as Element).matches(styleSelector)

const affectsStyles = (records: readonly MutationRecord[]): boolean => {
  for (const record of records) {
    if (record.type === 'attributes') {
      if (isStyleElement(record.target)) return true
    } else if (record.type === 'characterData') {
      const parent = record.target.parentElement
      if (parent && isStyleElement(parent)) return true
    } else if (record.type === 'childList') {
      if (isStyleElement(record.target)) return true
      for (const node of record.addedNodes) if (isStyleElement(node)) return true
      for (const node of record.removedNodes) if (isStyleElement(node)) return true
    }
  }
  return false
}

export function preparePopoutDocument(child: Window, main: Document, title: string): PopoutDocument {
  const doc = child.document
  // Same-origin about:blank windows open without a doctype (BackCompat / quirks mode), where Chromium adds UA quirks
  // such as a 1em bottom margin on <form> and un-inherited 16px table typography. Write an HTML5 doctype before mounting.
  if (doc.compatMode !== 'CSS1Compat' && typeof doc.open === 'function' && typeof doc.write === 'function' && typeof doc.close === 'function') {
    doc.open()
    doc.write('<!doctype html><html><head><meta charset="UTF-8"></head><body></body></html>')
    doc.close()
  }
  const head = doc.head ?? doc.documentElement.appendChild(doc.createElement('head'))
  const body = doc.body ?? doc.documentElement.appendChild(doc.createElement('body'))
  if (!doc.querySelector('meta[charset]')) { const meta = doc.createElement('meta'); meta.setAttribute('charset', 'UTF-8'); head.prepend(meta) }
  doc.title = title
  const clones = new Map<Element, Element>()
  const pendingLinks = new Set<HTMLLinkElement>()
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  let holdingReveal = false
  let revealed = false
  let waitingForFonts = false
  let disposed = false
  let bounds: HTMLStyleElement | undefined
  const linkListeners = new Map<HTMLLinkElement, () => void>()
  const applyHoldStyles = () => {
    // Use opacity: 0 rather than visibility: hidden so controls inside OS dialogs remain focusable on initial mount,
    // and hide root overflow so the viewport never paints stray browser scrollbars before stylesheets settle.
    doc.documentElement.style.opacity = '0'
    doc.documentElement.style.overflow = 'hidden'
  }
  const beginHold = () => {
    if (holdingReveal || disposed || child.closed) return
    holdingReveal = true
    applyHoldStyles()
    revealTimer = setTimeout(reveal, popoutStylesFallbackMs)
  }
  const reveal = () => {
    // The font can answer after the fallback or the window's end.
    if (revealed) return
    revealed = true
    holdingReveal = false
    if (revealTimer !== undefined) { clearTimeout(revealTimer); revealTimer = undefined }
    if (!child.closed) {
      if (doc.documentElement.style.opacity === '0') doc.documentElement.style.opacity = ''
      if (doc.documentElement.style.overflow === 'hidden') doc.documentElement.style.overflow = ''
    }
  }
  const finishStyles = () => {
    // A sheet that settles after the fallback has shown the window must not hide it again for the font.
    if (!revealed && !disposed && !child.closed && needsIconFont(doc)) {
      if (waitingForFonts) return
      waitingForFonts = true
      beginHold()
      void doc.fonts.load(iconFont).then(reveal, reveal)
      return
    }
    reveal()
  }
  const onLinkSettled = (link: HTMLLinkElement) => {
    pendingLinks.delete(link)
    const listener = linkListeners.get(link)
    if (listener) {
      link.removeEventListener('load', listener)
      link.removeEventListener('error', listener)
      linkListeners.delete(link)
    }
    if (pendingLinks.size > 0) return
    bounds?.remove()
    bounds = undefined
    finishStyles()
  }
  // Sheets in the main document's order; a dev-server sheet replaced by hot reload is replaced here too.
  const syncStyles = (initial = false) => {
    const sources = [...main.head.querySelectorAll(styleSelector)]
    for (const [source, clone] of clones) if (!source.isConnected) {
      clone.remove()
      clones.delete(source)
      // One taken out while it loads never says that it has.
      if (pendingLinks.has(clone as HTMLLinkElement)) onLinkSettled(clone as HTMLLinkElement)
    }
    const addedLinks: HTMLLinkElement[] = []
    const wanted = sources.map(source => {
      let clone = clones.get(source)
      if (!clone) {
        clone = doc.importNode(source, true)
        clones.set(source, clone)
        if (initial && clone.tagName === 'LINK') addedLinks.push(clone as HTMLLinkElement)
      }
      else if (source.tagName === 'STYLE' && clone.textContent !== source.textContent) clone.textContent = source.textContent
      else if (source.tagName === 'LINK' && clone.getAttribute('href') !== source.getAttribute('href')) clone.setAttribute('href', source.getAttribute('href') ?? '')
      return clone
    })
    // Hold paint until cloned external `<link rel="stylesheet">` tags and the icon font finish loading (bounded by
    // popoutStylesFallbackMs) so popouts and OS dialogs never flash blank frames, stray scrollbars, or missing icons.
    if (initial && addedLinks.length > 0) {
      for (const link of addedLinks) {
        const listener = () => onLinkSettled(link)
        pendingLinks.add(link)
        linkListeners.set(link, listener)
        link.addEventListener('load', listener)
        link.addEventListener('error', listener)
      }
    }
    // Moved only when the order differs: re-inserting a sheet re-applies it, and the main head changes for many reasons
    // (its title changes with the active query) that leave the sheets as they were.
    const placed = [...head.children].filter(element => wanted.includes(element))
    if (placed.length !== wanted.length || placed.some((element, index) => element !== wanted[index])) for (const clone of wanted) head.append(clone)
    if (initial) {
      if (pendingLinks.size > 0) {
        for (const link of [...pendingLinks]) {
          if (link.sheet) onLinkSettled(link)
        }
        if (pendingLinks.size > 0 && !disposed) {
          // It outlasts the reveal's fallback: a sheet slower than that still leaves the content unstyled.
          bounds = doc.createElement('style')
          bounds.textContent = unstyledBounds
          head.append(bounds)
          beginHold()
        }
      } else if (needsIconFont(doc) && !disposed) {
        finishStyles()
      }
    }
  }
  const syncRoot = () => {
    const from = main.documentElement, to = doc.documentElement
    for (const attribute of [...to.attributes]) if (!ownAttributes.has(attribute.name) && !from.hasAttribute(attribute.name)) to.removeAttribute(attribute.name)
    for (const attribute of [...from.attributes]) if (!ownAttributes.has(attribute.name) && to.getAttribute(attribute.name) !== attribute.value) to.setAttribute(attribute.name, attribute.value)
    if (holdingReveal && !disposed) applyHoldStyles()
  }
  syncRoot()
  syncStyles(true)
  body.className = 'popout-body'
  const root = doc.createElement('div')
  root.className = 'popout-root'
  body.replaceChildren(root)
  const styles = new MutationObserver(records => { if (affectsStyles(records)) syncStyles() }), attributes = new MutationObserver(syncRoot)
  styles.observe(main.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href'] })
  attributes.observe(main.documentElement, { attributes: true })
  return {
    root,
    setTitle: value => { if (!child.closed) doc.title = value },
    dispose: () => {
      disposed = true
      for (const link of [...pendingLinks]) onLinkSettled(link)
      reveal()
      styles.disconnect()
      attributes.disconnect()
    }
  }
}
