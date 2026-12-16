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
        internal Dictionary<int, string>? Types;
        internal int Scope;
        internal bool Unknown, Written, DeclaredColumns;
        internal HashSet<string>? StarColumns;
        internal bool ShapeOnly => Unknown && StarColumns is not null;
        // Shadow-only declarations need no published scope. Keep write proof on the declaration itself.
        internal string[]? DeclaredTargets;

        internal void Add(string? name, int output)
        {
            if (name is null) { Unknown = true; return; }
            var key = Key(name);
            if (!Columns.TryAdd(key, output)) Columns[key] = -1;
        }
    }

    private sealed record Relation(string[] Path, string? Alias, QueryHintSpan Span, Definition? Definition,
        GoogleSqlTableReference? Table)
    {
        internal string? KeyName { get; } = Path.Length == 0 ? null : Key(Alias ?? Path[^1]);
        internal bool Correlated(HashSet<string> names) => Path.Length > 1 && names.Contains(Key(Path[0]));
        internal GoogleSqlHintCatalog.Star? HotStar;
        internal HashSet<string>? UsingKeys;
        internal bool Selected;
        internal int Id;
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

    private bool ReadSources(GoogleSqlTableExpression? from, int scope, List<Relation> sources)
    {
        if (from is null) return true;
        var pending = new Stack<GoogleSqlTableExpression>();
        pending.Push(from);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (pending.TryPop(out var node))
        {
            token.ThrowIfCancellationRequested();
            if (sources.Count + pending.Count >= MaxJoinedSources) return Reject("budget");
            switch (node)
            {
                case GoogleSqlJoinTableExpression join:
                    pending.Push(join.Right);
                    pending.Push(join.Left);
                    continue;
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } table:
                    if (TableInput(table, out var failure) is not { } input) return Reject(failure);
                    // A path rooted in a preceding alias can denote an implicit correlated UNNEST.
                    if (input.Correlated(names)) return Reject("ambiguous");
                    sources.Add(input);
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
            if (sources[^1].KeyName is { } key && !names.Add(key)) return Reject("ambiguous");
        }
        return true;
    }

    private bool Reject(string reason)
    {
        facts.Incomplete(reason);
        return false;
    }

    private Origin? Resolve(GoogleSqlExpressionNode expression, List<Relation>? sources)
    {
        if (sources is not { Count: > 0 } || OperandName(expression) is not { } column) return null;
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
        if (chosen is null) return Missing("unresolved");
        int? output = null;
        if (chosen.Definition is { } def)
        {
            if (def.Unknown || !def.Columns.TryGetValue(key, out var slot)) return Missing("unresolved");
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
        facts.Add(new QueryHintEdge("contributes", origin.Input.Id, operand, "syntax")) &&
        (origin.Output is not { } output || facts.Add(new QueryHintEdge("contributes", output, operand, "syntax")));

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
        var publish = Follow || Projects;
        if (!publish)
        {
            // Keep shadows private. Only an INSERT can also need the declared column order.
            if (temporary.Count >= QueryHintBuilder.MaxItems && !temporary.ContainsKey(key)) return Reject("budget");
            temp.Unknown = true;
            if (!inserts || create.Columns is null)
            {
                temporary[key] = temp;
                return true;
            }
            if ((remainingPrivateColumns -= create.Columns.Elements.Count) < 0) return Reject("budget");
        }
        if (create.AsQuery is { } body)
        {
            if (!MapSelect(body.Query, Span(create), definition: temp)) return false;
        }
        else
        {
            temp.DeclaredColumns = true;
            if (publish)
            {
                temp.Scope = next++;
                if (!facts.Add(new QueryHintItem(temp.Scope, "scope", Span(create), DeclarationKind: temp.Kind,
                    Declaration: temp.Name, Identifier: temp.Identifier))) return false;
            }
            // A case variant can rule out a unique column order, including in
            // non-ASCII names for which positive bindings require exact spelling.
            HashSet<string> names = new(StringComparer.OrdinalIgnoreCase);
            foreach (var element in create.Columns!.Elements)
            {
                token.ThrowIfCancellationRequested();
                if (element is not GoogleSqlColumnDefinition { Type: not null } column ||
                    Identifier(column.Name) is not { } name) return UnknownDeclaration("unsupported");
                if (!names.Add(name) || !temp.Columns.TryAdd(Key(name), publish ? next : -1))
                    return UnknownDeclaration("ambiguous");
                if (publish && !facts.Add(new QueryHintItem(next++, "output", new(column.Name.Start, column.Name.End),
                    Scope: temp.Scope, Ordinal: temp.Columns.Count, Name: new(name, "syntax")))) return false;
            }
            if ((inserts || trace) && create.Columns.Elements is [.., GoogleSqlColumnDefinition { TrailingComma: null }] &&
                create.Columns.Elements.All(item => item is GoogleSqlColumnDefinition
                    { Type: GoogleSqlSimpleTypeNode { Parameters: null, Collate: null } simple, ConstraintsAndOptions.Count: 0 } column &&
                    BqNames.IsColumn(Identifier(column.Name)) && Scalar(simple.TypeName.Text) is not null))
                temp.DeclaredTargets = [.. create.Columns.Elements.Cast<GoogleSqlColumnDefinition>()
                    .Select(column => Identifier(column.Name)!)];
        }
        temporary[key] = temp;
        return true;

        bool UnknownDeclaration(string reason)
        {
            if (publish) return Reject(reason);
            // Keep the exact shadow without retaining a partial column order. A later
            // explicit INSERT or function call can still be understood independently.
            temp.Columns.Clear();
            temporary[key] = temp;
            return true;
        }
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
        if (!Follow || !TempPath(path) || temporary.GetValueOrDefault(Key(path[^1])) is not { } temp) return true;
        return temp.Name != path[^1] ? Reject("unresolved") :
            facts.Add(new QueryHintItem(next++, "source", Span(insert.Target), Scope: scope, Name: new(temp.Name, "syntax"),
                DefinitionId: temp.Scope, Usage: "write"));
    }
}
