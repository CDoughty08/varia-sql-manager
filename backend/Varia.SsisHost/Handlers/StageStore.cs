using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Handlers;

/// <summary>In-memory staged package/project snapshot store with a strict 2 MiB chunk cap and 256 MiB total cap.
/// Every buffer is zeroed on abort, consumption, or dispose (zero plaintext temp files).</summary>
internal sealed class StageStore : IDisposable
{
    public const int MaxChunkBytes = 2 * 1024 * 1024;
    public const long MaxTotalBytes = 256L * 1024 * 1024;
    public const int MaxChunksPerStage = 512;
    public const int MaxConcurrentStages = 8;

    private sealed class StageEntry
    {
        public StageEntry(string stageId, string kind, long totalBytes, int expectedChunks, string? targetBand)
        {
            StageId = stageId;
            Kind = kind;
            TotalBytes = totalBytes;
            ExpectedChunks = expectedChunks;
            TargetBand = targetBand;
            Chunks = new byte[]?[expectedChunks];
        }

        public string StageId { get; }
        public string Kind { get; }
        public long TotalBytes { get; }
        public int ExpectedChunks { get; }
        public string? TargetBand { get; }
        public byte[]?[] Chunks { get; }
        public int ReceivedChunks { get; set; }
        public long ReceivedBytes { get; set; }
        public bool Committed { get; set; }
        public byte[]? Assembled { get; set; }
        public string? Sha256Hex { get; set; }
        public int ActiveReaders { get; set; }
        public bool PendingZero { get; set; }

        public void ZeroBuffers()
        {
            for (var i = 0; i < Chunks.Length; i++)
            {
                if (Chunks[i] is not null)
                {
                    SecureBuffer.Zero(Chunks[i]);
                    Chunks[i] = null;
                }
            }
            if (Assembled is not null)
            {
                SecureBuffer.Zero(Assembled);
                Assembled = null;
            }
        }
    }

    private readonly object gate = new();
    private readonly Dictionary<string, StageEntry> entries = new(StringComparer.Ordinal);
    private readonly long maxTotalBytes;
    private long reservedBytes;
    private bool disposed;

    public StageStore(long maxTotalBytes = MaxTotalBytes)
    {
        var effectiveMax = maxTotalBytes;
        if (maxTotalBytes == MaxTotalBytes)
        {
            var envRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_MAX_STAGED_BYTES");
            if (!string.IsNullOrWhiteSpace(envRaw)
                && long.TryParse(envRaw, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var envCap)
                && envCap >= 1024)
            {
                effectiveMax = Math.Min(MaxTotalBytes, envCap);
            }
        }
        this.maxTotalBytes = effectiveMax;
    }

    public long ReservedBytes
    {
        get { lock (gate) return reservedBytes; }
    }

    public int Count
    {
        get { lock (gate) return entries.Count; }
    }

    public string Begin(string kind, long totalBytes, int expectedChunks, string? targetBand)
    {
        if (kind != "package" && kind != "project")
            throw new RequestException("INVALID_PARAMS", "Stage kind must be 'package' or 'project'.");
        if (totalBytes < 1 || totalBytes > maxTotalBytes)
            throw new RequestException("TOO_LARGE", "Staged snapshot exceeds the 256 MiB limit.");
        if (expectedChunks < 1 || expectedChunks > MaxChunksPerStage)
            throw new RequestException("INVALID_PARAMS", "Expected chunk count is out of range.");
        if (totalBytes > (long)expectedChunks * MaxChunkBytes)
            throw new RequestException("INVALID_PARAMS", "Total bytes cannot fit within the declared chunk count at 2 MiB per chunk.");
        if (targetBand is not null && targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Unsupported SSIS target band.");

        lock (gate)
        {
            if (disposed) throw new RequestException("BACKEND_ERROR", "The stage store has been disposed.");
            if (entries.Count >= MaxConcurrentStages)
                throw new RequestException("BUSY", "Too many concurrent staged snapshots.");
            if (reservedBytes + totalBytes > maxTotalBytes)
                throw new RequestException("TOO_LARGE", "Total staged snapshot memory would exceed the 256 MiB limit.");

            var stageId = Guid.NewGuid().ToString("D");
            entries[stageId] = new StageEntry(stageId, kind, totalBytes, expectedChunks, targetBand);
            reservedBytes += totalBytes;
            return stageId;
        }
    }

    public (int ReceivedChunks, long ReceivedBytes) AddChunk(string stageId, int index, byte[] data)
    {
        if (data.Length < 1)
        {
            SecureBuffer.Zero(data);
            throw new RequestException("INVALID_PARAMS", "Stage chunk must not be empty.");
        }
        if (data.Length > MaxChunkBytes)
        {
            SecureBuffer.Zero(data);
            throw new RequestException("TOO_LARGE", "Stage chunk must be at most 2 MiB.");
        }

        lock (gate)
        {
            if (disposed || !entries.TryGetValue(stageId, out var entry))
            {
                SecureBuffer.Zero(data);
                throw new RequestException("NOT_FOUND", "The staged snapshot was not found.");
            }
            if (entry.Committed)
            {
                SecureBuffer.Zero(data);
                throw new RequestException("INVALID_PARAMS", "The staged snapshot is already committed.");
            }
            if (index < 0 || index >= entry.ExpectedChunks)
            {
                SecureBuffer.Zero(data);
                throw new RequestException("INVALID_PARAMS", "Chunk index is out of range.");
            }
            if (entry.Chunks[index] is not null)
            {
                SecureBuffer.Zero(data);
                throw new RequestException("INVALID_PARAMS", "Chunk index was already uploaded.");
            }
            if (entry.ReceivedBytes + data.Length > entry.TotalBytes)
            {
                SecureBuffer.Zero(data);
                throw new RequestException("TOO_LARGE", "Uploaded chunk bytes exceed the declared total size.");
            }
            entry.Chunks[index] = data;
            entry.ReceivedChunks++;
            entry.ReceivedBytes += data.Length;
            return (entry.ReceivedChunks, entry.ReceivedBytes);
        }
    }

    public (long Bytes, string Sha256Hex) Commit(string stageId, string? expectedSha256)
    {
        if (expectedSha256 is not null && !IsHexSha256(expectedSha256))
            throw new RequestException("INVALID_PARAMS", "Expected SHA-256 digest must be 64 hexadecimal characters.");

        lock (gate)
        {
            if (disposed || !entries.TryGetValue(stageId, out var entry))
                throw new RequestException("NOT_FOUND", "The staged snapshot was not found.");
            if (entry.Committed)
                throw new RequestException("INVALID_PARAMS", "The staged snapshot is already committed.");
            if (entry.ReceivedChunks != entry.ExpectedChunks || entry.ReceivedBytes != entry.TotalBytes)
                throw new RequestException("INVALID_PARAMS", "All declared chunks and bytes must be uploaded before commit.");

            var assembled = new byte[entry.TotalBytes];
            var offset = 0;
            for (var i = 0; i < entry.ExpectedChunks; i++)
            {
                var chunk = entry.Chunks[i]!;
                Buffer.BlockCopy(chunk, 0, assembled, offset, chunk.Length);
                offset += chunk.Length;
                SecureBuffer.Zero(chunk);
                entry.Chunks[i] = null;
            }

            string actualHex;
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(assembled);
                actualHex = BitConverter.ToString(hash).Replace("-", string.Empty).ToLowerInvariant();
            }

            if (expectedSha256 is not null && !FixedTimeEqualsAscii(actualHex, expectedSha256.ToLowerInvariant()))
            {
                SecureBuffer.Zero(assembled);
                entries.Remove(stageId);
                reservedBytes -= entry.TotalBytes;
                throw new RequestException("INVALID_PARAMS", "Staged snapshot SHA-256 digest did not match.");
            }

            entry.Assembled = assembled;
            entry.Sha256Hex = actualHex;
            entry.Committed = true;
            return (entry.TotalBytes, actualHex);
        }
    }

    public bool Abort(string stageId)
    {
        lock (gate)
        {
            if (!entries.TryGetValue(stageId, out var entry)) return false;
            entries.Remove(stageId);
            reservedBytes -= entry.TotalBytes;
            entry.PendingZero = true;
            if (entry.ActiveReaders == 0)
            {
                entry.ZeroBuffers();
            }
            return true;
        }
    }

    /// <summary>Opens a read-only MemoryStream over a committed staged snapshot (for in-memory LoadFromXml/OpenProject).
    /// Active readers pin the underlying buffer against concurrent Abort/Dispose zeroing until the stream is disposed.</summary>
    public MemoryStream OpenCommittedReadOnly(string stageId)
    {
        lock (gate)
        {
            if (disposed || !entries.TryGetValue(stageId, out var entry) || !entry.Committed || entry.PendingZero || entry.Assembled is null)
                throw new RequestException("NOT_FOUND", "Committed staged snapshot was not found.");
            entry.ActiveReaders++;
            return new StageLeaseStream(this, entry, entry.Assembled);
        }
    }

    private void ReleaseReader(StageEntry entry)
    {
        lock (gate)
        {
            if (entry.ActiveReaders > 0)
                entry.ActiveReaders--;
            if (entry.ActiveReaders == 0 && entry.PendingZero)
                entry.ZeroBuffers();
        }
    }

    private sealed class StageLeaseStream : MemoryStream
    {
        private readonly StageStore owner;
        private readonly StageEntry entry;
        private int released;

        public StageLeaseStream(StageStore owner, StageEntry entry, byte[] buffer)
            : base(buffer, writable: false)
        {
            this.owner = owner;
            this.entry = entry;
        }

        protected override void Dispose(bool disposing)
        {
            try
            {
                base.Dispose(disposing);
            }
            finally
            {
                if (Interlocked.Exchange(ref released, 1) == 0)
                {
                    owner.ReleaseReader(entry);
                }
            }
        }
    }

    /// <summary>Exposes the committed raw bytes strictly for internal tests verifying zeroing on abort/dispose.</summary>
    internal byte[]? PeekAssembledForTest(string stageId)
    {
        lock (gate)
        {
            return entries.TryGetValue(stageId, out var entry) ? entry.Assembled : null;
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
                entry.PendingZero = true;
                if (entry.ActiveReaders == 0)
                    entry.ZeroBuffers();
            }
            entries.Clear();
            reservedBytes = 0;
        }
    }

    private static bool IsHexSha256(string value)
    {
        if (value.Length != 64) return false;
        for (var i = 0; i < value.Length; i++)
        {
            var ch = value[i];
            var isHex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
            if (!isHex) return false;
        }
        return true;
    }

    private static bool FixedTimeEqualsAscii(string a, string b)
    {
        if (a.Length != b.Length) return false;
        var diff = 0;
        for (var i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
        return diff == 0;
    }
}
