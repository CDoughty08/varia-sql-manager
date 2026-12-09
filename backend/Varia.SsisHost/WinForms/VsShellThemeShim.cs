using System;
using System.Drawing;
using System.Reflection;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.WinForms;

/// <summary>
/// Provides a lightweight in-process Visual Studio shell theme shim (<c>IVsUIShell2</c> and <c>IEnvironmentService</c>)
/// for <c>Microsoft.SqlServer.Graph.Extended.HighContrastSupport</c> when SSIS WinForms task/component editors from
/// SSMS 21/22+ or Visual Studio SSIS/SSDT run inside standalone <c>Varia.SsisHost.exe</c>.
/// Without a VS host, <c>Package.GetGlobalService(SVsUIShell)</c> returns <c>null</c> and <c>DTSBaseTaskUI.SetTheme</c>
/// throws <see cref="NullReferenceException"/> inside <c>HighContrastSupport.GetVSSysDrawingColor</c>.
/// Zero compile-time <c>Microsoft.VisualStudio.*</c> or <c>Microsoft.SqlServer.*</c> references.
/// </summary>
internal static class VsShellThemeShim
{
    private const string GraphAssemblySimpleName = "Microsoft.SqlServer.IntegrationServices.Graph";
    private const string HighContrastSupportTypeName = "Microsoft.SqlServer.Graph.Extended.HighContrastSupport";
    private const int ENotImpl = unchecked((int)0x80004001);

    private static readonly object Gate = new();

    public static void EnsureInitialized(DynamicAdapterEmitter emitter, string targetBand)
    {
        if (emitter is null) return;

        lock (Gate)
        {
            var supportType = FindHighContrastSupportType(targetBand);
            if (supportType is null) return;
            EnsureInitializedForType(emitter, supportType);
        }
    }

    internal static void EnsureInitializedForType(DynamicAdapterEmitter emitter, Type supportType)
    {
        if (emitter is null || supportType is null) return;

        const BindingFlags staticFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static;
        var shimmedUiShell = false;

        try
        {
            var uiShellField = supportType.GetField("s_uiShell", staticFlags);
            if (uiShellField is null) return;

            var existingUiShell = uiShellField.GetValue(null);
            if (existingUiShell is null && uiShellField.FieldType.IsInterface)
            {
                var uiShellProxy = emitter.CreateProxy(uiShellField.FieldType, new VsUiShellBridge());
                uiShellField.SetValue(null, uiShellProxy);
                shimmedUiShell = true;
            }
        }
        catch
        {
            return;
        }

        // M2: Set s_designerTheme = Light immediately after s_uiShell assignment so any failure shimming
        // s_environmentService cannot leave Dark (0) paired with a Light-color s_uiShell shim.
        if (shimmedUiShell)
        {
            try
            {
                var themeField = supportType.GetField("s_designerTheme", staticFlags);
                if (themeField is not null && themeField.FieldType.IsEnum)
                {
                    var lightValue = Enum.IsDefined(themeField.FieldType, "Light")
                        ? Enum.Parse(themeField.FieldType, "Light")
                        : (Enum.IsDefined(themeField.FieldType, "Default") ? Enum.Parse(themeField.FieldType, "Default") : null);
                    if (lightValue is not null)
                        themeField.SetValue(null, lightValue);
                }
            }
            catch
            {
            }
        }

        // Isolate optional IEnvironmentService shim in its own try/catch.
        try
        {
            var envField = supportType.GetField("s_environmentService", staticFlags);
            if (envField is not null && envField.GetValue(null) is null && envField.FieldType.IsInterface)
            {
                var envProxy = emitter.CreateProxy(envField.FieldType, new EnvironmentServiceBridge());
                envField.SetValue(null, envProxy);
            }
        }
        catch
        {
        }
    }

    private static Type? FindHighContrastSupportType(string targetBand)
    {
        int expectedMajor = 0;
        string? expectedVersion = null;
        foreach (var entry in WindowsManagedDtsLocator.SupportedBands)
        {
            if (string.Equals(entry.Band, targetBand, StringComparison.Ordinal))
            {
                expectedMajor = entry.MajorVersion;
                expectedVersion = entry.AssemblyVersion;
                break;
            }
        }
        if (expectedMajor <= 0 || expectedVersion is null)
            return null;

        foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
        {
            if (asm.IsDynamic) continue;
            AssemblyName? name;
            try { name = asm.GetName(); } catch { continue; }
            if (string.Equals(name.Name, GraphAssemblySimpleName, StringComparison.OrdinalIgnoreCase)
                && name.Version?.Major == expectedMajor)
            {
                var found = asm.GetType(HighContrastSupportTypeName, throwOnError: false);
                if (found is not null) return found;
            }
        }

        // H2: Resolve strictly within the requested band major (suppressing cross-band redirects) so a 16.0 session
        // never accidentally loads a 17.x Graph assembly from unversioned SSMS 22 folders.
        using (SsisAssemblyResolver.Shared.BeginSuppressCoreRedirects())
        {
            var graphAsm = SsisAssemblyResolver.Shared.Resolve(
                $"{GraphAssemblySimpleName}, Version={expectedVersion}, Culture=neutral, PublicKeyToken={WindowsManagedDtsLocator.PublicKeyToken}");
            if (graphAsm is null) return null;
            AssemblyName? loadedName;
            try { loadedName = graphAsm.GetName(); } catch { return null; }
            if (loadedName.Version?.Major != expectedMajor) return null;
            return graphAsm.GetType(HighContrastSupportTypeName, throwOnError: false);
        }
    }

    /// <summary>Maps Visual Studio __VSSYSCOLOREX indices to readable Windows SystemColors (Win32 COLORREF BGR).</summary>
    internal static uint ResolveWin32SysColor(int vsSysColorIndex)
    {
        Color color = vsSysColorIndex switch
        {
            -202 or -197 or -196 or -190 or -189 or -185 or -165 or -152 or -144 or -138 or -113 or -86 or -70 or -59 or -16 => SystemColors.ControlText,
            -198 or -155 or -150 or -146 or -115 or -10 => SystemColors.Highlight,
            -199 or -156 or -151 or -114 or -11 => SystemColors.HighlightText,
            -194 or -193 or -167 or -166 => SystemColors.GrayText,
            -186 or -184 => SystemColors.HotTrack,
            -203 or -195 or -192 or -188 or -187 or -149 or -143 or -137 or -120 or -87 or -71 or -60 or -17 => SystemColors.Window,
            _ => SystemColors.Control
        };
        return unchecked((uint)ColorTranslator.ToWin32(color));
    }

    private sealed class VsUiShellBridge : IDynamicMethodBridge
    {
        public object? Invoke(string methodName, object?[] args)
        {
            if (string.Equals(methodName, "GetVSSysColorEx", StringComparison.Ordinal) && args.Length >= 2)
            {
                var idx = args[0] is not null ? Convert.ToInt32(args[0]) : 0;
                args[1] = ResolveWin32SysColor(idx);
                return 0; // S_OK
            }
            // M2: Return E_NOTIMPL for unhandled COM methods so callers never dereference uninitialized out params.
            return ENotImpl;
        }
    }

    private sealed class EnvironmentServiceBridge : IDynamicMethodBridge
    {
        public object? Invoke(string methodName, object?[] args)
        {
            if (string.Equals(methodName, "GetThemeInvertedImageList", StringComparison.Ordinal) && args.Length >= 1)
                return args[0];
            if (string.Equals(methodName, "GetThemeInvertedIcon", StringComparison.Ordinal) && args.Length >= 1)
                return args[0];
            if (string.Equals(methodName, "GetEnvironmentColor", StringComparison.Ordinal))
                return SystemColors.Control;
            return null;
        }
    }
}
