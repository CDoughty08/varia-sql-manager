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
      <p>For <code>SELECT *</code>, choose <SettingRef id="textEditor.queryHints.starCount.mode" /> for the count and <SettingRef id="textEditor.queryHints.starPreview.mode" /> for an ordered preview. Both require a complete list. Opening the preview leaves the SQL unchanged.</p>
      <p>Enable <SettingRef id="textEditor.queryHints.starAction.mode" /> for a shortcut to the existing Expand * Quick Fix. It uses the same formatting and confirmation limit. Undo restores the wildcard.</p>
      <p>When BigQuery flags a wide table, the same shortcut can appear beside the star. If the cached column list expires, use the regular Quick Fix. Turning off the shortcut leaves the cost advisory available.</p>
    </>,
    choose: <>
      <p>Start with <SettingRef id="textEditor.queryHints.enabled" />. Choose visibility separately for <SettingRef id="textEditor.queryHints.outputType.mode" />, <SettingRef id="textEditor.queryHints.nullability.mode" /> and <SettingRef id="textEditor.queryHints.ordinal.mode" />.</p>
      <p>Choose Always for types to see every known direct column. Use <SettingRef id="textEditor.queryHints.appearance.align" /> to line up labels across neighboring rows.</p>
      <p>Override a choice by engine, or use <CommandRef id="editor.setQueryHintMode" context="queryEditor" /> for one tab. Silence that tab with <CommandRef id="editor.toggleQueryHints" context="queryEditor" />.</p>
    </>,
    inspect: <>
      <p>In the editor, use <CommandRef id="editor.showQueryHints" context="queryEditor" /> to reveal on-demand labels. Hints set to Off stay off.</p>
      <p>Use <CommandRef id="editor.inspectQueryHints" context="queryEditor" /> to see a label or its source when space is tight. Choosing a label moves the caret there. Choosing an action invokes it.</p>
    </>
  }} />
}
