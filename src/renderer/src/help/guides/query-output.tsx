import GuidePage from '../GuidePage'
import type { GuideProps } from '../HelpDocument'
import { CommandRef, SettingRef } from '../References'

export default function QueryOutputGuide({ documentId }: GuideProps) {
  return <GuidePage id="query-output" documentId={documentId} content={{
    find: <>
      <p>Start a tab shortcut over a tab’s menu to act on that tab. If you close another tab from its menu or cancel a tab drag, you can continue typing in your query.</p>
      <p>Each query keeps its own results, messages and plans. Start in a query tab. New and restored tabs start with output hidden. Running a query opens its output, even if you switch tabs before it finishes.</p>
      <p>Use <CommandRef id="view.toggleResultsPane" context="queryEditor" /> to show or hide output for this query. Hiding keeps the rows. If you hide a running query’s output, ordinary completion opens it again without switching you away from your work.</p>
      <p>When hidden output has content, choose <strong>Output Hidden</strong> on the Query Bar. A dot marks new output and an error icon flags a problem. In a narrow editor, look for the icon alone.</p>
      <p>Use <CommandRef id="window.switchPane" context="queryEditor" /> to move from the query text to the selected output view. Use it again to return to the text. With an output tab focused, use the arrow keys, Home or End to change views.</p>
    </>,
    arrange: <>
      <p>To read two queries side by side, open both tabs in the same group. Select the second and choose <CommandRef id="editor.splitRight" context="queryEditor" />. You can keep a grid visible in one group and inspect errors in the other. Click in a query’s output to make that query active.</p>
      <p>You can also drag a tab onto a side of the docking compass to split the group. Switching between SQL and SSIS cancels the drag and leaves the tab where it was.</p>
      <p>For another monitor, use <CommandRef id="editor.moveToNewWindow" context="queryEditor" />. The query and output move together. On its tab, choose <CommandRef id="editor.moveToMainWindow" context="queryEditor" /> to bring both back.</p>
      <p>Use <CommandRef id="view.toggleOutputPosition" context="queryEditor" /> to switch between below and to the right of the editor. If the editor gets too narrow, output moves below until you widen it. A Cross-Engine query always shares one output below both dialects.</p>
      <p>Drag the divider to resize output, or focus it and press the arrow keys. Home minimizes the space for output and End maximizes it. Double-click the divider or press Enter to reset its size. Each query remembers its choice. The next query starts with the last position you chose. Varia also remembers separate sizes for output below and to the right.</p>
      <p>The optional query status bar describes the query you see in the main window, also while you work in a query’s own window. When placed at the bottom it sits below the output. Separate query windows have their own footer.</p>
      <p><SettingRef id="textEditor.statusBar.queryWindow" ownLine /></p>
      <p><SettingRef id="textEditor.statusBar.location" ownLine /></p>
    </>,
    views: <>
      <p>Try <CommandRef id="window.results" context="queryEditor" /> for rows or <CommandRef id="window.messages" context="queryEditor" /> for errors and completion details. If the requested view has no content, the current view or an empty hint appears instead.</p>
      <p>If you open <strong>TXN</strong>, commit or roll back after a session ends, check the error in <strong>Messages</strong>. A completed query can still have an unconfirmed commit. Check the data before repeating the work.</p>
      <p>Only available views have tabs. An ordinary run starts on Messages and switches to Results as rows arrive. If Results is showing when you run the query again, it stays open instead, with its tools disabled until the first result arrives, and the run ends on Messages if it returns no result set. A view you choose while a query runs stays selected if that run has something to show there.</p>
      <p>For a single SQL Server target, use <CommandRef id="query.estimatePlan" context="queryEditor" /> to compile a plan without running the query. Or choose <CommandRef id="query.includeActualPlan" context="queryEditor" /> or <CommandRef id="query.includeLivePlan" context="queryEditor" /> before executing it.</p>
      <p><CommandRef id="window.plan" context="queryEditor" /> becomes available for a SQL Server estimate, a captured or live plan, a plan returned by the query, or any completed BigQuery query (which renders its Stage DAG, Slot Timeline, and stage steps on demand). BigQuery cost estimates appear beside Execute.</p>
      <p>For client timings, turn on <CommandRef id="query.includeClientStatistics" context="queryEditor" /> before running a single SQL Server query. <CommandRef id="window.statistics" context="queryEditor" /> becomes available after the first sample finishes, even if some metrics are unavailable. Turning collection off keeps earlier samples. Reset clears them.</p>
    </>,
    release: <>
      <p>To keep a copy before you run the query again, choose <CommandRef id="output.saveResultsAs" context="resultsGrid" />. If Results is out of view when the save finishes, use <strong>Show results</strong> in the notification to return to that query while the original result is still available.</p>
      <p>For a BigQuery result, select cells and use <CommandRef id="output.copyAsSqlInsert" context="resultsGrid" />. The statement keeps types such as JSON, arrays and structs. Check the destination table before running it. If a nested value is incomplete or unsupported, leave out the named column or convert it to a scalar in your query.</p>
      <p><CommandRef id="output.closeResult" context="resultsGrid" /> releases one result. Closing a table also closes its Pivot. <CommandRef id="output.closeResults" context="resultsGrid" /> releases the whole run’s results and keeps Messages. For a running BigQuery job, you may be asked whether to cancel the job or leave it running.</p>
      <p>Closing a query releases its output. <CommandRef id="window.planHistory" context="workbench" /> keeps retained plan snapshots for this window even after their query closes. Save any XML you need before closing or reloading the window.</p>
    </>
  }} />
}
