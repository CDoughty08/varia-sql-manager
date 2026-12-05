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
    private readonly ConcurrentDictionary<string, SolutionSession> sessions = new(StringComparer.Ordinal);
    private readonly Lock gate = new();
    internal ISsisPasswordCrypto PasswordCrypto => passwordCrypto ?? SsisPasswordCrypto.Default;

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
        if (!sessions.TryRemove(sessionId, out var session)) return false;
        lock (gate)
        {
            session.ScrubAll();
        }
        return true;
    }

    public void ClearAll()
    {
        lock (gate)
        {
            foreach (var pair in sessions)
            {
                pair.Value.ScrubAll();
            }
            sessions.Clear();
        }
    }

    public void Dispose() => ClearAll();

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
