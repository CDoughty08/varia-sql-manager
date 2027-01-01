using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Resources;
using Varia.SsisHost;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost.Tests;

public static class ExtensionDiscoveryChecks
{
    public static void Run(Action<bool, string> check)
    {
        CheckExtensionWarmup(check);
        CheckDiscoveryFilteringSortingAndNoPathLeak(check);
        CheckIncludeBuiltInAndExplicitBandAndValidation(check);
        CheckBoundsCapAndTruncation(check);
        CheckPackageLoadFromXmlAndConnectionBaseService(check);
        CheckComInterfaceReflectorAndBadImageMessage(check);
        CheckComponentIconExtractionAndBudgets(check);
    }

    private class WarmupApplication
    {
        public int Reads;
        public object TaskInfos => ++Reads;
        public object ConnectionInfos => ++Reads;
        public object PipelineComponentInfos => ++Reads;
        public object ForEachEnumeratorInfos => ++Reads;
        public object LogProviderInfos => ++Reads;
    }

    private sealed class AnotherRuntime : WarmupApplication { }

    private sealed class RetryApplication
    {
        public int Attempts;
        public int OtherReads;
        public object TaskInfos => ++Attempts == 1 ? throw new InvalidOperationException() : Attempts;
        public object ConnectionInfos => ++OtherReads;
    }

    private static void CheckExtensionWarmup(Action<bool, string> check)
    {
        var first = new WarmupApplication();
        var next = new WarmupApplication();
        var other = new AnotherRuntime();
        ManagedDtsPackageLoader.WarmExtensionRegistries(first);
        ManagedDtsPackageLoader.WarmExtensionRegistries(next);
        ManagedDtsPackageLoader.WarmExtensionRegistries(other);
        check(first.Reads == 5 && next.Reads == 0 && other.Reads == 5,
            "Each runtime warms the extension catalog once across separate Application instances");

        var retry = new RetryApplication();
        ManagedDtsPackageLoader.WarmExtensionRegistries(retry);
        ManagedDtsPackageLoader.WarmExtensionRegistries(retry);
        ManagedDtsPackageLoader.WarmExtensionRegistries(retry);
        check(retry.Attempts == 2 && retry.OtherReads == 1, "Only failed extension catalog reads are retried");

        var assembly = BuildMockExtensionAssembly();
        var application = assembly.GetType("Microsoft.SqlServer.Dts.Runtime.Application", throwOnError: true)!;
        var before = MockCatalogStore.TaskInfoReads;
        System.Threading.Tasks.Parallel.For(0, 4, _ => ManagedDtsPackageLoader.WarmExtensionRegistries(assembly));
        ManagedDtsPackageLoader.WarmExtensionRegistries(Activator.CreateInstance(application));
        check(MockCatalogStore.TaskInfoReads == before + 1, "Concurrent project loads and standalone packages share one warm-up");
    }

    private static void CheckDiscoveryFilteringSortingAndNoPathLeak(Action<bool, string> check)
    {
        MockCatalogStore.Reset();
        MockCatalogStore.TaskInfos.AddRange(new[]
        {
            new MockTaskInfo("Data Flow Task", "SSIS.Pipeline.9", "Core pipeline", "PipelineUI", "Microsoft", "{1}", @"C:\Program Files\Microsoft SQL Server\170\DTS\Binn\DTSPipeline.dll"),
            new MockTaskInfo("Execute SQL Task", "Microsoft.SqlServer.Dts.Tasks.ExecuteSQLTask.ExecuteSQLTask, Microsoft.SqlServer.SQLTask, Version=17.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91", "Core SQL", "SqlUI", "Microsoft", "{2}", @"C:\secret\SQLTask.dll"),
            new MockTaskInfo("ReplacementTask", "SSIS.ReplacementTask.9", "Internal replacement", "", "Microsoft", "{3}", @"C:\secret\DTS.dll"),
            new MockTaskInfo("", "Microsoft.SqlServer.Dts.Tasks.TransferObjectsTask.TransferObjectsTask, Microsoft.SqlServer.TransferObjectsTask, Version=17.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91", "", "", "", "{4}", @"C:\secret\Transfer.dll"),
            new MockTaskInfo("Bulk Insert Task", "Microsoft.SqlServer.Dts.Tasks.BulkInsertTask.BulkInsertTask, Microsoft.SqlServer.BulkInsertTask, Version=17.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91", "Bulk insert into SQL Server", "BulkUI", "Microsoft", "{5}", @"C:\secret\BulkInsert.dll"),
            new MockTaskInfo("Flexible File Task", "Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.ExtensibleFileTask, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileTask, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35", "Azure Blob & ADLS Gen2 file operations", "ExtensibleFileTaskUI", "Extensible File Task; Microsoft Corporation", "{6}", @"C:\secret\ExtensibleFileTask.dll"),
            new MockTaskInfo("Azure Synapse Analytics Task", "Microsoft.SqlServer.IntegrationService.DwTasks.CopyToDwTask, Microsoft.SqlServer.IntegrationService.Cloud.DwTasks, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35", "Copy data to Azure Synapse", "CopyToDwTaskUI", "Azure Synapse; Microsoft Corporation", "{7}", @"C:\secret\DwTasks.dll"),
            new MockTaskInfo("KingswaySoft REST Task", "KingswaySoft.IntegrationToolkit.Rest.RestTask, KingswaySoft.IntegrationToolkit.Rest, Version=24.0.0.0, Culture=neutral, PublicKeyToken=705df8e0751bcea7", "Invoke REST APIs", "RestTaskUI", "REST Task; KingswaySoft Inc.", "{8}", @"C:\secret\KingswaySoft.dll")
        });

        MockCatalogStore.ComponentInfos.AddRange(new[]
        {
            new MockComponentInfo("OLE DB Source", "DTSAdapter.OLEDBSource.9", "SourceAdapter", "Core OLE DB Source", "OleDbSrcUI", "{10}", @"C:\secret\OleDbSrc.dll"),
            new MockComponentInfo("Derived Column", "DTSTransform.DerivedColumn.9", "Transform", "Core Derived Column", "DerivedUI", "{11}", @"C:\secret\TxDerived.dll"),
            new MockComponentInfo("Flexible File Source", "Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.Source.ExtensibleFileSource, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35", "SourceAdapter", "Read Text, Avro, Orc, Parquet from Azure", "ExtensibleFileSrcUI", "{12}", @"C:\secret\ExtensibleFileComponents.dll"),
            new MockComponentInfo("Flexible File Destination", "Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.Destination.ExtensibleFileDest, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35", "DestinationAdapter", "Write to Azure Storage", "ExtensibleFileDestUI", "{13}", @"C:\secret\ExtensibleFileComponents.dll"),
            new MockComponentInfo("JSON Parser Transform", "KingswaySoft.Json.JsonParserComponent, KingswaySoft.Json, Version=24.0.0.0, Culture=neutral, PublicKeyToken=705df8e0751bcea7", "Transform", "Parse JSON payloads", "JsonParserUI", "{14}", @"C:\secret\KingswaySoftJson.dll"),
            new MockComponentInfo("ODBC Source", "DTSAdapter.ODBCSource.3", "SourceAdapter", "Read from ODBC", "OdbcSrcUI", "{15}", @"C:\secret\OdbcSrc.dll")
        });

        MockCatalogStore.ConnectionInfos.AddRange(new[]
        {
            new MockConnectionInfo("SSIS Connection manager for OLE DB", "DTS.ConnectionManagerOleDb.9", "OLEDB", "Core OLE DB", "OleDbCmUI", "{20}", @"C:\secret\DtsConn.dll"),
            new MockConnectionInfo("SSIS Connection Manager for Azure Storage", "Microsoft.SqlServer.IntegrationService.CloudConnections.AzureStorageCM.AzureStorageConnMgr, Microsoft.SqlServer.IntegrationService.CloudConnections, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35", "AzureStorage", "Azure Storage connection manager", "AzureStorageConnMgrUI", "{21}", @"C:\secret\CloudConnections.dll"),
            new MockConnectionInfo("OData Source", "Microsoft.SqlServer.IntegrationServices.OData.ODataConnectionManager, Microsoft.SqlServer.IntegrationServices.ODataConnectionManager, Version=17.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91", "ODATA", "OData connection", "ODataCmUI", "{22}", @"C:\secret\ODataCm.dll")
        });

        var mockAsm = BuildMockExtensionAssembly();
        var locator = new MultiBandMockLocator(new Dictionary<string, Assembly> { ["17.0"] = mockAsm });
        using var dispatcher = new SsisHostDispatcher(locator);

        check(dispatcher.Methods.Contains(ExtensionDiscoveryHandler.MethodName), "SsisHostDispatcher registers ssisHost.extensions.list");
        check(!dispatcher.IsSensitiveRequest(ExtensionDiscoveryHandler.MethodName), "ssisHost.extensions.list is non-sensitive request");
        check(!dispatcher.IsSensitiveResponse(ExtensionDiscoveryHandler.MethodName), "ssisHost.extensions.list is non-sensitive response");

        using var ctx = new RequestContext(1, ExtensionDiscoveryHandler.MethodName, 10_000);
        var res = dispatcher.DispatchAsync(ExtensionDiscoveryHandler.MethodName, new Dictionary<string, object?>(StringComparer.Ordinal), ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        check(res is not null, "ssisHost.extensions.list returned result map");
        check((bool?)res!["supported"] == true && (bool?)res["installed"] == true, "Auto-resolved installed 17.0 band");
        check((string?)res["band"] == "17.0" && (string?)res["sqlVersion"] == "2025", "Auto-picked highest installed band (17.0 / SQL Server 2025)");
        check((bool?)res["truncated"] == false, "Not truncated for small catalog");

        var tasks = (res["tasks"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
        check(tasks.Count == 4, $"Filtered out built-in & internal tasks, keeping 4 extensions (got {tasks.Count})");
        check((string?)tasks[0]["name"] == "Azure Synapse Analytics Task" && (bool?)tasks[0]["isThirdParty"] == true && (string?)tasks[0]["vendor"] == "Azure Feature Pack", "Third-party Azure Synapse task sorted first with Azure Feature Pack vendor");
        check((string?)tasks[1]["name"] == "Flexible File Task" && (bool?)tasks[1]["isThirdParty"] == true, "Flexible File Task marked isThirdParty=true");
        check((string?)tasks[2]["name"] == "KingswaySoft REST Task" && (bool?)tasks[2]["isThirdParty"] == true && (string?)tasks[2]["vendor"] == "KingswaySoft Inc.", "KingswaySoft task extracted vendor from TaskContact");
        check((string?)tasks[3]["name"] == "Bulk Insert Task" && (bool?)tasks[3]["isThirdParty"] == false, "Stock non-toolbox SQL Server task sorted after 3rd-party extensions");

        var components = (res["components"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
        check(components.Count == 4, $"Filtered out built-in Data Flow components, keeping 4 (got {components.Count})");
        check((string?)components[0]["name"] == "Flexible File Destination" && (string?)components[0]["role"] == "destination" && (bool?)components[0]["isThirdParty"] == true, "DestinationAdapter mapped to role='destination'");
        check((string?)components[1]["name"] == "Flexible File Source" && (string?)components[1]["role"] == "source" && (bool?)components[1]["isThirdParty"] == true, "SourceAdapter mapped to role='source'");
        check((string?)components[2]["name"] == "JSON Parser Transform" && (string?)components[2]["role"] == "transform" && (bool?)components[2]["isThirdParty"] == true, "Transform mapped to role='transform'");
        check((string?)components[3]["name"] == "ODBC Source" && (string?)components[3]["role"] == "source" && (bool?)components[3]["isThirdParty"] == false, "ODBC Source mapped cleanly");

        var connections = (res["connections"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
        check(connections.Count == 2, $"Filtered out built-in OLEDB connection, keeping 2 (got {connections.Count})");
        check((string?)connections[0]["connectionType"] == "AzureStorage" && (bool?)connections[0]["isThirdParty"] == true, "AzureStorage connection manager discovered first");

        // Verify ZERO filesystem paths leak anywhere in serialized response!
        var serialized = System.Text.Encoding.UTF8.GetString(MsgPackWriter.EncodeControl(res));
        check(!serialized.Contains(@"C:\secret") && !serialized.Contains("DTSPipeline.dll"), "Discovery response never leaks local assembly file paths");
    }

    private static void CheckIncludeBuiltInAndExplicitBandAndValidation(Action<bool, string> check)
    {
        var mockAsm = BuildMockExtensionAssembly();
        var locator = new MultiBandMockLocator(new Dictionary<string, Assembly> { ["17.0"] = mockAsm });
        using var dispatcher = new SsisHostDispatcher(locator);
        using var ctx = new RequestContext(2, ExtensionDiscoveryHandler.MethodName, 10_000);

        // includeBuiltIn = true includes core tasks too
        var allRes = dispatcher.DispatchAsync(
            ExtensionDiscoveryHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal) { ["targetBand"] = "17.0", ["includeBuiltIn"] = true },
            ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        var allTasks = (allRes!["tasks"] as List<object?>)!;
        check(allTasks.Count == 8, $"includeBuiltIn=true returns all 8 mock tasks (got {allTasks.Count})");

        // Uninstalled valid band (15.0) returns clean installed=false without throwing
        var missingRes = dispatcher.DispatchAsync(
            ExtensionDiscoveryHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal) { ["targetBand"] = "15.0" },
            ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        check((bool?)missingRes!["supported"] == true && (bool?)missingRes["installed"] == false && (string?)missingRes["band"] == "15.0", "Uninstalled band returns clean installed=false");

        // Unsupported band (14.0) throws INVALID_PARAMS
        string? errCode = null;
        try
        {
            dispatcher.DispatchAsync(
                ExtensionDiscoveryHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal) { ["targetBand"] = "14.0" },
                ctx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) { errCode = ex.Code; }
        check(errCode == "INVALID_PARAMS", $"Unknown targetBand '14.0' rejected with INVALID_PARAMS (got '{errCode}')");

        // Unknown param throws INVALID_PARAMS
        errCode = null;
        try
        {
            dispatcher.DispatchAsync(
                ExtensionDiscoveryHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal) { ["unexpected"] = true },
                ctx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) { errCode = ex.Code; }
        check(errCode == "INVALID_PARAMS", $"Unknown param rejected with INVALID_PARAMS (got '{errCode}')");
    }

    private static void CheckBoundsCapAndTruncation(Action<bool, string> check)
    {
        MockCatalogStore.Reset();
        for (var i = 0; i < 550; i++)
        {
            MockCatalogStore.TaskInfos.Add(new MockTaskInfo(
                $"Custom Task {i:D4}",
                $"Acme.Tasks.Task{i:D4}, Acme.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1111111111111111",
                "Generated custom task",
                $"Acme.Tasks.Task{i:D4}UI",
                "Acme Corp",
                $"id-{i}",
                @"C:\secret\acme.dll"));
        }

        var mockAsm = BuildMockExtensionAssembly();
        var locator = new MultiBandMockLocator(new Dictionary<string, Assembly> { ["16.0"] = mockAsm });
        using var dispatcher = new SsisHostDispatcher(locator);
        using var ctx = new RequestContext(3, ExtensionDiscoveryHandler.MethodName, 10_000);

        var res = dispatcher.DispatchAsync(ExtensionDiscoveryHandler.MethodName, new Dictionary<string, object?>(StringComparer.Ordinal), ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        var tasks = (res!["tasks"] as List<object?>)!;
        check(tasks.Count == ExtensionDiscoveryHandler.MaxEntriesPerCategory, $"Tasks capped at {ExtensionDiscoveryHandler.MaxEntriesPerCategory} (got {tasks.Count})");
        check((bool?)res["truncated"] == true, "truncated=true set when category exceeds 500 entries");
    }

    private static void CheckPackageLoadFromXmlAndConnectionBaseService(Action<bool, string> check)
    {
        // Verify ManagedDtsPackageLoader supports real ManagedDTS pattern: new Package().LoadFromXML(string, IDTSEvents)
        // when Application does NOT expose LoadFromXml!
        var name = new AssemblyName("MockRealDtsShape_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(name, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(name.Name + ".dll");

        var eventsIf = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        var eventsType = eventsIf.CreateType()!;

        var appTypeBuilder = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class);
        appTypeBuilder.DefineDefaultConstructor(MethodAttributes.Public);
        var appType = appTypeBuilder.CreateType()!;

        var pkgTypeBuilder = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Package", TypeAttributes.Public | TypeAttributes.Class);
        pkgTypeBuilder.DefineDefaultConstructor(MethodAttributes.Public);
        var loadedField = pkgTypeBuilder.DefineField("LoadedXml", typeof(string), FieldAttributes.Public);
        var loadMethod = pkgTypeBuilder.DefineMethod("LoadFromXML", MethodAttributes.Public, typeof(void), new[] { typeof(string), eventsType });
        var il = loadMethod.GetILGenerator();
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Ldarg_1);
        il.Emit(OpCodes.Stfld, loadedField);
        il.Emit(OpCodes.Ret);
        var pkgType = pkgTypeBuilder.CreateType()!;

        var app = Activator.CreateInstance(appType)!;
        var loadedPkg = ManagedDtsPackageLoader.TryLoadFromXml(ab, app, "<DTS:Executable />", null, null);
        check(loadedPkg is not null && pkgType.IsInstanceOfType(loadedPkg), "ManagedDtsPackageLoader instantiates Package and calls LoadFromXML when Application lacks LoadFromXml");
        var recordedXml = (string?)pkgType.GetField("LoadedXml")!.GetValue(loadedPkg);
        check(recordedXml == "<DTS:Executable />", "Package.LoadFromXML received package XML string");

        // Verify DtsDesignServiceProvider supports IDtsConnectionBaseService (GetConnectionsOfType + IsDesignerOnline)
        var baseConnIf = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsConnectionBaseService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        baseConnIf.DefineMethod("GetConnectionsOfType", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(ArrayList), new[] { typeof(string) });
        var getOnline = baseConnIf.DefineMethod("get_IsDesignerOnline", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.SpecialName, typeof(bool), Type.EmptyTypes);
        var onlineProp = baseConnIf.DefineProperty("IsDesignerOnline", PropertyAttributes.None, typeof(bool), Type.EmptyTypes);
        onlineProp.SetGetMethod(getOnline);
        var baseConnType = baseConnIf.CreateType()!;

        var fakePkg = new FakeConnPackage();
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ExtConnBase");
        var provider = new DtsDesignServiceProvider(emitter, fakePkg);
        var svc = provider.GetService(baseConnType);
        check(svc is not null && baseConnType.IsInstanceOfType(svc), "DtsDesignServiceProvider emits proxy for IDtsConnectionBaseService");
        var online = (bool)baseConnType.GetProperty("IsDesignerOnline")!.GetValue(svc)!;
        check(online, "IDtsConnectionBaseService.IsDesignerOnline returns true");
        var matched = baseConnType.GetMethod("GetConnectionsOfType")!.Invoke(svc, new object?[] { "AzureStorage" }) as ArrayList;
        check(matched is not null && matched.Count == 1, "IDtsConnectionBaseService.GetConnectionsOfType filters matching AzureStorage connection");
    }

    private interface IBaseComPipe
    {
        IEnumerable ComponentMetaDataCollection { get; }
    }

    private interface IDerivedComPipe : IBaseComPipe { }

    private interface IBaseComWrapper
    {
        void AcquireConnections(object? transaction);
        void ReinitializeMetaData();
        void ReleaseConnections();
    }

    private interface IDerivedComWrapper : IBaseComWrapper { }

    private sealed class ExplicitComOnlyPipe : IDerivedComPipe
    {
        private readonly List<object> items = new() { "comp-1" };
        IEnumerable IBaseComPipe.ComponentMetaDataCollection => items;
    }

    private sealed class ExplicitComOnlyWrapper : IDerivedComWrapper
    {
        public bool Acquired { get; private set; }
        public bool Reinitialized { get; private set; }
        public bool Released { get; private set; }
        void IBaseComWrapper.AcquireConnections(object? transaction) => Acquired = true;
        void IBaseComWrapper.ReinitializeMetaData() => Reinitialized = true;
        void IBaseComWrapper.ReleaseConnections() => Released = true;
    }

    private sealed class BadImageMockLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", true)
        };

        public Assembly LoadBand(string band) =>
            throw new BadImageFormatException(@"Could not load file or assembly 'C:\Windows\Microsoft.NET\assembly\GAC_32\Microsoft.SqlServer.ManagedDTS\v4.0_17.0.0.0\Microsoft.SqlServer.ManagedDTS.dll'.");
    }

    private static void CheckComInterfaceReflectorAndBadImageMessage(Action<bool, string> check)
    {
        // Simulate System.__ComObject where CLR GetProperty/GetMethod return null and members live on inherited COM interfaces.
        var pipe = new ExplicitComOnlyPipe();
        check(pipe.GetType().GetProperty("ComponentMetaDataCollection") is null, "ExplicitComOnlyPipe hides CLR property like __ComObject");
        var comps = DtsPipelineComReflector.ReadProperty(pipe, "ComponentMetaDataCollection", typeof(IDerivedComPipe)) as IEnumerable;
        check(comps is not null && comps.Cast<object>().Count() == 1, "DtsPipelineComReflector reads inherited COM interface property");

        var wrapper = new ExplicitComOnlyWrapper();
        check(wrapper.GetType().GetMethod("ReinitializeMetaData") is null, "ExplicitComOnlyWrapper hides CLR method like __ComObject");
        var acq = DtsPipelineComReflector.FindMethod(wrapper, "AcquireConnections", new[] { typeof(object) }, typeof(IDerivedComWrapper));
        var reinit = DtsPipelineComReflector.FindMethod(wrapper, "ReinitializeMetaData", Type.EmptyTypes, typeof(IDerivedComWrapper));
        var rel = DtsPipelineComReflector.FindMethod(wrapper, "ReleaseConnections", Type.EmptyTypes, typeof(IDerivedComWrapper));
        check(acq is not null && reinit is not null && rel is not null, "DtsPipelineComReflector resolves inherited COM interface methods");
        acq!.Invoke(wrapper, new object?[] { null });
        reinit!.Invoke(wrapper, null);
        rel!.Invoke(wrapper, null);
        check(wrapper.Acquired && wrapper.Reinitialized && wrapper.Released, "DtsPipelineComReflector invokes inherited COM interface lifecycle methods");

        // BadImageFormatException must never leak local GAC/filesystem paths in ExtensionDiscoveryHandler response.
        var badDispatcher = new SsisHostDispatcher(new BadImageMockLocator());
        var badRes = (Dictionary<string, object?>)badDispatcher.DispatchAsync(
            "ssisHost.extensions.list",
            new Dictionary<string, object?> { ["targetBand"] = "17.0" },
            new RequestContext(99, "ssisHost.extensions.list", 30_000)).GetAwaiter().GetResult();
        var badMsg = badRes["message"] as string ?? string.Empty;
        check(badRes["installed"] is false, "ExtensionDiscoveryHandler marks installed=false on BadImageFormatException");
        check(badMsg.IndexOf("architecture mismatch", StringComparison.OrdinalIgnoreCase) >= 0
            && badMsg.IndexOf(@"C:\", StringComparison.OrdinalIgnoreCase) < 0
            && badMsg.IndexOf(".dll", StringComparison.OrdinalIgnoreCase) < 0,
            "ExtensionDiscoveryHandler BadImageFormatException message is path-free");
    }

    private sealed class DtsTaskAttribute : Attribute
    {
        public string? IconResource { get; set; }
    }

    [DtsTask(IconResource = "AttrIcon.png")]
    private sealed class MockAttributedTask { }

    private sealed class MockIconAssembly : Assembly
    {
        private readonly string fullName;
        private readonly string simpleName;
        private readonly Dictionary<string, byte[]> resources;
        private readonly Dictionary<string, Type> types;

        public MockIconAssembly(string simpleName, Dictionary<string, byte[]> resources, Dictionary<string, Type>? types = null)
        {
            this.simpleName = simpleName;
            fullName = $"{simpleName}, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null";
            this.resources = resources;
            this.types = types ?? new Dictionary<string, Type>(StringComparer.Ordinal);
        }

        public override string FullName => fullName;
        public override AssemblyName GetName() => new(simpleName);
        public override string[] GetManifestResourceNames() => resources.Keys.ToArray();

        public override Stream? GetManifestResourceStream(string name)
        {
            return resources.TryGetValue(name, out var bytes) ? new MemoryStream(bytes, writable: false) : null;
        }

        public override Type? GetType(string name, bool throwOnError, bool ignoreCase)
        {
            if (types.TryGetValue(name, out var t)) return t;
            return null;
        }
    }

    private sealed class MockThrowingIconInfo
    {
        public string Name => "Broken Icon Task";
        public string CreationName => "Broken.Task, BrokenAsm, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1111111111111111";
        public object Icon => throw new InvalidOperationException("Simulated GDI/reflection fault");
    }

    private sealed class MockDirectBitmapInfo
    {
        public MockDirectBitmapInfo(Bitmap bitmap) => Icon = bitmap;
        public Bitmap Icon { get; }
    }

    private sealed class MockDirectIconInfo
    {
        public MockDirectIconInfo(Icon icon) => Icon = icon;
        public Icon Icon { get; }
    }

    private sealed class MockResourceIconInfo
    {
        public string? CreationName { get; set; }
        public string? IconResource { get; set; }
        public string? IconFile { get; set; }
        public string? UITypeName { get; set; }
    }

    private static Bitmap CreateColoredBitmap(Color color, int size = 24)
    {
        var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using var g = Graphics.FromImage(bmp);
        g.Clear(Color.Transparent);
        using var brush = new SolidBrush(color);
        g.FillEllipse(brush, 2, 2, size - 4, size - 4);
        return bmp;
    }

    private static byte[] EncodeBitmapAsPngBytes(Bitmap bmp)
    {
        using var ms = new MemoryStream();
        bmp.Save(ms, ImageFormat.Png);
        return ms.ToArray();
    }

    private static byte[] BuildSingleFrameIcoBytes(Bitmap bmp)
    {
        var pngBytes = EncodeBitmapAsPngBytes(bmp);
        using var ms = new MemoryStream();
        using var bw = new BinaryWriter(ms);
        // ICONDIR header (6 bytes)
        bw.Write((ushort)0); // reserved
        bw.Write((ushort)1); // type = icon
        bw.Write((ushort)1); // count = 1
        // ICONDIRENTRY (16 bytes)
        bw.Write((byte)(bmp.Width >= 256 ? 0 : bmp.Width));
        bw.Write((byte)(bmp.Height >= 256 ? 0 : bmp.Height));
        bw.Write((byte)0); // palette
        bw.Write((byte)0); // reserved
        bw.Write((ushort)1); // planes
        bw.Write((ushort)32); // bpp
        bw.Write((uint)pngBytes.Length);
        bw.Write((uint)22); // offset = 6 + 16
        bw.Write(pngBytes);
        bw.Flush();
        return ms.ToArray();
    }

    private static byte[] BuildDotResourcesBytes(string key, Bitmap bmp)
    {
        using var ms = new MemoryStream();
        using (var rw = new ResourceWriter(ms))
        {
            rw.AddResource(key, EncodeBitmapAsPngBytes(bmp));
            rw.Generate();
        }
        return ms.ToArray();
    }

    private static void CheckComponentIconExtractionAndBudgets(Action<bool, string> check)
    {
        using var blueBmp = CreateColoredBitmap(Color.CornflowerBlue, 24);
        using var greenBmp = CreateColoredBitmap(Color.MediumSeaGreen, 16);
        using var blankBmp = new Bitmap(24, 24, PixelFormat.Format32bppArgb);
        var hIcon = blueBmp.GetHicon();
        try
        {
            using var iconFromBmp = Icon.FromHandle(hIcon);
            var extractor = new ComponentIconExtractor(allowNativeWin32Extraction: false);
            var budget = new IconPayloadBudget();

            // 1. Direct Bitmap & Icon properties normalize cleanly to 32x32 PNG data URIs.
            var bmpUrl = extractor.TryExtractDataUrl(new MockDirectBitmapInfo(blueBmp), budget);
            check(ComponentIconExtractor.IsValidPngDataUrl(bmpUrl), "Direct Bitmap Icon property extracts valid PNG data URI");
            var decodedPng = Convert.FromBase64String(bmpUrl!.Substring("data:image/png;base64,".Length));
            using (var checkMs = new MemoryStream(decodedPng))
            using (var checkImg = Image.FromStream(checkMs))
            {
                check(checkImg.Width == ComponentIconExtractor.TargetIconSize && checkImg.Height == ComponentIconExtractor.TargetIconSize,
                    $"Extracted icon normalized to {ComponentIconExtractor.TargetIconSize}x{ComponentIconExtractor.TargetIconSize} (got {checkImg.Width}x{checkImg.Height})");
            }

            var icoUrl = extractor.TryExtractDataUrl(new MockDirectIconInfo(iconFromBmp), budget);
            check(ComponentIconExtractor.IsValidPngDataUrl(icoUrl), "Direct System.Drawing.Icon property extracts valid PNG data URI");

            // 2. Fully transparent / empty bitmap is rejected cleanly.
            var blankUrl = extractor.TryExtractDataUrl(new MockDirectBitmapInfo(blankBmp), budget);
            check(blankUrl is null, "Empty / transparent-only bitmap is rejected cleanly");

            // 3. Managed assembly extraction: exact manifest .ico, case-insensitive suffix .png, [DtsTask] attribute, UI assembly, and .resources stream.
            var icoBytes = BuildSingleFrameIcoBytes(blueBmp);
            var pngBytes = EncodeBitmapAsPngBytes(greenBmp);
            var dotResourcesBytes = BuildDotResourcesBytes("ResTableIcon", blueBmp);

            var mainAsm = new MockIconAssembly(
                "Vendor.Tasks",
                new Dictionary<string, byte[]>(StringComparer.Ordinal)
                {
                    ["Vendor.Tasks.Exact.ico"] = icoBytes,
                    ["Vendor.Tasks.Icons.AttrIcon.png"] = pngBytes,
                    ["Vendor.Tasks.Properties.Resources.resources"] = dotResourcesBytes,
                    ["Vendor.Tasks.Corrupt.ico"] = new byte[] { 0x00, 0x00, 0x01, 0x00, 0xFF, 0xFF, 0xFF, 0xFF }
                },
                new Dictionary<string, Type>(StringComparer.Ordinal)
                {
                    ["Vendor.Tasks.AttributedTask"] = typeof(MockAttributedTask)
                });
            var uiAsm = new MockIconAssembly(
                "Vendor.Tasks.UI",
                new Dictionary<string, byte[]>(StringComparer.Ordinal)
                {
                    ["Vendor.Tasks.UI.UiOnly.png"] = pngBytes
                });

            var asmMap = new Dictionary<string, Assembly>(StringComparer.OrdinalIgnoreCase)
            {
                ["Vendor.Tasks"] = mainAsm,
                ["Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null"] = mainAsm,
                ["Vendor.Tasks.UI"] = uiAsm,
                ["Vendor.Tasks.UI, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null"] = uiAsm
            };
            var managedExtractor = new ComponentIconExtractor(
                assemblyLoader: name => asmMap.TryGetValue(name.Trim(), out var found) ? found : null,
                allowNativeWin32Extraction: false);

            var exactUrl = managedExtractor.TryExtractDataUrl(new MockResourceIconInfo
            {
                CreationName = "Vendor.Tasks.SomeTask, Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                IconResource = "Vendor.Tasks.Exact.ico"
            }, new IconPayloadBudget());
            check(ComponentIconExtractor.IsValidPngDataUrl(exactUrl), "Exact embedded .ico manifest resource extracted");

            var attrUrl = managedExtractor.TryExtractDataUrl(new MockResourceIconInfo
            {
                CreationName = "Vendor.Tasks.AttributedTask, Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                IconResource = null
            }, new IconPayloadBudget());
            check(ComponentIconExtractor.IsValidPngDataUrl(attrUrl), "[DtsTask(IconResource = ...)] custom attribute + suffix match extracted");

            var resTableUrl = managedExtractor.TryExtractDataUrl(new MockResourceIconInfo
            {
                CreationName = "Vendor.Tasks.SomeTask, Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                IconResource = "ResTableIcon"
            }, new IconPayloadBudget());
            check(ComponentIconExtractor.IsValidPngDataUrl(resTableUrl), "Embedded .resources ResourceReader entry extracted");

            var uiFallbackUrl = managedExtractor.TryExtractDataUrl(new MockResourceIconInfo
            {
                CreationName = "Vendor.Tasks.SomeTask, Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                UITypeName = "Vendor.Tasks.UI.SomeUI, Vendor.Tasks.UI, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                IconResource = "UiOnly.png"
            }, new IconPayloadBudget());
            check(ComponentIconExtractor.IsValidPngDataUrl(uiFallbackUrl), "UITypeName assembly fallback extracted icon resource");

            var corruptUrl = managedExtractor.TryExtractDataUrl(new MockResourceIconInfo
            {
                CreationName = "Vendor.Tasks.SomeTask, Vendor.Tasks, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null",
                IconResource = "Vendor.Tasks.Corrupt.ico"
            }, new IconPayloadBudget());
            check(corruptUrl is null, "Corrupt .ico resource isolated and returns null");

            // 4. Per-component exception isolation & budget cap enforcement.
            var faultUrl = extractor.TryExtractDataUrl(new MockThrowingIconInfo(), new IconPayloadBudget());
            check(faultUrl is null, "Throwing Icon property is isolated and returns null");

            var tinyBudget = new IconPayloadBudget(bmpUrl.Length + 10);
            var firstBudgeted = extractor.TryExtractDataUrl(new MockDirectBitmapInfo(blueBmp), tinyBudget);
            var secondBudgeted = extractor.TryExtractDataUrl(new MockDirectBitmapInfo(greenBmp), tinyBudget);
            check(firstBudgeted is not null && secondBudgeted is null, "IconPayloadBudget stops emitting icons once total budget is reached");

            // 5. Validation guards & native Win32 safety checks (resource ID bounds + strict local path containment).
            check(!ComponentIconExtractor.IsValidPngDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), "Rejects SVG data URI");
            check(!ComponentIconExtractor.IsValidPngDataUrl("javascript:alert(1)"), "Rejects javascript: URI");
            check(!ComponentIconExtractor.IsValidPngDataUrl("data:image/png;base64," + Convert.ToBase64String(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 })), "Rejects non-PNG magic bytes");
            check(ComponentIconExtractor.TryExtractFromNativeModule(@"C:\does-not-exist\missing.dll", -201) is null, "Missing native DLL returns null cleanly");
            check(ComponentIconExtractor.TryExtractFromNativeModule(typeof(object).Assembly.Location, int.MinValue) is null, "int.MinValue native resource ID guarded cleanly");
            check(ComponentIconExtractor.TryExtractFromNativeModule(typeof(object).Assembly.Location, -70000) is null, "Negative Win32 resource ID < -65535 guarded cleanly (no pointer deref)");
            check(ComponentIconExtractor.TryExtractFromNativeModule(typeof(object).Assembly.Location, 9999) is null, "Out-of-range native icon index returns null (no generic shell icon)");

            // Strict local file path checks: reject UNC, NT/Win32 device paths, relative paths, ADS, and '..' traversal.
            check(ComponentIconExtractor.IsSafeLocalFilePath(@"C:\Program Files\Microsoft SQL Server\170\DTS\Binn\DTS.dll"), "Accepts rooted local drive path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"\\evil-server\share\icon.dll"), "Rejects UNC share path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath("//evil-server/share/icon.dll"), "Rejects forward-slash UNC path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"\\?\C:\Windows\System32\shell32.dll"), "Rejects Win32 extended device path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"\\.\PhysicalDrive0"), "Rejects Win32 device namespace path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"\??\C:\Windows\System32\shell32.dll"), "Rejects NT device path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath("shell32.dll"), "Rejects bare/relative DLL path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"..\icon.ico"), "Rejects relative traversal path");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"C:\temp\..\Windows\System32\shell32.dll"), "Rejects rooted path with '..' segment");
            check(!ComponentIconExtractor.IsSafeLocalFilePath(@"C:\temp\icon.dll:ads"), "Rejects NTFS alternate data stream path");
            check(ComponentIconExtractor.TryExtractFromNativeModule(@"\\evil-server\share\icon.dll", -201) is null, "TryExtractFromNativeModule refuses UNC path");
            check(ComponentIconExtractor.TryExtractFromNativeModule("shell32.dll", 0) is null, "TryExtractFromNativeModule refuses relative DLL path");
            check(ComponentIconExtractor.TryExtractFromImageFile(@"\\evil-server\share\icon.ico") is null, "TryExtractFromImageFile refuses UNC path");

            // 6. End-to-end ExtensionDiscoveryHandler icon population & 3rd-party priority under tight budget.
            MockCatalogStore.Reset();
            MockCatalogStore.TaskInfos.Add(new MockTaskInfo(
                "Stock Bulk Insert",
                "Microsoft.SqlServer.Dts.Tasks.BulkInsertTask.BulkInsertTask, Microsoft.SqlServer.BulkInsertTask, Version=17.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91",
                "Stock task", "BulkUI", "Microsoft", "{101}", @"C:\secret\Bulk.dll", icon: greenBmp));
            MockCatalogStore.ComponentInfos.Add(new MockComponentInfo(
                "Azure Blob Source",
                "Microsoft.SqlServer.IntegrationService.CloudComponents.Source.AzBlobSrc, Microsoft.SqlServer.IntegrationService.CloudComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35",
                "SourceAdapter", "Azure Blob source", "AzBlobSrcUI", "{102}", @"C:\secret\Cloud.dll", icon: blueBmp));

            var mockAsm = BuildMockExtensionAssembly();
            var tightLocator = new MultiBandMockLocator(new Dictionary<string, Assembly> { ["17.0"] = mockAsm });
            var tightHandler = new ExtensionDiscoveryHandler(tightLocator, new RuntimeAssemblyLoader(tightLocator), maxTotalIconPayloadBytes: bmpUrl.Length + 8);
            using var tightCtx = new RequestContext(101, ExtensionDiscoveryHandler.MethodName, 10_000);
            var tightRes = tightHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal), tightCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;
            var tightTasks = (tightRes!["tasks"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
            var tightComps = (tightRes["components"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
            check(tightComps.Count == 1 && ComponentIconExtractor.IsValidPngDataUrl(tightComps[0].TryGetValue("iconDataUrl", out var compIc) ? compIc as string : null),
                "ExtensionDiscoveryHandler prioritizes 3rd-party component icon under tight response budget");
            check(tightTasks.Count == 1 && !tightTasks[0].ContainsKey("iconDataUrl"),
                "ExtensionDiscoveryHandler omits lower-priority stock icon cleanly once budget is exhausted");
        }
        finally
        {
            if (hIcon != IntPtr.Zero) DestroyTestIcon(hIcon);
        }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "DestroyIcon", SetLastError = true)]
    private static extern bool DestroyTestIcon(IntPtr hIcon);

    public sealed class FakeConnItem
    {
        public FakeConnItem(string name, string creationName) { Name = name; CreationName = creationName; }
        public string Name { get; }
        public string CreationName { get; }
    }

    public sealed class FakeConnPackage
    {
        public List<FakeConnItem> Connections { get; } = new()
        {
            new FakeConnItem("SqlConn", "OLEDB"),
            new FakeConnItem("AzureConn", "AzureStorage")
        };
    }

    public sealed class MockTaskInfo
    {
        public MockTaskInfo(string name, string creationName, string description, string uiTypeName, string taskContact, string id, string fileName, Image? icon = null)
        {
            Name = name;
            CreationName = creationName;
            Description = description;
            UITypeName = uiTypeName;
            TaskContact = taskContact;
            ID = id;
            FileName = fileName;
            Icon = icon;
        }
        public string Name { get; }
        public string CreationName { get; }
        public string Description { get; }
        public string UITypeName { get; }
        public string TaskContact { get; }
        public string ID { get; }
        public string FileName { get; }
        public Image? Icon { get; }
    }

    public sealed class MockComponentInfo
    {
        public MockComponentInfo(string name, string creationName, string componentType, string description, string uiTypeName, string id, string fileName, Image? icon = null)
        {
            Name = name;
            CreationName = creationName;
            ComponentType = componentType;
            Description = description;
            UITypeName = uiTypeName;
            ID = id;
            FileName = fileName;
            Icon = icon;
        }
        public string Name { get; }
        public string CreationName { get; }
        public string ComponentType { get; }
        public string Description { get; }
        public string UITypeName { get; }
        public string ID { get; }
        public string FileName { get; }
        public Image? Icon { get; }
    }

    public sealed class MockConnectionInfo
    {
        public MockConnectionInfo(string name, string creationName, string connectionType, string description, string uiTypeName, string id, string fileName)
        {
            Name = name;
            CreationName = creationName;
            ConnectionType = connectionType;
            Description = description;
            UITypeName = uiTypeName;
            ID = id;
            FileName = fileName;
        }
        public string Name { get; }
        public string CreationName { get; }
        public string ConnectionType { get; }
        public string Description { get; }
        public string UITypeName { get; }
        public string ID { get; }
        public string FileName { get; }
    }

    public static class MockCatalogStore
    {
        public static List<MockTaskInfo> TaskInfos { get; } = new();
        public static List<MockComponentInfo> ComponentInfos { get; } = new();
        public static List<MockConnectionInfo> ConnectionInfos { get; } = new();

        public static void Reset()
        {
            TaskInfos.Clear();
            ComponentInfos.Clear();
            ConnectionInfos.Clear();
        }

        public static int TaskInfoReads;
        public static List<MockTaskInfo> GetTaskInfos()
        {
            System.Threading.Interlocked.Increment(ref TaskInfoReads);
            return TaskInfos;
        }
        public static List<MockComponentInfo> GetComponentInfos() => ComponentInfos;
        public static List<MockConnectionInfo> GetConnectionInfos() => ConnectionInfos;
    }

    private static Assembly BuildMockExtensionAssembly()
    {
        var name = new AssemblyName("MockManagedDtsExt_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(name, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(name.Name + ".dll");

        var app = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class);
        app.DefineDefaultConstructor(MethodAttributes.Public);

        DefineGetter(app, "TaskInfos", typeof(List<MockTaskInfo>), typeof(MockCatalogStore).GetMethod(nameof(MockCatalogStore.GetTaskInfos))!);
        DefineGetter(app, "PipelineComponentInfos", typeof(List<MockComponentInfo>), typeof(MockCatalogStore).GetMethod(nameof(MockCatalogStore.GetComponentInfos))!);
        DefineGetter(app, "ConnectionInfos", typeof(List<MockConnectionInfo>), typeof(MockCatalogStore).GetMethod(nameof(MockCatalogStore.GetConnectionInfos))!);

        app.CreateType();
        return ab;
    }

    private static void DefineGetter(TypeBuilder typeBuilder, string propName, Type returnType, MethodInfo backingMethod)
    {
        var getter = typeBuilder.DefineMethod("get_" + propName, MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, returnType, Type.EmptyTypes);
        var il = getter.GetILGenerator();
        il.Emit(OpCodes.Call, backingMethod);
        il.Emit(OpCodes.Ret);
        var prop = typeBuilder.DefineProperty(propName, PropertyAttributes.None, returnType, Type.EmptyTypes);
        prop.SetGetMethod(getter);
    }

    private sealed class MultiBandMockLocator : IManagedDtsLocator
    {
        private readonly Dictionary<string, Assembly> map;
        public MultiBandMockLocator(Dictionary<string, Assembly> map) => this.map = map;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("15.0", "2019", "15.0.0.0", map.ContainsKey("15.0")),
            new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", map.ContainsKey("16.0")),
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", map.ContainsKey("17.0"))
        };

        public Assembly LoadBand(string band)
        {
            if (map.TryGetValue(band, out var asm)) return asm;
            throw new FileNotFoundException($"Band {band} not installed.");
        }
    }
}
