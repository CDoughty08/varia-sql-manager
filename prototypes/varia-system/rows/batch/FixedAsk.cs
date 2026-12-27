using System.Reflection;
using System.Reflection.Emit;

namespace Varia.Proof.Rows;

/// <summary>
/// A call of <c>row.Extra.Get&lt;T&gt;("Name")</c> with fixed text, found in the compiled code of a step. Fixed text is what C#
/// calls a constant: it is loaded right before the call. A name from a variable or a choice is worked out, and its faults come
/// at the row that asks.
/// The search starts at the step and follows its calls into other classes, with the types that each call gives to a generic
/// method. So <c>T? Ask&lt;T&gt;() => row.Extra.Get&lt;T&gt;("Weight")</c> is looked at once for each T, and a method of another
/// class only if the step can reach it.
/// </summary>
internal sealed record FixedAsk(string Name, Type Type)
{
    private const BindingFlags All = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;
    /// <summary>A generic method that calls itself with a larger type each time would otherwise never end.</summary>
    private const int MostMethods = 10_000, DeepestType = 20;

    private static readonly Dictionary<short, OpCode> Codes = typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static).Select(field => (OpCode)field.GetValue(null)!).ToDictionary(code => code.Value);

    public static IReadOnlyList<FixedAsk> In(Type step) => new Search().From(step);

    private sealed class Search
    {
        private readonly HashSet<FixedAsk> found = [];
        private readonly HashSet<MethodBase> seen = [];
        private readonly HashSet<Type> touched = [];
        private readonly Queue<MethodBase> open = [];
        private readonly Dictionary<Assembly, bool> canAsk = [];

        public IReadOnlyList<FixedAsk> From(Type step)
        {
            // All code of the step itself, also what it never calls.
            foreach (Type type in WithNested(step))
                foreach (MethodBase method in type.GetMethods(All).Cast<MethodBase>().Concat(type.GetConstructors(All)))
                    Reach(method);
            while (open.TryDequeue(out MethodBase? method)) Read(method);
            return [.. found];
        }

        private static IEnumerable<Type> WithNested(Type type) => type.GetNestedTypes(All).SelectMany(WithNested).Prepend(type);

        // Only code that was compiled with this library can call Get. That leaves out .NET and most other libraries.
        private bool CanAsk(Type type)
        {
            if (canAsk.TryGetValue(type.Assembly, out bool can)) return can;
            Assembly own = typeof(FixedAsk).Assembly;
            return canAsk[type.Assembly] = type.Assembly != own && type.Assembly.GetReferencedAssemblies().Any(name => name.Name == own.GetName().Name);
        }

        private void Reach(MethodBase method)
        {
            if (method.DeclaringType is { } type) Touch(type);
            if (method.IsGenericMethod) foreach (Type given in method.GetGenericArguments()) Touch(given);
            if (method.DeclaringType is null || method.ContainsGenericParameters || !CanAsk(method.DeclaringType) || !seen.Add(method)) return;
            if (seen.Count > MostMethods) throw TooMuch();
            open.Enqueue(method);
        }

        /// <summary>Code that runs without a call that names it: a static constructor, and what others call through a base class or an interface.</summary>
        private void Touch(Type type)
        {
            if (!touched.Add(type)) return;
            if (Depth(type) > DeepestType) throw TooMuch();
            if (type.HasElementType) { Touch(type.GetElementType()!); return; }
            foreach (Type given in type.GetGenericArguments()) Touch(given);
            if (!CanAsk(type) || type.ContainsGenericParameters) return;
            if (type.TypeInitializer is { } first) Reach(first);
            foreach (MethodInfo method in type.GetMethods(All)) if (method.IsVirtual) Reach(method);
            if (type.BaseType is { } parent) Touch(parent);
            foreach (Type promise in type.GetInterfaces())
            {
                Touch(promise);
                // A static method that an interface asks for is not marked as virtual.
                if (!type.IsInterface && CanAsk(promise)) foreach (MethodInfo? method in type.GetInterfaceMap(promise).TargetMethods) if (method is not null) Reach(method);
            }
        }

        private static int Depth(Type type) => 1 + (type.HasElementType ? Depth(type.GetElementType()!) : type.GetGenericArguments().Select(Depth).DefaultIfEmpty().Max());

        private static SchemaException TooMuch() => new("The generic code of the step has no end, so row.Extra cannot be checked before the first row.");

        private void Read(MethodBase method)
        {
            if (method.GetMethodBody()?.GetILAsByteArray() is not { } il) return;
            Type[]? ofType = method.DeclaringType?.GetGenericArguments(), ofMethod = method.IsGenericMethod ? method.GetGenericArguments() : null;
            HashSet<int> targets = [];
            List<(int At, string Name, Type Asked)> calls = [];
            string? text = null;
            for (int at = 0; at < il.Length;)
            {
                int start = at;
                OpCode code = Codes[il[at] == 0xFE ? unchecked((short)(0xFE00 | il[at + 1])) : il[at]];
                at += code.Size;
                int size = code.OperandType switch
                {
                    OperandType.InlineNone => 0,
                    OperandType.ShortInlineBrTarget or OperandType.ShortInlineI or OperandType.ShortInlineVar => 1,
                    OperandType.InlineVar => 2,
                    OperandType.InlineI8 or OperandType.InlineR => 8,
                    OperandType.InlineSwitch => 4 + 4 * BitConverter.ToInt32(il, at),
                    _ => 4
                };
                if (code.OperandType == OperandType.ShortInlineBrTarget) targets.Add(at + size + (sbyte)il[at]);
                if (code.OperandType == OperandType.InlineBrTarget) targets.Add(at + size + BitConverter.ToInt32(il, at));
                if (code.OperandType is OperandType.InlineMethod or OperandType.InlineField or OperandType.InlineType or OperandType.InlineTok)
                {
                    MemberInfo? named = method.Module.ResolveMember(BitConverter.ToInt32(il, at), ofType, ofMethod);
                    if (named is MethodInfo { Name: nameof(ExtraColumns.Get), IsGenericMethod: true } get && get.DeclaringType == typeof(ExtraColumns))
                    {
                        Type asked = get.GetGenericArguments()[0];
                        // Whoever gets the method chooses the name later, out of sight.
                        if (code != OpCodes.Call) throw new SchemaException($"The code hands over row.Extra.Get<{asked.Name}> without a name, or puts it into an expression tree, so it cannot be checked before the first row. Call it with the name, as in name => row.Extra.Get<{asked.Name}>(name).");
                        if (text is not null) calls.Add((start, text, asked));
                    }
                    if (named is MethodBase called) Reach(called);
                    else if ((named as Type ?? named?.DeclaringType) is { } type) Touch(type);
                }
                text = code == OpCodes.Ldstr ? method.Module.ResolveString(BitConverter.ToInt32(il, at)) : null;
                at += size;
            }
            // A jump to the call means that the text before it is only one of several, as in Get<long>(old ? "A" : "B").
            foreach ((int at, string name, Type asked) in calls) if (!targets.Contains(at)) found.Add(new(name, Nullable.GetUnderlyingType(asked) ?? asked));
        }
    }
}
