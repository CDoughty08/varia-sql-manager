using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed class DtsxComponentProperty
{
    public required string Name { get; set; }
    public string? DataType { get; set; }
    public string? Description { get; set; }
    public string? State { get; set; }
    public bool IsArray { get; set; }
    public string? Value { get; set; }
    public XElement? RawElement { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
}

public sealed class DtsxComponentConnection
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string? ConnectionManagerId { get; set; }
    public string? ConnectionManagerRefId { get; set; }
    public string? Description { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
}

public sealed class DtsxPipelineColumn
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string? LineageId { get; set; }
    public string? CachedName { get; set; }
    public string? DataType { get; set; }
    public int? Length { get; set; }
    public int? Precision { get; set; }
    public int? Scale { get; set; }
    public int? CodePage { get; set; }
    public string? ExternalMetadataColumnId { get; set; }
    public string? UsageType { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxComponentInput
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool HasSideEffects { get; set; }
    public string? ErrorRowDisposition { get; set; }
    public string? ErrorOrTruncationOperation { get; set; }
    public List<DtsxPipelineColumn> InputColumns { get; init; } = [];
    public List<DtsxPipelineColumn> ExternalMetadataColumns { get; init; } = [];
    public bool? ExternalMetadataColumnsIsUsed { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxComponentOutput
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsErrorOut { get; set; }
    public string? SynchronousInputId { get; set; }
    public int? ExclusionGroup { get; set; }
    public List<DtsxPipelineColumn> OutputColumns { get; init; } = [];
    public List<DtsxPipelineColumn> ExternalMetadataColumns { get; init; } = [];
    public bool? ExternalMetadataColumnsIsUsed { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxPipelineComponent
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string ComponentClassId { get; set; }
    public required string Name { get; set; }
    public string? Description { get; set; }
    public string? ContactInfo { get; set; }
    public string? Version { get; set; }
    public List<DtsxComponentProperty> Properties { get; init; } = [];
    public List<DtsxComponentConnection> Connections { get; init; } = [];
    public List<DtsxComponentInput> Inputs { get; init; } = [];
    public List<DtsxComponentOutput> Outputs { get; init; } = [];
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxPipelinePath
{
    public string Id { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public required string StartId { get; set; }
    public required string EndId { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
}

public sealed class DtsxDataFlowPipeline
{
    public string? Version { get; set; }
    public int? DefaultBufferMaxRows { get; set; }
    public int? DefaultBufferSize { get; set; }
    public List<DtsxPipelineComponent> Components { get; init; } = [];
    public List<DtsxPipelinePath> Paths { get; init; } = [];
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];

    internal static DtsxDataFlowPipeline Parse(XElement pipelineEl)
    {
        var pipeline = new DtsxDataFlowPipeline
        {
            Version = pipelineEl.Attribute("version")?.Value,
            DefaultBufferMaxRows = TryParseInt(pipelineEl.Attribute("defaultBufferMaxRows")?.Value),
            DefaultBufferSize = TryParseInt(pipelineEl.Attribute("defaultBufferSize")?.Value),
        };

        var knownAttrs = new HashSet<XName> { "version", "defaultBufferMaxRows", "defaultBufferSize" };
        CopyUnknownAttributes(pipelineEl, knownAttrs, pipeline.UnknownAttributes);

        foreach (var child in pipelineEl.Elements())
        {
            if (child.Name.LocalName == "components")
            {
                foreach (var compEl in child.Elements().Where(e => e.Name.LocalName == "component"))
                {
                    pipeline.Components.Add(ParseComponent(compEl));
                }
            }
            else if (child.Name.LocalName == "paths")
            {
                foreach (var pathEl in child.Elements().Where(e => e.Name.LocalName == "path"))
                {
                    pipeline.Paths.Add(ParsePath(pathEl));
                }
            }
            else
            {
                pipeline.UnknownElements.Add(new XElement(child));
            }
        }

        return pipeline;
    }

    /// <summary>
    /// Strips sensitive/encrypted component properties and sensitive unknown elements for
    /// <see cref="SsisProtectionLevel.DontSaveSensitive"/>.
    /// </summary>
    public void StripSensitive()
    {
        foreach (var component in Components)
        {
            foreach (var prop in component.Properties)
            {
                if (IsSensitiveProperty(prop))
                {
                    prop.Value = null;
                    if (string.Equals(prop.State, "encrypted", StringComparison.OrdinalIgnoreCase))
                    {
                        prop.State = null;
                    }
                    RemoveSensitiveAttributes(prop.UnknownAttributes);
                    if (prop.RawElement is not null)
                    {
                        prop.RawElement = null;
                    }
                }
                else if (prop.RawElement is not null)
                {
                    ConnectionManagerDocument.StripSensitiveFromElement(prop.RawElement);
                }
            }

            StripSensitiveList(component.UnknownElements);
            foreach (var input in component.Inputs)
            {
                StripSensitiveList(input.UnknownElements);
                foreach (var col in input.InputColumns) StripSensitiveList(col.UnknownElements);
                foreach (var col in input.ExternalMetadataColumns) StripSensitiveList(col.UnknownElements);
            }
            foreach (var output in component.Outputs)
            {
                StripSensitiveList(output.UnknownElements);
                foreach (var col in output.OutputColumns) StripSensitiveList(col.UnknownElements);
                foreach (var col in output.ExternalMetadataColumns) StripSensitiveList(col.UnknownElements);
            }
        }

        StripSensitiveList(UnknownElements);
    }

    internal XElement ToElement(bool stripSensitive = false)
    {
        var el = new XElement("pipeline");
        if (Version is not null) el.Add(new XAttribute("version", Version));
        if (DefaultBufferMaxRows is not null) el.Add(new XAttribute("defaultBufferMaxRows", DefaultBufferMaxRows.Value.ToString(CultureInfo.InvariantCulture)));
        if (DefaultBufferSize is not null) el.Add(new XAttribute("defaultBufferSize", DefaultBufferSize.Value.ToString(CultureInfo.InvariantCulture)));
        WriteUnknownAttributes(el, UnknownAttributes);

        if (Components.Count > 0)
        {
            var componentsEl = new XElement("components");
            foreach (var comp in Components)
            {
                componentsEl.Add(WriteComponent(comp, stripSensitive));
            }
            el.Add(componentsEl);
        }

        if (Paths.Count > 0)
        {
            var pathsEl = new XElement("paths");
            foreach (var path in Paths)
            {
                pathsEl.Add(WritePath(path));
            }
            el.Add(pathsEl);
        }

        foreach (var unknown in UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static DtsxPipelineComponent ParseComponent(XElement el)
    {
        var component = new DtsxPipelineComponent
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            ComponentClassId = el.Attribute("componentClassID")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            Description = el.Attribute("description")?.Value,
            ContactInfo = el.Attribute("contactInfo")?.Value,
            Version = el.Attribute("version")?.Value,
        };

        CopyUnknownAttributes(
            el,
            ["id", "refId", "componentClassID", "name", "description", "contactInfo", "version"],
            component.UnknownAttributes);

        foreach (var child in el.Elements())
        {
            switch (child.Name.LocalName)
            {
                case "properties":
                    foreach (var propEl in child.Elements().Where(e => e.Name.LocalName == "property"))
                    {
                        component.Properties.Add(ParseProperty(propEl));
                    }
                    break;
                case "connections":
                    foreach (var connEl in child.Elements().Where(e => e.Name.LocalName == "connection"))
                    {
                        component.Connections.Add(ParseConnection(connEl));
                    }
                    break;
                case "inputs":
                    foreach (var inputEl in child.Elements().Where(e => e.Name.LocalName == "input"))
                    {
                        component.Inputs.Add(ParseInput(inputEl));
                    }
                    break;
                case "outputs":
                    foreach (var outputEl in child.Elements().Where(e => e.Name.LocalName == "output"))
                    {
                        component.Outputs.Add(ParseOutput(outputEl));
                    }
                    break;
                default:
                    component.UnknownElements.Add(new XElement(child));
                    break;
            }
        }

        return component;
    }

    private static XElement WriteComponent(DtsxPipelineComponent component, bool stripSensitive)
    {
        var el = new XElement("component");
        if (!string.IsNullOrEmpty(component.RefId)) el.Add(new XAttribute("refId", component.RefId));
        if (!string.IsNullOrEmpty(component.Id)) el.Add(new XAttribute("id", component.Id));
        el.Add(new XAttribute("componentClassID", component.ComponentClassId));
        el.Add(new XAttribute("name", component.Name));
        if (component.Description is not null) el.Add(new XAttribute("description", component.Description));
        if (component.ContactInfo is not null) el.Add(new XAttribute("contactInfo", component.ContactInfo));
        // ScriptComponentHost treats a missing version as a 2005 script requiring migration.
        // This also repairs an existing Varia component in a run snapshot without editing its file.
        var version = component.Version;
        if (version is null && component.ComponentClassId.Equals("Microsoft.ManagedComponentHost", StringComparison.OrdinalIgnoreCase)
            && component.Properties.Any(p => p.Name.Equals("UserComponentTypeName", StringComparison.OrdinalIgnoreCase)
                && string.Equals(p.Value, "Microsoft.ScriptComponentHost", StringComparison.OrdinalIgnoreCase)))
            version = "14";
        if (version is not null) el.Add(new XAttribute("version", version));
        WriteUnknownAttributes(el, component.UnknownAttributes);

        if (component.Properties.Count > 0)
        {
            var propsEl = new XElement("properties");
            foreach (var prop in component.Properties)
            {
                propsEl.Add(WriteProperty(prop, stripSensitive));
            }
            el.Add(propsEl);
        }

        if (component.Connections.Count > 0)
        {
            var connsEl = new XElement("connections");
            foreach (var conn in component.Connections)
            {
                connsEl.Add(WriteConnection(conn));
            }
            el.Add(connsEl);
        }

        if (component.Inputs.Count > 0)
        {
            var inputsEl = new XElement("inputs");
            foreach (var input in component.Inputs)
            {
                inputsEl.Add(WriteInput(input, stripSensitive));
            }
            el.Add(inputsEl);
        }

        if (component.Outputs.Count > 0)
        {
            var outputsEl = new XElement("outputs");
            foreach (var output in component.Outputs)
            {
                outputsEl.Add(WriteOutput(output, stripSensitive));
            }
            el.Add(outputsEl);
        }

        foreach (var unknown in component.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static DtsxComponentProperty ParseProperty(XElement el)
    {
        var hasChildren = el.HasElements;
        var prop = new DtsxComponentProperty
        {
            Name = el.Attribute("name")?.Value ?? string.Empty,
            DataType = el.Attribute("dataType")?.Value,
            Description = el.Attribute("description")?.Value,
            State = el.Attribute("state")?.Value,
            IsArray = string.Equals(el.Attribute("isArray")?.Value, "true", StringComparison.OrdinalIgnoreCase),
            Value = hasChildren ? null : el.Value,
            RawElement = hasChildren ? new XElement(el) : null,
        };

        CopyUnknownAttributes(el, ["name", "dataType", "description", "state", "isArray"], prop.UnknownAttributes);
        return prop;
    }

    private static XElement WriteProperty(DtsxComponentProperty prop, bool stripSensitive)
    {
        if (stripSensitive && IsSensitiveProperty(prop))
        {
            var stripped = new XElement("property", new XAttribute("name", prop.Name));
            if (prop.DataType is not null) stripped.Add(new XAttribute("dataType", prop.DataType));
            if (prop.Description is not null) stripped.Add(new XAttribute("description", prop.Description));
            if (prop.IsArray) stripped.Add(new XAttribute("isArray", "true"));
            foreach (var (name, value) in prop.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
            {
                if (IsSensitiveAttrName(name.LocalName)) continue;
                stripped.Add(new XAttribute(name, value));
            }
            return stripped;
        }

        if (prop.RawElement is not null && prop.Value is null)
        {
            var cloned = new XElement(prop.RawElement);
            // Sync any mutations to modeled properties and unknown attributes onto the preserved child-element wrapper.
            var nsDecls = cloned.Attributes().Where(a => a.IsNamespaceDeclaration).ToList();
            cloned.RemoveAttributes();
            foreach (var ns in nsDecls) cloned.Add(ns);
            cloned.Add(new XAttribute("name", prop.Name));
            if (prop.DataType is not null) cloned.Add(new XAttribute("dataType", prop.DataType));
            if (prop.Description is not null) cloned.Add(new XAttribute("description", prop.Description));
            if (prop.State is not null) cloned.Add(new XAttribute("state", prop.State));
            if (prop.IsArray) cloned.Add(new XAttribute("isArray", "true"));
            WriteUnknownAttributes(cloned, prop.UnknownAttributes);
            if (stripSensitive)
            {
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            return cloned;
        }

        var el = new XElement("property", new XAttribute("name", prop.Name));
        if (prop.DataType is not null) el.Add(new XAttribute("dataType", prop.DataType));
        if (prop.Description is not null) el.Add(new XAttribute("description", prop.Description));
        if (prop.State is not null) el.Add(new XAttribute("state", prop.State));
        if (prop.IsArray) el.Add(new XAttribute("isArray", "true"));
        WriteUnknownAttributes(el, prop.UnknownAttributes);
        if (prop.Value is not null) el.Value = prop.Value;
        return el;
    }

    private static DtsxComponentConnection ParseConnection(XElement el)
    {
        var conn = new DtsxComponentConnection
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            ConnectionManagerId = el.Attribute("connectionManagerID")?.Value,
            ConnectionManagerRefId = el.Attribute("connectionManagerRefId")?.Value,
            Description = el.Attribute("description")?.Value,
        };
        CopyUnknownAttributes(
            el,
            ["id", "refId", "name", "connectionManagerID", "connectionManagerRefId", "description"],
            conn.UnknownAttributes);
        return conn;
    }

    private static XElement WriteConnection(DtsxComponentConnection conn)
    {
        var el = new XElement("connection");
        if (!string.IsNullOrEmpty(conn.RefId)) el.Add(new XAttribute("refId", conn.RefId));
        if (!string.IsNullOrEmpty(conn.Id)) el.Add(new XAttribute("id", conn.Id));
        if (!string.IsNullOrEmpty(conn.Name)) el.Add(new XAttribute("name", conn.Name));
        if (conn.ConnectionManagerId is not null) el.Add(new XAttribute("connectionManagerID", conn.ConnectionManagerId));
        if (conn.ConnectionManagerRefId is not null) el.Add(new XAttribute("connectionManagerRefId", conn.ConnectionManagerRefId));
        if (conn.Description is not null) el.Add(new XAttribute("description", conn.Description));
        WriteUnknownAttributes(el, conn.UnknownAttributes);
        return el;
    }

    private static DtsxComponentInput ParseInput(XElement el)
    {
        var input = new DtsxComponentInput
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            HasSideEffects = string.Equals(el.Attribute("hasSideEffects")?.Value, "true", StringComparison.OrdinalIgnoreCase),
            ErrorRowDisposition = el.Attribute("errorRowDisposition")?.Value,
            ErrorOrTruncationOperation = el.Attribute("errorOrTruncationOperation")?.Value,
        };

        CopyUnknownAttributes(
            el,
            ["id", "refId", "name", "hasSideEffects", "errorRowDisposition", "errorOrTruncationOperation"],
            input.UnknownAttributes);

        foreach (var child in el.Elements())
        {
            if (child.Name.LocalName == "inputColumns")
            {
                foreach (var col in child.Elements().Where(e => e.Name.LocalName == "inputColumn"))
                {
                    input.InputColumns.Add(ParseColumn(col));
                }
            }
            else if (child.Name.LocalName == "externalMetadataColumns")
            {
                var isUsedAttr = child.Attribute("isUsed")?.Value;
                if (!string.IsNullOrWhiteSpace(isUsedAttr))
                {
                    input.ExternalMetadataColumnsIsUsed = string.Equals(isUsedAttr, "true", StringComparison.OrdinalIgnoreCase);
                }
                foreach (var col in child.Elements().Where(e => e.Name.LocalName == "externalMetadataColumn"))
                {
                    input.ExternalMetadataColumns.Add(ParseColumn(col));
                }
            }
            else
            {
                input.UnknownElements.Add(new XElement(child));
            }
        }

        return input;
    }

    private static XElement WriteInput(DtsxComponentInput input, bool stripSensitive)
    {
        var el = new XElement("input");
        if (!string.IsNullOrEmpty(input.RefId)) el.Add(new XAttribute("refId", input.RefId));
        if (!string.IsNullOrEmpty(input.Id)) el.Add(new XAttribute("id", input.Id));
        el.Add(new XAttribute("name", input.Name));
        if (input.HasSideEffects) el.Add(new XAttribute("hasSideEffects", "true"));
        if (input.ErrorRowDisposition is not null) el.Add(new XAttribute("errorRowDisposition", input.ErrorRowDisposition));
        if (input.ErrorOrTruncationOperation is not null) el.Add(new XAttribute("errorOrTruncationOperation", input.ErrorOrTruncationOperation));
        WriteUnknownAttributes(el, input.UnknownAttributes);

        if (input.InputColumns.Count > 0)
        {
            var cols = new XElement("inputColumns");
            foreach (var col in input.InputColumns) cols.Add(WriteColumn("inputColumn", col, stripSensitive));
            el.Add(cols);
        }

        if (input.ExternalMetadataColumns.Count > 0 || input.ExternalMetadataColumnsIsUsed is not null)
        {
            var isUsed = input.ExternalMetadataColumnsIsUsed ?? (input.ExternalMetadataColumns.Count > 0);
            var extCols = new XElement("externalMetadataColumns", new XAttribute("isUsed", isUsed ? "True" : "False"));
            foreach (var col in input.ExternalMetadataColumns) extCols.Add(WriteColumn("externalMetadataColumn", col, stripSensitive));
            el.Add(extCols);
        }

        foreach (var unknown in input.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static DtsxComponentOutput ParseOutput(XElement el)
    {
        var output = new DtsxComponentOutput
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            IsErrorOut = string.Equals(el.Attribute("isErrorOut")?.Value, "true", StringComparison.OrdinalIgnoreCase),
            SynchronousInputId = el.Attribute("synchronousInputId")?.Value,
            ExclusionGroup = TryParseInt(el.Attribute("exclusionGroup")?.Value),
        };

        CopyUnknownAttributes(
            el,
            ["id", "refId", "name", "isErrorOut", "synchronousInputId", "exclusionGroup"],
            output.UnknownAttributes);

        foreach (var child in el.Elements())
        {
            if (child.Name.LocalName == "outputColumns")
            {
                foreach (var col in child.Elements().Where(e => e.Name.LocalName == "outputColumn"))
                {
                    output.OutputColumns.Add(ParseColumn(col));
                }
            }
            else if (child.Name.LocalName == "externalMetadataColumns")
            {
                var isUsedAttr = child.Attribute("isUsed")?.Value;
                if (!string.IsNullOrWhiteSpace(isUsedAttr))
                {
                    output.ExternalMetadataColumnsIsUsed = string.Equals(isUsedAttr, "true", StringComparison.OrdinalIgnoreCase);
                }
                foreach (var col in child.Elements().Where(e => e.Name.LocalName == "externalMetadataColumn"))
                {
                    output.ExternalMetadataColumns.Add(ParseColumn(col));
                }
            }
            else
            {
                output.UnknownElements.Add(new XElement(child));
            }
        }

        return output;
    }

    private static XElement WriteOutput(DtsxComponentOutput output, bool stripSensitive)
    {
        var el = new XElement("output");
        if (!string.IsNullOrEmpty(output.RefId)) el.Add(new XAttribute("refId", output.RefId));
        if (!string.IsNullOrEmpty(output.Id)) el.Add(new XAttribute("id", output.Id));
        el.Add(new XAttribute("name", output.Name));
        if (output.IsErrorOut) el.Add(new XAttribute("isErrorOut", "true"));
        if (output.SynchronousInputId is not null) el.Add(new XAttribute("synchronousInputId", output.SynchronousInputId));
        if (output.ExclusionGroup is not null) el.Add(new XAttribute("exclusionGroup", output.ExclusionGroup.Value.ToString(CultureInfo.InvariantCulture)));
        WriteUnknownAttributes(el, output.UnknownAttributes);

        if (output.OutputColumns.Count > 0)
        {
            var cols = new XElement("outputColumns");
            foreach (var col in output.OutputColumns) cols.Add(WriteColumn("outputColumn", col, stripSensitive));
            el.Add(cols);
        }

        if (output.ExternalMetadataColumns.Count > 0 || output.ExternalMetadataColumnsIsUsed is not null)
        {
            var isUsed = output.ExternalMetadataColumnsIsUsed ?? (output.ExternalMetadataColumns.Count > 0);
            var extCols = new XElement("externalMetadataColumns", new XAttribute("isUsed", isUsed ? "True" : "False"));
            foreach (var col in output.ExternalMetadataColumns) extCols.Add(WriteColumn("externalMetadataColumn", col, stripSensitive));
            el.Add(extCols);
        }

        foreach (var unknown in output.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static DtsxPipelineColumn ParseColumn(XElement el)
    {
        var col = new DtsxPipelineColumn
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            LineageId = el.Attribute("lineageId")?.Value,
            CachedName = el.Attribute("cachedName")?.Value,
            DataType = el.Attribute("dataType")?.Value,
            Length = TryParseInt(el.Attribute("length")?.Value),
            Precision = TryParseInt(el.Attribute("precision")?.Value),
            Scale = TryParseInt(el.Attribute("scale")?.Value),
            CodePage = TryParseInt(el.Attribute("codePage")?.Value),
            ExternalMetadataColumnId = el.Attribute("externalMetadataColumnId")?.Value,
            UsageType = el.Attribute("usageType")?.Value,
        };

        CopyUnknownAttributes(
            el,
            ["id", "refId", "name", "lineageId", "cachedName", "dataType", "length", "precision", "scale", "codePage", "externalMetadataColumnId", "usageType"],
            col.UnknownAttributes);

        foreach (var child in el.Elements())
        {
            col.UnknownElements.Add(new XElement(child));
        }

        return col;
    }

    private static XElement WriteColumn(string elementName, DtsxPipelineColumn col, bool stripSensitive)
    {
        var el = new XElement(elementName);
        if (!string.IsNullOrEmpty(col.RefId)) el.Add(new XAttribute("refId", col.RefId));
        if (!string.IsNullOrEmpty(col.Id)) el.Add(new XAttribute("id", col.Id));
        if (!string.IsNullOrEmpty(col.Name)) el.Add(new XAttribute("name", col.Name));
        if (col.LineageId is not null) el.Add(new XAttribute("lineageId", col.LineageId));
        if (col.CachedName is not null) el.Add(new XAttribute("cachedName", col.CachedName));

        if (string.Equals(elementName, "inputColumn", StringComparison.Ordinal))
        {
            // DTSX2 <inputColumn> elements only permit cached* type attributes, never bare dataType/length/precision/scale/codePage.
            // When col.DataType is explicitly set, its facets (Length/Precision/Scale/CodePage) are authoritative and must not
            // resurrect stale cached* values from UnknownAttributes after a type change (H-16).
            var hasExplicitType = !string.IsNullOrWhiteSpace(col.DataType);
            var cachedDataType = hasExplicitType
                ? col.DataType
                : TryGetUnknownAttrIgnoreCase(col.UnknownAttributes, "cachedDataType");
            var cachedLength = hasExplicitType
                ? col.Length?.ToString(CultureInfo.InvariantCulture)
                : (col.Length?.ToString(CultureInfo.InvariantCulture) ?? TryGetUnknownAttrIgnoreCase(col.UnknownAttributes, "cachedLength"));
            var cachedPrecision = hasExplicitType
                ? col.Precision?.ToString(CultureInfo.InvariantCulture)
                : (col.Precision?.ToString(CultureInfo.InvariantCulture) ?? TryGetUnknownAttrIgnoreCase(col.UnknownAttributes, "cachedPrecision"));
            var cachedScale = hasExplicitType
                ? col.Scale?.ToString(CultureInfo.InvariantCulture)
                : (col.Scale?.ToString(CultureInfo.InvariantCulture) ?? TryGetUnknownAttrIgnoreCase(col.UnknownAttributes, "cachedScale"));
            var cachedCodePage = hasExplicitType
                ? col.CodePage?.ToString(CultureInfo.InvariantCulture)
                : (col.CodePage?.ToString(CultureInfo.InvariantCulture) ?? TryGetUnknownAttrIgnoreCase(col.UnknownAttributes, "cachedCodePage"));

            if (!string.IsNullOrWhiteSpace(cachedDataType)) el.Add(new XAttribute("cachedDataType", cachedDataType));
            if (!string.IsNullOrWhiteSpace(cachedLength)) el.Add(new XAttribute("cachedLength", cachedLength));
            if (!string.IsNullOrWhiteSpace(cachedPrecision)) el.Add(new XAttribute("cachedPrecision", cachedPrecision));
            if (!string.IsNullOrWhiteSpace(cachedScale)) el.Add(new XAttribute("cachedScale", cachedScale));
            if (!string.IsNullOrWhiteSpace(cachedCodePage)) el.Add(new XAttribute("cachedCodePage", cachedCodePage));
        }
        else
        {
            if (col.DataType is not null) el.Add(new XAttribute("dataType", col.DataType));
            if (col.Length is not null) el.Add(new XAttribute("length", col.Length.Value.ToString(CultureInfo.InvariantCulture)));
            if (col.Precision is not null) el.Add(new XAttribute("precision", col.Precision.Value.ToString(CultureInfo.InvariantCulture)));
            if (col.Scale is not null) el.Add(new XAttribute("scale", col.Scale.Value.ToString(CultureInfo.InvariantCulture)));
            if (col.CodePage is not null) el.Add(new XAttribute("codePage", col.CodePage.Value.ToString(CultureInfo.InvariantCulture)));
        }

        if (col.ExternalMetadataColumnId is not null) el.Add(new XAttribute("externalMetadataColumnId", col.ExternalMetadataColumnId));
        if (col.UsageType is not null) el.Add(new XAttribute("usageType", col.UsageType));

        if (string.Equals(elementName, "inputColumn", StringComparison.Ordinal))
        {
            foreach (var (name, value) in col.UnknownAttributes)
            {
                if (IsInputColumnTypeAttr(name.LocalName)) continue;
                if (el.Attribute(name) is null)
                {
                    el.Add(new XAttribute(name, value));
                }
            }
        }
        else
        {
            WriteUnknownAttributes(el, col.UnknownAttributes);
        }

        foreach (var unknown in col.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static string? TryGetUnknownAttrIgnoreCase(Dictionary<XName, string> attrs, string localName)
    {
        foreach (var (k, v) in attrs)
        {
            if (k.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                return v;
            }
        }
        return null;
    }

    private static bool IsInputColumnTypeAttr(string localName) =>
        localName.Equals("dataType", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("length", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("precision", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("scale", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("codePage", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("cachedDataType", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("cachedLength", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("cachedPrecision", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("cachedScale", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("cachedCodePage", StringComparison.OrdinalIgnoreCase);

    private static bool IsSensitiveProperty(DtsxComponentProperty prop)
    {
        if (string.Equals(prop.State, "encrypted", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        foreach (var (name, value) in prop.UnknownAttributes)
        {
            if (name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                && (value == "1" || value.Equals("true", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
        }

        return prop.RawElement is not null && ConnectionManagerDocument.IsSensitiveMarked(prop.RawElement);
    }

    private static bool IsSensitiveAttrName(string localName) =>
        localName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("IV", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("Algorithm", StringComparison.OrdinalIgnoreCase);

    private static void RemoveSensitiveAttributes(Dictionary<XName, string> attributes)
    {
        foreach (var key in attributes.Keys.Where(k => IsSensitiveAttrName(k.LocalName)).ToList())
        {
            attributes.Remove(key);
        }
    }

    internal static bool IsSensitiveRootElement(XElement element) =>
        ConnectionManagerDocument.IsSensitiveElement(element);

    internal static void StripSensitiveList(List<XElement> elements)
    {
        for (var i = elements.Count - 1; i >= 0; i--)
        {
            if (IsSensitiveRootElement(elements[i]))
            {
                elements.RemoveAt(i);
            }
            else
            {
                ConnectionManagerDocument.StripSensitiveFromElement(elements[i]);
            }
        }
    }

    private static DtsxPipelinePath ParsePath(XElement el)
    {
        var path = new DtsxPipelinePath
        {
            Id = el.Attribute("id")?.Value ?? string.Empty,
            RefId = el.Attribute("refId")?.Value ?? string.Empty,
            Name = el.Attribute("name")?.Value ?? string.Empty,
            StartId = el.Attribute("startId")?.Value ?? string.Empty,
            EndId = el.Attribute("endId")?.Value ?? string.Empty,
        };
        CopyUnknownAttributes(el, ["id", "refId", "name", "startId", "endId"], path.UnknownAttributes);
        return path;
    }

    private static XElement WritePath(DtsxPipelinePath path)
    {
        var el = new XElement("path");
        if (!string.IsNullOrEmpty(path.RefId)) el.Add(new XAttribute("refId", path.RefId));
        if (!string.IsNullOrEmpty(path.Id)) el.Add(new XAttribute("id", path.Id));
        if (!string.IsNullOrEmpty(path.Name)) el.Add(new XAttribute("name", path.Name));
        el.Add(new XAttribute("startId", path.StartId));
        el.Add(new XAttribute("endId", path.EndId));
        WriteUnknownAttributes(el, path.UnknownAttributes);
        return el;
    }

    private static void CopyUnknownAttributes(XElement element, HashSet<XName> known, Dictionary<XName, string> destination)
    {
        foreach (var attr in element.Attributes())
        {
            if (!known.Contains(attr.Name))
            {
                destination[attr.Name] = attr.Value;
            }
        }
    }

    private static void WriteUnknownAttributes(XElement element, Dictionary<XName, string> attributes)
    {
        foreach (var (name, value) in attributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
        {
            element.Add(new XAttribute(name, value));
        }
    }

    private static int? TryParseInt(string? value) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
}
