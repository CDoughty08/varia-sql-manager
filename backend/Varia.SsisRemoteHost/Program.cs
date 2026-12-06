using System.Text.Json;
using Microsoft.Extensions.Hosting;

namespace Varia.SsisRemoteHost;

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        return await RunCliAsync(args, Console.Out, Console.Error).ConfigureAwait(false);
    }

    public static async Task<int> RunCliAsync(
        string[] args,
        TextWriter stdout,
        TextWriter stderr,
        Func<bool>? isLocalSystemProbe = null,
        IHostEnvironmentProbe? envProbe = null,
        Func<ProcessCommandSpec, ServiceInstallOutcome>? installerRunner = null,
        TimeProvider? timeProvider = null,
        CancellationToken cancellationToken = default)
    {
        if (args.Length == 0 || args.Contains("--help") || args.Contains("-h"))
        {
            PrintUsage(stdout);
            return 0;
        }

        var command = args[0];
        var policyPath = GetOptionValue(args, "--policy");

        ValidatedRemotePolicy policy;
        try
        {
            var rawConfig = !string.IsNullOrWhiteSpace(policyPath)
                ? RemotePolicyConfig.LoadFromFile(policyPath)
                : LoadDefaultOrCreateConfig();
            policy = rawConfig.Validate();
        }
        catch (Exception ex)
        {
            await stderr.WriteLineAsync($"Policy error: {ex.Message}").ConfigureAwait(false);
            return 2;
        }

        using var audit = new RemoteAuditLogger(Path.Combine(policy.DataDirectory, "audit.jsonl"), timeProvider: timeProvider);

        switch (command)
        {
            case "--serve":
            {
                try
                {
                    RemotePolicyConfig.EnsureNotRunningAsLocalSystem(isLocalSystemProbe);
                }
                catch (Exception ex)
                {
                    audit.Record("host.start", "denied", reason: ex.Message);
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 3;
                }

                var useWinService = args.Contains("--windows-service")
                    || (string.Equals(policy.Mode, RemotePolicyConfig.ModeWindowsService, StringComparison.Ordinal)
                        && OperatingSystem.IsWindows()
                        && !Environment.UserInteractive);

                using var pairing = new PairingService(policy, audit, timeProvider);
                var bridge = new RemoteSessionBridge(policy, audit);
                await using var server = new MtlsHostServer(policy, pairing, bridge, audit, envProbe);

                var webApp = server.BuildApplication(useWinService);
                audit.Record("host.start", "ok", reason: $"Serving on {policy.BindAddress}:{policy.Port} (mode={policy.Mode}).");
                await stdout.WriteLineAsync($"Varia.SsisRemoteHost listening on https://{policy.BindAddress}:{policy.Port} (fp={pairing.ServerFingerprintSha256})").ConfigureAwait(false);
                await webApp.StartAsync(cancellationToken).ConfigureAwait(false);
                await webApp.WaitForShutdownAsync(cancellationToken).ConfigureAwait(false);
                return 0;
            }

            case "--pair":
            {
                var ttlMinutesStr = GetOptionValue(args, "--ttl-minutes");
                var ttlMinutes = PairingService.DefaultPairingTtlMinutes;
                if (!string.IsNullOrWhiteSpace(ttlMinutesStr)
                    && (!int.TryParse(ttlMinutesStr, out ttlMinutes) || ttlMinutes < 1 || ttlMinutes > PairingService.MaxPairingTtlMinutes))
                {
                    await stderr.WriteLineAsync($"--ttl-minutes must be between 1 and {PairingService.MaxPairingTtlMinutes}.").ConfigureAwait(false);
                    return 2;
                }

                using var pairing = new PairingService(policy, audit, timeProvider);
                var challenge = pairing.ArmPairing(TimeSpan.FromMinutes(ttlMinutes));
                var json = JsonSerializer.Serialize(new
                {
                    pairingUri = challenge.PairingUri,
                    serverFingerprintSha256 = challenge.ServerFingerprintSha256,
                    expiresAtUtc = challenge.ExpiresAtUtc
                }, RemotePolicyConfig.JsonOptions);
                await stdout.WriteLineAsync(json).ConfigureAwait(false);
                return 0;
            }

            case "--status":
            {
                using var pairing = new PairingService(policy, audit, timeProvider);
                var caps = CapabilityProber.Probe(policy, envProbe);
                var json = JsonSerializer.Serialize(new
                {
                    service = "Varia.SsisRemoteHost",
                    bindAddress = policy.BindAddress.ToString(),
                    port = policy.Port,
                    mode = policy.Mode,
                    serverFingerprintSha256 = pairing.ServerFingerprintSha256,
                    pairingArmed = pairing.IsArmed,
                    pairedClientCount = pairing.ListPairedClients().Count,
                    revokedClientCount = pairing.ListRevokedThumbprints().Count,
                    capabilities = caps
                }, RemotePolicyConfig.JsonOptions);
                await stdout.WriteLineAsync(json).ConfigureAwait(false);
                return 0;
            }

            case "--revoke-client":
            {
                var thumbprint = args.Length > 1 && !args[1].StartsWith("--", StringComparison.Ordinal)
                    ? args[1]
                    : GetOptionValue(args, "--revoke-client");
                if (string.IsNullOrWhiteSpace(thumbprint))
                {
                    await stderr.WriteLineAsync("Usage: varia-remote-host --revoke-client <sha256-thumbprint> [--policy <path>]").ConfigureAwait(false);
                    return 2;
                }

                try
                {
                    using var pairing = new PairingService(policy, audit, timeProvider);
                    var revoked = pairing.RevokeClient(thumbprint);
                    await stdout.WriteLineAsync(revoked ? $"Revoked client {PairingService.NormalizeThumbprint(thumbprint)}." : "Client was already revoked.").ConfigureAwait(false);
                    return 0;
                }
                catch (ArgumentException ex)
                {
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 2;
                }
            }

            case "--install-service":
            {
                var account = GetOptionValue(args, "--account");
                var serviceName = GetOptionValue(args, "--service-name") ?? ServiceInstaller.DefaultServiceName;
                try
                {
                    var exePath = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "Varia.SsisRemoteHost.exe");
                    var spec = ServiceInstaller.BuildInstallWindowsServiceCommand(exePath, policyPath, account ?? string.Empty, serviceName);
                    var result = ServiceInstaller.Execute(spec, installerRunner);
                    if (!result.Succeeded)
                    {
                        await stderr.WriteLineAsync(string.IsNullOrWhiteSpace(result.Error) ? result.Output : result.Error).ConfigureAwait(false);
                        return result.ExitCode == 0 ? 1 : result.ExitCode;
                    }
                    await stdout.WriteLineAsync($"Installed Windows Service '{serviceName}'.").ConfigureAwait(false);
                    return 0;
                }
                catch (Exception ex)
                {
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 2;
                }
            }

            case "--uninstall-service":
            {
                var serviceName = GetOptionValue(args, "--service-name") ?? ServiceInstaller.DefaultServiceName;
                try
                {
                    var spec = ServiceInstaller.BuildUninstallWindowsServiceCommand(serviceName);
                    var result = ServiceInstaller.Execute(spec, installerRunner);
                    if (!result.Succeeded)
                    {
                        await stderr.WriteLineAsync(string.IsNullOrWhiteSpace(result.Error) ? result.Output : result.Error).ConfigureAwait(false);
                        return result.ExitCode == 0 ? 1 : result.ExitCode;
                    }
                    await stdout.WriteLineAsync($"Uninstalled Windows Service '{serviceName}'.").ConfigureAwait(false);
                    return 0;
                }
                catch (Exception ex)
                {
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 2;
                }
            }

            case "--install-user-session":
            {
                var taskName = GetOptionValue(args, "--task-name") ?? ServiceInstaller.DefaultUserTaskName;
                try
                {
                    var exePath = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "Varia.SsisRemoteHost.exe");
                    var spec = ServiceInstaller.BuildInstallUserSessionCommand(exePath, policyPath, taskName);
                    var result = ServiceInstaller.Execute(spec, installerRunner);
                    if (!result.Succeeded)
                    {
                        await stderr.WriteLineAsync(string.IsNullOrWhiteSpace(result.Error) ? result.Output : result.Error).ConfigureAwait(false);
                        return result.ExitCode == 0 ? 1 : result.ExitCode;
                    }
                    await stdout.WriteLineAsync($"Installed User-Session startup task '{taskName}'.").ConfigureAwait(false);
                    return 0;
                }
                catch (Exception ex)
                {
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 2;
                }
            }

            case "--uninstall-user-session":
            {
                var taskName = GetOptionValue(args, "--task-name") ?? ServiceInstaller.DefaultUserTaskName;
                try
                {
                    var spec = ServiceInstaller.BuildUninstallUserSessionCommand(taskName);
                    var result = ServiceInstaller.Execute(spec, installerRunner);
                    if (!result.Succeeded)
                    {
                        await stderr.WriteLineAsync(string.IsNullOrWhiteSpace(result.Error) ? result.Output : result.Error).ConfigureAwait(false);
                        return result.ExitCode == 0 ? 1 : result.ExitCode;
                    }
                    await stdout.WriteLineAsync($"Uninstalled User-Session startup task '{taskName}'.").ConfigureAwait(false);
                    return 0;
                }
                catch (Exception ex)
                {
                    await stderr.WriteLineAsync(ex.Message).ConfigureAwait(false);
                    return 2;
                }
            }

            default:
                await stderr.WriteLineAsync($"Unknown command '{command}'.").ConfigureAwait(false);
                PrintUsage(stderr);
                return 2;
        }
    }

    private static RemotePolicyConfig LoadDefaultOrCreateConfig()
    {
        var defaultPath = Path.Combine(RemotePolicyConfig.GetDefaultDataDirectory(), "remote-host.policy.json");
        return File.Exists(defaultPath) ? RemotePolicyConfig.LoadFromFile(defaultPath) : new RemotePolicyConfig();
    }

    private static string? GetOptionValue(string[] args, string flag)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], flag, StringComparison.Ordinal))
                return args[i + 1];
        }
        return null;
    }

    private static void PrintUsage(TextWriter writer)
    {
        writer.WriteLine("Varia.SsisRemoteHost — Opt-In Windows SSIS Remote Execution Host");
        writer.WriteLine("Usage:");
        writer.WriteLine("  --serve [--policy <path>] [--windows-service]");
        writer.WriteLine("  --pair [--policy <path>] [--ttl-minutes <1..60>]");
        writer.WriteLine("  --status [--policy <path>]");
        writer.WriteLine("  --revoke-client <sha256-thumbprint> [--policy <path>]");
        writer.WriteLine("  --install-service --account <DOMAIN\\user> [--policy <path>] [--service-name <name>]");
        writer.WriteLine("  --uninstall-service [--service-name <name>]");
        writer.WriteLine("  --install-user-session [--policy <path>] [--task-name <name>]");
        writer.WriteLine("  --uninstall-user-session [--task-name <name>]");
    }
}
