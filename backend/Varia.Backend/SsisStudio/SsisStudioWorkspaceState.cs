using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// In-memory session state for open SSIS Studio workspaces inside <c>Varia.Backend</c>.
/// Holds unlocked project passwords and write-only secret slots solely in process memory,
/// never returning plaintext secrets in any IPC response, and scrubs buffers on unload, close, or disposal.
/// </summary>
internal sealed class SsisStudioWorkspaceState(ISsisPasswordCrypto? passwordCrypto = null) : IDisposable
{
    private static readonly StringComparer PathKeyComparer =
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparer.OrdinalIgnoreCase
            : StringComparer.Ordinal;

    private sealed class RefCountedFileLock
    {
        public SemaphoreSlim Semaphore { get; } = new(1, 1);
        public int RefCount;
    }

    private sealed class FileLockLease(SsisStudioWorkspaceState owner, string key, RefCountedFileLock entry) : IDisposable
    {
        private int disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            owner.ReleaseFileLock(key, entry, releaseSemaphore: true);
        }
    }

    private sealed class MultiFileLockLease(List<IDisposable> leases) : IDisposable
    {
        private int disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            for (var i = leases.Count - 1; i >= 0; i--)
            {
                leases[i].Dispose();
            }
        }
    }

    private readonly ConcurrentDictionary<string, SolutionSession> sessions = new(StringComparer.Ordinal);
    private readonly Lock gate = new();
    private readonly Lock fileLocksGate = new();
    private readonly Dictionary<string, RefCountedFileLock> fileLocks = new(PathKeyComparer);
    internal ISsisPasswordCrypto PasswordCrypto => passwordCrypto ?? SsisPasswordCrypto.Default;
    internal DiffBlobStageStore DiffBlobs { get; } = new();

    /// <summary>
    /// Acquires an exclusive async lock for a single canonical file path (<c>.dtsx</c>, <c>.dtproj</c>,
    /// <c>Project.params</c>, <c>.conmgr</c>, <c>.varia.json</c>, etc.) to serialize concurrent read-modify-write handlers.
    /// </summary>
    public async Task<IDisposable> AcquireFileLockAsync(string canonicalPath, CancellationToken token)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(canonicalPath);
        var key = NormalizeLockKey(canonicalPath);
        RefCountedFileLock entry;
        lock (fileLocksGate)
        {
            if (!fileLocks.TryGetValue(key, out entry!))
            {
                entry = new RefCountedFileLock();
                fileLocks[key] = entry;
            }
            entry.RefCount++;
        }

        try
        {
            await entry.Semaphore.WaitAsync(token).ConfigureAwait(false);
        }
        catch
        {
            ReleaseFileLock(key, entry, releaseSemaphore: false);
            throw;
        }

        return new FileLockLease(this, key, entry);
    }

    /// <summary>
    /// Acquires exclusive async locks for multiple canonical paths in deterministic sorted order to prevent deadlocks.
    /// </summary>
    public async Task<IDisposable> AcquireFileLocksAsync(IEnumerable<string?> canonicalPaths, CancellationToken token)
    {
        ArgumentNullException.ThrowIfNull(canonicalPaths);
        var orderedKeys = canonicalPaths
            .Where(static p => !string.IsNullOrWhiteSpace(p))
            .Select(static p => NormalizeLockKey(p!))
            .Distinct(PathKeyComparer)
            .OrderBy(static k => k, PathKeyComparer)
            .ToList();

        if (orderedKeys.Count == 0)
        {
            return new MultiFileLockLease([]);
        }
        if (orderedKeys.Count == 1)
        {
            return await AcquireFileLockAsync(orderedKeys[0], token).ConfigureAwait(false);
        }

        var acquired = new List<IDisposable>(orderedKeys.Count);
        try
        {
            foreach (var key in orderedKeys)
            {
                acquired.Add(await AcquireFileLockAsync(key, token).ConfigureAwait(false));
            }
            return new MultiFileLockLease(acquired);
        }
        catch
        {
            for (var i = acquired.Count - 1; i >= 0; i--)
            {
                acquired[i].Dispose();
            }
            throw;
        }
    }

    private static string NormalizeLockKey(string path) =>
        Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

    private void ReleaseFileLock(string key, RefCountedFileLock entry, bool releaseSemaphore)
    {
        if (releaseSemaphore)
        {
            entry.Semaphore.Release();
        }

        var shouldDispose = false;
        lock (fileLocksGate)
        {
            entry.RefCount--;
            if (entry.RefCount <= 0 && fileLocks.TryGetValue(key, out var current) && ReferenceEquals(current, entry))
            {
                fileLocks.Remove(key);
                shouldDispose = true;
            }
        }

        if (shouldDispose)
        {
            entry.Semaphore.Dispose();
        }
    }

    public string CreateOrGetSession(string? sessionId = null)
    {
        var id = string.IsNullOrWhiteSpace(sessionId) ? Guid.NewGuid().ToString("D") : sessionId;
        sessions.GetOrAdd(id, static key => new SolutionSession(key));
        return id;
    }

    public bool TryGetSession(string sessionId, out SolutionSession? session) =>
        sessions.TryGetValue(sessionId, out session);

    public void SetProjectPassword(string sessionId, string projectKey, string password)
    {
        var session = sessions.GetOrAdd(sessionId, static key => new SolutionSession(key));
        lock (gate)
        {
            session.SetPassword(projectKey, password);
        }
    }

    public bool TryGetProjectPassword(string sessionId, string projectKey, out string password)
    {
        if (sessions.TryGetValue(sessionId, out var session))
        {
            lock (gate)
            {
                return session.TryGetPassword(projectKey, out password);
            }
        }
        password = string.Empty;
        return false;
    }

    public bool ClearProjectPassword(string sessionId, string projectKey)
    {
        if (!sessions.TryGetValue(sessionId, out var session)) return false;
        lock (gate)
        {
            return session.ClearPassword(projectKey);
        }
    }

    public bool UnloadProject(string sessionId, string projectKey)
    {
        if (!sessions.TryGetValue(sessionId, out var session)) return false;
        lock (gate)
        {
            return session.ScrubProject(projectKey);
        }
    }

    public void SetSecret(string sessionId, string projectKey, string slotKind, string ownerId, string secretName, string value)
    {
        var session = sessions.GetOrAdd(sessionId, static key => new SolutionSession(key));
        lock (gate)
        {
            session.SetSecret(projectKey, slotKind, ownerId, secretName, value);
        }
    }

    public bool TryGetSecret(string sessionId, string projectKey, string slotKind, string ownerId, string secretName, out string value)
    {
        if (sessions.TryGetValue(sessionId, out var session))
        {
            lock (gate)
            {
                return session.TryGetSecret(projectKey, slotKind, ownerId, secretName, out value);
            }
        }
        value = string.Empty;
        return false;
    }

    public bool HasSecret(string sessionId, string projectKey, string slotKind, string ownerId, string secretName)
    {
        if (!sessions.TryGetValue(sessionId, out var session)) return false;
        lock (gate)
        {
            return session.HasSecret(projectKey, slotKind, ownerId, secretName);
        }
    }

    public bool RemoveSecret(string sessionId, string projectKey, string slotKind, string ownerId, string secretName)
    {
        if (!sessions.TryGetValue(sessionId, out var session)) return false;
        lock (gate)
        {
            return session.RemoveSecret(projectKey, slotKind, ownerId, secretName);
        }
    }

    public bool TryGetSearchSnapshot(string sessionId, string cacheKey, out SsisSolutionSearchSnapshot? snapshot)
    {
        if (sessions.TryGetValue(sessionId, out var session))
        {
            lock (gate)
            {
                return session.TryGetSearchSnapshot(cacheKey, out snapshot);
            }
        }
        snapshot = null;
        return false;
    }

    public void SetSearchSnapshot(string sessionId, SsisSolutionSearchSnapshot snapshot)
    {
        var session = sessions.GetOrAdd(sessionId, static key => new SolutionSession(key));
        lock (gate)
        {
            session.SetSearchSnapshot(snapshot);
        }
    }

    public void InvalidateSearchSnapshot(string sessionId)
    {
        if (!sessions.TryGetValue(sessionId, out var session)) return;
        lock (gate)
        {
            session.InvalidateSearchSnapshot();
        }
    }

    public void InvalidateAllSearchSnapshots()
    {
        lock (gate)
        {
            foreach (var pair in sessions)
            {
                pair.Value.InvalidateSearchSnapshot();
            }
        }
    }

    public bool CloseSession(string sessionId)
    {
        DiffBlobs.ScrubSession(sessionId);
        if (!sessions.TryRemove(sessionId, out var session)) return false;
        lock (gate)
        {
            session.ScrubAll();
        }
        return true;
    }

    public void ClearAll()
    {
        DiffBlobs.ClearAll();
        lock (gate)
        {
            foreach (var pair in sessions)
            {
                pair.Value.ScrubAll();
            }
            sessions.Clear();
        }
    }

    public void Dispose()
    {
        ClearAll();
        DiffBlobs.Dispose();
    }

    /// <summary>
    /// Zero-temp-file in-memory chunked staging store for large Semantic Diff blobs (&gt; 1.5 MiB inline threshold).
    /// Supports symmetric <c>beforeStageId</c> + <c>afterStageId</c> staging up to 32 MiB per blob (64 MiB total),
    /// linked to <c>solutionSessionId</c> with <see cref="CryptographicOperations.ZeroMemory"/> on consume, abort,
    /// <see cref="CloseSession"/>, and <see cref="Dispose"/>.
    /// </summary>
    internal sealed class DiffBlobStageStore : IDisposable
    {
        public const int MaxChunkBytes = 2 * 1024 * 1024;
        public const long MaxBlobBytes = 32L * 1024 * 1024;
        public const long MaxTotalBytes = 64L * 1024 * 1024;
        public const int MaxChunksPerBlob = 64;
        public const int MaxConcurrentStages = 16;

        private sealed class StagedBlob(string stageId, string solutionSessionId, long totalBytes, int expectedChunks)
        {
            public string StageId { get; } = stageId;
            public string SolutionSessionId { get; } = solutionSessionId;
            public long TotalBytes { get; } = totalBytes;
            public int ExpectedChunks { get; } = expectedChunks;
            public byte[]?[] Chunks { get; } = new byte[]?[expectedChunks];
            public int ReceivedChunks { get; set; }
            public long ReceivedBytes { get; set; }

            public void ZeroChunks()
            {
                for (var i = 0; i < Chunks.Length; i++)
                {
                    if (Chunks[i] is not null)
                    {
                        CryptographicOperations.ZeroMemory(Chunks[i]);
                        Chunks[i] = null;
                    }
                }
            }
        }

        private readonly Lock gate = new();
        private readonly Dictionary<string, StagedBlob> entries = new(StringComparer.Ordinal);
        private readonly long maxTotalBytes;
        private long reservedBytes;
        private bool disposed;

        public DiffBlobStageStore(long maxTotalBytes = MaxTotalBytes)
        {
            this.maxTotalBytes = maxTotalBytes;
        }

        public long ReservedBytes
        {
            get { lock (gate) return reservedBytes; }
        }

        public int Count
        {
            get { lock (gate) return entries.Count; }
        }

        public string Begin(string solutionSessionId, long totalBytes, int expectedChunks)
        {
            if (string.IsNullOrWhiteSpace(solutionSessionId))
                throw new RequestException("INVALID_PARAMS", "solutionSessionId is required for diff blob staging.");
            if (totalBytes < 1 || totalBytes > MaxBlobBytes)
                throw new RequestException("TOO_LARGE", $"Staged diff blob exceeds the {MaxBlobBytes / (1024 * 1024)} MiB per-blob limit.");
            if (expectedChunks < 1 || expectedChunks > MaxChunksPerBlob)
                throw new RequestException("INVALID_PARAMS", $"Expected chunk count must be between 1 and {MaxChunksPerBlob}.");
            if (totalBytes > (long)expectedChunks * MaxChunkBytes)
                throw new RequestException("INVALID_PARAMS", "Declared total bytes cannot fit within the declared chunk count at 2 MiB per chunk.");

            lock (gate)
            {
                if (disposed) throw new RequestException("BACKEND_ERROR", "The diff stage store has been disposed.");
                if (entries.Count >= MaxConcurrentStages)
                    throw new RequestException("BUSY", "Too many concurrent staged diff blobs.");
                if (reservedBytes + totalBytes > maxTotalBytes)
                    throw new RequestException("TOO_LARGE", $"Total staged diff memory would exceed the {maxTotalBytes / (1024 * 1024)} MiB limit.");

                var stageId = Guid.NewGuid().ToString("D");
                entries[stageId] = new StagedBlob(stageId, solutionSessionId, totalBytes, expectedChunks);
                reservedBytes += totalBytes;
                return stageId;
            }
        }

        public (int ReceivedChunks, long ReceivedBytes) AddChunk(string solutionSessionId, string stageId, int index, byte[] data)
        {
            if (data.Length < 1)
            {
                CryptographicOperations.ZeroMemory(data);
                throw new RequestException("INVALID_PARAMS", "Staged diff chunk must not be empty.");
            }
            if (data.Length > MaxChunkBytes)
            {
                CryptographicOperations.ZeroMemory(data);
                throw new RequestException("TOO_LARGE", "Staged diff chunk must be at most 2 MiB.");
            }

            lock (gate)
            {
                if (disposed || !entries.TryGetValue(stageId, out var entry)
                    || !string.Equals(entry.SolutionSessionId, solutionSessionId, StringComparison.Ordinal))
                {
                    CryptographicOperations.ZeroMemory(data);
                    throw new RequestException("NOT_FOUND", "The staged diff blob was not found for this session.");
                }
                if (index < 0 || index >= entry.ExpectedChunks)
                {
                    CryptographicOperations.ZeroMemory(data);
                    throw new RequestException("INVALID_PARAMS", "Staged diff chunk index is out of range.");
                }
                if (entry.Chunks[index] is not null)
                {
                    CryptographicOperations.ZeroMemory(data);
                    throw new RequestException("INVALID_PARAMS", "Staged diff chunk index was already uploaded.");
                }
                if (entry.ReceivedBytes + data.Length > entry.TotalBytes)
                {
                    CryptographicOperations.ZeroMemory(data);
                    throw new RequestException("TOO_LARGE", "Uploaded diff chunk bytes exceed the declared total size.");
                }

                entry.Chunks[index] = data;
                entry.ReceivedChunks++;
                entry.ReceivedBytes += data.Length;
                return (entry.ReceivedChunks, entry.ReceivedBytes);
            }
        }

        public byte[] Consume(string solutionSessionId, string stageId)
        {
            lock (gate)
            {
                if (disposed || !entries.TryGetValue(stageId, out var entry)
                    || !string.Equals(entry.SolutionSessionId, solutionSessionId, StringComparison.Ordinal))
                {
                    throw new RequestException("NOT_FOUND", "The staged diff blob was not found for this session.");
                }

                if (entry.ReceivedChunks != entry.ExpectedChunks || entry.ReceivedBytes != entry.TotalBytes)
                {
                    throw new RequestException("INVALID_PARAMS", "All declared diff chunks must be uploaded before diffing.");
                }

                var assembled = new byte[entry.TotalBytes];
                var offset = 0;
                for (var i = 0; i < entry.ExpectedChunks; i++)
                {
                    var chunk = entry.Chunks[i]!;
                    Buffer.BlockCopy(chunk, 0, assembled, offset, chunk.Length);
                    offset += chunk.Length;
                    CryptographicOperations.ZeroMemory(chunk);
                    entry.Chunks[i] = null;
                }

                entries.Remove(stageId);
                reservedBytes -= entry.TotalBytes;
                return assembled;
            }
        }

        public bool Abort(string solutionSessionId, string stageId)
        {
            lock (gate)
            {
                if (!entries.TryGetValue(stageId, out var entry)
                    || !string.Equals(entry.SolutionSessionId, solutionSessionId, StringComparison.Ordinal))
                {
                    return false;
                }
                entry.ZeroChunks();
                entries.Remove(stageId);
                reservedBytes -= entry.TotalBytes;
                return true;
            }
        }

        public int ScrubSession(string solutionSessionId)
        {
            lock (gate)
            {
                var toRemove = new List<string>();
                foreach (var pair in entries)
                {
                    if (string.Equals(pair.Value.SolutionSessionId, solutionSessionId, StringComparison.Ordinal))
                    {
                        toRemove.Add(pair.Key);
                    }
                }
                foreach (var key in toRemove)
                {
                    var entry = entries[key];
                    entry.ZeroChunks();
                    reservedBytes -= entry.TotalBytes;
                    entries.Remove(key);
                }
                return toRemove.Count;
            }
        }

        public void ClearAll()
        {
            lock (gate)
            {
                foreach (var entry in entries.Values)
                {
                    entry.ZeroChunks();
                }
                entries.Clear();
                reservedBytes = 0;
            }
        }

        internal byte[]? PeekChunkForTest(string stageId, int index)
        {
            lock (gate)
            {
                if (!entries.TryGetValue(stageId, out var entry)) return null;
                if (index < 0 || index >= entry.Chunks.Length) return null;
                return entry.Chunks[index];
            }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
                foreach (var entry in entries.Values)
                {
                    entry.ZeroChunks();
                }
                entries.Clear();
                reservedBytes = 0;
            }
        }
    }

    internal sealed class SolutionSession(string id)
    {
        public string Id { get; } = id;
        private readonly Dictionary<string, char[]> projectPasswords = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, Dictionary<string, char[]>> projectSecrets = new(StringComparer.OrdinalIgnoreCase);
        private SsisSolutionSearchSnapshot? searchSnapshot;

        private static void ZeroChars(char[] chars)
        {
            if (chars.Length > 0)
            {
                CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(chars.AsSpan()));
            }
        }

        public void SetPassword(string projectKey, string password)
        {
            if (projectPasswords.TryGetValue(projectKey, out var existing))
            {
                ZeroChars(existing);
            }
            projectPasswords[projectKey] = password.ToCharArray();
            searchSnapshot = null;
        }

        public bool TryGetPassword(string projectKey, out string password)
        {
            if (projectPasswords.TryGetValue(projectKey, out var chars))
            {
                password = new string(chars);
                return true;
            }
            password = string.Empty;
            return false;
        }

        public bool ClearPassword(string projectKey)
        {
            if (!projectPasswords.Remove(projectKey, out var existing)) return false;
            ZeroChars(existing);
            searchSnapshot = null;
            return true;
        }

        public void SetSecret(string projectKey, string slotKind, string ownerId, string secretName, string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                RemoveSecret(projectKey, slotKind, ownerId, secretName);
                return;
            }
            if (!projectSecrets.TryGetValue(projectKey, out var slots))
            {
                slots = new Dictionary<string, char[]>(StringComparer.Ordinal);
                projectSecrets[projectKey] = slots;
            }
            var composite = $"{slotKind}\0{ownerId}\0{secretName}";
            if (slots.TryGetValue(composite, out var existing))
            {
                ZeroChars(existing);
            }
            slots[composite] = value.ToCharArray();
        }

        public bool HasSecret(string projectKey, string slotKind, string ownerId, string secretName)
        {
            var composite = $"{slotKind}\0{ownerId}\0{secretName}";
            return projectSecrets.TryGetValue(projectKey, out var slots)
                && slots.TryGetValue(composite, out var chars)
                && chars.Length > 0;
        }

        public bool TryGetSecret(string projectKey, string slotKind, string ownerId, string secretName, out string value)
        {
            var composite = $"{slotKind}\0{ownerId}\0{secretName}";
            if (projectSecrets.TryGetValue(projectKey, out var slots) && slots.TryGetValue(composite, out var chars))
            {
                value = new string(chars);
                return true;
            }
            value = string.Empty;
            return false;
        }

        public bool RemoveSecret(string projectKey, string slotKind, string ownerId, string secretName)
        {
            var composite = $"{slotKind}\0{ownerId}\0{secretName}";
            if (projectSecrets.TryGetValue(projectKey, out var slots) && slots.Remove(composite, out var chars))
            {
                ZeroChars(chars);
                return true;
            }
            return false;
        }

        public bool TryGetSearchSnapshot(string cacheKey, out SsisSolutionSearchSnapshot? snapshot)
        {
            if (searchSnapshot is not null && string.Equals(searchSnapshot.CacheKey, cacheKey, StringComparison.Ordinal))
            {
                snapshot = searchSnapshot;
                return true;
            }
            snapshot = null;
            return false;
        }

        public void SetSearchSnapshot(SsisSolutionSearchSnapshot snapshot)
        {
            searchSnapshot = snapshot;
        }

        public void InvalidateSearchSnapshot()
        {
            searchSnapshot = null;
        }

        public bool ScrubProject(string projectKey)
        {
            var removed = false;
            searchSnapshot = null;
            if (projectPasswords.Remove(projectKey, out var pw))
            {
                ZeroChars(pw);
                removed = true;
            }
            if (projectSecrets.Remove(projectKey, out var slots))
            {
                foreach (var chars in slots.Values) ZeroChars(chars);
                slots.Clear();
                removed = true;
            }
            return removed;
        }

        public void ScrubAll()
        {
            searchSnapshot = null;
            foreach (var pw in projectPasswords.Values) ZeroChars(pw);
            projectPasswords.Clear();
            foreach (var slots in projectSecrets.Values)
            {
                foreach (var chars in slots.Values) ZeroChars(chars);
                slots.Clear();
            }
            projectSecrets.Clear();
        }
    }
}
