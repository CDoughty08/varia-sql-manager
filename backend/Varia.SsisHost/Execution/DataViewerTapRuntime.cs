using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq.Expressions;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.CompilerServices;
using System.Threading;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Execution;

/// <summary>
/// Dynamically emits an in-memory <c>AssemblyBuilderAccess.Run</c> <c>PipelineComponent</c> subclass decorated with
/// <c>[DtsPipelineComponent(DisplayName = "Varia Data Tap", ComponentType = ComponentType.Transform)]</c> and a
/// public parameterless constructor, resolving via an <c>AppDomain.CurrentDomain.AssemblyResolve</c> hook with
/// ZERO compile-time <c>Microsoft.SqlServer.*</c> references and ZERO GAC registration.
/// </summary>
public static class DataViewerTapRuntime
{
    private const string DynamicAssemblyPrefix = "Varia.SsisHost.DataViewerTap";
    private const string EmittedTypeFullName = "Varia.SsisHost.DataViewerTap.VariaDataViewerTapComponent";
    private const string PipelineComponentTypeName = "Microsoft.SqlServer.Dts.Pipeline.PipelineComponent";
    private const string DtsPipelineComponentAttrTypeName = "Microsoft.SqlServer.Dts.Pipeline.DtsPipelineComponentAttribute";
    private const string ComponentTypeEnumName = "Microsoft.SqlServer.Dts.Pipeline.ComponentType";

    private sealed class ActiveTapState
    {
        public ActiveTapState(
            DataViewerSession session,
            IReadOnlyList<DataViewerColumnMeta> activeColumns)
        {
            Session = session;
            ActiveColumns = activeColumns;
        }

        public DataViewerSession Session { get; }
        public IReadOnlyList<DataViewerColumnMeta> ActiveColumns { get; }
    }

    internal sealed class TapRuntimeBinding
    {
        public TapRuntimeBinding(Assembly dynamicAssembly, Type componentType, string userComponentTypeName)
        {
            DynamicAssembly = dynamicAssembly;
            ComponentType = componentType;
            UserComponentTypeName = userComponentTypeName;
        }

        public Assembly DynamicAssembly { get; }
        public Type ComponentType { get; }
        public string UserComponentTypeName { get; }
    }

    private sealed class BufferAccessors
    {
        public BufferAccessors(
            Func<object, bool>? nextRow,
            Func<object, bool>? endOfRowset,
            Func<object, int>? rowCount,
            Func<object, int, bool>? isNull,
            Func<object, int, object?>? getCell)
        {
            NextRow = nextRow;
            EndOfRowset = endOfRowset;
            RowCount = rowCount;
            IsNull = isNull;
            GetCell = getCell;
        }

        public Func<object, bool>? NextRow { get; }
        public Func<object, bool>? EndOfRowset { get; }
        public Func<object, int>? RowCount { get; }
        public Func<object, int, bool>? IsNull { get; }
        public Func<object, int, object?>? GetCell { get; }
    }

    private static readonly ConcurrentDictionary<Type, TapRuntimeBinding> EmittedByBaseType = new();
    private static readonly ConcurrentDictionary<Type, DtsPipelineComReflector.PipelineWrapInterfaces> PipelineWrapByEmittedType = new();
    private static readonly ConcurrentDictionary<Type, BufferAccessors> BufferAccessorsByType = new();
    private static readonly ConcurrentDictionary<string, Assembly> DynamicAssembliesByName = new(StringComparer.OrdinalIgnoreCase);
    private static readonly ConditionalWeakTable<object, ActiveTapState> ActiveStates = new();
    private static readonly object EmitGate = new();
    private static int assemblyResolveHooked;
    private static int assemblyCounter;

    /// <summary>
    /// Ensures a dynamic <c>PipelineComponent</c> subclass is emitted against the runtime-loaded
    /// <c>Microsoft.SqlServer.PipelineHost</c> (or mock test assembly) and returns its <c>UserComponentTypeName</c>.
    /// </summary>
    internal static TapRuntimeBinding EnsureTapComponentType(Assembly managedDts, string targetBand)
    {
        if (managedDts is null) throw new ArgumentNullException(nameof(managedDts));

        var pipelineHost = ResolvePipelineHostAssembly(managedDts, targetBand);
        if (pipelineHost is null)
        {
            throw new RequestException(
                "SSIS_RUNTIME_MISSING",
                $"Microsoft.SqlServer.PipelineHost ({targetBand}) was not found; cannot attach live Data Viewers.");
        }

        var baseType = pipelineHost.GetType(PipelineComponentTypeName, throwOnError: false, ignoreCase: false);
        if (baseType is null)
        {
            throw new RequestException(
                "SSIS_RUNTIME_ERROR",
                $"Runtime type '{PipelineComponentTypeName}' was not found in '{pipelineHost.GetName().Name}'.");
        }

        return EmittedByBaseType.GetOrAdd(baseType, bt => EmitTapType(bt, pipelineHost, targetBand));
    }

    internal static Assembly? ResolvePipelineHostAssembly(Assembly managedDts, string targetBand)
    {
        // 1. Test mock assemblies may define PipelineComponent directly inside the mock managedDts assembly.
        if (managedDts.GetType(PipelineComponentTypeName, throwOnError: false, ignoreCase: false) is not null)
            return managedDts;

        // 2. Real SQL Server SSIS GAC companion assembly.
        var gac = DtsPipelineComReflector.TryLoadCompanionAssembly("Microsoft.SqlServer.PipelineHost", targetBand);
        if (gac is not null) return gac;

        // 3. SDK folder sibling fallback alongside ManagedDTS.dll (with symlink containment & x64 PE check).
        try
        {
            var location = managedDts.Location;
            if (!string.IsNullOrEmpty(location))
            {
                var dir = Path.GetDirectoryName(location);
                if (!string.IsNullOrEmpty(dir))
                {
                    var candidate = Path.Combine(dir, "Microsoft.SqlServer.PipelineHost.dll");
                    if (File.Exists(candidate))
                    {
                        var canonicalDir = RemoteHostPolicyGuard.CanonicalizeRealPath(dir);
                        var canonicalCandidate = RemoteHostPolicyGuard.CanonicalizeRealPath(candidate);
                        if (SsisAssemblyResolver.IsContainedUnder(canonicalCandidate, canonicalDir)
                            && SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(canonicalCandidate))
                        {
                            return Assembly.LoadFrom(canonicalCandidate);
                        }
                    }
                }
            }
        }
        catch (NotSupportedException) { }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }

        return null;
    }

    private static void EnsureAssemblyResolveHook()
    {
        if (Interlocked.CompareExchange(ref assemblyResolveHooked, 1, 0) != 0)
            return;

        AppDomain.CurrentDomain.AssemblyResolve += (_, args) =>
        {
            if (string.IsNullOrWhiteSpace(args.Name)) return null;
            var requested = new AssemblyName(args.Name).Name;
            if (string.IsNullOrEmpty(requested)) return null;
            return DynamicAssembliesByName.TryGetValue(requested!, out var found) ? found : null;
        };
    }

    private static TapRuntimeBinding EmitTapType(Type pipelineComponentType, Assembly pipelineHostAssembly, string targetBand)
    {
        lock (EmitGate)
        {
            EnsureAssemblyResolveHook();

            var seq = Interlocked.Increment(ref assemblyCounter);
            var safeBand = (targetBand ?? "16.0").Replace('.', '_');
            var simpleName = $"{DynamicAssemblyPrefix}_{safeBand}_{seq}";
            var asmName = new AssemblyName(simpleName) { Version = new Version(1, 0, 0, 0) };

            var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
            var modBuilder = asmBuilder.DefineDynamicModule(simpleName + ".dll");

            var typeBuilder = modBuilder.DefineType(
                EmittedTypeFullName,
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
                pipelineComponentType);

            // Decorate with [DtsPipelineComponent(DisplayName = "Varia Data Tap", ComponentType = ComponentType.Transform)]
            AttachDtsPipelineComponentAttribute(typeBuilder, pipelineHostAssembly);

            // Public parameterless constructor calling base().
            var baseCtor = pipelineComponentType.GetConstructor(
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance,
                binder: null,
                types: Type.EmptyTypes,
                modifiers: null);
            if (baseCtor is null)
            {
                throw new RequestException("SSIS_RUNTIME_ERROR", "PipelineComponent does not expose a parameterless constructor.");
            }

            var ctor = typeBuilder.DefineConstructor(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                CallingConventions.Standard,
                Type.EmptyTypes);
            var ctorIl = ctor.GetILGenerator();
            ctorIl.Emit(OpCodes.Ldarg_0);
            ctorIl.Emit(OpCodes.Call, baseCtor);
            ctorIl.Emit(OpCodes.Ret);

            // Override PreExecute()
            EmitVoidOverride(
                typeBuilder,
                pipelineComponentType,
                "PreExecute",
                typeof(DataViewerTapRuntime).GetMethod(nameof(OnPreExecute), BindingFlags.Public | BindingFlags.Static)!);

            // Override ProcessInput(int inputID, PipelineBuffer buffer)
            EmitProcessInputOverride(typeBuilder, pipelineComponentType);

            // Override PostExecute()
            EmitVoidOverride(
                typeBuilder,
                pipelineComponentType,
                "PostExecute",
                typeof(DataViewerTapRuntime).GetMethod(nameof(OnPostExecute), BindingFlags.Public | BindingFlags.Static)!);

            var emittedType = typeBuilder.CreateType()!;
            DynamicAssembliesByName[simpleName] = emittedType.Assembly;
            PipelineWrapByEmittedType[emittedType] = DtsPipelineComReflector.TryLoadPipelineWrap(targetBand ?? "16.0");

            // ManagedComponentHost resolves UserComponentTypeName via Type.GetType(name, true) + AppDomain.AssemblyResolve.
            var userComponentTypeName = $"{emittedType.FullName}, {emittedType.Assembly.FullName}";
            return new TapRuntimeBinding(emittedType.Assembly, emittedType, userComponentTypeName);
        }
    }

    private static void AttachDtsPipelineComponentAttribute(TypeBuilder typeBuilder, Assembly pipelineHostAssembly)
    {
        var attrType = pipelineHostAssembly.GetType(DtsPipelineComponentAttrTypeName, throwOnError: false, ignoreCase: false);
        if (attrType is null) return;

        var attrCtor = attrType.GetConstructor(Type.EmptyTypes);
        if (attrCtor is null) return;

        var namedProps = new List<PropertyInfo>();
        var namedVals = new List<object>();

        var displayNameProp = attrType.GetProperty("DisplayName", BindingFlags.Public | BindingFlags.Instance);
        if (displayNameProp is not null && displayNameProp.CanWrite)
        {
            namedProps.Add(displayNameProp);
            namedVals.Add("Varia Data Tap");
        }

        var compTypeProp = attrType.GetProperty("ComponentType", BindingFlags.Public | BindingFlags.Instance);
        if (compTypeProp is not null && compTypeProp.CanWrite)
        {
            var enumType = pipelineHostAssembly.GetType(ComponentTypeEnumName, throwOnError: false, ignoreCase: false) ?? compTypeProp.PropertyType;
            object? transformVal = null;
            if (enumType.IsEnum)
            {
                try { transformVal = Enum.Parse(enumType, "Transform", ignoreCase: true); }
                catch { transformVal = Enum.ToObject(enumType, 1); }
            }
            if (transformVal is not null)
            {
                namedProps.Add(compTypeProp);
                namedVals.Add(transformVal);
            }
        }

        var cab = new CustomAttributeBuilder(attrCtor, Array.Empty<object>(), namedProps.ToArray(), namedVals.ToArray());
        typeBuilder.SetCustomAttribute(cab);
    }

    private static void EmitVoidOverride(TypeBuilder typeBuilder, Type baseType, string methodName, MethodInfo staticCallback)
    {
        var baseMethod = baseType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
        if (baseMethod is null || !baseMethod.IsVirtual || baseMethod.IsFinal) return;

        var overrideMethod = typeBuilder.DefineMethod(
            methodName,
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.ReuseSlot,
            typeof(void),
            Type.EmptyTypes);

        var il = overrideMethod.GetILGenerator();
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Call, baseMethod);
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Call, staticCallback);
        il.Emit(OpCodes.Ret);

        typeBuilder.DefineMethodOverride(overrideMethod, baseMethod);
    }

    private static void EmitProcessInputOverride(TypeBuilder typeBuilder, Type baseType)
    {
        MethodInfo? baseMethod = null;
        foreach (var m in baseType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(m.Name, "ProcessInput", StringComparison.Ordinal)) continue;
            if (!m.IsVirtual || m.IsFinal) continue;
            var ps = m.GetParameters();
            if (ps.Length == 2 && ps[0].ParameterType == typeof(int))
            {
                baseMethod = m;
                break;
            }
        }
        if (baseMethod is null) return;

        var ps2 = baseMethod.GetParameters();
        var overrideMethod = typeBuilder.DefineMethod(
            "ProcessInput",
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.ReuseSlot,
            typeof(void),
            new[] { ps2[0].ParameterType, ps2[1].ParameterType });

        var callback = typeof(DataViewerTapRuntime).GetMethod(nameof(OnProcessInput), BindingFlags.Public | BindingFlags.Static)!;
        var il = overrideMethod.GetILGenerator();
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Ldarg_1);
        il.Emit(OpCodes.Ldarg_2);
        il.Emit(OpCodes.Call, callback);
        il.Emit(OpCodes.Ret);

        typeBuilder.DefineMethodOverride(overrideMethod, baseMethod);
    }

    /// <summary>Called by the dynamically emitted PipelineComponent.PreExecute override.</summary>
    public static void OnPreExecute(object componentInstance)
    {
        if (componentInstance is null) return;

        PipelineWrapByEmittedType.TryGetValue(componentInstance.GetType(), out var wrap);
        var metaData = ReadProp(componentInstance, "ComponentMetaData");
        if (metaData is null) return;

        var viewerId = FindCustomPropertyValue(metaData, "TapViewerId", wrap);
        if (string.IsNullOrWhiteSpace(viewerId) || !DataViewerSessionRegistry.TryGetViewer(viewerId!, out var session) || session is null)
            return;

        var bufferManager = ReadProp(componentInstance, "BufferManager");
        var inputCollection = ReadComProp(metaData, "InputCollection", wrap?.ComponentMetaData);
        var firstInput = GetFirstElement(inputCollection);
        if (firstInput is null)
        {
            session.OnPreExecute(Array.Empty<DataViewerColumnMeta>(), optimizedOutColumns: 0);
            ActiveStates.Remove(componentInstance);
            ActiveStates.Add(componentInstance, new ActiveTapState(session, Array.Empty<DataViewerColumnMeta>()));
            return;
        }

        var inputBufferId = ConvertToInt32(ReadComProp(firstInput, "Buffer", wrap?.Input));
        var candidateCols = ExtractUpstreamColumns(firstInput, wrap);

        var activeCols = new List<DataViewerColumnMeta>(Math.Min(candidateCols.Count, DataViewerSession.MaxColumns));
        var optimizedOut = 0;
        var colsTruncated = false;

        for (var i = 0; i < candidateCols.Count; i++)
        {
            var col = candidateCols[i];
            var bufferColIndex = FindBufferColumnIndex(bufferManager, inputBufferId, col.LineageIdInt, wrap?.BufferManager);
            if (bufferColIndex < 0)
            {
                optimizedOut++;
                continue;
            }
            if (activeCols.Count >= DataViewerSession.MaxColumns)
            {
                colsTruncated = true;
                continue;
            }
            activeCols.Add(new DataViewerColumnMeta(
                name: col.Name,
                lineageId: col.LineageIdText,
                dataType: col.DataType,
                bufferColumnIndex: bufferColIndex,
                length: col.Length,
                precision: col.Precision,
                scale: col.Scale));
        }

        ActiveStates.Remove(componentInstance);
        ActiveStates.Add(componentInstance, new ActiveTapState(session, activeCols));
        session.OnPreExecute(activeCols, optimizedOut, colsTruncated);
    }

    /// <summary>Called by the dynamically emitted PipelineComponent.ProcessInput override.</summary>
    public static void OnProcessInput(object componentInstance, int inputID, object? buffer)
    {
        _ = inputID;
        if (componentInstance is null || buffer is null) return;
        if (!ActiveStates.TryGetValue(componentInstance, out var state)) return;

        var session = state.Session;
        if (session.IsDetached) return;

        // M-12: Check backpressure/pause gate BEFORE materializing any rows from PipelineBuffer
        // so paused, detached, or cancelled taps do zero wasted cell allocation/formatting.
        if (!session.WaitBeforeBuffer()) return;

        // P1-38: Reuse compiled open delegates cached per bufferType (zero per-cell MethodInfo.Invoke / object[] boxing).
        var accessors = BufferAccessorsByType.GetOrAdd(buffer.GetType(), BuildBufferAccessors);
        var endOfRowset = accessors.EndOfRowset is not null && accessors.EndOfRowset(buffer);
        if (accessors.NextRow is null && (!session.IsSamplingCapped || accessors.RowCount is null))
            session.CompletedPathRows = null; // This runtime cannot measure all buffers.

        // O(1) fast path once sampling has hit the 50k-row or 32-MiB cap:
        // read RowCount directly when exposed by PipelineBuffer instead of looping NextRow().
        if (session.IsSamplingCapped)
        {
            var counted = 0;
            if (accessors.RowCount is not null)
            {
                counted = accessors.RowCount(buffer);
                if (counted < 0) counted = 0;
            }
            else if (accessors.NextRow is not null)
            {
                var nextRowCapped = accessors.NextRow;
                while (nextRowCapped(buffer))
                {
                    if (session.IsDetached) return;
                    counted++;
                }
            }
            session.OnCappedBuffer(counted, endOfRowset, alreadyWaited: true);
            return;
        }

        var nextRow = accessors.NextRow;
        var isNullFn = accessors.IsNull;
        var getCellFn = accessors.GetCell;

        var activeCols = state.ActiveColumns;
        var colCount = activeCols.Count;
        var colBufIndices = new int[colCount];
        for (var c = 0; c < colCount; c++)
            colBufIndices[c] = activeCols[c].BufferColumnIndex;

        var initialCap = accessors.RowCount is not null ? Math.Max(0, Math.Min(accessors.RowCount(buffer), 65_536)) : 0;
        var rows = initialCap > 0 ? new List<string?[]>(initialCap) : new List<string?[]>();

        if (nextRow is not null)
        {
            while (nextRow(buffer))
            {
                if (session.IsDetached) return;

                var cells = new string?[colCount];
                for (var c = 0; c < colCount; c++)
                {
                    var bufIdx = colBufIndices[c];
                    if (bufIdx < 0)
                    {
                        cells[c] = null;
                        continue;
                    }

                    if (isNullFn is not null && isNullFn(buffer, bufIdx))
                    {
                        cells[c] = null;
                        continue;
                    }

                    object? rawVal = getCellFn is not null ? getCellFn(buffer, bufIdx) : null;
                    cells[c] = FormatPipelineValue(rawVal);
                }
                rows.Add(cells);
            }
        }

        session.OnBufferRows(rows, endOfRowset, alreadyWaited: true);
    }

    private static BufferAccessors BuildBufferAccessors(Type bufferType)
    {
        var instanceParam = Expression.Parameter(typeof(object), "buf");
        var typedInstance = Expression.Convert(instanceParam, bufferType);

        Func<object, bool>? nextRow = null;
        var nextRowMethod = bufferType.GetMethod("NextRow", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
        if (nextRowMethod is not null && nextRowMethod.ReturnType == typeof(bool))
        {
            nextRow = Expression.Lambda<Func<object, bool>>(
                Expression.Call(typedInstance, nextRowMethod),
                instanceParam).Compile();
        }

        Func<object, bool>? endOfRowset = null;
        var eorProp = bufferType.GetProperty("EndOfRowset", BindingFlags.Public | BindingFlags.Instance);
        if (eorProp is not null && eorProp.CanRead && eorProp.PropertyType == typeof(bool))
        {
            endOfRowset = Expression.Lambda<Func<object, bool>>(
                Expression.Property(typedInstance, eorProp),
                instanceParam).Compile();
        }

        Func<object, int>? rowCount = null;
        var rowCountProp = bufferType.GetProperty("RowCount", BindingFlags.Public | BindingFlags.Instance);
        if (rowCountProp is not null && rowCountProp.CanRead && rowCountProp.PropertyType == typeof(int))
        {
            rowCount = Expression.Lambda<Func<object, int>>(
                Expression.Property(typedInstance, rowCountProp),
                instanceParam).Compile();
        }

        var idxParam = Expression.Parameter(typeof(int), "idx");

        Func<object, int, bool>? isNull = null;
        var isNullMethod = bufferType.GetMethod("IsNull", BindingFlags.Public | BindingFlags.Instance, null, new[] { typeof(int) }, null);
        if (isNullMethod is not null && isNullMethod.ReturnType == typeof(bool))
        {
            isNull = Expression.Lambda<Func<object, int, bool>>(
                Expression.Call(typedInstance, isNullMethod, idxParam),
                instanceParam,
                idxParam).Compile();
        }

        Func<object, int, object?>? getCell = null;
        var indexerProp = FindIntIndexer(bufferType);
        var getter = indexerProp?.GetGetMethod(nonPublic: false);
        if (getter is not null)
        {
            Expression callExpr = Expression.Call(typedInstance, getter, idxParam);
            if (callExpr.Type != typeof(object))
                callExpr = Expression.Convert(callExpr, typeof(object));
            getCell = Expression.Lambda<Func<object, int, object?>>(
                callExpr,
                instanceParam,
                idxParam).Compile();
        }

        return new BufferAccessors(nextRow, endOfRowset, rowCount, isNull, getCell);
    }

    /// <summary>Called by the dynamically emitted PipelineComponent.PostExecute override.</summary>
    public static void OnPostExecute(object componentInstance)
    {
        if (componentInstance is null) return;
        if (ActiveStates.TryGetValue(componentInstance, out var state))
        {
            state.Session.OnPostExecute();
            ActiveStates.Remove(componentInstance);
        }
    }

    private sealed class CandidateColumn
    {
        public CandidateColumn(string name, int lineageIdInt, string lineageIdText, string dataType, int? length, int? precision, int? scale)
        {
            Name = name;
            LineageIdInt = lineageIdInt;
            LineageIdText = lineageIdText;
            DataType = dataType;
            Length = length;
            Precision = precision;
            Scale = scale;
        }

        public string Name { get; }
        public int LineageIdInt { get; }
        public string LineageIdText { get; }
        public string DataType { get; }
        public int? Length { get; }
        public int? Precision { get; }
        public int? Scale { get; }
    }

    private static List<CandidateColumn> ExtractUpstreamColumns(
        object input,
        DtsPipelineComReflector.PipelineWrapInterfaces? wrap = null)
    {
        var result = new List<CandidateColumn>();

        // 1. Prefer IDTSInput100.GetVirtualInput().VirtualInputColumnCollection (lists all upstream buffer columns
        //    even when <inputColumns /> is empty on our synchronous tap!). Use DtsPipelineComReflector for COM RCWs!
        try
        {
            var virtualInput = DtsPipelineComReflector.InvokeMethod(
                input,
                "GetVirtualInput",
                Type.EmptyTypes,
                null,
                wrap?.Input);
            if (virtualInput is not null)
            {
                var vCols = ReadComProp(virtualInput, "VirtualInputColumnCollection", wrap?.VirtualInput);
                ReadColumnCollection(vCols, result, wrap?.VirtualInputColumn);
            }
        }
        catch
        {
            // Fall through to InputColumnCollection.
        }

        // 2. Fallback to InputColumnCollection (also used by offline unit test mocks).
        if (result.Count == 0)
        {
            var inCols = ReadComProp(input, "InputColumnCollection", wrap?.Input);
            ReadColumnCollection(inCols, result, wrap?.InputColumn);
        }

        return result;
    }

    private static void ReadColumnCollection(object? collection, List<CandidateColumn> target, Type? colInterfaceHint)
    {
        if (collection is not IEnumerable enumerable) return;
        foreach (var col in enumerable)
        {
            if (col is null) continue;
            var name = ReadComProp(col, "Name", colInterfaceHint)?.ToString() ?? string.Empty;
            var lineageObj = ReadComProp(col, "LineageID", colInterfaceHint) ?? ReadComProp(col, "LineageId", colInterfaceHint);
            var lineageInt = ConvertToInt32(lineageObj);
            var lineageText = lineageObj?.ToString() ?? lineageInt.ToString(CultureInfo.InvariantCulture);
            var dataType = ReadComProp(col, "DataType", colInterfaceHint)?.ToString() ?? "DT_WSTR";
            var length = TryConvertNullableInt(ReadComProp(col, "Length", colInterfaceHint));
            var precision = TryConvertNullableInt(ReadComProp(col, "Precision", colInterfaceHint));
            var scale = TryConvertNullableInt(ReadComProp(col, "Scale", colInterfaceHint));
            target.Add(new CandidateColumn(name, lineageInt, lineageText, dataType, length, precision, scale));
        }
    }

    /// <summary>
    /// Resolves live buffer column index strictly via <c>BufferManager.FindColumnByLineageID(input.Buffer, lineageId)</c>.
    /// Returns -1 when the SSIS engine optimized out an unused column.
    /// </summary>
    internal static int FindBufferColumnIndex(object? bufferManager, int inputBufferId, int lineageId, Type? bufferManagerInterfaceHint = null)
    {
        if (bufferManager is null) return -1;
        try
        {
            var res = DtsPipelineComReflector.InvokeMethod(
                bufferManager,
                "FindColumnByLineageID",
                new[] { typeof(int), typeof(int) },
                new object[] { inputBufferId, lineageId },
                bufferManagerInterfaceHint);
            return ConvertToInt32(res, fallback: -1);
        }
        catch
        {
            return -1;
        }
    }

    private static string? FormatPipelineValue(object? rawVal)
    {
        if (rawVal is null || rawVal == DBNull.Value) return null;

        // Detect SSIS BlobColumn without compile-time reference.
        var typeName = rawVal.GetType().Name;
        if (string.Equals(typeName, "BlobColumn", StringComparison.Ordinal))
        {
            var isNullProp = ReadProp(rawVal, "IsNull");
            if (isNullProp is bool b && b) return null;

            var lenObj = ReadProp(rawVal, "Length");
            long totalLen = lenObj is long l ? l : lenObj is int i ? i : 0L;
            var previewCount = (int)Math.Min(Math.Max(0L, totalLen), DataViewerSession.MaxBlobPreviewBytes);
            byte[]? previewBytes = null;
            if (previewCount > 0)
            {
                var getBlob = rawVal.GetType().GetMethod(
                    "GetBlobData",
                    BindingFlags.Public | BindingFlags.Instance,
                    null,
                    new[] { typeof(int), typeof(int) },
                    null);
                if (getBlob is not null)
                {
                    try { previewBytes = getBlob.Invoke(rawVal, new object[] { 0, previewCount }) as byte[]; }
                    catch { previewBytes = null; }
                }
            }
            return DataViewerSession.FormatBinarySummary(previewBytes ?? Array.Empty<byte>(), totalLen);
        }

        return DataViewerSession.FormatCellValue(rawVal);
    }

    private static string? FindCustomPropertyValue(
        object metaData,
        string propName,
        DtsPipelineComReflector.PipelineWrapInterfaces? wrap = null)
    {
        var collection = ReadComProp(metaData, "CustomPropertyCollection", wrap?.ComponentMetaData);
        if (collection is not IEnumerable enumerable) return null;
        foreach (var prop in enumerable)
        {
            if (prop is null) continue;
            var name = ReadComProp(prop, "Name", wrap?.CustomProperty)?.ToString();
            if (string.Equals(name, propName, StringComparison.OrdinalIgnoreCase))
                return ReadComProp(prop, "Value", wrap?.CustomProperty)?.ToString();
        }
        return null;
    }

    private static object? ReadComProp(object target, string propertyName, Type? comInterfaceHint) =>
        DtsPipelineComReflector.ReadProperty(target, propertyName, comInterfaceHint);

    private static object? GetFirstElement(object? collection)
    {
        if (collection is not IEnumerable enumerable) return null;
        foreach (var item in enumerable)
            if (item is not null) return item;
        return null;
    }

    private static PropertyInfo? FindIntIndexer(Type type)
    {
        foreach (var prop in type.GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            var idx = prop.GetIndexParameters();
            if (idx.Length == 1 && idx[0].ParameterType == typeof(int))
                return prop;
        }
        return null;
    }

    private static object? ReadProp(object target, string propertyName)
    {
        var prop = target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
        if (prop is not null)
        {
            try { return prop.GetValue(target); } catch { }
        }
        try
        {
            return target.GetType().InvokeMember(propertyName, BindingFlags.GetProperty | BindingFlags.Public | BindingFlags.Instance, null, target, null);
        }
        catch
        {
            return null;
        }
    }

    private static int ConvertToInt32(object? value, int fallback = 0)
    {
        if (value is int i) return i;
        if (value is long l && l >= int.MinValue && l <= int.MaxValue) return (int)l;
        if (value is short s) return s;
        if (value is not null && int.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
            return parsed;
        return fallback;
    }

    private static int? TryConvertNullableInt(object? value)
    {
        if (value is null) return null;
        if (value is int i) return i;
        if (value is long l && l >= int.MinValue && l <= int.MaxValue) return (int)l;
        return int.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }
}
