using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Engine.ControlFlow;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.ExecutePackageTask</c> for both project references and external <c>.dtsx</c> file references,
/// evaluating parameter bindings and enforcing recursion depth limits.
/// </summary>
public sealed class ExecutePackageTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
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
            epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("UseProjectReference", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetAttr(epEl, "UseProjectReference"));
        var packageName = epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("PackageName", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, epEl, "PackageName");
        var connectionRef = epEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Connection", StringComparison.OrdinalIgnoreCase))?.Value
            ?? TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, epEl, "Connection");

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
            childPackage = ResolveProjectPackage(context, packageName.Trim());
        }
        else
        {
            childPackage = ResolveFilePackage(context, connectionRef, packageName);
        }

        var parentOpts = context.RuntimeState.Options;
        var childOptions = new SsisExecutionOptions
        {
            RunId = parentOpts.RunId,
            PackagePassword = parentOpts.PackagePassword,
            BaseDirectory = parentOpts.BaseDirectory,
            ProjectParameters = parentOpts.ProjectParameters,
            ProjectConnections = parentOpts.ProjectConnections,
            ProjectPackages = parentOpts.ProjectPackages,
            ParameterOverrides = childParamOverrides,
            TelemetrySink = context.RuntimeState.Telemetry,
            UtcNowProvider = parentOpts.UtcNowProvider,
            MaxConcurrentExecutablesOverride = parentOpts.MaxConcurrentExecutablesOverride,
            MaxRecursionDepth = parentOpts.MaxRecursionDepth,
            ScriptStopGracePeriod = parentOpts.ScriptStopGracePeriod,
            TierBScriptAssemblyResolver = parentOpts.TierBScriptAssemblyResolver,
            DbConnectionFactoryOverride = parentOpts.DbConnectionFactoryOverride,
            SendMailTransportOverride = parentOpts.SendMailTransportOverride,
            FtpTransportOverride = parentOpts.FtpTransportOverride,
            CustomTaskRunners = parentOpts.CustomTaskRunners,
        };

        var childExecutor = new SsisEngineExecutor(context.RecursionDepth + 1);
        var childResult = await childExecutor.ExecutePackageAsync(childPackage, childOptions, cancellationToken).ConfigureAwait(false);
        return childResult.Succeeded
            ? SsisTaskExecutionOutcome.Success()
            : SsisTaskExecutionOutcome.Failure($"Child package '{childPackage.ObjectName}' failed: {childResult.Message}");
    }

    private static DtsxPackage ResolveProjectPackage(SsisTaskExecutionContext context, string packageName)
    {
        var projectPackages = context.RuntimeState.Options.ProjectPackages;
        if (projectPackages is not null)
        {
            if (projectPackages.TryGetValue(packageName, out var exact)) return exact;
            var byFile = projectPackages.FirstOrDefault(p =>
                string.Equals(Path.GetFileName(p.Key), Path.GetFileName(packageName), StringComparison.OrdinalIgnoreCase));
            if (byFile.Value is not null) return byFile.Value;
        }

        if (!string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory))
        {
            var candidate = Path.Combine(context.RuntimeState.Options.BaseDirectory, packageName);
            if (File.Exists(candidate))
            {
                return LoadPackageFile(candidate, context.RuntimeState.Options.PackagePassword);
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.InvalidPackage,
            $"Referenced project package '{packageName}' was not found.");
    }

    private static DtsxPackage ResolveFilePackage(SsisTaskExecutionContext context, string? connectionRef, string? packageName)
    {
        string? filePath = null;
        if (!string.IsNullOrWhiteSpace(connectionRef))
        {
            var connDef = context.RuntimeState.Connections.FindDefinition(connectionRef);
            if (connDef is not null)
            {
                var resolved = context.RuntimeState.Connections.ResolveDocument(
                    connDef,
                    expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
                filePath = resolved.ConnectionString;
            }
            else
            {
                filePath = connectionRef;
            }
        }
        else if (!string.IsNullOrWhiteSpace(packageName))
        {
            filePath = Path.IsPathRooted(packageName) || string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory)
                ? packageName
                : Path.Combine(context.RuntimeState.Options.BaseDirectory, packageName);
        }

        if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.InvalidPackage,
                $"External child package file '{filePath ?? "(empty)"}' was not found.");
        }

        return LoadPackageFile(filePath, context.RuntimeState.Options.PackagePassword);
    }

    private static DtsxPackage LoadPackageFile(string filePath, string? password)
    {
        var xml = File.ReadAllText(filePath);
        if (!string.IsNullOrEmpty(password))
        {
            var doc = SsisXml.Parse(xml);
            var root = doc.Root;
            var protAttr = root?.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
            if (root?.Name.LocalName == "EncryptedData"
                || (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var prot)
                    && prot is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword))
            {
                xml = SsisPasswordCryptoProvider.LargePackageInstance.DecryptPackageXml(xml, password);
            }
        }
        return DtsxSerializer.Parse(xml);
    }
}
