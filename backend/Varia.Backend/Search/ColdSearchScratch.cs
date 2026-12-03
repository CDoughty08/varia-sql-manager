using System.Buffers;
using System.Runtime.InteropServices;
using System.Text;

namespace Varia.Backend.Search;

/// <summary>
/// Global pool of at most <see cref="MaxSlots"/> concurrent cold scan slots across all connections (docs/index-tiering-plan.md,
/// Searching cold parts). Each slot owns an 8 MiB scratch budget (<see cref="ColdSearchSlot"/>), taken per ~100 ms slice and
/// returned at slice end so an idle live search holds no scratch. Slots are granted strictly in arrival order (FIFO) so an All
/// servers search interleaves fairly and never starves servers past the second.
/// </summary>
internal sealed class ColdSearchPool
{
    public const int MaxSlots = 2;
    /// <summary>Each cold scan slot's fixed 8 MiB scratch budget (split into BufferA = 4 MiB + 64 B >= MostSealedBlock and BufferB = 4 MiB - 64 B).</summary>
    public const int SlotScratchBytes = 8 * 1024 * 1024;
    public const int HalfScratchBytes = 4 * 1024 * 1024;
    public const int BufferABytes = HalfScratchBytes + 64;
    public const int BufferBBytes = HalfScratchBytes - 64;

    private readonly object gate = new();
    private readonly Stack<ColdSearchSlot> free = new(MaxSlots);
    private readonly Queue<Waiter> waiters = new();
    private int created;
    private int active;

    private sealed class Waiter(TaskCompletionSource<ColdSearchSlot?> tcs)
    {
        public TaskCompletionSource<ColdSearchSlot?> Tcs { get; } = tcs;
        public bool Done;
    }

    /// <summary>Number of slots currently checked out (for tests and memory reporting).</summary>
    public int ActiveSlots { get { lock (gate) return active; } }

    /// <summary>Number of waiters currently queued for a slot (for FIFO tests).</summary>
    internal int WaitingCount { get { lock (gate) return waiters.Count; } }

    /// <summary>Total scratch bytes allocated across all created slots (at most 16 MiB).</summary>
    public long AllocatedBytes { get { lock (gate) return (long)created * SlotScratchBytes; } }

    /// <summary>
    /// Acquires one of the 2 global cold scan slots in strict arrival order, waiting up to <paramref name="timeout"/>.
    /// Returns null if <paramref name="timeout"/> expires before a slot becomes available (the caller returns an empty
    /// batch rather than failing). Throws <see cref="OperationCanceledException"/> if <paramref name="token"/> cancels.
    /// </summary>
    public async Task<ColdSearchSlot?> AcquireAsync(TimeSpan timeout, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Waiter waiter;
        lock (gate)
        {
            if (waiters.Count == 0 && TryTakeLocked() is { } immediate) return immediate;
            if (timeout <= TimeSpan.Zero) return null;
            waiter = new Waiter(new TaskCompletionSource<ColdSearchSlot?>(TaskCreationOptions.RunContinuationsAsynchronously));
            waiters.Enqueue(waiter);
        }

        using var timeoutCts = new CancellationTokenSource(timeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, timeoutCts.Token);
        using var reg = linked.Token.Register(() =>
        {
            lock (gate)
            {
                if (waiter.Done) return;
                waiter.Done = true;
            }
            if (token.IsCancellationRequested) waiter.Tcs.TrySetCanceled(token);
            else waiter.Tcs.TrySetResult(null);
        });
        return await waiter.Tcs.Task.ConfigureAwait(false);
    }

    private ColdSearchSlot? TryTakeLocked()
    {
        if (free.Count > 0)
        {
            active++;
            var reused = free.Pop();
            reused.MarkAcquired();
            return reused;
        }
        if (created < MaxSlots)
        {
            created++;
            active++;
            return new ColdSearchSlot(this);
        }
        return null;
    }

    internal void Return(ColdSearchSlot slot)
    {
        Waiter? next = null;
        lock (gate)
        {
            while (waiters.Count > 0)
            {
                var candidate = waiters.Dequeue();
                if (!candidate.Done)
                {
                    candidate.Done = true;
                    next = candidate;
                    break;
                }
            }
            if (next is null)
            {
                active--;
                free.Push(slot);
            }
        }
        if (next is not null)
        {
            slot.MarkAcquired();
            if (!next.Tcs.TrySetResult(slot)) Return(slot);
        }
    }
}

/// <summary>
/// One cold scan slot's 8 MiB reusable unified scratch (<see cref="Scratch"/>).
/// Holds the sealed block for in-place decryption (first 4 MiB + 64 B >= <see cref="IndexStore.MostSealedBlock"/>),
/// the unpacked raw block (second exact 4 MiB >= <see cref="IndexUnitCodec.MaxBlockBytes"/> when <c>plainLen &lt;= 4 MiB</c>),
/// the UTF-16 transcoding destination, <see cref="SearchMatcher.Prepare(ReadOnlySpan{char}, Span{char})"/>'s boundary buffer,
/// and stub-only Names slice scratch — never growing past 8 MiB and never touching <see cref="StringPool"/>.
/// </summary>
internal sealed class ColdSearchSlot : IDisposable
{
    private readonly ColdSearchPool pool;
    private int returned;

    /// <summary>Unified 8 MiB scratch buffer owned by this slot for the duration of one slice.</summary>
    public byte[] Scratch { get; } = new byte[ColdSearchPool.SlotScratchBytes];

    /// <summary>4 MiB + 64 B primary view (>= <see cref="IndexStore.MostSealedBlock"/>) at the start of <see cref="Scratch"/>.</summary>
    public Span<byte> BufferA => Scratch.AsSpan(0, ColdSearchPool.BufferABytes);

    /// <summary>4 MiB - 64 B secondary view completely disjoint from <see cref="BufferA"/>.</summary>
    public Span<byte> BufferB => Scratch.AsSpan(ColdSearchPool.BufferABytes, ColdSearchPool.BufferBBytes);

    /// <summary>Returns a disjoint unframe destination in <see cref="Scratch"/> for a <c>codec == 1</c> block whose decrypted payload ends at <paramref name="plainLen"/> (exact 4 MiB == <see cref="IndexUnitCodec.MaxBlockBytes"/> whenever <paramref name="plainLen"/> &lt;= 4 MiB).</summary>
    public Span<byte> UnframeDestFor(int plainLen) => UnframeDestFor(plainLen, out _);

    /// <summary>Returns a disjoint unframe destination in <see cref="Scratch"/> along with its starting offset.</summary>
    public Span<byte> UnframeDestFor(int plainLen, out int destStart)
    {
        destStart = plainLen <= ColdSearchPool.HalfScratchBytes ? ColdSearchPool.HalfScratchBytes : plainLen;
        return Scratch.AsSpan(destStart, Scratch.Length - destStart);
    }

    /// <summary>Half of <see cref="BufferB"/> in UTF-16 chars (>= 1,048,560 chars), enough for max 1,000,000-char definition + 2 boundary chars.</summary>
    public const int HalfBufferChars = (ColdSearchPool.BufferBBytes / 2) / 2;

    internal ColdSearchSlot(ColdSearchPool pool) => this.pool = pool;

    /// <summary>Reinterprets the first half of <paramref name="buffer"/> as UTF-16 chars (>= 1,048,560 chars).</summary>
    public static Span<char> FirstHalfChars(Span<byte> buffer)
    {
        var half = (buffer.Length / 2) & ~7;
        return MemoryMarshal.Cast<byte, char>(buffer[..half]);
    }

    /// <summary>Reinterprets the second half of <paramref name="buffer"/> as UTF-16 chars (>= 1,048,560 chars, for <c>boundedInput</c>).</summary>
    public static Span<char> SecondHalfChars(Span<byte> buffer)
    {
        var half = (buffer.Length / 2) & ~7;
        return MemoryMarshal.Cast<byte, char>(buffer.Slice(half, (buffer.Length - half) & ~7));
    }

    /// <summary>Small scratch region at the end of a scratch span for short name/label boundary padding (up to 64K chars).</summary>
    public static Span<char> TailNameScratch(Span<byte> buffer) =>
        MemoryMarshal.Cast<byte, char>(buffer.Slice(buffer.Length - 128 * 1024, 128 * 1024));

    /// <summary>Transcodes valid UTF-8 <paramref name="utf8"/> into <paramref name="dest"/> without heap allocation.</summary>
    public static bool TryUtf8ToChars(ReadOnlySpan<byte> utf8, Span<char> dest, out int charsWritten)
    {
        if (System.Text.Unicode.Utf8.ToUtf16(utf8, dest, out _, out charsWritten, replaceInvalidSequences: false) == OperationStatus.Done)
            return true;
        charsWritten = 0;
        return false;
    }

    internal void MarkAcquired() => Volatile.Write(ref returned, 0);

    public void Dispose()
    {
        if (Interlocked.Exchange(ref returned, 1) == 0) pool.Return(this);
    }
}
