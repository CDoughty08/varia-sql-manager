using System;
using System.Reflection;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// Loads SSIS package XML strictly in memory using runtime reflection against either real
/// <c>Microsoft.SqlServer.ManagedDTS</c> (<c>new Package().LoadFromXML(string, IDTSEvents)</c>)
/// or mock test assemblies exposing <c>Application.LoadFromXml(string, IDTSEvents)</c>.
/// </summary>
internal static class ManagedDtsPackageLoader
{
    private const string PackageTypeName = "Microsoft.SqlServer.Dts.Runtime.Package";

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
        //    Warming Application.TaskInfos & ConnectionInfos initializes native DTS.dll's extension cache
        //    so installed Feature Pack / 3rd-party tasks & connection managers load natively instead of
        //    falling back to SSIS.ReplacementTask; in-memory XML load lives on Package.LoadFromXML.
        try { _ = appType.GetProperty("TaskInfos", BindingFlags.Public | BindingFlags.Instance)?.GetValue(app); } catch { }
        try { _ = appType.GetProperty("ConnectionInfos", BindingFlags.Public | BindingFlags.Instance)?.GetValue(app); } catch { }

        var packageType = managedDts.GetType(PackageTypeName, throwOnError: false);
        if (packageType is null) return null;

        var package = Activator.CreateInstance(packageType);
        if (package is null) return null;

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
                return package;
            }
            if (p.Length == 1 && p[0].ParameterType == typeof(string))
            {
                candidate.Invoke(package, new object?[] { packageXml });
                return package;
            }
        }

        if (package is IDisposable disposable)
        {
            try { disposable.Dispose(); } catch { }
        }
        return null;
    }
}
