using System.Buffers.Binary;
using System.Text;
using Varia.Backend.Search;
using static Varia.Backend.Tests.IndexFileChecks;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks of the saved index's section codec (<see cref="IndexUnitCodec"/>): a unit encoded and decoded is the unit it
/// was for every reader, and the one the per-unit file loads (with and without children); its loaded table is tiered; a decode
/// charges the budget and the pool what the read did and gives everything back when it is refused; the blocks hold what the
/// format says (whole runs of children with their own strings, stored Definitions blocks of packed texts' frames with their ownership maps, an
/// oversized text in a block of its own, empty sections without blocks); and hostile blocks or summaries are refused by a
/// reason, never decoded into a table that breaks a rule. K18's points that carry over are checked by name.
/// </summary>
internal static class IndexUnitCodecChecks
{
    public const string Argument = "--index-codec-checks";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await RoundTrips(check);
        SmallEncode(check);
        DefinitionGrowth(check);
        await Resources(check);
        await Accounting(check);
        await Fallbacks(check);
        await Format(check);
        await Hostile(check);
        await Weaknesses(check);
    }

    // ---- Blocks in memory, as the store would hold them ----

    internal sealed class Blocks : IIndexBlockSink, IIndexBlockSource
    {
        public readonly Dictionary<(IndexSection, int), byte[]> Payloads = [];
        public readonly List<(IndexSection Section, int Number)> Order = [];
        public readonly List<(IndexSection Section, int Number)> Asked = [];
        public Func<IndexSection, int, ReadOnlyMemory<byte>?>? Answer;

        public void Block(IndexSection section, int number, ReadOnlySpan<byte> payload)
        {
            Payloads[(section, number)] = payload.ToArray();
            Order.Add((section, number));
        }

        public ReadOnlyMemory<byte>? Block(IndexSection section, int number)
        {
            Asked.Add((section, number));
            if (Answer?.Invoke(section, number) is { } answered) return answered;
            return Payloads.TryGetValue((section, number), out var payload) ? payload : null;
        }

        public Blocks Copy()
        {
            var copy = new Blocks();
            foreach (var (place, payload) in Payloads) copy.Payloads[place] = [.. payload];
            copy.Order.AddRange(Order);
            return copy;
        }

        /// <summary>A block's raw bytes, unpacked.</summary>
        public byte[] Raw(IndexSection section, int number)
        {
            var payload = Payloads[(section, number)];
            var raw = (int)BinaryPrimitives.ReadUInt32LittleEndian(payload.AsSpan(1));
            if (payload[0] == 0) return payload[5..];
            var frame = (int)BinaryPrimitives.ReadUInt32LittleEndian(payload.AsSpan(5));
            var bytes = new byte[raw];
            if (!System.IO.Compression.ZstandardDecoder.TryDecompress(payload.AsSpan(9, frame), bytes, out var written) || written != raw) throw new InvalidOperationException("A block did not unpack.");
            return bytes;
        }

        /// <summary>Puts raw bytes back as a stored block (what a writer of the documented layout would write).</summary>
        public void Store(IndexSection section, int number, byte[] raw)
        {
            var payload = new byte[5 + raw.Length];
            BinaryPrimitives.WriteUInt32LittleEndian(payload.AsSpan(1), (uint)raw.Length);
            raw.CopyTo(payload, 5);
            Payloads[(section, number)] = payload;
        }
    }

    internal static (IndexUnitSummary Summary, Blocks Blocks) Encode(IndexUnit unit, byte[]? listing = null)
    {
        listing ??= [];
        var plan = IndexUnitCodec.Prepare(unit, listing.Length);
        var blocks = new Blocks();
        var summary = IndexUnitCodec.Encode(unit, plan, listing, blocks, CancellationToken.None);
        // Through the header's bytes, as the store keeps it.
        return (IndexUnitSummary.From(summary.ToBytes()) ?? throw new InvalidOperationException("The summary did not read back."), blocks);
    }

    internal static (IndexUnitSummary Summary, Blocks Blocks) Encode(DatabaseIndex read, IndexUnitKind kind, byte[]? listing = null) => Encode(IndexUnit.Of(read, kind), listing);

    internal sealed record Decoded(DatabaseIndex? Value, IndexFileProblem Problem, byte[]? Extra, IndexFileUnit.PooledAccount Account);

    /// <summary>Decodes a read as the store's whole-unit adapter does: pooled and charged as <see cref="IndexFile.Load"/> charges,
    /// everything given back on a refusal.</summary>
    internal static Decoded Decode(World world, IndexUnitSummary summary, IIndexBlockSource source, DatabaseIndex? credit = null, bool children = true, bool discovered = false)
    {
        var limits = world.Limits;
        var bigQuery = summary.Provider == IndexProvider.BigQuery;
        var account = new IndexFileUnit.PooledAccount(limits, world.Pool, credit, bigQuery, bigQuery ? limits.BigQueryNamesFloorBytes : 0,
            bigQuery ? limits.BigQueryDetailsFloor(discovered, credit is { Detailed: true }) : 0);
        var held = new IndexFileUnit.Segments<object?>();
        try
        {
            var unit = IndexUnitCodec.Decode(summary, source, account, children, held, CancellationToken.None);
            var index = new DatabaseIndex(unit.Name, unit.Table, account.Taken + account.Credited, unit.Modules, unit.Cut, account.Credited,
                account.Credited > 0 ? account.Credit : null, pooled: true, readAt: summary.ReadAt)
            {
                Dataset = unit.Dataset, Facts = unit.Facts, LeftOut = unit.LeftOut, ChildrenLeftOut = unit.ChildrenLeftOut, DefinitionsLeftOut = unit.DefinitionsLeftOut,
                Detailed = unit.Detailed, FailedPart = unit.FailedPart, CaseSensitive = unit.CaseSensitive, DottedI = unit.DottedI, NameBytes = account.NameBytes, Loaded = true,
                NeededBytes = summary.NeededBytes
            };
            return new(index, IndexFileProblem.None, unit.Extra, account);
        }
        catch (Exception error)
        {
            account.Abandon(held);
            return new(null, IndexUnitCodec.Problem(error), null, account);
        }
    }

    private static readonly (string Name, IndexUnitKind Kind, Func<World, Task<DatabaseIndex>> Read)[] Units =
    [
        ("a database", IndexUnitKind.Database, world => Database(world)),
        ("a database read without definitions", IndexUnitKind.Database, world => Database(world, definitions: false)),
        ("a database read without children", IndexUnitKind.Database, world => Database(world, children: false)),
        ("a database whose columns share a name with a table", IndexUnitKind.Database, world => Database(world, sharedColumn: "Orders")),
        ("a server's objects", IndexUnitKind.Server, Server),
        ("SQL Server Agent's objects", IndexUnitKind.Agent, IndexFileChecks.Agent),
        ("a BigQuery dataset", IndexUnitKind.Dataset, world => Task.FromResult(Dataset(world, DatasetEntries()))),
        ("a BigQuery dataset read without columns", IndexUnitKind.Dataset, world => Task.FromResult(Dataset(world, DatasetEntries(), children: false))),
        ("a BigQuery dataset read without definitions", IndexUnitKind.Dataset, world => Task.FromResult(Dataset(world, DatasetEntries(), definitions: false))),
        ("a BigQuery dataset read by the bulk path", IndexUnitKind.Dataset, world => Task.FromResult(Dataset(world, BulkEntries()))),
        ("a database with synonyms", IndexUnitKind.Database, world => TsqlCompletionChecks.ReadSalesWithArchiveAsync(world.Pool))
    ];

    // ---- Round trips ----

    private static void SmallEncode(Action<bool, string> check)
    {
        var tables = Enumerable.Range(0, 20).Select(i => new BigQueryEntry("bqTable", "bqTables", null, "orders_" + i, 1700000000000, null)).ToList();
        var read = Dataset(new World(), tables, children: false, definitions: false);
        var unit = IndexUnit.Of(read, IndexUnitKind.Dataset);
        var plan = IndexUnitCodec.Prepare(unit, 0);
        var (summary, allocated, _) = IdentityChecks.LeastAllocated(() => IndexUnitCodec.Encode(unit, plan, [], new Blocks(), CancellationToken.None));
        check(summary.Blocks[(int)IndexSection.Names] == 1 && summary.Blocks.Sum() == 1 && allocated < 64 * 1024,
            $"a small names-only dataset encodes in one block with less than 64 KiB allocated including its output ({allocated} bytes)");
    }

    private static void DefinitionGrowth(Action<bool, string> check)
    {
        // A lone surrogate fixes the size at two bytes per character. With unaligned growth the last
        // definition nearly doubles the necessary buffer, even when the first frame is over 64 KiB.
        foreach (var (count, chars, limit) in new[] { (33, 1950, 768 * 1024), (9, 58_000, 6 * 1024 * 1024) })
        {
            var table = ObjectTable.Of(Enumerable.Range(0, count).Select(i => new IndexedObject("view", "views", "dbo", "v" + i,
                Definition: ("SELECT N'\uD800' -- " + i).PadRight(chars, 'x'))));
            var unit = IndexUnit.Of(new DatabaseIndex("Sales", table, 4096, table.Count, 0), IndexUnitKind.Database);
            var plan = IndexUnitCodec.Prepare(unit, 0);
            var (summary, allocated, _) = IdentityChecks.LeastAllocated(() => IndexUnitCodec.Encode(unit, plan, [], new Blocks(), CancellationToken.None), tries: 3);
            check(summary.Blocks[(int)IndexSection.Definitions] == 1 && allocated < limit,
                $"encoding {count} raw definitions fits the allocation bound including the block and its output copy ({allocated} of {limit} bytes)");
        }
    }

    private static async Task RoundTrips(Action<bool, string> check)
    {
        foreach (var (name, kind, read) in Units)
        {
            var original = new World();
            var unit = await read(original);
            original.Hold(unit, kind);
            var (usedBefore, poolBefore) = (original.Budget.Used, original.Pool.Stats);
            byte[] listing = [9, 8, 7, 6, 5];
            var (summary, blocks) = Encode(unit, kind, listing);
            check(original.Budget.Used == usedBefore && original.Pool.Stats == poolBefore, $"encoding {name} takes nothing from the budget or the pool");
            var sections = blocks.Order.Select(place => (int)place.Section).ToArray();
            check(sections.SequenceEqual(sections.Order()) && blocks.Order.GroupBy(place => place.Section).All(group => group.Select(place => place.Number).SequenceEqual(Enumerable.Range(0, group.Count())))
                && Enumerable.Range(0, IndexUnitSummary.Sections).All(section => summary.Blocks[section] == blocks.Order.Count(place => (int)place.Section == section))
                && Enumerable.Range(0, IndexUnitSummary.Sections).All(section => summary.RawBytes[section] == blocks.Order.Where(place => (int)place.Section == section).Sum(place => (long)blocks.Raw(place.Section, place.Number).Length)),
                $"{name} is written section by section, each section's blocks numbered from 0, as the summary counts them and their raw bytes");
            var table = unit.Table;
            check(summary is { Format: IndexUnitSummary.CurrentFormat } && summary.Kind == kind && summary.Provider == IndexFileUnit.ProviderOf(kind) && summary.ReadAt == unit.ReadAt
                && summary.Objects == table.Count && summary.NamesEntries == table.NamesCount && summary.ChildEntries == table.Count - table.NamesCount
                && summary.Definitions == !unit.DefinitionsLeftOut && summary.Children == !unit.ChildrenLeftOut && summary.KindMask == IndexTiers.KindMask(table, summary.Provider)
                && summary.ForeignKeys == (table.Details?.ForeignKeys().Count() ?? 0) && summary.MemoryBytes == unit.Bytes && summary.NamesBytes > 0
                && summary.RawBytes[(int)IndexSection.Listing] == listing.Length && summary.Blocks[(int)IndexSection.Names] >= 1,
                $"{name}'s summary says what it holds: kind, provider, when it was read, its entries by tier, its kinds, keys, charge and sections");

            var loadedInto = new World();
            var loaded = Decode(loadedInto, summary, blocks);
            check(loaded is { Problem: IndexFileProblem.None, Value: not null } && loaded.Extra!.AsSpan().SequenceEqual(listing), $"{name} decodes, with its listing: {loaded.Problem}");
            if (loaded.Value is not { } value) continue;
            check(loadedInto.Budget.Used == usedBefore && loadedInto.Pool.Stats == poolBefore && value.Bytes == unit.Bytes,
                $"decoding {name} charges the budget and the pool exactly what its read did: {loadedInto.Budget.Used} of {usedBefore}, {loadedInto.Pool.Stats} of {poolBefore}");
            check(loaded.Account.Taken + loaded.Account.Credited == summary.MemoryBytes, $"K18 slot accounting: {name}'s whole decode charges exactly the summary's charge ({loaded.Account.Taken + loaded.Account.Credited} of {summary.MemoryBytes})");
            check(value.Table.TextsTiered && IndexTiers.Problem(value.Table, value.Facts) is null && value.Table.NamesCount == table.NamesCount,
                $"{name} decodes to a table laid out by tier, its texts too: {IndexTiers.Problem(value.Table, value.Facts)}");
            loadedInto.Hold(value, kind);
            var (before, after) = (Everything(original), Everything(loadedInto));
            check(before == after, $"{name} is the same to every reader once decoded: its entries, texts and details, every search, every lookup, the status counts and the memory report" + Difference(before, after));

            // The same unit the per-unit file loads, whole and without children.
            foreach (var children in new[] { true, false })
            {
                var fileWorld = new World();
                var fromFile = Load(fileWorld, Save(unit, kind, IndexFileProtection.ClearText, listing), kind, IndexFileProtection.ClearText, children: children);
                var codecWorld = new World();
                var fromCodec = Decode(codecWorld, summary, blocks, children: children);
                check(fromFile.Value is not null && fromCodec.Value is not null && Dump(fromFile.Value) == Dump(fromCodec.Value) && fileWorld.Budget.Used == codecWorld.Budget.Used
                    && fileWorld.Pool.Stats == codecWorld.Pool.Stats && fromCodec.Value.Table.TextsTiered && IndexTiers.Problem(fromCodec.Value.Table, fromCodec.Value.Facts) is null,
                    $"{name} decoded {(children ? "whole" : "without children")} is the unit the file loads, charged the same ({codecWorld.Budget.Used} against {fileWorld.Budget.Used})"
                    + (fromFile.Value is null || fromCodec.Value is null ? $": {fromFile.Problem} {fromCodec.Problem}" : Difference(Dump(fromFile.Value), Dump(fromCodec.Value))));
                for (var at = 0; at < table.NamesCount; at++)
                    if (table.SynonymTarget(at) is { } target)
                        check(fromFile.Value?.Table.SynonymTarget(at) == (children ? target : null)
                            && fromCodec.Value?.Table.SynonymTarget(at) == (children ? target : null),
                            "synonym targets survive both saved layouts only when children are loaded");
                if (fromFile.Value is not null) fileWorld.Connection.Abandon(fromFile.Value);
                if (fromCodec.Value is not null) codecWorld.Connection.Abandon(fromCodec.Value);
                check(fileWorld.Empty && codecWorld.Empty, $"{name}'s file and codec loads give everything back");
            }

            // Encoded again from the decoded unit: the same unit, and the same blocks.
            var (againSummary, againBlocks) = Encode(value, kind, listing);
            var again = new World();
            var second = Decode(again, againSummary, againBlocks);
            check(second.Value is not null && Dump(second.Value) == Dump(unit), $"{name} encoded again from the decoded unit decodes to the same unit");
            check(againSummary.ToBytes().AsSpan().SequenceEqual(summary.ToBytes())
                && againBlocks.Payloads.Count == blocks.Payloads.Count && againBlocks.Payloads.All(pair => blocks.Payloads.TryGetValue(pair.Key, out var payload) && payload.AsSpan().SequenceEqual(pair.Value)),
                $"{name} encoded from its decoded table writes the same blocks: the format is canonical");
            if (second.Value is not null) again.Connection.Abandon(second.Value);
            original.Connection.Dispose();
            loadedInto.Connection.Dispose();
            check(original.Empty && loadedInto.Empty && again.Empty, $"dropping {name}, read or decoded, leaves the budget and the pool empty");
        }
    }

    // ---- The shared resource set ----

    private static async Task Resources(Action<bool, string> check)
    {
        foreach (var definitions in new[] { true, false })
        {
            var world = new World();
            var key = IndexFileChecks.ResourceKey with { Definitions = definitions };
            var set = await world.Catalog.AcquireAsync(key, _ => ResourceObjects(world, definitions, metadata: true));
            var readAt = new DateTime(2026, 11, 2, 3, 4, 5, DateTimeKind.Utc);
            var (summary, blocks) = Encode(IndexUnit.Of(set, readAt));
            LoadedUnit? Plain(long most, out IndexFileProblem problem)
            {
                problem = IndexFileProblem.None;
                try { return IndexUnitCodec.Decode(summary, blocks, new IndexFileUnit.PlainAccount(most), true, new IndexFileUnit.Segments<object?>(), CancellationToken.None); }
                catch (Exception error) { problem = IndexUnitCodec.Problem(error); return null; }
            }
            var loaded = Plain(long.MaxValue, out var refused);
            check(loaded is { Resource: { } back } && back == key && summary.ReadAt == readAt && summary.MemoryBytes == set.Bytes && Dump(loaded.Table) == Dump(set.Table)
                && (loaded.Modules, loaded.Cut, loaded.LeftOut) == (set.Modules, set.Cut, set.LeftOut) && loaded.Table.TextsTiered && IndexTiers.Problem(loaded.Table) is null,
                $"the shared resource set ({(definitions ? "with" : "without")} definitions) encodes and decodes under its key to the same table: {refused}");
            var cost = set.Bytes + set.Table.Texts.OfType<object>().Sum(StringPool.Cost);
            check(Plain(cost, out _) is not null && Plain(cost - 1, out var over) is null && over == IndexFileProblem.Budget,
                "a resource set is refused when its records and texts would cost more than the caller allows");
            world.Catalog.Release(set);
        }
    }

    // ---- The budget and the pool ----

    private static async Task Accounting(Action<bool, string> check)
    {
        foreach (var (name, kind, read) in Units)
        {
            var world = new World();
            var unit = await read(world);
            world.Hold(unit, kind);
            var (used, stats) = (world.Budget.Used, world.Pool.Stats);
            var (summary, blocks) = Encode(unit, kind);
            var beside = Decode(world, summary, blocks).Value!;
            check(world.Budget.Used == used + beside.Bytes && beside.Bytes == unit.Bytes && world.Pool.Stats == (stats.Texts, 2 * stats.References, stats.Bytes),
                $"{name} decoded beside its read holds the pool's own texts: one more reference each, only its records charged again");
            world.Connection.Abandon(beside);
            check(world.Budget.Used == used && world.Pool.Stats == stats, $"a decoded {name} that is never held gives back what it took");

            // A rebuild's replacement: with the budget full, the decode fits in the share of the unit it replaces.
            world.Budget.Limit = world.Budget.Used;
            var replacement = Decode(world, summary, blocks, credit: unit);
            check(replacement.Value is { } swap && swap.Credited == swap.Bytes && ReferenceEquals(swap.CreditFrom, unit) && swap.NameBytes == unit.NameBytes,
                $"{name} decodes as a rebuild's replacement into the share of the read it replaces: {replacement.Problem}");
            if (replacement.Value is not null) world.Connection.Abandon(replacement.Value);
            check(Decode(world, summary, blocks).Problem == IndexFileProblem.Budget && world.Budget.Used == used && world.Pool.Stats == stats,
                $"without that share the full budget refuses {name}, and nothing is taken");
            world.Connection.Dispose();

            // At every budget up to what the unit needs: refused as Budget with everything given back, or decoded as the file
            // loads it under the same budget (the codec charges names before definitions, so the two agree but at a margin).
            // At every budget up to what the unit needs: refused as Budget with everything given back, or decoded. Against the
            // file under the same budget: the codec never refuses what the file loads, keeps the same entries and names, and
            // accounts for every definition (kept, or left out and counted); it charges every name before any definition, so
            // under pressure it may keep different definitions than the file did, and load where the file refused.
            var (refusedCount, differ, lenient, otherDefinitions) = (0, new List<string>(), 0, 0);
            for (var step = 0; step <= 48; step++)
            {
                ObjectIndexLimits Tight() => new() { DefinitionChars = 2000, MemoryBytes = kind == IndexUnitKind.Dataset ? used * step / 48 * 16 / 9 + 1 : used * step / 48, NamesReserveBytes = used * step / 48 / 8 };
                var (codecWorld, fileWorld) = (new World(Tight()), new World(Tight()));
                var codec = Decode(codecWorld, summary, blocks);
                var file = Load(fileWorld, Save(unit, kind, IndexFileProtection.ClearText), kind, IndexFileProtection.ClearText);
                if (codec.Value is null)
                {
                    refusedCount++;
                    if (codec.Problem != IndexFileProblem.Budget || !codecWorld.Empty) check(false, $"{name} refused at {step}/48 answers {codec.Problem} and leaves {codecWorld.Budget.Used} bytes");
                }
                if (codec.Value is null && file.Value is not null) differ.Add($"{step}/48: codec {codec.Problem}, file {file.Problem}");
                else if (codec.Value is { } mine && file.Value is null) lenient++;
                else if (codec.Value is { } kept && file.Value is { } loaded)
                {
                    string Names(DatabaseIndex index) => string.Join("|", Enumerable.Range(0, index.Table.Count).Select(at => index.Table.Kind(at) + ":" + index.Table.Label(at) + ":" + index.Table.Parent(at)));
                    if (Names(kept) != Names(loaded) || kept.Modules + kept.LeftOut != loaded.Modules + loaded.LeftOut || kept.Table.Count != loaded.Table.Count)
                        differ.Add($"{step}/48: entries or definition counts differ ({kept.Modules}+{kept.LeftOut} against {loaded.Modules}+{loaded.LeftOut})");
                    else if (Dump(kept) != Dump(loaded)) otherDefinitions++;
                    if (IndexTiers.Problem(kept.Table, kept.Facts) is { } problem && kept.LeftOut == unit.LeftOut) differ.Add($"{step}/48: {problem}");
                }
                if (codec.Value is not null) codecWorld.Connection.Abandon(codec.Value);
                if (file.Value is not null) fileWorld.Connection.Abandon(file.Value);
                if (!codecWorld.Empty) check(false, $"{name} decoded at {step}/48 and dropped leaves {codecWorld.Budget.Used} bytes");
            }
            check(refusedCount is > 0 and < 49, $"{name} is refused by a budget too small for it, as a value with everything given back ({refusedCount} of 49)");
            check(differ.Count == 0, $"K18 slot accounting and the unnamed-text reserve: under each budget {name} decodes whenever the file loads, to the same entries, every definition accounted for "
                + $"({lenient} budgets load only by the codec, {otherDefinitions} keep other definitions; {string.Join("; ", differ)})");
        }
    }

    /// <summary>What a decode does when the unit does not fit whole: the caller decodes it without children (K18's children fallback).</summary>
    private static async Task Fallbacks(Action<bool, string> check)
    {
        foreach (var (name, kind, read) in new (string, IndexUnitKind, Func<World, Task<DatabaseIndex>>)[]
            { ("a database with many columns", IndexUnitKind.Database, world => Database(world, extraTables: 60)), Units[6] })
        {
            var source = new World();
            var unit = await read(source);
            var (summary, blocks) = Encode(unit, kind, [1, 2, 3, 4, 5, 6, 7]);
            var bare = Decode(new World(), summary, blocks, children: false).Value!;
            var cost = bare.Bytes + bare.Pooled.Sum(StringPool.Cost);
            // The least budget (in sixteenths of the bare unit's cost) a decode without children fits.
            ObjectIndexLimits Limits(long bytes) => new() { DefinitionChars = 2000, MemoryBytes = bytes, NamesReserveBytes = 0 };
            var limits = Limits(cost);
            for (var step = 16; step < 64; step++)
            {
                limits = Limits(cost * step / 16);
                var probe = new World(limits);
                var fits = Decode(probe, summary, blocks, children: false);
                if (fits.Value is null) continue;
                probe.Connection.Abandon(fits.Value);
                var full = Decode(probe, summary, blocks);
                if (full.Value is null) break;
                probe.Connection.Abandon(full.Value);
            }
            var world = new World(limits);
            var whole = Decode(world, summary, blocks);
            check(whole.Problem == IndexFileProblem.Budget && world.Empty, $"K18 children fallback: {name} that does not fit whole is refused as Budget, nothing kept: {whole.Problem}");
            blocks.Asked.Clear();
            var fallback = Decode(world, summary, blocks, children: false);
            check(fallback.Value is { ChildrenLeftOut: true, Table.Details: null } held && held.Table.Count == unit.Table.NamesCount && held.Table.NameTextCount == held.Table.ChildTextEnd
                && IndexTiers.Problem(held.Table, held.Facts) is null && fallback.Extra is { Length: 7 }
                && !blocks.Asked.Any(place => place.Item1 is IndexSection.ChildNames or IndexSection.Children),
                $"K18 children fallback: {name} then decodes without its children, reading neither Children range, its listing kept: {fallback.Problem}");
            if (fallback.Value is { } value)
            {
                var file = Load(new World(limits), Save(unit, kind, IndexFileProtection.ClearText, [1, 2, 3, 4, 5, 6, 7]), kind, IndexFileProtection.ClearText, children: false);
                check(file.Value is not null && Dump(file.Value) == Dump(value), $"{name} without children is the unit the file loads without children" + (file.Value is null ? "" : Difference(Dump(file.Value), Dump(value))));
                world.Connection.Abandon(value);
            }
            check(world.Empty, $"{name}'s fallback gives everything back");
        }
    }

    // ---- What the blocks hold ----

    /// <summary>A range-1 block as the format lays it out, read apart from the codec: each entry's name by its block's own strings.</summary>
    private static (int First, string[] Names, int[] Owners, byte Codec) ChildBlock(Blocks blocks, int number)
    {
        var raw = blocks.Raw(IndexSection.ChildNames, number);
        var span = raw.AsSpan();
        int Int(ref int at) { var value = BinaryPrimitives.ReadInt32LittleEndian(raw.AsSpan(at)); at += 4; return value; }
        var at = 0;
        var first = Int(ref at);
        var n = Int(ref at);
        at += 3 * n;
        var owners = new int[n];
        for (var item = 0; item < n; item++) owners[item] = Int(ref at);
        var names = new int[n];
        for (var item = 0; item < n; item++) names[item] = Int(ref at);
        at += 4 * n * 4;
        var m = Int(ref at);
        var strings = new string[m];
        for (var item = 0; item < m; item++)
        {
            at += 5;
            var (form, bytes) = (span[at], BinaryPrimitives.ReadInt32LittleEndian(span[(at + 1)..]));
            strings[item] = form == 0 ? Encoding.UTF8.GetString(span.Slice(at + 5, bytes)) : Encoding.Unicode.GetString(span.Slice(at + 5, bytes));
            at += 5 + bytes;
        }
        if (at != raw.Length) throw new InvalidOperationException("A range-1 block has bytes past its strings.");
        return (first, [.. names.Select(local => strings[local])], owners, blocks.Payloads[(IndexSection.ChildNames, number)][0]);
    }

    /// <summary>A Definitions block's records, read apart from the codec: each record's id, form, raw size and owners.</summary>
    private static List<(int Id, byte Form, int Owners, int[] Entries)> DefinitionBlock(Blocks blocks, int number)
    {
        var raw = blocks.Raw(IndexSection.Definitions, number);
        var span = raw.AsSpan();
        int Int(ref int at) { var value = BinaryPrimitives.ReadInt32LittleEndian(raw.AsSpan(at)); at += 4; return value; }
        var at = 0;
        var n = Int(ref at);
        var records = new List<(int, byte, int, int[])>();
        for (var item = 0; item < n; item++)
        {
            var id = Int(ref at);
            at++;
            var form = span[at++];
            at += 8;
            if (form == 3) at += 4;
            var owners = Int(ref at);
            var entries = new int[owners];
            for (var owner = 0; owner < owners; owner++)
            {
                entries[owner] = Int(ref at);
                if (span[at++] == 1) at += 5 + BinaryPrimitives.ReadInt32LittleEndian(span[(at + 1)..]) + 6;
            }
            records.Add((id, form, owners, entries));
        }
        return records;
    }

    /// <summary>A database of many tables, each with its columns and an index, procedures with long bodies, a computed column
    /// whose expression is a module's size, and one oversized definition.</summary>
    private static async Task<DatabaseIndex> Wide(World world, int tables, string? oversized = null, string? raw = null)
    {
        var batch = DatabaseBatch(children: true, definitions: true, extraTables: tables);
        var read = await new DatabaseReader("Wide", world.Limits, world.Pool).ReadAsync(batch, true, CancellationToken.None, true) ?? throw new InvalidOperationException("The wide database did not fit.");
        if (oversized is null && raw is null) return read;
        // The oversized and raw texts in place of two definitions, as a read holding them would.
        var table = read.Table;
        var texts = table.Texts.ToArray();
        var defined = Enumerable.Range(0, table.Count).Where(table.HasDefinition).Select(at => table.Entries[at].Definition).Distinct().ToArray();
        if (oversized is not null) texts[defined[0]] = world.Pool.TryAcquire(DefinitionText.Hold(oversized), 0, force: true);
        if (raw is not null) texts[defined[1]] = world.Pool.TryAcquire((object)raw, 0, force: true);
        return new DatabaseIndex(read.Database, table.WithTexts(texts), read.Bytes, read.Modules, read.Cut) { ChildrenLeftOut = false };
    }

    private static async Task Format(Action<bool, string> check)
    {
        var world = new World(new ObjectIndexLimits { DefinitionChars = 2_000_000, MemoryBytes = 2L << 30 });
        // A definition larger than a block, and one UTF-8 cannot carry (an unpaired surrogate), long enough to be packed if it could.
        var random = new Random(20261129);
        // Random CJK characters: a frame zstd cannot shrink much, larger than a block.
        var oversized = "CREATE PROCEDURE dbo.huge AS -- " + new string([.. Enumerable.Range(0, 700_000).Select(_ => (char)random.Next(0x4E00, 0x9FFF))]);
        var raw = "CREATE VIEW dbo.odd AS SELECT N'\uD800' AS lone" + new string('x', 900);
        var unit = await Wide(world, 6000, oversized, raw);
        var (summary, blocks) = Encode(unit, IndexUnitKind.Database);
        var into = new World(world.Limits);
        var decoded = Decode(into, summary, blocks);
        check(decoded.Value is not null && Dump(decoded.Value.Table) == Dump(unit.Table), $"a wide database with an oversized and a raw UTF-16 definition decodes to the same table: {decoded.Problem}"
            + (decoded.Value is null ? "" : Difference(Dump(unit.Table), Dump(decoded.Value.Table))));
        var table = unit.Table;

        // Range 1: whole runs of a parent's children, each block resolving its names alone.
        var childBlocks = summary.Blocks[(int)IndexSection.ChildNames];
        var resolved = true;
        var splits = 0;
        var covered = table.NamesCount;
        for (var number = 0; number < childBlocks; number++)
        {
            var (first, names, owners, codec) = ChildBlock(blocks, number);
            resolved &= first == covered && codec == 1;
            for (var item = 0; item < names.Length; item++) resolved &= names[item] == table.Name(first + item) && owners[item] == table.Parent(first + item);
            if (number > 0 && first > table.NamesCount && table.Parent(first) == table.Parent(first - 1)) splits++;
            covered += names.Length;
        }
        check(childBlocks > 1 && resolved && covered == table.Count && splits == 0,
            $"range 1 is {childBlocks} zstd blocks of whole runs of children, each naming its entries by its own strings, in entry order ({splits} runs split)");

        // Definitions: one frame per block, the oversized text alone, every owner in a map once.
        var definitionBlocks = summary.Blocks[(int)IndexSection.Definitions];
        var owned = new List<int>();
        var (alone, forms, frames) = (false, new HashSet<byte>(), true);
        var layout = new List<string>();
        for (var number = 0; number < definitionBlocks; number++)
        {
            var records = DefinitionBlock(blocks, number);
            var rawBytes = blocks.Raw(IndexSection.Definitions, number).Length;
            frames &= blocks.Payloads[(IndexSection.Definitions, number)][0] == 0 && (rawBytes <= IndexUnitCodec.DefinitionBlockBytes || records.Count == 1);
            if (rawBytes > IndexUnitCodec.DefinitionBlockBytes && records.Count == 1) alone = true;
            layout.Add($"{blocks.Payloads[(IndexSection.Definitions, number)][0]}:{rawBytes}:{string.Join("/", records.Select(record => record.Form))}");
            foreach (var record in records)
            {
                owned.AddRange(record.Entries);
                forms.Add(record.Form);
            }
        }
        var withDefinitions = Enumerable.Range(0, table.Count).Where(table.HasDefinition).ToList();
        check(definitionBlocks > 1 && frames && alone && owned.Order().SequenceEqual(withDefinitions) && forms.SetEquals(new byte[] { 0, 2, 3 }),
            $"Definitions is {definitionBlocks} stored blocks, the oversized text alone in its own, holding strings, raw UTF-16 and packed texts as their frames, its maps naming each owner once ({owned.Count} of {withDefinitions.Count}; {string.Join(", ", layout)})");
        check(blocks.Payloads.Values.All(payload => payload[0] == 0 || payload.Length >= (BinaryPrimitives.ReadUInt32LittleEndian(payload.AsSpan(1)) + 63) / 64 + 9),
            "no block unpacks to more than 64 times what it takes: its padding sees to it");
        if (decoded.Value is not null) into.Connection.Abandon(decoded.Value);

        // Many tables with the same few columns: range-1 blocks of thousands of entries over a handful of strings, and the
        // Definitions of distinct module bodies (IndexFileBench's database of about 300,000 objects).
        {
            var big = new World(new ObjectIndexLimits { MemoryBytes = 4L << 30, NamesReserveBytes = 1L << 30 });
            var read = await new DatabaseReader("Sales", big.Limits, big.Pool).ReadAsync(IndexFileBench.Batch(), true, CancellationToken.None) ?? throw new InvalidOperationException("The bench database did not fit.");
            var (bigSummary, bigBlocks) = Encode(read, IndexUnitKind.Database);
            var back = Decode(new World(big.Limits), bigSummary, bigBlocks);
            check(back.Value is { } wide && wide.Table.Count == read.Table.Count && wide.Bytes == read.Bytes && IndexTiers.Problem(wide.Table) is null
                && bigSummary.Blocks[(int)IndexSection.ChildNames] > 1 && ChildBlock(bigBlocks, 0).Names.Length > 4096,
                $"a database of {read.Table.Count} objects whose tables share their column names decodes, its range-1 blocks of thousands of entries over a few strings: {back.Problem}");
        }

        // Empty sections have no blocks.
        {
            var agent = new World();
            var bare = await Database(agent, children: false, definitions: false);
            var (empty, emptyBlocks) = Encode(bare, IndexUnitKind.Database);
            check(empty.Blocks[(int)IndexSection.ChildNames] == 0 && empty.Blocks[(int)IndexSection.Children] == 0 && empty.Blocks[(int)IndexSection.Definitions] == 0
                && empty.Blocks[(int)IndexSection.Listing] == 0 && emptyBlocks.Payloads.Count == empty.Blocks[0] && Decode(new World(), empty, emptyBlocks).Value is not null,
                "a unit read without children or definitions, and with no listing, writes only its Names section, and decodes");
            agent.Connection.Abandon(bare);
        }

        // Either case alone needs a Definitions block, even with no dedicated text or no owners.
        foreach (var shared in new[] { true, false })
        {
            var builder = new ObjectTable.Builder();
            builder.Text("dbo");
            builder.Text("Orders");
            var at = builder.Add(new IndexedObject("view", "views", "dbo", "Orders"));
            if (shared) builder.SetDefinition(at, "Orders", cut: false);
            else builder.Text(DefinitionText.Hold(new string('x', PackedText.MinChars)));
            var read = new DatabaseIndex("Sales", builder.Build(), 1024, shared ? 1 : 0, 0);
            var (one, content) = Encode(read, IndexUnitKind.Database);
            check(one.Blocks[(int)IndexSection.Definitions] == 1
                && DefinitionBlock(content, 0) is [{ Owners: var owners }] && owners == (shared ? 1 : 0)
                && Decode(new World(), one, content).Value is { } decodedRead && decodedRead.Table.HasDefinition(0) == shared,
                shared ? "a definition reusing its view's name still writes its owner" : "an unused packed text still writes its ownerless record");
        }

        await TextBlockForm(check);

        // Prepare refuses what Decode would: a listing past the limit, and a unit kind its fields contradict.
        {
            var plain = await Database(new World());
            var limits = Refusal(() => IndexUnitCodec.Prepare(IndexUnit.Of(plain, IndexUnitKind.Database), IndexFileLimits.ExtraBytes + 1));
            var dataset = Refusal(() => IndexUnitCodec.Prepare(IndexUnit.Of(plain, IndexUnitKind.Dataset), 0));
            check(limits == IndexFileProblem.Limits && dataset == IndexFileProblem.Unsupported, $"Prepare refuses a listing past the limit ({limits}) and a read as a kind it is not ({dataset})");
        }
    }

    /// <summary>The bench's text-block form (UTF-8 in one zstd frame per block, packed again on load): a smaller set than the
    /// product's. Each unit round-trips with the switch on, charged as its read; a decoder without the switch refuses it; and
    /// fuzzed Definitions blocks are refused by a reason or decode soundly.</summary>
    private static async Task TextBlockForm(Action<bool, string> check)
    {
        var failures = new List<string>();
        var random = new Random(20261129);
        foreach (var (name, kind, read) in Units)
        {
            var original = new World();
            var unit = await read(original);
            original.Hold(unit, kind);
            var used = original.Budget.Used;
            IndexUnitCodec.TextBlocks.Value = true;
            try
            {
                var (summary, blocks) = Encode(unit, kind);
                var into = new World();
                var back = Decode(into, summary, blocks);
                if (back.Value is null || Dump(back.Value) != Dump(unit) || into.Budget.Used != used) failures.Add($"{name}: {back.Problem}, {into.Budget.Used} of {used}");
                if (back.Value is not null) into.Connection.Abandon(back.Value);
                var packed = summary.Blocks[(int)IndexSection.Definitions] > 0 && unit.Table.Texts.Any(text => text is PackedText);
                IndexUnitCodec.TextBlocks.Value = false;
                var refused = Decode(new World(), summary, blocks);
                if (packed && refused.Problem != IndexFileProblem.Corrupt) failures.Add($"{name}: a decoder without the switch answers {refused.Problem}");
                IndexUnitCodec.TextBlocks.Value = true;
                for (var number = 0; number < summary.Blocks[(int)IndexSection.Definitions]; number++)
                    for (var round = 0; round < 12; round++)
                    {
                        var copy = blocks.Copy();
                        var content = copy.Raw(IndexSection.Definitions, number);
                        content[random.Next(content.Length)] ^= (byte)(1 << random.Next(8));
                        copy.Store(IndexSection.Definitions, number, content);
                        var world = new World();
                        var fuzzed = Decode(world, summary, copy);
                        if (fuzzed.Value is { } value)
                        {
                            if (IndexTiers.Problem(value.Table, value.Facts) is { } problem) failures.Add($"{name} fuzzed: {problem}");
                            world.Connection.Abandon(value);
                        }
                        if (!world.Empty) failures.Add($"{name} fuzzed: left {world.Budget.Used} bytes");
                    }
            }
            finally { IndexUnitCodec.TextBlocks.Value = false; }
            original.Connection.Dispose();
        }
        check(failures.Count == 0, "the bench's text-block form round-trips every unit charged as its read, a decoder without the switch refuses it, and fuzzed blocks are refused or sound"
            + (failures.Count == 0 ? "" : ": " + string.Join("; ", failures.Take(8))));
    }

    private static IndexFileProblem Refusal(Action action)
    {
        try { action(); return IndexFileProblem.None; }
        catch (Exception error) { return IndexUnitCodec.Problem(error); }
    }

    // ---- Hostile blocks and summaries ----

    private static async Task Hostile(Action<bool, string> check)
    {
        var source = new World();
        (string Name, DatabaseIndex Unit, IndexUnitKind Kind)[] units =
        [
            ("database", await Database(source), IndexUnitKind.Database), ("dataset", Dataset(source, DatasetEntries()), IndexUnitKind.Dataset),
            ("bulk dataset", Dataset(source, BulkEntries()), IndexUnitKind.Dataset), ("server", await Server(source), IndexUnitKind.Server)
        ];
        var failures = new List<string>();
        var reasons = new Dictionary<IndexFileProblem, int>();
        var (cases, decodedCases) = (0, 0);
        void Try(string what, IndexUnitSummary summary, Blocks blocks, IndexFileProblem? expected = null, bool both = true)
        {
            foreach (var children in both ? new[] { true, false } : [true])
            {
                cases++;
                var world = new World();
                Decoded decoded;
                try { decoded = Decode(world, summary, blocks, children: children); }
                catch (Exception error) { failures.Add($"{what}: threw {error.GetType().Name}"); continue; }
                reasons[decoded.Problem] = reasons.GetValueOrDefault(decoded.Problem) + 1;
                if (decoded.Value is { } value)
                {
                    decodedCases++;
                    if (IndexTiers.Problem(value.Table, value.Facts) is { } problem) failures.Add($"{what}: decoded to an untiered table: {problem}");
                    try
                    {
                        world.Hold(value, IndexUnitKind.Database);
                        _ = Everything(world);
                    }
                    catch (Exception error) { failures.Add($"{what}: a reader threw {error.GetType().Name}"); }
                    world.Connection.Dispose();
                }
                if (expected is { } want && decoded.Problem != want) failures.Add($"{what} (children {children}): {decoded.Problem}, not {want}");
                if (!world.Empty) failures.Add($"{what}: left {world.Budget.Used} bytes, {world.Pool.Count} texts");
            }
        }

        foreach (var (name, unit, kind) in units)
        {
            var (summary, blocks) = Encode(unit, kind, [1, 2, 3]);
            // Framing.
            foreach (var (place, payload) in blocks.Payloads.ToArray())
            {
                void Payload(string what, byte[] changed)
                {
                    var copy = blocks.Copy();
                    copy.Payloads[place] = changed;
                    Try($"{name} {place} {what}", summary, copy, IndexFileProblem.Corrupt, both: place.Item1 is not (IndexSection.ChildNames or IndexSection.Children));
                }
                Payload("with an unknown codec", [2, .. payload[1..]]);
                Payload("cut short", payload[..^1]);
                Payload("with a byte too many", [.. payload, 0]);
                Payload("empty", []);
                var rawLength = (int)BinaryPrimitives.ReadUInt32LittleEndian(payload.AsSpan(1));
                var big = (byte[])payload.Clone();
                BinaryPrimitives.WriteUInt32LittleEndian(big.AsSpan(1), IndexUnitCodec.MaxBlockBytes + 1);
                Payload("stating more raw bytes than a block may hold", big);
                var off = (byte[])payload.Clone();
                BinaryPrimitives.WriteUInt32LittleEndian(off.AsSpan(1), (uint)rawLength + 1);
                Payload("stating a raw size its bytes do not have", off);
                if (payload[0] == 1)
                {
                    var frame = (int)BinaryPrimitives.ReadUInt32LittleEndian(payload.AsSpan(5));
                    var dirty = (byte[])payload.Clone();
                    if (dirty.Length > 9 + frame) { dirty[^1] = 7; Payload("with padding that is not zeros", dirty); }
                    var garbled = (byte[])payload.Clone();
                    for (var at = 9; at < 9 + Math.Min(frame, 16); at++) garbled[at] ^= 0x5A;
                    Payload("with a frame zstd cannot read", garbled);
                    // The same frame without its padding unpacks past the ratio.
                    var bare = payload[..(9 + frame)];
                    if (bare.Length != payload.Length) Payload("without its padding", bare);
                }
                var missing = blocks.Copy();
                missing.Payloads.Remove(place);
                Try($"{name} {place} missing", summary, missing, IndexFileProblem.Corrupt, both: place.Item1 is not (IndexSection.ChildNames or IndexSection.Children));
            }
            // The summary.
            void Summary(string what, IndexUnitSummary changed, IndexFileProblem expected = IndexFileProblem.Corrupt, bool both = true) =>
                Try($"{name} summary {what}", IndexUnitSummary.From(changed.ToBytes()) ?? changed, blocks, expected, both);
            Summary("with a block more in Names", summary with { Blocks = Set(summary.Blocks, 0, summary.Blocks[0] + 1), RawBytes = Add(summary.RawBytes, 0, 10) });
            Summary("with a raw byte more in Names", summary with { RawBytes = Add(summary.RawBytes, 0, 1) });
            Summary("with a listing block less", summary with { Blocks = Set(summary.Blocks, 1, 0), RawBytes = Set(summary.RawBytes, 1, 0) });
            Summary("with another kind mask", summary with { KindMask = summary.KindMask ^ 1 }, both: false);
            Summary("with names bytes off by one", summary with { NamesBytes = summary.NamesBytes + 1 });
            Summary("with a charge below the content", summary with { MemoryBytes = 1 });
            Summary("with another read flag", summary with { Flags = summary.Flags ^ IndexUnitSummary.Flag.FailedPart });
            Summary("saying definitions were left out", summary with { Flags = summary.Flags ^ IndexUnitSummary.Flag.Definitions });
            Summary("with another provider's kind", summary with { Kind = kind == IndexUnitKind.Dataset ? IndexUnitKind.Database : IndexUnitKind.Dataset });
            Summary("with another object count", summary with { Objects = summary.Objects + 1, NamesEntries = summary.NamesEntries + 1 });
            if (summary.ForeignKeys > 0) Summary("with another foreign key count", summary with { ForeignKeys = summary.ForeignKeys - 1 }, both: false);
            Summary("without its definitions", summary with { Blocks = Set(summary.Blocks, 4, 0), RawBytes = Set(summary.RawBytes, 4, 0) });

            // Structure: range-1 and Definitions blocks, and Names counts, changed where the layout puts them.
            if (summary.Blocks[(int)IndexSection.ChildNames] > 0)
            {
                void Child(string what, Action<byte[], int> change)
                {
                    var copy = blocks.Copy();
                    var block = copy.Raw(IndexSection.ChildNames, 0);
                    var n = BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(4));
                    change(block, n);
                    copy.Store(IndexSection.ChildNames, 0, block);
                    Try($"{name} range 1 {what}", summary, copy, IndexFileProblem.Corrupt, both: false);
                }
                Child("starting at another entry", (block, _) => BinaryPrimitives.WriteInt32LittleEndian(block, BinaryPrimitives.ReadInt32LittleEndian(block) + 1));
                Child("with a Names entry's flags", (block, _) => block[8] = 0);
                Child("with a name past its strings", (block, n) => BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(8 + 3 * n + 4 * n), 1 << 20));
                Child("with a schema below none", (block, n) => BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(8 + 3 * n + 8 * n), -2));
                Child("with a definition in the Children range", (block, n) => BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(8 + 3 * n + 12 * n), summary.NamesEntries > 0 ? FirstChildText(blocks, n) : 0));
                Child("with a string's id skipped ahead", (block, n) => { var at = 8 + 3 * n + 24 * n + 4; BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(at), BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(at)) + 1_000_000); });
                Child("with a string's use changed", (block, n) => block[8 + 3 * n + 24 * n + 8] ^= 1);
            }
            if (summary.Blocks[(int)IndexSection.Definitions] > 0)
            {
                void Definition(string what, Action<byte[]> change)
                {
                    var copy = blocks.Copy();
                    var block = copy.Raw(IndexSection.Definitions, 0);
                    change(block);
                    copy.Store(IndexSection.Definitions, 0, block);
                    Try($"{name} Definitions {what}", summary, copy, IndexFileProblem.Corrupt);
                }
                Definition("with no records", block => BinaryPrimitives.WriteInt32LittleEndian(block, 0));
                Definition("with an id out of order", block => BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(4), BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(4)) + 3));
                Definition("with an unknown form", block => block[9] = 9);
                Definition("with the bench's text-block form", block => block[9] = 1);
                Definition("with another length", block => BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(10), BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(10)) + 1));
                Definition("with a use the owners do not give it", block => block[8] ^= (byte)TextUse.ChildDefinition);
                Definition("with an owner that is another entry", block =>
                {
                    var owner = block[9] == 3 ? 26 : 22;
                    BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(owner), BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(owner)) ^ 1);
                });
                Definition("with a frame's length off by one", block =>
                {
                    if (block[9] == 3) BinaryPrimitives.WriteInt32LittleEndian(block.AsSpan(18), BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(18)) + 1);
                    else block[9] = 7;
                });
            }
            {
                // The Names counts follow the unit's fields and shapes: found by the first count the summary knows, the entries.
                var names = blocks.Raw(IndexSection.Names, 0);
                var countsAt = CountsAt(names, summary.Objects, summary.NamesEntries);
                for (var count = 0; count < 13 && countsAt >= 0; count++)
                    foreach (var delta in new[] { 1, -1, int.MaxValue / 2 })
                    {
                        var copy = blocks.Copy();
                        var block = (byte[])names.Clone();
                        var span = block.AsSpan(countsAt + 4 * count + (count >= 10 ? 4 : 0));
                        if (count == 10) BinaryPrimitives.WriteInt64LittleEndian(block.AsSpan(countsAt + 40), BinaryPrimitives.ReadInt64LittleEndian(block.AsSpan(countsAt + 40)) + delta);
                        else BinaryPrimitives.WriteInt32LittleEndian(span, unchecked(BinaryPrimitives.ReadInt32LittleEndian(span) + delta));
                        copy.Store(IndexSection.Names, 0, block);
                        Try($"{name} Names count {count} changed by {delta}", summary, copy);
                    }
                if (countsAt < 0) failures.Add($"{name}: the Names counts were not found");
            }

            // Fuzz: bytes of every block's content changed, the block stored again; each decode refused by a reason or sound.
            var random = new Random(20261129 + name.Length);
            foreach (var place in blocks.Payloads.Keys.ToArray())
                for (var round = 0; round < 24; round++)
                {
                    var copy = blocks.Copy();
                    var content = copy.Raw(place.Item1, place.Item2);
                    var flips = 1 + random.Next(3);
                    for (var flip = 0; flip < flips; flip++) content[random.Next(content.Length)] ^= (byte)(1 << random.Next(8));
                    if (round % 6 == 5 && content.Length > 4) content = content[..random.Next(1, content.Length)];
                    copy.Store(place.Item1, place.Item2, content);
                    Try($"{name} fuzzed {place} #{round}", summary, copy);
                }
        }
        check(failures.Count == 0, $"hostile blocks and summaries are refused by a reason or decode to sound units, everything given back ({cases} decodes, {decodedCases} sound; "
            + string.Join(", ", reasons.OrderBy(pair => pair.Key).Select(pair => pair.Key + " " + pair.Value)) + ")" + (failures.Count == 0 ? "" : ": " + string.Join("; ", failures.Take(12))));
    }

    private static int[] Set(int[] values, int at, int value) { var copy = (int[])values.Clone(); copy[at] = value; return copy; }
    private static long[] Set(long[] values, int at, long value) { var copy = (long[])values.Clone(); copy[at] = value; return copy; }
    private static long[] Add(long[] values, int at, long value) { var copy = (long[])values.Clone(); copy[at] += value; return copy; }

    /// <summary>A Children-range id range 1's first block names: its string table's first id past the Names texts, or 0.</summary>
    private static int FirstChildText(Blocks blocks, int n)
    {
        var block = blocks.Raw(IndexSection.ChildNames, 0);
        var at = 8 + 3 * n + 24 * n;
        var m = BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(at));
        at += 4;
        var most = 0;
        for (var item = 0; item < m; item++)
        {
            most = Math.Max(most, BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(at)));
            at += 5;
            at += 5 + BinaryPrimitives.ReadInt32LittleEndian(block.AsSpan(at + 1));
        }
        return most;
    }

    /// <summary>Where the Names counts start: the first place the entries and Names entries counts follow each other.</summary>
    private static int CountsAt(byte[] names, int objects, int namesEntries)
    {
        for (var at = 2; at + 8 <= names.Length; at++)
            if (BinaryPrimitives.ReadInt32LittleEndian(names.AsSpan(at)) == objects && BinaryPrimitives.ReadInt32LittleEndian(names.AsSpan(at + 4)) == namesEntries) return at;
        return -1;
    }

    // ---- K18: the file code's weak points that carry over ----

    private static async Task Weaknesses(Action<bool, string> check)
    {
        var source = new World();
        var unit = await Database(source);
        var (summary, blocks) = Encode(unit, IndexUnitKind.Database);

        // A pool reference taken and then lost to an allocation that failed: the decoder still holds it, so it is given back.
        foreach (var failAt in new[] { 0, 3, 40 })
        {
            var world = new World();
            IndexUnitCodec.HoldHook.Value = at => { if (at == failAt) throw new OutOfMemoryException("checks"); };
            Decoded decoded;
            try { decoded = Decode(world, summary, blocks); }
            finally { IndexUnitCodec.HoldHook.Value = null; }
            check(decoded.Problem == IndexFileProblem.Limits && world.Empty,
                $"K18 leaked reference: a decode that runs out of memory holding text {failAt} answers Limits and gives back every reference it took ({world.Pool.Count} texts, {world.Budget.Used} bytes left)");
        }

        // Error mapping: what the bytes provoke is damage; the disk's failure, cancellation and memory stay what they are.
        check(IndexUnitCodec.Problem(new InvalidDataException()) == IndexFileProblem.Corrupt && IndexUnitCodec.Problem(new ArgumentException()) == IndexFileProblem.Corrupt
            && IndexUnitCodec.Problem(new IOException()) == IndexFileProblem.Io && IndexUnitCodec.Problem(new OperationCanceledException()) == IndexFileProblem.Cancelled
            && IndexUnitCodec.Problem(new OutOfMemoryException()) == IndexFileProblem.Limits && IndexUnitCodec.Problem(IndexFileContainer.Refused(IndexFileProblem.Budget)) == IndexFileProblem.Budget,
            "K18 error mapping: damage, the disk, cancellation, memory and the budget each answer their own problem");
        {
            var world = new World();
            var failing = blocks.Copy();
            failing.Answer = (section, _) => section == IndexSection.Definitions ? throw new IOException("checks") : null;
            var io = Decode(world, summary, failing);
            var garbled = blocks.Copy();
            var payload = garbled.Payloads[(IndexSection.Names, 0)];
            if (payload[0] == 1) for (var at = 9; at < Math.Min(payload.Length, 40); at++) payload[at] = 0xFF;
            else payload[5] = 0xFF;
            var damaged = Decode(world, summary, garbled);
            check(io.Problem == IndexFileProblem.Io && damaged.Problem == IndexFileProblem.Corrupt && world.Empty,
                $"K18 error mapping: a store that fails to read a block answers Io, a block the codec cannot read Corrupt, never the other way ({io.Problem}, {damaged.Problem})");
            using var cancel = new CancellationTokenSource();
            cancel.Cancel();
            var held = new IndexFileUnit.Segments<object?>();
            var account = new IndexFileUnit.PooledAccount(world.Limits, world.Pool, null, false, 0, 0);
            IndexFileProblem cancelled;
            try { IndexUnitCodec.Decode(summary, blocks, account, true, held, cancel.Token); cancelled = IndexFileProblem.None; }
            catch (Exception error) { cancelled = IndexUnitCodec.Problem(error); account.Abandon(held); }
            check(cancelled == IndexFileProblem.Cancelled && world.Empty, $"a cancelled decode answers Cancelled and keeps nothing: {cancelled}");
        }

        // The unnamed-text reserve: a SQL Server read's name of a row it then left out is kept last of the Names range, held
        // whole, and left out with the children.
        {
            var table = unit.Table;
            var named = table.NameTexts();
            var unnamed = Enumerable.Range(0, table.Texts.Count).Count(id => table.Texts[id] is string && !named[id] && !table.DefinitionTexts()[id]);
            var world = new World();
            var whole = Decode(world, summary, blocks).Value!;
            var bare = Decode(world, summary, blocks, children: false).Value!;
            var wholeUnnamed = Enumerable.Range(0, whole.Table.NameTextCount).Count(id => whole.Table.Texts[id] is string && !whole.Table.NameTexts()[id] && !whole.Table.DefinitionTexts()[id]);
            var bareUnnamed = Enumerable.Range(0, bare.Table.NameTextCount).Count(id => bare.Table.Texts[id] is string && !bare.Table.NameTexts()[id] && !bare.Table.DefinitionTexts()[id]);
            check(unnamed > 0 && wholeUnnamed == unnamed && bareUnnamed == 0,
                $"K18 unnamed-text reserve: the texts nothing names ({unnamed}) are held by a whole decode ({wholeUnnamed}) in the Names range and left out without children ({bareUnnamed})");
            world.Connection.Abandon(whole);
            world.Connection.Abandon(bare);
            check(world.Empty, "and both decodes give everything back");
        }
        source.Connection.Abandon(unit);
    }
}
