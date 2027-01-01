using System.Text.Json;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>SQL Server's in-process language provider. Completion, hover, diagnostics, and cache refresh run 100%
/// in-process via ScriptDom (<see cref="TSql180Parser"/>) and Search Objects' <see cref="IndexLookup"/> across all
/// authentication modes (SQL Login, Windows, and Microsoft Entra ID) and disconnected tabs, with zero external
/// language-server child processes.</summary>
internal sealed class TsqlLanguageService : ILanguageServiceProvider
{
    internal const int MaxDocuments = 128;
    internal const int MaxTextCharacters = 250_000;
    internal const int MaxCompletionItems = 500;
    internal const int MaxDiagnosticItems = 1000;
    internal const int MaxDiagnosticMessageCharacters = 4096;
    internal const int MaxDiagnosticCharacters = 262_144;

    private readonly object gate = new();
    private readonly Dictionary<string, Document> documents = new(StringComparer.Ordinal);
    private readonly Func<string, IndexLookup?> indexLookup;
    private readonly Func<string, string?, CancellationToken, Task<IndexLookup?>> waitForLookup;
    private readonly Func<LanguageContext, string?> activeDatabase;
    private readonly Func<LanguageContext, CancellationToken, Task<bool>>? refreshIndex;
    private readonly Func<string, IEnumerable<string>, IndexAdmissionPriority, TimeSpan?, CancellationToken, Task<IndexReservation?>>? reserveLookup;
    private readonly Func<string, IReadOnlyDictionary<string, IndexLedgerTier>, TimeSpan, CancellationToken, Task<PreparedColdLookup>>? prepareLookup;
    private readonly Action<string, IReadOnlyDictionary<string, IndexLedgerTier>>? queueBackgroundLoad;
    private readonly Func<string, long>? attachSequence;
    private readonly Func<TimeSpan> hoverWaitBudget;
    private readonly Func<TimeSpan> completionWaitBudget;
    private readonly Func<TimeSpan, TimeSpan?, TimeSpan>? clampWaitBudget;
    private bool disposed;
    private int fingerprintComputations;

    /// <summary>Number of SHA-256 text fingerprints computed directly by this service (0 when supplied by <see cref="LanguageServiceBroker"/>).</summary>
    internal int FingerprintComputations => Volatile.Read(ref fingerprintComputations);

    private sealed class Document(string id)
    {
        public readonly SemaphoreSlim Serial = new(1, 1);
        public readonly HashSet<CancellationTokenSource> Pending = [];
        public string? ConnectionId;
        public int AcceptedVersion;
        public string? AcceptedFingerprint;
        public string? AcceptedContextKey;
        public bool Closing;
        public CancellationTokenSource? Active;
        public Task<LanguageCloseResult>? CloseTask;
        public string Id { get; } = id;
    }

    private sealed class TsqlPrepass(
        LanguagePrepassKind kind,
        string text,
        string fingerprint,
        TsqlCompletionContext? completionContext,
        TsqlHoverContext? hoverContext,
        Dictionary<string, IndexLedgerTier> touchedTiers,
        PreparedColdLookup? prepared,
        IndexReservation? legacyReservation) : IDisposable
    {
        public LanguagePrepassKind Kind { get; } = kind;
        public string Text { get; } = text;
        public string Fingerprint { get; } = fingerprint;
        public TsqlCompletionContext? CompletionContext { get; } = completionContext;
        public TsqlHoverContext? HoverContext { get; } = hoverContext;
        public Dictionary<string, IndexLedgerTier> TouchedTiers { get; } = touchedTiers;
        public PreparedColdLookup? Prepared { get; } = prepared;
        public IndexReservation? LegacyReservation { get; } = legacyReservation;
        public IndexReservation? LookupReservation => Prepared?.LookupReservation ?? LegacyReservation;

        public void Dispose()
        {
            Prepared?.Dispose();
            LegacyReservation?.Dispose();
        }
    }

    internal TsqlLanguageService(
        Func<string, IndexLookup?>? indexLookup = null,
        Func<LanguageContext, string?>? activeDatabase = null,
        Func<LanguageContext, CancellationToken, Task<bool>>? refreshIndex = null,
        Func<string, string?, CancellationToken, Task<IndexLookup?>>? waitForLookup = null,
        Func<string, IEnumerable<string>, IndexAdmissionPriority, TimeSpan?, CancellationToken, Task<IndexReservation?>>? reserveLookup = null,
        Func<string, IReadOnlyDictionary<string, IndexLedgerTier>, TimeSpan, CancellationToken, Task<PreparedColdLookup>>? prepareLookup = null,
        Action<string, IReadOnlyDictionary<string, IndexLedgerTier>>? queueBackgroundLoad = null,
        Func<string, long>? attachSequence = null,
        Func<TimeSpan>? hoverWaitBudget = null,
        Func<TimeSpan>? completionWaitBudget = null,
        Func<TimeSpan, TimeSpan?, TimeSpan>? clampWaitBudget = null)
    {
        this.indexLookup = indexLookup ?? (_ => null);
        this.waitForLookup = waitForLookup ?? ((id, _, _) => Task.FromResult(this.indexLookup(id)));
        this.activeDatabase = activeDatabase ?? (context => context.Database);
        this.refreshIndex = refreshIndex;
        this.reserveLookup = reserveLookup;
        this.prepareLookup = prepareLookup;
        this.queueBackgroundLoad = queueBackgroundLoad;
        this.attachSequence = attachSequence;
        this.hoverWaitBudget = hoverWaitBudget ?? (() => TimeSpan.FromSeconds(8));
        this.completionWaitBudget = completionWaitBudget ?? (() => TimeSpan.FromMilliseconds(300));
        this.clampWaitBudget = clampWaitBudget;
    }

    public string Id => "sqlserver";

    public LanguageProviderStatus Status() => new(Id, Configured: true, Completion: true, Hover: true, Reason: null, Refresh: true, Diagnostics: true);

    /// <summary>Parses once and warms cold index tiers + lookup-array reservation outside <c>document.Serial</c> and any lease.
    /// Registered in <see cref="Document.Pending"/> so close, refresh, reset and dispose cancel an in-flight wait.</summary>
    public Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token) =>
        PrepassAsync(request, kind, token, remainingDeadline: null, textFingerprint: null);

    public Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token, TimeSpan? remainingDeadline) =>
        PrepassAsync(request, kind, token, remainingDeadline, textFingerprint: null);

    public async Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token, TimeSpan? remainingDeadline, string? textFingerprint)
    {
        Validate(request);
        token.ThrowIfCancellationRequested();
        var fingerprint = textFingerprint ?? ComputeFingerprint(request.Text);
        using var pending = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, pending.Token);
        Document document;
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            token.ThrowIfCancellationRequested();
            if (!documents.TryGetValue(request.DocumentId, out document!))
            {
                if (documents.Count >= MaxDocuments)
                    throw new RequestException("BUSY", "Too many SQL language documents are open. Close unused query tabs.");
                document = new(request.DocumentId);
                documents.Add(request.DocumentId, document);
            }
            if (document.Closing) throw new RequestException("STALE", "The SQL language document has closed.");
            if (request.Version < document.AcceptedVersion
                || request.Version == document.AcceptedVersion && document.AcceptedFingerprint is not null && fingerprint != document.AcceptedFingerprint)
                throw new RequestException("STALE", "The SQL language request refers to an older document version.");
            document.ConnectionId ??= request.Context.ConnectionId;
            document.Pending.Add(pending);
        }

        PreparedColdLookup? prepared = null;
        IndexReservation? legacyReservation = null;
        try
        {
            var db = activeDatabase(request.Context);
            TsqlCompletionContext? completionContext = null;
            TsqlHoverContext? hoverContext = null;
            Dictionary<string, IndexLedgerTier> touchedTiers;
            if (kind == LanguagePrepassKind.Completion)
            {
                completionContext = await TsqlScopeReader.ReadCompletionAsync(request.Text, request.Position, db, linked.Token);
                touchedTiers = TsqlCompletionService.TouchedTiers(completionContext);
            }
            else
            {
                hoverContext = await TsqlScopeReader.ReadHoverAsync(request.Text, request.Position, db, linked.Token);
                touchedTiers = TsqlHoverService.TouchedTiers(hoverContext);
            }

            if (request.Context.ConnectionId is { } connectionId && NeedsLookup(kind, completionContext, hoverContext, touchedTiers))
            {
                _ = await waitForLookup(connectionId, db, linked.Token);
                if (prepareLookup is not null)
                {
                    var rawBudget = kind == LanguagePrepassKind.Hover ? hoverWaitBudget() : completionWaitBudget();
                    var budget = clampWaitBudget is not null ? clampWaitBudget(rawBudget, remainingDeadline) : rawBudget;
                    prepared = await prepareLookup(connectionId, touchedTiers, budget, linked.Token);
                }
                else if (reserveLookup is not null && touchedTiers.Count > 0)
                {
                    legacyReservation = await reserveLookup(connectionId, touchedTiers.Keys, IndexAdmissionPriority.Interactive, null, linked.Token);
                }
            }

            return new TsqlPrepass(kind, request.Text, fingerprint, completionContext, hoverContext, touchedTiers, prepared, legacyReservation);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            prepared?.Dispose();
            legacyReservation?.Dispose();
            throw new RequestException("STALE", "The SQL language request was superseded or its document closed.");
        }
        catch
        {
            prepared?.Dispose();
            legacyReservation?.Dispose();
            throw;
        }
        finally
        {
            lock (gate) document.Pending.Remove(pending);
        }
    }

    private static bool NeedsLookup(
        LanguagePrepassKind kind,
        TsqlCompletionContext? completionContext,
        TsqlHoverContext? hoverContext,
        Dictionary<string, IndexLedgerTier> touchedTiers)
    {
        if (kind == LanguagePrepassKind.Completion)
        {
            if (completionContext is null) return false;
            return completionContext.Site switch
            {
                TsqlSiteKind.None or TsqlSiteKind.StatementStart or TsqlSiteKind.DatePart
                    or TsqlSiteKind.SystemGlobal or TsqlSiteKind.AfterFromTable or TsqlSiteKind.ColumnOptions
                    or TsqlSiteKind.AlterColumnOptions or TsqlSiteKind.MergeAction or TsqlSiteKind.Keywords => false,
                TsqlSiteKind.LocalVariable => touchedTiers.Count > 0,
                _ => true
            };
        }

        if (hoverContext is null || hoverContext.Parts.Count == 0) return false;
        var hovered = hoverContext.Parts[hoverContext.HoveredSegmentIndex];
        if (string.IsNullOrEmpty(hovered)) return false;
        if (hoverContext.Parts.Count == 1 && hovered.StartsWith("@@", StringComparison.Ordinal)) return false;
        if (!hoverContext.IsObjectPosition && hoverContext.Parts.Count == 1)
        {
            if (hoverContext.IsTypePosition && TsqlCatalog.DataTypeMap.ContainsKey(hovered)) return false;
            if (hoverContext.IsCall && TsqlCatalog.FunctionMap.ContainsKey(hovered)) return false;
        }
        return true;
    }

    public Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token) =>
        RefreshAsync(request, token, textFingerprint: null);

    public async Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token, string? textFingerprint)
    {
        var document = new LanguageRequest(request.DocumentId, request.Version, request.Text, request.Context, new(0, 0));
        Validate(document);
        if (request.Context.ConnectionId is null) return new(false);
        var fingerprint = textFingerprint ?? ComputeFingerprint(request.Text);
        var refreshContext = JsonSerializer.Serialize(request.Context);
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            if (documents.TryGetValue(request.DocumentId, out var current))
            {
                if (request.Version < current.AcceptedVersion || request.Version == current.AcceptedVersion && current.AcceptedFingerprint is not null && fingerprint != current.AcceptedFingerprint)
                    throw new RequestException("STALE", "The language refresh refers to an older document version.");
                if (current.AcceptedContextKey is { } context && context != refreshContext)
                    throw new RequestException("STALE", "The language refresh refers to an older connection context.");
                CollectDocumentCancelsLocked(current, ref toCancel);
            }
        }
        CancelAll(toCancel);
        var doc = GetDocument(request.DocumentId);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        using var active = new CancellationTokenSource();
        using var combined = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, active.Token);
        try
        {
            await doc.Serial.WaitAsync(combined.Token);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !token.IsCancellationRequested)
        {
            throw new RequestException("TIMEOUT", "The IntelliSense cache refresh exceeded its time limit.");
        }
        try
        {
            AcceptVersionLocked(doc, document, checkContextMatch: true, active, fingerprint);
            // Verify connection is live (supports SQL Login, Windows, and Microsoft Entra ID).
            _ = activeDatabase(request.Context);
            if (refreshIndex is not null)
                return new(await refreshIndex(request.Context, combined.Token));
            return new(true);
        }
        catch (OperationCanceledException) when (active.IsCancellationRequested && !token.IsCancellationRequested && !timeout.IsCancellationRequested)
        {
            throw new RequestException("STALE", "The language refresh was superseded or its document closed.");
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !token.IsCancellationRequested)
        {
            throw new RequestException("TIMEOUT", "The IntelliSense cache refresh exceeded its time limit.");
        }
        finally { lock (gate) if (ReferenceEquals(doc.Active, active)) doc.Active = null; doc.Serial.Release(); }
    }

    // A synonym can reveal a target outside the pre-pass. Collect the load before releasing
    // the leases, and return the database name for a hover that has no column details yet.
    private static string? CollectColdSynonymTargets(IndexLookup? lookup, TsqlPrepass state,
        ref Dictionary<string, IndexLedgerTier>? pending)
    {
        if (lookup?.DiscoveredCold is not { } targets) return null;
        string? loading = null;
        foreach (var (key, tiers) in targets)
        {
            if (!state.TouchedTiers.TryGetValue(key, out var requested) || (requested & tiers) != tiers)
            {
                pending ??= new(StringComparer.Ordinal);
                pending[key] = pending.GetValueOrDefault(key) | tiers;
            }
            if (pending?.ContainsKey(key) == true || state.Prepared?.LoadingUnits.Contains(key) == true)
                loading ??= key;
        }
        return loading;
    }

    public Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token) =>
        CompleteAsync(request, token, prepass: null, textFingerprint: null);

    public Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass) =>
        CompleteAsync(request, token, prepass, textFingerprint: null);

    public async Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass, string? textFingerprint)
    {
        Validate(request);
        TsqlPrepass? ownedPrepass = null;
        var state = prepass as TsqlPrepass;
        if (state is null || state.Kind != LanguagePrepassKind.Completion)
        {
            ownedPrepass = (TsqlPrepass?)await PrepassAsync(request, LanguagePrepassKind.Completion, token, remainingDeadline: null, textFingerprint: textFingerprint);
            state = ownedPrepass!;
        }
        var fingerprint = textFingerprint ?? (ReferenceEquals(state.Text, request.Text) ? state.Fingerprint : null);

        Dictionary<string, IndexLedgerTier>? evictedInGap = null;
        var connectionId = request.Context.ConnectionId;
        LanguageCompletionResult result;
        try
        {
            var document = GetDocument(request.DocumentId);
            using var operation = CancellationTokenSource.CreateLinkedTokenSource(token);
            operation.CancelAfter(TimeSpan.FromSeconds(25));
            await document.Serial.WaitAsync(operation.Token);
            try
            {
                AcceptVersionLocked(document, request, checkContextMatch: false, operation, fingerprint);
                var lookup = connectionId is not null ? indexLookup(connectionId)?.WithReservation(state.LookupReservation) : null;
                using var leaseScope = lookup?.LeaseScope();
                var incomplete = state.Prepared?.TimedOut == true || state.Prepared?.Capped == true;
                if (lookup is not null)
                {
                    foreach (var (dbName, needed) in state.TouchedTiers)
                    {
                        var db = lookup.Database(dbName);
                        if (db.Held is not { } read) continue;
                        var effectiveNeeded = !read.Tiered || read.ChildrenLeftOut ? (needed & ~IndexLedgerTier.Children) : needed;
                        if (effectiveNeeded == IndexLedgerTier.None) continue;
                        var leased = lookup.LeaseDatabase(dbName, effectiveNeeded);
                        var missing = effectiveNeeded & ~(leased?.Hot ?? IndexLedgerTier.None);
                        if (missing != IndexLedgerTier.None)
                        {
                            var permanentlyPartial = state.Prepared is { } prep
                                && prep.Outcomes.TryGetValue(read.Key, out var outcome)
                                && outcome is PartLoadOutcome.Partial or PartLoadOutcome.Marked or PartLoadOutcome.NotFound;
                            if (!permanentlyPartial)
                            {
                                incomplete = true;
                                if (state.Prepared?.LoadingUnits.Contains(read.Key) != true)
                                {
                                    evictedInGap ??= new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
                                    evictedInGap[read.Key] = evictedInGap.TryGetValue(read.Key, out var cur) ? cur | missing : missing;
                                }
                            }
                        }
                    }
                }
                result = TsqlCompletionService.Complete(state.CompletionContext!, lookup, operation.Token);
                CollectColdSynonymTargets(lookup, state, ref evictedInGap);
                if (incomplete && !result.IsIncomplete)
                    result = result with { IsIncomplete = true };
            }
            finally
            {
                lock (gate) if (ReferenceEquals(document.Active, operation)) document.Active = null;
                document.Serial.Release();
            }
        }
        finally
        {
            ownedPrepass?.Dispose();
        }

        // Queue any gap-evicted tiers strictly outside document.Serial and leaseScope.
        if (evictedInGap is { Count: > 0 } && connectionId is not null)
            queueBackgroundLoad?.Invoke(connectionId, evictedInGap);
        return result;
    }

    public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token) =>
        HoverAsync(request, token, prepass: null, textFingerprint: null);

    public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass) =>
        HoverAsync(request, token, prepass, textFingerprint: null);

    public async Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass, string? textFingerprint)
    {
        Validate(request);
        TsqlPrepass? ownedPrepass = null;
        var state = prepass as TsqlPrepass;
        if (state is null || state.Kind != LanguagePrepassKind.Hover)
        {
            ownedPrepass = (TsqlPrepass?)await PrepassAsync(request, LanguagePrepassKind.Hover, token, remainingDeadline: null, textFingerprint: textFingerprint);
            state = ownedPrepass!;
        }
        var fingerprint = textFingerprint ?? (ReferenceEquals(state.Text, request.Text) ? state.Fingerprint : null);

        Dictionary<string, IndexLedgerTier>? evictedInGap = null;
        var connectionId = request.Context.ConnectionId;
        LanguageHover? result;
        try
        {
            var document = GetDocument(request.DocumentId);
            using var operation = CancellationTokenSource.CreateLinkedTokenSource(token);
            operation.CancelAfter(TimeSpan.FromSeconds(25));
            await document.Serial.WaitAsync(operation.Token);
            try
            {
                AcceptVersionLocked(document, request, checkContextMatch: false, operation, fingerprint);
                var lookup = connectionId is not null ? indexLookup(connectionId)?.WithReservation(state.LookupReservation) : null;
                using var leaseScope = lookup?.LeaseScope();
                HashSet<string>? loadingDatabases = null;
                if (lookup is not null)
                {
                    foreach (var (dbName, needed) in state.TouchedTiers)
                    {
                        var db = lookup.Database(dbName);
                        if (db.Held is not { } read) continue;
                        var effectiveNeeded = !read.Tiered || read.ChildrenLeftOut ? (needed & ~IndexLedgerTier.Children) : needed;
                        if (effectiveNeeded == IndexLedgerTier.None) continue;
                        var leased = lookup.LeaseDatabase(dbName, effectiveNeeded);
                        var missing = effectiveNeeded & ~(leased?.Hot ?? IndexLedgerTier.None);
                        if (missing != IndexLedgerTier.None)
                        {
                            var permanentlyPartial = state.Prepared is { } prep
                                && prep.Outcomes.TryGetValue(read.Key, out var outcome)
                                && outcome is PartLoadOutcome.Partial or PartLoadOutcome.Marked or PartLoadOutcome.NotFound;
                            if (!permanentlyPartial)
                            {
                                (loadingDatabases ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase)).Add(read.Database);
                                if (state.Prepared?.LoadingUnits.Contains(read.Key) != true)
                                {
                                    evictedInGap ??= new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
                                    evictedInGap[read.Key] = evictedInGap.TryGetValue(read.Key, out var cur) ? cur | missing : missing;
                                }
                            }
                        }
                    }
                }
                result = TsqlHoverService.Hover(state.HoverContext, lookup, loadingDatabases);
                var loadingTarget = CollectColdSynonymTargets(lookup, state, ref evictedInGap);
                if (result is null && loadingTarget is not null && state.HoverContext is { } context)
                    result = new LanguageHover(TsqlHoverService.FormatLoadingHover(loadingTarget), context.Range);
            }
            finally
            {
                lock (gate) if (ReferenceEquals(document.Active, operation)) document.Active = null;
                document.Serial.Release();
            }
        }
        finally
        {
            ownedPrepass?.Dispose();
        }

        // Queue any gap-evicted tiers strictly outside document.Serial and leaseScope.
        if (evictedInGap is { Count: > 0 } && connectionId is not null)
            queueBackgroundLoad?.Invoke(connectionId, evictedInGap);
        return result;
    }

    public Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token) =>
        DiagnosticsAsync(request, token, textFingerprint: null);

    public async Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token, string? textFingerprint)
    {
        var docRequest = new LanguageRequest(request.DocumentId, request.Version, request.Text, request.Context, new(0, 0));
        Validate(docRequest);
        var document = GetDocument(request.DocumentId);
        using var operation = CancellationTokenSource.CreateLinkedTokenSource(token);
        operation.CancelAfter(TimeSpan.FromSeconds(25));
        await document.Serial.WaitAsync(operation.Token);
        Dictionary<string, IndexLedgerTier>? coldToLoad = null;
        var connectionId = request.Context.ConnectionId;
        LanguageDiagnosticResult result;
        try
        {
            AcceptVersionLocked(document, docRequest, checkContextMatch: false, operation, textFingerprint);
            var db = activeDatabase(request.Context);
            // Capture the attach sequence BEFORE taking the snapshot so an attach concurrent with Analyze
            // produces an event with sequence > result.AttachSequence and is never missed.
            long? seq = connectionId is not null ? attachSequence?.Invoke(connectionId) : null;
            // Never block diagnostics waiting on an index build or cold tier: lease hot tiers lazily inside Analyze.
            var lookup = connectionId is not null ? indexLookup(connectionId) : null;
            using var leaseScope = lookup?.LeaseScope();
            Dictionary<string, IndexLedgerTier> coldTiers;
            (result, coldTiers) = await TsqlDiagnosticService.AnalyzeAsync(request, lookup, db, seq, operation.Token);
            if (request.Active && coldTiers.Count > 0) coldToLoad = coldTiers;
        }
        finally
        {
            lock (gate) if (ReferenceEquals(document.Active, operation)) document.Active = null;
            document.Serial.Release();
        }

        // Only the active tab's pass starts background cold loads, strictly outside document.Serial and leaseScope.
        if (coldToLoad is { Count: > 0 } && connectionId is not null)
            queueBackgroundLoad?.Invoke(connectionId, coldToLoad);
        return result;
    }

    private void AcceptVersionLocked(Document document, LanguageRequest request, bool checkContextMatch, CancellationTokenSource operation, string? textFingerprint = null)
    {
        var fingerprint = textFingerprint ?? ComputeFingerprint(request.Text);
        if (request.Version < document.AcceptedVersion
            || request.Version == document.AcceptedVersion && document.AcceptedFingerprint is not null && fingerprint != document.AcceptedFingerprint)
            throw new RequestException("STALE", "The SQL language request refers to an older document version.");
        var contextKey = JsonSerializer.Serialize(request.Context);
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (document.Closing) throw new RequestException("STALE", "The SQL language document has closed.");
            if (checkContextMatch && document.AcceptedContextKey is { } existing && existing != contextKey)
                throw new RequestException("STALE", "The language refresh refers to an older connection context.");
            document.ConnectionId = request.Context.ConnectionId;
            document.AcceptedVersion = request.Version;
            document.AcceptedFingerprint = fingerprint;
            document.AcceptedContextKey = contextKey;
            document.Active = operation;
        }
    }

    private Document GetDocument(string id)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (documents.TryGetValue(id, out var document)) return document;
            if (documents.Count >= MaxDocuments) throw new RequestException("BUSY", "Too many SQL language documents are open. Close unused query tabs.");
            document = new(id);
            documents.Add(id, document);
            return document;
        }
    }

    private static void CollectDocumentCancelsLocked(Document document, ref List<CancellationTokenSource>? toCancel)
    {
        if (document.Active is { } active) (toCancel ??= []).Add(active);
        foreach (var pending in document.Pending) (toCancel ??= []).Add(pending);
    }

    private static void CancelAll(List<CancellationTokenSource>? sources)
    {
        if (sources is null) return;
        foreach (var source in sources)
        {
            try { source.Cancel(); }
            catch (ObjectDisposedException) { }
        }
    }

    public async Task<LanguageCloseResult> CloseAsync(string id, CancellationToken token)
    {
        ValidateId(id);
        Document? document;
        Task<LanguageCloseResult> cleanup;
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            if (!documents.TryGetValue(id, out document)) return new(false);
            document.Closing = true;
            CollectDocumentCancelsLocked(document, ref toCancel);
            cleanup = document.CloseTask ??= Task.Run(CloseCoreAsync);
        }
        CancelAll(toCancel);
        return await cleanup.WaitAsync(token);

        async Task<LanguageCloseResult> CloseCoreAsync()
        {
            await document.Serial.WaitAsync(CancellationToken.None);
            try
            {
                lock (gate)
                {
                    if (documents.TryGetValue(id, out var found) && ReferenceEquals(found, document))
                        documents.Remove(id);
                }
                return new(true);
            }
            finally { document.Serial.Release(); }
        }
    }

    public async Task ForgetConnectionAsync(string id)
    {
        string[] ids;
        lock (gate) ids = [.. documents.Where(pair => pair.Value.ConnectionId == id).Select(pair => pair.Key)];
        await Task.WhenAll(ids.Select(document => CloseAsync(document, CancellationToken.None)));
    }

    internal static void Validate(LanguageRequest request)
    {
        ValidateId(request.DocumentId);
        if (request.RequestId is { } requestId && !Guid.TryParseExact(requestId, "D", out _))
            throw new RequestException("INVALID_PARAMS", "Invalid SQL language request ID.");
        if (request.Version < 1 || request.Text is null || request.Text.Length > MaxTextCharacters || request.Context is null || request.Position is null)
            throw new RequestException("INVALID_PARAMS", "Invalid SQL language document.");
        if (request.Context.ProviderId != "sqlserver") throw new RequestException("INVALID_PARAMS", "This database language provider is not installed.");
        if (request.Context.ConnectionId is { } id) ValidateId(id);
        if (request.Context.Database is { Length: > 128 } || request.Context.DefaultSchema is { Length: > 128 }
            || request.Context.Project is { Length: > 1024 } || request.Context.Dataset is { Length: > 1024 })
            throw new RequestException("INVALID_PARAMS", "Invalid SQL language connection context.");
        if (!string.IsNullOrEmpty(request.Context.DefaultSchema) || !string.IsNullOrEmpty(request.Context.Project) || !string.IsNullOrEmpty(request.Context.Dataset))
            throw new RequestException("INVALID_PARAMS", "The SQL Server language provider supports database context; schema overrides, projects and datasets are not supported.");
        if (!PositionInText(request.Text, request.Position)) throw new RequestException("INVALID_PARAMS", "The SQL language position is outside its document.");
    }

    private static void ValidateId(string? id)
    {
        if (!Guid.TryParseExact(id, "D", out _)) throw new RequestException("INVALID_PARAMS", "A document or connection ID is required.");
    }

    private string ComputeFingerprint(string text)
    {
        Interlocked.Increment(ref fingerprintComputations);
        return LanguageServiceBroker.ComputeTextFingerprint(text);
    }

    internal static bool PositionInText(string text, LanguagePosition position)
    {
        if (position.Line < 0 || position.Character < 0) return false;
        var line = 0;
        var start = 0;
        for (var at = 0; at < text.Length; at++)
        {
            if (text[at] is not ('\r' or '\n')) continue;
            if (line == position.Line) return position.Character <= at - start;
            if (text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
            start = at + 1;
            line++;
        }
        return line == position.Line && position.Character <= text.Length - start;
    }

    internal static LanguagePosition EndPosition(string text)
    {
        var line = 0;
        var start = 0;
        for (var at = 0; at < text.Length; at++)
        {
            if (text[at] is not ('\r' or '\n')) continue;
            if (text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
            start = at + 1;
            line++;
        }
        return new(line, text.Length - start);
    }

    internal static int CompletionOffset(string text, LanguagePosition position)
    {
        if (!PositionInText(text, position)) return -1;
        var line = 0;
        var start = 0;
        for (var at = 0; at < text.Length && line < position.Line; at++)
        {
            if (text[at] is not ('\r' or '\n')) continue;
            if (text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
            start = at + 1;
            line++;
        }
        return start + position.Character;
    }

    internal static bool BoundedCompletionSyntax(IList<TSqlParserToken> tokens)
    {
        // ScriptDom's grammar is recursive (including left-recursive binary operators such as ||, +, AND/OR, COLLATE, AT, ::
        // and chained method calls such as x.m().m()...). Tokenize before parsing so hostile nesting or chains fail fast,
        // while resetting per-statement counters on semicolons and top-level statement boundaries so normal multi-statement
        // scripts and semicolon-less stored procedures keep full AST completion and definition fidelity.
        if (tokens.Count > 16_384) return false;
        var parentheses = 0;
        var stmtParens = 0;
        var stmtDots = 0;
        var chainedDots = 0;
        var chainDepth = 0;
        var stmtRecursiveKeywords = 0;
        var beginDepth = 0;
        var caseDepth = 0;
        var controlFlowDepth = 0;
        var inControlHeader = false;
        var unary = 0;
        var operators = 0;
        var prevType = TSqlTokenType.None;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            var type = token.TokenType;
            if (type is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment or TSqlTokenType.EndOfFile) continue;

            var text = token.Text ?? "";

            if (type == TSqlTokenType.Semicolon && parentheses == 0)
            {
                stmtParens = 0;
                stmtDots = 0;
                chainedDots = 0;
                stmtRecursiveKeywords = 0;
                operators = 0;
                unary = 0;
                var nextType = TsqlDiagnosticService.NextNonTriviaType(tokens, i);
                if (nextType != TSqlTokenType.Else)
                {
                    if (beginDepth == 0) controlFlowDepth = 0;
                    inControlHeader = false;
                }
                prevType = type;
                continue;
            }

            if (type == TSqlTokenType.Comma && parentheses == 0)
            {
                operators = 0;
                unary = 0;
                if (chainedDots > 0 && parentheses <= chainDepth) chainedDots = 0;
                prevType = type;
                continue;
            }

            if (parentheses == 0 && TsqlDiagnosticService.StatementBoundaryTokens.Contains(type))
            {
                if (TsqlDiagnosticService.IsTopLevelStatementBoundary(tokens, i, type, prevType, caseDepth))
                {
                    operators = 0;
                    if (chainedDots > 0 && parentheses <= chainDepth) chainedDots = 0;
                    stmtParens = 0;
                    stmtDots = 0;
                    stmtRecursiveKeywords = 0;
                    unary = 0;

                    if (type is TSqlTokenType.If or TSqlTokenType.While)
                    {
                        if (inControlHeader)
                        {
                            if (++controlFlowDepth > 64) return false;
                        }
                        else
                        {
                            controlFlowDepth = 1;
                        }
                        inControlHeader = true;
                    }
                    else if (type == TSqlTokenType.Else)
                    {
                        inControlHeader = true;
                    }
                    else
                    {
                        inControlHeader = false;
                    }
                }
                else if (caseDepth == 0 && type == TSqlTokenType.Select && prevType != TSqlTokenType.Dot)
                {
                    operators = 0;
                    if (chainedDots > 0 && parentheses <= chainDepth) chainedDots = 0;
                }
            }

            if (type == TSqlTokenType.LeftParenthesis && (++parentheses > 64 || ++stmtParens > 256)) return false;
            if (type == TSqlTokenType.RightParenthesis)
            {
                if (--parentheses < 0) return false;
                if (chainedDots > 0 && parentheses < chainDepth) chainedDots = 0;
            }

            if (type == TSqlTokenType.Dot)
            {
                if (++stmtDots > 256) return false;
                if (prevType == TSqlTokenType.RightParenthesis)
                {
                    if (chainedDots == 0) chainDepth = parentheses;
                    if (++chainedDots > 32) return false;
                }
            }
            else if (chainedDots > 0 && parentheses <= chainDepth && prevType != TSqlTokenType.Dot
                && type is not (TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier
                    or TSqlTokenType.LeftParenthesis or TSqlTokenType.RightParenthesis))
            {
                chainedDots = 0;
            }

            if (type == TSqlTokenType.Case)
            {
                if (++caseDepth + beginDepth > 64) return false;
            }
            else if (type == TSqlTokenType.Begin && !TsqlDiagnosticService.IsBeginTransaction(tokens, i))
            {
                if (++beginDepth + caseDepth > 64) return false;
            }
            else if (type == TSqlTokenType.End)
            {
                if (caseDepth > 0) caseDepth--;
                else if (beginDepth > 0) beginDepth--;
            }

            if (type is TSqlTokenType.Select or TSqlTokenType.Begin or TSqlTokenType.Case or TSqlTokenType.If or TSqlTokenType.While or TSqlTokenType.Join
                or TSqlTokenType.Union or TSqlTokenType.Intersect or TSqlTokenType.Except
                || string.Equals(text, "APPLY", StringComparison.OrdinalIgnoreCase))
                if (++stmtRecursiveKeywords > 64) return false;

            unary = text is "+" or "-" or "~" || string.Equals(text, "NOT", StringComparison.OrdinalIgnoreCase) ? unary + 1 : 0;
            if (unary > 32) return false;
            if (type is TSqlTokenType.DoubleColon or TSqlTokenType.Collate
                || text is "+" or "-" or "~" or "*" or "/" or "%" or "^" or "|" or "||" or "&" or "=" or "<" or ">" or "<>" or "<=" or ">=" or "!=" or "!<" or "!>" or "+=" or "-=" or "*=" or "/=" or "%=" or "&=" or "|=" or "^=" or "::"
                || string.Equals(text, "AND", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "OR", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "COLLATE", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "AT", StringComparison.OrdinalIgnoreCase))
                if (++operators > 128) return false;
            prevType = type;
        }
        return true;
    }

    public void Dispose()
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            disposed = true;
            foreach (var document in documents.Values) CollectDocumentCancelsLocked(document, ref toCancel);
            documents.Clear();
        }
        CancelAll(toCancel);
    }

    public void Reset()
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            foreach (var document in documents.Values) CollectDocumentCancelsLocked(document, ref toCancel);
        }
        CancelAll(toCancel);
    }
}
