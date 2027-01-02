using System.Xml.Linq;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Core.DataFlow;

// The canvas supplies editable fields. SSIS also requires the built-in components' structural
// metadata, including the input columns carried by the final (possibly renamed) paths.
internal static class DataFlowNativeMetadata
{
    private const string Source = "Microsoft.OLEDBSource";
    private const string Destination = "Microsoft.OLEDBDestination";
    private const string Derived = "Microsoft.DerivedColumn";
    private const string FlatSource = "Microsoft.FlatFileSource";
    private const string FlatDestination = "Microsoft.FlatFileDestination";
    private const string Split = "Microsoft.ConditionalSplit";
    private const string Lookup = "Microsoft.Lookup";
    private const string Aggregate = "Microsoft.Aggregate";

    private static bool UsesReferences(DtsxPipelineComponent component) =>
        component.RefId.Length > 0 && (component.Id.Length == 0 || component.Id == component.RefId);

    // Only a byte-for-byte match with the previous mapping's generated property can be
    // refreshed. Never reinterpret an imported schema, an opaque value or a later explicit edit.
    internal static IReadOnlyDictionary<DtsxComponentProperty, string> CaptureGeneratedLookupReferences(DtsxDataFlowPipeline pipeline)
    {
        var generated = new Dictionary<DtsxComponentProperty, string>();
        foreach (var component in pipeline.Components)
        {
            if (!UsesReferences(component) || LookupReference(component) is not { } metadata
                || metadata.Description is not null || metadata.Value is not { Length: > 0 } saved) continue;
            if (saved == BuildLookupReference(component)) generated[metadata] = saved;
        }
        return generated;
    }

    public static void Complete(DtsxDataFlowPipeline pipeline, int? packageLocaleId = null,
        IReadOnlyDictionary<DtsxComponentProperty, string>? generatedLookupReferences = null)
    {
        var consumers = new List<DtsxPipelineComponent>();
        foreach (var component in pipeline.Components)
        {
            if (!UsesReferences(component)) continue;
            if (component.ComponentClassId is FlatSource or FlatDestination or Split or Lookup or Aggregate)
            {
                if (component.ComponentClassId is FlatSource or FlatDestination)
                {
                    var locale = packageLocaleId is > 0 ? packageLocaleId.Value : 1033;
                    component.UnknownAttributes.TryAdd("localeId", locale.ToString(System.Globalization.CultureInfo.InvariantCulture));
                }
                CompleteToolboxComponent(component, pipeline.Paths);
                if (component.ComponentClassId != FlatSource) consumers.Add(component);
                continue;
            }
            if (component.ComponentClassId is not (Source or Destination or Derived)) continue;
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

        if (consumers.Count == 0) return;
        if (pipeline.Paths.Count > 0) FillInputTypes(pipeline, consumers);
        foreach (var component in consumers)
        {
            if (LookupReference(component) is not { } metadata) continue;
            if (string.IsNullOrWhiteSpace(metadata.Value)
                || generatedLookupReferences?.GetValueOrDefault(metadata) == metadata.Value)
                metadata.Value = BuildLookupReference(component);
        }
    }

    private static void FillInputTypes(DtsxDataFlowPipeline pipeline, List<DtsxPipelineComponent> consumers)
    {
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
            if (component.ComponentClassId is Derived or Split) AddExpressionInputs(component, input, incoming, columns);
            var externalColumns = input.ExternalMetadataColumns.ToLookup(c => c.RefId);
            foreach (var column in input.InputColumns)
            {
                if (column.LineageId is { } id && incoming.Contains(id) && columns.TryGetValue(id, out var source))
                {
                    if (component.ComponentClassId is FlatDestination or Lookup && string.IsNullOrEmpty(column.CachedName))
                        column.CachedName = source.Name;
                    FillType(column, source);
                }
                if (column.ExternalMetadataColumnId is not { Length: > 0 } externalId) continue;
                var external = externalColumns[externalId].FirstOrDefault();
                if (external is not null) FillType(external, column);
            }
        }
    }

    private static DtsxComponentProperty? LookupReference(DtsxPipelineComponent component)
    {
        if (component.ComponentClassId != Lookup || component.Inputs.Count != 1) return null;
        var matches = component.Properties.Where(p => p.Name.Equals("ReferenceMetadataXml", StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        return matches is [{ RawElement: null, State: null, IsArray: false, DataType: "System.String", UnknownAttributes.Count: 0 } property]
            ? property : null;
    }

    // A new Lookup has no design-time connection to read the reference schema from. SSIS still
    // needs the types of the columns used by the join and copies, even during offline validation.
    private static string BuildLookupReference(DtsxPipelineComponent component)
    {
        var references = new XElement("referenceColumns");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        void AddColumn(DtsxPipelineColumn column, string property)
        {
            var name = DataFlowComponentCatalog.GetElementPropertyValue(column.UnknownElements, property);
            var (type, length, precision, scale, codePage) = DataFlowComponentCatalog.ResolveColumnTypeFacets(column);
            if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(type) || !seen.Add(name)) return;
            var nativeType = type.ToUpperInvariant();
            if (!nativeType.StartsWith("DT_", StringComparison.Ordinal)) nativeType = "DT_" + nativeType;
            references.Add(new XElement("referenceColumn", new XAttribute("name", name), new XAttribute("dataType", nativeType),
                new XAttribute("length", length ?? 0), new XAttribute("precision", precision ?? 0),
                new XAttribute("scale", scale ?? 0), new XAttribute("codePage", codePage ?? 0)));
        }
        foreach (var column in component.Inputs[0].InputColumns)
        {
            AddColumn(column, "JoinToReferenceColumn");
            AddColumn(column, "CopyFromReferenceColumn");
        }
        foreach (var column in component.Outputs.Where(o => !o.IsErrorOut).SelectMany(o => o.OutputColumns))
            AddColumn(column, "CopyFromReferenceColumn");
        return references.HasElements
            ? new XElement("referenceMetadata", references).ToString(SaveOptions.DisableFormatting)
            : string.Empty;
    }

    // Mirrors the built-in adapters' ProvideComponentProperties. Editor values and existing
    // native column identities take precedence over defaults on a second save.
    private static void CompleteToolboxComponent(DtsxPipelineComponent component, IReadOnlyList<DtsxPipelinePath> paths)
    {
        var kind = component.ComponentClassId;
        if (kind == Aggregate)
        {
            component.Version ??= "3";
            AddDefault(component, "KeyScale", "System.UInt32", "0");
            AddDefault(component, "Keys", "System.Null", "");
            AddDefault(component, "CountDistinctScale", "System.UInt32", "0");
            AddDefault(component, "CountDistinctKeys", "System.Null", "");
            AddDefault(component, "AutoExtendFactor", "System.Int32", "25");
            foreach (var output in component.Outputs.Where(o => !o.IsErrorOut))
            {
                Property(output.UnknownElements, "KeyScale", "System.UInt32", "0");
                Property(output.UnknownElements, "Keys", "System.Null", "");
                foreach (var column in output.OutputColumns)
                {
                    Property(column.UnknownElements, "AggregationColumnId", "System.Int32", "#{0:invalid}").SetAttributeValue("containsID", "true");
                    Property(column.UnknownElements, "AggregationType", "System.UInt32", "0");
                    Property(column.UnknownElements, "IsBig", "System.Int32", "1");
                    Property(column.UnknownElements, "AggregationComparisonFlags", "System.Int32", "0");
                }
            }
            return;
        }

        if (kind is FlatSource or FlatDestination or Lookup && component.Connections.Count == 0)
        {
            var slot = kind == Lookup ? "OleDbConnection" : "FlatFileConnection";
            component.Connections.Add(new DtsxComponentConnection { Name = slot, RefId = $"{component.RefId}.Connections[{slot}]" });
        }
        if (kind == FlatDestination)
        {
            component.Version ??= "1";
            AddDefault(component, "Overwrite", "System.Boolean", "true");
            AddDefault(component, "Header", "System.String", "");
            AddDefault(component, "EscapeQualifier", "System.Boolean", "false");
            foreach (var input in component.Inputs)
            {
                input.HasSideEffects = true;
                input.ExternalMetadataColumnsIsUsed = true;
            }
            return;
        }

        component.UnknownAttributes.TryAdd("usesDispositions", "true");
        foreach (var output in component.Outputs)
        {
            if (kind != FlatSource)
            {
                output.ExclusionGroup ??= 1;
                if (component.Inputs.Count == 1) output.SynchronousInputId ??= DataFlowComponentCatalog.ResolveInputKey(component.Inputs[0]);
            }
            if (output.IsErrorOut) MarkErrorColumns(output);
        }
        if (kind == FlatSource)
        {
            component.Version ??= "1";
            AddDefault(component, "RetainNulls", "System.Boolean", "false");
            AddDefault(component, "FileNameColumnName", "System.String", "");
            CompleteSource(component);
        }
        else if (kind == Split)
        {
            var branches = component.Outputs.Where(o => !o.IsErrorOut).ToArray();
            if (branches.Length == 1 && !branches[0].UnknownElements.Elements("property").Any(p => (string?)p.Attribute("name") == "Expression"))
                Property(branches[0].UnknownElements, "IsDefaultOut", "System.Boolean", "true");
            foreach (var branch in branches)
            {
                var props = branch.UnknownElements.Elements("property").ToArray();
                if (!props.Any(p => (string?)p.Attribute("name") == "Expression")) continue;
                branch.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Computation");
                branch.UnknownAttributes.TryAdd("errorRowDisposition", "FailComponent");
                branch.UnknownAttributes.TryAdd("truncationRowDisposition", "FailComponent");
                foreach (var prop in props.Where(p => (string?)p.Attribute("name") is "Expression" or "FriendlyExpression"))
                    prop.SetAttributeValue("containsID", "true");
            }
        }
        else
        {
            component.Version ??= "6";
            AddDefault(component, "SqlCommand", "System.String", "");
            AddDefault(component, "SqlCommandParam", "System.String", "");
            foreach (var property in new[] { "ConnectionType", "CacheType", "NoMatchCachePercentage" })
                AddDefault(component, property, "System.Int32", "0");
            // Earlier Varia packages implied redirection by wiring the No Match output.
            var redirects = component.Outputs.Any(o => !o.IsErrorOut && o.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase)
                && paths.Any(p => string.Equals(p.StartId, DataFlowComponentCatalog.ResolveOutputKey(o), StringComparison.OrdinalIgnoreCase)
                    || (!string.IsNullOrWhiteSpace(o.Id) && string.Equals(p.StartId, o.Id, StringComparison.OrdinalIgnoreCase))));
            AddDefault(component, "NoMatchBehavior", "System.Int32", redirects ? "1" : "0");
            if (DataFlowComponentCatalog.GetPropertyValue(component, "NoMatchBehavior") == "0"
                && component.Outputs.FirstOrDefault(o => !o.IsErrorOut && o.Name.Equals("Lookup Match Output", StringComparison.OrdinalIgnoreCase)) is { } match)
            {
                match.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Lookup");
                match.UnknownAttributes.TryAdd("errorRowDisposition", component.Inputs.FirstOrDefault()?.ErrorRowDisposition ?? "FailComponent");
            }
            AddDefault(component, "MaxMemoryUsage", "System.Int32", "25");
            AddDefault(component, "MaxMemoryUsage64", "System.Int64", "25");
            AddDefault(component, "ReferenceMetadataXml", "System.String", "");
            AddDefault(component, "ParameterMap", "System.String", "");
            component.Properties.First(p => p.Name.Equals("ParameterMap", StringComparison.OrdinalIgnoreCase)).UnknownAttributes.TryAdd("containsID", "true");
            AddDefault(component, "DefaultCodePage", "System.Int32", "1252");
            AddDefault(component, "TreatDuplicateKeysAsError", "System.Boolean", "false");
            foreach (var column in component.Inputs.SelectMany(i => i.InputColumns))
            {
                Property(column.UnknownElements, "JoinToReferenceColumn", "System.Null", "");
                Property(column.UnknownElements, "CopyFromReferenceColumn", "System.Null", "");
            }
            foreach (var column in component.Outputs.Where(o => !o.IsErrorOut).SelectMany(o => o.OutputColumns))
            {
                column.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Copy Column");
                column.UnknownAttributes.TryAdd("truncationRowDisposition", "FailComponent");
            }
        }
    }

    private static XElement Property(List<XElement> elements, string name, string type, string value)
    {
        var properties = elements.FirstOrDefault(e => e.Name == "properties");
        if (properties is null) elements.Insert(0, properties = new XElement("properties"));
        var property = properties.Elements("property").FirstOrDefault(e => (string?)e.Attribute("name") == name);
        if (property is not null) return property;
        property = new XElement("property", new XAttribute("dataType", type), new XAttribute("name", name), value);
        properties.Add(property);
        return property;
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

    public static void CompleteSource(DtsxPipelineComponent component, bool firstDescription = false)
    {
        if (component.ComponentClassId is not (Source or FlatSource) || !UsesReferences(component)
            || component.Outputs.FirstOrDefault(o => !o.IsErrorOut) is not { } primary) return;

        var flat = component.ComponentClassId == FlatSource;
        if (flat) primary.ExternalMetadataColumnsIsUsed = true;
        var fileName = flat ? DataFlowComponentCatalog.GetPropertyValue(component, "FileNameColumnName") : null;
        var byRef = primary.ExternalMetadataColumns.ToLookup(c => c.RefId);
        var linked = primary.OutputColumns.Select(c => c.ExternalMetadataColumnId).ToHashSet();
        var byName = primary.ExternalMetadataColumns.Where(c => !linked.Contains(c.RefId))
            .ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var claimed = new HashSet<DtsxPipelineColumn>();
        var requested = primary.OutputColumns.Select(c => c.Name).ToHashSet(StringComparer.Ordinal);
        var externalIds = primary.ExternalMetadataColumns.Select(c => c.RefId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var column in primary.OutputColumns)
        {
            if (flat)
            {
                if (!string.IsNullOrEmpty(fileName) && column.Name == fileName) continue;
                column.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Conversion");
                Property(column.UnknownElements, "FastParse", "System.Boolean", "false");
                Property(column.UnknownElements, "UseBinaryFormat", "System.Boolean", "false");
            }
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
        if (flat)
        {
            // A flat file error row carries one raw line, not a copy of each parsed field.
            const string name = "Flat File Source Error Output Column";
            var id = $"{error.RefId}.Columns[{name}]";
            var lines = error.OutputColumns.Where(c => !c.UnknownAttributes.ContainsKey("specialFlags")).Take(2).ToArray();
            DtsxPipelineColumn raw;
            if (lines.Length == 0)
            {
                raw = new DtsxPipelineColumn { Id = id, RefId = id, LineageId = id, Name = name };
                error.OutputColumns.Insert(0, raw);
            }
            // Saving before Refresh Metadata creates an ANSI placeholder. Only refine the
            // untouched default on first description, keeping any references to its lineage.
            else if (firstDescription && lines is [{
                Name: name, DataType: "text", CodePage: 1252, CachedName: null, ExternalMetadataColumnId: null,
                UsageType: null, Length: null, Precision: null, Scale: null, UnknownAttributes.Count: 0, UnknownElements.Count: 0
            } saved] && saved.Id == id && saved.RefId == id && saved.LineageId == id)
                raw = saved;
            else return;
            var page = primary.OutputColumns.Select(c => c.CodePage).FirstOrDefault(cp => cp > 0);
            var unicode = page is null && primary.OutputColumns.Any(c => c.DataType is "wstr" or "nText");
            raw.DataType = unicode ? "nText" : "text";
            raw.CodePage = unicode ? null : page ?? 1252;
            return;
        }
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
        var expressions = component.ComponentClassId == Split
            ? component.Outputs.Where(o => !o.IsErrorOut).Select(o => o.UnknownElements)
            : component.Outputs.Where(o => !o.IsErrorOut).SelectMany(o => o.OutputColumns)
                .Concat(input.InputColumns).Select(c => c.UnknownElements);
        foreach (var elements in expressions)
        {
            var expression = elements.SelectMany(element => element.DescendantsAndSelf())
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
