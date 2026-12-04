using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;

namespace Varia.Backend.SsisStudio;

internal static class ExpressionHandlerLimits
{
    public const int MaxExpressionChars = 4_000;
    public const int MaxVariablesPerPackage = 1_024;
    public const int MaxDescriptionChars = 4_096;
    public const int MaxOverrides = 128;
    public const int MaxOverrideKeyChars = 260;
    public const int MaxOverrideValueChars = 4_096;
    public const int MaxDesignValueChars = 65_536;
}

internal static class SsisStudioExpressionHelpers
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static (SsisProject Project, string CanonicalProjectDir, string? Password, bool NeedsPassword, bool Locked) LoadProjectContext(
        SsisStudioWorkspaceState state,
        string sessionId,
        string rootPath,
        string projectPath,
        string projectKey)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

        var fallbackName = Path.GetFileNameWithoutExtension(resolvedDtproj);
        var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
        var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
        var project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
        var projectDir = Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved.");
        var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);

        var needsPassword = SsisProjectInspector.RequiresPassword(project.ProtectionLevel);
        state.TryGetProjectPassword(sessionId, projectKey, out var cachedPassword);
        var password = string.IsNullOrEmpty(cachedPassword) ? null : cachedPassword;
        var locked = needsPassword && password is null;

        if (!locked && needsPassword && password is not null && SsisProjectInspector.HasEncryptedXml(dtprojDoc)
            && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            var decryptedDtproj = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
            project = SsisProjectSerializer.Parse(decryptedDtproj, fallbackName);
        }

        return (project, canonicalProjectDir, password, needsPassword, locked);
    }

    public static ProjectParamsDocument LoadProjectParams(
        SsisStudioWorkspaceState state,
        string canonicalProjectDir,
        bool needsPassword,
        string? password)
    {
        var paramsPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Project.params");
        if (!File.Exists(paramsPath))
            return new ProjectParamsDocument();

        var paramsXmlDoc = SsisXml.LoadFile(canonicalProjectDir, paramsPath);
        var paramsXml = SsisXml.WriteCanonical(paramsXmlDoc);
        var hasEncrypted = SsisProjectInspector.HasEncryptedXml(paramsXmlDoc);

        if (hasEncrypted && needsPassword && !string.IsNullOrEmpty(password))
        {
            if (state.PasswordCrypto is SsisPasswordCryptoProvider provider)
            {
                var decryptedXml = provider.DecryptProjectParamsXml(paramsXml, password.AsSpan());
                return ProjectParamsSerializer.Parse(decryptedXml);
            }

            // Custom crypto provider (e.g., tests): decrypt individual sensitive values in place.
            var parsed = ProjectParamsSerializer.Parse(paramsXml);
            foreach (var p in parsed.Parameters)
            {
                if (!p.Sensitive) continue;
                var encPayload = p.RawEncryptedValueElement?.ToString() ?? p.Value;
                if (string.IsNullOrEmpty(encPayload)) continue;
                p.Value = state.PasswordCrypto.DecryptSensitiveValue(encPayload, password.AsSpan(), p.Salt, p.Iv);
                p.RawEncryptedValueElement = null;
                p.Salt = null;
                p.Iv = null;
            }
            return parsed;
        }

        var rootEncrypted = paramsXmlDoc.Root is not null && paramsXmlDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal);
        if (rootEncrypted)
        {
            return new ProjectParamsDocument();
        }

        return ProjectParamsSerializer.Parse(paramsXml);
    }

    public static SsisStudioProjectParamsResult BuildRedactedParamsResult(
        SsisStudioWorkspaceState state,
        string sessionId,
        string projectKey,
        SsisProject project,
        ProjectParamsDocument paramsDoc,
        bool needsPassword,
        bool locked)
    {
        var list = new List<SsisStudioProjectParamDto>(paramsDoc.Parameters.Count);
        foreach (var param in paramsDoc.Parameters.Take(SsisStudioLimits.MaxParamsPerProject))
        {
            var dt = SsisDataType.FromProjectParamTypeCode(param.DataType);
            var hasStagedSecret = param.Sensitive
                && state.TryGetSecret(sessionId, projectKey, "projectParam", "Project.params", param.Name, out var staged)
                && !string.IsNullOrEmpty(staged);
            var hasValue = param.HasValue || hasStagedSecret;

            // SECURITY INVARIANT: Never send decrypted sensitive parameter values to the renderer.
            string? valueForRenderer = param.Sensitive ? null : (param.Value ?? string.Empty);

            list.Add(new SsisStudioProjectParamDto(
                string.IsNullOrWhiteSpace(param.Id) ? Guid.NewGuid().ToString("B").ToUpperInvariant() : param.Id,
                param.Name,
                param.DataType,
                dt.ToFriendlyName(),
                param.Sensitive,
                param.Required,
                hasValue,
                valueForRenderer,
                param.Description));
        }

        return new SsisStudioProjectParamsResult(
            projectKey,
            project.ProtectionLevel.ToString(),
            needsPassword,
            locked,
            list);
    }

    public static DtsxPackage LoadPackage(
        SsisStudioWorkspaceState state,
        string canonicalRoot,
        string resolvedPkgPath,
        string? password)
    {
        var pkgDoc = SsisXml.LoadFile(canonicalRoot, resolvedPkgPath);
        var pkgXml = SsisXml.WriteCanonical(pkgDoc);
        if (SsisProjectInspector.HasEncryptedXml(pkgDoc))
        {
            if (string.IsNullOrEmpty(password))
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Package is password-encrypted. Unlock the project first.");
            pkgXml = state.PasswordCrypto.DecryptPackageXml(pkgXml, password.AsSpan());
        }
        return DtsxSerializer.Parse(pkgXml);
    }

    public static void WriteUtf8Atomic(string path, string content)
    {
        var dir = Path.GetDirectoryName(path) ?? ".";
        var tmp = Path.Combine(dir, $".{Path.GetFileName(path)}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllText(tmp, content, Utf8NoBom);
            File.Move(tmp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(tmp))
            {
                try { File.Delete(tmp); } catch { /* best-effort cleanup */ }
            }
        }
    }

    public static List<ScopeEntry> CollectScopes(DtsxPackage package)
    {
        var scopes = new List<ScopeEntry>();
        var pkgScopeId = string.IsNullOrWhiteSpace(package.RefId) ? "Package" : package.RefId;
        scopes.Add(new ScopeEntry(
            Id: pkgScopeId,
            RefId: pkgScopeId,
            Name: package.ObjectName,
            Kind: "package",
            Path: package.ObjectName,
            ParentScopeId: null,
            Variables: package.Variables));

        foreach (var exec in package.Executables)
        {
            CollectExecutableScopes(exec, pkgScopeId, package.ObjectName, scopes);
        }

        foreach (var handler in package.EventHandlers)
        {
            CollectEventHandlerScopes(handler, pkgScopeId, package.ObjectName, scopes);
        }

        return scopes;
    }

    private static void CollectExecutableScopes(DtsxExecutable exec, string parentId, string parentPath, List<ScopeEntry> scopes)
    {
        var id = !string.IsNullOrWhiteSpace(exec.RefId)
            ? exec.RefId
            : !string.IsNullOrWhiteSpace(exec.DtsId)
                ? exec.DtsId
                : $"{parentId}\\{exec.ObjectName}";
        var kind = ClassifyExecutableKind(exec);
        var path = $"{parentPath} / {exec.ObjectName}";

        scopes.Add(new ScopeEntry(id, exec.RefId, exec.ObjectName, kind, path, parentId, exec.Variables));

        foreach (var child in exec.Executables)
        {
            CollectExecutableScopes(child, id, path, scopes);
        }
        foreach (var handler in exec.EventHandlers)
        {
            CollectEventHandlerScopes(handler, id, path, scopes);
        }
    }

    private static void CollectEventHandlerScopes(DtsxEventHandler handler, string parentId, string parentPath, List<ScopeEntry> scopes)
    {
        var id = !string.IsNullOrWhiteSpace(handler.RefId)
            ? handler.RefId
            : !string.IsNullOrWhiteSpace(handler.DtsId)
                ? handler.DtsId
                : $"{parentId}.EventHandlers[{handler.EventName}]";
        var path = $"{parentPath} / {handler.EventName}";
        scopes.Add(new ScopeEntry(id, handler.RefId, handler.EventName, "eventHandler", path, parentId, handler.Variables));

        foreach (var child in handler.Executables)
        {
            CollectExecutableScopes(child, id, path, scopes);
        }
    }

    private static string ClassifyExecutableKind(DtsxExecutable exec)
    {
        if (exec.DataFlow is not null || exec.CreationName.Contains("Pipeline", StringComparison.OrdinalIgnoreCase))
            return "dataFlow";
        if (exec.CreationName.Contains("Sequence", StringComparison.OrdinalIgnoreCase)
            || exec.CreationName.Contains("ForLoop", StringComparison.OrdinalIgnoreCase)
            || exec.CreationName.Contains("ForEachLoop", StringComparison.OrdinalIgnoreCase)
            || exec.Executables.Count > 0)
            return "container";
        return "task";
    }

    public static SsisExpressionEvaluationContext BuildEvaluationContext(
        DtsxPackage? package,
        ProjectParamsDocument? projectParams,
        string? scopeId,
        IReadOnlyList<ScopeEntry>? scopes,
        Dictionary<string, SsisStudioExpressionOverrideDto>? overrides)
    {
        var ctx = new SsisExpressionEvaluationContext();

        // 1. System:: read-only variables
        SsisSystemVariables.PopulateContext(ctx, package);

        // 2. $Project:: parameters (NEVER pass real sensitive values!)
        if (projectParams is not null)
        {
            foreach (var p in projectParams.Parameters)
            {
                var dt = SsisDataType.FromProjectParamTypeCode(p.DataType);
                if (p.Sensitive)
                {
                    ctx.AddBinding(new SsisExpressionVariableBinding("$Project", p.Name, SsisValue.Null(dt), Sensitive: true));
                }
                else if (SsisValue.TryParseDesignValue(p.Value ?? string.Empty, dt, out var val))
                {
                    ctx.AddBinding(new SsisExpressionVariableBinding("$Project", p.Name, val, Sensitive: false));
                }
            }
        }

        // 3. $Package:: parameters (NEVER pass real sensitive values!)
        if (package is not null)
        {
            foreach (var p in package.PackageParameters)
            {
                var dt = SsisDataType.FromDtsxVariableTypeCode(p.DataType);
                if (p.Sensitive)
                {
                    ctx.AddBinding(new SsisExpressionVariableBinding("$Package", p.ObjectName, SsisValue.Null(dt), Sensitive: true));
                }
                else if (SsisValue.TryParseDesignValue(p.Value ?? string.Empty, dt, out var val))
                {
                    ctx.AddBinding(new SsisExpressionVariableBinding("$Package", p.ObjectName, val, Sensitive: false));
                }
            }
        }

        // 4. Scoped User:: variables along the ancestor chain (root -> current scope so inner scopes shadow outer ones)
        if (scopes is not null && scopes.Count > 0)
        {
            var chain = ResolveScopeChain(scopes, scopeId);
            var exprVars = new List<(string Namespace, string Name, string Expression, SsisDataType Type)>();

            foreach (var scope in chain)
            {
                foreach (var v in scope.Variables)
                {
                    var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace;
                    var dt = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
                    if (v.Sensitive)
                    {
                        ctx.AddBinding(new SsisExpressionVariableBinding(ns, v.ObjectName, SsisValue.Null(dt), Sensitive: true));
                    }
                    else
                    {
                        if (SsisValue.TryParseDesignValue(v.Value, dt, out var val))
                        {
                            ctx.AddBinding(new SsisExpressionVariableBinding(ns, v.ObjectName, val, Sensitive: false));
                        }
                        if (v.EvaluateAsExpression && !string.IsNullOrWhiteSpace(v.Expression))
                        {
                            exprVars.Add((ns, v.ObjectName, v.Expression, dt));
                        }
                    }
                }
            }

            // Apply overrides BEFORE evaluating dependent expression variables so test overrides propagate through variable expressions!
            ApplyOverrides(ctx, overrides);

            // Multi-pass evaluation for chained expression variables (bounded to 3 passes to prevent cycles).
            for (var pass = 0; pass < 3 && exprVars.Count > 0; pass++)
            {
                foreach (var item in exprVars)
                {
                    // Never overwrite an explicit user override on this variable.
                    if (overrides is not null && HasOverrideFor(overrides, item.Namespace, item.Name)) continue;
                    var eval = SsisExpressionEngine.Evaluate(item.Expression, ctx);
                    if (eval.Valid && eval.Value is SsisValue computed)
                    {
                        ctx.AddBinding(new SsisExpressionVariableBinding(item.Namespace, item.Name, computed, Sensitive: false));
                    }
                }
            }
        }
        else
        {
            ApplyOverrides(ctx, overrides);
        }

        return ctx;
    }

    private static List<ScopeEntry> ResolveScopeChain(IReadOnlyList<ScopeEntry> scopes, string? scopeId)
    {
        if (string.IsNullOrWhiteSpace(scopeId))
        {
            return [.. scopes];
        }

        var byId = scopes.ToDictionary(s => s.Id, StringComparer.OrdinalIgnoreCase);
        if (!byId.TryGetValue(scopeId, out var current))
        {
            return [.. scopes];
        }

        var chain = new List<ScopeEntry>();
        var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (current is not null && visited.Add(current.Id))
        {
            chain.Add(current);
            current = current.ParentScopeId is not null && byId.TryGetValue(current.ParentScopeId, out var parent)
                ? parent
                : null;
        }
        chain.Reverse();
        return chain;
    }

    private static bool HasOverrideFor(Dictionary<string, SsisStudioExpressionOverrideDto> overrides, string ns, string name)
    {
        var qualified = $"{ns}::{name}";
        var token = $"@[{qualified}]";
        return overrides.Keys.Any(k =>
            k.Equals(token, StringComparison.OrdinalIgnoreCase)
            || k.Equals(qualified, StringComparison.OrdinalIgnoreCase)
            || k.Equals(name, StringComparison.OrdinalIgnoreCase));
    }

    private static void ApplyOverrides(SsisExpressionEvaluationContext ctx, Dictionary<string, SsisStudioExpressionOverrideDto>? overrides)
    {
        if (overrides is null || overrides.Count == 0) return;

        foreach (var (rawKey, entry) in overrides.Take(ExpressionHandlerLimits.MaxOverrides))
        {
            var key = rawKey.Trim();
            if (key.Length == 0) continue;

            var isColumn = key.StartsWith('[') && key.EndsWith(']') && !key.StartsWith("@[", StringComparison.Ordinal);
            string ns;
            string name;
            if (isColumn)
            {
                ns = "Column";
                name = key[1..^1].Trim();
            }
            else
            {
                var inner = key;
                if (inner.StartsWith("@[", StringComparison.Ordinal))
                    inner = inner.EndsWith(']') ? inner[2..^1] : inner[2..];
                else if (inner.StartsWith('@'))
                    inner = inner[1..];
                var sep = inner.IndexOf("::", StringComparison.Ordinal);
                if (sep >= 0)
                {
                    ns = inner[..sep].Trim();
                    name = inner[(sep + 2)..].Trim();
                }
                else
                {
                    ns = "User";
                    name = inner.Trim();
                }
            }

            if (name.Length == 0) continue;

            SsisDataType dt;
            if (!string.IsNullOrWhiteSpace(entry.DataType) && SsisDataType.TryParse(entry.DataType, out var parsedDt))
            {
                dt = parsedDt;
            }
            else if (ctx.TryResolve(ns, name, isColumn, out var existing) && existing is not null)
            {
                dt = existing.Value.DataType;
            }
            else
            {
                dt = InferOverrideType(entry.Value);
            }

            SsisValue val;
            if (entry.IsNull || entry.Value is null)
            {
                val = SsisValue.Null(dt);
            }
            else if (!SsisValue.TryParseDesignValue(entry.Value, dt, out val))
            {
                val = SsisValue.FromString(entry.Value);
            }

            ctx.AddBinding(new SsisExpressionVariableBinding(ns, name, val, Sensitive: false, IsOverride: true, IsColumn: isColumn));
        }
    }

    private static SsisDataType InferOverrideType(string? raw)
    {
        if (raw is null) return SsisDataType.Wstr(4000);
        var t = raw.Trim();
        if (bool.TryParse(t, out _)) return SsisDataType.Bool;
        if (int.TryParse(t, NumberStyles.Integer, CultureInfo.InvariantCulture, out _)) return SsisDataType.I4;
        if (decimal.TryParse(t, NumberStyles.Number, CultureInfo.InvariantCulture, out _)) return SsisDataType.Numeric(18, 2);
        return SsisDataType.Wstr(4000);
    }

    public static SsisStudioPackageVariablesResult BuildPackageVariablesResult(
        SsisStudioWorkspaceState state,
        string sessionId,
        string? projectKey,
        DtsxPackage package,
        ProjectParamsDocument? projectParams)
    {
        var scopes = CollectScopes(package);
        var scopeDtos = scopes.Select(s => new SsisStudioScopeDto(s.Id, s.Name, s.Kind, s.Path)).ToList();

        var evalContext = BuildEvaluationContext(package, projectParams, scopeId: null, scopes, overrides: null);

        var varDtos = new List<SsisStudioVariableDto>();
        foreach (var scope in scopes)
        {
            foreach (var v in scope.Variables)
            {
                if (varDtos.Count >= ExpressionHandlerLimits.MaxVariablesPerPackage) break;
                var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace;
                var dt = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
                var hasStagedSecret = v.Sensitive
                    && !string.IsNullOrEmpty(projectKey)
                    && state.TryGetSecret(sessionId, projectKey, "variable", scope.Id, v.ObjectName, out var staged)
                    && !string.IsNullOrEmpty(staged);
                var hasValue = !string.IsNullOrEmpty(v.Value) || v.RawEncryptedElement is not null || hasStagedSecret;

                string? evaluatedPreview = null;
                string? evalError = null;
                if (v.EvaluateAsExpression && !string.IsNullOrWhiteSpace(v.Expression))
                {
                    var scopeCtx = BuildEvaluationContext(package, projectParams, scope.Id, scopes, overrides: null);
                    var eval = SsisExpressionEngine.Evaluate(v.Expression, scopeCtx);
                    if (eval.Valid && eval.Value is SsisValue sv)
                    {
                        evaluatedPreview = sv.FormatDisplay();
                    }
                    else
                    {
                        var firstErr = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error);
                        evalError = firstErr?.Message ?? "Expression evaluation failed.";
                    }
                }
                else if (v.Sensitive)
                {
                    evaluatedPreview = hasValue ? "[SENSITIVE]" : "(empty)";
                }
                else
                {
                    evaluatedPreview = v.Value;
                }

                varDtos.Add(new SsisStudioVariableDto(
                    Id: string.IsNullOrWhiteSpace(v.DtsId) ? $"{scope.Id}::{ns}::{v.ObjectName}" : v.DtsId,
                    DtsId: v.DtsId,
                    ScopeId: scope.Id,
                    ScopeName: scope.Name,
                    ScopeKind: scope.Kind,
                    Namespace: ns,
                    Name: v.ObjectName,
                    DataType: v.DataType,
                    DataTypeName: dt.ToFriendlyName(),
                    SsisType: dt.ToSsisString(),
                    Value: v.Sensitive ? null : v.Value,
                    HasValue: hasValue,
                    Sensitive: v.Sensitive,
                    ReadOnly: v.ReadOnly,
                    RaiseChangedEvent: v.RaiseChangedEvent,
                    EvaluateAsExpression: v.EvaluateAsExpression,
                    Expression: v.Expression ?? string.Empty,
                    EvaluatedPreview: evaluatedPreview,
                    EvaluationError: evalError));
            }
        }

        var sysDtos = SsisSystemVariables.BuildForPackage(package)
            .Select(s => new SsisStudioSystemVariableDto(
                Name: s.Name,
                DataTypeName: s.DataType.ToFriendlyName(),
                SsisType: s.DataType.ToSsisString(),
                PreviewValue: s.DefaultPreview,
                Description: s.Description))
            .ToList();

        var projParamRefs = new List<SsisStudioParamRefDto>();
        if (projectParams is not null)
        {
            foreach (var p in projectParams.Parameters.Take(SsisStudioLimits.MaxParamsPerProject))
            {
                var dt = SsisDataType.FromProjectParamTypeCode(p.DataType);
                projParamRefs.Add(new SsisStudioParamRefDto(
                    Name: p.Name,
                    DataTypeName: dt.ToFriendlyName(),
                    SsisType: dt.ToSsisString(),
                    Sensitive: p.Sensitive,
                    PreviewValue: p.Sensitive ? null : p.Value));
            }
        }

        var pkgParamRefs = new List<SsisStudioParamRefDto>();
        foreach (var p in package.PackageParameters.Take(SsisStudioLimits.MaxParamsPerProject))
        {
            var dt = SsisDataType.FromDtsxVariableTypeCode(p.DataType);
            pkgParamRefs.Add(new SsisStudioParamRefDto(
                Name: p.ObjectName,
                DataTypeName: dt.ToFriendlyName(),
                SsisType: dt.ToSsisString(),
                Sensitive: p.Sensitive,
                PreviewValue: p.Sensitive ? null : p.Value));
        }

        return new SsisStudioPackageVariablesResult(
            package.ObjectName,
            package.ProtectionLevel.ToString(),
            scopeDtos,
            varDtos,
            sysDtos,
            projParamRefs,
            pkgParamRefs);
    }

    internal sealed record ScopeEntry(
        string Id,
        string RefId,
        string Name,
        string Kind,
        string Path,
        string? ParentScopeId,
        List<DtsxVariable> Variables);
}

internal sealed class GetProjectParamsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.getProjectParams";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioGetProjectParamsArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var (project, canonicalProjectDir, password, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        var paramsDoc = SsisStudioExpressionHelpers.LoadProjectParams(state, canonicalProjectDir, needsPassword, password);

        // Cache decrypted sensitive values into backend session memory (only if no newer write-only secret is staged)
        // so saving unchanged sensitive parameters preserves their values even across edits to other parameters.
        if (!locked)
        {
            foreach (var p in paramsDoc.Parameters)
            {
                if (p.Sensitive && !string.IsNullOrEmpty(p.Value) && p.RawEncryptedValueElement is null
                    && !state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", p.Name, out _))
                {
                    state.SetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", p.Name, p.Value);
                }
            }
        }

        var result = SsisStudioExpressionHelpers.BuildRedactedParamsResult(
            state, args.SolutionSessionId, args.ProjectKey, project, paramsDoc, needsPassword, locked);
        return Task.FromResult<object>(result);
    }
}

internal sealed class SaveProjectParamsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.saveProjectParams";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSaveProjectParamsArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        if (args.Parameters is null || args.Parameters.Count > SsisStudioLimits.MaxParamsPerProject)
            throw new RequestException("INVALID_PARAMS", $"Parameters count must be between 0 and {SsisStudioLimits.MaxParamsPerProject}.");

        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in args.Parameters)
        {
            SsisStudioLimits.RequireBounded(item.Name, "parameter.name", SsisStudioLimits.MaxNameChars);
            if (!seenNames.Add(item.Name.Trim()))
                throw new RequestException("INVALID_PARAMS", $"Duplicate project parameter name '{item.Name}'.");
            if (item.Description is not null && item.Description.Length > ExpressionHandlerLimits.MaxDescriptionChars)
                throw new RequestException("INVALID_PARAMS", "Parameter description exceeds maximum length.");
            if (item.Value is not null && item.Value.Length > ExpressionHandlerLimits.MaxDesignValueChars)
                throw new RequestException("INVALID_PARAMS", "Parameter value exceeds maximum length.");

            // SECURITY INVARIANT: Sensitive parameter edits MUST arrive via write-only ssisStudio.setSecret, never saveProjectParams.
            if (item.Sensitive && !string.IsNullOrEmpty(item.Value))
                throw new RequestException("INVALID_PARAMS", "Sensitive parameter values must be updated via ssisStudio.setSecret.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        var (project, canonicalProjectDir, password, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        if (locked)
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project is locked. Unlock the project before saving Project.params.");

        var nextProtectionLevel = project.ProtectionLevel;
        if (!string.IsNullOrWhiteSpace(args.ProtectionLevel))
        {
            if (!SsisEnumParsing.TryParseProtectionLevel(args.ProtectionLevel, out nextProtectionLevel))
                throw new RequestException("INVALID_PARAMS", "Unsupported protection level.");
        }

        var nextNeedsPassword = SsisProjectInspector.RequiresPassword(nextProtectionLevel);
        if (nextNeedsPassword && string.IsNullOrEmpty(password))
            throw new RequestException("INVALID_PARAMS", "Unlock or supply a project password before switching to a password-encrypted protection level.");

        var existingDoc = SsisStudioExpressionHelpers.LoadProjectParams(state, canonicalProjectDir, needsPassword, password);
        var existingById = existingDoc.Parameters
            .Where(p => !string.IsNullOrWhiteSpace(p.Id))
            .ToDictionary(p => p.Id, StringComparer.OrdinalIgnoreCase);
        var existingByName = existingDoc.Parameters
            .ToDictionary(p => p.Name, StringComparer.OrdinalIgnoreCase);

        var updatedDoc = new ProjectParamsDocument();
        updatedDoc.UnknownElements.AddRange(existingDoc.UnknownElements);

        var keptNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in args.Parameters)
        {
            var trimmedName = item.Name.Trim();
            keptNames.Add(trimmedName);

            SsisProjectParameter? prev = null;
            if (!string.IsNullOrWhiteSpace(item.Id)) existingById.TryGetValue(item.Id, out prev);
            if (prev is null && !string.IsNullOrWhiteSpace(item.PreviousName)) existingByName.TryGetValue(item.PreviousName, out prev);
            if (prev is null) existingByName.TryGetValue(trimmedName, out prev);

            var param = new SsisProjectParameter
            {
                Id = !string.IsNullOrWhiteSpace(item.Id)
                    ? item.Id
                    : !string.IsNullOrWhiteSpace(prev?.Id)
                        ? prev.Id
                        : Guid.NewGuid().ToString("B").ToUpperInvariant(),
                Name = trimmedName,
                DataType = item.DataType,
                Sensitive = item.Sensitive,
                Required = item.Required,
                Description = item.Description ?? string.Empty,
                CreationName = prev?.CreationName ?? string.Empty,
            };
            if (prev is not null)
            {
                param.UnknownProperties.AddRange(prev.UnknownProperties);
            }

            if (item.Sensitive)
            {
                if (item.ClearSecret)
                {
                    state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", trimmedName);
                    if (!string.IsNullOrWhiteSpace(item.PreviousName))
                        state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", item.PreviousName);
                    param.Value = null;
                }
                else if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", trimmedName, out var staged))
                {
                    param.Value = staged;
                }
                else if (!string.IsNullOrWhiteSpace(item.PreviousName)
                    && state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", item.PreviousName, out var renamedSecret))
                {
                    state.SetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", trimmedName, renamedSecret);
                    state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", item.PreviousName);
                    param.Value = renamedSecret;
                }
                else if (prev is not null)
                {
                    // Preserve unchanged secret (plaintext in memory or raw encrypted element)
                    param.Value = prev.Value;
                    param.Salt = prev.Salt;
                    param.Iv = prev.Iv;
                    param.RawEncryptedValueElement = prev.RawEncryptedValueElement is not null
                        ? new System.Xml.Linq.XElement(prev.RawEncryptedValueElement)
                        : null;
                    if (!string.IsNullOrEmpty(prev.Value) && prev.RawEncryptedValueElement is null)
                    {
                        state.SetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", trimmedName, prev.Value);
                    }
                }
            }
            else
            {
                // Switched off Sensitive or non-sensitive param: scrub any stale secret slot.
                state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", trimmedName);
                param.Value = item.Value ?? string.Empty;
            }

            updatedDoc.Parameters.Add(param);
        }

        // Scrub deleted parameters' secrets from session memory.
        foreach (var old in existingDoc.Parameters)
        {
            if (old.Sensitive && !keptNames.Contains(old.Name))
            {
                state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", old.Name);
            }
        }

        var stripSensitive = nextProtectionLevel == SsisProtectionLevel.DontSaveSensitive;
        var paramsXml = ProjectParamsSerializer.Write(updatedDoc, stripSensitive: stripSensitive);

        if (nextNeedsPassword && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            paramsXml = provider.EncryptProjectParamsXml(paramsXml, password.AsSpan(), nextProtectionLevel);
        }

        var paramsPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Project.params");
        SsisStudioExpressionHelpers.WriteUtf8Atomic(paramsPath, paramsXml);

        if (nextProtectionLevel != project.ProtectionLevel)
        {
            project.ProtectionLevel = nextProtectionLevel;
            foreach (var config in project.Configurations)
            {
                config.ProtectionLevel = nextProtectionLevel;
            }
            var dtprojXml = SsisProjectSerializer.Write(project);
            if (nextNeedsPassword && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider dtprojProvider)
            {
                dtprojXml = dtprojProvider.EncryptDtprojXml(dtprojXml, password.AsSpan(), nextProtectionLevel);
            }
            SsisStudioExpressionHelpers.WriteUtf8Atomic(resolvedDtproj, dtprojXml);
        }

        var result = SsisStudioExpressionHelpers.BuildRedactedParamsResult(
            state, args.SolutionSessionId, args.ProjectKey, project, updatedDoc, nextNeedsPassword, locked: false);
        return Task.FromResult<object>(result);
    }
}

internal sealed class GetPackageVariablesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.getPackageVariables";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioGetPackageVariablesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
            SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectKey))
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        string? password = null;
        ProjectParamsDocument? projectParams = null;
        if (!string.IsNullOrWhiteSpace(args.ProjectPath) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            var (_, canonicalProjDir, projPassword, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);
            password = projPassword;
            if (!locked)
            {
                projectParams = SsisStudioExpressionHelpers.LoadProjectParams(state, canonicalProjDir, needsPassword, password);
            }
        }

        var package = SsisStudioExpressionHelpers.LoadPackage(state, canonicalRoot, resolvedPkg, password);
        var result = SsisStudioExpressionHelpers.BuildPackageVariablesResult(
            state, args.SolutionSessionId, args.ProjectKey, package, projectParams);
        return Task.FromResult<object>(result);
    }
}

internal sealed class SavePackageVariablesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.savePackageVariables";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSavePackageVariablesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
            SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectKey))
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        if (args.Variables is null || args.Variables.Count > ExpressionHandlerLimits.MaxVariablesPerPackage)
            throw new RequestException("INVALID_PARAMS", $"Variables count exceeds limit ({ExpressionHandlerLimits.MaxVariablesPerPackage}).");

        var seenScopedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in args.Variables)
        {
            SsisStudioLimits.RequireBounded(item.ScopeId, "variable.scopeId", SsisStudioLimits.MaxPathChars);
            SsisStudioLimits.RequireBounded(item.Namespace, "variable.namespace", SsisStudioLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(item.Name, "variable.name", SsisStudioLimits.MaxNameChars);
            if (item.Namespace.Equals("System", StringComparison.OrdinalIgnoreCase))
                throw new RequestException("INVALID_PARAMS", "System:: variables are read-only and cannot be modified.");
            if (item.Expression is not null && item.Expression.Length > ExpressionHandlerLimits.MaxExpressionChars)
                throw new RequestException("INVALID_PARAMS", $"Expression exceeds maximum length of {ExpressionHandlerLimits.MaxExpressionChars} characters.");
            if (item.Value is not null && item.Value.Length > ExpressionHandlerLimits.MaxDesignValueChars)
                throw new RequestException("INVALID_PARAMS", "Variable value exceeds maximum length.");
            if (item.Sensitive && !string.IsNullOrEmpty(item.Value))
                throw new RequestException("INVALID_PARAMS", "Sensitive variable values must be updated via ssisStudio.setSecret.");

            var dedupKey = $"{item.ScopeId}\0{item.Namespace}\0{item.Name.Trim()}";
            if (!seenScopedNames.Add(dedupKey))
                throw new RequestException("INVALID_PARAMS", $"Duplicate variable '{item.Namespace}::{item.Name}' in scope '{item.ScopeId}'.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        string? password = null;
        ProjectParamsDocument? projectParams = null;
        if (!string.IsNullOrWhiteSpace(args.ProjectPath) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            var (_, canonicalProjDir, projPassword, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);
            if (locked)
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project is locked. Unlock the project before saving variables.");
            password = projPassword;
            projectParams = SsisStudioExpressionHelpers.LoadProjectParams(state, canonicalProjDir, needsPassword, password);
        }

        var package = SsisStudioExpressionHelpers.LoadPackage(state, canonicalRoot, resolvedPkg, password);
        var scopes = SsisStudioExpressionHelpers.CollectScopes(package);
        var scopesById = scopes.ToDictionary(s => s.Id, StringComparer.OrdinalIgnoreCase);

        // Snapshot existing variables by DtsId and scoped key to preserve unknown attributes/elements & unchanged secrets.
        var existingByDtsId = new Dictionary<string, DtsxVariable>(StringComparer.OrdinalIgnoreCase);
        var existingByScopedName = new Dictionary<string, DtsxVariable>(StringComparer.OrdinalIgnoreCase);
        foreach (var scope in scopes)
        {
            foreach (var v in scope.Variables)
            {
                if (!string.IsNullOrWhiteSpace(v.DtsId)) existingByDtsId[v.DtsId] = v;
                existingByScopedName[$"{scope.Id}\0{v.Namespace}\0{v.ObjectName}"] = v;
            }
            scope.Variables.Clear();
        }

        var projectKey = args.ProjectKey ?? package.DtsId;
        foreach (var item in args.Variables)
        {
            if (!scopesById.TryGetValue(item.ScopeId, out var targetScope))
                throw new RequestException("INVALID_PARAMS", $"Scope '{item.ScopeId}' does not exist in package '{package.ObjectName}'.");

            DtsxVariable? prev = null;
            if (!string.IsNullOrWhiteSpace(item.DtsId)) existingByDtsId.TryGetValue(item.DtsId, out prev);
            if (prev is null) existingByScopedName.TryGetValue($"{item.ScopeId}\0{item.Namespace}\0{item.Name.Trim()}", out prev);

            var trimmedName = item.Name.Trim();
            var ns = string.IsNullOrWhiteSpace(item.Namespace) ? "User" : item.Namespace.Trim();
            var dtsId = !string.IsNullOrWhiteSpace(item.DtsId)
                ? item.DtsId
                : !string.IsNullOrWhiteSpace(prev?.DtsId)
                    ? prev.DtsId
                    : "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";

            var variable = new DtsxVariable
            {
                DtsId = dtsId,
                RefId = !string.IsNullOrWhiteSpace(prev?.RefId) ? prev.RefId : $"{targetScope.RefId}.Variables[{ns}::{trimmedName}]",
                ObjectName = trimmedName,
                Namespace = ns,
                CreationName = prev?.CreationName ?? string.Empty,
                DataType = item.DataType,
                ReadOnly = item.ReadOnly,
                RaiseChangedEvent = item.RaiseChangedEvent,
                EvaluateAsExpression = item.EvaluateAsExpression && !string.IsNullOrWhiteSpace(item.Expression),
                Expression = string.IsNullOrWhiteSpace(item.Expression) ? null : item.Expression,
                Sensitive = item.Sensitive,
            };

            if (prev is not null)
            {
                foreach (var kv in prev.UnknownAttributes) variable.UnknownAttributes[kv.Key] = kv.Value;
                variable.UnknownElements.AddRange(prev.UnknownElements);
            }

            if (item.Sensitive)
            {
                if (item.ClearSecret)
                {
                    if (!string.IsNullOrEmpty(projectKey))
                        state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName);
                    variable.Value = string.Empty;
                }
                else if (!string.IsNullOrEmpty(projectKey)
                    && state.TryGetSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName, out var staged))
                {
                    variable.Value = staged;
                }
                else if (prev is not null)
                {
                    variable.Value = prev.Value;
                    variable.Salt = prev.Salt;
                    variable.Iv = prev.Iv;
                    variable.RawEncryptedElement = prev.RawEncryptedElement is not null
                        ? new System.Xml.Linq.XElement(prev.RawEncryptedElement)
                        : null;
                }
            }
            else
            {
                if (!string.IsNullOrEmpty(projectKey))
                    state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName);
                variable.Value = item.Value ?? string.Empty;
            }

            targetScope.Variables.Add(variable);
        }

        var saveMode = package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
        var xml = DtsxSerializer.Write(package, saveMode);
        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel) && !string.IsNullOrEmpty(password))
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, password.AsSpan(), package.ProtectionLevel);
        }

        SsisStudioExpressionHelpers.WriteUtf8Atomic(resolvedPkg, xml);

        var result = SsisStudioExpressionHelpers.BuildPackageVariablesResult(
            state, args.SolutionSessionId, args.ProjectKey, package, projectParams);
        return Task.FromResult<object>(result);
    }
}

internal sealed class EvaluateExpressionHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.evaluateExpression";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioEvaluateExpressionArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.Expression, nameof(args.Expression), ExpressionHandlerLimits.MaxExpressionChars, allowEmpty: true);

        if (!string.IsNullOrWhiteSpace(args.RootPath))
            SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.PackagePath))
            SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
            SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.ProjectKey))
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        if (!string.IsNullOrWhiteSpace(args.ScopeId))
            SsisStudioLimits.RequireBounded(args.ScopeId, nameof(args.ScopeId), SsisStudioLimits.MaxPathChars);

        if (args.Overrides is not null)
        {
            if (args.Overrides.Count > ExpressionHandlerLimits.MaxOverrides)
                throw new RequestException("INVALID_PARAMS", $"Overrides exceed limit ({ExpressionHandlerLimits.MaxOverrides}).");
            foreach (var (k, v) in args.Overrides)
            {
                SsisStudioLimits.RequireBounded(k, "override.key", ExpressionHandlerLimits.MaxOverrideKeyChars);
                if (v.Value is not null && v.Value.Length > ExpressionHandlerLimits.MaxOverrideValueChars)
                    throw new RequestException("INVALID_PARAMS", "Override value exceeds maximum length.");
            }
        }

        string? password = null;
        ProjectParamsDocument? projectParams = null;
        DtsxPackage? package = null;
        IReadOnlyList<SsisStudioExpressionHelpers.ScopeEntry>? scopes = null;

        if (!string.IsNullOrWhiteSpace(args.RootPath))
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);

            if (!string.IsNullOrWhiteSpace(args.ProjectPath) && !string.IsNullOrWhiteSpace(args.ProjectKey))
            {
                var (_, canonicalProjDir, projPassword, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
                    state, args.SolutionSessionId, canonicalRoot, args.ProjectPath, args.ProjectKey);
                password = projPassword;
                if (!locked)
                {
                    projectParams = SsisStudioExpressionHelpers.LoadProjectParams(state, canonicalProjDir, needsPassword, password);
                }
            }

            if (!string.IsNullOrWhiteSpace(args.PackagePath))
            {
                var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
                if (File.Exists(resolvedPkg))
                {
                    package = SsisStudioExpressionHelpers.LoadPackage(state, canonicalRoot, resolvedPkg, password);
                    scopes = SsisStudioExpressionHelpers.CollectScopes(package);
                }
            }
        }

        var ctx = SsisStudioExpressionHelpers.BuildEvaluationContext(package, projectParams, args.ScopeId, scopes, args.Overrides);
        var eval = SsisExpressionEngine.Evaluate(args.Expression, ctx, SsisExpressionLimits.Default);

        var tokenDtos = eval.Tokens
            .Where(t => t.Kind != SsisExpressionTokenKind.EndOfFile)
            .Select(t => new SsisStudioExprTokenDto(t.Kind.ToString(), t.Start, t.Length))
            .ToList();

        var diagDtos = eval.Diagnostics
            .Select(d => new SsisStudioExprDiagnosticDto(d.Code, d.Severity.ToString().ToLowerInvariant(), d.Message, d.Start, d.Length))
            .ToList();

        var refDtos = new List<SsisStudioExprRefDto>();
        var seenRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var r in eval.References)
        {
            if (!seenRefs.Add(r.Token)) continue;
            var found = ctx.TryResolve(r.Namespace, r.Name, r.IsColumn, out var binding) && binding is not null;
            refDtos.Add(new SsisStudioExprRefDto(
                Token: r.Token,
                Namespace: r.Namespace,
                Name: r.Name,
                IsColumn: r.IsColumn,
                DataType: found ? binding!.Value.DataType.ToSsisString() : "DT_UNKNOWN",
                Sensitive: found && binding!.Sensitive,
                ResolvedValue: found
                    ? (binding!.Sensitive && !binding.IsOverride ? "[SENSITIVE]" : binding.Value.FormatDisplay())
                    : null,
                IsOverride: found && binding!.IsOverride));
        }

        var result = new SsisStudioEvaluateExpressionResult(
            Valid: eval.Valid,
            ResultType: eval.ResultType.ToSsisString(),
            ResultValue: eval.Valid && eval.Value is SsisValue val ? (val.IsNull ? null : val.FormatDisplay()) : null,
            IsNull: eval.Valid && eval.Value is SsisValue v2 && v2.IsNull,
            Tokens: tokenDtos,
            Diagnostics: diagDtos,
            ReferencedVariables: refDtos);

        return Task.FromResult<object>(result);
    }
}
