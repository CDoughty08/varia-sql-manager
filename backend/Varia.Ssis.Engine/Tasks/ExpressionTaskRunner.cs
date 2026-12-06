using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.ExpressionTask</c> by evaluating assignment expressions (<c>allowAssignment: true</c>)
/// directly against runtime SSIS variables.
/// </summary>
public sealed class ExpressionTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.ExpressionTask",
            "Microsoft.SqlServer.Dts.Tasks.ExpressionTask.ExpressionTask");

    public Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var exprEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("ExpressionTask", StringComparison.OrdinalIgnoreCase));

        var expression = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, exprEl, "Expression");
        if (string.IsNullOrWhiteSpace(expression))
        {
            return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                $"Expression Task '{context.Executable.ObjectName}' has no Expression configured."));
        }

        var result = context.RuntimeState.EvaluateExpression(expression, context.Scope, allowAssignment: true);
        if (!result.Valid)
        {
            var err = result.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                ?? "Expression evaluation failed.";
            return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                $"Expression Task '{context.Executable.ObjectName}' failed: {err}"));
        }

        context.RuntimeState.Telemetry.EmitLog(
            "information",
            context.Executable.ObjectName,
            $"Expression Task '{context.Executable.ObjectName}' completed.");
        return Task.FromResult(SsisTaskExecutionOutcome.Success());
    }
}
