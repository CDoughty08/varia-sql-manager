using Google.Apis.Bigquery.v2.Data;
using Google.Apis.Json;
using Varia.Backend.Search;
using static Varia.Backend.Tests.IndexFileChecks;

namespace Varia.Backend.Tests;

/// <summary>Provider payloads through real collection, reuse, saved reads, leases and eviction. No jobs or network.</summary>
internal static class BigQueryMetadataChecks
{
    private const string TableJson = """
        {
          "type":"TABLE",
          "schema":{"fields":[
            {"name":"tenant","type":"INTEGER","mode":"REQUIRED"},
            {"name":"customer","type":"STRING","mode":"NULLABLE","maxLength":"64","collation":"und:ci"},
            {"name":"items","type":"RECORD","mode":"REPEATED","fields":[
              {"name":"price","type":"NUMERIC","precision":"10","scale":"2","mode":"REQUIRED"},
              {"name":"period","type":"RANGE","rangeElementType":{"type":"DATE"}}
            ]},
            {"name":"created","type":"TIMESTAMP","timestampPrecision":"6","generatedColumn":{"generatedMode":"ALWAYS"}}
          ]},
          "tableConstraints":{
            "primaryKey":{"columns":["tenant","customer"]},
            "foreignKeys":[{"name":"purchase_fk","referencedTable":{"projectId":"varia-beta","datasetId":"crm","tableId":"people"},
              "columnReferences":[{"referencingColumn":"tenant","referencedColumn":"company"},
                                  {"referencingColumn":"customer","referencedColumn":"person"}]}]
          }
        }
        """;

    private const string RoutineJson = """
        {"routineType":"TABLE_VALUED_FUNCTION","arguments":[
          {"name":"rows","argumentKind":"FIXED_TYPE","dataType":{"typeKind":"ARRAY","arrayElementType":{"typeKind":"STRUCT",
           "structType":{"fields":[{"name":"member","type":{"typeKind":"INT64"}}]}}}},
          {"name":"mask","argumentKind":"ANY_TYPE"}
        ],"returnTableType":{"columns":[{"name":"period","type":{"typeKind":"RANGE","rangeElementType":{"typeKind":"DATE"}}}]}}
        """;

    internal static void Run(Action<bool, string> check)
    {
        var serializer = NewtonsoftJsonSerializer.Instance;
        var raw = serializer.Deserialize<Table>(TableJson);
        var table = BigQueryEntries.FromTable(raw);
        var schema = table.Metadata!.Read();
        check(schema.PathsComplete && schema.Fields is [
            { Parent: -1, Name: "tenant", Type: "INTEGER", Mode: "REQUIRED" },
            { Parent: -1, Mode: "NULLABLE", MaxLength: 64, Collation: "und:ci" },
            { Parent: -1, Name: "items", Mode: "REPEATED" },
            { Parent: 2, Name: "price", Precision: 10, Scale: 2 },
            { Parent: 2, Name: "period", RangeElement: "DATE", Mode: null },
            { Parent: -1, TimestampPrecision: 6, Generated: true }
        ], "tables.get retains a tree of ordered fields, raw modes, parameters and generated status independently of the display type");
        check(schema.Fields![0] is { Mode: "REQUIRED", Generated: null } && schema.Fields[^1].Generated == true,
            "a missing generatedColumn does not prove that a field is writable");
        check(schema.PrimaryKey is ["tenant", "customer"] && schema.ForeignKeys is [{ Name: "purchase_fk", Project: "varia-beta", Dataset: "crm", Table: "people",
            Pairs: [{ Column: "tenant", ReferencedColumn: "company" }, { Column: "customer", ReferencedColumn: "person" }] }],
            "composite declarations keep target coordinates and ordered source-target pairs");

        var routine = BigQueryEntries.FromRoutine(serializer.Deserialize<Routine>(RoutineJson));
        check(routine.Metadata!.Read() is
            { Arguments: [{ Name: "rows", Mode: null, Type: { Kind: "ARRAY", Element: { Kind: "STRUCT", Fields: [{ Name: "member", Type.Kind: "INT64" }] } } },
                { Name: "mask", Kind: "ANY_TYPE", Type: null }], ReturnColumns: [{ Name: "period", Type: { Kind: "RANGE", Element.Kind: "DATE" } }] },
            "routines.get retains templated parameters, nested argument types and ordered table returns without inventing modes");
        var procedure = BigQueryEntries.FromRoutine(new Routine
        {
            RoutineType = "PROCEDURE", Arguments = [new() { Name = "total", Mode = "INOUT", DataType = new() { TypeKind = "INT64" } }]
        });
        var scalar = BigQueryEntries.FromRoutine(new Routine { Arguments = [], ReturnType = new() { TypeKind = "STRING" } });
        check(procedure.Metadata!.Read().Arguments is [{ Name: "total", Mode: "INOUT", Type.Kind: "INT64" }]
            && scalar.Metadata!.Read() is { Arguments.Length: 0, ReturnType.Kind: "STRING" }
            && BigQueryEntries.FromRoutine(new Routine()).Metadata!.Read().Arguments is null,
            "procedure mode, scalar return and absent versus explicitly empty parameter lists stay distinct");

        raw.TableConstraints.ForeignKeys[0].ColumnReferences[1].ReferencedColumn = "company";
        var changed = BigQueryEntries.FromTable(raw);
        check(changed.Metadata!.Read().ForeignKeys is null && table.Columns.SequenceEqual(changed.Columns)
            && !ObjectSearchService.SameDetails(changed, table, true)
            && BigQueryEntries.DetailsDigest(table, true) != BigQueryEntries.DetailsDigest(changed, true),
            "a broken foreign key is withheld as a whole, and a metadata-only change invalidates the old digest");
        raw.Schema.Fields[1].Mode = null;
        var missingMode = BigQueryEntries.FromTable(raw);
        check(missingMode.Columns.SequenceEqual(changed.Columns) && !ObjectSearchService.SameDetails(changed, missingMode, false)
            && BigQueryEntries.DetailsDigest(changed, false) != BigQueryEntries.DetailsDigest(missingMode, false),
            "NULLABLE and a missing mode are distinct even when search renders identical columns");
        CheckGaps(check);
        CheckRestore(check);
        CheckReads(check, table, routine);
    }

    private static void CheckGaps(Action<bool, string> check)
    {
        static BigQuerySchema Fields(params TableFieldSchema[] fields) =>
            BigQueryEntries.FromTable(new Table { Schema = new() { Fields = fields } }).Metadata!.Read();
        var skipped = Fields(new() { Name = "has.dot", Type = "STRING" }, new() { Name = "A", Type = "INT64" }, new() { Name = "a", Type = "INT64" });
        var absent = BigQueryEntries.FromTable(new Table()).Metadata!.Read();
        var unknown = Fields(new TableFieldSchema { Name = "s", Type = "RECORD" });
        check(!skipped.PathsComplete && skipped.Gaps == (BigQueryPathGaps.Unrepresentable | BigQueryPathGaps.Ambiguous)
            && skipped.Fields!.Length == 2 && !absent.PathsComplete && absent.PrimaryKey is null && absent.ForeignKeys is null
            && !unknown.PathsComplete && Fields().PathsComplete, "a skipped path, duplicate, missing schema and missing record children never prove completeness");
        var nested = new TableFieldSchema { Name = "leaf", Type = "INT64" };
        for (var i = 0; i < BigQuery.BqNames.FieldDepth; i++) nested = new() { Name = "parent", Type = "STRUCT", Fields = [nested] };
        check(Fields(nested).Gaps == BigQueryPathGaps.Unrepresentable, "the field-depth bound records omitted children");
        var wide = Fields([.. Enumerable.Range(0, BigQueryIndexLimits.Columns + 1).Select(i => new TableFieldSchema { Name = "f" + i, Type = "INT64" })]);
        check(wide.Gaps == BigQueryPathGaps.Truncated && !wide.PathsComplete, "a clipped schema cannot support counts or rewrites");
        // 10,000 valid 300-character names expand to over 17 MiB of escaped JSON. Measure only encoding
        // on this thread, leaving room for buffer growth but less than a single full encoded copy.
        var large = new BigQueryMetadata.TableBuilder();
        var prefix = new string('界', 296);
        for (var i = 0; i < BigQueryIndexLimits.Columns; i++)
        {
            var name = prefix + i.ToString("D4", System.Globalization.CultureInfo.InvariantCulture);
            large.Add(-1, name, new TableFieldSchema { Name = name, Type = "INT64" });
        }
        var before = GC.GetAllocatedBytesForCurrentThread();
        var clipped = large.Finish(null);
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        check(clipped.Read() is { Gaps: BigQueryPathGaps.Truncated, Fields: null } && allocated < 6L * BigQueryMetadata.MaxBytes,
            $"oversized metadata stops at a bounded buffer without allocating the full JSON ({allocated} bytes allocated)");
        var bulk = BulkEntries().Where(entry => entry.Detail is not null).ToList();
        check(bulk.Count > 1 && bulk.All(entry => entry.Detail!.Metadata!.Read() is
            { Gaps: BigQueryPathGaps.Bulk, Fields: null, Arguments: null, PrimaryKey: null, ForeignKeys: null }),
            "partial bulk rows prove no REST facets, including arguments and keys");
    }

    private static void CheckRestore(Action<bool, string> check)
    {
        var builder = new BigQueryMetadata.TableBuilder();
        foreach (var label in new[] { "S", "ſ" })
            builder.Add(-1, label, new TableFieldSchema { Name = label, Type = "STRING" });
        var written = builder.Finish(null);
        check(BigQueryMetadata.Restore(written.Encoded.ToArray(), "bqTable").Read().Gaps == written.Read().Gaps,
            "writer and reader use the same ordinal comparison for Unicode sibling names");

        static (bool Refused, long Allocated) Attempt(string json, string owner)
        {
            byte[] scratch = [];
            var frame = IndexUnitCodec.Frame(System.Text.Encoding.UTF8.GetBytes(json), true, ref scratch).ToArray();
            var before = GC.GetAllocatedBytesForCurrentThread();
            try { _ = BigQueryMetadata.Restore(frame, owner); }
            catch (IndexFileRefused failure) when (failure.Problem == IndexFileProblem.Corrupt)
            {
                return (true, GC.GetAllocatedBytesForCurrentThread() - before);
            }
            return (false, GC.GetAllocatedBytesForCurrentThread() - before);
        }

        // A compact frame can contain far more records than a provider could produce.
        // Refuse it before materializing the array or its entries, including nested routine shapes.
        var entries = string.Join(',', Enumerable.Repeat("{}", 100_000));
        foreach (var (owner, json) in new[]
        {
            ("bqTable", "{\"Gaps\":0,\"Fields\":[" + entries + "]}"),
            ("bqRoutine", "{\"Gaps\":1,\"ReturnType\":{\"Kind\":\"STRUCT\",\"Fields\":[" + entries + "]}}")
        })
        {
            var (refused, bytes) = Attempt(json, owner);
            check(refused && bytes < 2L * BigQueryMetadata.MaxBytes,
                $"reject excessive {owner} metadata before constructing the graph ({bytes} bytes allocated)");
        }
        check(Attempt("""{"Gaps":0,"Fields":[{"Parent":-1,"Name":"id","Type":"INT64","Generated":false}]}""", "bqTable").Refused,
            "a saved schema cannot invent a negative generated-column marker");
        check(Attempt("""{"Gaps":0,"Fields":[{"Parent":-1,"Name":"x"}]}""", "bqTable").Refused,
            "missing field types prevent a saved schema from claiming complete paths");
        foreach (var invalid in new[] { "\r", new string('X', 129) })
        {
            var raw = new BigQueryMetadata.TableBuilder();
            raw.Add(-1, "x", new TableFieldSchema { Name = "x", Type = invalid });
            var payload = raw.Finish(null);
            check(BigQueryMetadata.Restore(payload.Encoded.ToArray(), "bqTable").Read().Gaps == BigQueryPathGaps.Missing,
                "an unsupported field type remains unknown through restore");
        }
    }

    private static void CheckReads(Action<bool, string> check, BigQueryDetail table, BigQueryDetail routine)
    {
        const IndexUnitKind dataset = IndexUnitKind.Dataset;
        var clear = IndexFileProtection.ClearText;
        BigQueryEntry orders = new("bqTable", "bqTables", null, "orders", 1, null, Detail: table);
        BigQueryEntry function = new("bqRoutine", "bqRoutines", "tableValued", "list", 1, 2, Detail: routine);
        var world = new World();
        var read = Dataset(world, [orders, function]);
        var old = Dataset(new World(), [orders with { Detail = table with { Metadata = null } }, function with { Detail = routine with { Metadata = null } }]);
        var extra = table.Metadata!.Bytes + routine.Metadata!.Bytes;
        check(read.Bytes == old.Bytes + extra && BigQueryReader.Weight(table) == BigQueryReader.Weight(table with { Metadata = null }) + table.Metadata.Bytes
            && ObjectSearchService.EstimatePendingDetailBytes("t", table) == ObjectSearchService.EstimatePendingDetailBytes("t", table with { Metadata = null }) + table.Metadata.Bytes
            && BigQueryReader.DetailTransientBytes(table, true, 100) == BigQueryReader.DetailTransientBytes(table with { Metadata = null }, true, 100) + table.Metadata.Bytes,
            "structured metadata counts against pass 2 transient, held and replacement budgets");
        var known = BigQueryEntries.Known(read, true);
        check(table.Metadata.Equals(known[("bqTable", "orders")].Detail.Metadata) && routine.Metadata.Equals(known[("bqRoutine", "list")].Detail.Metadata),
            "confirmed metadata survives a listing reuse");
        bool Same(DatabaseIndex? result) => result?.Facts is { Metadata.Count: 2 } facts && result.Bytes == read.Bytes &&
            facts.Metadata.Values.Contains(table.Metadata) && facts.Metadata.Values.Contains(routine.Metadata);

        var bytes = Save(read, dataset, clear);
        var (summary, blocks) = IndexUnitCodecChecks.Encode(read, dataset);
        check(Same(Load(new World(), bytes, dataset, clear).Value) && Same(IndexUnitCodecChecks.Decode(new World(), summary, blocks).Value),
            "both saved formats preserve structured metadata and charge exactly the live size");
        var childless = IndexUnitCodecChecks.Decode(new World(), summary, blocks, children: false).Value;
        check(Load(new World(), bytes, dataset, clear, children: false).Value?.Facts?.Metadata.Count == 0
            && childless?.Facts?.Metadata.Count == 0 && childless.Bytes <= read.Bytes - extra,
            "names-only loads omit metadata and its charge");
        var (previous, legacy) = IndexUnitCodecChecks.Encode(old, dataset);
        check(Load(new World(), Save(old, dataset, clear), dataset, clear).Value?.Facts?.Metadata.Count == 0
            && IndexUnitCodecChecks.Decode(new World(), previous, legacy).Value?.Facts?.Metadata.Count == 0,
            "reads from before the optional section retain their columns with unknown metadata");
        var raw = blocks.Raw(IndexSection.Children, 0);
        var start = raw.AsSpan().IndexOf(table.Metadata.Encoded);
        foreach (var offset in new[] { -13, -4, 0 })
        {
            var corrupt = blocks.Copy();
            var altered = raw.ToArray();
            altered[start + offset] ^= 0x40;
            corrupt.Store(IndexSection.Children, 0, altered);
            var into = new World();
            check(IndexUnitCodecChecks.Decode(into, summary, corrupt).Problem == IndexFileProblem.Corrupt && into.Budget.Used == 0,
                "an invalid metadata version, size or payload rejects the unit and returns its full charge: " + offset);
        }

        var lookup = new BigQueryLookup("varia-alpha", [], [read], null, [], false, true, world.Budget);
        var at = read.Facts!.Metadata.Single(pair => pair.Value.Equals(table.Metadata)).Key;
        check(lookup.HintMetadata(read, read.Table, at, _ => true) is null, "metadata lookups require a live lease scope");
        using (lookup.LeaseScope())
            check(lookup.HintMetadata(read, read.Table, at, _ => true) is { } value && value.Equals(table.Metadata)
                && lookup.HintMetadata(read, read.Table, at, _ => false) is null && lookup.HintMetadata(read, old.Table, at, _ => true) is null,
                "lookups require an exact hot snapshot and a current generation");

        var connection = new ConnectionIndex(world.Budget, pool: world.Pool, ledger: new IndexLedger(), connectionId: "metadata");
        var only = Dataset(world, [function]);
        connection.Put(only);
        only.MarkStored(9);
        var before = world.Budget.Used;
        var (freed, evicted) = connection.Evict(only, IndexLedgerTier.Children);
        check(evicted && freed == routine.Metadata.Bytes && world.Budget.Used == before - freed && only.Facts!.Metadata.Count == 0,
            "a routine with no column records still evicts its metadata with the Children tier");
    }
}
