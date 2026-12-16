using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private readonly bool lineage = request.Families.Contains("lineage");
    private bool Follow => lineage || trace;
    private Dictionary<string, Definition> ctes = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Definition?> temporary = new(StringComparer.OrdinalIgnoreCase);

    // A declaration becomes visible only after its entire body. A null temporary entry is a tombstone:
    // a DROP does not prove the absence or shape of a permanent object or an earlier session table.
    private sealed class Definition(string? kind, string? name, QueryHintSpan? identifier)
    {
        internal readonly string? Kind = kind, Name = name;
        internal readonly QueryHintSpan? Identifier = identifier;
        internal readonly Dictionary<string, int> Columns = new(StringComparer.Ordinal);
        internal int Scope;
        internal bool Unknown, Written;
        internal HashSet<string>? StarColumns;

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
        internal GoogleSqlHintCatalog.Star? HotStar;
        internal bool Selected;
        internal int Id;
        internal Value? Element;
        internal string? Offset;
        internal bool Extended;
    }
    private sealed record Origin(Relation Input, string[] Path, int? Output);

    private bool ReadSources(GoogleSqlTableExpression? from, int scope, List<Relation> sources)
    {
        if (from is null) return true;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return Visit(from, 0);

        bool Visit(GoogleSqlTableExpression node, int depth)
        {
            token.ThrowIfCancellationRequested();
            if (depth > 64 || sources.Count >= QueryHintBuilder.MaxStarSources) return Reject("budget");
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
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } table
                    when TablePath(table.Name) is { } path:
                    var alias = table.Alias is { } a ? Identifier(a.Alias) : null;
                    if (alias is null && table.Alias is not null) return Reject("unsupported");
                    Definition? definition = null;
                    if (path.Length == 1)
                    {
                        // A possible Unicode case collision can rule out a permanent table without
                        // proving an exact (or ASCII-insensitive) reference to the declaration.
                        if (ctes.TryGetValue(Key(path[0]), out definition) && Key(definition.Name!) != Key(path[0]))
                            return Reject("ambiguous");
                    }
                    else if (Single(table.Name) is { } quoted && ctes.ContainsKey(Key(quoted)))
                        return Reject("ambiguous");
                    if (definition is null && TempPath(path))
                    {
                        if (temporary.TryGetValue(Key(path[^1]), out definition))
                        {
                            if (definition is null || definition.Name != path[^1]) return Reject("unresolved");
                        }
                        else if (path.Length == 2) return Reject("unresolved");
                    }
                    // A path rooted in a preceding alias can denote an implicit correlated UNNEST.
                    if (path.Length > 1 && names.Contains(Key(path[0])))
                    {
                        if (ElementOf(Reference(path, sources)) is not { } element) return Reject("ambiguous");
                        sources.Add(new([], alias ?? path[^1], Span(table.Name), null, null) { Element = element });
                        break;
                    }
                    sources.Add(new(path, alias, Span(table.Name), definition, definition is null ? table : null));
                    break;
                case GoogleSqlTableFunctionExpression function when request.Objects &&
                    TablePath(function.Name) is { Length: >= 2 } functionPath:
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
        }
        else
        {
            if (locals.ContainsKey(key) || sources.Exists(r => r.KeyName == key)) return Missing("ambiguous");
            // Without a qualifier all competing relations must rule the column out. A partial or
            // absent catalog can never prove this for an ordinary table in a multi-source query.
            foreach (var input in sources)
            {
                if (input.Definition is { Unknown: false } local)
                {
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
            if (def.Unknown || !def.Columns.TryGetValue(key, out var slot)) return Missing("unresolved");
            if (slot < 0) return Missing("ambiguous");
            if (!def.Written) output = slot;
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
        if (!Track && !Projects && !Conversions && !inserts && !sets)
        {
            // Outside projection and mapping requests, only the shadow and its lifetime are needed.
            if (temporary.Count >= QueryHintBuilder.MaxItems && !temporary.ContainsKey(key)) return Reject("budget");
            temp.Unknown = true;
            temporary[key] = temp;
            return true;
        }
        if (create.AsQuery is { } body)
        {
            if (!MapSelect(body.Query, Span(create), definition: temp)) return false;
        }
        else
        {
            temp.Scope = next++;
            if (!Add(new QueryHintItem(temp.Scope, "scope", Span(create), DeclarationKind: temp.Kind,
                Declaration: temp.Name, Identifier: temp.Identifier))) return false;
            foreach (var element in create.Columns!.Elements)
            {
                token.ThrowIfCancellationRequested();
                if (element is not GoogleSqlColumnDefinition { Type: not null } column ||
                    Identifier(column.Name) is not { } name) return Reject("unsupported");
                if (!temp.Columns.TryAdd(Key(name), next)) return Reject("ambiguous");
                var declared = Evaluate || inserts || Follow || ordinals || request.Schema ? Declared(column.Type, parameters: true) : Unsupported;
                values[next] = declared;
                var type = request.Families.Contains("tempSchema") && declared.Type is not null ? declared.Target ?? Display(declared) : null;
                // A declared field belongs to the schema inspector, not the SELECT projection labels.
                if (!Add(new QueryHintItem(next++, "output", new(column.Name.Start, column.Name.End),
                    Scope: temp.Scope, Ordinal: temp.Columns.Count, Name: new(name, "syntax"),
                    Type: type is null ? null : new(type, "syntax")))) return false;
            }
            if (inspect && temp.Columns.Count > 0) facts.CompleteColumns(temp.Scope);
            if ((inserts || trace || Conversions) && create.Columns.Elements is [.., GoogleSqlColumnDefinition { TrailingComma: null }] &&
                create.Columns.Elements.All(item => item is GoogleSqlColumnDefinition
                    { Type: GoogleSqlSimpleTypeNode { Parameters: null, Collate: null } simple, ConstraintsAndOptions.Count: 0 } column &&
                    BqNames.IsColumn(Identifier(column.Name)) && Scalar(simple.TypeName.Text) is not null))
                declaredTargets[temp.Scope] = [.. create.Columns.Elements.Cast<GoogleSqlColumnDefinition>()
                    .Select(column => Identifier(column.Name)!)];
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
