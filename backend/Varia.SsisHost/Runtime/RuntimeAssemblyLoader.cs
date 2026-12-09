using System;
using System.Collections.Concurrent;
using System.Linq.Expressions;
using System.Reflection;

namespace Varia.SsisHost.Runtime;

/// <summary>Loads runtime SSIS (or mock test) assemblies dynamically and caches compiled reflection invokers without compile-time Microsoft.SqlServer.* dependencies.</summary>
internal sealed class RuntimeAssemblyLoader
{
    private readonly IManagedDtsLocator locator;
    private readonly ConcurrentDictionary<string, Assembly> bandCache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Func<object?, object?[]?, object?>> invokerCache = new(StringComparer.Ordinal);

    public RuntimeAssemblyLoader(IManagedDtsLocator locator)
    {
        this.locator = locator;
    }

    public Assembly LoadBand(string band)
    {
        var assembly = bandCache.GetOrAdd(band, locator.LoadBand);
        SsisAssemblyResolver.Shared.ActivateBand(band);
        return assembly;
    }

    public Type ResolveRequiredType(Assembly assembly, string fullTypeName)
    {
        if (assembly is null) throw new ArgumentNullException(nameof(assembly));
        var type = assembly.GetType(fullTypeName, throwOnError: false, ignoreCase: false);
        if (type is null)
            throw new TypeLoadException($"Required runtime type '{fullTypeName}' was not found in assembly '{assembly.GetName().Name}'.");
        return type;
    }

    public object CreateInstance(Assembly assembly, string fullTypeName, params object?[] args)
    {
        var type = ResolveRequiredType(assembly, fullTypeName);
        var instance = Activator.CreateInstance(type, args);
        if (instance is null)
            throw new InvalidOperationException($"Failed to instantiate runtime type '{fullTypeName}'.");
        return instance;
    }

    /// <summary>Compiles and caches an expression-tree invoker for a runtime-resolved method.</summary>
    public Func<object?, object?[]?, object?> GetMethodInvoker(Type declaringType, string methodName, params Type[] parameterTypes)
    {
        var key = declaringType.AssemblyQualifiedName + "::" + methodName + "(" + string.Join(",", Array.ConvertAll(parameterTypes, t => t.FullName ?? t.Name)) + ")";
        return invokerCache.GetOrAdd(key, _ => BuildInvoker(declaringType, methodName, parameterTypes));
    }

    private static Func<object?, object?[]?, object?> BuildInvoker(Type declaringType, string methodName, Type[] parameterTypes)
    {
        var flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static;
        var method = declaringType.GetMethod(methodName, flags, binder: null, types: parameterTypes, modifiers: null);
        if (method is null)
            throw new MissingMethodException(declaringType.FullName, methodName);

        var targetParam = Expression.Parameter(typeof(object), "target");
        var argsParam = Expression.Parameter(typeof(object[]), "args");
        var parameters = method.GetParameters();
        var argExpressions = new Expression[parameters.Length];
        for (var i = 0; i < parameters.Length; i++)
        {
            var access = Expression.ArrayIndex(argsParam, Expression.Constant(i));
            argExpressions[i] = Expression.Convert(access, parameters[i].ParameterType);
        }

        Expression call = method.IsStatic
            ? Expression.Call(method, argExpressions)
            : Expression.Call(Expression.Convert(targetParam, declaringType), method, argExpressions);

        Expression body = method.ReturnType == typeof(void)
            ? Expression.Block(call, Expression.Constant(null, typeof(object)))
            : Expression.Convert(call, typeof(object));

        return Expression.Lambda<Func<object?, object?[]?, object?>>(body, targetParam, argsParam).Compile();
    }
}
