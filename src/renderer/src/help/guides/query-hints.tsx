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
    inspect: <>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to find a label or see its source when space is tight. Choose a label to move there or choose an action to open its details.</p>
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
      <p>GoogleSQL can also match branches by name. Use <SettingRef id="textEditor.queryHints.setMapping.byName" /> to see the matching position in the first branch when columns change order.</p>
      <p>In <code>INSERT INTO Orders (price, tax) SELECT tax, price FROM Incoming</code>, the first value goes into <code>price</code>. Use <SettingRef id="textEditor.queryHints.insertTarget.mode" /> to spot a swap like this. For VALUES, you can label the first row or all rows.</p>
      <p>Use <SettingRef id="textEditor.queryHints.setMapping.mode" /> to compare each branch with the first in a positional UNION, INTERSECT or EXCEPT. A type beside an expression describes that input. A missing target list, an unknown wildcard width or a different column count can leave positions unlabelled.</p>
      <p>Choose <SettingRef id="textEditor.queryHints.trace.mode" /> and <SettingRef id="textEditor.queryHints.trace.trigger" /> independently of the labels. To start manually, place the caret on a column and choose <CommandRef id="editor.traceQueryColumn" context="queryEditor" />. Use <CommandRef id="editor.inspectQueryTrace" context="queryEditor" /> to list the linked locations.</p>
      <p>Move with <CommandRef id="editor.nextQueryTrace" context="queryEditor" /> and <CommandRef id="editor.previousQueryTrace" context="queryEditor" />. Use <CommandRef id="editor.returnQueryTrace" context="queryEditor" /> to return to your original selection. Press Escape or choose <CommandRef id="editor.clearQueryTrace" context="queryEditor" /> to clear highlights. Editing the SQL also clears a pinned trace.</p>
    </>
  }} />
}
