using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost;

internal static class Program
{
    public const string DefaultRemoteWinFormsPipeName = "Varia.SsisRemoteHost.RemoteWinForms";
    internal const int MaxPipePayloadBytes = 16 * 1024 * 1024 + 256 * 1024;
    private const int PipeConnectTimeoutMs = 10_000;

    public static int Main(string[] args)
    {
        if (TryParseAllowForegroundArgs(args, out var allowPid, out var allowParseError))
        {
            if (allowParseError is not null)
            {
                Console.Error.WriteLine($"varia-ssishost: {allowParseError}");
                return 2;
            }
            return Win32WindowFocus.AllowForegroundForProcess(allowPid) ? 0 : 1;
        }

        if (TryParseRemoteWinFormsArgs(args, out var sessionId, out var pipeName, out var parseError))
        {
            if (parseError is not null)
            {
                Console.Error.WriteLine($"varia-ssishost: {parseError}");
                return 2;
            }
            return RunRemoteWinFormsSession(sessionId!, pipeName ?? DefaultRemoteWinFormsPipeName);
        }

        (Stream Input, Stream Output, TextWriter Diagnostics) protocol;
        try
        {
            protocol = ProtocolStreams.Open();
        }
        catch (IOException)
        {
            Console.Error.WriteLine("varia-ssishost: could not isolate protocol handles.");
            return ProtocolHost.ExitCrash;
        }

        var defaultBand = WindowsManagedDtsLocator.TryGetConfiguredDefaultBand();
        if (defaultBand is not null)
            SsisAssemblyResolver.Shared.ActivateBand(defaultBand);

        using var sta = new StaDispatcher();
        var host = new ProtocolHost(protocol.Input, protocol.Output, () => new SsisHostDispatcher(staDispatcher: sta),
            new HostOptions { Diagnostic = protocol.Diagnostics.WriteLine });
        AppDomain.CurrentDomain.UnhandledException += (_, exArgs) => host.Crash(exArgs.ExceptionObject);
        return host.Run();
    }

    internal static bool TryParseAllowForegroundArgs(string[]? args, out uint processId, out string? error)
    {
        processId = 0;
        error = null;
        if (args is null || args.Length == 0) return false;
        if (!string.Equals(args[0], "--allow-foreground", StringComparison.Ordinal)) return false;
        if (args.Length != 2 || !uint.TryParse(args[1], out var parsed) || parsed == 0)
        {
            error = "Expected a positive process ID for --allow-foreground.";
            return true;
        }
        processId = parsed;
        return true;
    }

    internal static bool TryParseRemoteWinFormsArgs(
        string[]? args,
        out string? sessionId,
        out string? pipeName,
        out string? error,
        bool? allowCustomPipeOverride = null)
    {
        sessionId = null;
        pipeName = null;
        error = null;
        if (args is null || args.Length == 0) return false;

        var sawFlag = false;
        for (var i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--remote-winforms-session", StringComparison.Ordinal))
            {
                sawFlag = true;
                if (i + 1 >= args.Length)
                {
                    error = "Missing value for --remote-winforms-session.";
                    return true;
                }
                sessionId = args[++i];
            }
            else if (string.Equals(args[i], "--pipe", StringComparison.Ordinal))
            {
                if (i + 1 >= args.Length)
                {
                    error = "Missing value for --pipe.";
                    return true;
                }
                pipeName = args[++i];
            }
        }

        if (!sawFlag) return false;

        if (!IsValidOpaqueToken(sessionId, 16, 128))
        {
            error = "Invalid --remote-winforms-session identifier.";
            return true;
        }
        if (pipeName is not null)
        {
            var allowCustomPipe = allowCustomPipeOverride
                ?? string.Equals(Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOW_TEST_PIPE"), "1", StringComparison.Ordinal);
            if (!allowCustomPipe && !string.Equals(pipeName, DefaultRemoteWinFormsPipeName, StringComparison.Ordinal))
            {
                error = "Custom --pipe override is disabled unless VARIA_SSIS_ALLOW_TEST_PIPE=1 is set.";
                return true;
            }
            if (!IsValidPipeName(pipeName))
            {
                error = "Invalid --pipe name.";
                return true;
            }
        }
        return true;
    }

    internal static int RunRemoteWinFormsSession(
        string sessionId,
        string pipeName,
        Func<WinFormsOpenRequest, CancellationToken, Task<WinFormsOpenOutcome>>? customRunner = null)
    {
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        try
        {
            pipe.Connect(PipeConnectTimeoutMs);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"varia-ssishost: could not connect to RemoteApp session pipe ({ex.GetType().Name}).");
            return 1;
        }

        // H5 + H-45: Verify the connected Named Pipe server's identity/owner SID (including non-SYSTEM Windows Service
        // accounts via token service groups or installed VariaSsisRemoteHost service account SID) BEFORE sending sessionId.
        var (serverSid, serverGroupSids) = TryGetPipeServerIdentity(pipe.SafePipeHandle);
        string? currentUserSid = null;
        try
        {
            using var currentIdentity = WindowsIdentity.GetCurrent();
            currentUserSid = currentIdentity.User?.Value;
        }
        catch
        {
            currentUserSid = null;
        }
        var configuredServiceSid = Environment.GetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_SERVICE_SID");
        var installedServiceSid = string.IsNullOrWhiteSpace(configuredServiceSid)
            ? TryLookupInstalledRemoteHostServiceAccountSid()
            : null;
        var expectedVirtualServiceSid = string.IsNullOrWhiteSpace(configuredServiceSid)
            ? TryLookupVariaVirtualServiceSid()
            : null;
        if (!IsTrustedPipeServerSid(serverSid, currentUserSid, configuredServiceSid, serverGroupSids, installedServiceSid, expectedVirtualServiceSid))
        {
            Console.Error.WriteLine("varia-ssishost: refused untrusted RemoteApp Named Pipe server identity.");
            return 4;
        }

        return ExecuteRemoteWinFormsHandoffAsync(pipe, sessionId, customRunner, CancellationToken.None)
            .GetAwaiter()
            .GetResult();
    }

    internal static bool IsTrustedPipeServerSid(
        string? serverSid,
        string? currentUserSid,
        string? configuredServiceSid,
        IReadOnlyCollection<string>? serverGroupSids = null,
        string? installedServiceAccountSid = null,
        string? expectedVirtualServiceSid = null)
    {
        if (string.IsNullOrWhiteSpace(serverSid)) return false;
        var sid = serverSid!.Trim();

        // 1. Explicit allowlist via VARIA_SSIS_REMOTE_HOST_SERVICE_SID overrides all defaults.
        if (!string.IsNullOrWhiteSpace(configuredServiceSid))
        {
            foreach (var part in configuredServiceSid!.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (string.Equals(sid, part.Trim(), StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        // 2. Same-user interactive/local session mode.
        if (!string.IsNullOrWhiteSpace(currentUserSid)
            && string.Equals(sid, currentUserSid!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // 3. Exact installed VariaSsisRemoteHost Windows service account SID (from HKLM\...\Services\VariaSsisRemoteHost\ObjectName).
        if (!string.IsNullOrWhiteSpace(installedServiceAccountSid)
            && string.Equals(sid, installedServiceAccountSid!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // 4. Exact virtual service SID for NT SERVICE\VariaSsisRemoteHost (never wildcard S-1-5-80-* or S-1-5-6!).
        if (!string.IsNullOrWhiteSpace(expectedVirtualServiceSid))
        {
            var pinnedVirtualSid = expectedVirtualServiceSid!.Trim();
            if (string.Equals(sid, pinnedVirtualSid, StringComparison.OrdinalIgnoreCase))
                return true;
            if (serverGroupSids is not null)
            {
                foreach (var g in serverGroupSids)
                {
                    if (!string.IsNullOrWhiteSpace(g)
                        && string.Equals(g.Trim(), pinnedVirtualSid, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }
        }

        // 5. LocalSystem / BUILTIN\Administrators (never wildcard S-1-5-6, S-1-5-80-*, S-1-5-19, or S-1-5-20!).
        if (string.Equals(sid, "S-1-5-18", StringComparison.OrdinalIgnoreCase) // NT AUTHORITY\SYSTEM
            || string.Equals(sid, "S-1-5-32-544", StringComparison.OrdinalIgnoreCase)) // BUILTIN\Administrators
        {
            return true;
        }

        return false;
    }

    internal static (string? UserSid, IReadOnlyList<string> GroupSids) TryGetPipeServerIdentity(SafePipeHandle pipeHandle)
    {
        if (pipeHandle is null || pipeHandle.IsInvalid || pipeHandle.IsClosed)
            return (null, Array.Empty<string>());

        if (GetNamedPipeServerProcessId(pipeHandle, out var serverPid) && serverPid != 0)
        {
            var (sidFromProcess, groups) = TryGetProcessIdentity(serverPid);
            if (!string.IsNullOrEmpty(sidFromProcess))
                return (sidFromProcess, groups);
        }

        return (TryGetPipeServerOwnerSid(pipeHandle), Array.Empty<string>());
    }

    private static string? TryLookupInstalledRemoteHostServiceAccountSid()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\VariaSsisRemoteHost");
            var objName = key?.GetValue("ObjectName") as string;
            if (string.IsNullOrWhiteSpace(objName)) return null;
            var trimmed = objName!.Trim();
            if (string.Equals(trimmed, "LocalSystem", StringComparison.OrdinalIgnoreCase))
                return "S-1-5-18";
            if (trimmed.StartsWith(@".\", StringComparison.Ordinal))
                trimmed = Environment.MachineName + trimmed.Substring(1);
            var account = new NTAccount(trimmed);
            var sid = account.Translate(typeof(SecurityIdentifier)) as SecurityIdentifier;
            return sid?.Value;
        }
        catch
        {
            return null;
        }
    }

    private static string? TryLookupVariaVirtualServiceSid()
    {
        try
        {
            var account = new NTAccount(@"NT SERVICE\VariaSsisRemoteHost");
            var sid = account.Translate(typeof(SecurityIdentifier)) as SecurityIdentifier;
            return sid?.Value;
        }
        catch
        {
            return null;
        }
    }

    internal static string? TryGetPipeServerOwnerSid(SafePipeHandle pipeHandle)
    {
        if (pipeHandle is null || pipeHandle.IsInvalid || pipeHandle.IsClosed) return null;

        // First try server process token SID via GetNamedPipeServerProcessId.
        if (GetNamedPipeServerProcessId(pipeHandle, out var serverPid) && serverPid != 0)
        {
            var sidFromProcess = TryGetProcessUserSid(serverPid);
            if (!string.IsNullOrEmpty(sidFromProcess)) return sidFromProcess;
        }

        // Fallback for non-elevated RDS user connecting to a privileged service PID where OpenProcess returns ACCESS_DENIED:
        // inspect the kernel pipe object's own security descriptor Owner SID directly.
        var securityDescriptor = IntPtr.Zero;
        try
        {
            var err = GetSecurityInfo(
                pipeHandle,
                SeKernelObject,
                OwnerSecurityInformation,
                out var ownerSidPtr,
                out _,
                out _,
                out _,
                out securityDescriptor);
            if (err == 0 && ownerSidPtr != IntPtr.Zero)
                return new SecurityIdentifier(ownerSidPtr).Value;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (securityDescriptor != IntPtr.Zero) LocalFree(securityDescriptor);
        }
        return null;
    }

    private static (string? UserSid, IReadOnlyList<string> GroupSids) TryGetProcessIdentity(uint pid)
    {
        var processHandle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (processHandle == IntPtr.Zero) return (null, Array.Empty<string>());

        var tokenHandle = IntPtr.Zero;
        var tokenInfoPtr = IntPtr.Zero;
        var groupInfoPtr = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(processHandle, TokenQuery, out tokenHandle) || tokenHandle == IntPtr.Zero)
                return (null, Array.Empty<string>());
            _ = GetTokenInformation(tokenHandle, TokenUserInfoClass, IntPtr.Zero, 0, out var requiredLen);
            if (requiredLen == 0) return (null, Array.Empty<string>());
            tokenInfoPtr = Marshal.AllocHGlobal((int)requiredLen);
            if (!GetTokenInformation(tokenHandle, TokenUserInfoClass, tokenInfoPtr, requiredLen, out _))
                return (null, Array.Empty<string>());
            var sidPtr = Marshal.ReadIntPtr(tokenInfoPtr);
            var userSid = sidPtr == IntPtr.Zero ? null : new SecurityIdentifier(sidPtr).Value;

            var groups = new List<string>();
            _ = GetTokenInformation(tokenHandle, TokenGroupsInfoClass, IntPtr.Zero, 0, out var groupLen);
            if (groupLen >= (uint)IntPtr.Size)
            {
                groupInfoPtr = Marshal.AllocHGlobal((int)groupLen);
                if (GetTokenInformation(tokenHandle, TokenGroupsInfoClass, groupInfoPtr, groupLen, out _))
                {
                    var count = Marshal.ReadInt32(groupInfoPtr);
                    var offset = IntPtr.Size; // DWORD GroupCount + padding to pointer alignment on x64
                    var entrySize = IntPtr.Size * 2; // PSID + DWORD Attributes (+ 4-byte padding on x64)
                    for (var i = 0; i < count && offset + entrySize <= (int)groupLen; i++)
                    {
                        var gSidPtr = Marshal.ReadIntPtr(groupInfoPtr, offset);
                        var gAttrs = (uint)Marshal.ReadInt32(groupInfoPtr, offset + IntPtr.Size);
                        if (gSidPtr != IntPtr.Zero && (gAttrs & SeGroupEnabled) != 0)
                        {
                            try { groups.Add(new SecurityIdentifier(gSidPtr).Value); } catch { }
                        }
                        offset += entrySize;
                    }
                }
            }

            return (userSid, groups);
        }
        catch
        {
            return (null, Array.Empty<string>());
        }
        finally
        {
            if (groupInfoPtr != IntPtr.Zero) Marshal.FreeHGlobal(groupInfoPtr);
            if (tokenInfoPtr != IntPtr.Zero) Marshal.FreeHGlobal(tokenInfoPtr);
            if (tokenHandle != IntPtr.Zero) CloseHandle(tokenHandle);
            CloseHandle(processHandle);
        }
    }

    private static string? TryGetProcessUserSid(uint pid) => TryGetProcessIdentity(pid).UserSid;

    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint TokenQuery = 0x0008;
    private const int TokenUserInfoClass = 1;
    private const int TokenGroupsInfoClass = 2;
    private const uint SeGroupEnabled = 0x00000004;
    private const int SeKernelObject = 6;
    private const uint OwnerSecurityInformation = 0x00000001;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint serverProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(
        IntPtr tokenHandle,
        int tokenInformationClass,
        IntPtr tokenInformation,
        uint tokenInformationLength,
        out uint returnLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetSecurityInfo(
        SafePipeHandle handle,
        int objectType,
        uint securityInfo,
        out IntPtr sidOwner,
        out IntPtr sidGroup,
        out IntPtr dacl,
        out IntPtr sacl,
        out IntPtr securityDescriptor);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    internal static async Task<int> ExecuteRemoteWinFormsHandoffAsync(
        Stream pipeStream,
        string sessionId,
        Func<WinFormsOpenRequest, CancellationToken, Task<WinFormsOpenOutcome>>? customRunner,
        CancellationToken ct)
    {
        if (pipeStream is null) throw new ArgumentNullException(nameof(pipeStream));
        if (!IsValidOpaqueToken(sessionId, 16, 128)) return 2;

        byte[]? claimBytes = null;
        byte[]? jobBytes = null;
        byte[]? responseBytes = null;
        try
        {
            // 1. Send opaque sessionId claim (zero secrets on command line; server verifies exact peer Windows user SID!).
            claimBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = sessionId
            }, sensitive: false);
            await WriteLengthPrefixedAsync(pipeStream, claimBytes, ct).ConfigureAwait(false);

            // 2. Receive job payload from Varia.SsisRemoteHost over ACL'd Named Pipe.
            jobBytes = await ReadLengthPrefixedAsync(pipeStream, MaxPipePayloadBytes, ct).ConfigureAwait(false);
            if (jobBytes is null) return 1;

            var jobObj = MsgPackReader.DecodeControl(jobBytes);
            SecureBuffer.Zero(jobBytes);
            jobBytes = null;

            if (jobObj is not Dictionary<string, object?> jobMap) return 1;
            if (!jobMap.TryGetValue("ok", out var okObj) || okObj is not true)
            {
                var errCode = jobMap.TryGetValue("code", out var c) ? c as string : "DENIED";
                Console.Error.WriteLine($"varia-ssishost: remote session rejected ({errCode}).");
                return 3;
            }

            var targetKind = jobMap.TryGetValue("targetKind", out var tk) ? tk as string : null;
            var targetBand = jobMap.TryGetValue("targetBand", out var tb) ? tb as string : null;
            var packageXml = jobMap.TryGetValue("packageXml", out var px) ? px as string : null;
            if (string.IsNullOrWhiteSpace(targetKind) || string.IsNullOrWhiteSpace(targetBand) || string.IsNullOrWhiteSpace(packageXml))
            {
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = "INVALID_PARAMS",
                    ["message"] = "RemoteApp session job payload is incomplete."
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 2;
            }

            var packagePassword = jobMap.TryGetValue("packagePassword", out var pp) ? pp as string : null;
            var request = new WinFormsOpenRequest(
                sessionId,
                targetKind!,
                targetBand!,
                packageXml!,
                jobMap.TryGetValue("taskId", out var tid) ? tid as string : null,
                jobMap.TryGetValue("taskRefId", out var tref) ? tref as string : null,
                jobMap.TryGetValue("taskName", out var tname) ? tname as string : null,
                jobMap.TryGetValue("componentId", out var cid) ? cid as string : null,
                jobMap.TryGetValue("componentName", out var cname) ? cname as string : null,
                packagePassword);

            WinFormsOpenOutcome outcome;
            try
            {
                // P0-06 + P1-55 + H-45: Enforce encryption fail-closed and remote-host policy (from trusted Named Pipe payload
                // because RDS-launched RemoteApp processes do not inherit Varia.SsisRemoteHost's environment variables!).
                // Tier 2B RDS RemoteApp runs inside the authenticated Windows AD user's own RDS session and may explicitly
                // opt into DPAPI UserKey forwarding when granted by the server-SID-verified Named Pipe payload.
                var effectivePolicy = ResolvePipeRemotePolicy(jobMap);
                var requestedAllowUserKey = jobMap.TryGetValue("allowUserKey", out var aukObj) && aukObj is true;
                var allowRemoteAppUserKey = Handlers.MetadataRefreshHandler.ResolveAllowRemoteAppUserKey(
                    isRemoteAppPipeSession: true,
                    requestedAllowUserKey: requestedAllowUserKey);
                Handlers.MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                    packageXml!,
                    packagePassword,
                    allowLocalUserKey: allowRemoteAppUserKey,
                    operationLabel: "opening the remote Windows SSIS editor");
                RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(
                    packageXml!,
                    effectivePolicy,
                    allowEncryptedForPostLoadValidation: customRunner is null);

                if (customRunner is not null)
                {
                    outcome = await customRunner(request, ct).ConfigureAwait(false);
                }
                else
                {
                    var defaultBand = WindowsManagedDtsLocator.TryGetConfiguredDefaultBand();
                    if (defaultBand is not null)
                        SsisAssemblyResolver.Shared.ActivateBand(defaultBand);

                    using var sta = new StaDispatcher();
                    var locator = new WindowsManagedDtsLocator();
                    var loader = new RuntimeAssemblyLoader(locator);
                    var emitter = new DynamicAdapterEmitter();
                    var tracker = new WinFormsModalTracker();
                    var focus = new Win32WindowFocus();
                    var runner = new WinFormsEditorRunner(loader, emitter, sta, tracker, focus, effectivePolicy);
                    outcome = await runner.RunAsync(request, ct).ConfigureAwait(false);
                }
            }
            catch (RequestException reqEx)
            {
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = reqEx.Code,
                    ["message"] = reqEx.Message
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 1;
            }
            catch (Exception ex)
            {
                var secrets = string.IsNullOrEmpty(packagePassword) ? null : new[] { packagePassword! };
                var dpapiMessage = Handlers.DtsLoadErrorFormatter.TryFormatDpapiFailure(ex, Array.Empty<string>(), secrets);
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = dpapiMessage is not null ? "SSIS_UNSUPPORTED_PROTECTION_LEVEL" : "BACKEND_ERROR",
                    ["message"] = dpapiMessage ?? $"The Windows SSIS editor in the RemoteApp failed ({ex.GetType().Name})."
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 1;
            }

            // 3. Send mutated XML back over the Named Pipe and zero all sensitive wire buffers in finally.
            var reply = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["changed"] = outcome.Changed,
                ["cancelled"] = outcome.Cancelled,
                ["dialogResult"] = outcome.DialogResult
            };
            if (outcome.UpdatedXml is not null) reply["updatedXml"] = outcome.UpdatedXml;
            if (outcome.Warnings.Count > 0)
            {
                var list = new List<object?>(outcome.Warnings.Count);
                for (var i = 0; i < outcome.Warnings.Count; i++) list.Add(outcome.Warnings[i]);
                reply["warnings"] = list;
            }
            if (outcome.Errors.Count > 0)
            {
                var list = new List<object?>(outcome.Errors.Count);
                for (var i = 0; i < outcome.Errors.Count; i++) list.Add(outcome.Errors[i]);
                reply["errors"] = list;
            }

            responseBytes = EncodePipeMap(reply, sensitive: true);
            await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
            return 0;
        }
        finally
        {
            if (claimBytes is not null) SecureBuffer.Zero(claimBytes);
            if (jobBytes is not null) SecureBuffer.Zero(jobBytes);
            if (responseBytes is not null) SecureBuffer.Zero(responseBytes);
        }
    }

    internal static RemoteHostPolicyOptions ResolvePipeRemotePolicy(Dictionary<string, object?> jobMap)
    {
        if (jobMap.TryGetValue("policy", out var policyObj) && policyObj is Dictionary<string, object?> policyMap)
        {
            var roots = new List<string>();
            if (policyMap.TryGetValue("allowedRoots", out var rootsObj) && rootsObj is List<object?> rootsList)
            {
                foreach (var item in rootsList)
                {
                    if (item is string s && !string.IsNullOrWhiteSpace(s))
                        roots.Add(s.Trim());
                }
            }
            var blocked = new List<string>();
            if (policyMap.TryGetValue("blockedTargetHosts", out var blockedObj) && blockedObj is List<object?> blockedList)
            {
                foreach (var item in blockedList)
                {
                    if (item is string s && !string.IsNullOrWhiteSpace(s))
                        blocked.Add(s.Trim());
                }
            }
            var allowPrivate = policyMap.TryGetValue("allowPrivateTargets", out var ap) && ap is true;
            var allowExecProc = policyMap.TryGetValue("allowExecuteProcess", out var ae) && ae is true;
            var allowScript = policyMap.TryGetValue("allowScriptTasks", out var asc) && asc is true;
            var allowUnrestricted = policyMap.TryGetValue("allowUnrestrictedFilePaths", out var au) && au is true;
            return new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: roots,
                allowPrivateTargets: allowPrivate,
                allowExecuteProcess: allowExecProc,
                blockedTargetHosts: blocked,
                allowScriptTasks: allowScript,
                allowUnrestrictedFilePaths: allowUnrestricted);
        }

        // H-45: Fail CLOSED (deny-all remote host policy) when "policy" is omitted in pipe mode!
        return new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: Array.Empty<string>(),
            allowPrivateTargets: false,
            allowExecuteProcess: false,
            blockedTargetHosts: Array.Empty<string>(),
            allowScriptTasks: false,
            allowUnrestrictedFilePaths: false);
    }

    internal static byte[] EncodePipeMap(Dictionary<string, object?> map, bool sensitive)
    {
        using var writer = new MsgPackWriter(256, sensitive);
        writer.WriteValue(map, depth: 0);
        return writer.ToArray();
    }

    internal static async Task WriteLengthPrefixedAsync(Stream stream, byte[] payload, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        FrameHeader.WriteUInt32LittleEndian(lenBuf, 0, (uint)payload.Length);
        await stream.WriteAsync(lenBuf, 0, 4, ct).ConfigureAwait(false);
        if (payload.Length > 0)
            await stream.WriteAsync(payload, 0, payload.Length, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    internal static async Task<byte[]?> ReadLengthPrefixedAsync(Stream stream, int maxBytes, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        var readLen = await ReadExactOrEofAsync(stream, lenBuf, 4, ct).ConfigureAwait(false);
        if (readLen == 0) return null;
        if (readLen < 4) throw new IOException("Truncated Named Pipe length prefix.");
        var length = FrameHeader.ReadUInt32LittleEndian(lenBuf, 0);
        if (length == 0 || length > (uint)maxBytes)
            throw new IOException("Named Pipe payload length out of bounds.");
        var payload = new byte[length];
        var got = await ReadExactOrEofAsync(stream, payload, (int)length, ct).ConfigureAwait(false);
        if (got < (int)length)
        {
            SecureBuffer.Zero(payload);
            throw new IOException("Truncated Named Pipe payload.");
        }
        return payload;
    }

    private static async Task<int> ReadExactOrEofAsync(Stream stream, byte[] buffer, int count, CancellationToken ct)
    {
        var total = 0;
        while (total < count)
        {
            var n = await stream.ReadAsync(buffer, total, count - total, ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    private static bool IsValidOpaqueToken(string? value, int minLen, int maxLen)
    {
        if (string.IsNullOrEmpty(value) || value!.Length < minLen || value.Length > maxLen) return false;
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'))
                return false;
        }
        return true;
    }

    private static bool IsValidPipeName(string value)
    {
        if (value.Length == 0 || value.Length > 128) return false;
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_'))
                return false;
        }
        return true;
    }
}
