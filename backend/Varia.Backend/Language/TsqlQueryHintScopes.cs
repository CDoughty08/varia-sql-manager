using System.Globalization;
using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private sealed record Definition(int Id, string Name, Dictionary<string, int> Columns,
        Func<string, bool>? MayHaveColumn = null);
    private sealed record Input(string[] Path, QueryHintSpan Span, string? Alias, Definition? Local, NamedTableReference? Table,
        bool NeedsQualifier = false)
    {
        internal string Qualifier => Alias ?? Path[^1];
        internal int? Source;
        internal bool Extend;
    }

    // Reserve all CTE names before reading the first definition. A forward, recursive, duplicate or
    // case-ambiguous use must not fall through to a permanent table. References require exact spelling.
    private readonly Dictionary<string, Definition?> ctes = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Definition?> temps = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> droppedTemps = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Definition?> tableVariables = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<int> incompleteOutputs = [];
    private readonly HashSet<int> written = [];
    // References need exact spelling, but a write through another casing may be the same
    // variable under the server collation. Invalidate it even outside the requested span.
    private readonly Dictionary<string, string> sourceFreeLocals = new(StringComparer.OrdinalIgnoreCase);

    private bool SourceFree(ScalarExpression? value) => value is IntegerLiteral or NumericLiteral or StringLiteral or NullLiteral
        or RealLiteral or BinaryLiteral or MoneyLiteral ||
        value is VariableReference variable && sourceFreeLocals.GetValueOrDefault(Key(variable.Name)) == variable.Name;

    private void InvalidateAssignments(QueryExpression expression)
    {
        if (sourceFreeLocals.Count == 0) return;
        var pending = new Stack<QueryExpression>();
        pending.Push(expression);
        while (pending.TryPop(out var query))
        {
            token.ThrowIfCancellationRequested();
            switch (query)
            {
                case QuerySpecification select:
                    foreach (var item in select.SelectElements)
                        if (item is SelectSetVariable assignment) sourceFreeLocals.Remove(Key(assignment.Variable.Name));
                    break;
                case QueryParenthesisExpression wrapper: pending.Push(wrapper.QueryExpression); break;
                case BinaryQueryExpression set:
                    pending.Push(set.FirstQueryExpression);
                    pending.Push(set.SecondQueryExpression);
                    break;
            }
        }
    }

    // Only for possible collisions, shadowing and invalidation. A collision cannot prove
    // identity. LocalInput, BindField and SourceFree still require the original spelling.
    private static string Key(string value)
    {
        var name = value.TrimEnd(' ');
        if (Ascii.IsValid(name) || !Safe(name)) return name;
        var key = new StringBuilder(name.Length);
        foreach (var rune in name.Normalize(NormalizationForm.FormKD).EnumerateRunes())
        {
            if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.NonSpacingMark or
                UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark) continue;
            if (rune.Value == 'ı') key.Append('I');
            else if (rune.Value is 'ß' or 'ẞ') key.Append("ss");
            // After width and voicing decomposition, fold corresponding katakana
            // and hiragana (including the iteration mark) for kana-insensitive writes.
            else if (rune.Value is >= 0x30a1 and <= 0x30f6 or 0x30fd) key.Append((char)(rune.Value - 0x60));
            else key.Append(rune);
        }
        return key.ToString().TrimEnd(' ');
    }
    private static bool Safe(string? value) => QueryHintRequest.SafeLabel(value, 128);
    private static bool Temp(SchemaObjectName path) => path.Identifiers is [var name] &&
        name.Value.StartsWith('#') && !name.Value.StartsWith("##", StringComparison.Ordinal) && Safe(name.Value);

    private int DeclareScope(TSqlFragment node, string kind, Identifier name, int? parent = null)
    {
        var scope = slots.Count;
        slots.Add((new(scope, "scope", Span(node), Parent: parent, DeclarationKind: kind,
            Declaration: name.Value, Identifier: Span(name)), null));
        return scope;
    }

    private void DeclareTable(TSqlStatement statement, Identifier name, TableDefinition? body, bool variable)
    {
        var definitions = variable ? tableVariables : temps;
        var key = Key(name.Value);
        if (variable && variables.ContainsKey(name.Value))
        {
            variables[name.Value] = null;
            sourceFreeLocals.Remove(key);
            definitions[key] = null;
            facts.Incomplete("ambiguous");
            return;
        }
        if (!Safe(name.Value) || !definitions.TryAdd(key, null) || body?.ColumnDefinitions is not { Count: > 0 } fields)
        {
            definitions[key] = null;
            facts.Incomplete("ambiguous");
            return;
        }
        var scope = DeclareScope(statement, variable ? "tableVariable" : "temp", name);
        var first = slots.Count;
        foreach (var field in fields)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return;
            if (field.ColumnIdentifier is not { } column || !Safe(column.Value)) { facts.Incomplete("unsupported"); return; }
            var type = field.DataType is not null ? TsqlQueryHintTypes.Explicit(field.DataType, cast: false) : null;
            var declared = field.Constraints.OfType<NullableConstraintDefinition>().FirstOrDefault()?.Nullable;
            slots.Add((new(slots.Count, "output", Span(column), Scope: scope, Ordinal: slots.Count - first + 1,
                Name: new(column.Value, "syntax")), () => new(type, declared, Evidence: "syntax", Label: CollationLabel.Implicit)));
        }
        definitions[key] = Define(scope, first, fields.Count, null);
        if ((inserts || trace || conversions) && definitions[key] is not null && fields.All(PlainColumn))
            declaredTargets[scope] = [.. fields.Select(field => field.ColumnIdentifier.Value)];
    }

    // The declaration's explicit list replaces SELECT's names by position. A wildcard, unnamed column,
    // duplicate or wrong width cannot prove a downstream column identity.
    private Definition? Define(int scope, int first, int count, IList<Identifier>? names)
    {
        if (first < 0 || OverBudget) return null;
        if (names is { Count: > 0 } && names.Count != count) { facts.Incomplete("unsupported"); return null; }
        var fields = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < count; i++)
        {
            token.ThrowIfCancellationRequested();
            var output = slots[first + i].Item;
            var name = names is { Count: > 0 } ? names[i].Value : output.Name?.Value;
            if (output.Kind != "output" || output.Ordinal != i + 1 || name is null || !Safe(name) || !fields.TryAdd(Key(name), output.Id))
            {
                facts.Incomplete("ambiguous");
                return null;
            }
        }
        if (names is { Count: > 0 })
        {
            // ORDER BY sees the inner SELECT's names, before a CTE or derived table renames them.
            // An unnamed expression must keep using its text even once it has a public name.
            for (var i = first + count; ordinals && i < slots.Count; i++)
            {
                var site = slots[i].Item;
                if (site.Kind != "ordinal" || site.Scope != scope || site.Output is not { } id) continue;
                var local = slots[id].Item.Name;
                if (local?.Value != names[id - first].Value)
                    slots[i] = (site with { Name = local ?? new QueryHintFacet<string>(null, Unknown: "unresolved") }, null);
            }
            for (var i = 0; i < count; i++)
            {
                var (item, column) = slots[first + i];
                slots[first + i] = (item with { Name = new(names[i].Value, "syntax") }, column);
            }
        }
        if (inspect) facts.CompleteColumns(scope);
        return new(scope, slots[scope].Item.Declaration!, fields);
    }

    private bool With(WithCtesAndXmlNamespaces? clause, int parent)
    {
        if (clause is null) return true;
        var list = clause.CommonTableExpressions;
        if (clause.XmlNamespaces is not null || clause.ChangeTrackingContext is not null || list.Count is 0 or > 32)
        {
            facts.Incomplete("unsupported");
            return false;
        }
        foreach (var cte in list)
            if (!Safe(cte.ExpressionName.Value) || !ctes.TryAdd(Key(cte.ExpressionName.Value), null))
            {
                facts.Incomplete("ambiguous");
                return false;
            }
        foreach (var cte in list)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return false;
            var name = cte.ExpressionName;
            var scope = DeclareScope(cte, "cte", name, parent);
            ctes[Key(name.Value)] = QueryDefinition(cte.QueryExpression, cte.Columns, scope, 0);
        }
        return true;
    }

    private Definition? QueryDefinition(QueryExpression expression, IList<Identifier>? columns, int scope, int depth, bool lateral = false)
    {
        if (expression is not QuerySpecification query || !SimpleProjection(query))
        {
            facts.Incomplete("unsupported");
            return null;
        }
        var first = Project(query, scope, depth, out _, lateral: lateral);
        var definition = Define(scope, first, query.SelectElements.Count, columns);
        if (definition is null && inspect && first >= 0 && query.SelectElements.Any(item => item is SelectStarExpression))
            // A wildcard obscures ordinals, but known local names can still rule out
            // an unrelated schema function. Never expose these names as bound fields.
            return new(scope, slots[scope].Item.Declaration!, [], catalog is not null ? InspectionNames(columns, query) : null);
        return definition;
    }

    private void Into(SelectStatement select)
    {
        var name = select.Into.BaseIdentifier;
        var key = Key(name.Value);
        if (!temps.TryAdd(key, null)) { temps[key] = null; facts.Incomplete("ambiguous"); return; }
        if (select.ComputeClauses.Count != 0) { facts.Incomplete("unsupported"); return; }
        var scope = DeclareScope(select, "temp", name);
        if (With(select.WithCtesAndXmlNamespaces, scope)) temps[key] = QueryDefinition(select.QueryExpression, null, scope, 0);
    }

    private const int MaxJoinedSources = 32;

    private List<Input>? Sources(QuerySpecification query, int scope, int depth, bool lateral)
    {
        if (query.FromClause is null) return [];
        if (depth >= 16 || query.FromClause.TableReferences.Count > MaxJoinedSources) return null;
        var inputs = new List<Input>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var predicates = new List<BooleanExpression>();
        var pending = new Stack<(TableReference, bool, bool)>(query.FromClause.TableReferences.Reverse().Select(t => (t, false, lateral)));
        while (pending.TryPop(out var next))
        {
            var (reference, extend, applying) = next;
            token.ThrowIfCancellationRequested();
            if (OverBudget || inputs.Count + pending.Count >= MaxJoinedSources) return null;
            Input? item;
            switch (reference)
            {
                case QualifiedJoin join:
                    pending.Push((join.SecondTableReference, extend || join.QualifiedJoinType is QualifiedJoinType.LeftOuter or QualifiedJoinType.FullOuter, applying));
                    pending.Push((join.FirstTableReference, extend || join.QualifiedJoinType is QualifiedJoinType.RightOuter or QualifiedJoinType.FullOuter, applying));
                    if (conversions) predicates.Add(join.SearchCondition);
                    continue;
                case UnqualifiedJoin join:
                    pending.Push((join.SecondTableReference, extend || join.UnqualifiedJoinType == UnqualifiedJoinType.OuterApply,
                        applying || join.UnqualifiedJoinType is UnqualifiedJoinType.CrossApply or UnqualifiedJoinType.OuterApply));
                    pending.Push((join.FirstTableReference, extend, applying));
                    continue;
                case JoinParenthesisTableReference wrapper:
                    pending.Push((wrapper.Join, extend, applying));
                    continue;
                case NamedTableReference table:
                    var path = table.SchemaObject.Identifiers.Select(part => part?.Value ?? "").ToArray();
                    if (path.Length is < 1 or > 4 || path.Any(part => !Safe(part))) return null;
                    var key = Key(path[^1]);
                    if (path.Length == 1 && ctes.TryGetValue(key, out var cte))
                        item = LocalInput(cte, path[0], table.SchemaObject, table.Alias);
                    else if (path[^1].StartsWith('#'))
                    {
                        if (!Temp(table.SchemaObject)) return null;
                        // Keep explicit expressions in every scope. An undeclared session table
                        // cannot supply a column, resolve a star or stand in for part of a join.
                        if (query.FromClause.TableReferences is [NamedTableReference] &&
                            !temps.ContainsKey(key) && !droppedTemps.Contains(key) && (table.Alias is null || Safe(table.Alias.Value)))
                        {
                            facts.Incomplete("unresolved");
                            return [];
                        }
                        item = LocalInput(temps.GetValueOrDefault(key), path[0], table.SchemaObject, table.Alias);
                    }
                    else item = new(path, Span(table.SchemaObject), table.Alias?.Value, null, table, NeedsQualifier: lateral);
                    break;
                case VariableTableReference variable:
                    var name = variable.Variable.Name;
                    item = LocalInput(tableVariables.GetValueOrDefault(Key(name)), name, variable.Variable, variable.Alias);
                    break;
                case QueryDerivedTable { Alias: { } alias } derived when Safe(alias.Value):
                    var child = DeclareScope(derived, "derived", alias, scope);
                    var local = QueryDefinition(derived.QueryExpression, derived.Columns, child, depth + 1, applying);
                    item = LocalInput(local, alias.Value, alias, alias);
                    break;
                default: return null;
            }
            if (item is null || !Safe(item.Qualifier) || !names.Add(Key(item.Qualifier))) return null;
            item.Extend = extend;
            inputs.Add(item);
        }
        foreach (var condition in predicates) Predicate(condition, inputs, scope, "join");
        return inputs;

        static Input? LocalInput(Definition? definition, string name, TSqlFragment span, Identifier? alias) =>
            definition?.Name == name ? new([name], Span(span), alias?.Value, definition, null) : null;
    }

    private static bool PossibleCteTarget(SchemaObjectName path, WithCtesAndXmlNamespaces? clause) =>
        path.Identifiers.Count == 1 && clause?.CommonTableExpressions.Any(cte =>
            Key(cte.ExpressionName.Value).Equals(Key(path.BaseIdentifier.Value), StringComparison.OrdinalIgnoreCase)) == true;

    // Bind the SELECT against the old state first. Even skipped and unsupported INSERTs can write
    // a local table through a qualified name, an updatable CTE or a secondary OUTPUT INTO target.
    private void InvalidateWrites(InsertStatement statement)
    {
        if (temps.Count == 0 || !lineage && !trace) return;
        var insert = statement.InsertSpecification;
        if (insert.OutputIntoClause?.IntoTable is NamedTableReference output) Retire(output.SchemaObject);
        if (insert.Target is not NamedTableReference table) return;
        var path = table.SchemaObject;
        if (PossibleCteTarget(path, statement.WithCtesAndXmlNamespaces))
        {
            // Resolving a writable CTE's physical target requires more than a SELECT projection.
            foreach (var prior in temps.Values)
                if (prior is not null) written.Add(prior.Id);
        }
        else Retire(path);

        void Retire(SchemaObjectName name)
        {
            if (temps.GetValueOrDefault(Key(name.BaseIdentifier.Value)) is { } prior) written.Add(prior.Id);
        }
    }

    private void WriteUse(InsertSpecification insert, int root, WithCtesAndXmlNamespaces? clause)
    {
        if (!Track) return;
        var variable = (insert.Target as VariableTableReference)?.Variable;
        var table = (insert.Target as NamedTableReference)?.SchemaObject;
        if (table is not null && PossibleCteTarget(table, clause)) return;
        if (variable is null && (table is null || !Temp(table)))
        {
            if (inspect && table is not null)
            {
                var path = table.Identifiers.Select(p => p?.Value ?? "").ToArray();
                if (path.Length is >= 1 and <= 3 && path.All(Safe) && !path[^1].StartsWith('#'))
                    AddInspection(root, Span(table), path, null, "write", "relation");
            }
            return;
        }
        var name = variable?.Name ?? table!.BaseIdentifier.Value;
        var definitions = variable is null ? temps : tableVariables;
        if (definitions.GetValueOrDefault(Key(name)) is not { } local || local.Name != name) return;
        slots.Add((new(slots.Count, "source", Span((TSqlFragment?)variable ?? table!), Scope: root,
            Name: new(local.Name, "syntax"), DefinitionId: local.Id, Usage: "write"), null));
    }

    private static Input? Resolve(List<Input> inputs, IList<Identifier> parts)
    {
        // In an APPLY body a missing bare column can bind to an outer row. Syntax alone
        // cannot prove the physical source has it. Local declarations check their own fields.
        if (parts.Count == 1 && inputs is [{ NeedsQualifier: false } single]) return single;
        return parts.Count == 2 ? inputs.FirstOrDefault(input => input.Qualifier == parts[0].Value) : null;
    }

    private bool BindField(ColumnReferenceExpression column, int operand, List<Input> inputs)
    {
        var parts = column.MultiPartIdentifier?.Identifiers;
        if (parts is not { Count: 1 or 2 } || !Safe(parts[^1].Value) || Resolve(inputs, parts) is not { } input)
        {
            facts.Incomplete("unresolved");
            return false;
        }
        var field = parts[^1].Value;
        var from = input.Source;
        if (input.Local is { } local)
        {
            if (!local.Columns.TryGetValue(Key(field), out var id) || slots[id].Item.Name?.Value != field)
            {
                facts.Incomplete("unresolved");
                return false;
            }
            // Later INSERTs preserve the declared type but invalidate SELECT INTO's initial row provenance.
            if (!written.Contains(local.Id) || slots[id].Item.Form is null)
            {
                if (incompleteOutputs.Contains(id)) return false;
                from = id;
            }
        }
        if (from is null || !trace && !lineage) return true;
        var (item, probe) = slots[operand];
        slots[operand] = (item with { Origin = [.. input.Path, field], Relation = input.Source, Qualifier = input.Alias }, probe);
        // Keep the local read site navigable in addition to its defining column, as in GoogleSQL.
        if (input.Source is { } read && read != from.Value) edges.Add(new("contributes", read, operand, "syntax"));
        edges.Add(new("contributes", from.Value, operand, "syntax"));
        return true;
    }
}
