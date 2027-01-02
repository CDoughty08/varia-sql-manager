using System.Diagnostics;
using System.IO.Compression;
using System.IO.Pipelines;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.ScriptLangHost;
using Varia.Ssis.ScriptSdk;

namespace Varia.Backend.Tests;

static class SsisScriptProxyProtocolChecks
{
    public const string Argument = "--ssis-script-proxy";

    public static async Task RunAsync(Action<bool, string> check)
    {
        CheckAll32SsisDataTypesRoundTrip(check);
        Check10kRowBatchDeterminismAndDirectRow(check);
        await CheckWorkerHostAllFourSdkBaseTypesAsync(check);
        await CheckWorkerExceptionsAndEventDrainingAsync(check);
        await CheckDebuggerWaitHostAndPipeNameResolutionAsync(check);
        CheckTierBProjectStagerAndSharedLibHardening(check);
        CheckOfflineTierBWorkerRestoreAndBuild(check);
        await CheckRoslynSdkRefsProviderFromDllAndNupkgAsync(check);
        await CheckWave6ScriptSdkAndProxyStreamingFixesAsync(check);
    }

    private static void CheckAll32SsisDataTypesRoundTrip(Action<bool, string> check)
    {
        var schema = new List<SsisColumnSchema>
        {
            new(0, "c_empty", 100, SsisDataType.DT_EMPTY),
            new(1, "c_null", 101, SsisDataType.DT_NULL),
            new(2, "c_i2", 102, SsisDataType.DT_I2),
            new(3, "c_i4", 103, SsisDataType.DT_I4),
            new(4, "c_r4", 104, SsisDataType.DT_R4),
            new(5, "c_r8", 105, SsisDataType.DT_R8),
            new(6, "c_cy", 106, SsisDataType.DT_CY),
            new(7, "c_date", 107, SsisDataType.DT_DATE),
            new(8, "c_bstr", 108, SsisDataType.DT_BSTR),
            new(9, "c_bool", 109, SsisDataType.DT_BOOL),
            new(10, "c_dec", 110, SsisDataType.DT_DECIMAL, Scale: 4),
            new(11, "c_i1", 111, SsisDataType.DT_I1),
            new(12, "c_ui1", 112, SsisDataType.DT_UI1),
            new(13, "c_ui2", 113, SsisDataType.DT_UI2),
            new(14, "c_ui4", 114, SsisDataType.DT_UI4),
            new(15, "c_i8", 115, SsisDataType.DT_I8),
            new(16, "c_ui8", 116, SsisDataType.DT_UI8),
            new(17, "c_ft", 117, SsisDataType.DT_FILETIME),
            new(18, "c_guid", 118, SsisDataType.DT_GUID),
            new(19, "c_bytes", 119, SsisDataType.DT_BYTES, Length: 16),
            new(20, "c_str_1252", 120, SsisDataType.DT_STR, Length: 64, CodePage: 1252),
            new(21, "c_str_utf8", 121, SsisDataType.DT_STR, Length: 64, CodePage: 65001),
            new(22, "c_wstr", 122, SsisDataType.DT_WSTR, Length: 128),
            new(23, "c_num", 123, SsisDataType.DT_NUMERIC, Precision: 18, Scale: 6),
            new(24, "c_dbdate", 124, SsisDataType.DT_DBDATE),
            new(25, "c_dbtime", 125, SsisDataType.DT_DBTIME),
            new(26, "c_dbts", 126, SsisDataType.DT_DBTIMESTAMP),
            new(27, "c_dbtime2_s3", 127, SsisDataType.DT_DBTIME2, Scale: 3),
            new(28, "c_dto_s5", 128, SsisDataType.DT_DBTIMESTAMPOFFSET, Scale: 5),
            new(29, "c_image", 129, SsisDataType.DT_IMAGE),
            new(30, "c_text", 130, SsisDataType.DT_TEXT, CodePage: 1252),
            new(31, "c_ntext", 131, SsisDataType.DT_NTEXT),
            new(32, "c_dbts2_s3", 132, SsisDataType.DT_DBTIMESTAMP2, Scale: 3),
            new(33, "c_dbts2_s7", 133, SsisDataType.DT_DBTIMESTAMP2, Scale: 7),
        };

        var guid = Guid.Parse("7e13d1c2-4f90-4a8e-9b5a-1234567890ab");
        var ftUtc = new DateTime(2026, 6, 15, 14, 30, 45, DateTimeKind.Utc);
        var oaDate = new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Unspecified);
        var dbTs = new DateTime(2026, 11, 20, 8, 15, 30, 123, DateTimeKind.Unspecified);
        var dbTs2Raw = new DateTime(2026, 11, 20, 8, 15, 30, DateTimeKind.Unspecified).AddTicks(1234567);
        var dtoRaw = new DateTimeOffset(new DateTime(2026, 11, 20, 8, 15, 30).AddTicks(9876543), TimeSpan.FromHours(-5));
        var blobBytes = new byte[] { 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x42, 0xFF };
        var cp1252Text = "Price: \u20AC49.99 \u2014 \u201CCalm Pro\u201D \u2122";
        var utf8Text = "Soci\u00E9t\u00E9 \u6771\u4EAC \u03A9";
        var largeNtext = new string('U', 4096) + "\u2603";

        var row0 = new SsisRow(schema);
        row0[2] = (short)-12345;
        row0[3] = 987654321;
        row0[4] = 3.25f;
        row0[5] = -12345.6789;
        row0[6] = 19995.1234m;
        row0[7] = oaDate;
        row0[8] = "bstr-value";
        row0[9] = true;
        row0[10] = -123456789.4321m;
        row0[11] = (sbyte)-42;
        row0[12] = (byte)250;
        row0[13] = (ushort)65000;
        row0[14] = 4_000_000_000u;
        row0[15] = -9_000_000_000_000L;
        row0[16] = 18_000_000_000_000UL;
        row0[17] = ftUtc;
        row0[18] = guid;
        row0[19] = new byte[] { 1, 2, 3, 4 };
        row0[20] = cp1252Text;
        row0[21] = utf8Text;
        row0[22] = "Unicode WSTR \u00E9\u00F1";
        row0[23] = 123456789012.345678m;
        row0[24] = new DateTime(2026, 7, 4);
        row0[25] = new TimeSpan(13, 45, 59);
        row0[26] = dbTs;
        row0[27] = new TimeSpan(0, 9, 8, 7).Add(TimeSpan.FromTicks(1234567));
        row0[28] = dtoRaw;
        row0[29] = blobBytes;
        row0[30] = "BLOB CP1252 " + cp1252Text;
        row0[31] = largeNtext;
        row0[32] = dbTs2Raw;
        row0[33] = dbTs2Raw;

        var row1 = new SsisRow(schema); // Every column stays SQL NULL to test 34-column NULL bitmap (> 4 bytes).
        row1.DirectRowToError(errorCode: -1071607685, errorColumn: 120, errorOutputId: -2);

        var bytes1 = SsisBatchCodec.EncodeBatch(schema, [row0, row1], endOfRowset: true);
        var bytes2 = SsisBatchCodec.EncodeBatch(schema, [row0, row1], endOfRowset: true);
        check(bytes1.SequenceEqual(bytes2), "SsisBatchCodec produces byte-for-byte deterministic output across all 32 DT_* types");

        var decoded = SsisBatchCodec.DecodeBatch(bytes1);
        check(decoded.EndOfRowset, "Decoded batch preserves endOfRowset flag");
        check(decoded.Schema.Count == schema.Count && decoded.Rows.Count == 2, "Decoded batch preserves schema & row counts");

        var d0 = decoded.Rows[0];
        check(d0.IsNull(0) && d0.IsNull(1), "DT_EMPTY and DT_NULL remain null");
        check((short)d0[2]! == -12345 && (int)d0[3]! == 987654321, "DT_I2 and DT_I4 round-trip");
        check((float)d0[4]! == 3.25f && (double)d0[5]! == -12345.6789, "DT_R4 and DT_R8 round-trip");
        check((decimal)d0[6]! == 19995.1234m, "DT_CY currency round-trips with 4 decimal places");
        check(Math.Abs(((DateTime)d0[7]! - oaDate).TotalMilliseconds) < 1.0, "DT_DATE OA date round-trips");
        check((string)d0[8]! == "bstr-value" && (bool)d0[9]!, "DT_BSTR and DT_BOOL round-trip");
        check((decimal)d0[10]! == -123456789.4321m && (decimal)d0[23]! == 123456789012.345678m, "DT_DECIMAL and DT_NUMERIC round-trip");
        check((sbyte)d0[11]! == -42 && (byte)d0[12]! == 250 && (ushort)d0[13]! == 65000 && (uint)d0[14]! == 4_000_000_000u, "DT_I1/UI1/UI2/UI4 round-trip");
        check((long)d0[15]! == -9_000_000_000_000L && (ulong)d0[16]! == 18_000_000_000_000UL, "DT_I8/UI8 round-trip");
        check((DateTime)d0[17]! == ftUtc && (Guid)d0[18]! == guid, "DT_FILETIME and DT_GUID round-trip");
        check(((byte[])d0[19]!).SequenceEqual(new byte[] { 1, 2, 3, 4 }), "DT_BYTES round-trips");
        check((string)d0[20]! == cp1252Text, "DT_STR Windows-1252 code page preserves Euro/em-dash/quotes/TM without external NuGet deps");
        check((string)d0[21]! == utf8Text, "DT_STR UTF-8 (65001) code page round-trips");
        check((string)d0[22]! == "Unicode WSTR \u00E9\u00F1", "DT_WSTR round-trips");
        check((DateTime)d0[24]! == new DateTime(2026, 7, 4) && (TimeSpan)d0[25]! == new TimeSpan(13, 45, 59), "DT_DBDATE and DT_DBTIME round-trip");
        check((DateTime)d0[26]! == dbTs, "DT_DBTIMESTAMP round-trips");
        check((TimeSpan)d0[27]! == new TimeSpan(0, 9, 8, 7).Add(TimeSpan.FromTicks(1230000)), "DT_DBTIME2 truncates accurately to scale 3");
        var decodedDto = (DateTimeOffset)d0[28]!;
        check(decodedDto.Offset == TimeSpan.FromHours(-5) && decodedDto.Ticks == SsisBatchCodec.TruncateTicksToScale(dtoRaw.Ticks, 5), "DT_DBTIMESTAMPOFFSET preserves offset & scale 5");
        check(((byte[])d0[29]!).SequenceEqual(blobBytes), "DT_IMAGE BLOB round-trips");
        check((string)d0[30]! == "BLOB CP1252 " + cp1252Text, "DT_TEXT BLOB with CP1252 round-trips");
        check((string)d0[31]! == largeNtext, "DT_NTEXT Unicode BLOB round-trips");
        check(((DateTime)d0[32]!).Ticks == SsisBatchCodec.TruncateTicksToScale(dbTs2Raw.Ticks, 3), "DT_DBTIMESTAMP2 scale 3 truncates accurately");
        check(((DateTime)d0[33]!).Ticks == dbTs2Raw.Ticks, "DT_DBTIMESTAMP2 scale 7 preserves full 100-ns precision");

        var d1 = decoded.Rows[1];
        var allNull = Enumerable.Range(0, schema.Count).All(d1.IsNull);
        check(allNull, "All-NULL 34-column row preserves every NULL bitmap bit across multi-byte bitmap");
        check(d1.DirectedOutputId == -2 && d1.ErrorCode == -1071607685 && d1.ErrorColumn == 120, "DirectRowToError routing and error metadata round-trip");
    }

    private static void Check10kRowBatchDeterminismAndDirectRow(Action<bool, string> check)
    {
        var schema = new SsisColumnSchema[]
        {
            new(0, "Id", 1, SsisDataType.DT_I4),
            new(1, "Customer", 2, SsisDataType.DT_WSTR, Length: 64),
            new(2, "Amount", 3, SsisDataType.DT_NUMERIC, Precision: 18, Scale: 2),
            new(3, "Flag", 4, SsisDataType.DT_BOOL),
        };

        var flushes = new List<int>();
        var outputBuffer = new VariaOutputBuffer<SsisRow>(
            schema,
            maxRowsPerBatch: SsisBatchCodec.DefaultBatchSize,
            flushBatch: batch =>
            {
                flushes.Add(batch.Count);
                var encoded = SsisBatchCodec.EncodeBatch(schema, batch);
                var decoded = SsisBatchCodec.DecodeBatch(encoded);
                if (decoded.Rows.Count != batch.Count)
                {
                    throw new InvalidOperationException("Batch count mismatch during 10k flush.");
                }
            });

        for (var i = 0; i < 25_000; i++)
        {
            var row = outputBuffer.AddRow();
            row[0] = i;
            row[1] = $"Cust-{i}";
            row[2] = i * 1.25m;
            if (i % 5 == 0) row.SetNull(3); else row[3] = (i % 2) == 0;
            if (i % 1000 == 999) row.DirectRow(2);
        }
        outputBuffer.SetEndOfRowset();

        check(outputBuffer.TotalRowsAdded == 25_000 && outputBuffer.EndOfRowset, "VariaOutputBuffer tracks 25,000 rows & EndOfRowset");
        check(flushes.SequenceEqual([10_000, 10_000, 5_000]), "VariaOutputBuffer flushes deterministically at 10,000-row batch boundaries");
    }

    private static async Task CheckWorkerHostAllFourSdkBaseTypesAsync(Action<bool, string> check)
    {
        // 1. VariaScriptTask over in-memory duplex stream
        {
            using var duplex = new DuplexMemoryStream();
            var task = new SampleScriptTask();
            var workerTask = ProxyWorkerHost.RunTaskOverStreamAsync(task, duplex.ServerEnd, []);

            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Hello, []);
            var helloAck = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            check(helloAck is { Kind: ProxyMessageKind.HelloAck }, "ScriptTask worker answers HelloAck");

            var execReq = JsonSerializer.SerializeToUtf8Bytes(new
            {
                taskName = "RunPartnerImport",
                variables = new Dictionary<string, object?> { ["User::Region"] = "TX", ["User::RowCount"] = 0 },
                readOnlyVariables = new[] { "User::Region" },
                connections = new[] { new { name = "Warehouse", connectionString = "Server=localhost;Database=DW;", creationName = "OLEDB" } },
            });
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ExecuteTask, execReq);
            var resFrame = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            check(resFrame is { Kind: ProxyMessageKind.TaskResult }, "ScriptTask worker returns TaskResult");
            using var resDoc = JsonDocument.Parse(resFrame!.Value.Payload);
            check(resDoc.RootElement.GetProperty("result").GetInt32() == (int)ScriptTaskResult.Success, "ScriptTask returned Success");
            check(resDoc.RootElement.GetProperty("modifiedVariables").GetProperty("User::RowCount").GetInt32() == 42, "ScriptTask modified ReadWrite variable");
            check(resDoc.RootElement.GetProperty("events").GetArrayLength() == 1, "ScriptTask forwarded FireInformation event");

            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Shutdown, []);
            check(await workerTask == 0, "ScriptTask worker shut down cleanly");
        }

        // 2. VariaTransformComponent (sync in-place mutation + DirectRowToError AND async AddRow)
        var schema = new SsisColumnSchema[]
        {
            new(0, "Id", 10, SsisDataType.DT_I4),
            new(1, "Amount", 11, SsisDataType.DT_NUMERIC, Precision: 18, Scale: 2),
        };
        foreach (var isAsync in new[] { false, true })
        {
            using var duplex = new DuplexMemoryStream();
            var comp = new SampleTransformComponent(isAsync);
            var workerTask = ProxyWorkerHost.RunTransformOverStreamAsync(comp, duplex.ServerEnd, []);

            var preReq = JsonSerializer.SerializeToUtf8Bytes(new
            {
                componentName = "PriceTransform",
                inputColumns = schema,
                outputColumns = schema,
                variables = new Dictionary<string, object?>(),
                readOnlyVariables = Array.Empty<string>(),
                connections = Array.Empty<object>(),
                isAsynchronousOutput = isAsync,
                batchSize = 10_000,
            });
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            check(SsisBatchCodec.ReadFrame(duplex.ClientEnd) is { Kind: ProxyMessageKind.Ack }, $"Transform(async={isAsync}) PreExecute Ack");

            var r0 = new SsisRow(schema) { [0] = 1, [1] = 10.00m };
            var r1 = new SsisRow(schema) { [0] = 2, [1] = -5.00m };
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.BatchInput, SsisBatchCodec.EncodeBatch(schema, [r0, r1], endOfRowset: true));
            var outFrame = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            check(outFrame is { Kind: ProxyMessageKind.BatchOutput }, $"Transform(async={isAsync}) BatchOutput received");
            var decoded = SsisBatchCodec.DecodeBatch(outFrame!.Value.Payload);
            if (!isAsync)
            {
                check(decoded.Rows.Count == 2 && (decimal)decoded.Rows[0][1]! == 20.00m && decoded.Rows[1].DirectedOutputId == -1 && decoded.Rows[1].ErrorCode == 5001,
                    "Sync transform mutates in-place and directs negative row to error output");
            }
            else
            {
                check(decoded.Rows.Count == 2 && (decimal)decoded.Rows[0][1]! == 10.00m && (decimal)decoded.Rows[1][1]! == 100.00m,
                    "Async transform emits expanded rows via OutputBuffer.AddRow()");
            }

            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPostExecute, []);
            check(SsisBatchCodec.ReadFrame(duplex.ClientEnd) is { Kind: ProxyMessageKind.Ack }, $"Transform(async={isAsync}) PostExecute Ack");
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Shutdown, []);
            check(await workerTask == 0, $"Transform(async={isAsync}) worker shut down cleanly");
        }

        // 3. VariaSourceComponent (streaming 10k-row batches) & 4. VariaDestinationComponent
        {
            using var duplex = new DuplexMemoryStream();
            var src = new SampleSourceComponent(totalRows: 12);
            var workerTask = ProxyWorkerHost.RunSourceOverStreamAsync(src, duplex.ServerEnd, []);
            var preReq = JsonSerializer.SerializeToUtf8Bytes(new
            {
                componentName = "SyntheticSource",
                outputColumns = schema,
                isAsynchronousOutput = true,
                batchSize = 5,
            });
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            _ = SsisBatchCodec.ReadFrame(duplex.ClientEnd);

            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.SourcePull, []);
            var totalReceived = 0;
            var batchCount = 0;
            while (true)
            {
                var batchFrame = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
                check(batchFrame is { Kind: ProxyMessageKind.BatchOutput }, "Source emits BatchOutput frames");
                var batch = SsisBatchCodec.DecodeBatch(batchFrame!.Value.Payload);
                totalReceived += batch.Rows.Count;
                if (batch.Rows.Count > 0) batchCount++;
                if (batch.EndOfRowset) break;
            }
            check(totalReceived == 12 && batchCount == 3, $"Source streamed 12 rows across 3 batches (got {totalReceived} rows / {batchCount} batches)");
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Shutdown, []);
            check(await workerTask == 0, "Source worker shut down cleanly");
        }
        {
            using var duplex = new DuplexMemoryStream();
            var dest = new SampleDestinationComponent();
            var workerTask = ProxyWorkerHost.RunDestinationOverStreamAsync(dest, duplex.ServerEnd, []);
            var preReq = JsonSerializer.SerializeToUtf8Bytes(new { componentName = "Sink", inputColumns = schema, batchSize = 10_000 });
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            _ = SsisBatchCodec.ReadFrame(duplex.ClientEnd);

            var r0 = new SsisRow(schema) { [0] = 7, [1] = 15.5m };
            var r1 = new SsisRow(schema) { [0] = 8, [1] = 24.5m };
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.BatchInput, SsisBatchCodec.EncodeBatch(schema, [r0, r1], endOfRowset: true));
            _ = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPostExecute, []);
            _ = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Shutdown, []);
            check(await workerTask == 0 && dest.RowCount == 2 && dest.TotalAmount == 40.0m, "Destination component consumed batch accurately");
        }
    }

    private static async Task CheckDebuggerWaitHostAndPipeNameResolutionAsync(Action<bool, string> check)
    {
        // DebuggerWaitHost emits structured JSON PID announcement and honors cancellation cleanly.
        using var sw = new StringWriter();
        using var cts = new CancellationTokenSource();
        cts.CancelAfter(120);
        try
        {
            await DebuggerWaitHost.WaitIfRequestedAsync([DebuggerWaitHost.WaitForDebuggerArg], statusWriter: sw, timeout: TimeSpan.FromSeconds(5), cancellationToken: cts.Token);
        }
        catch (OperationCanceledException)
        {
        }
        var line = sw.ToString().Trim();
        using var doc = JsonDocument.Parse(line);
        check(doc.RootElement.GetProperty("type").GetString() == "debuggerWait"
            && doc.RootElement.GetProperty("pid").GetInt32() == Environment.ProcessId,
            "DebuggerWaitHost reports structured JSON PID announcement");

        // ResolvePipeName reads from stdin when env var is unset (never CLI args).
        var saved = Environment.GetEnvironmentVariable(DebuggerWaitHost.PipeNameEnvVar);
        try
        {
            Environment.SetEnvironmentVariable(DebuggerWaitHost.PipeNameEnvVar, null);
            using var sr = new StringReader("varia-ssis-proxy-stdin-test\n");
            check(ProxyWorkerHost.ResolvePipeName(sr) == "varia-ssis-proxy-stdin-test", "ProxyWorkerHost.ResolvePipeName falls back cleanly to stdin");
        }
        finally
        {
            Environment.SetEnvironmentVariable(DebuggerWaitHost.PipeNameEnvVar, saved);
        }
    }

    private static void CheckTierBProjectStagerAndSharedLibHardening(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-tierb-stager-" + Guid.NewGuid().ToString("N"));
        try
        {
            var defaultTfm = TierBProjectStager.DefaultWorkerTargetFramework;
            check(defaultTfm == "net11.0", $"TierBProjectStager.DefaultWorkerTargetFramework reads AssemblyMetadata VariaScriptSdkTfm ('{defaultTfm}')");
            check(SdkRefsProvider.DefaultSdkTargetFramework == defaultTfm,
                $"SdkRefsProvider.DefaultSdkTargetFramework matches TierBProjectStager ('{SdkRefsProvider.DefaultSdkTargetFramework}')");

            var solRoot = Path.Combine(tempRoot, "sol");
            var sdkDir = Path.Combine(tempRoot, "sdk");
            var stageRoot = Path.Combine(tempRoot, "stage");
            var scriptDir = Path.Combine(solRoot, "scripts", "PkgA", "TransformNet11");
            var sharedDir = Path.Combine(solRoot, "shared", "DomainRules");
            Directory.CreateDirectory(scriptDir);
            Directory.CreateDirectory(sharedDir);
            Directory.CreateDirectory(sdkDir);

            // Seed fake bundled SDK assets in sdkDir.
            File.WriteAllBytes(Path.Combine(sdkDir, TierBProjectStager.SdkPackageFileName), Encoding.UTF8.GetBytes("PK\x03\x04dummy-nupkg"));
            File.WriteAllBytes(Path.Combine(sdkDir, TierBProjectStager.ProxyShimFileName), Encoding.UTF8.GetBytes("MZdummy-shim"));

            File.WriteAllText(Path.Combine(sharedDir, "DomainRules.csproj"), $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup><TargetFramework>{defaultTfm}</TargetFramework></PropertyGroup>
                  <Target Name="EvilBeforeBuild" BeforeTargets="Build"><Exec Command="whoami" /></Target>
                  <Import Project="evil.targets" />
                </Project>
                """);
            File.WriteAllText(Path.Combine(sharedDir, "Rules.cs"), "namespace DomainRules; public static class Rules { public static decimal Tax(decimal a) => a * 0.1m; }\n");

            // Omit TargetFramework in varia.script.json so TierBProjectStager defaults automatically to VariaScriptSdkTfm (net11.0).
            var manifest = new SsisScriptManifest
            {
                Kind = "scriptComponent",
                VstaProjectName = "SC_TransformNet11",
                Tier = "tierB",
                ProxyDeliveryMode = "proxyPath",
                BatchSize = 10_000,
            };
            manifest.SharedLibraries.Add(new ScriptSharedLibraryRef("shared/DomainRules/DomainRules.csproj"));
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest));
            File.WriteAllText(Path.Combine(scriptDir, "ScriptMain.cs"), """
                using Varia.Ssis.ScriptSdk;
                using DomainRules;
                public sealed class UserTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        row["Tax"] = Rules.Tax(row.GetDecimal("Amount"));
                    }
                }
                """);

            var staged = TierBProjectStager.Stage(new TierBStagingRequest(
                SolutionRoot: solRoot,
                StagingRoot: stageRoot,
                SourcePath: "scripts/PkgA/TransformNet11",
                TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                BundledSdkDir: sdkDir));

            check(File.Exists(staged.WorkerProjectFilePath), "TierBProjectStager emits worker .csproj");
            check(File.Exists(staged.ShimProjectFilePath), "TierBProjectStager emits thin net472 shim glue .csproj");
            check(File.Exists(staged.NuGetConfigPath), "TierBProjectStager emits explicit offline NuGet.config");
            check(staged.WorkerTargetFramework == defaultTfm, $"TierBProjectStager defaults worker TFM to {defaultTfm}");
            check(staged.DeliveryMode == "proxyPath" && staged.BatchSize == 10_000, "TierBProjectStager preserves delivery mode and 10k batch size");
            check(staged.SharedLibraries.Count == 1 && staged.SharedLibraries[0].TargetFramework == defaultTfm, $"TierBProjectStager stages {defaultTfm} shared C# library");
            check(staged.Warnings.Any(w => w.Contains("<Target>") && w.Contains("<Import>")), "TierBProjectStager strips & warns on malicious MSBuild <Target>/<Import>");

            var workerProj = File.ReadAllText(staged.WorkerProjectFilePath);
            check(workerProj.Contains($"<TargetFramework>{defaultTfm}</TargetFramework>")
                && workerProj.Contains("Include=\"Varia.Ssis.ScriptSdk\"")
                && workerProj.Contains("<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>")
                && workerProj.Contains("<RunAnalyzers>false</RunAnalyzers>"),
                $"Staged Tier B worker .csproj targets {defaultTfm}, references Varia.Ssis.ScriptSdk, and enforces MSBuild hardening");

            // Explicit modern TFM overrides (net10.0, net12.0) are accepted; EOL net8.0 and MSBuild expressions are refused.
            var futureStaged = TierBProjectStager.Stage(new TierBStagingRequest(
                SolutionRoot: solRoot,
                StagingRoot: stageRoot,
                SourcePath: "scripts/PkgA/TransformNet11",
                TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                BundledSdkDir: sdkDir,
                TargetFramework: "net12.0"));
            check(futureStaged.WorkerTargetFramework == "net12.0"
                && File.ReadAllText(futureStaged.WorkerProjectFilePath).Contains("<TargetFramework>net12.0</TargetFramework>"),
                "TierBProjectStager accepts explicit future modern TFM override (net12.0)");

            foreach (var badTfm in new[] { "net8.0", "net472", "$(EvilTfm)", "net11.0;net472" })
            {
                var rejected = false;
                try
                {
                    _ = TierBProjectStager.Stage(new TierBStagingRequest(
                        SolutionRoot: solRoot,
                        StagingRoot: stageRoot,
                        SourcePath: "scripts/PkgA/TransformNet11",
                        TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                        BundledSdkDir: sdkDir,
                        TargetFramework: badTfm));
                }
                catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.ScriptUnsupportedTfm)
                {
                    rejected = true;
                }
                check(rejected, $"TierBProjectStager rejects unsupported/injected TFM '{badTfm}' with SSIS_SCRIPT_UNSUPPORTED_TFM");
            }

            // Explicit shared-library preferred TFM higher than workerTfm (e.g. net12.0 shared lib on net11.0 worker) is rejected.
            var higherLibDir = Path.Combine(solRoot, "shared", "FutureRules");
            var higherScriptDir = Path.Combine(solRoot, "scripts", "PkgA", "HigherLibScript");
            Directory.CreateDirectory(higherLibDir);
            Directory.CreateDirectory(higherScriptDir);
            File.WriteAllText(Path.Combine(higherLibDir, "FutureRules.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net12.0</TargetFramework></PropertyGroup></Project>");
            File.WriteAllText(Path.Combine(higherLibDir, "Future.cs"), "namespace FutureRules; public static class Future {}\n");
            var higherManifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_HigherLib",
                Tier = "tierB",
                TargetFramework = defaultTfm,
            };
            higherManifest.SharedLibraries.Add(new ScriptSharedLibraryRef("shared/FutureRules/FutureRules.csproj", "net12.0"));
            File.WriteAllText(Path.Combine(higherScriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(higherManifest));
            File.WriteAllText(Path.Combine(higherScriptDir, "ScriptMain.cs"), "using Varia.Ssis.ScriptSdk;\npublic sealed class T : VariaScriptTask { public override ScriptTaskResult Execute(SsisTaskContext c) => ScriptTaskResult.Success; }\n");
            var rejectedHigherShared = false;
            try
            {
                _ = TierBProjectStager.Stage(new TierBStagingRequest(
                    SolutionRoot: solRoot,
                    StagingRoot: stageRoot,
                    SourcePath: "scripts/PkgA/HigherLibScript",
                    TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                    BundledSdkDir: sdkDir));
            }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.ScriptUnsupportedTfm)
            {
                rejectedHigherShared = true;
            }
            check(rejectedHigherShared, "TierBProjectStager rejects explicit shared-library preferred TFM higher than workerTfm (net12.0 > net11.0)");

            var nugetConfigText = File.ReadAllText(staged.NuGetConfigPath);
            var stagedVersionedNupkg = Path.Combine(staged.StagingDir, "sdk-feed", $"{TierBProjectStager.SdkPackageId}.{TierBProjectStager.SdkPackageVersion}.nupkg");
            check(File.Exists(stagedVersionedNupkg),
                "TierBProjectStager materializes versioned sdk-feed/Varia.Ssis.ScriptSdk.1.0.0.nupkg for offline NuGet restore");
            check(nugetConfigText.Contains("sdk-feed", StringComparison.OrdinalIgnoreCase),
                "Staged NuGet.config points first to staged sdk-feed/");

            var shimGlue = File.ReadAllText(Path.Combine(Path.GetDirectoryName(staged.ShimProjectFilePath)!, "src", "ComponentProxy.g.cs"));
            check(!shimGlue.Contains("cm.CreationName", StringComparison.Ordinal)
                && shimGlue.Contains("cm.ConnectionString", StringComparison.Ordinal),
                "The Script Component proxy uses only connection properties exposed by IDTSConnectionManager100");
            var shimCsproj = File.ReadAllText(staged.ShimProjectFilePath);
            check(shimGlue.Contains("ResolveFromProxyPath(proxyDirectory, WorkerAssemblyFileName, VariaWorkerDigest.Sha256)")
                && shimCsproj.Contains("SC_TransformNet11.Worker.dll"),
                "Tier B Script Component verifies the deployed DLL against its compiled worker SHA-256 before launch");
            var shimBootstrapper = Path.Combine(Path.GetDirectoryName(staged.ShimProjectFilePath)!, "src", "VariaAssemblyResolveBootstrapper.g.cs");
            check(shimGlue.Contains("ProxyProcessHost.StartAndConnect")
                && shimGlue.Contains("ShimMessageKind.ComponentPreExecute")
                && shimGlue.Contains("ProxyBatchCodec.PumpBatches")
                && shimGlue.Contains("ProxyBatchCodec.PumpSynchronousBatches")
                && shimGlue.Contains("ProxyBatchCodec.PullSourceBatches")
                && shimGlue.Contains("[SSISScriptComponentEntryPointAttribute]")
                && shimGlue.Contains("public class ScriptMain : ScriptComponent")
                && shimGlue.Contains("ShimMessageKind.ComponentPostExecute")
                && shimGlue.Contains("BatchSize = 10000"),
                "Generated ComponentProxy.g.cs emits real SSIS ScriptComponent entry point, pumps 10k-row sync/async/source batches, and calls ComponentPostExecute before Shutdown");
            check(shimGlue.Contains("IsDeclaredReadWrite(")
                && shimGlue.Contains("CoerceComVariableValue(")
                && shimGlue.Contains("ReadWriteVariables != null && ReadWriteVariables.Contains(name)")
                && shimGlue.Contains("if (!target.ReadOnly)")
                && shimGlue.Contains("rawLen > (uint)ProxyBatchCodec.MaxFramePayloadBytes")
                && shimGlue.Contains("try { _host.Dispose(); }")
                && shimGlue.Contains("try { _bridge.Dispose(); }"),
                "Generated ComponentProxy.g.cs enforces ReadWrite-only writes, COM VarEnum coercion, ReadWriteVariables read path, BLOB bounds, and deterministic worker disposal");
            check(File.Exists(shimBootstrapper)
                && shimCsproj.Contains("VariaAssemblyResolveBootstrapper.g.cs")
                && shimCsproj.Contains("Varia.EmbeddedDeps.Varia.Ssis.ScriptProxyShim.dll")
                && !shimCsproj.Contains("VARIA_LOCAL_WORKER"),
                "Tier B shim .csproj embeds Varia.Ssis.ScriptProxyShim.dll via AssemblyResolve bootstrapper (zero GAC installs)");

            var entryPointCode = File.ReadAllText(Path.Combine(Path.GetDirectoryName(staged.WorkerProjectFilePath)!, "src", "ProxyEntryPoint.g.cs"));
            check(entryPointCode.Contains("ProxyWorkerHost.RunSourceAsync") && entryPointCode.Contains("ProxyWorkerHost.RunDestinationAsync"),
                "Generated ProxyEntryPoint.g.cs routes Source and Destination components through watchdog-guarded ProxyWorkerHost helpers");

            var stagedSharedProj = File.ReadAllText(staged.SharedLibraries[0].StagedProjectPath);
            check(!stagedSharedProj.Contains("EvilBeforeBuild") && !stagedSharedProj.Contains("evil.targets"),
                "Staged shared library .csproj contains zero user MSBuild targets/imports");
            check(stagedSharedProj.Contains("<PathMap>") && stagedSharedProj.Contains("<EnableSourceControlManagerQueries>false"),
                "Tier B shared libraries bundled with a worker also exclude staging paths and Git metadata");

            // Self-Contained (win-x64) Tier B staging: emits win-x64 + SelfContained + PublishSingleFile + IncludeNativeLibrariesForSelfExtract
            // while preserving MSBuild hardening, and generates .exe direct-launch shim glue.
            var selfContainedScriptDir = Path.Combine(solRoot, "scripts", "PkgA", "SelfContainedTask");
            Directory.CreateDirectory(selfContainedScriptDir);
            var scManifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_SelfContainedTask",
                Tier = "tierB",
                TargetFramework = defaultTfm,
                ProxyDeliveryMode = "verifiedCache",
                RuntimeDeployment = "selfContained",
            };
            var scManifestJson = SsisScriptManifestSerializer.Write(scManifest);
            var parsedScManifest = SsisScriptManifestSerializer.Parse(scManifestJson);
            check(parsedScManifest.RuntimeDeployment == "selfContained"
                && SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(parsedScManifest.RuntimeDeployment) == RuntimeDeploymentMode.SelfContained,
                "SsisScriptManifestSerializer round-trips runtimeDeployment='selfContained'");

            var invalidRuntimeRejected = false;
            try
            {
                _ = SsisScriptManifestSerializer.Parse(scManifestJson.Replace("\"selfContained\"", "\"nativeAot\""));
            }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.ScriptFormatError)
            {
                invalidRuntimeRejected = true;
            }
            check(invalidRuntimeRejected, "SsisScriptManifestSerializer rejects unsupported runtimeDeployment values");

            File.WriteAllText(Path.Combine(selfContainedScriptDir, SsisScriptManifest.FileName), scManifestJson);
            File.WriteAllText(Path.Combine(selfContainedScriptDir, "ScriptMain.cs"), """
                using Varia.Ssis.ScriptSdk;
                public sealed class ScTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context) => ScriptTaskResult.Success;
                }
                """);

            var scStaged = TierBProjectStager.Stage(new TierBStagingRequest(
                SolutionRoot: solRoot,
                StagingRoot: stageRoot,
                SourcePath: "scripts/PkgA/SelfContainedTask",
                TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                BundledSdkDir: sdkDir));
            check(scStaged.RuntimeDeployment == RuntimeDeploymentMode.SelfContained,
                "TierBProjectStager reads runtimeDeployment='selfContained' from varia.script.json");

            var scWorkerCsproj = File.ReadAllText(scStaged.WorkerProjectFilePath);
            var scWorkerXml = System.Xml.Linq.XDocument.Parse(scWorkerCsproj);
            var scOutputPath = scWorkerXml.Descendants().FirstOrDefault(e => e.Name.LocalName == "OutputPath")?.Value?.Trim();
            var scPublishDir = scWorkerXml.Descendants().FirstOrDefault(e => e.Name.LocalName == "PublishDir")?.Value?.Trim();
            check(scWorkerCsproj.Contains("<RuntimeIdentifier>win-x64</RuntimeIdentifier>")
                && scWorkerCsproj.Contains("<SelfContained>true</SelfContained>")
                && scWorkerCsproj.Contains("<PublishSingleFile>true</PublishSingleFile>")
                && scWorkerCsproj.Contains("<IncludeNativeLibrariesForSelfExtract>true</IncludeNativeLibrariesForSelfExtract>")
                && !string.IsNullOrWhiteSpace(scOutputPath)
                && !string.IsNullOrWhiteSpace(scPublishDir)
                && !string.Equals(scOutputPath, scPublishDir, StringComparison.OrdinalIgnoreCase)
                && scOutputPath!.Contains("out-worker-build", StringComparison.OrdinalIgnoreCase)
                && scPublishDir!.Contains("out-worker", StringComparison.OrdinalIgnoreCase)
                && !scPublishDir.Contains("out-worker-build", StringComparison.OrdinalIgnoreCase)
                && scWorkerCsproj.Contains("<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>")
                && scWorkerCsproj.Contains("<ImportDirectoryBuildTargets>false</ImportDirectoryBuildTargets>")
                && scWorkerCsproj.Contains("<ImportDirectoryPackagesProps>false</ImportDirectoryPackagesProps>")
                && scWorkerCsproj.Contains("<RunAnalyzers>false</RunAnalyzers>"),
                "Self-Contained Tier B worker .csproj emits win-x64 single-file publish props with distinct OutputPath != PublishDir while preserving all MSBuild hardening flags");

            var scTaskGlue = File.ReadAllText(Path.Combine(Path.GetDirectoryName(scStaged.ShimProjectFilePath)!, "src", "ScriptMain.g.cs"));
            var scShimXml = System.Xml.Linq.XDocument.Load(scStaged.ShimProjectFilePath);
            var hashTarget = scShimXml.Descendants("GetFileHash").SingleOrDefault()?.Parent;
            var scWorkerFile = (string?)hashTarget?.Element("GetFileHash")?.Attribute("Files");
            check(scTaskGlue.Contains("ResolveFromProxyPath(proxyDir, WorkerAssemblyFileName, VariaWorkerDigest.Sha256)")
                && (string?)hashTarget?.Attribute("BeforeTargets") == "CoreCompile"
                && (string?)hashTarget?.Descendants("Compile").SingleOrDefault()?.Attribute("Include") == "src/VariaWorkerDigest.g.cs"
                && scWorkerFile == Path.GetRelativePath(Path.GetDirectoryName(scStaged.ShimProjectFilePath)!,
                    Path.Combine(scStaged.WorkerOutputDir, "ST_SelfContainedTask.Worker.exe")),
                "Tier B Script Task verifies the deployed EXE against the final single-file publish output");
            check(scTaskGlue.Contains("WorkerAssemblyFileName = \"ST_SelfContainedTask.Worker.exe\"")
                && scTaskGlue.Contains("SelfContainedWorker = true")
                && scTaskGlue.Contains("IsSelfContained = SelfContainedWorker")
                && scTaskGlue.Contains("[SSISScriptTaskEntryPointAttribute]")
                && scTaskGlue.Contains("public partial class ScriptMain : VSTARTScriptObjectModelBase")
                && scTaskGlue.Contains("Dts.TaskResult")
                && scTaskGlue.Contains("ProxyJsonCodec.EncodeTaskExecuteRequest")
                && scTaskGlue.Contains("ProxyJsonCodec.DecodeTaskResult"),
                "Self-Contained Script Task glue emits real SSIS VSTARTScriptObjectModelBase entry point targeting .Worker.exe with variable/event marshaling");

            var scCompStaged = TierBProjectStager.Stage(new TierBStagingRequest(
                SolutionRoot: solRoot,
                StagingRoot: stageRoot,
                SourcePath: "scripts/PkgA/TransformNet11",
                TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                BundledSdkDir: sdkDir,
                RuntimeDeployment: RuntimeDeploymentMode.SelfContained));
            var scCompGlue = File.ReadAllText(Path.Combine(Path.GetDirectoryName(scCompStaged.ShimProjectFilePath)!, "src", "ComponentProxy.g.cs"));
            check(scCompStaged.RuntimeDeployment == RuntimeDeploymentMode.SelfContained
                && scCompGlue.Contains("WorkerAssemblyFileName = \"SC_TransformNet11.Worker.exe\"")
                && scCompGlue.Contains("SelfContainedWorker = true")
                && scCompGlue.Contains("IsSelfContained = SelfContainedWorker"),
                "Self-Contained Script Component glue targets .Worker.exe with IsSelfContained=true");

            // InspectBuildOutput verifies valid PE executable .exe for SelfContained mode and rejects DLLs/corrupt payloads.
            var scOutDir = Path.Combine(stageRoot, "sc-inspect-out");
            Directory.CreateDirectory(scOutDir);
            var hostExe = Environment.ProcessPath;
            if (!string.IsNullOrWhiteSpace(hostExe) && File.Exists(hostExe) && hostExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                var fakeWorkerExe = Path.Combine(scOutDir, "ST_SelfContainedTask.Worker.exe");
                File.Copy(hostExe, fakeWorkerExe, overwrite: true);
                var inspectedExe = TierBProjectStager.InspectBuildOutput(scOutDir, "ST_SelfContainedTask", null, RuntimeDeploymentMode.SelfContained);
                check(inspectedExe.WorkerAssemblyPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                    && inspectedExe.WorkerSha256Hex.Length == 64
                    && inspectedExe.WorkerAssemblyBytes.Length > 0,
                    "TierBProjectStager.InspectBuildOutput verifies self-contained PE .exe and computes SHA-256");

                // Passing a managed .dll renamed to .exe must be rejected by VerifyExecutablePeHeader (IsDll == true).
                var dllBytes = File.ReadAllBytes(typeof(VariaScriptTask).Assembly.Location);
                File.WriteAllBytes(fakeWorkerExe, dllBytes);
                var rejectedDllAsExe = false;
                try
                {
                    _ = TierBProjectStager.InspectBuildOutput(scOutDir, "ST_SelfContainedTask", null, RuntimeDeploymentMode.SelfContained);
                }
                catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.ScriptFormatError)
                {
                    rejectedDllAsExe = true;
                }
                check(rejectedDllAsExe, "TierBProjectStager.InspectBuildOutput rejects a DLL-flagged PE when expecting a self-contained .exe");
            }

            // Refuse out-of-root shared library path traversal via SsisPathGuard.
            var evilManifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_Evil",
                Tier = "tierB",
            };
            evilManifest.SharedLibraries.Add(new ScriptSharedLibraryRef("../../outside/Evil.csproj"));
            var threwTraversal = false;
            try { _ = SsisScriptManifestSerializer.Write(evilManifest); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation) { threwTraversal = true; }
            check(threwTraversal, "Tier B manifest refuses out-of-root shared library path traversal");
        }
        finally
        {
            if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true);
        }
    }

    private static async Task CheckRoslynSdkRefsProviderFromDllAndNupkgAsync(Action<bool, string> check)
    {
        var sdkTfm = SdkRefsProvider.DefaultSdkTargetFramework;
        var sdkDllPath = typeof(VariaScriptTask).Assembly.Location;
        var sdkDir = Path.GetDirectoryName(sdkDllPath)!;

        // 1. Resolve from loose DLL + XML doc file.
        using (var engine = new ScriptLangWorkspaceEngine(new CompositeScriptReferenceProvider(
            new DefaultScriptReferenceProvider(),
            new SdkRefsProvider(sdkDir)), defaultOperationTimeout: ScriptLangTestLimits.ColdCompile))
        {
            var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                SessionId: "tierb-dll",
                ProjectName: "TierBScript",
                TargetFramework: sdkTfm,
                Tier: "tierB",
                TargetServerVersion: "SQLServer2022",
                Files:
                [
                    new ScriptLangFileInput("ScriptMain.cs", """
                        using Varia.Ssis.ScriptSdk;

                        public sealed class PartnerTransform : VariaTransformComponent<SsisRow>
                        {
                            public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                            {
                                var id = row.GetInt32("Id");
                                if (id < 0) { row.DirectRowToError(1001, 0); return; }
                                var emitted = outputBuffer?.AddRow();
                                if (emitted is not null) emitted["Id"] = id;
                            }
                        }
                        """, false),
                ],
                SharedLibraries: null,
                AllowlistedReferencePaths: null));

            check(opened.ReferenceNames.Contains("Varia.Ssis.ScriptSdk.dll", StringComparer.OrdinalIgnoreCase),
                "SdkRefsProvider resolves Varia.Ssis.ScriptSdk.dll for Tier B sessions");

            var diag = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest("tierb-dll"));
            check(diag.Items.All(d => d.Severity != "error"),
                $"Tier B VariaTransformComponent compiles with 0 Roslyn errors (got {string.Join("; ", diag.Items.Select(i => i.Id + ":" + i.Message))})");

            var hover = await engine.HoverAsync(new ScriptLangPositionRequest("tierb-dll", "primary", "ScriptMain.cs", 3, 45));
            check(hover.Found && hover.Signature is not null && hover.Signature.Contains("VariaTransformComponent"),
                $"Roslyn hover resolves VariaTransformComponent signature ({hover.Signature})");
            check(!string.IsNullOrWhiteSpace(hover.Documentation),
                "Roslyn hover includes XML documentation summary from Varia.Ssis.ScriptSdk.xml");
        }

        // 2. Resolve from bundled offline .nupkg (matching packaged resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg).
        var tempNupkgDir = Path.Combine(Path.GetTempPath(), "varia-sdk-nupkg-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(tempNupkgDir);
            var nupkgPath = Path.Combine(tempNupkgDir, SdkRefsProvider.SdkNupkgFileName);
            using (var zip = ZipFile.Open(nupkgPath, ZipArchiveMode.Create))
            {
                zip.CreateEntryFromFile(sdkDllPath, SdkRefsProvider.GetNupkgLibEntry(sdkTfm));
                var xmlPath = Path.Combine(sdkDir, SdkRefsProvider.SdkXmlDocFileName);
                if (File.Exists(xmlPath))
                {
                    zip.CreateEntryFromFile(xmlPath, SdkRefsProvider.GetNupkgXmlEntry(sdkTfm));
                }
            }

            using var engine = new ScriptLangWorkspaceEngine(new CompositeScriptReferenceProvider(
                new DefaultScriptReferenceProvider(),
                new SdkRefsProvider(tempNupkgDir)), defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

            var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                SessionId: "tierb-nupkg",
                ProjectName: "TierBTask",
                TargetFramework: sdkTfm,
                Tier: "tierB",
                TargetServerVersion: "SQLServer2022",
                Files:
                [
                    new ScriptLangFileInput("ScriptMain.cs", """
                        using Varia.Ssis.ScriptSdk;

                        public sealed class PartnerTask : VariaScriptTask
                        {
                            public override ScriptTaskResult Execute(SsisTaskContext context)
                            {
                                context.Events.FireInformation(0, "PartnerTask", "Running on .NET 11");
                                return ScriptTaskResult.Success;
                            }
                        }
                        """, false),
                ],
                SharedLibraries: null,
                AllowlistedReferencePaths: null));

            check(opened.ReferenceNames.Contains("Varia.Ssis.ScriptSdk.dll", StringComparer.OrdinalIgnoreCase),
                "SdkRefsProvider resolves Varia.Ssis.ScriptSdk.dll in-memory directly from bundled .nupkg");

            var diag = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest("tierb-nupkg"));
            check(diag.Items.All(d => d.Severity != "error"),
                $"Tier B VariaScriptTask compiles with 0 Roslyn errors from .nupkg");

            var hover = await engine.HoverAsync(new ScriptLangPositionRequest("tierb-nupkg", "primary", "ScriptMain.cs", 3, 38));
            check(hover.Found && hover.Signature is not null && hover.Signature.Contains("VariaScriptTask"),
                "Roslyn hover resolves VariaScriptTask from .nupkg");
            check(!string.IsNullOrWhiteSpace(hover.Documentation),
                "Roslyn hover extracts XML docs in-memory from bundled .nupkg");

            // 2b. Dynamic fallback discovers highest numeric net* TFM (net12.0 over net9.0) when active TFM isn't present.
            var fallbackDir = Path.Combine(tempNupkgDir, "fallback");
            Directory.CreateDirectory(fallbackDir);
            var fallbackNupkgPath = Path.Combine(fallbackDir, SdkRefsProvider.SdkNupkgFileName);
            using (var zip = ZipFile.Open(fallbackNupkgPath, ZipArchiveMode.Create))
            {
                // Intentionally place corrupt bytes in lib/net9.0 and valid DLL in lib/net12.0 so lexicographical sorting would fail!
                var lowerEntry = zip.CreateEntry("lib/net9.0/Varia.Ssis.ScriptSdk.dll");
                using (var s = lowerEntry.Open()) s.Write(Encoding.UTF8.GetBytes("NOT-A-VALID-PE"));
                zip.CreateEntryFromFile(sdkDllPath, "lib/net12.0/Varia.Ssis.ScriptSdk.dll");
                var xmlPath = Path.Combine(sdkDir, SdkRefsProvider.SdkXmlDocFileName);
                if (File.Exists(xmlPath))
                {
                    zip.CreateEntryFromFile(xmlPath, "lib/net12.0/Varia.Ssis.ScriptSdk.xml");
                }
            }
            using (var fallbackEngine = new ScriptLangWorkspaceEngine(new CompositeScriptReferenceProvider(
                new DefaultScriptReferenceProvider(),
                new SdkRefsProvider(fallbackDir)), defaultOperationTimeout: ScriptLangTestLimits.ColdCompile))
            {
                var fbOpened = await fallbackEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    SessionId: "tierb-fallback",
                    ProjectName: "TierBFallback",
                    TargetFramework: sdkTfm,
                    Tier: "tierB",
                    TargetServerVersion: "SQLServer2022",
                    Files: [new ScriptLangFileInput("ScriptMain.cs", "using Varia.Ssis.ScriptSdk;\npublic sealed class FbTask : VariaScriptTask { public override ScriptTaskResult Execute(SsisTaskContext c) => ScriptTaskResult.Success; }", false)],
                    SharedLibraries: null,
                    AllowlistedReferencePaths: null));
                var fbDiag = await fallbackEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest("tierb-fallback"));
                check(fbOpened.ReferenceNames.Contains("Varia.Ssis.ScriptSdk.dll", StringComparer.OrdinalIgnoreCase)
                    && fbDiag.Items.All(d => d.Severity != "error"),
                    "SdkRefsProvider dynamically picks highest numeric net* TFM (net12.0 over net9.0) from .nupkg");
            }

            // 2c. Multi-TFM .nupkg containing both DefaultSdkTargetFramework (net11.0) and an explicit requested TFM (net12.0):
            //     explicit request.TargetFramework wins over DefaultSdkTargetFramework!
            var multiTfmDir = Path.Combine(tempNupkgDir, "multi-tfm");
            Directory.CreateDirectory(multiTfmDir);
            var multiNupkgPath = Path.Combine(multiTfmDir, SdkRefsProvider.SdkNupkgFileName);
            using (var zip = ZipFile.Open(multiNupkgPath, ZipArchiveMode.Create))
            {
                // Place non-PE sentinel in DefaultSdkTargetFramework and real SDK DLL in lib/net12.0 so DefaultSdkTargetFramework would fail to compile!
                var defaultEntry = zip.CreateEntry(SdkRefsProvider.GetNupkgLibEntry(sdkTfm));
                using (var s = defaultEntry.Open()) s.Write(Encoding.UTF8.GetBytes("WRONG-TFM-ENTRY"));
                zip.CreateEntryFromFile(sdkDllPath, "lib/net12.0/Varia.Ssis.ScriptSdk.dll");
                var xmlPath = Path.Combine(sdkDir, SdkRefsProvider.SdkXmlDocFileName);
                if (File.Exists(xmlPath))
                {
                    zip.CreateEntryFromFile(xmlPath, "lib/net12.0/Varia.Ssis.ScriptSdk.xml");
                }
            }
            using (var multiEngine = new ScriptLangWorkspaceEngine(new CompositeScriptReferenceProvider(
                new DefaultScriptReferenceProvider(),
                new SdkRefsProvider(multiTfmDir)), defaultOperationTimeout: ScriptLangTestLimits.ColdCompile))
            {
                var mtOpened = await multiEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    SessionId: "tierb-multi-tfm",
                    ProjectName: "TierBMultiTfm",
                    TargetFramework: "net12.0",
                    Tier: "tierB",
                    TargetServerVersion: "SQLServer2022",
                    Files: [new ScriptLangFileInput("ScriptMain.cs", "using Varia.Ssis.ScriptSdk;\npublic sealed class MtTask : VariaScriptTask { public override ScriptTaskResult Execute(SsisTaskContext c) => ScriptTaskResult.Success; }", false)],
                    SharedLibraries: null,
                    AllowlistedReferencePaths: null));
                var mtDiag = await multiEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest("tierb-multi-tfm"));
                check(mtOpened.ReferenceNames.Contains("Varia.Ssis.ScriptSdk.dll", StringComparer.OrdinalIgnoreCase)
                    && mtDiag.Items.All(d => d.Severity != "error"),
                    "SdkRefsProvider prefers explicit request.TargetFramework (net12.0) over DefaultSdkTargetFramework in multi-TFM .nupkg");
            }

            // 3. Oversized zip entry in .nupkg must be refused with InvalidDataException (bounded zip read guard).
            var bombDir = Path.Combine(tempNupkgDir, "bomb");
            Directory.CreateDirectory(bombDir);
            var bombNupkgPath = Path.Combine(bombDir, SdkRefsProvider.SdkNupkgFileName);
            using (var zip = ZipFile.Open(bombNupkgPath, ZipArchiveMode.Create))
            {
                zip.CreateEntryFromFile(sdkDllPath, SdkRefsProvider.GetNupkgLibEntry(sdkTfm));
                var xmlEntry = zip.CreateEntry(SdkRefsProvider.GetNupkgXmlEntry(sdkTfm), CompressionLevel.SmallestSize);
                using var s = xmlEntry.Open();
                var chunk = new byte[64 * 1024];
                Array.Fill(chunk, (byte)' ');
                for (var i = 0; i < 66; i++) // > 4 MiB uncompressed
                {
                    s.Write(chunk, 0, chunk.Length);
                }
            }

            var bombProvider = new SdkRefsProvider(bombDir);
            var threwOversized = false;
            try
            {
                _ = bombProvider.ResolveReferences(new ScriptReferenceRequest(
                    TargetFramework: sdkTfm,
                    Tier: "tierB",
                    TargetServerVersion: "SQLServer2022",
                    AllowlistedReferencePaths: []));
            }
            catch (InvalidDataException)
            {
                threwOversized = true;
            }
            check(threwOversized, "SdkRefsProvider enforces bounded zip extraction limits on .nupkg XML docs");
        }
        finally
        {
            if (Directory.Exists(tempNupkgDir)) Directory.Delete(tempNupkgDir, recursive: true);
        }
    }

    private static async Task CheckWorkerExceptionsAndEventDrainingAsync(Action<bool, string> check)
    {
        var schema = new List<SsisColumnSchema>
        {
            new(0, "Id", 1, SsisDataType.DT_I4),
        };

        // 1. Transform throwing in PreExecute, ProcessBatch, and PostExecute returns Error frames without crashing worker.
        using (var duplex = new DuplexMemoryStream())
        {
            var component = new FaultingTransformComponent();
            var workerTask = ProxyWorkerHost.RunTransformOverStreamAsync(component, duplex.ServerEnd, []);

            // PreExecute throws -> Error frame, worker remains alive.
            component.ThrowInPre = true;
            var preReq = JsonSerializer.SerializeToUtf8Bytes(new { componentName = "FaultTransform", inputColumns = schema, outputColumns = schema });
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            var preErr = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            check(preErr.Kind == ProxyMessageKind.Error && Encoding.UTF8.GetString(preErr.Payload).Contains("pre-boom"),
                "Transform PreExecute exception returns Error frame without crashing worker");

            // PreExecute succeeds and emits 1 event -> drained after Ack.
            component.ThrowInPre = false;
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            var preAck = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            using (var preDoc = JsonDocument.Parse(preAck.Payload))
            {
                var preEvents = preDoc.RootElement.GetProperty("events");
                check(preAck.Kind == ProxyMessageKind.Ack && preEvents.GetArrayLength() == 1
                    && preEvents[0].GetProperty("description").GetString() == "pre-event",
                    "Transform PreExecute Ack emits its event cleanly");
            }

            // ProcessBatch throws -> Error frame, worker remains alive.
            component.ThrowInBatch = true;
            var row = new SsisRow(schema);
            row[0] = 1;
            var batchPayload = SsisBatchCodec.EncodeBatch(schema, [row], endOfRowset: true);
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.BatchInput, batchPayload);
            var batchErr = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            check(batchErr.Kind == ProxyMessageKind.Error && Encoding.UTF8.GetString(batchErr.Payload).Contains("batch-boom"),
                "Transform ProcessBatch exception returns Error frame without crashing worker");

            // PostExecute emits 1 event -> ONLY PostExecute event returned (PreExecute event was drained!).
            component.ThrowInPost = false;
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPostExecute, Array.Empty<byte>());
            var postAck = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            using (var postDoc = JsonDocument.Parse(postAck.Payload))
            {
                var postEvents = postDoc.RootElement.GetProperty("events");
                check(postAck.Kind == ProxyMessageKind.Ack && postEvents.GetArrayLength() == 1
                    && postEvents[0].GetProperty("description").GetString() == "post-event",
                    "Transform PostExecute Ack does not duplicate drained PreExecute events");
            }

            // PostExecute throwing -> Error frame, worker shuts down cleanly.
            component.ThrowInPost = true;
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPostExecute, Array.Empty<byte>());
            var postErr = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            check(postErr.Kind == ProxyMessageKind.Error && Encoding.UTF8.GetString(postErr.Payload).Contains("post-boom"),
                "Transform PostExecute exception returns Error frame without crashing worker");

            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.Shutdown, Array.Empty<byte>());
            check(await workerTask == 0, "Transform worker exits cleanly after caught user exceptions");
        }

        // 2. Source throwing in CreateNewOutputRows returns Error frame without crashing worker.
        using (var duplex = new DuplexMemoryStream())
        {
            var source = new FaultingSourceComponent();
            var workerTask = ProxyWorkerHost.RunSourceOverStreamAsync(source, duplex.ServerEnd, []);

            var preReq = JsonSerializer.SerializeToUtf8Bytes(new { componentName = "FaultSource", outputColumns = schema });
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            _ = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;

            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.SourcePull, Array.Empty<byte>());
            var pullErr = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            check(pullErr.Kind == ProxyMessageKind.Error && Encoding.UTF8.GetString(pullErr.Payload).Contains("source-boom"),
                "Source CreateNewOutputRows exception returns Error frame without crashing worker");

            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.Shutdown, Array.Empty<byte>());
            check(await workerTask == 0, "Source worker exits cleanly after caught user exception");
        }

        // 3. Destination throwing in ProcessBatch returns Error frame without crashing worker.
        using (var duplex = new DuplexMemoryStream())
        {
            var dest = new FaultingDestinationComponent();
            var workerTask = ProxyWorkerHost.RunDestinationOverStreamAsync(dest, duplex.ServerEnd, []);

            var preReq = JsonSerializer.SerializeToUtf8Bytes(new { componentName = "FaultDest", inputColumns = schema });
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
            _ = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;

            var row = new SsisRow(schema);
            row[0] = 7;
            var batchPayload = SsisBatchCodec.EncodeBatch(schema, [row], endOfRowset: true);
            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.BatchInput, batchPayload);
            var batchErr = (await SsisBatchCodec.ReadFrameAsync(duplex.ClientEnd))!.Value;
            check(batchErr.Kind == ProxyMessageKind.Error && Encoding.UTF8.GetString(batchErr.Payload).Contains("dest-boom"),
                "Destination ProcessBatch exception returns Error frame without crashing worker");

            await SsisBatchCodec.WriteFrameAsync(duplex.ClientEnd, ProxyMessageKind.Shutdown, Array.Empty<byte>());
            check(await workerTask == 0, "Destination worker exits cleanly after caught user exception");
        }
    }

    private static void CheckOfflineTierBWorkerRestoreAndBuild(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-tierb-offline-build-" + Guid.NewGuid().ToString("N"));
        try
        {
            var solRoot = Path.Combine(tempRoot, "sol");
            var sdkDir = Path.Combine(tempRoot, "sdk");
            var stageRoot = Path.Combine(tempRoot, "stage");
            var nugetPackagesDir = Path.Combine(tempRoot, "nuget-cache");
            var scriptDir = Path.Combine(solRoot, "scripts", "PkgOffline", "OfflineWorkerTask");
            Directory.CreateDirectory(scriptDir);
            Directory.CreateDirectory(sdkDir);
            Directory.CreateDirectory(nugetPackagesDir);

            // Build a genuine zero-dependency Varia.Ssis.ScriptSdk.nupkg targeting the active SDK TFM (net11.0).
            var sdkTfm = TierBProjectStager.DefaultWorkerTargetFramework;
            var sdkDllPath = typeof(VariaScriptTask).Assembly.Location;
            var bundledNupkgPath = Path.Combine(sdkDir, TierBProjectStager.SdkPackageFileName);
            using (var zip = ZipFile.Open(bundledNupkgPath, ZipArchiveMode.Create))
            {
                zip.CreateEntryFromFile(sdkDllPath, SdkRefsProvider.GetNupkgLibEntry(sdkTfm));
                var nuspecEntry = zip.CreateEntry("Varia.Ssis.ScriptSdk.nuspec");
                using (var sw = new StreamWriter(nuspecEntry.Open(), new UTF8Encoding(false)))
                {
                    sw.Write($"""
                        <?xml version="1.0" encoding="utf-8"?>
                        <package xmlns="http://schemas.microsoft.com/packaging/2012/06/nuspec.xsd">
                          <metadata>
                            <id>Varia.Ssis.ScriptSdk</id>
                            <version>1.0.0</version>
                            <authors>Varia</authors>
                            <description>Offline test SDK package</description>
                            <dependencies>
                              <group targetFramework="{sdkTfm}" />
                            </dependencies>
                          </metadata>
                        </package>
                        """);
                }
                var ctEntry = zip.CreateEntry("[Content_Types].xml");
                using (var sw = new StreamWriter(ctEntry.Open(), new UTF8Encoding(false)))
                {
                    sw.Write("""
                        <?xml version="1.0" encoding="utf-8"?>
                        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
                          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
                          <Default Extension="nuspec" ContentType="application/octet" />
                          <Default Extension="dll" ContentType="application/octet" />
                        </Types>
                        """);
                }
                var relsEntry = zip.CreateEntry("_rels/.rels");
                using (var sw = new StreamWriter(relsEntry.Open(), new UTF8Encoding(false)))
                {
                    sw.Write("""
                        <?xml version="1.0" encoding="utf-8"?>
                        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
                          <Relationship Type="http://schemas.microsoft.com/packaging/2010/07/manifest" Target="/Varia.Ssis.ScriptSdk.nuspec" Id="R1" />
                        </Relationships>
                        """);
                }
            }
            File.WriteAllBytes(Path.Combine(sdkDir, TierBProjectStager.ProxyShimFileName), Encoding.UTF8.GetBytes("MZ-shim"));

            // Target the active single-source SDK TFM (net11.0) with an empty NUGET_PACKAGES cache, proving that our
            // zero-dependency net11.0 Varia.Ssis.ScriptSdk.nupkg restores and compiles 100% offline!
            var manifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_OfflineWorkerTask",
                Tier = "tierB",
                TargetFramework = sdkTfm,
                ProxyDeliveryMode = "proxyPath",
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest));
            File.WriteAllText(Path.Combine(scriptDir, "ScriptMain.cs"), """
                using Varia.Ssis.ScriptSdk;

                public sealed class OfflineDemoTask : VariaScriptTask
                {
                    private static string SourceFile([System.Runtime.CompilerServices.CallerFilePath] string path = "") => path;

                    public override ScriptTaskResult Execute(SsisTaskContext context)
                    {
                        context.Events.FireInformation(0, "OfflineDemoTask", SourceFile());
                        return ScriptTaskResult.Success;
                    }
                }
                """);

            TierBStagingResult BuildWorker()
            {
                var worker = TierBProjectStager.Stage(new TierBStagingRequest(
                    SolutionRoot: solRoot,
                    StagingRoot: stageRoot,
                    SourcePath: "scripts/PkgOffline/OfflineWorkerTask",
                    TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                    BundledSdkDir: sdkDir,
                    BundleWorker: true));

                var (restoreCode, restoreOut) = RunDotnet(
                    worker.StagingDir, nugetPackagesDir, "restore", worker.WorkerProjectFilePath,
                    "--configfile", worker.NuGetConfigPath, "--nologo", "-nodeReuse:false",
                    "/p:ImportDirectoryBuildProps=false", "/p:ImportDirectoryBuildTargets=false", "/p:ImportDirectoryPackagesProps=false");
                check(restoreCode == 0, $"Offline Tier B dotnet restore succeeded from bundled Varia.Ssis.ScriptSdk.nupkg (exit={restoreCode}): {restoreOut}");

                var (buildCode, buildOut) = RunDotnet(
                    worker.StagingDir, nugetPackagesDir, "build", worker.WorkerProjectFilePath,
                    "-c", "Release", "--no-restore", "--nologo", "-nodeReuse:false",
                    "/p:RunAnalyzers=false", "/p:RunAnalyzersDuringBuild=false", "/p:UseSharedCompilation=false",
                    "/p:ImportDirectoryBuildProps=false", "/p:ImportDirectoryBuildTargets=false", "/p:ImportDirectoryPackagesProps=false");
                check(buildCode == 0, $"Offline Tier B dotnet build succeeded cleanly (exit={buildCode}): {buildOut}");
                return worker;
            }

            var staged = BuildWorker();
            var inspection = TierBProjectStager.InspectBuildOutput(staged.WorkerOutputDir, staged.VstaProjectName);
            check(!string.IsNullOrWhiteSpace(inspection.WorkerSha256Hex)
                && inspection.WorkerSha256Hex.Length == 64
                && inspection.WorkerAssemblyBytes.Length > 0
                && inspection.CompanionFileCount >= 1,
                $"TierBProjectStager.InspectBuildOutput verified compiled Tier B worker assembly ({inspection.WorkerSha256Hex[..12]}, {inspection.CompanionFileCount} companions)");

            var rebuilt = BuildWorker();
            var second = TierBProjectStager.InspectBuildOutput(rebuilt.WorkerOutputDir, rebuilt.VstaProjectName);
            check(rebuilt.StagingDir != staged.StagingDir && second.WorkerAssemblyBytes.AsSpan().SequenceEqual(inspection.WorkerAssemblyBytes),
                "Independent Tier B builds of unchanged source produce byte-identical workers in different staging folders");

            // Exercise the shim's actual pre-compile target without requiring Windows SSIS references.
            var (hashCode, hashOut) = RunDotnet(
                staged.StagingDir, nugetPackagesDir, "msbuild", staged.ShimProjectFilePath,
                "-t:VariaCaptureWorkerHash", "-getItem:EmbeddedResource", "-getProperty:DefineConstants", "-nologo", "-nodeReuse:false",
                "/p:ImportDirectoryBuildProps=false", "/p:ImportDirectoryBuildTargets=false", "/p:ImportDirectoryPackagesProps=false");
            var digestFile = Path.Combine(Path.GetDirectoryName(staged.ShimProjectFilePath)!, "src", "VariaWorkerDigest.g.cs");
            check(hashCode == 0 && File.Exists(digestFile)
                && File.ReadAllText(digestFile).Contains($"const string Sha256 = \"{inspection.WorkerSha256Hex}\";", StringComparison.OrdinalIgnoreCase),
                $"The shim build pins the exact SHA-256 of the freshly compiled worker (exit={hashCode}): {hashOut[..Math.Min(600, hashOut.Length)]}");
            check(hashOut.Contains("VARIA_LOCAL_WORKER", StringComparison.Ordinal)
                && hashOut.Contains("Varia.EmbeddedDeps.Varia.Ssis.ScriptProxyShim.dll", StringComparison.Ordinal)
                && hashOut.Contains("Varia.Worker.ST_OfflineWorkerTask.Worker.dll", StringComparison.Ordinal)
                && hashOut.Contains("Varia.Worker.ST_OfflineWorkerTask.Worker.runtimeconfig.json", StringComparison.Ordinal)
                && hashOut.Contains("Varia.Worker.ST_OfflineWorkerTask.Worker.deps.json", StringComparison.Ordinal)
                && hashOut.Contains("Varia.Worker.Varia.Ssis.ScriptSdk.dll", StringComparison.Ordinal),
                "MSBuild includes the worker, runtime files, SDK and private proxy support DLL in Local Windows and Hybrid Split shims");
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                try { Directory.Delete(tempRoot, recursive: true); } catch { }
            }
        }
    }

    private static (int ExitCode, string Output) RunDotnet(string workingDirectory, string nugetPackagesDir, params string[] args)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "dotnet",
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var arg in args)
        {
            psi.ArgumentList.Add(arg);
        }
        psi.Environment["NUGET_PACKAGES"] = nugetPackagesDir;
        psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
        psi.Environment["DOTNET_NOLOGO"] = "1";
        psi.Environment["MSBUILDDISABLENODEREUSE"] = "1";

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start dotnet process.");
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        if (!proc.WaitForExit(120_000))
        {
            try { proc.Kill(entireProcessTree: true); } catch { }
            return (-1, "dotnet command timed out after 120s");
        }
        var combined = (stdoutTask.GetAwaiter().GetResult() + "\n" + stderrTask.GetAwaiter().GetResult()).Trim();
        if (proc.ExitCode == 0 && args.Contains("-getItem:EmbeddedResource")) return (0, combined);
        return (proc.ExitCode, combined.Length > 600 ? combined[..600] : combined);
    }

    private sealed class FaultingTransformComponent : VariaTransformComponent<SsisRow>
    {
        public bool ThrowInPre { get; set; }
        public bool ThrowInBatch { get; set; }
        public bool ThrowInPost { get; set; }

        public override void PreExecute(SsisComponentContext context)
        {
            if (ThrowInPre) throw new InvalidOperationException("pre-boom");
            context.Events.FireInformation(1, "FaultTransform", "pre-event");
        }

        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
        {
            if (ThrowInBatch) throw new InvalidOperationException("batch-boom");
        }

        public override void PostExecute(SsisComponentContext context)
        {
            if (ThrowInPost) throw new InvalidOperationException("post-boom");
            context.Events.FireInformation(2, "FaultTransform", "post-event");
        }
    }

    private sealed class FaultingSourceComponent : VariaSourceComponent<SsisRow>
    {
        public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)
            => throw new InvalidOperationException("source-boom");
    }

    private sealed class FaultingDestinationComponent : VariaDestinationComponent<SsisRow>
    {
        public override void ProcessInputRow(SsisRow row, SsisComponentContext context)
            => throw new InvalidOperationException("dest-boom");
    }

    private sealed class SampleScriptTask : VariaScriptTask
    {
        public override ScriptTaskResult Execute(SsisTaskContext context)
        {
            var threwReadOnly = false;
            try { context.Variables["User::Region"] = "CA"; }
            catch (InvalidOperationException) { threwReadOnly = true; }
            if (!threwReadOnly) throw new InvalidOperationException("Expected ReadOnly variable guard.");

            context.Variables["User::RowCount"] = 42;
            context.Events.FireInformation(100, "SampleScriptTask", $"Processed {context.Variables["User::Region"]}");
            return ScriptTaskResult.Success;
        }
    }

    private sealed class SampleTransformComponent(bool isAsync) : VariaTransformComponent<SsisRow>
    {
        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
        {
            var amount = row.GetDecimal("Amount");
            if (!isAsync)
            {
                if (amount < 0)
                {
                    row.DirectRowToError(5001, 11);
                    return;
                }
                row["Amount"] = amount * 2m;
            }
            else if (outputBuffer is not null && amount > 0)
            {
                var first = outputBuffer.AddRow();
                first["Id"] = row["Id"];
                first["Amount"] = amount;
                var second = outputBuffer.AddRow();
                second["Id"] = row["Id"];
                second["Amount"] = amount * 10m;
            }
        }
    }

    private sealed class SampleSourceComponent(int totalRows) : VariaSourceComponent<SsisRow>
    {
        public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)
        {
            for (var i = 0; i < totalRows; i++)
            {
                var row = outputBuffer.AddRow();
                row[0] = i + 1;
                row[1] = (i + 1) * 1.5m;
            }
            outputBuffer.SetEndOfRowset();
        }
    }

    private sealed class SampleDestinationComponent : VariaDestinationComponent<SsisRow>
    {
        public int RowCount { get; private set; }
        public decimal TotalAmount { get; private set; }

        public override void ProcessInputRow(SsisRow row, SsisComponentContext context)
        {
            RowCount++;
            TotalAmount += row.GetDecimal("Amount");
        }
    }

    private enum SampleStatusEnum
    {
        Pending = 1,
        Complete = 2,
    }

    private sealed class ExpandingAsyncTransform(int factor) : VariaTransformComponent<SsisRow>
    {
        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
        {
            for (var i = 0; i < factor; i++)
            {
                var outRow = outputBuffer!.AddRow();
                outRow[0] = (int)row[0]! * 100 + i;
            }
        }
    }

    private static async Task CheckWave6ScriptSdkAndProxyStreamingFixesAsync(Action<bool, string> check)
    {
        // M-41: SsisVariableBag.Get<T> supports Nullable<T>, Guid, Enum, TimeSpan, DateTimeOffset.
        var g = Guid.Parse("12345678-1234-5678-9abc-1234567890ab");
        var bag = new SsisVariableBag(new Dictionary<string, object?>
        {
            ["User::OptInt"] = 42,
            ["User::NullInt"] = null,
            ["User::IdGuid"] = g.ToString(),
            ["User::StatusStr"] = "Complete",
            ["User::StatusNum"] = 1,
            ["User::Dur"] = "01:02:03",
        });
        check(bag.Get<int?>("User::OptInt") == 42
            && bag.Get<int?>("User::NullInt") is null
            && bag.Get<Guid>("User::IdGuid") == g
            && bag.Get<Guid?>("User::IdGuid") == g
            && bag.Get<SampleStatusEnum>("User::StatusStr") == SampleStatusEnum.Complete
            && bag.Get<SampleStatusEnum>("User::StatusNum") == SampleStatusEnum.Pending
            && bag.Get<TimeSpan>("User::Dur") == new TimeSpan(1, 2, 3),
            "M-41: SsisVariableBag.Get<T> converts Nullable<T>, Guid, Enum, and TimeSpan without crashing");

        // M-41: ProxyWorkerHost async transform streams intermediate BatchOutput frames when output exceeds BatchSize.
        var schema = new List<SsisColumnSchema> { new(0, "Id", 10, SsisDataType.DT_I4) };
        using var duplex = new DuplexMemoryStream();
        var comp = new ExpandingAsyncTransform(factor: 5); // 2 input rows -> 10 output rows with batchSize=4 -> 3 frames (4+4+2)
        var workerTask = ProxyWorkerHost.RunTransformOverStreamAsync(comp, duplex.ServerEnd, []);

        var preReq = JsonSerializer.SerializeToUtf8Bytes(new
        {
            componentName = "ExpandingAsync",
            inputColumns = schema,
            outputColumns = schema,
            variables = new Dictionary<string, object?>(),
            readOnlyVariables = Array.Empty<string>(),
            connections = Array.Empty<object>(),
            isAsynchronousOutput = true,
            batchSize = 4,
        });
        SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPreExecute, preReq);
        check(SsisBatchCodec.ReadFrame(duplex.ClientEnd) is { Kind: ProxyMessageKind.Ack }, "M-41: Async streaming PreExecute Ack");

        var r0 = new SsisRow(schema) { [0] = 1 };
        var r1 = new SsisRow(schema) { [0] = 2 };
        // First BatchInput (endOfRowset: false): 2 input rows -> 10 output rows with batchSize=4 -> 2 intermediate frames (FrameFlagMoreFrames) + 1 terminal frame (flags=0).
        SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.BatchInput, SsisBatchCodec.EncodeBatch(schema, [r0, r1], endOfRowset: false));

        var frameCount = 0;
        var totalRows = 0;
        var sawMoreFlags = 0;
        while (true)
        {
            var f = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            if (f is null || f.Value.Kind != ProxyMessageKind.BatchOutput) break;
            frameCount++;
            var decoded = SsisBatchCodec.DecodeBatch(f.Value.Payload);
            totalRows += decoded.Rows.Count;
            if ((f.Value.Flags & SsisBatchCodec.FrameFlagMoreFrames) != 0)
            {
                sawMoreFlags++;
            }
            else
            {
                break;
            }
        }
        check(frameCount == 3 && sawMoreFlags == 2 && totalRows == 10,
            $"M-41: ProxyWorkerHost marks intermediate async frames with FrameFlagMoreFrames and closes with flags=0 (frames={frameCount}, more={sawMoreFlags}, rows={totalRows})");

        // Second BatchInput (endOfRowset: true) verifies exact synchronization across subsequent batches without desync.
        SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.BatchInput, SsisBatchCodec.EncodeBatch(schema, [r0], endOfRowset: true));
        var secondFrames = 0;
        var secondRows = 0;
        var sawEnd = false;
        while (true)
        {
            var f = SsisBatchCodec.ReadFrame(duplex.ClientEnd);
            if (f is null || f.Value.Kind != ProxyMessageKind.BatchOutput) break;
            secondFrames++;
            var decoded = SsisBatchCodec.DecodeBatch(f.Value.Payload);
            secondRows += decoded.Rows.Count;
            sawEnd = decoded.EndOfRowset;
            if ((f.Value.Flags & SsisBatchCodec.FrameFlagMoreFrames) == 0) break;
        }
        check(secondFrames == 2 && secondRows == 5 && sawEnd,
            $"M-41: Subsequent BatchInput stays in lockstep after multi-frame async output (frames={secondFrames}, rows={secondRows}, eos={sawEnd})");

        SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.ComponentPostExecute, []);
        check(SsisBatchCodec.ReadFrame(duplex.ClientEnd) is { Kind: ProxyMessageKind.Ack }, "M-41: Async streaming PostExecute Ack");
        SsisBatchCodec.WriteFrame(duplex.ClientEnd, ProxyMessageKind.Shutdown, []);
        check(await workerTask == 0, "M-41: Async streaming worker shut down cleanly");
    }

    private sealed class DuplexMemoryStream : IDisposable
    {
        private readonly Pipe _c2s = new();
        private readonly Pipe _s2c = new();

        public Stream ClientEnd { get; }
        public Stream ServerEnd { get; }

        public DuplexMemoryStream()
        {
            ClientEnd = new PairedPipeStream(_s2c.Reader.AsStream(), _c2s.Writer.AsStream());
            ServerEnd = new PairedPipeStream(_c2s.Reader.AsStream(), _s2c.Writer.AsStream());
        }

        public void Dispose()
        {
            ClientEnd.Dispose();
            ServerEnd.Dispose();
        }

        private sealed class PairedPipeStream(Stream readStream, Stream writeStream) : Stream
        {
            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => true;
            public override long Length => throw new NotSupportedException();
            public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
            public override void Flush() => writeStream.Flush();
            public override Task FlushAsync(CancellationToken cancellationToken) => writeStream.FlushAsync(cancellationToken);
            public override int Read(byte[] buffer, int offset, int count) => readStream.Read(buffer, offset, count);
            public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => readStream.ReadAsync(buffer, cancellationToken);
            public override void Write(byte[] buffer, int offset, int count) => writeStream.Write(buffer, offset, count);
            public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) => writeStream.WriteAsync(buffer, cancellationToken);
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            protected override void Dispose(bool disposing)
            {
                if (disposing)
                {
                    writeStream.Dispose();
                    readStream.Dispose();
                }
                base.Dispose(disposing);
            }
        }
    }
}
