namespace Varia.Backend.Search;

/// <summary>
/// The one sequence for the whole backend, with or without a store: listing sequences, fetch numbers and generations all come
/// from it, so listings compare by number (the higher wins) with no clocks and no ties. A store reserves numbers
/// <see cref="Range"/> at a time: when the counter nears its ceiling, the writer runs <c>UPDATE meta SET counter =
/// MAX(counter, @ceiling)</c> with an absolute ceiling, ahead of anything else. No number past a ceiling not yet committed is
/// used for a generation (<see cref="NextGenerationAsync"/> waits for it), so a number is never handed out twice, even after a
/// crash, which skips at most the rest of a range; fetch numbers cost no transactions of their own.
/// </summary>
internal sealed class IndexCounter
{
    public const long Range = 4096;

    private readonly object gate = new();
    private long value;
    // long.MaxValue while no store is attached: nothing to reserve against.
    private long committed = long.MaxValue;
    private long adoptedAt;
    // The counter's value immediately before the first store adoption in this backend's life (-1 until first adopt).
    // Numbers at or below this were taken store-less before configure and are never saved (written as 0).
    private long firstPreAdoptCeiling = -1;
    private Func<long, Task<bool>>? reserve;
    private Task<bool>? reserving;
    private bool givenUp;

    /// <summary>The last number handed out.</summary>
    public long Value => Interlocked.Read(ref value);
    /// <summary>The ceiling the attached store has committed, or <see cref="long.MaxValue"/> with none.</summary>
    public long Ceiling => Interlocked.Read(ref committed);
    /// <summary>The counter's value when the current store adopted it: numbers at or below it were taken before configure (T-1b counts them as 0).</summary>
    public long AdoptedAt => Interlocked.Read(ref adoptedAt);
    /// <summary>The highest store-less number taken before the counter first adopted a store's ceiling in this backend's life (0 if none).</summary>
    public long PreStoreCeiling => Math.Max(0, Interlocked.Read(ref firstPreAdoptCeiling));
    /// <summary>Whether the counter has ever adopted a store's ceiling in this backend's life.</summary>
    public bool HasAdoptedStore => Interlocked.Read(ref firstPreAdoptCeiling) >= 0;

    /// <summary>The next number. Past the low-water mark of the committed range, a reservation is queued (once).</summary>
    public long Next()
    {
        var number = Interlocked.Increment(ref value);
        if (number > Interlocked.Read(ref committed) - Range / 2) Reserve();
        return number;
    }

    /// <summary>
    /// The next number for a generation: only once the store has committed a ceiling at or above it. False when the store's
    /// reservation failed its bounded retries, which gives the store up for the session (<see cref="IndexDb"/>).
    /// </summary>
    public async Task<(bool Ok, long Number)> NextGenerationAsync(CancellationToken token = default)
    {
        var number = Next();
        while (true)
        {
            Task<bool>? pending;
            // The give-up and the ceiling are read together, so a give-up's detach can't pass as no store.
            lock (gate)
            {
                if (givenUp) return (false, number);
                if (number <= Interlocked.Read(ref committed)) return (true, number);
                pending = Reserve();
            }
            // Detached meanwhile: no store, nothing to wait for.
            if (pending is null) return (true, number);
            if (!await pending.WaitAsync(token).ConfigureAwait(false)) return (false, number);
        }
    }

    /// <summary>
    /// A store opens: the counter becomes the highest of what the store holds and its value in memory, and the store writes
    /// <paramref name="ceiling"/> at once (before any number of this range is used for a generation).
    /// </summary>
    public long Attach(long floor, Func<long, Task<bool>> reservation)
    {
        lock (gate)
        {
            var before = Interlocked.Read(ref value);
            if (Interlocked.Read(ref firstPreAdoptCeiling) < 0)
                Interlocked.Exchange(ref firstPreAdoptCeiling, before);
            long current;
            do current = Interlocked.Read(ref value); while (floor > current && Interlocked.CompareExchange(ref value, floor, current) != current);
            var adopted = Interlocked.Read(ref value);
            Interlocked.Exchange(ref adoptedAt, adopted);
            reserve = reservation;
            reserving = null;
            givenUp = false;
            // The first ceiling is written by the opener synchronously; until then nothing here is committed.
            Interlocked.Exchange(ref committed, adopted);
            return adopted + Range;
        }
    }

    /// <summary>The opener committed the first ceiling.</summary>
    public void Committed(long ceiling)
    {
        lock (gate) if (ceiling > Interlocked.Read(ref committed) || Interlocked.Read(ref committed) == long.MaxValue) Interlocked.Exchange(ref committed, ceiling);
    }

    /// <summary>
    /// The store closed or was given up: numbers run on in memory, with nothing to reserve. Only the store attached now detaches
    /// (<paramref name="owner"/> is its reservation): a store closing late after another opened leaves that one attached.
    /// </summary>
    public void Detach(Func<long, Task<bool>> owner, bool gaveUp = false)
    {
        lock (gate)
        {
            if (reserve != owner) return;
            reserve = null;
            reserving = null;
            givenUp = gaveUp;
            Interlocked.Exchange(ref committed, long.MaxValue);
        }
    }

    // Queues one reservation at a time; returns the task a generation waits on, or null with no store.
    private Task<bool>? Reserve()
    {
        lock (gate)
        {
            if (reserve is null || givenUp) return null;
            if (reserving is not null) return reserving;
            var ceiling = Math.Max(Interlocked.Read(ref committed), Interlocked.Read(ref value)) + Range;
            var run = reserve;
            Task<bool>? task = null;
            task = Task.Run(async () =>
            {
                var ok = await run(ceiling).ConfigureAwait(false);
                lock (gate)
                {
                    // A store attached since has its own reservation in flight.
                    if (ReferenceEquals(reserving, task)) reserving = null;
                    if (ok && reserve == run && ceiling > Interlocked.Read(ref committed)) Interlocked.Exchange(ref committed, ceiling);
                    // A failed reservation gives up only through the store's own GiveUp (Detach): a closing store refuses one
                    // without giving up.
                }
                return ok;
            });
            reserving = task;
            return reserving;
        }
    }
}
