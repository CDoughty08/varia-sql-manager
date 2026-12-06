using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow;

public sealed record ConnectedOutput(DtsxComponentOutput Output, PipelineChannel Channel);
public sealed record ConnectedInput(DtsxComponentInput Input, PipelineChannel Channel);

/// <summary>
/// Execution context supplied to every Data Flow operator (Source, Transform, Destination).
/// </summary>
public sealed class PipelineOperatorContext
{
    public required DtsxPipelineComponent Component { get; init; }
    public required SsisTaskExecutionContext TaskContext { get; init; }
    public required DtsxDataFlowPipeline Pipeline { get; init; }
    public required EncryptedSpillStore SpillStore { get; init; }
    public required int DefaultBufferMaxRows { get; init; }
    public required int DefaultBufferSize { get; init; }
    public required long SpillMemoryBudgetBytes { get; init; }
    public required IReadOnlyList<ConnectedInput> Inputs { get; init; }
    public required IReadOnlyList<ConnectedOutput> Outputs { get; init; }
    public required IReadOnlyDictionary<string, PipelineSchema> OutputSchemasByKey { get; init; }

    public PipelineChannel? GetPrimaryInput() =>
        Inputs.Count > 0 ? Inputs[0].Channel : null;

    public PipelineChannel? GetPrimaryOutput() =>
        Outputs.FirstOrDefault(o => !o.Output.IsErrorOut)?.Channel;

    public PipelineChannel? GetErrorOutput() =>
        Outputs.FirstOrDefault(o => o.Output.IsErrorOut)?.Channel;

    /// <summary>
    /// Drains all connected input channels concurrently so upstream producers never block on a bounded
    /// channel when a transform has no connected outputs and returns early.
    /// </summary>
    public async Task DrainAllInputsAsync(CancellationToken cancellationToken)
    {
        if (Inputs.Count == 0) return;
        if (Inputs.Count == 1)
        {
            await foreach (var _ in Inputs[0].Channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
            }
            return;
        }

        var tasks = new Task[Inputs.Count];
        for (var i = 0; i < Inputs.Count; i++)
        {
            var reader = Inputs[i].Channel.Reader;
            tasks[i] = Task.Run(async () =>
            {
                await foreach (var _ in reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
                {
                }
            }, cancellationToken);
        }
        await Task.WhenAll(tasks).ConfigureAwait(false);
    }

    public PipelineChannel? FindOutputChannel(DtsxComponentOutput output)
    {
        foreach (var o in Outputs)
        {
            if (ReferenceEquals(o.Output, output)) return o.Channel;
        }
        return null;
    }

    public PipelineSchema GetOutputSchema(DtsxComponentOutput output)
    {
        var key = ResolveOutputKey(output);
        if (OutputSchemasByKey.TryGetValue(key, out var schema))
        {
            return schema;
        }
        return PipelineSchema.FromOutputColumns(output.OutputColumns);
    }

    public int ComputeBatchCapacity(PipelineSchema schema) =>
        PipelineBatch.ComputeBatchCapacity(schema, DefaultBufferMaxRows, DefaultBufferSize);

    public string? GetProperty(string name)
    {
        foreach (var prop in Component.Properties)
        {
            if (prop.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return prop.Value ?? prop.RawElement?.Value;
            }
        }
        return null;
    }

    public int GetIntProperty(string name, int defaultValue = 0)
    {
        var raw = GetProperty(name);
        return int.TryParse(raw?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : defaultValue;
    }

    public bool GetBoolProperty(string name, bool defaultValue = false) =>
        TaskXmlHelper.ParseBool(GetProperty(name), defaultValue);

    public static string? GetColumnProperty(DtsxPipelineColumn col, string propertyName)
    {
        foreach (var el in col.UnknownElements)
        {
            if (el.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var prop in el.Elements())
                {
                    if (prop.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(prop.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
                    {
                        return prop.Value;
                    }
                }
            }
            else if (el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                && string.Equals(el.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
            {
                return el.Value;
            }
        }
        return null;
    }

    public static string? GetOutputProperty(DtsxComponentOutput output, string propertyName)
    {
        foreach (var el in output.UnknownElements)
        {
            if (el.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var prop in el.Elements())
                {
                    if (prop.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(prop.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
                    {
                        return prop.Value;
                    }
                }
            }
            else if (el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                && string.Equals(el.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
            {
                return el.Value;
            }
        }
        return null;
    }

    public ResolvedSsisConnection ResolveComponentConnection(string? preferredName = null)
    {
        var connRef = !string.IsNullOrWhiteSpace(preferredName)
            ? Component.Connections.FirstOrDefault(c => c.Name.Equals(preferredName, StringComparison.OrdinalIgnoreCase))
            : null;
        connRef ??= Component.Connections.FirstOrDefault();

        if (connRef is null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ConnectionNotFound,
                $"Data Flow component '{Component.Name}' has no connection manager reference.");
        }

        var lookup = !string.IsNullOrWhiteSpace(connRef.ConnectionManagerId)
            ? connRef.ConnectionManagerId!
            : connRef.ConnectionManagerRefId ?? connRef.Name;

        // Strip trailing ":external" suffix that SSIS appends to project-level connection IDs.
        if (lookup.EndsWith(":external", StringComparison.OrdinalIgnoreCase))
        {
            lookup = lookup[..^":external".Length];
        }

        return TaskContext.RuntimeState.Connections.Resolve(
            lookup,
            expr => TaskContext.RuntimeState.EvaluateStringExpression(expr, TaskContext.Scope));
    }

    public async Task<(DbConnection Connection, bool IsRetained, ResolvedSsisConnection Resolved)> OpenDbConnectionAsync(
        string? preferredConnName,
        CancellationToken cancellationToken)
    {
        var resolved = ResolveComponentConnection(preferredConnName);
        if (resolved.TranslatedFromOleDb)
        {
            TaskContext.RuntimeState.Telemetry.EmitLog(
                "information",
                Component.Name,
                $"Translated OLE DB provider '{resolved.OriginalProvider}' to Microsoft.Data.SqlClient for connection '{resolved.Name}'.");
        }

        var factoryOverride = TaskContext.RuntimeState.Options.DbConnectionFactoryOverride;
        if (factoryOverride is not null)
        {
            var overridden = await factoryOverride(resolved, cancellationToken).ConfigureAwait(false);
            if (overridden.State != ConnectionState.Open)
            {
                await overridden.OpenAsync(cancellationToken).ConfigureAwait(false);
            }
            return (overridden, false, resolved);
        }

        var (conn, isRetained) = await TaskContext.RuntimeState.Connections
            .AcquireDbConnectionAsync(resolved, cancellationToken)
            .ConfigureAwait(false);
        return (conn, isRetained, resolved);
    }

    public string ResolveFilePath(ResolvedSsisConnection resolved)
    {
        var raw = resolved.ConnectionString?.Trim() ?? string.Empty;
        if (string.IsNullOrWhiteSpace(raw))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Flat File connection '{resolved.Name}' has an empty file path.");
        }

        return ValidateAndResolveEnginePath(
            raw,
            TaskContext.RuntimeState.Options.BaseDirectory,
            TaskContext.RuntimeState.Options.AllowedFileRoots,
            label: $"Flat File '{resolved.Name}'");
    }

    internal static string ValidateAndResolveEnginePath(
        string rawPath,
        string? baseDirectory,
        IReadOnlyList<string>? allowedFileRoots,
        string label)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path is empty.");
        }

        var trimmed = rawPath.Trim();
        for (var i = 0; i < trimmed.Length; i++)
        {
            if (char.IsControl(trimmed[i]))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path contains illegal control characters.");
            }
        }

        // Reject UNC paths (\\, //, \/, /\), NT namespace (\??\, /??/), Windows device paths (\\?\, \\.\),
        // drive-relative paths (C:foo), and NTFS ADS (: after drive root).
        if (trimmed.StartsWith("\\\\", StringComparison.Ordinal)
            || trimmed.StartsWith("//", StringComparison.Ordinal)
            || trimmed.StartsWith("\\/", StringComparison.Ordinal)
            || trimmed.StartsWith("/\\", StringComparison.Ordinal)
            || trimmed.StartsWith("\\??\\", StringComparison.Ordinal)
            || trimmed.StartsWith("/??/", StringComparison.Ordinal))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} UNC or device path '{trimmed}' is not permitted.");
        }

        var colonScanStart = 0;
        if (trimmed.Length >= 2 && char.IsAsciiLetter(trimmed[0]) && trimmed[1] == ':')
        {
            if (trimmed.Length < 3 || (trimmed[2] != '\\' && trimmed[2] != '/'))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} drive-relative path '{trimmed}' is not permitted.");
            }
            colonScanStart = 3;
        }

        if (trimmed.IndexOf(':', colonScanStart) >= 0)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path '{trimmed}' contains an illegal ':' (NTFS alternate data stream).");
        }

        // Collect all configured containment roots (BaseDirectory + AllowedFileRoots)
        var roots = new List<string>();
        if (!string.IsNullOrWhiteSpace(baseDirectory)) roots.Add(baseDirectory!);
        if (allowedFileRoots is not null)
        {
            foreach (var r in allowedFileRoots)
            {
                if (!string.IsNullOrWhiteSpace(r)) roots.Add(r);
            }
        }

        if (roots.Count > 0)
        {
            Exception? lastEx = null;
            foreach (var root in roots)
            {
                try
                {
                    return SsisPathGuard.ResolveContainedPath(root, trimmed);
                }
                catch (SsisCoreException ex)
                {
                    lastEx = ex;
                }
            }
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"{label} path '{trimmed}' violates configured root containment.",
                lastEx);
        }

        var full = Path.GetFullPath(trimmed);
        if (full.StartsWith("\\\\", StringComparison.Ordinal))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} resolved UNC path is not permitted.");
        }
        return full;
    }

    public static string ResolveOutputKey(DtsxComponentOutput output) =>
        !string.IsNullOrWhiteSpace(output.RefId) ? output.RefId
        : !string.IsNullOrWhiteSpace(output.Id) ? output.Id
        : output.Name;

    public static string ResolveInputKey(DtsxComponentInput input) =>
        !string.IsNullOrWhiteSpace(input.RefId) ? input.RefId
        : !string.IsNullOrWhiteSpace(input.Id) ? input.Id
        : input.Name;
}

public interface IPipelineOperator
{
    Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken);
}
