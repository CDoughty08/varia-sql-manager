using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Varia.Backend.Language;

internal enum LanguagePrepassKind { Completion, Hover }

/// <summary>An engine owns its grammar, metadata/auth adapter and server lifecycle. Implementations may use stdio LSP,
/// an in-process library, or another transport without changing the renderer API.</summary>
internal interface ILanguageServiceProvider : IDisposable
{
    string Id { get; }
    LanguageProviderStatus Status();
    /// <summary>Optional pre-pass run outside the broker's document gate and foreground count to warm cold index tiers.</summary>
    Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token) => Task.FromResult<IDisposable?>(null);
    Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token, TimeSpan? remainingDeadline) =>
        PrepassAsync(request, kind, token);
    Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token, TimeSpan? remainingDeadline, string? textFingerprint) =>
        PrepassAsync(request, kind, token, remainingDeadline);
    Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token);
    Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass) => CompleteAsync(request, token);
    Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass, string? textFingerprint) =>
        CompleteAsync(request, token, prepass);
    Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token);
    Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass) => HoverAsync(request, token);
    Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token, IDisposable? prepass, string? textFingerprint) =>
        HoverAsync(request, token, prepass);
    Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token);
    Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token, string? textFingerprint) =>
        DiagnosticsAsync(request, token);
    Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token);
    Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token, string? textFingerprint) =>
        RefreshAsync(request, token);
    Task<LanguageCloseResult> CloseAsync(string documentId, CancellationToken token);
    Task ForgetConnectionAsync(string connectionId);
    void Reset();
}

/// <summary>Routes by explicit engine identity. Each document switches providers in order, including closing the old
/// provider before opening its new context. No SQL Server naming or connection assumptions belong to this registry.</summary>
internal sealed class LanguageServiceBroker(IEnumerable<ILanguageServiceProvider> providers, QueryHintService? hints = null) : IDisposable
{
    internal const int MaxDocuments = 128;
    private readonly Dictionary<string, ILanguageServiceProvider> providers = providers.ToDictionary(provider => provider.Id, StringComparer.Ordinal);
    private readonly object gate = new();
    private readonly Dictionary<string, Binding> documents = new(StringComparer.Ordinal);
    private bool disposed;
    private int suspensions;
    // Descriptions have independent deadlines. Keep the same UTF-16 identity as the language binding
    // without retaining the SQL here or taking its serial lock while opening a database connection.
    private readonly Dictionary<string, Description> descriptions = new(StringComparer.Ordinal);

    private sealed record Description(string ConnectionId, string Database, string? Home, int Version, string Fingerprint,
        CancellationTokenSource Stop)
    {
        public bool Revoked { get; private set; }

        public bool Matches(Binding binding) => !binding.Closing &&
            (binding.ConnectionId is null || binding.ConnectionId == ConnectionId) &&
            (binding.Context is not { } context || context.ProviderId == Providers.SqlServer &&
                context.ConnectionId == ConnectionId && (context.Database ?? Home) == Database) &&
            (binding.Version < Version || binding.Version == Version &&
                (binding.TextFingerprint is null || binding.TextFingerprint == Fingerprint));

        public void Revoke(ref List<CancellationTokenSource>? toCancel)
        {
            if (Revoked) return;
            Revoked = true;
            (toCancel ??= []).Add(Stop);
        }
    }

    internal bool BeginDescribe(DescribeOutputRequest request, string? home, CancellationTokenSource stop)
    {
        var description = new Description(request.ConnectionId, request.Database, home, request.Version,
            ComputeTextFingerprint(request.Text), stop);
        lock (gate)
        {
            if (disposed || suspensions != 0 || descriptions.Count >= 2 || stop.IsCancellationRequested ||
                documents.TryGetValue(request.SessionId, out var binding) && !description.Matches(binding)) return false;
            return descriptions.TryAdd(request.SessionId, description);
        }
    }

    internal bool DescribeCurrent(string sessionId, CancellationTokenSource stop)
    {
        lock (gate) return !disposed && suspensions == 0 && !stop.IsCancellationRequested &&
            descriptions.TryGetValue(sessionId, out var description) && description.Stop == stop && !description.Revoked &&
            (!documents.TryGetValue(sessionId, out var binding) || description.Matches(binding));
    }

    internal void EndDescribe(string sessionId)
    {
        lock (gate) descriptions.Remove(sessionId);
    }

    private long resetCount;
    private long uses;
    private sealed class Binding
    {
        public readonly SemaphoreSlim Serial = new(1, 1);
        public readonly HashSet<BackgroundRequest> Background = [];
        public readonly Dictionary<CancellationTokenSource, PrepassEntry> PrepassTokens = [];
        public readonly Dictionary<string, int> PrepassConnections = new(StringComparer.Ordinal);
        public readonly HashSet<ILanguageServiceProvider> TouchedProviders = [];
        public int Prepass;
        public int Foreground;
        public ILanguageServiceProvider? Provider;
        public CancellationTokenSource? Active;
        public string? ConnectionId;
        public LanguageContext? Context;
        public int Version;
        public string? TextFingerprint;
        public long Epoch;
        public Task<LanguageCloseResult>? CloseTask;
        public bool Closing;
        /// <summary>When a request was last admitted (the broker's use counter): the cap reclaims the oldest idle document.</summary>
        public long LastUsed;
    }
    private sealed class BackgroundRequest(CancellationTokenSource cancellation, string? connectionId, bool isHint)
    {
        public readonly CancellationTokenSource Cancellation = cancellation;
        public readonly string? ConnectionId = connectionId;
        public readonly bool IsHint = isHint;
        public bool Preempted;
    }
    private sealed class PrepassEntry(ILanguageServiceProvider provider)
    {
        public readonly ILanguageServiceProvider Provider = provider;
        public bool Superseded;
    }

    internal LanguageStatus Status() => new([.. providers.Values.Select(provider => provider.Status())]);

    /// <summary>Distinct database names currently selected in open non-closing query tabs on <paramref name="connectionId"/>,
    /// ordered most-recently-used first (for SQL Server startup Names-cap prioritization).</summary>
    internal IReadOnlyList<string> ActiveDatabases(string connectionId)
    {
        List<(string Database, long LastUsed)> found = [];
        lock (gate)
        {
            foreach (var binding in documents.Values)
            {
                if (binding.Closing || binding.ConnectionId != connectionId) continue;
                var db = binding.Context?.Database;
                if (!string.IsNullOrEmpty(db)) found.Add((db, binding.LastUsed));
            }
        }
        if (found.Count == 0) return [];
        found.Sort((a, b) => b.LastUsed.CompareTo(a.LastUsed));
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>(found.Count);
        foreach (var (db, _) in found)
            if (seen.Add(db)) result.Add(db);
        return result;
    }
    internal Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token) =>
        RequestAsync(request, token, (provider, prepass, fingerprint, requestToken) => provider!.CompleteAsync(request, requestToken, prepass, fingerprint),
            prepassKind: LanguagePrepassKind.Completion);
    internal Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token, TimeSpan? remainingDeadline = null) =>
        RequestAsync(request, token, (provider, prepass, fingerprint, requestToken) => provider!.HoverAsync(request, requestToken, prepass, fingerprint),
            prepassKind: LanguagePrepassKind.Hover, remainingDeadline: remainingDeadline);
    internal Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token) =>
        RequestAsync(new(request.DocumentId, request.Version, request.Text, request.Context, new(0, 0)), token,
            (provider, _, fingerprint, requestToken) => provider!.DiagnosticsAsync(request, requestToken, fingerprint), background: true);
    internal async Task<QueryHintResult> QueryHintsAsync(QueryHintRequest request, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (hints is null) throw new RequestException("INVALID_PARAMS", "Query analysis is unavailable.");
        using var reservation = hints.Admit(request);
        return await RequestAsync(new(request.DocumentId, request.Version, request.Text, request.Context, new(0, 0)), token,
            (_, _, _, requestToken) => reservation.RunAsync(requestToken), background: true, isHint: true);
    }
    internal Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token)
    {
        ValidateId(request.DocumentId);
        if (request.Context is null || request.Context.ProviderId is null || !providers.TryGetValue(request.Context.ProviderId, out var provider) || !provider.Status().Refresh)
            throw new RequestException("INVALID_PARAMS", "This database language provider does not support cache refresh.");
        var fingerprint = TextFingerprint(request.Text);
        var document = new LanguageRequest(request.DocumentId, request.Version, request.Text, request.Context, new(0, 0));
        return RequestAsync(document, token, (p, _, fp, refreshToken) => p!.RefreshAsync(request, refreshToken, fp),
            precomputedFingerprint: fingerprint, isRefresh: true);
    }

    private async Task<T> RequestAsync<T>(LanguageRequest request, CancellationToken token, Func<ILanguageServiceProvider?, IDisposable?, string?, CancellationToken, Task<T>> run,
        bool background = false, LanguagePrepassKind? prepassKind = null, TimeSpan? remainingDeadline = null, string? precomputedFingerprint = null,
        bool isRefresh = false, bool isHint = false)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(isHint ? 5 : 25));
        ValidateId(request.DocumentId);
        // Only a validated hint request can use a stateless adapter without an IntelliSense provider.
        if (request.Context is null || request.Context.ProviderId is null || !providers.TryGetValue(request.Context.ProviderId, out var provider) && !isHint)
            throw new RequestException("INVALID_PARAMS", "This database language provider is not installed.");
        var fingerprint = precomputedFingerprint ?? TextFingerprint(request.Text);
        Binding binding;
        Binding? bound = null;
        Binding? prepassRegistered = null;
        PrepassEntry? prepassEntry = null;
        string? prepassConnectionId = null;
        IDisposable? prepassState = null;
        Binding? admitted = null;
        BackgroundRequest? analysis = null;
        var entered = false;
        long epoch = 0;
        long resetBefore = 0;
        try
        {
            while (true)
            {
                Task? closing;
                Task? reclaimed = null;
                List<CancellationTokenSource>? toCancel = null;
                lock (gate)
                {
                    ObjectDisposedException.ThrowIf(disposed, this);
                    deadline.Token.ThrowIfCancellationRequested();
                    if (suspensions != 0) throw new RequestException("BUSY", "SQL language services are paused while a database management action finishes.");
                    if (!documents.TryGetValue(request.DocumentId, out binding!))
                    {
                        if (documents.Count >= MaxDocuments)
                        {
                            // A close already under way frees a slot: wait for it rather than release a live document.
                            // Otherwise a document whose close never came (a window that went without closing its tabs)
                            // must not hold a slot for good: reclaim the least recently used idle one. Requests carry the
                            // full text, so that tab's next request opens it again.
                            (string Id, Binding Binding)? idle = null;
                            foreach (var (id, candidate) in documents)
                            {
                                if (candidate.Closing && candidate.CloseTask is { } freeing) { reclaimed = freeing; break; }
                                if (!candidate.Closing && candidate.Foreground == 0 && candidate.Prepass == 0 && candidate.Background.Count == 0
                                    && (!descriptions.TryGetValue(id, out var pending) || pending.Revoked || pending.Stop.IsCancellationRequested)
                                    && (idle is null || candidate.LastUsed < idle.Value.Binding.LastUsed))
                                    idle = (id, candidate);
                            }
                            if (reclaimed is null)
                            {
                                if (idle is not { } oldest) throw new RequestException("BUSY", "Too many SQL language documents are open. Close unused query tabs.");
                                reclaimed = BeginCloseLocked(oldest.Id, oldest.Binding, ref toCancel);
                            }
                        }
                        else
                        {
                            binding = new();
                            documents.Add(request.DocumentId, binding);
                        }
                    }
                    closing = reclaimed ?? (binding.Closing ? binding.CloseTask : null);
                    if (closing is null)
                    {
                        bound = binding;
                        if (isRefresh)
                        {
                            if (binding.Context is not null && binding.Context != request.Context)
                                throw new RequestException("STALE", "The language refresh refers to an older connection context.");
                            if (request.Version < binding.Version || request.Version == binding.Version && binding.TextFingerprint is not null && fingerprint != binding.TextFingerprint)
                                throw new RequestException("STALE", "The language refresh refers to an older document version.");
                            // Bump epoch and admit foreground atomically under gate so later requests cannot overtake
                            // this refresh and earlier queued requests are discarded when they reach Serial.
                            binding.Epoch++;
                            CollectBindingCancelsLocked(binding, ref toCancel);
                        }
                        epoch = binding.Epoch;
                        resetBefore = resetCount;
                        binding.LastUsed = ++uses;
                        if (prepassKind is not null)
                        {
                            if (request.Version < binding.Version || request.Version == binding.Version && binding.TextFingerprint is not null && fingerprint != binding.TextFingerprint)
                                throw new RequestException("STALE", "The SQL language request refers to an older document version.");
                            binding.Prepass++;
                            prepassEntry = new(provider!);
                            binding.PrepassTokens[deadline] = prepassEntry;
                            binding.TouchedProviders.Add(provider!);
                            if (request.Context.ConnectionId is { } connId)
                            {
                                binding.ConnectionId ??= connId;
                                binding.PrepassConnections[connId] = binding.PrepassConnections.TryGetValue(connId, out var count) ? count + 1 : 1;
                                prepassConnectionId = connId;
                            }
                            prepassRegistered = binding;
                            // Hints yield immediately. Diagnostics can still progress during foreground cold-tier waits.
                            PreemptLocked(binding, ref toCancel, hintsOnly: true);
                        }
                        else if (background)
                        {
                            if (binding.Foreground != 0 || isHint && binding.Prepass != 0)
                                throw new RequestException("STALE", "SQL analysis is paused while an interactive language request finishes.");
                            analysis = new(deadline, request.Context.ConnectionId, isHint);
                            binding.Background.Add(analysis);
                            admitted = binding;
                        }
                        else
                        {
                            binding.Foreground++;
                            admitted = binding;
                            // Register before waiting for Serial: a queued foreground request must also prevent
                            // background work from overtaking it or retaining the native document gate.
                            PreemptLocked(binding, ref toCancel);
                        }
                    }
                }
                CancelAll(toCancel);
                if (closing is null) break;
                if (reclaimed is not null)
                {
                    // The reclaimed document's cleanup failing is not this request's failure; its slot is free once it ends.
                    try { await reclaimed.WaitAsync(deadline.Token); }
                    catch (Exception) when (!deadline.Token.IsCancellationRequested) { }
                    continue;
                }
                // An accepted close can still be retiring an idle language process. A newly registered request belongs
                // to the next binding; requests registered before Closing retain the old binding and reject as stale.
                await closing.WaitAsync(deadline.Token);
            }

            if (prepassKind is not null)
            {
                // Run the provider's pre-pass outside gate, binding.Serial and binding.Foreground so cold-tier waits
                // never block other requests on the document or preempt diagnostics while waiting.
                prepassState = await provider!.PrepassAsync(request, prepassKind.Value, deadline.Token, remainingDeadline, fingerprint);
                List<CancellationTokenSource>? toCancel = null;
                lock (gate)
                {
                    UnregisterPrepassLocked(ref prepassRegistered, ref prepassConnectionId, deadline);
                    ObjectDisposedException.ThrowIf(disposed, this);
                    if (suspensions != 0) throw new RequestException("BUSY", "SQL language services are paused while a database management action finishes.");
                    if (binding.Closing) throw new RequestException("STALE", "The SQL language document has closed.");
                    if (binding.Epoch != epoch || resetCount != resetBefore) throw new RequestException("STALE", "A newer language refresh superseded this request.");
                    if (request.Version < binding.Version || request.Version == binding.Version && binding.TextFingerprint is not null && fingerprint != binding.TextFingerprint)
                        throw new RequestException("STALE", "The SQL language request refers to an older document version.");
                    deadline.Token.ThrowIfCancellationRequested();
                    binding.LastUsed = ++uses;
                    binding.Foreground++;
                    admitted = binding;
                    PreemptLocked(binding, ref toCancel);
                }
                CancelAll(toCancel);
            }

            await binding.Serial.WaitAsync(deadline.Token);
            entered = true;
            List<CancellationTokenSource>? supersededCancels = null;
            lock (gate)
            {
                // Preemption marks the request here, then signals its token outside the lock. A queued hint
                // must not stamp a newer version while the foreground prepass is signalling cancellations.
                if (background) CheckBackgroundLocked(binding);
                if (binding.Closing) throw new RequestException("STALE", "The SQL language document has closed.");
                if (binding.Epoch != epoch || resetCount != resetBefore) throw new RequestException("STALE", "A newer language refresh superseded this request.");
                if (suspensions != 0) throw new RequestException("BUSY", "SQL language services are paused while a database management action finishes.");
                if (request.Version < binding.Version || request.Version == binding.Version && binding.TextFingerprint is not null && fingerprint != binding.TextFingerprint)
                    throw new RequestException("STALE", "The SQL language request refers to an older document version.");
                if (isHint && binding.Context is not null && binding.Context != request.Context)
                    throw new RequestException("STALE", "Query analysis refers to an older connection context.");
                binding.Active = deadline; binding.ConnectionId = request.Context.ConnectionId; binding.Context = request.Context;
                binding.Version = request.Version; binding.TextFingerprint = fingerprint;
                if (descriptions.TryGetValue(request.DocumentId, out var description) && !description.Matches(binding))
                    description.Revoke(ref supersededCancels);
            }
            List<ILanguageServiceProvider>? toClose = null;
            lock (gate)
            {
                if (binding.Provider is { } previous && !ReferenceEquals(previous, provider))
                    (toClose ??= []).Add(previous);
                foreach (var touched in binding.TouchedProviders)
                    if (!ReferenceEquals(touched, provider) && (toClose is null || !toClose.Contains(touched)))
                        (toClose ??= []).Add(touched);
                if (toClose is not null)
                {
                    foreach (var (prepassToken, entry) in binding.PrepassTokens.ToArray())
                        if (toClose.Contains(entry.Provider)) { entry.Superseded = true; (supersededCancels ??= []).Add(prepassToken); }
                }
            }
            CancelAll(supersededCancels);
            if (toClose is not null)
            {
                foreach (var previous in toClose)
                {
                    await previous.CloseAsync(request.DocumentId, deadline.Token);
                    lock (gate) binding.TouchedProviders.Remove(previous);
                }
            }
            lock (gate)
            {
                binding.Provider = provider;
                if (provider is not null) binding.TouchedProviders.Add(provider);
            }
            var result = await run(provider, prepassState, fingerprint, deadline.Token);
            if (background)
            {
                lock (gate) CheckBackgroundLocked(binding);
            }
            return result;
        }
        catch (RequestException ex) when (ex.Code == "STALE" && IsSuspended())
        {
            throw new RequestException("BUSY", "SQL language services are paused while a database management action finishes.");
        }
        catch (Exception) when (Preempted())
        {
            // A cancelled native client can report process loss instead of cancellation while it is retiring.
            throw new RequestException("STALE", "SQL analysis was superseded by an interactive language request.");
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            bool busy;
            bool stale;
            lock (gate)
            {
                var target = admitted ?? prepassRegistered ?? bound;
                busy = suspensions != 0;
                stale = !busy && (disposed || analysis?.Preempted == true
                    || prepassEntry?.Superseded == true
                    || target?.Closing == true
                    || target is not null && target.Epoch != epoch
                    || target is not null && resetCount != resetBefore);
            }
            if (busy) throw new RequestException("BUSY", "SQL language services are paused while a database management action finishes.");
            throw new RequestException(stale ? "STALE" : "TIMEOUT", stale ? "The SQL language request was superseded or its document closed." : "The SQL language request exceeded its time limit.");
        }
        finally
        {
            prepassState?.Dispose();
            lock (gate)
            {
                UnregisterPrepassLocked(ref prepassRegistered, ref prepassConnectionId, deadline);
                if (admitted is not null)
                {
                    if (analysis is not null) admitted.Background.Remove(analysis);
                    else admitted.Foreground--;
                    if (entered) admitted.Active = null;
                }
            }
            if (entered) admitted!.Serial.Release();
        }

        void CheckBackgroundLocked(Binding binding)
        {
            deadline.Token.ThrowIfCancellationRequested();
            if (disposed || analysis?.Preempted == true || binding.Closing || binding.Epoch != epoch ||
                resetCount != resetBefore || suspensions != 0)
                throw new RequestException("STALE", "The background language request was superseded.");
        }

        bool Preempted()
        {
            lock (gate) return !token.IsCancellationRequested && analysis?.Preempted == true;
        }

        bool IsSuspended()
        {
            lock (gate) return suspensions != 0;
        }
    }

    private static void UnregisterPrepassLocked(ref Binding? registered, ref string? connectionId, CancellationTokenSource deadline)
    {
        if (registered is null) return;
        registered.PrepassTokens.Remove(deadline);
        if (registered.Prepass > 0) registered.Prepass--;
        if (connectionId is not null && registered.PrepassConnections.TryGetValue(connectionId, out var count))
        {
            if (count <= 1) registered.PrepassConnections.Remove(connectionId);
            else registered.PrepassConnections[connectionId] = count - 1;
        }
        registered = null;
        connectionId = null;
    }

    private static void PreemptLocked(Binding binding, ref List<CancellationTokenSource>? toCancel, bool hintsOnly = false)
    {
        foreach (var pending in binding.Background)
        {
            if (hintsOnly && !pending.IsHint || pending.Preempted) continue;
            pending.Preempted = true;
            (toCancel ??= []).Add(pending.Cancellation);
        }
    }

    private static void CollectBindingCancelsLocked(Binding binding, ref List<CancellationTokenSource>? toCancel)
    {
        if (binding.Active is { } active) (toCancel ??= []).Add(active);
        foreach (var pending in binding.Background)
            if (!ReferenceEquals(pending.Cancellation, binding.Active)) (toCancel ??= []).Add(pending.Cancellation);
        foreach (var prepass in binding.PrepassTokens.Keys) (toCancel ??= []).Add(prepass);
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

    internal async Task<LanguageCloseResult> CloseAsync(string id, CancellationToken token)
    {
        ValidateId(id);
        Binding? binding;
        Task<LanguageCloseResult> cleanup;
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            if (descriptions.TryGetValue(id, out var description)) description.Revoke(ref toCancel);
            cleanup = documents.TryGetValue(id, out binding) ? BeginCloseLocked(id, binding, ref toCancel)
                : Task.FromResult(new LanguageCloseResult(toCancel is not null));
        }
        CancelAll(toCancel);
        try { return await cleanup.WaitAsync(TimeSpan.FromSeconds(5), token); }
        catch (TimeoutException) { return new(true); } // Accepted: marked closed immediately; bounded cleanup finishes in the background.
    }

    /// <summary>Marks the document closed and starts its cleanup, once. Called under the gate.</summary>
    private Task<LanguageCloseResult> BeginCloseLocked(string id, Binding binding, ref List<CancellationTokenSource>? toCancel)
    {
        binding.Closing = true;
        if (descriptions.TryGetValue(id, out var description)) description.Revoke(ref toCancel);
        CollectBindingCancelsLocked(binding, ref toCancel);
        if (binding.CloseTask is null)
        {
            binding.CloseTask = Task.Run(() => CloseCoreAsync(id, binding));
            _ = binding.CloseTask.ContinueWith(done => _ = done.Exception, TaskContinuationOptions.OnlyOnFaulted);
        }
        return binding.CloseTask;
    }

    private async Task<LanguageCloseResult> CloseCoreAsync(string id, Binding binding)
    {
        // Closing is cleanup: finish releasing state even when the renderer's close deadline expires while queued.
        await binding.Serial.WaitAsync(CancellationToken.None);
        try
        {
            List<ILanguageServiceProvider> toClose = [];
            lock (gate)
            {
                if (binding.Provider is { } current) toClose.Add(current);
                foreach (var touched in binding.TouchedProviders)
                    if (!toClose.Contains(touched)) toClose.Add(touched);
                binding.TouchedProviders.Clear();
                binding.Provider = null;
            }
            foreach (var provider in toClose)
                await provider.CloseAsync(id, CancellationToken.None);
            return new(true);
        }
        finally
        {
            lock (gate) if (documents.TryGetValue(id, out var current) && ReferenceEquals(current, binding)) documents.Remove(id);
            binding.Serial.Release();
        }
    }

    internal async Task ForgetConnectionAsync(string id)
    {
        string[] ids;
        lock (gate) ids = [.. documents.Where(pair => pair.Value.ConnectionId == id || pair.Value.PrepassConnections.ContainsKey(id)
            || pair.Value.Background.Any(pending => pending.ConnectionId == id)).Select(pair => pair.Key)
            .Concat(descriptions.Where(pair => pair.Value.ConnectionId == id).Select(pair => pair.Key)).Distinct()];
        await Task.WhenAll(ids.Select(document => CloseAsync(document, CancellationToken.None)));
        foreach (var provider in providers.Values) await provider.ForgetConnectionAsync(id);
    }

    /// <summary>Exclusive database actions must not be blocked by this app's own metadata connections. Hold a suspension
    /// through the action so typing cannot open them again between pool cleanup and the actual DDL.</summary>
    internal IDisposable Suspend()
    {
        lock (gate) suspensions++;
        Reset();
        return new Suspension(this);
    }

    internal void Reset()
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            resetCount++;
            foreach (var description in descriptions.Values) description.Revoke(ref toCancel);
            foreach (var binding in documents.Values) CollectBindingCancelsLocked(binding, ref toCancel);
        }
        CancelAll(toCancel);
        foreach (var provider in providers.Values) provider.Reset();
    }

    private sealed class Suspension(LanguageServiceBroker owner) : IDisposable
    {
        private int ended;
        public void Dispose() { if (Interlocked.Exchange(ref ended, 1) == 0) lock (owner.gate) owner.suspensions--; }
    }

    private static void ValidateId(string? id)
    {
        if (!Guid.TryParseExact(id, "D", out _)) throw new RequestException("INVALID_PARAMS", "A language document ID is required.");
    }

    // Providers own their document budget; stale-request checks must not retain another full copy of every buffer.
    internal static string ComputeTextFingerprint(string text) => Convert.ToBase64String(SHA256.HashData(MemoryMarshal.AsBytes(text.AsSpan())));
    private static string? TextFingerprint(string? text) => text is null ? null : ComputeTextFingerprint(text);

    public void Dispose()
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (gate)
        {
            disposed = true;
            foreach (var description in descriptions.Values) description.Revoke(ref toCancel);
            foreach (var binding in documents.Values) CollectBindingCancelsLocked(binding, ref toCancel);
            documents.Clear();
        }
        CancelAll(toCancel);
        foreach (var provider in providers.Values) provider.Dispose();
    }
}
