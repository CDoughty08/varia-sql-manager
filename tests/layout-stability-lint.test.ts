import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8')

function sliceBetween(source: string, startMarker: string, endMarker: string, label: string): string {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start >= 0 ? start + startMarker.length : 0)
  expect(start, `${label}: missing start marker ${startMarker}`).toBeGreaterThan(-1)
  expect(end, `${label}: missing end marker ${endMarker}`).toBeGreaterThan(start)
  return source.slice(start + startMarker.length, end)
}

describe('layout stability lint (zero-shift feedback invariant)', () => {
  it('mounts no conditional alert or banner JSX between AppTitleBar and .workspace-stack in App.tsx', () => {
    const appSrc = read('src', 'renderer', 'src', 'App.tsx')
    const between = sliceBetween(appSrc, '<AppTitleBar', '<div className="workspace-stack">', 'App.tsx')
    expect(between).not.toMatch(/<BackendBanner|<ThemeNotice|<GlobalErrorBanners|className="[^"]*global-error|role="alert"|role="status"/)
  })

  it('mounts no conditional flow-level banners, errors, or notices above .ssis-designer-body in PackageDesignerTab.tsx', () => {
    const pkgSrc = read('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'PackageDesignerTab.tsx')
    const between = sliceBetween(pkgSrc, '<RunBar', 'className="ssis-designer-body"', 'PackageDesignerTab.tsx')
    expect(between).not.toMatch(/className="[^"]*(?:ssis-designer-error|ssis-start-notice|ssis-selection-bar)|role="alert"|role="status"/)
    // AttachDebuggerBanner must live inside RunBar's debuggerBanner prop, never as a sibling below RunBar.
    const afterRunBar = sliceBetween(pkgSrc, '<RunBar', 'className="ssis-designer-body"', 'PackageDesignerTab.tsx')
    expect(afterRunBar).toContain('debuggerBanner=')
    const runBarEnd = afterRunBar.lastIndexOf('/>')
    expect(afterRunBar.slice(runBarEnd + 2)).not.toContain('AttachDebuggerBanner')
  })

  it('mounts no conditional flow-level banners, errors, or notices above .ssis-df-body in DataFlowView.tsx', () => {
    const dfSrc = read('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'DataFlowView.tsx')
    const between = sliceBetween(dfSrc, 'className="ssis-df-bar"', 'className="ssis-df-body"', 'DataFlowView.tsx')
    // Exclude the explicit user-opened Metadata Refresh form drawer; nothing else above .ssis-df-body may mount alerts/notices.
    const outsideRefreshDrawer = between.replace(/\{refreshOpen && <section className="ssis-df-refresh-drawer"[\s\S]*?<\/section>\}/, '')
    expect(outsideRefreshDrawer).not.toMatch(/className="[^"]*(?:ssis-designer-error|ssis-df-refresh-notice|ssis-selection-bar)|role="alert"|role="status"/)
  })

  it('mounts no flow-level QuerySizeWarning above Monaco in EditorArea.tsx', () => {
    const editorAreaSrc = read('src', 'renderer', 'src', 'editor-groups', 'EditorArea.tsx')
    expect(editorAreaSrc).not.toContain('<QuerySizeWarning')
  })

  it('keeps the query bar\'s space while a tab is hidden in EditorArea.tsx', () => {
    // A shown tab's editor is mounted and measured before React renders the bar back: a bar that comes and goes with
    // `visible` makes that first measure a bar's height too tall, right only once the editor is measured again.
    const editorAreaSrc = read('src', 'renderer', 'src', 'editor-groups', 'EditorArea.tsx')
    expect(editorAreaSrc).not.toMatch(/visible && (?:<QueryBar|bar\b)/)
    expect(editorAreaSrc).toMatch(/const bar = visible \? <QueryBar[^\n]*: <div className="query-bar" aria-hidden="true" \/>/)
    // Both engines share the same wrapper and the same fixed-height query bar.
    expect(editorAreaSrc).toMatch(/className="document-view query-document">\s*\{bar\}\s*<QuerySplit[^]*?<CrossEngineEditor[^]*?: editor\}\s*<\/QuerySplit>/)
    const split = read('src', 'renderer', 'src', 'results', 'QuerySplit.tsx')
    expect(split).toMatch(/\{state\.shown && <div ref=\{sash\} className="output-sash"/)
    expect(split).toMatch(/\{state\.shown && <div className="query-output-slot">\s*\{visible && <OutputPane/)
    expect(split).not.toMatch(/\{visible && <div className="query-(?:split|output-slot)/)
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/^\.query-bar \{[^}]*\bheight: var\(--varia-bar\);[^}]*\bflex-shrink: 0;/m)
  })

  it("draws a query's own prompts (BigQuery cost, safety, Run Mode) over its editor and output, never in flow or over the whole window", () => {
    // In the query's .query-split-host, after .query-split (which waits inert behind it), so it shifts no layout, goes
    // with its query into an OS query window, and leaves the Query Bar's Cancel usable (docs/popout-windows.md).
    const split = read('src', 'renderer', 'src', 'results', 'QuerySplit.tsx')
    expect(split).toMatch(/<div className="query-split" data-position=\{preferred\} inert=\{visible && asking \? true : undefined\}/)
    expect(split).toMatch(/\{visible && <QueryPrompts tabId=\{tabId\} name=\{name\} host=\{host\} \/>\}\s*<\/div>\s*\}\s*$/)
    const prompts = read('src', 'renderer', 'src', 'query-prompts.tsx')
    for (const each of ['QuerySafetyPrompt', 'QueryRunModePrompt', 'QueryCostPrompt']) expect(prompts).toContain(`<${each} tabId={tabId} name={name} host={host} />`)
    // Inline: not a portal, not aria-modal (which would hold every window's keys and inert the whole window).
    const prompt = read('src', 'renderer', 'src', 'BigQueryCostPrompt.tsx')
    expect(prompt).toMatch(/<ActivePrompt active=\{activeOf\(shown\)\} inline /)
    const safety = read('src', 'renderer', 'src', 'safety', 'SafetyGuardDialog.tsx')
    expect(safety).toMatch(/<ActiveSafetyPrompt key=\{shown\.id\} [^>]*\binline \/>/)
    const runMode = read('src', 'renderer', 'src', 'dialogs', 'MultiExecuteDialog.tsx')
    expect(runMode).toMatch(/<MultiExecuteDialogModal key=\{shown\.id\} [^>]*\binline\b/)
    expect(runMode).toContain("aria-modal={inline ? undefined : 'true'}")
    expect(runMode).toContain("<div className={inline ? 'document-prompt-layer' : 'modal-backdrop'}>")
    expect(runMode).toContain('return inline ? dialog : createPortal(dialog, ownerDocument.body)')
    const dialog = read('src', 'renderer', 'src', 'dialogs', 'SubDialog.tsx')
    expect(dialog).toContain("aria-modal={inline ? undefined : 'true'}")
    expect(dialog).toMatch(/if \(inline\) return <div className="document-prompt-layer"/)
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/^\.document-prompt-layer \{[^}]*\bposition: absolute;[^}]*\binset: 0;/m)
    expect(css).toMatch(/^\.query-split-host \{[^}]*\bposition: relative;/m)
    // The editor and output stack below the prompt whatever their own z-index (Monaco's find widget, its scrollbars).
    expect(css).toMatch(/^\.query-split \{[^}]*\bisolation: isolate;/m)
    // Coming back to a waiting query focuses its prompt, not the inert editor behind it.
    const host = read('src', 'renderer', 'src', 'editor-groups', 'SqlEditorHost.ts')
    expect(host).toMatch(/if \(focusQueryPrompt\(element\.closest\('\.query-split-host'\)\)\) return true\s*focusWindowOf\(element\)\s*editor\.focus\(\)/)
    // Coming back from SSIS Studio: the switch's own focus (a prompt's Show query) first, then a waiting prompt, then the
    // control remembered from before.
    const app = read('src', 'renderer', 'src', 'App.tsx')
    expect(app).toMatch(/if \(workbench\.workspace\.takeReturnFocus\(\)\?\.\(\)\) return[^]*?if \(focusWaitingQueryOf\(remembered\)\) return\s*remembered\.focus\(\)/)
  })

  it('clips the dock shells and the editor\'s slot, which never scroll, in styles.css', () => {
    // overflow: hidden would still let the browser scroll the box to reveal the caret or a focused element.
    const css = read('src', 'renderer', 'src', 'styles.css')
    for (const selector of ['.workbench', '.ssis-studio-shell', '.editor-container', '.document-view.query-document', '.query-output-slot']) {
      const rule = css.match(new RegExp(`^\\${selector} \\{([^}]*)\\}`, 'm'))
      expect(rule?.[1], `${selector} rule`).toMatch(/\boverflow: clip;/)
    }
    // The two dock shells take those classes.
    expect(read('src', 'renderer', 'src', 'DockWorkspace.tsx')).toContain('rootClass="workbench dock-shell"')
    expect(read('src', 'renderer', 'src', 'ssis-studio', 'Shell.tsx')).toContain('rootClass="ssis-studio-shell dock-shell"')
  })

  it('keeps zero thick left-edge accent stripes on floating feedback chrome in styles.css', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const selector of ['.toast', '.state-chip-popover', '.ssis-selection-hud', '.ssis-inline-rename-error']) {
      const ruleMatches = [...css.matchAll(new RegExp(`\\${selector}(?:[\\.\\[][^\\{]*)?\\s*\\{([^}]*)\\}`, 'g'))]
      expect(ruleMatches.length, `${selector} rules present`).toBeGreaterThan(0)
      for (const [, body] of ruleMatches) {
        expect(body, `${selector} must not use a thick left accent border`).not.toMatch(/border-left(?:-width)?\s*:\s*(?:[2-9]|\d{2,})px/)
      }
    }
  })

  it('mounts no in-flow catalog write feedback or InlineError above toolbars/grids in SsisEnvironmentEditor.tsx (including SsisFolderActions and SsisParameterBindings)', () => {
    const src = read('src', 'renderer', 'src', 'ssis', 'SsisEnvironmentEditor.tsx')
    expect(src).not.toContain('InlineError')
    expect(src).not.toContain('CatalogEditorFeedback')
    expect(src).not.toMatch(/className="[^"]*ssis-notice/)
    expect(src).toContain('<StateChipPopover')
    for (const [start, end, label] of [
      ['return <div className="ssis-references ssis-env-editor">', 'role="toolbar"', 'SsisEnvironmentEditor'],
      ['return <div className="ssis-references ssis-folder-actions">', 'role="toolbar"', 'SsisFolderActions'],
      ['return <div className="ssis-references ssis-param-bindings">', 'role="toolbar"', 'SsisParameterBindings']
    ] as const) {
      const between = sliceBetween(src, start, end, label)
      expect(between, `${label}: nothing in-flow above toolbar`).not.toMatch(/role="alert"|role="status"|InlineError|ssis-notice|StepResultsList/)
    }
  })

  it('surfaces loaded preset secret/environment notices via StateChipPopover rather than an in-flow banner in SsisExecutePackage.tsx', () => {
    const src = read('src', 'renderer', 'src', 'ssis', 'SsisExecutePackage.tsx')
    const banner = sliceBetween(src, 'const banner = <>', 'const frame: FrameState', 'SsisExecutePackage.tsx banner')
    expect(banner).not.toContain('missingPresetSecretCount')
    expect(banner).not.toContain('Loaded preset omitted')
    expect(src).toContain('<StateChipPopover')
  })

  it('keeps Query History header, filter bar, detail toolbar, metadata bar, and diff bar single-row without wrapping in styles.css', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const panel = read('src', 'renderer', 'src', 'history', 'QueryHistoryPanel.tsx')
    for (const name of ['qh-filters', 'qh-detail-toolbar', 'qh-detail-meta']) {
      expect(panel).toContain(`<ScrollStrip className="${name}"`)
    }
    for (const selector of ['.qh-header', '.qh-header-left', '.scroll-strip-content', '.qh-diff-bar']) {
      const rule = css.match(new RegExp(`^\\${selector} \\{([^}]*)\\}`, 'm'))
      expect(rule?.[1], `${selector} rule`).toBeDefined()
      expect(rule?.[1], `${selector} must not flex-wrap`).not.toMatch(/\bflex-wrap:\s*wrap\b/)
      expect(rule?.[1], `${selector} must set flex-wrap: nowrap`).toMatch(/\bflex-wrap:\s*nowrap\b/)
    }
  })

  it('keeps Run History compare controls in a fixed single-row non-wrapping slot without conditional button mounts', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = css.match(/^\.ssis-history-compare-controls \{([^}]*)\}/m)
    expect(rule?.[1], '.ssis-history-compare-controls rule').toBeDefined()
    expect(rule?.[1]).toMatch(/\bflex-wrap:\s*nowrap\b/)
    expect(rule?.[1]).toMatch(/\bheight:\s*30px\b/)
    expect(rule?.[1]).toMatch(/\boverflow:\s*visible\b/)
    const toolRule = css.match(/^\.ssis-history-compare-controls > \.ssis-tool \{([^}]*)\}/m)
    expect(toolRule?.[1]).toMatch(/\bheight:\s*24px\b/)
    const runHistorySrc = read('src', 'renderer', 'src', 'ssis', 'RunHistory.tsx')
    const controls = sliceBetween(runHistorySrc, 'className="ssis-history-compare-controls"', '</div>}', 'RunHistory.tsx')
    expect(controls).not.toMatch(/compareSelection\.length\s*===\s*2\s*&&/)
    expect(controls).not.toMatch(/compareSelection\.length\s*>\s*0\s*&&/)
  })
})
