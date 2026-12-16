# Query hints for SQL Server and BigQuery

Implementation proposal for the Varia query editor. Inlay hints add muted text beside SQL expressions. CodeLens
puts information and actions above statements. Both use the same analysis and independent visibility controls.

[Expand `*` compatibility](#existing-features-to-preserve) · [Provider gaps](#readiness-and-provider-differences) ·
[Settings](#configuration-contract) · [Inline hints](#inline-hints-and-tracing) · [CodeLens](#statement-codelens) ·
[Design](#implementation-design) · [Execution](#server-and-execution-boundaries) ·
[PR map and dependency diagram](#pr-map) · [Verification](#verification-and-rollout)

## What can ship first

Start both dialects together. H07 labels direct output columns and resolves simple ordinals. H08 adds explicit
INSERT lists, positional mappings and tracing. Both work without sending SQL to a server. A disconnected editor can
use explicit column lists, casts, literals and local declarations. A connected editor adds facts from its loaded index.

**We have enough to start on both engines. Full coverage needs new semantic analysis and metadata.** SQL Server has
the richer key and routine index. BigQuery can supply an output schema with a successful GoogleSQL dry run, but Varia
currently discards it. Neither engine supplies every intermediate expression, source span and destination mapping that
the editor needs. Build those once per revision locally, then supplement individual facts where the evidence matches.

For example, a user reviewing an import could enable only destination names and narrowing risks. The first two
source columns both fit either name field, so type checking alone would miss the swap.

```text
INSERT INTO dbo.Contacts (FirstName, LastName, Email)
SELECT
    s.LastName,      [→ FirstName]
    s.FirstName,     [→ LastName]
    s.Email          [→ Email · varchar(128) → varchar(64)]
FROM staging.Contacts AS s;
```

With tracing also enabled, moving the caret to `s.LastName` should highlight `FirstName` and the corresponding
item in each UNION branch, if present.
Turning off destination labels should leave tracing and narrowing available. This example uses the Brackets
style. The editor draws every label separately from the SQL. Executing, saving, copying, searching, formatting
and undoing must operate on the original text.

## Existing features to preserve

**Expand `*` stays a Quick Fix.** Query Hints adds a count, a read-only list and an optional entry point to the same
action. Users can keep the current lightbulb, `Ctrl+.` or `⌘.`, menu and BigQuery cost advisory with all Query Hints off.
No existing shortcut, edit, preference, confirmation or refresh flow should change.

Quick Fix, cost hygiene, parameter binding, the job plan viewer, format-on-execute and per-editor command
targets are present in the shared base. Preserve their existing behaviour from the first affected change.

| Existing owner | Integration |
| --- | --- |
| `src/shared/completion/expand-star.ts` | Use `findStarsInQuery`, `matchStarAtRange` and `expandStarTarget` for the exact wildcard. Consume the ordered `ExpandStarResult`, including count, columns, status and budget flags. Keep quoting, exclusions and replacement text in this helper. |
| `src/renderer/src/editor/sql-quick-fixes.ts` | Expose a shared resolution and invocation path on `SqlQuickFixService`. Keep its model and index cache, version/context checks, advisories, over-cap confirmation and single undo edit. |
| `BigQueryCostHygieneService` | Preserve the wide-table advisory, its Expand action and `textEditor.googleSql.costHygieneHints`. Share the same resolution and action. Coalesce duplicate editor affordances at the same star without suppressing the cost marker or badge. |
| `BigQueryParameterService` and `BigQueryPlanService` | Add a value-free, revisioned snapshot inside the binding owner and reuse the plan viewer. Never copy parameter values into hint state or fetch a job plan to paint a link. |

## Readiness and provider differences

| Area | SQL Server today | BigQuery today | Work to unlock hints |
| --- | --- | --- | --- |
| Parsing and scope | ScriptDom, `TsqlScopeReader`, name diagnostics, statement resolver | `GoogleSqlParser` and `GoogleSqlAst`, renderer scope and completion, `GoogleSqlScanner` for execution | Add ordered projections, typed expressions, exact spans, data flow and wildcard boundaries. Keep the existing execution resolvers authoritative. |
| Schema | `IndexLookup` and `ObjectDetails` carry types, widths, precision, scale, key pairs and ordered parameters | `BigQueryColumn` has a flattened path, record flag, rendered type and nullable flag. Names-only entries exist. | Preserve raw mode, segment boundaries and type facets. Distinguish missing metadata, evicted tiers and a genuinely empty list. |
| Visible and writable columns | Quick Fix adds hidden and column-set flags. Generated-always and collation coverage still need review. | Quick Fix excludes nested fields from table stars and handles supported EXCEPT, REPLACE and USING. STRUCT expansion returns `structWildcard`. | Reuse its expansion result. Separately prove insertability and final order before deriving an omitted target list. |
| Keys and routines | Declared foreign keys and key columns exist. Trust, disabled, filtered and uniqueness information is incomplete. | The index omits table constraints. Routine signatures can be display strings or absent in the bulk index. | Extend both indexes and their serializers. Add structured BigQuery argument modes, return types and key pairs. Limit claims to the declared relationship. |
| Result metadata before execution | An SSIS-only describe path exists. Query tabs have no corresponding request. | `BigQueryService.Estimate` and `BigQueryDryRunResult` keep bytes, statement kind and caveats, without schema | Add an explicit SQL Server describe command and optional bounded schema on the existing BigQuery dry-run response. Neither is a dependency for offline hints. |
| Execution and output | Statement execution, result descriptors, plans and named results | Statement execution, result descriptors, job and child-job details, existing cost estimates | Capture run-to-source identity. Named-result markers and whole-run statistics alone cannot map arbitrary statements. Reuse SQL Server plans and BigQuery job details or plan stages where supported. |
| Editor | Both model languages use the same selective Monaco bundle | Same | Prove editor-owned hint rendering, isolation, alignment, folding and scroll stability. |

## Configuration contract

Use **Tools › Options › Text Editor › Query Hints** with General, Inline, Statements, Tracing, Appearance and provider
override pages. Put the common choices first. Group advanced rows under their hint, give each a searchable name and
example, show the effective value and its source, and support reset per row, hint, page and provider. In the editor
offer **Configure this hint**, **Hide this kind**, **Toggle hints for this tab** and **Show hints now** through Varia
commands and the accessible context menu. Preserve selections and editor focus.

### Independent controls

- Each ID in the inline and statement inventories gets its own visibility setting. A comma-separated cell lists separate
  controls, even when several share a visual row. A visible action must work with every sibling switched off.
  Examples include nullability without types, Preview schema without a count, View results without timing, and an
  incomplete-key advisory without relationship labels. Compute shared prerequisites privately.
- Each ID accepts **Inherit**, **Off**, **On demand**, **Smart**, **Current statement** and **Always**. The general
  mode excludes Inherit and defaults to Smart. IDs default to Inherit except `run`, `describeSchema` and `ctePreview`,
  which default to On demand. The master switch defaults on for shipped IDs. It and tab mute are hard gates.
  Disabling the system clears its UI and cancels unneeded work. Other features keep their own settings.
- Filter by provider capability, enabled state and tab mute. Take the first non-inherited mode from temporary tab
  override, provider override, ID setting and general mode. A saved Off can be changed temporarily by explicit
  per-ID choice. “Hide this kind” sets the tab override to Off, with a separate command to restore inheritance.
  Clear tab overrides on close or dialect change. Always means every eligible site within budgets. Current statement
  uses the innermost eligible statement at the caret. Smart uses the inventory rules. Apply optional per-ID scope
  filters last. A selection-only filter yields no sites for an empty selection. Omit this filter for `run`,
  which requires an empty selection. A hidden action cannot be invoked by a leftover menu or keyboard handle.
- On demand shows during a configured hold or keyboard reveal. Reveal widens Smart and Current statement, respects
  Off and never invokes an action or contacts a provider. Show hints now toggles until Escape, external blur, edit
  or rebind. Moving focus into the owning inspector, overflow menu or prompt keeps the scoped action handle valid.
  External blur clears passive reveal. It cannot transfer an action to another editor.
  If only on-demand IDs are enabled, wait for reveal before scheduling local work. A hold must never synthesize
  the execution-preview chord. Reveal uses warm facts only or the bounded local analysis below.
- Apply **Quiet** (all On demand), **Review imports** (mapping, risks and tracing), **Explore schema** (types, lineage,
  stars and object details), **Review execution** (run facts and output links) and **All available** (all Always)
  as explicit mode patches. For the three topic presets use Current statement for the listed families, On demand
  elsewhere. Preview changed rows in the Options draft, exclude customized rows by choice and leave provider
  overrides alone unless selected. Allow undo in the draft. Apply or OK commits once. Cancel discards unapplied
  changes. Reconcile intervening window updates before save and report conflicts without reverting unrelated edits.
  Validate the saved base of every touched key in main inside the serialized read/merge operation. A conflicting
  write must retain the draft and report the affected keys. Test simultaneous same-key edits, resets, and independent
  changes in two windows, including a write after renderer reconciliation.
  Presets cannot change privacy, safety, spending, connections, history or the settings of another feature.
- Give all 38 kinds of text labels shared defaults for style, font size and opacity. Start with **Soft fill**,
  12 px and 85%. Also offer **Middle dot**, **Angle marks**, **Plain text** and **Brackets**. Allow each kind to
  inherit or override each choice independently and to set separate dark and light colours. Keep `trace` as a
  separate highlight on SQL ranges. Changing appearance must preserve visibility and action permissions.
- Provide density settings for inline and statement hints separately. Allow compact or full names, inline or aligned
  columns, maximum alignment gap, maximum labels per line, maximum width, hover detail and hiding hints on the
  caret line or while editing. Support a configurable typing pause and hold gesture. Respect theme contrast,
  the 11 px floor and existing keyboard conflicts. Keep a command alternative to holding keys. Ctrl+Shift or
  ⌘+Shift already previews execution scope.
- Each hint can additionally restrict scope to the active statement or visible selection, choose brief or detailed
  labels and set a display priority. Where relevant, expose the more specific options below. When the line fills,
  retain the highest-priority items and expose the rest through a single accessible overflow action. Turning a hint
  off removes its text from combined labels, hover, overflow and accessible descriptions too.

Define typed descriptors in `src/shared/settings/query-hints.ts` and register them in `catalog.ts` and `pages.ts`
in the same directory. Generate literal-typed setting definitions and use one catalogue for defaults, provider
availability, label samples and control dependencies. Use `bothProviders` for shared pages and explicit provider lists
for the overrides. Keep only applicable controls visible. Explain temporarily unavailable features in Options.
Compute enum and cross-page dependencies in the shared draft presentation, preserving the catalogue's same-page
boolean rules. Test identical applicability in regular, Search and Modified views.

| Example proposed key | Value | Effect |
| --- | --- | --- |
| `textEditor.queryHints.defaultMode` | `smart` | General fallback |
| `textEditor.queryHints.outputType.mode` | `always` | Show all known output types |
| `textEditor.queryHints.outputType.bigquery.mode` | `onDemand` | Show BigQuery types on request |
| `textEditor.queryHints.nullability.mode` | `off` | Keep types and hide nullable markers |
| `textEditor.queryHints.insertTarget.mode` | `statement` | Only map the current INSERT |
| `textEditor.queryHints.appearance.align` | `statement` | Align output and ordinal hints within each statement |
| `textEditor.queryHints.appearance.style` | `softFill` | Tint the background of labels that inherit the shared style |
| `textEditor.queryHints.outputType.appearance.style` | `brackets` | Show `[tinyint]` without changing the style of other hints |
| `textEditor.queryHints.run.mode` | `off` | Omit the Run action and keep output links |

Keep keys within five segments and 96 characters. Preserve typed literal key unions and stable ID names even if
labels change. The Options draft uses only applicable controls and unique row labels per page. Add a per-kind
detail view backed by the same draft if the general grid becomes unwieldy. For preset exclusions add a read-only
`SettingsService` accessor comparing its stored snapshot with defaults. Ignore session fallbacks, show the effective
preview after overrides and preserve unsaved edits unless selected. Never read the file in the renderer.

Test the 131,072-byte settings limit with all new overrides, representative unrelated preferences and forward-compatible
keys. Measure the encoded worst case. If it does not fit, fix the catalogue representation or review a bounded
store change before enabling the controls. Never silently truncate. Older readers retain only 128 unknown keys, so
document downgrade limits and test a downgrade/write/upgrade cycle. Store only changed values via `SettingsService`
and main's validated atomic patches. Apply saved changes live across windows. Style-only changes repaint cached facts.

### Inline hints and tracing

| ID | Smart behaviour and example | Additional controls |
| --- | --- | --- |
| `outputType` | Show inferred expressions, renamed outputs and the focused projection, e.g. `[decimal(38,2)]`. **Always** mode includes every known direct column such as `a, [tinyint]`. | Direct columns, computed expressions, explicit casts, literals, aggregates, windows, CTE outputs, precision/scale, length, type casing and nested depth |
| `nullability` | Mark a possible NULL introduced by a join or expression, e.g. `[nullable]`. Explain its origin. | Changed only, all nullable, both states, compact `?` or words, source vs output detail |
| `insertTarget` | Label positional SELECT items and VALUES expressions with `[→ FirstName]`. | First or all VALUES rows, target qualification, suppress identical names, target type and ordinal |
| `implicitConversion` | Show a proven coercion on the converted operand, e.g. `[varchar → int]`. | Predicates, joins, writes, expressions and set operations independently, column-side only, widening vs lossy |
| `narrowing` | Show possible string, binary or numeric loss at a narrower destination. | Width, precision, scale and encoding changes independently, explicit casts, units, certain vs potential loss |
| `lineage` | Show the source behind an alias or derived output, e.g. `[← Orders.Total]`. | Nearest or base source, qualification, alias-only, hop and source limits, multi-source summary |
| `ordinal` | Expand valid numeric sort positions, e.g. `ORDER BY 3 DESC [Revenue]`, and GoogleSQL GROUP BY ordinals. | ORDER BY and GROUP BY sites, alias or source expression, expression length |
| `argument` | Name positional parameters in `EXEC`, `CALL` and supported function calls. | Procedures, UDFs, built-ins, literals only, suppress same-name arguments, type and output mode |
| `starCount`, `starPreview`, `starAction` | Show `[24 columns]`, preview the ordered list, or invoke the existing Expand Quick Fix. Each works alone. | Qualified or bare stars, preview length, show types, duplicate-name indication, preview on hover or click. Expansion policy stays with Quick Fix. |
| `relationship` | Describe a complete declared key match. Label direction and whether enforcement is known. | Key name, direction, key pairs, declared multiplicity when justified, unenforced keys |
| `partialKey` | For one unambiguous partial composite match, show `[FK also uses TenantId]`. | Missing names or matched count, predicate preview, include declared-only keys |
| `setMapping` | Show the destination name on renamed or differently ordered set branches. | First vs later branches, positional or name-based details, output type, mismatches only, UNION/INTERSECT/EXCEPT |
| `trace` | Highlight the focused column's source, corresponding set branches and write destination. | Caret, selection or command activation, direction, CTE depth, include siblings, highlight style, pin until edit, next/previous hop |

**Trace example.** With 80 targets, the fifth destination selects only its matching source positions and their dependencies.
An unresolved star in position three blocks ordinal tracing beyond that point. Independent name-based facts remain usable.
For a multi-input calculation, highlight all contributing sources up to a bound and offer a list. Never invent a single
origin. Escape clears a pinned trace. Keyboard navigation returns to the originating range.

### Statement CodeLens

Compose one stable row above each eligible anchor. Each ID below is independently controlled. Allow ordering, icons
or text, a per-row action cap, and an overflow menu. In Smart mode show rows for the active statement, a declaration
being inspected, or an exact retained execution. Keep object facts on the relevant FROM/JOIN line or its statement
row according to preference. Avoid a separate row for every table by default.

| Independent IDs | Scope and actions | Additional controls |
| --- | --- | --- |
| `run` | Run this statement through the existing execution pipeline. Default to On demand. | Action label, reads only or all eligible statements, compact or detailed required scope preview |
| `describeSchema` | Explicitly request first-result metadata for eligible SQL Server reads. Default to On demand. | View schema only or also use verified output facts inline |
| `lastRun`, `duration`, `rowCount`, `viewResults`, `viewHistory` | Show a matching run timestamp, elapsed time, returned rows and links to retained output or an existing history entry. | Relative/absolute time, duration units, returned vs affected counts, include truncated results, show batch summaries |
| `viewPlan`, `viewJob` | Open a retained SQL Server plan, the matching BigQuery job plan when supported, or BigQuery job details. | Plan kind, job ID visibility, parent or verified child link |
| `cteColumns`, `cteReferences`, `cteSchema`, `ctePreview` | Show static output width, navigate to references, inspect schema, or prepare a data preview. Preview defaults to On demand. | Reference list, type detail, bounded row limit, compact or expanded SQL review. Review and execution remain separate. |
| `tempColumns`, `tempReads`, `tempWrites`, `tempSchema` | Trace script-local temporary objects, counts and schema at the selected point. | Include SQL Server table variables, read/write sites, declaration or use, statement vs reference counts |
| `objectKind`, `objectColumns`, `objectIndexes`, `objectPeek` | Show object kind, column and index counts where known, and open the existing Peek surface. | Qualification, first occurrence only, table/view/routine kinds, count detail. SQL Server index counts only until provider-specific support exists. |
| `scanBytes`, `scanCost`, `estimateDetails` | Reuse a matching BigQuery estimate. Show assumptions, caveats and safe reasons independently of the two numbers. | Auto or fixed byte units, threshold-only, show incomplete estimates. Price display also obeys the existing cost preference. |

Counts are static references unless explicitly labelled as run data. A read and a write in the same statement can each
count once. Distinguish unavailable from zero. A visible link must have a valid target. Hide stale actions and give a
reason in the inspection command when only part of a request could be resolved.

## Implementation design

### One analysis per revision, many views

1. Create `QueryHintsService` alongside `SqlLanguageService` and `SqlDiagnosticsService` in
   `src/renderer/src/languages/`. Own analysis by document and Monaco model. Own caret, selection, viewport, hold,
   reveal and decoration state by editor instance. Subscribe to the existing lifecycle and visible editor groups.
   Observe `setVisible`, outer pane visibility and the owning window, including parked editors that keep a model.
   Test switching the main pane to SSIS while a SQL popout stays visible. Register once per workbench.
   Rebinding an editor must detach the old view immediately. Share a single language
   document owner with completion and diagnostics. Coordinate version, context, refresh and close under one UUID
   per model. Retire the binding on context change as well as disposal. Include hint calls in the shared
   `SqlLanguageService` in-flight barrier, preserving urgent close and post-settlement close when dispatch races
   teardown. Block the replacement binding behind cleanup. Hiding hints or closing a view cannot close IntelliSense.
   A second dialect model needs its own UUID.
2. Add a typed `language.queryHints` background request for both providers. Use the existing language broker's
   document cancellation and version discipline, with an explicit BigQuery adapter. Share parsing with diagnostics
   where version, context and parse options match. Neither `textEditor.sql.errorChecking` nor a BigQuery dry run
   should be required. Keep the same broker identity and allowlist for both dialects without advertising T-SQL
   operations on GoogleSQL models. Require a validated snapshot from main with a successful revision before
   scheduling or painting, including after startup timeouts. `loaded` alone is also set on failure. Stay dormant
   until success. Skip untouched welcome text with either line ending,
   blank, partially loaded and over-limit models. Schedule nothing when no hint requests analysis. No per-hint RPC.
3. In `backend/Varia.Backend/Language/` build an ordered representation of statements, scopes, sources, expression
   spans, output slots, wildcard segments, target slots and dependency edges. Each slot has a stable ID within the
   revision, ordinal where known, optional name, type facets, nullability and origin. Carry per-fact evidence
   (syntax, indexed declaration, inferred rule, described output or observed run), scope, completeness and a reason
   for unknown facts. An incomplete type must not erase a valid positional mapping.
4. Return bounded structured facts and edges. Derive labels, localization, display order and accessible explanations
   in the renderer. Reuse this response for tracing, schema previews, counts and the active-statement filter.
   Viewport and caret changes filter cached data. For a capped response, allow one coalesced, targeted slice on
   demand with the same identity checks. Merge only complete connected subsets of the same analysis epoch,
   discard dangling edges and preserve distinct unknown-width segments. Never page automatically to exhaustion.
   Do not stream the AST or retain index leases in an editor cache.
5. Merge optional cost, described schema and execution facts only for the exact same source and context. Show origin
   on hover. A provider-reported output can refine that output, never an unrelated branch, input type or intermediate
   expression. If equivalent facts conflict, withdraw the disputed inference and surface the reason on inspection.
   A conservative provider nullable flag means NULL may be possible. Unknown and proven non-null are distinct.

### Contracts, scheduling and invalidation

- Define requests and strict response schemas next to [the language contracts](../src/shared/language-service.ts).
  Include request UUID, document UUID, version, text, context, provider, requested fact families and bounded optional
  focus range. Use zero-based UTF-16 half-open ranges, then convert once at the Monaco boundary. Check order, valid
  offsets, referential integrity and provider/context consistency. Return version, items, edges, `isIncomplete` and
  bounded reason codes. Model text and metadata are untrusted. Keep identifiers out of logs, reject unsafe control
  text in labels, including bidi overrides. Render names as plain text, without Markdown links, command URIs,
  HTML or Codicon interpolation. Resolve approved actions from local, expiring context handles.
- Register each new method in `RpcMethods` and the API in `src/shared/contracts.ts`, both validation maps in
  `src/main/validation.ts`, `src/shared/ipc/methods.ts`, `src/preload/index.ts` and the backend records, method names,
  lane mapping and `SqlService.DispatchAsync`. Add `...both` on `language.queryHints` and the corresponding
  `Providers.BothMethods` entry. Use `requestProvider` with the nested context and verify live handle, engine and
  permitted database scope in C#. Disconnected analysis uses local facts only. Reject unknown handles. Verify
  the shared close path handles both dialects, with matching policy changes if needed. Keep describe SQL Server
  only. Register both new request IDs in `src/main/index.ts` and
  `src/main/backend/renderer-requests.ts` for sender-scoped `varia:language-cancel`. Check pending limits, deadlines,
  HELLO agreement, provider mismatch, cancellation before issue, late close and generation teardown on both sides.
  Follow the [IPC limits](ipc.md) and [language architecture](architecture.md).
- Proposed first budgets for measurement are the existing 250,000 UTF-16 document limit, a 500 ms editing pause,
  one pending analysis per model, two in flight per window, a 5 s deadline, 2,000 items, 4,000 edges, 256 KiB of
  aggregate metadata text and 1 MiB serialized per response, counting complete wire envelopes. Bound intermediate
  work before allocating nodes and edges. Limit cache residency to one current snapshot per visible model, evict
  least-recently-used snapshots at 16 MiB per workbench and count wildcard, layout and supplemental data against it.
  Run automatic analysis on the metadata lane. Limit it to two admitted requests globally in main, below the
  metadata slot count, and keep cancellation capacity free. Collapse scroll requests per editor. On preemption
  allow one refresh after foreground work settles. Suppress further attempts until new input or explicit inspection.
  Omit misleading totals and dependent edits on truncation. Tune from fixtures. Users may lower work limits.
- Reuse ScriptDom's guarded background worker and GoogleSQL's parse limits. Yield to foreground language requests.
  Hold at most two backend hint reservations until queued work is actually removed or the worker finishes, even
  if cancellation completes the caller earlier. Never capture an index lease in a queued parse. Test a blocked
  worker and a cancellation storm for retained text, lease lifetime and foreground latency.
  Read hot tiers under short leases. Use existing index admission and attach notifications, coalescing updates.
  A missing cold tier returns partial facts immediately. Mirror diagnostics' attach sequence, bounded cold-unit list
  and truncation flag. Buffer racing attach notifications and re-evaluate once per newly ready dependency and epoch.
  Never wait under a broker lock for index construction, bypass a memory cap, poll or start a remote index build.
- Key by document/model identity, revision, dialect, binding revision, connection and backend generation, database
  and default schema or project/dataset/location, session state, metadata epoch and analysis options. Clear stale
  facts and cancel on edits, model replacement, provider or target change, relevant DDL/index changes, disconnect,
  management suspension, backend loss, close or disposal. Discard late replies even if cancellation fails. Keep
  presentation changes outside the analysis key. Pausing a hidden view must preserve visible views of the model.
- Scope this release to ordinary single-target SQL Server and BigQuery query editors, including their popouts.
  Exclude multi-target and cross-engine tabs in both modes, Peek models, Messages, diffs, plan XML, previews and
  embedded editors. Test exclusions even with matching Monaco language IDs. A later extension would need per-target
  identities, separate dialect models and verified range maps before offering actions.

### Semantic coverage

**Shared logic.** Define ordered slots even for duplicate names, unnamed expressions and unknown-width stars. Resolve
aliases, shadowing, CTE column lists, derived tables, correlated references and local definitions in lexical order.
Preserve source spans through comments, leading commas, quoted identifiers and batch boundaries. Track declaration,
redefinition, reads, writes and drops. Mark ambiguous branches and dynamic SQL unknown. Limit recursive CTE traversal
with a visited set and depth cap. Use a certainty boundary for automatic labels. Unsupported or ambiguous facts stay
absent. Let the inspection command explain missing evidence.

**SQL Server.** Extend the scope and diagnostic infrastructure without assuming a set of column names is a projection.
Bind by effective database, collation, batch, earlier USE and quoted-identifier state. Use the connection's
default schema only for the known home database. Abstain on unknown SET state, ambiguous names or unresolved
cross-database context. Bind once per distinct effective source per epoch via direct index keys and bounded,
cancellable traversal. Avoid completion's top-K results, best-match summaries, repeated fallback scans and eager
schema lists. Prefer `VisitSchemaObjects` when enumeration is necessary. Test huge schemas with repeated references
and denied lookup-array admission. Track typed local declarations, `#temp`, `@table` and proven SELECT INTO shapes.
Implement tested rules for literals and explicit
casts, then arithmetic, concatenation, aggregates, window functions, scalar UDFs, CASE, ISNULL, COALESCE and set
results. Distinguish the input, output and assignment type. Account for [type precedence](https://learn.microsoft.com/en-us/sql/t-sql/data-types/data-type-precedence-transact-sql)
and [decimal propagation and length](https://learn.microsoft.com/en-us/sql/t-sql/data-types/precision-scale-and-length-transact-sql).
Keep byte capacity separate from character counts, including Unicode, UTF-8 collations and MAX. Mark null extension
on the appropriate sides of outer joins and OUTER APPLY. Avoid claiming a scan or a plan regression from a conversion.

**BigQuery.** Parse with `GoogleSqlParser`, extending node roles for missing constructs. Compare binding against
`src/shared/googlesql/scope.ts`, `dialect.ts` and `src/shared/completion/resolve.ts` with shared fixtures. Keep
`GoogleSqlScanner` for execution classification. Model dataset and session defaults, paths, STRUCT fields, ARRAY,
REPEATED, UNNEST, SAFE_CAST, literals, parameters, routines and aggregate returns. Follow [GoogleSQL coercion and
supertypes](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/conversion_rules).
Keep [declared width and precision](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/data-types)
on targets. Expression types drop those parameters. Distinguish STRING characters from BYTES capacity.
Warn about a possible rejected write or rounding where applicable. Never promise silent truncation.

Apply a shared context check from H06 to every fact and action, including Peek and Quick Fix handoff. Demand exact
path identity or proven case semantics. A missing name in a capped temporary list (`TempTableCount > TempTables.Count`)
does not rule out shadowing. Suppress persistent bindings for unqualified names with incomplete or stale session
defaults, temporary state, script SET changes or unresolved `_SESSION` references. Before H13, allow individual
proven names only. Never infer completeness from column count or absence of a truncation marker. Track skipped,
unrepresentable and ambiguous field paths explicitly in H13. Counts and rewrites require positive completeness.

**Proof before display.** The first release can use unambiguous flat projections, explicit casts and a small
fixture-backed set of literals. Omit nullability on outer joins, OUTER APPLY, outer UNNEST, derived and grouped
outputs until proven. A non-null declaration alone cannot prove a non-null result. A flattened BigQuery nullable
flag cannot establish REPEATED or element mode. Avoid type and nullability claims for unknown shapes. Until
name-based set alignment is implemented, reject BY NAME, CORRESPONDING and unsupported modifiers before pairing
any slots. Require equal known widths for full positional maps. A proven width mismatch permits only a warning.

**Mapping and rewrites.** Start INSERT with an explicit destination list and known source positions. Pair VALUES rows
individually. Derive omitted lists only when write eligibility and order are proven. Exclude unresolved identity or
generated columns, unknown relevant IDENTITY_INSERT state, views of uncertain write shape and unsupported partition rules.
For set operations preserve branch order and output names, resolve GoogleSQL [BY NAME, CORRESPONDING and outer variants](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/query-syntax)
by their actual matching rules, and suppress unsupported variants. Resolve only true ordinal expressions. Count
top-level visible outputs for `*`, respecting qualifier order, hidden and pseudo columns, view shape, USING, value
tables, `EXCEPT` and `REPLACE`. A newest-shard example alone cannot prove an entire wildcard schema. Never treat
`COUNT(*)` as an expansion site.

**Expand `*` integration.** The backend emits opaque wildcard slots with stable source IDs, exact expression spans,
qualified paths and symbolic edges around each gap. In the renderer resolve visible spans with `SqlQuickFixService`.
Coalesce and deduplicate hot-index lookups. Do not run the code-action provider per token or reimplement the
rewrite in C#. Include bounded, deduplicated hot-tier column projections in `language.queryHints` when requested.
Adapt them to `expandStarTarget` at the same epoch. Require zero separate `language.lookup` calls, waits or JIT
fetches for passive hints, including a new tab with no renderer cache. An unresolved or cold site stays unknown
until the owner publishes fresh state or the user explicitly invokes the regular Quick Fix.

Keep lossless segment keys through expansion, advisory and lookup deduplication. Check each returned source path
under proven casing rules. Preserve alias and CTE case and bind by backend source identity or suppress collisions
before resolution and edit. Test `dbo.T` and `dbo.t` on case-sensitive SQL Server, and `ds.Orders` and `ds.orders`
on BigQuery with different columns in one query. Restrict nested
pass-through star shortcuts to facts they prove. A type-changing REPLACE must never inherit its input's type or
lineage, even inside a derived table.

The current `ExpandedColumnEntry` supplies name, formatted qualifier, generated text and a replacement flag.
Use a complete count for width only. Extend that shared helper with structured source and column ordinals, path
segments, source spans, all USING contributors and REPLACE expression spans. Join those to the backend slots by
revision, context, metadata epoch and span in a bounded renderer pass. Propagate a name, type or origin only when
that fact is proven. Preserve multi-origin edges and resolve REPLACE through the original expression. Do not parse
emitted SQL for lineage. Stop positional claims past unknown widths. Reject unsupported STRUCT stars and keep
EXISTS quiet. When the render budget is exhausted, do not misrepresent a partial list as complete.

Show a complete count even above the normal 200-column confirmation threshold when the helper has it. Keep
`budgetExceeded`, stale and truncated results incomplete. Count and preview never edit text. Route explicit actions
through one Quick Fix invocation path with the original quoting, confirmation, Refresh Local Cache advice, hard
size limits and single undo. Use guarded commands even below the confirmation threshold, including former direct
`CodeAction.edit` results. H10 must cover the advisory's edit and confirmation guards as well. H26 unifies
resolution and coalesces display. Preserve normal
Quick Fix usability even when this feature is disabled.

Capture the model object, version, exact star and index/target epochs in an expiring owner-side handle. Resolve
effective USE, session defaults, GoogleSQL `SET @@dataset_*` and temporary shadowing or suppress the new affordance.
Revalidate identity, current metadata, read-only and editor ownership **after every await and immediately before
each edit**, including the delayed toast callback. URI and version alone can match a reopened document.
Consume a confirmation once. Reject a changed target even when the SQL is unchanged. Harden the shared guard
with parity tests for existing callers, leaving successful expansion policy untouched.

**Metadata extensions.** Reuse the Quick Fix visibility flags. Extend `Search/ObjectSearchSql.cs`, `ObjectDetails.cs`
and `IndexLookup.cs` for remaining generated flags, collation and key/index status. Use version-compatible catalog projections. Extend
`BigQueryService.Index.cs`, `Search/BigQueryIndex.cs`, `BigQueryBulk.cs` and `BigQueryLookup.cs` for structured routine
arguments and [table constraints](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/tables).
Account for field masks, missing bulk metadata, versioned codecs, saved-index compatibility, invalidation and RAM
estimates. For SQL Server, Quick Fix already consumes the available `TypedFlags` byte. Use a versioned extension
without reusing bits. Advance the effective `SqlSync` version and regenerate `BatchShape` for each changed shape,
including shapes shared with wildcard metadata. Verify full, selective, resource and persisted reload paths. Withhold
implicit target lists until visibility, column sets and write eligibility are all known, regardless of merge order.

Add raw BigQuery mode, structured paths, type parameters and source completeness. A legacy cache,
partial bulk response or missing field means unknown for that facet until the owning index refreshes it. Hints
read available data only. They cannot start JIT hydration, subscribe to unrelated projects, bypass
`textEditor.googleSql.jitHydrate` or initiate a billed bulk operation. Preserve existing explicit fetch actions.

For built-ins add curated structured parameter roles, with parity checks against each function catalogue.
`TsqlCatalog` display signatures are insufficient to bind overloads. Skip unresolved overloads, named arguments,
return assignments as arguments and dynamic invocation. Count only confirmed physical index entries of kind
`index` for `objectIndexes`. `IndexLookup.Indexes` can also return PK and UK constraints.

Show relationship direction only when source aliases and key pairs match. Require a complete usable unique key for
a uniqueness claim. Label [BigQuery constraints](https://docs.cloud.google.com/bigquery/docs/primary-foreign-keys)
as declared and unenforced. Never infer relationships from column names, guarantee actual join row counts or treat
a subset as an error. Only suggest a missing pair for one unambiguous key and simple conjunctive equality predicates.
Suppress suggestions for OR, conflicting relationships, unsupported casts or incomplete metadata. Offer a predicate
preview only, without an automatic edit.

### Rendering and accessibility

Test [Monaco's inlay and CodeLens providers](https://microsoft.github.io/monaco-editor/typedoc/modules/editor_editor_api.languages.html)
against the pinned selective bundle in `src/renderer/src/start.tsx`. Start with editor-owned injected text
decorations and a stable row or compact end-of-line action with an overlay. Never mount a transient toolbar in
the editor layout. Limit rendered rows independently to the viewport plus bounded overscan, at most 100 per
editor. Preserve distinct targets for two statements sharing one line. Use native providers only if they prove
equivalent view isolation, bounded retention and no stale first paint, including after mute, target change,
model reuse with identical URI/version or line count, and rebind. Account for Monaco's own caches.
Verify caret and scroll stability. Use one renderer per fact.

Place a muted hint after an alias and trailing comma, before a line comment. With leading commas attach to the expression
on its own line. By default, align trailing projection and ORDER BY or GROUP BY ordinal hints within each statement.
Let users align across queries in the same editor, align only consecutive outputs in each projection, or turn alignment off.
Measure editor columns and line up additional labels where space permits. Fall back to compact placement
for tabs, multiple items per line, wrap, narrow windows and excessive padding. Never insert
alignment spaces into the model. Keep actions out of selection, text hit-testing, drag operations, model ranges and
SQL. Check zoom, folds, sticky scroll, IME composition, multi-cursor edits and very wide glyphs. Maintain the
11 px hint floor even with 8 px editor text. Tag hint hits and exclude them from `bindDefinitionPointer` hover
and click routing. Clear pending Peek. Test zero definition or provider calls under default and remapped gestures.

Use the shared theme, metrics, icon and command catalogues. Expose an accessible **Inspect query hints** command with
plain text, source location, evidence, actions and keyboard navigation. Use labelled risk text alongside colour.
Have `KeybindingService` own hold/release and cancel on blur, superseding chords and disposal. Avoid conflicts with
Peek, execution preview and multi-cursor gestures. Use `GestureService` for mouse input, `MenuService` for local
targets and provider-gated command registrations. Escape yields first to menus, Monaco widgets, active selections
and Peek. Any trace shortcut must respect the existing Escape contexts and the Monaco keybinding snapshot.
Dispatch through `CommandService.execute` with a user source, `CommandHandler.capture` and `targetState` for
the invoking editor, including popouts. Keep mutating and executable actions on Varia-owned controls. Do not
let Monaco's line/title picker re-resolve an old selection on a replacement model. Test two tabs with identical
titles and anchor lines while a picker is open. Recheck editor, model and anchor on invocation.

## Server and execution boundaries

### Optional provider evidence

- **SQL Server.** Give **Describe output schema** a dedicated `language.describeOutput` command. Explain the
  transmission and require explicit invocation. On the backend independently parse and restrict input to one
  local read with reviewed built-ins and typed literal declarations. Prove base-table identity from the effective
  database with bounded catalog checks. Deny unknown or indirect objects, synonyms, views, user functions,
  linked or external sources, DML, dynamic SQL, unsupported context changes and unverified dependencies. Never
  infer locality from a short name alone. Keep server validation independent of renderer feature flags.
  Use [`sys.sp_describe_first_result_set`](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-describe-first-result-set-transact-sql)
  with parameterized input, fixed SQL, a dedicated connection and prologue, timeouts, cancellation and bounded
  rows and text. Add an offline SQL lint and provider tests. Preserve the SSIS trust boundary. Permission errors,
  incompatible SET state and temp objects yield unavailable. No execution fallback. Match only the verified first
  output, ignoring hidden metadata. Never infer an intermediate expression from that schema.
- **BigQuery identity.** Add a value-free parameter type and ordinal snapshot with a monotonic revision to
  `BigQueryParameterService`. Its wire signature can contain raw values. Never copy the signature or bindings.
  Invalidate on edits to types or values, positional remapping, session changes and reconnects. Reject unset,
  ambiguous or mixed parameters. Resolve the full captured document against the effective SQL inside the binding
  owner, independently of the popover's visible rows. Require one proven original offset per positional occurrence
  with no missing, duplicate or guessed mapping. Never use the first segment plus an index as fallback. Build one
  wire payload in the execution owner for preflight and submission. Test noncontiguous DECLARE preambles, skipped
  statements, an otherwise valid single binding beyond the first 128 rows, mixed mode and edits during approval.
  Capture a separate opaque request identity in `BigQueryCostService` at issue,
  including revision, project, dataset, location, session, connection generation, exact source slice, preamble,
  line map, request kind and parameter revision. Publish only a matching, latest completion. Its current
  `estimateFor` and tab phase alone lack that proof. An execution cache hit can supply hint evidence only when
  it carries the full original identity. Never change execution approvals or price gates to enable hints.
- **Session replacement.** The backend can retry a dry run after a session expires or resubmit an unexecuted
  BigQuery job outside the intended session. Include an opaque effective-context epoch and fallback indicator
  from the backend for estimates and executions. Keep it distinct from remote-table fallback. Share H06's
  effective-context identity across analysis, estimates and runs. Dry runs can bypass the session queue.
  Require stable before/after epochs and reject overlap with pending mutations, including SET and DROP/CREATE,
  for both hint evidence and lens preflight. Test races without session ID changes. Do not expose provider
  session IDs. Discard mismatched or fallback evidence. Check the requested epoch inside the backend after any
  queue wait and defaults reread.
  Distinguish Fresh each run (stay outside the session), first execution in session mode (allow exactly one
  attested initial creation when no prior session existed) and reuse (require the original session). Carry the
  resulting epoch in run provenance. A lost session never becomes an initial creation by clearing an ID.
  Reject a changed session before lens submission or retry, surface the loss and require a fresh click.
  Preserve existing keyboard execution semantics.
- **BigQuery payload.** Add optional bounded nested schema and completeness to the editor-only result in
  `BigQueryService.cs`, `BigQueryContracts.cs` and `src/shared/bigquery/dry-run.ts`. Add an optional schema flag
  only to existing eligible single-query editor dry runs within 250,000 characters. Leave it absent for disabled
  hints, remote, multi-target, generated preview or oversized requests. Do not project, cache or send hint schema
  when absent. Re-enabling waits for the next normal request. Consume
  [`statistics.query.schema`](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/Job) for an exact
  successful single-query dry run. Validate before serialization and drop a malformed, over-deep or over-budget
  optional schema without invalidating a valid estimate. Record bytes presence before any default to zero,
  preserving lower bounds, unknown, incomplete and emulator states. Do not paint a numeric estimate for absent
  or simulated bytes. Never assign a [script estimate](https://docs.cloud.google.com/bigquery/docs/multi-statement-queries)
  to a child or use a remote-result estimate. Remote responses never carry editor schemas.
- Offer separate switches for local inference, SQL Server described schema, BigQuery dry-run schema and matching
  result metadata. These govern evidence consumption only. The default permits each when available. Cost visibility
  remains independent. Build estimate details from filtered structured fields and sanitized reason codes.
  Never reuse raw error text or the chip tooltip. Keep existing chip and prompt behaviour. Test price-only,
  details-only and global Bytes only, including ARIA and overflow. Respect `textEditor.googleSql.dryRunDiagnostics`
  and `queryExecution.bigQuery.showCost`.
  No per-lens dry runs or transmissions caused by hints, restore or provider switch. Keep execution checks intact.
  Never persist or log hint payloads, SQL, parameters or values.

### Run, inspect and preview

- **Run.** Allow only a single top-level executable anchor on a live target with no nonempty selection. Never put
  Run on a subquery, CTE body, control-flow child or module body. Pass the anchor position to the statement
  resolver with `mode: 'execute'`, using `contributions/query.ts`, `editor/statement-preview.ts` and
  `services/queries.ts`. Never reuse a format-mode resolution for Run or preview. Test diverging DECLARE/SET scopes.
  If format-on-execute changes SQL, abandon the lens intent and require a fresh click and preview on the new
  revision. Test adjacent DELETE and SELECT, selection, concurrent edits and target changes in the formatter suite.
  Require a matching primary range and reject `fallbackToBatch` even when `found` is true. A WITH chain has one anchor
  labelled with its actual consumer, including writes. Preview the entire executable envelope and preambles.
  Derive the effective database, SET options and temporary objects from the actual executable envelope and
  live session. Compare with the displayed binding. Withhold Run, describe, preview and observed overlays on
  unknown or mismatched context, even if the range and tab still match. Never add omitted preambles. Test a
  tab on A with USE B before GO and a DELETE after GO, and same-batch USE with SET preambles disabled.
  Apply this check to H19 and H21 independently of H22. Leave ordinary keyboard execution unchanged.
  For the reads-only filter require a positive read classification of that entire envelope through
  `StatementSafetyClassifier` or `GoogleSqlScanner` and read-only validation. Suppress uncertain shapes, SELECT
  INTO and WITH followed by writes. The leading keyword alone cannot prove purity. Require verified dependencies
  for reads-only lenses and preview execution. Test remote function calls, EXTERNAL_QUERY and unverified UDFs
  and views. Keep unverified previews inspection-only. No display choice bypasses a guard.
  Recheck the exact intent, envelope, model, selection, editor, settings, binding and parameter epochs after every
  asynchronous step, including safety and cost prompts, and immediately before dispatch. Enforce existing read-only,
  safety, parameter, spending and line-map paths on the full executable text. No F5 or selection fallback. After a
  reconnect require a fresh click. Cancel if an intervening prompt changes scope. For all lens execution, require
  a valid owned query context with every applicable guard registered and ready. Fail closed if connection, safety,
  read-only enforcement or a required BigQuery estimate gate cannot be established. `beforeExecute` can return
  true when no estimate exists. Provide a lens-specific result proving the same request, effective context,
  applicable preflight and approval, independently of whether any cost hints are visible. Never accept that
  boolean alone. Deny missing, stale or unsupported preflight and cancellation. Route incomplete estimates
  through their existing required prompts exactly once. Ordinary keyboard Run stays unchanged.
- **Inspect.** Schema, column, reference and read/write lists use cached facts. Each reference reveals its original
  range. The regular Peek command reads the focused caret. Use a checked positional adapter to
  `EditorPeekService.run` with the captured editor, model and source position. Show counts only for complete sets.
  Treat a script's temp definitions separately from live session state.
- **CTE data.** Build an ephemeral, read-only SQL inspection surface with no autosave, recovery, history entry,
  execution, automatic dry run or hidden tab. Show the effective target and a bounded preview SELECT composed from
  exactly the required CTEs. Parse and validate the generated statement again before dispatch. Require a single
  read with a real outer TOP or LIMIT. Never copy the consuming statement or preceding writes. Reject unproven
  dependencies, recursion, side effects, session-specific objects/defaults, ambiguous namespace, parameters that
  cannot be rebound exactly or substitutions that change positional identity.
- Require a second explicit **Run preview** action. At that point establish an owned query context with the captured
  connection and effective namespace, forced read-only checks and an equally strict or stronger policy than the
  source tab. Never reuse the `queries.ts` Preview Rows flag, an attachment or a placeholder tab ID. These paths
  can skip execution gates. Validate that safety and cost services own the target before asking for approval.
  Never inherit the active tab's target. Apply the Run freshness checks and standard query path,
  including prompts, BigQuery billing limits, error mapping, cancellation, result ownership, budgets and release.
  Generated lines must point to the preview. If any required context cannot be carried, keep it inspection-only.
  A row limit cannot guarantee a cheap scan. Ordinary recording preferences apply only to an actual execution.

### Results, time, history and plans

1. Freeze the source before the first asynchronous step, at the moment SQL is captured. Include query ID, model
   object and revision, input range and column, statement boundaries, effective text identity, line map, binding,
   generation, session and parameter revision. For normal format-on-execute verify the intended edit and re-capture
   final SQL, range, map and post-format revision before preflight. If that correspondence is lost, withhold hint
   evidence. Commit the captured evidence only on dispatch and only if still
   current. Never stamp earlier SQL with a later revision after a prompt. Suppress stale links for ordinary runs
   and cancel stale lens intents. Discard cancelled and superseded captures. Keep a bounded in-memory record.
   Bind grids first for one successful top-level SELECT with one retained data result. Recheck handle and
   generation before and after revealing output. Navigation never reruns SQL.
   A valid grid link cannot establish a complete typed schema. `BigQueryColumnPlan` can clip field counts and
   type text. `ColumnReaders` can shorten user-defined names and default missing nullability. H21 must capture
   bounded structured output facts before display formatting, with a positive shape check, separate per-facet
   completeness and wire accounting. Omit unsupported or clipped facts. Keep ambiguity separate from row
   truncation. Do not expose observed-schema controls where that proof is unavailable.
2. For multi-statement linking, extract a stricter classifier alongside `ResultNames.cs` and `BigQueryResultNames.cs`.
   Existing marker placement is insufficient. Accept only proven SELECT-only sequences with safe preambles, complete
   output counts and verified shapes. Never infer by ordinal, name or SQL similarity alone. A DML or DDL trigger can
   emit an extra set with the same width. Reject affected batches with writes, uncertain STATISTICS/plan sets,
   procedures, repeats, branching, dynamic SQL, skipped results or partial failures. Require exact child-job and
   source-frame correspondence. Preserve selection start columns, preamble offsets, Unicode and same-line statements.
   Any ambiguity removes dependent schema overlays as well as links. Leave existing named results unchanged.
3. Keep a separate summary path for an exact successful single statement, including DML without grids, or one
   clearly labelled whole-run summary. For an exact single DML run `recordsAffected >= 0` is a provider-reported
   count that can include triggers. Never parse messages or turn -1 into zero. For scripts require structured
   evidence of complete statement coverage before reporting totals. If child listing fails, is truncated or
   falls back to the final page, omit aggregate counts and only show verified per-result figures. Keep timing
   at the measured granularity. Distinguish returned, affected, retained and remote totals. A summary never proves
   a grid link. Respect incomplete and truncation flags. Never load windowed rows for a count. Use
   `contributions/output.ts` for Tabs and Stacked layouts.
4. Keep timestamps, results, history, jobs and plans independent. Capture the optional stored entry ID from
   `historyApi.record` in `QueryHistoryService.recordExecution` before hidden-document returns. Associate it with
   the dispatch ID in memory, outside the persisted record. Ignore late receipts. Recheck access, pause, deletion,
   retention and current query before opening. Never auto-enable history or search encrypted SQL for a match.
5. Verify SQL Server retained actual plan identity by execution and plan handle. Capture estimated plans through
   `runEstimate` under their own request ID with the same pre-await range, column, revision and generation checks.
   A retained plan does not require a retained grid. Restrict links to matching statement or labelled whole-run scope.
   For BigQuery require the correct live connection, own-job identity, project and location. Open the existing
   `BigQueryPlanService` only on click. Include access scope in viewer reuse. Keep the exact job and location
   selected across asynchronous reveal and verify the actual returned tuple without relying on request defaults.
   Use `JobHistoryService.open` with the exact connection, explicitly set own scope, reconcile filters and select
   the precise job details. Never defer to project-only lookup. Test an existing All Users tab and a previously
   selected child. Never substitute a SCRIPT parent for a child. Report inaccessible or unavailable jobs calmly.
   Invalidate links when their owner releases or replaces them. Restored and attached jobs without source proof
   receive no statement links.

## PR map

[H01–08 · First release](#foundation-and-first-release) · [H09–11 · Scope and stars](#scopes-and-wildcard-expansion) ·
[H12–18 · Inference](#metadata-and-inference) · [H19–25 · Execution](#execution-and-provider-evidence) ·
[H26–28 · Integrations](#external-integrations) · [H29 · Appearance](#label-appearance)

Each H number is one mergeable PR. Tables list **direct prerequisites**. Each arrow requires the source to land
before the destination. Repeated nodes represent the same PR. H01 starts both paths. H07 is the first usable
dual-engine release and H08 adds import review. Independent work may proceed in parallel.

Use one `codex/query-hints-<topic>` branch per PR from the updated `prerelease/editor-codelens` after its parents
land. Target that branch with draft PRs. Keep fixtures out of production. Expose controls only with working
behaviour, tests, guidance and reset. Review the entire diff from the merge base on opening and again after
every correction or base update. Include integration, negative cases, docs and tests each time. Fix all findings.
Require a clean review pass and passing checks before merging with a merge commit. Keep the integrated PR to
`main` open for owner testing. Apply the same full review cycle to that PR.

### Foundation and first release

```mermaid
flowchart TD
  H01["H01 · Contract and fixtures"] --> H02["H02 · Settings"]
  H01 --> H04["H04 · Broker and IPC"]
  H02 --> H03["H03 · Editor rendering"]
  H04 --> H05["H05 · T-SQL slots"]
  H04 --> H06["H06 · GoogleSQL slots"]
  H03 --> H07["H07 · First release"]
  H05 --> H07
  H06 --> H07
  H07 --> H08["H08 · Mapping and trace"]
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H01 | None | Define the 39-ID inventory, provenance, symbolic slot/edge contract and paired fixtures. Include invalid inputs and expected omissions. No runtime registrations. |
| H02 | H01 | Implement the typed setting factory, precedence, presets, draft and override controls behind test fixtures. Verify size, search, reset, conflict, provider and downgrade behaviour. |
| H03 | H02 | Prove inlays, action rows, alignment, visibility and keyboard inspection on a test-only model. Verify no model mutations, binding leakage or scroll jumps. Pick the rendering strategy. |
| H04 | H01 | Wire both-provider analysis schemas, broker lifetime, cancellation, admission, response limits and index invalidation. Exercise both adapters with test facts. No user-facing data yet. |
| H05 | H04 | Bind flat T-SQL projections, declarations, literals, casts and direct indexed columns. Prove ordered spans and suppression on unsafe joins and missing facets. |
| H06 | H04 | Bind the equivalent flat GoogleSQL fixtures. Verify default paths, case, local declarations and unknown nested or repeated metadata. |
| H07 | H03, H05, H06 | Activate `outputType`, `nullability` and `ordinal` on proven projections for both engines. Ship General, Appearance and per-ID controls, keyboard inspection and the first smoke tests. Confirm no new calls while disabled. |
| H08 | H07 | Ship explicit `insertTarget`, positional `setMapping` and basic `trace` for SELECT and VALUES. Prove the 80-column swap, malformed lists and unresolved star boundary. |

### Scopes and wildcard expansion

```mermaid
flowchart LR
  H08["H08 · Mapping"] --> H09["H09 · Scopes and lineage"]
  H07["H07 · First release"] --> H10["H10 · Star actions"]
  H09 --> H11["H11 · Star lineage"]
  H10 --> H11
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H09 | H08 | Add CTE, derived and temporary scopes, `lineage`, multi-hop trace and GoogleSQL name-based set mapping. Prove shadowing, recursion bounds and duplicate handling. |
| H10 | H07 | Share hot-index Quick Fix resolution and guard all edits, including delayed confirmation. Ship `starCount`, `starPreview` and `starAction` with identical edits, undo, 200/201 checks and no activity after rebind. |
| H11 | H09, H10 | Add structured source paths and span contributors to the existing helper. Stitch wildcard slots into mappings and tracing. Test USING, REPLACE and unknown origins without parsing generated SQL. |

### Metadata and inference

```mermaid
---
config:
  flowchart:
    rankSpacing: 145
    nodeSpacing: 30
---
flowchart TD
  H05["H05 · T-SQL"] --> H12["H12 · SQL metadata"]
  H06["H06 · GoogleSQL"] --> H13["H13 · BQ metadata"]
  H12 --> H15["H15 · SQL types"]
  H09["H09 · Scopes"] --> H15
  H09 --> H18["H18 · Schema"]
  H12 --> H18
  H09 --> H14["H14 · Keys and calls"]
  H12 --> H14
  H13 --> H14
  H09 --> H16["H16 · BQ types"]
  H13 --> H16
  H15 --> H17["H17 · Conversion risk"]
  H16 --> H17
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H12 | H05 | Extend SQL Server catalog facts, lints, saved-index compatibility and accounting. Preserve Quick Fix flags and test older version bands. Do not assume visibility without proof. |
| H13 | H06 | Extend BigQuery field masks, structured columns, routine and constraint metadata, bulk completeness and codecs. Exercise old snapshots, evictions and unsupported facets. |
| H14 | H09, H12, H13 | Ship `relationship`, `partialKey` and `argument` plus verified implicit INSERT targets. Test unique vs partial or unenforced keys, overload ambiguity and generated columns. |
| H15 | H09, H12 | Extend T-SQL expression types, decimal and collation rules, null extension and direction of conversions. Verify against offline goldens and opt-in SQL fixtures. |
| H16 | H09, H13 | Extend GoogleSQL expressions, type parameters, nested fields, UNNEST, supertypes and coercion rules. Compare raw REST fixtures and local results. |
| H17 | H15, H16 | Expose `implicitConversion` and `narrowing` independently. Test units, coercion direction, explicit casts, uncertain width and label collision. Omit unresolved star contributions. |
| H18 | H09, H12 | Ship `cteColumns`, `cteReferences`, `cteSchema`, `tempColumns`, `tempReads`, `tempWrites`, `tempSchema`, `objectKind`, `objectColumns`, `objectIndexes` and `objectPeek`. Prove per-action isolation and positional navigation. |

### Execution and provider evidence

```mermaid
flowchart LR
  H07["H07 · First release"] --> H19["H19 · SQL describe"]
  H07 --> H20["H20 · BQ evidence"]
  H07 --> H21["H21 · Run identity"]
  H20 --> H22["H22 · Run action"]
  H21 --> H22
  H22 --> H23["H23 · CTE preview"]
  H09["H09 · Scope"] --> H23
  H21 --> H24["H24 · History and plans"]
  H21 --> H25["H25 · Multiple results"]
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H19 | H07 | Add SQL Server `describeSchema` with explicit invocation, dedicated bounded RPC, backend read allowlist and SQL lint. Prove failures cannot execute the source. |
| H20 | H07 | Extend existing BigQuery dry-run evidence, snapshot identity, schema validation, `scanBytes`, `scanCost` and `estimateDetails`. Prove zero extra requests and unchanged execution gates. |
| H21 | H07 | Freeze source before prompts, commit at dispatch and verify the effective session. Ship `lastRun`, `duration`, `rowCount`, `viewResults`, `viewJob` and optional observed schema for one exact result. Verify summary-only DML and links after disposal. |
| H22 | H20, H21 | Add the positioned `run` action using H20 context checks and H21 intent capture. Reject batch fallback, context shifts, conflicting selections and stale prompts. Preserve existing execution commands. |
| H23 | H09, H22 | Ship `ctePreview` with an ephemeral inspector, separate read-only execution and cleanup. Prove a write consumer cannot run, even after target changes. |
| H24 | H21 | Capture estimate-only scope, history receipts and the `viewHistory` and SQL Server `viewPlan` links. Verify hidden history, pause, retention, mismatched handles and detached output. |
| H25 | H21 | Extend provenance to deterministic multi-result scopes. Test trigger-injected sets, identical shapes, same-line ranges, child jobs, skipped results and unprovable scripts. |

### External integrations

```mermaid
flowchart LR
  H10["H10 · Star actions"] --> H26["H26 · BQ advisory"]
  H22["H22 · Run action"] --> H27["H27 · Parameters"]
  H21["H21 · Run identity"] --> H28["H28 · BQ plan link"]
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H26 | H10 | Adapt the BigQuery wide-table advisory to shared expansion, preserving existing settings. Prove no duplicate action, extra lookup or bypassed confirmation. |
| H27 | H22 | Add the value-free parameter adapter to H22 and its H20/H21 dependencies. Connect cost, analysis, execution and link identities. Prove value-only edits invalidate evidence and no values enter hint state. |
| H28 | H21 | Add BigQuery `viewPlan` via the existing viewer. Verify matching job ownership, scope and location, click-only metadata and absent child plans. |

### Label appearance

```mermaid
flowchart LR
  H11["H11 · Star lineage"] --> H29["H29 · Label appearance"]
  H25["H25 · Multiple results"] --> H29
  H26["H26 · BQ advisory"] --> H29
  H27["H27 · Parameters"] --> H29
  H28["H28 · BQ plan link"] --> H29
```

| PR | Requires | Change and merge check |
| --- | --- | --- |
| H29 | H11, H25, H26, H27, H28 | Replace the brackets toggle with five styles for all 38 label kinds. Verify per-kind inheritance, reset and contrast previews in both themes. Check mixed styles, clipping, keyboard access and unchanged SQL across editor windows. |

**Merge rules.** Run both standalone and combined tests as the second
half of each combination lands. In particular, H11 with H17 must prove typed star risks, H10 with H12 must
reconcile shared column flags, and H25 or H28 with H27 must prove parameter-aware identity. Until H13, H10,
H11 and H18 can expose BigQuery counts and expansion hints only on proven local shapes. The later change must
test persistent completeness with both the helper and object lenses. Existing Quick Fix remains independently
available. Until H27, suppress parameter-dependent cost, schema, Run, preview and execution links. H23 excludes
bound parameters unless its adapter proves exact rebinding. Serialize conflicting saved-index format edits
from H12/H13 and shared catalogue edits by merging the integration branch and regenerating outputs. Every PR
owns its checks. Until H27 require positive proof that no parameters are needed for dependent evidence and actions.

## Verification and rollout

- **Catalogue and isolation.** Generate tests per ID and supported provider. Exercise only-this-hint, all-except-this,
  all off, provider inheritance, per-tab exceptions, preset changes, resets, settings reload and cross-window updates.
  Test that switching off type hints leaves nullability and narrowing intact, and hiding Run leaves View results.
  Check settings schema, invalid keys, file size, accessibility text and persistence.
- **Semantic goldens.** In `backend/Varia.Backend.Tests/` add offline suites beside `TsqlDiagnosticChecks`,
  `GoogleSqlParserChecks`, `SearchLookupChecks` and `BigQueryIndexChecks`. Assert UTF-16 spans, ordered outputs,
  evidence, edges and deliberate omissions. Include Unicode and CRLF, reserved names, aliases, incomplete typing,
  80-column swaps, unknown stars, duplicate names, mixed decimal scales, CASE branches, outer joins, missing
  composite pairs, nested arrays and structs, BY NAME, shadowed CTEs, temp redefinition and hostile depth.
- **Expansion parity.** Extend `tests/sql-quick-fixes.test.ts`, `tests/sql-quick-fixes-monaco.test.ts` and
  `tests/bq-cost-hygiene.test.ts` with the integrated features. Compare counts, ordering, labels, quoted text, undo
  and selection for unqualified and qualified stars, CTEs, hidden columns, USING, EXCEPT and REPLACE. Include
  200 vs 201 columns, hard-limit refusal, COUNT(*), multiplication, comments, stale cache, read-only editors and edits
  during confirmation. Test same-version URI reuse, changed database and index refresh during an open toast,
  EXISTS, STRUCT, session shadowing, alias collisions and cancelled confirmation. With hints disabled the
  original valid actions must still pass unchanged.
- **Renderer and execution.** Add `tests/query-hints.test.ts` and extend language validation, diagnostics, statement
  scope, safety, BigQuery dry-run/cost, queries, query-output and plan-history tests. Exercise cancellation, foreground
  preemption, out-of-order responses, late index arrival, model reuse, tab switches, target changes, revision mismatch,
  output disposal, history pause and partial provider failures. Verify ordinary copy matches the exact selected SQL
  without any hints. Logs must omit SQL, values and metadata labels.
- **Adversarial fixtures.** Cover delayed settings load with persisted Off, reused model IDs and a close overtaking
  metadata dispatch. Change SQL while a gate is pending, including edit and undo to identical text. Test estimated
  plans without grids, discarded results, trigger-generated sets and missing preview ownership. Require exactly one
  pass through each applicable preflight for a successful preview and zero dispatches on denial or cancellation.
  Exercise a valid first session, explicitly fresh mode, queued changes to defaults, an expired session shadowing
  a same-named permanent table, parameter-only changes and omitted cost schema. Verify a positive boolean without
  preflight cannot authorize a lens. Test SELECT INTO and WITH ... DELETE under reads-only filtering and partial
  BigQuery child lists with nonnegative affected counts. Test clipped types, incomplete schema, unknown
  nullability and row truncation separately, including a valid grid without a type overlay. Extend
  `tests/bq-parameter-popover.test.ts` and `tests/bq-plan-viewer.test.ts`
  with their integrations. Assert no additional REST, SQL or dry-run requests from passive hints. In
  `tests/bq-cost-hygiene.test.ts` verify spend receives terminal top-level billed bytes once per lens Run or
  executed preview, even with delayed settlement. Inspector, dry runs, child jobs and navigation add nothing.
- **End to end.** Extend `scripts/language-services-smoke.mjs`, `editor-smoke.mjs` and `grouped-results-smoke.mjs`
  through `scripts/fixtures/ui.mjs`. Exercise split views, popouts, narrow widths, large fonts, both themes, word
  wrap, keyboard-only navigation and existing shortcuts on Windows, macOS and Linux. Assert unchanged model text,
  cursor and viewport after asynchronous updates. Assert previewing a write-consuming CTE submits no write.
- **Accuracy and performance.** Compare SQL Server against opt-in live result and describe fixtures. Use synthetic
  BigQuery REST responses and emulator coverage offline and the owner's gated project checks for real Google
  metadata. Never require real credentials or billing in CI. Benchmark cold and warm indexes, rapid typing, scrolling,
  many tabs, 250,000-character scripts and cancellation. Measure latency, memory, IPC bytes and call counts against
  hints disabled. Block rollout on extra automatic provider calls, unbounded growth or foreground regressions.
- **Visual review.** Maintain a checklist mapping all 39 IDs and each settings, menu, inspection, trace, overflow,
  confirmation and preview surface to screenshots. Capture the running editor using controlled fictional fixtures
  for both providers. Include layout and theme variants, scrub private data and verify each image at the final
  revision. Embed the labelled captures in the integrated PR description with a section for testing each feature.
- **Shipping.** Follow [testing](testing.md) and [CI](ci.md). Register new suites, regenerate affected settings,
  commands, keybindings, gestures and theme outputs per [CLAUDE.md](../CLAUDE.md). Run focused tests while developing,
  `npm run check` before each commit and the relevant smoke suites. Update [language services](language-services.md),
  [BigQuery](bigquery.md), [results](results-tools.md), [execution plans](execution-plans.md), [IPC](ipc.md),
  the affected Getting Started guides and Unreleased with each shipped feature. Use fictional samples that require
  no connection to explore. Fold the durable guidance into those pages and retire this plan when complete.
