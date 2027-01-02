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
    public const int MaxParentScopes = 128;
    public const int MaxDescriptionChars = 4_096;
    public const int MaxOverrides = 128;
    public const int MaxOverrideKeyChars = 260;
    public const int MaxOverrideValueChars = 65_536;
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

    /// <summary>The project parameters for reading only: none where the file is encrypted and cannot be decrypted.</summary>
    public static ProjectParamsDocument LoadProjectParams(SsisStudioWorkspaceState state, string canonicalProjectDir, bool needsPassword, string? password) =>
        TryLoadProjectParams(state, canonicalProjectDir, needsPassword, password) ?? new ProjectParamsDocument();

    /// <summary>The project parameters for a save, which replaces the whole file: throws where they cannot be read.</summary>
    public static ProjectParamsDocument LoadProjectParamsForEditing(SsisStudioWorkspaceState state, string canonicalProjectDir, bool needsPassword, string? password) =>
        TryLoadProjectParams(state, canonicalProjectDir, needsPassword, password) ?? throw SsisCiphertext.Unreadable("Project.params");

    /// <summary>Null where the file is encrypted as a whole and was not decrypted. A missing file has no parameters.</summary>
    public static ProjectParamsDocument? TryLoadProjectParams(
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
        var wholeFile = SsisCiphertext.IsWholeFile(paramsXmlDoc.Root);

        if (hasEncrypted && needsPassword && !string.IsNullOrEmpty(password))
        {
            if (state.PasswordCrypto is SsisPasswordCryptoProvider provider)
            {
                var decryptedXml = provider.DecryptProjectParamsXml(paramsXml, password.AsSpan());
                return ProjectParamsSerializer.Parse(decryptedXml);
            }

            if (wholeFile)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password decryption provider does not support EncryptAllWithPassword Project.params.");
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
                p.Algorithm = null;
                p.UnknownValueAttributes.Clear();
            }
            return parsed;
        }

        return wholeFile ? null : ProjectParamsSerializer.Parse(paramsXml);
    }

    public static SsisStudioProjectParamsResult BuildRedactedParamsResult(
        SsisStudioWorkspaceState state,
        string sessionId,
        string projectKey,
        SsisProject project,
        ProjectParamsDocument paramsDoc,
        bool needsPassword,
        bool locked,
        bool unreadable = false)
    {
        var list = new List<SsisStudioProjectParamDto>(paramsDoc.Parameters.Count);
        foreach (var param in paramsDoc.Parameters.Take(SsisStudioLimits.MaxParamsPerProject))
        {
            var dt = SsisDataType.FromProjectParamTypeCode(param.DataType);
            var hasStagedSecret = param.Sensitive
                && state.HasSecret(sessionId, projectKey, "projectParam", "Project.params", param.Name);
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
            list,
            unreadable);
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
        else
        {
            SsisCiphertext.RequireReadable(pkgDoc, Path.GetFileName(resolvedPkgPath));
        }
        return DtsxSerializer.Parse(pkgXml);
    }

    public static void WriteUtf8Atomic(string path, string content) =>
        SsisAtomicFile.WriteUtf8Atomic(path, content);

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
            Variables: package.Variables,
            DtsId: package.DtsId));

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

        scopes.Add(new ScopeEntry(id, exec.RefId, exec.ObjectName, kind, path, parentId, exec.Variables, exec.DtsId));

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
        scopes.Add(new ScopeEntry(id, handler.RefId, handler.EventName, "eventHandler", path, parentId, handler.Variables, handler.DtsId));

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
        Dictionary<string, SsisStudioExpressionOverrideDto>? overrides,
        IReadOnlyList<string>? parentScopeIds = null,
        IReadOnlyList<string>? removedVariables = null)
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
                else
                {
                    ctx.AddBinding(DesignValueBinding("$Project", p.Name, dt, p.Value ?? string.Empty));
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
                else
                {
                    ctx.AddBinding(DesignValueBinding("$Package", p.ObjectName, dt, p.Value ?? string.Empty));
                }
            }
        }

        // 4. Scoped User:: variables along the ancestor chain (root -> current scope so inner scopes shadow outer ones)
        var expressions = new Dictionary<string, VariableExpression>(StringComparer.OrdinalIgnoreCase);
        if (scopes is not null && scopes.Count > 0)
        {
            var removed = (removedVariables ?? []).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var v in ResolveScopeChain(scopes, scopeId, parentScopeIds).SelectMany(scope => scope.Variables))
            {
                var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace;
                if (removed.Contains($"{ns}::{v.ObjectName}")) continue;
                var dt = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
                if (v.Sensitive)
                {
                    expressions.Remove($"{ns}::{v.ObjectName}");
                    ctx.AddBinding(new SsisExpressionVariableBinding(ns, v.ObjectName, SsisValue.Null(dt), Sensitive: true));
                }
                else
                {
                    BindVariable(ctx, expressions, ns, v.ObjectName, dt, v.Value, v.EvaluateAsExpression ? v.Expression : null);
                }
            }
        }

        // Overrides come before the expressions of the variables, so that those are evaluated with them.
        ApplyOverrides(ctx, overrides, expressions);
        EvaluateVariableExpressions(ctx, expressions);
        return ctx;
    }

    private sealed record VariableExpression(string Namespace, string Name, SsisExpressionParseResult Parsed);

    /// <summary>
    /// The one way a variable gets its value, saved or not: its design value now, and that of its expression once all variables
    /// are known. Like in SSIS, that value has the type the expression gives, not the one the variable was declared with.
    /// </summary>
    private static void BindVariable(
        SsisExpressionEvaluationContext ctx,
        Dictionary<string, VariableExpression> expressions,
        string ns,
        string name,
        SsisDataType type,
        string? value,
        string? expression)
    {
        ctx.AddBinding(DesignValueBinding(ns, name, type, value));
        if (string.IsNullOrWhiteSpace(expression)) expressions.Remove($"{ns}::{name}");
        else expressions[$"{ns}::{name}"] = new VariableExpression(ns, name, SsisExpressionEngine.Parse(expression));
    }

    private static SsisExpressionVariableBinding DesignValueBinding(string ns, string name, SsisDataType type, string? value) =>
        SsisValue.TryParseDesignValue(value, type, out var parsed)
            ? new SsisExpressionVariableBinding(ns, name, parsed)
            : new SsisExpressionVariableBinding(ns, name, SsisValue.Null(type), InvalidDesignValueError: $"Design value '{value}' is not valid for {type.ToSsisString()}.", InvalidDesignValue: value);

    /// <summary>Evaluates each expression after those it names. Only variables that name each other need more than one pass, and get no more than three.</summary>
    private static void EvaluateVariableExpressions(SsisExpressionEvaluationContext ctx, Dictionary<string, VariableExpression> expressions)
    {
        var ordered = new List<VariableExpression>(expressions.Count);
        var visited = new Dictionary<VariableExpression, bool>(ReferenceEqualityComparer.Instance);
        var circular = false;
        foreach (var expression in expressions.Values) Visit(expression);

        for (var pass = 0; pass < (circular ? 3 : 1); pass++)
        {
            foreach (var item in ordered)
            {
                var eval = SsisExpressionEngine.EvaluateParsed(item.Parsed, ctx, SsisExpressionLimits.Default);
                if (eval.Valid && eval.Value is SsisValue computed)
                    ctx.AddBinding(new SsisExpressionVariableBinding(item.Namespace, item.Name, computed));
            }
        }

        // Not recursive: a package may have any number of variables that each name the next one.
        void Visit(VariableExpression first)
        {
            if (visited.ContainsKey(first)) return;
            visited[first] = false;
            var open = new Stack<(VariableExpression Item, int Next)>([(first, 0)]);
            while (open.TryPop(out var top))
            {
                var (item, next) = top;
                if (next == item.Parsed.References.Count)
                {
                    visited[item] = true;
                    ordered.Add(item);
                    continue;
                }
                open.Push((item, next + 1));
                if (Named(item.Parsed.References[next]) is not { } named) continue;
                if (visited.TryAdd(named, false)) open.Push((named, 0));
                else circular |= !visited[named];
            }
        }

        // Where a reference leaves the namespace out, the context knows which variable it means.
        VariableExpression? Named(SsisExpressionReference reference) =>
            !reference.IsColumn && ctx.TryResolve(reference.Namespace, reference.Name, isColumn: false, out var binding) && binding is not null
                ? expressions.GetValueOrDefault($"{binding.Namespace}::{binding.Name}")
                : null;
    }

    private static List<ScopeEntry> ResolveScopeChain(IReadOnlyList<ScopeEntry> scopes, string? scopeId, IReadOnlyList<string>? parentScopeIds)
    {
        if (scopes.Count == 0) return [];

        if (string.IsNullOrWhiteSpace(scopeId))
        {
            // Default to package root scope only so sibling container/data-flow variables never leak.
            return [scopes[0]];
        }

        var byId = scopes.ToDictionary(s => s.Id, StringComparer.OrdinalIgnoreCase);
        ScopeEntry Find(string id) => byId.TryGetValue(id, out var found)
            ? found
            : throw new RequestException("INVALID_PARAMS", $"Scope '{id}' does not exist in package.");
        var current = Find(scopeId);

        // An item moved in the open package stands in other scopes than the saved one says; always within the package.
        if (parentScopeIds is not null)
            return parentScopeIds.Reverse().Select(Find).Append(current).Prepend(scopes[0]).Distinct().ToList();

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

    private static void ApplyOverrides(SsisExpressionEvaluationContext ctx, Dictionary<string, SsisStudioExpressionOverrideDto>? overrides, Dictionary<string, VariableExpression> expressions)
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

            if (!isColumn && !entry.Sensitive && !string.IsNullOrWhiteSpace(entry.Expression))
            {
                BindVariable(ctx, expressions, ns, name, dt, entry.Value, entry.Expression);
                continue;
            }

            if (!isColumn) expressions.Remove($"{ns}::{name}");
            if (entry.Sensitive)
            {
                // Not a test value: an unsaved sensitive variable is masked like a saved one, also where it took the name of another.
                ctx.AddBinding(new SsisExpressionVariableBinding(ns, name, SsisValue.Null(dt), Sensitive: true, IsColumn: isColumn));
                continue;
            }
            ctx.AddBinding(DesignValueBinding(ns, name, dt, entry.IsNull ? null : entry.Value) with { IsOverride = true, IsColumn = isColumn });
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
        var scopeDtos = scopes.Select(s => new SsisStudioScopeDto(s.Id, s.Name, s.Kind, s.Path, s.ParentScopeId, string.IsNullOrWhiteSpace(s.DtsId) ? null : s.DtsId)).ToList();

        var varDtos = new List<SsisStudioVariableDto>();
        foreach (var scope in scopes)
        {
            // One for all variables of the scope: making it evaluates every expression in it.
            SsisExpressionEvaluationContext? scopeCtx = null;
            foreach (var v in scope.Variables)
            {
                if (varDtos.Count >= ExpressionHandlerLimits.MaxVariablesPerPackage) break;
                var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace;
                var dt = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
                var hasStagedSecret = v.Sensitive
                    && !string.IsNullOrEmpty(projectKey)
                    && state.HasSecret(sessionId, projectKey, "variable", scope.Id, v.ObjectName);
                var hasValue = !string.IsNullOrEmpty(v.Value) || v.RawEncryptedElement is not null || hasStagedSecret;

                string? evaluatedPreview = null;
                string? evalError = null;
                if (v.EvaluateAsExpression && !string.IsNullOrWhiteSpace(v.Expression))
                {
                    scopeCtx ??= BuildEvaluationContext(package, projectParams, scope.Id, scopes, overrides: null);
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
                    var valueError = SsisDesignValidation.ValidateDesignValue(v.Value, dt);
                    if (valueError is not null)
                    {
                        evaluatedPreview = null;
                        evalError = valueError;
                    }
                    else
                    {
                        evaluatedPreview = dt.IsBoolean && SsisValue.TryParseDesignValue(v.Value, dt, out var boolean)
                            ? boolean.FormatDisplay()
                            : v.Value;
                    }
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

    /// <summary>
    /// Finds what each row of a save was in the file: by id, then by the names given, in that order. Nothing stored is given to two rows,
    /// so a new row that takes the name of one renamed in the same save stays new. Stored items that share an id are told apart by the
    /// first name a row gives, what the file calls it; a row that fits none of them is new, as a guess could hand it another one's secret.
    /// </summary>
    internal static TStored?[] MatchStored<TRow, TStored>(
        IReadOnlyList<TRow> rows,
        IReadOnlyList<TStored> stored,
        Func<TRow, string?> rowId,
        Func<TStored, string?> storedId,
        Func<TStored, string> storedName,
        params Func<TRow, string?>[] rowNames) where TStored : class
    {
        var matches = new TStored?[rows.Count];
        var taken = new HashSet<TStored>(ReferenceEqualityComparer.Instance);
        var unknown = new HashSet<int>();
        var byId = stored.Where(s => !string.IsNullOrWhiteSpace(storedId(s))).ToLookup(s => storedId(s)!, StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < rows.Count; i++)
        {
            if (rowId(rows[i]) is not { } id || string.IsNullOrWhiteSpace(id)) continue;
            var sharing = byId[id].ToList();
            if (sharing.Count > 1)
            {
                var known = rowNames.Select(name => name(rows[i])).FirstOrDefault(name => !string.IsNullOrWhiteSpace(name));
                sharing = sharing.Where(s => !taken.Contains(s) && storedName(s).Equals(known, StringComparison.OrdinalIgnoreCase)).ToList();
                if (sharing.Count == 0) unknown.Add(i);
            }
            if (sharing.FirstOrDefault() is { } hit && taken.Add(hit)) matches[i] = hit;
        }

        var byName = new Dictionary<string, TStored>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in stored) byName.TryAdd(storedName(s), s);
        foreach (var name in rowNames)
        {
            for (var i = 0; i < rows.Count; i++)
            {
                if (matches[i] is null && !unknown.Contains(i) && name(rows[i]) is { } key && byName.TryGetValue(key, out var hit) && taken.Add(hit)) matches[i] = hit;
            }
        }
        return matches;
    }

    /// <summary>The first of these ids that is there and free, or else a new one, so that no two items are written with one id.</summary>
    internal static string ClaimId(HashSet<string> written, string? rowId, string? storedId)
    {
        var id = !string.IsNullOrWhiteSpace(rowId) ? rowId : storedId;
        if (string.IsNullOrWhiteSpace(id) || !written.Add(id))
        {
            id = Guid.NewGuid().ToString("B").ToUpperInvariant();
            written.Add(id);
        }
        return id;
    }

    internal sealed record StoredVariable(string ScopeId, DtsxVariable Variable);

    internal sealed record ScopeEntry(
        string Id,
        string RefId,
        string Name,
        string Kind,
        string Path,
        string? ParentScopeId,
        List<DtsxVariable> Variables,
        string? DtsId);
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

        var readable = SsisStudioExpressionHelpers.TryLoadProjectParams(state, canonicalProjectDir, needsPassword, password);
        var paramsDoc = readable ?? new ProjectParamsDocument();

        // Cache decrypted sensitive values into backend session memory (only if no newer write-only secret is staged)
        // so saving unchanged sensitive parameters preserves their values even across edits to other parameters.
        if (!locked)
        {
            foreach (var p in paramsDoc.Parameters)
            {
                if (p.Sensitive && !string.IsNullOrEmpty(p.Value) && !p.IsCiphertext
                    && !state.HasSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", p.Name))
                {
                    state.SetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", p.Name, p.Value);
                }
            }
        }

        var result = SsisStudioExpressionHelpers.BuildRedactedParamsResult(
            state, args.SolutionSessionId, args.ProjectKey, project, paramsDoc, needsPassword, locked, unreadable: readable is null && !locked);
        return Task.FromResult<object>(result);
    }
}

/// <summary>A save refused for one row, which the error's details name so that the editor can mark it. Never holds the value.</summary>
internal static class RowRefusal
{
    public static RequestException Name(int row, string label, string problem) => Refuse(row, ErrorDetailsLimits.NameField, label, problem);
    public static RequestException Value(int row, string label, string problem) => Refuse(row, ErrorDetailsLimits.ValueField, label, problem);

    private static RequestException Refuse(int row, string field, string label, string problem) =>
        new("INVALID_PARAMS", $"Row {row} ('{label}'): {problem}", new(null, null, null, null, Row: row, Field: field));
}

internal sealed class SaveProjectParamsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.saveProjectParams";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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
        for (var i = 0; i < args.Parameters.Count; i++)
        {
            var item = args.Parameters[i];
            var rowNum = i + 1;
            SsisStudioLimits.RequireBounded(item.Name, "parameter.name", SsisStudioLimits.MaxNameChars);
            if (!SsisDataType.IsValidProjectParamTypeCode(item.DataType))
                throw new RequestException("INVALID_PARAMS", $"Row {rowNum}: Unsupported project parameter dataType code {item.DataType}.");
            var trimmedName = item.Name.Trim();
            if (SsisDesignValidation.ValidateName(trimmedName, "Parameter name") is { } nameError)
                throw RowRefusal.Name(rowNum, $"$Project::{trimmedName}", nameError);
            if (!seenNames.Add(trimmedName))
                throw RowRefusal.Name(rowNum, $"$Project::{trimmedName}", $"Duplicate project parameter name '{trimmedName}'.");
            if (item.Description is not null && item.Description.Length > ExpressionHandlerLimits.MaxDescriptionChars)
                throw new RequestException("INVALID_PARAMS", "Parameter description exceeds maximum length.");
            if (item.Value is not null && item.Value.Length > ExpressionHandlerLimits.MaxDesignValueChars)
                throw new RequestException("INVALID_PARAMS", "Parameter value exceeds maximum length.");

            // SECURITY INVARIANT: Sensitive parameter edits MUST arrive via write-only ssisStudio.setSecret, never saveProjectParams.
            if (item.Sensitive && !string.IsNullOrEmpty(item.Value))
                throw new RequestException("INVALID_PARAMS", "Sensitive parameter values must be updated via ssisStudio.setSecret.");

            if (!item.Sensitive
                && SsisDesignValidation.ValidateDesignValue(item.Value, SsisDataType.FromProjectParamTypeCode(item.DataType)) is { } valueError)
                throw RowRefusal.Value(rowNum, $"$Project::{trimmedName}", valueError);
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        var preProjectDir = SsisPathGuard.CanonicalizeRoot(Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved."));
        var paramsPath = SsisPathGuard.ResolveContainedPath(preProjectDir, "Project.params");

        var mayCascade = !string.IsNullOrWhiteSpace(args.ProtectionLevel);
        var (fileLock, project, canonicalProjectDir, password, needsPassword, locked) =
            await SsisProjectProtectionCascade.AcquireProjectWriteLocksAsync(
                state,
                args.SolutionSessionId,
                args.RootPath,
                args.ProjectPath,
                args.ProjectKey,
                resolvedDtproj,
                preProjectDir,
                paramsPath: paramsPath,
                includeMembers: mayCascade,
                token).ConfigureAwait(false);
        try
        {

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
        if (nextNeedsPassword && state.PasswordCrypto is not SsisPasswordCryptoProvider)
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password encryption provider is unavailable; refusing to write unencrypted Project.params.");

        var isUserKeyMode = nextProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;
        if (isUserKeyMode && nextProtectionLevel != project.ProtectionLevel)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"Protection level '{nextProtectionLevel}' requires DPAPI UserKey encryption, which is not supported for writing sensitive project parameters. Switch to EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        if (nextProtectionLevel != project.ProtectionLevel) SsisProjectProtectionCascade.RequireReadableManifest(project, resolvedDtproj);
        var existingDoc = SsisStudioExpressionHelpers.LoadProjectParamsForEditing(state, canonicalProjectDir, needsPassword, password);
        var stored = SsisStudioExpressionHelpers.MatchStored(
            args.Parameters, existingDoc.Parameters, p => p.Id, p => p.Id, p => p.Name, p => p.PreviousName, p => p.Name.Trim());

        var updatedDoc = new ProjectParamsDocument();
        updatedDoc.UnknownElements.AddRange(existingDoc.UnknownElements);

        var formerNames = args.Parameters.Select(p => p.PreviousName).Where(p => !string.IsNullOrWhiteSpace(p)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        string? SlotOf(string name) => state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", name, out var secret) ? secret : null;

        // A secret is kept under a name, which until this save is done can be that of another parameter of the file, renamed or deleted by it,
        // or the one under which the secret of a parameter was set before its last rename.
        string? SecretOf(SsisStudioProjectParamWriteDto item, SsisProjectParameter? prev)
        {
            var name = item.Name.Trim();
            var former = string.IsNullOrWhiteSpace(item.PreviousName) ? null : item.PreviousName;
            // A former name that is not the one in the file is where a new value was put before the last rename.
            if (former is not null && !former.Equals(prev?.Name, StringComparison.OrdinalIgnoreCase) && SlotOf(former) is { } staged) return staged;
            var anothers = existingDoc.Parameters.Any(p => !ReferenceEquals(p, prev) && p.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
                || (!name.Equals(former, StringComparison.OrdinalIgnoreCase) && formerNames.Contains(name));
            return (anothers ? null : SlotOf(name)) ?? (former is null ? null : SlotOf(former));
        }

        // A kept or newly set secret has to fit the type too. Checked before anything is changed.
        foreach (var (index, item) in args.Parameters.Index())
        {
            if (!item.Sensitive || item.ClearSecret) continue;
            var prev = stored[index];
            var secret = SecretOf(item, prev) ?? (prev is { IsCiphertext: false } ? prev.Value : null);
            if (!string.IsNullOrEmpty(secret)
                && SsisDesignValidation.ValidateDesignValue(secret, SsisDataType.FromProjectParamTypeCode(item.DataType)) is { } secretError)
                throw RowRefusal.Value(index + 1, $"$Project::{item.Name.Trim()}", secretError);
        }

        var writtenIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (index, item) in args.Parameters.Index())
        {
            var trimmedName = item.Name.Trim();
            var prev = stored[index];
            var param = new SsisProjectParameter
            {
                Id = SsisStudioExpressionHelpers.ClaimId(writtenIds, item.Id, prev?.Id),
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
                    param.Value = null;
                }
                else if (SecretOf(item, prev) is { } secret)
                {
                    param.Value = secret;
                }
                else if (prev is not null)
                {
                    // Preserve unchanged secret (plaintext in memory or raw encrypted element)
                    param.Value = prev.Value;
                    param.Salt = prev.Salt;
                    param.Iv = prev.Iv;
                    param.Algorithm = prev.Algorithm;
                    foreach (var kv in prev.UnknownValueAttributes)
                        param.UnknownValueAttributes[kv.Key] = kv.Value;
                    param.RawEncryptedValueElement = prev.RawEncryptedValueElement is not null
                        ? new System.Xml.Linq.XElement(prev.RawEncryptedValueElement)
                        : null;
                }
            }
            else
            {
                param.Value = item.Value ?? string.Empty;
            }

            updatedDoc.Parameters.Add(param);
        }

        var hasUnencryptedSensitiveParam = updatedDoc.Parameters.Any(p =>
            p.Sensitive && !string.IsNullOrEmpty(p.Value) && p.RawEncryptedValueElement is null);
        if (isUserKeyMode && hasUnencryptedSensitiveParam)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"Protection level '{nextProtectionLevel}' requires DPAPI UserKey encryption, which is not supported for writing sensitive project parameters. Switch to EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        var stripSensitive = nextProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage;
        var paramsXml = ProjectParamsSerializer.Write(updatedDoc, stripSensitive: stripSensitive);

        if (nextNeedsPassword)
        {
            if (string.IsNullOrEmpty(password))
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project password is required to encrypt Project.params.");
            if (state.PasswordCrypto is not SsisPasswordCryptoProvider provider)
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password encryption provider is unavailable; refusing to write unencrypted Project.params.");
            paramsXml = provider.EncryptProjectParamsXml(paramsXml, password.AsSpan(), nextProtectionLevel);
        }

        var protectionChanged = nextProtectionLevel != project.ProtectionLevel;
        var preparedMemberWrites = new List<(string Path, string Xml)>();
        string? preparedDtprojXml = null;

        if (protectionChanged)
        {
            // H-36: Validate and prepare ALL project member files (.dtsx + .conmgr + .dtproj) BEFORE writing
            // anything to disk so an unreadable or UserKey-encrypted member never leaves the project half-migrated.
            var cascade = SsisProjectProtectionCascade.PrepareMemberProtectionWrites(
                state,
                project,
                canonicalProjectDir,
                nextProtectionLevel,
                readPassword: password,
                writePassword: password);
            preparedMemberWrites.AddRange(cascade.Writes);

            project.ProtectionLevel = nextProtectionLevel;
            foreach (var config in project.Configurations)
            {
                config.ProtectionLevel = nextProtectionLevel;
            }
            preparedDtprojXml = SsisProjectSerializer.Write(project);
            if (nextNeedsPassword)
            {
                if (string.IsNullOrEmpty(password))
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project password is required to encrypt .dtproj.");
                if (state.PasswordCrypto is not SsisPasswordCryptoProvider dtprojProvider)
                    throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password encryption provider is unavailable; refusing to write unencrypted .dtproj.");
                preparedDtprojXml = dtprojProvider.EncryptDtprojXml(preparedDtprojXml, password.AsSpan(), nextProtectionLevel);
            }
        }

        var writePlan = new List<(string Path, string Xml)>(preparedMemberWrites.Count + 2)
        {
            (paramsPath, paramsXml),
        };
        writePlan.AddRange(preparedMemberWrites);
        if (preparedDtprojXml is not null)
        {
            writePlan.Add((resolvedDtproj, preparedDtprojXml));
        }

        SsisProjectProtectionCascade.ExecuteAtomicWritePlan(writePlan);

        // Only now, so that a save that failed can be repeated: each secret moves to its parameter's name, and those of no parameter are scrubbed.
        foreach (var name in existingDoc.Parameters.Select(p => p.Name).Concat(args.Parameters.SelectMany(p => new[] { p.Name.Trim(), p.PreviousName })))
        {
            if (!string.IsNullOrWhiteSpace(name)) state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", name);
        }
        foreach (var param in updatedDoc.Parameters.Where(p => p.Sensitive && !string.IsNullOrEmpty(p.Value) && !p.IsCiphertext))
        {
            state.SetSecret(args.SolutionSessionId, args.ProjectKey, "projectParam", "Project.params", param.Name, param.Value!);
        }

        // The answer says what a reload would: a value neither written nor kept above, such as ciphertext, is gone.
        if (stripSensitive) updatedDoc.StripSensitive();
        var result = SsisStudioExpressionHelpers.BuildRedactedParamsResult(
            state, args.SolutionSessionId, args.ProjectKey, project, updatedDoc, nextNeedsPassword, locked: false);
        return result;
        }
        finally
        {
            fileLock.Dispose();
        }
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

        var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
        var package = SsisStudioExpressionHelpers.LoadPackage(state, canonicalRoot, resolvedPkg, password);
        var result = SsisStudioExpressionHelpers.BuildPackageVariablesResult(
            state, args.SolutionSessionId, args.ProjectKey, package, projectParams);
        return Task.FromResult<object>(result with { FileSha256 = fileSha256 });
    }
}

internal sealed class SavePackageVariablesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.savePackageVariables";

    private static bool IsDrivenByExpression(SsisStudioVariableWriteDto item) => item.EvaluateAsExpression && !string.IsNullOrWhiteSpace(item.Expression);

    private static bool IsSystem(string? ns) => string.Equals(ns?.Trim(), "System", StringComparison.OrdinalIgnoreCase);

    private static void SetPropagation(SsisStudioExpressionHelpers.ScopeEntry scope, SsisStudioVariableWriteDto item)
    {
        var stored = scope.Variables.Where(v => IsSystem(v.Namespace) && v.ObjectName == "Propagate").ToList();
        if (scope.Kind != "eventHandler" || stored.Count != 1 || item.Name != "Propagate"
            || item.Previous is not null || !string.Equals(item.DtsId ?? "", stored[0].DtsId, StringComparison.OrdinalIgnoreCase)
            || stored[0].DataType != 11 || item.DataType != 11 || item.Value is not ("True" or "False")
            || stored[0].ReadOnly || stored[0].Sensitive || stored[0].EvaluateAsExpression
            || item.Sensitive || item.ClearSecret || item.ReadOnly || item.EvaluateAsExpression
            || !string.IsNullOrEmpty(item.Expression) || item.RaiseChangedEvent != stored[0].RaiseChangedEvent)
            throw new RequestException("INVALID_PARAMS", "Only the Boolean value of an event handler's System::Propagate can be changed.");

        // SSIS writes VARIANT_BOOL as -1 or 0. Keep the handler's own variable and metadata.
        stored[0].Value = item.Value == "True" ? "-1" : "0";
    }

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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
        for (var i = 0; i < args.Variables.Count; i++)
        {
            var item = args.Variables[i];
            var rowNum = i + 1;
            SsisStudioLimits.RequireBounded(item.ScopeId, "variable.scopeId", SsisStudioLimits.MaxPathChars);
            SsisStudioLimits.RequireBounded(item.Namespace, "variable.namespace", SsisStudioLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(item.Name, "variable.name", SsisStudioLimits.MaxNameChars);
            if (item.Previous is { } previous)
            {
                SsisStudioLimits.RequireBounded(previous.ScopeId, "variable.previous.scopeId", SsisStudioLimits.MaxPathChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(previous.Namespace, "variable.previous.namespace", SsisStudioLimits.MaxNameChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(previous.Name, "variable.previous.name", SsisStudioLimits.MaxNameChars, allowEmpty: true);
            }
            if (!SsisDataType.IsValidDtsxVariableTypeCode(item.DataType))
                throw new RequestException("INVALID_PARAMS", $"Row {rowNum}: Unsupported variable dataType code {item.DataType}.");
            var trimmedNs = item.Namespace.Trim();
            var trimmedName = item.Name.Trim();
            if (IsSystem(item.Previous?.Namespace) || (IsSystem(trimmedNs) && trimmedName != "Propagate"))
                throw new RequestException("INVALID_PARAMS", "System:: variables are read-only and cannot be modified.");
            if (SsisDesignValidation.ValidateName(trimmedName, "Variable name") is { } nameError)
                throw RowRefusal.Name(rowNum, $"{trimmedNs}::{trimmedName}", nameError);
            if (item.Expression is not null && item.Expression.Length > ExpressionHandlerLimits.MaxExpressionChars)
                throw new RequestException("INVALID_PARAMS", $"Expression exceeds maximum length of {ExpressionHandlerLimits.MaxExpressionChars} characters.");
            if (item.Value is not null && item.Value.Length > ExpressionHandlerLimits.MaxDesignValueChars)
                throw new RequestException("INVALID_PARAMS", "Variable value exceeds maximum length.");
            if (item.Sensitive && !string.IsNullOrEmpty(item.Value))
                throw new RequestException("INVALID_PARAMS", "Sensitive variable values must be updated via ssisStudio.setSecret.");

            if (!item.Sensitive && !IsDrivenByExpression(item)
                && SsisDesignValidation.ValidateDesignValue(item.Value, SsisDataType.FromDtsxVariableTypeCode(item.DataType)) is { } valueError)
                throw RowRefusal.Value(rowNum, $"{trimmedNs}::{trimmedName}", valueError);

            var dedupKey = $"{item.ScopeId}\0{trimmedNs}\0{trimmedName}";
            if (!seenScopedNames.Add(dedupKey))
                throw RowRefusal.Name(rowNum, $"{trimmedNs}::{trimmedName}", $"Duplicate variable '{trimmedNs}::{trimmedName}' in scope '{item.ScopeId}'.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        string? resolvedDtproj = !string.IsNullOrWhiteSpace(args.ProjectPath)
            ? SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath)
            : null;
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, resolvedDtproj], token).ConfigureAwait(false);
        PackageFileGuard.RequireUnchanged(resolvedPkg, args.BaseSha256);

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

        // Fail closed BEFORE mutating session secrets if package encryption is required and unavailable.
        var pkgRequiresPassword = SsisProjectInspector.RequiresPassword(package.ProtectionLevel);
        if (pkgRequiresPassword)
        {
            if (string.IsNullOrEmpty(password))
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Package requires password encryption. Unlock the project before saving variables.");
            if (!state.PasswordCrypto.IsImplemented)
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password encryption provider is unavailable; refusing to write unencrypted package.");
        }

        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var scopes = SsisStudioExpressionHelpers.CollectScopes(package);
        var scopesById = scopes.ToDictionary(s => s.Id, StringComparer.OrdinalIgnoreCase);

        // Snapshot existing variables to preserve unknown attributes/elements,
        // track old sensitive slots for scrubbing, and detect scope/namespace/name changes for RefId recomputation.
        var existing = new List<SsisStudioExpressionHelpers.StoredVariable>();
        var oldSensitiveSlots = new List<(string ScopeId, string ObjectName)>();
        var writtenIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var systemCount = 0;
        foreach (var scope in scopes)
        {
            foreach (var v in scope.Variables)
            {
                if (IsSystem(v.Namespace))
                {
                    systemCount++;
                    writtenIds.Add(v.DtsId);
                    continue;
                }
                existing.Add(new(scope.Id, v));
                if (v.Sensitive) oldSensitiveSlots.Add((scope.Id, v.ObjectName));
            }
        }

        // A replacement list built from a clipped snapshot would delete every unseen user row.
        // Propagate edits update retained rows in place and do not consume another slot.
        if (systemCount + Math.Max(existing.Count, args.Variables.Count(item => !IsSystem(item.Namespace))) > ExpressionHandlerLimits.MaxVariablesPerPackage)
            throw new RequestException("INVALID_PARAMS",
                $"Cannot save more than {ExpressionHandlerLimits.MaxVariablesPerPackage} variables per package, including stored system variables.");

        static string NamespaceOf(string? value) => string.IsNullOrWhiteSpace(value) ? "User" : value.Trim();
        static string KeyOf(string scopeId, string? ns, string name) => $"{scopeId}\0{NamespaceOf(ns)}\0{name}";
        var stored = SsisStudioExpressionHelpers.MatchStored(
            args.Variables, existing, v => IsSystem(v.Namespace) ? null : v.DtsId, s => s.Variable.DtsId,
            s => KeyOf(s.ScopeId, s.Variable.Namespace, s.Variable.ObjectName),
            v => v.Previous is { } previous ? KeyOf(previous.ScopeId, previous.Namespace, previous.Name) : null, v => KeyOf(v.ScopeId, v.Namespace, v.Name.Trim()));

        var projectKey = args.ProjectKey ?? package.DtsId;
        // The pane cannot change a namespace, so one the file already has is kept whatever it holds.
        var fileNamespaces = scopes.SelectMany(scope => scope.Variables).Select(v => v.Namespace.Trim()).ToHashSet(StringComparer.Ordinal);
        // Validate scopes, namespaces and resolved sensitive variable values BEFORE clearing scopes or mutating session secrets.
        for (var i = 0; i < args.Variables.Count; i++)
        {
            var item = args.Variables[i];
            if (!scopesById.TryGetValue(item.ScopeId, out var targetScope))
                throw new RequestException("INVALID_PARAMS", $"Scope '{item.ScopeId}' does not exist in package '{package.ObjectName}'.");
            var trimmedName = item.Name.Trim();
            var ns = NamespaceOf(item.Namespace);
            if (IsSystem(ns))
            {
                SetPropagation(targetScope, item);
                continue;
            }
            if (!fileNamespaces.Contains(ns) && SsisDesignValidation.ValidateNamespace(ns) is { } namespaceError)
                throw RowRefusal.Name(i + 1, $"{ns}::{trimmedName}", namespaceError);
            // Neither an empty sensitive slot nor a masked scalar is a serialized SSIS Object.
            if (item.Sensitive && item.DataType == 13 && stored[i]?.Variable is not { Sensitive: true, DataType: 13 })
                throw RowRefusal.Value(i + 1, $"{ns}::{trimmedName}", "A masked variable cannot change to Object. Add an Object variable instead.");
            if (!item.Sensitive || item.ClearSecret || IsDrivenByExpression(item))
                continue;

            var prevScopeId = stored[i]?.ScopeId;
            var prev = stored[i]?.Variable;
            string? resolvedSecret = null;
            if (!string.IsNullOrEmpty(projectKey)
                && state.TryGetSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName, out var staged))
                resolvedSecret = staged;
            else if (!string.IsNullOrEmpty(projectKey) && prev is not null && prevScopeId is not null
                && state.TryGetSecret(args.SolutionSessionId, projectKey, "variable", prevScopeId, prev.ObjectName, out var movedStaged))
                resolvedSecret = movedStaged;
            else if (prev is not null && !prev.IsCiphertext)
                resolvedSecret = prev.Value;

            if (!string.IsNullOrEmpty(resolvedSecret))
            {
                if (SsisDesignValidation.ValidateDesignValue(resolvedSecret, SsisDataType.FromDtsxVariableTypeCode(item.DataType)) is { } secretError)
                    throw RowRefusal.Value(i + 1, $"{ns}::{trimmedName}", secretError);
            }
        }

        foreach (var scope in scopes)
        {
            // Only user variables are a replacement list. Unchanged system rows are omitted.
            scope.Variables.RemoveAll(v => !IsSystem(v.Namespace));
        }

        var keptSensitiveSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (index, item) in args.Variables.Index())
        {
            if (IsSystem(item.Namespace)) continue;
            if (!scopesById.TryGetValue(item.ScopeId, out var targetScope))
                throw new RequestException("INVALID_PARAMS", $"Scope '{item.ScopeId}' does not exist in package '{package.ObjectName}'.");

            var trimmedName = item.Name.Trim();
            var ns = NamespaceOf(item.Namespace);
            var prevScopeId = stored[index]?.ScopeId;
            var prev = stored[index]?.Variable;
            var dtsId = SsisStudioExpressionHelpers.ClaimId(writtenIds, item.DtsId, prev?.DtsId);

            var identityChanged = prev is null
                || !string.Equals(prevScopeId, targetScope.Id, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(prev.Namespace, ns, StringComparison.Ordinal)
                || !string.Equals(prev.ObjectName, trimmedName, StringComparison.Ordinal);

            var refId = !identityChanged && !string.IsNullOrWhiteSpace(prev?.RefId)
                ? prev.RefId
                : $"{targetScope.RefId}.Variables[{ns}::{trimmedName}]";

            var variable = new DtsxVariable
            {
                DtsId = dtsId,
                RefId = refId,
                ObjectName = trimmedName,
                Namespace = ns,
                CreationName = prev?.CreationName ?? string.Empty,
                DataType = item.DataType,
                ReadOnly = item.ReadOnly,
                RaiseChangedEvent = item.RaiseChangedEvent,
                EvaluateAsExpression = IsDrivenByExpression(item),
                Expression = string.IsNullOrWhiteSpace(item.Expression) ? null : item.Expression,
                Sensitive = item.Sensitive,
            };

            if (prev is not null)
            {
                foreach (var kv in prev.UnknownAttributes) variable.UnknownAttributes[kv.Key] = kv.Value;
                variable.UnknownElements.AddRange(prev.UnknownElements);
                // The grid edits text. A serialized Object is opaque and never travels in the row DTO.
                if (item.DataType == 13 && prev.DataType == 13 && prev.Sensitive == item.Sensitive)
                {
                    variable.DataSubType = prev.DataSubType;
                    if (!item.Sensitive && string.IsNullOrEmpty(item.Value) && prev.RawEncryptedElement is { } payload)
                    {
                        variable.RawEncryptedElement = new System.Xml.Linq.XElement(payload);
                        foreach (var kv in prev.UnknownValueAttributes) variable.UnknownValueAttributes[kv.Key] = kv.Value;
                    }
                }
            }

            if (item.Sensitive)
            {
                if (item.ClearSecret)
                {
                    if (!string.IsNullOrEmpty(projectKey))
                    {
                        state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName);
                        if (prev is not null && prevScopeId is not null)
                            state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", prevScopeId, prev.ObjectName);
                    }
                    variable.Value = string.Empty;
                }
                else if (!string.IsNullOrEmpty(projectKey)
                    && state.TryGetSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName, out var staged))
                {
                    variable.Value = staged;
                    keptSensitiveSlots.Add($"{targetScope.Id}\0{trimmedName}");
                }
                else if (!string.IsNullOrEmpty(projectKey) && prev is not null && prevScopeId is not null
                    && state.TryGetSecret(args.SolutionSessionId, projectKey, "variable", prevScopeId, prev.ObjectName, out var movedStaged))
                {
                    state.SetSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName, movedStaged);
                    state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", prevScopeId, prev.ObjectName);
                    variable.Value = movedStaged;
                    keptSensitiveSlots.Add($"{targetScope.Id}\0{trimmedName}");
                }
                else if (prev is not null)
                {
                    variable.Value = prev.Value;
                    variable.Salt = prev.Salt;
                    variable.Iv = prev.Iv;
                    variable.Algorithm = prev.Algorithm;
                    foreach (var kv in prev.UnknownValueAttributes)
                        variable.UnknownValueAttributes[kv.Key] = kv.Value;
                    variable.RawEncryptedElement = prev.RawEncryptedElement is not null
                        ? new System.Xml.Linq.XElement(prev.RawEncryptedElement)
                        : null;
                    keptSensitiveSlots.Add($"{targetScope.Id}\0{trimmedName}");
                }
            }
            else
            {
                if (!string.IsNullOrEmpty(projectKey))
                {
                    state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", targetScope.Id, trimmedName);
                    if (prev is not null && prevScopeId is not null)
                        state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", prevScopeId, prev.ObjectName);
                }
                // An expression replaces the design value: one that does not fit the type gives way to the type's default.
                variable.Value = IsDrivenByExpression(item) && SsisDesignValidation.ValidateDesignValue(item.Value, SsisDataType.FromDtsxVariableTypeCode(item.DataType)) is not null
                    ? string.Empty
                    : item.Value ?? string.Empty;
            }

            targetScope.Variables.Add(variable);
        }

        // Scrub deleted, renamed, or scope-moved sensitive variable secrets from session memory.
        if (!string.IsNullOrEmpty(projectKey))
        {
            foreach (var (oldScopeId, oldName) in oldSensitiveSlots)
            {
                if (!keptSensitiveSlots.Contains($"{oldScopeId}\0{oldName}"))
                {
                    state.RemoveSecret(args.SolutionSessionId, projectKey, "variable", oldScopeId, oldName);
                }
            }
        }

        // Fail closed: never write plaintext sensitive variable values under DPAPI UserKey modes.
        var pkgIsUserKey = package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;
        var hasUnencryptedSensitiveVar = scopes.SelectMany(s => s.Variables).Any(v =>
            v.Sensitive && !string.IsNullOrEmpty(v.Value) && v.RawEncryptedElement is null);

        if (pkgIsUserKey && hasUnencryptedSensitiveVar)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"Package protection level '{package.ProtectionLevel}' requires DPAPI UserKey encryption, which is not supported for writing sensitive variables. Switch to EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        var saveMode = package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
        var stripSensitiveVars = package.ProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage;
        var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: stripSensitiveVars);
        if (pkgRequiresPassword)
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, password!.AsSpan(), package.ProtectionLevel);
        }

        SsisStudioExpressionHelpers.WriteUtf8Atomic(resolvedPkg, xml);

        // As for Project.params: only a secret set in this session outlives a save that leaves the values out of the file.
        if (stripSensitiveVars) package.StripSensitive();
        var result = SsisStudioExpressionHelpers.BuildPackageVariablesResult(
            state, args.SolutionSessionId, args.ProjectKey, package, projectParams);
        return result with { FileSha256 = SsisFileRevisions.HashText(xml) };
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
        if (args.ParentScopeIds is not null)
        {
            if (args.ParentScopeIds.Count > ExpressionHandlerLimits.MaxParentScopes)
                throw new RequestException("INVALID_PARAMS", $"Parent scopes exceed limit ({ExpressionHandlerLimits.MaxParentScopes}).");
            foreach (var id in args.ParentScopeIds)
                SsisStudioLimits.RequireBounded(id, "parentScopeIds", SsisStudioLimits.MaxPathChars);
        }
        if (args.RemovedVariables is not null)
        {
            if (args.RemovedVariables.Count > ExpressionHandlerLimits.MaxVariablesPerPackage)
                throw new RequestException("INVALID_PARAMS", $"Removed variables exceed limit ({ExpressionHandlerLimits.MaxVariablesPerPackage}).");
            foreach (var name in args.RemovedVariables)
                SsisStudioLimits.RequireBounded(name, "removedVariables", ExpressionHandlerLimits.MaxOverrideKeyChars);
        }

        if (args.Overrides is not null)
        {
            if (args.Overrides.Count > ExpressionHandlerLimits.MaxOverrides)
                throw new RequestException("INVALID_PARAMS", $"Overrides exceed limit ({ExpressionHandlerLimits.MaxOverrides}).");
            foreach (var (k, v) in args.Overrides)
            {
                SsisStudioLimits.RequireBounded(k, "override.key", ExpressionHandlerLimits.MaxOverrideKeyChars);
                if (v.Value is not null && v.Value.Length > ExpressionHandlerLimits.MaxOverrideValueChars)
                    throw new RequestException("INVALID_PARAMS", "Override value exceeds maximum length.");
                if (v.Expression is not null)
                    SsisStudioLimits.RequireBounded(v.Expression, "override.expression", ExpressionHandlerLimits.MaxExpressionChars);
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

        var ctx = SsisStudioExpressionHelpers.BuildEvaluationContext(package, projectParams, args.ScopeId, scopes, args.Overrides, args.ParentScopeIds, args.RemovedVariables);
        var eval = SsisExpressionEngine.Evaluate(args.Expression, ctx, SsisExpressionLimits.Default, args.AllowAssignment);

        var tokenDtos = eval.Tokens
            .Where(t => t.Kind != SsisExpressionTokenKind.EndOfFile)
            .Select(t => new SsisStudioExprTokenDto(t.Kind.ToString(), t.Start, t.Length))
            .ToList();

        var diagDtos = eval.Diagnostics
            .Select(d => new SsisStudioExprDiagnosticDto(d.Code, d.Severity.ToString().ToLowerInvariant(), d.Message, d.Start, d.Length))
            .ToList();

        // An assignment changes the variable in the context it was evaluated in; the references show the values before it.
        if (args.AllowAssignment) ctx = SsisStudioExpressionHelpers.BuildEvaluationContext(package, projectParams, args.ScopeId, scopes, args.Overrides, args.ParentScopeIds, args.RemovedVariables);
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
                    ? (binding!.Sensitive && !binding.IsOverride ? "[SENSITIVE]" : binding.InvalidDesignValue ?? binding.Value.FormatDisplay())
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
