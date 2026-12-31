using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Text;
using System.Xml;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.CodeAnalysis.Text;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Bounded Roslyn <see cref="AdhocWorkspace"/> language engine for SSIS C# scripts and referenced
/// solution-local shared C# class libraries:
/// - Strict file count, per-file char (<= 1M), total char, and per-request cancellation bounds.
/// - Allowlisted metadata references only via <see cref="IScriptReferenceProvider"/> (pluggable seam for PR 4B).
/// - Explicitly refuses <c>#r</c> and <c>#load</c> scripting directives.
/// - <c>AnalyzerReferences</c> strictly disabled (empty); never uses <c>MSBuildWorkspace</c>.
/// - Zero SQL, Entra, or BigQuery secrets or dependencies.
/// </summary>
public sealed class ScriptLangWorkspaceEngine : IDisposable
{
    private static readonly CSharpParseOptions RegularParseOptions = new(
        languageVersion: LanguageVersion.Preview,
        documentationMode: DocumentationMode.Parse,
        kind: SourceCodeKind.Regular);

    private static readonly CSharpParseOptions ScriptDirectiveCheckParseOptions = new(
        languageVersion: LanguageVersion.Preview,
        documentationMode: DocumentationMode.None,
        kind: SourceCodeKind.Script);

    private static readonly XmlReaderSettings XmlDocReaderSettings = new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        MaxCharactersInDocument = 64 * 1024,
        IgnoreComments = true,
        IgnoreProcessingInstructions = true,
    };

    private static readonly SymbolDisplayFormat HoverDisplayFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters | SymbolDisplayGenericsOptions.IncludeVariance,
        memberOptions: SymbolDisplayMemberOptions.IncludeParameters
            | SymbolDisplayMemberOptions.IncludeType
            | SymbolDisplayMemberOptions.IncludeContainingType
            | SymbolDisplayMemberOptions.IncludeModifiers
            | SymbolDisplayMemberOptions.IncludeConstantValue,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType
            | SymbolDisplayParameterOptions.IncludeName
            | SymbolDisplayParameterOptions.IncludeDefaultValue
            | SymbolDisplayParameterOptions.IncludeParamsRefOut,
        propertyStyle: SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
        localOptions: SymbolDisplayLocalOptions.IncludeType,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes
            | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier);

    private static readonly SymbolDisplayFormat CompletionDetailFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypes,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName,
        propertyStyle: SymbolDisplayPropertyStyle.NameOnly,
        localOptions: SymbolDisplayLocalOptions.IncludeType,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes
            | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier);

    private static readonly string[] CSharpKeywords =
    [
        "abstract", "as", "async", "await", "base", "bool", "break", "byte", "case", "catch",
        "char", "checked", "class", "const", "continue", "decimal", "default", "delegate", "do",
        "double", "else", "enum", "event", "explicit", "extern", "false", "finally", "fixed",
        "float", "for", "foreach", "goto", "if", "implicit", "in", "int", "interface", "internal",
        "is", "lock", "long", "namespace", "new", "null", "object", "operator", "out", "override",
        "params", "private", "protected", "public", "readonly", "record", "ref", "return", "sbyte",
        "sealed", "short", "sizeof", "stackalloc", "static", "string", "struct", "switch", "this",
        "throw", "true", "try", "typeof", "uint", "ulong", "unchecked", "unsafe", "ushort", "using",
        "var", "virtual", "void", "volatile", "while", "yield",
    ];

    private readonly IScriptReferenceProvider referenceProvider;
    private readonly int maxSessions;
    private readonly int maxFilesPerSession;
    private readonly int maxFileChars;
    private readonly long maxTotalChars;
    private readonly TimeSpan defaultOperationTimeout;
    private readonly object sessionsGate = new();
    private readonly HashSet<string> openingSessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SessionState> sessions = new(StringComparer.Ordinal);
    private long directiveValidationParseCount;
    private bool disposed;

    public ScriptLangWorkspaceEngine(
        IScriptReferenceProvider? referenceProvider = null,
        int maxSessions = ScriptLangLimits.MaxSessions,
        int maxFilesPerSession = ScriptLangLimits.MaxFilesPerSession,
        int maxFileChars = ScriptLangLimits.MaxFileChars,
        long maxTotalChars = ScriptLangLimits.MaxTotalChars,
        TimeSpan? defaultOperationTimeout = null)
    {
        this.referenceProvider = referenceProvider ?? new DefaultScriptReferenceProvider();
        this.maxSessions = Math.Clamp(maxSessions, 1, ScriptLangLimits.MaxSessions);
        this.maxFilesPerSession = Math.Clamp(maxFilesPerSession, 1, ScriptLangLimits.MaxFilesPerSession);
        this.maxFileChars = Math.Clamp(maxFileChars, 128, ScriptLangLimits.MaxFileChars);
        this.maxTotalChars = Math.Clamp(maxTotalChars, 256, ScriptLangLimits.MaxTotalChars);
        this.defaultOperationTimeout = defaultOperationTimeout ?? TimeSpan.FromMilliseconds(ScriptLangLimits.DefaultRequestTimeoutMs);
    }

    public int ActiveSessions => sessions.Count;
    public int MaxSessions => maxSessions;
    public bool AnalyzersEnabled => false;

    /// <summary>
    /// Number of times directive validation had to invoke the fallback Roslyn Script parse because a line
    /// matched a candidate <c>#r</c> or <c>#load</c> prefix (0 for normal C# edits).
    /// </summary>
    public long DirectiveValidationParseCount => Volatile.Read(ref directiveValidationParseCount);

    public ScriptLangHealthResponse GetHealth() => new(
        Runtime: System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription,
        RoslynVersion: typeof(CSharpCompilation).Assembly.GetName().Version?.ToString() ?? "unknown",
        ActiveSessions: sessions.Count,
        MaxSessions: maxSessions,
        AnalyzersEnabled: false);

    public Task<ScriptLangOpenSessionResponse> OpenSessionAsync(
        ScriptLangOpenSessionRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();
        cancellationToken.ThrowIfCancellationRequested();

        using var scope = CreateOperationScope(cancellationToken);
        var ct = scope.Token;

        var projectName = ScriptLangPathGuard.ValidateProjectName(request.ProjectName);
        var sessionId = string.IsNullOrWhiteSpace(request.SessionId)
            ? Guid.NewGuid().ToString("N")
            : ValidateSessionId(request.SessionId);

        if (request.Files is null || request.Files.Count == 0)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "At least one script file is required.");
        }

        var sharedLibs = request.SharedLibraries ?? [];
        if (sharedLibs.Count > ScriptLangLimits.MaxSharedLibraries)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.LimitExceeded,
                $"Shared library count exceeds maximum of {ScriptLangLimits.MaxSharedLibraries}.");
        }

        var tier = string.IsNullOrWhiteSpace(request.Tier) ? "tierA" : request.Tier.Trim();
        if (tier is not ("tierA" or "tierB"))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, $"Unsupported script tier '{tier}'.");
        }

        var reserved = false;
        lock (sessionsGate)
        {
            ThrowIfDisposed();
            var replacingExisting = sessions.ContainsKey(sessionId);
            if (!replacingExisting && !openingSessions.Contains(sessionId) && sessions.Count + openingSessions.Count >= maxSessions)
            {
                throw new ScriptLangException(
                    ScriptLangErrorCodes.Busy,
                    $"Active script language sessions reached maximum of {maxSessions}. Close an open script tab first.");
            }
            if (!replacingExisting && openingSessions.Add(sessionId))
            {
                reserved = true;
            }
        }

        var tfm = string.IsNullOrWhiteSpace(request.TargetFramework) ? "net472" : request.TargetFramework.Trim();
        var allowlistedRefs = request.AllowlistedReferencePaths ?? [];

        AdhocWorkspace? workspace = null;
        try
        {
            ct.ThrowIfCancellationRequested();
            var resolvedRefs = referenceProvider.ResolveReferences(
                new ScriptReferenceRequest(tier, tfm, request.TargetServerVersion, allowlistedRefs, request.OptionalReferences),
                ct);

            var totalFiles = 0;
            long totalChars = 0;

            workspace = new AdhocWorkspace();
            var projectMap = new Dictionary<string, ProjectId>(StringComparer.OrdinalIgnoreCase);
            var docLookup = new Dictionary<DocumentKey, DocumentId>();
            var reverseDocLookup = new Dictionary<DocumentId, DocumentKey>();
            var readOnlyDocs = new HashSet<DocumentKey>();
            var docCharLengths = new Dictionary<DocumentKey, int>();

            var sharedProjectReferences = new List<ProjectReference>();
            var seenSharedIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ScriptLangLimits.PrimaryProjectId };

            // 1. Add solution-local shared C# class libraries as secondary projects in AdhocWorkspace.
            foreach (var lib in sharedLibs)
            {
                ct.ThrowIfCancellationRequested();
                var libProjectIdKey = ScriptLangPathGuard.ValidateProjectId(lib.ProjectId);
                if (!seenSharedIds.Add(libProjectIdKey))
                {
                    throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, $"Duplicate shared library projectId '{libProjectIdKey}'.");
                }
                var libName = ScriptLangPathGuard.ValidateProjectName(lib.Name);
                _ = ScriptLangPathGuard.NormalizeRelativePath(lib.RootRelativePath);

                var libProjectId = ProjectId.CreateNewId(debugName: libName);
                var libInfo = ProjectInfo.Create(
                    id: libProjectId,
                    version: VersionStamp.Create(),
                    name: libName,
                    assemblyName: libName,
                    language: LanguageNames.CSharp,
                    compilationOptions: CreateCompilationOptions(),
                    parseOptions: RegularParseOptions,
                    metadataReferences: resolvedRefs.References,
                    analyzerReferences: ImmutableArray<AnalyzerReference>.Empty);

                workspace.AddProject(libInfo);
                projectMap[libProjectIdKey] = libProjectId;
                sharedProjectReferences.Add(new ProjectReference(libProjectId));

                AddProjectDocuments(
                    workspace,
                    libProjectId,
                    libProjectIdKey,
                    lib.Files ?? [],
                    docLookup,
                    reverseDocLookup,
                    readOnlyDocs,
                    docCharLengths,
                    ref totalFiles,
                    ref totalChars,
                    ct);
            }

            // 2. Add the primary SSIS script project referencing all solution-local shared C# libraries.
            var primaryProjectId = ProjectId.CreateNewId(debugName: projectName);
            var primaryInfo = ProjectInfo.Create(
                id: primaryProjectId,
                version: VersionStamp.Create(),
                name: projectName,
                assemblyName: projectName,
                language: LanguageNames.CSharp,
                compilationOptions: CreateCompilationOptions(),
                parseOptions: RegularParseOptions,
                metadataReferences: resolvedRefs.References,
                projectReferences: sharedProjectReferences,
                analyzerReferences: ImmutableArray<AnalyzerReference>.Empty);

            workspace.AddProject(primaryInfo);
            projectMap[ScriptLangLimits.PrimaryProjectId] = primaryProjectId;

            AddProjectDocuments(
                workspace,
                primaryProjectId,
                ScriptLangLimits.PrimaryProjectId,
                request.Files,
                docLookup,
                reverseDocLookup,
                readOnlyDocs,
                docCharLengths,
                ref totalFiles,
                ref totalChars,
                ct);

            SessionState? createdSession = null;
            try
            {
                createdSession = new SessionState(
                    sessionId,
                    workspace,
                    projectMap,
                    docLookup,
                    reverseDocLookup,
                    readOnlyDocs,
                    docCharLengths,
                    totalChars);
                // Ownership of workspace transfers to createdSession; avoid double-disposal in catch blocks.
                workspace = null;

                SessionState? previous = null;
                SessionState registered;
                lock (sessionsGate)
                {
                    if (reserved)
                    {
                        openingSessions.Remove(sessionId);
                        reserved = false;
                    }
                    ThrowIfDisposed();
                    if (!sessions.ContainsKey(sessionId) && sessions.Count >= maxSessions)
                    {
                        throw new ScriptLangException(
                            ScriptLangErrorCodes.Busy,
                            $"Active script language sessions reached maximum of {maxSessions}. Close an open script tab first.");
                    }
                    sessions.TryRemove(sessionId, out previous);
                    sessions[sessionId] = createdSession;
                    registered = createdSession;
                    createdSession = null;
                }
                previous?.Dispose();

                return Task.FromResult(new ScriptLangOpenSessionResponse(
                    SessionId: sessionId,
                    Version: registered.Version,
                    FileCount: totalFiles,
                    SharedLibraryCount: sharedLibs.Count,
                    ReferenceCount: resolvedRefs.References.Count,
                    ReferenceNames: resolvedRefs.ReferenceNames));
            }
            catch
            {
                createdSession?.Dispose();
                throw;
            }
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            workspace?.Dispose();
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
        catch
        {
            workspace?.Dispose();
            throw;
        }
        finally
        {
            if (reserved)
            {
                lock (sessionsGate)
                {
                    openingSessions.Remove(sessionId);
                }
            }
        }
    }

    public Task<ScriptLangUpdateDocumentResponse> UpdateDocumentAsync(
        ScriptLangUpdateDocumentRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();

        using var scope = CreateOperationScope(cancellationToken);
        var ct = scope.Token;
        try
        {
            ct.ThrowIfCancellationRequested();

            var session = GetSession(request.SessionId);
            var projectIdKey = ScriptLangPathGuard.ValidateProjectId(request.ProjectId);
            var relativePath = ScriptLangPathGuard.NormalizeRelativePath(request.RelativePath);
            var content = request.Content ?? string.Empty;
            if (request.DocumentVersion is < 0)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "DocumentVersion must be >= 0.");
            }

            // Capture arrival sequence before validation so a slower older edit can never overwrite a faster newer edit.
            var editSequence = session.NextEditSequence();

            ValidateContentAndDirectives(relativePath, content, ct);

            lock (session.Gate)
            {
                session.ThrowIfDisposed();
                if (!session.Projects.TryGetValue(projectIdKey, out var roslynProjectId))
                {
                    throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Project '{projectIdKey}' was not found in session.");
                }

                var key = new DocumentKey(projectIdKey, relativePath);
                if (session.ReadOnlyDocs.Contains(key))
                {
                    throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, $"Generated file '{relativePath}' is read-only.");
                }

                var isStale = false;
                if (request.DocumentVersion is { } docVersion)
                {
                    if (session.LastAppliedDocumentVersion.TryGetValue(key, out var appliedDocVersion)
                        && docVersion <= appliedDocVersion)
                    {
                        isStale = true;
                    }
                }
                else if (session.LastAppliedEditSequence.TryGetValue(key, out var appliedSeq)
                    && editSequence < appliedSeq)
                {
                    isStale = true;
                }

                if (isStale)
                {
                    return Task.FromResult(new ScriptLangUpdateDocumentResponse(
                        SessionId: session.SessionId,
                        Version: session.Version,
                        FileCount: session.DocLookup.Count));
                }

                var previousLength = session.DocCharLengths.TryGetValue(key, out var existingLen) ? existingLen : 0;
                var isNew = !session.DocLookup.ContainsKey(key);
                if (isNew && session.DocLookup.Count + 1 > maxFilesPerSession)
                {
                    throw new ScriptLangException(
                        ScriptLangErrorCodes.LimitExceeded,
                        $"Session exceeds maximum of {maxFilesPerSession} source files.");
                }
                var nextTotalChars = session.TotalChars - previousLength + content.Length;
                if (nextTotalChars > maxTotalChars)
                {
                    throw new ScriptLangException(
                        ScriptLangErrorCodes.LimitExceeded,
                        $"Session exceeds total character limit of {maxTotalChars:N0}.");
                }

                var sourceText = SourceText.From(content, Encoding.UTF8);
                if (session.DocLookup.TryGetValue(key, out var existingDocId))
                {
                    var updated = session.Workspace.CurrentSolution.WithDocumentText(existingDocId, sourceText);
                    session.Workspace.TryApplyChanges(updated);
                }
                else
                {
                    var docId = DocumentId.CreateNewId(roslynProjectId, debugName: relativePath);
                    var docInfo = DocumentInfo.Create(
                        id: docId,
                        name: Path.GetFileName(relativePath),
                        loader: TextLoader.From(TextAndVersion.Create(sourceText, VersionStamp.Create(), relativePath)),
                        filePath: relativePath);
                    session.Workspace.AddDocument(docInfo);
                    session.DocLookup[key] = docId;
                    session.ReverseDocLookup[docId] = key;
                }

                session.DocCharLengths[key] = content.Length;
                session.TotalChars = nextTotalChars;
                if (!session.LastAppliedEditSequence.TryGetValue(key, out var prevSeq) || editSequence > prevSeq)
                {
                    session.LastAppliedEditSequence[key] = editSequence;
                }
                if (request.DocumentVersion is { } appliedVersion)
                {
                    session.LastAppliedDocumentVersion[key] = appliedVersion;
                }
                session.Version++;

                return Task.FromResult(new ScriptLangUpdateDocumentResponse(
                    SessionId: session.SessionId,
                    Version: session.Version,
                    FileCount: session.DocLookup.Count));
            }
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
    }

    public async Task<ScriptLangDiagnosticsResponse> GetDiagnosticsAsync(
        ScriptLangDiagnosticsRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();

        using var scope = CreateOperationScope(cancellationToken);
        var session = GetSession(request.SessionId);
        var filterProject = request.ProjectId is not null ? ScriptLangPathGuard.ValidateProjectId(request.ProjectId) : null;
        var filterPath = request.RelativePath is not null ? ScriptLangPathGuard.NormalizeRelativePath(request.RelativePath) : null;

        Solution solution;
        int version;
        Dictionary<string, ProjectId> projectsSnapshot;
        Dictionary<DocumentId, DocumentKey> reverseSnapshot;
        CancellationTokenSource linked;

        lock (session.Gate)
        {
            session.ThrowIfDisposed();
            solution = session.Workspace.CurrentSolution;
            version = session.Version;
            projectsSnapshot = new Dictionary<string, ProjectId>(session.Projects, StringComparer.OrdinalIgnoreCase);
            reverseSnapshot = new Dictionary<DocumentId, DocumentKey>(session.ReverseDocLookup);
            linked = CancellationTokenSource.CreateLinkedTokenSource(scope.Token, session.LifetimeToken);
        }

        using var linkedGuard = linked;
        var ct = linked.Token;

        try
        {
            var items = new List<ScriptLangDiagnosticItem>();
            var truncated = false;

            foreach (var (projectKey, roslynProjectId) in projectsSnapshot.OrderBy(p => p.Key, StringComparer.OrdinalIgnoreCase))
            {
                ct.ThrowIfCancellationRequested();
                if (filterProject is not null && !projectKey.Equals(filterProject, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var project = solution.GetProject(roslynProjectId);
                if (project is null)
                {
                    continue;
                }

                var compilation = await project.GetCompilationAsync(ct).ConfigureAwait(false);
                if (compilation is null)
                {
                    continue;
                }

                foreach (var diag in compilation.GetDiagnostics(ct))
                {
                    ct.ThrowIfCancellationRequested();
                    if (diag.Severity == DiagnosticSeverity.Hidden || diag.IsSuppressed)
                    {
                        continue;
                    }
                    if (diag.Id is "CS5001" or "CS8019")
                    {
                        // Library compilation mode never requires Main, and unnecessary usings are noise while typing.
                        continue;
                    }

                    string relPath;
                    string ownerProject = projectKey;
                    int startLine = 1, startCol = 1, endLine = 1, endCol = 1;

                    if (diag.Location.IsInSource && diag.Location.SourceTree is { } tree)
                    {
                        var doc = solution.GetDocument(tree);
                        if (doc is not null && reverseSnapshot.TryGetValue(doc.Id, out var key))
                        {
                            ownerProject = key.ProjectId;
                            relPath = key.RelativePath;
                        }
                        else
                        {
                            relPath = string.IsNullOrEmpty(tree.FilePath) ? "ScriptMain.cs" : tree.FilePath;
                        }

                        var span = diag.Location.GetLineSpan();
                        startLine = span.StartLinePosition.Line + 1;
                        startCol = span.StartLinePosition.Character + 1;
                        endLine = span.EndLinePosition.Line + 1;
                        endCol = span.EndLinePosition.Character + 1;
                    }
                    else
                    {
                        relPath = "ScriptMain.cs";
                    }

                    if (filterPath is not null && !relPath.Equals(filterPath, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    if (items.Count >= ScriptLangLimits.MaxDiagnostics)
                    {
                        truncated = true;
                        break;
                    }

                    items.Add(new ScriptLangDiagnosticItem(
                        ProjectId: ownerProject,
                        RelativePath: relPath,
                        Id: diag.Id,
                        Severity: diag.Severity switch
                        {
                            DiagnosticSeverity.Error => "error",
                            DiagnosticSeverity.Warning => "warning",
                            _ => "info",
                        },
                        Message: diag.GetMessage(),
                        StartLine: startLine,
                        StartColumn: startCol,
                        EndLine: endLine,
                        EndColumn: endCol));
                }

                // Append Roslyn semantic contract diagnostics for primary project shared scripts ([SsisInput]/[SsisOutput]/[InputColumn]/[OutputColumn]).
                if (!truncated && projectKey.Equals(ScriptLangLimits.PrimaryProjectId, StringComparison.OrdinalIgnoreCase))
                {
                    CollectContractDiagnostics(compilation, solution, reverseSnapshot, filterPath, items, ref truncated, ct);
                }

                if (truncated)
                {
                    break;
                }
            }

            return new ScriptLangDiagnosticsResponse(session.SessionId, version, items, truncated);
        }
        catch (ObjectDisposedException)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (session.IsDisposed && !scope.Token.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
    }

    public async Task<ScriptLangCompleteResponse> CompleteAsync(
        ScriptLangPositionRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();

        using var scope = CreateOperationScope(cancellationToken);
        var (session, _, document, version, _, linked) = ResolveDocumentSnapshot(request, scope.Token);
        using var linkedGuard = linked;
        var ct = linked.Token;

        try
        {
            var text = await document.GetTextAsync(ct).ConfigureAwait(false);
            var position = ToOffset(text, request.Line, request.Column);
            var tree = await document.GetSyntaxTreeAsync(ct).ConfigureAwait(false);
            var semanticModel = await document.GetSemanticModelAsync(ct).ConfigureAwait(false);

            if (tree is null || semanticModel is null)
            {
                return new ScriptLangCompleteResponse(session.SessionId, version, [], IsIncomplete: false);
            }

            var root = await tree.GetRootAsync(ct).ConfigureAwait(false);
            var prefix = ExtractIdentifierPrefix(text, position);
            var memberTarget = TryFindMemberAccessContainer(root, semanticModel, text, position, ct);

            var candidates = new List<CompletionCandidate>(256);
            var seenSymbols = new HashSet<SymbolDedupeKey>();

            if (memberTarget.IsMemberAccess)
            {
                if (memberTarget.Container is not null)
                {
                    var symbols = memberTarget.Mode switch
                    {
                        MemberAccessMode.NamespaceMember => semanticModel.LookupNamespacesAndTypes(
                            position: memberTarget.LookupPosition,
                            container: memberTarget.Container),
                        MemberAccessMode.StaticTypeMember => semanticModel.LookupSymbols(
                            position: memberTarget.LookupPosition,
                            container: memberTarget.Container,
                            includeReducedExtensionMethods: false),
                        _ => semanticModel.LookupSymbols(
                            position: memberTarget.LookupPosition,
                            container: memberTarget.Container,
                            includeReducedExtensionMethods: true),
                    };

                    CollectSymbolCandidates(symbols, prefix, memberTarget.Mode, candidates, seenSymbols, ct);
                }
            }
            else
            {
                var symbols = semanticModel.LookupSymbols(position);
                CollectSymbolCandidates(symbols, prefix, MemberAccessMode.Any, candidates, seenSymbols, ct);

                var nsAndTypes = semanticModel.LookupNamespacesAndTypes(position);
                CollectSymbolCandidates(nsAndTypes, prefix, MemberAccessMode.Any, candidates, seenSymbols, ct);

                foreach (var kw in CSharpKeywords)
                {
                    if (!MatchesPrefix(kw, prefix))
                    {
                        continue;
                    }
                    candidates.Add(new CompletionCandidate(
                        Symbol: null,
                        Label: kw,
                        PrefixRankValue: PrefixRank(kw, prefix),
                        SortOrder: 90));
                }
            }

            candidates.Sort(static (a, b) =>
            {
                var cmp = a.PrefixRankValue.CompareTo(b.PrefixRankValue);
                if (cmp != 0)
                {
                    return cmp;
                }
                cmp = a.SortOrder.CompareTo(b.SortOrder);
                if (cmp != 0)
                {
                    return cmp;
                }
                return StringComparer.OrdinalIgnoreCase.Compare(a.Label, b.Label);
            });

            var isIncomplete = candidates.Count > ScriptLangLimits.MaxCompletions;
            var limit = Math.Min(candidates.Count, ScriptLangLimits.MaxCompletions);
            var items = new List<ScriptLangCompletionItem>(limit);

            // Format display signatures and parse XML docs ONLY for the <= MaxCompletions ranked winners.
            for (var i = 0; i < limit; i++)
            {
                ct.ThrowIfCancellationRequested();
                var candidate = candidates[i];
                if (candidate.Symbol is { } sym)
                {
                    var kind = MapCompletionKind(sym);
                    var detail = sym.ToDisplayString(CompletionDetailFormat);
                    var doc = ExtractXmlDocSummary(sym.GetDocumentationCommentXml(cancellationToken: ct));

                    items.Add(new ScriptLangCompletionItem(
                        Label: candidate.Label,
                        Kind: kind,
                        Detail: detail,
                        Documentation: doc,
                        InsertText: candidate.Label,
                        SortOrder: candidate.SortOrder));
                }
                else
                {
                    items.Add(new ScriptLangCompletionItem(
                        Label: candidate.Label,
                        Kind: "keyword",
                        Detail: "C# keyword",
                        Documentation: null,
                        InsertText: candidate.Label,
                        SortOrder: candidate.SortOrder));
                }
            }

            return new ScriptLangCompleteResponse(session.SessionId, version, items, isIncomplete);
        }
        catch (ObjectDisposedException)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (session.IsDisposed && !scope.Token.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
    }

    public async Task<ScriptLangHoverResponse> HoverAsync(
        ScriptLangPositionRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();

        using var scope = CreateOperationScope(cancellationToken);
        var (session, _, document, version, _, linked) = ResolveDocumentSnapshot(request, scope.Token);
        using var linkedGuard = linked;
        var ct = linked.Token;

        try
        {
            var text = await document.GetTextAsync(ct).ConfigureAwait(false);
            var position = ToOffset(text, request.Line, request.Column);

            var (symbol, tokenSpan) = await ResolveSymbolAtPositionAsync(document, text, position, ct).ConfigureAwait(false);
            if (symbol is null)
            {
                return new ScriptLangHoverResponse(session.SessionId, version, Found: false, null, null, null, null, 0, 0, 0, 0);
            }

            var signature = symbol.ToDisplayString(HoverDisplayFormat);
            var kind = MapSymbolKind(symbol);
            var containing = symbol.ContainingType?.ToDisplayString(SymbolDisplayFormat.CSharpShortErrorMessageFormat)
                ?? symbol.ContainingNamespace?.ToDisplayString();
            var docSummary = ExtractXmlDocSummary(symbol.GetDocumentationCommentXml(cancellationToken: ct));

            var lineSpan = text.Lines.GetLinePositionSpan(tokenSpan);
            return new ScriptLangHoverResponse(
                SessionId: session.SessionId,
                Version: version,
                Found: true,
                Signature: signature,
                SymbolKind: kind,
                ContainingSymbol: string.IsNullOrWhiteSpace(containing) ? null : containing,
                Documentation: docSummary,
                StartLine: lineSpan.Start.Line + 1,
                StartColumn: lineSpan.Start.Character + 1,
                EndLine: lineSpan.End.Line + 1,
                EndColumn: lineSpan.End.Character + 1);
        }
        catch (ObjectDisposedException)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (session.IsDisposed && !scope.Token.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
    }

    public async Task<ScriptLangDefinitionResponse> GoToDefinitionAsync(
        ScriptLangPositionRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ThrowIfDisposed();

        using var scope = CreateOperationScope(cancellationToken);
        var (session, solution, document, version, reverseLookup, linked) = ResolveDocumentSnapshot(request, scope.Token);
        using var linkedGuard = linked;
        var ct = linked.Token;

        try
        {
            var text = await document.GetTextAsync(ct).ConfigureAwait(false);
            var position = ToOffset(text, request.Line, request.Column);

            var (symbol, _) = await ResolveSymbolAtPositionAsync(document, text, position, ct).ConfigureAwait(false);
            if (symbol is null)
            {
                return new ScriptLangDefinitionResponse(session.SessionId, version, Found: false, null, null, null, 0, 0, 0, 0);
            }

            // Resolve source definition across primary project AND secondary solution-local shared C# libraries.
            var sourceSymbol = await SymbolFinder.FindSourceDefinitionAsync(symbol, solution, ct).ConfigureAwait(false)
                ?? symbol.OriginalDefinition
                ?? symbol;

            var syntaxRef = sourceSymbol.DeclaringSyntaxReferences.FirstOrDefault()
                ?? symbol.DeclaringSyntaxReferences.FirstOrDefault();

            if (syntaxRef is null)
            {
                return new ScriptLangDefinitionResponse(session.SessionId, version, Found: false, null, null, sourceSymbol.Name, 0, 0, 0, 0);
            }

            var targetDoc = solution.GetDocument(syntaxRef.SyntaxTree);
            if (targetDoc is null || !reverseLookup.TryGetValue(targetDoc.Id, out var targetKey))
            {
                return new ScriptLangDefinitionResponse(session.SessionId, version, Found: false, null, null, sourceSymbol.Name, 0, 0, 0, 0);
            }

            var declNode = await syntaxRef.GetSyntaxAsync(ct).ConfigureAwait(false);
            var nameLocation = sourceSymbol.Locations.FirstOrDefault(loc => loc.IsInSource && loc.SourceTree == syntaxRef.SyntaxTree)
                ?? declNode.GetLocation();
            var lineSpan = nameLocation.GetLineSpan();

            return new ScriptLangDefinitionResponse(
                SessionId: session.SessionId,
                Version: version,
                Found: true,
                ProjectId: targetKey.ProjectId,
                RelativePath: targetKey.RelativePath,
                SymbolName: sourceSymbol.Name,
                StartLine: lineSpan.StartLinePosition.Line + 1,
                StartColumn: lineSpan.StartLinePosition.Character + 1,
                EndLine: lineSpan.EndLinePosition.Line + 1,
                EndColumn: lineSpan.EndLinePosition.Character + 1);
        }
        catch (ObjectDisposedException)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (session.IsDisposed && !scope.Token.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
        }
        catch (OperationCanceledException) when (scope.UsesInternalTimeout && !cancellationToken.IsCancellationRequested)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.");
        }
    }

    public ScriptLangCloseSessionResponse CloseSession(ScriptLangCloseSessionRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.IsNullOrWhiteSpace(request.SessionId))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "SessionId is required.");
        }
        SessionState? session;
        lock (sessionsGate)
        {
            sessions.TryRemove(request.SessionId, out session);
        }
        if (session is not null)
        {
            session.Dispose();
            return new ScriptLangCloseSessionResponse(request.SessionId, Closed: true);
        }
        return new ScriptLangCloseSessionResponse(request.SessionId, Closed: false);
    }

    /// <summary>Exposes the current project analyzer counts for unit verification (always 0).</summary>
    public int GetAnalyzerReferenceCount(string sessionId)
    {
        var session = GetSession(sessionId);
        lock (session.Gate)
        {
            session.ThrowIfDisposed();
            return session.Workspace.CurrentSolution.Projects.Sum(static p => p.AnalyzerReferences.Count);
        }
    }

    public void Dispose()
    {
        List<SessionState> toDispose;
        lock (sessionsGate)
        {
            if (disposed)
            {
                return;
            }
            disposed = true;
            openingSessions.Clear();
            toDispose = [];
            foreach (var id in sessions.Keys.ToArray())
            {
                if (sessions.TryRemove(id, out var session))
                {
                    toDispose.Add(session);
                }
            }
        }
        foreach (var session in toDispose)
        {
            session.Dispose();
        }
    }

    private static CSharpCompilationOptions CreateCompilationOptions() => new(
        outputKind: OutputKind.DynamicallyLinkedLibrary,
        nullableContextOptions: NullableContextOptions.Enable,
        concurrentBuild: false);

    private static void CollectContractDiagnostics(
        Compilation compilation,
        Solution solution,
        Dictionary<DocumentId, DocumentKey> reverseSnapshot,
        string? filterPath,
        List<ScriptLangDiagnosticItem> items,
        ref bool truncated,
        CancellationToken ct)
    {
        foreach (var tree in compilation.SyntaxTrees)
        {
            ct.ThrowIfCancellationRequested();
            if (truncated) break;

            var doc = solution.GetDocument(tree);
            string ownerProject = ScriptLangLimits.PrimaryProjectId;
            string relPath;
            if (doc is not null && reverseSnapshot.TryGetValue(doc.Id, out var docKey))
            {
                ownerProject = docKey.ProjectId;
                relPath = docKey.RelativePath;
            }
            else
            {
                relPath = string.IsNullOrEmpty(tree.FilePath) ? "ScriptMain.cs" : tree.FilePath;
            }

            if (relPath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)) continue;
            if (filterPath is not null && !relPath.Equals(filterPath, StringComparison.OrdinalIgnoreCase)) continue;

            var root = tree.GetRoot(ct);
            var semanticModel = compilation.GetSemanticModel(tree);

            foreach (var typeDecl in root.DescendantNodes().OfType<ClassDeclarationSyntax>())
            {
                ct.ThrowIfCancellationRequested();
                var seenSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var hasAnyContractAttr = false;

                foreach (var member in typeDecl.Members)
                {
                    foreach (var attrList in member.AttributeLists)
                    {
                        foreach (var attr in attrList.Attributes)
                        {
                            var contractKind = ClassifyContractAttributeName(attr.Name.ToString());
                            if (contractKind is null) continue;
                            hasAnyContractAttr = true;

                            var span = attr.GetLocation().GetLineSpan();
                            var startLine = span.StartLinePosition.Line + 1;
                            var startCol = span.StartLinePosition.Character + 1;
                            var endLine = span.EndLinePosition.Line + 1;
                            var endCol = span.EndLinePosition.Character + 1;

                            if (member is not PropertyDeclarationSyntax propDecl)
                            {
                                AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_001", "error",
                                    $"[{contractKind}] can only be applied to a public non-static property.",
                                    startLine, startCol, endLine, endCol);
                                continue;
                            }

                            var propSymbol = semanticModel.GetDeclaredSymbol(propDecl, ct);
                            if (propSymbol is null) continue;

                            if (propSymbol.DeclaredAccessibility != Accessibility.Public || propSymbol.IsStatic)
                            {
                                AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_001", "error",
                                    $"Contract property '{propSymbol.Name}' with [{contractKind}] must be public and non-static.",
                                    startLine, startCol, endLine, endCol);
                                continue;
                            }

                            var slotName = ExtractContractSlotName(attr, propSymbol.Name);
                            if (contractKind is "SsisInput" or "InputColumn"
                                && (propSymbol.SetMethod is null || propSymbol.SetMethod.DeclaredAccessibility != Accessibility.Public))
                            {
                                AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_002", "error",
                                    $"[{contractKind}] property '{propSymbol.Name}' requires a public setter so the generated adapter can bind values.",
                                    startLine, startCol, endLine, endCol);
                            }

                            if (contractKind is "SsisOutput" or "OutputColumn"
                                && (propSymbol.GetMethod is null || propSymbol.GetMethod.DeclaredAccessibility != Accessibility.Public))
                            {
                                AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_003", "error",
                                    $"[{contractKind}] property '{propSymbol.Name}' requires a public getter so the generated adapter can read output values.",
                                    startLine, startCol, endLine, endCol);
                            }

                            var dedupeKey = $"{contractKind}:{slotName}";
                            if (!seenSlots.Add(dedupeKey))
                            {
                                AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_004", "error",
                                    $"Duplicate [{contractKind}] slot '{slotName}' declared on '{typeDecl.Identifier.Text}'.",
                                    startLine, startCol, endLine, endCol);
                            }
                        }
                    }
                }

                if (hasAnyContractAttr && !HasRecognizedContractEntryPoint(typeDecl, semanticModel, ct))
                {
                    var span = typeDecl.Identifier.GetLocation().GetLineSpan();
                    AddContractDiag(items, ref truncated, ownerProject, relPath, "VARIA_CONTRACT_005", "warning",
                        $"Class '{typeDecl.Identifier.Text}' declares SSIS contract attributes but has no Execute(), ProcessRow(ContractRow), or VariaScriptTask/VariaTransformComponent entry point.",
                        span.StartLinePosition.Line + 1,
                        span.StartLinePosition.Character + 1,
                        span.EndLinePosition.Line + 1,
                        span.EndLinePosition.Character + 1);
                }
            }
        }
    }

    private static string? ClassifyContractAttributeName(string rawName)
    {
        var lastDot = rawName.LastIndexOf('.');
        var simple = lastDot >= 0 ? rawName[(lastDot + 1)..] : rawName;
        if (simple.EndsWith("Attribute", StringComparison.Ordinal))
        {
            simple = simple[..^"Attribute".Length];
        }
        return simple is "SsisInput" or "SsisOutput" or "InputColumn" or "OutputColumn" ? simple : null;
    }

    private static string ExtractContractSlotName(AttributeSyntax attr, string fallbackPropertyName)
    {
        if (attr.ArgumentList is null || attr.ArgumentList.Arguments.Count == 0)
        {
            return fallbackPropertyName;
        }
        foreach (var arg in attr.ArgumentList.Arguments)
        {
            var isNameArg = arg.NameEquals?.Name.Identifier.Text == "Name" || (arg.NameEquals is null && arg.NameColon is null);
            if (isNameArg && arg.Expression is LiteralExpressionSyntax literal && literal.IsKind(SyntaxKind.StringLiteralExpression))
            {
                var value = literal.Token.ValueText;
                if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
            }
        }
        return fallbackPropertyName;
    }

    private static bool HasRecognizedContractEntryPoint(ClassDeclarationSyntax typeDecl, SemanticModel semanticModel, CancellationToken ct)
    {
        var symbol = semanticModel.GetDeclaredSymbol(typeDecl, ct);
        if (symbol is not null)
        {
            for (var b = symbol.BaseType; b is not null; b = b.BaseType)
            {
                if (b.Name is "VariaScriptTask" or "VariaTransformComponent" or "VariaSourceComponent" or "VariaDestinationComponent")
                {
                    return true;
                }
            }
        }

        foreach (var method in typeDecl.Members.OfType<MethodDeclarationSyntax>())
        {
            var name = method.Identifier.Text;
            if ((name == "Execute" && method.ParameterList.Parameters.Count == 0)
                || (name == "ProcessRow" && method.ParameterList.Parameters.Count == 1))
            {
                return true;
            }
        }

        return false;
    }

    private static void AddContractDiag(
        List<ScriptLangDiagnosticItem> items,
        ref bool truncated,
        string ownerProject,
        string relPath,
        string id,
        string severity,
        string message,
        int startLine,
        int startCol,
        int endLine,
        int endCol)
    {
        if (items.Count >= ScriptLangLimits.MaxDiagnostics)
        {
            truncated = true;
            return;
        }
        items.Add(new ScriptLangDiagnosticItem(
            ProjectId: ownerProject,
            RelativePath: relPath,
            Id: id,
            Severity: severity,
            Message: message,
            StartLine: startLine,
            StartColumn: startCol,
            EndLine: endLine,
            EndColumn: endCol));
    }

    private void AddProjectDocuments(
        AdhocWorkspace workspace,
        ProjectId roslynProjectId,
        string projectIdKey,
        IReadOnlyList<ScriptLangFileInput> files,
        Dictionary<DocumentKey, DocumentId> docLookup,
        Dictionary<DocumentId, DocumentKey> reverseDocLookup,
        HashSet<DocumentKey> readOnlyDocs,
        Dictionary<DocumentKey, int> docCharLengths,
        ref int totalFiles,
        ref long totalChars,
        CancellationToken ct)
    {
        foreach (var file in files)
        {
            ct.ThrowIfCancellationRequested();
            if (++totalFiles > maxFilesPerSession)
            {
                throw new ScriptLangException(
                    ScriptLangErrorCodes.LimitExceeded,
                    $"Session exceeds maximum of {maxFilesPerSession} source files.");
            }

            var rel = ScriptLangPathGuard.NormalizeRelativePath(file.RelativePath);
            var content = file.Content ?? string.Empty;
            ValidateContentAndDirectives(rel, content, ct);

            totalChars += content.Length;
            if (totalChars > maxTotalChars)
            {
                throw new ScriptLangException(
                    ScriptLangErrorCodes.LimitExceeded,
                    $"Session exceeds total character limit of {maxTotalChars:N0}.");
            }

            var key = new DocumentKey(projectIdKey, rel);
            if (docLookup.ContainsKey(key))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, $"Duplicate document '{rel}' in project '{projectIdKey}'.");
            }

            var docId = DocumentId.CreateNewId(roslynProjectId, debugName: rel);
            var sourceText = SourceText.From(content, Encoding.UTF8);
            var docInfo = DocumentInfo.Create(
                id: docId,
                name: Path.GetFileName(rel),
                loader: TextLoader.From(TextAndVersion.Create(sourceText, VersionStamp.Create(), rel)),
                filePath: rel);

            workspace.AddDocument(docInfo);
            docLookup[key] = docId;
            reverseDocLookup[docId] = key;
            docCharLengths[key] = content.Length;
            if (file.ReadOnly)
            {
                readOnlyDocs.Add(key);
            }
        }
    }

    private void ValidateContentAndDirectives(string relativePath, string content, CancellationToken ct)
    {
        if (content.Length > maxFileChars)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.LimitExceeded,
                $"File '{relativePath}' exceeds maximum length of {maxFileChars:N0} characters.");
        }

        // Fast zero-allocation pre-scan: avoid double-parsing every file as SourceCodeKind.Script + Regular
        // on every keystroke when no line even starts with a candidate `#r` or `#load` prefix.
        if (!MayContainScriptDirective(content.AsSpan()))
        {
            return;
        }

        // Only when a line starts with `#\s*(r|load)` do we parse with SourceCodeKind.Script to distinguish
        // real directives from `#r`/`#load` lines inside multiline string literals or block comments.
        Interlocked.Increment(ref directiveValidationParseCount);
        var scriptTree = CSharpSyntaxTree.ParseText(content, ScriptDirectiveCheckParseOptions, path: relativePath, cancellationToken: ct);
        var root = scriptTree.GetRoot(ct);
        foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: true))
        {
            ct.ThrowIfCancellationRequested();
            if (trivia.IsKind(SyntaxKind.ReferenceDirectiveTrivia) || trivia.IsKind(SyntaxKind.LoadDirectiveTrivia))
            {
                throw new ScriptLangException(
                    ScriptLangErrorCodes.ScriptDirectiveForbidden,
                    $"C# scripting directives (#r / #load) are forbidden in '{relativePath}'.");
            }
        }
    }

    private static bool MayContainScriptDirective(ReadOnlySpan<char> content)
    {
        var searchStart = 0;
        while (searchStart < content.Length)
        {
            var relIdx = content[searchStart..].IndexOf('#');
            if (relIdx < 0)
            {
                return false;
            }

            var hashIdx = searchStart + relIdx;
            searchStart = hashIdx + 1;

            var lineStart = hashIdx - 1;
            var onlyHorizontalWs = true;
            while (lineStart >= 0)
            {
                var ch = content[lineStart];
                if (ch is '\n' or '\r' or '\u0085' or '\u2028' or '\u2029')
                {
                    break;
                }
                if (!char.IsWhiteSpace(ch) && ch != '\uFEFF')
                {
                    onlyHorizontalWs = false;
                    break;
                }
                lineStart--;
            }

            if (!onlyHorizontalWs)
            {
                continue;
            }

            var after = hashIdx + 1;
            while (after < content.Length)
            {
                var ch = content[after];
                if (ch is '\n' or '\r' or '\u0085' or '\u2028' or '\u2029' || !char.IsWhiteSpace(ch))
                {
                    break;
                }
                after++;
            }

            var rest = content[after..];
            if (StartsWithDirectiveKeyword(rest, "r") || StartsWithDirectiveKeyword(rest, "load"))
            {
                return true;
            }
        }

        return false;
    }

    private static bool StartsWithDirectiveKeyword(ReadOnlySpan<char> span, ReadOnlySpan<char> keyword)
    {
        if (!span.StartsWith(keyword, StringComparison.Ordinal))
        {
            return false;
        }
        if (span.Length == keyword.Length)
        {
            return true;
        }
        var next = span[keyword.Length];
        return !(char.IsLetterOrDigit(next) || next == '_');
    }

    private (SessionState Session, Solution Solution, Document Document, int Version, Dictionary<DocumentId, DocumentKey> ReverseLookup, CancellationTokenSource LinkedCts) ResolveDocumentSnapshot(
        ScriptLangPositionRequest request,
        CancellationToken scopeToken)
    {
        var session = GetSession(request.SessionId);
        var projectIdKey = ScriptLangPathGuard.ValidateProjectId(request.ProjectId);
        var relativePath = ScriptLangPathGuard.NormalizeRelativePath(request.RelativePath);
        var key = new DocumentKey(projectIdKey, relativePath);

        lock (session.Gate)
        {
            session.ThrowIfDisposed();
            if (!session.DocLookup.TryGetValue(key, out var docId))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Document '{relativePath}' was not found in project '{projectIdKey}'.");
            }
            var solution = session.Workspace.CurrentSolution;
            var document = solution.GetDocument(docId)
                ?? throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Document '{relativePath}' is no longer in workspace.");
            var reverseSnapshot = new Dictionary<DocumentId, DocumentKey>(session.ReverseDocLookup);
            var linked = CancellationTokenSource.CreateLinkedTokenSource(scopeToken, session.LifetimeToken);
            return (session, solution, document, session.Version, reverseSnapshot, linked);
        }
    }

    private static async Task<(ISymbol? Symbol, TextSpan Span)> ResolveSymbolAtPositionAsync(
        Document document,
        SourceText text,
        int position,
        CancellationToken ct)
    {
        var tree = await document.GetSyntaxTreeAsync(ct).ConfigureAwait(false);
        var semanticModel = await document.GetSemanticModelAsync(ct).ConfigureAwait(false);
        if (tree is null || semanticModel is null)
        {
            return (null, default);
        }

        var root = await tree.GetRootAsync(ct).ConfigureAwait(false);
        var probePos = position > 0 && (position == text.Length || !IsIdentChar(text[position])) && IsIdentChar(text[position - 1])
            ? position - 1
            : Math.Min(position, Math.Max(0, text.Length - 1));

        var token = root.FindToken(probePos);
        if (token.IsKind(SyntaxKind.None))
        {
            return (null, default);
        }

        var symbol = await SymbolFinder.FindSymbolAtPositionAsync(document, probePos, ct).ConfigureAwait(false);
        if (symbol is null && token.Parent is { } parent)
        {
            var info = semanticModel.GetSymbolInfo(parent, ct);
            symbol = info.Symbol ?? info.CandidateSymbols.FirstOrDefault() ?? semanticModel.GetDeclaredSymbol(parent, ct);
        }

        return (symbol, token.Span);
    }

    private enum MemberAccessMode
    {
        Any,
        InstanceMember,
        StaticTypeMember,
        NamespaceMember,
    }

    private readonly record struct MemberAccessTarget(
        bool IsMemberAccess,
        INamespaceOrTypeSymbol? Container,
        int LookupPosition,
        MemberAccessMode Mode);

    private readonly record struct SymbolDedupeKey(SymbolKind Kind, string Name);

    private readonly record struct CompletionCandidate(
        ISymbol? Symbol,
        string Label,
        int PrefixRankValue,
        int SortOrder);

    private static MemberAccessTarget TryFindMemberAccessContainer(
        SyntaxNode root,
        SemanticModel semanticModel,
        SourceText text,
        int position,
        CancellationToken ct)
    {
        // Walk backwards across any partial identifier prefix to check for '.' member access.
        var scan = position;
        while (scan > 0 && IsIdentChar(text[scan - 1]))
        {
            scan--;
        }
        var wsScan = scan;
        while (wsScan > 0 && char.IsWhiteSpace(text[wsScan - 1]))
        {
            wsScan--;
        }
        if (wsScan <= 0 || text[wsScan - 1] != '.')
        {
            return new MemberAccessTarget(false, null, position, MemberAccessMode.Any);
        }

        var dotPos = wsScan - 1;
        var dotToken = root.FindToken(dotPos);
        if (dotToken.Parent is MemberAccessExpressionSyntax memberAccess)
        {
            var container = ResolveContainerSymbol(semanticModel, memberAccess.Expression, ct, out var mode);
            return new MemberAccessTarget(true, container, dotPos, mode);
        }
        if (dotToken.Parent is QualifiedNameSyntax qualifiedName)
        {
            var container = ResolveContainerSymbol(semanticModel, qualifiedName.Left, ct, out var mode);
            return new MemberAccessTarget(true, container, dotPos, mode);
        }

        // Handle incomplete expression like `foo.` where Roslyn attached the dot to a preceding expression token.
        var exprPos = dotPos - 1;
        while (exprPos >= 0 && char.IsWhiteSpace(text[exprPos]))
        {
            exprPos--;
        }
        if (exprPos >= 0)
        {
            var exprToken = root.FindToken(exprPos);
            for (var node = exprToken.Parent; node is not null; node = node.Parent)
            {
                if (node is ExpressionSyntax expr && expr.Span.End <= dotPos)
                {
                    var container = ResolveContainerSymbol(semanticModel, expr, ct, out var mode);
                    if (container is not null)
                    {
                        return new MemberAccessTarget(true, container, dotPos, mode);
                    }
                    break;
                }
            }
        }

        return new MemberAccessTarget(true, null, dotPos, MemberAccessMode.Any);
    }

    private static INamespaceOrTypeSymbol? ResolveContainerSymbol(
        SemanticModel semanticModel,
        SyntaxNode expression,
        CancellationToken ct,
        out MemberAccessMode mode)
    {
        mode = MemberAccessMode.Any;
        var symbolInfo = semanticModel.GetSymbolInfo(expression, ct);
        var sym = symbolInfo.Symbol ?? symbolInfo.CandidateSymbols.FirstOrDefault();
        if (sym is INamespaceSymbol ns)
        {
            mode = MemberAccessMode.NamespaceMember;
            return ns;
        }
        if (sym is ITypeSymbol typeSymbol)
        {
            mode = MemberAccessMode.StaticTypeMember;
            return typeSymbol;
        }
        var typeInfo = semanticModel.GetTypeInfo(expression, ct);
        if (typeInfo.Type is not null && typeInfo.Type.TypeKind != TypeKind.Error)
        {
            mode = MemberAccessMode.InstanceMember;
            return typeInfo.Type;
        }
        return null;
    }

    private static void CollectSymbolCandidates(
        ImmutableArray<ISymbol> symbols,
        string prefix,
        MemberAccessMode accessMode,
        List<CompletionCandidate> target,
        HashSet<SymbolDedupeKey> seen,
        CancellationToken ct)
    {
        foreach (var sym in symbols)
        {
            ct.ThrowIfCancellationRequested();
            if (sym.IsImplicitlyDeclared || string.IsNullOrEmpty(sym.Name))
            {
                continue;
            }
            if (sym is IMethodSymbol method && method.MethodKind is MethodKind.PropertyGet or MethodKind.PropertySet or MethodKind.EventAdd or MethodKind.EventRemove or MethodKind.Constructor or MethodKind.StaticConstructor or MethodKind.UserDefinedOperator or MethodKind.Conversion)
            {
                continue;
            }

            if (accessMode == MemberAccessMode.StaticTypeMember)
            {
                // On `TypeName.` only static members (including consts and enum values) and nested types are valid.
                if (sym is not ITypeSymbol)
                {
                    if (!sym.IsStatic)
                    {
                        continue;
                    }
                    if (sym is IMethodSymbol { MethodKind: MethodKind.ReducedExtension })
                    {
                        continue;
                    }
                }
            }
            else if (accessMode == MemberAccessMode.InstanceMember)
            {
                // On `instance.` exclude static-only members and nested types/namespaces; reduced extension methods
                // have IsStatic == false and remain included.
                if (sym is ITypeSymbol or INamespaceSymbol)
                {
                    continue;
                }
                if (sym.IsStatic)
                {
                    continue;
                }
            }

            if (!MatchesPrefix(sym.Name, prefix))
            {
                continue;
            }

            if (!seen.Add(new SymbolDedupeKey(sym.Kind, sym.Name)))
            {
                continue;
            }

            target.Add(new CompletionCandidate(
                Symbol: sym,
                Label: sym.Name,
                PrefixRankValue: PrefixRank(sym.Name, prefix),
                SortOrder: MapSortOrder(sym)));
        }
    }

    private static string ExtractIdentifierPrefix(SourceText text, int position)
    {
        var start = position;
        while (start > 0 && IsIdentChar(text[start - 1]))
        {
            start--;
        }
        return start < position ? text.ToString(TextSpan.FromBounds(start, position)) : string.Empty;
    }

    private static bool IsIdentChar(char ch) => char.IsLetterOrDigit(ch) || ch == '_';

    private static bool MatchesPrefix(string label, string prefix)
    {
        if (string.IsNullOrEmpty(prefix))
        {
            return true;
        }
        return label.Contains(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static int PrefixRank(string label, string prefix)
    {
        if (string.IsNullOrEmpty(prefix))
        {
            return 0;
        }
        if (label.Equals(prefix, StringComparison.OrdinalIgnoreCase))
        {
            return 0;
        }
        if (label.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            return 1;
        }
        return 2;
    }

    private static int ToOffset(SourceText text, int line, int column)
    {
        if (line < 1 || column < 1)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "Line and column must be >= 1.");
        }
        if (text.Lines.Count == 0)
        {
            return 0;
        }
        var clampedLine = Math.Clamp(line - 1, 0, text.Lines.Count - 1);
        var textLine = text.Lines[clampedLine];
        var clampedCol = Math.Clamp(column - 1, 0, textLine.Span.Length);
        return textLine.Start + clampedCol;
    }

    private static string MapCompletionKind(ISymbol symbol) => symbol switch
    {
        IMethodSymbol => "method",
        IPropertySymbol => "property",
        IFieldSymbol f => f.HasConstantValue ? "constant" : "field",
        IEventSymbol => "event",
        ILocalSymbol or IParameterSymbol => "variable",
        INamespaceSymbol => "module",
        INamedTypeSymbol t => t.TypeKind switch
        {
            TypeKind.Interface => "interface",
            TypeKind.Enum => "enum",
            TypeKind.Struct => "struct",
            _ => "class",
        },
        _ => "text",
    };

    private static int MapSortOrder(ISymbol symbol) => symbol switch
    {
        ILocalSymbol or IParameterSymbol => 10,
        IPropertySymbol or IFieldSymbol => 20,
        IMethodSymbol => 30,
        INamedTypeSymbol => 40,
        INamespaceSymbol => 50,
        _ => 60,
    };

    private static string MapSymbolKind(ISymbol symbol) => symbol switch
    {
        IMethodSymbol => "Method",
        IPropertySymbol => "Property",
        IFieldSymbol f => f.HasConstantValue ? "Constant" : "Field",
        IEventSymbol => "Event",
        ILocalSymbol => "Local",
        IParameterSymbol => "Parameter",
        INamespaceSymbol => "Namespace",
        INamedTypeSymbol t => t.TypeKind.ToString(),
        _ => symbol.Kind.ToString(),
    };

    private static string? ExtractXmlDocSummary(string? xml)
    {
        if (string.IsNullOrWhiteSpace(xml) || xml.IndexOf("summary", StringComparison.Ordinal) < 0)
        {
            return null;
        }
        try
        {
            using var reader = XmlReader.Create(new StringReader(xml), XmlDocReaderSettings);
            while (reader.Read())
            {
                if (reader.NodeType == XmlNodeType.Element && reader.LocalName == "summary")
                {
                    if (reader.IsEmptyElement)
                    {
                        return null;
                    }
                    var summaryDepth = reader.Depth;
                    var sb = new StringBuilder(128);
                    var needSpace = false;
                    while (reader.Read())
                    {
                        if (reader.NodeType == XmlNodeType.EndElement
                            && reader.Depth == summaryDepth
                            && reader.LocalName == "summary")
                        {
                            break;
                        }

                        switch (reader.NodeType)
                        {
                            case XmlNodeType.Text:
                            case XmlNodeType.CDATA:
                            case XmlNodeType.Whitespace:
                            case XmlNodeType.SignificantWhitespace:
                                AppendCollapsedText(sb, reader.Value, ref needSpace);
                                break;
                            case XmlNodeType.Element:
                            {
                                var local = reader.LocalName;
                                if (local is "see" or "seealso")
                                {
                                    var cref = reader.GetAttribute("cref");
                                    var langword = reader.GetAttribute("langword");
                                    var innerLabel = reader.IsEmptyElement ? null : ReadElementInnerText(reader, reader.Depth);
                                    var label = !string.IsNullOrWhiteSpace(innerLabel)
                                        ? innerLabel
                                        : FormatCrefLabel(cref ?? langword ?? string.Empty);
                                    AppendCollapsedText(sb, label, ref needSpace);
                                }
                                else if (local is "paramref" or "typeparamref")
                                {
                                    var name = reader.GetAttribute("name");
                                    if (!string.IsNullOrEmpty(name))
                                    {
                                        AppendCollapsedText(sb, name, ref needSpace);
                                    }
                                }
                                else if (local == "para" && sb.Length > 0)
                                {
                                    needSpace = true;
                                }
                                break;
                            }
                        }

                        if (sb.Length > 1024)
                        {
                            break;
                        }
                    }

                    if (sb.Length == 0)
                    {
                        return null;
                    }
                    return sb.Length > 1024 ? sb.ToString(0, 1024) + "..." : sb.ToString();
                }
            }
            return null;
        }
        catch (Exception error) when (error is XmlException or InvalidOperationException)
        {
            return null;
        }
    }

    private static string ReadElementInnerText(XmlReader reader, int elementDepth)
    {
        var sb = new StringBuilder();
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == elementDepth)
            {
                break;
            }
            if (reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.Whitespace or XmlNodeType.SignificantWhitespace)
            {
                sb.Append(reader.Value);
            }
        }
        return sb.ToString();
    }

    private static string FormatCrefLabel(string cref)
    {
        if (string.IsNullOrEmpty(cref))
        {
            return string.Empty;
        }
        if (cref.Length > 2 && cref[1] == ':')
        {
            cref = cref[2..];
        }
        var paren = cref.IndexOf('(');
        var head = paren >= 0 ? cref[..paren] : cref;
        var lastDot = head.LastIndexOf('.');
        var shortName = lastDot >= 0 ? head[(lastDot + 1)..] : head;
        return paren >= 0 ? shortName + "()" : shortName;
    }

    private static void AppendCollapsedText(StringBuilder sb, string text, ref bool needSpace)
    {
        foreach (var ch in text)
        {
            if (char.IsWhiteSpace(ch))
            {
                if (sb.Length > 0)
                {
                    needSpace = true;
                }
                continue;
            }
            if (needSpace && sb.Length > 0)
            {
                sb.Append(' ');
                needSpace = false;
            }
            sb.Append(ch);
            if (sb.Length > 1024)
            {
                return;
            }
        }
    }

    private SessionState GetSession(string? sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !sessions.TryGetValue(sessionId, out var session))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session was not found.");
        }
        return session;
    }

    private static string ValidateSessionId(string sessionId)
    {
        if (sessionId.Length > 128 || sessionId.Any(ch => !char.IsLetterOrDigit(ch) && ch is not ('-' or '_')))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "SessionId contains invalid characters.");
        }
        return sessionId;
    }

    private OperationScope CreateOperationScope(CancellationToken cancellationToken)
    {
        if (cancellationToken.CanBeCanceled || defaultOperationTimeout <= TimeSpan.Zero)
        {
            return new OperationScope(cancellationToken, UsesInternalTimeout: false, ownedCts: null);
        }
        var owned = new CancellationTokenSource(defaultOperationTimeout);
        return new OperationScope(owned.Token, UsesInternalTimeout: true, ownedCts: owned);
    }

    private readonly struct OperationScope(CancellationToken token, bool UsesInternalTimeout, CancellationTokenSource? ownedCts) : IDisposable
    {
        public CancellationToken Token { get; } = token;
        public bool UsesInternalTimeout { get; } = UsesInternalTimeout;
        public void Dispose() => ownedCts?.Dispose();
    }

    private void ThrowIfDisposed()
    {
        ObjectDisposedException.ThrowIf(disposed, this);
    }

    private readonly record struct DocumentKey(string ProjectId, string RelativePath)
    {
        public bool Equals(DocumentKey other) =>
            StringComparer.OrdinalIgnoreCase.Equals(ProjectId, other.ProjectId)
            && StringComparer.OrdinalIgnoreCase.Equals(RelativePath, other.RelativePath);

        public override int GetHashCode() =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(ProjectId),
                StringComparer.OrdinalIgnoreCase.GetHashCode(RelativePath));
    }

    private sealed class SessionState(
        string sessionId,
        AdhocWorkspace workspace,
        Dictionary<string, ProjectId> projects,
        Dictionary<DocumentKey, DocumentId> docLookup,
        Dictionary<DocumentId, DocumentKey> reverseDocLookup,
        HashSet<DocumentKey> readOnlyDocs,
        Dictionary<DocumentKey, int> docCharLengths,
        long totalChars) : IDisposable
    {
        private readonly CancellationTokenSource lifetimeCts = new();
        private long nextEditSequence;
        public string SessionId { get; } = sessionId;
        public object Gate { get; } = new();
        public AdhocWorkspace Workspace { get; } = workspace;
        public Dictionary<string, ProjectId> Projects { get; } = projects;
        public Dictionary<DocumentKey, DocumentId> DocLookup { get; } = docLookup;
        public Dictionary<DocumentId, DocumentKey> ReverseDocLookup { get; } = reverseDocLookup;
        public HashSet<DocumentKey> ReadOnlyDocs { get; } = readOnlyDocs;
        public Dictionary<DocumentKey, int> DocCharLengths { get; } = docCharLengths;
        public Dictionary<DocumentKey, long> LastAppliedEditSequence { get; } = new();
        public Dictionary<DocumentKey, long> LastAppliedDocumentVersion { get; } = new();
        public long TotalChars { get; set; } = totalChars;
        public int Version { get; set; } = 1;
        public CancellationToken LifetimeToken => lifetimeCts.Token;
        private int disposedFlag;

        public long NextEditSequence() => Interlocked.Increment(ref nextEditSequence);

        public bool IsDisposed => Volatile.Read(ref disposedFlag) != 0;

        public void ThrowIfDisposed()
        {
            if (IsDisposed)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.NotFound, "Script language session has been closed.");
            }
        }

        public void Dispose()
        {
            lock (Gate)
            {
                if (Interlocked.Exchange(ref disposedFlag, 1) != 0)
                {
                    return;
                }
                try { lifetimeCts.Cancel(); }
                catch (ObjectDisposedException) { }
                Workspace.Dispose();
                lifetimeCts.Dispose();
            }
        }
    }
}
