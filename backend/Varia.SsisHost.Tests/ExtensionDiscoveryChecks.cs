using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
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
        CheckDiscoveryFilteringSortingAndNoPathLeak(check);
        CheckIncludeBuiltInAndExplicitBandAndValidation(check);
        CheckBoundsCapAndTruncation(check);
        CheckPackageLoadFromXmlAndConnectionBaseService(check);
        CheckComInterfaceReflectorAndBadImageMessage(check);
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
        public MockTaskInfo(string name, string creationName, string description, string uiTypeName, string taskContact, string id, string fileName)
        {
            Name = name;
            CreationName = creationName;
            Description = description;
            UITypeName = uiTypeName;
            TaskContact = taskContact;
            ID = id;
            FileName = fileName;
        }
        public string Name { get; }
        public string CreationName { get; }
        public string Description { get; }
        public string UITypeName { get; }
        public string TaskContact { get; }
        public string ID { get; }
        public string FileName { get; }
    }

    public sealed class MockComponentInfo
    {
        public MockComponentInfo(string name, string creationName, string componentType, string description, string uiTypeName, string id, string fileName)
        {
            Name = name;
            CreationName = creationName;
            ComponentType = componentType;
            Description = description;
            UITypeName = uiTypeName;
            ID = id;
            FileName = fileName;
        }
        public string Name { get; }
        public string CreationName { get; }
        public string ComponentType { get; }
        public string Description { get; }
        public string UITypeName { get; }
        public string ID { get; }
        public string FileName { get; }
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

        public static List<MockTaskInfo> GetTaskInfos() => TaskInfos;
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
