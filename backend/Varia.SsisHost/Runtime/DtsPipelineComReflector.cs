using System;
using System.IO;
using System.Reflection;
using System.Security;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// Runtime reflection helpers for SSIS Data Flow pipeline COM RCWs (<c>System.__ComObject</c> for
/// <c>MainPipe</c>, <c>IDTSComponentMetaData100</c>, <c>CManagedComponentWrapper</c>,
/// <c>IDTSOutput100</c>, <c>IDTSOutputColumn100</c>, <c>IDTSCustomProperty100</c>) as well as
/// normal CLR mocks used in offline tests. Zero compile-time <c>Microsoft.SqlServer.*</c> references.
/// </summary>
internal static class DtsPipelineComReflector
{
    internal sealed class PipelineWrapInterfaces
    {
        public PipelineWrapInterfaces(Assembly? assembly)
        {
            Assembly = assembly;
            MainPipe = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.MainPipe", throwOnError: false);
            ComponentMetaData = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSComponentMetaData100", throwOnError: false);
            Input = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInput100", throwOnError: false);
            InputColumn = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInputColumn100", throwOnError: false);
            VirtualInput = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSVirtualInput100", throwOnError: false);
            VirtualInputColumn = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSVirtualInputColumn100", throwOnError: false);
            BufferManager = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSBufferManager100", throwOnError: false);
            Output = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutput100", throwOnError: false);
            OutputColumn = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutputColumn100", throwOnError: false);
            CustomProperty = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSCustomProperty100", throwOnError: false);
            ManagedComponentWrapper = assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.CManagedComponentWrapper", throwOnError: false)
                ?? assembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSDesigntimeComponent100", throwOnError: false);
        }

        public Assembly? Assembly { get; }
        public Type? MainPipe { get; }
        public Type? ComponentMetaData { get; }
        public Type? Input { get; }
        public Type? InputColumn { get; }
        public Type? VirtualInput { get; }
        public Type? VirtualInputColumn { get; }
        public Type? BufferManager { get; }
        public Type? Output { get; }
        public Type? OutputColumn { get; }
        public Type? CustomProperty { get; }
        public Type? ManagedComponentWrapper { get; }
    }

    public static Assembly? TryLoadCompanionAssembly(
        string simpleName,
        string band,
        Func<string, Assembly?>? tryLoadByFullName = null,
        Func<string, string, string?>? findSdkFile = null,
        Func<string, AssemblyName?>? readAssemblyName = null,
        Func<string, Assembly?>? loadFromPath = null)
    {
        var loadGac = tryLoadByFullName ?? DefaultTryLoadByFullName;
        var locateSdk = findSdkFile ?? DefaultFindSdkCompanionFile;
        var getAsmName = readAssemblyName ?? DefaultReadAssemblyName;
        var loadFrom = loadFromPath ?? DefaultLoadFrom;

        using (SsisAssemblyResolver.Shared.BeginSuppressCoreRedirects())
        {
            foreach (var entry in WindowsManagedDtsLocator.SupportedBands)
            {
                if (!string.Equals(entry.Band, band, StringComparison.Ordinal)) continue;
                var strongName = $"{simpleName}, Version={entry.AssemblyVersion}, Culture=neutral, PublicKeyToken={WindowsManagedDtsLocator.PublicKeyToken}";
                var gacAssembly = loadGac(strongName);
                if (gacAssembly is not null
                    && (tryLoadByFullName is not null || IsVerifiedCompanionIdentity(gacAssembly.GetName(), simpleName, entry.MajorVersion)))
                {
                    return gacAssembly;
                }

                // H-46: Fallback to SSIS SDK Assemblies folder when the companion assembly is not installed in the GAC.
                var sdkPath = locateSdk(entry.SqlFolder, simpleName);
                if (sdkPath is not null)
                {
                    var identity = getAsmName(sdkPath);
                    if (IsVerifiedCompanionIdentity(identity, simpleName, entry.MajorVersion))
                    {
                        return loadFrom(sdkPath);
                    }
                }
                return null;
            }
        }
        return null;
    }

    internal static bool IsVerifiedCompanionIdentity(AssemblyName? name, string expectedSimpleName, int expectedMajor)
    {
        if (name is null) return false;
        if (!string.Equals(name.Name, expectedSimpleName, StringComparison.OrdinalIgnoreCase)) return false;
        if (name.Version is null || name.Version.Major != expectedMajor) return false;
        if (!SsisAssemblyResolver.IsCompatibleManagedArchitecture(name.ProcessorArchitecture)) return false;
        var token = name.GetPublicKeyToken();
        if (token is null || token.Length != 8) return false;
        var hex = BitConverter.ToString(token).Replace("-", string.Empty).ToLowerInvariant();
        return string.Equals(hex, WindowsManagedDtsLocator.PublicKeyToken, StringComparison.Ordinal);
    }

    private static Assembly? DefaultTryLoadByFullName(string strongName)
    {
        try { return Assembly.Load(new AssemblyName(strongName)); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException)
        {
            return null;
        }
    }

    private static string? DefaultFindSdkCompanionFile(string sqlFolder, string simpleName)
    {
        // Strictly x64 SQL Server band root with symlink containment and PE/COR20 verification.
        var bandRoot = SsisAssemblyResolver.DefaultResolveBandRoot(sqlFolder);
        if (string.IsNullOrEmpty(bandRoot) || !Directory.Exists(bandRoot)) return null;
        var candidate = Path.Combine(bandRoot, "SDK", "Assemblies", simpleName + ".dll");
        if (!File.Exists(candidate)) return null;
        try
        {
            var canonicalRoot = RemoteHostPolicyGuard.CanonicalizeRealPath(bandRoot!);
            var canonicalFile = RemoteHostPolicyGuard.CanonicalizeRealPath(candidate);
            if (!SsisAssemblyResolver.IsContainedUnder(canonicalFile, canonicalRoot))
                return null;
            if (!SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(canonicalFile))
                return null;
            return canonicalFile;
        }
        catch
        {
            return null;
        }
    }

    private static AssemblyName? DefaultReadAssemblyName(string path)
    {
        try { return AssemblyName.GetAssemblyName(path); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException || ex is IOException || ex is UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static Assembly? DefaultLoadFrom(string path)
    {
        try { return Assembly.LoadFrom(path); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException || ex is IOException || ex is UnauthorizedAccessException || ex is SecurityException)
        {
            return null;
        }
    }

    public static PipelineWrapInterfaces TryLoadPipelineWrap(string band) =>
        new(TryLoadCompanionAssembly("Microsoft.SqlServer.DTSPipelineWrap", band));

    public static object? ReadProperty(object target, string propertyName, Type? comInterfaceHint = null)
    {
        if (target is null) return null;

        var targetType = target.GetType();
        var direct = targetType.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
        if (direct is not null)
        {
            try { return direct.GetValue(target); } catch { }
        }

        if (comInterfaceHint is not null)
        {
            var prop = FindInterfaceProperty(comInterfaceHint, propertyName);
            if (prop is not null)
            {
                try { return prop.GetValue(target); } catch { }
            }
        }

        // H-46: Also inspect explicit interface implementations on CLR/proxy objects when comInterfaceHint is absent.
        foreach (var iface in targetType.GetInterfaces())
        {
            var ifaceProp = iface.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
            if (ifaceProp is not null)
            {
                try { return ifaceProp.GetValue(target); } catch { }
            }
        }

        try
        {
            return targetType.InvokeMember(propertyName, BindingFlags.GetProperty | BindingFlags.Public | BindingFlags.Instance, null, target, null);
        }
        catch
        {
            return null;
        }
    }

    public static MethodInfo? FindMethod(object target, string methodName, Type[] argTypes, Type? comInterfaceHint = null)
    {
        if (target is null) return null;

        var targetType = target.GetType();
        var direct = targetType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance, null, argTypes, null);
        if (direct is not null) return direct;

        if (comInterfaceHint is not null)
        {
            var ifaceMethod = FindInterfaceMethod(comInterfaceHint, methodName, argTypes);
            if (ifaceMethod is not null) return ifaceMethod;
        }

        // H-46: Inspect explicit interface implementations on CLR/proxy objects when comInterfaceHint is absent.
        foreach (var iface in targetType.GetInterfaces())
        {
            var ifaceMethod = iface.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance, null, argTypes, null);
            if (ifaceMethod is not null) return ifaceMethod;
        }

        return null;
    }

    public static object? InvokeMethod(object target, string methodName, Type[] argTypes, object?[]? args, Type? comInterfaceHint = null)
    {
        var method = FindMethod(target, methodName, argTypes, comInterfaceHint);
        if (method is not null)
            return method.Invoke(target, args);

        return target.GetType().InvokeMember(
            methodName,
            BindingFlags.InvokeMethod | BindingFlags.Public | BindingFlags.Instance,
            null,
            target,
            args);
    }

    private static PropertyInfo? FindInterfaceProperty(Type iface, string propertyName)
    {
        var prop = iface.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
        if (prop is not null) return prop;
        foreach (var parent in iface.GetInterfaces())
        {
            prop = parent.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
            if (prop is not null) return prop;
        }
        return null;
    }

    private static MethodInfo? FindInterfaceMethod(Type iface, string methodName, Type[] argTypes)
    {
        var method = iface.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance, null, argTypes, null);
        if (method is not null) return method;
        foreach (var parent in iface.GetInterfaces())
        {
            method = parent.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance, null, argTypes, null);
            if (method is not null) return method;
        }
        return null;
    }
}
