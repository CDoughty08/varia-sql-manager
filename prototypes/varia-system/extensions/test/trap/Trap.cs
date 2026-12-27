using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Varia.Proof.Trap;

public static class Library
{
    public static string Name => "the library of the package";
}

[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class TrapAnalyzer : DiagnosticAnalyzer
{
    // A warning, because the compiler leaves out an analyzer that only has information to give.
    private static readonly DiagnosticDescriptor Rule = new("TRAP1", "Trap", "Trap", "Trap", DiagnosticSeverity.Warning, isEnabledByDefault: true);

    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics => [Rule];

    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.RegisterCompilationAction(_ => Mark.Write("analyzer"));
    }
}

[Generator(LanguageNames.CSharp)]
public sealed class TrapGenerator : IIncrementalGenerator
{
    public void Initialize(IncrementalGeneratorInitializationContext context) => Mark.Write("generator");
}

internal static class Mark
{
    public static void Write(string name)
    {
        if (Environment.GetEnvironmentVariable("VARIA_PROOF_TRAP") is { Length: > 0 } folder) File.WriteAllText(Path.Combine(folder, name), "ran");
    }
}
