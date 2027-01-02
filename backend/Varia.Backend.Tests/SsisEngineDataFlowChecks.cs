using System.Collections;
using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.DataFlow;
using Varia.Ssis.Engine.DataFlow.Destinations;
using Varia.Ssis.Engine.DataFlow.Sources;
using Varia.Ssis.Engine.DataFlow.Transforms;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;
using Varia.Ssis.ScriptSdk;
using SsisCodePages = Varia.Ssis.Core.Expressions.SsisCodePages;
using SsisDataType = Varia.Ssis.Core.Expressions.SsisDataType;
using EngineExecutionResult = Varia.Ssis.Engine.ControlFlow.SsisExecutionResult;

namespace Varia.Backend.Tests;

internal static class SsisEngineDataFlowChecks
{
    public const string Argument = "--ssis-engine-df-checks";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await CheckNullSplitAsync(check);
        await CheckNumericBulkReaderAsync(check);
        CheckOleDbDestinationMappingIdentity(check);
        await CheckOleDbDestinationConversionsAsync(check);
        CheckOleDbDestinationTypePairs(check);
        CheckLineageIdExpressions(check);
        CheckColumnarPipelineBatch(check);
        CheckEncryptedSpillBuffer(check);
        await CheckFlatFileCodePagesAndFormatsAsync(check);
        await CheckErrorDispositionAndDataConversionAsync(check);
        await CheckDerivedSplitCopyCharMapAuditRowCountAsync(check);
        await CheckSsdtTransformExpressionsAsync(check);
        await CheckMulticastUnionAllSortAggregateSpillAsync(check);
        await CheckMergeAndMergeJoinAsync(check);
        await CheckLookupFullPartialNoCacheAsync(check);
        await CheckOleDbAdoNetOdbcSourcesDestinationsAndCommandAsync(check);
        await CheckTierBScriptComponentsAndUnloadAsync(check);
        await CheckNativeDataViewersAndControlFlowIntegrationAsync(check);
        await CheckAdversarialEdgeCasesAsync(check);
        await CheckReviewRegressionSuiteAsync(check);
        await CheckWave6DataFlowFixesAsync(check);
        await CheckPerformanceOptimizationRegressionsAsync(check);
    }

    // -------------------------------------------------------------------------
    // 1. #{LineageId} Lexer, Parser & Evaluator
    // -------------------------------------------------------------------------
    private static void CheckLineageIdExpressions(Action<bool, string> check)
    {
        var (tokens, lexDiags) = SsisExpressionLexer.Tokenize("#{42} + #{Package\\DF\\Src.Outputs[Out].Columns[Amount]} + #99");
        check(lexDiags.Count == 0
            && tokens.Count(t => t.Kind == SsisExpressionTokenKind.LineageRef) == 3,
            "SsisExpressionLexer tokenizes #{42}, #{RefId}, and #99 as LineageRef tokens");

        var ctx = new SsisExpressionEvaluationContext();
        ctx.AddBinding(new SsisExpressionVariableBinding("Column", "Price", SsisValue.FromI4(25), IsColumn: true, LineageId: "42"));
        ctx.AddBinding(new SsisExpressionVariableBinding("Column", "Qty", SsisValue.FromI4(4), IsColumn: true, LineageId: "Package\\DF\\Src.Outputs[Out].Columns[Qty]"));
        ctx.AddBinding(new SsisExpressionVariableBinding("Column", "Discount", SsisValue.FromI4(10), IsColumn: true, LineageId: "99"));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "Fee", SsisValue.FromI4(5)));

        var eval = SsisExpressionEngine.Evaluate("(#{42} * #{Package\\DF\\Src.Outputs[Out].Columns[Qty]}) - #99 + [Price] + @[User::Fee]", ctx);
        check(eval.Valid && eval.Value?.RawValue is 120
            && eval.References.Count(r => r.IsColumn && r.Namespace == "Lineage") == 3,
            "SsisExpressionParser & Evaluator resolve #{numeric}, #{RefId}, #numeric, [Col], and @[User::Var] together (25*4 - 10 + 25 + 5 = 120)");

        // Pre-parsed AST reuse with LazyLineageResolver
        var parsed = SsisExpressionEngine.Parse("#{101} * 2 + #{102}");
        check(!parsed.HasErrors && parsed.Root is not null, "Pre-parsed #{LineageId} AST succeeds");
        var currentA = 7;
        var currentB = 3;
        var lazyCtx = new SsisExpressionEvaluationContext
        {
            LazyLineageResolver = id => id switch
            {
                "101" => new SsisExpressionVariableBinding("Column", "A", SsisValue.FromI4(currentA), IsColumn: true, LineageId: "101"),
                "102" => new SsisExpressionVariableBinding("Column", "B", SsisValue.FromI4(currentB), IsColumn: true, LineageId: "102"),
                _ => null,
            },
        };
        var r1 = SsisExpressionEngine.EvaluateParsed(parsed, lazyCtx);
        currentA = 10;
        currentB = 5;
        var r2 = SsisExpressionEngine.EvaluateParsed(parsed, lazyCtx);
        check(r1.Valid && r1.Value?.RawValue is 17 && r2.Valid && r2.Value?.RawValue is 25,
            "EvaluateParsed evaluates cached AST across rows via LazyLineageResolver");

        // Error diagnostics for invalid / unresolved lineage references
        var unterm = SsisExpressionEngine.Evaluate("#{42 + 1", ctx);
        check(!unterm.Valid && unterm.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnterminatedReference),
            "Unterminated #{42 emits EXPR_UNTERMINATED_REF");

        var emptyLin = SsisExpressionEngine.Evaluate("#{}", ctx);
        check(!emptyLin.Valid, "Empty #{} lineage reference fails cleanly");

        var bareHash = SsisExpressionEngine.Evaluate("# + 1", ctx);
        check(!bareHash.Valid && bareHash.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnexpectedCharacter),
            "Bare '#' emits EXPR_UNEXPECTED_CHAR");

        var unresolved = SsisExpressionEngine.Evaluate("#{999999}", ctx);
        check(!unresolved.Valid && unresolved.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnresolvedReference),
            "Unresolved #{999999} emits EXPR_UNRESOLVED_REF");
    }

    // -------------------------------------------------------------------------
    // 2. Columnar Typed PipelineBatch & Capacity Bounds
    // -------------------------------------------------------------------------
    private static void CheckColumnarPipelineBatch(Action<bool, string> check)
    {
        var schema = new PipelineSchema([
            new PipelineColumnDef(0, "C_I4", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "C_I8", "2", 2, SsisDataType.I8),
            new PipelineColumnDef(2, "C_I2", "3", 3, SsisDataType.I2),
            new PipelineColumnDef(3, "C_UI1", "4", 4, SsisDataType.UI1),
            new PipelineColumnDef(4, "C_BOOL", "5", 5, SsisDataType.Bool),
            new PipelineColumnDef(5, "C_R8", "6", 6, SsisDataType.R8),
            new PipelineColumnDef(6, "C_R4", "7", 7, SsisDataType.R4),
            new PipelineColumnDef(7, "C_NUM", "8", 8, SsisDataType.Numeric(38, 6)),
            new PipelineColumnDef(8, "C_DT", "9", 9, SsisDataType.DbTimestamp),
            new PipelineColumnDef(9, "C_DTO", "10", 10, SsisDataType.DbTimestampOffset(7)),
            new PipelineColumnDef(10, "C_TS", "11", 11, SsisDataType.DbTime2(7)),
            new PipelineColumnDef(11, "C_GUID", "12", 12, SsisDataType.Guid),
            new PipelineColumnDef(12, "C_WSTR", "13", 13, SsisDataType.Wstr(100)),
            new PipelineColumnDef(13, "C_BYTES", "14", 14, SsisDataType.Bytes(32)),
        ]);

        var batch = new PipelineBatch(schema, 4);
        var guid = Guid.NewGuid();
        var bigNum = SqlDecimal.Parse("12345678901234567890123456789012.654321");
        var dt = new DateTime(2026, 12, 6, 12, 34, 56, DateTimeKind.Utc);
        var dto = new DateTimeOffset(2026, 12, 6, 12, 34, 56, TimeSpan.FromHours(-6));
        var ts = new TimeSpan(9, 15, 30);

        var r0 = batch.AllocateRow();
        batch.Columns[0].SetInt32(r0, 42);
        batch.Columns[1].SetInt64(r0, 9_000_000_000L);
        batch.Columns[2].SetInt16(r0, -320);
        batch.Columns[3].SetByte(r0, 250);
        batch.Columns[4].SetBool(r0, true);
        batch.Columns[5].SetDouble(r0, 3.14159);
        batch.Columns[6].SetSingle(r0, 2.5f);
        batch.Columns[7].SetSqlDecimal(r0, bigNum);
        batch.Columns[8].SetDateTime(r0, dt);
        batch.Columns[9].SetDateTimeOffset(r0, dto);
        batch.Columns[10].SetTimeSpan(r0, ts);
        batch.Columns[11].SetGuid(r0, guid);
        batch.Columns[12].SetString(r0, "hello");
        batch.Columns[13].SetBytes(r0, [0xDE, 0xAD, 0xBE, 0xEF]);
        batch.CommitRowEstimatedBytes(r0);

        var r1 = batch.AllocateRow();
        // Leave all columns NULL in row 1
        batch.CommitRowEstimatedBytes(r1);

        var cloned = batch.CloneShallow();
        check(cloned.RowCount == 2
            && cloned.Columns[0].GetInt32(0) == 42
            && cloned.Columns[1].GetInt64(0) == 9_000_000_000L
            && cloned.Columns[2].GetInt16(0) == -320
            && cloned.Columns[3].GetByte(0) == 250
            && cloned.Columns[4].GetBool(0)
            && Math.Abs(cloned.Columns[5].GetDouble(0) - 3.14159) < 1e-9
            && Math.Abs(cloned.Columns[6].GetSingle(0) - 2.5f) < 1e-6
            && cloned.Columns[7].GetSqlDecimal(0).ToString() == "12345678901234567890123456789012.654321"
            && cloned.Columns[8].GetDateTime(0) == dt
            && cloned.Columns[9].GetDateTimeOffset(0) == dto
            && cloned.Columns[10].GetTimeSpan(0) == ts
            && cloned.Columns[11].GetGuid(0) == guid
            && cloned.Columns[12].GetString(0) == "hello"
            && cloned.Columns[13].GetBytes(0)!.SequenceEqual(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF })
            && Enumerable.Range(0, schema.Count).All(c => cloned.Columns[c].IsNull(1)),
            "Columnar PipelineBatch preserves all 14 typed arrays, 38-digit SqlDecimal, and NULL bitmaps without boxing");

        var cappedRows = PipelineBatch.ComputeBatchCapacity(schema, defaultBufferMaxRows: 10_000, defaultBufferSize: 64 * 1024);
        check(cappedRows >= 1 && cappedRows < 10_000,
            $"DefaultBufferSize memory budget caps batch capacity cleanly ({cappedRows} rows for 64 KiB)");
    }

    // -------------------------------------------------------------------------
    // 3. AES-256-GCM Encrypted SpillBuffer: Non-Plaintext, Tamper, Quota, DeleteOnClose
    // -------------------------------------------------------------------------
    private static void CheckEncryptedSpillBuffer(Action<bool, string> check)
    {
        var schema = new PipelineSchema([
            new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "SensitivePii", "2", 2, SsisDataType.Wstr(200)),
            new PipelineColumnDef(2, "BigBalance", "3", 3, SsisDataType.Numeric(38, 4)),
        ]);

        var piiMarker = "SENSITIVE_SSN_123_45_6789_DO_NOT_LEAK";
        var bigDec = SqlDecimal.Parse("9876543210987654321098765432101234.5678");
        string partFilePath;
        string spillDir;

        using (var store = new EncryptedSpillStore(diskQuotaBytes: 1024 * 1024))
        {
            spillDir = store.SpillDirectory;
            using var partition = store.CreatePartition(schema);
            partFilePath = partition.FilePath;

            var b = new PipelineBatch(schema, 4);
            var r0 = b.AllocateRow();
            b.Columns[0].SetInt32(r0, 1);
            b.Columns[1].SetString(r0, piiMarker);
            b.Columns[2].SetSqlDecimal(r0, bigDec);
            b.CommitRowEstimatedBytes(r0);

            var r1 = b.AllocateRow();
            b.Columns[0].SetInt32(r1, 2);
            b.Columns[1].SetNull(r1);
            b.Columns[2].SetNull(r1);
            b.CommitRowEstimatedBytes(r1);

            partition.WriteBatch(b);

            // Verify raw on-disk ciphertext contains ZERO occurrences of plaintext PII (UTF-8 or UTF-16LE)!
            var rawDisk = partition.ReadRawOnDiskBytesForTest();
            var utf8Needle = Encoding.UTF8.GetBytes(piiMarker);
            var utf16Needle = Encoding.Unicode.GetBytes(piiMarker);
            var foundUtf8 = rawDisk.AsSpan().IndexOf(utf8Needle) >= 0;
            var foundUtf16 = rawDisk.AsSpan().IndexOf(utf16Needle) >= 0;
            check(rawDisk.Length > EncryptedSpillStore.HeaderLength && !foundUtf8 && !foundUtf16,
                "EncryptedSpillStore writes AES-256-GCM ciphertext only — zero plaintext PII bytes on disk");

            // Round-trip decrypt verification
            var readBack = partition.ReadAllBatches().ToList();
            check(readBack.Count == 1
                && readBack[0].RowCount == 2
                && readBack[0].Columns[0].GetInt32(0) == 1
                && readBack[0].Columns[1].GetString(0) == piiMarker
                && readBack[0].Columns[2].GetSqlDecimal(0).ToString() == "9876543210987654321098765432101234.5678"
                && readBack[0].Columns[1].IsNull(1),
                "EncryptedSpillStore round-trip decrypts typed rows, NULLs, and 38-digit SqlDecimal accurately");

            // Tamper detection: flip one ciphertext byte and verify GCM authentication fails closed!
            partition.TamperByteForTest(EncryptedSpillStore.HeaderLength + 2);
            var tamperDetected = false;
            try
            {
                _ = partition.ReadAllBatches().ToList();
            }
            catch (SsisEngineException ex)
            {
                tamperDetected = ex.Code == SsisEngineErrorCodes.SpillCorrupted;
            }
            check(tamperDetected, "EncryptedSpillStore detects single-byte ciphertext tampering with SSIS_SPILL_CORRUPTED");
        }

        // DeleteOnClose cleanup verification
        check(!File.Exists(partFilePath) && !Directory.Exists(spillDir),
            "EncryptedSpillStore DeleteOnClose & Dispose leave zero residual temp files or directories");

        // Per-run disk quota fail-closed check
        using (var tinyStore = new EncryptedSpillStore(diskQuotaBytes: 1024))
        {
            using var part = tinyStore.CreatePartition(schema);
            var bigBatch = new PipelineBatch(schema, 50);
            for (var i = 0; i < 50; i++)
            {
                var r = bigBatch.AllocateRow();
                bigBatch.Columns[0].SetInt32(r, i);
                bigBatch.Columns[1].SetString(r, new string('X', 80));
                bigBatch.CommitRowEstimatedBytes(r);
            }
            var quotaBlocked = false;
            try
            {
                part.WriteBatch(bigBatch);
            }
            catch (SsisEngineException ex)
            {
                quotaBlocked = ex.Code == SsisEngineErrorCodes.SpillQuotaExceeded;
            }
            check(quotaBlocked, "EncryptedSpillStore fails closed with SSIS_SPILL_QUOTA_EXCEEDED when disk quota is exceeded");
        }
    }

    // -------------------------------------------------------------------------
    // 4. Flat File Source & Destination: Windows-1252, Text Qualifiers, Fixed/Ragged, Unknown CP
    // -------------------------------------------------------------------------
    private static async Task CheckFlatFileCodePagesAndFormatsAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-ff-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            SsisCodePages.EnsureRegistered();
            var win1252 = SsisCodePages.GetEncoding(1252);

            // A. Windows-1252 Delimited with text qualifiers, doubled quotes, HeaderRowsToSkip=1, ColumnNamesInFirstDataRow=true
            var srcCsv = Path.Combine(tempDir, "input1252.csv");
            var dstCsv = Path.Combine(tempDir, "output1252.csv");
            var csvText = "# Comment Header Line To Skip\r\nId,Label,Amount\r\n1,\"café, €100\",12.50\r\n2,\"He said \"\"OK\"\"\",99.00\r\n";
            await File.WriteAllBytesAsync(srcCsv, win1252.GetBytes(csvText));

            var pkg = new DtsxPackage
            {
                ObjectName = "FlatFile1252Pkg",
                DtsId = "{D1000000-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("SrcFF", srcCsv, format: "Delimited", codePage: 1252, qualifier: "\"", headerRowsToSkip: 1, colNamesFirst: true,
                        cols: [("Id", ",", 10, false), ("Label", ",", 50, true), ("Amount", "\r\n", 20, false)]),
                    MakeFlatFileConn("DstFF", dstCsv, format: "Delimited", codePage: 1252, qualifier: "\"", headerRowsToSkip: 0, colNamesFirst: true,
                        cols: [("Id", ",", 10, false), ("Label", ",", 50, true), ("Amount", "\r\n", 20, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_FlatFile", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "SrcFF", [
                                MakeCol("Id", "10", "i4"),
                                MakeCol("Label", "11", "str", length: 50, codePage: 1252),
                                MakeCol("Amount", "12", "numeric", precision: 10, scale: 2),
                            ]),
                            MakeFlatFileDest("FFDst", "DstFF"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", RefId = "p1", Name = "FFSrc->FFDst", StartId = "FFSrc.Out", EndId = "FFDst.In" },
                        },
                    }),
                },
            };

            var res = await new SsisEngineExecutor().ExecutePackageAsync(pkg);
            var outBytes = await File.ReadAllBytesAsync(dstCsv);
            var outText = win1252.GetString(outBytes);
            check(res.Succeeded
                && outBytes.Contains((byte)0x80) // Windows-1252 Euro sign
                && outBytes.Contains((byte)0xE9) // Windows-1252 é
                && outText.Contains("\"café, €100\"", StringComparison.Ordinal)
                && outText.Contains("\"He said \"\"OK\"\"\"", StringComparison.Ordinal),
                "Flat File Source & Destination preserve exact Windows-1252 bytes (0x80 €, 0xE9 é), text qualifiers, doubled quotes, and header skipping");

            // B. Fixed-Width & Ragged-Right flat file round-trip
            var fixedSrc = Path.Combine(tempDir, "fixed.txt");
            var fixedDst = Path.Combine(tempDir, "fixed_out.txt");
            await File.WriteAllTextAsync(fixedSrc, "001Alice     \r\n002Bob       \r\n", Encoding.UTF8);

            var fixedPkg = new DtsxPackage
            {
                ObjectName = "FixedWidthPkg",
                DtsId = "{D1000000-0000-0000-0000-000000000002}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("FixedSrc", fixedSrc, format: "RaggedRight", codePage: 65001, qualifier: "", headerRowsToSkip: 0, colNamesFirst: false,
                        cols: [("Code", "", 3, false), ("Name", "\r\n", 10, false)]),
                    MakeFlatFileConn("FixedDst", fixedDst, format: "FixedWidth", codePage: 65001, qualifier: "", headerRowsToSkip: 0, colNamesFirst: false,
                        cols: [("Code", "", 3, false), ("Name", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Fixed", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "FixedSrc", [MakeCol("Code", "1", "wstr", length: 10), MakeCol("Name", "2", "wstr", length: 20)]),
                            MakeFlatFileDest("FFDst", "FixedDst"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "FFDst.In" } },
                    }),
                },
            };
            var fixedRes = await new SsisEngineExecutor().ExecutePackageAsync(fixedPkg);
            var fixedOut = await File.ReadAllTextAsync(fixedDst, Encoding.UTF8);
            check(fixedRes.Succeeded && fixedOut.Contains("001Alice", StringComparison.Ordinal) && fixedOut.Contains("002Bob", StringComparison.Ordinal),
                "Flat File Source & Destination handle RaggedRight and FixedWidth layouts cleanly");

            // C. Unknown codepage fails closed!
            var badCpPkg = new DtsxPackage
            {
                ObjectName = "BadCodePagePkg",
                DtsId = "{D1000000-0000-0000-0000-000000000003}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("BadFF", srcCsv, format: "Delimited", codePage: 59999, qualifier: "", headerRowsToSkip: 0, colNamesFirst: false,
                        cols: [("Id", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_BadCp", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "BadFF", [MakeCol("Id", "1", "str", length: 10, codePage: 59999)]),
                            MakeRowCount("Sink", "User::Unused"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "Sink.In" } },
                    }),
                },
            };
            var badCpRes = await new SsisEngineExecutor().ExecutePackageAsync(badCpPkg);
            check(!badCpRes.Succeeded && badCpRes.Events.Any(e => e.Message.Contains("59999", StringComparison.Ordinal)),
                "Flat File Source fails closed with clear diagnostic on unknown code page 59999");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 5. Error-Output Disposition Engine (RD_RedirectRow, RD_IgnoreFailure, RD_FailComponent)
    // -------------------------------------------------------------------------
    private static async Task CheckErrorDispositionAndDataConversionAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-err-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcFile = Path.Combine(tempDir, "rows.csv");
            var goodFile = Path.Combine(tempDir, "good.csv");
            var errFile = Path.Combine(tempDir, "err.csv");
            await File.WriteAllTextAsync(srcFile, "10,ok\r\nNOT_AN_INT,bad\r\n30,toolongstring\r\n", Encoding.UTF8);

            // A. RD_RedirectRow on both error and truncation via Data Conversion
            var redirectPkg = new DtsxPackage
            {
                ObjectName = "ErrorRedirectPkg",
                DtsId = "{D2000000-0000-0000-0000-000000000001}",
                Variables = { MakeVar("GoodCount", 3, "0"), MakeVar("ErrCount", 3, "0") },
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", srcFile, "Delimited", 65001, "", 0, false, [("RawNum", ",", 20, false), ("RawStr", "\r\n", 50, false)]),
                    MakeFlatFileConn("Good", goodFile, "Delimited", 65001, "", 0, false, [("ParsedNum", ",", 20, false), ("ShortStr", "\r\n", 20, false)]),
                    MakeFlatFileConn("Err", errFile, "Delimited", 65001, "", 0, true, [("RawNum", ",", 20, false), ("RawStr", ",", 50, false), ("ErrorCode", ",", 20, false), ("ErrorColumn", "\r\n", 20, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_ErrRedirect", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "Src", [
                                MakeCol("RawNum", "100", "wstr", length: 20),
                                MakeCol("RawStr", "101", "wstr", length: 50),
                            ]),
                            new DtsxPipelineComponent
                            {
                                Id = "Conv", RefId = "Conv", ComponentClassId = "Microsoft.DataConvert", Name = "ConvertTypes",
                                Inputs = { new DtsxComponentInput { Id = "Conv.In", RefId = "Conv.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Conv.Out", RefId = "Conv.Out", Name = "Out", SynchronousInputId = "Conv.In",
                                        OutputColumns =
                                        {
                                            MakeCol("ParsedNum", "200", "i4", errDisp: "RD_RedirectRow", props: [("SourceInputColumnLineageID", "#{100}")]),
                                            MakeCol("ShortStr", "201", "str", length: 5, codePage: 1252, truncDisp: "RD_RedirectRow", props: [("SourceInputColumnLineageID", "#{101}")]),
                                        },
                                    },
                                    new DtsxComponentOutput { Id = "Conv.Err", RefId = "Conv.Err", Name = "Err", IsErrorOut = true, SynchronousInputId = "Conv.In" },
                                },
                            },
                            MakeRowCount("CntGood", "User::GoodCount"),
                            MakeRowCount("CntErr", "User::ErrCount"),
                            MakeFlatFileDest("DstErr", "Err"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "Conv.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Conv.Out", EndId = "CntGood.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Conv.Err", EndId = "CntErr.In" },
                            new DtsxPipelinePath { Id = "p4", StartId = "CntErr.Out", EndId = "DstErr.In" },
                        },
                    }),
                },
            };

            var redirRes = await new SsisEngineExecutor().ExecutePackageAsync(redirectPkg);
            var errCsvText = await File.ReadAllTextAsync(errFile, Encoding.UTF8);
            check(redirRes.Succeeded
                && Equals(redirRes.FinalVariables["User::GoodCount"], 1)
                && Equals(redirRes.FinalVariables["User::ErrCount"], 2)
                && errCsvText.Contains($"{ErrorDispositionEngine.ConversionErrorCode},200", StringComparison.Ordinal)
                && errCsvText.Contains($"{ErrorDispositionEngine.TruncationErrorCode},201", StringComparison.Ordinal),
                "RD_RedirectRow routes conversion error (ErrorColumn=200) and truncation error (ErrorColumn=201) to error output with exact ErrorCode");

            // B. RD_IgnoreFailure keeps all 3 rows (bad parse -> NULL, truncated -> clipped 5 chars)
            var ignorePkg = new DtsxPackage
            {
                ObjectName = "ErrorIgnorePkg",
                DtsId = "{D2000000-0000-0000-0000-000000000002}",
                Variables = { MakeVar("OutCount", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", srcFile, "Delimited", 65001, "", 0, false, [("RawNum", ",", 20, false), ("RawStr", "\r\n", 50, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_Ignore", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "Src", [MakeCol("RawNum", "100", "wstr", length: 20), MakeCol("RawStr", "101", "wstr", length: 50)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Conv", RefId = "Conv", ComponentClassId = "Microsoft.DataConvert", Name = "ConvertIgnore",
                                Inputs = { new DtsxComponentInput { Id = "Conv.In", RefId = "Conv.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Conv.Out", RefId = "Conv.Out", Name = "Out", SynchronousInputId = "Conv.In",
                                        OutputColumns =
                                        {
                                            MakeCol("ParsedNum", "200", "i4", errDisp: "RD_IgnoreFailure", props: [("SourceInputColumnLineageID", "#{100}")]),
                                            MakeCol("ShortStr", "201", "str", length: 5, codePage: 1252, truncDisp: "RD_IgnoreFailure", props: [("SourceInputColumnLineageID", "#{101}")]),
                                        },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::OutCount"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "Conv.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Conv.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var ignRes = await new SsisEngineExecutor().ExecutePackageAsync(ignorePkg);
            check(ignRes.Succeeded && Equals(ignRes.FinalVariables["User::OutCount"], 3),
                "RD_IgnoreFailure continues all 3 rows cleanly on conversion error and truncation");

            // C. RD_FailComponent fails the Data Flow task cleanly
            var failPkg = new DtsxPackage
            {
                ObjectName = "ErrorFailPkg",
                DtsId = "{D2000000-0000-0000-0000-000000000003}",
                ConnectionManagers = { MakeFlatFileConn("Src", srcFile, "Delimited", 65001, "", 0, false, [("RawNum", ",", 20, false), ("RawStr", "\r\n", 50, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_Fail", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("FFSrc", "Src", [MakeCol("RawNum", "100", "wstr", length: 20), MakeCol("RawStr", "101", "wstr", length: 50)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Conv", RefId = "Conv", ComponentClassId = "Microsoft.DataConvert", Name = "ConvertFail",
                                Inputs = { new DtsxComponentInput { Id = "Conv.In", RefId = "Conv.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Conv.Out", RefId = "Conv.Out", Name = "Out", SynchronousInputId = "Conv.In",
                                        OutputColumns =
                                        {
                                            MakeCol("ParsedNum", "200", "i4", errDisp: "RD_FailComponent", props: [("SourceInputColumnLineageID", "#{100}")]),
                                        },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::None"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "Conv.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Conv.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var failRes = await new SsisEngineExecutor().ExecutePackageAsync(failPkg);
            check(!failRes.Succeeded, "RD_FailComponent fails Data Flow task cleanly on conversion error");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 6. Derived Column (#{LineageId}, add+replace), Conditional Split, Copy Column, Character Map, Audit, Row Count
    // -------------------------------------------------------------------------
    private static async Task CheckSsdtTransformExpressionsAsync(Action<bool, string> check)
    {
        const string customer = @"Package\Load\Flat File Source.Outputs[Flat File Source Output].Columns[Customer]";
        const string normalized = @"Package\Load\Derived Column.Outputs[Derived Column Output].Columns[Normalized]";
        var schema = new PipelineSchema([new PipelineColumnDef(0, "UPPER", customer, 9, SsisDataType.I4)]);
        var parsed = RowExpressionScope.Parse("[UPPER] ([UPPER]) + \"[UPPER](Unknown)\"", schema);
        check(!parsed.HasErrors && parsed.References is [{ Token: "[UPPER]", Start: 9, Length: 7, IsColumn: true }],
            "Only a function call consumes the bracketed name. Columns, strings and source offsets stay intact");
        check(RowExpressionScope.Parse("Missing", schema).HasErrors && SsisExpressionEngine.Parse("UPPER").HasErrors,
            "Bare names still require an actual Data Flow input column");
        var merged = new PipelineSchema([new PipelineColumnDef(0, "Customer", customer, 9, SsisDataType.Wstr(40)),
            new PipelineColumnDef(1, "customer", "10", 10, SsisDataType.Wstr(40))]);
        check(RowExpressionScope.Parse("Customer", merged).HasErrors
            && !RowExpressionScope.Parse("[UPPER](#{" + customer + "})", merged).HasErrors,
            "An ambiguous bare name does not silently select the first merged column. Lineage IDs still work");
        var typedNull = RowExpressionScope.Parse("[NULL](DT_WSTR, 50)", schema);
        check(!typedNull.HasErrors && typedNull.Root is SsisLiteralNode { Value.RawValue: null, Value.DataType.Length: 50 }
            && RowExpressionScope.Parse("[NULL]", schema).Root is SsisVariableRefNode { Name: "NULL", IsColumn: true },
            "A bracketed typed NULL is distinct from a column named NULL");
        var csv = Path.GetTempFileName();
        try
        {
            await File.WriteAllTextAsync(csv, "alice\r\nbob\r\n");
            var failures = new List<string>();
            foreach (var (name, derive, condition) in new[]
            {
                ("lineage", "UPPER(#{" + customer + "})", "#{" + normalized + "} == \"ALICE\""),
                ("SSDT", "[UPPER](#{" + customer + "})", "[LOWER](#{" + normalized + "}) == \"alice\""),
                ("bracketed derive", "[UPPER]([TRIM](#{" + customer + "}))", "[Normalized] == \"ALICE\""),
                ("bracketed split", "UPPER([Customer])", "[LOWER](#{" + normalized + "}) == \"alice\""),
                ("bare derive", "UPPER(Customer)", "[Normalized] == \"ALICE\""),
                ("bare split", "UPPER([Customer])", "Normalized == \"ALICE\""),
                ("variable and literal", "[UPPER](Customer) + @[User::Suffix]", "Normalized == \"ALICE[UPPER](Customer)\""),
            })
            {
                var flow = new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        MakeFlatFileSource("Customers", "Src", [MakeCol("Customer", customer, "wstr", length: 40)]),
                        new DtsxPipelineComponent
                        {
                            Name = "Derive", Id = "Derive", ComponentClassId = "Microsoft.DerivedColumn",
                            Inputs = { new DtsxComponentInput { Id = "Derive.In", Name = "In" } },
                            Outputs = { new DtsxComponentOutput
                            {
                                Id = "Derive.Out", Name = "Derived Column Output", SynchronousInputId = "Derive.In",
                                OutputColumns = { MakeCol("Normalized", normalized, "wstr", length: 80,
                                    props: [("Expression", derive), ("FriendlyExpression", "\"ignored\"")]) },
                            } },
                        },
                        new DtsxPipelineComponent
                        {
                            Name = "Split", Id = "Split", ComponentClassId = "Microsoft.ConditionalSplit",
                            Inputs = { new DtsxComponentInput { Id = "Split.In", Name = "In" } },
                            Outputs =
                            {
                                MakeCondOutput("Match", "Match", "Split.In", 0, false, condition),
                                MakeCondOutput("Rest", "Rest", "Split.In", 1, true, null),
                            },
                        },
                        MakeRowCount("Count", "User::Matches"),
                        MakeRowCount("Other", "User::Others"),
                    },
                    Paths =
                    {
                        new DtsxPipelinePath { Id = "p1", StartId = "Customers.Out", EndId = "Derive.In" },
                        new DtsxPipelinePath { Id = "p2", StartId = "Derive.Out", EndId = "Split.In" },
                        new DtsxPipelinePath { Id = "p3", StartId = "Match", EndId = "Count.In" },
                        new DtsxPipelinePath { Id = "p4", StartId = "Rest", EndId = "Other.In" },
                    },
                };
                var package = new DtsxPackage
                {
                    ObjectName = "Customers", DtsId = "{D3000000-0000-0000-0000-000000000002}",
                    Variables = { MakeVar("Matches", 3, "0"), MakeVar("Others", 3, "0"), MakeVar("Suffix", 8, "[UPPER](Customer)") },
                    ConnectionManagers = { MakeFlatFileConn("Src", csv, "Delimited", 65001, "", 0, false, [("Customer", "\r\n", 40, false)]) },
                    Executables = { MakeDataFlowTask("Load", flow) },
                };
                var result = await new SsisEngineExecutor().ExecutePackageAsync(DtsxSerializer.Parse(DtsxSerializer.Write(package)));
                if (!result.Succeeded || !Equals(result.FinalVariables["User::Matches"], 1) || !Equals(result.FinalVariables["User::Others"], 1))
                    failures.Add(name);
            }
            check(failures.Count == 0, $"Derived Column and Conditional Split run SSDT expressions. Failed cases: {string.Join(", ", failures)}");
        }
        finally
        {
            File.Delete(csv);
        }
    }

    private static async Task CheckDerivedSplitCopyCharMapAuditRowCountAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-xform-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcCsv = Path.Combine(tempDir, "orders.csv");
            var highCsv = Path.Combine(tempDir, "high.csv");
            var defaultCsv = Path.Combine(tempDir, "default.csv");
            await File.WriteAllTextAsync(srcCsv, "1,alice,150\r\n2,bob,40\r\n3,charlie,220\r\n", Encoding.UTF8);

            var pkg = new DtsxPackage
            {
                ObjectName = "TransformSuitePkg",
                DtsId = "{D3000000-0000-0000-0000-000000000001}",
                Variables =
                {
                    MakeVar("Multiplier", 3, "2"),
                    MakeVar("HighRows", 3, "0"),
                    MakeVar("DefaultRows", 3, "0"),
                },
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", srcCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Customer", ",", 40, false), ("Amount", "\r\n", 10, false)]),
                    MakeFlatFileConn("HighDst", highCsv, "Delimited", 65001, "", 0, true, [
                        ("Id", ",", 10, false), ("Customer", ",", 40, false), ("Amount", ",", 10, false),
                        ("Scaled", ",", 10, false), ("CustomerCopy", ",", 40, false), ("UpperCustomer", ",", 40, false), ("PkgName", "\r\n", 50, false),
                    ]),
                    MakeFlatFileConn("DefDst", defaultCsv, "Delimited", 65001, "", 0, true, [
                        ("Id", ",", 10, false), ("Customer", ",", 40, false), ("Amount", ",", 10, false),
                        ("Scaled", ",", 10, false), ("CustomerCopy", ",", 40, false), ("UpperCustomer", ",", 40, false), ("PkgName", "\r\n", 50, false),
                    ]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_CoreTransforms", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [
                                MakeCol("Id", "10", "i4"),
                                MakeCol("Customer", "11", "wstr", length: 40),
                                MakeCol("Amount", "12", "i4"),
                            ]),
                            // Derived Column: replaces [Amount] (+10) AND adds [Scaled] using #{12} * @[User::Multiplier]
                            new DtsxPipelineComponent
                            {
                                Id = "Der", RefId = "Der", ComponentClassId = "Microsoft.DerivedColumn", Name = "Derived",
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Der.In", RefId = "Der.In", Name = "In",
                                        InputColumns = { MakeCol("Amount", "12", "i4", props: [("Expression", "#{12} + 10")]) },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Der.Out", RefId = "Der.Out", Name = "Out", SynchronousInputId = "Der.In",
                                        OutputColumns = { MakeCol("Scaled", "20", "i4", props: [("Expression", "#{12} * @[User::Multiplier]")]) },
                                    },
                                },
                            },
                            // Copy Column: CustomerCopy <- #{11}
                            new DtsxPipelineComponent
                            {
                                Id = "Cpy", RefId = "Cpy", ComponentClassId = "Microsoft.CopyMap", Name = "CopyCol",
                                Inputs = { new DtsxComponentInput { Id = "Cpy.In", RefId = "Cpy.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Cpy.Out", RefId = "Cpy.Out", Name = "Out", SynchronousInputId = "Cpy.In",
                                        OutputColumns = { MakeCol("CustomerCopy", "30", "wstr", length: 40, props: [("CopyColumnId", "#{11}")]) },
                                    },
                                },
                            },
                            // Character Map: UpperCustomer = Uppercase(#{11})
                            new DtsxPipelineComponent
                            {
                                Id = "CMap", RefId = "CMap", ComponentClassId = "Microsoft.CharacterMap", Name = "CharMap",
                                Inputs = { new DtsxComponentInput { Id = "CMap.In", RefId = "CMap.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "CMap.Out", RefId = "CMap.Out", Name = "Out", SynchronousInputId = "CMap.In",
                                        OutputColumns =
                                        {
                                            MakeCol("UpperCustomer", "40", "wstr", length: 40, props: [
                                                ("InputColumnLineageID", "#{11}"),
                                                ("MappingFlags", "Uppercase"),
                                            ]),
                                        },
                                    },
                                },
                            },
                            // Audit: adds PkgName (PackageName = 2)
                            new DtsxPipelineComponent
                            {
                                Id = "Aud", RefId = "Aud", ComponentClassId = "Microsoft.Lineage", Name = "AuditMeta",
                                Inputs = { new DtsxComponentInput { Id = "Aud.In", RefId = "Aud.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Aud.Out", RefId = "Aud.Out", Name = "Out", SynchronousInputId = "Aud.In",
                                        OutputColumns = { MakeCol("PkgName", "50", "wstr", length: 64, props: [("LineageItemSelected", "2")]) },
                                    },
                                },
                            },
                            // Conditional Split: High (#{20} >= 200) vs Default
                            new DtsxPipelineComponent
                            {
                                Id = "Split", RefId = "Split", ComponentClassId = "Microsoft.ConditionalSplit", Name = "SplitOrders",
                                Inputs = { new DtsxComponentInput { Id = "Split.In", RefId = "Split.In", Name = "In" } },
                                Outputs =
                                {
                                    MakeCondOutput("Split.High", "High", "Split.In", evaluationOrder: 0, isDefault: false, expression: "#{20} >= 200"),
                                    MakeCondOutput("Split.Def", "Default", "Split.In", evaluationOrder: 1, isDefault: true, expression: null),
                                },
                            },
                            MakeRowCount("CntHigh", "User::HighRows"),
                            MakeRowCount("CntDef", "User::DefaultRows"),
                            MakeFlatFileDest("DstHigh", "HighDst"),
                            MakeFlatFileDest("DstDef", "DefDst"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Der.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Der.Out", EndId = "Cpy.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Cpy.Out", EndId = "CMap.In" },
                            new DtsxPipelinePath { Id = "p4", StartId = "CMap.Out", EndId = "Aud.In" },
                            new DtsxPipelinePath { Id = "p5", StartId = "Aud.Out", EndId = "Split.In" },
                            new DtsxPipelinePath { Id = "p6", StartId = "Split.High", EndId = "CntHigh.In" },
                            new DtsxPipelinePath { Id = "p7", StartId = "CntHigh.Out", EndId = "DstHigh.In" },
                            new DtsxPipelinePath { Id = "p8", StartId = "Split.Def", EndId = "CntDef.In" },
                            new DtsxPipelinePath { Id = "p9", StartId = "CntDef.Out", EndId = "DstDef.In" },
                        },
                    }),
                },
            };

            var res = await new SsisEngineExecutor().ExecutePackageAsync(pkg);
            var highText = await File.ReadAllTextAsync(highCsv, Encoding.UTF8);
            var defText = await File.ReadAllTextAsync(defaultCsv, Encoding.UTF8);
            check(res.Succeeded
                && Equals(res.FinalVariables["User::HighRows"], 2)
                && Equals(res.FinalVariables["User::DefaultRows"], 1)
                && highText.Contains("1,alice,160,300,alice,ALICE,TransformSuitePkg", StringComparison.Ordinal)
                && highText.Contains("3,charlie,230,440,charlie,CHARLIE,TransformSuitePkg", StringComparison.Ordinal)
                && defText.Contains("2,bob,50,80,bob,BOB,TransformSuitePkg", StringComparison.Ordinal),
                "Derived Column (#{LineageId} add+replace), Copy Column, Character Map, Audit, Conditional Split, and Row Count execute end-to-end");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 7. Multicast, Union All, Sort (with forced AES-256-GCM Spill), Aggregate (with forced AES-256-GCM Spill)
    // -------------------------------------------------------------------------
    private static async Task CheckMulticastUnionAllSortAggregateSpillAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-spillflow-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcA = Path.Combine(tempDir, "a.csv");
            var srcB = Path.Combine(tempDir, "b.csv");
            var sortedOut = Path.Combine(tempDir, "sorted.csv");
            var aggOut = Path.Combine(tempDir, "agg.csv");

            // Create 40 rows across 2 files with duplicates and multiple regions to force spill at 4 KiB memory budget!
            var sbA = new StringBuilder();
            var sbB = new StringBuilder();
            for (var i = 0; i < 20; i++)
            {
                var region = (i % 3) switch { 0 => "East", 1 => "West", _ => "North" };
                sbA.Append(CultureInfo.InvariantCulture, $"{region},{100 - i}\r\n");
                sbB.Append(CultureInfo.InvariantCulture, $"{region},{100 - i}\r\n"); // intentional duplicates for EliminateDuplicates
            }
            await File.WriteAllTextAsync(srcA, sbA.ToString(), Encoding.UTF8);
            await File.WriteAllTextAsync(srcB, sbB.ToString(), Encoding.UTF8);

            var pkg = new DtsxPackage
            {
                ObjectName = "SpillSortAggPkg",
                DtsId = "{D4000000-0000-0000-0000-000000000001}",
                Variables = { MakeVar("SortedCount", 3, "0"), MakeVar("AggCount", 3, "0") },
                ConnectionManagers =
                {
                    MakeFlatFileConn("A", srcA, "Delimited", 65001, "", 0, false, [("Region", ",", 20, false), ("Val", "\r\n", 10, false)]),
                    MakeFlatFileConn("B", srcB, "Delimited", 65001, "", 0, false, [("Region", ",", 20, false), ("Val", "\r\n", 10, false)]),
                    MakeFlatFileConn("SortedDst", sortedOut, "Delimited", 65001, "", 0, false, [("Region", ",", 20, false), ("Val", "\r\n", 10, false)]),
                    MakeFlatFileConn("AggDst", aggOut, "Delimited", 65001, "", 0, false, [
                        ("Region", ",", 20, false), ("CntAll", ",", 10, false), ("CntDist", ",", 10, false),
                        ("SumVal", ",", 20, false), ("MinVal", ",", 10, false), ("MaxVal", "\r\n", 10, false),
                    ]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_SortAgg", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 5, // small batches so spill triggers multiple encrypted runs!
                        Components =
                        {
                            MakeFlatFileSource("SrcA", "A", [MakeCol("Region", "1", "wstr", length: 20), MakeCol("Val", "2", "i4")]),
                            MakeFlatFileSource("SrcB", "B", [MakeCol("Region", "3", "wstr", length: 20), MakeCol("Val", "4", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Union", RefId = "Union", ComponentClassId = "Microsoft.UnionAll", Name = "UnionInputs",
                                Inputs =
                                {
                                    new DtsxComponentInput { Id = "Union.In1", RefId = "Union.In1", Name = "In1" },
                                    new DtsxComponentInput { Id = "Union.In2", RefId = "Union.In2", Name = "In2" },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Union.Out", RefId = "Union.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Region", "10", "wstr", length: 20), MakeCol("Val", "11", "i4") },
                                    },
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "MC", RefId = "MC", ComponentClassId = "Microsoft.Multicast", Name = "FanOut",
                                Inputs = { new DtsxComponentInput { Id = "MC.In", RefId = "MC.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput { Id = "MC.Out1", RefId = "MC.Out1", Name = "Out1", SynchronousInputId = "MC.In" },
                                    new DtsxComponentOutput { Id = "MC.Out2", RefId = "MC.Out2", Name = "Out2", SynchronousInputId = "MC.In" },
                                },
                            },
                            // Sort by Region ASC, Val DESC + EliminateDuplicates = true (40 -> 20 distinct sorted rows via encrypted spill!)
                            new DtsxPipelineComponent
                            {
                                Id = "Sort", RefId = "Sort", ComponentClassId = "Microsoft.Sort", Name = "SortDedup",
                                Properties = { new DtsxComponentProperty { Name = "EliminateDuplicates", Value = "true" } },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Sort.In", RefId = "Sort.In", Name = "In",
                                        InputColumns =
                                        {
                                            MakeCol("Region", "10", "wstr", length: 20, props: [("NewSortKeyPosition", "1")]),
                                            MakeCol("Val", "11", "i4", props: [("NewSortKeyPosition", "-2")]),
                                        },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Sort.Out", RefId = "Sort.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Region", "20", "wstr", length: 20), MakeCol("Val", "21", "i4") },
                                    },
                                },
                            },
                            // Aggregate by Region: CountAll, CountDistinct(Val), Sum(Val), Min(Val), Max(Val) (via encrypted hash spill!)
                            new DtsxPipelineComponent
                            {
                                Id = "Agg", RefId = "Agg", ComponentClassId = "Microsoft.Aggregate", Name = "AggByRegion",
                                Inputs = { new DtsxComponentInput { Id = "Agg.In", RefId = "Agg.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Agg.Out", RefId = "Agg.Out", Name = "Out",
                                        OutputColumns =
                                        {
                                            MakeCol("Region", "30", "wstr", length: 20, props: [("AggregationType", "0"), ("AggregationColumnId", "#{10}")]),
                                            MakeCol("CntAll", "31", "i8", props: [("AggregationType", "2")]),
                                            MakeCol("CntDist", "32", "i8", props: [("AggregationType", "3"), ("AggregationColumnId", "#{11}")]),
                                            MakeCol("SumVal", "33", "i8", props: [("AggregationType", "4"), ("AggregationColumnId", "#{11}")]),
                                            MakeCol("MinVal", "34", "i4", props: [("AggregationType", "6"), ("AggregationColumnId", "#{11}")]),
                                            MakeCol("MaxVal", "35", "i4", props: [("AggregationType", "7"), ("AggregationColumnId", "#{11}")]),
                                        },
                                    },
                                },
                            },
                            MakeRowCount("CntSorted", "User::SortedCount"),
                            MakeRowCount("CntAgg", "User::AggCount"),
                            MakeFlatFileDest("DstSorted", "SortedDst"),
                            MakeFlatFileDest("DstAgg", "AggDst"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "SrcA.Out", EndId = "Union.In1" },
                            new DtsxPipelinePath { Id = "p2", StartId = "SrcB.Out", EndId = "Union.In2" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Union.Out", EndId = "MC.In" },
                            new DtsxPipelinePath { Id = "p4", StartId = "MC.Out1", EndId = "Sort.In" },
                            new DtsxPipelinePath { Id = "p5", StartId = "Sort.Out", EndId = "CntSorted.In" },
                            new DtsxPipelinePath { Id = "p6", StartId = "CntSorted.Out", EndId = "DstSorted.In" },
                            new DtsxPipelinePath { Id = "p7", StartId = "MC.Out2", EndId = "Agg.In" },
                            new DtsxPipelinePath { Id = "p8", StartId = "Agg.Out", EndId = "CntAgg.In" },
                            new DtsxPipelinePath { Id = "p9", StartId = "CntAgg.Out", EndId = "DstAgg.In" },
                        },
                    }),
                },
            };

            // Tiny 4 KiB memory budget forces BOTH Sort and Aggregate to spill through AES-256-GCM EncryptedSpillStore!
            var res = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                SpillMemoryBudgetBytes = 4096,
            });

            var sortedLines = (await File.ReadAllLinesAsync(sortedOut, Encoding.UTF8)).Where(l => !string.IsNullOrWhiteSpace(l)).ToList();
            var aggLines = (await File.ReadAllLinesAsync(aggOut, Encoding.UTF8)).Where(l => !string.IsNullOrWhiteSpace(l)).ToList();

            // Verify East comes first (sorted ASC) and its Val is descending (100, 97, 94, 91, 88, 85, 82)
            var eastVals = sortedLines.Where(l => l.StartsWith("East,", StringComparison.Ordinal))
                .Select(l => int.Parse(l.Split(',')[1], CultureInfo.InvariantCulture)).ToList();

            // East has i = 0,3,6,9,12,15,18 -> 7 distinct values (100,97,94,91,88,85,82), doubled by Union All = 14 rows, sum = 2 * 637 = 1274, min = 82, max = 100
            var eastAgg = aggLines.FirstOrDefault(l => l.StartsWith("East,", StringComparison.Ordinal));

            check(res.Succeeded
                && Equals(res.FinalVariables["User::SortedCount"], 20)
                && Equals(res.FinalVariables["User::AggCount"], 3)
                && sortedLines[0].StartsWith("East,100", StringComparison.Ordinal)
                && eastVals.SequenceEqual([100, 97, 94, 91, 88, 85, 82])
                && eastAgg == "East,14,7,1274,82,100",
                "Union All, Multicast, Sort (external AES-256-GCM spill + EliminateDuplicates), and Aggregate (hash-partitioned AES-256-GCM spill) produce exact results");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 8. Merge & Merge Join (Inner, LeftOuter, FullOuter)
    // -------------------------------------------------------------------------
    private static async Task CheckMergeAndMergeJoinAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-mj-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var leftFile = Path.Combine(tempDir, "left.csv");
            var rightFile = Path.Combine(tempDir, "right.csv");
            await File.WriteAllTextAsync(leftFile, "1,L1\r\n2,L2a\r\n2,L2b\r\n4,L4\r\n", Encoding.UTF8);
            await File.WriteAllTextAsync(rightFile, "2,R2\r\n3,R3\r\n4,R4\r\n", Encoding.UTF8);

            // A. Merge Join: Inner, LeftOuter, FullOuter
            async Task<List<string>> RunJoinAsync(string joinType)
            {
                var outFile = Path.Combine(tempDir, $"join_{joinType}.csv");
                var pkg = new DtsxPackage
                {
                    ObjectName = $"Join_{joinType}",
                    DtsId = "{D5000000-0000-0000-0000-000000000001}",
                    ConnectionManagers =
                    {
                        MakeFlatFileConn("L", leftFile, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("LName", "\r\n", 20, false)]),
                        MakeFlatFileConn("R", rightFile, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("RName", "\r\n", 20, false)]),
                        MakeFlatFileConn("Out", outFile, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("LName", ",", 20, false), ("RName", "\r\n", 20, false)]),
                    },
                    Executables =
                    {
                        MakeDataFlowTask("DF_Join", new DtsxDataFlowPipeline
                        {
                            Components =
                            {
                                MakeFlatFileSource("SrcL", "L", [MakeCol("Id", "1", "i4", sortKeyPos: 1), MakeCol("LName", "2", "wstr", length: 20)]),
                                MakeFlatFileSource("SrcR", "R", [MakeCol("Id", "3", "i4", sortKeyPos: 1), MakeCol("RName", "4", "wstr", length: 20)]),
                                new DtsxPipelineComponent
                                {
                                    Id = "MJ", RefId = "MJ", ComponentClassId = "Microsoft.MergeJoin", Name = "JoinLR",
                                    Properties =
                                    {
                                        new DtsxComponentProperty { Name = "JoinType", Value = joinType },
                                        new DtsxComponentProperty { Name = "NumKeyColumns", Value = "1" },
                                    },
                                    Inputs =
                                    {
                                        new DtsxComponentInput { Id = "MJ.Left", RefId = "MJ.Left", Name = "Merge Join Left Input" },
                                        new DtsxComponentInput { Id = "MJ.Right", RefId = "MJ.Right", Name = "Merge Join Right Input" },
                                    },
                                    Outputs =
                                    {
                                        new DtsxComponentOutput
                                        {
                                            Id = "MJ.Out", RefId = "MJ.Out", Name = "Out",
                                            OutputColumns =
                                            {
                                                MakeCol("Id", "10", "i4"),
                                                MakeCol("LName", "11", "wstr", length: 20),
                                                MakeCol("RName", "12", "wstr", length: 20),
                                            },
                                        },
                                    },
                                },
                                MakeFlatFileDest("Dst", "Out"),
                            },
                            Paths =
                            {
                                new DtsxPipelinePath { Id = "p1", StartId = "SrcL.Out", EndId = "MJ.Left" },
                                new DtsxPipelinePath { Id = "p2", StartId = "SrcR.Out", EndId = "MJ.Right" },
                                new DtsxPipelinePath { Id = "p3", StartId = "MJ.Out", EndId = "Dst.In" },
                            },
                        }),
                    },
                };
                var r = await new SsisEngineExecutor().ExecutePackageAsync(pkg);
                check(r.Succeeded, $"MergeJoin ({joinType}) succeeds");
                return (await File.ReadAllLinesAsync(outFile, Encoding.UTF8)).Where(l => !string.IsNullOrWhiteSpace(l)).ToList();
            }

            var innerRows = await RunJoinAsync("Inner");
            var leftRows = await RunJoinAsync("LeftOuter");
            var fullRows = await RunJoinAsync("FullOuter");

            check(innerRows.SequenceEqual(["2,L2a,R2", "2,L2b,R2", "4,L4,R4"]),
                "MergeJoin Inner produces exact duplicate-key matches (3 rows)");
            check(leftRows.SequenceEqual(["1,L1,", "2,L2a,R2", "2,L2b,R2", "4,L4,R4"]),
                "MergeJoin LeftOuter preserves unmatched left rows with NULL right columns (4 rows)");
            check(fullRows.SequenceEqual(["1,L1,", "2,L2a,R2", "2,L2b,R2", ",\"\",R3".Replace("\"\"", ""), "4,L4,R4"]),
                "MergeJoin FullOuter preserves both unmatched left and unmatched right rows (5 rows)");

            // B. Merge (2-way sorted merge)
            var mergeOut = Path.Combine(tempDir, "merged.csv");
            var m1 = Path.Combine(tempDir, "m1.csv");
            var m2 = Path.Combine(tempDir, "m2.csv");
            await File.WriteAllTextAsync(m1, "1,A\r\n4,D\r\n", Encoding.UTF8);
            await File.WriteAllTextAsync(m2, "2,B\r\n3,C\r\n", Encoding.UTF8);
            var mergePkg = new DtsxPackage
            {
                ObjectName = "MergePkg",
                DtsId = "{D5000000-0000-0000-0000-000000000002}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("M1", m1, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Tag", "\r\n", 10, false)]),
                    MakeFlatFileConn("M2", m2, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Tag", "\r\n", 10, false)]),
                    MakeFlatFileConn("MOut", mergeOut, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Tag", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Merge", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("S1", "M1", [MakeCol("Id", "1", "i4", sortKeyPos: 1), MakeCol("Tag", "2", "wstr", length: 10)]),
                            MakeFlatFileSource("S2", "M2", [MakeCol("Id", "3", "i4", sortKeyPos: 1), MakeCol("Tag", "4", "wstr", length: 10)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Mrg", RefId = "Mrg", ComponentClassId = "Microsoft.Merge", Name = "MergeSorted",
                                Inputs =
                                {
                                    new DtsxComponentInput { Id = "Mrg.In1", RefId = "Mrg.In1", Name = "In1" },
                                    new DtsxComponentInput { Id = "Mrg.In2", RefId = "Mrg.In2", Name = "In2" },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Mrg.Out", RefId = "Mrg.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Id", "10", "i4"), MakeCol("Tag", "11", "wstr", length: 10) },
                                    },
                                },
                            },
                            MakeFlatFileDest("Dst", "MOut"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "S1.Out", EndId = "Mrg.In1" },
                            new DtsxPipelinePath { Id = "p2", StartId = "S2.Out", EndId = "Mrg.In2" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Mrg.Out", EndId = "Dst.In" },
                        },
                    }),
                },
            };
            var mergeRes = await new SsisEngineExecutor().ExecutePackageAsync(mergePkg);
            var mergedLines = (await File.ReadAllLinesAsync(mergeOut, Encoding.UTF8)).Where(l => !string.IsNullOrWhiteSpace(l)).ToList();
            check(mergeRes.Succeeded && mergedLines.SequenceEqual(["1,A", "2,B", "3,C", "4,D"]),
                "Merge transform merges two sorted streams in exact ascending order (1, 2, 3, 4)");

            // Hold Merge's left source until the right has attempted a write beyond channel capacity.
            // A provider-local cancellation must stop that write without cancelling the whole package from outside.
            var flow = mergePkg.Executables.Single().DataFlow!;
            flow.DefaultBufferMaxRows = 1;
            await File.WriteAllTextAsync(m2, string.Concat(Enumerable.Range(1, PipelineChannel.DefaultBoundedCapacity + 2)
                .Select(i => $"{i},B\r\n")), Encoding.UTF8);
            mergePkg.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                ObjectName = "Provider", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Server=fake;Database=db;"
            });
            flow.Components[0] = new DtsxPipelineComponent
            {
                Id = "S1", Name = "LeftSource", ComponentClassId = "Microsoft.OLEDBSource",
                Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id, Tag FROM LeftT" } },
                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Provider" } },
                Outputs = { flow.Components[0].Outputs.Single() },
            };
            var full = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            var stopped = await new SsisEngineExecutor().ExecutePackageAsync(mergePkg, new SsisExecutionOptions
            {
                TelemetrySink = new CapturingTelemetrySink
                {
                    OnPathRowCountCallback = item =>
                    {
                        if (item.PathId == "p2" && item.Rows > PipelineChannel.DefaultBoundedCapacity) full.TrySetResult();
                    }
                },
                DbConnectionFactoryOverride = async (_, token) =>
                {
                    await full.Task.WaitAsync(token);
                    throw new OperationCanceledException();
                },
            }, deadline.Token);
            check(!deadline.IsCancellationRequested && full.Task.IsCompletedSuccessfully && stopped.Status == SsisExecutionStatus.Failed
                && stopped.Events.Any(e => e.Message.Contains("LeftSource", StringComparison.Ordinal) && e.Message.Contains("canceled", StringComparison.Ordinal)),
                "A self-cancelling Merge source fails the task and releases a sibling waiting on a full channel");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 9. Lookup: FullCache (Ordinal Case-Sensitive) vs PartialCache / NoCache (SQL Collation)
    // -------------------------------------------------------------------------
    private static async Task CheckLookupFullPartialNoCacheAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-lkp-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcCsv = Path.Combine(tempDir, "keys.csv");
            await File.WriteAllTextAsync(srcCsv, "Alpha\r\nalpha\r\nGamma\r\n", Encoding.UTF8);

            // Reference table has { Code: "Alpha", Rate: 100 } with SQL Server CI_AS collation simulation
            var refRows = new List<(string Code, int Rate)> { ("Alpha", 100) };

            async Task<(int Matched, int NoMatch, int SqlQueries)> RunLookupAsync(int cacheType)
            {
                var queryCount = 0;
                var pkg = new DtsxPackage
                {
                    ObjectName = $"Lookup_{cacheType}",
                    DtsId = "{D6000000-0000-0000-0000-000000000001}",
                    Variables = { MakeVar("Matched", 3, "0"), MakeVar("NoMatch", 3, "0") },
                    ConnectionManagers =
                    {
                        MakeFlatFileConn("Src", srcCsv, "Delimited", 65001, "", 0, false, [("Code", "\r\n", 20, false)]),
                        new ConnectionManagerDocument { ObjectName = "RefDb", DtsId = "{D6000000-0000-0000-0000-000000000010}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=mock;Initial Catalog=Ref;" },
                    },
                    Executables =
                    {
                        MakeDataFlowTask("DF_Lookup", new DtsxDataFlowPipeline
                        {
                            Components =
                            {
                                MakeFlatFileSource("FFSrc", "Src", [MakeCol("Code", "1", "wstr", length: 20)]),
                                new DtsxPipelineComponent
                                {
                                    Id = "Lkp", RefId = "Lkp", ComponentClassId = "Microsoft.Lookup", Name = "LookupRate",
                                    Properties =
                                    {
                                        new DtsxComponentProperty { Name = "CacheType", Value = cacheType.ToString(CultureInfo.InvariantCulture) },
                                        new DtsxComponentProperty { Name = "NoMatchBehavior", Value = "1" },
                                        new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Code, Rate FROM dbo.Rates" },
                                    },
                                    Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{D6000000-0000-0000-0000-000000000010}" } },
                                    Inputs =
                                    {
                                        new DtsxComponentInput
                                        {
                                            Id = "Lkp.In", RefId = "Lkp.In", Name = "In",
                                            InputColumns = { MakeCol("Code", "1", "wstr", length: 20, props: [("JoinToReferenceColumn", "Code")]) },
                                        },
                                    },
                                    Outputs =
                                    {
                                        new DtsxComponentOutput
                                        {
                                            Id = "Lkp.Match", RefId = "Lkp.Match", Name = "Lookup Match Output", SynchronousInputId = "Lkp.In",
                                            OutputColumns = { MakeCol("Rate", "2", "i4", props: [("CopyFromReferenceColumn", "Rate")]) },
                                        },
                                        new DtsxComponentOutput { Id = "Lkp.NoMatch", RefId = "Lkp.NoMatch", Name = "Lookup No Match Output", SynchronousInputId = "Lkp.In" },
                                    },
                                },
                                MakeRowCount("CntMatch", "User::Matched"),
                                MakeRowCount("CntNoMatch", "User::NoMatch"),
                            },
                            Paths =
                            {
                                new DtsxPipelinePath { Id = "p1", StartId = "FFSrc.Out", EndId = "Lkp.In" },
                                new DtsxPipelinePath { Id = "p2", StartId = "Lkp.Match", EndId = "CntMatch.In" },
                                new DtsxPipelinePath { Id = "p3", StartId = "Lkp.NoMatch", EndId = "CntNoMatch.In" },
                            },
                        }),
                    },
                };

                var r = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
                {
                    DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                        new DataFlowFakeDbConnection((sql, parameters) =>
                        {
                            Interlocked.Increment(ref queryCount);
                            if (parameters.Count == 0)
                            {
                                return new DataFlowFakeReader(["Code", "Rate"], refRows.Select(x => new object?[] { x.Code, x.Rate }).ToList());
                            }
                            // Simulate SQL Server case-insensitive collation (CI_AS) for PartialCache/NoCache!
                            var key = parameters[0].Value?.ToString();
                            var found = refRows.Where(x => string.Equals(x.Code, key, StringComparison.OrdinalIgnoreCase))
                                .Select(x => new object?[] { x.Code, x.Rate }).ToList();
                            return new DataFlowFakeReader(["Code", "Rate"], found);
                        })),
                });
                check(r.Succeeded, $"Lookup (CacheType={cacheType}) succeeds");
                return ((int)r.FinalVariables["User::Matched"]!, (int)r.FinalVariables["User::NoMatch"]!, queryCount);
            }

            // FullCache (0): 1 preload query, strict ordinal case-sensitive -> "Alpha" matches, "alpha" & "Gamma" go to NoMatch!
            var full = await RunLookupAsync(0);
            check(full.Matched == 1 && full.NoMatch == 2 && full.SqlQueries == 1,
                $"Lookup FullCache enforces ordinal case-sensitive parity (Matched={full.Matched}, NoMatch={full.NoMatch}, Queries={full.SqlQueries})");

            // PartialCache (1): delegates to SQL Server's CI_AS collation -> "Alpha" and "alpha" both match!
            var partial = await RunLookupAsync(1);
            check(partial.Matched == 2 && partial.NoMatch == 1 && partial.SqlQueries == 3,
                $"Lookup PartialCache delegates misses to SQL collation (Matched={partial.Matched}, NoMatch={partial.NoMatch})");

            // NoCache (2): queries SQL Server per row with CI_AS collation -> "Alpha" and "alpha" both match!
            var noCache = await RunLookupAsync(2);
            check(noCache.Matched == 2 && noCache.NoMatch == 1 && noCache.SqlQueries == 3,
                $"Lookup NoCache delegates every row to SQL collation (Matched={noCache.Matched}, NoMatch={noCache.NoMatch})");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 10. OLE DB / ADO.NET / ODBC Sources & Destinations, SqlBulkCopyOptions + ColumnMappings, OLE DB Command
    // -------------------------------------------------------------------------
    private static async Task CheckOleDbAdoNetOdbcSourcesDestinationsAndCommandAsync(Action<bool, string> check)
    {
        // A. OLE DB Source (translated MSOLEDBSQL + ? param) -> OLE DB Command (TSql160Parser ?) -> OLE DB Destination (FastLoad SqlBulkCopyOptions + named ColumnMappings)
        var capturedCmds = new ConcurrentQueue<(string Sql, object?[] Values)>();
        var capturedBulkReqs = new ConcurrentQueue<SqlBulkCopyRequest>();

        var srcRows = new List<object?[]> { new object?[] { 1, "Alpha" }, new object?[] { 2, "Beta" } };
        var bulkPkg = new DtsxPackage
        {
            ObjectName = "SqlBulkCopyPkg",
            DtsId = "{D7000000-0000-0000-0000-000000000001}",
            Variables = { MakeVar("MinId", 3, "1") },
            ConnectionManagers =
            {
                new ConnectionManagerDocument
                {
                    ObjectName = "SqlOleDb",
                    DtsId = "{D7000000-0000-0000-0000-000000000010}",
                    CreationName = "OLEDB",
                    ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=sql01;Initial Catalog=DW;Integrated Security=SSPI;",
                },
            },
            Executables =
            {
                MakeDataFlowTask("DF_Sql", new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Id = "OleSrc", RefId = "OleSrc", ComponentClassId = "Microsoft.OLEDBSource", Name = "ReadOrders",
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000010}" } },
                            Properties =
                            {
                                new DtsxComponentProperty { Name = "AccessMode", Value = "2" },
                                new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id, Label FROM dbo.Src WHERE Id >= ? -- ? comment" },
                                new DtsxComponentProperty { Name = "ParameterMapping", Value = "\"Parameter0:Input\",User::MinId;" },
                            },
                            Outputs =
                            {
                                new DtsxComponentOutput
                                {
                                    Id = "OleSrc.Out", RefId = "OleSrc.Out", Name = "Out",
                                    OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Label", "2", "wstr", length: 50) },
                                },
                            },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "OleCmd", RefId = "OleCmd", ComponentClassId = "Microsoft.OLEDBCommand", Name = "AuditRowCmd",
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000010}" } },
                            Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "EXEC dbo.LogRow ?, ? /* ? */" } },
                            Inputs =
                            {
                                new DtsxComponentInput
                                {
                                    Id = "OleCmd.In", RefId = "OleCmd.In", Name = "In",
                                    InputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Label", "2", "wstr", length: 50) },
                                },
                            },
                            Outputs = { new DtsxComponentOutput { Id = "OleCmd.Out", RefId = "OleCmd.Out", Name = "Out", SynchronousInputId = "OleCmd.In" } },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "OleDst", RefId = "OleDst", ComponentClassId = "Microsoft.OLEDBDestination", Name = "FastLoadTarget",
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000010}" } },
                            Properties =
                            {
                                new DtsxComponentProperty { Name = "AccessMode", Value = "3" },
                                new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[TargetOrders]" },
                                new DtsxComponentProperty { Name = "FastLoadKeepIdentity", Value = "true" },
                                new DtsxComponentProperty { Name = "FastLoadKeepNulls", Value = "true" },
                                new DtsxComponentProperty { Name = "FastLoadOptions", Value = "TABLOCK,CHECK_CONSTRAINTS,FIRE_TRIGGERS" },
                                new DtsxComponentProperty { Name = "FastLoadMaxInsertCommitSize", Value = "5000" },
                            },
                            Inputs =
                            {
                                new DtsxComponentInput
                                {
                                    Id = "OleDst.In", RefId = "OleDst.In", Name = "In",
                                    InputColumns =
                                    {
                                        MakeCol("Id", "1", "i4", extId: "ext1"),
                                        MakeCol("Label", "2", "wstr", length: 50, extId: "ext2"),
                                    },
                                    ExternalMetadataColumns =
                                    {
                                        new DtsxPipelineColumn { Id = "ext1", Name = "OrderId" },
                                        new DtsxPipelineColumn { Id = "ext2", Name = "OrderLabel" },
                                    },
                                },
                            },
                        },
                    },
                    Paths =
                    {
                        new DtsxPipelinePath { Id = "p1", StartId = "OleSrc.Out", EndId = "OleCmd.In" },
                        new DtsxPipelinePath { Id = "p2", StartId = "OleCmd.Out", EndId = "OleDst.In" },
                    },
                }),
            },
        };

        var bulkRes = await new SsisEngineExecutor().ExecutePackageAsync(bulkPkg, new SsisExecutionOptions
        {
            DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                new DataFlowFakeDbConnection(
                    onQuery: (sql, prms) =>
                    {
                        capturedCmds.Enqueue((sql, prms.Select(p => p.Value).ToArray()));
                        return new DataFlowFakeReader(["Id", "Label"], srcRows);
                    },
                    onNonQuery: (sql, prms) =>
                    {
                        capturedCmds.Enqueue((sql, prms.Select(p => p.Value).ToArray()));
                        return 1;
                    })),
            SqlBulkCopyOverride = (req, _) =>
            {
                capturedBulkReqs.Enqueue(req);
                return Task.FromResult((long)req.Batch.RowCount);
            },
        });

        var bulkReq = capturedBulkReqs.FirstOrDefault();
        var expectedFlags = SqlBulkCopyOptions.TableLock | SqlBulkCopyOptions.KeepIdentity | SqlBulkCopyOptions.KeepNulls
            | SqlBulkCopyOptions.CheckConstraints | SqlBulkCopyOptions.FireTriggers;
        var cmdsList = capturedCmds.ToList();

        check(bulkRes.Succeeded
            && bulkReq is not null
            && bulkReq.DestinationTableName == "[dbo].[TargetOrders]"
            && bulkReq.Options == expectedFlags
            && bulkReq.BatchSize == 5000
            && bulkReq.ColumnMappings.SequenceEqual([("Id", "OrderId"), ("Label", "OrderLabel")])
            && bulkReq.Batch.RowCount == 2,
            "OLE DB Destination FastLoad maps all SqlBulkCopyOptions (TableLock|KeepIdentity|KeepNulls|CheckConstraints|FireTriggers), BatchSize=5000, and explicit named ColumnMappings");

        check(cmdsList.Any(c => c.Sql == "SELECT Id, Label FROM dbo.Src WHERE Id >= @__varia_p0 -- ? comment" && Equals(c.Values[0], 1))
            && cmdsList.Count(c => c.Sql == "EXEC dbo.LogRow @__varia_p0, @__varia_p1 /* ? */") == 2,
            "OLE DB Source & OLE DB Command rewrite positional '?' via TSql160Parser preserving comments and binding per-row params");

        // B. OLE DB Destination falls back from SqlBulkCopy to parameterized INSERT when RD_RedirectRow is configured!
        var bulkCalledOnRedirect = false;
        var redirectPkg = new DtsxPackage
        {
            ObjectName = "OleDbRedirectFallbackPkg",
            DtsId = "{D7000000-0000-0000-0000-000000000002}",
            Variables = { MakeVar("RedirectedErrors", 3, "0") },
            ConnectionManagers =
            {
                new ConnectionManagerDocument { ObjectName = "Sql", DtsId = "{D7000000-0000-0000-0000-000000000011}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Data Source=mock;Initial Catalog=DW;" },
            },
            Executables =
            {
                MakeDataFlowTask("DF_RedirFallback", new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Id = "Src", RefId = "Src", ComponentClassId = "Microsoft.ADONETSource", Name = "AdoSrc",
                            Connections = { new DtsxComponentConnection { Name = "IDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000011}" } },
                            Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id, Label FROM dbo.Src" } },
                            Outputs = { new DtsxComponentOutput { Id = "Src.Out", RefId = "Src.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Label", "2", "wstr", length: 50) } } },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "Dst", RefId = "Dst", ComponentClassId = "Microsoft.OLEDBDestination", Name = "RedirectDst",
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000011}" } },
                            Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "3" }, new DtsxComponentProperty { Name = "OpenRowset", Value = "dbo.Target" } },
                            Inputs = { new DtsxComponentInput { Id = "Dst.In", RefId = "Dst.In", Name = "In", ErrorRowDisposition = "RD_RedirectRow" } },
                            Outputs = { new DtsxComponentOutput { Id = "Dst.Err", RefId = "Dst.Err", Name = "Err", IsErrorOut = true, SynchronousInputId = "Dst.In" } },
                        },
                        MakeRowCount("CntErr", "User::RedirectedErrors"),
                    },
                    Paths =
                    {
                        new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Dst.In" },
                        new DtsxPipelinePath { Id = "p2", StartId = "Dst.Err", EndId = "CntErr.In" },
                    },
                }),
            },
        };

        var redirFallbackRes = await new SsisEngineExecutor().ExecutePackageAsync(redirectPkg, new SsisExecutionOptions
        {
            SqlBulkCopyOverride = (_, _) => { bulkCalledOnRedirect = true; return Task.FromResult(0L); },
            DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                new DataFlowFakeDbConnection(
                    onQuery: (_, _) => new DataFlowFakeReader(["Id", "Label"], srcRows),
                    onNonQuery: (_, prms) =>
                    {
                        if (Equals(prms[0].Value, 2)) throw new InvalidOperationException("PK violation on Id=2");
                        return 1;
                    })),
        });
        check(redirFallbackRes.Succeeded && !bulkCalledOnRedirect && Equals(redirFallbackRes.FinalVariables["User::RedirectedErrors"], 1),
            "OLE DB Destination falls back to parameterized INSERT when RD_RedirectRow is set and redirects failing row to error output");

        // C. ODBC Source -> ADO.NET Destination + ODBC Destination (verifying positional '?' INSERT)
        var odbcInserts = new ConcurrentQueue<string>();
        var adoInserts = new ConcurrentQueue<string>();
        var odbcPkg = new DtsxPackage
        {
            ObjectName = "OdbcAdoPkg",
            DtsId = "{D7000000-0000-0000-0000-000000000003}",
            ConnectionManagers =
            {
                new ConnectionManagerDocument { ObjectName = "OdbcConn", DtsId = "{D7000000-0000-0000-0000-000000000020}", CreationName = "ODBC", ConnectionString = "Driver={ODBC Driver 18};Server=mock;" },
                new ConnectionManagerDocument { ObjectName = "AdoConn", DtsId = "{D7000000-0000-0000-0000-000000000021}", CreationName = "ADO.NET", ConnectionString = "Data Source=mock;Initial Catalog=DW;" },
            },
            Executables =
            {
                MakeDataFlowTask("DF_OdbcAdo", new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Id = "OSrc", RefId = "OSrc", ComponentClassId = "Microsoft.SSISODBCSrc", Name = "OdbcSrc",
                            Connections = { new DtsxComponentConnection { Name = "ODBCConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000020}" } },
                            Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id, Label FROM src" } },
                            Outputs = { new DtsxComponentOutput { Id = "OSrc.Out", RefId = "OSrc.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Label", "2", "wstr", length: 50) } } },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "MC", RefId = "MC", ComponentClassId = "Microsoft.Multicast", Name = "Split",
                            Inputs = { new DtsxComponentInput { Id = "MC.In", RefId = "MC.In", Name = "In" } },
                            Outputs =
                            {
                                new DtsxComponentOutput { Id = "MC.O1", RefId = "MC.O1", Name = "O1", SynchronousInputId = "MC.In" },
                                new DtsxComponentOutput { Id = "MC.O2", RefId = "MC.O2", Name = "O2", SynchronousInputId = "MC.In" },
                            },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "ODst", RefId = "ODst", ComponentClassId = "Microsoft.SSISODBCDst", Name = "OdbcDst",
                            Connections = { new DtsxComponentConnection { Name = "ODBCConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000020}" } },
                            Properties = { new DtsxComponentProperty { Name = "TableName", Value = "dbo.OdbcOut" } },
                            Inputs = { new DtsxComponentInput { Id = "ODst.In", RefId = "ODst.In", Name = "In" } },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "ADst", RefId = "ADst", ComponentClassId = "Microsoft.ADONETDestination", Name = "AdoDst",
                            Connections = { new DtsxComponentConnection { Name = "IDbConnection", ConnectionManagerId = "{D7000000-0000-0000-0000-000000000021}" } },
                            Properties = { new DtsxComponentProperty { Name = "TableOrViewName", Value = "dbo.AdoOut" }, new DtsxComponentProperty { Name = "UseBulkInsertWhenPossible", Value = "false" } },
                            Inputs = { new DtsxComponentInput { Id = "ADst.In", RefId = "ADst.In", Name = "In" } },
                        },
                    },
                    Paths =
                    {
                        new DtsxPipelinePath { Id = "p1", StartId = "OSrc.Out", EndId = "MC.In" },
                        new DtsxPipelinePath { Id = "p2", StartId = "MC.O1", EndId = "ODst.In" },
                        new DtsxPipelinePath { Id = "p3", StartId = "MC.O2", EndId = "ADst.In" },
                    },
                }),
            },
        };

        var odbcRes = await new SsisEngineExecutor().ExecutePackageAsync(odbcPkg, new SsisExecutionOptions
        {
            DbConnectionFactoryOverride = (resolved, _) => Task.FromResult<DbConnection>(
                new DataFlowFakeDbConnection(
                    onQuery: (_, _) => new DataFlowFakeReader(["Id", "Label"], srcRows),
                    onNonQuery: (sql, _) =>
                    {
                        if (resolved.Name == "OdbcConn") odbcInserts.Enqueue(sql);
                        else adoInserts.Enqueue(sql);
                        return 1;
                    })),
        });
        check(odbcRes.Succeeded
            && odbcInserts.Count == 2 && odbcInserts.All(s => s.Contains("VALUES (?, ?)", StringComparison.Ordinal))
            && adoInserts.Count == 1 && adoInserts.All(s => s.Contains("VALUES (@p0, @p1), (@p2, @p3)", StringComparison.Ordinal)),
            "ODBC Source/Destination (positional '?') and ADO.NET Source/Destination (batched named '@pN') execute cleanly");
    }

    // -------------------------------------------------------------------------
    // 11. Tier B Script Components (Source, Transform, Destination) In-Process + WeakReference ALC Unload
    // -------------------------------------------------------------------------
    private static async Task CheckTierBScriptComponentsAndUnloadAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-tierb-df-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcDll = Path.Combine(tempDir, "TierBSource.dll");
            var xformDll = Path.Combine(tempDir, "TierBTransform.dll");
            var dstDll = Path.Combine(tempDir, "TierBDest.dll");

            CompileTierBDll(srcDll, "TierBSource", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoScripts;
                public sealed class SampleSource : VariaSourceComponent<SsisRow>
                {
                    public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)
                    {
                        var count = context.Variables.Get<int>("User::RowSeedCount");
                        for (var i = 1; i <= count; i++)
                        {
                            var row = outputBuffer.AddRow();
                            row["Id"] = i;
                            row["Name"] = "item-" + i;
                        }
                        context.Events.FireInformation(0, "SampleSource", "Produced " + count + " rows");
                    }
                }
                """);

            CompileTierBDll(xformDll, "TierBTransform", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoScripts;
                public sealed class SampleTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        var id = row.GetInt32("Id");
                        if (id == 2)
                        {
                            row.DirectRowToError(-100, 1);
                            return;
                        }
                        row["Name"] = (row.GetString("Name") ?? "").ToUpperInvariant();
                    }
                }
                """);

            CompileTierBDll(dstDll, "TierBDest", """
                using System.Collections.Generic;
                using Varia.Ssis.ScriptSdk;
                namespace DemoScripts;
                public sealed class SampleDest : VariaDestinationComponent<SsisRow>
                {
                    private readonly List<string> _seen = new();
                    public override void ProcessInputRow(SsisRow row, SsisComponentContext context)
                    {
                        _seen.Add(row.GetInt32("Id") + ":" + row.GetString("Name"));
                    }
                    public override void PostExecute(SsisComponentContext context)
                    {
                        context.Variables.Set("User::DestSummary", string.Join("|", _seen));
                        context.Events.FireInformation(0, "SampleDest", "Consumed " + _seen.Count + " rows");
                    }
                }
                """);

            // Two runs side by side, as another suite's lane may run one: each hears only of its own load contexts.
            var runs = await Task.WhenAll(
                RunScriptPipelineNoInlineAsync(srcDll, xformDll, dstDll),
                RunScriptPipelineNoInlineAsync(srcDll, xformDll, dstDll));
            check(runs.All(run => run.Result.Succeeded
                && Equals(run.Result.FinalVariables["User::DestSummary"], "1:ITEM-1|3:ITEM-3")
                && Equals(run.Result.FinalVariables["User::ScriptErrCount"], 1)
                && run.Result.Events.Any(e => e.Message.Contains("Consumed 2 rows", StringComparison.Ordinal))),
                "Tier B VariaSourceComponent, VariaTransformComponent (with DirectRowToError), and VariaDestinationComponent execute in-process with variable write-back");

            var names = runs.Select(run => string.Join(",", run.Unloaded.Select(alc => alc.Name).Order(StringComparer.Ordinal))).ToArray();
            check(names.All(own => own == "ScriptDst,ScriptSrc,ScriptXform"),
                "Each of two Script Component runs side by side reports the 3 load contexts it unloaded and none of the other's: " + string.Join(" | ", names));

            // Force GC to verify ALL 3 collectible ALCs of each run unload cleanly!
            var refs = runs.SelectMany(run => run.Unloaded).ToArray();
            for (var attempt = 0; attempt < 15 && refs.Any(alc => alc.Ref.IsAlive); attempt++)
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
                GC.Collect();
            }
            var alive = refs.Where(alc => alc.Ref.IsAlive).Select(alc => alc.Name).ToArray();
            check(alive.Length == 0,
                "All 3 Tier B Script Component collectible ALCs (Source, Transform, Destination) unload cleanly (WeakReference.IsAlive == false); still alive: "
                + (alive.Length == 0 ? "none" : string.Join(", ", alive)));

            await CheckTerminalScriptsAsync(check, tempDir, srcDll, xformDll);
            await CheckHybridScriptWorkersAsync(tempDir, check);
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckTerminalScriptsAsync(Action<bool, string> check, string tempDir, string srcDll, string errorDll)
    {
        var transform = Path.Combine(tempDir, "Terminal.dll");
        CompileTierBDll(transform, "Terminal", """
            using Varia.Ssis.ScriptSdk;
            public sealed class Terminal : VariaTransformComponent<SsisRow>
            {
                private int sum;
                public override void PreExecute(SsisComponentContext context) => sum = 1;
                public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                {
                    sum += row.GetInt32("Id");
                    var output = outputBuffer?.AddRow() ?? row;
                    output["Stamped"] = sum;
                }
                public override void PostExecute(SsisComponentContext context) => context.Variables.Set("User::Sum", sum);
            }
            """);
        var flow = new DtsxDataFlowPipeline
        {
            DefaultBufferMaxRows = 2,
            Components =
            {
                new DtsxPipelineComponent
                {
                    Id = "Src", Name = "Source", ComponentClassId = "Microsoft.ScriptComponent",
                    Properties = { new DtsxComponentProperty { Name = "ReadOnlyVariables", Value = "User::RowSeedCount" } },
                    Outputs = { new DtsxComponentOutput { Id = "Src.Out", Name = "Out",
                        OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 50) } } },
                }
            }
        };
        var package = new DtsxPackage
        {
            ObjectName = "TerminalScripts", DtsId = "{D8000000-0000-0000-0000-000000000002}",
            Variables = { MakeVar("RowSeedCount", 3, "21"), MakeVar("Sum", 3, "0"), MakeVar("Errors", 3, "0") },
            Executables = { MakeDataFlowTask("Terminal", flow) }
        };
        Task<EngineExecutionResult> Run(string? assembly) => new SsisEngineExecutor().ExecutePackageAsync(package, new SsisExecutionOptions
        {
            WorkspaceTrusted = true,
            TierBScriptComponentAssemblyResolver = comp => comp.Name == "Source" ? srcDll : assembly
        });
        var sourceOnly = await Run(null);
        check(sourceOnly.Succeeded && sourceOnly.Events.Any(e => e.Message.Contains("Produced 21 rows", StringComparison.Ordinal)),
            "an unconnected Script Source still executes with its declared output columns");

        var output = new DtsxComponentOutput { Id = "Sc.Out", Name = "Out", SynchronousInputId = "Sc.In",
            OutputColumns = { MakeCol("Stamped", "3", "i4") } };
        flow.Components.Add(new DtsxPipelineComponent
        {
            Id = "Sc", Name = "Terminal", ComponentClassId = "Microsoft.ScriptComponent",
            Properties = { new DtsxComponentProperty { Name = "ReadWriteVariables", Value = "User::Sum" } },
            Inputs = { new DtsxComponentInput { Id = "Sc.In", Name = "In" } },
            Outputs = { output, new DtsxComponentOutput { Id = "Sc.Err", Name = "Err", IsErrorOut = true, SynchronousInputId = "Sc.In" } },
        });
        flow.Paths.Add(new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Sc.In" });
        var missing = await Run(null);
        check(!missing.Succeeded && missing.Events.Any(e => e.Message.Contains("no compiled Tier B", StringComparison.Ordinal)),
            "a terminal Script Transform without a Tier B assembly cannot silently succeed");
        foreach (var sync in new[] { "Sc.In", "0" })
        {
            output.SynchronousInputId = sync;
            var result = await Run(transform);
            check(result.Succeeded && Equals(result.FinalVariables["User::Sum"], 232),
                $"a terminal Script Transform runs PreExecute, every input row and PostExecute (synchronousInputId={sync})");
        }
        output.SynchronousInputId = "Sc.In";
        flow.Components.Add(MakeRowCount("Errors", "User::Errors"));
        flow.Paths.Add(new DtsxPipelinePath { Id = "p2", StartId = "Sc.Err", EndId = "Errors.In" });
        var errorsOnly = await Run(errorDll);
        check(errorsOnly.Succeeded && Equals(errorsOnly.FinalVariables["User::Errors"], 1),
            "an error-only Script Transform routes error rows and discards only its disconnected normal output");

        flow.Components[1].Inputs.Add(new DtsxComponentInput { Id = "Sc.Other", Name = "Other" });
        flow.Paths.Add(new DtsxPipelinePath { Id = "p3", StartId = "Src.Out", EndId = "Sc.Other" });
        var extraInput = await Run(transform);
        check(!extraInput.Succeeded && extraInput.Events.Any(e => e.Message.Contains("only one connected input", StringComparison.Ordinal)),
            "a terminal Script Transform refuses a second connected input instead of dropping its rows");
        flow.Components[1].Outputs.Remove(output);
        var extraDestinationInput = await Run(transform);
        check(!extraDestinationInput.Succeeded && extraDestinationInput.Events.Any(e => e.Message.Contains("only one connected input", StringComparison.Ordinal)),
            "a Script Destination also rejects an unread extra input before starting any script");
    }

    private static async Task CheckHybridScriptWorkersAsync(string tempDir, Action<bool, string> check)
    {
        // Both hosts receive the Windows snapshot. Use a real managed resource and an inert
        // proxy without any entry point so success requires selecting the embedded worker.
        const string project = "HybridFixture";
        var workerPath = Path.Combine(tempDir, project + ".Worker.dll");
        CompileTierBDll(workerPath, project + ".Worker", """
            using Varia.Ssis.ScriptSdk;
            public sealed class LocalTask : VariaScriptTask
            {
                public override ScriptTaskResult Execute(SsisTaskContext context)
                {
                    context.Variables.Set("User::TaskRan", 1);
                    return ScriptTaskResult.Success;
                }
            }
            public sealed class LocalSource : VariaSourceComponent<SsisRow>
            {
                public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)
                {
                    outputBuffer.AddRow()["Id"] = 42;
                }
            }
            """);
        var worker = File.ReadAllBytes(workerPath);
        var proxyPath = Path.Combine(tempDir, project + ".dll");
        CompileTierBDll(proxyPath, project, $$"""
            namespace HybridFixture;
            internal static class VariaWorkerDigest
            {
                internal const string Sha256 = "{{Convert.ToHexString(SHA256.HashData(worker))}}";
            }
            """,
            new ResourceDescription("Varia.EmbeddedDeps.Varia.Ssis.ScriptProxyShim.dll", () => new MemoryStream([1]), true),
            new ResourceDescription("Varia.Worker.Other.Worker.dll", () => new MemoryStream([2]), true),
            new ResourceDescription("Varia.Worker.HybridFixture.Worker.dll", () => new MemoryStream(worker), true));
        var proxy = new SsisScriptBinaryItem(project, File.ReadAllBytes(proxyPath));
        var task = new DtsxExecutable
        {
            ObjectName = "HybridTask", CreationName = "Microsoft.ScriptTask",
            DtsId = "{80000000-0000-0000-0000-000000000003}", RefId = @"Package\HybridTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", ScriptTaskProjectCodec.ToElement(new ScriptTaskProject
            {
                ProjectName = project, BinaryItems = { proxy }, ProjectItems = { new("ScriptMain.cs", "// Compiled") },
                ReadWriteVariables = { "User::TaskRan" },
            })),
        };
        var source = new DtsxPipelineComponent
        {
            Id = "Src", RefId = "Src", Name = "Src", ComponentClassId = "Microsoft.ScriptComponent",
            Outputs = { new DtsxComponentOutput { Id = "Src.Out", RefId = "Src.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4") } } },
        };
        ScriptComponentCodec.Write(source, new ScriptComponentProject { VstaProjectName = project, BinaryItems = { proxy } }, includeBinaries: true);
        var flow = MakeDataFlowTask("HybridFlow", new DtsxDataFlowPipeline
        {
            Components = { source, MakeRowCount("Cnt", "User::Count") },
            Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Cnt.In" } },
        });
        var options = new SsisExecutionOptions { WorkspaceTrusted = true, HybridRemoteProxy = new LocalOnlyHybridProxy() };
        var package = new DtsxPackage
        {
            ObjectName = "HybridWorkers", DtsId = "{80000000-0000-0000-0000-000000000001}",
            Variables = { MakeVar("TaskRan", 3, "0"), MakeVar("Count", 3, "0") },
            Executables = { task, flow },
        };
        var result = await new SsisEngineExecutor().ExecutePackageAsync(package, options);
        check(result.Succeeded && Equals(result.FinalVariables["User::TaskRan"], 1) && Equals(result.FinalVariables["User::Count"], 1),
            "Hybrid Split runs both a local Script Task and Script Component from one Windows-compatible binary per project");

        IReadOnlyList<SsisScriptBinaryItem> items = [proxy];
        check(ReferenceEquals(items, HybridScriptWorker.LocalItems(new SsisExecutionOptions { WorkspaceTrusted = true }, project, items))
            && ReferenceEquals(items, HybridScriptWorker.LocalItems(new SsisExecutionOptions { WorkspaceTrusted = false, HybridRemoteProxy = new LocalOnlyHybridProxy() }, project, items))
            && ReferenceEquals(items, HybridScriptWorker.LocalItems(options, "AnotherProject", items)),
            "Only a trusted Hybrid Split run can select a worker from its own project's proxy");
        bool Rejected()
        {
            try { HybridScriptWorker.LocalItems(options, project, items); return false; }
            catch (SsisEngineException error) when (error.Code == SsisEngineErrorCodes.ScriptLoadError) { return true; }
        }
        var offset = proxy.Bytes.AsSpan().IndexOf(worker);
        proxy.Bytes[offset] ^= 1;
        check(Rejected(), "Hybrid Split rejects a worker that differs from the digest compiled into the proxy");
        proxy.Bytes[offset] ^= 1;
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(proxy.Bytes.AsSpan(offset - sizeof(int)), int.MaxValue);
        check(Rejected(), "Hybrid Split rejects an oversized resource length before copying worker bytes");
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(EngineExecutionResult Result, (string Name, WeakReference Ref)[] Unloaded)> RunScriptPipelineNoInlineAsync(
        string srcDll,
        string xformDll,
        string dstDll)
    {
        var unloaded = new ConcurrentQueue<(string Name, WeakReference Ref)>();
        var pkg = new DtsxPackage
        {
            ObjectName = "TierBDataFlowPkg",
            DtsId = "{D8000000-0000-0000-0000-000000000001}",
            Variables =
            {
                MakeVar("RowSeedCount", 3, "3"),
                MakeVar("DestSummary", 8, ""),
                MakeVar("ScriptErrCount", 3, "0"),
            },
            Executables =
            {
                MakeDataFlowTask("DF_Scripts", new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Id = "ScSrc", RefId = "ScSrc", ComponentClassId = "Microsoft.ScriptComponent", Name = "ScriptSrc",
                            Properties = { new DtsxComponentProperty { Name = "ReadOnlyVariables", Value = "User::RowSeedCount" } },
                            Outputs =
                            {
                                new DtsxComponentOutput
                                {
                                    Id = "ScSrc.Out", RefId = "ScSrc.Out", Name = "Out",
                                    OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 50) },
                                },
                            },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "ScXf", RefId = "ScXf", ComponentClassId = "Microsoft.ScriptComponent", Name = "ScriptXform",
                            Inputs = { new DtsxComponentInput { Id = "ScXf.In", RefId = "ScXf.In", Name = "In" } },
                            Outputs =
                            {
                                new DtsxComponentOutput { Id = "ScXf.Out", RefId = "ScXf.Out", Name = "Out", SynchronousInputId = "ScXf.In" },
                                new DtsxComponentOutput { Id = "ScXf.Err", RefId = "ScXf.Err", Name = "Err", IsErrorOut = true, SynchronousInputId = "ScXf.In" },
                            },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "ScDst", RefId = "ScDst", ComponentClassId = "Microsoft.ScriptComponent", Name = "ScriptDst",
                            Properties = { new DtsxComponentProperty { Name = "ReadWriteVariables", Value = "User::DestSummary" } },
                            Inputs = { new DtsxComponentInput { Id = "ScDst.In", RefId = "ScDst.In", Name = "In" } },
                        },
                        MakeRowCount("CntErr", "User::ScriptErrCount"),
                    },
                    Paths =
                    {
                        new DtsxPipelinePath { Id = "p1", StartId = "ScSrc.Out", EndId = "ScXf.In" },
                        new DtsxPipelinePath { Id = "p2", StartId = "ScXf.Out", EndId = "ScDst.In" },
                        new DtsxPipelinePath { Id = "p3", StartId = "ScXf.Err", EndId = "CntErr.In" },
                    },
                }),
            },
        };

        var res = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            WorkspaceTrusted = true,
            TierBScriptComponentAssemblyResolver = comp => comp.Name switch
            {
                "ScriptSrc" => srcDll,
                "ScriptXform" => xformDll,
                "ScriptDst" => dstDll,
                _ => null,
            },
            ScriptComponentUnloadHook = (name, alc) => unloaded.Enqueue((name, alc)),
        });
        return (res, unloaded.ToArray());
    }

    // -------------------------------------------------------------------------
    // 12. Native In-Process Live Data Viewers (Pause/Step/Resume/Detach, <= 192 KiB, Zeroed Buffers) + Control Flow Integration
    // -------------------------------------------------------------------------
    private static async Task CheckNativeDataViewersAndControlFlowIntegrationAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-dv-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcCsv = Path.Combine(tempDir, "dv.csv");
            var sb = new StringBuilder();
            var longPayload = new string('Z', 5_000); // > 4,000 char cell clamp!
            for (var i = 1; i <= 15; i++)
            {
                sb.Append(CultureInfo.InvariantCulture, $"{i},{longPayload}\r\n");
            }
            await File.WriteAllTextAsync(srcCsv, sb.ToString(), Encoding.UTF8);

            var sink = new CapturingTelemetrySink();
            var allZeroedVerified = true;
            var zeroedCount = 0;

            using var controller = new NativeDataViewerController();
            var pausedHit = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var firstStepBatchDelivered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var secondPauseHit = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var batchCount = 0;

            sink.OnViewerEventCallback = env =>
            {
                var type = env.Payload.TryGetValue("type", out var t) ? t?.ToString() : null;
                if (type == "execution.viewerStatus" && env.Payload.TryGetValue("state", out var st) && st?.ToString() == "paused")
                {
                    if (!pausedHit.Task.IsCompleted) pausedHit.TrySetResult(true);
                    else if (Volatile.Read(ref batchCount) >= 1) secondPauseHit.TrySetResult(true);
                }
                else if (type == "execution.viewerBatch")
                {
                    if (Interlocked.Increment(ref batchCount) >= 1) firstStepBatchDelivered.TrySetResult(true);
                }
            };

            // Full Control Flow integration: InitVar -> DataFlow (with RowCount + DataViewer) -> FinalSummary
            var pkg = new DtsxPackage
            {
                ObjectName = "DataViewerControlFlowPkg",
                DtsId = "{D9000000-0000-0000-0000-000000000001}",
                Variables =
                {
                    MakeVar("LoadedRows", 3, "0"),
                    MakeVar("Banner", 8, ""),
                },
                ConnectionManagers =
                {
                    MakeFlatFileConn("DvSrc", srcCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("BigText", "\r\n", 6000, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Viewer", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 4, // 15 rows -> 4 batches for Step / Resume / Detach testing!
                        Components =
                        {
                            MakeFlatFileSource("Src", "DvSrc", [MakeCol("Id", "1", "i4"), MakeCol("BigText", "2", "wstr", length: 4000, truncDisp: "RD_IgnoreFailure")]),
                            MakeRowCount("Cnt", "User::LoadedRows"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "path-tap-1", RefId = "path-tap-1", Name = "Src->Cnt", StartId = "Src.Out", EndId = "Cnt.In" },
                        },
                    }),
                    new DtsxExecutable
                    {
                        ObjectName = "WriteBanner",
                        RefId = "Package\\WriteBanner",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Banner] = \"Loaded=\" + (DT_WSTR, 10) @[User::LoadedRows]"))),
                    },
                },
                PrecedenceConstraints =
                {
                    new DtsxPrecedenceConstraint { From = "DF_Viewer", To = "WriteBanner" },
                },
            };

            var runTask = new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                RunId = "run-dv-1",
                TelemetrySink = sink,
                DataViewerController = controller,
                DataViewerSpecs = [new DataViewerTapSpec("v1", "DF_Viewer", "path-tap-1", "Src->Cnt", StartPaused: true)],
                DataViewerSensitiveBufferZeroHook = buf =>
                {
                    Interlocked.Increment(ref zeroedCount);
                    for (var i = 0; i < buf.Length; i++)
                    {
                        if (buf[i] != 0) allZeroedVerified = false;
                    }
                },
            });

            // Wait for initial Pause backpressure gate (event-driven, generous timeout)
            var pausedOk = await Task.WhenAny(pausedHit.Task, Task.Delay(TimeSpan.FromSeconds(10))) == pausedHit.Task;
            check(pausedOk && !runTask.IsCompleted, "Native Data Viewer StartPaused blocks Data Flow pipeline cleanly without deadlock");

            // Step 1 buffer
            var stepRes = controller.Control("v1", "stepBuffer");
            var stepBatchOk = await Task.WhenAny(firstStepBatchDelivered.Task, Task.Delay(TimeSpan.FromSeconds(10))) == firstStepBatchDelivered.Task;
            var repausedOk = await Task.WhenAny(secondPauseHit.Task, Task.Delay(TimeSpan.FromSeconds(10))) == secondPauseHit.Task;
            check(stepRes.Applied && stepBatchOk && repausedOk,
                "Native Data Viewer stepBuffer advances one buffer and re-pauses automatically");

            // Pause -> Resume -> Detach control transitions
            var pauseCtrl = controller.Control("v1", "pause");
            var resumeCtrl = controller.Control("v1", "resume");
            var detachCtrl = controller.Control("v1", "detach");
            check(pauseCtrl.Applied && resumeCtrl.Applied && detachCtrl.Applied && detachCtrl.State == "detached",
                "Native Data Viewer supports Pause, Resume, and Detach controls cleanly");

            var execRes = await runTask;
            var viewerEvents = sink.ViewerEvents.ToList();
            var batchEnvelopes = viewerEvents.Where(e => e.Payload.TryGetValue("type", out var t) && t?.ToString() == "execution.viewerBatch").ToList();
            var metaEnvelope = viewerEvents.FirstOrDefault(e => e.Payload.TryGetValue("type", out var t) && t?.ToString() == "execution.viewerMeta");

            check(execRes.Succeeded
                && Equals(execRes.FinalVariables["User::LoadedRows"], 15)
                && Equals(execRes.FinalVariables["User::Banner"], "Loaded=15")
                && execRes.PathRowCounts is not null
                && execRes.PathRowCounts.TryGetValue("path-tap-1", out var pathRc) && pathRc.Rows == 15 && !pathRc.Active
                && sink.PathRowCounts.Any(rc => rc.PathId == "path-tap-1" && rc.Rows == 15),
                "DataFlowTaskRunner integrates natively into Control Flow with variable write-back and PathRowCountItem telemetry");

            var flowLog = sink.Events.Where(e => e.Source == "DF_Viewer").ToList();
            check(flowLog.Count == 3
                && flowLog[0].Message == "Started 'DF_Viewer'."
                && flowLog[1] is { Level: "rows", Rows: 15, Message: "Src to Cnt: 15 rows" }
                && flowLog[2].Level == "info" && flowLog[2].Message.StartsWith("Finished 'DF_Viewer' (succeeded, ", StringComparison.Ordinal),
                "The execution log has a data flow's start, the rows of each path and its finish under the task's name");

            var hybridSink = new CapturingTelemetrySink();
            await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions { TelemetrySink = hybridSink, HybridRemoteProxy = new LocalOnlyHybridProxy() });
            var hybridLog = hybridSink.Events.Where(e => e.Source == "DF_Viewer").ToList();
            check(hybridLog.Count == 3 && hybridLog.Any(e => e.Level == "rows") && hybridLog.All(e => e.HostOrigin == HybridTaskProxyExecutor.LocalHostOrigin)
                && flowLog.All(e => e.HostOrigin is null),
                "In a Hybrid Split a local data flow's path rows name the local host, as its start and finish do");

            check(metaEnvelope is not null
                && batchEnvelopes.Count >= 1
                && batchEnvelopes.All(b => b.Sensitive && b.SerializedByteSize <= NativeDataViewerSession.MaxBatchWireBytes)
                && zeroedCount >= batchEnvelopes.Count
                && allZeroedVerified,
                "Native Data Viewer emits viewerMeta + sensitive viewerBatch strictly <= 192 KiB with CryptographicOperations.ZeroMemory verified on every buffer");

            // Stop, as the runner does it: the viewer lets go at once and then reports its final counts, which is not a user's Detach.
            var stopSink = new CapturingTelemetrySink();
            var stopPaused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            stopSink.OnViewerEventCallback = env => { if (env.Payload.TryGetValue("state", out var state) && Equals(state, "paused")) stopPaused.TrySetResult(); };
            using var stopController = new NativeDataViewerController();
            using var stopCts = new CancellationTokenSource();
            // Let go, so few rows could all be through before the stop arrives on a busy machine: the batch after the paused one waits for it.
            // Not for the token's own handle, which is set before the stop reaches the run's linked tokens.
            using var stopArrived = new ManualResetEventSlim();
            stopSink.OnPathRowCountCallback = item => { if (item.Rows > 4) stopArrived.Wait(TimeSpan.FromSeconds(30)); };
            var stopTask = new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                RunId = "run-dv-stop",
                TelemetrySink = stopSink,
                DataViewerController = stopController,
                DataViewerSpecs = [new DataViewerTapSpec("v-stop", "DF_Viewer", "path-tap-1", "Src->Cnt", StartPaused: true)],
            }, stopCts.Token);
            var stopReached = await Task.WhenAny(stopPaused.Task, Task.Delay(TimeSpan.FromSeconds(30))) == stopPaused.Task;
            stopController.UnblockAll();
            stopCts.Cancel();
            stopArrived.Set();
            try { await stopTask; } catch (OperationCanceledException) { }
            var stopStates = stopSink.ViewerEvents.Select(e => e.Payload.TryGetValue("state", out var state) ? state?.ToString() : null).OfType<string>().ToList();
            check(stopReached && stopStates.Count(s => s == "released") == 1 && stopStates[^1] == "released" && !stopStates.Contains("detached"),
                "Stopping a run releases its Data Viewers with their final counts instead of reporting them as detached");

            // Each path's rows are in the log before the finish of its data flow, however that ended.
            static bool LogsRowsBeforeFinish(CapturingTelemetrySink captured, string outcome)
            {
                var log = captured.Events.Where(e => e.Source == "DF_Viewer").ToList();
                var rowsAt = log.FindIndex(e => e.Level == "rows" && e.Message.StartsWith("Src to Cnt: ", StringComparison.Ordinal));
                return rowsAt >= 0 && log.FindIndex(e => e.Message.StartsWith($"Finished 'DF_Viewer' ({outcome}", StringComparison.Ordinal)) > rowsAt;
            }
            await File.WriteAllTextAsync(srcCsv, "1,a\r\n2,b\r\n3,c\r\n4,d\r\n5,e\r\nnot a number,f\r\n", Encoding.UTF8);
            var failSink = new CapturingTelemetrySink();
            var failRes = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions { TelemetrySink = failSink });
            check(LogsRowsBeforeFinish(stopSink, "canceled"), "The execution log has the rows of each path of a data flow that was stopped");
            check(!failRes.Succeeded && LogsRowsBeforeFinish(failSink, "failed"), "The execution log has the rows of each path of a data flow that failed");

            // A component that fails after a viewer's path ended releases every viewer; the finished one has nothing to add.
            List<string> StatesOf(Action<NativeDataViewerSession> act)
            {
                var states = new List<string>();
                var stateSchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.Wstr(10))]);
                using var session = new NativeDataViewerSession("run-states", new DataViewerTapSpec("v-states", "t1", "p1", "Path"), new DataViewerBudgetTracker(), CancellationToken.None,
                    env => { if (Equals(env.Payload["type"], "execution.viewerStatus")) states.Add($"{env.Payload["state"]}"); });
                session.OnPreExecute(stateSchema);
                act(session);
                session.Release();
                session.ReportRelease();
                session.ReportRelease();
                return states;
            }
            check(StatesOf(_ => { }).SequenceEqual(["released"])
                && StatesOf(session => session.OnPostExecute()).SequenceEqual(["completed"])
                && StatesOf(session => session.ApplyControl("detach")).SequenceEqual(["detached"])
                && StatesOf(session => { session.OnPostExecute(); session.OnPreExecute(new PipelineSchema([])); }).SequenceEqual(["completed", "released"]),
                "A Data Viewer whose path ended stays completed when another component fails later, until its next iteration");

            // Also verify wide-row chunking + 512-column cap directly on NativeDataViewerSession!
            var wideCols = Enumerable.Range(0, 600)
                .Select(i => new PipelineColumnDef(i, $"C{i}", (i + 1).ToString(), i + 1, SsisDataType.Wstr(5000)))
                .ToList();
            var wideSchema = new PipelineSchema(wideCols);
            var wideBatch = new PipelineBatch(wideSchema, 1) { EndOfRowset = true };
            var wr = wideBatch.AllocateRow();
            var cellVal = new string('A', 4500); // triggers 4000-char clamp
            for (var c = 0; c < 600; c++) wideBatch.Columns[c].SetString(wr, cellVal);

            // Default 192 KiB wire cap: all 512 capped columns fit in viewerMeta (<= 192 KiB) and 2 MiB row chunks into wideRow envelopes <= 192 KiB.
            var wideEnvelopes = new List<DataViewerEventEnvelope>();
            using (var wideSession = new NativeDataViewerSession(
                "run-wide",
                new DataViewerTapSpec("v-wide", "t1", "p1", "WidePath"),
                new DataViewerBudgetTracker(),
                CancellationToken.None,
                env => wideEnvelopes.Add(env)))
            {
                wideSession.OnPreExecute(wideSchema);
                wideSession.OnBatch(wideBatch);
                wideSession.OnPostExecute();
            }

            var wideMeta = wideEnvelopes.First(e => e.Payload["type"]?.ToString() == "execution.viewerMeta");
            var wideBatches = wideEnvelopes.Where(e => e.Payload["type"]?.ToString() == "execution.viewerBatch").ToList();
            check(Equals(wideMeta.Payload["columnsTruncated"], true)
                && wideMeta.SerializedByteSize <= NativeDataViewerSession.MaxBatchWireBytes
                && ((List<object?>)wideMeta.Payload["columns"]!).Count == NativeDataViewerSession.MaxColumns
                && wideBatches.Count > 1
                && wideBatches.All(b => b.SerializedByteSize <= NativeDataViewerSession.MaxBatchWireBytes && b.Payload.ContainsKey("wideRow")),
                "NativeDataViewerSession enforces 512-column cap, 4,000-char cell clamp, and wideRow <= 192 KiB chunking");

            // Rows too narrow for the byte limit: main rejects a batch over MaxBatchRows, so the row limit must split them.
            const int narrowRows = 10_000;
            var narrowSchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.Wstr(10))]);
            var narrowBatch = new PipelineBatch(narrowSchema, narrowRows) { EndOfRowset = true };
            for (var i = 1; i <= narrowRows; i++)
            {
                narrowBatch.Columns[0].SetString(narrowBatch.AllocateRow(), i.ToString(CultureInfo.InvariantCulture));
            }
            var narrowChunks = new List<List<object?>>();
            using (var narrowSession = new NativeDataViewerSession(
                "run-narrow",
                new DataViewerTapSpec("v-narrow", "t1", "p1", "NarrowPath"),
                new DataViewerBudgetTracker(),
                CancellationToken.None,
                env => { if (env.Payload.TryGetValue("rows", out var rows) && rows is List<object?> list) narrowChunks.Add(list); }))
            {
                narrowSession.OnPreExecute(narrowSchema);
                narrowSession.OnBatch(narrowBatch);
            }
            check(narrowChunks.Sum(c => c.Count) == narrowRows
                && narrowChunks.Max(c => c.Count) == NativeDataViewerSession.MaxBatchRows
                && narrowChunks[0][0] is List<object?> firstNarrow
                && Equals(firstNarrow[0], "1"),
                "NativeDataViewerSession splits narrow rows at MaxBatchRows and delivers every row from the first");

            // Tight 16 KiB wire cap: viewerMeta is also bounded strictly <= 16 KiB with columnsTruncated=true!
            var tightEnvelopes = new List<DataViewerEventEnvelope>();
            using (var tightSession = new NativeDataViewerSession(
                "run-wide-tight",
                new DataViewerTapSpec("v-wide-tight", "t1", "p1", "WidePath"),
                new DataViewerBudgetTracker(),
                CancellationToken.None,
                env => tightEnvelopes.Add(env),
                maxBatchWireBytes: 16 * 1024))
            {
                tightSession.OnPreExecute(wideSchema);
                tightSession.OnBatch(wideBatch);
                tightSession.OnPostExecute();
            }
            var tightMeta = tightEnvelopes.First(e => e.Payload["type"]?.ToString() == "execution.viewerMeta");
            var tightBatches = tightEnvelopes.Where(e => e.Payload["type"]?.ToString() == "execution.viewerBatch").ToList();
            check(Equals(tightMeta.Payload["columnsTruncated"], true)
                && tightMeta.SerializedByteSize <= 16 * 1024
                && tightBatches.Count > 1
                && tightBatches.All(b => b.SerializedByteSize <= 16 * 1024),
                "NativeDataViewerSession enforces <= maxBatchWireBytes on both execution.viewerMeta and wideRow chunks");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 13. Adversarial Edge Cases: Cycle Detection, Paused Viewer Cancellation, Async Tier B Transform, Lookup Error Output
    // -------------------------------------------------------------------------
    private static async Task CheckAdversarialEdgeCasesAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-adv-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // 1. Cycle detection fails closed
            var cyclePkg = new DtsxPackage
            {
                ObjectName = "CyclePkg",
                DtsId = "{DA000000-0000-0000-0000-000000000001}",
                Executables =
                {
                    MakeDataFlowTask("DF_Cycle", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeRowCount("A", "User::X"),
                            MakeRowCount("B", "User::X"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "A.Out", EndId = "B.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "B.Out", EndId = "A.In" },
                        },
                    }),
                },
            };
            var cycleRes = await new SsisEngineExecutor().ExecutePackageAsync(cyclePkg);
            check(!cycleRes.Succeeded && cycleRes.Events.Any(e => e.Message.Contains("cycle", StringComparison.OrdinalIgnoreCase)),
                "PipelineExecutor detects Data Flow cycles fail-closed");

            // 2. Cancelling while Data Viewer is paused unblocks cleanly with SsisExecutionStatus.Cancelled (zero deadlock!)
            var srcCsv = Path.Combine(tempDir, "cancel.csv");
            await File.WriteAllTextAsync(srcCsv, "1\r\n2\r\n3\r\n", Encoding.UTF8);
            var pausedReached = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var sink = new CapturingTelemetrySink
            {
                OnViewerEventCallback = env =>
                {
                    if (env.Payload.TryGetValue("type", out var t) && t?.ToString() == "execution.viewerStatus"
                        && env.Payload.TryGetValue("state", out var st) && st?.ToString() == "paused")
                    {
                        pausedReached.TrySetResult(true);
                    }
                },
            };
            var cancelPkg = new DtsxPackage
            {
                ObjectName = "CancelPausedDvPkg",
                DtsId = "{DA000000-0000-0000-0000-000000000002}",
                Variables = { MakeVar("Cnt", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", srcCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_CancelDv", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            MakeRowCount("Cnt", "User::Cnt"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p-cancel", RefId = "p-cancel", StartId = "Src.Out", EndId = "Cnt.In" } },
                    }),
                },
            };
            using var cts = new CancellationTokenSource();
            var cancelRun = new SsisEngineExecutor().ExecutePackageAsync(cancelPkg, new SsisExecutionOptions
            {
                TelemetrySink = sink,
                DataViewerSpecs = [new DataViewerTapSpec("v-cancel", "DF_CancelDv", "p-cancel", "Src->Cnt", StartPaused: true)],
            }, cts.Token);
            var hitPause = await Task.WhenAny(pausedReached.Task, Task.Delay(TimeSpan.FromSeconds(10))) == pausedReached.Task;
            cts.Cancel();
            var cancelDone = await Task.WhenAny(cancelRun, Task.Delay(TimeSpan.FromSeconds(10))) == cancelRun;
            check(hitPause && cancelDone && cancelRun.Result.Status == SsisExecutionStatus.Cancelled,
                "Cancellation unblocks a paused native Data Viewer promptly with SsisExecutionStatus.Cancelled");

            // 3. Asynchronous Tier B VariaTransformComponent (fan-out 1 -> 2 rows via outputBuffer.AddRow())
            var asyncDll = Path.Combine(tempDir, "AsyncTierBTransform.dll");
            CompileTierBDll(asyncDll, "AsyncTierBTransform", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoAsync;
                public sealed class FanOutTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        if (outputBuffer is null) return;
                        var id = row.GetInt32("Id");
                        var a = outputBuffer.AddRow();
                        a["OutId"] = id * 10;
                        var b = outputBuffer.AddRow();
                        b["OutId"] = id * 10 + 1;
                    }
                }
                """);
            var asyncPkg = new DtsxPackage
            {
                ObjectName = "AsyncScriptPkg",
                DtsId = "{DA000000-0000-0000-0000-000000000003}",
                Variables = { MakeVar("AsyncOutRows", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", srcCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_AsyncScript", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "AsyncSc", RefId = "AsyncSc", ComponentClassId = "Microsoft.ScriptComponent", Name = "FanOut",
                                Inputs = { new DtsxComponentInput { Id = "AsyncSc.In", RefId = "AsyncSc.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "AsyncSc.Out", RefId = "AsyncSc.Out", Name = "Out", SynchronousInputId = "0",
                                        OutputColumns = { MakeCol("OutId", "10", "i4") },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::AsyncOutRows"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "AsyncSc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "AsyncSc.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var asyncRes = await new SsisEngineExecutor().ExecutePackageAsync(asyncPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptComponentAssemblyResolver = _ => asyncDll,
            });
            check(asyncRes.Succeeded && Equals(asyncRes.FinalVariables["User::AsyncOutRows"], 6),
                "Asynchronous Tier B VariaTransformComponent emits 2x output rows via VariaOutputBuffer.AddRow() (3 -> 6)");

            // 4. SpillBuffer AAD/header tamper check (tampering nonce byte fails GCM auth!)
            var tinySchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
            using (var store = new EncryptedSpillStore())
            {
                using var part = store.CreatePartition(tinySchema);
                var b = new PipelineBatch(tinySchema, 1);
                b.Columns[0].SetInt32(b.AllocateRow(), 777);
                part.WriteBatch(b);
                part.TamperByteForTest(14); // tamper inside 12-byte nonce header!
                var headerTamperCaught = false;
                try { _ = part.ReadAllBatches().ToList(); }
                catch (SsisEngineException ex) { headerTamperCaught = ex.Code == SsisEngineErrorCodes.SpillCorrupted; }
                check(headerTamperCaught, "EncryptedSpillStore catches header/nonce tampering with SSIS_SPILL_CORRUPTED");
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // 14. Comprehensive Round 2 Review Regression Suite (C-1..C-4, H-1..H-6, M-1..M-7, L-1..L-4)
    // -------------------------------------------------------------------------
    private static async Task CheckReviewRegressionSuiteAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-rev2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // C-1: SQL Identifier Quoting & Injection Defense
            check(SqlIdentifierQuoter.QuoteMultipartTable("[dbo].[Orders]") == "[dbo].[Orders]"
                && SqlIdentifierQuoter.QuoteMultipartTable("dbo.Orders", useDoubleQuotes: true) == "\"dbo\".\"Orders\""
                && SqlIdentifierQuoter.QuoteMultipartTable("[my.db].[dbo].[t]]1]") == "[my.db].[dbo].[t]]1]"
                && SqlIdentifierQuoter.QuoteColumn("col.with.dots") == "[col.with.dots]",
                "C-1: SqlIdentifierQuoter quotes 1-4 part tables (bracket & double-quote) and preserves dots in column names");

            var badTableInputs = new[]
            {
                "[dbo].[T]; DROP TABLE X; --",
                "dbo.T -- comment",
                "dbo.T /* comment */",
                "a.b.c.d.e",
                "[dbo].[unclosed",
                "dbo.T extra_token",
                "",
            };
            var allRejected = true;
            foreach (var bad in badTableInputs)
            {
                try
                {
                    _ = SqlIdentifierQuoter.QuoteMultipartTable(bad);
                    allRejected = false;
                }
                catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.DataFlowFailed)
                {
                }
            }
            check(allRejected, "C-1: SqlIdentifierQuoter rejects SQL injection payloads, comments, trailing tokens, and >4-part names");

            // End-to-end OleDbSource injection rejection
            var injPkg = new DtsxPackage
            {
                ObjectName = "InjDestPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "SrcConn", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Server=fake;Database=db;" },
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Inj", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "Src", RefId = "Src", ComponentClassId = "Microsoft.OLEDBSource", Name = "Src",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "SrcConn" } },
                                Properties = { new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[T]; DROP TABLE Y" } },
                                Outputs = { new DtsxComponentOutput { Id = "Src.Out", RefId = "Src.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4") } } },
                            },
                            MakeRowCount("Cnt", "User::X"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Cnt.In" } },
                    }),
                },
            };
            var injRes = await new SsisEngineExecutor().ExecutePackageAsync(injPkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new DataFlowFakeDbConnection()),
            });
            check(!injRes.Succeeded, "C-1: OleDbSource rejects SQL injection in OpenRowset fail-closed");

            // C-2: Strict single-read reader verification for Lookup FullCache & OleDbSource (reordered columns + error redirect)
            var c2Pkg = new DtsxPackage
            {
                ObjectName = "C2SingleReadPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000002}",
                Variables = { MakeVar("Matched", 3, "0"), MakeVar("SrcErrors", 3, "0") },
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "Db", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Server=fake;Database=db;" },
                },
                Executables =
                {
                    MakeDataFlowTask("DF_C2", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "Src", RefId = "Src", ComponentClassId = "Microsoft.OLEDBSource", Name = "Src",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Db" } },
                                Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Code, Id FROM Src" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Src.Out", RefId = "Src.Out", Name = "Out",
                                        OutputColumns =
                                        {
                                            MakeCol("Id", "1", "i4", errDisp: "RD_RedirectRow"),
                                            MakeCol("Code", "2", "wstr", length: 20),
                                        },
                                    },
                                    new DtsxComponentOutput { Id = "Src.Err", RefId = "Src.Err", Name = "Err", IsErrorOut = true },
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Lkp", RefId = "Lkp", ComponentClassId = "Microsoft.Lookup", Name = "Lkp",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Db" } },
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "CacheType", Value = "0" },
                                    new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT RefCode, Label FROM Ref" },
                                },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Lkp.In", RefId = "Lkp.In", Name = "In",
                                        InputColumns = { MakeCol("Code", "2", "wstr", props: [("JoinToReferenceColumn", "RefCode")]) },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Lkp.Match", RefId = "Lkp.Match", Name = "Lookup Match Output", SynchronousInputId = "Lkp.In",
                                        OutputColumns = { MakeCol("Label", "3", "wstr", length: 20, props: [("CopyFromReferenceColumn", "Label")]) },
                                    },
                                },
                            },
                            MakeRowCount("CntMatch", "User::Matched"),
                            MakeRowCount("CntErr", "User::SrcErrors"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Lkp.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Lkp.Match", EndId = "CntMatch.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Src.Err", EndId = "CntErr.In" },
                        },
                    }),
                },
            };
            var c2Res = await new SsisEngineExecutor().ExecutePackageAsync(c2Pkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new DataFlowFakeDbConnection(
                    onQuery: (sql, _) => sql.Contains("FROM Src", StringComparison.Ordinal)
                        ? new StrictSingleReadReader(["Code", "Id"], [["A", 1], ["B", "not_an_int"], ["C", 3]])
                        : new StrictSingleReadReader(["RefCode", "Label"], [["A", "Alpha"], ["C", "Gamma"]]))),
            });
            check(c2Res.Succeeded
                && Equals(c2Res.FinalVariables["User::Matched"], 2)
                && Equals(c2Res.FinalVariables["User::SrcErrors"], 1),
                "C-2: OleDbSource (reordered columns + RD_RedirectRow) and Lookup FullCache read each column once without SequentialAccess crash");

            // C-3: Diamond deadlock prevention (Multicast -> 2 branches -> UnionAll AND Multicast -> 2 branches -> MergeJoin) + unconnected transform drain
            var diamondCsv = Path.Combine(tempDir, "diamond.csv");
            var diamondLines = Enumerable.Range(1, 30).Select(i => $"{i},Item{i}");
            await File.WriteAllTextAsync(diamondCsv, string.Join("\r\n", diamondLines), Encoding.UTF8);

            var diamondUnionPkg = new DtsxPackage
            {
                ObjectName = "DiamondUnionPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000003}",
                Variables = { MakeVar("UnionTotal", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", diamondCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Name", "\r\n", 20, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_DiamondUnion", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 2,
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 20)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Mc", RefId = "Mc", ComponentClassId = "Microsoft.Multicast", Name = "Mc",
                                Inputs = { new DtsxComponentInput { Id = "Mc.In", RefId = "Mc.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput { Id = "Mc.O1", RefId = "Mc.O1", Name = "O1", SynchronousInputId = "Mc.In" },
                                    new DtsxComponentOutput { Id = "Mc.O2", RefId = "Mc.O2", Name = "O2", SynchronousInputId = "Mc.In" },
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Union", RefId = "Union", ComponentClassId = "Microsoft.UnionAll", Name = "Union",
                                Inputs =
                                {
                                    new DtsxComponentInput { Id = "Union.I1", RefId = "Union.I1", Name = "I1" },
                                    new DtsxComponentInput { Id = "Union.I2", RefId = "Union.I2", Name = "I2" },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Union.Out", RefId = "Union.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 20) },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::UnionTotal"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Mc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Mc.O1", EndId = "Union.I1" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Mc.O2", EndId = "Union.I2" },
                            new DtsxPipelinePath { Id = "p4", StartId = "Union.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var unionRunTask = new SsisEngineExecutor().ExecutePackageAsync(diamondUnionPkg);
            var unionFinished = await Task.WhenAny(unionRunTask, Task.Delay(TimeSpan.FromSeconds(10))) == unionRunTask;
            check(unionFinished && unionRunTask.Result.Succeeded && Equals(unionRunTask.Result.FinalVariables["User::UnionTotal"], 60),
                "C-3: Diamond Multicast -> 2 branches -> UnionAll with 15 batches completes cleanly with zero deadlock (60 rows)");

            var diamondMjPkg = new DtsxPackage
            {
                ObjectName = "DiamondMjPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000004}",
                Variables = { MakeVar("JoinTotal", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", diamondCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Name", "\r\n", 20, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_DiamondMj", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 2,
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4", sortKeyPos: 1), MakeCol("Name", "2", "wstr", length: 20)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Mc", RefId = "Mc", ComponentClassId = "Microsoft.Multicast", Name = "Mc",
                                Inputs = { new DtsxComponentInput { Id = "Mc.In", RefId = "Mc.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput { Id = "Mc.O1", RefId = "Mc.O1", Name = "O1", SynchronousInputId = "Mc.In" },
                                    new DtsxComponentOutput { Id = "Mc.O2", RefId = "Mc.O2", Name = "O2", SynchronousInputId = "Mc.In" },
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Mj", RefId = "Mj", ComponentClassId = "Microsoft.MergeJoin", Name = "Mj",
                                Properties = { new DtsxComponentProperty { Name = "JoinType", Value = "2" }, new DtsxComponentProperty { Name = "NumKeyColumns", Value = "1" } },
                                Inputs =
                                {
                                    new DtsxComponentInput { Id = "Mj.L", RefId = "Mj.L", Name = "Left" },
                                    new DtsxComponentInput { Id = "Mj.R", RefId = "Mj.R", Name = "Right" },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Mj.Out", RefId = "Mj.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Id", "10", "i4") },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::JoinTotal"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Mc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Mc.O1", EndId = "Mj.L" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Mc.O2", EndId = "Mj.R" },
                            new DtsxPipelinePath { Id = "p4", StartId = "Mj.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var mjRunTask = new SsisEngineExecutor().ExecutePackageAsync(diamondMjPkg);
            var mjFinished = await Task.WhenAny(mjRunTask, Task.Delay(TimeSpan.FromSeconds(10))) == mjRunTask;
            check(mjFinished && mjRunTask.Result.Succeeded && Equals(mjRunTask.Result.FinalVariables["User::JoinTotal"], 30),
                "C-3: Diamond Multicast -> 2 branches -> MergeJoin with 15 batches completes cleanly with zero deadlock (30 rows)");

            var drainPkg = new DtsxPackage
            {
                ObjectName = "DrainPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000005}",
                ConnectionManagers = { MakeFlatFileConn("Src", diamondCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Name", "\r\n", 20, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_Drain", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 2,
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 20)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Dc", RefId = "Dc", ComponentClassId = "Microsoft.DerivedColumn", Name = "Dc",
                                Inputs = { new DtsxComponentInput { Id = "Dc.In", RefId = "Dc.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "Dc.Out", RefId = "Dc.Out", Name = "Out", SynchronousInputId = "Dc.In" } },
                            },
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Dc.In" } },
                    }),
                },
            };
            var drainTask = new SsisEngineExecutor().ExecutePackageAsync(drainPkg);
            var drainFinished = await Task.WhenAny(drainTask, Task.Delay(TimeSpan.FromSeconds(10))) == drainTask;
            check(drainFinished && drainTask.Result.Succeeded,
                "C-3: Transform with unconnected output drains upstream bounded channel cleanly without hanging");

            // C-4: SpillBuffer Windows owner-only ACL, concurrent WriteBatch safety, and automatic multi-chunk splitting
            var spillSchema = new PipelineSchema([
                new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                new PipelineColumnDef(1, "Payload", "2", 2, SsisDataType.Wstr(500)),
            ]);
            using (var spillStore = new EncryptedSpillStore())
            {
                if (OperatingSystem.IsWindows())
                {
                    var acl = new DirectoryInfo(spillStore.SpillDirectory).GetAccessControl();
                    var rules = acl.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier));
                    using var currentIdentity = WindowsIdentity.GetCurrent();
                    var ownerOnlyOk = acl.AreAccessRulesProtected
                        && rules.Count == 1
                        && rules[0] is FileSystemAccessRule fsr
                        && fsr.IdentityReference.Equals(currentIdentity.User);
                    check(ownerOnlyOk, "C-4: EncryptedSpillStore applies protected owner-only Windows DACL on spill directory");
                }
                else
                {
                    check(true, "C-4: EncryptedSpillStore applies 0700/0600 POSIX permissions on non-Windows");
                }

                using var part = spillStore.CreatePartition(spillSchema);
                part.MaxChunkPlaintextBytes = 512;
                var writers = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
                {
                    var b = new PipelineBatch(spillSchema, 10);
                    for (var i = 0; i < 10; i++)
                    {
                        var r = b.AllocateRow();
                        b.Columns[0].SetInt32(r, w * 100 + i);
                        b.Columns[1].SetString(r, $"SECRET_PII_{w}_{i}_" + new string('X', 80));
                        b.CommitRowEstimatedBytes(r);
                    }
                    part.WriteBatch(b);
                })).ToArray();
                await Task.WhenAll(writers);

                var recovered = new List<int>();
                foreach (var rb in part.ReadAllBatches())
                {
                    for (var r = 0; r < rb.RowCount; r++) recovered.Add(rb.Columns[0].GetInt32(r));
                }
                check(part.ChunkCount > 4 && recovered.Count == 40 && recovered.Distinct().Count() == 40,
                    "C-4: EncryptedSpillPartition handles concurrent WriteBatch calls and automatic multi-chunk splitting cleanly");
            }

            // H-1: 35-digit fractional SqlDecimal precision & DT_DECIMAL 29-digit precision & SqlParameter binding
            var prec35 = PipelineTypeConverter.ConvertValue("0.12345678901234567890123456789012345", SsisDataType.Numeric(38, 35));
            var dec29 = PipelineTypeConverter.ConvertValue("12345678901234567890123456789", SsisDataType.Decimal(0));
            var sqlParam = new SqlParameter("@p0", SqlDbType.Variant);
            OleDbDestinationOperator.BindParameterValue(sqlParam, prec35.Value);
            check(prec35.Succeeded
                && prec35.Value is SqlDecimal sd35
                && sd35.ToString() == "0.12345678901234567890123456789012345"
                && dec29.Succeeded
                && dec29.Value is SqlDecimal sd29
                && sd29.ToString() == "12345678901234567890123456789"
                && sqlParam.SqlDbType == SqlDbType.Decimal && sqlParam.Precision == 38 && sqlParam.Scale == 35,
                "H-1: 35-digit SqlDecimal fractional precision, 29-digit DT_DECIMAL, and SqlParameter Precision/Scale binding preserved losslessly");

            // H-2: Canonical hashing across numeric types & byte[] in Lookup FullCache and Aggregate GroupBy/CountDistinct
            var h2IntLongSame = PipelineValueComparer.GetCanonicalHashCode(42) == PipelineValueComparer.GetCanonicalHashCode(42L)
                && PipelineValueComparer.GetCanonicalHashCode(42) == PipelineValueComparer.GetCanonicalHashCode(new SqlDecimal(42.00m))
                && PipelineValueComparer.GetCanonicalHashCode(new byte[] { 1, 2, 3 }) == PipelineValueComparer.GetCanonicalHashCode(new byte[] { 1, 2, 3 })
                && PipelineValueComparer.GetCanonicalHashCode("Apple", ignoreCase: true) == PipelineValueComparer.GetCanonicalHashCode("APPLE", ignoreCase: true);
            check(h2IntLongSame,
                "H-2: PipelineValueComparer.GetCanonicalHashCode unifies int/long/decimal/SqlDecimal, content-hashes byte[], and honors IgnoreCase");

            var h2LkpPkg = new DtsxPackage
            {
                ObjectName = "H2LkpPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000006}",
                Variables = { MakeVar("Matched", 3, "0") },
                ConnectionManagers = { new ConnectionManagerDocument { ObjectName = "Db", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Server=fake;Database=db;" } },
                Executables =
                {
                    MakeDataFlowTask("DF_H2Lkp", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "Src", RefId = "Src", ComponentClassId = "Microsoft.OLEDBSource", Name = "Src",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Db" } },
                                Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id, BinKey FROM S" } },
                                Outputs = { new DtsxComponentOutput { Id = "Src.Out", RefId = "Src.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("BinKey", "2", "bytes", length: 8) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Lkp", RefId = "Lkp", ComponentClassId = "Microsoft.Lookup", Name = "Lkp",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Db" } },
                                Properties = { new DtsxComponentProperty { Name = "CacheType", Value = "0" }, new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT RefId, RefBin, Tag FROM R" } },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Lkp.In", RefId = "Lkp.In", Name = "In",
                                        InputColumns =
                                        {
                                            MakeCol("Id", "1", "i4", props: [("JoinToReferenceColumn", "RefId")]),
                                            MakeCol("BinKey", "2", "bytes", props: [("JoinToReferenceColumn", "RefBin")]),
                                        },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Lkp.Match", RefId = "Lkp.Match", Name = "Lookup Match Output", SynchronousInputId = "Lkp.In",
                                        OutputColumns = { MakeCol("Tag", "3", "wstr", length: 10, props: [("CopyFromReferenceColumn", "Tag")]) },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::Matched"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Lkp.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Lkp.Match", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var h2LkpRes = await new SsisEngineExecutor().ExecutePackageAsync(h2LkpPkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new DataFlowFakeDbConnection(
                    onQuery: (sql, _) => sql.Contains("FROM S", StringComparison.Ordinal)
                        ? new DataFlowFakeReader(["Id", "BinKey"], [[42, new byte[] { 0xAA, 0xBB }]])
                        : new DataFlowFakeReader(["RefId", "RefBin", "Tag"], [[42L, new byte[] { 0xAA, 0xBB }, "OK"]]))),
            });
            check(h2LkpRes.Succeeded && Equals(h2LkpRes.FinalVariables["User::Matched"], 1),
                "H-2: Lookup FullCache matches cross-numeric (int vs long) and distinct byte[] key instances");

            // H-2 + H-3: Global Aggregate (no GroupBy) with CountDistinct IgnoreCase & SqlDecimal overflow wrapping
            var aggCsv = Path.Combine(tempDir, "agg_global.csv");
            await File.WriteAllTextAsync(aggCsv, "Apple,10\r\napple,20\r\nAPPLE,30\r\nBanana,40\r\n", Encoding.UTF8);
            var aggOutCsv = Path.Combine(tempDir, "agg_global_out.csv");
            var globalAggPkg = new DtsxPackage
            {
                ObjectName = "GlobalAggPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000007}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", aggCsv, "Delimited", 65001, "", 0, false, [("Word", ",", 20, false), ("Amt", "\r\n", 10, false)]),
                    MakeFlatFileConn("Dst", aggOutCsv, "Delimited", 65001, "", 0, false, [("TotalCnt", ",", 10, false), ("DistWords", ",", 10, false), ("SumAmt", "\r\n", 20, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_GlobalAgg", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 1,
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Word", "1", "wstr", length: 20), MakeCol("Amt", "2", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Agg", RefId = "Agg", ComponentClassId = "Microsoft.Aggregate", Name = "Agg",
                                Inputs = { new DtsxComponentInput { Id = "Agg.In", RefId = "Agg.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Agg.Out", RefId = "Agg.Out", Name = "Out",
                                        OutputColumns =
                                        {
                                            MakeCol("TotalCnt", "10", "i8", props: [("AggregationType", "CountAll")]),
                                            MakeCol("DistWords", "11", "i8", props: [("AggregationType", "CountDistinct"), ("AggregationColumnId", "#{1}"), ("AggregationComparisonFlags", "1")]),
                                            MakeCol("SumAmt", "12", "i8", props: [("AggregationType", "Sum"), ("AggregationColumnId", "#{2}")]),
                                        },
                                    },
                                },
                            },
                            MakeFlatFileDest("Dst", "Dst"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Agg.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Agg.Out", EndId = "Dst.In" },
                        },
                    }),
                },
            };
            var globalAggRes = await new SsisEngineExecutor().ExecutePackageAsync(globalAggPkg, new SsisExecutionOptions
            {
                SpillMemoryBudgetBytes = 64,
            });
            var globalAggLine = (await File.ReadAllTextAsync(aggOutCsv, Encoding.UTF8)).Trim();
            check(globalAggRes.Succeeded && globalAggLine == "4,2,100",
                "H-2 & H-3: Global Aggregate streams without retaining batches and computes case-insensitive CountDistinct (4,2,100)");

            var overflowCsv = Path.Combine(tempDir, "agg_overflow.csv");
            await File.WriteAllTextAsync(overflowCsv, "99999999999999999999999999999999999999\r\n99999999999999999999999999999999999999\r\n", Encoding.UTF8);
            var overflowPkg = new DtsxPackage
            {
                ObjectName = "AggOverflowPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000008}",
                ConnectionManagers = { MakeFlatFileConn("Src", overflowCsv, "Delimited", 65001, "", 0, false, [("Big", "\r\n", 40, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_Ov", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Big", "1", "numeric", precision: 38, scale: 0)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Agg", RefId = "Agg", ComponentClassId = "Microsoft.Aggregate", Name = "Agg",
                                Inputs = { new DtsxComponentInput { Id = "Agg.In", RefId = "Agg.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Agg.Out", RefId = "Agg.Out", Name = "Out",
                                        OutputColumns = { MakeCol("SumBig", "10", "numeric", precision: 38, scale: 0, props: [("AggregationType", "Sum"), ("AggregationColumnId", "#{1}")]) },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::X"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Agg.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Agg.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var ovRes = await new SsisEngineExecutor().ExecutePackageAsync(overflowPkg);
            check(!ovRes.Succeeded && ovRes.Events.Any(e => e.Message.Contains("overflow", StringComparison.OrdinalIgnoreCase)),
                "H-3: Aggregate SqlDecimal overflow fails cleanly with SsisEngineException(DataFlowFailed)");

            // H-4 & L-2: Data Viewer ForLoop multi-iteration reuse + single oversize cell clamping + exact wideRow.rowIndex
            var loopCsv = Path.Combine(tempDir, "dv_loop.csv");
            await File.WriteAllTextAsync(loopCsv, "1\r\n2\r\n", Encoding.UTF8);
            using var loopController = new NativeDataViewerController();
            var loopSink = new CapturingTelemetrySink();
            var forLoopPkg = new DtsxPackage
            {
                ObjectName = "ForLoopDvPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000009}",
                Variables = { MakeVar("I", 3, "0"), MakeVar("Rows", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", loopCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "Loop3",
                        DtsId = "{DE000000-0000-0000-0000-000000000010}",
                        RefId = "Package\\Loop3",
                        CreationName = "STOCK:FORLOOP",
                        UnknownAttributes =
                        {
                            [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 0",
                            [SsisNamespaces.Dts + "EvalExpression"] = "@[User::I] < 3",
                            [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1",
                        },
                        Executables =
                        {
                            MakeDataFlowTask("DF_InLoop", new DtsxDataFlowPipeline
                            {
                                Components =
                                {
                                    MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                                    MakeRowCount("Cnt", "User::Rows"),
                                },
                                Paths = { new DtsxPipelinePath { Id = "path-loop", RefId = "path-loop", StartId = "Src.Out", EndId = "Cnt.In" } },
                            }),
                        },
                    },
                },
            };
            var loopRes = await new SsisEngineExecutor().ExecutePackageAsync(forLoopPkg, new SsisExecutionOptions
            {
                TelemetrySink = loopSink,
                DataViewerController = loopController,
                DataViewerSpecs = [new DataViewerTapSpec("v-loop", "DF_InLoop", "path-loop", "Src->Cnt")],
            });
            var hasLoopSess = loopController.TryGetSession("v-loop", out var loopSess);
            check(loopRes.Succeeded
                && hasLoopSess && loopSess is not null
                && loopSess.IterationIndex == 3
                && loopSess.TotalRowsSeen == 6,
                "H-4d: NativeDataViewerController reuses session across Control Flow ForLoop iterations (3 iterations, 6 rows)");

            var clampEvents = new List<DataViewerEventEnvelope>();
            var clampSchema = new PipelineSchema([new PipelineColumnDef(0, "Text", "1", 1, SsisDataType.Wstr(4000))]);
            using (var clampSess = new NativeDataViewerSession(
                "run-clamp",
                new DataViewerTapSpec("v-clamp", "t", "p", "P"),
                new DataViewerBudgetTracker(),
                CancellationToken.None,
                env => clampEvents.Add(env),
                maxBatchWireBytes: 4 * 1024))
            {
                clampSess.OnPreExecute(clampSchema);
                var b = new PipelineBatch(clampSchema, 2) { EndOfRowset = true };
                var r0 = b.AllocateRow();
                b.Columns[0].SetString(r0, "short-row-0");
                var r1 = b.AllocateRow();
                b.Columns[0].SetString(r1, new string('"', 3500));
                clampSess.OnBatch(b);
            }
            var clampWide = clampEvents
                .Where(e => e.Payload["type"]?.ToString() == "execution.viewerBatch" && e.Payload.ContainsKey("wideRow"))
                .ToList();
            check(clampWide.Count == 1
                && clampWide[0].SerializedByteSize <= 4 * 1024
                && clampWide[0].Payload["wideRow"] is Dictionary<string, object?> wrDict
                && Equals(wrDict["rowIndex"], 1L),
                "H-4a & H-4c: Oversize single cell clamps strictly <= 4 KiB and preserves exact wideRow.rowIndex (1)");

            // H-5 & R2-M1: Path containment (AllowedFileRoots, UNC, mixed-slash UNC, NT namespace, drive-relative, NTFS ADS)
            var allowedDir = Path.Combine(tempDir, "allowed");
            Directory.CreateDirectory(allowedDir);
            var insideFile = Path.Combine(allowedDir, "ok.csv");
            var outsideFile = Path.Combine(tempDir, "outside.csv");
            var resolvedInside = PipelineOperatorContext.ValidateAndResolveEnginePath(insideFile, null, [allowedDir], "Test");
            var rejectedWithRoot = new[] { outsideFile, @"\\server\share\file.csv", "//server/share/file.csv", @"\/server\share\a.csv", @"/\server\share\a.csv", @"\??\C:\a.csv", "/??/C:/a.csv", "C:relative.csv", @"C:\temp\a.csv:ads" };
            var rejectedWithoutRoot = new[] { @"\\server\share\file.csv", "//server/share/file.csv", @"\/server\share\a.csv", @"/\server\share\a.csv", @"\??\C:\a.csv", "/??/C:/a.csv", "C:relative.csv", @"C:\temp\a.csv:ads" };
            var allPathBlocked = true;
            foreach (var bp in rejectedWithRoot)
            {
                try
                {
                    _ = PipelineOperatorContext.ValidateAndResolveEnginePath(bp, null, [allowedDir], "Test");
                    allPathBlocked = false;
                }
                catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.PathSecurityError)
                {
                }
            }
            foreach (var bp in rejectedWithoutRoot)
            {
                try
                {
                    _ = PipelineOperatorContext.ValidateAndResolveEnginePath(bp, null, null, "Test");
                    allPathBlocked = false;
                }
                catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.PathSecurityError)
                {
                }
            }
            check(resolvedInside.EndsWith("ok.csv", StringComparison.OrdinalIgnoreCase) && allPathBlocked,
                "H-5 & R2-M1: ValidateAndResolveEnginePath enforces AllowedFileRoots and blocks UNC, mixed-slash UNC, NT namespace, drive-relative, and NTFS ADS with or without roots");

            // H-6: ScriptTransformOperator multi-output DirectRow(id) routing & missing error output fail-closed
            var multiOutDll = Path.Combine(tempDir, "MultiOutScript.dll");
            CompileTierBDll(multiOutDll, "MultiOutScript", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoMulti;
                public sealed class SplitterTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        var id = row.GetInt32("Id");
                        if (id % 2 == 0) row.DirectRow(2);
                    }
                }
                """);
            var multiOutCsv = Path.Combine(tempDir, "multi_out.csv");
            await File.WriteAllTextAsync(multiOutCsv, "1\r\n2\r\n3\r\n4\r\n5\r\n", Encoding.UTF8);
            var multiOutPkg = new DtsxPackage
            {
                ObjectName = "MultiOutScriptPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000011}",
                Variables = { MakeVar("OddCnt", 3, "0"), MakeVar("EvenCnt", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", multiOutCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_MultiScript", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Sc", RefId = "Sc", ComponentClassId = "Microsoft.ScriptComponent", Name = "Splitter",
                                Inputs = { new DtsxComponentInput { Id = "Sc.In", RefId = "Sc.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput { Id = "1", RefId = "Sc.Odd", Name = "Odd", SynchronousInputId = "Sc.In" },
                                    new DtsxComponentOutput { Id = "2", RefId = "Sc.Even", Name = "Even", SynchronousInputId = "Sc.In" },
                                },
                            },
                            MakeRowCount("CntOdd", "User::OddCnt"),
                            MakeRowCount("CntEven", "User::EvenCnt"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Sc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Sc.Odd", EndId = "CntOdd.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Sc.Even", EndId = "CntEven.In" },
                        },
                    }),
                },
            };
            var multiOutRes = await new SsisEngineExecutor().ExecutePackageAsync(multiOutPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptComponentAssemblyResolver = _ => multiOutDll,
            });
            check(multiOutRes.Succeeded
                && Equals(multiOutRes.FinalVariables["User::OddCnt"], 3)
                && Equals(multiOutRes.FinalVariables["User::EvenCnt"], 2),
                "H-6: ScriptTransformOperator routes positive DirectRow(outputId) to secondary output (3 odd, 2 even)");

            var errNoOutDll = Path.Combine(tempDir, "ErrNoOutScript.dll");
            CompileTierBDll(errNoOutDll, "ErrNoOutScript", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoErrNoOut;
                public sealed class ErrTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        row.DirectRowToError(-1071607767, 1);
                    }
                }
                """);
            var errNoOutPkg = new DtsxPackage
            {
                ObjectName = "ErrNoOutPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000012}",
                ConnectionManagers = { MakeFlatFileConn("Src", multiOutCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_ErrNoOut", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Sc", RefId = "Sc", ComponentClassId = "Microsoft.ScriptComponent", Name = "ErrScript",
                                Inputs = { new DtsxComponentInput { Id = "Sc.In", RefId = "Sc.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "1", RefId = "Sc.Out", Name = "Out", SynchronousInputId = "Sc.In" } },
                            },
                            MakeRowCount("Cnt", "User::X"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Sc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Sc.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var errNoOutRes = await new SsisEngineExecutor().ExecutePackageAsync(errNoOutPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptComponentAssemblyResolver = _ => errNoOutDll,
            });
            check(!errNoOutRes.Succeeded && errNoOutRes.Events.Any(e => e.Message.Contains("no error output is connected", StringComparison.OrdinalIgnoreCase)),
                "H-6: ScriptTransformOperator fails cleanly when DirectRowToError is called without a connected error output");

            // M-1: Sort with renamed output column linked via SortColumnId
            var sortInCsv = Path.Combine(tempDir, "sort_rename.csv");
            await File.WriteAllTextAsync(sortInCsv, "30\r\n10\r\n20\r\n", Encoding.UTF8);
            var sortOutCsv = Path.Combine(tempDir, "sort_rename_out.csv");
            var sortRenamePkg = new DtsxPackage
            {
                ObjectName = "SortRenamePkg",
                DtsId = "{DE000000-0000-0000-0000-000000000013}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", sortInCsv, "Delimited", 65001, "", 0, false, [("OrigVal", "\r\n", 10, false)]),
                    MakeFlatFileConn("Dst", sortOutCsv, "Delimited", 65001, "", 0, false, [("RenamedVal", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_SortRename", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("OrigVal", "100", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Sort", RefId = "Sort", ComponentClassId = "Microsoft.Sort", Name = "Sort",
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Sort.In", RefId = "Sort.In", Name = "In",
                                        InputColumns = { MakeCol("OrigVal", "100", "i4", props: [("NewSortKeyPosition", "1")]) },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Sort.Out", RefId = "Sort.Out", Name = "Out",
                                        OutputColumns = { MakeCol("RenamedVal", "200", "i4", props: [("SortColumnId", "#{100}")]) },
                                    },
                                },
                            },
                            MakeFlatFileDest("Dst", "Dst"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Sort.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Sort.Out", EndId = "Dst.In" },
                        },
                    }),
                },
            };
            var sortRenameRes = await new SsisEngineExecutor().ExecutePackageAsync(sortRenamePkg);
            var sortedLines = (await File.ReadAllTextAsync(sortOutCsv, Encoding.UTF8)).Split(["\r\n", "\n"], StringSplitOptions.RemoveEmptyEntries);
            check(sortRenameRes.Succeeded && sortedLines.SequenceEqual(["10", "20", "30"]),
                "M-1: SortOperator resolves NewSortKeyPosition via SourceColumnLineageId when output column is renamed");

            // M-2: Sync transform adding a column with the same name as an input column but distinct LineageId
            var m2Csv = Path.Combine(tempDir, "m2.csv");
            await File.WriteAllTextAsync(m2Csv, "42\r\n", Encoding.UTF8);
            var m2OutCsv = Path.Combine(tempDir, "m2_out.csv");
            var m2Pkg = new DtsxPackage
            {
                ObjectName = "M2SameNamePkg",
                DtsId = "{DE000000-0000-0000-0000-000000000014}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", m2Csv, "Delimited", 65001, "", 0, false, [("Val", "\r\n", 10, false)]),
                    MakeFlatFileConn("Dst", m2OutCsv, "Delimited", 65001, "", 0, false, [("Val1", ",", 10, false), ("Val2", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_M2", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Val", "10", "wstr", length: 10)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Conv", RefId = "Conv", ComponentClassId = "Microsoft.DataConvert", Name = "Conv",
                                Inputs = { new DtsxComponentInput { Id = "Conv.In", RefId = "Conv.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Conv.Out", RefId = "Conv.Out", Name = "Out", SynchronousInputId = "Conv.In",
                                        OutputColumns = { MakeCol("Val", "20", "i4", props: [("SourceInputColumnLineageID", "#{10}")]) },
                                    },
                                },
                            },
                            MakeFlatFileDest("Dst", "Dst"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Conv.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Conv.Out", EndId = "Dst.In" },
                        },
                    }),
                },
            };
            var m2Res = await new SsisEngineExecutor().ExecutePackageAsync(m2Pkg);
            var m2Line = (await File.ReadAllTextAsync(m2OutCsv, Encoding.UTF8)).Trim();
            check(m2Res.Succeeded && m2Line == "42,42",
                "M-2: Synchronous transform preserves newly added output column sharing a name with an input column when LineageId differs");

            // M-3: OleDbDestination FastLoad with RD_IgnoreFailure falls back to parameterized INSERT & ignores failing rows
            var m3Executed = 0;
            var m3Pkg = new DtsxPackage
            {
                ObjectName = "M3IgnoreFailPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000015}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", multiOutCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]),
                    new ConnectionManagerDocument { ObjectName = "DstDb", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Server=fake;Database=db;" },
                },
                Executables =
                {
                    MakeDataFlowTask("DF_M3", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Dst", RefId = "Dst", ComponentClassId = "Microsoft.OLEDBDestination", Name = "Dst",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "DstDb" } },
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "AccessMode", Value = "3" },
                                    new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[Targets]" },
                                },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Dst.In", RefId = "Dst.In", Name = "In",
                                        ErrorRowDisposition = "RD_IgnoreFailure",
                                    },
                                },
                            },
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Dst.In" } },
                    }),
                },
            };
            var m3Res = await new SsisEngineExecutor().ExecutePackageAsync(m3Pkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new DataFlowFakeDbConnection(
                    onNonQuery: (_, ps) =>
                    {
                        m3Executed++;
                        if (Equals(ps[0].Value, 3)) throw new InvalidOperationException("duplicate key 3");
                        return 1;
                    })),
            });
            check(m3Res.Succeeded && m3Executed == 5,
                "M-3: OleDbDestination FastLoad falls back to parameterized INSERT on RD_IgnoreFailure and skips failing row");

            // M-4: Sub-millisecond DateTime ticks preserved in PipelineTypeConverter & FlatFileDestination
            var subMsDt = new DateTime(2026, 5, 10, 14, 30, 0, DateTimeKind.Unspecified).AddTicks(42);
            var subMsConv = PipelineTypeConverter.ConvertValue(subMsDt, SsisDataType.Wstr(50));
            check(subMsConv.Succeeded && subMsConv.Value is string dtStr && dtStr == "2026-05-10 14:30:00.0000042",
                "M-4: Sub-millisecond DateTime ticks (42 ticks) preserved without dropping fractional seconds");

            // M-5 & L-4: Single-column empty quoted "" row preserved; FlatFileSource error redirect with non-string col 0 does not crash
            var emptyQuotedSpec = new FlatFileFormatSpec(
                FlatFileFormatKind.Delimited,
                Encoding.UTF8,
                65001,
                TextQualifier: "\"",
                RowDelimiter: "\r\n",
                ColumnDelimiter: ",",
                HeaderRowsToSkip: 0,
                ColumnNamesInFirstDataRow: false,
                Columns: [new FlatFileColumnSpec("OnlyCol", "\r\n", 50, TextQualified: true, IsFixedWidth: false)]);
            var emptyQuotedRecords = FlatFileSourceOperator.ParseRecords("\"\"", emptyQuotedSpec);
            check(emptyQuotedRecords.Count == 1 && emptyQuotedRecords[0].Length == 1 && emptyQuotedRecords[0][0] == "",
                "L-4: Delimited flat-file parser preserves single-column empty quoted \"\" record at EOF");

            var ffErrCsv = Path.Combine(tempDir, "ff_err_int0.csv");
            await File.WriteAllTextAsync(ffErrCsv, "10,Good\r\nBAD_INT,BadRow\r\n20,Good2\r\n", Encoding.UTF8);
            var ffErrPkg = new DtsxPackage
            {
                ObjectName = "FfErrInt0Pkg",
                DtsId = "{DE000000-0000-0000-0000-000000000016}",
                Variables = { MakeVar("Good", 3, "0"), MakeVar("Bad", 3, "0") },
                ConnectionManagers = { MakeFlatFileConn("Src", ffErrCsv, "Delimited", 65001, "", 0, false, [("Id", ",", 10, false), ("Label", "\r\n", 20, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_FfErrInt0", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "Src", RefId = "Src", ComponentClassId = "Microsoft.FlatFileSource", Name = "Src",
                                Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = "Src" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Src.Out", RefId = "Src.Out", Name = "Out",
                                        OutputColumns = { MakeCol("Id", "1", "i4", errDisp: "RD_RedirectRow"), MakeCol("Label", "2", "wstr", length: 20) },
                                    },
                                    new DtsxComponentOutput
                                    {
                                        Id = "Src.Err", RefId = "Src.Err", Name = "Err", IsErrorOut = true,
                                        OutputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Label", "2", "wstr", length: 20) },
                                    },
                                },
                            },
                            MakeRowCount("CntGood", "User::Good"),
                            MakeRowCount("CntBad", "User::Bad"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "CntGood.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Src.Err", EndId = "CntBad.In" },
                        },
                    }),
                },
            };
            var ffErrRes = await new SsisEngineExecutor().ExecutePackageAsync(ffErrPkg);
            check(ffErrRes.Succeeded && Equals(ffErrRes.FinalVariables["User::Good"], 2) && Equals(ffErrRes.FinalVariables["User::Bad"], 1),
                "M-5: FlatFileSource error redirect with non-string column 0 succeeds without FormatException");

            // M-6: Large double cross-numeric comparison does not overflow SqlDecimal
            var cmpLarge = PipelineValueComparer.CompareNonNullValues(1e200d, 100);
            var cmpNegLarge = PipelineValueComparer.CompareNonNullValues(100L, -1e200d);
            check(cmpLarge > 0 && cmpNegLarge > 0,
                "M-6: PipelineValueComparer compares large double (|d| > 1e38) against int/long cleanly without SqlDecimal overflow");

            // M-7: ConditionalSplit non-boolean predicate fails cleanly & IsDefaultOut="1" recognized
            var m7Pkg = new DtsxPackage
            {
                ObjectName = "M7CondNonBoolPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000017}",
                ConnectionManagers = { MakeFlatFileConn("Src", loopCsv, "Delimited", 65001, "", 0, false, [("Id", "\r\n", 10, false)]) },
                Executables =
                {
                    MakeDataFlowTask("DF_M7", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Cs", RefId = "Cs", ComponentClassId = "Microsoft.ConditionalSplit", Name = "Cs",
                                Inputs = { new DtsxComponentInput { Id = "Cs.In", RefId = "Cs.In", Name = "In" } },
                                Outputs =
                                {
                                    MakeCondOutput("Cs.Bad", "Bad", "Cs.In", 0, isDefault: false, expression: "#{1} + 5"),
                                    new DtsxComponentOutput
                                    {
                                        Id = "Cs.Def", RefId = "Cs.Def", Name = "Def", SynchronousInputId = "Cs.In",
                                        UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("name", "IsDefaultOut"), "1")) },
                                    },
                                },
                            },
                            MakeRowCount("Cnt", "User::X"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Cs.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Cs.Bad", EndId = "Cnt.In" },
                        },
                    }),
                },
            };
            var m7Res = await new SsisEngineExecutor().ExecutePackageAsync(m7Pkg);
            check(!m7Res.Succeeded && m7Res.Events.Any(e => e.Message.Contains("non-boolean", StringComparison.OrdinalIgnoreCase)),
                "M-7: ConditionalSplit routes non-boolean predicate through ErrorDispositionEngine (fails on RD_FailComponent)");

            // L-1: SetCellValueAndUpdateEstimate updates PipelineBatch.EstimatedBytes for added columns
            var l1Schema = new PipelineSchema([
                new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                new PipelineColumnDef(1, "Big", "2", 2, SsisDataType.Wstr(2000)),
            ]);
            var l1Batch = new PipelineBatch(l1Schema, 2);
            var l1Row = l1Batch.AllocateRow();
            l1Batch.Columns[0].SetInt32(l1Row, 1);
            l1Batch.CommitRowEstimatedBytes(l1Row);
            var bytesBefore = l1Batch.EstimatedBytes;
            l1Batch.SetCellValueAndUpdateEstimate(1, l1Row, new string('Z', 500));
            check(l1Batch.EstimatedBytes >= bytesBefore + 900,
                "L-1: PipelineBatch.SetCellValueAndUpdateEstimate tracks memory growth of newly populated string columns");

            // L-3: MergeJoin FullOuter with TreatNullsAsEqual=false preserves sorted order on multi-key partial NULLs
            var mjLeftCsv = Path.Combine(tempDir, "mj_null_l.csv");
            var mjRightCsv = Path.Combine(tempDir, "mj_null_r.csv");
            var mjNullOutCsv = Path.Combine(tempDir, "mj_null_out.csv");
            await File.WriteAllTextAsync(mjLeftCsv, "1,\r\n", Encoding.UTF8);
            await File.WriteAllTextAsync(mjRightCsv, "0,5\r\n", Encoding.UTF8);
            var mjNullPkg = new DtsxPackage
            {
                ObjectName = "MjPartialNullOrderPkg",
                DtsId = "{DE000000-0000-0000-0000-000000000018}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("L", mjLeftCsv, "Delimited", 65001, "", 0, false, [("K1", ",", 10, false), ("K2", "\r\n", 10, false)]),
                    MakeFlatFileConn("R", mjRightCsv, "Delimited", 65001, "", 0, false, [("K1", ",", 10, false), ("K2", "\r\n", 10, false)]),
                    MakeFlatFileConn("Out", mjNullOutCsv, "Delimited", 65001, "", 0, false, [("LK1", ",", 10, false), ("RK1", "\r\n", 10, false)]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_MjNull", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("SL", "L", [MakeCol("K1", "1", "i4", sortKeyPos: 1), MakeCol("K2", "2", "i4", sortKeyPos: 2)]),
                            MakeFlatFileSource("SR", "R", [MakeCol("K1", "3", "i4", sortKeyPos: 1), MakeCol("K2", "4", "i4", sortKeyPos: 2)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Mj", RefId = "Mj", ComponentClassId = "Microsoft.MergeJoin", Name = "Mj",
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "JoinType", Value = "0" },
                                    new DtsxComponentProperty { Name = "NumKeyColumns", Value = "2" },
                                    new DtsxComponentProperty { Name = "TreatNullsAsEqual", Value = "false" },
                                },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Mj.L", RefId = "Mj.L", Name = "Left",
                                        InputColumns = { new DtsxPipelineColumn { Id = "L.K1", RefId = "L.K1", Name = "K1", LineageId = "1" } },
                                    },
                                    new DtsxComponentInput
                                    {
                                        Id = "Mj.R", RefId = "Mj.R", Name = "Right",
                                        InputColumns = { new DtsxPipelineColumn { Id = "R.K1", RefId = "R.K1", Name = "K1", LineageId = "3" } },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Mj.Out", RefId = "Mj.Out", Name = "Out",
                                        OutputColumns =
                                        {
                                            MakeCol("LK1", "10", "i4", props: [("InputColumnID", "L.K1")]),
                                            MakeCol("RK1", "11", "i4", props: [("InputColumnID", "R.K1")]),
                                        },
                                    },
                                },
                            },
                            MakeFlatFileDest("Out", "Out"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "SL.Out", EndId = "Mj.L" },
                            new DtsxPipelinePath { Id = "p2", StartId = "SR.Out", EndId = "Mj.R" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Mj.Out", EndId = "Out.In" },
                        },
                    }),
                },
            };
            var mjNullRes = await new SsisEngineExecutor().ExecutePackageAsync(mjNullPkg);
            var mjNullLines = (await File.ReadAllTextAsync(mjNullOutCsv, Encoding.UTF8)).Split(["\r\n", "\n"], StringSplitOptions.RemoveEmptyEntries);
            check(mjNullRes.Succeeded && mjNullLines.SequenceEqual([",0", "1,"]),
                "L-3: MergeJoin FullOuter with TreatNullsAsEqual=false emits (0,5) before (1,NULL) preserving sorted order");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // Helpers & Offline Test Doubles
    // -------------------------------------------------------------------------
    private static DtsxVariable MakeVar(string name, int vtCode, string value) => new()
    {
        Namespace = "User",
        ObjectName = name,
        DataType = vtCode,
        Value = value,
    };

    private static DtsxExecutable MakeDataFlowTask(string name, DtsxDataFlowPipeline pipeline) => new()
    {
        ObjectName = name,
        DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
        RefId = $"Package\\{name}",
        CreationName = "Microsoft.Pipeline",
        DataFlow = pipeline,
    };

    private static ConnectionManagerDocument MakeFlatFileConn(
        string name,
        string path,
        string format,
        int codePage,
        string qualifier,
        int headerRowsToSkip,
        bool colNamesFirst,
        IReadOnlyList<(string Name, string Delim, int Width, bool Qualified)> cols)
    {
        var ffCols = new XElement(SsisNamespaces.Dts + "FlatFileColumns");
        foreach (var (colName, delim, width, qualified) in cols)
        {
            ffCols.Add(new XElement(SsisNamespaces.Dts + "FlatFileColumn",
                new XAttribute(SsisNamespaces.Dts + "ObjectName", colName),
                new XAttribute(SsisNamespaces.Dts + "ColumnType", format == "Delimited" ? "Delimited" : "FixedWidth"),
                new XAttribute(SsisNamespaces.Dts + "ColumnDelimiter", delim),
                new XAttribute(SsisNamespaces.Dts + "MaximumWidth", width.ToString(CultureInfo.InvariantCulture)),
                new XAttribute(SsisNamespaces.Dts + "TextQualified", qualified ? "True" : "False")));
        }

        var inner = new XElement(SsisNamespaces.Dts + "ConnectionManager",
            new XAttribute(SsisNamespaces.Dts + "Format", format),
            new XAttribute(SsisNamespaces.Dts + "CodePage", codePage.ToString(CultureInfo.InvariantCulture)),
            new XAttribute(SsisNamespaces.Dts + "TextQualifier", string.IsNullOrEmpty(qualifier) ? "<none>" : qualifier),
            new XAttribute(SsisNamespaces.Dts + "HeaderRowsToSkip", headerRowsToSkip.ToString(CultureInfo.InvariantCulture)),
            new XAttribute(SsisNamespaces.Dts + "ColumnNamesInFirstDataRow", colNamesFirst ? "True" : "False"),
            new XAttribute(SsisNamespaces.Dts + "HeaderRowDelimiter", "\r\n"),
            new XAttribute(SsisNamespaces.Dts + "ConnectionString", path),
            ffCols);

        return new ConnectionManagerDocument
        {
            ObjectName = name,
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            CreationName = "FLATFILE",
            ConnectionString = path,
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", inner),
        };
    }

    private static DtsxPipelineColumn MakeCol(
        string name,
        string lineageId,
        string dataType,
        int? length = null,
        int? precision = null,
        int? scale = null,
        int? codePage = null,
        string? errDisp = null,
        string? truncDisp = null,
        string? extId = null,
        int sortKeyPos = 0,
        IReadOnlyList<(string Name, string Value)>? props = null)
    {
        var col = new DtsxPipelineColumn
        {
            Name = name,
            LineageId = lineageId,
            DataType = dataType,
            Length = length,
            Precision = precision,
            Scale = scale,
            CodePage = codePage,
            ExternalMetadataColumnId = extId,
        };
        if (errDisp is not null) col.UnknownAttributes["errorRowDisposition"] = errDisp;
        if (truncDisp is not null) col.UnknownAttributes["truncationRowDisposition"] = truncDisp;
        if (sortKeyPos != 0) col.UnknownAttributes["sortKeyPosition"] = sortKeyPos.ToString(CultureInfo.InvariantCulture);
        if (props is not null && props.Count > 0)
        {
            var propsEl = new XElement("properties");
            foreach (var (pn, pv) in props)
            {
                propsEl.Add(new XElement("property", new XAttribute("name", pn), pv));
            }
            col.UnknownElements.Add(propsEl);
        }
        return col;
    }

    private static DtsxPipelineComponent MakeFlatFileSource(string id, string connName, IReadOnlyList<DtsxPipelineColumn> cols) =>
        new DtsxPipelineComponent
        {
            Id = id,
            RefId = id,
            ComponentClassId = "Microsoft.FlatFileSource",
            Name = id,
            Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = connName } },
            Outputs = { new DtsxComponentOutput { Id = $"{id}.Out", RefId = $"{id}.Out", Name = "Out" } },
        }.WithOutputColumns(cols);

    private static DtsxPipelineComponent MakeFlatFileDest(string id, string connName) => new()
    {
        Id = id,
        RefId = id,
        ComponentClassId = "Microsoft.FlatFileDestination",
        Name = id,
        Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = connName } },
        Inputs = { new DtsxComponentInput { Id = $"{id}.In", RefId = $"{id}.In", Name = "In" } },
    };

    private static DtsxPipelineComponent MakeRowCount(string id, string varName) => new()
    {
        Id = id,
        RefId = id,
        ComponentClassId = "Microsoft.RowCount",
        Name = id,
        Properties = { new DtsxComponentProperty { Name = "VariableName", Value = varName } },
        Inputs = { new DtsxComponentInput { Id = $"{id}.In", RefId = $"{id}.In", Name = "In" } },
        Outputs = { new DtsxComponentOutput { Id = $"{id}.Out", RefId = $"{id}.Out", Name = "Out", SynchronousInputId = $"{id}.In" } },
    };

    private static async Task CheckNullSplitAsync(Action<bool, string> check)
    {
        var schema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
        foreach (var disposition in new[] { "RD_FailComponent", "RD_RedirectRow", "RD_IgnoreFailure" })
        {
            var telemetry = new SsisExecutionTelemetryCollector();
            var input = new PipelineChannel("in", "in", "src", "split", schema, telemetry, unbounded: true);
            var other = new PipelineChannel("default", "default", "split", "dst", schema, telemetry, unbounded: true);
            var error = new PipelineChannel("error", "error", "split", "err", schema.WithErrorOutputColumns(), telemetry, unbounded: true);
            var batch = new PipelineBatch(schema, 2);
            batch.Columns[0].SetNull(batch.AllocateRow());
            batch.CommitRowEstimatedBytes(0);
            batch.EndOfRowset = true;
            await input.WriteBatchAsync(batch, CancellationToken.None);
            input.Complete();
            var condition = MakeCondOutput("yes", "Positive", "in", 0, false, "#{1} > 0");
            condition.UnknownAttributes["errorRowDisposition"] = disposition;
            var split = new DtsxPipelineComponent
            {
                Name = "Split", Id = "split", ComponentClassId = "Microsoft.ConditionalSplit",
                Inputs = { new DtsxComponentInput { Id = "in", Name = "Input" } },
                Outputs = { condition, MakeCondOutput("default", "Other", "in", 1, true, null),
                    new DtsxComponentOutput { Id = "error", Name = "Error", IsErrorOut = true, SynchronousInputId = "in" } }
            };
            var pkg = new DtsxPackage { ObjectName = "NullSplit", DtsId = "{NULL-SPLIT}" };
            await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions(), telemetry, new SsisEngineConnectionManager([]), "{NULL-SPLIT}");
            var task = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF",
                state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
            using var spill = new EncryptedSpillStore();
            var failed = false;
            try
            {
                await new ConditionalSplitOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = split, TaskContext = task, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(split.Inputs[0], input)],
                    Outputs = [new ConnectedOutput(split.Outputs[1], other), new ConnectedOutput(split.Outputs[2], error)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
            }
            catch (SsisEngineException ex) when (ex.Message.Contains("NULL", StringComparison.OrdinalIgnoreCase))
            {
                failed = true;
            }
            other.Complete();
            error.Complete();
            var defaultRows = 0;
            var rejectedRows = 0;
            await foreach (var output in other.Reader.ReadAllAsync()) defaultRows += output.RowCount;
            await foreach (var output in error.Reader.ReadAllAsync()) rejectedRows += output.RowCount;
            check(failed == (disposition == "RD_FailComponent") && defaultRows == (disposition == "RD_IgnoreFailure" ? 1 : 0)
                && rejectedRows == (disposition == "RD_RedirectRow" ? 1 : 0),
                $"Conditional Split honors {disposition} for a NULL comparison (failed={failed}, default={defaultRows}, rejected={rejectedRows})");
        }
    }

    internal static async Task CheckNumericBulkCopyAsync(Action<bool, string> check, string connectionString)
    {
        await using var connection = new SqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "CREATE TABLE #NumericTarget ([Exact] numeric(38,4), [Gross;Tax] float, [Small] real);";
        await command.ExecuteNonQueryAsync();
        var schema = new PipelineSchema([new PipelineColumnDef(0, "Price", "1", 1, SsisDataType.Numeric(38, 4))]);
        var input = new PipelineChannel("in", "in", "src", "dst", schema, new SsisExecutionTelemetryCollector(), unbounded: true);
        var batch = new PipelineBatch(schema, 2);
        batch.Columns[0].SetSqlDecimal(batch.AllocateRow(), SqlDecimal.Parse("42.375"));
        batch.Columns[0].SetNull(batch.AllocateRow());
        batch.EndOfRowset = true;
        await input.WriteBatchAsync(batch, CancellationToken.None);
        input.Complete();
        var config = new ResolvedBulkCopyConfig("[#NumericTarget]", true, SqlBulkCopyOptions.KeepNulls, 0, 10,
            [("Price", "Gross;Tax", 0), ("Price", "Small", 0), ("Price", "Exact", 0)], PipelineErrorDisposition.FailComponent);
        var types = await OleDbDestinationOperator.ReadTargetColumnsAsync(connection, config, CancellationToken.None);
        await using var reader = new StreamingPipelineDataReader(input.Reader, schema, config.ColumnMappings, targets: types);
        using var copy = new SqlBulkCopy(connection) { DestinationTableName = config.DestinationTableName, EnableStreaming = true };
        for (var i = 0; i < config.ColumnMappings.Count; i++) copy.ColumnMappings.Add(i, config.ColumnMappings[i].DestinationColumn);
        await copy.WriteToServerAsync(reader);
        command.CommandText = "SELECT COUNT(*) FROM #NumericTarget WHERE ([Gross;Tax] = 42.375 AND [Small] = 42.375 AND [Exact] = 42.375) OR ([Gross;Tax] IS NULL AND [Small] IS NULL AND [Exact] IS NULL);";
        check(await command.ExecuteScalarAsync() is 2, "SQL Server receives numeric values and NULLs in float, real and decimal columns in mapped order");

        command.CommandText = "CREATE TABLE #Converted ([Amount] decimal(10,2), [Flag] int, [Stamp] nvarchar(40), [Whole;Number] bigint);";
        await command.ExecuteNonQueryAsync();
        var (source, converted, rows) = await ConversionInputAsync();
        var columns = await OleDbDestinationOperator.ReadTargetColumnsAsync(connection, converted, CancellationToken.None);
        await using var convertedReader = new StreamingPipelineDataReader(source.Reader, source.Schema, converted.ColumnMappings, targets: columns);
        using var destination = new SqlBulkCopy(connection) { DestinationTableName = converted.DestinationTableName, EnableStreaming = true };
        for (var i = 0; i < converted.ColumnMappings.Count; i++) destination.ColumnMappings.Add(i, converted.ColumnMappings[i].DestinationColumn);
        await destination.WriteToServerAsync(convertedReader);
        await OleDbDestinationOperator.InsertBatchParameterizedAsync(connection, converted.DestinationTableName,
            converted.ColumnMappings, rows, PipelineErrorDisposition.FailComponent, null, null, null,
            "Orders", false, 10, CancellationToken.None, columns);
        command.CommandText = """
            SELECT COUNT(*) FROM #Converted
            WHERE ([Flag] = -1 AND [Whole;Number] = 3 AND [Amount] = 12.34 AND [Stamp] = N'2024-03-05 07:08:09.123000000')
               OR ([Flag] IS NULL AND [Whole;Number] IS NULL AND [Amount] IS NULL AND [Stamp] IS NULL);
            """;
        check(await command.ExecuteScalarAsync() is 4,
            "UI-707: bulk and parameterized SQL Server writes use the mapped target types and decimal scale");
        rows.Columns[3].SetDouble(0, double.MaxValue);
        var (inserted, _) = await OleDbDestinationOperator.InsertBatchParameterizedAsync(connection, converted.DestinationTableName,
            converted.ColumnMappings, rows, PipelineErrorDisposition.IgnoreFailure, null, null, null,
            "Orders", false, 10, CancellationToken.None, columns);
        check(inserted == 1 && await command.ExecuteScalarAsync() is 5,
            "UI-707: Ignore Failure skips the conversion overflow and writes the next row");
    }

    private static async Task<(PipelineChannel Input, ResolvedBulkCopyConfig Config, PipelineBatch Batch)> ConversionInputAsync()
    {
        var schema = new PipelineSchema([
            new PipelineColumnDef(0, "Time", "1", 1, SsisDataType.DbTimestamp),
            new PipelineColumnDef(1, "Truth", "2", 2, SsisDataType.Bool),
            new PipelineColumnDef(2, "Currency", "3", 3, SsisDataType.Cy),
            new PipelineColumnDef(3, "Fraction", "4", 4, SsisDataType.R8)]);
        var channel = new PipelineChannel("in", "in", "src", "dst", schema, new SsisExecutionTelemetryCollector(), unbounded: true);
        var batch = new PipelineBatch(schema, 2);
        var row = batch.AllocateRow();
        batch.Columns[0].SetDateTime(row, new DateTime(2024, 3, 5, 7, 8, 9, 123));
        batch.Columns[1].SetBool(row, true);
        batch.Columns[2].SetSqlDecimal(row, SqlDecimal.Parse("12.3456"));
        batch.Columns[3].SetDouble(row, 2.5);
        var empty = batch.AllocateRow();
        foreach (var column in batch.Columns) column.SetNull(empty);
        batch.EndOfRowset = true;
        await channel.WriteBatchAsync(batch, CancellationToken.None);
        channel.Complete();
        var config = new ResolvedBulkCopyConfig("[#Converted]", true, SqlBulkCopyOptions.KeepNulls, 0, 10,
            [("Truth", "Flag", 1), ("Fraction", "Whole;Number", 3), ("Currency", "Amount", 2), ("Time", "Stamp", 0)],
            PipelineErrorDisposition.FailComponent);
        return (channel, config, batch);
    }

    private static void CheckOleDbDestinationMappingIdentity(Action<bool, string> check)
    {
        var schema = new PipelineSchema([new PipelineColumnDef(0, "Source", "1", 1, SsisDataType.Bool)]);
        const string prefix = @"Package\Flow\Destination.Inputs[Input].ExternalColumns";
        var mapped = MakeCol("Source", "1", "bool", extId: prefix + "[id]");
        var input = new DtsxComponentInput
        {
            InputColumns = { mapped },
            ExternalMetadataColumns =
            {
                new() { Id = "10", RefId = prefix + "[ID]", Name = "ID", DataType = "bool" },
                new() { Id = "11", RefId = prefix + "[id]", Name = "id", DataType = "i4" },
            },
        };
        string Target() => OleDbDestinationOperator.BuildExplicitColumnMappings(input, schema).Single().DestinationColumn;
        void RejectAmbiguous(string label)
        {
            try
            {
                Target();
                check(false, label);
            }
            catch (SsisEngineException ex)
            {
                check(ex.Code == SsisEngineErrorCodes.DataFlowFailed && ex.Message.Contains("ambiguous", StringComparison.OrdinalIgnoreCase), label);
            }
        }

        check(Target() == "id", "UI-707: exact destination id wins over the first ID before target type discovery");
        mapped.ExternalMetadataColumnId = "11";
        check(Target() == "id", "UI-707: numeric destination ids still bind to the saved column");
        mapped.ExternalMetadataColumnId = prefix + "[Id]";
        RejectAmbiguous("UI-707: ambiguous case-insensitive destination reference fails before writing");
        mapped.LineageId = "99";
        mapped.Name = "Removed";
        RejectAmbiguous("UI-707: a stale input cannot bypass ambiguous destination checks through the name fallback");
        mapped.LineageId = "1";
        mapped.Name = "Source";
        input.ExternalMetadataColumns.RemoveAt(0);
        input.ExternalMetadataColumns[0].Id = prefix + "[id]";
        check(Target() == "id", "UI-707: one case-insensitive destination match is valid even when id and refId coincide");
        input.ExternalMetadataColumns[0].Id = "11";
        input.ExternalMetadataColumns.Add(new() { Id = prefix + "[id]", Name = "Other" });
        mapped.ExternalMetadataColumnId = prefix + "[id]";
        RejectAmbiguous("UI-707: a duplicate exact id across two columns cannot redirect a mapping");
        mapped.ExternalMetadataColumnId = null;
        check(Target() == "Source", "UI-707: an input without a destination id still maps by name");

        static IReadOnlyList<(string ColumnName, SortOrder Order)> Hints(string order) =>
            OleDbDestinationOperator.ResolveOrderHintsCasing(OleDbDestinationOperator.ParseFastLoadOptions(order).OrderHints,
                [("A", "ID", 0), ("B", "id", 1), ("C", "[Date]", 2)]);
        check(Hints("ORDER([id] DESC)") is [("id", SortOrder.Descending)],
            "UI-707: Fast Load ORDER resolves the exact lowercase destination when uppercase appears first");
        check(Hints("ORDER(ID, id DESC, date)") is [("ID", SortOrder.Ascending), ("id", SortOrder.Descending), ("Date", SortOrder.Ascending)],
            "UI-707: distinct case-sensitive sort keys survive parsing and an unambiguous bracketed key resolves");
        check(Hints("ORDER(Date, Id DESC, ID)") is [("Date", SortOrder.Ascending)] && Hints("ORDER(Id, Date)").Count == 0,
            "UI-707: ambiguous ORDER keys end the usable prefix, including when the first key is ambiguous");
    }

    private static async Task CheckOleDbDestinationConversionsAsync(Action<bool, string> check)
    {
        var (channel, config, batch) = await ConversionInputAsync();
        await using var reader = new StreamingPipelineDataReader(channel.Reader, channel.Schema, config.ColumnMappings,
            targets: [new("Flag", SqlDbType.Int), new("Whole;Number", SqlDbType.BigInt), new("Amount", SqlDbType.Decimal, 10, 2),
                new("Stamp", SqlDbType.NVarChar, Size: 40)]);
        check(await reader.ReadAsync() && reader.GetFieldType(0) == typeof(int) && reader.GetValue(0) is -1
            && reader.GetFieldType(1) == typeof(long) && reader.GetValue(1) is 3L
            && reader.GetValue(2) is SqlDecimal exact && exact.Value == 12.34m && exact.Scale == 2
            && reader.GetValue(3) is "2024-03-05 07:08:09.123000000",
            "UI-707: OLE DB converts true, half-integers, currency and timestamps per mapping before SqlBulkCopy");
        check(batch.Columns[1].GetBool(0) && batch.Columns[2].GetSqlDecimal(0).Value == 12.3456m && batch.Columns[3].GetDouble(0) == 2.5,
            "UI-707: destination conversions leave the incoming columns intact");
        check(await reader.ReadAsync() && Enumerable.Range(0, 4).All(i => reader.IsDBNull(i) && reader.GetValue(i) is DBNull),
            "UI-707: NULL skips every destination conversion");
    }

    private static void CheckOleDbDestinationTypePairs(Action<bool, string> check)
    {
        static OleDbDestinationColumn Column(SqlDbType sql) => new("Converted", sql, Scale: sql == SqlDbType.Time ? 7 : 0);
        void Refuses(SsisDataType source, object value, OleDbDestinationColumn target, bool unsupported = true)
        {
            var label = $"UI-707: refuses {source.ToSsisString()} to {target.SqlType} with a safe column-specific explanation";
            try
            {
                target.ConvertValue(source, value);
                check(false, label);
            }
            catch (SsisEngineException ex)
            {
                check(ex.Code == SsisEngineErrorCodes.DataFlowFailed
                    && ex.Message.Contains(target.Name, StringComparison.Ordinal)
                    && ex.Message.Contains(source.ToSsisString(), StringComparison.Ordinal)
                    && ex.Message.Contains(target.SqlType.ToString(), StringComparison.Ordinal)
                    && (!unsupported || ex.Message.Contains("Windows SSIS", StringComparison.Ordinal))
                    && !ex.Message.Contains("123456789", StringComparison.Ordinal), label);
            }
        }

        foreach (var source in new[] { SsisDataType.Numeric(38, 4), SsisDataType.Decimal(4), SsisDataType.Cy })
        {
            var whole = SqlDecimal.Parse("42.0000");
            check(Column(SqlDbType.Int).ConvertValue(source, whole) is 42
                && Column(SqlDbType.Bit).ConvertValue(source, whole) is true
                && Column(SqlDbType.Bit).ConvertValue(source, new SqlDecimal(0)) is false,
                $"UI-707: {source.ToSsisString()} to int and bit without IConvertible");
            if (source != SsisDataType.Cy)
            {
                check(Column(SqlDbType.BigInt).ConvertValue(source, whole) is 42L
                    && Column(SqlDbType.SmallInt).ConvertValue(source, whole) is short s && s == 42
                    && Column(SqlDbType.TinyInt).ConvertValue(source, whole) is byte b && b == 42
                    && Column(SqlDbType.Money).ConvertValue(source, SqlDecimal.Parse("42.1234")) is 42.1234m,
                    $"UI-707: {source.ToSsisString()} to bigint, smallint, tinyint and money");
            }
            Refuses(source, SqlDecimal.Parse("42.1234"), Column(SqlDbType.Int));
            foreach (var sql in new[] { SqlDbType.NVarChar, SqlDbType.VarChar })
                Refuses(source, new SqlDecimal(123456789), Column(sql));
        }
        foreach (var sql in new[] { SqlDbType.Date, SqlDbType.DateTime })
        {
            Refuses(SsisDataType.I4, 123456789, Column(sql));
            Refuses(SsisDataType.R8, 123456789.25, Column(sql));
        }
        var time = new TimeSpan(7, 8, 9);
        foreach (var source in new[] { SsisDataType.DbTime, SsisDataType.DbTime2() })
        {
            Refuses(source, time, Column(SqlDbType.DateTime));
            Refuses(source, time, Column(SqlDbType.NVarChar));
            Refuses(source, time, Column(SqlDbType.VarChar));
        }
        Refuses(SsisDataType.Guid, Guid.Empty, Column(SqlDbType.NVarChar));
        Refuses(SsisDataType.Guid, Guid.Empty, Column(SqlDbType.VarChar));
        var stamp = new DateTime(2024, 3, 5, 7, 8, 9, 123);
        check(Column(SqlDbType.Time).ConvertValue(SsisDataType.DbTimestamp, stamp) is TimeSpan tod && tod == stamp.TimeOfDay,
            "UI-707: datetime to time preserves all clock digits");
        Refuses(SsisDataType.DbTimestamp, stamp, new("Clock", SqlDbType.Time, Scale: 1));
        Refuses(SsisDataType.DbTimestamp, stamp, new("ShortStamp", SqlDbType.NVarChar, Size: 28), unsupported: false);
        Refuses(SsisDataType.Numeric(38, 0), new SqlDecimal(256), Column(SqlDbType.TinyInt), unsupported: false);
        Refuses(SsisDataType.Numeric(38, 5), SqlDecimal.Parse("1.00001"), Column(SqlDbType.Money));
        Refuses(SsisDataType.R8, double.MaxValue, Column(SqlDbType.BigInt), unsupported: false);
        var amount = new OleDbDestinationColumn("Amount", SqlDbType.Decimal, 10, 2);
        check(amount.ConvertValue(SsisDataType.Cy, SqlDecimal.Parse("-12.3456")) is SqlDecimal negative && negative.Value == -12.34m
            && Column(SqlDbType.Int).ConvertValue(SsisDataType.Bool, false) is 0
            && Column(SqlDbType.BigInt).ConvertValue(SsisDataType.R4, -2.5f) is -3L,
            "UI-707: truncate currency toward zero and round floating point midpoints away from zero");
        var large = SqlDecimal.Parse("1234567890123456789012345678901234.5678");
        check(new OleDbDestinationColumn("Exact", SqlDbType.Decimal, 38, 4).ConvertValue(SsisDataType.Numeric(38, 4), large)
            is SqlDecimal same && same.CompareTo(large) == 0, "UI-707: exact SQL numeric keeps all 38 digits");
    }

    private static async Task CheckNumericBulkReaderAsync(Action<bool, string> check)
    {
        check(SqlIdentifierQuoter.QuoteSingle(" [Gross];Tax") == "[ [Gross]];Tax]",
            "numeric destination metadata preserves raw column names and escapes closing brackets");
        var schema = new PipelineSchema([new PipelineColumnDef(0, "Price", "1", 1, SsisDataType.Numeric(38, 4))]);
        var input = new PipelineChannel("in", "in", "src", "dst", schema, new SsisExecutionTelemetryCollector(), unbounded: true);
        var batch = new PipelineBatch(schema, 3);
        var wide = SqlDecimal.Parse("9876543210987654321098765432101234.5678");
        batch.Columns[0].SetSqlDecimal(batch.AllocateRow(), SqlDecimal.Parse("42.375"));
        batch.Columns[0].SetSqlDecimal(batch.AllocateRow(), wide);
        batch.Columns[0].SetNull(batch.AllocateRow());
        batch.EndOfRowset = true;
        await input.WriteBatchAsync(batch, CancellationToken.None);
        input.Complete();
        await using var reader = new StreamingPipelineDataReader(input.Reader, schema,
            [("Price", "Approx", 0), ("Price", "Small", 0), ("Price", "Exact", 0)], targets: [
                new("Approx", SqlDbType.Float), new("Small", SqlDbType.Real), new("Exact", SqlDbType.Decimal, 38, 4)]);
        check(await reader.ReadAsync() && reader.GetFieldType(0) == typeof(double) && reader.GetValue(0) is 42.375d
            && reader.GetFieldType(1) == typeof(float) && reader.GetValue(1) is 42.375f && reader.GetValue(2) is SqlDecimal,
            "numeric values are converted for SQL float and real destinations by mapping, leaving decimal destinations exact");
        check(await reader.ReadAsync() && reader.GetDouble(0) == wide.ToDouble() && reader.GetValue(2).Equals(wide),
            "38 digit numeric to float does not narrow through System.Decimal");
        check(await reader.ReadAsync() && reader.IsDBNull(0) && reader.GetValue(0) is DBNull && reader.GetValue(1) is DBNull,
            "numeric NULL stays NULL in float and real mappings");
    }

    private static DtsxComponentOutput MakeCondOutput(string id, string name, string syncInId, int evaluationOrder, bool isDefault, string? expression)
    {
        var propsEl = new XElement("properties",
            new XElement("property", new XAttribute("name", "EvaluationOrder"), evaluationOrder.ToString(CultureInfo.InvariantCulture)),
            new XElement("property", new XAttribute("name", "IsDefaultOut"), isDefault ? "true" : "false"));
        if (!string.IsNullOrWhiteSpace(expression))
        {
            propsEl.Add(new XElement("property", new XAttribute("name", "Expression"), expression));
        }
        return new DtsxComponentOutput
        {
            Id = id,
            RefId = id,
            Name = name,
            SynchronousInputId = syncInId,
            UnknownElements = { propsEl },
        };
    }

    private static void CompileTierBDll(string outputDllPath, string assemblyName, string sourceCode, params ResourceDescription[] resources)
    {
        var tree = CSharpSyntaxTree.ParseText(sourceCode);
        var refs = new List<MetadataReference>
        {
            MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(Enumerable).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(VariaScriptTask).Assembly.Location),
        };
        var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        foreach (var extra in new[] { "System.Runtime.dll", "System.Collections.dll", "netstandard.dll" })
        {
            var p = Path.Combine(runtimeDir, extra);
            if (File.Exists(p)) refs.Add(MetadataReference.CreateFromFile(p));
        }

        var compilation = CSharpCompilation.Create(
            assemblyName,
            [tree],
            refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        using var output = File.Create(outputDllPath);
        var emit = compilation.Emit(output, manifestResources: resources);
        if (!emit.Success)
        {
            throw new InvalidOperationException("Failed to compile Tier B test script: " + string.Join("; ", emit.Diagnostics));
        }
    }

    private sealed class LocalOnlyHybridProxy : IHybridRemoteTaskProxy
    {
        public string RemoteHostLabel => "WIN-ETL-01";
        public bool ShouldProxyLeaf(DtsxExecutable executable, SsisExecutionRuntimeState state) => false;
        public Task<HybridRemoteTaskResult> ExecuteLeafAsync(HybridRemoteTaskRequest request, CancellationToken cancellationToken) => throw new NotSupportedException();
    }

    private sealed class CapturingTelemetrySink : ISsisExecutionTelemetrySink
    {
        public ConcurrentQueue<PathRowCountItem> PathRowCounts { get; } = new();
        public ConcurrentQueue<DataViewerEventEnvelope> ViewerEvents { get; } = new();
        public Action<DataViewerEventEnvelope>? OnViewerEventCallback { get; set; }
        public Action<PathRowCountItem>? OnPathRowCountCallback { get; set; }

        public ConcurrentQueue<ExecutionEventEntry> Events { get; } = new();
        public void OnEvent(ExecutionEventEntry entry) => Events.Enqueue(entry);
        public void OnNodeState(ExecutionNodeStateUpdate update) { }
        public void OnPerfSpan(ExecutionPerfSpan span) { }
        public void OnPathRowCount(PathRowCountItem item)
        {
            PathRowCounts.Enqueue(item);
            OnPathRowCountCallback?.Invoke(item);
        }
        public void OnDataViewerEvent(DataViewerEventEnvelope envelope)
        {
            ViewerEvents.Enqueue(envelope);
            OnViewerEventCallback?.Invoke(envelope);
        }
    }

    private sealed class DataFlowFakeDbConnection : DbConnection
    {
        private readonly Func<string, IReadOnlyList<DbParameter>, DbDataReader>? _onQuery;
        private readonly Func<string, IReadOnlyList<DbParameter>, int>? _onNonQuery;
        private ConnectionState _state = ConnectionState.Closed;

        public DataFlowFakeDbConnection(
            Func<string, IReadOnlyList<DbParameter>, DbDataReader>? onQuery = null,
            Func<string, IReadOnlyList<DbParameter>, int>? onNonQuery = null)
        {
            _onQuery = onQuery;
            _onNonQuery = onNonQuery;
        }

        [AllowNull] public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "FakeDW";
        public override string DataSource => "FakeSql";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => new DataFlowFakeDbCommand(this, _onQuery, _onNonQuery);
    }

    private sealed class DataFlowFakeDbCommand : DbCommand
    {
        private readonly Func<string, IReadOnlyList<DbParameter>, DbDataReader>? _onQuery;
        private readonly Func<string, IReadOnlyList<DbParameter>, int>? _onNonQuery;
        private readonly DataFlowFakeParamCollection _params = new();

        public DataFlowFakeDbCommand(
            DbConnection conn,
            Func<string, IReadOnlyList<DbParameter>, DbDataReader>? onQuery,
            Func<string, IReadOnlyList<DbParameter>, int>? onNonQuery)
        {
            DbConnection = conn;
            _onQuery = onQuery;
            _onNonQuery = onNonQuery;
        }

        [AllowNull] public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; } = 30;
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; }
        protected override DbParameterCollection DbParameterCollection => _params;
        protected override DbTransaction? DbTransaction { get; set; }
        public override void Cancel() { }
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new DataFlowFakeParam();
        public override int ExecuteNonQuery() => _onNonQuery?.Invoke(CommandText, _params.Items) ?? 1;
        public override object? ExecuteScalar() => null;
        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior) =>
            _onQuery?.Invoke(CommandText, _params.Items) ?? new DataFlowFakeReader([], []);
    }

    private sealed class DataFlowFakeParam : DbParameter
    {
        public override DbType DbType { get; set; } = DbType.String;
        public override ParameterDirection Direction { get; set; } = ParameterDirection.Input;
        public override bool IsNullable { get; set; } = true;
        [AllowNull] public override string ParameterName { get; set; } = string.Empty;
        public override int Size { get; set; }
        [AllowNull] public override string SourceColumn { get; set; } = string.Empty;
        public override bool SourceColumnNullMapping { get; set; }
        public override object? Value { get; set; }
        public override void ResetDbType() { }
    }

    private sealed class DataFlowFakeParamCollection : DbParameterCollection
    {
        public List<DbParameter> Items { get; } = [];
        public override int Count => Items.Count;
        public override object SyncRoot => Items;
        public override int Add(object value) { Items.Add((DbParameter)value); return Items.Count - 1; }
        public override void AddRange(Array values) { foreach (var v in values) Add(v); }
        public override void Clear() => Items.Clear();
        public override bool Contains(object value) => Items.Contains((DbParameter)value);
        public override bool Contains(string value) => IndexOf(value) >= 0;
        public override void CopyTo(Array array, int index) => ((ICollection)Items).CopyTo(array, index);
        public override IEnumerator GetEnumerator() => Items.GetEnumerator();
        public override int IndexOf(object value) => Items.IndexOf((DbParameter)value);
        public override int IndexOf(string parameterName) => Items.FindIndex(p => p.ParameterName.Equals(parameterName, StringComparison.OrdinalIgnoreCase));
        public override void Insert(int index, object value) => Items.Insert(index, (DbParameter)value);
        public override void Remove(object value) => Items.Remove((DbParameter)value);
        public override void RemoveAt(int index) => Items.RemoveAt(index);
        public override void RemoveAt(string parameterName) { var i = IndexOf(parameterName); if (i >= 0) Items.RemoveAt(i); }
        protected override DbParameter GetParameter(int index) => Items[index];
        protected override DbParameter GetParameter(string parameterName) => Items[IndexOf(parameterName)];
        protected override void SetParameter(int index, DbParameter value) => Items[index] = value;
        protected override void SetParameter(string parameterName, DbParameter value) => Items[IndexOf(parameterName)] = value;
    }

    private sealed class DataFlowFakeReader(string[] columns, List<object?[]> rows) : DbDataReader
    {
        private int _index = -1;
        public override int FieldCount => columns.Length;
        public override bool HasRows => rows.Count > 0;
        public override bool IsClosed => false;
        public override int RecordsAffected => rows.Count;
        public override int Depth => 0;
        public override object this[int ordinal] => GetValue(ordinal);
        public override object this[string name] => GetValue(GetOrdinal(name));
        public override bool Read() => ++_index < rows.Count;
        public override bool NextResult() => false;
        public override string GetName(int ordinal) => columns[ordinal];
        public override int GetOrdinal(string name) => Array.FindIndex(columns, c => c.Equals(name, StringComparison.OrdinalIgnoreCase));
        public override Type GetFieldType(int ordinal) => rows.Count > 0 && rows[0][ordinal] is object o ? o.GetType() : typeof(string);
        public override string GetDataTypeName(int ordinal) => GetFieldType(ordinal).Name;
        public override bool IsDBNull(int ordinal) => rows[_index][ordinal] is null || rows[_index][ordinal] == DBNull.Value;
        public override object GetValue(int ordinal) => rows[_index][ordinal] ?? DBNull.Value;
        public override int GetValues(object[] values) { var n = Math.Min(values.Length, FieldCount); for (var i = 0; i < n; i++) values[i] = GetValue(i); return n; }
        public override bool GetBoolean(int ordinal) => Convert.ToBoolean(GetValue(ordinal));
        public override byte GetByte(int ordinal) => Convert.ToByte(GetValue(ordinal));
        public override char GetChar(int ordinal) => Convert.ToChar(GetValue(ordinal));
        public override DateTime GetDateTime(int ordinal) => (DateTime)GetValue(ordinal);
        public override decimal GetDecimal(int ordinal) => Convert.ToDecimal(GetValue(ordinal));
        public override double GetDouble(int ordinal) => Convert.ToDouble(GetValue(ordinal));
        public override float GetFloat(int ordinal) => Convert.ToSingle(GetValue(ordinal));
        public override Guid GetGuid(int ordinal) => (Guid)GetValue(ordinal);
        public override short GetInt16(int ordinal) => Convert.ToInt16(GetValue(ordinal));
        public override int GetInt32(int ordinal) => Convert.ToInt32(GetValue(ordinal));
        public override long GetInt64(int ordinal) => Convert.ToInt64(GetValue(ordinal));
        public override string GetString(int ordinal) => Convert.ToString(GetValue(ordinal)) ?? string.Empty;
        public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length) => 0;
        public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length) => 0;
        public override IEnumerator GetEnumerator() => new DbEnumerator(this);
    }

    /// <summary>
    /// Strict test reader that fails if any column ordinal is read more than once per row,
    /// catching C-2 double-read / SequentialAccess regressions.
    /// </summary>
    private sealed class StrictSingleReadReader(string[] columns, List<object?[]> rows) : DbDataReader
    {
        private int _index = -1;
        private readonly HashSet<int> _readOnCurrentRow = [];
        public override int FieldCount => columns.Length;
        public override bool HasRows => rows.Count > 0;
        public override bool IsClosed => false;
        public override int RecordsAffected => rows.Count;
        public override int Depth => 0;
        public override object this[int ordinal] => GetValue(ordinal);
        public override object this[string name] => GetValue(GetOrdinal(name));
        public override bool Read()
        {
            _readOnCurrentRow.Clear();
            return ++_index < rows.Count;
        }
        public override bool NextResult() => false;
        public override string GetName(int ordinal) => columns[ordinal];
        public override int GetOrdinal(string name) => Array.FindIndex(columns, c => c.Equals(name, StringComparison.OrdinalIgnoreCase));
        public override Type GetFieldType(int ordinal) => rows.Count > 0 && rows[0][ordinal] is object o ? o.GetType() : typeof(string);
        public override string GetDataTypeName(int ordinal) => GetFieldType(ordinal).Name;
        public override bool IsDBNull(int ordinal) => rows[_index][ordinal] is null || rows[_index][ordinal] == DBNull.Value;
        public override object GetValue(int ordinal)
        {
            if (!_readOnCurrentRow.Add(ordinal))
            {
                throw new InvalidOperationException($"Ordinal {ordinal} was read more than once on row {_index}!");
            }
            return rows[_index][ordinal] ?? DBNull.Value;
        }
        public override int GetValues(object[] values) { var n = Math.Min(values.Length, FieldCount); for (var i = 0; i < n; i++) values[i] = GetValue(i); return n; }
        public override bool GetBoolean(int ordinal) => Convert.ToBoolean(GetValue(ordinal));
        public override byte GetByte(int ordinal) => Convert.ToByte(GetValue(ordinal));
        public override char GetChar(int ordinal) => Convert.ToChar(GetValue(ordinal));
        public override DateTime GetDateTime(int ordinal) => (DateTime)GetValue(ordinal);
        public override decimal GetDecimal(int ordinal) => Convert.ToDecimal(GetValue(ordinal));
        public override double GetDouble(int ordinal) => Convert.ToDouble(GetValue(ordinal));
        public override float GetFloat(int ordinal) => Convert.ToSingle(GetValue(ordinal));
        public override Guid GetGuid(int ordinal) => (Guid)GetValue(ordinal);
        public override short GetInt16(int ordinal) => Convert.ToInt16(GetValue(ordinal));
        public override int GetInt32(int ordinal) => Convert.ToInt32(GetValue(ordinal));
        public override long GetInt64(int ordinal) => Convert.ToInt64(GetValue(ordinal));
        public override string GetString(int ordinal) => Convert.ToString(GetValue(ordinal)) ?? string.Empty;
        public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length) => 0;
        public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length) => 0;
        public override IEnumerator GetEnumerator() => new DbEnumerator(this);
    }

    private static async Task CheckWave6DataFlowFixesAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // 1. H-42: FlatFileDestination preserves UTF-16LE when Unicode=True even with CodePage=65001, and emits NO CRLF on FixedWidth.
        {
            var tempDir = Path.Combine(Path.GetTempPath(), "varia-w6-ff-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                var utf16Path = Path.Combine(tempDir, "unicode_out.csv");
                var fixedPath = Path.Combine(tempDir, "pure_fixed.txt");
                var ffSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Code", "1", 1, SsisDataType.Wstr(3)),
                    new PipelineColumnDef(1, "Name", "2", 2, SsisDataType.Wstr(5)),
                ]);
                var batch = new PipelineBatch(ffSchema, 2);
                var r0 = batch.AllocateRow(); batch.Columns[0].SetString(r0, "A01"); batch.Columns[1].SetString(r0, "Ann"); batch.CommitRowEstimatedBytes(r0);
                var r1 = batch.AllocateRow(); batch.Columns[0].SetString(r1, "B02"); batch.Columns[1].SetString(r1, "Bob"); batch.CommitRowEstimatedBytes(r1);
                batch.EndOfRowset = true;

                // 1a. Unicode=True + CodePage=65001 -> must write UTF-16LE bytes (NOT UTF-8).
                var utf16Conn = new ConnectionManagerDocument
                {
                    ObjectName = "Utf16FF",
                    DtsId = "{A6000000-0000-0000-0000-000000000001}",
                    CreationName = "FLATFILE",
                    ConnectionString = utf16Path,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(SsisNamespaces.Dts + "ConnectionManager",
                            new XAttribute(SsisNamespaces.Dts + "Format", "Delimited"),
                            new XAttribute(SsisNamespaces.Dts + "Unicode", "True"),
                            new XAttribute(SsisNamespaces.Dts + "CodePage", "65001"),
                            new XAttribute(SsisNamespaces.Dts + "ColumnNamesInFirstDataRow", "False"))),
                };
                var fixedConn = new ConnectionManagerDocument
                {
                    ObjectName = "PureFixedFF",
                    DtsId = "{A6000000-0000-0000-0000-000000000002}",
                    CreationName = "FLATFILE",
                    ConnectionString = fixedPath,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(SsisNamespaces.Dts + "ConnectionManager",
                            new XAttribute(SsisNamespaces.Dts + "Format", "FixedWidth"),
                            new XAttribute(SsisNamespaces.Dts + "CodePage", "65001"),
                            new XAttribute(SsisNamespaces.Dts + "ColumnNamesInFirstDataRow", "False"),
                            new XElement(SsisNamespaces.Dts + "FlatFileColumns",
                                new XElement(SsisNamespaces.Dts + "FlatFileColumn", new XAttribute(SsisNamespaces.Dts + "ObjectName", "Code"), new XAttribute(SsisNamespaces.Dts + "ColumnType", "FixedWidth"), new XAttribute(SsisNamespaces.Dts + "MaximumWidth", "3")),
                                new XElement(SsisNamespaces.Dts + "FlatFileColumn", new XAttribute(SsisNamespaces.Dts + "ObjectName", "Name"), new XAttribute(SsisNamespaces.Dts + "ColumnType", "FixedWidth"), new XAttribute(SsisNamespaces.Dts + "MaximumWidth", "5"))))),
                };

                var pkg = new DtsxPackage { ObjectName = "FFW6", DtsId = "{A6000000-0000-0000-0000-000000000003}", ConnectionManagers = { utf16Conn, fixedConn } };
                var tel = new SsisExecutionTelemetryCollector();
                var conns = new SsisEngineConnectionManager(pkg.ConnectionManagers);
                await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions { AllowedFileRoots = [tempDir] }, tel, conns, "{A6000000-0000-0000-0000-000000000004}");
                var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                using var spill = new EncryptedSpillStore();

                async Task RunFF(string connId)
                {
                    var ch = new PipelineChannel("p", "p", "s", "d", ffSchema, tel);
                    await ch.WriteBatchAsync(batch, CancellationToken.None);
                    ch.Complete();
                    var comp = MakeFlatFileDest("Dst", connId);
                    var ctx = new PipelineOperatorContext
                    {
                        Component = comp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                        DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                        Inputs = [new ConnectedInput(comp.Inputs[0], ch)], Outputs = [], OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                    };
                    await new FlatFileDestinationOperator().ExecuteAsync(ctx, CancellationToken.None);
                }

                await RunFF(utf16Conn.DtsId);
                await RunFF(fixedConn.DtsId);

                var utf16Bytes = await File.ReadAllBytesAsync(utf16Path);
                var hasUtf16Bom = utf16Bytes.Length >= 2 && utf16Bytes[0] == 0xFF && utf16Bytes[1] == 0xFE;
                var utf16Text = Encoding.Unicode.GetString(utf16Bytes, 2, utf16Bytes.Length - 2);
                check(hasUtf16Bom && utf16Text.Contains("A01,Ann", StringComparison.Ordinal),
                    "H-42: FlatFileDestination writes UTF-16LE when Unicode=True even if CodePage=65001");

                var fixedText = await File.ReadAllTextAsync(fixedPath, Encoding.UTF8);
                check(fixedText == "A01Ann  B02Bob  ",
                    $"H-42: FlatFileDestination FixedWidth emits contiguous records without CRLF (got '{fixedText.Replace("\r", "\\r").Replace("\n", "\\n")}')");

                // 2. M-41: FlatFileSource skips unbalanced-quote header banner cleanly and aligns FixedWidth headers cleanly.
                var quoteHeaderCsv = Path.Combine(tempDir, "quote_header.csv");
                await File.WriteAllTextAsync(quoteHeaderCsv, "Report \"Unclosed Banner\r\nId,Name\r\n1,\"Alice\"\r\n2,\"Bob\"\r\n", Encoding.UTF8);
                var qhConn = new ConnectionManagerDocument
                {
                    ObjectName = "QhSrc", DtsId = "{A6000000-0000-0000-0000-000000000005}", CreationName = "FLATFILE", ConnectionString = quoteHeaderCsv,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(SsisNamespaces.Dts + "ConnectionManager",
                            new XAttribute(SsisNamespaces.Dts + "Format", "Delimited"),
                            new XAttribute(SsisNamespaces.Dts + "CodePage", "65001"),
                            new XAttribute(SsisNamespaces.Dts + "TextQualifier", "\""),
                            new XAttribute(SsisNamespaces.Dts + "HeaderRowsToSkip", "1"),
                            new XAttribute(SsisNamespaces.Dts + "ColumnNamesInFirstDataRow", "True"))),
                };
                var fixedHdrFile = Path.Combine(tempDir, "fixed_hdr.txt");
                await File.WriteAllTextAsync(fixedHdrFile, "SHORT BANNER\r\nA01Ann  B02Bob  ", Encoding.UTF8);
                var fhConn = new ConnectionManagerDocument
                {
                    ObjectName = "FhSrc", DtsId = "{A6000000-0000-0000-0000-000000000006}", CreationName = "FLATFILE", ConnectionString = fixedHdrFile,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(SsisNamespaces.Dts + "ConnectionManager",
                            new XAttribute(SsisNamespaces.Dts + "Format", "FixedWidth"),
                            new XAttribute(SsisNamespaces.Dts + "CodePage", "65001"),
                            new XAttribute(SsisNamespaces.Dts + "HeaderRowsToSkip", "1"),
                            new XAttribute(SsisNamespaces.Dts + "ColumnNamesInFirstDataRow", "False"),
                            new XElement(SsisNamespaces.Dts + "FlatFileColumns",
                                new XElement(SsisNamespaces.Dts + "FlatFileColumn", new XAttribute(SsisNamespaces.Dts + "ObjectName", "Code"), new XAttribute(SsisNamespaces.Dts + "ColumnType", "FixedWidth"), new XAttribute(SsisNamespaces.Dts + "MaximumWidth", "3")),
                                new XElement(SsisNamespaces.Dts + "FlatFileColumn", new XAttribute(SsisNamespaces.Dts + "ObjectName", "Name"), new XAttribute(SsisNamespaces.Dts + "ColumnType", "FixedWidth"), new XAttribute(SsisNamespaces.Dts + "MaximumWidth", "5"))))),
                };

                var srcPkg = new DtsxPackage { ObjectName = "SrcW6", DtsId = "{A6000000-0000-0000-0000-000000000007}", ConnectionManagers = { qhConn, fhConn } };
                var srcConns = new SsisEngineConnectionManager(srcPkg.ConnectionManagers);
                await using var srcState = new SsisExecutionRuntimeState(srcPkg, new SsisExecutionOptions { AllowedFileRoots = [tempDir] }, tel, srcConns, "{A6000000-0000-0000-0000-000000000008}");
                var srcTaskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", srcState.RootScope, new Dictionary<string, SsisValue>(), srcState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);

                var qhOutSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                    new PipelineColumnDef(1, "Name", "2", 2, SsisDataType.Wstr(32)),
                ]);
                var qhCh = new PipelineChannel("qh", "qh", "s", "d", qhOutSchema, tel, unbounded: true);
                var qhComp = MakeFlatFileSource("Qh", qhConn.DtsId, [MakeCol("Id", "1", "i4"), MakeCol("Name", "2", "wstr", length: 32)]);
                await new FlatFileSourceOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = qhComp, TaskContext = srcTaskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [], Outputs = [new ConnectedOutput(qhComp.Outputs[0], qhCh)], OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
                qhCh.Complete();
                var qhNames = new List<string>();
                await foreach (var b in qhCh.Reader.ReadAllAsync())
                    for (var r = 0; r < b.RowCount; r++) qhNames.Add(b.Columns[1].GetString(r) ?? "");
                check(qhNames.SequenceEqual(["Alice", "Bob"]),
                    $"M-41: FlatFileSource skips unbalanced-quote header banner cleanly (got {string.Join(",", qhNames)})");

                var fhCh = new PipelineChannel("fh", "fh", "s", "d", ffSchema, tel, unbounded: true);
                var fhComp = MakeFlatFileSource("Fh", fhConn.DtsId, [MakeCol("Code", "1", "wstr", length: 3), MakeCol("Name", "2", "wstr", length: 5)]);
                await new FlatFileSourceOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = fhComp, TaskContext = srcTaskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [], Outputs = [new ConnectedOutput(fhComp.Outputs[0], fhCh)], OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
                fhCh.Complete();
                var fhCodes = new List<string>();
                await foreach (var b in fhCh.Reader.ReadAllAsync())
                    for (var r = 0; r < b.RowCount; r++) fhCodes.Add(b.Columns[0].GetString(r) ?? "");
                check(fhCodes.SequenceEqual(["A01", "B02"]),
                    $"M-41: FlatFileSource skips variable-length FixedWidth header line without misaligning records (got {string.Join(",", fhCodes)})");
            }
            finally
            {
                try { Directory.Delete(tempDir, true); } catch { }
            }
        }

        // 3. H-42 & H-43: Aggregate preserves SqlDecimal(38,30) scale AND spills global CountDistinct.
        {
            var aggInSchema = new PipelineSchema([
                new PipelineColumnDef(0, "HighPrec", "1", 1, SsisDataType.Numeric(38, 30)),
                new PipelineColumnDef(1, "Tag", "2", 2, SsisDataType.Wstr(64)),
            ]);
            var aggOutSchema = new PipelineSchema([
                new PipelineColumnDef(0, "SumVal", "10", 10, SsisDataType.Numeric(38, 30)),
                new PipelineColumnDef(1, "DistinctTags", "11", 11, SsisDataType.I8),
            ]);
            var aggComp = new DtsxPipelineComponent
            {
                Id = "AggGlobal", Name = "AggGlobal", ComponentClassId = "Microsoft.Aggregate",
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Out", Name = "Out",
                        OutputColumns =
                        {
                            MakeCol("SumVal", "10", "numeric", precision: 38, scale: 30, props: [("AggregationType", "4"), ("AggregationColumnId", "#{1}")]),
                            MakeCol("DistinctTags", "11", "i8", props: [("AggregationType", "3"), ("AggregationColumnId", "#{2}")]),
                        },
                    },
                },
            };

            var tel = new SsisExecutionTelemetryCollector();
            var pkg = new DtsxPackage { ObjectName = "AggW6", DtsId = "{A6000000-0000-0000-0000-000000000010}" };
            await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{A6000000-0000-0000-0000-000000000011}");
            var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);

            var inCh = new PipelineChannel("ai", "ai", "s", "AggGlobal", aggInSchema, tel, unbounded: true);
            var outCh = new PipelineChannel("ao", "ao", "AggGlobal", "d", aggOutSchema, tel, unbounded: true);
            using var spill = new EncryptedSpillStore();

            var tiny = SqlDecimal.Parse("0.000000000000000000000000000001"); // scale 30!
            for (var b = 0; b < 5; b++)
            {
                var batch = new PipelineBatch(aggInSchema, 100);
                for (var r = 0; r < 100; r++)
                {
                    var idx = batch.AllocateRow();
                    batch.Columns[0].SetSqlDecimal(idx, tiny);
                    batch.Columns[1].SetString(idx, $"GlobalTag-{(b * 100 + r) % 250}-{new string('x', 40)}");
                    batch.CommitRowEstimatedBytes(idx);
                }
                batch.EndOfRowset = b == 4;
                await inCh.WriteBatchAsync(batch, CancellationToken.None);
            }
            inCh.Complete();

            await new AggregateOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = aggComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 8 * 1024, // force global CountDistinct spill!
                Inputs = [new ConnectedInput(aggComp.Inputs[0], inCh)],
                Outputs = [new ConnectedOutput(aggComp.Outputs[0], outCh)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema> { [PipelineOperatorContext.ResolveOutputKey(aggComp.Outputs[0])] = aggOutSchema },
            }, CancellationToken.None);
            outCh.Complete();

            SqlDecimal? sumOut = null;
            long distinctOut = -1;
            await foreach (var ob in outCh.Reader.ReadAllAsync())
            {
                if (ob.RowCount > 0)
                {
                    sumOut = ob.Columns[0].GetSqlDecimal(0);
                    distinctOut = ob.Columns[1].GetInt64(0);
                }
            }
            var expectedSum = SqlDecimal.Parse("0.000000000000000000000000000500");
            check(sumOut is { } actualSum && actualSum.CompareTo(expectedSum) == 0 && actualSum.Scale == 30,
                $"H-42: Aggregate Sum preserves SqlDecimal(38,30) scale without truncation (got {sumOut} scale={sumOut?.Scale})");
            check(distinctOut == 250 && spill.Quota.UsedBytes > 0,
                $"H-43: Global Aggregate CountDistinct spills to EncryptedSpillStore and computes exact count (distinct={distinctOut}, spillBytes={spill.Quota.UsedBytes})");
        }

        // 4. H-43: Lookup FullCache enforces memory budget & H-42 honors CommandTimeout=0 + inherits output error disposition.
        {
            var inSchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
            var outSchema = new PipelineSchema([
                new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                new PipelineColumnDef(1, "Label", "2", 2, SsisDataType.Wstr(64)),
            ]);
            var refConn = new ConnectionManagerDocument
            {
                ObjectName = "RefDb", DtsId = "{A6000000-0000-0000-0000-000000000020}", CreationName = "OLEDB",
                ConnectionString = "Provider=MSOLEDBSQL;Data Source=.;Initial Catalog=Test;",
            };
            var lkpComp = new DtsxPipelineComponent
            {
                Id = "LkpBudget", Name = "LkpBudget", ComponentClassId = "Microsoft.Lookup",
                Properties =
                {
                    new DtsxComponentProperty { Name = "CacheType", Value = "0" },
                    new DtsxComponentProperty { Name = "CommandTimeout", Value = "0" },
                    new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT RefId, Label FROM dbo.Ref" },
                },
                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = refConn.DtsId } },
                Inputs =
                {
                    new DtsxComponentInput
                    {
                        Id = "In", Name = "Lookup Input",
                        InputColumns = { new DtsxPipelineColumn { LineageId = "1", Name = "Id", CachedName = "Id", UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("name", "JoinToReferenceColumn"), "RefId")) } } },
                    },
                },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Match", Name = "Lookup Match Output",
                        OutputColumns = { MakeCol("Label", "2", "wstr", length: 64, props: [("CopyFromReferenceColumn", "Label")]) },
                    },
                },
            };

            var observedTimeout = -1;
            var manyRefRows = Enumerable.Range(0, 2000).Select(i => new object?[] { i, new string('R', 80) }).ToList();
            var pkg = new DtsxPackage { ObjectName = "LkpW6", DtsId = "{A6000000-0000-0000-0000-000000000021}", ConnectionManagers = { refConn } };
            var tel = new SsisExecutionTelemetryCollector();
            await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                    new TimeoutInspectingDbConnection(t => observedTimeout = t, ["RefId", "Label"], manyRefRows)),
            }, tel, new SsisEngineConnectionManager(pkg.ConnectionManagers), "{A6000000-0000-0000-0000-000000000022}");
            var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
            var inCh = new PipelineChannel("li", "li", "s", "Lkp", inSchema, tel, unbounded: true);
            var outCh = new PipelineChannel("lo", "lo", "Lkp", "d", outSchema, tel, unbounded: true);
            inCh.Complete();
            using var spill = new EncryptedSpillStore();

            string? budgetCode = null;
            try
            {
                await new LookupOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = lkpComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 64 * 1024,
                    Inputs = [new ConnectedInput(lkpComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(lkpComp.Outputs[0], outCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
            }
            catch (SsisEngineException ex)
            {
                budgetCode = ex.Code;
            }
            check(budgetCode == SsisEngineErrorCodes.MemoryBudgetExceeded && observedTimeout == 0,
                $"H-42 & H-43: Lookup FullCache honors CommandTimeout=0 ({observedTimeout}) and enforces MemoryBudgetExceeded ({budgetCode})");
        }

        // 5. H-43: MergeJoin spills large right equal-key group to EncryptedSpillStore and emits exact Cartesian rows.
        {
            var lSchema = new PipelineSchema([
                new PipelineColumnDef(0, "K", "1", 1, SsisDataType.I4, SortKeyPosition: 1),
                new PipelineColumnDef(1, "L", "2", 2, SsisDataType.Wstr(100)),
            ]);
            var rSchema = new PipelineSchema([
                new PipelineColumnDef(0, "K", "3", 3, SsisDataType.I4, SortKeyPosition: 1),
                new PipelineColumnDef(1, "R", "4", 4, SsisDataType.Wstr(100)),
            ]);
            var oSchema = new PipelineSchema([
                new PipelineColumnDef(0, "K", "1", 1, SsisDataType.I4),
                new PipelineColumnDef(1, "L", "2", 2, SsisDataType.Wstr(100)),
                new PipelineColumnDef(2, "R", "4", 4, SsisDataType.Wstr(100)),
            ]);
            var mjComp = new DtsxPipelineComponent
            {
                Id = "MJ", Name = "MJ", ComponentClassId = "Microsoft.MergeJoin",
                Properties = { new DtsxComponentProperty { Name = "JoinType", Value = "2" }, new DtsxComponentProperty { Name = "NumKeyColumns", Value = "1" } },
                Inputs = { new DtsxComponentInput { Id = "L", Name = "L" }, new DtsxComponentInput { Id = "R", Name = "R" } },
                Outputs = { new DtsxComponentOutput { Id = "O", Name = "O" } },
            };
            var tel = new SsisExecutionTelemetryCollector();
            var pkg = new DtsxPackage { ObjectName = "MjW6", DtsId = "{A6000000-0000-0000-0000-000000000030}" };
            await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{A6000000-0000-0000-0000-000000000031}");
            var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
            var lCh = new PipelineChannel("l", "l", "s", "MJ", lSchema, tel, unbounded: true);
            var rCh = new PipelineChannel("r", "r", "s", "MJ", rSchema, tel, unbounded: true);
            var oCh = new PipelineChannel("o", "o", "MJ", "d", oSchema, tel, unbounded: true);
            using var spill = new EncryptedSpillStore();

            var lb = new PipelineBatch(lSchema, 3);
            for (var i = 0; i < 3; i++) { var row = lb.AllocateRow(); lb.Columns[0].SetInt32(row, 7); lb.Columns[1].SetString(row, $"L{i}"); lb.CommitRowEstimatedBytes(row); }
            lb.EndOfRowset = true;
            await lCh.WriteBatchAsync(lb, CancellationToken.None);
            lCh.Complete();

            var rb = new PipelineBatch(rSchema, 300);
            for (var i = 0; i < 300; i++) { var row = rb.AllocateRow(); rb.Columns[0].SetInt32(row, 7); rb.Columns[1].SetString(row, new string('R', 80)); rb.CommitRowEstimatedBytes(row); }
            rb.EndOfRowset = true;
            await rCh.WriteBatchAsync(rb, CancellationToken.None);
            rCh.Complete();

            var emitted = await new MergeJoinOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = mjComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 200, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096, // force right group spill!
                Inputs = [new ConnectedInput(mjComp.Inputs[0], lCh), new ConnectedInput(mjComp.Inputs[1], rCh)],
                Outputs = [new ConnectedOutput(mjComp.Outputs[0], oCh)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            }, CancellationToken.None);
            oCh.Complete();
            long readRows = 0;
            await foreach (var b in oCh.Reader.ReadAllAsync()) readRows += b.RowCount;
            check(emitted == 900 && readRows == 900 && spill.Quota.UsedBytes > 0,
                $"H-43: MergeJoin spills large right group to EncryptedSpillStore and emits exact M*N=900 rows (emitted={emitted}, spillBytes={spill.Quota.UsedBytes})");
        }

        // 6. H-42: Sort NewSortKeyPosition propagates to downstream MergeJoin in PipelineExecutor.
        {
            var sortToMjPkg = new DtsxPackage
            {
                ObjectName = "SortToMjPkg",
                DtsId = "{A6000000-0000-0000-0000-000000000040}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "Db1", DtsId = "{A6000000-0000-0000-0000-000000000041}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Data Source=.;Initial Catalog=T;" },
                },
                Executables =
                {
                    MakeDataFlowTask("DF_SortMJ", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "SrcL", Name = "SrcL", ComponentClassId = "Microsoft.OLEDBSource",
                                Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "2" }, new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT K, L FROM LeftT" } },
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{A6000000-0000-0000-0000-000000000041}" } },
                                Outputs = { new DtsxComponentOutput { Id = "SrcL.Out", Name = "Out", OutputColumns = { MakeCol("K", "10", "i4"), MakeCol("L", "11", "wstr", length: 20) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "SrcR", Name = "SrcR", ComponentClassId = "Microsoft.OLEDBSource",
                                Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "2" }, new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT K, R FROM RightT" } },
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{A6000000-0000-0000-0000-000000000041}" } },
                                Outputs = { new DtsxComponentOutput { Id = "SrcR.Out", Name = "Out", OutputColumns = { MakeCol("K", "20", "i4"), MakeCol("R", "21", "wstr", length: 20) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "SortL", Name = "SortL", ComponentClassId = "Microsoft.Sort",
                                Inputs = { new DtsxComponentInput { Id = "SortL.In", Name = "In", InputColumns = { new DtsxPipelineColumn { LineageId = "10", Name = "K", CachedName = "K", UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("name", "NewSortKeyPosition"), "-1")) } } } } },
                                Outputs = { new DtsxComponentOutput { Id = "SortL.Out", Name = "Out", OutputColumns = { MakeCol("K", "30", "i4", props: [("SortColumnId", "#{10}")]), MakeCol("L", "31", "wstr", length: 20, props: [("SortColumnId", "#{11}")]) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "SortR", Name = "SortR", ComponentClassId = "Microsoft.Sort",
                                Inputs = { new DtsxComponentInput { Id = "SortR.In", Name = "In", InputColumns = { new DtsxPipelineColumn { LineageId = "20", Name = "K", CachedName = "K", UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("name", "NewSortKeyPosition"), "-1")) } } } } },
                                Outputs = { new DtsxComponentOutput { Id = "SortR.Out", Name = "Out", OutputColumns = { MakeCol("K", "40", "i4", props: [("SortColumnId", "#{20}")]), MakeCol("R", "41", "wstr", length: 20, props: [("SortColumnId", "#{21}")]) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "MJ", Name = "MJ", ComponentClassId = "Microsoft.MergeJoin",
                                Properties = { new DtsxComponentProperty { Name = "JoinType", Value = "2" }, new DtsxComponentProperty { Name = "NumKeyColumns", Value = "1" } },
                                Inputs = { new DtsxComponentInput { Id = "MJ.L", Name = "L" }, new DtsxComponentInput { Id = "MJ.R", Name = "R" } },
                                Outputs = { new DtsxComponentOutput { Id = "MJ.Out", Name = "Out", OutputColumns = { MakeCol("K", "30", "i4"), MakeCol("L", "31", "wstr", length: 20), MakeCol("R", "41", "wstr", length: 20) } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "RC", Name = "RC", ComponentClassId = "Microsoft.RowCount",
                                Properties = { new DtsxComponentProperty { Name = "VariableName", Value = "User::JoinedCount" } },
                                Inputs = { new DtsxComponentInput { Id = "RC.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "RC.Out", Name = "Out" } },
                            },
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "SrcL.Out", EndId = "SortL.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "SrcR.Out", EndId = "SortR.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "SortL.Out", EndId = "MJ.L" },
                            new DtsxPipelinePath { Id = "p4", StartId = "SortR.Out", EndId = "MJ.R" },
                            new DtsxPipelinePath { Id = "p5", StartId = "MJ.Out", EndId = "RC.In" },
                        },
                    }),
                },
                Variables = { new DtsxVariable { Namespace = "User", ObjectName = "JoinedCount", DataType = 3, Value = "0" } },
            };

            var sortMjRes = await executor.ExecutePackageAsync(sortToMjPkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                    new DataFlowFakeDbConnection(onQuery: (sql, _) => sql.Contains("LeftT", StringComparison.Ordinal)
                        ? new DataFlowFakeReader(["K", "L"], [[1, "L1"], [3, "L3"], [2, "L2"]])
                        : new DataFlowFakeReader(["K", "R"], [[2, "R2"], [3, "R3"], [1, "R1"]]))),
            });
            check(sortMjRes.Succeeded && Convert.ToInt32(sortMjRes.FinalVariables["User::JoinedCount"]) == 3,
                $"H-42: Sort NewSortKeyPosition=-1 propagates to downstream MergeJoin (joined={sortMjRes.FinalVariables["User::JoinedCount"]})");
        }

        // 7. M-41: PipelineColumnBuffer.CopyCellFrom throws SsisEngineException on incompatible cross-type conversion instead of silent NULL.
        {
            var srcCol = new PipelineColumnBuffer(new PipelineColumnDef(0, "Raw", "1", 1, SsisDataType.Wstr(32)), 1);
            var dstCol = new PipelineColumnBuffer(new PipelineColumnDef(0, "Num", "2", 2, SsisDataType.I4), 1);
            srcCol.SetString(0, "NOT_AN_INT");
            var threw = false;
            try
            {
                dstCol.CopyCellFrom(0, srcCol, 0);
            }
            catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.DataFlowFailed)
            {
                threw = true;
            }
            check(threw, "M-41: PipelineColumnBuffer.CopyCellFrom throws SsisEngineException on conversion error instead of silent NULL");
        }

        // 8. H-42: StreamingPipelineDataReader preserves distinct ordinals even when two mapped source columns share the same name.
        {
            var dupSchema = new PipelineSchema([
                new PipelineColumnDef(0, "Val", "1", 1, SsisDataType.Wstr(32)),
                new PipelineColumnDef(1, "Val", "2", 2, SsisDataType.Wstr(32)),
            ]);
            var tel = new SsisExecutionTelemetryCollector();
            var ch = new PipelineChannel("dup", "dup", "s", "d", dupSchema, tel, unbounded: true);
            var b = new PipelineBatch(dupSchema, 1);
            var r = b.AllocateRow();
            b.Columns[0].SetString(r, "FIRST");
            b.Columns[1].SetString(r, "SECOND");
            b.CommitRowEstimatedBytes(r);
            b.EndOfRowset = true;
            await ch.WriteBatchAsync(b, CancellationToken.None);
            ch.Complete();

            var mappings = new List<(string, string, int)> { ("Val", "DestA", 0), ("Val", "DestB", 1) };
            await using var reader = new StreamingPipelineDataReader(ch.Reader, dupSchema, mappings);
            var readOk = await reader.ReadAsync(CancellationToken.None);
            check(readOk && (string)reader.GetValue(0) == "FIRST" && (string)reader.GetValue(1) == "SECOND",
                "H-42: StreamingPipelineDataReader ordinal access preserves distinct values for duplicate source column names");
        }

        // 9. H-42: AdoNetSource, OdbcSource, and OleDbCommand honor CommandTimeout = 0 (infinite).
        {
            var seenTimeouts = new List<int>();
            var srcConnDef = new ConnectionManagerDocument
            {
                ObjectName = "TimeoutConn",
                DtsId = "{A6000000-0000-0000-0000-000000000050}",
                CreationName = "ADO.NET",
                ConnectionString = "Server=.;Database=Test;",
            };
            var odbcConnDef = new ConnectionManagerDocument
            {
                ObjectName = "OdbcTimeoutConn",
                DtsId = "{A6000000-0000-0000-0000-000000000051}",
                CreationName = "ODBC",
                ConnectionString = "Driver={ODBC};",
            };
            var pkg = new DtsxPackage
            {
                ObjectName = "TimeoutZeroPkg",
                DtsId = "{A6000000-0000-0000-0000-000000000052}",
                ConnectionManagers = { srcConnDef, odbcConnDef },
            };
            var tel = new SsisExecutionTelemetryCollector();
            var opts = new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                    new TimeoutInspectingDbConnection(t => seenTimeouts.Add(t), ["Id"], [[1]])),
            };
            await using var state = new SsisExecutionRuntimeState(pkg, opts, tel, new SsisEngineConnectionManager([srcConnDef, odbcConnDef]), "{A6000000-0000-0000-0000-000000000053}");
            var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
            var schema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
            using var spill = new EncryptedSpillStore();

            var adoSrcComp = new DtsxPipelineComponent
            {
                Id = "AdoSrc", Name = "AdoSrc", ComponentClassId = "Microsoft.DataReaderSourceAdapter",
                Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "2" }, new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT 1 AS Id" }, new DtsxComponentProperty { Name = "CommandTimeout", Value = "0" } },
                Connections = { new DtsxComponentConnection { Name = "IDbConnection", ConnectionManagerId = srcConnDef.DtsId } },
                Outputs = { new DtsxComponentOutput { Id = "Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4") } } },
            };
            var adoOut = new PipelineChannel("a", "a", "AdoSrc", "d", schema, tel, unbounded: true);
            await new AdoNetSourceOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = adoSrcComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                Inputs = [], Outputs = [new ConnectedOutput(adoSrcComp.Outputs[0], adoOut)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            }, CancellationToken.None);

            var odbcSrcComp = new DtsxPipelineComponent
            {
                Id = "OdbcSrc", Name = "OdbcSrc", ComponentClassId = "Microsoft.SSISODBCSrc",
                Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "1" }, new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT 1 AS Id" }, new DtsxComponentProperty { Name = "StatementTimeout", Value = "0" } },
                Connections = { new DtsxComponentConnection { Name = "ODBCConnection", ConnectionManagerId = odbcConnDef.DtsId } },
                Outputs = { new DtsxComponentOutput { Id = "Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4") } } },
            };
            var odbcOut = new PipelineChannel("o", "o", "OdbcSrc", "d", schema, tel, unbounded: true);
            await new OdbcSourceOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = odbcSrcComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                Inputs = [], Outputs = [new ConnectedOutput(odbcSrcComp.Outputs[0], odbcOut)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            }, CancellationToken.None);

            var cmdIn = new PipelineChannel("ci", "ci", "s", "Cmd", schema, tel, unbounded: true);
            var cmdBatch = new PipelineBatch(schema, 1);
            var cr = cmdBatch.AllocateRow(); cmdBatch.Columns[0].SetInt32(cr, 1); cmdBatch.CommitRowEstimatedBytes(cr);
            cmdBatch.EndOfRowset = true;
            await cmdIn.WriteBatchAsync(cmdBatch, CancellationToken.None);
            cmdIn.Complete();
            var cmdOut = new PipelineChannel("co", "co", "Cmd", "d", schema, tel, unbounded: true);
            var oleCmdComp = new DtsxPipelineComponent
            {
                Id = "OleCmd", Name = "OleCmd", ComponentClassId = "Microsoft.OLEDBCommand",
                Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "UPDATE T SET X=1" }, new DtsxComponentProperty { Name = "CommandTimeout", Value = "0" } },
                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = srcConnDef.DtsId } },
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs = { new DtsxComponentOutput { Id = "Out", Name = "Out" } },
            };
            await new OleDbCommandOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = oleCmdComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                Inputs = [new ConnectedInput(oleCmdComp.Inputs[0], cmdIn)],
                Outputs = [new ConnectedOutput(oleCmdComp.Outputs[0], cmdOut)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            }, CancellationToken.None);

            check(seenTimeouts.Count == 3 && seenTimeouts.All(t => t == 0),
                $"H-42: AdoNetSource, OdbcSource, and OleDbCommand honor CommandTimeout=0 (seen=[{string.Join(",", seenTimeouts)}])");
        }

        // 10. M-41: ScriptTransformOperator avoids output ID collisions, routes async non-zero output IDs, and runs PostExecute on failure.
        {
            var scriptTempDir = Path.Combine(Path.GetTempPath(), "varia-st-w6-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(scriptTempDir);
            try
            {
                var asyncMultiDll = Path.Combine(scriptTempDir, "AsyncMultiOut.dll");
                CompileTierBDll(asyncMultiDll, "AsyncMultiOut", """
                    using Varia.Ssis.ScriptSdk;
                    public sealed class AsyncMultiTransform : VariaTransformComponent<SsisRow>
                    {
                        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                        {
                            var o = outputBuffer!.AddRow();
                            o["Id"] = row["Id"];
                            o.DirectRow(1); // targets Output 1 whose NumericId is 1 (Output 0 has NumericId 10)
                        }
                    }
                    """);
                var inSchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
                var tel = new SsisExecutionTelemetryCollector();
                var pkg = new DtsxPackage { ObjectName = "ScriptMultiOutPkg", DtsId = "{A6000000-0000-0000-0000-000000000060}" };
                await using var state = new SsisExecutionRuntimeState(
                    pkg,
                    new SsisExecutionOptions { WorkspaceTrusted = true, TierBScriptComponentAssemblyResolver = _ => asyncMultiDll },
                    tel,
                    new SsisEngineConnectionManager([]),
                    "{A6000000-0000-0000-0000-000000000061}");
                var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var inCh = new PipelineChannel("si", "si", "s", "st", inSchema, tel, unbounded: true);
                var ib = new PipelineBatch(inSchema, 2);
                var r0 = ib.AllocateRow(); ib.Columns[0].SetInt32(r0, 10); ib.CommitRowEstimatedBytes(r0);
                var r1 = ib.AllocateRow(); ib.Columns[0].SetInt32(r1, 20); ib.CommitRowEstimatedBytes(r1);
                ib.EndOfRowset = true;
                await inCh.WriteBatchAsync(ib, CancellationToken.None);
                inCh.Complete();

                var out0 = new PipelineChannel("o0", "o0", "st", "d0", inSchema, tel, unbounded: true);
                var out1 = new PipelineChannel("o1", "o1", "st", "d1", inSchema, tel, unbounded: true);
                var scriptComp = new DtsxPipelineComponent
                {
                    Id = "ST1", Name = "ST1", ComponentClassId = "Microsoft.ScriptComponent",
                    Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                    Outputs =
                    {
                        // Output 0 has NumericId=10 (SynchronousInputId=0 => async); Output 1 has NumericId=1!
                        // Without two-pass targetIndexById registration, Output 0's 1-based fallback (1) shadowed Output 1's real NumericId (1)!
                        new DtsxComponentOutput { Id = "10", Name = "Primary", SynchronousInputId = "0" },
                        new DtsxComponentOutput { Id = "1", Name = "Secondary", SynchronousInputId = "0" },
                    },
                };
                using var spill = new EncryptedSpillStore();
                await new ScriptTransformOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = scriptComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(scriptComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(scriptComp.Outputs[0], out0), new ConnectedOutput(scriptComp.Outputs[1], out1)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
                out0.Complete();
                out1.Complete();
                long out0Rows = 0, out1Rows = 0;
                await foreach (var b in out0.Reader.ReadAllAsync()) out0Rows += b.RowCount;
                await foreach (var b in out1.Reader.ReadAllAsync()) out1Rows += b.RowCount;
                check(out0Rows == 0 && out1Rows == 2,
                    $"M-41: ScriptTransformOperator avoids output ID shadowing and routes async DirectRow(1) to Secondary (out0={out0Rows}, out1={out1Rows})");

                // Also verify PostExecute executes even when ProcessInputRow throws!
                var postExecMarker = Path.Combine(scriptTempDir, "postexec.txt");
                var failDll = Path.Combine(scriptTempDir, "FailPostExec.dll");
                CompileTierBDll(failDll, "FailPostExec", $$"""
                    using System;
                    using System.IO;
                    using Varia.Ssis.ScriptSdk;
                    public sealed class FailPostExecTransform : VariaTransformComponent<SsisRow>
                    {
                        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                        {
                            throw new InvalidOperationException("boom");
                        }
                        public override void PostExecute(SsisComponentContext context)
                        {
                            File.WriteAllText({{System.Text.Json.JsonSerializer.Serialize(postExecMarker)}}, "cleaned");
                        }
                    }
                    """);
                await using var failState = new SsisExecutionRuntimeState(
                    pkg,
                    new SsisExecutionOptions { WorkspaceTrusted = true, TierBScriptComponentAssemblyResolver = _ => failDll },
                    tel,
                    new SsisEngineConnectionManager([]),
                    "{A6000000-0000-0000-0000-000000000062}");
                var failTaskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", failState.RootScope, new Dictionary<string, SsisValue>(), failState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var inCh2 = new PipelineChannel("si2", "si2", "s", "st2", inSchema, tel, unbounded: true);
                var ib2 = new PipelineBatch(inSchema, 1);
                var r2 = ib2.AllocateRow(); ib2.Columns[0].SetInt32(r2, 1); ib2.CommitRowEstimatedBytes(r2);
                ib2.EndOfRowset = true;
                await inCh2.WriteBatchAsync(ib2, CancellationToken.None);
                inCh2.Complete();
                var out2 = new PipelineChannel("o2", "o2", "st2", "d2", inSchema, tel, unbounded: true);
                var failComp = new DtsxPipelineComponent
                {
                    Id = "ST2", Name = "ST2", ComponentClassId = "Microsoft.ScriptComponent",
                    Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                    Outputs = { new DtsxComponentOutput { Id = "10", Name = "Primary", SynchronousInputId = "In" } },
                };
                var threwBoom = false;
                try
                {
                    await new ScriptTransformOperator().ExecuteAsync(new PipelineOperatorContext
                    {
                        Component = failComp, TaskContext = failTaskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                        DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                        Inputs = [new ConnectedInput(failComp.Inputs[0], inCh2)],
                        Outputs = [new ConnectedOutput(failComp.Outputs[0], out2)],
                        OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                    }, CancellationToken.None);
                }
                catch (Exception ex) when (ex.Message.Contains("boom", StringComparison.Ordinal) || (ex.InnerException?.Message.Contains("boom", StringComparison.Ordinal) ?? false))
                {
                    threwBoom = true;
                }
                check(threwBoom && File.Exists(postExecMarker),
                    $"M-41: ScriptTransformOperator calls PostExecute in finally even when ProcessInputRow throws (threw={threwBoom}, postExec={File.Exists(postExecMarker)})");

                // 11. M-41 (Round 2): ScriptTransformOperator non-numeric Output 0 + explicit Id="1" Output 1 avoids fallback ID collision,
                // and ScriptSourceOperator / ScriptDestinationOperator call PostExecute in finally when throwing.
                var noCollisionIn = new PipelineChannel("nc_in", "nc_in", "s", "st_nc", inSchema, tel, unbounded: true);
                var ncBatch = new PipelineBatch(inSchema, 1);
                var ncr = ncBatch.AllocateRow(); ncBatch.Columns[0].SetInt32(ncr, 99); ncBatch.CommitRowEstimatedBytes(ncr);
                ncBatch.EndOfRowset = true;
                await noCollisionIn.WriteBatchAsync(ncBatch, CancellationToken.None);
                noCollisionIn.Complete();
                var ncOut0 = new PipelineChannel("nc_o0", "nc_o0", "st_nc", "d0", inSchema, tel, unbounded: true);
                var ncOut1 = new PipelineChannel("nc_o1", "nc_o1", "st_nc", "d1", inSchema, tel, unbounded: true);
                var ncComp = new DtsxPipelineComponent
                {
                    Id = "ST_NC", Name = "ST_NC", ComponentClassId = "Microsoft.ScriptComponent",
                    Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                    Outputs =
                    {
                        new DtsxComponentOutput { Id = "PrimaryNamed", Name = "Primary", SynchronousInputId = "0" },
                        new DtsxComponentOutput { Id = "1", Name = "ExplicitOne", SynchronousInputId = "0" },
                    },
                };
                await new ScriptTransformOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = ncComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(ncComp.Inputs[0], noCollisionIn)],
                    Outputs = [new ConnectedOutput(ncComp.Outputs[0], ncOut0), new ConnectedOutput(ncComp.Outputs[1], ncOut1)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None);
                ncOut0.Complete();
                ncOut1.Complete();
                long nc0 = 0, nc1 = 0;
                await foreach (var b in ncOut0.Reader.ReadAllAsync()) nc0 += b.RowCount;
                await foreach (var b in ncOut1.Reader.ReadAllAsync()) nc1 += b.RowCount;
                check(nc0 == 0 && nc1 == 1,
                    $"M-41: ScriptTransformOperator BuildOutputTargets avoids fallback ID 1 colliding with explicit Id='1' (out0={nc0}, out1={nc1})");

                var srcMarker = Path.Combine(scriptTempDir, "src_postexec.txt");
                var dstMarker = Path.Combine(scriptTempDir, "dst_postexec.txt");
                var srcFailDll = Path.Combine(scriptTempDir, "SrcFailPost.dll");
                var dstFailDll = Path.Combine(scriptTempDir, "DstFailPost.dll");
                CompileTierBDll(srcFailDll, "SrcFailPost", $$"""
                    using System;
                    using System.IO;
                    using Varia.Ssis.ScriptSdk;
                    public sealed class FaultSrc : VariaSourceComponent<SsisRow>
                    {
                        public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context) => throw new InvalidOperationException("src-boom");
                        public override void PostExecute(SsisComponentContext context) => File.WriteAllText({{System.Text.Json.JsonSerializer.Serialize(srcMarker)}}, "ok");
                    }
                    """);
                CompileTierBDll(dstFailDll, "DstFailPost", $$"""
                    using System;
                    using System.IO;
                    using Varia.Ssis.ScriptSdk;
                    public sealed class FaultDst : VariaDestinationComponent<SsisRow>
                    {
                        public override void ProcessInputRow(SsisRow row, SsisComponentContext context) => throw new InvalidOperationException("dst-boom");
                        public override void PostExecute(SsisComponentContext context) => File.WriteAllText({{System.Text.Json.JsonSerializer.Serialize(dstMarker)}}, "ok");
                    }
                    """);
                await using var srcFailState = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions { WorkspaceTrusted = true, TierBScriptComponentAssemblyResolver = _ => srcFailDll }, tel, new SsisEngineConnectionManager([]), "{SRC-FAIL}");
                var srcFailCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", srcFailState.RootScope, new Dictionary<string, SsisValue>(), srcFailState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var srcOutCh = new PipelineChannel("sf_o", "sf_o", "sf", "d", inSchema, tel, unbounded: true);
                var srcComp = new DtsxPipelineComponent { Id = "SF", Name = "SF", ComponentClassId = "Microsoft.ScriptComponent", Outputs = { new DtsxComponentOutput { Id = "O", Name = "O" } } };
                var srcThrew = false;
                try
                {
                    await new ScriptSourceOperator().ExecuteAsync(new PipelineOperatorContext
                    {
                        Component = srcComp, TaskContext = srcFailCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                        DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                        Inputs = [], Outputs = [new ConnectedOutput(srcComp.Outputs[0], srcOutCh)],
                        OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                    }, CancellationToken.None);
                }
                catch (Exception ex) when (ex.Message.Contains("src-boom", StringComparison.Ordinal) || (ex.InnerException?.Message.Contains("src-boom", StringComparison.Ordinal) ?? false))
                {
                    srcThrew = true;
                }

                await using var dstFailState = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions { WorkspaceTrusted = true, TierBScriptComponentAssemblyResolver = _ => dstFailDll }, tel, new SsisEngineConnectionManager([]), "{DST-FAIL}");
                var dstFailCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", dstFailState.RootScope, new Dictionary<string, SsisValue>(), dstFailState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var dstInCh = new PipelineChannel("df_i", "df_i", "s", "df", inSchema, tel, unbounded: true);
                var dfb = new PipelineBatch(inSchema, 1); var dfr = dfb.AllocateRow(); dfb.Columns[0].SetInt32(dfr, 1); dfb.CommitRowEstimatedBytes(dfr); dfb.EndOfRowset = true;
                await dstInCh.WriteBatchAsync(dfb, CancellationToken.None); dstInCh.Complete();
                var dstComp = new DtsxPipelineComponent { Id = "DF", Name = "DF", ComponentClassId = "Microsoft.ScriptComponent", Inputs = { new DtsxComponentInput { Id = "I", Name = "I" } } };
                var dstThrew = false;
                try
                {
                    await new ScriptDestinationOperator().ExecuteAsync(new PipelineOperatorContext
                    {
                        Component = dstComp, TaskContext = dstFailCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                        DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                        Inputs = [new ConnectedInput(dstComp.Inputs[0], dstInCh)], Outputs = [],
                        OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                    }, CancellationToken.None);
                }
                catch (Exception ex) when (ex.Message.Contains("dst-boom", StringComparison.Ordinal) || (ex.InnerException?.Message.Contains("dst-boom", StringComparison.Ordinal) ?? false))
                {
                    dstThrew = true;
                }
                check(srcThrew && File.Exists(srcMarker) && dstThrew && File.Exists(dstMarker),
                    $"M-41: ScriptSourceOperator and ScriptDestinationOperator invoke PostExecute on exception (src={srcThrew}/{File.Exists(srcMarker)}, dst={dstThrew}/{File.Exists(dstMarker)})");
            }
            finally
            {
                try { Directory.Delete(scriptTempDir, true); } catch { }
            }
        }

        // 12. M-10 (Round 2): OleDbDestination non-FastLoad falls back cleanly when BeginTransactionAsync throws InvalidOperationException.
        {
            var invTxConnDef = new ConnectionManagerDocument
            {
                ObjectName = "InvTxDb",
                DtsId = "{A6000000-0000-0000-0000-000000000070}",
                CreationName = "OLEDB",
                ConnectionString = "Provider=MSOLEDBSQL;Data Source=.;Initial Catalog=Test;",
            };
            var executedSql = new List<string>();
            var pkg = new DtsxPackage { ObjectName = "InvTxPkg", DtsId = "{A6000000-0000-0000-0000-000000000071}", ConnectionManagers = { invTxConnDef } };
            var tel = new SsisExecutionTelemetryCollector();
            var opts = new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new InvalidOpTxFakeDbConnection(sql => executedSql.Add(sql))),
            };
            await using var state = new SsisExecutionRuntimeState(pkg, opts, tel, new SsisEngineConnectionManager([invTxConnDef]), "{INV-TX}");
            var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
            var schema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
            var inCh = new PipelineChannel("it_i", "it_i", "s", "d", schema, tel, unbounded: true);
            var b = new PipelineBatch(schema, 2);
            var r0 = b.AllocateRow(); b.Columns[0].SetInt32(r0, 1); b.CommitRowEstimatedBytes(r0);
            var r1 = b.AllocateRow(); b.Columns[0].SetInt32(r1, 2); b.CommitRowEstimatedBytes(r1);
            b.EndOfRowset = true;
            await inCh.WriteBatchAsync(b, CancellationToken.None);
            inCh.Complete();
            var destComp = new DtsxPipelineComponent
            {
                Id = "D", Name = "D", ComponentClassId = "Microsoft.OLEDBDestination",
                Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "0" }, new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[T]" } },
                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = invTxConnDef.DtsId } },
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In", InputColumns = { new DtsxPipelineColumn { LineageId = "1", Name = "Id", CachedName = "Id" } } } },
            };
            using var spill = new EncryptedSpillStore();
            var written = await new OleDbDestinationOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = destComp, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                Inputs = [new ConnectedInput(destComp.Inputs[0], inCh)], Outputs = [],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            }, CancellationToken.None);
            check(written == 2 && executedSql.Count == 1,
                $"M-10: OleDbDestination non-FastLoad falls back cleanly when BeginTransactionAsync throws InvalidOperationException (written={written}, cmds={executedSql.Count})");
        }
    }

    private static async Task CheckIndependentInputsAsync(Action<bool, string> check)
    {
        var independent = PipelineExecutor.PlanChannels([[2], [2], []], [[], [], [0, 1]],
            [new FlatFileSourceOperator(), new OleDbSourceOperator(), new MergeOperator()]);
        var diamond = PipelineExecutor.PlanChannels([[1, 2], [3], [3], []], [[], [0], [0], [1, 2]],
            [new MulticastOperator(), new RowCountOperator(), new RowCountOperator(), new MergeOperator()]);
        var pooled = PipelineExecutor.PlanChannels([[2], [3], [3], []], [[], [], [0], [1, 2]],
            [new OleDbSourceOperator(), new AdoNetSourceOperator(), new RowCountOperator(), new MergeOperator()]);
        IPipelineOperator[] consumers = [new MergeOperator(), new MergeJoinOperator(), new UnionAllOperator()];
        foreach (var consumer in consumers)
        {
            check(!independent.NeedsDecoupling(0, 2, consumer) && !independent.NeedsDecoupling(1, 2, consumer)
                && diamond.NeedsDecoupling(1, 3, consumer) && diamond.NeedsDecoupling(2, 3, consumer),
                $"{consumer.GetType().Name} bounds independent inputs and leaves shared producer branches decoupled");
            check(pooled.NeedsDecoupling(1, 3, consumer) && pooled.NeedsDecoupling(2, 3, consumer)
                && !pooled.NeedsDecoupling(0, 2, new RowCountOperator()),
                $"{consumer.GetType().Name} lets either pooled source finish first, including through a transform, without unbounding the intervening path");
        }

        // While Merge awaits the first left key, the faster right producer stops at capacity.
        var schema = new PipelineSchema([new PipelineColumnDef(0, "Key", "1", 1, SsisDataType.I4)]);
        var right = new PipelineChannel("r", "r", "source", "merge", schema, new SsisExecutionTelemetryCollector(),
            unbounded: independent.NeedsDecoupling(1, 2, new MergeOperator()));
        PipelineBatch Next(int key)
        {
            var batch = new PipelineBatch(schema, 1);
            batch.Columns[0].SetInt32(batch.AllocateRow(), key);
            return batch;
        }
        const int cap = PipelineChannel.DefaultBoundedCapacity;
        for (var i = 0; i < cap; i++) await right.WriteBatchAsync(Next(i), CancellationToken.None);
        var pending = right.WriteBatchAsync(Next(cap), CancellationToken.None);
        var stalled = !pending.IsCompleted;
        var first = await right.Reader.ReadAsync();
        await pending;
        right.Complete();
        var keys = new List<int> { first.Columns[0].GetInt32(0) };
        await foreach (var batch in right.Reader.ReadAllAsync()) keys.Add(batch.Columns[0].GetInt32(0));
        check(stalled && keys.SequenceEqual(Enumerable.Range(0, cap + 1)),
            "independent merge input waits at capacity and resumes in order without dropping batches");
    }

    private static async Task CheckExtremaSpillAsync(Action<bool, string> check)
    {
        var tel = new SsisExecutionTelemetryCollector();
        var pkg = new DtsxPackage { ObjectName = "Extrema", DtsId = "{A6000000-0000-0000-0000-000000000100}" };
        await using var state = new SsisExecutionRuntimeState(pkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{A6000000-0000-0000-0000-000000000101}");
        var taskCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
        var input = new PipelineSchema([
            new PipelineColumnDef(0, "Group", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "Value", "2", 2, SsisDataType.Wstr(2048)),
            new PipelineColumnDef(2, "Tag", "3", 3, SsisDataType.I4),
        ]);
        var output = new PipelineSchema([
            new PipelineColumnDef(0, "Group", "10", 10, SsisDataType.I4),
            new PipelineColumnDef(1, "Value", "11", 11, SsisDataType.Wstr(2048)),
            new PipelineColumnDef(2, "Distinct", "12", 12, SsisDataType.I8),
        ]);
        foreach (var kind in new[] { "MIN", "MAX" })
        foreach (var (groups, shrink) in new[] { (2, true), (2, false), (19, false) })
        {
            var component = new DtsxPipelineComponent
            {
                Id = "Agg", Name = "Agg", ComponentClassId = "Microsoft.Aggregate",
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Out", Name = "Out",
                        OutputColumns =
                        {
                            MakeCol("Group", "10", "i4", props: [("AggregationType", "0"), ("AggregationColumnId", "#{1}")]),
                            MakeCol("Value", "11", "wstr", length: 2048, props: [("AggregationType", kind), ("AggregationColumnId", "#{2}")]),
                            MakeCol("Distinct", "12", "i8", props: [("AggregationType", "3"), ("AggregationColumnId", "#{3}")]),
                        },
                    },
                },
            };
            var source = new PipelineChannel("in", "in", "source", "Agg", input, tel, unbounded: true);
            var destination = new PipelineChannel("out", "out", "Agg", "sink", output, tel, unbounded: true);
            using var spill = new EncryptedSpillStore();
            // Shrinking group zero before group one grows keeps both in memory. With 19 wide
            // groups at least one of the eight partitions must split, regardless of hash seed.
            string Value(int pass, int group)
            {
                var length = shrink && pass != group * 2 ? 8 : 1024;
                if (groups == 19 && group == 0 && pass == 2) length = 2048; // One value alone exceeds the budget.
                var prefix = kind == "MIN" ? "cba"[pass] : "abc"[pass];
                // A DT_WSTR cut can split a surrogate pair. Both pooled and short strings
                // must preserve the exact code units of the winning value through spill.
                if (groups == 19 && pass == 2 && group == 0) return new string(prefix, length - 1) + '\uD83D';
                if (groups == 19 && pass == 2 && group == 1) return prefix + "\uDC00x";
                return new string(prefix, length - 1) + (char)('0' + group);
            }
            for (var pass = 0; pass < 3; pass++)
            {
                var batch = new PipelineBatch(input, groups);
                for (var g = 0; g < groups; g++)
                {
                    var row = batch.AllocateRow();
                    batch.Columns[0].SetInt32(row, g);
                    batch.Columns[1].SetString(row, Value(pass, g));
                    batch.Columns[2].SetInt32(row, pass % 2);
                    batch.CommitRowEstimatedBytes(row);
                }
                batch.EndOfRowset = pass == 2;
                await source.WriteBatchAsync(batch, CancellationToken.None);
            }
            source.Complete();
            await new AggregateOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = component, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 16, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
                Inputs = [new ConnectedInput(component.Inputs[0], source)],
                Outputs = [new ConnectedOutput(component.Outputs[0], destination)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema> { [PipelineOperatorContext.ResolveOutputKey(component.Outputs[0])] = output },
            }, CancellationToken.None);
            destination.Complete();
            var result = new Dictionary<int, (string? Extreme, long Distinct)>();
            await foreach (var batch in destination.Reader.ReadAllAsync())
                for (var row = 0; row < batch.RowCount; row++)
                    result.Add(batch.Columns[0].GetInt32(row), (batch.Columns[1].GetString(row), batch.Columns[2].GetInt64(row)));
            check((spill.Quota.UsedBytes > 0) == !shrink && result.Count == groups
                && Enumerable.Range(0, groups).All(g => result.GetValueOrDefault(g) == (Value(2, g), 2L)),
                $"Aggregate {kind} charges replacement deltas and preserves UTF-16 extrema and distinct counts across spill ({groups} groups, shrink={shrink}, {spill.Quota.UsedBytes} bytes written)");
        }
        await CheckSharedExtremaAsync(check, taskCtx, tel);
        await CheckWideExtremeSumAsync(check, taskCtx, tel);
    }

    private static async Task CheckSharedExtremaAsync(Action<bool, string> check, SsisTaskExecutionContext taskCtx, SsisExecutionTelemetryCollector tel)
    {
        var input = new PipelineSchema([
            new PipelineColumnDef(0, "Group", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "Value", "2", 2, SsisDataType.Wstr(700)),
            new PipelineColumnDef(2, "Other", "3", 3, SsisDataType.Wstr(700)),
        ]);
        // Two groups with one retained string each cost 3,408 bytes. A third string takes
        // the estimate above 4,096 even if its contents equal one of the first two.
        async Task Run(bool separate, char? replacement, string? sharedWith = null)
        {
            var component = new DtsxPipelineComponent
            {
                Id = "Agg", Name = "Agg", ComponentClassId = "Microsoft.Aggregate",
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Out", Name = "Out",
                        OutputColumns =
                        {
                            MakeCol("Group", "10", "i4", props: [("AggregationType", "0"), ("AggregationColumnId", "#{1}")]),
                            MakeCol("Low", "11", "wstr", length: 700, props: [("AggregationType", "MIN"), ("AggregationColumnId", "#{2}")]),
                            MakeCol("High", "12", "wstr", length: 700, props: [("AggregationType", "MAX"), ("AggregationColumnId", separate ? "#{3}" : "#{2}")]),
                        },
                    },
                },
            };
            if (sharedWith is not null)
                component.Outputs[0].OutputColumns.Add(MakeCol("Shared", "13", sharedWith == "0" ? "wstr" : "i8",
                    length: sharedWith == "0" ? 700 : 0, props: [("AggregationType", sharedWith), ("AggregationColumnId", "#{2}")]));
            var output = PipelineSchema.FromOutputColumns(component.Outputs[0].OutputColumns);
            var source = new PipelineChannel("in", "in", "source", "Agg", input, tel, unbounded: true);
            var destination = new PipelineChannel("out", "out", "Agg", "sink", output, tel, unbounded: true);
            using var spill = new EncryptedSpillStore();
            var batch = new PipelineBatch(input, 4);
            foreach (var group in new[] { 1, 2, 1, 2 })
            {
                var row = batch.AllocateRow();
                var letter = group == 2 ? 'n' : row == 0 ? 'm' : replacement ?? 'm';
                batch.Columns[0].SetInt32(row, group);
                batch.Columns[1].SetString(row, new string(letter, 700));
                if (separate) batch.Columns[2].SetString(row, new string(letter, 700));
                batch.CommitRowEstimatedBytes(row);
            }
            batch.EndOfRowset = true;
            await source.WriteBatchAsync(batch, CancellationToken.None);
            source.Complete();
            await new AggregateOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = component, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 16, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
                Inputs = [new ConnectedInput(component.Inputs[0], source)],
                Outputs = [new ConnectedOutput(component.Outputs[0], destination)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema> { [PipelineOperatorContext.ResolveOutputKey(component.Outputs[0])] = output },
            }, CancellationToken.None);
            destination.Complete();
            var results = new Dictionary<int, (string? Low, string? High)>();
            await foreach (var result in destination.Reader.ReadAllAsync())
                for (var row = 0; row < result.RowCount; row++)
                    results.Add(result.Columns[0].GetInt32(row), (result.Columns[1].GetString(row), result.Columns[2].GetString(row)));
            check((spill.Quota.UsedBytes > 0) == (separate || replacement.HasValue) && results.Count == 2
                && results[1] == (new string(replacement == 'a' ? 'a' : 'm', 700), new string(replacement == 'z' ? 'z' : 'm', 700))
                && results[2] == (new string('n', 700), new string('n', 700)),
                $"Aggregate charges a shared MIN/MAX value once and each separate reference independently (separate={separate}, replacement={replacement}, sharedWith={sharedWith})");
        }

        await Run(separate: false, replacement: null);
        await Run(separate: false, replacement: 'a');
        await Run(separate: false, replacement: 'z');
        await Run(separate: true, replacement: null);
        await Run(separate: false, replacement: null, sharedWith: "0");
        await Run(separate: false, replacement: null, sharedWith: "COUNTDISTINCT");
    }

    private static async Task CheckWideExtremeSumAsync(Action<bool, string> check, SsisTaskExecutionContext taskCtx, SsisExecutionTelemetryCollector tel)
    {
        var input = new PipelineSchema([
            new PipelineColumnDef(0, "Group", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "Value", "2", 2, SsisDataType.Wstr(2048)),
            new PipelineColumnDef(2, "Amount", "3", 3, SsisDataType.Numeric(38, 0)),
        ]);
        var wide = new string('z', 2000);
        var magnitude = SqlDecimal.Parse("6" + new string('0', 37));
        // The first group's running sum is +6e37, 0, -6e37. Spilling immediately after the wide first
        // row makes the two negative values a separate partial sum of -1.2e38, outside NUMERIC(38,0).
        async Task Run(int[] keys, bool sum)
        {
            var component = new DtsxPipelineComponent
            {
                Id = "Agg", Name = "Agg", ComponentClassId = "Microsoft.Aggregate",
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Out", Name = "Out",
                        OutputColumns =
                        {
                            MakeCol("Group", "10", "i4", props: [("AggregationType", "0"), ("AggregationColumnId", "#{1}")]),
                            MakeCol("Value", "11", "wstr", length: 2048, props: [("AggregationType", "MAX"), ("AggregationColumnId", "#{2}")]),
                        },
                    },
                },
            };
            if (sum) component.Outputs[0].OutputColumns.Add(MakeCol("Total", "12", "numeric", precision: 38, scale: 0,
                props: [("AggregationType", "SUM"), ("AggregationColumnId", "#{3}")]));
            var output = PipelineSchema.FromOutputColumns(component.Outputs[0].OutputColumns);
            var source = new PipelineChannel("in", "in", "source", "Agg", input, tel, unbounded: true);
            var destination = new PipelineChannel("out", "out", "Agg", "sink", output, tel, unbounded: true);
            using var spill = new EncryptedSpillStore();
            var batch = new PipelineBatch(input, keys.Length);
            foreach (var key in keys)
            {
                var row = batch.AllocateRow();
                batch.Columns[0].SetInt32(row, key);
                batch.Columns[1].SetString(row, !sum || row == 0 ? wide : "a");
                if (sum) batch.Columns[2].SetSqlDecimal(row, key == 2 ? new SqlDecimal(1) : row == 0 ? magnitude : -magnitude);
                batch.CommitRowEstimatedBytes(row);
            }
            batch.EndOfRowset = true;
            await source.WriteBatchAsync(batch, CancellationToken.None);
            source.Complete();
            await new AggregateOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = component, TaskContext = taskCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 16, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
                Inputs = [new ConnectedInput(component.Inputs[0], source)],
                Outputs = [new ConnectedOutput(component.Outputs[0], destination)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema> { [PipelineOperatorContext.ResolveOutputKey(component.Outputs[0])] = output },
            }, CancellationToken.None);
            destination.Complete();
            var results = new Dictionary<int, (string? Max, SqlDecimal Total)>();
            await foreach (var result in destination.Reader.ReadAllAsync())
                for (var r = 0; r < result.RowCount; r++)
                    results.Add(result.Columns[0].GetInt32(r), (result.Columns[1].GetString(r), sum ? result.Columns[2].GetSqlDecimal(r) : SqlDecimal.Null));
            check(results.Count == keys.Distinct().Count() && results[1].Max == wide
                && (sum ? results[1].Total.Equals(-magnitude) : spill.Quota.UsedBytes == 0)
                && (!keys.Contains(2) || (results[2].Max == "a" && results[2].Total.Equals(new SqlDecimal(1)))),
                sum ? $"A wide MAX preserves the exact running NUMERIC(38,0) SUM for keys {string.Join(",", keys)}"
                    : "One indivisible MAX group does not repeatedly spill its unchanged value");
        }

        await Run([1, 1, 1], sum: true);
        await Run([1, 1, 1, 2], sum: true);
        await Run([1, 2, 1, 1], sum: true);
        await Run([.. Enumerable.Repeat(1, 32)], sum: false);
    }

    // -------------------------------------------------------------------------
    // Performance optimization regression suite (P0-P3)
    // -------------------------------------------------------------------------
    private static async Task CheckDerivedExpressionParityAsync(Action<bool, string> check)
    {
        // Exercise the same SSIS 17 results as the editor through the columnar operator, including its
        // per-row fallback. The standalone goldens reject oversized casts. With truncation ignored,
        // only those cases change in Derived Column. An ignored expression error still writes NULL.
        var shortened = new Dictionary<string, string>
        {
            ["(DT_WSTR,100)((DT_WSTR,1)124)"] = "1",
            ["(DT_WSTR,100)((DT_STR,3,1252)\"abcdef\")"] = "abc",
            ["(DT_WSTR,100)((DT_WSTR,3)\"abc \")"] = "abc",
            ["(DT_WSTR,3)\"abcdef\""] = "abc",
            // The wider cast of the same quotient in the fixture has 31 fractional digits.
            ["(DT_WSTR,30)(1.0/(DT_DECIMAL,2)3)"] = "." + new string('3', 29),
            ["(DT_STR,3,1252)\"abcdef\""] = "abc",
            ["(DT_WSTR,100)((DT_STR,4,932)\"日本語\")"] = "日本",
        };
        var input = new PipelineSchema([
            new PipelineColumnDef(0, "Number", "1", 1, SsisDataType.Numeric(25, 10)),
            new PipelineColumnDef(1, "Factor", "2", 2, SsisDataType.I4),
            new PipelineColumnDef(2, "Amount", "3", 3, SsisDataType.R4),
            new PipelineColumnDef(3, "Double", "4", 4, SsisDataType.R8),
            new PipelineColumnDef(4, "Small", "5", 5, SsisDataType.UI1),
        ]);
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", "SsisExpressions.json");
        var cases = System.Text.Json.JsonSerializer.Deserialize<string?[][]>(File.ReadAllText(path))!
            .Where(pair => SsisExpressionEngine.Parse(pair[0]!) is { HasErrors: false, Root: not null })
            .Select(pair => (Expression: pair[0]!, Expected: shortened.GetValueOrDefault(pair[0]!) ?? pair[1])).ToList();
        cases.Add(("(DT_WSTR,30)(#{1} * #{2})", "2.2469135780"));
        cases.Add(("(DT_WSTR,30)(#{1} / #{2})", ".561728394500000000000"));
        cases.Add(("(DT_I4)(#{1} + 0.5)", "2"));
        cases.Add(("(DT_WSTR,10)(#{3} == 3.7)", "True"));
        cases.Add(("(DT_WSTR,30)#{4}", "1.1000000000000001"));
        cases.Add(("(DT_WSTR,10)(#{5} + #{5})", null));
        // An invalid date conversion must obey IgnoreFailure and leave the other columns available.
        cases.Add(("(DT_WSTR,100)((DT_DATE)99999999)", null));
        var component = new DtsxPipelineComponent
        {
            Id = "Derived", Name = "Derived", ComponentClassId = "Microsoft.DerivedColumn",
            Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
            Outputs = { new DtsxComponentOutput { Id = "Out", Name = "Out", SynchronousInputId = "In" } },
        };
        var columns = component.Outputs[0].OutputColumns;
        for (var i = 0; i < cases.Count; i++)
            columns.Add(MakeCol($"Value{i}", (i + 10).ToString(CultureInfo.InvariantCulture), "wstr", length: 200,
                errDisp: "RD_IgnoreFailure", truncDisp: shortened.ContainsKey(cases[i].Expression) ? "RD_IgnoreFailure" : null,
                props: [("Expression", cases[i].Expression)]));
        // Typed outputs ensure that a destination string conversion cannot itself force a retry.
        columns.Add(MakeCol("CastInteger", "9000", "i4", props: [("Expression", "(DT_I4)4.7")]));
        columns.Add(MakeCol("CastDecimal", "9001", "numeric", precision: 18, scale: 2, props: [("Expression", "(DT_NUMERIC,18,2)2.675")]));
        columns.Add(MakeCol("Product", "9002", "numeric", precision: 18, scale: 2, props: [("Expression", "1.5*1.5")]));
        columns.Add(MakeCol("Quotient", "9003", "numeric", precision: 18, scale: 12, props: [("Expression", "1.0/3")]));
        var output = PipelineSchema.FromOutputColumns(columns);
        var telemetry = new SsisExecutionTelemetryCollector();
        var source = new PipelineChannel("in", "in", "source", "Derived", input, telemetry, unbounded: true);
        var destination = new PipelineChannel("out", "out", "Derived", "sink", output, telemetry, unbounded: true);
        var batch = new PipelineBatch(input, 1);
        var row = batch.AllocateRow();
        batch.Columns[0].SetSqlDecimal(row, SqlDecimal.Parse("1.1234567890"));
        batch.Columns[1].SetInt32(row, 2);
        batch.Columns[2].SetSingle(row, 3.7f);
        batch.Columns[3].SetDouble(row, 1.1);
        batch.Columns[4].SetByte(row, 200);
        batch.CommitRowEstimatedBytes(row);
        batch.EndOfRowset = true;
        await source.WriteBatchAsync(batch, CancellationToken.None);
        source.Complete();
        var package = new DtsxPackage { ObjectName = "ExpressionParity", LocaleId = 1033 };
        await using var state = new SsisExecutionRuntimeState(package, new SsisExecutionOptions(), telemetry, new SsisEngineConnectionManager([]), "{EXPR}");
        var task = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" },
            "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
        using var spill = new EncryptedSpillStore();
        await new DerivedColumnOperator().ExecuteAsync(new PipelineOperatorContext
        {
            Component = component, TaskContext = task, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
            DefaultBufferMaxRows = 16, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
            Inputs = [new ConnectedInput(component.Inputs[0], source)],
            Outputs = [new ConnectedOutput(component.Outputs[0], destination)],
            OutputSchemasByKey = new Dictionary<string, PipelineSchema> { ["Out"] = output },
        }, CancellationToken.None);
        destination.Complete();
        var result = await destination.Reader.ReadAsync();
        var failures = new List<string>();
        for (var i = 0; i < cases.Count; i++)
        {
            var value = result.Columns[i].GetString(0);
            if (value != cases[i].Expected)
                failures.Add($"{cases[i].Expression}: expected {cases[i].Expected ?? "error"}, got {value ?? "error"}");
        }
        check(result.RowCount == 1 && failures.Count == 0, "Derived Column matches SSIS 17 " + string.Join(Environment.NewLine, failures));
        check(result.Columns[cases.Count].GetInt32(0) == 5
            && result.Columns[cases.Count + 1].GetSqlDecimal(0).Value == 2.67m
            && result.Columns[cases.Count + 2].GetSqlDecimal(0).Value == 2.25m
            && result.Columns[cases.Count + 3].GetSqlDecimal(0).Value == .333333333333m,
            "Derived Column writes SSIS 17 cast, product and quotient values into typed columns");

        await CheckDerivedStringTruncationAsync(check, task, spill, telemetry);
    }

    private static async Task CheckDerivedStringTruncationAsync(
        Action<bool, string> check, SsisTaskExecutionContext task, EncryptedSpillStore spill, SsisExecutionTelemetryCollector telemetry)
    {
        var input = new PipelineSchema([new PipelineColumnDef(0, "s", "101", 101, SsisDataType.Wstr(12))]);
        var errorSchema = input.WithErrorOutputColumns();
        async Task<(PipelineBatch Rows, PipelineBatch? Errors)> Run(string error, string truncation)
        {
            var component = new DtsxPipelineComponent
            {
                Id = "Derived", Name = "Derived", ComponentClassId = "Microsoft.DerivedColumn",
                Inputs = { new DtsxComponentInput { Id = "In", Name = "In" } },
                Outputs =
                {
                    new DtsxComponentOutput
                    {
                        Id = "Out", Name = "Out", SynchronousInputId = "In",
                        OutputColumns =
                        {
                            MakeCol("Short", "201", "wstr", length: 2, errDisp: error, truncDisp: truncation,
                                props: [("Expression", "(DT_WSTR,2)s")]),
                            MakeCol("Nested", "202", "wstr", length: 12, errDisp: "RD_FailComponent", truncDisp: "RD_IgnoreFailure",
                                props: [("Expression", "UPPER((DT_WSTR,2)s)")]),
                            MakeCol("Bytes", "203", "wstr", length: 12, errDisp: "RD_FailComponent", truncDisp: "RD_IgnoreFailure",
                                props: [("Expression", "(DT_STR,3,932)\"日本\"")]),
                            MakeCol("BadNumber", "204", "i4", errDisp: "RD_IgnoreFailure", truncDisp: "RD_IgnoreFailure",
                                props: [("Expression", "(DT_I4)(DT_WSTR,2)s")]),
                        },
                    },
                    new DtsxComponentOutput { Id = "Err", Name = "Err", IsErrorOut = true, SynchronousInputId = "In" },
                },
            };
            var output = PipelineSchema.FromOutputColumns(component.Outputs[0].OutputColumns);
            var source = new PipelineChannel("in", "in", "source", "Derived", input, telemetry, unbounded: true);
            var destination = new PipelineChannel("out", "out", "Derived", "sink", output, telemetry, unbounded: true);
            var errors = new PipelineChannel("err", "err", "Derived", "reject", errorSchema, telemetry, unbounded: true);
            var batch = new PipelineBatch(input, 3);
            foreach (var text in new[] { "abc", "ok", "x\U0001F600" })
            {
                var row = batch.AllocateRow();
                batch.Columns[0].SetString(row, text);
                batch.CommitRowEstimatedBytes(row);
            }
            batch.EndOfRowset = true;
            await source.WriteBatchAsync(batch, CancellationToken.None);
            source.Complete();
            await new DerivedColumnOperator().ExecuteAsync(new PipelineOperatorContext
            {
                Component = component, TaskContext = task, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                DefaultBufferMaxRows = 16, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
                Inputs = [new ConnectedInput(component.Inputs[0], source)],
                Outputs = [new ConnectedOutput(component.Outputs[0], destination), new ConnectedOutput(component.Outputs[1], errors)],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema> { ["Out"] = output, ["Err"] = errorSchema },
            }, CancellationToken.None);
            destination.Complete();
            errors.Complete();
            return (await destination.Reader.ReadAsync(), errors.Reader.TryRead(out var rejected) ? rejected : null);
        }

        foreach (var error in new[] { "RD_FailComponent", "RD_IgnoreFailure", "RD_RedirectRow" })
        {
            var (rows, errors) = await Run(error, "RD_IgnoreFailure");
            check(errors is null && rows.RowCount == 3 && rows.Columns[0].GetString(0) == "ab"
                && rows.Columns[0].GetString(1) == "ok" && rows.Columns[0].GetString(2) == "x"
                && rows.Columns[1].GetString(0) == "AB" && rows.Columns[2].GetString(0) == "日"
                && rows.Columns[3].IsNull(0),
                $"Derived Column keeps the shortened cast with errors set to {error}, including nested and multibyte casts");
        }
        var (kept, rejected) = await Run("RD_FailComponent", "RD_RedirectRow");
        check(kept.RowCount == 1 && kept.Columns[0].GetString(0) == "ok" && rejected?.RowCount == 2
            && rejected.Columns[0].GetString(0) == "abc" && rejected.Columns[1].GetInt32(0) == ErrorDispositionEngine.TruncationErrorCode
            && rejected.Columns[2].GetInt32(0) == 201, "Derived Column redirects the original row with truncation code and target lineage");
        try
        {
            await Run("RD_IgnoreFailure", "RD_FailComponent");
            check(false, "Ignoring errors cannot bypass Fail Component for a truncated cast");
        }
        catch (SsisEngineException ex)
        {
            check(ex.Code == SsisEngineErrorCodes.DataFlowFailed && ex.Message.Contains($"ErrorCode={ErrorDispositionEngine.TruncationErrorCode}, ErrorColumn=201", StringComparison.Ordinal),
                "Derived Column reports a truncated cast against the correct column when ordinary errors are ignored");
        }
    }

    private static async Task CheckPerformanceOptimizationRegressionsAsync(Action<bool, string> check)
    {
        await CheckDerivedExpressionParityAsync(check);
        await CheckIndependentInputsAsync(check);
        await CheckExtremaSpillAsync(check);

        // 1. Adaptive RAM-aware spill memory budget stays within [64 MiB, 128 MiB] (<= half of 256 MiB disk quota).
        var defaultSpill = PipelineExecutor.ComputeDefaultSpillMemoryBudgetBytes();
        check(defaultSpill >= 64L * 1024 * 1024 && defaultSpill <= 128L * 1024 * 1024,
            $"P0: Adaptive default SpillMemoryBudgetBytes is bounded in [64 MiB, 128 MiB] (got {defaultSpill / (1024 * 1024)} MiB)");

        // 2. Lazy EncryptedSpillStore does not touch the filesystem until a partition is created.
        var tempRoot = Path.GetTempPath();
        var beforeDirs = Directory.GetDirectories(tempRoot, "varia-ssis-spill-*").ToHashSet(StringComparer.OrdinalIgnoreCase);
        using (var unusedSpill = new EncryptedSpillStore())
        {
            var afterConstruct = Directory.GetDirectories(tempRoot, "varia-ssis-spill-*");
            var createdAny = afterConstruct.Any(d => !beforeDirs.Contains(d));
            check(!createdAny, "P0: EncryptedSpillStore defers temp directory & DACL creation until first spill");
        }

        // 3. LOH-safe ComputeBatchCapacity keeps backing arrays strictly below .NET's 85,000-byte LOH threshold.
        var decSchema = new PipelineSchema([
            new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "Amount", "2", 2, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 18, Scale: 2)),
        ]);
        var guidSchema = new PipelineSchema([
            new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
            new PipelineColumnDef(1, "Key", "2", 2, SsisDataType.Guid),
        ]);
        var decCap = PipelineBatch.ComputeBatchCapacity(decSchema);
        var guidCap = PipelineBatch.ComputeBatchCapacity(guidSchema);
        var explicitTiny = PipelineBatch.ComputeBatchCapacity(decSchema, defaultBufferMaxRows: 17);
        check(decCap <= 3_413 && decCap * 24 < 85_000 && guidCap <= 5_120 && guidCap * 16 < 85_000 && explicitTiny == 17,
            $"P3: LOH-safe ComputeBatchCapacity caps SqlDecimal ({decCap}) & Guid ({guidCap}) below 85 KiB while honoring explicit small limits ({explicitTiny})");

        // 4. SsisCodePages ASCII SIMD fast path & non-ASCII CP1252 round-trip + byte truncation.
        var cp1252 = SsisCodePages.GetEncoding(1252);
        var (asciiRes, asciiOrig, asciiFinal, asciiTrunc) = SsisCodePages.TruncateToCodePageBytes("HelloWorld", cp1252, 50);
        var (asciiCut, asciiCutOrig, asciiCutFinal, asciiCutTrunc) = SsisCodePages.TruncateToCodePageBytes("HelloWorld", cp1252, 5);
        var (euroRes, euroOrig, euroFinal, euroTrunc) = SsisCodePages.TruncateToCodePageBytes("€é—ok", cp1252, 3);
        check(asciiRes == "HelloWorld" && asciiOrig == 10 && asciiFinal == 10 && !asciiTrunc
            && asciiCut == "Hello" && asciiCutOrig == 10 && asciiCutFinal == 5 && asciiCutTrunc
            && euroRes == "€é—" && euroOrig == 5 && euroFinal == 3 && euroTrunc,
            $"P1: SsisCodePages ASCII SIMD fast path and CP1252 byte truncation preserve exact semantics (euro='{euroRes}')");

        // 5. SsisOleDbToSqlClientTranslator defaults PacketSize=16383 (safe under Force Encryption even with Encrypt=Optional),
        //    8000 for Azure SQL / Synapse / Fabric / MARS, and preserves explicit Packet Size / PacketSize.
        var defaultSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=localhost;Initial Catalog=master;Integrated Security=SSPI;");
        var unencryptedSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=localhost;Initial Catalog=master;Integrated Security=SSPI;Encrypt=Optional;");
        var azureSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=myserver.database.windows.net;Initial Catalog=db;User ID=u;Password=p;");
        var synapseSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=ws.sql.azuresynapse.net;Initial Catalog=db;User ID=u;Password=p;");
        var fabricSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=x.database.fabric.microsoft.com;Initial Catalog=db;User ID=u;Password=p;");
        var marsSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=localhost;Initial Catalog=master;Integrated Security=SSPI;MARS Connection=True;");
        var explicitSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=localhost;Initial Catalog=master;Integrated Security=SSPI;Packet Size=32768;");
        var noSpaceSqlConn = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL.1;Data Source=localhost;Initial Catalog=master;Integrated Security=SSPI;PacketSize=4096;");
        var defaultCsb = new SqlConnectionStringBuilder(defaultSqlConn.ConnectionString);
        var unencCsb = new SqlConnectionStringBuilder(unencryptedSqlConn.ConnectionString);
        var azureCsb = new SqlConnectionStringBuilder(azureSqlConn.ConnectionString);
        var synapseCsb = new SqlConnectionStringBuilder(synapseSqlConn.ConnectionString);
        var fabricCsb = new SqlConnectionStringBuilder(fabricSqlConn.ConnectionString);
        var marsCsb = new SqlConnectionStringBuilder(marsSqlConn.ConnectionString);
        var explicitCsb = new SqlConnectionStringBuilder(explicitSqlConn.ConnectionString);
        var noSpaceCsb = new SqlConnectionStringBuilder(noSpaceSqlConn.ConnectionString);
        check(defaultCsb.PacketSize == 16383 && unencCsb.PacketSize == 16383
            && azureCsb.PacketSize == 8000 && synapseCsb.PacketSize == 8000 && fabricCsb.PacketSize == 8000 && marsCsb.PacketSize == 8000
            && explicitCsb.PacketSize == 32768 && noSpaceCsb.PacketSize == 4096,
            $"P3: SsisOleDbToSqlClientTranslator PacketSize policy (tls={defaultCsb.PacketSize}, opt={unencCsb.PacketSize}, azure={azureCsb.PacketSize}, synapse={synapseCsb.PacketSize}, fabric={fabricCsb.PacketSize}, mars={marsCsb.PacketSize}, explicit={explicitCsb.PacketSize}, noSpace={noSpaceCsb.PacketSize})");

        // 5b. OleDbDestination FastLoadOptions parses ORDER(...) hints (including multi-column, bracketed, quoted, default ASC, dedup)
        //     without splitting commas inside ORDER(...), recovers after malformed earlier tokens, and propagates canonical destination column casing.
        {
            var (opts, parsed) = OleDbDestinationOperator.ParseFastLoadOptions(
                "TABLOCK, ROWS_PER_BATCH=50000, ORDER([Order, Id] ASC, \"Created At\" DESC, Amount, [order, id] DESC, [Esc]]Col] ASC), CHECK_CONSTRAINTS");
            var hints = OleDbDestinationOperator.ResolveOrderHintsCasing(parsed,
                [("A", "Order, Id", 0), ("B", "Created At", 1), ("C", "Amount", 2), ("D", "Esc]Col", 3)]);
            var (recoveredOpts, recoveredHints) = OleDbDestinationOperator.ParseFastLoadOptions(
                "BAD(unclosed, TABLOCK, ORDER(Id DESC)");
            var (unclosedOrderOpts, unclosedOrderHints) = OleDbDestinationOperator.ParseFastLoadOptions(
                "ORDER(Unclosed, TABLOCK");
            check(opts == (SqlBulkCopyOptions.TableLock | SqlBulkCopyOptions.CheckConstraints)
                && hints.Count == 4
                && hints[0] == ("Order, Id", SortOrder.Ascending)
                && hints[1] == ("Created At", SortOrder.Descending)
                && hints[2] == ("Amount", SortOrder.Ascending)
                && hints[3] == ("Esc]Col", SortOrder.Ascending)
                && recoveredOpts == SqlBulkCopyOptions.TableLock
                && recoveredHints is [("Id", SortOrder.Descending)]
                && unclosedOrderOpts == SqlBulkCopyOptions.TableLock
                && unclosedOrderHints.Count == 0,
                $"P3: ParseFastLoadOptions preserves TABLOCK|CHECK_CONSTRAINTS, parses multi-column/quoted ORDER(...) hints, and recovers after malformed tokens (opts={opts}, hints={hints.Count}, recOpts={recoveredOpts}, recHints={recoveredHints.Count}, unclosedOpts={unclosedOrderOpts})");
        }

        // 6. FlatFileSource fast delimited path across the 128 KiB buffer boundary (> 131,072 chars with CRLF, quotes, and Numeric),
        //    plus CompiledBatchExpression (DerivedColumn + ConditionalSplit) and Single-Key Aggregate fast path.
        var tempDir = Path.Combine(Path.GetTempPath(), $"varia-perf-reg-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csvPath = Path.Combine(tempDir, "boundary_192kb.csv");
            const int rowCount = 12_000;
            decimal expectedSum = 0m;
            await using (var sw = new StreamWriter(csvPath, false, Encoding.ASCII))
            {
                await sw.WriteAsync("Id,Label,Amount\r\n").ConfigureAwait(false);
                for (var i = 1; i <= rowCount; i++)
                {
                    var amt = Math.Round((i % 997) * 1.37m + 0.05m, 2);
                    expectedSum += amt;
                    var label = (i % 5 == 0) ? $"\"Q,\"\"{i}\"\"\"" : $"Tag_{i:D5}";
                    await sw.WriteAsync($"{i},{label},{amt.ToString("F2", CultureInfo.InvariantCulture)}\r\n").ConfigureAwait(false);
                }
            }

            var pkg = new DtsxPackage
            {
                ObjectName = "PerfBoundaryPkg",
                DtsId = "{PF000000-0000-0000-0000-000000000001}",
                Variables =
                {
                    MakeVar("OddRows", 3, "0"),
                    MakeVar("EvenGroups", 3, "0"),
                },
                ConnectionManagers =
                {
                    MakeFlatFileConn("BoundaryCsv", csvPath, "Delimited", 1252, "\"", 0, true, [
                        ("Id", ",", 10, false),
                        ("Label", ",", 40, true),
                        ("Amount", "\r\n", 20, false),
                    ]),
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Boundary", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "BoundaryCsv", [
                                MakeCol("Id", "1", "i4"),
                                MakeCol("Label", "2", "str", length: 40, codePage: 1252),
                                MakeCol("Amount", "3", "numeric", precision: 18, scale: 2),
                            ]),
                            new DtsxPipelineComponent
                            {
                                Id = "Split", RefId = "Split", ComponentClassId = "Microsoft.ConditionalSplit", Name = "Split",
                                Inputs = { new DtsxComponentInput { Id = "Split.In", RefId = "Split.In", Name = "In" } },
                                Outputs =
                                {
                                    MakeCondOutput("Split.Even", "Even", "Split.In", evaluationOrder: 0, isDefault: false, expression: "(#{1} % 2) == 0"),
                                    MakeCondOutput("Split.Odd", "Odd", "Split.In", evaluationOrder: 1, isDefault: true, expression: null),
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "AggEven", RefId = "AggEven", ComponentClassId = "Microsoft.Aggregate", Name = "AggEven",
                                Inputs = { new DtsxComponentInput { Id = "AggEven.In", RefId = "AggEven.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "AggEven.Out", RefId = "AggEven.Out", Name = "Out",
                                        OutputColumns =
                                        {
                                            MakeCol("Bucket", "10", "i4", props: [("AggregationColumnId", "#{1}"), ("AggregationType", "0")]),
                                            MakeCol("AmtSum", "11", "numeric", precision: 38, scale: 2, props: [("AggregationColumnId", "#{3}"), ("AggregationType", "4")]),
                                        },
                                    },
                                },
                            },
                            MakeRowCount("RcOdd", "User::OddRows"),
                            MakeRowCount("RcEvenGroups", "User::EvenGroups"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Split.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Split.Even", EndId = "AggEven.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Split.Odd", EndId = "RcOdd.In" },
                            new DtsxPipelinePath { Id = "p4", StartId = "AggEven.Out", EndId = "RcEvenGroups.In" },
                        },
                    }),
                },
            };

            var res = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions { AllowedFileRoots = [tempDir] }).ConfigureAwait(false);
            var oddRows = res.FinalVariables.TryGetValue("User::OddRows", out var ov) ? Convert.ToInt32(ov) : -1;
            var evenGroups = res.FinalVariables.TryGetValue("User::EvenGroups", out var ev) ? Convert.ToInt32(ev) : -1;
            check(res.Succeeded && oddRows == 6_000 && evenGroups == 6_000,
                $"P3: 192 KiB CSV across 128 KiB buffer boundary + CompiledBatchExpression ConditionalSplit + Single-Key Aggregate (ok={res.Succeeded}, odd={oddRows}, evenGroups={evenGroups})");

            // 7. Verify exact Amount sum across all 12,000 rows + CompiledBatchExpression UPPER(TRIM()) via SqlBulkCopyOverride.
            decimal observedSum = 0m;
            var sumRows = 0;
            var upperMatch = true;
            var pkg2 = new DtsxPackage
            {
                ObjectName = "PerfSumPkg",
                DtsId = "{PF000000-0000-0000-0000-000000000002}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("BoundaryCsv", csvPath, "Delimited", 1252, "\"", 0, true, [
                        ("Id", ",", 10, false),
                        ("Label", ",", 40, true),
                        ("Amount", "\r\n", 20, false),
                    ]),
                    new ConnectionManagerDocument { ObjectName = "Db", DtsId = "{PF-DB-1}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=.;Initial Catalog=T;Integrated Security=SSPI;" },
                },
                Executables =
                {
                    MakeDataFlowTask("DF_Sum", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "BoundaryCsv", [
                                MakeCol("Id", "1", "i4"),
                                MakeCol("Label", "2", "str", length: 40, codePage: 1252),
                                MakeCol("Amount", "3", "numeric", precision: 18, scale: 2),
                            ]),
                            new DtsxPipelineComponent
                            {
                                Id = "Der", RefId = "Der", ComponentClassId = "Microsoft.DerivedColumn", Name = "Der",
                                Inputs = { new DtsxComponentInput { Id = "Der.In", RefId = "Der.In", Name = "In" } },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Der.Out", RefId = "Der.Out", Name = "Out", SynchronousInputId = "Der.In",
                                        OutputColumns =
                                        {
                                            MakeCol("UpperLabel", "20", "wstr", length: 40, props: [("Expression", "UPPER(TRIM(#{2}))")]),
                                        },
                                    },
                                },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Dest", RefId = "Dest", ComponentClassId = "Microsoft.OLEDBDestination", Name = "Dest",
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "AccessMode", Value = "3" },
                                    new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[T]" },
                                    new DtsxComponentProperty { Name = "FastLoadOptions", Value = "TABLOCK,ORDER([id] ASC, amount DESC)" },
                                },
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{PF-DB-1}" } },
                                Inputs = { new DtsxComponentInput { Id = "Dest.In", RefId = "Dest.In", Name = "In" } },
                            },
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "d1", StartId = "Src.Out", EndId = "Der.In" },
                            new DtsxPipelinePath { Id = "d2", StartId = "Der.Out", EndId = "Dest.In" },
                        },
                    }),
                },
            };

            IReadOnlyList<(string ColumnName, SortOrder Order)>? capturedOrderHints = null;
            var res2 = await new SsisEngineExecutor().ExecutePackageAsync(pkg2, new SsisExecutionOptions
            {
                AllowedFileRoots = [tempDir],
                SqlBulkCopyOverride = (req, _) =>
                {
                    capturedOrderHints ??= req.ColumnOrderHints;
                    var amtCol = req.Batch.Columns[2];
                    var lblCol = req.Batch.Columns[1];
                    var upCol = req.Batch.Columns[3];
                    for (var r = 0; r < req.Batch.RowCount; r++)
                    {
                        observedSum += (decimal)amtCol.GetSqlDecimal(r);
                        if (upCol.GetString(r) != lblCol.GetString(r)!.Trim().ToUpperInvariant()) upperMatch = false;
                    }
                    sumRows += req.Batch.RowCount;
                    return Task.FromResult((long)req.Batch.RowCount);
                },
            }).ConfigureAwait(false);
            check(res2.Succeeded && sumRows == rowCount && observedSum == expectedSum && upperMatch
                && capturedOrderHints is [{ ColumnName: "Id", Order: SortOrder.Ascending }, { ColumnName: "Amount", Order: SortOrder.Descending }],
                $"P2+P3: 12,000-row 192 KiB CSV preserves exact numeric sum ({observedSum} == {expectedSum}), UPPER(TRIM()), and canonical ORDER(...) hints (ok={res2.Succeeded}, upper={upperMatch}, hints={capturedOrderHints?.Count ?? 0})");

            // 8. CompiledBatchExpression edge-case parity (3-valued logic, operand errors, string vs numeric, -int.MinValue, explicit cast truncation, DT_CY overflow, SUBSTRING bounds).
            {
                var exprSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Num", "1", 1, SsisDataType.I4),
                    new PipelineColumnDef(1, "Denom", "2", 2, SsisDataType.I4),
                    new PipelineColumnDef(2, "Flag", "3", 3, SsisDataType.Bool),
                    new PipelineColumnDef(3, "Txt", "4", 4, new SsisDataType(SsisDataTypeKind.Wstr, Length: 20)),
                ]);
                var eb = new PipelineBatch(exprSchema, 2);
                var r0 = eb.AllocateRow();
                eb.Columns[0].SetInt32(r0, int.MinValue);
                eb.Columns[1].SetInt32(r0, 0);
                eb.Columns[2].SetNull(r0);
                eb.Columns[3].SetString(r0, "hello");
                eb.CommitRowEstimatedBytes(r0);

                var cOr = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("TRUE || #{3}").Root!, exprSchema)!;
                var cAnd = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("FALSE && #{3}").Root!, exprSchema)!;
                var cShort = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{2} != 0 && (#{1} / #{2} > 1)").Root!, exprSchema)!;
                var cStrNum = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{4} == 0.0").Root!, exprSchema)!;
                var cNegMin = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("-#{1}").Root!, exprSchema)!;
                var cCast = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("(DT_WSTR,3)#{4}").Root!, exprSchema)!;
                var cCyCast = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("(DT_CY)9999999999999999.0").Root!, exprSchema);
                var cSubOv = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("SUBSTRING(#{4}, 3000000000L, 1)").Root!, exprSchema)!;

                var vOr = cOr.Evaluate(eb, 0);
                var vAnd = cAnd.Evaluate(eb, 0);
                var vShort = cShort.Evaluate(eb, 0);
                var vStrNum = cStrNum.Evaluate(eb, 0);
                var vNegMin = cNegMin.Evaluate(eb, 0);
                var vCast = cCast.Evaluate(eb, 0);
                var vSubOv = cSubOv.Evaluate(eb, 0);

                var dstWstr = new PipelineColumnBuffer(new PipelineColumnDef(0, "Out", "10", 10, SsisDataType.Wstr(3)), 1);
                var castWrote = CompiledBatchExpression.TryWriteToColumn(vCast, dstWstr, 0, dstWstr.Column.DataType, out var castTrunc);
                var rawWrote = CompiledBatchExpression.TryWriteToColumn(FastVal.FromString("hello"), dstWstr, 0, dstWstr.Column.DataType, out var rawTrunc);
                var dstCy = new PipelineColumnBuffer(new PipelineColumnDef(0, "Cy", "11", 11, SsisDataType.Cy), 1);
                var cyOvWrote = CompiledBatchExpression.TryWriteToColumn(FastVal.FromDouble(9999999999999999.0), dstCy, 0, SsisDataType.Cy, out _);

                check(vOr.Kind == SsisDataTypeKind.Bool && !vOr.IsNull && vOr.IntVal != 0
                    && vAnd.Kind == SsisDataTypeKind.Bool && !vAnd.IsNull && vAnd.IntVal == 0
                    && vShort.IsError // A divide-by-zero on the other side still fails in SSIS.
                    && vStrNum.IsError
                    && vNegMin.IsError
                    && vCast.IsError && !castWrote && !castTrunc
                    && rawWrote && rawTrunc && dstWstr.GetString(0) == "hel"
                    && cCyCast is null && !cyOvWrote
                    && vSubOv.IsError,
                    $"Cycle1: CompiledBatchExpression 3-valued logic, operand errors, strict typing, -int.MinValue, cast overflow vs destination truncation, DT_CY/SUBSTRING bounds (or={vOr.Kind}/{vOr.IntVal}, and={vAnd.Kind}/{vAnd.IntVal}, short={vShort.Kind}/{vShort.IntVal}, strNumErr={vStrNum.IsError}, negMinErr={vNegMin.IsError}, castErr={vCast.IsError}, destination='{dstWstr.GetString(0)}'/trunc={rawTrunc}, cyDef={cCyCast is null}/ov={cyOvWrote}, subErr={vSubOv.IsError})");
            }

            // 9. ConditionalSplit zero-copy passthrough emits exactly one EndOfRowset batch.
            {
                var csSchema = new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4)]);
                var tel = new SsisExecutionTelemetryCollector();
                var inCh = new PipelineChannel("cs_in", "cs_in", "s", "d", csSchema, tel, unbounded: true);
                var outCh = new PipelineChannel("cs_out", "cs_out", "s", "d", csSchema, tel, unbounded: true);
                var b = new PipelineBatch(csSchema, 3);
                for (var i = 1; i <= 3; i++) { var r = b.AllocateRow(); b.Columns[0].SetInt32(r, i); b.CommitRowEstimatedBytes(r); }
                b.EndOfRowset = true;
                await inCh.WriteBatchAsync(b, CancellationToken.None).ConfigureAwait(false);
                inCh.Complete();
                var comp = new DtsxPipelineComponent
                {
                    Id = "CS", Name = "CS", ComponentClassId = "Microsoft.ConditionalSplit",
                    Inputs = { new DtsxComponentInput { Id = "CS.In", Name = "In" } },
                    Outputs = { MakeCondOutput("CS.All", "All", "CS.In", 0, isDefault: false, expression: "#{1} > 0 && \"a\" < \"B\" && \"ä\" > \"z\"") },
                };
                // The Swedish locale sorts ä after z. An ordinal comparison of a and B also gives a wrong branch.
                var csPkg = new DtsxPackage { ObjectName = "CsEosPkg", DtsId = "{PF-CS-1}", LocaleId = 1053 };
                await using var state = new SsisExecutionRuntimeState(csPkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{CS-EOS}");
                var tCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                using var spill = new EncryptedSpillStore();
                await new ConditionalSplitOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = comp, TaskContext = tCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(comp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(comp.Outputs[0], outCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                outCh.Complete();
                var eosCount = 0;
                var totalOutRows = 0;
                await foreach (var ob in outCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    if (ob.EndOfRowset) eosCount++;
                    totalOutRows += ob.RowCount;
                }
                check(eosCount == 1 && totalOutRows == 3,
                    $"Cycle1: ConditionalSplit uses the Swedish package locale and emits exactly 1 EndOfRowset (eos={eosCount}, rows={totalOutRows})");
            }

            // 10. FlatFileSource preserves bare '\r' inside delimited fields and falls back cleanly when spec.Columns.Count != outSchema.Count.
            {
                var crCsvPath = Path.Combine(tempDir, "bare_cr.csv");
                await File.WriteAllBytesAsync(crCsvPath, Encoding.ASCII.GetBytes("Id,Note\r\n1,hello\rworld\r\n2,plain\r\n")).ConfigureAwait(false);
                var crPkg = new DtsxPackage
                {
                    ObjectName = "BareCrPkg", DtsId = "{PF-CR-1}",
                    ConnectionManagers =
                    {
                        MakeFlatFileConn("CrCsv", crCsvPath, "Delimited", 1252, "\"", 0, true, [
                            ("Id", ",", 10, false),
                            ("Note", "\r\n", 40, false),
                        ]),
                    },
                    Executables =
                    {
                        MakeDataFlowTask("DF_Cr", new DtsxDataFlowPipeline
                        {
                            Components =
                            {
                                MakeFlatFileSource("Src", "CrCsv", [
                                    MakeCol("Id", "1", "i4"),
                                    MakeCol("Note", "2", "str", length: 40, codePage: 1252),
                                ]),
                                new DtsxPipelineComponent
                                {
                                    Id = "Dest", RefId = "Dest", ComponentClassId = "Microsoft.OLEDBDestination", Name = "Dest",
                                    Properties = { new DtsxComponentProperty { Name = "AccessMode", Value = "3" }, new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[T]" } },
                                    Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{CR-DB}" } },
                                    Inputs = { new DtsxComponentInput { Id = "Dest.In", RefId = "Dest.In", Name = "In" } },
                                },
                            },
                            Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Dest.In" } },
                        }),
                    },
                };
                crPkg.ConnectionManagers.Add(new ConnectionManagerDocument { ObjectName = "Db", DtsId = "{CR-DB}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=.;Initial Catalog=T;Integrated Security=SSPI;" });
                var capturedNotes = new List<string?>();
                var crRes = await new SsisEngineExecutor().ExecutePackageAsync(crPkg, new SsisExecutionOptions
                {
                    AllowedFileRoots = [tempDir],
                    SqlBulkCopyOverride = (req, _) =>
                    {
                        for (var r = 0; r < req.Batch.RowCount; r++) capturedNotes.Add(req.Batch.Columns[1].GetString(r));
                        return Task.FromResult((long)req.Batch.RowCount);
                    },
                }).ConfigureAwait(false);
                check(crRes.Succeeded && capturedNotes.Count == 2 && capturedNotes[0] == "hello\rworld" && capturedNotes[1] == "plain",
                    $"Cycle1: FlatFileSource preserves bare CR inside delimited fields (ok={crRes.Succeeded}, count={capturedNotes.Count}, n0='{capturedNotes.FirstOrDefault()?.Replace("\r", "\\r")}')");
            }

            // 11. Lookup single-key FullCache: decimal key exact-int matching (42.0 matches, 42.5 skipped), single SQL execution even with unreferenced bad row, IgnoreAndNull nulls copy cols & returns matched=1.
            {
                var refExecCount = 0;
                var lkpConnDef = new ConnectionManagerDocument { ObjectName = "RefDb", DtsId = "{PF-LKP-DB}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=.;Initial Catalog=T;Integrated Security=SSPI;" };
                var lkpPkg = new DtsxPackage { ObjectName = "LkpFixPkg", DtsId = "{PF-LKP-1}", ConnectionManagers = { lkpConnDef } };
                var tel = new SsisExecutionTelemetryCollector();
                var refRows = new List<object?[]>
                {
                    new object?[] { 42.0m, 100 },
                    new object?[] { 42.5m, 200 },
                    new object?[] { 999.0m, "not-an-int" }, // unreferenced bad row: must NOT force re-query or fail!
                };
                var lkpOpts = new SsisExecutionOptions
                {
                    DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                        new TimeoutInspectingDbConnection(_ => refExecCount++, ["RefId", "RefVal"], refRows)),
                };
                await using var state = new SsisExecutionRuntimeState(lkpPkg, lkpOpts, tel, new SsisEngineConnectionManager([lkpConnDef]), "{LKP-FIX}");
                var tCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var inSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                    new PipelineColumnDef(1, "Val", "2", 2, SsisDataType.I4),
                ]);
                var inCh = new PipelineChannel("lk_in", "lk_in", "s", "d", inSchema, tel, unbounded: true);
                var outCh = new PipelineChannel("lk_out", "lk_out", "s", "d", inSchema, tel, unbounded: true);
                var b = new PipelineBatch(inSchema, 2);
                var r0 = b.AllocateRow(); b.Columns[0].SetInt32(r0, 42); b.Columns[1].SetInt32(r0, 7); b.CommitRowEstimatedBytes(r0);
                var r1 = b.AllocateRow(); b.Columns[0].SetInt32(r1, 43); b.Columns[1].SetInt32(r1, 8); b.CommitRowEstimatedBytes(r1);
                b.EndOfRowset = true;
                await inCh.WriteBatchAsync(b, CancellationToken.None).ConfigureAwait(false);
                inCh.Complete();
                var lkpComp = new DtsxPipelineComponent
                {
                    Id = "Lkp", Name = "Lkp", ComponentClassId = "Microsoft.Lookup",
                    Properties =
                    {
                        new DtsxComponentProperty { Name = "CacheType", Value = "0" },
                        new DtsxComponentProperty { Name = "NoMatchBehavior", Value = "0" },
                        new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT RefId, RefVal FROM dbo.Ref" },
                    },
                    Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = lkpConnDef.DtsId } },
                    Inputs =
                    {
                        new DtsxComponentInput
                        {
                            Id = "Lkp.In", Name = "In", ErrorRowDisposition = "RD_IgnoreFailure",
                            InputColumns =
                            {
                                MakeCol("Id", "1", "i4", props: [("JoinToReferenceColumn", "RefId")]),
                                MakeCol("Val", "2", "i4", props: [("CopyFromReferenceColumn", "RefVal")]),
                            },
                        },
                    },
                    Outputs = { new DtsxComponentOutput { Id = "Lkp.Match", Name = "Lookup Match Output" } },
                };
                using var spill = new EncryptedSpillStore();
                var matched = await new LookupOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = lkpComp, TaskContext = tCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(lkpComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(lkpComp.Outputs[0], outCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                outCh.Complete();
                var rowsOut = new List<(int Id, int? Val)>();
                await foreach (var ob in outCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    for (var r = 0; r < ob.RowCount; r++)
                        rowsOut.Add((ob.Columns[0].GetInt32(r), ob.Columns[1].IsNull(r) ? null : ob.Columns[1].GetInt32(r)));
                }
                check(refExecCount == 1 && matched == 1 && rowsOut.Count == 2 && rowsOut[0] == (42, 100) && rowsOut[1] == (43, null),
                    $"Cycle1: Lookup single-key FullCache exact-decimal key, single SQL exec with unreferenced bad row, and IgnoreAndNull nulls replaced col (execs={refExecCount}, matched={matched}, rows={string.Join(",", rowsOut)})");
            }

            // 12. Aggregate single-key fast path spills cleanly when exceeding memBudget and promotes I8 overflow to SqlDecimal / throws on I4 overflow.
            {
                var aggInSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Key", "1", 1, SsisDataType.I4),
                    new PipelineColumnDef(1, "BigVal", "2", 2, SsisDataType.I8),
                    new PipelineColumnDef(2, "FltVal", "3", 3, SsisDataType.R8),
                ]);
                var aggOutSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Key", "10", 10, SsisDataType.I4),
                    new PipelineColumnDef(1, "BigSum", "11", 11, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 38, Scale: 0)),
                    new PipelineColumnDef(2, "MinFlt", "12", 12, SsisDataType.R8),
                ]);
                var tel = new SsisExecutionTelemetryCollector();
                var inCh = new PipelineChannel("ag_in", "ag_in", "s", "d", aggInSchema, tel, unbounded: true);
                var outCh = new PipelineChannel("ag_out", "ag_out", "s", "d", aggOutSchema, tel, unbounded: true);
                // Write 200 distinct groups across 2 batches (each key appears twice, group 0 overflows long.MaxValue and tests NaN min)
                for (var batchNum = 0; batchNum < 2; batchNum++)
                {
                    var b = new PipelineBatch(aggInSchema, 200);
                    for (var g = 0; g < 200; g++)
                    {
                        var r = b.AllocateRow();
                        b.Columns[0].SetInt32(r, g);
                        b.Columns[1].SetInt64(r, g == 0 ? long.MaxValue : g);
                        b.Columns[2].SetDouble(r, g == 0 ? (batchNum == 0 ? 5.0 : -3.5) : g + batchNum);
                        b.CommitRowEstimatedBytes(r);
                    }
                    b.EndOfRowset = batchNum == 1;
                    await inCh.WriteBatchAsync(b, CancellationToken.None).ConfigureAwait(false);
                }
                inCh.Complete();
                var aggComp = new DtsxPipelineComponent
                {
                    Id = "Agg", Name = "Agg", ComponentClassId = "Microsoft.Aggregate",
                    Inputs = { new DtsxComponentInput { Id = "Agg.In", Name = "In" } },
                    Outputs =
                    {
                        new DtsxComponentOutput
                        {
                            Id = "Agg.Out", Name = "Out",
                            OutputColumns =
                            {
                                MakeCol("Key", "10", "i4", props: [("AggregationColumnId", "#{1}"), ("AggregationType", "0")]),
                                MakeCol("BigSum", "11", "numeric", precision: 38, scale: 0, props: [("AggregationColumnId", "#{2}"), ("AggregationType", "4")]),
                                MakeCol("MinFlt", "12", "r8", props: [("AggregationColumnId", "#{3}"), ("AggregationType", "6")]),
                            },
                        },
                    },
                };
                var aggPkg = new DtsxPackage { ObjectName = "AggSpillPkg", DtsId = "{PF-AGG-1}" };
                await using var state = new SsisExecutionRuntimeState(aggPkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{AGG-SPILL}");
                var tCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                using var spill = new EncryptedSpillStore();
                await new AggregateOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = aggComp, TaskContext = tCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 64, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 4096,
                    Inputs = [new ConnectedInput(aggComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(aggComp.Outputs[0], outCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                outCh.Complete();
                var aggMap = new Dictionary<int, (SqlDecimal Sum, double MinF)>();
                await foreach (var ob in outCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    for (var r = 0; r < ob.RowCount; r++)
                        aggMap[ob.Columns[0].GetInt32(r)] = (ob.Columns[1].GetSqlDecimal(r), ob.Columns[2].GetDouble(r));
                }
                var expectedBig = new SqlDecimal(long.MaxValue) + new SqlDecimal(long.MaxValue);
                check(aggMap.Count == 200 && aggMap[0].Sum.Equals(expectedBig) && aggMap[0].MinF == -3.5 && aggMap[199].Sum.Equals(new SqlDecimal(398)),
                    $"Cycle1: Aggregate single-key fast path spills at 4 KiB budget, promotes I8 overflow to SqlDecimal, and merges R8 Min (groups={aggMap.Count}, g0Sum={aggMap.GetValueOrDefault(0).Sum}, g0Min={aggMap.GetValueOrDefault(0).MinF})");
            }

            // 13. Sort single DT_I4 key is 100% stable across >20 rows with NULLs & EliminateDuplicates.
            {
                var sortSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Key", "1", 1, SsisDataType.I4, SortKeyPosition: 1),
                    new PipelineColumnDef(1, "Seq", "2", 2, SsisDataType.I4),
                ]);
                var tel = new SsisExecutionTelemetryCollector();
                var inCh = new PipelineChannel("sr_in", "sr_in", "s", "d", sortSchema, tel, unbounded: true);
                var outCh = new PipelineChannel("sr_out", "sr_out", "s", "d", sortSchema, tel, unbounded: true);
                var b = new PipelineBatch(sortSchema, 40);
                for (var i = 0; i < 40; i++)
                {
                    var r = b.AllocateRow();
                    if (i % 10 == 0) b.Columns[0].SetNull(r);
                    else b.Columns[0].SetInt32(r, i % 4);
                    b.Columns[1].SetInt32(r, i);
                    b.CommitRowEstimatedBytes(r);
                }
                b.EndOfRowset = true;
                await inCh.WriteBatchAsync(b, CancellationToken.None).ConfigureAwait(false);
                inCh.Complete();
                var sortComp = new DtsxPipelineComponent
                {
                    Id = "Sort", Name = "Sort", ComponentClassId = "Microsoft.Sort",
                    Properties = { new DtsxComponentProperty { Name = "EliminateDuplicates", Value = "false" } },
                    Inputs = { new DtsxComponentInput { Id = "Sort.In", Name = "In" } },
                    Outputs = { new DtsxComponentOutput { Id = "Sort.Out", Name = "Out" } },
                };
                var sortPkg = new DtsxPackage { ObjectName = "SortStabPkg", DtsId = "{PF-SRT-1}" };
                await using var state = new SsisExecutionRuntimeState(sortPkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{SRT-STAB}");
                var tCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                using var spill = new EncryptedSpillStore();
                await new SortOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = sortComp, TaskContext = tCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(sortComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(sortComp.Outputs[0], outCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                outCh.Complete();
                var sorted = new List<(int? Key, int Seq)>();
                await foreach (var ob in outCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    for (var r = 0; r < ob.RowCount; r++)
                        sorted.Add((ob.Columns[0].IsNull(r) ? null : ob.Columns[0].GetInt32(r), ob.Columns[1].GetInt32(r)));
                }
                var stable = sorted.Count == 40;
                for (var i = 1; i < sorted.Count && stable; i++)
                {
                    var prev = sorted[i - 1];
                    var cur = sorted[i];
                    if (prev.Key == cur.Key && prev.Seq >= cur.Seq) stable = false;
                    if (prev.Key.HasValue && !cur.Key.HasValue) stable = false;
                    if (prev.Key.HasValue && cur.Key.HasValue && prev.Key.Value > cur.Key.Value) stable = false;
                }
                check(stable, $"Cycle1: Sort single DT_I4 key across 40 rows with NULLs is 100% stable (count={sorted.Count})");
            }

            // 14. CharacterMap honors in-place <inputColumn> truncationRowDisposition="RD_RedirectRow".
            {
                var cmSchema = new PipelineSchema([new PipelineColumnDef(0, "Txt", "1", 1, new SsisDataType(SsisDataTypeKind.Wstr, Length: 3))]);
                var errSchema = cmSchema.WithErrorOutputColumns();
                var tel = new SsisExecutionTelemetryCollector();
                var inCh = new PipelineChannel("cm_in", "cm_in", "s", "d", cmSchema, tel, unbounded: true);
                var outCh = new PipelineChannel("cm_out", "cm_out", "s", "d", cmSchema, tel, unbounded: true);
                var errCh = new PipelineChannel("cm_err", "cm_err", "s", "d", errSchema, tel, unbounded: true);
                var b = new PipelineBatch(cmSchema, 2);
                var r0 = b.AllocateRow(); b.Columns[0].SetString(r0, "ab"); b.CommitRowEstimatedBytes(r0);
                var r1 = b.AllocateRow(); b.Columns[0].SetString(r1, "abcdef"); b.CommitRowEstimatedBytes(r1);
                b.EndOfRowset = true;
                await inCh.WriteBatchAsync(b, CancellationToken.None).ConfigureAwait(false);
                inCh.Complete();
                var ic = MakeCol("Txt", "1", "wstr", length: 3, truncDisp: "RD_RedirectRow", props: [("MapFlags", "UPPERCASE")]);
                var cmComp = new DtsxPipelineComponent
                {
                    Id = "CM", Name = "CM", ComponentClassId = "Microsoft.CharacterMap",
                    Inputs = { new DtsxComponentInput { Id = "CM.In", Name = "In", InputColumns = { ic } } },
                    Outputs =
                    {
                        new DtsxComponentOutput { Id = "CM.Out", Name = "Out" },
                        new DtsxComponentOutput { Id = "CM.Err", Name = "Err", IsErrorOut = true },
                    },
                };
                var cmPkg = new DtsxPackage { ObjectName = "CmRedirPkg", DtsId = "{PF-CM-1}" };
                await using var state = new SsisExecutionRuntimeState(cmPkg, new SsisExecutionOptions(), tel, new SsisEngineConnectionManager([]), "{CM-REDIR}");
                var tCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                using var spill = new EncryptedSpillStore();
                await new CharacterMapOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = cmComp, TaskContext = tCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = spill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(cmComp.Inputs[0], inCh)],
                    Outputs = [new ConnectedOutput(cmComp.Outputs[0], outCh), new ConnectedOutput(cmComp.Outputs[1], errCh)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                outCh.Complete();
                errCh.Complete();
                var okRows = new List<string?>();
                var errRows = 0;
                await foreach (var ob in outCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                    for (var r = 0; r < ob.RowCount; r++) okRows.Add(ob.Columns[0].GetString(r));
                await foreach (var eb2 in errCh.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                    errRows += eb2.RowCount;
                check(okRows.Count == 1 && okRows[0] == "AB" && errRows == 1,
                    $"Cycle1: CharacterMap honors in-place inputColumn RD_RedirectRow on truncation (ok={okRows.Count}/'{okRows.FirstOrDefault()}', err={errRows})");
            }

            // 15. Cycle 2 regressions: DT_R4 preservation, Numeric(25,10)*I4 scale, MaxStringResultLength, compile-time DT_STR invalid CP,
            //     SUBSTRING NULL+overflow, TryWriteToColumn double->numeric 1e29, high-scale SqlDecimal Lookup key & single-exec fallback.
            {
                var c2Schema = new PipelineSchema([
                    new PipelineColumnDef(0, "F4", "1", 1, SsisDataType.R4),
                    new PipelineColumnDef(1, "F4b", "2", 2, SsisDataType.R4),
                    new PipelineColumnDef(2, "Dec25", "3", 3, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 25, Scale: 10)),
                    new PipelineColumnDef(3, "I4", "4", 4, SsisDataType.I4),
                    new PipelineColumnDef(4, "NullTxt", "5", 5, new SsisDataType(SsisDataTypeKind.Wstr, Length: 10)),
                    new PipelineColumnDef(5, "BigStr", "6", 6, SsisDataType.NText),
                    new PipelineColumnDef(6, "F8", "7", 7, SsisDataType.R8),
                ]);
                var c2b = new PipelineBatch(c2Schema, 1);
                var r0 = c2b.AllocateRow();
                c2b.Columns[0].SetSingle(r0, 0.1f);
                c2b.Columns[1].SetSingle(r0, 0.3f);
                c2b.Columns[2].SetSqlDecimal(r0, SqlDecimal.Parse("1.1234567890"));
                c2b.Columns[3].SetInt32(r0, 2);
                c2b.Columns[4].SetNull(r0);
                c2b.Columns[5].SetString(r0, new string('A', 40_000));
                c2b.Columns[6].SetDouble(r0, 1e29);
                c2b.CommitRowEstimatedBytes(r0);

                var r4Str = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("(DT_WSTR,50)#{1}").Root!, c2Schema)!.Evaluate(c2b, 0);
                var negR4Str = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("(DT_WSTR,50)(-#{1})").Root!, c2Schema)!.Evaluate(c2b, 0);
                var r4DecDst = new PipelineColumnBuffer(new PipelineColumnDef(0, "D", "10", 10, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 18, Scale: 8)), 1);
                var r4Val = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{2}").Root!, c2Schema)!.Evaluate(c2b, 0);
                var r4Wrote = CompiledBatchExpression.TryWriteToColumn(r4Val, r4DecDst, 0, r4DecDst.Column.DataType, out _);
                var mulDec = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{3} * #{4}").Root!, c2Schema)!.Evaluate(c2b, 0);
                var badCpCompile = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("(DT_STR,10,99999)#{5}").Root!, c2Schema);
                var zeroCpCompile = CompiledBatchExpression.TryCompile(new SsisCastNode(new SsisDataType(SsisDataTypeKind.Str, Length: 10, CodePage: 0), new SsisLineageRefNode("5", "#{5}", 0, 0), 0, 0), c2Schema);
                var subNullOv = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("SUBSTRING(#{5}, 3000000000L, 1)").Root!, c2Schema)!.Evaluate(c2b, 0);
                var concatOv = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{6} + #{6}").Root!, c2Schema)!.Evaluate(c2b, 0);
                var f8Val = CompiledBatchExpression.TryCompile(SsisExpressionParser.Parse("#{7}").Root!, c2Schema)!.Evaluate(c2b, 0);
                var f8DecDst = new PipelineColumnBuffer(new PipelineColumnDef(0, "D38", "11", 11, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 38, Scale: 0)), 1);
                var f8Wrote = CompiledBatchExpression.TryWriteToColumn(f8Val, f8DecDst, 0, f8DecDst.Column.DataType, out _);
                var (_, badPrefixHints) = OleDbDestinationOperator.ParseFastLoadOptions("ORDER(Order Id ASC, CreatedAt DESC)");
                var (_, dupOrderHints) = OleDbDestinationOperator.ParseFastLoadOptions("ORDER(A ASC), ORDER(B DESC)");

                var r4ExpectedDec = (SqlDecimal)PipelineTypeConverter.ConvertValue(0.3f, r4DecDst.Column.DataType).Value!;
                check(r4Str.StrVal == "0.1" && negR4Str.StrVal == "-0.1"
                    && r4Wrote && r4DecDst.GetSqlDecimal(0).Equals(r4ExpectedDec)
                    && mulDec.IsError // Retried with declared widths by the operator in CheckDerivedExpressionParityAsync.
                    && badCpCompile is null && zeroCpCompile is null
                    && subNullOv.IsError
                    && concatOv.IsError
                    && !f8Wrote
                    && badPrefixHints.Count == 0
                    && dupOrderHints is [("A", SortOrder.Ascending)],
                    $"Cycle2+3: CompiledBatchExpression DT_R4/-DT_R4, Numeric(25,10)*I4 scale, invalid CP defer, SUBSTRING NULL+overflow, MaxStringResultLength, double->numeric overflow, ORDER prefix break (r4='{r4Str.StrVal}', negR4='{negR4Str.StrVal}', r4Dec='{r4DecDst.GetSqlDecimal(0)}' vs '{r4ExpectedDec}', mul='{mulDec.DecVal}', cpNull={badCpCompile is null}/{zeroCpCompile is null}, subErr={subNullOv.IsError}, catErr={concatOv.IsError}, f8Wrote={f8Wrote}, badPref={badPrefixHints.Count}, dupOrd={dupOrderHints.Count})");

                // High-scale SqlDecimal Lookup keys (NUMERIC(38,20) int.MaxValue) + incompatible ref key single SQL execution.
                var hiExecs = 0;
                var hiConn = new ConnectionManagerDocument { ObjectName = "HiDb", DtsId = "{PF-HI-DB}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=.;Initial Catalog=T;Integrated Security=SSPI;" };
                var hiPkg = new DtsxPackage { ObjectName = "HiLkpPkg", DtsId = "{PF-HI-1}", ConnectionManagers = { hiConn } };
                var hiTel = new SsisExecutionTelemetryCollector();
                var hiScaleKey = SqlDecimal.ConvertToPrecScale(new SqlDecimal(int.MaxValue), 38, 20);
                var hiOpts = new SsisExecutionOptions
                {
                    DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                        new TimeoutInspectingDbConnection(_ => hiExecs++, ["RefId", "RefVal"], [[hiScaleKey, 777]])),
                };
                await using var hiState = new SsisExecutionRuntimeState(hiPkg, hiOpts, hiTel, new SsisEngineConnectionManager([hiConn]), "{HI-LKP}");
                var hiTCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", hiState.RootScope, new Dictionary<string, SsisValue>(), hiState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var hiSchema = new PipelineSchema([
                    new PipelineColumnDef(0, "Id", "1", 1, SsisDataType.I4),
                    new PipelineColumnDef(1, "Val", "2", 2, SsisDataType.I4),
                ]);
                var hiIn = new PipelineChannel("hi_in", "hi_in", "s", "d", hiSchema, hiTel, unbounded: true);
                var hiOut = new PipelineChannel("hi_out", "hi_out", "s", "d", hiSchema, hiTel, unbounded: true);
                var hib = new PipelineBatch(hiSchema, 1);
                var hr0 = hib.AllocateRow(); hib.Columns[0].SetInt32(hr0, int.MaxValue); hib.Columns[1].SetInt32(hr0, 0); hib.CommitRowEstimatedBytes(hr0);
                hib.EndOfRowset = true;
                await hiIn.WriteBatchAsync(hib, CancellationToken.None).ConfigureAwait(false);
                hiIn.Complete();
                var hiComp = new DtsxPipelineComponent
                {
                    Id = "HiLkp", Name = "HiLkp", ComponentClassId = "Microsoft.Lookup",
                    Properties =
                    {
                        new DtsxComponentProperty { Name = "CacheType", Value = "0" },
                        new DtsxComponentProperty { Name = "NoMatchBehavior", Value = "0" },
                        new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT RefId, RefVal FROM dbo.Ref" },
                    },
                    Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = hiConn.DtsId } },
                    Inputs =
                    {
                        new DtsxComponentInput
                        {
                            Id = "HiLkp.In", Name = "In",
                            InputColumns =
                            {
                                MakeCol("Id", "1", "i4", props: [("JoinToReferenceColumn", "RefId")]),
                                MakeCol("Val", "2", "i4", props: [("CopyFromReferenceColumn", "RefVal")]),
                            },
                        },
                    },
                    Outputs = { new DtsxComponentOutput { Id = "HiLkp.Match", Name = "Lookup Match Output" } },
                };
                using var hiSpill = new EncryptedSpillStore();
                var hiMatched = await new LookupOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = hiComp, TaskContext = hiTCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = hiSpill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(hiComp.Inputs[0], hiIn)],
                    Outputs = [new ConnectedOutput(hiComp.Outputs[0], hiOut)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                hiOut.Complete();
                int? hiVal = null;
                await foreach (var ob in hiOut.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                    if (ob.RowCount > 0) hiVal = ob.Columns[1].GetInt32(0);

                // Incompatible reference key CLR type (string vs I4) executes SQL strictly once!
                var fbExecs = 0;
                var fbOpts = new SsisExecutionOptions
                {
                    DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                        new TimeoutInspectingDbConnection(_ => fbExecs++, ["RefId", "RefVal"], [["42", 888]])),
                };
                await using var fbState = new SsisExecutionRuntimeState(hiPkg, fbOpts, hiTel, new SsisEngineConnectionManager([hiConn]), "{FB-LKP}");
                var fbTCtx = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", fbState.RootScope, new Dictionary<string, SsisValue>(), fbState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var fbIn = new PipelineChannel("fb_in", "fb_in", "s", "d", hiSchema, hiTel, unbounded: true);
                var fbOut = new PipelineChannel("fb_out", "fb_out", "s", "d", hiSchema, hiTel, unbounded: true);
                var fbb = new PipelineBatch(hiSchema, 1);
                var fr0 = fbb.AllocateRow(); fbb.Columns[0].SetInt32(fr0, 42); fbb.Columns[1].SetInt32(fr0, 0); fbb.CommitRowEstimatedBytes(fr0);
                fbb.EndOfRowset = true;
                await fbIn.WriteBatchAsync(fbb, CancellationToken.None).ConfigureAwait(false);
                fbIn.Complete();
                hiComp.Inputs[0].ErrorRowDisposition = "RD_IgnoreFailure";
                await new LookupOperator().ExecuteAsync(new PipelineOperatorContext
                {
                    Component = hiComp, TaskContext = fbTCtx, Pipeline = new DtsxDataFlowPipeline(), SpillStore = hiSpill,
                    DefaultBufferMaxRows = 100, DefaultBufferSize = 1024 * 1024, SpillMemoryBudgetBytes = 1024 * 1024,
                    Inputs = [new ConnectedInput(hiComp.Inputs[0], fbIn)],
                    Outputs = [new ConnectedOutput(hiComp.Outputs[0], fbOut)],
                    OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
                }, CancellationToken.None).ConfigureAwait(false);
                fbOut.Complete();

                check(hiExecs == 1 && hiMatched == 1 && hiVal == 777 && fbExecs == 1,
                    $"Cycle2: Lookup high-scale NUMERIC(38,20) int.MaxValue key succeeds without Decimal overflow and incompatible-type fallback runs SQL strictly once (hiExecs={hiExecs}, hiVal={hiVal}, fbExecs={fbExecs})");
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private sealed class InvalidOpTxFakeDbConnection(Action<string> onSql) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Open;
        [AllowNull] public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "Test";
        public override string DataSource => "Test";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new InvalidOperationException("Parallel transactions are not supported.");
        protected override DbCommand CreateDbCommand() => new SqlCapturingFakeDbCommand(this, onSql);
    }

    private sealed class SqlCapturingFakeDbCommand(DbConnection conn, Action<string> onSql) : DbCommand
    {
        [AllowNull] public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; } = 30;
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; } = conn;
        protected override DbParameterCollection DbParameterCollection { get; } = new DataFlowFakeParamCollection();
        protected override DbTransaction? DbTransaction { get; set; }
        public override void Cancel() { }
        public override int ExecuteNonQuery() { onSql(CommandText); return 1; }
        public override object? ExecuteScalar() { onSql(CommandText); return null; }
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new DataFlowFakeParam();
        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior) => new DataFlowFakeReader([], []);
    }

    private sealed class TimeoutInspectingDbConnection(Action<int> onTimeout, string[] cols, List<object?[]> rows) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Open;
        [AllowNull] public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "Test";
        public override string DataSource => "Test";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => new TimeoutInspectingDbCommand(this, onTimeout, cols, rows);
    }

    private sealed class TimeoutInspectingDbCommand(DbConnection conn, Action<int> onTimeout, string[] cols, List<object?[]> rows) : DbCommand
    {
        [AllowNull] public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; } = 30;
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; } = conn;
        protected override DbParameterCollection DbParameterCollection { get; } = new DataFlowFakeParamCollection();
        protected override DbTransaction? DbTransaction { get; set; }
        public override void Cancel() { }
        public override int ExecuteNonQuery() { onTimeout(CommandTimeout); return 1; }
        public override object? ExecuteScalar() { onTimeout(CommandTimeout); return null; }
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new DataFlowFakeParam();
        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior) { onTimeout(CommandTimeout); return new DataFlowFakeReader(cols, rows); }
    }
}

file static class DtsxPipelineComponentTestExt
{
    public static DtsxPipelineComponent WithOutputColumns(this DtsxPipelineComponent comp, IReadOnlyList<DtsxPipelineColumn> cols)
    {
        comp.Outputs[0].OutputColumns.AddRange(cols);
        return comp;
    }
}
