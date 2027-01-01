using System;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// Loads SSIS package XML strictly in memory using runtime reflection against either real
/// <c>Microsoft.SqlServer.ManagedDTS</c> (<c>new Package().LoadFromXML(string, IDTSEvents)</c>)
/// or mock test assemblies exposing <c>Application.LoadFromXml(string, IDTSEvents)</c>.
/// </summary>
internal static class ManagedDtsPackageLoader
{
    private const string PackageTypeName = "Microsoft.SqlServer.Dts.Runtime.Package";
    private static readonly string[] Registries =
        { "TaskInfos", "ConnectionInfos", "PipelineComponentInfos", "ForEachEnumeratorInfos", "LogProviderInfos" };
    private static readonly ConditionalWeakTable<Type, HashSet<string>> Warmed = new();

    public static object? TryLoadFromXml(
        Assembly managedDts,
        object app,
        string packageXml,
        string? packagePassword,
        object? eventsProxy)
    {
        if (managedDts is null) throw new ArgumentNullException(nameof(managedDts));
        if (app is null) throw new ArgumentNullException(nameof(app));

        var appType = app.GetType();
        if (!string.IsNullOrEmpty(packagePassword))
        {
            appType.GetProperty("PackagePassword", BindingFlags.Public | BindingFlags.Instance)?.SetValue(app, packagePassword);
        }

        // 1. Mock / custom runtime facade: Application.LoadFromXml(string xml, [IDTSEvents events]) -> Package
        foreach (var candidate in appType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "LoadFromXml", StringComparison.OrdinalIgnoreCase)) continue;
            var p = candidate.GetParameters();
            if (p.Length == 2 && p[0].ParameterType == typeof(string))
            {
                var loaded = candidate.Invoke(app, new object?[] { packageXml, eventsProxy });
                if (loaded is not null) return loaded;
            }
            else if (p.Length == 1 && p[0].ParameterType == typeof(string))
            {
                var loaded = candidate.Invoke(app, new object?[] { packageXml });
                if (loaded is not null) return loaded;
            }
        }

        // 2. Real Microsoft.SqlServer.ManagedDTS (15.0/16.0/17.0):
        //    Warming Application.*Infos initializes native DTS.dll's extension caches so installed Feature Pack /
        //    3rd-party tasks, pipeline components, connection managers, enumerators, and log providers load natively
        //    instead of falling back to SSIS.ReplacementTask; in-memory XML load lives on Package.LoadFromXML.
        WarmExtensionRegistries(app);

        var packageType = managedDts.GetType(PackageTypeName, throwOnError: false);
        if (packageType is null) return null;

        var package = Activator.CreateInstance(packageType);
        if (package is null) return null;

        var loadedSuccessfully = false;
        try
        {
            if (!string.IsNullOrEmpty(packagePassword))
            {
                packageType.GetProperty("PackagePassword", BindingFlags.Public | BindingFlags.Instance)?.SetValue(package, packagePassword);
            }

            foreach (var candidate in packageType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!string.Equals(candidate.Name, "LoadFromXML", StringComparison.OrdinalIgnoreCase)) continue;
                var p = candidate.GetParameters();
                if (p.Length == 2 && p[0].ParameterType == typeof(string))
                {
                    candidate.Invoke(package, new object?[] { packageXml, eventsProxy });
                    loadedSuccessfully = true;
                    return package;
                }
                if (p.Length == 1 && p[0].ParameterType == typeof(string))
                {
                    candidate.Invoke(package, new object?[] { packageXml });
                    loadedSuccessfully = true;
                    return package;
                }
            }

            return null;
        }
        finally
        {
            if (!loadedSuccessfully)
            {
                ReleasePackageResources(package);
            }
        }
    }

    /// <summary>Warms native DTS.dll extension caches once per ManagedDTS runtime, without retaining an Application or its package password.</summary>
    internal static void WarmExtensionRegistries(object? app)
    {
        if (app is not null) WarmExtensionRegistries(app.GetType(), app);
    }

    private static void WarmExtensionRegistries(Type appType, object? app)
    {
        var warmed = Warmed.GetOrCreateValue(appType);
        lock (warmed)
        {
            if (warmed.Count == Registries.Length) return;
            app ??= Activator.CreateInstance(appType);
            foreach (var property in Registries)
            {
                if (warmed.Contains(property)) continue;
                try
                {
                    _ = appType.GetProperty(property, BindingFlags.Public | BindingFlags.Instance)?.GetValue(app);
                    warmed.Add(property);
                }
                catch
                {
                    // A failing provider must not block other registries. Retry only this one on the next load.
                }
            }
        }
    }

    /// <summary>Instantiates a ManagedDTS Application and warms native DTS.dll extension registries (used before Project.OpenProject).</summary>
    internal static void WarmExtensionRegistries(Assembly managedDts)
    {
        try
        {
            var appType = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.Application", throwOnError: false);
            if (appType is null) return;
            WarmExtensionRegistries(appType, null);
        }
        catch
        {
            // Best-effort warm-up only; mocks without Application or extension info collections are unaffected.
        }
    }

    internal static void ReleasePackageResources(object? package)
    {
        if (package is null) return;
        if (package is IDisposable disposable)
        {
            try { disposable.Dispose(); } catch { }
        }
        try
        {
            if (Marshal.IsComObject(package))
                Marshal.FinalReleaseComObject(package);
        }
        catch
        {
            // Ignore COM release errors during failed-load cleanup.
        }
    }
}
