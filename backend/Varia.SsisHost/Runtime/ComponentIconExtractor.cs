using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Resources;
using System.Runtime.InteropServices;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// Tracks the strict total encoded icon payload budget across an entire extension discovery response
/// so icon payloads stay compact and well under Protocol v2 limits.
/// </summary>
internal sealed class IconPayloadBudget
{
    private int remainingBytes;

    public IconPayloadBudget(int maxTotalBytes = ComponentIconExtractor.MaxTotalIconPayloadBytes)
    {
        remainingBytes = Math.Max(0, maxTotalBytes);
    }

    public int RemainingBytes => remainingBytes;

    public bool TryReserve(int byteCount)
    {
        if (byteCount <= 0 || byteCount > remainingBytes) return false;
        remainingBytes -= byteCount;
        return true;
    }
}

/// <summary>
/// Dynamically extracts component-registered SSIS icons strictly at runtime in memory from already-installed
/// Windows assemblies and native SSIS DLL resources (zero bundled icons, zero compile-time Microsoft.SqlServer.* refs).
/// Normalizes icons into validated 32x32 PNG data URIs with strict per-icon &amp; total-response budgets and full GDI+ disposal.
/// </summary>
internal sealed class ComponentIconExtractor : IDisposable
{
    public const int TargetIconSize = 32;
    public const int MaxIconPngBytes = 16 * 1024;
    public const int MaxIconDataUrlChars = 24_576;
    public const int MaxTotalIconPayloadBytes = 512 * 1024;

    private const int MaxRawResourceBytes = 256 * 1024;
    private const string DataUrlPrefix = "data:image/png;base64,";

    private static readonly byte[] PngMagic = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
    private static readonly byte[] IcoMagic = { 0x00, 0x00, 0x01, 0x00 };

    private static readonly string[] DtsAttributeNames =
    {
        "DtsTaskAttribute",
        "DtsPipelineComponentAttribute",
        "DtsConnectionAttribute"
    };

    private const uint LoadLibraryAsDatafile = 0x00000002;
    private const uint LoadLibraryAsImageResource = 0x00000020;
    private const uint ImageIcon = 1;
    private const uint LrDefaultSize = 0x00000040;
    private static readonly IntPtr RtGroupIcon = new(14);

    private readonly Dictionary<string, Assembly?> assemblyCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string?> resourceDataUrlCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly Func<string, Assembly?>? customAssemblyLoader;
    private readonly bool allowNativeWin32Extraction;
    private AppDomain? isolatedDomain;
    private IsolatedIconWorker? isolatedWorker;
    private bool isolatedInitFailed;
    private bool disposed;

    public ComponentIconExtractor(
        Func<string, Assembly?>? assemblyLoader = null,
        bool allowNativeWin32Extraction = true)
    {
        customAssemblyLoader = assemblyLoader;
        this.allowNativeWin32Extraction = allowNativeWin32Extraction;
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        isolatedWorker = null;
        if (isolatedDomain is not null)
        {
            try { AppDomain.Unload(isolatedDomain); } catch { }
            isolatedDomain = null;
        }
    }

    /// <summary>
    /// Attempts to extract, normalize, validate, and budget-charge the registered icon for a discovered
    /// <c>TaskInfo</c>, <c>PipelineComponentInfo</c>, or <c>ConnectionInfo</c>.
    /// Any exception is caught and isolated so a broken component simply falls back to <c>null</c>.
    /// </summary>
    public string? TryExtractDataUrl(object info, IconPayloadBudget budget)
    {
        if (info is null || budget is null || budget.RemainingBytes <= DataUrlPrefix.Length + 16)
            return null;

        try
        {
            var dataUrl = ExtractUnbudgeted(info);
            if (dataUrl is null) return null;
            if (!IsValidPngDataUrl(dataUrl)) return null;
            return budget.TryReserve(dataUrl.Length) ? dataUrl : null;
        }
        catch
        {
            // Isolate per-component failures so discovery always completes cleanly.
            return null;
        }
    }

    private string? ExtractUnbudgeted(object info)
    {
        // 1. Direct Icon / Image property on info object (if exposed and non-null).
        // Dispose freshly allocated GDI handles returned by ManagedDTS / COM TaskInfo.Icon properties.
        var directIcon = ReadProperty(info, "Icon");
        var ownsDirectIcon = ShouldDisposeDirectIcon(info);
        try
        {
            if (directIcon is Icon iconObj)
            {
                var encoded = NormalizeIconToDataUrl(iconObj);
                if (encoded is not null) return encoded;
            }
            else if (directIcon is Image imageObj)
            {
                var encoded = NormalizeImageToDataUrl(imageObj);
                if (encoded is not null) return encoded;
            }
        }
        finally
        {
            if (ownsDirectIcon && directIcon is IDisposable disposableDirect)
            {
                try { disposableDirect.Dispose(); } catch { }
            }
        }

        var iconResource = TrimOrNull(ReadStringProperty(info, "IconResource"));
        var iconFile = TrimOrNull(ReadStringProperty(info, "IconFile"));
        var fileName = TrimOrNull(ReadStringProperty(info, "FileName"));
        var creationName = TrimOrNull(ReadStringProperty(info, "CreationName"));
        var taskTypeName = TrimOrNull(ReadStringProperty(info, "TaskTypeName"));
        var uiTypeName = TrimOrNull(ReadStringProperty(info, "UITypeName"));

        // 2. Managed assembly embedded manifest resources, .resources tables, and [DtsTask]/[DtsPipelineComponent]/[DtsConnection] attributes.
        var candidateTypes = new List<Type>();
        TryResolveType(creationName, candidateTypes);
        TryResolveType(taskTypeName, candidateTypes);

        var resourceCandidates = new List<string>();
        var isNumericIconResource = iconResource is not null && int.TryParse(iconResource, out _);
        if (iconResource is not null && !isNumericIconResource)
            AddUnique(resourceCandidates, iconResource);

        foreach (var compType in candidateTypes)
        {
            foreach (var attrRes in ReadAttributeIconResources(compType))
            {
                if (!int.TryParse(attrRes, out _))
                    AddUnique(resourceCandidates, attrRes);
            }
        }

        if (resourceCandidates.Count > 0)
        {
            var candidateAssemblies = CollectManagedAssemblies(candidateTypes, creationName, taskTypeName, iconFile, fileName, uiTypeName);
            foreach (var asm in candidateAssemblies)
            {
                foreach (var resName in resourceCandidates)
                {
                    var cacheKey = "asm|" + (asm.FullName ?? asm.GetName().Name ?? string.Empty) + "|" + resName;
                    if (!resourceDataUrlCache.TryGetValue(cacheKey, out var cached))
                    {
                        cached = TryExtractFromManagedAssembly(asm, resName);
                        resourceDataUrlCache[cacheKey] = cached;
                    }
                    if (cached is not null) return cached;
                }
            }
        }

        // 2b. Unloaded managed assemblies: inspect in a disposable isolated AppDomain (ReflectionOnlyLoad)
        // so arbitrary 3rd-party / UITypeName assemblies are NEVER permanently loaded into the default AppDomain.
        if (customAssemblyLoader is null)
        {
            var isolatedResult = TryExtractViaIsolatedAppDomain(
                creationName,
                taskTypeName,
                iconFile,
                fileName,
                uiTypeName,
                isNumericIconResource ? null : iconResource);
            if (isolatedResult is not null) return isolatedResult;
        }

        // 3. Explicit standalone .ico / .png file path (when IconFile/FileName points directly to a local file).
        var fileCandidate = ResolveExistingSafeLocalFile(iconFile, fileName);
        if (fileCandidate is not null)
        {
            var ext = Path.GetExtension(fileCandidate);
            if (ext.Equals(".ico", StringComparison.OrdinalIgnoreCase)
                || ext.Equals(".png", StringComparison.OrdinalIgnoreCase)
                || ext.Equals(".bmp", StringComparison.OrdinalIgnoreCase))
            {
                var cacheKey = "file|" + fileCandidate;
                if (!resourceDataUrlCache.TryGetValue(cacheKey, out var cached))
                {
                    cached = TryExtractFromImageFile(fileCandidate);
                    resourceDataUrlCache[cacheKey] = cached;
                }
                if (cached is not null) return cached;
            }
            else if (allowNativeWin32Extraction
                && (ext.Equals(".dll", StringComparison.OrdinalIgnoreCase) || ext.Equals(".exe", StringComparison.OrdinalIgnoreCase))
                && iconResource is not null
                && int.TryParse(iconResource, out var iconResNum)
                && iconResNum >= -ushort.MaxValue)
            {
                // 4. Native Win32 DLL icon resource (explicit numeric ID -65535..-1 or 0-based index ONLY; never generic shell DLL icon).
                var cacheKey = "native|" + fileCandidate + "|" + iconResNum;
                if (!resourceDataUrlCache.TryGetValue(cacheKey, out var cached))
                {
                    cached = TryExtractFromNativeModule(fileCandidate, iconResNum);
                    resourceDataUrlCache[cacheKey] = cached;
                }
                if (cached is not null) return cached;
            }
        }

        return null;
    }

    private void TryResolveType(string? typeName, List<Type> target)
    {
        if (string.IsNullOrWhiteSpace(typeName) || !typeName!.Contains(","))
            return;

        try
        {
            var asmPart = ExtractAssemblyNamePart(typeName);
            var typePart = ExtractTypeNamePart(typeName);
            if (asmPart is null || typePart is null) return;

            var asm = LoadAssemblyCached(asmPart);
            var resolved = asm?.GetType(typePart, throwOnError: false, ignoreCase: false);
            if (resolved is not null && !target.Contains(resolved))
                target.Add(resolved);
        }
        catch
        {
            // Ignore unresolvable component types.
        }
    }

    private List<Assembly> CollectManagedAssemblies(
        List<Type> resolvedTypes,
        string? creationName,
        string? taskTypeName,
        string? iconFile,
        string? fileName,
        string? uiTypeName)
    {
        var list = new List<Assembly>();
        void AddAsm(Assembly? asm)
        {
            if (asm is not null && !list.Contains(asm))
                list.Add(asm);
        }

        foreach (var t in resolvedTypes)
            AddAsm(t.Assembly);

        TryAddAssemblyFromQualifiedType(creationName, AddAsm);
        TryAddAssemblyFromQualifiedType(taskTypeName, AddAsm);

        if (iconFile is not null && !LooksLikeFilePath(iconFile))
            AddAsm(LoadAssemblyCached(iconFile));
        if (fileName is not null && !LooksLikeFilePath(fileName))
            AddAsm(LoadAssemblyCached(fileName));

        TryAddAssemblyFromQualifiedType(uiTypeName, AddAsm);

        return list;
    }

    private void TryAddAssemblyFromQualifiedType(string? qualifiedTypeName, Action<Assembly?> add)
    {
        var asmPart = ExtractAssemblyNamePart(qualifiedTypeName);
        if (asmPart is not null)
            add(LoadAssemblyCached(asmPart));
    }

    private Assembly? LoadAssemblyCached(string assemblyName)
    {
        if (assemblyCache.TryGetValue(assemblyName, out var cached))
            return cached;

        Assembly? loaded = null;
        try
        {
            loaded = customAssemblyLoader is not null
                ? customAssemblyLoader(assemblyName)
                : FindAlreadyLoadedAssembly(assemblyName);
        }
        catch
        {
            loaded = null;
        }
        assemblyCache[assemblyName] = loaded;
        return loaded;
    }

    internal static Assembly? FindAlreadyLoadedAssembly(string assemblyName)
    {
        var simpleName = assemblyName.Split(',')[0].Trim();
        Assembly? simpleMatch = null;
        foreach (var existing in AppDomain.CurrentDomain.GetAssemblies())
        {
            try
            {
                if (string.Equals(existing.FullName, assemblyName, StringComparison.OrdinalIgnoreCase))
                    return existing;
                var existingSimple = existing.GetName().Name;
                if (simpleMatch is null
                    && (string.Equals(existingSimple, assemblyName, StringComparison.OrdinalIgnoreCase)
                        || string.Equals(existingSimple, simpleName, StringComparison.OrdinalIgnoreCase)))
                {
                    simpleMatch = existing;
                }
            }
            catch
            {
                // Ignore dynamic/collectible inspection errors.
            }
        }
        return simpleMatch;
    }

    private static bool ShouldDisposeDirectIcon(object info)
    {
        try
        {
            if (Marshal.IsComObject(info)) return true;
        }
        catch { }

        var ns = info.GetType().Namespace;
        return ns is not null && ns.StartsWith("Microsoft.SqlServer.Dts", StringComparison.Ordinal);
    }

    private string? TryExtractViaIsolatedAppDomain(
        string? creationName,
        string? taskTypeName,
        string? iconFile,
        string? fileName,
        string? uiTypeName,
        string? iconResource)
    {
        if (disposed || isolatedInitFailed) return null;

        var candidateAssemblies = new List<string>();
        void AddName(string? name)
        {
            if (string.IsNullOrWhiteSpace(name)) return;
            var trimmed = name!.Trim();
            if (FindAlreadyLoadedAssembly(trimmed) is not null) return;
            AddUnique(candidateAssemblies, trimmed);
        }

        AddName(ExtractAssemblyNamePart(creationName));
        AddName(ExtractAssemblyNamePart(taskTypeName));
        if (iconFile is not null && !LooksLikeFilePath(iconFile)) AddName(iconFile);
        if (fileName is not null && !LooksLikeFilePath(fileName)) AddName(fileName);
        AddName(ExtractAssemblyNamePart(uiTypeName));

        if (candidateAssemblies.Count == 0) return null;

        var cacheKey = "iso|" + (creationName ?? "") + "|" + (taskTypeName ?? "") + "|" + (iconResource ?? "") + "|" + (uiTypeName ?? "");
        if (resourceDataUrlCache.TryGetValue(cacheKey, out var cached))
            return cached;

        var worker = EnsureIsolatedWorker();
        if (worker is null)
        {
            resourceDataUrlCache[cacheKey] = null;
            return null;
        }

        string? result = null;
        try
        {
            result = worker.TryExtract(
                candidateAssemblies.ToArray(),
                ExtractTypeNamePart(creationName),
                ExtractTypeNamePart(taskTypeName),
                iconResource);
        }
        catch
        {
            result = null;
        }

        resourceDataUrlCache[cacheKey] = result;
        return result;
    }

    private IsolatedIconWorker? EnsureIsolatedWorker()
    {
        if (isolatedWorker is not null) return isolatedWorker;
        if (isolatedInitFailed || disposed) return null;

        try
        {
            var setup = new AppDomainSetup
            {
                ApplicationBase = AppDomain.CurrentDomain.SetupInformation.ApplicationBase
            };
            var domain = AppDomain.CreateDomain("Varia.SsisHost.IconInspector." + Guid.NewGuid().ToString("N"), null, setup);
            try
            {
                var worker = (IsolatedIconWorker)domain.CreateInstanceAndUnwrap(
                    typeof(IsolatedIconWorker).Assembly.FullName!,
                    typeof(IsolatedIconWorker).FullName!);
                isolatedDomain = domain;
                isolatedWorker = worker;
                return worker;
            }
            catch
            {
                try { AppDomain.Unload(domain); } catch { }
                isolatedInitFailed = true;
                return null;
            }
        }
        catch
        {
            isolatedInitFailed = true;
            return null;
        }
    }

    internal sealed class IsolatedIconWorker : MarshalByRefObject
    {
        private readonly object probeGate = new();
        private readonly List<string> probeDirectories = new();
        private bool resolverRegistered;

        public IsolatedIconWorker()
        {
            EnsureResolverRegistered();
        }

        private void EnsureResolverRegistered()
        {
            lock (probeGate)
            {
                if (resolverRegistered) return;
                resolverRegistered = true;
                AddDefaultProbeDirectoriesLocked();
                AppDomain.CurrentDomain.ReflectionOnlyAssemblyResolve += OnReflectionOnlyAssemblyResolve;
            }
        }

        private void AddDefaultProbeDirectoriesLocked()
        {
            AddProbeDirectoryLocked(AppDomain.CurrentDomain.BaseDirectory);
            // Strictly x64 SQL Server bands (2019/2022/2025) — 32-bit SSIS installations are unsupported.
            var bands = new[] { "170", "160", "150" };
            for (var b = 0; b < bands.Length; b++)
            {
                var sqlRoot = SsisAssemblyResolver.DefaultResolveBandRoot(bands[b]);
                if (string.IsNullOrEmpty(sqlRoot) || !Directory.Exists(sqlRoot)) continue;
                AddProbeDirectoryLocked(Path.Combine(sqlRoot!, "SDK", "Assemblies"));
                AddProbeDirectoryWithChildrenLocked(Path.Combine(sqlRoot!, "DTS", "PipelineComponents"));
                AddProbeDirectoryWithChildrenLocked(Path.Combine(sqlRoot!, "DTS", "Tasks"));
                AddProbeDirectoryWithChildrenLocked(Path.Combine(sqlRoot!, "DTS", "Connections"));
                AddProbeDirectoryLocked(Path.Combine(sqlRoot!, "DTS", "ForEachEnumerators"));
                AddProbeDirectoryLocked(Path.Combine(sqlRoot!, "DTS", "LogProviders"));
                AddProbeDirectoryLocked(Path.Combine(sqlRoot!, "DTS", "Binn"));
                AddProbeDirectoryLocked(Path.Combine(sqlRoot!, "DTS", "Binn", "Smo"));
                AddProbeDirectoryWithChildrenLocked(Path.Combine(sqlRoot!, "DTS", "Extensions"));
            }
        }

        private void AddProbeDirectoryWithChildrenLocked(string dir)
        {
            AddProbeDirectoryLocked(dir);
            if (!Directory.Exists(dir)) return;
            try
            {
                var children = Directory.GetDirectories(dir);
                Array.Sort(children, StringComparer.OrdinalIgnoreCase);
                var limit = Math.Min(children.Length, 32);
                for (var i = 0; i < limit; i++)
                    AddProbeDirectoryLocked(children[i]);
            }
            catch
            {
            }
        }

        private void AddProbeDirectoryLocked(string? dir)
        {
            if (string.IsNullOrWhiteSpace(dir)) return;
            try
            {
                var full = Path.GetFullPath(dir!.Trim());
                if (!Directory.Exists(full)) return;
                for (var i = 0; i < probeDirectories.Count; i++)
                {
                    if (string.Equals(probeDirectories[i], full, StringComparison.OrdinalIgnoreCase))
                        return;
                }
                probeDirectories.Add(full);
            }
            catch
            {
            }
        }

        private Assembly? OnReflectionOnlyAssemblyResolve(object sender, ResolveEventArgs args)
        {
            if (string.IsNullOrWhiteSpace(args.Name)) return null;

            string? simpleName = null;
            try { simpleName = new AssemblyName(args.Name).Name; }
            catch { simpleName = null; }

            var alreadyLoaded = AppDomain.CurrentDomain.ReflectionOnlyGetAssemblies();
            for (var i = 0; i < alreadyLoaded.Length; i++)
            {
                var candidate = alreadyLoaded[i];
                if (string.Equals(candidate.FullName, args.Name, StringComparison.OrdinalIgnoreCase))
                    return candidate;
            }

            try
            {
                return Assembly.ReflectionOnlyLoad(args.Name);
            }
            catch
            {
            }

            if (!string.IsNullOrWhiteSpace(simpleName))
            {
                // 1. Check directory of the requesting assembly first.
                try
                {
                    var reqLoc = args.RequestingAssembly?.Location;
                    if (!string.IsNullOrEmpty(reqLoc))
                    {
                        var reqDir = Path.GetDirectoryName(reqLoc);
                        if (!string.IsNullOrEmpty(reqDir))
                        {
                            var sibling = Path.Combine(reqDir!, simpleName + ".dll");
                            if (File.Exists(sibling))
                                return Assembly.ReflectionOnlyLoadFrom(sibling);
                        }
                    }
                }
                catch
                {
                }

                // 2. Check registered target folders and SQL Server SDK / DTS folders.
                string[] dirs;
                lock (probeGate) dirs = probeDirectories.ToArray();
                for (var i = 0; i < dirs.Length; i++)
                {
                    try
                    {
                        var path = Path.Combine(dirs[i], simpleName + ".dll");
                        if (File.Exists(path))
                            return Assembly.ReflectionOnlyLoadFrom(path);
                    }
                    catch
                    {
                    }
                }

                // 3. Fallback to any already-loaded reflection-only assembly with matching simple name.
                for (var i = 0; i < alreadyLoaded.Length; i++)
                {
                    var candidate = alreadyLoaded[i];
                    if (string.Equals(candidate.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase))
                        return candidate;
                }
            }

            return null;
        }

        public string? TryExtract(string[] assemblyNames, string? creationTypeName, string? taskTypeName, string? iconResource)
        {
            EnsureResolverRegistered();
            var loaded = new List<Assembly>(assemblyNames.Length);
            var resources = new List<string>();
            if (!string.IsNullOrWhiteSpace(iconResource))
                AddUnique(resources, iconResource!.Trim());

            for (var i = 0; i < assemblyNames.Length; i++)
            {
                var entry = assemblyNames[i];
                if (string.IsNullOrWhiteSpace(entry)) continue;

                Assembly? asm = null;
                try
                {
                    if (File.Exists(entry))
                    {
                        lock (probeGate) AddProbeDirectoryLocked(Path.GetDirectoryName(entry));
                        asm = Assembly.ReflectionOnlyLoadFrom(entry);
                    }
                    else
                    {
                        asm = Assembly.ReflectionOnlyLoad(entry);
                    }
                }
                catch
                {
                    asm = null;
                }
                if (asm is null) continue;
                try
                {
                    if (!string.IsNullOrEmpty(asm.Location))
                    {
                        lock (probeGate) AddProbeDirectoryLocked(Path.GetDirectoryName(asm.Location));
                    }
                }
                catch
                {
                }
                loaded.Add(asm);

                TryCollectAttributeResources(asm, creationTypeName, resources);
                TryCollectAttributeResources(asm, taskTypeName, resources);
            }

            if (resources.Count == 0) return null;

            for (var i = 0; i < loaded.Count; i++)
            {
                for (var r = 0; r < resources.Count; r++)
                {
                    var encoded = TryExtractFromManagedAssembly(loaded[i], resources[r]);
                    if (encoded is not null) return encoded;
                }
            }
            return null;
        }

        private static void TryCollectAttributeResources(Assembly asm, string? typeName, List<string> target)
        {
            if (string.IsNullOrWhiteSpace(typeName)) return;
            try
            {
                var type = asm.GetType(typeName!, throwOnError: false, ignoreCase: false);
                if (type is null) return;
                foreach (var res in ReadAttributeIconResources(type))
                {
                    if (!int.TryParse(res, out _))
                        AddUnique(target, res);
                }
            }
            catch { }
        }
    }

    private static IEnumerable<string> ReadAttributeIconResources(Type type)
    {
        IList<CustomAttributeData>? attrData = null;
        try
        {
            attrData = CustomAttributeData.GetCustomAttributes(type);
        }
        catch
        {
            attrData = null;
        }

        if (attrData is not null)
        {
            foreach (var cad in attrData)
            {
                string? attrName = null;
                try { attrName = cad.AttributeType.Name; } catch { continue; }
                if (!IsDtsAttributeName(attrName)) continue;

                if (cad.NamedArguments is null) continue;
                foreach (var named in cad.NamedArguments)
                {
                    if (!string.Equals(named.MemberName, "IconResource", StringComparison.OrdinalIgnoreCase))
                        continue;
                    var value = TrimOrNull(named.TypedValue.Value as string);
                    if (value is not null) yield return value;
                }
            }
            yield break;
        }

        object[] attrs;
        try
        {
            attrs = type.GetCustomAttributes(inherit: false);
        }
        catch
        {
            yield break;
        }

        foreach (var attr in attrs)
        {
            if (attr is null) continue;
            if (!IsDtsAttributeName(attr.GetType().Name)) continue;

            var value = TrimOrNull(ReadStringProperty(attr, "IconResource"));
            if (value is not null) yield return value;
        }
    }

    private static bool IsDtsAttributeName(string? attrName)
    {
        if (string.IsNullOrEmpty(attrName)) return false;
        foreach (var expected in DtsAttributeNames)
        {
            if (string.Equals(attrName, expected, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    internal static string? TryExtractFromManagedAssembly(Assembly assembly, string resourceName)
    {
        string[] manifestNames;
        try
        {
            manifestNames = assembly.GetManifestResourceNames();
        }
        catch
        {
            return null;
        }

        if (manifestNames.Length == 0) return null;

        // 1. Exact manifest resource stream match.
        using (var exact = assembly.GetManifestResourceStream(resourceName))
        {
            if (exact is not null)
            {
                var encoded = DecodeStreamToDataUrl(exact);
                if (encoded is not null) return encoded;
            }
        }

        // 2. Case-insensitive exact or suffix match on manifest resources.
        var suffixWithDot = "." + resourceName;
        var hasImageExt = HasImageExtension(resourceName);
        foreach (var candidate in manifestNames)
        {
            if (candidate.EndsWith(".resources", StringComparison.OrdinalIgnoreCase))
                continue;

            var isMatch = string.Equals(candidate, resourceName, StringComparison.OrdinalIgnoreCase)
                || candidate.EndsWith(suffixWithDot, StringComparison.OrdinalIgnoreCase)
                || (hasImageExt && candidate.EndsWith(resourceName, StringComparison.OrdinalIgnoreCase));
            if (!isMatch) continue;

            using var stream = assembly.GetManifestResourceStream(candidate);
            if (stream is null) continue;
            var encoded = DecodeStreamToDataUrl(stream);
            if (encoded is not null) return encoded;
        }

        // 3. Embedded .resources ResourceReader fallback (e.g., Properties.Resources.resources).
        // Check enumerator.Key BEFORE reading enumerator.Value so non-matching GDI+ resources are never materialized or leaked.
        var keyWithoutExt = Path.GetFileNameWithoutExtension(resourceName);
        foreach (var candidate in manifestNames)
        {
            if (!candidate.EndsWith(".resources", StringComparison.OrdinalIgnoreCase))
                continue;

            try
            {
                using var stream = assembly.GetManifestResourceStream(candidate);
                if (stream is null) continue;
                using var reader = new ResourceReader(stream);
                var enumerator = reader.GetEnumerator();
                while (enumerator.MoveNext())
                {
                    if (enumerator.Key is not string key) continue;
                    var keyMatch = string.Equals(key, resourceName, StringComparison.OrdinalIgnoreCase)
                        || (!string.IsNullOrEmpty(keyWithoutExt) && string.Equals(key, keyWithoutExt, StringComparison.OrdinalIgnoreCase));
                    if (!keyMatch) continue;

                    var value = enumerator.Value;
                    try
                    {
                        if (value is Icon resIcon)
                        {
                            var encoded = NormalizeIconToDataUrl(resIcon);
                            if (encoded is not null) return encoded;
                        }
                        else if (value is Image resImage)
                        {
                            var encoded = NormalizeImageToDataUrl(resImage);
                            if (encoded is not null) return encoded;
                        }
                        else if (value is byte[] rawBytes)
                        {
                            var encoded = DecodeBytesToDataUrl(rawBytes);
                            if (encoded is not null) return encoded;
                        }
                    }
                    finally
                    {
                        if (value is IDisposable disposable)
                            disposable.Dispose();
                    }
                }
            }
            catch
            {
                // Ignore malformed or non-standard .resources streams.
            }
        }

        return null;
    }

    internal static string? TryExtractFromImageFile(string filePath)
    {
        if (!IsSafeLocalFilePath(filePath)) return null;
        var fi = new FileInfo(filePath);
        if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxRawResourceBytes)
            return null;

        using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        return DecodeStreamToDataUrl(fs);
    }

    internal static string? TryExtractFromNativeModule(string modulePath, int iconResourceNumber)
    {
        // Guard negative resource IDs strictly to -65535..-1 so MAKEINTRESOURCE(absId) always satisfies IS_INTRESOURCE
        // and LoadImageW can never dereference a > 0xFFFF value as a raw LPCWSTR pointer.
        if (!IsSafeLocalFilePath(modulePath) || !File.Exists(modulePath) || iconResourceNumber < -ushort.MaxValue)
            return null;

        var hModule = LoadLibraryEx(modulePath, IntPtr.Zero, LoadLibraryAsDatafile | LoadLibraryAsImageResource);
        if (hModule == IntPtr.Zero) return null;

        try
        {
            IntPtr targetResourceId = IntPtr.Zero;
            string? targetResourceName = null;

            if (iconResourceNumber < 0)
            {
                // Standard Win32 convention: negative IconResource (e.g. -201) denotes integer resource ID 201.
                targetResourceId = new IntPtr(-iconResourceNumber);
            }
            else
            {
                // Non-negative IconResource (e.g. 0) denotes 0-based index among RT_GROUP_ICON resources in the DLL.
                var found = false;
                var currentIndex = 0;
                EnumResNameProc callback = (_, _, lpszName, _) =>
                {
                    if (currentIndex == iconResourceNumber)
                    {
                        if (IsIntResource(lpszName))
                            targetResourceId = lpszName;
                        else
                            targetResourceName = Marshal.PtrToStringUni(lpszName);
                        found = true;
                        return false; // Stop enumeration once target index is located.
                    }
                    currentIndex++;
                    return true;
                };

                EnumResourceNames(hModule, RtGroupIcon, callback, IntPtr.Zero);
                GC.KeepAlive(callback);
                if (!found) return null;
            }

            IntPtr hIcon = targetResourceName is not null
                ? LoadImageByName(hModule, targetResourceName, ImageIcon, TargetIconSize, TargetIconSize, 0)
                : LoadImageById(hModule, targetResourceId, ImageIcon, TargetIconSize, TargetIconSize, 0);

            if (hIcon == IntPtr.Zero)
            {
                hIcon = targetResourceName is not null
                    ? LoadImageByName(hModule, targetResourceName, ImageIcon, 0, 0, LrDefaultSize)
                    : LoadImageById(hModule, targetResourceId, ImageIcon, 0, 0, LrDefaultSize);
            }

            if (hIcon == IntPtr.Zero) return null;

            try
            {
                using var icon = Icon.FromHandle(hIcon);
                return NormalizeIconToDataUrl(icon);
            }
            finally
            {
                DestroyIcon(hIcon);
            }
        }
        finally
        {
            FreeLibrary(hModule);
        }
    }

    internal static string? DecodeStreamToDataUrl(Stream stream)
    {
        var bytes = ReadBoundedBytes(stream, MaxRawResourceBytes);
        return bytes is null ? null : DecodeBytesToDataUrl(bytes);
    }

    internal static string? DecodeBytesToDataUrl(byte[] rawBytes)
    {
        if (rawBytes is null || rawBytes.Length < 8 || rawBytes.Length > MaxRawResourceBytes)
            return null;

        if (StartsWith(rawBytes, IcoMagic))
        {
            // Prefer the sharpest frame near 32x32 (GDI+ selects the closest icon directory entry).
            try
            {
                using var ms = new MemoryStream(rawBytes, writable: false);
                using var sizedIcon = new Icon(ms, new Size(TargetIconSize, TargetIconSize));
                var encoded = NormalizeIconToDataUrl(sizedIcon);
                if (encoded is not null) return encoded;
            }
            catch
            {
                // Fall back to default Icon constructor below.
            }

            try
            {
                using var ms = new MemoryStream(rawBytes, writable: false);
                using var fallbackIcon = new Icon(ms);
                return NormalizeIconToDataUrl(fallbackIcon);
            }
            catch
            {
                return null;
            }
        }

        // Standard raster image (PNG, BMP, GIF, JPEG).
        try
        {
            using var ms = new MemoryStream(rawBytes, writable: false);
            using var img = Image.FromStream(ms, useEmbeddedColorManagement: false, validateImageData: true);
            return NormalizeImageToDataUrl(img);
        }
        catch
        {
            return null;
        }
    }

    internal static string? NormalizeIconToDataUrl(Icon icon)
    {
        if (icon is null || icon.Width <= 0 || icon.Height <= 0)
            return null;

        using var sourceBitmap = icon.ToBitmap();
        return NormalizeImageToDataUrl(sourceBitmap);
    }

    internal static string? NormalizeImageToDataUrl(Image image)
    {
        if (image is null || image.Width <= 0 || image.Height <= 0)
            return null;

        using var canvas = new Bitmap(TargetIconSize, TargetIconSize, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(canvas))
        {
            g.Clear(Color.Transparent);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;

            var destRect = FitCentered(image.Width, image.Height, TargetIconSize, TargetIconSize);
            g.DrawImage(image, destRect);
        }

        if (!HasVisiblePixels(canvas))
            return null;

        using var outStream = new MemoryStream();
        canvas.Save(outStream, ImageFormat.Png);
        var pngBytes = outStream.ToArray();
        if (pngBytes.Length < PngMagic.Length || pngBytes.Length > MaxIconPngBytes)
            return null;

        if (!StartsWith(pngBytes, PngMagic))
            return null;

        var dataUrl = DataUrlPrefix + Convert.ToBase64String(pngBytes);
        return dataUrl.Length <= MaxIconDataUrlChars ? dataUrl : null;
    }

    private static Rectangle FitCentered(int srcW, int srcH, int dstW, int dstH)
    {
        if (srcW == srcH)
            return new Rectangle(0, 0, dstW, dstH);

        var scale = Math.Min((double)dstW / srcW, (double)dstH / srcH);
        var w = Math.Max(1, (int)Math.Round(srcW * scale));
        var h = Math.Max(1, (int)Math.Round(srcH * scale));
        var x = (dstW - w) / 2;
        var y = (dstH - h) / 2;
        return new Rectangle(x, y, w, h);
    }

    private static bool HasVisiblePixels(Bitmap bitmap)
    {
        var rect = new Rectangle(0, 0, bitmap.Width, bitmap.Height);
        var data = bitmap.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            var stride = Math.Abs(data.Stride);
            var buffer = new byte[stride * bitmap.Height];
            Marshal.Copy(data.Scan0, buffer, 0, buffer.Length);
            for (var y = 0; y < bitmap.Height; y++)
            {
                var rowOffset = y * stride;
                for (var x = 0; x < bitmap.Width; x++)
                {
                    if (buffer[rowOffset + (x * 4) + 3] > 0)
                        return true;
                }
            }
            return false;
        }
        finally
        {
            bitmap.UnlockBits(data);
        }
    }

    internal static bool IsValidPngDataUrl(string? dataUrl)
    {
        if (string.IsNullOrEmpty(dataUrl) || dataUrl!.Length > MaxIconDataUrlChars)
            return false;
        if (!dataUrl.StartsWith(DataUrlPrefix, StringComparison.Ordinal))
            return false;
        var b64 = dataUrl.Substring(DataUrlPrefix.Length);
        if (b64.Length < 12) return false;
        for (var i = 0; i < b64.Length; i++)
        {
            var ch = b64[i];
            var ok = (ch >= 'A' && ch <= 'Z')
                || (ch >= 'a' && ch <= 'z')
                || (ch >= '0' && ch <= '9')
                || ch == '+' || ch == '/' || ch == '=';
            if (!ok) return false;
        }
        try
        {
            var decoded = Convert.FromBase64String(b64);
            return decoded.Length >= PngMagic.Length
                && decoded.Length <= MaxIconPngBytes
                && StartsWith(decoded, PngMagic);
        }
        catch
        {
            return false;
        }
    }

    private static byte[]? ReadBoundedBytes(Stream stream, int maxBytes)
    {
        using var ms = new MemoryStream();
        var buffer = new byte[8192];
        var total = 0;
        int read;
        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
        {
            total += read;
            if (total > maxBytes) return null;
            ms.Write(buffer, 0, read);
        }
        return total == 0 ? null : ms.ToArray();
    }

    private static bool StartsWith(byte[] data, byte[] prefix)
    {
        if (data.Length < prefix.Length) return false;
        for (var i = 0; i < prefix.Length; i++)
        {
            if (data[i] != prefix[i]) return false;
        }
        return true;
    }

    internal static bool IsSafeLocalFilePath(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var path = value!.Trim();
        if (path.Length < 4 || path.IndexOf('\0') >= 0) return false;

        // Reject UNC shares (\\server\share, //server/share) and Win32/NT device paths (\\?\, \\.\, \??\).
        if (path[0] == '\\' || path[0] == '/') return false;

        // Require rooted local ASCII drive path (e.g. C:\... or C:/...).
        var drive = path[0];
        var isAsciiLetter = (drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z');
        if (!isAsciiLetter || path[1] != ':' || (path[2] != '\\' && path[2] != '/'))
            return false;

        // Reject NTFS Alternate Data Streams or extra colons after the drive prefix.
        if (path.IndexOf(':', 2) >= 0) return false;

        // Reject parent directory traversal segments ("..").
        var segments = path.Substring(3).Split('\\', '/');
        foreach (var seg in segments)
        {
            if (seg == "..") return false;
        }
        return true;
    }

    private static string? ResolveExistingSafeLocalFile(string? iconFile, string? fileName)
    {
        if (IsSafeLocalFilePath(iconFile) && File.Exists(iconFile))
            return iconFile;
        if (IsSafeLocalFilePath(fileName) && File.Exists(fileName))
            return fileName;
        return null;
    }

    private static bool LooksLikeFilePath(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        return value!.IndexOf('\\') >= 0
            || value.IndexOf('/') >= 0
            || value.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
            || value.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            || value.EndsWith(".ico", StringComparison.OrdinalIgnoreCase)
            || value.EndsWith(".png", StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasImageExtension(string value) =>
        value.EndsWith(".ico", StringComparison.OrdinalIgnoreCase)
        || value.EndsWith(".png", StringComparison.OrdinalIgnoreCase)
        || value.EndsWith(".bmp", StringComparison.OrdinalIgnoreCase)
        || value.EndsWith(".gif", StringComparison.OrdinalIgnoreCase);

    private static string? ExtractTypeNamePart(string? qualified)
    {
        if (string.IsNullOrWhiteSpace(qualified)) return null;
        var comma = qualified!.IndexOf(',');
        if (comma <= 0) return null;
        var part = qualified.Substring(0, comma).Trim();
        return part.Length > 0 ? part : null;
    }

    private static string? ExtractAssemblyNamePart(string? qualified)
    {
        if (string.IsNullOrWhiteSpace(qualified)) return null;
        var comma = qualified!.IndexOf(',');
        if (comma <= 0 || comma >= qualified.Length - 1) return null;
        var part = qualified.Substring(comma + 1).Trim();
        return part.Length > 0 ? part : null;
    }

    private static void AddUnique(List<string> list, string value)
    {
        foreach (var existing in list)
        {
            if (string.Equals(existing, value, StringComparison.OrdinalIgnoreCase))
                return;
        }
        list.Add(value);
    }

    private static object? ReadProperty(object target, string propertyName) =>
        target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);

    private static string? ReadStringProperty(object target, string propertyName) =>
        ReadProperty(target, propertyName) as string;

    private static string? TrimOrNull(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        return value!.Trim();
    }

    private static bool IsIntResource(IntPtr value) => ((ulong)value.ToInt64() >> 16) == 0;

    private delegate bool EnumResNameProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryEx(string lpFileName, IntPtr hFile, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeLibrary(IntPtr hModule);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumResourceNames(IntPtr hModule, IntPtr lpszType, EnumResNameProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", EntryPoint = "LoadImageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadImageById(IntPtr hinst, IntPtr lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);

    [DllImport("user32.dll", EntryPoint = "LoadImageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadImageByName(IntPtr hinst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);
}
