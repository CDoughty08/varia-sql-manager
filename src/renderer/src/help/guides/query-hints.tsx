import GuidePage from '../GuidePage'
import type { GuideProps } from '../HelpDocument'
import { CommandRef, SettingRef } from '../References'

export default function QueryHintsGuide({ documentId }: GuideProps) {
  return <GuidePage id="query-hints" documentId={documentId} content={{
    read: <>
      <p>Open a query for one target. Pause after typing to see small labels alongside SQL. You can read them without running the query. Copied SQL contains only the text you typed.</p>
      <figure className="help-sample">
        <figcaption>Sample · the second output determines the sort order</figcaption>
        <pre aria-label="Sample SQL"><code>{'SELECT 1 AS aisle, 2 AS shelf\nORDER BY 2'}</code></pre>
        <p>With types and sort positions visible, both numbers in the SELECT have type <code>int</code> in SQL Server and <code>INT64</code> in GoogleSQL. The last <code>2</code> points to <code>shelf</code>.</p>
        <p>This fixed example assumes local inference and alias labels. No SQL is sent. Your editor follows the settings below.</p>
      </figure>
      <p>Direct columns need current schema information. An expression with no label may have an unknown type or be outside the visibility filters.</p>
    </>,
    choose: <>
      <p>Start with <SettingRef id="textEditor.queryHints.enabled" />. Choose visibility separately for <SettingRef id="textEditor.queryHints.outputType.mode" />, <SettingRef id="textEditor.queryHints.nullability.mode" /> and <SettingRef id="textEditor.queryHints.ordinal.mode" />.</p>
      <p>Choose Always for types to see every known direct column. Use <SettingRef id="textEditor.queryHints.appearance.align" /> to line up labels across neighboring rows.</p>
      <p>Override a choice by engine, or use <CommandRef id="editor.setQueryHintMode" context="queryEditor" /> for one tab. Silence that tab with <CommandRef id="editor.toggleQueryHints" context="queryEditor" />.</p>
    </>,
    revisit: <>
      <p>Enable the run hints you want before using <CommandRef id="query.execute" context="queryEditor" />. Set <SettingRef id="textEditor.queryHints.lastRun.mode" />, <SettingRef id="textEditor.queryHints.duration.mode" /> and <SettingRef id="textEditor.queryHints.rowCount.mode" /> independently.</p>
      <p>Check whether a count says returned, read, retained or affected. A trigger can contribute to an affected count. A windowed result can show the total in BigQuery.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.viewResults.mode" /> for a link back to the retained grid. Hiding output keeps the link. Closing the grid removes it. With <SettingRef id="textEditor.queryHints.viewJob.mode" /> you can also open the verified job in My jobs. Choosing the link fetches details. Neither action reruns SQL.</p>
      <p>For a sequence of SELECTs, use the result number beside a statement to open its grid. The number follows the Results pane. Turn on <SettingRef id="textEditor.queryHints.viewResults.includeBatch" /> for a picker with the line and column of each available result.</p>
      <p>Choose whole-run labels separately for Last run with <SettingRef id="textEditor.queryHints.lastRun.includeBatch" />, Duration with <SettingRef id="textEditor.queryHints.duration.includeBatch" /> and Row count with <SettingRef id="textEditor.queryHints.rowCount.includeBatch" />. Time covers the entire run. A total needs a verified result for every SELECT.</p>
      <p>In BigQuery, follow the script link to the parent job. Use <SettingRef id="textEditor.queryHints.viewJob.children" /> to show each verified child job. Missing children or uncertain source locations can leave only a script summary.</p>
      <p>When <SettingRef id="environment.queryHistory.enabled" /> is on, <SettingRef id="textEditor.queryHints.viewHistory.mode" /> links to the saved entry. Choose <SettingRef id="textEditor.queryHints.viewHistory.includeBatch" /> for a link to a whole run. Use Show all entries to return to the full list.</p>
      <p>For SQL Server, enable <SettingRef id="textEditor.queryHints.viewPlan.mode" /> and choose <SettingRef id="textEditor.queryHints.viewPlan.kind" />. Use <CommandRef id="query.includeActualPlan" context="queryEditor" /> before running SQL or <CommandRef id="query.estimatePlan" context="queryEditor" /> to compile it. The links open retained snapshots in Plan History. Turning off a plan hint clears its links and keeps the snapshots. An estimate has no execution time or row count.</p>
      <p>With <SettingRef id="textEditor.queryHints.resultSchema" />, labels marked Execution result use metadata from the matching SELECT. Editing the SQL, changing sessions or starting another run can clear the hints. A script that mixes reads and writes or a session with uncertain defaults may have none.</p>
    </>,
    inspect: <>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to find a label or see its source when space is tight. Choose a label to move the caret, or choose an action to open a grid, plan, history entry or job details.</p>
    </>
  }} />
}
