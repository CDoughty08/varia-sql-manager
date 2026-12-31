using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Core.DataFlow;

// The canvas supplies editable fields. SSIS also requires the built-in components' structural
// metadata, including the input columns carried by the final (possibly renamed) paths.
internal static class DataFlowNativeMetadata
{
    private const string Source = "Microsoft.OLEDBSource";
    private const string Destination = "Microsoft.OLEDBDestination";
    private const string Derived = "Microsoft.DerivedColumn";

    private static bool UsesReferences(DtsxPipelineComponent component) =>
        component.RefId.Length > 0 && (component.Id.Length == 0 || component.Id == component.RefId);

    public static void Complete(DtsxDataFlowPipeline pipeline)
    {
        var consumers = new List<DtsxPipelineComponent>();
        foreach (var component in pipeline.Components)
        {
            if (!UsesReferences(component) || component.ComponentClassId is not (Source or Destination or Derived)) continue;
            component.UnknownAttributes.TryAdd("usesDispositions", "true");
            foreach (var output in component.Outputs)
            {
                if (component.ComponentClassId != Source) output.ExclusionGroup ??= 1;
                if (output.IsErrorOut && component.ComponentClassId != Source) MarkErrorColumns(output);
            }
            if (component.ComponentClassId is Source or Destination)
            {
                // The SSIS OLE DB adapters require even the properties for inactive access modes.
                component.Version ??= component.ComponentClassId == Source ? "7" : "4";
                AddDefault(component, "DefaultCodePage", "System.Int32", "1252");
                AddDefault(component, "AlwaysUseDefaultCodePage", "System.Boolean", "false");
                AddDefault(component, "OpenRowsetVariable", "System.String", "");
                AddDefault(component, "SqlCommand", "System.String", "");
                if (component.ComponentClassId == Source)
                {
                    AddDefault(component, "ParameterMapping", "System.String", "");
                    CompleteSource(component);
                    continue;
                }
                foreach (var input in component.Inputs)
                {
                    input.ErrorRowDisposition ??= "FailComponent";
                    input.ErrorOrTruncationOperation ??= "Insert";
                }
            }
            consumers.Add(component);
        }

        if (consumers.Count == 0 || pipeline.Paths.Count == 0) return;
        var paths = DataFlowLineageEngine.Analyze(pipeline, includeTraces: false).Paths
            .ToLookup(path => path.TargetInputId, StringComparer.OrdinalIgnoreCase);
        var columns = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var column in pipeline.Components.SelectMany(c => c.Outputs).SelectMany(o => o.OutputColumns))
            if (!string.IsNullOrEmpty(column.LineageId)) columns.TryAdd(column.LineageId, column);

        foreach (var component in consumers)
        foreach (var input in component.Inputs)
        {
            var key = DataFlowComponentCatalog.ResolveInputKey(input);
            var incoming = paths[key].SelectMany(path => path.CarriedLineageIds).ToHashSet(StringComparer.OrdinalIgnoreCase);
            if (component.ComponentClassId == Derived) AddExpressionInputs(component, input, incoming, columns);
            var externalColumns = input.ExternalMetadataColumns.ToLookup(c => c.RefId);
            foreach (var column in input.InputColumns)
            {
                if (column.LineageId is { } id && incoming.Contains(id) && columns.TryGetValue(id, out var source))
                    FillType(column, source);
                if (column.ExternalMetadataColumnId is not { Length: > 0 } externalId) continue;
                var external = externalColumns[externalId].FirstOrDefault();
                if (external is not null) FillType(external, column);
            }
        }
    }

    // Native ProvideComponentProperties defaults for a new managed adapter. Leave imported metadata alone.
    public static void InitializeAdoNet(DtsxPipelineComponent component, bool source)
    {
        component.Version = source ? "4" : "2";
        component.UnknownAttributes["usesDispositions"] = "true";
        component.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{component.RefId}.Connections[IDbConnection]",
            Name = "IDbConnection",
        });
        AddDefault(component, "CommandTimeout", "System.Int32", "30");
        AddDefault(component, "TableOrViewName", "System.String", "");
        if (source)
        {
            AddDefault(component, "SqlCommand", "System.String", "");
            AddDefault(component, "AllowImplicitStringConversion", "System.Boolean", "true");
            AddDefault(component, "AccessMode", "System.Int32", "2");
            component.Outputs.Single(o => !o.IsErrorOut).ExternalMetadataColumnsIsUsed = true;
        }
        else
        {
            AddDefault(component, "BatchSize", "System.Int32", "0");
            AddDefault(component, "UseBulkInsertWhenPossible", "System.Boolean", "true");
            var input = component.Inputs.Single();
            input.ErrorRowDisposition = "FailComponent";
            input.ExternalMetadataColumnsIsUsed = true;
        }
        var error = component.Outputs.Single(o => o.IsErrorOut);
        if (!source) error.ExclusionGroup = 1;
        MarkErrorColumns(error);
    }

    private static void AddDefault(DtsxPipelineComponent component, string name, string type, string value)
    {
        if (!component.Properties.Any(p => p.Name.Equals(name, StringComparison.OrdinalIgnoreCase)))
            component.Properties.Add(new DtsxComponentProperty { Name = name, DataType = type, Value = value });
    }

    private static void FillType(DtsxPipelineColumn target, DtsxPipelineColumn source)
    {
        if (DataFlowComponentCatalog.ResolveColumnTypeFacets(target).DataType is not null) return;
        (target.DataType, target.Length, target.Precision, target.Scale, target.CodePage) =
            DataFlowComponentCatalog.ResolveColumnTypeFacets(source);
    }

    // Lineages are unique, display names need not be. Keep the identity of each occurrence.
    internal static DtsxPipelineColumn? ClaimColumn(ILookup<string, DtsxPipelineColumn> byName,
        string name, HashSet<DtsxPipelineColumn> claimed, HashSet<string> requested) =>
        byName[name].FirstOrDefault(c => c.Name == name && claimed.Add(c))
        ?? byName[name].FirstOrDefault(c => !requested.Contains(c.Name) && claimed.Add(c));

    internal static string AllocateRef(HashSet<string> used, string owner, string name)
    {
        var id = $"{owner}[{name}]";
        for (var n = 1; !used.Add(id); n++) id = $"{owner}[{name}_{n}]";
        return id;
    }

    private static void MarkErrorColumns(DtsxComponentOutput output)
    {
        foreach (var (name, flag) in new[] { ("ErrorCode", "1"), ("ErrorColumn", "2") })
        {
            if (output.OutputColumns.Any(c => c.UnknownAttributes.GetValueOrDefault("specialFlags") == flag)) continue;
            output.OutputColumns.FirstOrDefault(c => c.Name == name)?.UnknownAttributes.TryAdd("specialFlags", flag);
        }
    }

    public static void CompleteSource(DtsxPipelineComponent component)
    {
        if (component.ComponentClassId != Source || !UsesReferences(component)
            || component.Outputs.FirstOrDefault(o => !o.IsErrorOut) is not { } primary) return;

        var byRef = primary.ExternalMetadataColumns.ToLookup(c => c.RefId);
        var linked = primary.OutputColumns.Select(c => c.ExternalMetadataColumnId).ToHashSet();
        var byName = primary.ExternalMetadataColumns.Where(c => !linked.Contains(c.RefId))
            .ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var claimed = new HashSet<DtsxPipelineColumn>();
        var requested = primary.OutputColumns.Select(c => c.Name).ToHashSet(StringComparer.Ordinal);
        var externalIds = primary.ExternalMetadataColumns.Select(c => c.RefId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var column in primary.OutputColumns)
        {
            column.UnknownAttributes.TryAdd("errorRowDisposition", "FailComponent");
            column.UnknownAttributes.TryAdd("truncationRowDisposition", "FailComponent");
            var external = byRef[column.ExternalMetadataColumnId ?? ""].FirstOrDefault() ?? ClaimColumn(byName, column.Name, claimed, requested);
            if (external is null)
            {
                var id = AllocateRef(externalIds, $"{primary.RefId}.ExternalColumns", column.Name);
                external = new DtsxPipelineColumn { RefId = id, Id = id, Name = column.Name };
                primary.ExternalMetadataColumns.Add(external);
            }
            FillType(external, column);
            column.ExternalMetadataColumnId = external.RefId;
        }

        // An OLE DB Source has a second, independent copy of each column on the error output.
        // Keep existing identities so refresh does not break downstream error paths.
        if (component.Outputs.FirstOrDefault(o => o.IsErrorOut) is not { } error) return;
        MarkErrorColumns(error);
        var flags = error.OutputColumns.Where(c => c.UnknownAttributes.GetValueOrDefault("specialFlags") is "1" or "2").ToList();
        var names = requested.ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var flag in flags)
        {
            // The data column needs its exact source name, even if the query returns "ErrorCode".
            var stem = flag.Name;
            for (var n = 1; !names.Add(flag.Name); n++) flag.Name = stem + n;
        }
        var existing = error.OutputColumns.Except(flags).ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var ids = error.OutputColumns.Select(c => c.RefId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var copies = new List<DtsxPipelineColumn>();
        var changed = false;
        foreach (var column in primary.OutputColumns)
        {
            var copy = ClaimColumn(existing, column.Name, claimed, requested);
            if (copy is null)
            {
                changed = true;
                var id = AllocateRef(ids, $"{error.RefId}.Columns", column.Name);
                copy = new DtsxPipelineColumn { RefId = id, Id = id, LineageId = id, Name = column.Name };
            }
            copy.Name = column.Name;
            (copy.DataType, copy.Length, copy.Precision, copy.Scale, copy.CodePage) =
                DataFlowComponentCatalog.ResolveColumnTypeFacets(column);
            copies.Add(copy);
        }
        if (!changed && copies.Count + flags.Count == error.OutputColumns.Count) return;
        error.OutputColumns.Clear();
        error.OutputColumns.AddRange(copies);
        error.OutputColumns.AddRange(flags);
    }

    private static void AddExpressionInputs(DtsxPipelineComponent component, DtsxComponentInput input,
        HashSet<string> incoming, Dictionary<string, DtsxPipelineColumn> columns)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var expressions = component.Outputs.Where(o => !o.IsErrorOut).SelectMany(o => o.OutputColumns)
            .Concat(input.InputColumns);
        foreach (var column in expressions)
        {
            var expression = column.UnknownElements.SelectMany(element => element.DescendantsAndSelf())
                .FirstOrDefault(e => e.Name.LocalName == "property" && (string?)e.Attribute("name") == "Expression");
            if (expression is null) continue;
            var tokens = SsisExpressionLexer.Tokenize(expression.Value).Tokens
                .Where(t => t.Kind != SsisExpressionTokenKind.Whitespace).ToArray();
            for (var i = 0; i < tokens.Length; i++)
            {
                var token = tokens[i];
                if (token.Kind == SsisExpressionTokenKind.LineageRef && token.DecodedString is { } line)
                {
                    ids.Add(line);
                    expression.SetAttributeValue("containsID", "true");
                }
                if (token.Kind == SsisExpressionTokenKind.ColumnRef && token.Text.EndsWith(']')) names.Add(token.Text[1..^1]);
                if (token.Kind == SsisExpressionTokenKind.Identifier && tokens[i + 1].Text != "(") names.Add(token.Text);
            }
        }
        var selected = input.InputColumns.Select(c => c.LineageId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var references = input.InputColumns.Select(c => c.RefId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var id in incoming)
        {
            if (!columns.TryGetValue(id, out var source) || !(ids.Contains(id) || names.Contains(source.Name))
                || !selected.Add(id)) continue;
            var refId = AllocateRef(references, $"{input.RefId}.Columns", source.Name);
            input.InputColumns.Add(new DtsxPipelineColumn
            {
                Id = refId, RefId = refId, LineageId = id, Name = source.Name, CachedName = source.Name,
            });
        }
    }
}
