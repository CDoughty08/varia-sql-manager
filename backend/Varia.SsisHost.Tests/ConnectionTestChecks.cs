using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

internal static class ConnectionTestChecks
{
    public static void Run(Action<bool, string> check)
    {
        CheckDnsSsrfBlocking(check);
        CheckSingleDnsToctouFreeHttpAndSmtp(check);
        CheckAllowedRootsAndJunctionEscape(check);
        CheckExecutionHandlerRemotePolicy(check);
    }

    private static void CheckDnsSsrfBlocking(Action<bool, string> check)
    {
        var strictPolicy = new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: Array.Empty<string>(),
            allowPrivateTargets: false,
            blockedTargetHosts: new[] { "blocked.corp.local" });

        // Unconditionally blocked metadata & link-local IPs (even when allowPrivateTargets=true!).
        var allowPrivatePolicy = new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: Array.Empty<string>(),
            allowPrivateTargets: true);

        var alwaysBlockedIps = new[]
        {
            "169.254.169.254",          // AWS/Azure/GCP IMDS
            "169.254.170.2",            // AWS ECS task metadata
            "::ffff:169.254.169.254",   // IPv4-mapped IPv6 metadata bypass
            "::ffff:169.254.0.1",       // IPv4-mapped IPv6 link-local
            "fe80::1",                  // IPv6 link-local
            "fd00:ec2::254",            // AWS IPv6 IMDS
            "0.0.0.0",                  // Unspecified IPv4
            "224.0.0.1",                // Multicast IPv4
            "ff02::1"                   // Multicast IPv6
        };

        foreach (var raw in alwaysBlockedIps)
        {
            var ip = IPAddress.Parse(raw);
            check(!RemoteHostPolicyGuard.IsAddressAllowed(ip, strictPolicy, out _), $"Strict policy blocks {raw}");
            check(!RemoteHostPolicyGuard.IsAddressAllowed(ip, allowPrivatePolicy, out _), $"AllowPrivate policy still blocks link-local/metadata {raw}");
        }

        // Private / loopback / ULA blocked under strictPolicy, allowed under allowPrivatePolicy.
        var privateIps = new[]
        {
            "127.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "10.0.0.5",
            "::ffff:10.0.0.5",
            "172.16.0.10",
            "192.168.1.20",
            "100.64.0.1",
            "fc00::1",
            "fd12:3456::1"
        };

        foreach (var raw in privateIps)
        {
            var ip = IPAddress.Parse(raw);
            check(!RemoteHostPolicyGuard.IsAddressAllowed(ip, strictPolicy, out _), $"Strict policy blocks private/loopback/ULA {raw}");
            check(RemoteHostPolicyGuard.IsAddressAllowed(ip, allowPrivatePolicy, out _), $"AllowPrivate policy allows {raw}");
        }

        // Public IP is allowed under strictPolicy.
        check(RemoteHostPolicyGuard.IsAddressAllowed(IPAddress.Parse("93.184.216.34"), strictPolicy, out _), "Strict policy allows public IPv4");
        check(RemoteHostPolicyGuard.IsAddressAllowed(IPAddress.Parse("2606:2800:220:1:248:1893:25c8:1946"), strictPolicy, out _), "Strict policy allows public IPv6");

        // Hostname blocklist + multi-record DNS rejection (if ANY record is blocked, reject all).
        var blockedHostRes = RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(
            "api.blocked.corp.local",
            strictPolicy,
            _ => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34") }),
            CancellationToken.None).GetAwaiter().GetResult();
        check(!blockedHostRes.Allowed && blockedHostRes.ErrorCode == "SSRF_BLOCKED", "Blocked hostname suffix rejected with SSRF_BLOCKED");

        var mixedRecordsRes = RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(
            "rebind.example.test",
            strictPolicy,
            _ => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34"), IPAddress.Parse("::ffff:169.254.169.254") }),
            CancellationToken.None).GetAwaiter().GetResult();
        check(!mixedRecordsRes.Allowed && mixedRecordsRes.ErrorCode == "SSRF_BLOCKED", "Multi-record DNS containing IPv4-mapped metadata IP rejected fail-closed");
    }

    private static void CheckSingleDnsToctouFreeHttpAndSmtp(Action<bool, string> check)
    {
        // Spin up a real local ephemeral TcpListener responding to HTTP HEAD and SMTP TCP connect.
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;

        using var serverCts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var serverTask = Task.Run(async () =>
        {
            // Serve 2 connections: 1 HTTP HEAD + 1 SMTP TCP connect.
            for (var i = 0; i < 2; i++)
            {
                using var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                if (i == 0)
                {
                    var stream = client.GetStream();
                    var buf = new byte[512];
                    _ = await stream.ReadAsync(buf, 0, buf.Length, serverCts.Token).ConfigureAwait(false);
                    var reply = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    await stream.WriteAsync(reply, 0, reply.Length, serverCts.Token).ConfigureAwait(false);
                    await stream.FlushAsync(serverCts.Token).ConfigureAwait(false);
                }
            }
        });

        try
        {
            var policy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: true);

            // Simulate DNS rebinding: call #1 returns safe IP (127.0.0.1); call #2 would return metadata 169.254.169.254!
            // Because ConnectionTestHandler resolves DNS ONCE and connects directly to the validated IP,
            // call #2 MUST NEVER happen!
            var httpDnsCalls = 0;
            var httpHandler = new ConnectionTestHandler(
                remotePolicy: policy,
                dnsResolver: _ =>
                {
                    var n = Interlocked.Increment(ref httpDnsCalls);
                    return Task.FromResult(new[] { n == 1 ? IPAddress.Loopback : IPAddress.Parse("169.254.169.254") });
                });

            using var ctx1 = new RequestContext(1, ConnectionTestHandler.MethodName, 5000);
            var httpResult = (Dictionary<string, object?>)httpHandler.HandleAsync(
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "HTTP",
                    ["connectionString"] = $"ServerURL=http://rebind-probe.test:{port}/health",
                    ["timeoutSeconds"] = 5L
                },
                ctx1).GetAwaiter().GetResult();
            check(httpResult["ok"] is true, $"TOCTOU-free direct-IP HTTP HEAD succeeded ({httpResult["message"]})");
            check(httpDnsCalls == 1, $"HTTP HEAD performed exactly 1 DNS resolution (got {httpDnsCalls})");

            // SMTP direct validated-IP connect with single DNS resolution.
            var smtpDnsCalls = 0;
            var smtpHandler = new ConnectionTestHandler(
                remotePolicy: policy,
                dnsResolver: _ =>
                {
                    var n = Interlocked.Increment(ref smtpDnsCalls);
                    return Task.FromResult(new[] { n == 1 ? IPAddress.Loopback : IPAddress.Parse("169.254.169.254") });
                });

            using var ctx2 = new RequestContext(2, ConnectionTestHandler.MethodName, 5000);
            var smtpResult = (Dictionary<string, object?>)smtpHandler.HandleAsync(
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "SMTP",
                    ["connectionString"] = $"SmtpServer=rebind-smtp.test:{port}",
                    ["timeoutSeconds"] = 5L
                },
                ctx2).GetAwaiter().GetResult();
            check(smtpResult["ok"] is true, $"TOCTOU-free direct-IP SMTP connect succeeded ({smtpResult["message"]})");
            check(smtpDnsCalls == 1, $"SMTP connect performed exactly 1 DNS resolution (got {smtpDnsCalls})");

            // Blocked metadata URL via HTTP returns SSRF_BLOCKED cleanly without touching the network.
            var strictHandler = new ConnectionTestHandler(
                remotePolicy: new RemoteHostPolicyOptions(true, Array.Empty<string>(), allowPrivateTargets: false),
                dnsResolver: _ => Task.FromResult(new[] { IPAddress.Parse("::ffff:169.254.169.254") }));
            using var ctx3 = new RequestContext(3, ConnectionTestHandler.MethodName, 5000);
            var blockedHttp = (Dictionary<string, object?>)strictHandler.HandleAsync(
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "HTTP",
                    ["connectionString"] = "ServerURL=http://metadata.internal/latest/meta-data/",
                    ["timeoutSeconds"] = 5L
                },
                ctx3).GetAwaiter().GetResult();
            check(blockedHttp["ok"] is false && (string?)blockedHttp["code"] == "SSRF_BLOCKED", "HTTP to IPv4-mapped metadata returns SSRF_BLOCKED");

            serverTask.Wait(TimeSpan.FromSeconds(5));
        }
        finally
        {
            listener.Stop();
        }
    }

    private static void CheckAllowedRootsAndJunctionEscape(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), "varia-ssishost-roots-" + Guid.NewGuid().ToString("N"));
        var allowed = Path.Combine(temp, "Allowed");
        var sibling = Path.Combine(temp, "AllowedEvil");
        var outside = Path.Combine(temp, "Outside");
        Directory.CreateDirectory(allowed);
        Directory.CreateDirectory(sibling);
        Directory.CreateDirectory(outside);

        var okFile = Path.Combine(allowed, "in.csv");
        var siblingFile = Path.Combine(sibling, "evil.csv");
        var outFile = Path.Combine(outside, "secret.csv");
        File.WriteAllText(okFile, "a,b\n1,2\n");
        File.WriteAllText(siblingFile, "x\n");
        File.WriteAllText(outFile, "secret\n");

        var junction = Path.Combine(allowed, "junc_escape");
        try
        {
            using (var mklink = Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = $"/c mklink /J \"{junction}\" \"{outside}\"",
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            })!)
            {
                mklink.WaitForExit(10_000);
                check(mklink.ExitCode == 0 && Directory.Exists(junction), "Created Windows NTFS junction for escape test");
            }

            var policy = new RemoteHostPolicyOptions(true, new[] { allowed });
            var handler = new ConnectionTestHandler(remotePolicy: policy);

            using var ctx1 = new RequestContext(1, ConnectionTestHandler.MethodName, 5000);
            var rOk = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "FLATFILE", ["connectionString"] = okFile }, ctx1).GetAwaiter().GetResult();
            check(rOk["ok"] is true, "File inside AllowedRoots passes TestFileConnection");

            using var ctx2 = new RequestContext(2, ConnectionTestHandler.MethodName, 5000);
            var rSibling = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "FLATFILE", ["connectionString"] = siblingFile }, ctx2).GetAwaiter().GetResult();
            check(rSibling["ok"] is false && (string?)rSibling["code"] == "POLICY_PATH_DENIED", "Sibling prefix AllowedEvil denied with POLICY_PATH_DENIED");

            using var ctx3 = new RequestContext(3, ConnectionTestHandler.MethodName, 5000);
            var rJunction = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "FLATFILE", ["connectionString"] = Path.Combine(junction, "secret.csv") }, ctx3).GetAwaiter().GetResult();
            check(rJunction["ok"] is false && (string?)rJunction["code"] == "POLICY_PATH_DENIED", "NTFS junction escape denied via GetFinalPathNameByHandleW with POLICY_PATH_DENIED");
        }
        finally
        {
            try { if (Directory.Exists(junction)) Directory.Delete(junction); } catch { }
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    private static void CheckExecutionHandlerRemotePolicy(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), "varia-ssishost-execpolicy-" + Guid.NewGuid().ToString("N"));
        var allowed = Path.Combine(temp, "Allowed");
        var outside = Path.Combine(temp, "Outside");
        Directory.CreateDirectory(allowed);
        Directory.CreateDirectory(outside);

        try
        {
            var outsideFile = Path.Combine(outside, "leak.csv");
            File.WriteAllText(outsideFile, "data");

            var dtsxOutside = $@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""Pkg"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:CreationName=""FLATFILE"" DTS:ObjectName=""FF"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""{outsideFile}"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
</DTS:Executable>";

            var dtsxExecProc = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""Pkg"">
  <DTS:Executables>
    <DTS:Executable DTS:CreationName=""Microsoft.ExecuteProcessTask"" DTS:ObjectName=""RunCmd"" />
  </DTS:Executables>
</DTS:Executable>";

            using var store = new StageStore();
            using var reg = new ExecutionRegistry();
            var loader = new RuntimeAssemblyLoader(new NoBandLocator());
            var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.PolicyAdapters");

            var policy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { allowed },
                allowPrivateTargets: false,
                allowExecuteProcess: false);

            var handler = new ExecutionRunHandler(store, loader, emitter, reg, remotePolicy: policy);

            using var ctx1 = new RequestContext(1, ExecutionRunHandler.MethodName, 5000);
            string? pathErrCode = null;
            try
            {
                handler.HandleAsync(new Dictionary<string, object?>
                {
                    ["trusted"] = true,
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(dtsxOutside))
                }, ctx1).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { pathErrCode = ex.Code; }
            check(pathErrCode == "POLICY_PATH_DENIED", $"ExecutionRunHandler rejects package referencing path outside AllowedRoots (got {pathErrCode})");

            using var ctx2 = new RequestContext(2, ExecutionRunHandler.MethodName, 5000);
            string? taskErrCode = null;
            try
            {
                handler.HandleAsync(new Dictionary<string, object?>
                {
                    ["trusted"] = true,
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(dtsxExecProc))
                }, ctx2).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { taskErrCode = ex.Code; }
            check(taskErrCode == "POLICY_TASK_DENIED", $"ExecutionRunHandler rejects ExecuteProcessTask when allowExecuteProcess=false (got {taskErrCode})");
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    private sealed class NoBandLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public System.Reflection.Assembly LoadBand(string band) => throw new FileNotFoundException("No band");
    }
}
