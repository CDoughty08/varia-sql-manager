using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

/// <summary>Probes installed SQL Server 2019/2022/2025 ManagedDTS runtime bands (15.0/16.0/17.0) and Windows DPAPI UserKey availability.</summary>
internal sealed class ProbeHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.probe";

    private readonly IManagedDtsLocator locator;
    private readonly Func<bool> probeDpapi;
    private readonly Func<bool> staReady;

    public ProbeHandler(IManagedDtsLocator locator, Func<bool>? staReady = null, Func<bool>? probeDpapi = null)
    {
        this.locator = locator;
        this.staReady = staReady ?? (() => true);
        this.probeDpapi = probeDpapi ?? DefaultProbeDpapi;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters);
        context.Token.ThrowIfCancellationRequested();

        var bands = locator.ProbeBands();
        var bandList = new List<object?>(bands.Count);
        foreach (var info in bands)
        {
            var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["band"] = info.Band,
                ["sqlVersion"] = info.SqlVersion,
                ["installed"] = info.Installed
            };
            if (info.LoadedVersion is not null) entry["assemblyVersion"] = info.LoadedVersion;
            if (info.Location is not null) entry["location"] = info.Location;
            bandList.Add(entry);
        }

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["supported"] = true,
            ["arch"] = Environment.Is64BitProcess ? "x64" : "x86",
            ["runtime"] = RuntimeInformation.FrameworkDescription,
            ["dpapiAvailable"] = probeDpapi(),
            ["staReady"] = staReady(),
            ["bands"] = bandList
        };
        return Task.FromResult<object>(result);
    }

    private static bool DefaultProbeDpapi()
    {
        var sample = new byte[] { 0x56, 0x41, 0x52, 0x49, 0x41 };
        byte[]? cipher = null;
        byte[]? roundTrip = null;
        try
        {
            cipher = ProtectedData.Protect(sample, null, DataProtectionScope.CurrentUser);
            roundTrip = ProtectedData.Unprotect(cipher, null, DataProtectionScope.CurrentUser);
            return roundTrip.Length == sample.Length;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            SecureBuffer.Zero(sample);
            SecureBuffer.Zero(cipher);
            SecureBuffer.Zero(roundTrip);
        }
    }
}
