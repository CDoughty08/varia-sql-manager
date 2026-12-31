import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computed } from './fixtures/css-cascade'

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

  it('mounts what a Cross-Engine editor says while typing under its editors, never above them', () => {
    const editor = read('src', 'renderer', 'src', 'CrossEngineEditor.tsx')
    const body = editor.slice(editor.indexOf('<div ref={barRef} className="cross-engine-bar"'))
    const at = (text: string) => { const index = body.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index }
    expect(at("{renderGuardStrip('sqlserver'")).toBeGreaterThan(at('<div ref={primaryHostRef}'))
    expect(at("{renderGuardStrip('bigquery'")).toBeGreaterThan(at('ref={secondarySlotRef}'))
    for (const strip of ["{renderGuardStrip('file'", '{guard.parseError &&', '{switchError &&']) expect(at(strip)).toBeGreaterThan(at('<div ref={fileHostRef}'))
  })

  it("mounts no question, notice or failure in flow above Job History's grid", () => {
    const src = read('src', 'renderer', 'src', 'bigquery', 'JobHistory.tsx')
    expect(src).not.toMatch(/className="[^"]*ssis-(?:confirm|notice)|state\.notice/)
    expect(src).toMatch(/<StateChipPopover open anchor=\{anchor\}/)
    const page = sliceBetween(src, '<div className="agent-jobs bq-jobs"', '<div className="bq-jobs-body">', 'JobHistory.tsx')
    expect(page).not.toMatch(/InlineError|role="alert"|role="status"/)
    // The status line keeps its height with nothing to say yet, and one line whatever it says.
    expect(sliceBetween(src, 'function StatusLine(', '\n}\n', 'JobHistory.tsx')).not.toContain('return null')
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/^\.bq-jobs-status \{[^}]*\bmin-height: var\(--varia-line-sm\);/m)
    expect(css).toMatch(/^\.bq-jobs-status > p \{[^}]*\bwhite-space: nowrap;/m)
  })

  it('leaves an object dialog that waits for its server in front: it hears of a failed Reconnect and keeps the focus, under the dialogs Reconnect opens', () => {
    const app = read('src', 'renderer', 'src', 'App.tsx')
    expect(app).toContain('if (!workbench.dialogs.reconnectFailed(id, result.failure.error)) setExplorerError(result.failure.error)')
    // Both ways back, from Object Explorer's Reconnect and from the Connect window, leave the focus with it.
    expect(sliceBetween(app, "if (result.status === 'connected') {", "if (result.status === 'review')", 'App.tsx')).toContain('&& !workbench.dialogs.current) {')
    const followUp = sliceBetween(app, 'const bridgeSql = pendingBridgeSqlRef.current', 'if (!next.document) {', 'App.tsx')
    expect(followUp).toContain('dialog: workbench.dialogs.current })')
    expect(followUp).toContain('if (next.focusExplorer) focusConnected(connectKeepsFocusRef.current)')
    // Nothing returns before the SQL that SSIS Studio handed over has its query.
    expect(followUp.slice(0, followUp.indexOf('documents.newQuery(bridgeSql.sql'))).not.toContain('return')
    // The topmost modal is the last one drawn, and the ones before it are inert.
    const dialog = app.indexOf('<ObjectDialog />')
    expect(dialog).toBeGreaterThan(-1)
    for (const above of ['<ConnectDialog ', '<ConnectionDetailsDialog ', '<DisconnectDialog ', '<ServerFilePicker />']) expect(app.indexOf(above), above).toBeGreaterThan(dialog)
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

  it('mounts nothing between the toolbar and the rows of a Data Viewer, and its Find box over their header only', () => {
    const src = read('src', 'renderer', 'src', 'ssis-studio', 'DataViewerPanel.tsx')
    const between = sliceBetween(src, '\n    </div>\n', 'className="ssis-dv-body"', 'DataViewerPanel.tsx')
    // The one thing there is a popover, drawn at the end of the page.
    expect(between.match(/<[A-Za-z]\w*/g)).toEqual(['<ExportQuestion', '<div'])
    expect(sliceBetween(src, 'function ExportQuestion', '\n}\n', 'ExportQuestion')).toContain('return <StateChipPopover open anchor={anchor}')
    const css = read('src', 'renderer', 'src', 'styles.css').replaceAll('\r\n', '\n')
    const find = css.split('\n').find(line => line.startsWith('.ssis-dv-find-bar {')) ?? ''
    expect(find).toContain('position: absolute; top: calc(-1 * var(--varia-space-0));')
    // The search box alone is all of its height.
    expect(find).not.toMatch(/padding|height|border:/)
    expect(css).toMatch(/\n\.ssis-dv-body \{\n  position: relative;/)
  })

  it('mounts no conditional flow-level banners, errors, or notices above .ssis-df-body in DataFlowView.tsx', () => {
    const dfSrc = read('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'DataFlowView.tsx')
    const between = sliceBetween(dfSrc, 'className="ssis-df-bar"', 'className="ssis-df-body"', 'DataFlowView.tsx')
    // Exclude the explicit user-opened Metadata Refresh form drawer; nothing else above .ssis-df-body may mount alerts/notices.
    const outsideRefreshDrawer = between.replace(/\{refreshOpen && <section className="ssis-df-refresh-drawer"[\s\S]*?<\/section>\}/, '')
    expect(outsideRefreshDrawer).not.toMatch(/className="[^"]*(?:ssis-designer-error|ssis-df-refresh-notice|ssis-selection-bar)|role="alert"|role="status"/)
  })

  it('mounts no conditional flow-level banners above .ssis-problems-list in ProblemsPanel.tsx', () => {
    const src = read('src', 'renderer', 'src', 'ssis-studio', 'ProblemsPanel.tsx')
    const between = sliceBetween(src, '<ToolbarOverflow />', 'className={`ssis-problems-list', 'ProblemsPanel.tsx')
    expect(between).not.toMatch(/ssis-problems-banners|ssis-problem-banner|role="alert"|role="status"/)
    expect(src).toContain('<StateChipPopover')
  })

  it('mounts no failure or outcome between the toolbar and the grid of Variables, Project.params and Env Matrix, and no failure above the results of Find in Solution', () => {
    for (const [file, start] of [['VariablesDock.tsx', '<ToolbarOverflow />'], ['ProjectParamsTab.tsx', '<ToolbarOverflow />'], ['EnvMatrixTab.tsx', '<ToolbarOverflow />']] as const) {
      const src = read('src', 'renderer', 'src', 'ssis-studio', file)
      expect(sliceBetween(src, start, '<div className="ssis-grid-scroll">', file)).not.toMatch(/ssis-inline-banner|InlineError|GridReadFailureRow|role="alert"|role="status"/)
      expect(src).toContain('useSsisDocumentToasts({')
    }
    const search = sliceBetween(read('src', 'renderer', 'src', 'ssis-studio', 'SsisSearchDock.tsx'), '</form>', 'className="ssis-search-results"', 'SsisSearchDock.tsx')
    expect(search).not.toMatch(/\{error\b|is-error|InlineError|role="alert"/)
  })

  it("says what New Database is doing in its header and what came of it under its form, never above it", () => {
    const src = read('src', 'renderer', 'src', 'new-database', 'NewDatabase.tsx')
    const frame = sliceBetween(src, '<DocumentFrame id={`new-database-', '</FieldHints>', 'NewDatabase.tsx')
    // Its server's state and a missing permission are in the header too, and nowhere else.
    expect(frame).toMatch(/state=\{<DocumentState progress=\{progress\}><ServerState [^\n]*>\s*\{forbidden && <NoticeChip label="No permission"[^\n]*\/>\}\s*<\/ServerState><\/DocumentState>\}/)
    expect(sliceBetween(src, 'const outcome = ', '\n  </>\n', 'NewDatabase.tsx')).not.toMatch(/canCreate|forbidden|disconnected/)
    expect(frame).toContain('outcome={outcome}')
    expect(frame).not.toContain('banner=')
  })

  it("asks Restore's questions over its form, and says what a check found under it", () => {
    const src = read('src', 'renderer', 'src', 'restore', 'RestoreDatabase.tsx')
    expect(sliceBetween(src, 'function VerbQuestion(', '\n}\n', 'RestoreDatabase.tsx')).toMatch(/<StateChipPopover open anchor=\{anchor\}/)
    // The Run panel, and a failure with no form to move, are all that is above the sections.
    expect(sliceBetween(src, 'const banner = <>', '\n  </>\n', 'RestoreDatabase.tsx').trim().split('\n').map(line => line.trim().replace(/ state=.*/, ''))).toEqual([
      '{!draft && failure}', "{run && run.phase !== 'checking' && run.phase !== 'confirm' && <RunPanel"
    ])
  })

  it('mounts nothing between the toolbar and the column grid in TableDesigner.tsx', () => {
    const designer = read('src', 'renderer', 'src', 'designer', 'TableDesigner.tsx')
    const between = sliceBetween(designer, '<Toolbar id=', '<div className="table-designer-main">', 'TableDesigner.tsx')
    expect(between.slice(between.indexOf('/>') + 2).trim()).toBe('')
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/\n\.table-designer-status \{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/)
    // The state's label shrinks rather than running past a narrow group's edge.
    expect(css).toMatch(/\n\.state-chip-trigger\.table-designer-chip \{ flex: 0 1 auto;/)
    expect(css).toMatch(/\n\.table-designer-chip > span:last-child \{[^}]*overflow: hidden; text-overflow: ellipsis;/)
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
    expect(split).toContain('const shown = useServiceSelector(output, () => output.get(tabId).shown)')
    expect(split).toMatch(/\{shown && <div ref=\{sash\} className="output-sash"/)
    expect(split).toMatch(/\{shown && <div className="query-output-slot">\s*\{visible && outputReady && <OutputPane/)
    expect(split).not.toMatch(/\{visible && <div className="query-(?:split|output-slot)/)
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/^\.query-bar \{[^}]*\bheight: var\(--varia-bar\);[^}]*\bflex-shrink: 0;/m)
  })

  it("draws a query's own prompts (BigQuery cost, safety, Run Mode) over its editor and output, never in flow or over the whole window", () => {
    // In the query's .query-split-host, after .query-split (which waits inert behind it), so it shifts no layout, goes
    // with its query into an OS query window, and leaves the Query Bar's Cancel usable (docs/popout-windows.md).
    const split = read('src', 'renderer', 'src', 'results', 'QuerySplit.tsx')
    expect(split).toMatch(/<div className="query-split" data-position=\{preferred\} inert=\{visible && asking \? true : undefined\}/)
    expect(split).toMatch(/\{visible && <QueryPrompts tabId=\{tabId\} name=\{name\} host=\{host\} place=\{place\} \/>\}\s*<\/div>\s*\}\s*$/)
    const prompts = read('src', 'renderer', 'src', 'query-prompts.tsx')
    for (const each of ['QuerySafetyPrompt', 'QueryRunModePrompt', 'QueryCostPrompt']) expect(prompts).toContain(`<${each} tabId={tabId} name={name} host={host} place={place} />`)
    // The window's live region is drawn with its queries, before any prompt speaks into it.
    expect(split).toMatch(/useLayoutEffect\(\(\) => \{ if \(visible && host\.current\) promptStatusOf\(host\.current\.ownerDocument\) \}, \[visible\]\)/)
    // Drawn after the app at the body's end, it is pinned to the top so it never makes the page taller than the window.
    expect(read('src', 'renderer', 'src', 'styles.css')).toMatch(/\n\[data-query-prompt-status\] \{ top: 0; left: 0; \}/)
    expect(read('src', 'renderer', 'src', 'query-prompt-focus.ts')).toContain("region.setAttribute('data-query-prompt-status', '')")
    // The workbench holds Query Output commands and bookmarks for a query that waits (its prompt takes the focus).
    const workbench = read('src', 'renderer', 'src', 'core', 'workbench.ts')
    expect(workbench).toMatch(/held: \(id, args\) => outputHeld\(\{ documents, menuTargets \}, id, args\)/)
    expect(workbench).toMatch(/const promptWaits = \{ shownFor: \(tabId: string\) => !!\(safetyPrompts\.shownFor\(tabId\) \|\| multiExecutePrompts\.shownFor\(tabId\) \|\| costPrompts\.shownFor\(tabId\)\) \}/)
    expect(workbench).toMatch(/new BookmarkService\(documents, events, tabId => promptWaits\.shownFor\(tabId\)\)/)
    expect(workbench.match(/holds: tabId => promptHoldsTab\(promptWaits, tabId\)/g)).toHaveLength(2)
    // A prompt follows its query to the window that draws it; one out of sight is told with Show; a settings change that
    // makes a prompt moot (Options, a connection's opt-out) closes it.
    expect(workbench).toMatch(/const \{ costPrompts, dispose: costPromptHomes \} = createCostPrompts\(documents\)/)
    expect(workbench).toMatch(/showWaitingQuery\(\{ documents, editorGroups, workspace, raiseMain: /)
    expect(workbench).toContain('watchCostPromptNotices({ ...noticeOptions, costPrompts })')
    expect(workbench).toContain("watchPromptNotices({ ...noticeOptions, prompts: safetyPrompts, key: safetyPromptNoticeKey, waitingFor: 'safety confirmation' })")
    expect(workbench).toContain("watchPromptNotices({ ...noticeOptions, prompts: multiExecutePrompts, key: runModePromptNoticeKey, waitingFor: 'its Run Mode choice' })")
    expect(workbench).toMatch(/recheck: \(\) => costPrompts\.recheck\(\),/)
    expect(workbench).toMatch(/promptNotices\.forEach\(stop => stop\(\)\)/)
    expect(workbench).toMatch(/costPromptHomes\(\)\s*runPromptHomes\(\)/)
    expect(workbench).toMatch(/new MultiExecutePromptService\(\{ hostsTab \}\)/)
    expect(workbench).toMatch(/new SafetyPromptService\(\{ hostsTab \}\)/)
    // With its editor group, so a query moved to another group sets aside that group's editor's widgets.
    expect(read('src', 'renderer', 'src', 'editor-groups', 'EditorArea.tsx')).toMatch(/<QuerySplit tabId=\{api\.id\} visible=\{visible\} place=\{group\} /)
    // Inline: not a portal, not aria-modal (which would hold every window's keys and inert the whole window).
    const prompt = read('src', 'renderer', 'src', 'BigQueryCostPrompt.tsx')
    expect(prompt).toMatch(/<ActivePrompt active=\{activeOf\(shown\)\} inline /)
    const safety = read('src', 'renderer', 'src', 'safety', 'SafetyGuardDialog.tsx')
    expect(safety).toMatch(/<ActiveSafetyPrompt key=\{shown\.id\} [^>]*\binline labelPrefix=\{name\} \/>/)
    const runMode = read('src', 'renderer', 'src', 'dialogs', 'MultiExecuteDialog.tsx')
    expect(runMode).toMatch(/<MultiExecuteDialogModal key=\{shown\.id\} [^>]*\binline labelPrefix=\{name\}/)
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
    expect(css).toMatch(/^\.query-split\[inert\] \{[^}]*\bisolation: isolate;/m)
    // Only then: a query that is not waiting is no stacking context, so Monaco's fixed Quick Fix menu draws over the next group.
    expect(css).not.toMatch(/^\.query-split \{[^}]*\b(?:isolation|z-index|transform|contain|filter|will-change):/m)
    // Coming back to a waiting query focuses its prompt, not the inert editor behind it; one not drawn yet takes focus as it is.
    const host = read('src', 'renderer', 'src', 'editor-groups', 'SqlEditorHost.ts')
    expect(host).toMatch(/if \(focusQueryPrompt\(element\.closest\('\.query-split-host'\)\)\) return true\s*(?:\/\/[^\n]*\s*)*const \{ costPrompts, safetyPrompts, multiExecutePrompts \} = this\.workbench\s*for \(const prompts of \[costPrompts, safetyPrompts, multiExecutePrompts\]\) prompts\?\.requestFocus\?\.\(id\)\s*focusWindowOf\(element\)\s*editor\.focus\(\)/)
    // It fits a narrow query without a scrollbar, and the query's popovers outside it are set aside, not drawn over it.
    expect(css).toMatch(/^\.document-prompt-layer \{[^}]*\bgrid-template-columns: minmax\(0, 1fr\);/m)
    expect(css).toMatch(/^\[data-prompt-aside\] \{[^}]*\bvisibility: hidden !important;/m)
    // Run Mode is taller than a small query: its body scrolls, never its buttons out of view.
    expect(css).toMatch(/^\.document-prompt-layer:has\(> \.multi-execute-dialog\) \{ grid-template-rows: minmax\(min\(100%, 280px\), 1fr\); \}/m)
    expect(css).toMatch(/^\.document-prompt-layer > \.connection-modal\.multi-execute-dialog \{[^}]*\bmax-height: 100%;/m)
    // In a narrow query its footer wraps, Cost settings… on a line of its own rather than clipped to nothing.
    expect(dialog).toContain('<DialogFooter wrap={inline}')
    expect(css).toMatch(/^\.document-prompt-layer \.dialog-footer > \.sub-dialog-status \{[^}]*\bflex: 1 0 auto;/m)
    // Switching back to the SQL workspace focuses a waiting query's prompt, not its inert editor.
    // A prompt's notice (Show) from SSIS Studio asks for that query's prompt, not the focus remembered from before.
    const app = read('src', 'renderer', 'src', 'App.tsx')
    expect(app).toMatch(/if \(workbench\.workspace\.takeReturnFocus\(\)\?\.\(\)\) return[^]*?focusWorkspace\(activeWorkspace\)/)
    expect(app).toMatch(/const focusWorkspace = [^]*?remembered\)\) focusInPlace\(remembered\)/)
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

  it('mounts no in-flow catalog write feedback or InlineError above toolbars/grids in SsisEnvironmentEditor.tsx and SsisReferences.tsx', () => {
    const src = read('src', 'renderer', 'src', 'ssis', 'SsisEnvironmentEditor.tsx')
    expect(src).not.toContain('InlineError')
    expect(src).not.toContain('CatalogEditorFeedback')
    expect(src).not.toMatch(/className="[^"]*ssis-notice/)
    expect(src).toContain('<StateChipPopover')
    for (const [start, end, label] of [
      ['const tools = <div className="ssis-environment-actions"', 'className="ssis-references ssis-env-editor"', 'Environment actions and panels'],
      ['className="ssis-references ssis-env-editor"', 'role="toolbar"', 'SsisEnvironmentEditor'],
      ['return <div className="ssis-references ssis-folder-actions">', 'role="toolbar"', 'SsisFolderActions'],
      ['return <div className="ssis-references ssis-param-bindings">', 'role="toolbar"', 'SsisParameterBindings']
    ] as const) {
      const between = sliceBetween(src, start, end, label)
      expect(between, `${label}: nothing in-flow above toolbar`).not.toMatch(/role="alert"|role="status"|InlineError|ssis-notice|StepResultsList/)
    }
    const refs = read('src', 'renderer', 'src', 'ssis', 'SsisReferences.tsx')
    expect(refs).not.toContain('InlineError')
    expect(refs).not.toMatch(/className="[^"]*ssis-notice/)
    expect(refs).toContain('<CatalogWriteStatus')
    const refsAbove = sliceBetween(refs, 'return <div className="ssis-references">', 'role="toolbar"', 'SsisReferences')
    expect(refsAbove, 'SsisReferences: nothing in-flow above toolbar').not.toMatch(/role="alert"|role="status"|InlineError|ssis-notice/)
  })

  it('mounts no question, stop or read problem in flow above the tiles, history or grids in SsisOperations.tsx', () => {
    const src = read('src', 'renderer', 'src', 'ssis', 'SsisOperations.tsx')
    expect(src).not.toMatch(/className="[^"]*ssis-(?:confirm|notice)|state\.notice/)
    expect(src).toContain('<StateChipPopover')
    const above = /role="alert"|role="status"|InlineError|ReadProblem|\{problem\}|StoppingChip|StopQuestion/
    for (const [start, end, label] of [
      ['<div ref={page} className="ssis-operations">', '<div className="ssis-operations-grid"', 'the operations list'],
      ['className="ssis-monitor" data-preview', '<div className="ssis-monitor-body">', 'the monitor'],
      ['className="ssis-page ssis-run"', '<div className="ssis-run-summary">', 'a run'],
      ['<PackageRunHistory', '<GrownGrid', 'a package']
    ] as const) expect(sliceBetween(src, start, end, 'SsisOperations.tsx').replace(/<CatalogProblem [^>]*>/, ''), `${label}: nothing in flow above its grid`).not.toMatch(above)
    // A read problem fills a page (centered via CatalogProblem) only while the page has nothing else to show.
    expect(src.match(/<ReadProblem \{\.\.\.problemProps\} centered \/>/g)).toHaveLength(3)
    // A run's live controls grey when it ends instead of leaving the header.
    expect(src).toMatch(/\.\.\.wasLive \? \[\{ command: 'ssis\.stopOperation'/)
    const css = read('src', 'renderer', 'src', 'styles.css')
    // What a page places absolutely scrolls and clips with it, never the dock's view around it.
    expect(css).toMatch(/\n\.ssis-page \{ position: relative;/)
  })

  it('surfaces loaded preset secret/environment notices via StateChipPopover rather than an in-flow banner in SsisExecutePackage.tsx', () => {
    const src = read('src', 'renderer', 'src', 'ssis', 'SsisExecutePackage.tsx')
    const banner = sliceBetween(src, 'const banner = model ? <>', 'const frame: FrameState', 'SsisExecutePackage.tsx banner')
    expect(banner).not.toContain('missingPresetSecretCount')
    expect(banner).not.toContain('Loaded preset omitted')
    // Typing the last required value must not take a bar away above the field: the header's chip says it instead.
    expect(banner).not.toMatch(/missing\.|needed\.|without a value/)
    expect(src).toContain('<StateChipPopover')
    // Buttons and facts that would come with the first override are there from the start.
    expect(src).not.toMatch(/overrideCount > 0[^\n]*&& <button|overrideCount > 0 \?/)
  })

  it('gives the Execute Package tables a height among other content and columns that hold still', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\n\.ssis-exec-table-wrap \{ flex: none; max-height: [^;]+; overflow: auto;/)
    expect(css).toMatch(/\.ssis-exec-panel > \.ssis-exec-table-wrap, \.ssis-exec-cm-detail > \.ssis-exec-table-wrap \{ flex: 1 1 0; min-height: calc\(\(var\(--varia-control\) \+ var\(--varia-space-2\)\) \* 5\); max-height: none;/)
    // A short page scrolls as a whole instead of taking the last of a tab's rows, and a long list of managers never makes it.
    expect(css).toMatch(/\n\.ssis-exec-body \{[^}]*overflow: hidden auto;/)
    expect(css).toMatch(/\n\.ssis-exec-tab-body \{ flex: 1 0 auto; display: flex; flex-direction: column; \}/)
    expect(css).toMatch(/\n\.ssis-exec-panel \{ flex: 1 0 auto;/)
    expect(css).toMatch(/\n\.ssis-exec-cm \{ flex: 1 0 auto;/)
    expect(css).toMatch(/\n\.ssis-exec-cm-list \{ contain: size;/)
    expect(css).toMatch(/\n\.ssis-exec-advanced \{ flex: 1 1 0; min-height: calc\([^;]+; overflow: auto;/)
    expect(css).toMatch(/\.properties-table > \.ssis-exec-table \{ table-layout: fixed;/)
    // The source gives way first where the table is narrow, so the last column's button or Skip stays in view.
    expect(css).toMatch(/\n\.ssis-exec-table-wrap \{[^}]*container-type: inline-size;/)
    expect(css).toMatch(/\.ssis-exec-table th\[data-column="source"\] \{ width: max\(\d+em, \d+cqw - \d+em\); \}/)
    // What is wrong with a value takes two lines at most, and the row is that high already.
    expect(css).toMatch(/\.ssis-exec-table td\[data-invalid\] \{[^}]*padding-block: 0;[^}]*line-height: var\(--varia-line-xs\); white-space: normal; \}/)
    // A catalog toolbar's place for a write's status is one line at any width, and what does not fit is cut, not wrapped.
    expect(css).toMatch(/\n\.ssis-env-status \{[^}]*min-width: 0; height: var\(--varia-control\);/)
    expect(css).toMatch(/\n\.ssis-env-status-text \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/)
    // A scrollbar comes and goes with a filter, an added override or the Script drawer, always in room kept for it, and
    // fields shrink with their column rather than run under its edge.
    expect(css).toMatch(/\n:is\(\.ssis-exec-panel, \.ssis-exec-cm-detail, \.ssis-exec-advanced\) \.ssis-exec-table-wrap \{ scrollbar-gutter: stable; \}/)
    expect(css).toMatch(/\n\.ssis-exec-advanced \{[^}]*scrollbar-gutter: stable;/)
    expect(css).toMatch(/\n\.ssis-exec-body \{[^}]*scrollbar-gutter: stable;/)
    expect(css).toMatch(/\.ssis-exec-input \{ width: 100%; min-width: 0; \}/)
    // Every control of a row is centred in it, whatever a name wraps to, and every checkbox is the shared one.
    expect(css).toMatch(/\.ssis-exec-table td > \.checkbox-label \{ display: flex; \}/)
    expect(css).toMatch(/\.ssis-exec-table td > input\[type="checkbox"\] \{ display: block; \}/)
    expect(css).toMatch(/\n\.checkbox-label input, \.ssis-exec-table td > input\[type="checkbox"\] \{ flex: none; width: 16px; height: 16px; margin: 0; \}/)
    expect(css).not.toMatch(/\.ssis-exec-(?:table|name)[^{\n]*\{[^}]*vertical-align/)
    // Rows cut by the table's height end at a line, not in the air.
    expect(css).toMatch(/\n\.ssis-exec-table-wrap::after \{[^}]*position: sticky; bottom: 0; left: 0; height: 0; margin-top: -1px; border-bottom: 1px solid var\(--varia-resultsGrid-gridlines\);/)
    expect(css).toMatch(/\.ssis-exec-presets-trigger \{[^}]*[ ;]width: \d+px;/)
    expect(css).toMatch(/\.state-chip-trigger\.ssis-exec-needed-chip:is\(:hover, \[aria-expanded="true"\]\) \{ background: var\(--varia-statusPill-warningBackground\); color: var\(--varia-statusPill-warningForeground\); \}/)
    // The header stays while the rows scroll, over lines of its cells' own, and a field reached from the keyboard stops below it.
    expect(css).toMatch(/\.object-dialog-grid\.ssis-exec-table th \{ position: sticky; top: 0;/)
    expect(css).toMatch(/\.object-dialog-grid\.ssis-exec-table \{ border-collapse: separate; border-spacing: 0; \}/)
    expect(css).toMatch(/\n\.ssis-exec-table-wrap \{[^}]*scroll-padding-top:/)
    expect(css).toMatch(/\.ssis-exec-name \{ display: flex;[^}]*align-items: center;/)
    expect(css).toMatch(/\.tab-label::after \{ content: attr\(data-label\) \/ '';[^}]*visibility: hidden; font-weight: 600; \}/)
    expect(css).toMatch(/\.ssis-exec-body:focus \{ outline: none; \}/)
    // What the header and the counts say while values are typed never decides where a line breaks (ssis-operations-smoke measures it).
    const page = read('src', 'renderer', 'src', 'ssis', 'SsisExecutePackage.tsx')
    expect(page).toContain('state={<span className="ssis-exec-state">{headerState}</span>}')
    expect(css).toMatch(/@container \(max-width: 640px\) \{\s*\.document-frame\[data-ssis-execute\] \.document-heading, \.ssis-exec-state \{ flex: 1 0 100%; min-width: 0; \}/)
    // Where the path and the longest state do not both fit, the state goes below them and the path keeps the room; and the
    // path gives way without taking a fraction of the title's last letter with it. The state is placed by way of the heading, or
    // the rule that moves what follows a path would outrank it and leave it in the row.
    expect(css).toMatch(/@container \(640px < width <= 960px\) \{[^@]*\.document-heading:has\(> \.ssis-exec-state\) \{ position: relative; padding-bottom: [^@]*\n  \.document-heading > \.ssis-exec-state \{ position: absolute; bottom: 0; left: 0; \}/)
    expect(css).toMatch(/\n\.document-crumbs \{ flex: 0 1e10 auto;/)
    expect(css).toMatch(/\n\.ssis-exec-state \{ flex: 0 10 \d+px;[^}]*min-width: max-content;/)
    expect(sliceBetween(page, 'const facts: Fact[]', '] : []', 'SsisExecutePackage.tsx').trimEnd()).toMatch(/\{ label: 'Overrides', value: `\$\{overrideCount\}` \}$/)
    expect(css).toMatch(/\.document-frame\[data-ssis-execute\] \.document-facts > :last-child dd \{ min-width: \dch; \}/)
    expect(css).toMatch(/\.ssis-exec-toolbar \.chip-count \{ min-width: var\(--ssis-exec-count\); \}/)
  })

  it('wraps a long name in a catalog question, form or connection manager instead of running out of its box', () => {
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/\n\.ssis-references-remove > div \{ flex: 1; min-width: 0; overflow-wrap: anywhere; \}/)
    expect(css).toMatch(/\n\.ssis-references-panel h3 \{[^}]*overflow-wrap: anywhere; \}/)
    expect(css).toMatch(/\n\.ssis-exec-cm-detail > \.properties-group-title \{ overflow-wrap: anywhere; \}/)
    // A catalog toolbar wraps its buttons in a narrow document.
    expect(css).toMatch(/\n\.ssis-references-bar \{ display: flex; flex-wrap: wrap;/)
  })

  it('puts a catalog page\'s problem in its middle, and draws a critical badge and a refused password in the error colour', () => {
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/\n\.ssis-catalog-problem \{ display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: safe center;[^}]* height: 100%;/)
    expect(css).toMatch(/\n\.ssis-catalog-problem > \.inline-error \{ flex-direction: column; align-items: center;[^}]*text-align: center; \}/)
    expect(css).toMatch(/\n\.ssis-catalog-problem \.inline-error-actions \{ justify-content: center; \}/)
    expect(css).toMatch(/\n\.create-catalog-dialog input\[aria-invalid="true"\] \{ border-color: var\(--varia-errorForeground\); \}/)
    expect(css).toMatch(/\n\.ssis-exec-badge \{[^}]*border: 1px solid var\(--varia-panel-border\);/)
    expect(css).toMatch(/\n\.ssis-exec-badge\[data-tone="critical"\] \{ border-color: var\(--varia-errorForeground\); color: var\(--varia-errorForeground\); \}/)
  })

  it('keeps Create Catalog one height with room for its answers, and greys every option that cannot change the same way', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.connection-modal\.create-catalog-dialog \{ height: min\(/)
    expect(css).toMatch(/\.create-catalog-status \{[^}]*min-height: calc\(2 \* var\(--varia-line-xs\)\);/)
    const dialog = read('src', 'renderer', 'src', 'ssis', 'CreateCatalogDialog.tsx')
    // A long answer is outside the scroll, over the footer.
    expect(sliceBetween(dialog, '{open.setup && outcome}', '<DialogFooter', 'CreateCatalogDialog.tsx')).not.toContain('</section>')
    expect(css).toContain('\nlabel.checkbox-label:has(input:disabled) { color: var(--varia-disabledForeground); }')
    expect(css.match(/[^\n]*\.checkbox-label:has\((?:> )?input:disabled\)[^\n]*/g)).toHaveLength(2)
    // The label of a field that cannot change is greyed with it, under forced colors too.
    const label = '\n(?:@media \\(forced-colors: active\\) \\{ )?:is\\(\\.new-login-page, \\.create-catalog-dialog\\) \\.property-row:has\\(:is\\(input, select\\):disabled\\) > label:not\\(\\.checkbox-label\\) \\{ color: '
    expect(css).toMatch(new RegExp(`${label}var\\(--varia-disabledForeground\\); \\}`))
    expect(css).toMatch(new RegExp(`${label}GrayText; \\}`))
  })

  it('keeps the Query History header stable and its controls on non-wrapping rows', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const panel = read('src', 'renderer', 'src', 'history', 'QueryHistoryPanel.tsx')
    for (const name of ['qh-filters', 'qh-detail-toolbar', 'qh-detail-meta']) {
      expect(panel).toContain(`<ScrollStrip className="${name}"`)
    }
    expect(panel).toContain('<ScrollStrip className="qh-header-left"')
    for (const selector of ['.qh-panel .document-header', '.qh-panel .document-heading', '.qh-header-actions', '.scroll-strip-content', '.qh-diff-bar']) {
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

  it('mounts nothing above the Activity Monitor tiles or a pane\'s grid for a failed sample or an answer, and lays Details over the page', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const monitor = read('src', 'renderer', 'src', 'activity', 'ActivityMonitor.tsx')
    const body = sliceBetween(monitor, 'className="activity-body"', '<Tiles', 'ActivityMonitor.tsx')
    expect(body.match(/<[A-Z]\w*/g) ?? []).toEqual([])
    // The one message there is why the monitor cannot show this server; one that stopped says so at the end of its server line.
    expect(body.match(/\{[^}]*\}/g)).toEqual(['{!stoppedNotice && banner}'])
    expect(monitor).toContain('factsEnd={stoppedNotice ? banner : undefined}')
    expect(monitor).not.toMatch(/case 'failing'/)
    const pane = read('src', 'renderer', 'src', 'activity', 'panes', 'PaneState.tsx')
    expect(pane).toContain('{problem && !hasRows && <InlineError')
    for (const name of ['ProcessesPane', 'RecentQueriesPane', 'ResourcePanes', 'SessionTablePanes', 'TempDbMemoryPane']) {
      const source = read('src', 'renderer', 'src', 'activity', 'panes', `${name}.tsx`)
      expect(source.match(/<PaneStatus /g)?.length, name).toBe(source.match(/<PaneState /g)?.length)
    }
    // The Stale chip replaces the age in a slot as tall as it, which in a narrow document is a line of its own.
    expect(css).toMatch(/^\.activity-state \{[^}]*\bmin-height: 20px;/m)
    expect(css).toMatch(/@container \(max-width: 640px\) \{ \.activity-state \{ flex: 1 0 100%; \} \}/)
    // A narrow pane's pinned buttons are icons that keep their names, so the choices beside them keep the row.
    expect(css).toMatch(/^\.scroll-strip\.activity-pane-strip \{ container: activity-tools \/ inline-size; \}/m)
    expect(css).toMatch(/@container activity-tools \(max-width: 560px\) \{\s*\.scroll-strip-end > \.activity-tool:not\(\.icon-only\) \{[^}]*width: var\(--varia-control\);[^}]*\}\s*\.scroll-strip-end > \.activity-tool:not\(\.icon-only\) > span:last-child \{[^}]*clip-path: inset\(50%\);/)
    // Beside the filter box they are icons sooner: side by side in a 1920 px window the view chips need the room.
    expect(css).toMatch(/@container activity-tools \(max-width: 1120px\) \{\s*\.scroll-strip-end > \.activity-filter-box ~ \.activity-tool:not\(\.icon-only\) \{[^}]*width: var\(--varia-control\);[^}]*\}\s*\.scroll-strip-end > \.activity-filter-box ~ \.activity-tool:not\(\.icon-only\) > span:last-child \{[^}]*clip-path: inset\(50%\);/)
    // Narrower still the filter box is an icon that opens over the choices: its margin takes back all but the icon's width.
    const narrowest = css.match(/@container activity-tools \(max-width: 420px\) \{\n([\s\S]*?)\n\}/)?.[1]
    expect(narrowest).toMatch(/> \.activity-filter-box \{[^}]*width: var\(--filter-box-open\);[^}]*margin-left: calc\(var\(--varia-control\) - var\(--filter-box-open\)\);/)
    expect(narrowest).toMatch(/> \.activity-filter-box:not\(:focus-within\) \{[^}]*width: var\(--varia-control\); margin-left: 0;/)
    // Its text is hidden there, so the icon is lit while it holds a filter, in high contrast too.
    const lit = '\\.scroll-strip-end > \\.activity-filter-box:not\\(:focus-within\\):has\\(> input:not\\(:placeholder-shown\\)\\) \\{'
    expect(narrowest).toMatch(new RegExp(`${lit} background: var\\(--varia-chip-activeBackground\\); color: var\\(--varia-chip-activeForeground\\);`))
    expect(css).toMatch(new RegExp(`@media \\(forced-colors: active\\) \\{(?:(?!\\n\\})[\\s\\S])*@container activity-tools \\(max-width: 420px\\) \\{ ${lit} forced-color-adjust: none; background: Highlight; color: HighlightText;`))
    // The lines of a row of tiles are the grid's, so a longer caption or a missing figure moves no value out of line.
    expect(css).toMatch(/^\.activity-tile, \.activity-tile > \.tile \{[^}]*grid-row: span 4;[^}]*grid-template-rows: subgrid;/m)
    // The threshold icon indents one line of the caption, not all of them, so a crossing seldom makes the row of tiles taller.
    expect(css).toMatch(/^\.activity-tile \.tile-caption > \[data-icon\] \{ position: absolute;/m)
    expect(css).toMatch(/^\.activity-tile \.tile-caption > \[data-icon\] \+ \.tile-caption-text \{ text-indent: /m)
    // A chart's button is as wide as its longer name, so pressing it moves nothing beside it; an ordinary disconnect is not an error.
    expect(css).toMatch(/^\.live-chart-toggle\[data-label\]::after \{ content: attr\(data-label\) \/ ''; display: block; height: 0; overflow: hidden; visibility: hidden; \}/m)
    expect(css).toMatch(/^\.inline-error\[data-state\] > \.codicon \{ color: var\(--varia-descriptionForeground\); \}/m)
    const details = css.match(/^\.activity-details \{([^}]*)\}/m)?.[1]
    expect(details).toMatch(/\bposition: absolute;/)
    expect(details).toMatch(/\bmax-width: 100%;/)
    expect(css).toMatch(/^\.activity-layout \{ position: relative; \}/m)
    // The panes' own layers (a note over a grid) are stacked in the page's content, never against Details.
    expect(css).toMatch(/^\.activity-layout > \.document-content \{[^}]*\bisolation: isolate;/m)
    // In a short document the charts shrink to their floor before the panes give up any room.
    expect(css).toMatch(/^\.activity-charts \{[^}]*\bflex: 0 1000 auto;/m)
    // Before it becomes an icon the filter box is smaller, so a choice beside it stays readable.
    expect(css).toMatch(/@container activity-tools \(max-width: 480px\) \{ \.scroll-strip-end > \.activity-filter-box \{ width: 110px; min-width: 110px; \} \}/)
    // The Stale chip is a button, and button:hover:not(:disabled) outranks a lone state rule: it would turn gray under the pointer.
    for (const states of [[], ['[aria-expanded="true"]'], [':hover', ':not(:disabled)'], ['[aria-expanded="true"]', ':hover', ':not(:disabled)']]) {
      const chip = computed(['button', '.state-chip-trigger', '.stale-badge', '[data-stale]', ...states])
      expect([chip.get('background-color'), chip.get('color')], states.join('')).toEqual(['var(--varia-live-staleBackground)', 'var(--varia-live-staleForeground)'])
    }
    // The sampling cost keeps its width from the dash to its first figure, so the header's controls stay put.
    expect(css).toMatch(/^\.activity-cost-value \{ min-width: 7ch; \}/m)
    // A chart's table has the legend's line too, and in its title row the sample count gives way before the title.
    expect(css).toMatch(/^\.live-chart\[data-table\] > \.live-chart-canvas, \.live-chart\[data-table\] > \.live-chart-legend \{ display: none; \}/m)
    expect(css).toMatch(/^\.activity-chart-title \{ flex: 0 1 auto;/m)
    expect(css).toMatch(/^\.activity-chart-caption \{ flex: 1 1 0; min-width: 0;/m)
  })

  it('keeps the Query Store list and chart as tall as their dividers say, so the Script drawer takes room only from the plan', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = (selector: string) => css.match(new RegExp(`^\\${selector} \\{([^}]*)\\}`, 'm'))?.[1]
    expect(rule('.qs-ranked-pane')).toMatch(/\bflex: none;/)
    expect(rule('.qs-chart-section')).toMatch(/\bflex: none;/)
    expect(rule('.qs-plan-viewer-wrap')).toMatch(/\bflex: 1 0 240px;/)
    // The plan before the selected one lies over it, dimmed, or its empty viewer would show until it is drawn.
    expect(rule('.qs-plan-stage')).toMatch(/\bposition: relative;/)
    expect(rule('.qs-plan-layer')).toMatch(/\bposition: absolute; inset: 0;.*\bbackground: var\(--varia-editor-background\);/)
    expect(css).toMatch(/^\.qs-plan-layer\[data-previous\] \{ z-index: 1; \}/m)
    expect(css).toMatch(/^\.qs-plan-layer\[data-previous\] > \.plan-viewer \{ opacity: \.5;/m)
    // The timeline and the actions wait the same way, dimming only when the answer takes long enough to see.
    expect(css).toMatch(/^\.qs-chart-panel\[data-previous\], \.qs-plan-bar-left\[data-previous\], [^{]*\.qs-btn:disabled[^{]* \{ opacity: \.5; transition: opacity var\(--varia-motion-base\) var\(--varia-motion-delay\); \}/m)
    // Its scroll bar's track is always there: nothing changes width as the page starts to scroll, and the sections' lines end at a line.
    expect(rule('.qs-split')).toMatch(/\boverflow: hidden scroll;/)
    expect(css).toMatch(/\.qs-split::-webkit-scrollbar-track \{ border-inline-start: 1px solid var\(--varia-panel-border\); \}/)
  })

  it('shows Query Store\'s pressed Script button as chosen, also under the pointer', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/^\.qs-btn\[aria-pressed="true"\], \.qs-btn\[aria-pressed="true"\]:hover:not\(:disabled\) \{ background: var\(--varia-list-activeSelectionBackground\); color: var\(--varia-list-activeSelectionForeground\);/m)
  })

  it('writes every time in Activity Monitor, plans and Query Store with the shared 24-hour clock', () => {
    const files = ['activity', 'live', 'plans', 'query-store'].flatMap(folder => readdirSync(join('src', 'renderer', 'src', folder), { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).map(name => join(folder, name)))
    expect(files.length).toBeGreaterThan(40)
    // The system's own format is 12-hour on many computers. Numbers may use toLocaleString; dates may not.
    const own = /toLocale(?:Time|Date)String|Intl\.DateTimeFormat|(?:new Date\(.*\)|(?:At|[dD]ate|[tT]ime))\.toLocaleString/
    expect(files.filter(name => own.test(read('src', 'renderer', 'src', name)))).toEqual([])
    for (const bad of ['new Date(entry.context.startedAt).toLocaleString()', 'new Date(result.readAt).toLocaleTimeString()', 'date.toLocaleString()']) expect(bad).toMatch(own)
  })
})
