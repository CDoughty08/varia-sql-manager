using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private readonly bool lineage = request.Families.Contains("lineage");
    private bool Follow => lineage || trace;
    private Dictionary<string, Definition> ctes = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Definition?> temporary = new(StringComparer.OrdinalIgnoreCase);
    private int remainingPrivateColumns = QueryHintBuilder.MaxItems;

    // A declaration becomes visible only after its entire body. A null temporary entry is a tombstone:
    // a DROP does not prove the absence or shape of a permanent object or an earlier session table.
    private sealed class Definition(string? kind, string? name, QueryHintSpan? identifier)
    {
        internal readonly string? Kind = kind, Name = name;
        internal readonly QueryHintSpan? Identifier = identifier;
        internal readonly Dictionary<string, int> Columns = new(StringComparer.Ordinal);
        internal int Scope;
        internal bool Unknown, Written, DeclaredColumns;
        internal HashSet<string>? StarColumns;
        internal bool OpaqueArray;
        internal bool ShapeOnly => OpaqueArray || Unknown && StarColumns is not null;
        // Shadow-only declarations need no published scope. Keep write proof on the declaration itself.
        internal string[]? DeclaredTargets;
        internal Dictionary<string, Value>? PrivateValues;

        internal void Add(string? name, int output)
        {
            if (name is null) { Unknown = true; return; }
            var key = Key(name);
            if (!Columns.TryAdd(key, output)) Columns[key] = -1;
        }
    }

    private sealed record Relation(string[] Path, string? Alias, QueryHintSpan Span, Definition? Definition,
        GoogleSqlTableReference? Table, GoogleSqlTableFunctionExpression? Function = null)
    {
        internal string? KeyName { get; } = Alias is not null ? Key(Alias) : Path.Length == 0 ? null : Key(Path[^1]);
        internal bool Correlated(HashSet<string> names) => Path.Length > 1 && names.Contains(Key(Path[0]));
        internal GoogleSqlHintCatalog.Star? HotStar;
        internal HashSet<string>? UsingKeys;
        internal bool Selected;
        internal int Id;
        internal Value? Element;
        internal string? Offset;
        internal bool Extended;
    }
    private sealed record Origin(Relation Input, string[] Path, int? Output);

    private const int MaxJoinedSources = QueryHintBuilder.MaxStarSources;

    // Structural preflight and full binding must agree on local names and shadows.
    // Resolve only the reference here, without accessing the catalog or publishing facts.
    private Relation? TableInput(GoogleSqlTableReference table, out string failure)
    {
        failure = "unsupported";
        var alias = table.Alias is { } a ? Identifier(a.Alias) : null;
        if (alias is null && table.Alias is not null) return null;
        // A quoted CTE can contain characters that a physical table name cannot.
        // A dotted token could also spell a catalog path, so neither interpretation is safe.
        if (ctes.Count > 0 && Single(table.Name) is { } reference && ctes.TryGetValue(Key(reference), out var local))
        {
            if (reference.Contains('.')) { failure = "ambiguous"; return null; }
            if (local.Name == reference) return new([reference], alias, Span(table.Name), local, null);
        }
        if (TablePath(table.Name) is not { } path) return null;
        Definition? definition = null;
        // A possible Unicode case collision can rule out a permanent table without
        // proving an exact (or ASCII-insensitive) reference to the declaration.
        if (path.Length == 1 && ctes.TryGetValue(Key(path[0]), out definition) && Key(definition.Name!) != Key(path[0]))
        {
            failure = "ambiguous";
            return null;
        }
        if (definition is null && TempPath(path))
        {
            failure = "unresolved";
            if (temporary.TryGetValue(Key(path[^1]), out definition))
            {
                if (definition is null || definition.Name != path[^1]) return null;
            }
            else if (path.Length == 2) return null;
        }
        return new(path, alias, Span(table.Name), definition, definition is null ? table : null);
    }

    private bool ReadSources(GoogleSqlTableExpression? from, int scope, List<Relation> sources, bool allowOpaqueArray)
    {
        if (from is null) return true;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return Visit(from, 0);

        bool Visit(GoogleSqlTableExpression node, int depth)
        {
            token.ThrowIfCancellationRequested();
            if (depth > 64 || sources.Count >= MaxJoinedSources) return Reject("budget");
            switch (node)
            {
                case GoogleSqlJoinTableExpression join:
                    var first = sources.Count;
                    if (!Visit(join.Left, depth + 1)) return false;
                    var right = sources.Count;
                    if (!Visit(join.Right, depth + 1)) return false;
                    if (Conversions && join.Condition is GoogleSqlOnJoinCondition on)
                        Infer(on.Predicate, sources, scope, context: "join");
                    var leftJoin = join.JoinModifiers.Any(t => t.IsKeyword("LEFT") || t.IsKeyword("FULL"));
                    var rightJoin = join.JoinModifiers.Any(t => t.IsKeyword("RIGHT") || t.IsKeyword("FULL"));
                    for (var i = first; i < sources.Count; i++) sources[i].Extended |= i < right ? rightJoin : leftJoin;
                    return true;
                case GoogleSqlUnnestTableExpression unnest:
                    var elementAlias = unnest.Alias is { } named ? Identifier(named.Alias) : null;
                    var offset = unnest.WithOffset is not { } position ? null :
                        position.Alias is { } explicitName ? Identifier(explicitName.Alias) : "offset";
                    if (elementAlias is null && unnest.Alias is not null || offset is null && unnest.WithOffset is not null)
                        return Reject("unsupported");
                    var array = Infer(unnest.Expression, sources, scope);
                    if (array.Element is null) facts.Incomplete(array.Reason);
                    sources.Add(new([], elementAlias, Span(unnest), null, null)
                        { Element = ElementOf(array) ?? Unresolved, Offset = offset is null ? null : Key(offset) });
                    break;
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } table:
                    if (TableInput(table, out var failure) is not { } input) return Reject(failure);
                    if (input.Correlated(names))
                    {
                        // A single quoted path is not evidence of an implicit UNNEST.
                        var path = input.Path;
                        if (table.Name.Segments.Count != path.Length) return Reject("ambiguous");
                        var element = ElementOf(Reference(path, sources));
                        if (element is null && !allowOpaqueArray) return Reject("ambiguous");
                        sources.Add(new([], input.Alias ?? path[^1], Span(table.Name), null, null) { Element = element ?? Unresolved });
                    }
                    else sources.Add(input);
                    break;
                // A qualified table function can coexist with other provable inputs.
                // Its output columns stay opaque regardless of object inspection.
                case GoogleSqlTableFunctionExpression function when TablePath(function.Name) is { Length: >= 2 } functionPath:
                    var labelName = function.Alias is null ? null : Identifier(function.Alias.Alias);
                    if (function.Alias is not null && labelName is null) return Reject("unsupported");
                    sources.Add(new(functionPath, labelName, Span(function.Name), null, null, function));
                    break;
                case GoogleSqlSubqueryTableExpression subquery:
                    var derived = new Definition(null, null, null);
                    if (subquery.Alias?.Alias is { } id)
                    {
                        if (Identifier(id) is not { } name) return Reject("unsupported");
                        derived = new Definition("derived", name, new(id.Start, id.End));
                    }
                    if (!MapSelect(subquery.Query, Span(subquery), parent: scope, definition: derived)) return false;
                    sources.Add(new(derived.Name is { } label ? [label] : [], null, Span(subquery), derived, null));
                    break;
                default:
                    return Reject("unsupported");
            }
            if (sources[^1].KeyName is { } key && !names.Add(key) ||
                sources[^1].Offset is { } offsetName && !names.Add(offsetName)) return Reject("ambiguous");
            return true;
        }
    }

    private bool Reject(string reason)
    {
        facts.Incomplete(reason);
        return false;
    }

    private Origin? Resolve(GoogleSqlExpressionNode expression, List<Relation>? sources)
    {
        if (sources is not { Count: > 0 } || OperandName(expression) is not { } column) return null;
        // A nested field or an UNNEST binding is not a direct base-column lineage edge.
        if (expression is GoogleSqlMemberAccessExpression { Target: not GoogleSqlIdentifierExpression } ||
            sources.Any(s => s.Element is not null && (expression is not GoogleSqlMemberAccessExpression
                { Target: GoogleSqlIdentifierExpression ownerId } || Identifier(ownerId.Identifier) is not { } prefixId ||
                s.KeyName == Key(prefixId)))) return null;
        var key = Key(column);
        Relation? chosen = null;
        if (expression is GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression owner })
        {
            if (Identifier(owner.Identifier) is not { } prefix) return null;
            var qualifier = Key(prefix);
            chosen = sources.FirstOrDefault(r => r.KeyName == qualifier);
            if (chosen is not null && AliasCollision(sources, prefix)) return Missing("ambiguous");
        }
        else
        {
            if (locals.ContainsKey(key) || sources.Exists(r => StringComparer.OrdinalIgnoreCase.Equals(r.KeyName, key)))
                return Missing("ambiguous");
            // Without a qualifier all competing relations must rule the column out. A partial or
            // absent catalog can never prove this for an ordinary table in a multi-source query.
            foreach (var input in sources)
            {
                if (input.Definition is { Unknown: false } local)
                {
                    if (catalog.CaseVariant(local.Columns, column)) return Missing("ambiguous");
                    if (!local.Columns.ContainsKey(key)) continue;
                }
                else if (sources.Count > 1) return Missing("ambiguous");
                if (chosen is not null) return Missing("ambiguous");
                chosen = input;
            }
        }
        if (chosen is null || chosen.Function is not null) return Missing("unresolved");
        int? output = null;
        if (chosen.Definition is { } def)
        {
            if (def.Unknown || def.OpaqueArray || !def.Columns.TryGetValue(key, out var slot)) return Missing("unresolved");
            if (slot < 0) return Missing("ambiguous");
            // A write retires the rows of a CTAS as the sole origin, but a declared
            // column is still a valid navigation target regardless of its contents.
            if (!def.Written || def.DeclaredColumns) output = slot;
        }
        return new(chosen, [.. chosen.Path, column], output);

        Origin? Missing(string reason)
        {
            facts.Incomplete(reason);
            return null;
        }
    }

    private bool SourceLinks(Origin? origin, int operand) => origin is null ||
        Add(new QueryHintEdge("contributes", origin.Input.Id, operand, "syntax")) &&
        (origin.Output is not { } output || Add(new QueryHintEdge("contributes", output, operand, "syntax")));

    private static bool TempPath(string[] path) => path.Length == 1 ||
        path.Length == 2 && path[0].Equals("_SESSION", StringComparison.OrdinalIgnoreCase);

    private bool CreateTemp(GoogleSqlCreateStatement create)
    {
        if (create.ObjectKind != GoogleSqlCreateObjectKind.Table || create.IfNotExistsKeywords.Count != 0 ||
            create.Modifiers.Count is not (1 or 3) ||
            create.Modifiers.Count == 3 && (!create.Modifiers[0].IsKeyword("OR") || !create.Modifiers[1].IsKeyword("REPLACE")) ||
            !create.Modifiers[^1].IsKeyword("TEMP") && !create.Modifiers[^1].IsKeyword("TEMPORARY") ||
            TablePath(create.Name) is not { } path || !TempPath(path) ||
            create.Name.Segments[^1].Tokens is not [var id] || create.Clauses is not ([GoogleSqlAsQueryClause] or [GoogleSqlColumnDefinitionList]))
            return Reject("unsupported");
        var key = Key(path[^1]);
        if (temporary.GetValueOrDefault(key) is { } existing && (create.Modifiers.Count == 1 || existing.Name != path[^1]))
            return Reject("ambiguous");
        var temp = new Definition("temp", path[^1], new(id.Start, id.End));
        var publish = Track || Projects || Conversions ||
            create.AsQuery is { } requested && HasRequestedShape(requested.Query);
        if (!publish)
        {
            // Keep declaration-only evidence private for mapping-only requests.
            if (temporary.Count >= QueryHintBuilder.MaxItems && !temporary.ContainsKey(key)) return Reject("budget");
            if (!inserts && !sets)
            {
                temp.Unknown = true;
                temporary[key] = temp;
                return true;
            }
            if (create.Columns is { } list && (remainingPrivateColumns -= list.Elements.Count) < 0) return Reject("budget");
        }
        if (create.AsQuery is { } body)
        {
            var before = CaptureGraph();
            var mapped = MapSelect(body.Query, Span(create), definition: temp);
            if (!publish)
            {
                // A CTAS proves types for named destinations, never an omitted column
                // list. Detach the inferred values from the provisional graph IDs.
                remainingPrivateColumns -= temp.Columns.Count;
                temp.Unknown |= !mapped;
                temp.PrivateValues = new(StringComparer.Ordinal);
                foreach (var (field, slot) in temp.Columns)
                    if (slot >= 0) temp.PrivateValues.Add(field, values.GetValueOrDefault(slot, Unresolved));
                if (!DiscardGraph(before)) return false;
                if (remainingPrivateColumns < 0) return Reject("budget");
            }
            else if (!mapped) return false;
        }
        else
        {
            temp.DeclaredColumns = true;
            if (publish)
            {
                temp.Scope = next++;
                if (!Add(new QueryHintItem(temp.Scope, "scope", Span(create), DeclarationKind: temp.Kind,
                    Declaration: temp.Name, Identifier: temp.Identifier))) return false;
            }
            else temp.PrivateValues = new(StringComparer.Ordinal);
            // A table declaration remains a shadow if any column is opaque. Publish
            // the exact declaration but never leave a prefix of its column order.
            var beforeColumns = CaptureGraph();
            var columns = create.Columns!.Elements;
            HashSet<string> names = new(StringComparer.OrdinalIgnoreCase);
            var plain = (inserts || trace || Conversions) && columns is [.., GoogleSqlColumnDefinition { TrailingComma: null }];
            foreach (var element in columns)
            {
                token.ThrowIfCancellationRequested();
                if (element is not GoogleSqlColumnDefinition { Type: not null } column ||
                    Identifier(column.Name) is not { } name) return UnknownDeclaration("unsupported");
                var field = Key(name);
                if (!names.Add(name) || !temp.Columns.TryAdd(field, publish ? next : -1)) return UnknownDeclaration("ambiguous");
                var declared = column.ConstraintsAndOptions.Count == 0 ? Declared(column.Type, parameters: true) : Unsupported;
                // Only valid simple scalar declarations, including parameterized types, prove implicit order.
                plain &= declared.Target is not null && BqNames.IsColumn(name);
                if (!publish) { temp.PrivateValues!.Add(field, declared); continue; }
                values[next] = declared;
                var type = request.SchemaFor(temp.Kind) && declared.Type is not null ? declared.Target ?? Display(declared) : null;
                // The declaration contributes to schema inspection only. Leave its projection form unset.
                if (!Add(new QueryHintItem(next++, "output", new(column.Name.Start, column.Name.End),
                    Scope: temp.Scope, Ordinal: temp.Columns.Count, Name: new(name, "syntax"),
                    Type: type is null ? null : new(type, "syntax")))) return false;
            }
            if (publish && request.ColumnsFor(temp.Kind) && temp.Columns.Count > 0) inspectedColumns.Add(temp.Scope);
            if (plain) temp.DeclaredTargets = [.. columns.Cast<GoogleSqlColumnDefinition>().Select(column => Identifier(column.Name)!)];

            bool UnknownDeclaration(string reason)
            {
                if (publish) facts.Incomplete(reason);
                temp.Unknown = true;
                temp.Columns.Clear();
                temp.PrivateValues = null;
                temporary[key] = temp;
                return DiscardGraph(beforeColumns);
            }
        }
        temporary[key] = temp;
        return true;
    }

    private bool DropTemp(GoogleSqlUtilityStatement drop)
    {
        if (!drop.LeadKeyword.IsKeyword("DROP") || drop.BodyTokens is not [{ } table, ..] || !table.IsKeyword("TABLE"))
            return Reject("unsupported");
        var parts = drop.BodyTokens;
        var index = parts.Count > 3 && parts[1].IsKeyword("IF") && parts[2].IsKeyword("EXISTS") ? 3 : 1;
        if (parts.Count == index + 3 && Identifier(parts[index])?.Equals("_SESSION", StringComparison.OrdinalIgnoreCase) == true &&
            parts[index + 1].Kind == GoogleSqlTokenKind.Dot) index += 2;
        if (parts.Count != index + 1 || Identifier(parts[index]) is not { } label) return Reject("unsupported");
        var path = label.Split('.');
        if (!TempPath(path) || !temporary.TryGetValue(Key(path[^1]), out var active) || active?.Name != path[^1])
            return Reject("unresolved");
        temporary[Key(path[^1])] = null;
        return true;
    }

    private bool TempWrite(GoogleSqlInsertStatement insert, int scope, string[] path)
    {
        if (!Track) return true;
        if (!TempPath(path) || temporary.GetValueOrDefault(Key(path[^1])) is not { } temp)
        {
            if (!inspect) return true;
            var shadow = TempPath(path) && temporary.ContainsKey(Key(path[^1]));
            var target = !shadow && request.Objects ? catalog.Inspect(insert.Target) : null;
            return Add(new QueryHintItem(next++, "source", Span(insert.Target), Scope: scope,
                Name: new(path[^1], "syntax"), Usage: "write", Object: target));
        }
        return temp.Name != path[^1] ? Reject("unresolved") :
            Add(new QueryHintItem(next++, "source", Span(insert.Target), Scope: scope, Name: new(temp.Name, "syntax"),
                DefinitionId: temp.Scope, Usage: "write"));
    }
}
