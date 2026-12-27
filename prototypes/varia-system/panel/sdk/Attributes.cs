namespace Panel.Sdk;

// What an extension writes on a class to describe its panel. The reader turns it into data without running anything, so
// an attribute may hold only what is written in the source: text, numbers, enum members and names of methods.

/// <summary>A step. Its name, icon and help show even when the extension is not there.</summary>
[AttributeUsage(AttributeTargets.Class)]
public sealed class StepAttribute(string name) : Attribute
{
    public string Name { get; } = name;
    public string? Icon { get; set; }
    public string? Help { get; set; }
}

/// <summary>The heading that a setting stands under. Settings without one follow the setting before.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class SectionAttribute(string name) : Attribute { public string Name { get; } = name; }

/// <summary>What a setting or a choice is called, if the name in C# is not good enough.</summary>
[AttributeUsage(AttributeTargets.Property | AttributeTargets.Field)]
public sealed class LabelAttribute(string text) : Attribute { public string Text { get; } = text; }

[AttributeUsage(AttributeTargets.Property | AttributeTargets.Field)]
public sealed class HelpAttribute(string text) : Attribute { public string Text { get; } = text; }

[AttributeUsage(AttributeTargets.Property)]
public sealed class DefaultAttribute(object value) : Attribute { public object Value { get; } = value; }

/// <summary>The setting can be neither a variable nor C#. The panel shows the reason.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class FixedAttribute(string reason) : Attribute { public string Reason { get; } = reason; }

/// <summary>The setting has no fixed value: it is a variable or C#, such as the list that a loop goes over.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class NeverFixedAttribute : Attribute
{
    /// <summary>A variable of the graph makes no sense either, because the value differs each time it is asked for.</summary>
    public bool OnlyCSharp { get; set; }
    /// <summary>When the C# runs, if not just before the step starts.</summary>
    public string? When { get; set; }
}

/// <summary>The setting may stay empty. The panel shows what then holds.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class WhenEmptyAttribute(string text) : Attribute { public string Text { get; } = text; }

/// <summary>The text becomes a variable, so it must be a name that C# takes and that is not in use.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class VariableNameAttribute : Attribute;

/// <summary>Shows the setting only while another one has one of these values.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ShowIfAttribute(string setting, params object[] values) : Attribute
{
    public string Setting { get; } = setting;
    public object[] Values { get; } = values;
}

/// <summary>Must be filled whenever it is shown. C# has <c>required</c> only for a setting that is always there.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class NeededAttribute : Attribute;

[AttributeUsage(AttributeTargets.Property)]
public sealed class RangeAttribute(long from, long to) : Attribute
{
    public long From { get; } = from;
    public long To { get; } = to;
}

/// <summary>Only connections of this kind are offered.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ConnectionKindAttribute(string kind) : Attribute { public string Kind { get; } = kind; }

/// <summary>A code box in this language.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class CodeAttribute(string language) : Attribute { public string Language { get; } = language; }

/// <summary>A picker that searches. The method is <c>Task&lt;ChoicePage&gt; M(Draft&lt;T&gt;, Search, CancellationToken)</c>.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ChoicesAttribute(string method) : Attribute { public string Method { get; } = method; }

/// <summary>Picks from the columns of a column mapper in the same step. With <see cref="OnlyFilled"/>, one that gets no
/// value there is an error.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ColumnsOfAttribute(string map) : Attribute
{
    public string Map { get; } = map;
    public bool OnlyFilled { get; set; }
}

/// <summary>Gives the columns that a <see cref="ColumnMap"/> fills. The method is
/// <c>Task&lt;Columns&gt; M(Draft&lt;T&gt;, CancellationToken)</c>. The answer is saved, and is good for as long as the
/// settings it reads keep their values.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class DescribeAttribute(string method, params string[] reads) : Attribute
{
    public string Method { get; } = method;
    public string[] Reads { get; } = reads;
}

/// <summary>A text view, such as the exact request. On a method <c>Task&lt;Shown&gt; M(Draft&lt;T&gt;, CancellationToken)</c>.</summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class ViewAttribute(string name, string language) : Attribute
{
    public string Name { get; } = name;
    public string Language { get; } = language;
    public string? Help { get; set; }
}

/// <summary>A type that the columns of a <see cref="ColumnList"/> can have. Digits in it, as in <c>decimal(18,2)</c>, stand for
/// any number.</summary>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = true)]
public sealed class ColumnTypeAttribute(string name) : Attribute
{
    public string Name { get; } = name;
    /// <summary>An example of how the values are written. Then each column of this type must say it.</summary>
    public string? Format { get; set; }
}

/// <summary>A button under the setting that changes it. The method is
/// <c>Task&lt;Change&gt; M(Draft&lt;T&gt;, CancellationToken)</c>.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ButtonAttribute(string name, string method) : Attribute
{
    public string Name { get; } = name;
    public string Method { get; } = method;
}

/// <summary>Some of the data, with the raw text beside the typed values. On a method
/// <c>Task&lt;Sample&gt; M(Draft&lt;T&gt;, CancellationToken)</c>.</summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class SampleAttribute(string name) : Attribute
{
    public string Name { get; } = name;
    public string? Help { get; set; }
}
