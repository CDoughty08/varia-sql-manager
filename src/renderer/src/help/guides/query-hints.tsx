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
      <p>Choose Always for types to see every known direct column. Use <SettingRef id="textEditor.queryHints.appearance.align" /> to line up labels.</p>
      <p>Choose <strong>Statement</strong> to align output labels with positions in <code>ORDER BY</code> and, in GoogleSQL, <code>GROUP BY</code>. Choose <strong>Projection group</strong> for consecutive outputs only, <strong>Editor</strong> to align across queries, or <strong>Off</strong> to keep each label beside its expression.</p>
      <p>Override visibility by engine, or use <CommandRef id="editor.setQueryHintMode" context="queryEditor" /> for one tab. Silence that tab with <CommandRef id="editor.toggleQueryHints" context="queryEditor" />.</p>
      <p>Open <SettingRef id="textEditor.queryHints.appearance.style" /> to set a common style, size and opacity. To put brackets around types alone, select <strong>Output type</strong> under <strong>Customize a hint</strong> and choose <strong>Brackets</strong>. The preview shows <code>[tinyint]</code>. Choose <strong>Inherit</strong> to follow the shared style again.</p>
      <p>Check the previews on both built-in themes. Pick a color for either theme or clear the field to follow the theme. <strong>Reset appearance</strong> restores that hint’s defaults and keeps its visibility.</p>
    </>,
    revisit: <>
      <p>Enable the run hints you want before using <CommandRef id="query.execute" context="queryEditor" /> on a single statement. Set <SettingRef id="textEditor.queryHints.lastRun.mode" />, <SettingRef id="textEditor.queryHints.duration.mode" /> and <SettingRef id="textEditor.queryHints.rowCount.mode" /> independently.</p>
      <p>Check whether a count says returned, read, retained or affected. A trigger can contribute to an affected count. A windowed result can show the total in BigQuery.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.viewResults.mode" /> for a link back to the retained grid. Hiding output keeps the link. Closing the grid removes it. With <SettingRef id="textEditor.queryHints.viewJob.mode" /> you can also open the verified job in My jobs. Choosing the link fetches details. Neither action reruns SQL.</p>
      <p>Set <SettingRef id="textEditor.queryHints.viewPlan.mode" /> before running a single BigQuery statement. Choose <strong>Check plan</strong> to fetch stages for the matching job without running the query again. A cache hit or script may have no link. If BigQuery returns no stages, the editor stays open. Switching tabs while the plan loads cancels navigation.</p>
      <p>With <SettingRef id="textEditor.queryHints.resultSchema" />, labels marked Execution result use metadata from the matching SELECT. Editing the SQL, changing sessions or starting another run can clear the hints. A script or a session with uncertain defaults may have none.</p>
    </>,
    inspect: <>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to find a label or see its source when space is tight. Choose a label to move the caret, or choose an action to open the grid, see job details or check for a plan.</p>
    </>
  }} />
}
