using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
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
            "fd00:ec2::254%1",          // C4: IPv6 Zone-ID AWS IMDS bypass!
            "::1%1",                    // C4: IPv6 Zone-ID loopback bypass!
            "::%1",                     // C4: IPv6 Zone-ID unspecified bypass!
            "fe80::1%2",                // C4: IPv6 Zone-ID link-local!
            "64:ff9b::169.254.169.254", // C4: NAT64 embedded metadata!
            "::ffff:0:169.254.169.254", // C4: SIIT embedded metadata!
            "::169.254.169.254",        // C4: IPv4-compatible embedded metadata!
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

        // C4: Zone-ID literal in ResolveAndValidateTargetAsync is rejected unconditionally.
        var zoneRes = RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(
            "[fd00:ec2::254%1]",
            allowPrivatePolicy,
            null,
            CancellationToken.None).GetAwaiter().GetResult();
        check(!zoneRes.Allowed && zoneRes.ErrorCode == "SSRF_BLOCKED", "Bracketed IPv6 zone-ID target rejected with SSRF_BLOCKED");

        // C4: OLEDB / EXCEL / FTP / ADO.NET / Custom SSRF & AllowedRoots enforcement!
        var strictHandler = new ConnectionTestHandler(
            remotePolicy: strictPolicy,
            dnsResolver: h => Task.FromResult(new[] { IPAddress.Parse("169.254.169.254") }));

        using var ctxOleDb = new RequestContext(10, ConnectionTestHandler.MethodName, 5000);
        var oleDbSsrf = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "OLEDB",
                ["connectionString"] = "Provider=MSOLEDBSQL;Data Source=metadata-sql.internal,1433;Initial Catalog=master;"
            }, ctxOleDb).GetAwaiter().GetResult();
        check(oleDbSsrf["ok"] is false && (string?)oleDbSsrf["code"] == "SSRF_BLOCKED", "OLEDB targeting metadata IP returns SSRF_BLOCKED");

        using var ctxFtp = new RequestContext(11, ConnectionTestHandler.MethodName, 5000);
        var ftpSsrf = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "FTP",
                ["connectionString"] = "ServerName=169.254.169.254;ServerPort=21;"
            }, ctxFtp).GetAwaiter().GetResult();
        check(ftpSsrf["ok"] is false && (string?)ftpSsrf["code"] == "SSRF_BLOCKED", "FTP targeting metadata IP returns SSRF_BLOCKED");

        using var ctxAdo = new RequestContext(12, ConnectionTestHandler.MethodName, 5000);
        var adoSsrf = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "ADO.NET:System.Data.SqlClient.SqlConnection",
                ["connectionString"] = "Server=10.0.0.5,1433;Database=master;"
            }, ctxAdo).GetAwaiter().GetResult();
        check(adoSsrf["ok"] is false && (string?)adoSsrf["code"] == "SSRF_BLOCKED", "ADO.NET targeting internal RFC1918 IP returns SSRF_BLOCKED");

        using var ctxUnknown = new RequestContext(13, ConnectionTestHandler.MethodName, 5000);
        var unknownCustom = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "CUSTOM_OPAQUE_PROVIDER",
                ["connectionString"] = "OpaqueBlob=xyz"
            }, ctxUnknown).GetAwaiter().GetResult();
        check(unknownCustom["ok"] is false && (string?)unknownCustom["code"] == "POLICY_CONNECTION_DENIED", "Unrecognized custom provider with unverifiable target fails closed");

        // H1: Duplicate / alias connection-string key bypass regressions (last-wins providers!).
        using var ctxDupOleDb = new RequestContext(14, ConnectionTestHandler.MethodName, 5000);
        var dupOleDb = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "OLEDB",
                ["connectionString"] = "Provider=MSOLEDBSQL;Data Source=93.184.216.34;Data Source=169.254.169.254;"
            }, ctxDupOleDb).GetAwaiter().GetResult();
        check(dupOleDb["ok"] is false && (string?)dupOleDb["code"] == "SSRF_BLOCKED", "H1: Duplicate OLEDB Data Source with trailing metadata IP returns SSRF_BLOCKED");

        using var ctxAliasAdo = new RequestContext(15, ConnectionTestHandler.MethodName, 5000);
        var aliasAdo = (Dictionary<string, object?>)strictHandler.HandleAsync(
            new Dictionary<string, object?>
            {
                ["creationName"] = "ADO.NET:System.Data.SqlClient.SqlConnection",
                ["connectionString"] = "Server=93.184.216.34;Network Address=169.254.169.254;"
            }, ctxAliasAdo).GetAwaiter().GetResult();
        check(aliasAdo["ok"] is false && (string?)aliasAdo["code"] == "SSRF_BLOCKED", "H1: Alias Server + Network Address=169.254.169.254 returns SSRF_BLOCKED");

        // H2: Pre-GetFileAttributesW UNC guard blocks both \\ and // UNC paths instantaneously (zero SMB/NTLMv2 relay!).
        var uncWatch = Stopwatch.StartNew();
        foreach (var (cn, cs, label) in new[]
        {
            ("FILE", @"\\192.0.2.1\share\secret.csv", "FILE backslash UNC"),
            ("FILE", "//192.0.2.1/share/secret.csv", "FILE forward-slash UNC"),
            ("EXCEL", @"Provider=Microsoft.ACE.OLEDB.16.0;Data Source=\\192.0.2.1\share\book.xlsx;", "EXCEL backslash UNC"),
            ("EXCEL", "Provider=Microsoft.ACE.OLEDB.16.0;Data Source=//192.0.2.1/share/book.xlsx;", "EXCEL forward-slash UNC"),
            ("CUSTOM_FILE", @"FileName=//192.0.2.1/share/x.dat;", "Custom FileName forward-slash UNC")
        })
        {
            using var ctxUnc = new RequestContext(16, ConnectionTestHandler.MethodName, 5000);
            var rUnc = (Dictionary<string, object?>)strictHandler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = cn, ["connectionString"] = cs }, ctxUnc).GetAwaiter().GetResult();
            check(rUnc["ok"] is false && (string?)rUnc["code"] == "SSRF_BLOCKED", $"H2: {label} blocked with SSRF_BLOCKED");
        }
        uncWatch.Stop();
        check(uncWatch.ElapsedMilliseconds < 1000, $"H2: All 5 UNC blocks completed in {uncWatch.ElapsedMilliseconds} ms (proving zero outbound SMB TCP/445 attempts)");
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

            // C4: MULTIFILE: pipe-delimited path escaping AllowedRoots denied!
            using var ctxMulti = new RequestContext(4, ConnectionTestHandler.MethodName, 5000);
            var rMulti = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "MULTIFILE:1", ["connectionString"] = okFile + "|" + outFile }, ctxMulti).GetAwaiter().GetResult();
            check(rMulti["ok"] is false && (string?)rMulti["code"] == "POLICY_PATH_DENIED", "MULTIFILE: with one path outside AllowedRoots denied with POLICY_PATH_DENIED");

            // C4: EXCEL outside AllowedRoots denied!
            using var ctxExcel = new RequestContext(5, ConnectionTestHandler.MethodName, 5000);
            var rExcel = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "EXCEL", ["connectionString"] = $"Provider=Microsoft.ACE.OLEDB.16.0;Data Source={outFile};" }, ctxExcel).GetAwaiter().GetResult();
            check(rExcel["ok"] is false && (string?)rExcel["code"] == "POLICY_PATH_DENIED", "EXCEL Data Source outside AllowedRoots denied with POLICY_PATH_DENIED");

            // H1: Duplicate EXCEL Data Source (allowed first, outside second!) MUST be denied!
            using var ctxDupExcel = new RequestContext(51, ConnectionTestHandler.MethodName, 5000);
            var rDupExcel = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "EXCEL", ["connectionString"] = $"Provider=Microsoft.ACE.OLEDB.16.0;Data Source={okFile};Data Source={outFile};" }, ctxDupExcel).GetAwaiter().GetResult();
            check(rDupExcel["ok"] is false && (string?)rDupExcel["code"] == "POLICY_PATH_DENIED", "H1: Duplicate EXCEL Data Source with trailing outside path denied with POLICY_PATH_DENIED");

            // H1: Custom provider with allowed FileName + blocked ServerName MUST be denied!
            using var ctxCombo = new RequestContext(52, ConnectionTestHandler.MethodName, 5000);
            var rCombo = (Dictionary<string, object?>)handler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "CUSTOM_MIX", ["connectionString"] = $"FileName={okFile};ServerName=169.254.169.254;" }, ctxCombo).GetAwaiter().GetResult();
            check(rCombo["ok"] is false && (string?)rCombo["code"] == "SSRF_BLOCKED", "H1: Custom provider with allowed FileName + blocked ServerName returns SSRF_BLOCKED");

            // H4: Forward-slash device prefixes & ADS denied even when AllowedRoots is empty!
            var emptyRootsHandler = new ConnectionTestHandler(remotePolicy: new RemoteHostPolicyOptions(true, Array.Empty<string>()));
            using var ctxDev = new RequestContext(6, ConnectionTestHandler.MethodName, 5000);
            var rDev = (Dictionary<string, object?>)emptyRootsHandler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "FILE", ["connectionString"] = "//?/C:/Windows/win.ini" }, ctxDev).GetAwaiter().GetResult();
            check(rDev["ok"] is false && (string?)rDev["code"] == "PATH_VIOLATION", "Forward-slash //?/ device prefix denied");

            using var ctxAds = new RequestContext(7, ConnectionTestHandler.MethodName, 5000);
            var rAds = (Dictionary<string, object?>)emptyRootsHandler.HandleAsync(
                new Dictionary<string, object?> { ["creationName"] = "FILE", ["connectionString"] = okFile + ":ads" }, ctxAds).GetAwaiter().GetResult();
            check(rAds["ok"] is false && (string?)rAds["code"] == "POLICY_PATH_DENIED", "NTFS ADS denied under remote policy even when AllowedRoots is empty");

            // H4: Dangling NTFS junction (delete target dir after creating junction) MUST fail closed!
            var danglingTarget = Path.Combine(temp, "DanglingOutside");
            Directory.CreateDirectory(danglingTarget);
            var danglingJunction = Path.Combine(allowed, "dangling_junc");
            using (var mkDangling = Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = $"/c mklink /J \"{danglingJunction}\" \"{danglingTarget}\"",
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            })!)
            {
                mkDangling.WaitForExit(10_000);
                check(mkDangling.ExitCode == 0, "Created junction for dangling-link test");
            }
            Directory.Delete(danglingTarget);
            try
            {
                using var ctxDangling = new RequestContext(8, ConnectionTestHandler.MethodName, 5000);
                var rDangling = (Dictionary<string, object?>)handler.HandleAsync(
                    new Dictionary<string, object?> { ["creationName"] = "FLATFILE", ["connectionString"] = Path.Combine(danglingJunction, "new.csv") }, ctxDangling).GetAwaiter().GetResult();
                check(rDangling["ok"] is false && (string?)rDangling["code"] == "POLICY_PATH_DENIED", "Dangling NTFS junction fails closed with POLICY_PATH_DENIED");
            }
            finally
            {
                try { if (Directory.Exists(danglingJunction)) Directory.Delete(danglingJunction); } catch { }
            }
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
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""Pkg"" DTS:ProtectionLevel=""0"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:CreationName=""FLATFILE"" DTS:ObjectName=""FF"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""{outsideFile}"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
</DTS:Executable>";

            var dtsxExecProc = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""Pkg"" DTS:ProtectionLevel=""0"">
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

            // H3: Legacy DTSX1 ExecutableType="Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess, ..." also blocked!
            var dtsxLegacyExecProc = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""Pkg"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess, Microsoft.SqlServer.ExecProcTask"" DTS:ObjectName=""LegacyRun"" />
  </DTS:Executables>
</DTS:Executable>";
            string? legacyErrCode = null;
            try { RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(dtsxLegacyExecProc, policy); }
            catch (RequestException ex) { legacyErrCode = ex.Code; }
            check(legacyErrCode == "POLICY_TASK_DENIED", $"Legacy DTSX1 ExecuteProcess ExecutableType blocked (got {legacyErrCode})");

            // H3: ValidateHandler & MetadataRefreshHandler enforce RemoteHostPolicyGuard before ManagedDTS!
            var validateHandler = new ValidateHandler(store, loader, emitter, remotePolicy: policy);
            using var ctxVal = new RequestContext(3, ValidateHandler.MethodName, 5000);
            string? valErrCode = null;
            try
            {
                validateHandler.HandleAsync(new Dictionary<string, object?>
                {
                    ["trusted"] = true,
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(dtsxOutside))
                }, ctxVal).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { valErrCode = ex.Code; }
            check(valErrCode == "POLICY_PATH_DENIED", $"ValidateHandler enforces AllowedRoots fail-closed (got {valErrCode})");

            var metaHandler = new MetadataRefreshHandler(store, loader, remotePolicy: policy);
            using var ctxMeta = new RequestContext(4, MetadataRefreshHandler.MethodName, 5000);
            string? metaErrCode = null;
            try
            {
                metaHandler.HandleAsync(new Dictionary<string, object?>
                {
                    ["trusted"] = true,
                    ["taskId"] = "DataFlow1",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(dtsxOutside))
                }, ctxMeta).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { metaErrCode = ex.Code; }
            check(metaErrCode == "POLICY_PATH_DENIED", $"MetadataRefreshHandler enforces AllowedRoots fail-closed (got {metaErrCode})");

            // H3: Post-decrypt / post-load runtime ManagedDTS package inspection catches decrypted connections & tasks!
            var fakeDecryptedPkg = new FakeLoadedPackage(
                connections: new[] { new FakeConnectionManager("FLATFILE", outsideFile) },
                executables: Array.Empty<object>());
            string? postLoadPathErr = null;
            try { RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(fakeDecryptedPkg, policy); }
            catch (RequestException ex) { postLoadPathErr = ex.Code; }
            check(postLoadPathErr == "POLICY_PATH_DENIED", $"Post-decrypt ValidateLoadedManagedDtsPackage blocks outside FLATFILE connection (got {postLoadPathErr})");

            var fakeDecryptedExecProcPkg = new FakeLoadedPackage(
                connections: Array.Empty<object>(),
                executables: new[] { new FakeTaskHost("Microsoft.ExecuteProcessTask") });
            string? postLoadTaskErr = null;
            try { RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(fakeDecryptedExecProcPkg, policy); }
            catch (RequestException ex) { postLoadTaskErr = ex.Code; }
            check(postLoadTaskErr == "POLICY_TASK_DENIED", $"Post-decrypt ValidateLoadedManagedDtsPackage blocks ExecuteProcessTask (got {postLoadTaskErr})");

            // M2: Bounded decompression check rejects sibling zip-bomb .dtsx inside .ispac with TOO_LARGE!
            using var bombMs = new MemoryStream();
            using (var zip = new ZipArchive(bombMs, ZipArchiveMode.Create, leaveOpen: true))
            {
                var mainEntry = zip.CreateEntry("Main.dtsx");
                using (var sw = new StreamWriter(mainEntry.Open(), Encoding.UTF8))
                    sw.Write("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />");

                var bombEntry = zip.CreateEntry("Bomb.dtsx", CompressionLevel.Optimal);
                using (var sw = new StreamWriter(bombEntry.Open(), Encoding.UTF8))
                {
                    sw.Write("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\">");
                    sw.Write(new string(' ', 200 * 1024));
                    sw.Write("</DTS:Executable>");
                }
            }
            var bombBytes = bombMs.ToArray();
            string? bombErr = null;
            try
            {
                RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(
                    bombBytes,
                    bombBytes.Length,
                    policy,
                    maxEntryBytes: 64 * 1024,
                    maxCumulativeBytes: 128 * 1024);
            }
            catch (RequestException ex) { bombErr = ex.Code; }
            check(bombErr == "TOO_LARGE", $"M2: Sibling .dtsx zip-bomb inside .ispac rejected with TOO_LARGE (got {bombErr})");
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

    private sealed class FakeLoadedPackage
    {
        public FakeLoadedPackage(object[] connections, object[] executables)
        {
            Connections = connections;
            Executables = executables;
        }
        public object[] Connections { get; }
        public object[] Executables { get; }
    }

    private sealed class FakeConnectionManager
    {
        public FakeConnectionManager(string creationName, string connectionString)
        {
            CreationName = creationName;
            ConnectionString = connectionString;
        }
        public string CreationName { get; }
        public string ConnectionString { get; }
    }

    private sealed class FakeTaskHost
    {
        public FakeTaskHost(string creationName) => CreationName = creationName;
        public string CreationName { get; }
    }
}
