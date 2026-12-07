using System.Collections;
using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.DataFlow;
using Varia.Ssis.Engine.DataFlow.Destinations;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;
using Varia.Ssis.Runner;
using Varia.Ssis.ScriptSdk;
using ExprSsisDataType = Varia.Ssis.Core.Expressions.SsisDataType;

namespace Varia.Backend.Tests;

/// <summary>
/// Comprehensive regression checks for PR 2 SSIS Engine & Runner audit findings:
/// P0-05, P1-14, P1-23, P1-37, P1-54, P1-55, P2-18, P2-24, P2-26, P2-28, and P2-34.
/// </summary>
internal static class SsisEngineAuditSecurityChecks
{
    public const string Argument = "--ssis-engine-audit";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await CheckP005PathContainmentAndExecutePackagePropagationAsync(check);
        await CheckP114ControlFlowParityAsync(check);
        CheckP123RunnerEventBatcherLoopResetAndTimerSafety(check);
        await CheckP137WorkspaceTrustAndStreamingScriptsAsync(check);
        await CheckP154DataFlowCorrectnessAsync(check);
        await CheckP155ParameterOverrideSecurityAsync(check);
        await CheckP218AndP228CancellationAndLineageIdsAsync(check);
        await CheckP224CanonicalHashAndAggregateNoSpillAsync(check);
        CheckP226SinglePassTsqlParameterRewriter(check);
        await CheckP234NativeFtpClientAndSecurityAsync(check);
    }

    private static async Task CheckP005PathContainmentAndExecutePackagePropagationAsync(Action<bool, string> check)
    {
        var tempBase = Path.Combine(Path.GetTempPath(), "varia-p005-" + Guid.NewGuid().ToString("N"));
        var allowedDir = Path.Combine(tempBase, "allowed");
        var outsideDir = Path.Combine(tempBase, "outside");
        Directory.CreateDirectory(allowedDir);
        Directory.CreateDirectory(outsideDir);

        try
        {
            var outsideFile = Path.Combine(outsideDir, "secret.txt");
            await File.WriteAllTextAsync(outsideFile, "TOP_SECRET_OUTSIDE");
            var allowedFile = Path.Combine(allowedDir, "ok.txt");
            await File.WriteAllTextAsync(allowedFile, "ALLOWED_DATA");
            var executor = new SsisEngineExecutor();

            // 1. FileSystemTaskRunner blocks source/dest outside AllowedFileRoots.
            var fsPkg = new DtsxPackage
            {
                ObjectName = "FsEscapePkg",
                DtsId = "{B0050001-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "CopySecret",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CopyFile"),
                                new XAttribute("TaskSourcePath", outsideFile),
                                new XAttribute("TaskDestinationPath", Path.Combine(allowedDir, "stolen.txt")))),
                    },
                },
            };
            var fsRes = await executor.ExecutePackageAsync(fsPkg, new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(!fsRes.Succeeded && !File.Exists(Path.Combine(allowedDir, "stolen.txt")),
                "P0-05: FileSystemTaskRunner blocks reading outside AllowedFileRoots");

            // 2. ExecuteSqlTaskRunner blocks FileConnection SQL source outside AllowedFileRoots.
            var sqlEscapePkg = new DtsxPackage
            {
                ObjectName = "SqlFileEscapePkg",
                DtsId = "{B0050002-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "SqlConn", CreationName = "OLEDB", ConnectionString = "Data Source=localhost;Initial Catalog=Test;" },
                    new ConnectionManagerDocument { ObjectName = "SqlFile", CreationName = "FILE", ConnectionString = outsideFile },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "RunSqlFromFile",
                        CreationName = "Microsoft.ExecuteSQLTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SqlTaskData",
                                new XAttribute("Connection", "SqlConn"),
                                new XAttribute("SqlStatementSourceType", "FileConnection"),
                                new XAttribute("SqlStatementSource", "SqlFile"))),
                    },
                },
            };
            var sqlEscapeRes = await executor.ExecutePackageAsync(sqlEscapePkg, new SsisExecutionOptions
            {
                AllowedFileRoots = [allowedDir],
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new AuditFakeDbConnection()),
            });
            check(!sqlEscapeRes.Succeeded, "P0-05: ExecuteSqlTaskRunner blocks FileConnection outside AllowedFileRoots");

            // 3. SendMailTaskRunner blocks FileAttachments outside AllowedFileRoots.
            var mailEscapePkg = new DtsxPackage
            {
                ObjectName = "MailAttachEscapePkg",
                DtsId = "{B0050003-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "Smtp1", CreationName = "SMTP", ConnectionString = "SmtpServer=smtp.example.test;" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "SendLeak",
                        CreationName = "Microsoft.SendMailTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SendMailTaskData",
                                new XAttribute("SMTPServer", "Smtp1"),
                                new XAttribute("From", "a@example.test"),
                                new XAttribute("To", "b@example.test"),
                                new XAttribute("Subject", "Leak"),
                                new XAttribute("MessageSource", "hi"),
                                new XAttribute("FileAttachments", outsideFile))),
                    },
                },
            };
            var mailSent = false;
            var mailEscapeRes = await executor.ExecutePackageAsync(mailEscapePkg, new SsisExecutionOptions
            {
                AllowedFileRoots = [allowedDir],
                SendMailTransportOverride = (_, _) => { mailSent = true; return Task.CompletedTask; },
            });
            check(!mailEscapeRes.Succeeded && !mailSent, "P0-05: SendMailTaskRunner blocks FileAttachments outside AllowedFileRoots");

            // 4. ForEachFileEnumerator blocks directory outside AllowedFileRoots.
            var feEscapePkg = new DtsxPackage
            {
                ObjectName = "ForEachEscapePkg",
                DtsId = "{B0050004-0000-0000-0000-000000000001}",
                Variables = { MakeVar("CurFile", 8, "") },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "LoopOutside",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachFileEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ForEachFileEnumeratorProperties",
                                        new XElement("FEFEProperty", new XAttribute("Folder", outsideDir)),
                                        new XElement("FEFEProperty", new XAttribute("FileSpec", "*.*"))))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::CurFile"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                        },
                    },
                },
            };
            var feEscapeRes = await executor.ExecutePackageAsync(feEscapePkg, new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(!feEscapeRes.Succeeded, "P0-05: ForEachFileEnumerator blocks enumerating directory outside AllowedFileRoots");

            // 5. ExecutePackageTaskRunner propagates AllowedFileRoots & security options into child packages!
            var childPkg = new DtsxPackage
            {
                ObjectName = "ChildEscape",
                DtsId = "{B0050005-0000-0000-0000-000000000002}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "ChildFsEscape",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CopyFile"),
                                new XAttribute("TaskSourcePath", outsideFile),
                                new XAttribute("TaskDestinationPath", Path.Combine(allowedDir, "child_stolen.txt")))),
                    },
                },
            };
            var parentPkg = new DtsxPackage
            {
                ObjectName = "ParentPkg",
                DtsId = "{B0050005-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "CallChild",
                        CreationName = "Microsoft.ExecutePackageTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecutePackageTask",
                                new XElement("UseProjectReference", "True"),
                                new XElement("PackageName", "ChildEscape.dtsx"))),
                    },
                },
            };
            var childPropRes = await executor.ExecutePackageAsync(parentPkg, new SsisExecutionOptions
            {
                AllowedFileRoots = [allowedDir],
                ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["ChildEscape.dtsx"] = childPkg },
            });
            check(!childPropRes.Succeeded && !File.Exists(Path.Combine(allowedDir, "child_stolen.txt")),
                "P0-05: ExecutePackageTaskRunner propagates AllowedFileRoots into child packages");

            // 6. RpcModeHandler binds workspaceRoot into AllowedFileRoots/BaseDirectory!
            var rpcPkgXml = DtsxSerializer.Write(fsPkg);
            using var rpc = new RpcModeHandler();
            var rpcCtx = new RpcRequestContext(CancellationToken.None, (_, _, _) => true);
            var rpcResultObj = await rpc.DispatchAsync(
                "ssisHost.exec.run",
                JsonSerializer.SerializeToElement(new
                {
                    trusted = true,
                    runId = "p005-rpc-escape",
                    kind = "package",
                    scope = "package",
                    targetBand = "16.0",
                    workspaceRoot = allowedDir,
                    packageXmlBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(rpcPkgXml)),
                }),
                rpcCtx);
            var rpcResult = (Dictionary<string, object?>)rpcResultObj;
            check(rpcResult["ok"] is false && !File.Exists(Path.Combine(allowedDir, "stolen.txt")),
                "P0-05: RpcModeHandler binds AllowedFileRoots & BaseDirectory from workspaceRoot");
        }
        finally
        {
            try { Directory.Delete(tempBase, recursive: true); } catch { }
        }
    }

    private static async Task CheckP114ControlFlowParityAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // 1. Mixed AND/OR precedence constraints: (A && B) || C
        // Case 1a: A succeeds, B fails, C succeeds -> Target MUST run (via OR group C)!
        DtsxPackage BuildMixedPrecedencePkg(bool bSucceeds, bool cSucceeds) => new()
        {
            ObjectName = "MixedPrecPkg",
            DtsId = "{B1140001-0000-0000-0000-000000000001}",
            Variables = { MakeVar("TargetRan", 11, false) },
            Executables =
            {
                MakeExprTask("A", "1 == 1"),
                MakeExprTask("B", bSucceeds ? "1 == 1" : "1 / 0 == 0"),
                MakeExprTask("C", cSucceeds ? "1 == 1" : "1 / 0 == 0"),
                MakeExprTask("Target", "@[User::TargetRan] = TRUE"),
            },
            PrecedenceConstraints =
            {
                new DtsxPrecedenceConstraint { From = "Package\\A", To = "Package\\Target", Value = 0, LogicalAnd = true },
                new DtsxPrecedenceConstraint { From = "Package\\B", To = "Package\\Target", Value = 0, LogicalAnd = true },
                new DtsxPrecedenceConstraint { From = "Package\\C", To = "Package\\Target", Value = 0, LogicalAnd = false },
            },
        };

        var orPassRes = await executor.ExecutePackageAsync(BuildMixedPrecedencePkg(bSucceeds: false, cSucceeds: true));
        check(Equals(orPassRes.FinalVariables["User::TargetRan"], true),
            "P1-14: Mixed AND/OR precedence runs target when OR branch succeeds even if an AND branch fails");

        var bothFailRes = await executor.ExecutePackageAsync(BuildMixedPrecedencePkg(bSucceeds: false, cSucceeds: false));
        check(Equals(bothFailRes.FinalVariables["User::TargetRan"], false),
            "P1-14: Mixed AND/OR precedence skips target when neither full AND group nor OR branch is satisfied");

        // 2. FailParentOnFailure inside ForLoop aborts remaining iterations immediately!
        var loopPkg = new DtsxPackage
        {
            ObjectName = "ForLoopFailParentPkg",
            DtsId = "{B1140002-0000-0000-0000-000000000001}",
            Variables = { MakeVar("I", 3, 0), MakeVar("Iterations", 3, 0) },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "Loop1",
                    CreationName = "STOCK:FORLOOP",
                    UnknownAttributes =
                    {
                        [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 0",
                        [SsisNamespaces.Dts + "EvalExpression"] = "@[User::I] < 5",
                        [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1",
                    },
                    Executables =
                    {
                        MakeExprTask("CountIter", "@[User::Iterations] = @[User::Iterations] + 1"),
                        new DtsxExecutable
                        {
                            ObjectName = "FailChild",
                            CreationName = "Microsoft.ExpressionTask",
                            UnknownAttributes = { [SsisNamespaces.Dts + "FailParentOnFailure"] = "True" },
                            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                new XElement("ExpressionTask", new XAttribute("Expression", "1 / 0 == 0"))),
                        },
                    },
                    PrecedenceConstraints =
                    {
                        new DtsxPrecedenceConstraint { From = "Package\\Loop1\\CountIter", To = "Package\\Loop1\\FailChild", Value = 0, LogicalAnd = true },
                    },
                },
            },
        };
        var loopRes = await executor.ExecutePackageAsync(loopPkg);
        check(!loopRes.Succeeded && Equals(loopRes.FinalVariables["User::Iterations"], 1),
            $"P1-14: FailParentOnFailure stops ForLoop immediately on iteration 1 (got {loopRes.FinalVariables["User::Iterations"]})");

        // 3. ForceExecutionResult applied post-catch (converts thrown task exception to Success when ForceExecutionResult=0).
        var forceTask = MakeExprTask("ThrowForcedOk", "1 / 0 == 0");
        forceTask.UnknownAttributes[SsisNamespaces.Dts + "ForceExecutionResult"] = "0"; // DTSExecResult.Success
        var forcePkg = new DtsxPackage
        {
            ObjectName = "ForceExecResultPkg",
            DtsId = "{B1140003-0000-0000-0000-000000000001}",
            Executables = { forceTask },
        };
        var forceRes = await executor.ExecutePackageAsync(forcePkg);
        check(forceRes.Succeeded, "P1-14: ForceExecutionResult=Success converts caught task exception into Succeeded");

        // 4. TransactionOption=Required fails closed with clear MSDTC diagnostic (even with ForceExecutionResult=Success!).
        var txContainer = new DtsxExecutable
        {
            ObjectName = "TxSeq",
            CreationName = "STOCK:SEQUENCE",
            Executables = { MakeExprTask("Noop", "1 == 1") },
        };
        txContainer.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Required";
        txContainer.UnknownAttributes[SsisNamespaces.Dts + "ForceExecutionResult"] = "0";
        var txPkg = new DtsxPackage
        {
            ObjectName = "TxRequiredPkg",
            DtsId = "{B1140004-0000-0000-0000-000000000001}",
            Executables = { txContainer },
        };
        var txRes = await executor.ExecutePackageAsync(txPkg);
        check(!txRes.Succeeded && txRes.Events.Any(e => e.Message.Contains("TransactionOption=Required", StringComparison.OrdinalIgnoreCase)),
            "P1-14: TransactionOption=Required fails closed with clear MSDTC diagnostic");
    }

    private static void CheckP123RunnerEventBatcherLoopResetAndTimerSafety(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        using (var batcher = new RunnerEventBatcher("run-p123-runner", (val, _, _) =>
        {
            if (val is Dictionary<string, object?> map) emitted.Add(map);
        }, flushIntervalMs: 0))
        {
            batcher.OnPathRowCount(new PathRowCountItem("p1", "Src -> Dst", "Src", "Dst", 500, Active: false));
            batcher.OnPathRowCount(new PathRowCountItem("p1", "Src -> Dst", "Src", "Dst", 7, Active: true));
            batcher.FlushFinal();
        }
        var rowEvents = emitted.Where(e => (string?)e["type"] == "execution.rowCounts").ToList();
        var update = (Dictionary<string, object?>)((List<object?>)rowEvents.Single()["updates"]!)[0]!;
        check((long?)update["rows"] == 7L,
            $"P1-23: RunnerEventBatcher preserves loop row-count reset to 7 instead of clamping to 500 (got {update["rows"]})");

        var timerThrows = 0;
        using var emitFired = new ManualResetEventSlim(false);
        using (var faultBatcher = new RunnerEventBatcher("run-p123-fault", (_, _, _) =>
        {
            Interlocked.Increment(ref timerThrows);
            emitFired.Set();
            throw new InvalidOperationException("emit fault");
        }, flushIntervalMs: 10))
        {
            faultBatcher.OnNodeState(new ExecutionNodeStateUpdate("n1", null, "Task", "running"));
            check(emitFired.Wait(TimeSpan.FromSeconds(5)), "P1-23: RunnerEventBatcher timer callback fired promptly without Thread.Sleep");
        }
        check(timerThrows >= 1, "P1-23: RunnerEventBatcher timer callback catches emit exceptions safely");
    }

    private static async Task CheckP137WorkspaceTrustAndStreamingScriptsAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-p137-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // 1. TierBScriptTaskRunner fails closed with PluginErrorCodes.UntrustedWorkspace when WorkspaceTrusted=false.
            var taskDll = Path.Combine(tempDir, "UntrustedTask.dll");
            CompileSdkDll(taskDll, "UntrustedTask", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoP137;
                public sealed class SimpleTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context) => ScriptTaskResult.Success;
                }
                """);
            var taskPkg = new DtsxPackage
            {
                ObjectName = "UntrustedTaskPkg",
                DtsId = "{B1370001-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "ST_1",
                        CreationName = "Microsoft.ScriptTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ScriptProject", new XAttribute("Name", "ST_1"))),
                    },
                },
            };
            var untrustedTaskRes = await new SsisEngineExecutor().ExecutePackageAsync(taskPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = false,
                TierBScriptAssemblyResolver = _ => taskDll,
            });
            check(!untrustedTaskRes.Succeeded
                && untrustedTaskRes.Events.Any(e => e.Message.Contains("Untrusted", StringComparison.OrdinalIgnoreCase)),
                "P1-37: TierBScriptTaskRunner rejects execution when WorkspaceTrusted=false");

            // 2. ScriptTransformOperator fails closed when WorkspaceTrusted=false AND streams batches incrementally when trusted!
            var xformDll = Path.Combine(tempDir, "StreamingXform.dll");
            CompileSdkDll(xformDll, "StreamingXform", """
                using Varia.Ssis.ScriptSdk;
                namespace DemoP137Xform;
                public sealed class DoubleIdTransform : VariaTransformComponent<SsisRow>
                {
                    public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)
                    {
                        var v = (int)row["Id"]!;
                        row["Id"] = v * 2;
                    }
                }
                """);

            var csvPath = Path.Combine(tempDir, "stream.csv");
            var sb = new StringBuilder();
            for (var i = 1; i <= 25; i++) sb.Append(CultureInfo.InvariantCulture, $"{i}\r\n");
            await File.WriteAllTextAsync(csvPath, sb.ToString());

            var dfPkg = new DtsxPackage
            {
                ObjectName = "StreamScriptPkg",
                DtsId = "{B1370002-0000-0000-0000-000000000001}",
                Variables = { MakeVar("OutCnt", 3, 0) },
                ConnectionManagers = { MakeFlatFileConn("Src", csvPath, [("Id", "\r\n")]) },
                Executables =
                {
                    MakeDataFlow("DF_Stream", new DtsxDataFlowPipeline
                    {
                        DefaultBufferMaxRows = 5, // 5 batches of 5 rows!
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Sc", RefId = "Sc", ComponentClassId = "Microsoft.ScriptComponent", Name = "StreamXform",
                                Inputs = { new DtsxComponentInput { Id = "Sc.In", RefId = "Sc.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "1", RefId = "Sc.Out", Name = "Out", SynchronousInputId = "Sc.In" } },
                            },
                            MakeRowCount("Cnt", "User::OutCnt"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Sc.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Sc.Out", EndId = "Cnt.In" },
                        },
                    }),
                },
            };

            var untrustedDfRes = await new SsisEngineExecutor().ExecutePackageAsync(dfPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = false,
                TierBScriptComponentAssemblyResolver = _ => xformDll,
            });
            check(!untrustedDfRes.Succeeded
                && untrustedDfRes.Events.Any(e => e.Message.Contains("untrusted workspace", StringComparison.OrdinalIgnoreCase)),
                "P1-37: ScriptComponentHostHelper rejects Tier B Script Component when WorkspaceTrusted=false");

            var trustedDfRes = await new SsisEngineExecutor().ExecutePackageAsync(dfPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptComponentAssemblyResolver = _ => xformDll,
            });
            check(trustedDfRes.Succeeded && Equals(trustedDfRes.FinalVariables["User::OutCnt"], 25),
                "P1-37: Streaming ScriptTransformOperator processes multi-batch input incrementally when WorkspaceTrusted=true");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckP154DataFlowCorrectnessAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-p154-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // 1. FlatFileSourceOperator preserves unquoted commas inside the last delimited column when column delimiter == rowDelim!
            var commaLastCsv = Path.Combine(tempDir, "last_comma.csv");
            await File.WriteAllTextAsync(commaLastCsv, "1,Hello, world, with, commas\r\n2,Second, value\r\n");
            var outCsv = Path.Combine(tempDir, "last_comma_out.csv");

            var ffPkg = new DtsxPackage
            {
                ObjectName = "FlatFileLastCommaPkg",
                DtsId = "{B1540001-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("InFf", commaLastCsv, [("Id", ","), ("Note", "\r\n")]),
                    MakeFlatFileConn("OutFf", outCsv, [("Id", "|"), ("Note", "\r\n")], colDelim: "|"),
                },
                Executables =
                {
                    MakeDataFlow("DF_FF", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "InFf", [MakeCol("Id", "1", "i4"), MakeCol("Note", "2", "wstr", 200)]),
                            new DtsxPipelineComponent
                            {
                                Id = "Dst", RefId = "Dst", ComponentClassId = "Microsoft.FlatFileDestination", Name = "Dst",
                                Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = "OutFf" } },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Dst.In", RefId = "Dst.In", Name = "In",
                                        InputColumns = { MakeCol("Id", "1", "i4"), MakeCol("Note", "2", "wstr", 200) },
                                    },
                                },
                            },
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Dst.In" } },
                    }),
                },
            };
            var ffRes = await new SsisEngineExecutor().ExecutePackageAsync(ffPkg);
            var outLines = File.ReadAllLines(outCsv);
            check(ffRes.Succeeded && outLines.Length == 2 && outLines[0] == "1|Hello, world, with, commas" && outLines[1] == "2|Second, value",
                $"P1-54: FlatFileSourceOperator preserves unquoted commas in last column delimited by rowDelim (got '{string.Join(" / ", outLines)}')");

            // 2. OleDbSourceOperator honors CommandTimeout=0 (infinite), DtsId GUID lookup, and explicit parameter ordinals!
            var observedTimeout = -1;
            var observedParams = new List<(string Name, object? Value)>();
            var srcPkg = new DtsxPackage
            {
                ObjectName = "OleDbSrcParamPkg",
                DtsId = "{B1540002-0000-0000-0000-000000000001}",
                Variables =
                {
                    new DtsxVariable { ObjectName = "MinId", Namespace = "User", DtsId = "{11112222-3333-4444-5555-666677778888}", DataType = 3, Value = "10" },
                    new DtsxVariable { ObjectName = "MaxId", Namespace = "User", DtsId = "{99998888-7777-6666-5555-444433332222}", DataType = 3, Value = "99" },
                    MakeVar("RowCnt", 3, 0),
                },
                ConnectionManagers = { new ConnectionManagerDocument { ObjectName = "Db1", CreationName = "OLEDB", ConnectionString = "Data Source=localhost;Initial Catalog=Test;" } },
                Executables =
                {
                    MakeDataFlow("DF_Src", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            new DtsxPipelineComponent
                            {
                                Id = "OleSrc", RefId = "OleSrc", ComponentClassId = "Microsoft.OLEDBSource", Name = "OleSrc",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "Db1" } },
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "AccessMode", Value = "2" },
                                    new DtsxComponentProperty { Name = "CommandTimeout", Value = "0" },
                                    new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT Id FROM dbo.T WHERE Id >= ? AND Id <= ?" },
                                    // Out-of-order parameter ordinals + GUID DtsId references!
                                    new DtsxComponentProperty { Name = "ParameterMapping", Value = "\"Parameter1:Input\",{99998888-7777-6666-5555-444433332222};\"Parameter0:Input\",{11112222-3333-4444-5555-666677778888};" },
                                },
                                Outputs = { new DtsxComponentOutput { Id = "OleSrc.Out", RefId = "OleSrc.Out", Name = "Out", OutputColumns = { MakeCol("Id", "1", "i4") } } },
                            },
                            MakeRowCount("Cnt", "User::RowCnt"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", StartId = "OleSrc.Out", EndId = "Cnt.In" } },
                    }),
                },
            };
            var oleSrcRes = await new SsisEngineExecutor().ExecutePackageAsync(srcPkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new AuditFakeDbConnection(
                    onReader: cmd =>
                    {
                        observedTimeout = cmd.CommandTimeout;
                        observedParams.Clear();
                        foreach (DbParameter p in cmd.Parameters) observedParams.Add((p.ParameterName, p.Value));
                        return new AuditFakeReader(["Id"], [[42]]);
                    })),
            });
            check(oleSrcRes.Succeeded && observedTimeout == 0,
                $"P1-54: OleDbSourceOperator sets CommandTimeout=0 explicitly for infinite timeout (got {observedTimeout})");
            check(observedParams.Count == 2 && Equals(observedParams[0].Value, 10) && Equals(observedParams[1].Value, 99),
                $"P1-54: OleDbSourceOperator resolves DTSID GUID variables and binds out-of-order Parameter1/Parameter0 ordinals properly");

            // 3. LookupOperator honors ParameterMap AND routes output column conversion failures through ErrorDispositionEngine!
            var lookupCsv = Path.Combine(tempDir, "lookup_in.csv");
            await File.WriteAllTextAsync(lookupCsv, "100,200\r\n");
            var lookupBoundParams = new List<object?>();
            var lookupPkg = new DtsxPackage
            {
                ObjectName = "LookupAuditPkg",
                DtsId = "{B1540003-0000-0000-0000-000000000001}",
                Variables = { MakeVar("MatchedCnt", 3, 0), MakeVar("ErrCnt", 3, 0) },
                ConnectionManagers =
                {
                    MakeFlatFileConn("InFf", lookupCsv, [("A", ","), ("B", "\r\n")]),
                    new ConnectionManagerDocument { ObjectName = "RefDb", CreationName = "OLEDB", ConnectionString = "Data Source=localhost;Initial Catalog=Ref;" },
                },
                Executables =
                {
                    MakeDataFlow("DF_Lookup", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "InFf", [MakeCol("A", "10", "i4"), MakeCol("B", "20", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "Lkp", RefId = "Lkp", ComponentClassId = "Microsoft.Lookup", Name = "Lkp",
                                Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "RefDb" } },
                                Properties =
                                {
                                    new DtsxComponentProperty { Name = "CacheType", Value = "2" }, // NoCache
                                    new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT K1, K2, BadInt FROM dbo.Ref" },
                                    new DtsxComponentProperty { Name = "SqlCommandParam", Value = "SELECT K1, K2, BadInt FROM dbo.Ref WHERE K2 = ? AND K1 = ?" },
                                    // Reversed ParameterMap: first ? binds to lineage #20 (B=200), second ? binds to #10 (A=100)!
                                    new DtsxComponentProperty { Name = "ParameterMap", Value = "#20;#10;" },
                                },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Lkp.In", RefId = "Lkp.In", Name = "In",
                                        ErrorRowDisposition = "RD_RedirectRow",
                                        InputColumns =
                                        {
                                            MakeColWithProp("A", "10", "i4", "JoinToReferenceColumn", "K1"),
                                            MakeColWithProp("B", "20", "i4", "JoinToReferenceColumn", "K2"),
                                        },
                                    },
                                },
                                Outputs =
                                {
                                    new DtsxComponentOutput
                                    {
                                        Id = "Lkp.Match", RefId = "Lkp.Match", Name = "Lookup Match Output", SynchronousInputId = "Lkp.In",
                                        OutputColumns = { MakeColWithProp("OutNum", "30", "i4", "CopyFromReferenceColumn", "BadInt", errDisp: "RD_RedirectRow") },
                                    },
                                    new DtsxComponentOutput { Id = "Lkp.Err", RefId = "Lkp.Err", Name = "Lookup Error Output", IsErrorOut = true },
                                },
                            },
                            MakeRowCount("CntMatch", "User::MatchedCnt"),
                            MakeRowCount("CntErr", "User::ErrCnt"),
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "Lkp.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "Lkp.Match", EndId = "CntMatch.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "Lkp.Err", EndId = "CntErr.In" },
                        },
                    }),
                },
            };
            var lkpRes = await new SsisEngineExecutor().ExecutePackageAsync(lookupPkg, new SsisExecutionOptions
            {
                DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new AuditFakeDbConnection(
                    onReader: cmd =>
                    {
                        lookupBoundParams.Clear();
                        foreach (DbParameter p in cmd.Parameters) lookupBoundParams.Add(p.Value);
                        return new AuditFakeReader(["K1", "K2", "BadInt"], [[100, 200, "not-an-integer"]]);
                    })),
            });
            check(lkpRes.Succeeded
                && lookupBoundParams.Count == 2 && Equals(lookupBoundParams[0], 200) && Equals(lookupBoundParams[1], 100),
                "P1-54: LookupOperator honors ParameterMap (#20;#10;) parameter binding order");
            check(Equals(lkpRes.FinalVariables["User::MatchedCnt"], 0) && Equals(lkpRes.FinalVariables["User::ErrCnt"], 1),
                $"P1-54: LookupOperator routes output reference conversion failure through ErrorDispositionEngine (matched={lkpRes.FinalVariables["User::MatchedCnt"]}, err={lkpRes.FinalVariables["User::ErrCnt"]})");

            // 4. OleDbDestinationOperator BuildBulkCopyConfig preserves CommandTimeout=0 and atomic BatchSize=0 for FastLoadMaxInsertCommitSize=0.
            var destComp = new DtsxPipelineComponent
            {
                Id = "Dst", RefId = "Dst", ComponentClassId = "Microsoft.OLEDBDestination", Name = "FastDst",
                Properties =
                {
                    new DtsxComponentProperty { Name = "AccessMode", Value = "3" },
                    new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[T]" },
                    new DtsxComponentProperty { Name = "FastLoadMaxInsertCommitSize", Value = "0" },
                    new DtsxComponentProperty { Name = "CommandTimeout", Value = "0" },
                },
            };
            var dummyPkg = new DtsxPackage { ObjectName = "D", DtsId = "{B1540004-0000-0000-0000-000000000001}" };
            var dummyState = new SsisExecutionRuntimeState(dummyPkg, new SsisExecutionOptions(), new SsisExecutionTelemetryCollector(), new SsisEngineConnectionManager([]), "{0}");
            var dummyOpCtx = new PipelineOperatorContext
            {
                Component = destComp,
                TaskContext = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", dummyState.RootScope, new Dictionary<string, SsisValue>(), dummyState, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask),
                Pipeline = new DtsxDataFlowPipeline(),
                SpillStore = new EncryptedSpillStore(),
                DefaultBufferMaxRows = 10_000,
                DefaultBufferSize = 10 * 1024 * 1024,
                SpillMemoryBudgetBytes = 16 * 1024 * 1024,
                Inputs = [],
                Outputs = [],
                OutputSchemasByKey = new Dictionary<string, PipelineSchema>(),
            };
            var bulkCfg = OleDbDestinationOperator.BuildBulkCopyConfig(dummyOpCtx, new PipelineSchema([new PipelineColumnDef(0, "Id", "1", 1, ExprSsisDataType.I4)]));
            check(bulkCfg.BulkCopyTimeout == 0 && bulkCfg.BatchSize == 0,
                $"P1-54: OleDbDestinationOperator preserves BulkCopyTimeout=0 and atomic BatchSize=0 when FastLoadMaxInsertCommitSize=0 (timeout={bulkCfg.BulkCopyTimeout}, batchSize={bulkCfg.BatchSize})");
            dummyOpCtx.SpillStore.Dispose();
            await dummyState.DisposeAsync();
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckP155ParameterOverrideSecurityAsync(Action<bool, string> check)
    {
        var pkg = new DtsxPackage
        {
            ObjectName = "ParamOverridePkg",
            DtsId = "{B1550001-0000-0000-0000-000000000001}",
            // DtsxPackageParameter.DataType uses System.TypeCode (18 == TypeCode.String)
            PackageParameters = { new DtsxPackageParameter { ObjectName = "AllowedParam", DataType = 18, Value = "orig" } },
            Variables =
            {
                new DtsxVariable { ObjectName = "ReadOnlyVar", Namespace = "User", DataType = 8, Value = "ro", ReadOnly = true },
                new DtsxVariable { ObjectName = "ExprVar", Namespace = "User", DataType = 8, Value = "", EvaluateAsExpression = true, Expression = "\"computed\"" },
                new DtsxVariable { ObjectName = "WritableVar", Namespace = "User", DataType = 8, Value = "orig" },
            },
            Executables = { MakeExprTask("Noop", "1 == 1") },
        };

        await using var state = new SsisExecutionRuntimeState(
            pkg,
            new SsisExecutionOptions
            {
                ParameterOverrides = new Dictionary<string, object?>
                {
                    ["$Package::AllowedParam"] = "updated",
                    ["System::PackageName"] = "Hijacked",
                    ["@[System::MachineName]"] = "SPOOFED",
                    ["PackageName"] = "BareHijack",
                    ["User::ReadOnlyVar"] = "tampered",
                    ["User::ExprVar"] = "tampered",
                    ["User::WritableVar"] = "tampered",
                },
            },
            new SsisExecutionTelemetryCollector(),
            new SsisEngineConnectionManager([], []),
            Guid.NewGuid().ToString("B"));

        check(Equals(state.GetVariableValue(state.RootScope, "$Package::AllowedParam"), "updated"),
            "P1-55: Valid $Package:: parameter override succeeds");
        check(Equals(state.GetVariableValue(state.RootScope, "System::PackageName"), "ParamOverridePkg"),
            "P1-55: ApplyParameterOverrides refuses System::PackageName and bare PackageName overrides");
        check(!Equals(state.GetVariableValue(state.RootScope, "System::MachineName"), "SPOOFED"),
            "P1-55: ApplyParameterOverrides refuses @[System::MachineName] override");
        check(Equals(state.GetVariableValue(state.RootScope, "User::ReadOnlyVar"), "ro"),
            "P1-55: ApplyParameterOverrides refuses ReadOnly User:: variables");
        check(Equals(state.GetVariableValue(state.RootScope, "User::ExprVar"), "computed"),
            "P1-55: ApplyParameterOverrides refuses EvaluateAsExpression variables");
        check(Equals(state.GetVariableValue(state.RootScope, "User::WritableVar"), "orig"),
            "P1-55: ApplyParameterOverrides refuses non-parameter User:: namespace overrides");

        // Unencrypted .ispac (DontSaveSensitive / ServerStorage) executes cleanly with null/empty password,
        // while encrypted .ispac entries (<EncryptedData> / Salt / IV / UserKey) still fail closed!
        var manifestXml = """
            <?xml version="1.0"?>
            <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Properties>
                <SSIS:Property SSIS:Name="ProtectionLevel">DontSaveSensitive</SSIS:Property>
              </SSIS:Properties>
            </SSIS:Project>
            """;
        var plainPkgXml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
                            DTS:ObjectName="UnencIspacPkg"
                            DTS:DTSID="{C1550001-0000-0000-0000-000000000001}"
                            DTS:ProtectionLevel="0">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="OutVal" DTS:DTSID="{C1550001-0000-0000-0000-000000000002}">
                  <DTS:VariableValue DTS:DataType="3">0</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:Executables>
                <DTS:Executable DTS:ObjectName="SetVal" DTS:CreationName="Microsoft.ExpressionTask" DTS:DTSID="{C1550001-0000-0000-0000-000000000003}">
                  <DTS:ObjectData>
                    <ExpressionTask Expression="@[User::OutVal] = 42" />
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        static byte[] BuildTestIspac(string manifest, string pkgName, string pkgXml)
        {
            using var ms = new MemoryStream();
            using (var zip = new System.IO.Compression.ZipArchive(ms, System.IO.Compression.ZipArchiveMode.Create, leaveOpen: true))
            {
                void AddEntry(string name, string text)
                {
                    var entry = zip.CreateEntry(name);
                    using var w = new StreamWriter(entry.Open(), new UTF8Encoding(false));
                    w.Write(text);
                }
                AddEntry("@Project.manifest", manifest);
                AddEntry(pkgName, pkgXml);
            }
            return ms.ToArray();
        }

        var unencIspac = BuildTestIspac(manifestXml, "CrossPlatformDemo.dtsx", plainPkgXml);
        using (var msNull = new MemoryStream(unencIspac, writable: false))
        {
            var execRes = await new SsisEngineExecutor().ExecuteIspacAsync(msNull, "CrossPlatformDemo.dtsx", new SsisExecutionOptions { PackagePassword = null });
            check(execRes.Succeeded && Equals(execRes.FinalVariables["User::OutVal"], 42),
                "Unencrypted .ispac executes cleanly with null PackagePassword via SsisEngineExecutor.ExecuteIspacAsync");
        }

        // Encrypted .ispac with empty password MUST fail closed!
        var encPkgXml = """
            <?xml version="1.0"?>
            <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"
                           xmlns:SSIS="www.microsoft.com/SqlServer/SSIS"
                           SSIS:Salt="AAAA" SSIS:IV="BBBB">
              <CipherData><CipherValue>CCCC</CipherValue></CipherData>
            </EncryptedData>
            """;
        var encIspac = BuildTestIspac(manifestXml, "Secret.dtsx", encPkgXml);
        var encBlocked = false;
        try
        {
            using var msEnc = new MemoryStream(encIspac, writable: false);
            _ = SsisEngineExecutor.DecryptOrReadIspac(msEnc, null);
        }
        catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.UnsupportedProtectionLevel)
        {
            encBlocked = true;
        }
        check(encBlocked, "Encrypted .ispac (<EncryptedData>/Salt/IV) fails closed when password is null/empty");

        // UserKey .ispac with empty password MUST fail closed!
        var userKeyManifest = manifestXml.Replace("DontSaveSensitive", "EncryptSensitiveWithUserKey", StringComparison.Ordinal);
        var ukIspac = BuildTestIspac(userKeyManifest, "CrossPlatformDemo.dtsx", plainPkgXml);
        var ukBlocked = false;
        try
        {
            using var msUk = new MemoryStream(ukIspac, writable: false);
            _ = SsisEngineExecutor.DecryptOrReadIspac(msUk, string.Empty);
        }
        catch (SsisEngineException ex) when (ex.Code == SsisEngineErrorCodes.UnsupportedProtectionLevel)
        {
            ukBlocked = true;
        }
        check(ukBlocked, "DPAPI UserKey .ispac fails closed when password is null/empty");
    }

    private static async Task CheckP218AndP228CancellationAndLineageIdsAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-p218-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // P2-18: Cancelled Data Flow detaches viewers and NEVER emits "completed"!
            var csv = Path.Combine(tempDir, "cancel.csv");
            await File.WriteAllTextAsync(csv, "1\r\n2\r\n3\r\n");

            var viewerEvents = new ConcurrentQueue<IReadOnlyDictionary<string, object?>>();
            var pausedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var sink = new DelegateTelemetrySink(env =>
            {
                viewerEvents.Enqueue(env.Payload);
                if (string.Equals(env.Payload.TryGetValue("type", out var t) ? t?.ToString() : null, "execution.viewerStatus", StringComparison.Ordinal)
                    && string.Equals(env.Payload.TryGetValue("state", out var st) ? st?.ToString() : null, "paused", StringComparison.OrdinalIgnoreCase))
                {
                    pausedTcs.TrySetResult();
                }
            });
            using var cts = new CancellationTokenSource();

            var pkg = new DtsxPackage
            {
                ObjectName = "CancelViewerPkg",
                DtsId = "{B2180001-0000-0000-0000-000000000001}",
                Variables = { MakeVar("Cnt", 3, 0) },
                ConnectionManagers = { MakeFlatFileConn("Src", csv, [("Id", "\r\n")]) },
                Executables =
                {
                    MakeDataFlow("DF_Cancel", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            MakeRowCount("Rc", "User::Cnt"),
                        },
                        Paths = { new DtsxPipelinePath { Id = "p1", RefId = "p1", Name = "Src -> Rc", StartId = "Src.Out", EndId = "Rc.In" } },
                    }),
                },
            };

            // Start viewer paused, wait deterministically for paused status, then cancel -> viewer MUST NOT emit "completed"!
            var runTask = new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                TelemetrySink = sink,
                DataViewerSpecs = [new DataViewerTapSpec("v-cancel", "DF_Cancel", "p1", "Src -> Rc", StartPaused: true)],
            }, cts.Token);

            await pausedTcs.Task.WaitAsync(TimeSpan.FromSeconds(5));
            cts.Cancel();
            var cancelRes = await runTask;
            var statuses = viewerEvents
                .Where(e => (string?)e["type"] == "execution.viewerStatus")
                .Select(e => (string?)e["state"])
                .ToList();
            check(cancelRes.Status == SsisExecutionStatus.Cancelled && !statuses.Contains("completed", StringComparer.OrdinalIgnoreCase),
                $"P2-18: Cancelled Data Flow never emits viewerStatus='completed' (statuses=[{string.Join(",", statuses)}])");

            // P2-28: Two chained synchronous transforms adding columns WITHOUT explicit lineageId receive distinct monotonic synthetic LineageIds!
            var chainCsv = Path.Combine(tempDir, "chain.csv");
            await File.WriteAllTextAsync(chainCsv, "5\r\n");
            var chainOut = Path.Combine(tempDir, "chain_out.csv");

            var dc1Col = MakeColWithProp("PlusOne", string.Empty, "i4", "Expression", "[Id] + 1");
            var dc2Col = MakeColWithProp("PlusTwo", string.Empty, "i4", "Expression", "[PlusOne] + 1");

            var chainPkg = new DtsxPackage
            {
                ObjectName = "ChainedLineagePkg",
                DtsId = "{B2280001-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    MakeFlatFileConn("Src", chainCsv, [("Id", "\r\n")]),
                    MakeFlatFileConn("Dst", chainOut, [("Id", ","), ("PlusOne", ","), ("PlusTwo", "\r\n")]),
                },
                Executables =
                {
                    MakeDataFlow("DF_Chain", new DtsxDataFlowPipeline
                    {
                        Components =
                        {
                            MakeFlatFileSource("Src", "Src", [MakeCol("Id", "1", "i4")]),
                            new DtsxPipelineComponent
                            {
                                Id = "DC1", RefId = "DC1", ComponentClassId = "Microsoft.DerivedColumn", Name = "DC1",
                                Inputs = { new DtsxComponentInput { Id = "DC1.In", RefId = "DC1.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "DC1.Out", RefId = "DC1.Out", Name = "Out", SynchronousInputId = "DC1.In", OutputColumns = { dc1Col } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "DC2", RefId = "DC2", ComponentClassId = "Microsoft.DerivedColumn", Name = "DC2",
                                Inputs = { new DtsxComponentInput { Id = "DC2.In", RefId = "DC2.In", Name = "In" } },
                                Outputs = { new DtsxComponentOutput { Id = "DC2.Out", RefId = "DC2.Out", Name = "Out", SynchronousInputId = "DC2.In", OutputColumns = { dc2Col } } },
                            },
                            new DtsxPipelineComponent
                            {
                                Id = "Dst", RefId = "Dst", ComponentClassId = "Microsoft.FlatFileDestination", Name = "Dst",
                                Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = "Dst" } },
                                Inputs =
                                {
                                    new DtsxComponentInput
                                    {
                                        Id = "Dst.In", RefId = "Dst.In", Name = "In",
                                        InputColumns =
                                        {
                                            new DtsxPipelineColumn { Name = "Id", DataType = "i4" },
                                            new DtsxPipelineColumn { Name = "PlusOne", DataType = "i4" },
                                            new DtsxPipelineColumn { Name = "PlusTwo", DataType = "i4" },
                                        },
                                    },
                                },
                            },
                        },
                        Paths =
                        {
                            new DtsxPipelinePath { Id = "p1", StartId = "Src.Out", EndId = "DC1.In" },
                            new DtsxPipelinePath { Id = "p2", StartId = "DC1.Out", EndId = "DC2.In" },
                            new DtsxPipelinePath { Id = "p3", StartId = "DC2.Out", EndId = "Dst.In" },
                        },
                    }),
                },
            };

            var chainRes = await new SsisEngineExecutor().ExecutePackageAsync(chainPkg);
            var chainText = File.Exists(chainOut) ? (await File.ReadAllTextAsync(chainOut)).Trim() : string.Empty;
            check(chainRes.Succeeded && chainText == "5,6,7",
                $"P2-28: Chained synchronous transforms without explicit XML lineageIds avoid synthetic lineageId collisions (got '{chainText}')");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckP224CanonicalHashAndAggregateNoSpillAsync(Action<bool, string> check)
    {
        // 1. GetCanonicalHashCode: 10,000 distinct Int64 values near 2^60 produce 10,000 unique hashes + cross-type equality preserved!
        var hashes = new HashSet<int>();
        var baseVal = 1L << 60;
        for (var i = 0; i < 10_000; i++)
        {
            hashes.Add(Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(baseVal + i));
        }
        check(hashes.Count == 10_000,
            $"P2-24: GetCanonicalHashCode avoids 53-bit double truncation on Int64 near 2^60 ({hashes.Count}/10000 unique)");

        var hInt = Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(42);
        var hLong = Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(42L);
        var hDec = Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(42.00m);
        var hSqlDec = Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(new SqlDecimal(42.000m));
        var hDbl = Varia.Ssis.Engine.DataFlow.Transforms.PipelineValueComparer.GetCanonicalHashCode(42.0d);
        check(hInt == hLong && hLong == hDec && hDec == hSqlDec && hSqlDec == hDbl,
            "P2-24: GetCanonicalHashCode preserves cross-numeric equality across int/long/decimal/SqlDecimal/double");

        // 2. AggregateOperator: low-cardinality 10k rows / 5 groups under 64 KiB budget spills 0 bytes, AND
        //    high-cardinality spill with Count/CountAll/CountDistinct/Sum/Avg/Min/Max yields exact results!
        var schema = new PipelineSchema([
            new PipelineColumnDef(0, "Grp", "1", 1, ExprSsisDataType.I4),
            new PipelineColumnDef(1, "Val", "2", 2, ExprSsisDataType.I4),
        ]);
        var outSchema = new PipelineSchema([
            new PipelineColumnDef(0, "Grp", "10", 10, ExprSsisDataType.I4),
            new PipelineColumnDef(1, "SumVal", "11", 11, ExprSsisDataType.I8),
            new PipelineColumnDef(2, "DistVal", "12", 12, ExprSsisDataType.I8),
            new PipelineColumnDef(3, "AvgVal", "13", 13, ExprSsisDataType.R8),
        ]);
        var aggComp = new DtsxPipelineComponent
        {
            Id = "Agg", RefId = "Agg", ComponentClassId = "Microsoft.Aggregate", Name = "Agg",
            Outputs =
            {
                new DtsxComponentOutput
                {
                    Id = "Agg.Out", RefId = "Agg.Out", Name = "Out",
                    OutputColumns =
                    {
                        MakeAggCol("Grp", "10", "i4", "0", "1"),
                        MakeAggCol("SumVal", "11", "i8", "4", "2"),
                        MakeAggCol("DistVal", "12", "i8", "3", "2"),
                        MakeAggCol("AvgVal", "13", "r8", "5", "2"),
                    },
                },
            },
        };

        var (lowSpillBytes, lowRows) = await RunAggregateDirectAsync(aggComp, schema, outSchema, totalRows: 10_000, groupMod: 5, memBudget: 64 * 1024);
        check(lowSpillBytes == 0 && lowRows.Count == 5,
            $"P2-24: Low-cardinality Aggregate (10k rows / 5 groups / 64 KiB budget) spills 0 bytes (spilled={lowSpillBytes}, groups={lowRows.Count})");

        var (highSpillBytes, highRows) = await RunAggregateDirectAsync(aggComp, schema, outSchema, totalRows: 2_000, groupMod: 200, memBudget: 4_096);
        var grp0 = highRows.Single(r => r.Grp == 0);
        // Grp 0 gets rows r=0,200,400,...,1800 -> 10 rows with Val = (r % 7) -> let's verify exact sum/distinct/avg!
        long expectedSum = 0;
        var expectedDist = new HashSet<int>();
        for (var r = 0; r < 2_000; r += 200) { var v = r % 7; expectedSum += v; expectedDist.Add(v); }
        check(highSpillBytes > 0 && highRows.Count == 200 && grp0.Sum == expectedSum && grp0.Distinct == expectedDist.Count && Math.Abs(grp0.Avg - (expectedSum / 10.0)) < 1e-9,
            $"P2-24: High-cardinality Aggregate partial-state spill preserves exact Sum/CountDistinct/Avg (spilled={highSpillBytes}, groups={highRows.Count})");
    }

    private static async Task<(long SpilledBytes, List<(int Grp, long Sum, long Distinct, double Avg)> Rows)> RunAggregateDirectAsync(
        DtsxPipelineComponent aggComp,
        PipelineSchema inSchema,
        PipelineSchema outSchema,
        int totalRows,
        int groupMod,
        long memBudget)
    {
        var telemetry = new SsisExecutionTelemetryCollector();
        var dummyPkg = new DtsxPackage { ObjectName = "Agg", DtsId = "{0}" };
        await using var state = new SsisExecutionRuntimeState(dummyPkg, new SsisExecutionOptions(), telemetry, new SsisEngineConnectionManager([]), "{0}");
        using var spillStore = new EncryptedSpillStore();
        var inCh = new PipelineChannel("p1", "In", "S", "Agg", inSchema, telemetry, unbounded: true);
        var outCh = new PipelineChannel("p2", "Out", "Agg", "D", outSchema, telemetry, unbounded: true);

        var written = 0;
        while (written < totalRows)
        {
            var n = Math.Min(1000, totalRows - written);
            var b = new PipelineBatch(inSchema, n);
            for (var i = 0; i < n; i++)
            {
                var r = b.AllocateRow();
                var idx = written + i;
                b.Columns[0].SetInt32(r, idx % groupMod);
                b.Columns[1].SetInt32(r, idx % 7);
                b.CommitRowEstimatedBytes(r);
            }
            written += n;
            b.EndOfRowset = written >= totalRows;
            await inCh.WriteBatchAsync(b, CancellationToken.None);
        }
        inCh.Complete();

        var ctx = new PipelineOperatorContext
        {
            Component = aggComp,
            TaskContext = new SsisTaskExecutionContext(new DtsxExecutable { ObjectName = "DF", CreationName = "Microsoft.Pipeline" }, "DF", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask),
            Pipeline = new DtsxDataFlowPipeline(),
            SpillStore = spillStore,
            DefaultBufferMaxRows = 1000,
            DefaultBufferSize = 1024 * 1024,
            SpillMemoryBudgetBytes = memBudget,
            Inputs = [new ConnectedInput(new DtsxComponentInput { Id = "In" }, inCh)],
            Outputs = [new ConnectedOutput(aggComp.Outputs[0], outCh)],
            OutputSchemasByKey = new Dictionary<string, PipelineSchema> { [PipelineOperatorContext.ResolveOutputKey(aggComp.Outputs[0])] = outSchema },
        };

        var op = new Varia.Ssis.Engine.DataFlow.Transforms.AggregateOperator();
        await op.ExecuteAsync(ctx, CancellationToken.None);
        outCh.Complete();

        var rows = new List<(int, long, long, double)>();
        await foreach (var ob in outCh.Reader.ReadAllAsync())
        {
            for (var r = 0; r < ob.RowCount; r++)
            {
                rows.Add((ob.Columns[0].GetInt32(r), ob.Columns[1].GetInt64(r), ob.Columns[2].GetInt64(r), ob.Columns[3].GetDouble(r)));
            }
        }
        return (spillStore.Quota.UsedBytes, rows);
    }

    private static void CheckP226SinglePassTsqlParameterRewriter(Action<bool, string> check)
    {
        // Preserves single quotes, Unicode strings, escaped quotes, brackets, double-quotes, line comments, nested block comments, and unterminated strings.
        var sql = "SELECT 'a?b', N'c''?d', [Col?], \"Col?\" /* outer /* nested ? */ still ? */ -- line ?\nFROM dbo.T WHERE A = ? AND B = ? -- tail ?";
        var res = TsqlParameterRewriter.RewritePositionalParameters(sql);
        check(res.ParameterCount == 2
            && res.RewrittenSql.Contains("'a?b'", StringComparison.Ordinal)
            && res.RewrittenSql.Contains("N'c''?d'", StringComparison.Ordinal)
            && res.RewrittenSql.Contains("[Col?]", StringComparison.Ordinal)
            && res.RewrittenSql.Contains("/* outer /* nested ? */ still ? */", StringComparison.Ordinal)
            && res.RewrittenSql.Contains("WHERE A = @__varia_p0 AND B = @__varia_p1", StringComparison.Ordinal),
            $"P2-26: Single-pass TsqlParameterRewriter preserves protected literals & nested block comments verbatim");

        var unterminated = TsqlParameterRewriter.RewritePositionalParameters("SELECT ? , 'unterminated ? literal");
        check(unterminated.ParameterCount == 1 && unterminated.RewrittenSql.EndsWith("'unterminated ? literal", StringComparison.Ordinal),
            "P2-26: Single-pass TsqlParameterRewriter preserves unterminated string literal verbatim");

        var execNorm = TsqlParameterRewriter.RewritePositionalParameters("? = EXEC dbo.MyProc ?, ?");
        check(execNorm.ParameterCount == 3 && execNorm.RewrittenSql == "EXEC @__varia_p0 = dbo.MyProc @__varia_p1, @__varia_p2",
            $"P2-26: Normalizes '? = EXEC' syntax cleanly (got '{execNorm.RewrittenSql}')");

        var odbcNorm = TsqlParameterRewriter.RewritePositionalParameters("{ ? = CALL dbo.MyProc(?, ?) }");
        check(odbcNorm.ParameterCount == 3 && odbcNorm.RewrittenSql == "EXEC @__varia_p0 = dbo.MyProc @__varia_p1, @__varia_p2",
            $"P2-26: Normalizes ODBC '{{ ? = CALL ... }}' syntax cleanly (got '{odbcNorm.RewrittenSql}')");

        // Regression: do NOT corrupt identifiers starting with EXEC/EXECUTE like EXEC_Helper or EXEC1!
        var execIdent = TsqlParameterRewriter.RewritePositionalParameters("? = EXEC_Helper(1)");
        check(execIdent.ParameterCount == 1 && execIdent.RewrittenSql == "@__varia_p0 = EXEC_Helper(1)",
            $"P2-26: Does not corrupt '? = EXEC_Helper(1)' (got '{execIdent.RewrittenSql}')");
        var execDigit = TsqlParameterRewriter.RewritePositionalParameters("? = EXEC1");
        check(execDigit.ParameterCount == 1 && execDigit.RewrittenSql == "@__varia_p0 = EXEC1",
            $"P2-26: Does not corrupt '? = EXEC1' (got '{execDigit.RewrittenSql}')");
    }

    private static async Task CheckP234NativeFtpClientAndSecurityAsync(Action<bool, string> check)
    {
        var tempBase = Path.Combine(Path.GetTempPath(), "varia-p234-" + Guid.NewGuid().ToString("N"));
        var allowedDir = Path.Combine(tempBase, "allowed");
        var outsideDir = Path.Combine(tempBase, "outside");
        Directory.CreateDirectory(allowedDir);
        Directory.CreateDirectory(outsideDir);

        await using var fakeServer = new LoopbackFakeFtpServer();
        fakeServer.Start();

        try
        {
            var executor = new SsisEngineExecutor();
            var uploadSrc = Path.Combine(allowedDir, "upload.txt");
            await File.WriteAllTextAsync(uploadSrc, "HELLO_NATIVE_FTP_2026");

            DtsxPackage BuildFtpPkg(string op, string? local, string? remote, bool overwrite = true) => new()
            {
                ObjectName = "FtpTestPkg",
                DtsId = "{B2340001-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument
                    {
                        ObjectName = "FtpConn",
                        CreationName = "FTP",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FtpConnection",
                                new XAttribute("ServerName", "127.0.0.1"),
                                new XAttribute("ServerPort", fakeServer.Port.ToString(CultureInfo.InvariantCulture)),
                                new XAttribute("ServerUserName", "testuser"),
                                new XAttribute("ServerPassword", "s3cr3t-ftp-pass"),
                                new XAttribute("Timeout", "10"))),
                    },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "FtpOp",
                        CreationName = "Microsoft.FtpTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FtpData",
                                new XAttribute("ConnectionName", "FtpConn"),
                                new XAttribute("Operation", op),
                                local is not null ? new XAttribute("LocalPath", local) : null,
                                remote is not null ? new XAttribute("RemotePath", remote) : null,
                                new XAttribute("OverwriteDestination", overwrite ? "True" : "False"))),
                    },
                },
            };

            // 1. Send (with fake server advertising a malicious PASV IP 169.254.169.254 -> client MUST connect to 127.0.0.1!)
            fakeServer.AdvertiseBogusPasvIp = true;
            var sendRes = await executor.ExecutePackageAsync(
                BuildFtpPkg("Send", uploadSrc, "/incoming/upload.txt"),
                new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(sendRes.Succeeded
                && fakeServer.Files.TryGetValue("/incoming/upload.txt", out var uploadedBytes)
                && Encoding.UTF8.GetString(uploadedBytes) == "HELLO_NATIVE_FTP_2026",
                $"P2-34: Native FTP Send uploads file over loopback while defeating rogue PASV IP bounce (succeeded={sendRes.Succeeded}, files={string.Join(",", fakeServer.Files.Keys)}, errs={string.Join(" | ", sendRes.Events.Where(e => e.Level == "error").Select(e => e.Message))})");

            // 2. Receive into allowedDir
            var downloadDest = Path.Combine(allowedDir, "downloaded.txt");
            var recvRes = await executor.ExecutePackageAsync(
                BuildFtpPkg("Receive", downloadDest, "/incoming/upload.txt"),
                new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(recvRes.Succeeded && await File.ReadAllTextAsync(downloadDest) == "HELLO_NATIVE_FTP_2026",
                "P2-34: Native FTP Receive downloads file accurately into AllowedFileRoots");

            // 3. CreateRemoteDirectory, DeleteRemote, RemoveRemoteDirectory
            var mkdRes = await executor.ExecutePackageAsync(BuildFtpPkg("CreateRemoteDirectory", null, "/incoming/sub"));
            var delRes = await executor.ExecutePackageAsync(BuildFtpPkg("DeleteRemote", null, "/incoming/upload.txt"));
            var rmdRes = await executor.ExecutePackageAsync(BuildFtpPkg("RemoveRemoteDirectory", null, "/incoming/sub"));
            check(mkdRes.Succeeded && delRes.Succeeded && rmdRes.Succeeded && !fakeServer.Files.ContainsKey("/incoming/upload.txt"),
                "P2-34: Native FTP supports CreateRemoteDirectory, DeleteRemote, and RemoveRemoteDirectory");

            // 4. Local operations + AllowedFileRoots enforcement
            var outsideDest = Path.Combine(outsideDir, "escaped.txt");
            var escapeRes = await executor.ExecutePackageAsync(
                BuildFtpPkg("CreateLocalDirectory", outsideDest, null),
                new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(!escapeRes.Succeeded && !Directory.Exists(outsideDest),
                "P2-34: Native FTP enforces AllowedFileRoots on local operations");

            // 5. CR/LF FTP command injection blocked!
            var injRes = await executor.ExecutePackageAsync(
                BuildFtpPkg("DeleteRemote", null, "/a.txt\r\nDELE /victim.txt"));
            check(!injRes.Succeeded, "P2-34: Native FTP blocks CR/LF command injection in RemotePath");

            // 6. RETR 550 (missing remote file) MUST NOT create a 0-byte local file!
            var missingDest = Path.Combine(allowedDir, "should-not-exist.txt");
            var missingRes = await executor.ExecutePackageAsync(
                BuildFtpPkg("Receive", missingDest, "/incoming/does-not-exist.txt"),
                new SsisExecutionOptions { AllowedFileRoots = [allowedDir] });
            check(!missingRes.Succeeded && !File.Exists(missingDest),
                "P2-34: Failed FTP Receive (550 File not found) leaves no 0-byte local file behind");

            // 7. Overlong non-terminated banner fails fast at MaxReplyLineChars without OOM or waiting for timeout!
            fakeServer.SendOverlongNonTerminatedBanner = true;
            try
            {
                var swOverlong = System.Diagnostics.Stopwatch.StartNew();
                var overlongRes = await executor.ExecutePackageAsync(
                    BuildFtpPkg("DeleteRemote", null, "/anything.txt"));
                swOverlong.Stop();
                check(!overlongRes.Succeeded && swOverlong.Elapsed < TimeSpan.FromSeconds(5)
                    && overlongRes.Events.Any(e => e.Message.Contains("maximum length", StringComparison.OrdinalIgnoreCase)),
                    $"P2-34: Bounded control-channel reader fails fast on overlong non-terminated banner ({swOverlong.ElapsedMilliseconds} ms)");
            }
            finally
            {
                fakeServer.SendOverlongNonTerminatedBanner = false;
            }

            // 8. IPv6 literal parsing in ParseFtpSettings (bare "::1", bracketed "[::1]:2121", "[2001:db8::1]", URI "ftp://[::1]:2121").
            var bareV6 = FtpTaskRunner.ParseFtpSettings(new ResolvedSsisConnection("v6", "", "", SsisEngineConnectionKind.Ftp, "::1", false, null, false, null));
            var bracketV6Port = FtpTaskRunner.ParseFtpSettings(new ResolvedSsisConnection("v6p", "", "", SsisEngineConnectionKind.Ftp, "[::1]:2121", false, null, false, null));
            var bracketV6 = FtpTaskRunner.ParseFtpSettings(new ResolvedSsisConnection("v6b", "", "", SsisEngineConnectionKind.Ftp, "[2001:db8::1]", false, null, false, null));
            var uriV6 = FtpTaskRunner.ParseFtpSettings(new ResolvedSsisConnection("v6u", "", "", SsisEngineConnectionKind.Ftp, "ftp://[::1]:2121", false, null, false, null));
            check(bareV6.ServerName == "::1" && bareV6.ServerPort == 21
                && bracketV6Port.ServerName == "::1" && bracketV6Port.ServerPort == 2121
                && bracketV6.ServerName == "2001:db8::1" && bracketV6.ServerPort == 21
                && uriV6.ServerName == "::1" && uriV6.ServerPort == 2121,
                $"P2-34: ParseFtpSettings handles bare, bracketed, and URI IPv6 literals cleanly (bare={bareV6.ServerName}:{bareV6.ServerPort}, bracket={bracketV6Port.ServerName}:{bracketV6Port.ServerPort}, uri={uriV6.ServerName}:{uriV6.ServerPort})");
        }
        finally
        {
            try { Directory.Delete(tempBase, recursive: true); } catch { }
        }
    }

    private static DtsxVariable MakeVar(string name, int dataType, object? val) =>
        new() { ObjectName = name, Namespace = "User", DataType = dataType, Value = val is null ? string.Empty : Convert.ToString(val, CultureInfo.InvariantCulture) ?? string.Empty };

    private static DtsxExecutable MakeExprTask(string name, string expr) => new()
    {
        ObjectName = name,
        CreationName = "Microsoft.ExpressionTask",
        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
            new XElement("ExpressionTask", new XAttribute("Expression", expr))),
    };

    private static DtsxExecutable MakeDataFlow(string name, DtsxDataFlowPipeline pipeline) => new()
    {
        ObjectName = name,
        CreationName = "Microsoft.Pipeline",
        DataFlow = pipeline,
    };

    private static ConnectionManagerDocument MakeFlatFileConn(string name, string path, (string Col, string Delim)[] cols, string colDelim = ",") => new()
    {
        ObjectName = name,
        CreationName = "FLATFILE",
        ConnectionString = path,
        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
            new XElement(SsisNamespaces.Dts + "ConnectionManager",
                new XAttribute(SsisNamespaces.Dts + "Format", "Delimited"),
                new XAttribute(SsisNamespaces.Dts + "HeaderRowDelimiter", "\r\n"),
                new XAttribute(SsisNamespaces.Dts + "ColumnDelimiter", colDelim),
                new XElement(SsisNamespaces.Dts + "FlatFileColumns",
                    cols.Select(c => new XElement(SsisNamespaces.Dts + "FlatFileColumn",
                        new XAttribute(SsisNamespaces.Dts + "ObjectName", c.Col),
                        new XAttribute(SsisNamespaces.Dts + "ColumnType", "Delimited"),
                        new XAttribute(SsisNamespaces.Dts + "ColumnDelimiter", c.Delim)))))),
    };

    private static DtsxPipelineComponent MakeFlatFileSource(string id, string connName, DtsxPipelineColumn[] cols) => new()
    {
        Id = id, RefId = id, ComponentClassId = "Microsoft.FlatFileSource", Name = id,
        Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = connName } },
        Outputs = { new DtsxComponentOutput { Id = $"{id}.Out", RefId = $"{id}.Out", Name = "Out", OutputColumns = [.. cols] } },
    };

    private static DtsxPipelineComponent MakeRowCount(string id, string varName) => new()
    {
        Id = id, RefId = id, ComponentClassId = "Microsoft.RowCount", Name = id,
        Properties = { new DtsxComponentProperty { Name = "VariableName", Value = varName } },
        Inputs = { new DtsxComponentInput { Id = $"{id}.In", RefId = $"{id}.In", Name = "In" } },
    };

    private static DtsxPipelineColumn MakeCol(string name, string lineageId, string dataType, int length = 0) => new()
    {
        Name = name, LineageId = lineageId, DataType = dataType, Length = length > 0 ? length : null,
    };

    private static DtsxPipelineColumn MakeColWithProp(string name, string lineageId, string dataType, string propName, string propVal, string? errDisp = null)
    {
        var c = new DtsxPipelineColumn
        {
            Name = name, LineageId = string.IsNullOrEmpty(lineageId) ? null : lineageId, DataType = dataType,
        };
        c.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("name", propName), propVal)));
        if (errDisp is not null) c.UnknownAttributes["errorRowDisposition"] = errDisp;
        return c;
    }

    private static DtsxPipelineColumn MakeAggCol(string name, string lineageId, string dataType, string aggType, string srcLineage)
    {
        var c = new DtsxPipelineColumn { Name = name, LineageId = lineageId, DataType = dataType };
        c.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("name", "AggregationType"), aggType),
            new XElement("property", new XAttribute("name", "AggregationColumnId"), $"#{{{srcLineage}}}")));
        return c;
    }

    private static void CompileSdkDll(string outputPath, string assemblyName, string source)
    {
        var tree = CSharpSyntaxTree.ParseText(source);
        var refs = new List<MetadataReference>
        {
            MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(SsisRow).Assembly.Location),
            MetadataReference.CreateFromFile(Path.Combine(Path.GetDirectoryName(typeof(object).Assembly.Location)!, "System.Runtime.dll")),
        };
        var comp = CSharpCompilation.Create(assemblyName, [tree], refs, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var emit = comp.Emit(outputPath);
        if (!emit.Success)
        {
            throw new InvalidOperationException("Script compile failed: " + string.Join("; ", emit.Diagnostics));
        }
    }

    private sealed class DelegateTelemetrySink(Action<DataViewerEventEnvelope> onViewer) : ISsisExecutionTelemetrySink
    {
        public void OnEvent(ExecutionEventEntry entry) { }
        public void OnNodeState(ExecutionNodeStateUpdate update) { }
        public void OnPerfSpan(ExecutionPerfSpan span) { }
        public void OnPathRowCount(PathRowCountItem item) { }
        public void OnDataViewerEvent(DataViewerEventEnvelope envelope) => onViewer(envelope);
    }

    private sealed class AuditFakeDbConnection(Func<DbCommand, DbDataReader>? onReader = null) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Closed;
        [System.Diagnostics.CodeAnalysis.AllowNull]
        public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "AuditFake";
        public override string DataSource => "localhost";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => new AuditFakeCommand(this, onReader);
    }

    private sealed class AuditFakeCommand(DbConnection conn, Func<DbCommand, DbDataReader>? onReader) : DbCommand
    {
        private readonly AuditFakeParamCollection _params = new();
        [System.Diagnostics.CodeAnalysis.AllowNull]
        public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; } = 30;
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; } = conn;
        protected override DbParameterCollection DbParameterCollection => _params;
        protected override DbTransaction? DbTransaction { get; set; }
        public override void Cancel() { }
        public override int ExecuteNonQuery() => 0;
        public override object? ExecuteScalar() => null;
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new AuditFakeParam();
        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior) =>
            onReader?.Invoke(this) ?? new AuditFakeReader([], []);
    }

    private sealed class AuditFakeParam : DbParameter
    {
        public override DbType DbType { get; set; }
        public override ParameterDirection Direction { get; set; } = ParameterDirection.Input;
        public override bool IsNullable { get; set; }
        [System.Diagnostics.CodeAnalysis.AllowNull]
        public override string ParameterName { get; set; } = string.Empty;
        public override int Size { get; set; }
        [System.Diagnostics.CodeAnalysis.AllowNull]
        public override string SourceColumn { get; set; } = string.Empty;
        public override bool SourceColumnNullMapping { get; set; }
        public override object? Value { get; set; }
        public override void ResetDbType() { }
    }

    private sealed class AuditFakeParamCollection : DbParameterCollection
    {
        private readonly List<DbParameter> _list = [];
        public override int Count => _list.Count;
        public override object SyncRoot => _list;
        public override int Add(object value) { _list.Add((DbParameter)value); return _list.Count - 1; }
        public override void AddRange(Array values) { foreach (var v in values) Add(v!); }
        public override void Clear() => _list.Clear();
        public override bool Contains(object value) => _list.Contains((DbParameter)value);
        public override bool Contains(string value) => IndexOf(value) >= 0;
        public override void CopyTo(Array array, int index) => ((ICollection)_list).CopyTo(array, index);
        public override IEnumerator GetEnumerator() => _list.GetEnumerator();
        public override int IndexOf(object value) => _list.IndexOf((DbParameter)value);
        public override int IndexOf(string parameterName) => _list.FindIndex(p => string.Equals(p.ParameterName, parameterName, StringComparison.OrdinalIgnoreCase));
        public override void Insert(int index, object value) => _list.Insert(index, (DbParameter)value);
        public override void Remove(object value) => _list.Remove((DbParameter)value);
        public override void RemoveAt(int index) => _list.RemoveAt(index);
        public override void RemoveAt(string parameterName) { var idx = IndexOf(parameterName); if (idx >= 0) _list.RemoveAt(idx); }
        protected override DbParameter GetParameter(int index) => _list[index];
        protected override DbParameter GetParameter(string parameterName) => _list[IndexOf(parameterName)];
        protected override void SetParameter(int index, DbParameter value) => _list[index] = value;
        protected override void SetParameter(string parameterName, DbParameter value) => _list[IndexOf(parameterName)] = value;
    }

    private sealed class AuditFakeReader(string[] names, object?[][] rows) : DbDataReader
    {
        private int _idx = -1;
        public override int FieldCount => names.Length;
        public override int Depth => 0;
        public override bool HasRows => rows.Length > 0;
        public override bool IsClosed => false;
        public override int RecordsAffected => -1;
        public override object this[int ordinal] => GetValue(ordinal);
        public override object this[string name] => GetValue(GetOrdinal(name));
        public override bool Read() => ++_idx < rows.Length;
        public override bool NextResult() => false;
        public override string GetName(int ordinal) => names[ordinal];
        public override int GetOrdinal(string name) => Array.FindIndex(names, n => n.Equals(name, StringComparison.OrdinalIgnoreCase));
        public override Type GetFieldType(int ordinal) => rows.Length > 0 && rows[0][ordinal] is not null ? rows[0][ordinal]!.GetType() : typeof(object);
        public override string GetDataTypeName(int ordinal) => GetFieldType(ordinal).Name;
        public override bool IsDBNull(int ordinal) => rows[_idx][ordinal] is null;
        public override object GetValue(int ordinal) => rows[_idx][ordinal] ?? DBNull.Value;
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

    private sealed class LoopbackFakeFtpServer : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _cts = new();
        private Task? _acceptLoop;

        public ConcurrentDictionary<string, byte[]> Files { get; } = new(StringComparer.OrdinalIgnoreCase);
        public ConcurrentDictionary<string, bool> Dirs { get; } = new(StringComparer.OrdinalIgnoreCase);
        public bool AdvertiseBogusPasvIp { get; set; }
        public bool SendOverlongNonTerminatedBanner { get; set; }
        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;

        public void Start()
        {
            _listener.Start();
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_cts.Token).ConfigureAwait(false); }
                catch { break; }
                _ = Task.Run(() => HandleClientAsync(client));
            }
        }

        private async Task HandleClientAsync(TcpClient client)
        {
            using (client)
            using (var stream = client.GetStream())
            using (var reader = new StreamReader(stream, Encoding.UTF8, false, 4096, leaveOpen: true))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false), 4096, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true })
            {
                TcpListener? pendingDataListener = null;
                try
                {
                    if (SendOverlongNonTerminatedBanner)
                    {
                        var flood = Encoding.ASCII.GetBytes("220 " + new string('A', 16_384));
                        await stream.WriteAsync(flood, _cts.Token).ConfigureAwait(false);
                        await stream.FlushAsync(_cts.Token).ConfigureAwait(false);
                        // Hold connection open until client disconnects or server shuts down.
                        var sinkBuf = new byte[16];
                        while (await stream.ReadAsync(sinkBuf, _cts.Token).ConfigureAwait(false) > 0) { }
                        return;
                    }

                    await writer.WriteLineAsync("220 LoopbackFakeFtp Ready").ConfigureAwait(false);
                    string? line;
                    while ((line = await reader.ReadLineAsync(_cts.Token).ConfigureAwait(false)) is not null)
                    {
                        var space = line.IndexOf(' ');
                        var verb = (space > 0 ? line[..space] : line).ToUpperInvariant();
                        var arg = space > 0 ? line[(space + 1)..] : string.Empty;

                        switch (verb)
                        {
                            case "USER":
                                await writer.WriteLineAsync("331 Password required").ConfigureAwait(false);
                                break;
                            case "PASS":
                                await writer.WriteLineAsync("230 Logged in").ConfigureAwait(false);
                                break;
                            case "TYPE":
                                await writer.WriteLineAsync("200 Type set").ConfigureAwait(false);
                                break;
                            case "EPSV":
                                if (AdvertiseBogusPasvIp)
                                {
                                    // Force fallback to PASV so we exercise the bogus-PASV-IP SSRF guard!
                                    await writer.WriteLineAsync("502 EPSV disabled").ConfigureAwait(false);
                                }
                                else
                                {
                                    pendingDataListener?.Stop();
                                    pendingDataListener = new TcpListener(IPAddress.Loopback, 0);
                                    pendingDataListener.Start();
                                    var dp = ((IPEndPoint)pendingDataListener.LocalEndpoint).Port;
                                    await writer.WriteLineAsync($"229 Entering Extended Passive Mode (|||{dp}|)").ConfigureAwait(false);
                                }
                                break;
                            case "PASV":
                            {
                                pendingDataListener?.Stop();
                                pendingDataListener = new TcpListener(IPAddress.Loopback, 0);
                                pendingDataListener.Start();
                                var dp = ((IPEndPoint)pendingDataListener.LocalEndpoint).Port;
                                var ipTuple = AdvertiseBogusPasvIp ? "169,254,169,254" : "127,0,0,1";
                                await writer.WriteLineAsync($"227 Entering Passive Mode ({ipTuple},{dp >> 8},{dp & 0xFF})").ConfigureAwait(false);
                                break;
                            }
                            case "STOR":
                            {
                                await writer.WriteLineAsync("150 Opening data connection").ConfigureAwait(false);
                                using var dataClient = await pendingDataListener!.AcceptTcpClientAsync(_cts.Token).ConfigureAwait(false);
                                using var ms = new MemoryStream();
                                await dataClient.GetStream().CopyToAsync(ms, _cts.Token).ConfigureAwait(false);
                                Files[arg] = ms.ToArray();
                                pendingDataListener.Stop();
                                pendingDataListener = null;
                                await writer.WriteLineAsync("226 Transfer complete").ConfigureAwait(false);
                                break;
                            }
                            case "RETR":
                            {
                                if (!Files.TryGetValue(arg, out var data))
                                {
                                    await writer.WriteLineAsync("550 File not found").ConfigureAwait(false);
                                    break;
                                }
                                await writer.WriteLineAsync("150 Opening data connection").ConfigureAwait(false);
                                using var dataClient = await pendingDataListener!.AcceptTcpClientAsync(_cts.Token).ConfigureAwait(false);
                                await dataClient.GetStream().WriteAsync(data, _cts.Token).ConfigureAwait(false);
                                pendingDataListener.Stop();
                                pendingDataListener = null;
                                await writer.WriteLineAsync("226 Transfer complete").ConfigureAwait(false);
                                break;
                            }
                            case "DELE":
                                await writer.WriteLineAsync(Files.TryRemove(arg, out _) ? "250 Deleted" : "550 Not found").ConfigureAwait(false);
                                break;
                            case "MKD":
                                Dirs[arg] = true;
                                await writer.WriteLineAsync("257 Created").ConfigureAwait(false);
                                break;
                            case "RMD":
                                await writer.WriteLineAsync(Dirs.TryRemove(arg, out _) ? "250 Removed" : "550 Not found").ConfigureAwait(false);
                                break;
                            case "QUIT":
                                await writer.WriteLineAsync("221 Bye").ConfigureAwait(false);
                                return;
                            default:
                                await writer.WriteLineAsync("502 Unknown command").ConfigureAwait(false);
                                break;
                        }
                    }
                }
                catch { }
                finally
                {
                    try { pendingDataListener?.Stop(); } catch { }
                }
            }
        }

        public async ValueTask DisposeAsync()
        {
            _cts.Cancel();
            try { _listener.Stop(); } catch { }
            if (_acceptLoop is not null)
            {
                try { await _acceptLoop.ConfigureAwait(false); } catch { }
            }
            _cts.Dispose();
        }
    }
}
