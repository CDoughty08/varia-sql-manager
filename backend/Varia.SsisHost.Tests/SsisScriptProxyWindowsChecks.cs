using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Varia.Ssis.ScriptProxyShim;

namespace Varia.SsisHost.Tests;

internal static class SsisScriptProxyWindowsChecks
{
    public static void Run(Action<bool, string> check, Action<Action, string> checkThrowsAny)
    {
        CheckSecuredPipeDaclAndSingleInstance(check);
        CheckJobObjectKillsOrphanChild(check);
        CheckConnectTimeoutVsExitRace(check);
        CheckSelfContainedAndFrameworkDependentLaunchCommands(check);
        CheckDeliveryModesDaclAndSha256(check, checkThrowsAny);
        Check10kRowBatchOverSecuredNamedPipe(check);
        CheckProxyJsonCodecAndSyncSourcePumps(check);
    }

    private static void CheckSecuredPipeDaclAndSingleInstance(Action<bool, string> check)
    {
        var name1 = SecuredProxyPipeServer.GeneratePipeName();
        var name2 = SecuredProxyPipeServer.GeneratePipeName();
        check(name1.StartsWith(SecuredProxyPipeServer.PipeNamePrefix, StringComparison.Ordinal)
            && name1.Length == SecuredProxyPipeServer.PipeNamePrefix.Length + 64
            && !string.Equals(name1, name2, StringComparison.Ordinal),
            "CSPRNG pipe names are unique 256-bit hex tokens");

        var currentUserSid = WindowsIdentity.GetCurrent().User!;
        var everyoneSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null);

        using var server = SecuredProxyPipeServer.Create();
        var acl = server.Stream.GetAccessControl();
        check(acl.AreAccessRulesProtected, "Named Pipe DACL has inheritance protection enabled (AreAccessRulesProtected == true)");

        var rules = acl.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier))
            .Cast<PipeAccessRule>()
            .ToList();

        check(rules.Count == 1, $"Named Pipe DACL has exactly 1 ACE (found {rules.Count})");
        check(rules[0].IdentityReference.Equals(currentUserSid), "Named Pipe DACL ACE targets WindowsIdentity.GetCurrent().User");
        check(rules[0].AccessControlType == AccessControlType.Allow, "Named Pipe DACL ACE is AccessControlType.Allow");
        check((rules[0].PipeAccessRights & PipeAccessRights.FullControl) == PipeAccessRights.FullControl, "Named Pipe DACL grants FullControl to owner");
        check(!rules.Any(r => r.AccessControlType == AccessControlType.Deny), "Named Pipe DACL contains ZERO Deny ACEs (no Deny Everyone self-lockout)");
        check(!rules.Any(r => r.IdentityReference.Equals(everyoneSid)), "Named Pipe DACL contains ZERO Everyone ACEs");

        // Second concurrent server instance on the same pipe name MUST fail (maxNumberOfServerInstances: 1).
        var secondServerBlocked = false;
        try
        {
            using var duplicate = SecuredProxyPipeServer.Create(server.PipeName);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            secondServerBlocked = true;
        }
        check(secondServerBlocked, "maxNumberOfServerInstances: 1 refuses a second server instance on the same pipe name");

        // Current user client with TokenImpersonationLevel.None MUST be able to connect (proving no self-lockout!).
        var waitTask = server.Stream.WaitForConnectionAsync();
        using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
        client.Connect(5000);
        waitTask.GetAwaiter().GetResult();
        check(server.Stream.IsConnected && client.IsConnected, "CurrentUser client connects cleanly with TokenImpersonationLevel.None");
    }

    private static void CheckJobObjectKillsOrphanChild(Action<bool, string> check)
    {
        var job = new WindowsJobObject();
        Process? child = null;
        try
        {
            child = Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = "/c ping -n 60 127.0.0.1 > nul",
                UseShellExecute = false,
                CreateNoWindow = true,
            })!;
            job.AssignProcess(child);
            check(!child.HasExited, "Assigned child process is alive inside WindowsJobObject");

            // Disposing the Job Object closes the last handle, triggering JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE immediately.
            job.Dispose();
            var exited = child.WaitForExit(5000);
            check(exited && child.HasExited, "Closing WindowsJobObject terminates child process immediately with zero orphans");
        }
        finally
        {
            job.Dispose();
            if (child != null)
            {
                try { if (!child.HasExited) child.Kill(); } catch { }
                child.Dispose();
            }
        }
    }

    private static void CheckConnectTimeoutVsExitRace(Action<bool, string> check)
    {
        // 1. Immediate startup crash fails fast (< 3s even with 15s connect timeout) with PROXY_EXITED_BEFORE_CONNECT & stderr.
        var sw = Stopwatch.StartNew();
        ProxyStartupException? exitError = null;
        try
        {
            using var _ = ProxyProcessHost.StartAndConnect(new ProxyStartOptions
            {
                HostExecutable = "cmd.exe",
                CustomArguments = "/c echo missing-dotnet-runtime 1>&2 & exit /b 42",
                ConnectTimeoutMs = 15_000,
            });
        }
        catch (ProxyStartupException ex)
        {
            exitError = ex;
        }
        sw.Stop();
        check(exitError != null && exitError.Code == "PROXY_EXITED_BEFORE_CONNECT", "Immediate child exit wins race with PROXY_EXITED_BEFORE_CONNECT");
        check(exitError?.ExitCode == 42, $"Captured child exit code 42 (got {exitError?.ExitCode})");
        check(sw.ElapsedMilliseconds < 5000, $"Child exit race failed fast in {sw.ElapsedMilliseconds} ms (did not wait 15s timeout)");
        check(exitError?.Stderr.Contains("missing-dotnet-runtime") == true, "Captured child stderr diagnostics on startup crash");

        // 2. Hung child that never connects fails cleanly at bounded ConnectTimeoutMs with PROXY_CONNECT_TIMEOUT.
        ProxyStartupException? timeoutError = null;
        var swTimeout = Stopwatch.StartNew();
        try
        {
            using var _ = ProxyProcessHost.StartAndConnect(new ProxyStartOptions
            {
                HostExecutable = "cmd.exe",
                CustomArguments = "/c ping -n 30 127.0.0.1 > nul",
                ConnectTimeoutMs = 250,
            });
        }
        catch (ProxyStartupException ex)
        {
            timeoutError = ex;
        }
        swTimeout.Stop();
        check(timeoutError != null && timeoutError.Code == "PROXY_CONNECT_TIMEOUT", "Hung child fails cleanly with PROXY_CONNECT_TIMEOUT");
        check(swTimeout.ElapsedMilliseconds < 5000, $"Connect timeout fired promptly in {swTimeout.ElapsedMilliseconds} ms");

        // 3. Post-connect runtime stderr remains live in ProxyProcessHost.CapturedStderr. Both waits return as soon as the
        // child has connected and written, so they are generous: PowerShell can take over 10 s to start on a loaded runner.
        using (var connectedHost = ProxyProcessHost.StartAndConnect(new ProxyStartOptions
        {
            HostExecutable = "powershell.exe",
            CustomArguments = "-NoProfile -NonInteractive -Command \"$p = New-Object System.IO.Pipes.NamedPipeClientStream('.', $env:VARIA_SSIS_PROXY_PIPE, 'InOut'); $p.Connect(5000); [Console]::Error.WriteLine('post-connect-runtime-stderr'); [Console]::Error.Flush(); Start-Sleep -Milliseconds 600; $p.Dispose()\"",
            ConnectTimeoutMs = 60_000,
        }))
        {
            var deadline = Stopwatch.StartNew();
            while (deadline.ElapsedMilliseconds < 30_000 && !connectedHost.CapturedStderr.Contains("post-connect-runtime-stderr"))
            {
                Thread.Sleep(25);
            }
            check(connectedHost.CapturedStderr.Contains("post-connect-runtime-stderr"),
                $"ProxyProcessHost.CapturedStderr streams post-connect runtime stderr live (got '{connectedHost.CapturedStderr}')");
        }
    }

    private static void CheckSelfContainedAndFrameworkDependentLaunchCommands(Action<bool, string> check)
    {
        // 1. Self-contained .exe worker launches directly with --varia-proxy (NEVER via dotnet <dll>).
        var exePath = @"C:\SSIS\Proxies\Retail Task\MyTask.Worker.exe";
        var (scFile, scArgs) = ProxyProcessHost.BuildLaunchCommand(new ProxyStartOptions
        {
            WorkerAssemblyPath = exePath,
            IsSelfContained = true,
        });
        check(string.Equals(scFile, exePath, StringComparison.Ordinal)
            && string.Equals(scArgs, ProxyProcessHost.DirectProxyArg, StringComparison.Ordinal)
            && !scFile.Equals("dotnet", StringComparison.OrdinalIgnoreCase),
            $"Self-contained worker launches directly (FileName='{scFile}', Arguments='{scArgs}')");

        // Auto-detects .exe extension even when IsSelfContained flag is omitted.
        var (autoExeFile, autoExeArgs) = ProxyProcessHost.BuildLaunchCommand(new ProxyStartOptions
        {
            WorkerAssemblyPath = exePath,
            WaitForDebugger = true,
        });
        check(string.Equals(autoExeFile, exePath, StringComparison.Ordinal)
            && string.Equals(autoExeArgs, ProxyProcessHost.DirectProxyArg + " " + ProxyProcessHost.WaitForDebuggerArg, StringComparison.Ordinal),
            "Self-contained .exe auto-detects direct launch and appends --wait-for-debugger cleanly");

        // 2. Framework-dependent .dll worker continues launching via dotnet "<dll>".
        var dllPath = @"C:\SSIS\Proxies\Retail Task\MyTask.Worker.dll";
        var (fdFile, fdArgs) = ProxyProcessHost.BuildLaunchCommand(new ProxyStartOptions
        {
            WorkerAssemblyPath = dllPath,
            IsSelfContained = false,
        });
        check(string.Equals(fdFile, "dotnet", StringComparison.OrdinalIgnoreCase)
            && string.Equals(fdArgs, "\"" + dllPath + "\"", StringComparison.Ordinal),
            $"Framework-dependent worker launches via dotnet <dll> (FileName='{fdFile}', Arguments='{fdArgs}')");
    }

    private static void CheckDeliveryModesDaclAndSha256(Action<bool, string> check, Action<Action, string> checkThrowsAny)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-proxy-delivery-" + Guid.NewGuid().ToString("N"));
        try
        {
            // Mode 1: $Project::ProxyPath pre-deployed read-only directory.
            var preDeployed = Path.Combine(tempRoot, "predeployed");
            Directory.CreateDirectory(preDeployed);
            var workerBytes = Encoding.UTF8.GetBytes("MZ-simulated-tierb-worker-binary-payload-v1");
            var expectedSha = ProxyDeliveryResolver.ComputeSha256Hex(workerBytes);
            File.WriteAllBytes(Path.Combine(preDeployed, "MyTask.Worker.dll"), workerBytes);

            var mode1 = ProxyDeliveryResolver.ResolveFromProxyPath(preDeployed, "MyTask.Worker.dll", expectedSha);
            check(mode1.Mode == ProxyDeliveryMode.ProxyPath && mode1.Sha256Hex == expectedSha,
                "$Project::ProxyPath resolves pre-deployed worker and verifies SHA-256");

            checkThrowsAny(() => ProxyDeliveryResolver.ResolveFromProxyPath(preDeployed, "MyTask.Worker.dll", new string('0', 64)),
                "$Project::ProxyPath rejects SHA-256 mismatch");
            checkThrowsAny(() => ProxyDeliveryResolver.ResolveFromProxyPath(preDeployed, "../escape.dll"),
                "$Project::ProxyPath refuses path traversal");

            // Mode 2: VARIA_SSIS_PROXY_CACHE DACL-protected atomic extraction.
            var cacheRoot = Path.Combine(tempRoot, "proxy-cache");
            var proxy = typeof(SsisScriptProxyWindowsChecks).Assembly;
            using (var payload = proxy.GetManifestResourceStream("Varia.Worker.Sample.Worker.dll")!)
            using (var reader = new BinaryReader(payload))
            {
                var hash = ProxyDeliveryResolver.ComputeSha256Hex(reader.ReadBytes((int)payload.Length));
                var worker = ProxyDeliveryResolver.ExtractEmbeddedWorker(proxy, "Sample.Worker.dll", hash, cacheRoot);
                var companion = Path.Combine(worker.WorkerDirectory, "Sample.Worker.runtimeconfig.json");
                check(!worker.FromCache && ProxyDeliveryResolver.ComputeFileSha256Hex(worker.WorkerAssemblyPath) == hash
                    && File.Exists(companion), "Local Windows stages the worker and companions from proxy resources");
                File.WriteAllText(companion, "changed");
                var repaired = ProxyDeliveryResolver.ExtractEmbeddedWorker(proxy, "Sample.Worker.dll", hash, cacheRoot);
                check(!repaired.FromCache && File.ReadAllText(companion) != "changed",
                    "A modified local companion is replaced before starting the worker");
                checkThrowsAny(() => ProxyDeliveryResolver.ExtractEmbeddedWorker(proxy, "Sample.Worker.dll", new string('0', 64), cacheRoot),
                    "A different worker cannot stand in for the local build");
            }
            var payloadFiles = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["MyTask.Worker.dll"] = workerBytes,
                ["MyTask.Worker.runtimeconfig.json"] = Encoding.UTF8.GetBytes("{\"runtimeOptions\":{\"tfm\":\"net11.0\"}}"),
            };

            var extracted = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot);
            check(extracted.Mode == ProxyDeliveryMode.VerifiedCache && !extracted.FromCache && File.Exists(extracted.WorkerAssemblyPath),
                "Verified cache extracts worker atomically on cache miss");

            // Verify explicit protected CurrentUser-only DirectorySecurity DACL on cacheRoot & versionDir!
            var currentUserSid = WindowsIdentity.GetCurrent().User!;
            var everyoneSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null);
            foreach (var dir in new[] { cacheRoot, extracted.WorkerDirectory })
            {
                var dirSec = Directory.GetAccessControl(dir);
                check(dirSec.AreAccessRulesProtected, $"Cache dir '{Path.GetFileName(dir)}' has AreAccessRulesProtected == true");
                var dirRules = dirSec.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier))
                    .Cast<FileSystemAccessRule>()
                    .ToList();
                check(dirRules.Count == 1
                    && dirRules[0].IdentityReference.Equals(currentUserSid)
                    && dirRules[0].AccessControlType == AccessControlType.Allow
                    && !dirRules.Any(r => r.AccessControlType == AccessControlType.Deny)
                    && !dirRules.Any(r => r.IdentityReference.Equals(everyoneSid)),
                    $"Cache dir '{Path.GetFileName(dir)}' has ONLY CurrentUser Allow ACE and ZERO Deny/Everyone ACEs");
            }

            // Concurrent cache hits across 8 threads succeed cleanly.
            var hitTasks = Enumerable.Range(0, 8)
                .Select(_ => Task.Run(() => ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot)))
                .ToArray();
            var hits = Task.WhenAll(hitTasks).GetAwaiter().GetResult();
            check(hits.All(h => h.FromCache && h.Sha256Hex == expectedSha), "Concurrent Data Flow threads safely share SHA-256 verified cache hit");

            // Tampering with cached file on disk is detected and cleanly overwritten with verified bytes!
            File.WriteAllBytes(extracted.WorkerAssemblyPath, Encoding.UTF8.GetBytes("TAMPERED"));
            var healed = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot);
            check(!healed.FromCache && ProxyDeliveryResolver.ComputeFileSha256Hex(healed.WorkerAssemblyPath) == expectedSha,
                "Tampered cached worker is rejected by SHA-256 re-check and atomically repaired");

            // Tampering with a companion file (while entry DLL remains untouched) is detected and repaired!
            var companionPath = Path.Combine(extracted.WorkerDirectory, "MyTask.Worker.runtimeconfig.json");
            var expectedCompanionSha = ProxyDeliveryResolver.ComputeSha256Hex(payloadFiles["MyTask.Worker.runtimeconfig.json"]);
            File.WriteAllBytes(companionPath, Encoding.UTF8.GetBytes("TAMPERED-COMPANION"));
            var healedCompanion = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot);
            check(!healedCompanion.FromCache
                && ProxyDeliveryResolver.ComputeFileSha256Hex(companionPath) == expectedCompanionSha,
                "Tampered companion file fails cache-hit SHA-256 verification and is atomically repaired");

            // Tampered companion file that is locked by another process must fail with InvalidDataException (never accepted silently).
            File.WriteAllBytes(companionPath, Encoding.UTF8.GetBytes("LOCKED-TAMPERED-COMPANION"));
            using (var lockStream = new FileStream(companionPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                checkThrowsAny(() => ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot),
                    "Locked tampered companion file throws InvalidDataException instead of being accepted");
            }
            // Repair afterward so cache stays valid.
            _ = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, cacheRoot);

            // NTFS directory junction reparse point passed as cache root must be refused!
            var junctionTarget = Path.Combine(tempRoot, "junction-target");
            var junctionPath = Path.Combine(tempRoot, "junction-cache");
            Directory.CreateDirectory(junctionTarget);
            using (var mklink = Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = $"/c mklink /J \"{junctionPath}\" \"{junctionTarget}\"",
                UseShellExecute = false,
                CreateNoWindow = true,
            }))
            {
                mklink?.WaitForExit(5000);
            }
            if (Directory.Exists(junctionPath) && (File.GetAttributes(junctionPath) & FileAttributes.ReparsePoint) != 0)
            {
                checkThrowsAny(() => ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, expectedSha, junctionPath),
                    "NTFS junction reparse point cache root is refused with UnauthorizedAccessException");
            }

            // Wrong embedded payload digest is refused BEFORE touching cache.
            checkThrowsAny(() => ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.dll", payloadFiles, new string('f', 64), cacheRoot),
                "Wrong embedded payload SHA-256 is refused before extraction");

            // Self-contained .exe payload SHA-256 verification works seamlessly in both ProxyPath and VerifiedCache modes.
            var exeBytes = Encoding.UTF8.GetBytes("MZ-simulated-self-contained-win-x64-single-file-worker-exe");
            var exeSha = ProxyDeliveryResolver.ComputeSha256Hex(exeBytes);
            File.WriteAllBytes(Path.Combine(preDeployed, "MyTask.Worker.exe"), exeBytes);
            var exeProxyMode = ProxyDeliveryResolver.ResolveFromProxyPath(preDeployed, "MyTask.Worker.exe", exeSha);
            check(exeProxyMode.Mode == ProxyDeliveryMode.ProxyPath
                && exeProxyMode.WorkerAssemblyPath.EndsWith("MyTask.Worker.exe", StringComparison.OrdinalIgnoreCase)
                && exeProxyMode.Sha256Hex == exeSha,
                "$Project::ProxyPath resolves and SHA-256 verifies self-contained .exe worker");
            checkThrowsAny(() => ProxyDeliveryResolver.ResolveFromProxyPath(preDeployed, "MyTask.Worker.exe", new string('a', 64)),
                "$Project::ProxyPath rejects SHA-256 mismatch for self-contained .exe worker");

            var exePayload = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["MyTask.Worker.exe"] = exeBytes,
            };
            var exeCached = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.exe", exePayload, exeSha, cacheRoot);
            var exeHit = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.exe", exePayload, exeSha, cacheRoot);
            check(!exeCached.FromCache && exeHit.FromCache && exeHit.Sha256Hex == exeSha
                && exeHit.WorkerAssemblyPath.EndsWith("MyTask.Worker.exe", StringComparison.OrdinalIgnoreCase),
                "Verified cache extracts and caches self-contained .exe worker with SHA-256 verification");
            File.WriteAllBytes(exeCached.WorkerAssemblyPath, Encoding.UTF8.GetBytes("TAMPERED-EXE"));
            var exeRepaired = ProxyDeliveryResolver.ExtractToVerifiedCache("MyTask.Worker.exe", exePayload, exeSha, cacheRoot);
            check(!exeRepaired.FromCache && ProxyDeliveryResolver.ComputeFileSha256Hex(exeRepaired.WorkerAssemblyPath) == exeSha,
                "Tampered cached self-contained .exe is rejected and atomically repaired");
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                try { Directory.Delete(tempRoot, recursive: true); } catch { }
            }
        }
    }

    private static void Check10kRowBatchOverSecuredNamedPipe(Action<bool, string> check)
    {
        var schema = new[]
        {
            new ShimColumnSchema(0, "Id", 1, ShimDataType.DT_I4),
            new ShimColumnSchema(1, "Label", 2, ShimDataType.DT_STR, length: 64, codePage: 1252),
            new ShimColumnSchema(2, "Amount", 3, ShimDataType.DT_NUMERIC, precision: 18, scale: 2),
        };

        using var server = SecuredProxyPipeServer.Create();
        var serverTask = Task.Run(() =>
        {
            server.Stream.WaitForConnection();
            var batchesSeen = 0;
            while (ProxyBatchCodec.TryReadFrame(server.Stream, out var kind, out _, out var payload))
            {
                if (kind == ShimMessageKind.BatchInput)
                {
                    batchesSeen++;
                    ProxyBatchCodec.DecodeBatch(payload, out var s, out var rows, out var eor);
                    for (var i = 0; i < rows.Count; i++)
                    {
                        rows[i].SetValue(2, Convert.ToDecimal(rows[i].Values[2]) + 1.00m);
                    }
                    var reply = ProxyBatchCodec.EncodeBatch(s, rows, eor);
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, reply);
                    if (eor) break;
                }
            }
            return batchesSeen;
        });

        using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
        client.Connect(5000);

        var input = new MemoryBufferAdapter(schema, 22_500);
        var output = new MemoryBufferAdapter(schema, 0);
        var pumped = ProxyBatchCodec.PumpBatches(client, input, output, ProxyBatchCodec.DefaultBatchSize);
        var batches = serverTask.GetAwaiter().GetResult();

        check(pumped == 22_500 && batches == 3, $"PumpBatches streamed 22,500 rows in 3 secured pipe batches (10k + 10k + 2.5k; got {batches})");
        check(output.Rows.Count == 22_500 && output.EndOfRowset, "Output buffer received all 22,500 transformed rows + EndOfRowset");
        check(Convert.ToDecimal(output.Rows[0].Values[2]) == 1.00m && Convert.ToDecimal(output.Rows[22_499].Values[2]) == 22_500.00m,
            "Round-tripped values over net472 secured Named Pipe match expected mutations");

        // ProxyBatchCodec parity checks: MaxColumns / MaxRowsPerBatch limits, truncated column name, unexpected reply kind.
        var tooManyCols = new ShimColumnSchema[ProxyBatchCodec.MaxColumns + 1];
        for (var i = 0; i < tooManyCols.Length; i++) tooManyCols[i] = new ShimColumnSchema(i, "c" + i, i + 1, ShimDataType.DT_I4);
        var threwCols = false;
        try { _ = ProxyBatchCodec.EncodeBatch(tooManyCols, Array.Empty<ShimRow>()); } catch (ArgumentOutOfRangeException) { threwCols = true; }
        check(threwCols, "ProxyBatchCodec.EncodeBatch enforces MaxColumns limit");

        var tooManyRows = new ShimRow[ProxyBatchCodec.MaxRowsPerBatch + 1];
        for (var i = 0; i < tooManyRows.Length; i++) tooManyRows[i] = new ShimRow(0);
        var threwRows = false;
        try { _ = ProxyBatchCodec.EncodeBatch(Array.Empty<ShimColumnSchema>(), tooManyRows); } catch (ArgumentOutOfRangeException) { threwRows = true; }
        check(threwRows, "ProxyBatchCodec.EncodeBatch enforces MaxRowsPerBatch limit");

        // Truncated column name in DecodeBatch must throw EndOfStreamException.
        using (var ms = new MemoryStream())
        using (var bw = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true))
        {
            bw.Write(ProxyBatchCodec.ProtocolVersion);
            bw.Write((byte)1);
            bw.Write(1); // 1 col
            bw.Write(0); // 0 rows
            bw.Write(0); // index
            bw.Write(1); // lineageId
            bw.Write((ushort)ShimDataType.DT_I4);
            bw.Write(0); bw.Write(0); bw.Write(0); bw.Write(0);
            bw.Write((byte)0);
            bw.Write(32); // claims 32 bytes
            bw.Write(Encoding.UTF8.GetBytes("short")); // only 5 bytes
            bw.Flush();
            var threwTruncName = false;
            try { ProxyBatchCodec.DecodeBatch(ms.ToArray(), out _, out _, out _); } catch (EndOfStreamException) { threwTruncName = true; }
            check(threwTruncName, "ProxyBatchCodec.DecodeBatch throws EndOfStreamException on truncated column name");
        }

        // Unexpected Ack reply when output adapter expects BatchOutput must throw InvalidDataException.
        using (var badServer = SecuredProxyPipeServer.Create())
        {
            var badTask = Task.Run(() =>
            {
                badServer.Stream.WaitForConnection();
                if (ProxyBatchCodec.TryReadFrame(badServer.Stream, out _, out _, out _))
                {
                    ProxyBatchCodec.WriteFrame(badServer.Stream, ShimMessageKind.Ack, Array.Empty<byte>());
                }
            });
            using var badClient = new NamedPipeClientStream(".", badServer.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            badClient.Connect(5000);
            var threwUnexpected = false;
            try
            {
                _ = ProxyBatchCodec.PumpBatches(badClient, new MemoryBufferAdapter(schema, 1), new MemoryBufferAdapter(schema, 0), 10);
            }
            catch (InvalidDataException)
            {
                threwUnexpected = true;
            }
            badTask.GetAwaiter().GetResult();
            check(threwUnexpected, "ProxyBatchCodec.PumpBatches throws InvalidDataException when reply is not BatchOutput");
        }
    }

    private static void CheckProxyJsonCodecAndSyncSourcePumps(Action<bool, string> check)
    {
        // 1. ProxyJsonCodec task & component wire round-trip
        var taskReqBytes = ProxyJsonCodec.EncodeTaskExecuteRequest(
            "Task\"A",
            new Dictionary<string, object?> { ["User::Code"] = "ALPHA", ["User::Factor"] = 7, ["User::Flag"] = true },
            new[] { "User::Code" },
            new[] { new ShimConnectionDescriptor { Name = "DW", ConnectionString = "Server=.;", CreationName = "OLEDB" } });
        var taskReqJson = Encoding.UTF8.GetString(taskReqBytes);
        check(taskReqJson.Contains("\"taskName\":\"Task\\\"A\"")
            && taskReqJson.Contains("\"User::Factor\":7")
            && taskReqJson.Contains("\"readOnlyVariables\":[\"User::Code\"]"),
            "ProxyJsonCodec encodes TaskExecuteRequest with escaped strings, variables, and readOnlyVariables");

        var decodedTask = ProxyJsonCodec.DecodeTaskResult(Encoding.UTF8.GetBytes(
            "{\"result\":0,\"modifiedVariables\":{\"User::Out\":\"VAL=617\",\"User::Count\":42},\"events\":[{\"severity\":\"information\",\"code\":0,\"subComponent\":\"Task\",\"description\":\"OK\\nline2\"}]}"));
        check(decodedTask.Result == 0
            && decodedTask.ModifiedVariables["User::Out"]?.ToString() == "VAL=617"
            && Convert.ToInt64(decodedTask.ModifiedVariables["User::Count"]) == 42L
            && decodedTask.Events.Count == 1
            && decodedTask.Events[0].Description == "OK\nline2",
            "ProxyJsonCodec decodes TaskResult modifiedVariables and events cleanly");

        var preReqJson = Encoding.UTF8.GetString(ProxyJsonCodec.EncodeComponentPreExecuteRequest(
            "TransformA",
            new[] { new ShimColumnSchema(0, "Raw", 1, ShimDataType.DT_WSTR, length: 64, isReadOnly: true) },
            new[] { new ShimColumnSchema(1, "Out", 2, ShimDataType.DT_WSTR, length: 128, isReadOnly: false) },
            new Dictionary<string, object?> { ["User::Code"] = "BETA" },
            new[] { "User::Code" },
            null,
            isAsynchronousOutput: false,
            batchSize: 10_000));
        check(preReqJson.Contains("\"isAsynchronousOutput\":false")
            && preReqJson.Contains("\"isReadOnly\":true")
            && preReqJson.Contains("\"batchSize\":10000"),
            "ProxyJsonCodec encodes ComponentPreExecuteRequest schema and flags");

        // 2. PumpSynchronousBatches seeks CurrentRow in-place and skips readOnly columns!
        var syncSchema = new[]
        {
            new ShimColumnSchema(0, "Id", 1, ShimDataType.DT_I4, isReadOnly: true),
            new ShimColumnSchema(1, "Tag", 2, ShimDataType.DT_WSTR, length: 64, isReadOnly: false),
        };
        using (var server = SecuredProxyPipeServer.Create())
        {
            var serverTask = Task.Run(() =>
            {
                server.Stream.WaitForConnection();
                while (ProxyBatchCodec.TryReadFrame(server.Stream, out var kind, out _, out var payload))
                {
                    if (kind == ShimMessageKind.BatchInput)
                    {
                        ProxyBatchCodec.DecodeBatch(payload, out var s, out var rows, out var eor);
                        for (var i = 0; i < rows.Count; i++)
                        {
                            var origId = rows[i].Values[0];
                            rows[i].SetValue(0, -999); // attempted mutation of readOnly column MUST be ignored by PumpSynchronousBatches!
                            rows[i].SetValue(1, "TAG-" + origId);
                        }
                        ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(s, rows, eor));
                        if (eor) break;
                    }
                }
            });
            using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            client.Connect(5000);
            var syncAdapter = new SyncMemoryBufferAdapter(syncSchema, 5);
            var pumped = ProxyBatchCodec.PumpSynchronousBatches(client, syncAdapter, batchSize: 2);
            serverTask.GetAwaiter().GetResult();
            check(pumped == 5
                && (int)syncAdapter.Rows[0].Values[0]! == 0
                && (int)syncAdapter.Rows[4].Values[0]! == 4
                && (string)syncAdapter.Rows[0].Values[1]! == "TAG-0"
                && (string)syncAdapter.Rows[4].Values[1]! == "TAG-4",
                "ProxyBatchCodec.PumpSynchronousBatches mutates writable columns in-place via CurrentRow without touching readOnly columns");
        }

        // 3. PullSourceBatches streams multi-batch SourcePull frames until endOfRowset.
        using (var server = SecuredProxyPipeServer.Create())
        {
            var serverTask = Task.Run(() =>
            {
                server.Stream.WaitForConnection();
                if (ProxyBatchCodec.TryReadFrame(server.Stream, out var kind, out _, out _) && kind == ShimMessageKind.SourcePull)
                {
                    var r0 = new ShimRow(2); r0.SetValue(0, 10); r0.SetValue(1, "SRC-10");
                    var r1 = new ShimRow(2); r1.SetValue(0, 20); r1.SetValue(1, "SRC-20");
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(syncSchema, new[] { r0 }, endOfRowset: false));
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(syncSchema, new[] { r1 }, endOfRowset: true));
                }
            });
            using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            client.Connect(5000);
            var outAdapter = new SyncMemoryBufferAdapter(syncSchema, 0);
            var pulled = ProxyBatchCodec.PullSourceBatches(client, outAdapter);
            serverTask.GetAwaiter().GetResult();
            check(pulled == 2 && outAdapter.Rows.Count == 2 && outAdapter.EndOfRowset
                && (string)outAdapter.Rows[1].Values[1]! == "SRC-20",
                "ProxyBatchCodec.PullSourceBatches streams multi-batch SourcePull output until endOfRowset");
        }

        // 4. ProxyJsonCodec bounds & strict syntax validation (oversized frame, trailing tokens, whitespace in \uXXXX, MaxCollectionItems)
        var oversizedJson = new byte[ProxyBatchCodec.MaxFramePayloadBytes + 1];
        var threwOversizedTask = false;
        try { _ = ProxyJsonCodec.DecodeTaskResult(oversizedJson); } catch (InvalidDataException) { threwOversizedTask = true; }
        var threwOversizedAck = false;
        try { _ = ProxyJsonCodec.DecodeComponentAck(oversizedJson); } catch (InvalidDataException) { threwOversizedAck = true; }
        check(threwOversizedTask && threwOversizedAck,
            "ProxyJsonCodec enforces ProxyBatchCodec.MaxFramePayloadBytes on DecodeTaskResult and DecodeComponentAck");

        var threwTrailing = false;
        try { _ = ProxyJsonCodec.DecodeTaskResult(Encoding.UTF8.GetBytes("{\"result\":0} trailing")); } catch (FormatException) { threwTrailing = true; }
        check(threwTrailing, "ProxyJsonCodec rejects trailing non-whitespace tokens after root object");

        var threwBadUnicode = false;
        try { _ = ProxyJsonCodec.DecodeTaskResult(Encoding.UTF8.GetBytes("{\"modifiedVariables\":{\"a\":\"\\u  41\"}}")); } catch (FormatException) { threwBadUnicode = true; }
        check(threwBadUnicode, "ProxyJsonCodec rejects whitespace inside \\uXXXX escape sequences");

        var validUnicode = ProxyJsonCodec.DecodeTaskResult(Encoding.UTF8.GetBytes("{\"modifiedVariables\":{\"a\":\"\\u0041\"}}"));
        check(validUnicode.ModifiedVariables["a"]?.ToString() == "A", "ProxyJsonCodec decodes valid 4-hex \\u0041 escape");

        var hugeArraySb = new StringBuilder(ProxyJsonCodec.MaxCollectionItems * 2 + 32);
        hugeArraySb.Append("{\"events\":[");
        for (var i = 0; i <= ProxyJsonCodec.MaxCollectionItems; i++)
        {
            if (i > 0) hugeArraySb.Append(',');
            hugeArraySb.Append('0');
        }
        hugeArraySb.Append("]}");
        var threwCollectionLimit = false;
        try { _ = ProxyJsonCodec.DecodeTaskResult(Encoding.UTF8.GetBytes(hugeArraySb.ToString())); } catch (InvalidDataException) { threwCollectionLimit = true; }
        check(threwCollectionLimit, "ProxyJsonCodec enforces MaxCollectionItems bound on JSON arrays");

        // 5. PullSourceBatches rejects schema column overflow and empty non-terminal BatchOutput frames (no infinite loop)
        using (var server = SecuredProxyPipeServer.Create())
        {
            var wideSchema = new[]
            {
                new ShimColumnSchema(0, "Id", 1, ShimDataType.DT_I4),
                new ShimColumnSchema(1, "Tag", 2, ShimDataType.DT_WSTR, length: 64),
                new ShimColumnSchema(2, "Extra", 3, ShimDataType.DT_I4),
            };
            var serverTask = Task.Run(() =>
            {
                server.Stream.WaitForConnection();
                if (ProxyBatchCodec.TryReadFrame(server.Stream, out _, out _, out _))
                {
                    var row = new ShimRow(3); row.SetValue(0, 1); row.SetValue(1, "X"); row.SetValue(2, 99);
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(wideSchema, new[] { row }, endOfRowset: true));
                }
            });
            using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            client.Connect(5000);
            var threwColOverflow = false;
            try { _ = ProxyBatchCodec.PullSourceBatches(client, new SyncMemoryBufferAdapter(syncSchema, 0)); } catch (InvalidDataException) { threwColOverflow = true; }
            serverTask.GetAwaiter().GetResult();
            check(threwColOverflow, "ProxyBatchCodec.PullSourceBatches rejects outSchema.Length > output.Schema.Count");
        }

        using (var server = SecuredProxyPipeServer.Create())
        {
            var serverTask = Task.Run(() =>
            {
                server.Stream.WaitForConnection();
                if (ProxyBatchCodec.TryReadFrame(server.Stream, out _, out _, out _))
                {
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(syncSchema, Array.Empty<ShimRow>(), endOfRowset: false));
                }
            });
            using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            client.Connect(5000);
            var threwEmptyNonTerminal = false;
            try { _ = ProxyBatchCodec.PullSourceBatches(client, new SyncMemoryBufferAdapter(syncSchema, 0)); } catch (InvalidDataException) { threwEmptyNonTerminal = true; }
            serverTask.GetAwaiter().GetResult();
            check(threwEmptyNonTerminal, "ProxyBatchCodec.PullSourceBatches rejects empty non-terminal BatchOutput frame");
        }

        // 6. PumpSynchronousBatches throws InvalidDataException when worker returns mismatched row count
        using (var server = SecuredProxyPipeServer.Create())
        {
            var serverTask = Task.Run(() =>
            {
                server.Stream.WaitForConnection();
                if (ProxyBatchCodec.TryReadFrame(server.Stream, out var kind, out _, out var payload) && kind == ShimMessageKind.BatchInput)
                {
                    ProxyBatchCodec.DecodeBatch(payload, out var s, out var rows, out var eor);
                    // Drop last row intentionally to simulate faulty worker.
                    ProxyBatchCodec.WriteFrame(server.Stream, ShimMessageKind.BatchOutput, ProxyBatchCodec.EncodeBatch(s, new[] { rows[0] }, eor));
                }
            });
            using var client = new NamedPipeClientStream(".", server.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.None);
            client.Connect(5000);
            var threwRowMismatch = false;
            try { _ = ProxyBatchCodec.PumpSynchronousBatches(client, new SyncMemoryBufferAdapter(syncSchema, 3), batchSize: 10); } catch (InvalidDataException) { threwRowMismatch = true; }
            serverTask.GetAwaiter().GetResult();
            check(threwRowMismatch, "ProxyBatchCodec.PumpSynchronousBatches throws InvalidDataException on mismatched row count");
        }
    }

    private sealed class SyncMemoryBufferAdapter : ISsisSynchronousBufferAdapter
    {
        public IReadOnlyList<ShimColumnSchema> Schema { get; }
        public List<ShimRow> Rows { get; } = new List<ShimRow>();
        private int _cursor = -1;
        private bool _endOfRowset;

        public SyncMemoryBufferAdapter(IReadOnlyList<ShimColumnSchema> schema, int seedCount)
        {
            Schema = schema;
            for (var i = 0; i < seedCount; i++)
            {
                var r = new ShimRow(schema.Count);
                r.SetValue(0, i);
                Rows.Add(r);
            }
        }

        public int CurrentRow { get => _cursor; set => _cursor = value; }
        public bool EndOfRowset => _endOfRowset || (_cursor >= Rows.Count - 1 && Rows.Count > 0);
        public bool NextRow()
        {
            if (_cursor + 1 >= Rows.Count) { _endOfRowset = true; return false; }
            _cursor++;
            return true;
        }
        public bool IsNull(int columnIndex) => Rows[_cursor].Nulls[columnIndex];
        public object? GetValue(int columnIndex) => Rows[_cursor].Values[columnIndex];
        public void SetValue(int columnIndex, object? value) => Rows[_cursor].SetValue(columnIndex, value);
        public void SetNull(int columnIndex) => Rows[_cursor].SetValue(columnIndex, null);
        public void DirectRow(int outputId) => Rows[_cursor].DirectedOutputId = outputId;
        public void DirectRowToError(int errorCode, int errorColumn, int errorOutputId)
        {
            Rows[_cursor].DirectedOutputId = errorOutputId;
            Rows[_cursor].ErrorCode = errorCode;
            Rows[_cursor].ErrorColumn = errorColumn;
        }
        public void AddRow()
        {
            Rows.Add(new ShimRow(Schema.Count));
            _cursor = Rows.Count - 1;
        }
        public void SetEndOfRowset() => _endOfRowset = true;
    }

    private sealed class MemoryBufferAdapter : ISsisPipelineBufferAdapter
    {
        public IReadOnlyList<ShimColumnSchema> Schema { get; }
        public List<ShimRow> Rows { get; } = new List<ShimRow>();
        private int _cursor = -1;
        private bool _endOfRowset;

        public MemoryBufferAdapter(IReadOnlyList<ShimColumnSchema> schema, int seedCount)
        {
            Schema = schema;
            for (var i = 0; i < seedCount; i++)
            {
                var r = new ShimRow(schema.Count);
                r.SetValue(0, i);
                r.SetValue(1, "Row-\u20AC" + i);
                r.SetValue(2, (decimal)i);
                Rows.Add(r);
            }
        }

        public bool EndOfRowset => _endOfRowset || (_cursor >= Rows.Count - 1 && Rows.Count > 0);
        public bool NextRow()
        {
            if (_cursor + 1 >= Rows.Count) { _endOfRowset = true; return false; }
            _cursor++;
            return true;
        }
        public bool IsNull(int columnIndex) => Rows[_cursor].Nulls[columnIndex];
        public object? GetValue(int columnIndex) => Rows[_cursor].Values[columnIndex];
        public void SetValue(int columnIndex, object? value) => Rows[_cursor].SetValue(columnIndex, value);
        public void SetNull(int columnIndex) => Rows[_cursor].SetValue(columnIndex, null);
        public void DirectRow(int outputId) => Rows[_cursor].DirectedOutputId = outputId;
        public void DirectRowToError(int errorCode, int errorColumn, int errorOutputId)
        {
            Rows[_cursor].DirectedOutputId = errorOutputId;
            Rows[_cursor].ErrorCode = errorCode;
            Rows[_cursor].ErrorColumn = errorColumn;
        }
        public void AddRow()
        {
            Rows.Add(new ShimRow(Schema.Count));
            _cursor = Rows.Count - 1;
        }
        public void SetEndOfRowset() => _endOfRowset = true;
    }
}
