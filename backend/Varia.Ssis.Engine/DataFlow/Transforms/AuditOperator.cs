namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Audit transform: appends execution-context audit columns (<c>ExecutionInstanceGUID</c>,
/// <c>PackageID</c>, <c>PackageName</c>, <c>VersionID</c>, <c>ExecutionStartTime</c>,
/// <c>MachineName</c>, <c>UserName</c>, <c>TaskName</c>, <c>TaskID</c>) to each passing row.
/// </summary>
public sealed class AuditOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        var primaryOut = context.GetPrimaryOutput();
        if (input is null) return 0;
        if (primaryOut is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var outSchema = primaryOut.Schema;
        var baseMap = PipelineBatch.BuildColumnMap(input.Schema, outSchema);
        var auditBindings = BuildAuditBindings(context, outSchema);

        long totalRows = 0;
        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            var outBatch = new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount));
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                var dstRow = outBatch.AppendRowCopy(inBatch, r, baseMap);
                for (var i = 0; i < auditBindings.Count; i++)
                {
                    outBatch.SetCellValueAndUpdateEstimate(auditBindings[i].Ordinal, dstRow, auditBindings[i].Value);
                }
                totalRows++;
            }
            outBatch.EndOfRowset = inBatch.EndOfRowset;
            await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static List<(int Ordinal, object? Value)> BuildAuditBindings(PipelineOperatorContext context, PipelineSchema outSchema)
    {
        var bindings = new List<(int Ordinal, object? Value)>();
        var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutDef is null) return bindings;

        var state = context.TaskContext.RuntimeState;
        var scope = context.TaskContext.Scope;

        foreach (var oc in primaryOutDef.OutputColumns)
        {
            var auditType = PipelineOperatorContext.GetColumnProperty(oc, "LineageItemSelected");
            if (string.IsNullOrWhiteSpace(auditType)) continue;
            if (!outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var dstOrd)) continue;

            object? rawVal = auditType.Trim().ToUpperInvariant() switch
            {
                "0" or "EXECUTIONINSTANCEGUID" => state.ExecutionInstanceGuid,
                "1" or "PACKAGEID" => state.Package.DtsId,
                "2" or "PACKAGENAME" => state.Package.ObjectName,
                "3" or "VERSIONID" => state.TryGetVariableValue(scope, "System::VersionGUID", out var v) ? v : Guid.Empty.ToString("B").ToUpperInvariant(),
                "4" or "EXECUTIONSTARTTIME" => state.TryGetVariableValue(scope, "System::StartTime", out var st) ? st : DateTime.UtcNow,
                "5" or "MACHINENAME" => Environment.MachineName,
                "6" or "USERNAME" => Environment.UserName,
                "7" or "TASKNAME" => context.TaskContext.Executable.ObjectName,
                "8" or "TASKID" => context.TaskContext.Executable.DtsId,
                _ => null,
            };

            var conv = PipelineTypeConverter.ConvertValue(rawVal, outSchema[dstOrd].DataType);
            bindings.Add((dstOrd, conv.Succeeded ? conv.Value : rawVal));
        }

        return bindings;
    }
}
