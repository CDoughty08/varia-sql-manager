using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.ServiceProcess;
using Microsoft.Win32;

namespace Varia.SsisRemoteHost;

public sealed record SsisBandCapability(
    string Band,
    string SqlVersionLabel,
    bool Installed,
    string? InstallPath);

public sealed record SessionEnvironmentInfo(
    uint SessionId,
    bool IsSession0,
    bool IsInteractiveUserSession,
    bool IsWindowsServer,
    bool IsRdsRemoteAppSupported);

public sealed record RemoteHostCapabilities(
    string HostVersion,
    string Os,
    string Arch,
    string MachineName,
    string Mode,
    IReadOnlyList<SsisBandCapability> SsisBands,
    string? HighestSsisBand,
    bool Supports64BitRuntime,
    bool Supports32BitRuntime,
    IReadOnlyList<string> InstalledOleDbProviders,
    IReadOnlyList<string> InstalledExtensions,
    bool MsdtcAvailable,
    uint SessionId,
    bool IsSession0,
    bool IsInteractiveUserSession,
    bool RdsRemoteAppSupported,
    IReadOnlyList<string> RemoteWinFormsModes);

public interface IHostEnvironmentProbe
{
    IReadOnlyList<SsisBandCapability> ProbeSsisBands();
    bool Probe32BitRuntimeAvailable();
    IReadOnlyList<string> ProbeOleDbProviders();
    IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands);
    bool ProbeMsdtcAvailable();
    SessionEnvironmentInfo ProbeSessionEnvironment();
}

/// <summary>
/// Probes local Windows SSIS band availability (SQL Server 2016–2025), 32/64-bit runtime availability,
/// installed OLE DB providers, custom SSIS extensions, MSDTC status, Session 0 vs interactive user-session
/// state, and verified Windows Server RDS RemoteApp capability.
/// </summary>
public static class CapabilityProber
{
    public const string CurrentHostVersion = "1.0.0";

    private static readonly (string Band, string Folder, string SqlLabel)[] KnownBands =
    [
        ("13.0", "130", "SQL Server 2016"),
        ("14.0", "140", "SQL Server 2017"),
        ("15.0", "150", "SQL Server 2019"),
        ("16.0", "160", "SQL Server 2022"),
        ("17.0", "170", "SQL Server 2025")
    ];

    private static readonly string[] KnownOleDbProviderProgIds =
    [
        "MSOLEDBSQL",
        "MSOLEDBSQL.1",
        "MSOLEDBSQL19",
        "SQLNCLI11",
        "SQLOLEDB",
        "Microsoft.ACE.OLEDB.12.0",
        "Microsoft.ACE.OLEDB.16.0",
        "OraOLEDB.Oracle",
        "IBMDADB2",
        "MSDASQL"
    ];

    public static RemoteHostCapabilities Probe(
        ValidatedRemotePolicy policy,
        IHostEnvironmentProbe? probe = null,
        string? clientThumbprint = null,
        bool? remoteAppPipeActive = null)
    {
        var env = probe ?? DefaultHostEnvironmentProbe.Instance;
        var bands = env.ProbeSsisBands();
        var highest = bands.LastOrDefault(b => b.Installed)?.Band;
        var supports64 = bands.Any(b => b.Installed);
        // H-47: Do not advertise Supports32BitRuntime=true when the configured Varia.SsisHost binary is x64-only
        // (no 32-bit Varia.SsisHost.x86.exe or x86 host PE image exists) even if 32-bit DTExec is installed on disk!
        var hostSupports32 = Has32BitHostBinary(policy.SsisHostExecutablePath);
        var supports32 = policy.Allow32BitRuntime && env.Probe32BitRuntimeAvailable() && hostSupports32;
        var oleDb = env.ProbeOleDbProviders();
        var extensions = env.ProbeInstalledExtensions(bands);
        var msdtc = env.ProbeMsdtcAvailable();
        var session = env.ProbeSessionEnvironment();

        var winFormsModes = new List<string>();
        if (policy.AllowRemoteWinForms)
        {
            if (!session.IsSession0 && session.IsInteractiveUserSession)
                winFormsModes.Add("embedded-stream");
            var hasMappedSid = !string.IsNullOrWhiteSpace(clientThumbprint)
                ? policy.ResolveMappedUserSid(clientThumbprint) is not null
                : policy.GetAllMappedUserSids().Count > 0;
            if (session.IsRdsRemoteAppSupported && hasMappedSid && (remoteAppPipeActive ?? true))
                winFormsModes.Add("rdp-remoteapp");
        }

        var os = OperatingSystem.IsWindows() ? "windows"
            : OperatingSystem.IsMacOS() ? "macos"
            : "linux";
        var arch = RuntimeInformation.ProcessArchitecture switch
        {
            Architecture.Arm64 => "arm64",
            Architecture.X64 => "x64",
            _ => RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant()
        };

        return new RemoteHostCapabilities(
            HostVersion: CurrentHostVersion,
            Os: os,
            Arch: arch,
            MachineName: Environment.MachineName,
            Mode: policy.Mode,
            SsisBands: bands,
            HighestSsisBand: highest,
            Supports64BitRuntime: supports64,
            Supports32BitRuntime: supports32,
            InstalledOleDbProviders: oleDb,
            InstalledExtensions: extensions,
            MsdtcAvailable: msdtc,
            SessionId: session.SessionId,
            IsSession0: session.IsSession0,
            IsInteractiveUserSession: session.IsInteractiveUserSession,
            RdsRemoteAppSupported: session.IsRdsRemoteAppSupported,
            RemoteWinFormsModes: winFormsModes);
    }

    internal static bool Has32BitHostBinary(string? ssisHostExecutablePath)
    {
        if (string.IsNullOrWhiteSpace(ssisHostExecutablePath))
            return false;

        try
        {
            var fullPath = Path.GetFullPath(ssisHostExecutablePath);
            // If the configured executable itself is an x86 PE image (0x014C), 32-bit hosting is supported.
            if (File.Exists(fullPath) && IsPeMachineX86(fullPath))
                return true;

            // Otherwise check for a dedicated sibling 32-bit host binary (Varia.SsisHost.x86.exe).
            var dir = Path.GetDirectoryName(fullPath);
            if (!string.IsNullOrEmpty(dir))
            {
                var x86Sibling = Path.Combine(dir, "Varia.SsisHost.x86.exe");
                if (File.Exists(x86Sibling) && IsPeMachineX86(x86Sibling))
                    return true;
            }
        }
        catch
        {
            return false;
        }

        return false;
    }

    internal static bool IsPeMachineX86(string filePath)
    {
        try
        {
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            if (fs.Length < 0x40) return false;
            using var br = new BinaryReader(fs);
            if (br.ReadUInt16() != 0x5A4D) return false; // "MZ"
            fs.Position = 0x3C;
            var peOffset = br.ReadInt32();
            if (peOffset < 0 || peOffset + 6 > fs.Length) return false;
            fs.Position = peOffset;
            if (br.ReadUInt32() != 0x00004550) return false; // "PE\0\0"
            var machine = br.ReadUInt16();
            return machine == 0x014C; // IMAGE_FILE_MACHINE_I386
        }
        catch
        {
            return false;
        }
    }

    internal sealed class DefaultHostEnvironmentProbe : IHostEnvironmentProbe
    {
        public static readonly DefaultHostEnvironmentProbe Instance = new();

        public IReadOnlyList<SsisBandCapability> ProbeSsisBands()
        {
            if (!OperatingSystem.IsWindows())
            {
                return [.. KnownBands.Select(b => new SsisBandCapability(b.Band, b.SqlLabel, false, null))];
            }
            return ProbeWindowsSsisBands();
        }

        public bool Probe32BitRuntimeAvailable()
        {
            if (!OperatingSystem.IsWindows()) return false;
            var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            if (string.IsNullOrWhiteSpace(pf86)) return false;
            foreach (var (_, folder, _) in KnownBands)
            {
                var dtexec = Path.Combine(pf86, "Microsoft SQL Server", folder, "DTS", "Binn", "DTExec.exe");
                if (File.Exists(dtexec)) return true;
            }
            return false;
        }

        public IReadOnlyList<string> ProbeOleDbProviders()
        {
            if (!OperatingSystem.IsWindows()) return [];
            return ProbeWindowsOleDbProviders();
        }

        public IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands)
        {
            if (!OperatingSystem.IsWindows()) return [];
            var found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var subfolders = new[] { "Tasks", "PipelineComponents", "Connections" };
            foreach (var band in bands)
            {
                if (!band.Installed || string.IsNullOrWhiteSpace(band.InstallPath)) continue;
                foreach (var sub in subfolders)
                {
                    var dir = Path.Combine(band.InstallPath, sub);
                    if (!Directory.Exists(dir)) continue;
                    try
                    {
                        foreach (var file in Directory.EnumerateFiles(dir, "*.dll"))
                        {
                            found.Add($"{sub}/{Path.GetFileNameWithoutExtension(file)}");
                            if (found.Count >= 256) break;
                        }
                    }
                    catch { }
                    if (found.Count >= 256) break;
                }
            }
            return [.. found.Order(StringComparer.OrdinalIgnoreCase)];
        }

        public bool ProbeMsdtcAvailable()
        {
            if (!OperatingSystem.IsWindows()) return false;
            return ProbeWindowsMsdtc();
        }

        public SessionEnvironmentInfo ProbeSessionEnvironment()
        {
            if (!OperatingSystem.IsWindows())
            {
                return new SessionEnvironmentInfo(
                    SessionId: 1,
                    IsSession0: false,
                    IsInteractiveUserSession: Environment.UserInteractive,
                    IsWindowsServer: false,
                    IsRdsRemoteAppSupported: false);
            }
            return ProbeWindowsSessionEnvironment();
        }

        [SupportedOSPlatform("windows")]
        private static IReadOnlyList<SsisBandCapability> ProbeWindowsSsisBands()
        {
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var results = new List<SsisBandCapability>(KnownBands.Length);
            foreach (var (band, folder, label) in KnownBands)
            {
                string? installPath = null;
                try
                {
                    using var key = Registry.LocalMachine.OpenSubKey($@"SOFTWARE\Microsoft\Microsoft SQL Server\{folder}\DTS\Setup");
                    var regPath = key?.GetValue("SQLPath") as string;
                    if (!string.IsNullOrWhiteSpace(regPath) && Directory.Exists(regPath))
                        installPath = regPath.TrimEnd('\\');
                }
                catch { }

                if (installPath is null && !string.IsNullOrWhiteSpace(pf))
                {
                    var candidate = Path.Combine(pf, "Microsoft SQL Server", folder, "DTS");
                    if (Directory.Exists(candidate))
                        installPath = candidate;
                }

                var hasRuntime = installPath is not null && (
                    File.Exists(Path.Combine(installPath, "Binn", "DTExec.exe"))
                    || File.Exists(Path.Combine(pf, "Microsoft SQL Server", folder, "SDK", "Assemblies", "Microsoft.SqlServer.ManagedDTS.dll")));
                results.Add(new SsisBandCapability(band, label, hasRuntime, hasRuntime ? installPath : null));
            }
            return results;
        }

        [SupportedOSPlatform("windows")]
        private static IReadOnlyList<string> ProbeWindowsOleDbProviders()
        {
            var providers = new List<string>();
            foreach (var progId in KnownOleDbProviderProgIds)
            {
                try
                {
                    using var key = Registry.ClassesRoot.OpenSubKey(progId);
                    if (key is not null)
                        providers.Add(progId);
                }
                catch { }
            }
            return providers;
        }

        [SupportedOSPlatform("windows")]
        private static bool ProbeWindowsMsdtc()
        {
            try
            {
                using var sc = new ServiceController("MSDTC");
                return sc.Status == ServiceControllerStatus.Running
                    || sc.Status == ServiceControllerStatus.StartPending;
            }
            catch
            {
                return false;
            }
        }

        [SupportedOSPlatform("windows")]
        private static SessionEnvironmentInfo ProbeWindowsSessionEnvironment()
        {
            uint sessionId = 0;
            var gotSession = ProcessIdToSessionId((uint)Environment.ProcessId, out sessionId);
            var isSession0 = !gotSession || sessionId == 0;

            var wtsActive = false;
            if (!isSession0)
            {
                if (WTSQuerySessionInformationW(IntPtr.Zero, sessionId, WtsConnectStateInfoClass, out var buffer, out var bytesReturned)
                    && buffer != IntPtr.Zero)
                {
                    try
                    {
                        if (bytesReturned >= sizeof(int))
                        {
                            var state = Marshal.ReadInt32(buffer);
                            wtsActive = state == WtsActiveConnectState;
                        }
                    }
                    finally
                    {
                        WTSFreeMemory(buffer);
                    }
                }
            }

            var isInteractive = !isSession0 && Environment.UserInteractive && wtsActive;
            var isServer = false;
            try
            {
                using var productKey = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\ProductOptions");
                var productType = productKey?.GetValue("ProductType") as string;
                isServer = string.Equals(productType, "ServerNT", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(productType, "LanmanNT", StringComparison.OrdinalIgnoreCase);
            }
            catch { }

            var rdsRemoteApp = false;
            if (isServer)
            {
                try
                {
                    using var allowListKey = Registry.LocalMachine.OpenSubKey(
                        @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList");
                    if (allowListKey is not null)
                    {
                        var disabled = allowListKey.GetValue("fDisabledAllowList") is int d && d != 0;
                        using var appsKey = allowListKey.OpenSubKey("Applications");
                        rdsRemoteApp = !disabled && appsKey is not null && appsKey.SubKeyCount > 0;
                    }
                }
                catch { }
            }

            return new SessionEnvironmentInfo(
                SessionId: sessionId,
                IsSession0: isSession0,
                IsInteractiveUserSession: isInteractive,
                IsWindowsServer: isServer,
                IsRdsRemoteAppSupported: rdsRemoteApp);
        }

        private const int WtsConnectStateInfoClass = 8;
        private const int WtsActiveConnectState = 0;

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool WTSQuerySessionInformationW(
            IntPtr hServer,
            uint sessionId,
            int wtsInfoClass,
            out IntPtr ppBuffer,
            out uint pBytesReturned);

        [DllImport("wtsapi32.dll")]
        private static extern void WTSFreeMemory(IntPtr pointer);
    }
}
