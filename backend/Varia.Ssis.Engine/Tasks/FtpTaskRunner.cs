using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Engine.Tasks;

public sealed record FtpOperationRequest(
    string ServerName,
    int ServerPort,
    string Operation,
    string? LocalPath,
    string? RemotePath,
    bool OverwriteDestination,
    bool IsTransferAscii);

/// <summary>
/// Cross-platform managed FTP task runner resolving <c>FTP</c> connection metadata and task parameters cleanly.
/// </summary>
public sealed class FtpTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.FtpTask",
            "Microsoft.SqlServer.Dts.Tasks.FtpTask.FtpTask");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var ftpEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("FtpData", StringComparison.OrdinalIgnoreCase));
        if (ftpEl is null)
        {
            return SsisTaskExecutionOutcome.Failure($"FTP Task '{context.Executable.ObjectName}' is missing <FtpData>.");
        }

        var connRef = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "Connection", "ConnectionName");
        if (string.IsNullOrWhiteSpace(connRef))
        {
            return SsisTaskExecutionOutcome.Failure($"FTP Task '{context.Executable.ObjectName}' has no FTP connection configured.");
        }

        var resolvedConn = context.RuntimeState.Connections.Resolve(
            connRef,
            expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
        var (server, port) = ParseFtpServer(resolvedConn);
        if (string.IsNullOrWhiteSpace(server))
        {
            return SsisTaskExecutionOutcome.Failure($"FTP connection '{resolvedConn.Name}' has no ServerName configured.");
        }

        var operation = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "Operation", "TaskOperationType") ?? "Receive";
        var isLocalVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsLocalPathVariable"));
        var isRemoteVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsRemotePathVariable"));
        var rawLocal = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "LocalPath");
        var rawRemote = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "RemotePath");
        var overwrite = TaskXmlHelper.ParseBool(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "OverwriteDestination"));
        var isAscii = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsTransferAscii"));

        var localPath = ResolvePathOrVariable(context, rawLocal, isLocalVar);
        var remotePath = ResolvePathOrVariable(context, rawRemote, isRemoteVar);

        var request = new FtpOperationRequest(server, port, operation, localPath, remotePath, overwrite, isAscii);

        if (context.RuntimeState.Options.FtpTransportOverride is not null)
        {
            await context.RuntimeState.Options.FtpTransportOverride(request, cancellationToken).ConfigureAwait(false);
            return SsisTaskExecutionOutcome.Success();
        }

        return SsisTaskExecutionOutcome.Failure(
            $"FTP Task '{context.Executable.ObjectName}' ({operation} against '{server}:{port}') requires a configured FTP transport or Windows execution host.");
    }

    private static string? ResolvePathOrVariable(SsisTaskExecutionContext context, string? raw, bool isVariable)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (isVariable) return context.RuntimeState.GetVariableValue(context.Scope, raw)?.ToString();
        var connDef = context.RuntimeState.Connections.FindDefinition(raw);
        if (connDef is not null)
        {
            return context.RuntimeState.Connections.ResolveDocument(
                connDef,
                expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope)).ConnectionString;
        }
        return raw;
    }

    private static (string Server, int Port) ParseFtpServer(ResolvedSsisConnection conn)
    {
        var server = string.Empty;
        var port = 21;

        if (conn.RawObjectData is not null)
        {
            var ftpConnEl = conn.RawObjectData.Descendants()
                .FirstOrDefault(e => e.Name.LocalName.Equals("FtpConnection", StringComparison.OrdinalIgnoreCase));
            if (ftpConnEl is not null)
            {
                server = TaskXmlHelper.GetAttr(ftpConnEl, "ServerName") ?? string.Empty;
                port = TaskXmlHelper.ParseInt(TaskXmlHelper.GetAttr(ftpConnEl, "ServerPort"), 21);
            }
        }

        if (string.IsNullOrWhiteSpace(server) && !string.IsNullOrWhiteSpace(conn.ConnectionString))
        {
            var trimmed = conn.ConnectionString.Trim();
            var colon = trimmed.LastIndexOf(':');
            if (colon > 0 && int.TryParse(trimmed[(colon + 1)..], out var parsedPort))
            {
                server = trimmed[..colon];
                port = parsedPort;
            }
            else
            {
                server = trimmed;
            }
        }

        return (server, port);
    }
}
