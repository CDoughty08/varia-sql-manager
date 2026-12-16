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
    review: <>
      <p>On a connected tab, try <code>SELECT 42</code>. Clear any selection, show hints and choose <strong>Run this statement</strong>. Check the destination and SQL before continuing. Press Escape to cancel.</p>
      <p>Choose when to show <SettingRef id="textEditor.queryHints.run.mode" />. Leave <SettingRef id="textEditor.queryHints.run.readsOnly" /> on to limit Run to simple reads with no unverified dependencies. Turning it off allows writes too.</p>
      <p>Run needs a verified session and an exact statement. If formatting changes the SQL or you switch tabs, choose Run again to review it. BigQuery requires a fresh estimate.</p>
    </>,
    revisit: <>
      <p>Enable the run hints you want before using <CommandRef id="query.execute" context="queryEditor" /> on a single statement. Set <SettingRef id="textEditor.queryHints.lastRun.mode" />, <SettingRef id="textEditor.queryHints.duration.mode" /> and <SettingRef id="textEditor.queryHints.rowCount.mode" /> independently.</p>
      <p>Check whether a count says returned, read, retained or affected. A trigger can contribute to an affected count. A windowed result can show the total in BigQuery.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.viewResults.mode" /> for a link back to the retained grid. Hiding output keeps the link. Closing the grid removes it. With <SettingRef id="textEditor.queryHints.viewJob.mode" /> you can also open the verified job in My jobs. Choosing the link fetches details. Neither action reruns SQL.</p>
      <p>When <SettingRef id="environment.queryHistory.enabled" /> is on, <SettingRef id="textEditor.queryHints.viewHistory.mode" /> links to the saved entry. Choose <SettingRef id="textEditor.queryHints.viewHistory.includeBatch" /> for a link to a whole run. Use Show all entries to return to the full list.</p>
      <p>For SQL Server, enable <SettingRef id="textEditor.queryHints.viewPlan.mode" /> and choose <SettingRef id="textEditor.queryHints.viewPlan.kind" />. Use <CommandRef id="query.includeActualPlan" context="queryEditor" /> before running SQL or <CommandRef id="query.estimatePlan" context="queryEditor" /> to compile it. The links open retained snapshots in Plan History. Turning off a plan hint clears its links and keeps the snapshots. An estimate has no execution time or row count.</p>
      <p>With <SettingRef id="textEditor.queryHints.resultSchema" />, labels marked Execution result use metadata from the matching SELECT. Editing the SQL, changing sessions or starting another run can clear the hints. A script or a session with uncertain defaults may have none.</p>
    </>,
    inspect: <>
      <p>In a new SQL Server query with one simple SELECT without comments or wildcards, clear any selection and choose <CommandRef id="editor.describeOutputSchema" context="queryEditor" />. Check the server and database first. For a supported query, confirming sends the entire document, including literals, to SQL Server for metadata. Cancel leaves it local.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.describeSchema.mode" /> to show the action in the editor. To use the response beside the outputs, enable both <SettingRef id="textEditor.queryHints.describedSchema" /> and <SettingRef id="textEditor.queryHints.describeSchema.inline" />. The ordinary type and nullability filters still apply.</p>
      <p>In BigQuery, <SettingRef id="textEditor.queryHints.scanBytes.mode" />, <SettingRef id="textEditor.queryHints.scanCost.mode" /> and <SettingRef id="textEditor.queryHints.estimateDetails.mode" /> reuse a matching editor estimate. Choose View estimate for its scope and any caveats. Bytes only also hides prices in details.</p>
      <p>Use <SettingRef id="textEditor.queryHints.estimatedSchema" /> to include verified dry-run output metadata in type and nullability hints. Turning it off keeps the matching scan estimate. Enabling it waits for the next ordinary estimate.</p>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to find a label or see its source when space is tight. Choose a label to move the caret, or choose an action to open a grid, plan, history entry or job details.</p>
    </>,
    trace: <>
      <p>Choose <SettingRef id="textEditor.queryHints.lineage.mode" /> to follow an alias through a common table expression or derived table. For example, if <code>sales.amount</code> comes from <code>Orders.Total</code>, Nearest shows <code>sales.amount</code> and Base shows <code>Orders.Total</code>. Limit the number of steps or summarize multiple sources.</p>
      <p>GoogleSQL can also match branches by name. Use <SettingRef id="textEditor.queryHints.setMapping.byName" /> to see the matching position in the first branch when columns change order.</p>
      <p>In <code>INSERT INTO Orders (price, tax) SELECT tax, price FROM Incoming</code>, the first value goes into <code>price</code>. Use <SettingRef id="textEditor.queryHints.insertTarget.mode" /> to spot a swap like this. For VALUES, you can label the first row or all rows.</p>
      <p>Use <SettingRef id="textEditor.queryHints.setMapping.mode" /> to compare each branch with the first in a positional UNION, INTERSECT or EXCEPT. A type beside an expression describes that input. A missing target list, an unknown wildcard width or a different column count can leave positions unlabelled.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.trace.mode" /> and <SettingRef id="textEditor.queryHints.trace.trigger" /> independently of the labels. To start manually, place the caret on a column and choose <CommandRef id="editor.traceQueryColumn" context="queryEditor" />. Use <CommandRef id="editor.inspectQueryTrace" context="queryEditor" /> to list the linked locations.</p>
      <p>Move with <CommandRef id="editor.nextQueryTrace" context="queryEditor" /> and <CommandRef id="editor.previousQueryTrace" context="queryEditor" />. Use <CommandRef id="editor.returnQueryTrace" context="queryEditor" /> to return to your original selection. Press Escape or choose <CommandRef id="editor.clearQueryTrace" context="queryEditor" /> to clear highlights. Editing the SQL also clears a pinned trace.</p>
    </>,
    preview: <>
      <p>Try <code>WITH prices AS (SELECT 5 AS price) SELECT * FROM prices</code>. Use <CommandRef id="editor.showQueryHints" context="queryEditor" /> and choose the preview beside <code>prices</code>. With the caret in that definition, you can also use <CommandRef id="editor.previewQueryCte" context="queryEditor" />.</p>
      <p>Check the destination and the generated SELECT. The review includes only the definitions needed by the selected CTE. Opening it runs no SQL. A disconnected tab, a join or an unresolved column can limit you to inspection.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.ctePreview.mode" />, <SettingRef id="textEditor.queryHints.ctePreview.rows" /> and <SettingRef id="textEditor.queryHints.ctePreview.review" /> independently. A row limit does not cap BigQuery charges.</p>
      <p>Choose <strong>Run preview</strong> for a verified read. It replaces the source tab’s results and uses its usual safety, cost and history settings. Error lines open the generated SQL.</p>
    </>
  }} />
}
