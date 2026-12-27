using System.Reflection;
using System.Reflection.Emit;

namespace Varia.Proof.Rows;

/// <summary>
/// A call of <c>row.Extra.Get&lt;T&gt;("Name")</c> with fixed text, found in the compiled code of a step. It is read from there
/// and not from the source, so constants, ordinary helper methods and lambdas inside the step are found too, and no second
/// compiler runs. In compiled code fixed text is loaded right before the call. These are not found here, and their faults come
/// at the row that asks: a name that is worked out, also a choice between two fixed ones; a call in a class outside the step; a
/// generic helper, whose code does not say what T is; and Get handed over as a method, as in Select(row.Extra.Get&lt;string&gt;).
/// </summary>
internal sealed record FixedAsk(string Name, Type Type)
{
    private const BindingFlags All = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;

    private static readonly Dictionary<short, OpCode> Codes = typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static).Select(field => (OpCode)field.GetValue(null)!).ToDictionary(code => code.Value);

    public static IReadOnlyList<FixedAsk> In(Type step) => [.. WithNested(step).SelectMany(type => type.GetMethods(All).Cast<MethodBase>().Concat(type.GetConstructors(All))).SelectMany(In).Distinct()];

    private static IEnumerable<Type> WithNested(Type type) => type.GetNestedTypes(All).SelectMany(WithNested).Prepend(type);

    private static List<FixedAsk> In(MethodBase method)
    {
        List<FixedAsk> found = [];
        if (method.GetMethodBody()?.GetILAsByteArray() is not { } il) return found;
        HashSet<int> targets = [];
        List<(int At, string Name, MethodBase Called)> calls = [];
        string? text = null;
        for (int at = 0; at < il.Length;)
        {
            int start = at;
            OpCode code = Codes[il[at] == 0xFE ? unchecked((short)(0xFE00 | il[at + 1])) : il[at]];
            at += code.Size;
            int token = code.OperandType is OperandType.InlineString or OperandType.InlineMethod ? BitConverter.ToInt32(il, at) : 0;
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
            if (code == OpCodes.Call && text is not null && Resolve(method, token) is { IsGenericMethod: true, Name: nameof(ExtraColumns.Get) } called && called.DeclaringType == typeof(ExtraColumns)) calls.Add((start, text, called));
            text = code == OpCodes.Ldstr ? method.Module.ResolveString(token) : null;
            at += size;
        }
        // A jump to the call means that the text before it is only one of several, as in Get<long>(old ? "A" : "B").
        foreach ((int at, string name, MethodBase called) in calls)
            if (!targets.Contains(at) && called.GetGenericArguments()[0] is { ContainsGenericParameters: false } type) found.Add(new(name, Nullable.GetUnderlyingType(type) ?? type));
        return found;
    }

    private static MethodBase? Resolve(MethodBase caller, int token) =>
        caller.Module.ResolveMethod(token, caller.DeclaringType?.GetGenericArguments(), caller.IsGenericMethod ? caller.GetGenericArguments() : null);
}
