using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Roslyn-powered Tier A (<c>net472</c> VSTA) → Tier B (modern <c>.NET</c> <c>Varia.Ssis.ScriptSdk</c>)
/// source code migrator. Lives exclusively inside <c>Varia.Ssis.ScriptLangHost</c> so <c>Varia.Ssis.Core</c>
/// and R2R <c>Varia.Backend</c> remain 100% Roslyn-free.
/// </summary>
public static class ScriptTierMigrator
{
    private const int MaxChangeItems = 512;
    private const int MaxChangeChars = 2048;
    private const int MaxSymbolChars = 512;
    private const int MaxMessageChars = 4096;

    private static readonly string[] ForbiddenWindowsPrefixes =
    [
        "System.Windows.Forms",
        "System.Windows",
        "PresentationFramework",
        "PresentationCore",
        "WindowsBase",
        "System.Drawing",
        "Microsoft.Win32",
        "System.EnterpriseServices",
        "System.Management",
        "System.Data.OleDb",
        "System.Runtime.InteropServices.ComTypes",
        "System.DirectoryServices",
        "System.ServiceProcess",
        "System.Messaging",
        "Microsoft.SqlServer.Management.Smo",
    ];

    private static readonly HashSet<string> AllowedMicrosoftWin32Types = new(StringComparer.Ordinal)
    {
        "Microsoft.Win32.SafeHandles",
        "Microsoft.Win32.SafeHandles.SafeFileHandle",
        "Microsoft.Win32.SafeHandles.SafeWaitHandle",
        "Microsoft.Win32.SafeHandles.SafeHandleZeroOrMinusOneIsInvalid",
        "Microsoft.Win32.SafeHandles.SafeHandleMinusOneIsInvalid",
    };

    private static readonly string[] LegacyDtsUsingPrefixes =
    [
        "Microsoft.SqlServer.Dts.Runtime",
        "Microsoft.SqlServer.Dts.Tasks.ScriptTask",
        "Microsoft.SqlServer.Dts.Pipeline",
    ];

    private static readonly HashSet<string> ForbiddenWindowsTypeNames = new(StringComparer.Ordinal)
    {
        "MessageBox",
        "Registry",
        "RegistryKey",
        "SafeRegistryHandle",
        "OleDbConnection",
        "OleDbCommand",
        "OleDbDataAdapter",
        "ManagementObjectSearcher",
        "ManagementClass",
        "ServiceController",
        "DirectoryEntry",
    };

    public static ScriptLangMigrateTierBResponse Migrate(
        ScriptLangMigrateTierBRequest request,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.Files is null || request.Files.Count == 0)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "At least one script file is required.");
        }

        if (request.Files.Count > ScriptLangLimits.MaxFilesPerSession)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.LimitExceeded,
                $"Script file count exceeds maximum of {ScriptLangLimits.MaxFilesPerSession}.");
        }

        var kind = NormalizeKind(request.Kind);
        var role = NormalizeRole(request.ComponentRole);

        var blockers = new List<ScriptLangMigrationIssue>();
        var warnings = new List<ScriptLangMigrationIssue>();
        var changes = new List<string>();
        var seenChanges = new HashSet<string>(StringComparer.Ordinal);
        var migratedFiles = new List<ScriptLangMigratedFile>(request.Files.Count);

        void AddBlocker(string filePath, int line, string symbol, string message)
        {
            if (blockers.Count >= ScriptLangLimits.MaxDiagnostics) return;
            blockers.Add(new ScriptLangMigrationIssue(
                filePath,
                line,
                Truncate(symbol, MaxSymbolChars),
                Truncate(message, MaxMessageChars)));
        }

        void AddWarning(string filePath, int line, string symbol, string message)
        {
            if (warnings.Count >= ScriptLangLimits.MaxDiagnostics) return;
            warnings.Add(new ScriptLangMigrationIssue(
                filePath,
                line,
                Truncate(symbol, MaxSymbolChars),
                Truncate(message, MaxMessageChars)));
        }

        void AddChange(string description)
        {
            if (changes.Count >= MaxChangeItems) return;
            var bounded = Truncate(description, MaxChangeChars);
            if (seenChanges.Add(bounded))
            {
                changes.Add(bounded);
            }
        }

        var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long totalInputChars = 0;
        long totalOutputChars = 0;

        foreach (var file in request.Files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (file is null)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "File entry must not be null.");
            }

            var normalizedPath = ScriptLangPathGuard.NormalizeRelativePath(file.RelativePath);
            if (!seenPaths.Add(normalizedPath))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, $"Duplicate script file path '{normalizedPath}'.");
            }

            var content = file.Content ?? string.Empty;
            if (content.Length > ScriptLangLimits.MaxFileChars)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.LimitExceeded, "Script source exceeds maximum size limit.");
            }

            totalInputChars += content.Length;
            if (totalInputChars > ScriptLangLimits.MaxTotalChars)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.LimitExceeded, "Total script source size exceeds maximum limit.");
            }

            if (normalizedPath.EndsWith(".vb", StringComparison.OrdinalIgnoreCase))
            {
                AddBlocker(
                    normalizedPath,
                    1,
                    "VisualBasic",
                    "Automated Tier B migration supports C# (.cs) scripts only; Visual Basic (.vb) files cannot be migrated automatically.");
                var normalizedVb = content.Replace("\r\n", "\n");
                totalOutputChars += normalizedVb.Length;
                if (totalOutputChars > ScriptLangLimits.MaxTotalChars)
                {
                    throw new ScriptLangException(ScriptLangErrorCodes.LimitExceeded, "Total migrated script size exceeds maximum limit.");
                }
                migratedFiles.Add(new ScriptLangMigratedFile(normalizedPath, normalizedVb, normalizedVb, Changed: false));
                continue;
            }

            var fileName = Path.GetFileName(normalizedPath);
            if (!normalizedPath.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                || normalizedPath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)
                || fileName.Equals("BufferWrapper.cs", StringComparison.OrdinalIgnoreCase)
                || fileName.Equals("ComponentWrapper.cs", StringComparison.OrdinalIgnoreCase))
            {
                var normalizedSkip = content.Replace("\r\n", "\n");
                totalOutputChars += normalizedSkip.Length;
                if (totalOutputChars > ScriptLangLimits.MaxTotalChars)
                {
                    throw new ScriptLangException(ScriptLangErrorCodes.LimitExceeded, "Total migrated script size exceeds maximum limit.");
                }
                migratedFiles.Add(new ScriptLangMigratedFile(normalizedPath, normalizedSkip, normalizedSkip, Changed: false));
                continue;
            }

            var tree = CSharpSyntaxTree.ParseText(content, cancellationToken: cancellationToken);
            var root = tree.GetCompilationUnitRoot(cancellationToken);

            // 1. Scan AST for Windows-only API blockers (top-level & namespace-scoped usings, attributes, qualified names).
            ScanWindowsBlockers(normalizedPath, root, AddBlocker);

            // 2. Rewrite legacy Tier A boilerplate to Varia.Ssis.ScriptSdk.
            var rewriter = new TierBMigrationRewriter(kind, role, normalizedPath, AddWarning, AddChange);
            var rewrittenRoot = (CompilationUnitSyntax)rewriter.Visit(root);

            if (rewriter.NeedsScriptSdkUsing && !HasUsing(rewrittenRoot, "Varia.Ssis.ScriptSdk"))
            {
                var usingDirective = SyntaxFactory.ParseCompilationUnit("using Varia.Ssis.ScriptSdk;\n").Usings[0];
                rewrittenRoot = rewrittenRoot.AddUsings(usingDirective);
                AddChange($"{normalizedPath}: added 'using Varia.Ssis.ScriptSdk;'");
            }

            var rewrittenText = rewrittenRoot.ToFullString().Replace("\r\n", "\n");
            if (rewrittenText.Length > ScriptLangLimits.MaxFileChars)
            {
                throw new ScriptLangException(
                    ScriptLangErrorCodes.LimitExceeded,
                    $"Migrated output for '{normalizedPath}' exceeds maximum file size limit.");
            }

            totalOutputChars += rewrittenText.Length;
            if (totalOutputChars > ScriptLangLimits.MaxTotalChars)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.LimitExceeded, "Total migrated script size exceeds maximum limit.");
            }

            var normalizedOriginal = content.Replace("\r\n", "\n");
            var changed = !string.Equals(normalizedOriginal, rewrittenText, StringComparison.Ordinal);

            migratedFiles.Add(new ScriptLangMigratedFile(
                RelativePath: normalizedPath,
                OriginalContent: normalizedOriginal,
                MigratedContent: rewrittenText,
                Changed: changed));
        }

        return new ScriptLangMigrateTierBResponse(
            CanMigrate: blockers.Count == 0,
            Blockers: blockers,
            Warnings: warnings,
            Changes: changes,
            Files: migratedFiles);
    }

    private static string Truncate(string value, int maxLen) =>
        value.Length <= maxLen ? value : value[..maxLen];

    private static string NormalizeKind(string? kind)
    {
        if (string.Equals(kind, "scriptComponent", StringComparison.OrdinalIgnoreCase))
        {
            return "scriptComponent";
        }
        return "scriptTask";
    }

    private static string NormalizeRole(string? role)
    {
        if (string.Equals(role, "source", StringComparison.OrdinalIgnoreCase)) return "source";
        if (string.Equals(role, "destination", StringComparison.OrdinalIgnoreCase)) return "destination";
        return "transform";
    }

    private static bool HasUsing(CompilationUnitSyntax root, string ns) =>
        root.Usings.Any(u =>
            u.Alias is null
            && !u.StaticKeyword.IsKind(SyntaxKind.StaticKeyword)
            && string.Equals(u.Name?.ToString(), ns, StringComparison.Ordinal));

    private static void ScanWindowsBlockers(
        string filePath,
        CompilationUnitSyntax root,
        Action<string, int, string, string> addBlocker)
    {
        static int LineOf(SyntaxNode node) =>
            node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

        var seen = new HashSet<string>(StringComparer.Ordinal);
        void Record(int line, string symbol, string message)
        {
            if (seen.Add($"{line}:{symbol}"))
            {
                addBlocker(filePath, line, symbol, message);
            }
        }

        // Check both top-level and namespace-scoped using directives.
        foreach (var u in root.DescendantNodes().OfType<UsingDirectiveSyntax>())
        {
            var name = u.Name?.ToString() ?? string.Empty;
            if (IsForbiddenWindowsNamespace(name))
            {
                Record(
                    LineOf(u),
                    name,
                    $"Imports Windows-only namespace '{name}'. Remove or replace before migrating to cross-platform Tier B (.NET).");
            }
        }

        foreach (var attr in root.DescendantNodes().OfType<AttributeSyntax>())
        {
            var attrName = attr.Name.ToString();
            var simpleAttr = ExtractSimpleIdentifier(attr.Name);
            if (simpleAttr is "DllImport" or "DllImportAttribute" or "LibraryImport" or "LibraryImportAttribute")
            {
                Record(
                    LineOf(attr),
                    attrName,
                    $"Uses native P/Invoke [{simpleAttr}], which cannot be automatically migrated to cross-platform Tier B (.NET).");
            }
            else if (simpleAttr is "ComImport" or "ComImportAttribute")
            {
                Record(
                    LineOf(attr),
                    attrName,
                    $"Uses Windows COM interop [{simpleAttr}], which cannot be automatically migrated to cross-platform Tier B (.NET).");
            }
        }

        // Check fully-qualified type references (e.g. System.Drawing.Bitmap, System.Windows.Forms.Form).
        foreach (var qn in root.DescendantNodes().OfType<QualifiedNameSyntax>())
        {
            if (qn.Parent is QualifiedNameSyntax or UsingDirectiveSyntax)
            {
                continue;
            }
            var text = qn.ToString();
            if (IsForbiddenWindowsNamespace(text))
            {
                Record(
                    LineOf(qn),
                    text,
                    $"References Windows-only API '{text}'. Replace with cross-platform .NET equivalent before migrating.");
            }
        }

        foreach (var id in root.DescendantNodes().OfType<IdentifierNameSyntax>())
        {
            var text = id.Identifier.Text;
            if (ForbiddenWindowsTypeNames.Contains(text))
            {
                Record(
                    LineOf(id),
                    text,
                    $"References Windows-only API '{text}'. Replace with cross-platform .NET equivalent before migrating.");
            }
        }

        foreach (var ma in root.DescendantNodes().OfType<MemberAccessExpressionSyntax>())
        {
            if (ma.Parent is MemberAccessExpressionSyntax)
            {
                continue;
            }
            var text = ma.ToString();
            if (text.Contains("Marshal.GetActiveObject", StringComparison.Ordinal)
                || text.Contains("Type.GetTypeFromProgID", StringComparison.Ordinal)
                || text.Contains("Type.GetTypeFromCLSID", StringComparison.Ordinal))
            {
                Record(
                    LineOf(ma),
                    text,
                    $"Uses Windows COM activation '{text}'.");
            }
            else if (IsForbiddenWindowsNamespace(text))
            {
                Record(
                    LineOf(ma),
                    text,
                    $"References Windows-only API '{text}'. Replace with cross-platform .NET equivalent before migrating.");
            }
        }
    }

    private static string ExtractSimpleIdentifier(NameSyntax name) => name switch
    {
        IdentifierNameSyntax id => id.Identifier.Text,
        QualifiedNameSyntax qn => qn.Right.Identifier.Text,
        AliasQualifiedNameSyntax aq => aq.Name.Identifier.Text,
        _ => name.ToString(),
    };

    private static bool IsForbiddenWindowsNamespace(string name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }
        if (name.StartsWith("global::", StringComparison.Ordinal))
        {
            name = name["global::".Length..];
        }
        if (AllowedMicrosoftWin32Types.Contains(name))
        {
            return false;
        }
        foreach (var prefix in ForbiddenWindowsPrefixes)
        {
            if (name.Equals(prefix, StringComparison.Ordinal)
                || name.StartsWith(prefix + ".", StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private sealed class TierBMigrationRewriter(
        string kind,
        string role,
        string filePath,
        Action<string, int, string, string> addWarning,
        Action<string> addChange) : CSharpSyntaxRewriter
    {
        public bool NeedsScriptSdkUsing { get; private set; }
        private bool _inMigratedScriptTaskClass;
        private bool _inMigratedScriptComponentClass;
        private bool _inScriptTaskMain;
        private bool _rewroteTaskResultInMethod;

        public override SyntaxNode? VisitCompilationUnit(CompilationUnitSyntax node)
        {
            var visited = (CompilationUnitSyntax)base.VisitCompilationUnit(node)!;
            var filteredUsings = FilterLegacyUsings(visited.Usings, out var orphanedDirectiveTrivia);
            if (orphanedDirectiveTrivia.Count > 0)
            {
                visited = AttachOrphanedTrivia(visited.WithUsings(filteredUsings), orphanedDirectiveTrivia);
            }
            else
            {
                visited = visited.WithUsings(filteredUsings);
            }
            return visited;
        }

        public override SyntaxNode? VisitNamespaceDeclaration(NamespaceDeclarationSyntax node)
        {
            var visited = (NamespaceDeclarationSyntax)base.VisitNamespaceDeclaration(node)!;
            if (visited.Usings.Count > 0)
            {
                var filteredUsings = FilterLegacyUsings(visited.Usings, out var orphanedDirectiveTrivia);
                visited = visited.WithUsings(filteredUsings);
                if (orphanedDirectiveTrivia.Count > 0)
                {
                    if (visited.Members.Count > 0)
                    {
                        var first = visited.Members[0];
                        var updated = first.WithLeadingTrivia(orphanedDirectiveTrivia.AddRange(first.GetLeadingTrivia()));
                        visited = visited.WithMembers(visited.Members.Replace(first, updated));
                    }
                    else
                    {
                        visited = visited.WithCloseBraceToken(
                            visited.CloseBraceToken.WithLeadingTrivia(
                                orphanedDirectiveTrivia.AddRange(visited.CloseBraceToken.LeadingTrivia)));
                    }
                }
            }
            return visited;
        }

        public override SyntaxNode? VisitFileScopedNamespaceDeclaration(FileScopedNamespaceDeclarationSyntax node)
        {
            var visited = (FileScopedNamespaceDeclarationSyntax)base.VisitFileScopedNamespaceDeclaration(node)!;
            if (visited.Usings.Count > 0)
            {
                var filteredUsings = FilterLegacyUsings(visited.Usings, out var orphanedDirectiveTrivia);
                visited = visited.WithUsings(filteredUsings);
                if (orphanedDirectiveTrivia.Count > 0 && visited.Members.Count > 0)
                {
                    var first = visited.Members[0];
                    var updated = first.WithLeadingTrivia(orphanedDirectiveTrivia.AddRange(first.GetLeadingTrivia()));
                    visited = visited.WithMembers(visited.Members.Replace(first, updated));
                }
            }
            return visited;
        }

        private SyntaxList<UsingDirectiveSyntax> FilterLegacyUsings(
            SyntaxList<UsingDirectiveSyntax> usings,
            out SyntaxTriviaList orphanedDirectiveTrivia)
        {
            var kept = new List<UsingDirectiveSyntax>(usings.Count);
            var pendingLeading = new List<SyntaxTrivia>();

            foreach (var u in usings)
            {
                var ns = u.Name?.ToString() ?? string.Empty;
                var isLegacy = false;
                foreach (var legacy in LegacyDtsUsingPrefixes)
                {
                    if (ns.Equals(legacy, StringComparison.Ordinal)
                        || ns.StartsWith(legacy + ".", StringComparison.Ordinal))
                    {
                        isLegacy = true;
                        break;
                    }
                }

                if (isLegacy)
                {
                    NeedsScriptSdkUsing = true;
                    addChange($"{filePath}: removed legacy using '{ns}'");
                    // Preserve #region / #endregion / #if / #endif directive trivia so removing a using never unbalances directives.
                    foreach (var t in u.GetLeadingTrivia())
                    {
                        if (t.IsDirective)
                        {
                            pendingLeading.Add(t);
                        }
                    }
                    foreach (var t in u.GetTrailingTrivia())
                    {
                        if (t.IsDirective)
                        {
                            pendingLeading.Add(t);
                        }
                    }
                    continue;
                }

                var updated = u;
                if (pendingLeading.Count > 0)
                {
                    updated = updated.WithLeadingTrivia(
                        SyntaxFactory.TriviaList(pendingLeading).AddRange(updated.GetLeadingTrivia()));
                    pendingLeading.Clear();
                }
                kept.Add(updated);
            }

            orphanedDirectiveTrivia = SyntaxFactory.TriviaList(pendingLeading);
            return SyntaxFactory.List(kept);
        }

        private static CompilationUnitSyntax AttachOrphanedTrivia(
            CompilationUnitSyntax unit,
            SyntaxTriviaList directiveTrivia)
        {
            if (unit.Members.Count > 0)
            {
                var first = unit.Members[0];
                var updated = first.WithLeadingTrivia(directiveTrivia.AddRange(first.GetLeadingTrivia()));
                return unit.WithMembers(unit.Members.Replace(first, updated));
            }
            return unit.WithEndOfFileToken(
                unit.EndOfFileToken.WithLeadingTrivia(
                    directiveTrivia.AddRange(unit.EndOfFileToken.LeadingTrivia)));
        }

        public override SyntaxNode? VisitClassDeclaration(ClassDeclarationSyntax node)
        {
            var isTargetTaskClass = false;
            var isTargetComponentClass = false;

            if (node.BaseList is not null)
            {
                foreach (var bt in node.BaseList.Types)
                {
                    var btName = bt.Type.ToString();
                    if (kind == "scriptTask"
                        && (btName.EndsWith("VSTARTScriptObjectModelBase", StringComparison.Ordinal)
                            || btName.Equals("ScriptObjectModel", StringComparison.Ordinal)))
                    {
                        isTargetTaskClass = true;
                    }
                    else if (kind == "scriptComponent"
                        && btName.Equals("UserComponent", StringComparison.Ordinal))
                    {
                        isTargetComponentClass = true;
                    }
                }
            }

            var prevTask = _inMigratedScriptTaskClass;
            var prevComp = _inMigratedScriptComponentClass;
            _inMigratedScriptTaskClass = isTargetTaskClass;
            _inMigratedScriptComponentClass = isTargetComponentClass;
            ClassDeclarationSyntax visited;
            try
            {
                visited = (ClassDeclarationSyntax)base.VisitClassDeclaration(node)!;
            }
            finally
            {
                _inMigratedScriptTaskClass = prevTask;
                _inMigratedScriptComponentClass = prevComp;
            }

            // Strip legacy [SSISScriptTaskEntryPointAttribute] / [SSISScriptComponentEntryPointAttribute],
            // preserving any #region / #if directive trivia attached to removed attribute lists.
            if (visited.AttributeLists.Count > 0)
            {
                var keptLists = new SyntaxList<AttributeListSyntax>();
                var pendingAttrDirectives = new List<SyntaxTrivia>();
                foreach (var list in visited.AttributeLists)
                {
                    var keptAttrs = list.Attributes.Where(a =>
                    {
                        var name = a.Name.ToString();
                        var isLegacy = name.Contains("SSISScriptTaskEntryPoint", StringComparison.Ordinal)
                            || name.Contains("SSISScriptComponentEntryPoint", StringComparison.Ordinal);
                        if (isLegacy)
                        {
                            addChange($"{filePath}: removed legacy attribute '[{name}]'");
                        }
                        return !isLegacy;
                    }).ToList();

                    if (keptAttrs.Count > 0)
                    {
                        var updatedList = list.WithAttributes(SyntaxFactory.SeparatedList(keptAttrs));
                        if (pendingAttrDirectives.Count > 0)
                        {
                            updatedList = updatedList.WithLeadingTrivia(
                                SyntaxFactory.TriviaList(pendingAttrDirectives).AddRange(updatedList.GetLeadingTrivia()));
                            pendingAttrDirectives.Clear();
                        }
                        keptLists = keptLists.Add(updatedList);
                    }
                    else
                    {
                        foreach (var t in list.GetLeadingTrivia())
                        {
                            if (t.IsDirective) pendingAttrDirectives.Add(t);
                        }
                        foreach (var t in list.GetTrailingTrivia())
                        {
                            if (t.IsDirective) pendingAttrDirectives.Add(t);
                        }
                    }
                }
                visited = visited.WithAttributeLists(keptLists);
                if (pendingAttrDirectives.Count > 0)
                {
                    var dirTrivia = SyntaxFactory.TriviaList(pendingAttrDirectives);
                    if (visited.Modifiers.Count > 0)
                    {
                        var firstMod = visited.Modifiers[0];
                        visited = visited.WithModifiers(visited.Modifiers.Replace(
                            firstMod,
                            firstMod.WithLeadingTrivia(dirTrivia.AddRange(firstMod.LeadingTrivia))));
                    }
                    else
                    {
                        visited = visited.WithKeyword(
                            visited.Keyword.WithLeadingTrivia(dirTrivia.AddRange(visited.Keyword.LeadingTrivia)));
                    }
                }
            }

            // Strip standard SSDT boilerplate `enum ScriptResults { Success = ...DTSExecResult.Success, Failure = ...DTSExecResult.Failure }`
            // inside migrated VariaScriptTask classes (preserving any #region / #endregion directive trivia).
            if (isTargetTaskClass && visited.Members.Count > 0)
            {
                var keptMembers = new List<MemberDeclarationSyntax>(visited.Members.Count);
                var pendingMemberDirectives = new List<SyntaxTrivia>();
                foreach (var member in visited.Members)
                {
                    if (member is EnumDeclarationSyntax enumDecl && IsLegacyScriptResultsEnum(enumDecl))
                    {
                        addChange($"{filePath}: removed legacy SSDT 'enum ScriptResults' (replaced by Varia.Ssis.ScriptSdk.ScriptTaskResult)");
                        foreach (var t in enumDecl.GetLeadingTrivia())
                        {
                            if (t.IsDirective) pendingMemberDirectives.Add(t);
                        }
                        foreach (var t in enumDecl.GetTrailingTrivia())
                        {
                            if (t.IsDirective) pendingMemberDirectives.Add(t);
                        }
                        continue;
                    }

                    var updatedMember = member;
                    if (pendingMemberDirectives.Count > 0)
                    {
                        updatedMember = updatedMember.WithLeadingTrivia(
                            SyntaxFactory.TriviaList(pendingMemberDirectives).AddRange(updatedMember.GetLeadingTrivia()));
                        pendingMemberDirectives.Clear();
                    }
                    keptMembers.Add(updatedMember);
                }
                visited = visited.WithMembers(SyntaxFactory.List(keptMembers));
                if (pendingMemberDirectives.Count > 0)
                {
                    visited = visited.WithCloseBraceToken(
                        visited.CloseBraceToken.WithLeadingTrivia(
                            SyntaxFactory.TriviaList(pendingMemberDirectives).AddRange(visited.CloseBraceToken.LeadingTrivia)));
                }
            }

            if (visited.BaseList is not null && (isTargetTaskClass || isTargetComponentClass))
            {
                var newTypes = new List<BaseTypeSyntax>();
                foreach (var bt in visited.BaseList.Types)
                {
                    var btName = bt.Type.ToString();
                    if (isTargetTaskClass
                        && (btName.EndsWith("VSTARTScriptObjectModelBase", StringComparison.Ordinal)
                            || btName.Equals("ScriptObjectModel", StringComparison.Ordinal)))
                    {
                        newTypes.Add(SyntaxFactory.SimpleBaseType(SyntaxFactory.ParseTypeName("VariaScriptTask")).WithTriviaFrom(bt));
                        NeedsScriptSdkUsing = true;
                        addChange($"{filePath}: changed base class '{btName}' → 'VariaScriptTask'");
                    }
                    else if (isTargetComponentClass
                        && btName.Equals("UserComponent", StringComparison.Ordinal))
                    {
                        var targetBase = role switch
                        {
                            "source" => "VariaSourceComponent<SsisRow>",
                            "destination" => "VariaDestinationComponent<SsisRow>",
                            _ => "VariaTransformComponent<SsisRow>",
                        };
                        newTypes.Add(SyntaxFactory.SimpleBaseType(SyntaxFactory.ParseTypeName(targetBase)).WithTriviaFrom(bt));
                        NeedsScriptSdkUsing = true;
                        addChange($"{filePath}: changed base class 'UserComponent' → '{targetBase}'");
                    }
                    else
                    {
                        newTypes.Add(bt);
                    }
                }

                visited = visited.WithBaseList(visited.BaseList.WithTypes(SyntaxFactory.SeparatedList(newTypes)));
            }

            return visited;
        }

        private static bool IsLegacyScriptResultsEnum(EnumDeclarationSyntax enumDecl)
        {
            if (!string.Equals(enumDecl.Identifier.Text, "ScriptResults", StringComparison.Ordinal))
            {
                return false;
            }
            if (enumDecl.Members.Count == 0)
            {
                return false;
            }
            return enumDecl.Members.All(m =>
                m.EqualsValue is not null
                && m.EqualsValue.Value.ToString().Contains("DTSExecResult.", StringComparison.Ordinal));
        }

        public override SyntaxNode? VisitMethodDeclaration(MethodDeclarationSyntax node)
        {
            var isScriptTaskMain = _inMigratedScriptTaskClass
                && node.Identifier.Text == "Main"
                && node.ParameterList.Parameters.Count == 0
                && !node.Modifiers.Any(m => m.IsKind(SyntaxKind.StaticKeyword));

            var prevRewroteTaskResult = _rewroteTaskResultInMethod;
            var prevInMain = _inScriptTaskMain;
            _rewroteTaskResultInMethod = false;
            _inScriptTaskMain = isScriptTaskMain;
            MethodDeclarationSyntax visited;
            try
            {
                visited = (MethodDeclarationSyntax)base.VisitMethodDeclaration(node)!;
            }
            finally
            {
                _inScriptTaskMain = prevInMain;
                if (!isScriptTaskMain)
                {
                    _rewroteTaskResultInMethod = prevRewroteTaskResult;
                }
            }

            var name = visited.Identifier.Text;

            if (isScriptTaskMain)
            {
                var usedTaskResultVar = _rewroteTaskResultInMethod;
                _rewroteTaskResultInMethod = prevRewroteTaskResult;

                NeedsScriptSdkUsing = true;
                var ctxParam = SyntaxFactory.Parameter(SyntaxFactory.Identifier("context"))
                    .WithType(SyntaxFactory.ParseTypeName("SsisTaskContext").WithTrailingTrivia(SyntaxFactory.Space));
                var modLeadingTrivia = visited.Modifiers.Count > 0
                    ? visited.Modifiers[0].LeadingTrivia
                    : visited.ReturnType.GetLeadingTrivia();
                var newMods = SyntaxFactory.TokenList(
                    SyntaxFactory.Token(SyntaxKind.PublicKeyword).WithLeadingTrivia(modLeadingTrivia).WithTrailingTrivia(SyntaxFactory.Space),
                    SyntaxFactory.Token(SyntaxKind.OverrideKeyword).WithTrailingTrivia(SyntaxFactory.Space));

                visited = visited
                    .WithModifiers(newMods)
                    .WithReturnType(SyntaxFactory.ParseTypeName("ScriptTaskResult").WithTrailingTrivia(SyntaxFactory.Space))
                    .WithIdentifier(SyntaxFactory.Identifier("Execute"))
                    .WithParameterList(SyntaxFactory.ParameterList(SyntaxFactory.SingletonSeparatedList(ctxParam))
                        .WithTrailingTrivia(visited.ParameterList.GetTrailingTrivia()));

                if (visited.Body is not null)
                {
                    var body = visited.Body;
                    if (usedTaskResultVar)
                    {
                        // Rewrite any bare `return;` inside Execute to `return taskResult;`
                        body = (BlockSyntax)new BareReturnRewriter().Visit(body)!;
                        var decl = SyntaxFactory.ParseStatement("var taskResult = ScriptTaskResult.Success;\n")
                            .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                        var ret = SyntaxFactory.ParseStatement("return taskResult;\n")
                            .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                        var stmts = body.Statements.Insert(0, decl);
                        if (stmts.LastOrDefault() is not ReturnStatementSyntax)
                        {
                            stmts = stmts.Add(ret);
                        }
                        body = body.WithStatements(stmts);
                    }
                    else
                    {
                        body = (BlockSyntax)new BareReturnRewriter("ScriptTaskResult.Success").Visit(body)!;
                        if (body.Statements.LastOrDefault() is not ReturnStatementSyntax)
                        {
                            var retStmt = SyntaxFactory.ParseStatement("return ScriptTaskResult.Success;\n")
                                .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                            body = body.AddStatements(retStmt);
                        }
                    }

                    visited = visited.WithBody(body);
                }
                else if (visited.ExpressionBody is not null)
                {
                    var rawExprStmt = SyntaxFactory.ExpressionStatement(visited.ExpressionBody.Expression)
                        .WithLeadingTrivia(SyntaxFactory.Whitespace("            "))
                        .WithTrailingTrivia(SyntaxFactory.LineFeed);
                    var prevFlag = _inScriptTaskMain;
                    var prevTaskRes = _rewroteTaskResultInMethod;
                    _inScriptTaskMain = true;
                    _rewroteTaskResultInMethod = false;
                    StatementSyntax rewrittenExprStmt;
                    bool exprUsedTaskResult;
                    try
                    {
                        rewrittenExprStmt = (StatementSyntax)VisitExpressionStatement(rawExprStmt)!;
                        exprUsedTaskResult = _rewroteTaskResultInMethod;
                    }
                    finally
                    {
                        _inScriptTaskMain = prevFlag;
                        _rewroteTaskResultInMethod = prevTaskRes;
                    }

                    BlockSyntax block;
                    if (exprUsedTaskResult)
                    {
                        var decl = SyntaxFactory.ParseStatement("var taskResult = ScriptTaskResult.Success;\n")
                            .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                        var ret = SyntaxFactory.ParseStatement("return taskResult;\n")
                            .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                        block = SyntaxFactory.Block(decl, rewrittenExprStmt, ret)
                            .WithLeadingTrivia(SyntaxFactory.LineFeed)
                            .WithTrailingTrivia(visited.SemicolonToken.TrailingTrivia);
                    }
                    else
                    {
                        var retStmt = SyntaxFactory.ParseStatement("return ScriptTaskResult.Success;\n")
                            .WithLeadingTrivia(SyntaxFactory.Whitespace("            "));
                        block = SyntaxFactory.Block(rewrittenExprStmt, retStmt)
                            .WithLeadingTrivia(SyntaxFactory.LineFeed)
                            .WithTrailingTrivia(visited.SemicolonToken.TrailingTrivia);
                    }
                    visited = visited
                        .WithExpressionBody(null)
                        .WithSemicolonToken(default)
                        .WithBody(block);
                }

                addChange($"{filePath}: converted 'void Main()' → 'override ScriptTaskResult Execute(SsisTaskContext context)'");
                return visited;
            }

            if (_inMigratedScriptComponentClass)
            {
                if ((name == "PreExecute" || name == "PostExecute") && visited.ParameterList.Parameters.Count == 0)
                {
                    NeedsScriptSdkUsing = true;
                    var ctxParam = SyntaxFactory.Parameter(SyntaxFactory.Identifier("context"))
                        .WithType(SyntaxFactory.ParseTypeName("SsisComponentContext").WithTrailingTrivia(SyntaxFactory.Space));
                    visited = visited.WithParameterList(
                        SyntaxFactory.ParameterList(SyntaxFactory.SingletonSeparatedList(ctxParam))
                            .WithTrailingTrivia(visited.ParameterList.GetTrailingTrivia()));
                    if (visited.Body is not null)
                    {
                        visited = visited.WithBody((BlockSyntax)new BaseLifecycleCallRewriter(name).Visit(visited.Body)!);
                    }
                    else if (visited.ExpressionBody is not null)
                    {
                        visited = visited.WithExpressionBody((ArrowExpressionClauseSyntax)new BaseLifecycleCallRewriter(name).Visit(visited.ExpressionBody)!);
                    }
                    addChange($"{filePath}: updated '{name}()' signature to accept 'SsisComponentContext context'");
                    return visited;
                }

                if (name.EndsWith("_ProcessInputRow", StringComparison.Ordinal) && visited.ParameterList.Parameters.Count == 1)
                {
                    NeedsScriptSdkUsing = true;
                    var origParamName = visited.ParameterList.Parameters[0].Identifier.Text;
                    ParameterListSyntax newParams = role == "destination"
                        ? SyntaxFactory.ParseParameterList("(SsisRow row, SsisComponentContext context)")
                        : SyntaxFactory.ParseParameterList("(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)");

                    visited = visited
                        .WithIdentifier(SyntaxFactory.Identifier("ProcessInputRow"))
                        .WithParameterList(newParams.WithTrailingTrivia(visited.ParameterList.GetTrailingTrivia()));

                    // Run RowParamRewriter against the original syntax-tree-attached body so warning line numbers are exact.
                    var rowRewriter = new RowParamRewriter(origParamName, filePath, addWarning);
                    if (node.Body is not null)
                    {
                        visited = visited.WithBody((BlockSyntax)rowRewriter.Visit(node.Body)!);
                    }
                    else if (node.ExpressionBody is not null)
                    {
                        visited = visited.WithExpressionBody((ArrowExpressionClauseSyntax)rowRewriter.Visit(node.ExpressionBody)!);
                    }

                    addWarning(
                        filePath,
                        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        name,
                        "Converted Input0Buffer row parameter to SsisRow; review column property accesses (e.g., row[\"ColumnName\"]).");
                    addChange($"{filePath}: converted '{name}(...)' → 'ProcessInputRow(SsisRow row, ...)'");
                    return visited;
                }

                if (name == "CreateNewOutputRows" && visited.ParameterList.Parameters.Count == 0)
                {
                    NeedsScriptSdkUsing = true;
                    visited = visited.WithParameterList(
                        SyntaxFactory.ParseParameterList("(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)")
                            .WithTrailingTrivia(visited.ParameterList.GetTrailingTrivia()));
                    addChange($"{filePath}: updated 'CreateNewOutputRows()' signature for VariaSourceComponent<SsisRow>");
                    return visited;
                }
            }

            return visited;
        }

        public override SyntaxNode? VisitExpressionStatement(ExpressionStatementSyntax node)
        {
            // Rewrite: Dts.TaskResult = <expr>; -> taskResult = <rewrittenExpr>; (only inside migrated Execute/Main)
            if (node.Expression is AssignmentExpressionSyntax assign
                && assign.Left.ToString().Equals("Dts.TaskResult", StringComparison.Ordinal))
            {
                if (!_inScriptTaskMain)
                {
                    addWarning(
                        filePath,
                        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        "Dts.TaskResult",
                        "Helper method assigns Dts.TaskResult outside Main(); return ScriptTaskResult to Execute(SsisTaskContext context).");
                    return base.VisitExpressionStatement(node);
                }

                var rewrittenRhs = RewriteTaskResultExpression(assign.Right);
                NeedsScriptSdkUsing = true;
                _rewroteTaskResultInMethod = true;
                addChange($"{filePath}: rewrote 'Dts.TaskResult = ...' → 'taskResult = ...'");
                return SyntaxFactory.ParseStatement($"taskResult = {rewrittenRhs};")
                    .WithTriviaFrom(node);
            }

            // Rewrite: Dts.Events.FireInformation(code, sub, desc, ...) -> context.Events.FireInformation(code, sub, desc);
            if (node.Expression is InvocationExpressionSyntax inv
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Expression.ToString().Equals("Dts.Events", StringComparison.Ordinal))
            {
                var method = ma.Name.Identifier.Text;
                if (method is "FireInformation" or "FireWarning" or "FireError")
                {
                    if (!_inScriptTaskMain)
                    {
                        addWarning(
                            filePath,
                            node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                            $"Dts.Events.{method}",
                            $"Helper method calls Dts.Events.{method} outside Main(); pass SsisTaskContext context and call context.Events.{method}(...).");
                        return base.VisitExpressionStatement(node);
                    }

                    var args = inv.ArgumentList.Arguments;
                    var codeArg = args.Count >= 1 ? Visit(args[0].Expression)!.ToString() : "0";
                    var subArg = args.Count >= 2 ? Visit(args[1].Expression)!.ToString() : "\"\"";
                    var descArg = args.Count >= 3 ? Visit(args[2].Expression)!.ToString() : "\"\"";
                    NeedsScriptSdkUsing = true;
                    addChange($"{filePath}: rewrote 'Dts.Events.{method}(...)' → 'context.Events.{method}({codeArg}, {subArg}, {descArg})'");
                    return SyntaxFactory.ParseStatement($"context.Events.{method}({codeArg}, {subArg}, {descArg});")
                        .WithTriviaFrom(node);
                }
            }

            return base.VisitExpressionStatement(node);
        }

        public override SyntaxNode? VisitMemberAccessExpression(MemberAccessExpressionSyntax node)
        {
            // Rewrite: Dts.Variables["User::Foo"].Value -> context.Variables["User::Foo"]
            if (node.Name.Identifier.Text == "Value"
                && node.Expression is ElementAccessExpressionSyntax elem
                && elem.Expression.ToString().Equals("Dts.Variables", StringComparison.Ordinal))
            {
                if (!_inScriptTaskMain)
                {
                    addWarning(
                        filePath,
                        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        "Dts.Variables",
                        "Helper method accesses Dts.Variables outside Main(); pass SsisTaskContext context and use context.Variables[...].");
                    return base.VisitMemberAccessExpression(node);
                }

                NeedsScriptSdkUsing = true;
                var arg = Visit(elem.ArgumentList)!.ToString();
                addChange($"{filePath}: rewrote 'Dts.Variables{arg}.Value' → 'context.Variables{arg}'");
                return SyntaxFactory.ParseExpression($"context.Variables{arg}").WithTriviaFrom(node);
            }

            // Warn on Dts.Connections[...].AcquireConnection(...)
            if (node.Name.Identifier.Text == "AcquireConnection"
                && node.Expression.ToString().StartsWith("Dts.Connections", StringComparison.Ordinal))
            {
                addWarning(
                    filePath,
                    node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                    "Dts.Connections.AcquireConnection",
                    "Review connection acquisition: Tier B exposes connection strings via context.Connections[\"Name\"].");
            }

            return base.VisitMemberAccessExpression(node);
        }

        private string RewriteTaskResultExpression(ExpressionSyntax expr)
        {
            var visitedExpr = (ExpressionSyntax)new ScriptResultsExprRewriter().Visit(Visit(expr)!)!;
            return visitedExpr.ToString();
        }

        private sealed class ScriptResultsExprRewriter : CSharpSyntaxRewriter
        {
            public override SyntaxNode? VisitCastExpression(CastExpressionSyntax node)
            {
                // Strip `(int)ScriptResults.Success` -> `ScriptTaskResult.Success`
                var visited = (CastExpressionSyntax)base.VisitCastExpression(node)!;
                if (visited.Type.ToString() is "int" or "Int32" or "System.Int32"
                    && visited.Expression.ToString().StartsWith("ScriptTaskResult.", StringComparison.Ordinal))
                {
                    return visited.Expression.WithTriviaFrom(visited);
                }
                return visited;
            }

            public override SyntaxNode? VisitMemberAccessExpression(MemberAccessExpressionSyntax node)
            {
                var visited = (MemberAccessExpressionSyntax)base.VisitMemberAccessExpression(node)!;
                var text = visited.ToString();
                if (text.Equals("ScriptResults.Success", StringComparison.Ordinal)
                    || text.EndsWith(".ScriptResults.Success", StringComparison.Ordinal)
                    || text.Equals("DTSExecResult.Success", StringComparison.Ordinal)
                    || text.EndsWith(".DTSExecResult.Success", StringComparison.Ordinal))
                {
                    return SyntaxFactory.ParseExpression("ScriptTaskResult.Success").WithTriviaFrom(visited);
                }
                if (text.Equals("ScriptResults.Failure", StringComparison.Ordinal)
                    || text.EndsWith(".ScriptResults.Failure", StringComparison.Ordinal)
                    || text.Equals("DTSExecResult.Failure", StringComparison.Ordinal)
                    || text.EndsWith(".DTSExecResult.Failure", StringComparison.Ordinal))
                {
                    return SyntaxFactory.ParseExpression("ScriptTaskResult.Failure").WithTriviaFrom(visited);
                }
                return visited;
            }
        }

        private sealed class BareReturnRewriter(string returnExpr = "taskResult") : CSharpSyntaxRewriter
        {
            public override SyntaxNode? VisitLocalFunctionStatement(LocalFunctionStatementSyntax node) => node;
            public override SyntaxNode? VisitSimpleLambdaExpression(SimpleLambdaExpressionSyntax node) => node;
            public override SyntaxNode? VisitParenthesizedLambdaExpression(ParenthesizedLambdaExpressionSyntax node) => node;
            public override SyntaxNode? VisitAnonymousMethodExpression(AnonymousMethodExpressionSyntax node) => node;

            public override SyntaxNode? VisitReturnStatement(ReturnStatementSyntax node)
            {
                if (node.Expression is null)
                {
                    return SyntaxFactory.ParseStatement($"return {returnExpr};").WithTriviaFrom(node);
                }
                return base.VisitReturnStatement(node);
            }
        }

        private sealed class BaseLifecycleCallRewriter(string methodName) : CSharpSyntaxRewriter
        {
            public override SyntaxNode? VisitInvocationExpression(InvocationExpressionSyntax node)
            {
                if (node.Expression is MemberAccessExpressionSyntax ma
                    && ma.Expression is BaseExpressionSyntax
                    && ma.Name.Identifier.Text == methodName
                    && node.ArgumentList.Arguments.Count == 0)
                {
                    return node.WithArgumentList(SyntaxFactory.ParseArgumentList("(context)"));
                }
                return base.VisitInvocationExpression(node);
            }
        }

        private sealed class RowParamRewriter(
            string oldName,
            string filePath,
            Action<string, int, string, string> addWarning) : CSharpSyntaxRewriter
        {
            public override SyntaxNode? VisitExpressionStatement(ExpressionStatementSyntax node)
            {
                // Rewrite: Row.Col_IsNull = true; -> row.SetNull("Col");
                if (node.Expression is AssignmentExpressionSyntax assign
                    && assign.Left is MemberAccessExpressionSyntax lhs
                    && lhs.Expression is IdentifierNameSyntax id
                    && id.Identifier.Text == oldName
                    && lhs.Name.Identifier.ValueText.Length > "_IsNull".Length
                    && lhs.Name.Identifier.ValueText.EndsWith("_IsNull", StringComparison.Ordinal))
                {
                    var col = lhs.Name.Identifier.ValueText[..^"_IsNull".Length];
                    var rhsText = assign.Right.ToString().Trim();
                    if (rhsText.Equals("true", StringComparison.Ordinal))
                    {
                        return SyntaxFactory.ParseStatement($"row.SetNull(\"{col}\");").WithTriviaFrom(node);
                    }

                    var safeRhs = rhsText.Replace("*/", "* /", StringComparison.Ordinal);
                    addWarning(
                        filePath,
                        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        lhs.ToString(),
                        $"Review '{lhs} = {rhsText}': SsisRow automatically clears NULL when assigning row[\"{col}\"] = value.");
                    return SyntaxFactory.EmptyStatement()
                        .WithLeadingTrivia(node.GetLeadingTrivia())
                        .WithTrailingTrivia(
                            SyntaxFactory.TriviaList(
                                SyntaxFactory.Space,
                                SyntaxFactory.Comment($"/* TODO: review {lhs} = {safeRhs}; */"))
                            .AddRange(node.GetTrailingTrivia()));
                }

                return base.VisitExpressionStatement(node);
            }

            public override SyntaxNode? VisitMemberAccessExpression(MemberAccessExpressionSyntax node)
            {
                if (node.Expression is IdentifierNameSyntax id && id.Identifier.Text == oldName)
                {
                    var prop = node.Name.Identifier.ValueText;

                    // Do not turn method calls like Row.DirectRowToErrorOutput() into row["DirectRowToErrorOutput"]().
                    if (node.Parent is InvocationExpressionSyntax inv && inv.Expression == node)
                    {
                        addWarning(
                            filePath,
                            node.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                            $"{oldName}.{prop}()",
                            $"Review buffer method '{oldName}.{prop}()': map to SsisRow / VariaOutputBuffer<SsisRow> API.");
                        return node.WithExpression(SyntaxFactory.IdentifierName("row").WithTriviaFrom(id));
                    }

                    if (prop.Length > "_IsNull".Length && prop.EndsWith("_IsNull", StringComparison.Ordinal))
                    {
                        var col = prop[..^"_IsNull".Length];
                        return SyntaxFactory.ParseExpression($"row.IsNull(\"{col}\")").WithTriviaFrom(node);
                    }

                    return SyntaxFactory.ParseExpression($"row[\"{prop}\"]").WithTriviaFrom(node);
                }
                return base.VisitMemberAccessExpression(node);
            }

            public override SyntaxNode? VisitIdentifierName(IdentifierNameSyntax node)
            {
                if (!string.Equals(oldName, "row", StringComparison.Ordinal)
                    && node.Identifier.Text == oldName
                    && !(node.Parent is MemberAccessExpressionSyntax ma && ma.Name == node)
                    && !(node.Parent is QualifiedNameSyntax qn && qn.Right == node)
                    && node.Parent is not (NameColonSyntax or NameEqualsSyntax))
                {
                    return SyntaxFactory.IdentifierName("row").WithTriviaFrom(node);
                }
                return base.VisitIdentifierName(node);
            }
        }
    }
}
