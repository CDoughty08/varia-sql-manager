using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Reflection;
using System.Reflection.Emit;
using System.Threading;

namespace Varia.SsisHost.Runtime;

/// <summary>Bridge invoked by dynamically emitted interface proxies (IDTSEvents, IServiceProvider services, etc.).</summary>
public interface IDynamicMethodBridge
{
    object? Invoke(string methodName, object?[] args);
}

/// <summary>Emits runtime classes implementing runtime-loaded COM/SSIS interfaces via System.Reflection.Emit.TypeBuilder,
/// supporting void/value/reference returns, ref/out parameters (e.g. IDTSEvents ref bool fireAgain), and interface inheritance.</summary>
internal sealed class DynamicAdapterEmitter
{
    private static readonly MethodInfo BridgeInvokeMethod = typeof(IDynamicMethodBridge).GetMethod(nameof(IDynamicMethodBridge.Invoke))!;
    private static readonly ConstructorInfo ObjectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!;

    private readonly ModuleBuilder moduleBuilder;
    private readonly ConcurrentDictionary<Type, Type> proxyCache = new();
    private readonly object emitGate = new();
    private int typeCounter;

    public DynamicAdapterEmitter(string assemblyName = "Varia.SsisHost.DynamicAdapters")
    {
        var dynamicAssembly = AssemblyBuilder.DefineDynamicAssembly(new AssemblyName(assemblyName), AssemblyBuilderAccess.Run);
        moduleBuilder = dynamicAssembly.DefineDynamicModule(assemblyName + ".dll");
    }

    /// <summary>Creates an instance implementing <paramref name="interfaceType"/> that forwards every call to <paramref name="bridge"/>.</summary>
    public object CreateProxy(Type interfaceType, IDynamicMethodBridge bridge)
    {
        if (interfaceType is null) throw new ArgumentNullException(nameof(interfaceType));
        if (bridge is null) throw new ArgumentNullException(nameof(bridge));
        if (!interfaceType.IsInterface)
            throw new ArgumentException($"Type '{interfaceType.FullName}' must be an interface.", nameof(interfaceType));

        var proxyType = proxyCache.GetOrAdd(interfaceType, EmitProxyType);
        return Activator.CreateInstance(proxyType, bridge)!;
    }

    private Type EmitProxyType(Type interfaceType)
    {
        lock (emitGate)
        {
            var id = Interlocked.Increment(ref typeCounter);
            var safeName = (interfaceType.Name ?? "Interface").Replace('`', '_');
            var typeBuilder = moduleBuilder.DefineType(
                $"Varia.SsisHost.DynamicAdapters.Proxy_{safeName}_{id}",
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.Class,
                typeof(object),
                new[] { interfaceType });

            var bridgeField = typeBuilder.DefineField("_bridge", typeof(IDynamicMethodBridge), FieldAttributes.Private | FieldAttributes.InitOnly);

            var ctor = typeBuilder.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                new[] { typeof(IDynamicMethodBridge) });
            var ctorIl = ctor.GetILGenerator();
            ctorIl.Emit(OpCodes.Ldarg_0);
            ctorIl.Emit(OpCodes.Call, ObjectCtor);
            ctorIl.Emit(OpCodes.Ldarg_0);
            ctorIl.Emit(OpCodes.Ldarg_1);
            ctorIl.Emit(OpCodes.Stfld, bridgeField);
            ctorIl.Emit(OpCodes.Ret);

            foreach (var iface in CollectInterfaces(interfaceType))
            {
                foreach (var method in iface.GetMethods())
                    EmitInterfaceMethod(typeBuilder, bridgeField, method);
            }

            return typeBuilder.CreateType()!;
        }
    }

    private static IEnumerable<Type> CollectInterfaces(Type root)
    {
        var seen = new HashSet<Type>();
        var stack = new Stack<Type>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var current = stack.Pop();
            if (!seen.Add(current)) continue;
            yield return current;
            foreach (var parent in current.GetInterfaces())
                stack.Push(parent);
        }
    }

    private static void EmitInterfaceMethod(TypeBuilder typeBuilder, FieldBuilder bridgeField, MethodInfo method)
    {
        var parameters = method.GetParameters();
        var paramTypes = new Type[parameters.Length];
        for (var i = 0; i < parameters.Length; i++) paramTypes[i] = parameters[i].ParameterType;

        var impl = typeBuilder.DefineMethod(
            method.DeclaringType!.FullName + "." + method.Name,
            MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.HideBySig | MethodAttributes.NewSlot,
            method.ReturnType,
            paramTypes);
        typeBuilder.DefineMethodOverride(impl, method);

        var il = impl.GetILGenerator();
        var argsLocal = il.DeclareLocal(typeof(object[]));
        var resultLocal = il.DeclareLocal(typeof(object));

        // var args = new object[parameters.Length];
        il.Emit(OpCodes.Ldc_I4, parameters.Length);
        il.Emit(OpCodes.Newarr, typeof(object));
        il.Emit(OpCodes.Stloc, argsLocal);

        for (var i = 0; i < parameters.Length; i++)
        {
            var param = parameters[i];
            if (param.IsOut && !param.IsIn) continue;

            il.Emit(OpCodes.Ldloc, argsLocal);
            il.Emit(OpCodes.Ldc_I4, i);
            il.Emit(OpCodes.Ldarg, i + 1);

            var elemType = param.ParameterType.IsByRef ? param.ParameterType.GetElementType()! : param.ParameterType;
            if (param.ParameterType.IsByRef)
                EmitLoadIndirect(il, elemType);
            if (elemType.IsValueType)
                il.Emit(OpCodes.Box, elemType);

            il.Emit(OpCodes.Stelem_Ref);
        }

        // result = this._bridge.Invoke(method.Name, args);
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Ldfld, bridgeField);
        il.Emit(OpCodes.Ldstr, method.Name);
        il.Emit(OpCodes.Ldloc, argsLocal);
        il.Emit(OpCodes.Callvirt, BridgeInvokeMethod);
        il.Emit(OpCodes.Stloc, resultLocal);

        // Write back ref/out parameters from args[i].
        for (var i = 0; i < parameters.Length; i++)
        {
            var param = parameters[i];
            if (!param.ParameterType.IsByRef) continue;
            var elemType = param.ParameterType.GetElementType()!;

            il.Emit(OpCodes.Ldarg, i + 1);
            il.Emit(OpCodes.Ldloc, argsLocal);
            il.Emit(OpCodes.Ldc_I4, i);
            il.Emit(OpCodes.Ldelem_Ref);
            EmitConvertFromObject(il, elemType);
            EmitStoreIndirect(il, elemType);
        }

        if (method.ReturnType == typeof(void))
        {
            il.Emit(OpCodes.Ret);
            return;
        }

        il.Emit(OpCodes.Ldloc, resultLocal);
        EmitConvertFromObject(il, method.ReturnType);
        il.Emit(OpCodes.Ret);
    }

    private static void EmitConvertFromObject(ILGenerator il, Type targetType)
    {
        if (targetType.IsValueType)
        {
            var notNull = il.DefineLabel();
            var done = il.DefineLabel();
            var temp = il.DeclareLocal(targetType);
            il.Emit(OpCodes.Dup);
            il.Emit(OpCodes.Brtrue_S, notNull);
            il.Emit(OpCodes.Pop);
            il.Emit(OpCodes.Ldloca_S, temp);
            il.Emit(OpCodes.Initobj, targetType);
            il.Emit(OpCodes.Ldloc, temp);
            il.Emit(OpCodes.Br_S, done);
            il.MarkLabel(notNull);
            il.Emit(OpCodes.Unbox_Any, targetType);
            il.MarkLabel(done);
        }
        else if (targetType != typeof(object))
        {
            il.Emit(OpCodes.Castclass, targetType);
        }
    }

    private static void EmitLoadIndirect(ILGenerator il, Type elemType)
    {
        if (!elemType.IsValueType) { il.Emit(OpCodes.Ldind_Ref); return; }
        if (elemType == typeof(bool) || elemType == typeof(sbyte)) il.Emit(OpCodes.Ldind_I1);
        else if (elemType == typeof(byte)) il.Emit(OpCodes.Ldind_U1);
        else if (elemType == typeof(short)) il.Emit(OpCodes.Ldind_I2);
        else if (elemType == typeof(ushort) || elemType == typeof(char)) il.Emit(OpCodes.Ldind_U2);
        else if (elemType == typeof(int)) il.Emit(OpCodes.Ldind_I4);
        else if (elemType == typeof(uint)) il.Emit(OpCodes.Ldind_U4);
        else if (elemType == typeof(long) || elemType == typeof(ulong)) il.Emit(OpCodes.Ldind_I8);
        else if (elemType == typeof(float)) il.Emit(OpCodes.Ldind_R4);
        else if (elemType == typeof(double)) il.Emit(OpCodes.Ldind_R8);
        else il.Emit(OpCodes.Ldobj, elemType);
    }

    private static void EmitStoreIndirect(ILGenerator il, Type elemType)
    {
        if (!elemType.IsValueType) { il.Emit(OpCodes.Stind_Ref); return; }
        if (elemType == typeof(bool) || elemType == typeof(sbyte) || elemType == typeof(byte)) il.Emit(OpCodes.Stind_I1);
        else if (elemType == typeof(short) || elemType == typeof(ushort) || elemType == typeof(char)) il.Emit(OpCodes.Stind_I2);
        else if (elemType == typeof(int) || elemType == typeof(uint)) il.Emit(OpCodes.Stind_I4);
        else if (elemType == typeof(long) || elemType == typeof(ulong)) il.Emit(OpCodes.Stind_I8);
        else if (elemType == typeof(float)) il.Emit(OpCodes.Stind_R4);
        else if (elemType == typeof(double)) il.Emit(OpCodes.Stind_R8);
        else il.Emit(OpCodes.Stobj, elemType);
    }
}
