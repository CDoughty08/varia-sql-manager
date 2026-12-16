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
      <p>In a connected BigQuery tab, try <code>SELECT @input AS example</code>. Open the Parameters chip, choose <code>INT64</code> and enter <code>42</code>. With output types visible, the hint shows <code>INT64</code>. Changing the value to <code>43</code> clears the previous estimate and inline run links. If dry runs are enabled while editing, pause to see a new estimate for the document.</p>
      <p>Direct columns need current schema information. An expression with no label may have an unknown type or be outside the visibility filters.</p>
      <p>For <code>SELECT *</code>, choose <SettingRef id="textEditor.queryHints.starCount.mode" /> for the count and <SettingRef id="textEditor.queryHints.starPreview.mode" /> for an ordered preview. Both require a complete list. Opening the preview leaves the SQL unchanged.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.starAction.mode" /> for a shortcut to the existing Expand * Quick Fix. It uses the same formatting and confirmation limit. Undo restores the wildcard.</p>
      <p>When BigQuery flags a wide table and the index is current, the same shortcut can appear beside the star. If the cached column list expires, use the regular Quick Fix. Turning off the shortcut leaves the cost advisory available.</p>
    </>,
    choose: <>
      <p>Start with <SettingRef id="textEditor.queryHints.enabled" />. Choose visibility separately for <SettingRef id="textEditor.queryHints.outputType.mode" />, <SettingRef id="textEditor.queryHints.nullability.mode" /> and <SettingRef id="textEditor.queryHints.ordinal.mode" />.</p>
      <p>Choose Always for types to see every known direct column. Use <SettingRef id="textEditor.queryHints.appearance.align" /> to line up labels.</p>
      <p>Choose <strong>Statement</strong> to align output labels with positions in <code>ORDER BY</code> and, in GoogleSQL, <code>GROUP BY</code>. Choose <strong>Projection group</strong> for consecutive outputs only, <strong>Editor</strong> to align across queries, or <strong>Off</strong> to keep each label beside its expression.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.outputType.computed" />, <SettingRef id="textEditor.queryHints.outputType.aggregates" /> and <SettingRef id="textEditor.queryHints.outputType.windows" /> separately. For a SQL Server <code>decimal(12,2)</code> price, <code>SUM(price)</code> returns <code>decimal(38,2)</code>.</p>
      <p>A <code>LEFT JOIN</code> can make a required column on the right nullable. Choose Changed only in <SettingRef id="textEditor.queryHints.nullability.states" /> to focus on those columns. Turn on <SettingRef id="textEditor.queryHints.nullability.origin" /> to include the original <code>NOT NULL</code> state.</p>
      <p>In GoogleSQL, <code>SELECT [item], item.x FROM UNNEST([STRUCT(7 AS x)]) AS item</code> projects an array and an integer. Set <SettingRef id="textEditor.queryHints.outputType.depth" /> to 0 for <code>ARRAY</code>, 1 for <code>ARRAY&lt;STRUCT&gt;</code> or 2 for <code>ARRAY&lt;STRUCT&lt;INT64&gt;&gt;</code>. The field <code>item.x</code> stays <code>INT64</code>.</p>
      <p>Override a choice by engine, or use <CommandRef id="editor.setQueryHintMode" context="queryEditor" /> for one tab. Silence that tab with <CommandRef id="editor.toggleQueryHints" context="queryEditor" />.</p>
      <p>Open <SettingRef id="textEditor.queryHints.appearance.style" /> to set a common style, size and opacity. To put brackets around types alone, select <strong>Output type</strong> under <strong>Customize a hint</strong> and choose <strong>Brackets</strong>. The preview shows <code>[tinyint]</code>. Choose <strong>Inherit</strong> to follow the shared style again.</p>
      <p>Check the previews on both built-in themes. Pick a color for either theme or clear the field to follow the theme. <strong>Reset appearance</strong> restores that hint’s defaults and keeps its visibility.</p>
      <p>Use <SettingRef id="textEditor.queryHints.argument.mode" /> to check positional arguments. In <code>SUBSTRING('Seattle', 2, 3)</code>, SQL Server starts at position 2 and takes 3 characters. Limit labels to literals with <SettingRef id="textEditor.queryHints.argument.literalsOnly" />.</p>
      <p>Use <SettingRef id="textEditor.queryHints.relationship.mode" /> to see a declared foreign key between two joined tables. BigQuery keys are unenforced. With <SettingRef id="textEditor.queryHints.partialKey.mode" />, a join on CustomerId can remind you that a composite key also uses TenantId. Choose <SettingRef id="textEditor.queryHints.partialKey.predicate" /> to inspect the missing comparison when it fits. Decide whether it belongs in this query before editing.</p>
    </>,
    review: <>
      <p>On a connected tab, try <code>SELECT 42</code>. Clear any selection, show hints and choose <strong>Run this statement</strong>. Check the destination and SQL before continuing. Press Escape to cancel.</p>
      <p>Choose when to show <SettingRef id="textEditor.queryHints.run.mode" />. Leave <SettingRef id="textEditor.queryHints.run.readsOnly" /> on to limit Run to simple reads with no unverified dependencies. Turning it off allows writes too.</p>
      <p>Run needs a verified session and an exact statement. If formatting changes the SQL or you switch tabs, choose Run again to review it. BigQuery requires a fresh estimate.</p>
    </>,
    revisit: <>
      <p>Enable the run hints you want before using <CommandRef id="query.execute" context="queryEditor" />. Set <SettingRef id="textEditor.queryHints.lastRun.mode" />, <SettingRef id="textEditor.queryHints.duration.mode" /> and <SettingRef id="textEditor.queryHints.rowCount.mode" /> independently.</p>
      <p>Check whether a count says returned, read, retained or affected. A trigger can contribute to an affected count. A windowed result can show the total in BigQuery.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.viewResults.mode" /> for a link back to the retained grid. Hiding output keeps the link. Closing the grid removes it. With <SettingRef id="textEditor.queryHints.viewJob.mode" /> you can also open the verified job in My jobs. Choosing the link fetches details. Neither action reruns SQL.</p>
      <p>For a sequence of SELECTs, use the result number beside a statement to open its grid. The number follows the Results pane. Turn on <SettingRef id="textEditor.queryHints.viewResults.includeBatch" /> for a picker with the line and column of each available result.</p>
      <p>Choose whole-run labels separately for Last run with <SettingRef id="textEditor.queryHints.lastRun.includeBatch" />, Duration with <SettingRef id="textEditor.queryHints.duration.includeBatch" /> and Row count with <SettingRef id="textEditor.queryHints.rowCount.includeBatch" />. Time covers the entire run. A total needs a verified result for every SELECT.</p>
      <p>In BigQuery, follow the script link to the parent job. Use <SettingRef id="textEditor.queryHints.viewJob.children" /> to show each verified child job. If one child omits its total, the others can still show theirs. Missing children or uncertain source locations can leave only a script summary.</p>
      <p>When <SettingRef id="environment.queryHistory.enabled" /> is on, <SettingRef id="textEditor.queryHints.viewHistory.mode" /> links to the saved entry. Choose <SettingRef id="textEditor.queryHints.viewHistory.includeBatch" /> for a link to a whole run. Use Show all entries to return to the full list.</p>
      <p>For SQL Server, enable <SettingRef id="textEditor.queryHints.viewPlan.mode" /> and choose <SettingRef id="textEditor.queryHints.viewPlan.kind" />. Use <CommandRef id="query.includeActualPlan" context="queryEditor" /> before running SQL or <CommandRef id="query.estimatePlan" context="queryEditor" /> to compile it. The links open retained snapshots in Plan History. Turning off a plan hint clears its links and keeps the snapshots. An estimate has no execution time or row count.</p>
      <p>For a single BigQuery statement, choose <strong>Check plan</strong> to fetch stages without running the query again. If another run hint kept the job, you can turn on the plan hint after the run. Use <SettingRef id="textEditor.queryHints.viewPlan.showJobId" /> to include the job ID. A cache hit or script may have no link. If BigQuery returns no stages, the editor stays open. Moving the caret or switching tabs while the plan loads cancels navigation.</p>
      <p>With <SettingRef id="textEditor.queryHints.resultSchema" />, labels marked Execution result use metadata from the matching SELECT. Editing the SQL, changing sessions or starting another run can clear the hints. A script that mixes reads and writes or a session with uncertain defaults may have none.</p>
    </>,
    inspect: <>
      <p>In a new SQL Server query with one simple SELECT without comments or wildcards, clear any selection and choose <CommandRef id="editor.describeOutputSchema" context="queryEditor" />. Check the server and database first. For a supported query, confirming sends the entire document, including literals, to SQL Server for metadata. Cancel leaves it local.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.describeSchema.mode" /> to show the action in the editor. To use the response beside the outputs, enable both <SettingRef id="textEditor.queryHints.describedSchema" /> and <SettingRef id="textEditor.queryHints.describeSchema.inline" />. The ordinary type and nullability filters still apply.</p>
      <p>In BigQuery, <SettingRef id="textEditor.queryHints.scanBytes.mode" />, <SettingRef id="textEditor.queryHints.scanCost.mode" /> and <SettingRef id="textEditor.queryHints.estimateDetails.mode" /> reuse a matching editor estimate. Choose View estimate for its scope and any caveats. Bytes only also hides prices in details.</p>
      <p>Use <SettingRef id="textEditor.queryHints.estimatedSchema" /> to include verified dry-run output metadata in type and nullability hints. Turning it off keeps the matching scan estimate. Enabling it waits for the next ordinary estimate.</p>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to find a label or see its source when space is tight. Choose a label to move the caret, or choose an action to open a grid, plan, history entry or job details.</p>
    </>,
    schema: <>
      <figure className="help-sample">
        <figcaption>Sample · follow a common table expression (CTE)</figcaption>
        <pre aria-label="Sample CTE"><code>{'WITH sales AS (SELECT 1 AS id)\nSELECT id FROM sales'}</code></pre>
        <p>This fictional query has one output column and one reference to <code>sales</code>. No connection is needed. With the reference list enabled, choose the count to jump to the name after <code>FROM</code>.</p>
      </figure>
      <p>Choose <SettingRef id="textEditor.queryHints.cteColumns.mode" />, <SettingRef id="textEditor.queryHints.cteReferences.mode" /> and <SettingRef id="textEditor.queryHints.cteSchema.mode" /> separately. A wildcard of unknown width can hide the schema even when the references are known.</p>
      <p>For temporary tables declared in your script, choose <SettingRef id="textEditor.queryHints.tempColumns.mode" /> and <SettingRef id="textEditor.queryHints.tempSchema.mode" /> to see the known columns. SQL Server can include table variables.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.tempReads.mode" /> and <SettingRef id="textEditor.queryHints.tempWrites.mode" /> to find reads and INSERT destinations. A self-join reads a table twice in one statement. Choose what to count with <SettingRef id="textEditor.queryHints.tempReads.countBy" />.</p>
      <p>For connected queries, turn on <SettingRef id="textEditor.queryHints.objectKind.mode" /> and <SettingRef id="textEditor.queryHints.objectColumns.mode" />. SQL Server also offers <SettingRef id="textEditor.queryHints.objectIndexes.mode" />. A missing count can mean the index has incomplete information.</p>
      <p>Use <SettingRef id="textEditor.queryHints.appearance.objectSite" /> to move object details to their source lines. With <SettingRef id="textEditor.queryHints.objectPeek.mode" /> enabled, choose Peek to open the object inspector for that reference.</p>
    </>,
    trace: <>
      <p>Choose <SettingRef id="textEditor.queryHints.lineage.mode" /> to follow an alias through a common table expression or derived table. For example, if <code>sales.amount</code> comes from <code>Orders.Total</code>, Nearest shows <code>sales.amount</code> and Base shows <code>Orders.Total</code>. Limit the number of steps or summarize multiple sources.</p>
      <p>Beside a visible <code>*</code>, each source label starts with the output name. To trace one column through a wildcard in an INSERT, start at its destination column.</p>
      <p>GoogleSQL can also match branches by name. Use <SettingRef id="textEditor.queryHints.setMapping.byName" /> to see the matching position in the first branch when columns change order.</p>
      <p>In <code>INSERT INTO Orders (price, tax) SELECT tax, price FROM Incoming</code>, the first value goes into <code>price</code>. Use <SettingRef id="textEditor.queryHints.insertTarget.mode" /> to spot a swap like this. For VALUES, you can label the first row or all rows. <SettingRef id="textEditor.queryHints.insertTarget.targetType" /> adds the destination type when known.</p>
      <p>When an INSERT omits its destination columns, <SettingRef id="textEditor.queryHints.insertTarget.implicit" /> can use a plain local table declaration or verified SQL Server column order. Supply the list explicitly when write rules are uncertain.</p>
      <p>Turn on <SettingRef id="textEditor.queryHints.localInference" />. Use <SettingRef id="textEditor.queryHints.implicitConversion.mode" /> to see which operand changes type. Keep <SettingRef id="textEditor.queryHints.narrowing.mode" /> visible on its own to review smaller destinations. A risk means some values might still fit.</p>
      <p>Try <code>SELECT CAST('west' AS varchar(2))</code> in SQL Server with <SettingRef id="textEditor.queryHints.narrowing.explicitCasts" /> enabled. The four-byte literal exceeds two bytes. Turn off <SettingRef id="textEditor.queryHints.narrowing.potential" /> to show only proven width overflows. In GoogleSQL a write to <code>STRING(2)</code> can reject a value longer than two characters.</p>
      <p>Use <SettingRef id="textEditor.queryHints.setMapping.mode" /> to compare each branch with the first in a positional UNION, INTERSECT or EXCEPT. A type beside an expression describes that input. <SettingRef id="textEditor.queryHints.setMapping.typeDetail" /> adds the combined result type to the mapping, even with output types hidden. A missing target list, an unknown wildcard width or a different column count can leave positions unlabelled.</p>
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
