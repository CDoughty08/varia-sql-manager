using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.ControlFlow;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.ExecutePackageTask</c> for both project references and external <c>.dtsx</c> file references,
/// evaluating property overrides and parameter bindings, enforcing <c>BaseDirectory</c> path containment and recursion depth limits.
/// </summary>
public sealed class ExecutePackageTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) => IsExecutePackageTask(executable);

    internal static bool IsExecutePackageTask(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.ExecutePackageTask",
            "Microsoft.SqlServer.Dts.Tasks.ExecutePackageTask.ExecutePackageTask");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var maxDepth = Math.Max(1, context.RuntimeState.Options.MaxRecursionDepth);
        if (context.RecursionDepth >= maxDepth)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.RecursionDepthExceeded,
                $"Execute Package Task '{context.Executable.ObjectName}' exceeded maximum recursion depth ({maxDepth}).");
        }

        var epEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("ExecutePackageTask", StringComparison.OrdinalIgnoreCase));
        if (epEl is null)
        {
            return SsisTaskExecutionOutcome.Failure(
                $"Execute Package Task '{context.Executable.ObjectName}' is missing <ExecutePackageTask> configuration.");
        }

        var useProjectRef = TaskXmlHelper.ParseBool(
            GetPropertyOverride(context, "UseProjectReference")
            ?? epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("UseProjectReference", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetAttr(epEl, "UseProjectReference"));

        // PropertyExpressions (PropertyOverrides) take precedence over static XML values.
        var packageName = GetPropertyOverride(context, "PackageName")
            ?? epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("PackageName", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetAttr(epEl, "PackageName");
        var connectionRef = GetPropertyOverride(context, "Connection")
            ?? epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Connection", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetAttr(epEl, "Connection");

        var childParamOverrides = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        if (context.RuntimeState.Options.ParameterOverrides is not null)
        {
            foreach (var pair in context.RuntimeState.Options.ParameterOverrides)
            {
                if (pair.Key.StartsWith("$Project::", StringComparison.OrdinalIgnoreCase))
                {
                    childParamOverrides[pair.Key] = pair.Value;
                }
            }
        }

        foreach (var assignEl in epEl.Elements().Where(e => e.Name.LocalName.Equals("ParameterAssignment", StringComparison.OrdinalIgnoreCase)))
        {
            var paramName = assignEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("ParameterName", StringComparison.OrdinalIgnoreCase))?.Value
                ?? TaskXmlHelper.GetAttr(assignEl, "ParameterName");
            var boundVar = assignEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("BindedVariableOrParameterName", StringComparison.OrdinalIgnoreCase))?.Value
                ?? TaskXmlHelper.GetAttr(assignEl, "BindedVariableOrParameterName");
            if (!string.IsNullOrWhiteSpace(paramName) && !string.IsNullOrWhiteSpace(boundVar))
            {
                var boundValue = context.RuntimeState.GetVariableValue(context.Scope, boundVar);
                childParamOverrides[$"$Package::{paramName.Trim()}"] = boundValue;
            }
        }

        DtsxPackage childPackage;
        if (useProjectRef)
        {
            if (string.IsNullOrWhiteSpace(packageName))
            {
                return SsisTaskExecutionOutcome.Failure(
                    $"Execute Package Task '{context.Executable.ObjectName}' uses ProjectReference but PackageName is empty.");
            }
            childPackage = await ResolveProjectPackageAsync(context, packageName.Trim(), cancellationToken).ConfigureAwait(false);
        }
        else
        {
            childPackage = await ResolveFilePackageAsync(context, connectionRef, packageName, cancellationToken).ConfigureAwait(false);
        }

        var parentOpts = context.RuntimeState.Options;
        var childOptions = new SsisExecutionOptions
        {
            RunId = parentOpts.RunId,
            PackagePassword = parentOpts.PackagePassword,
            BaseDirectory = parentOpts.BaseDirectory,
            AllowedFileRoots = parentOpts.AllowedFileRoots,
            ProjectParameters = parentOpts.ProjectParameters,
            ProjectConnections = parentOpts.ProjectConnections,
            ProjectPackages = parentOpts.ProjectPackages,
            ParameterOverrides = childParamOverrides,
            TelemetrySink = context.RuntimeState.Telemetry,
            CallingTaskNodeId = context.NodeId,
            UtcNowProvider = parentOpts.UtcNowProvider,
            MaxConcurrentExecutablesOverride = parentOpts.MaxConcurrentExecutablesOverride,
            MaxRecursionDepth = parentOpts.MaxRecursionDepth,
            ScriptStopGracePeriod = parentOpts.ScriptStopGracePeriod,
            TierBScriptAssemblyResolver = parentOpts.TierBScriptAssemblyResolver,
            TierBScriptComponentAssemblyResolver = parentOpts.TierBScriptComponentAssemblyResolver,
            DbConnectionFactoryOverride = parentOpts.DbConnectionFactoryOverride,
            SqlBulkCopyOverride = parentOpts.SqlBulkCopyOverride,
            SendMailTransportOverride = parentOpts.SendMailTransportOverride,
            FtpTransportOverride = parentOpts.FtpTransportOverride,
            CustomTaskRunners = parentOpts.CustomTaskRunners,
            DataViewerSpecs = parentOpts.DataViewerSpecs,
            DataViewerController = parentOpts.DataViewerController,
            DataViewerSensitiveBufferZeroHook = parentOpts.DataViewerSensitiveBufferZeroHook,
            ScriptComponentUnloadHook = parentOpts.ScriptComponentUnloadHook,
            SpillDiskQuotaBytes = parentOpts.SpillDiskQuotaBytes,
            SpillMemoryBudgetBytes = parentOpts.SpillMemoryBudgetBytes,
            WorkspaceTrusted = parentOpts.WorkspaceTrusted,
            WorkspaceRoot = parentOpts.WorkspaceRoot,
            PluginStore = parentOpts.PluginStore,
            RequireWorkspacePluginPin = parentOpts.RequireWorkspacePluginPin,
            TrustedPluginPublisherKeys = parentOpts.TrustedPluginPublisherKeys,
            DtsFacadeShimDirectory = parentOpts.DtsFacadeShimDirectory,
            TierAScriptAssemblyResolver = parentOpts.TierAScriptAssemblyResolver,
            HybridRemoteProxy = parentOpts.HybridRemoteProxy,
        };

        var childExecutor = new SsisEngineExecutor(context.RecursionDepth + 1);
        var childResult = await childExecutor.ExecutePackageAsync(childPackage, childOptions, cancellationToken).ConfigureAwait(false);
        return childResult.Succeeded
            ? SsisTaskExecutionOutcome.Success()
            : SsisTaskExecutionOutcome.Failure($"Child package '{childPackage.ObjectName}' failed: {childResult.Message}") with { ErrorLogged = childResult.ErrorCount > 0 };
    }

    private static string? GetPropertyOverride(SsisTaskExecutionContext context, string propertyName) =>
        context.PropertyOverrides.TryGetValue(propertyName, out var ov) && !ov.IsNull
            ? ov.FormatDisplay()
            : null;

    private static async Task<DtsxPackage> ResolveProjectPackageAsync(
        SsisTaskExecutionContext context,
        string packageName,
        CancellationToken cancellationToken)
    {
        var projectPackages = context.RuntimeState.Options.ProjectPackages;
        if (projectPackages is not null)
        {
            if (projectPackages.TryGetValue(packageName, out var exact)) return exact;
            var byFile = projectPackages.FirstOrDefault(p =>
                string.Equals(Path.GetFileName(p.Key), Path.GetFileName(packageName), StringComparison.OrdinalIgnoreCase));
            if (byFile.Value is not null) return byFile.Value;
        }

        if (!string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory)
            || context.RuntimeState.Options.AllowedFileRoots is { Count: > 0 })
        {
            var candidate = context.RuntimeState.ResolveSafeEnginePath(packageName, "Child project package");
            if (File.Exists(candidate))
            {
                return await LoadPackageFileAsync(candidate, context.RuntimeState.Options.PackagePassword, cancellationToken).ConfigureAwait(false);
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.InvalidPackage,
            $"Referenced project package '{packageName}' was not found.");
    }

    private static async Task<DtsxPackage> ResolveFilePackageAsync(
        SsisTaskExecutionContext context,
        string? connectionRef,
        string? packageName,
        CancellationToken cancellationToken)
    {
        string? rawPath = null;
        if (!string.IsNullOrWhiteSpace(connectionRef))
        {
            var connDef = context.RuntimeState.Connections.FindDefinition(connectionRef);
            if (connDef is not null)
            {
                var resolved = context.RuntimeState.Connections.ResolveDocument(
                    connDef,
                    expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
                rawPath = resolved.ConnectionString;
            }
            else
            {
                rawPath = connectionRef;
            }
        }
        else if (!string.IsNullOrWhiteSpace(packageName))
        {
            rawPath = packageName;
        }

        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.InvalidPackage,
                "External child package path is empty.");
        }

        var filePath = context.RuntimeState.ResolveSafeEnginePath(rawPath, "External child package");

        if (!File.Exists(filePath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.InvalidPackage,
                $"External child package file '{filePath}' was not found.");
        }

        return await LoadPackageFileAsync(filePath, context.RuntimeState.Options.PackagePassword, cancellationToken).ConfigureAwait(false);
    }

    private static async Task<DtsxPackage> LoadPackageFileAsync(string filePath, string? password, CancellationToken cancellationToken)
    {
        var xml = await File.ReadAllTextAsync(filePath, cancellationToken).ConfigureAwait(false);
        var preparedXml = SsisEngineExecutor.PreparePackageXml(xml, password);
        return DtsxSerializer.Parse(preparedXml, SsisXmlLimits.LargePackage);
    }
}
