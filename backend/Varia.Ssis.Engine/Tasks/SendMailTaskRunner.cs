using System.Net.Mail;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Engine.Tasks;

public sealed record SendMailMessageRequest(
    string SmtpServer,
    int Port,
    bool EnableSsl,
    bool UseWindowsAuthentication,
    string From,
    string To,
    string? Cc,
    string? Bcc,
    string Subject,
    string Body,
    IReadOnlyList<string> Attachments,
    MailPriority Priority = MailPriority.Normal);

/// <summary>
/// Cross-platform managed implementation of <c>Microsoft.SendMailTask</c> resolving SMTP connection metadata
/// and property expressions cleanly.
/// </summary>
public sealed class SendMailTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.SendMailTask",
            "Microsoft.SqlServer.Dts.Tasks.SendMailTask.SendMailTask");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var mailEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("SendMailTaskData", StringComparison.OrdinalIgnoreCase));
        if (mailEl is null)
        {
            return SsisTaskExecutionOutcome.Failure($"Send Mail Task '{context.Executable.ObjectName}' is missing <SendMailTaskData>.");
        }

        var smtpConnRef = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "SmtpConnection", "SMTPServer");
        if (string.IsNullOrWhiteSpace(smtpConnRef))
        {
            return SsisTaskExecutionOutcome.Failure($"Send Mail Task '{context.Executable.ObjectName}' has no SMTP connection configured.");
        }

        var resolvedConn = context.RuntimeState.Connections.Resolve(
            smtpConnRef,
            expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
        var (server, port, enableSsl, useWinAuth) = ParseSmtpConnection(resolvedConn);
        if (string.IsNullOrWhiteSpace(server))
        {
            return SsisTaskExecutionOutcome.Failure($"SMTP connection '{resolvedConn.Name}' has no SmtpServer configured.");
        }
        if (port is < 1 or > 65535)
        {
            return SsisTaskExecutionOutcome.Failure($"SMTP connection '{resolvedConn.Name}' has invalid port {port} (expected 1..65535).");
        }

        var from = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "FromLine", "From") ?? string.Empty;
        var to = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "ToLine", "To") ?? string.Empty;
        var cc = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "CCLine", "CC");
        var bcc = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "BCCLine", "BCC");
        var subject = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "Subject", "Subject") ?? string.Empty;
        var body = await ResolveMessageBodyAsync(context, mailEl, cancellationToken).ConfigureAwait(false);
        // SSIS keeps the files in <SendMailTask:Attachments SendMailTask:FileName="a|b" />.
        var attachmentsEl = mailEl.Elements()
            .FirstOrDefault(e => e.Name.LocalName.Equals("Attachments", StringComparison.OrdinalIgnoreCase));
        var attachmentsRaw = TaskXmlHelper.GetOverride(context.PropertyOverrides, "FileAttachments")
            ?? TaskXmlHelper.GetAttr(attachmentsEl, "FileName")
            ?? TaskXmlHelper.GetAttr(mailEl, "FileAttachments");
        var rawAttachments = string.IsNullOrWhiteSpace(attachmentsRaw)
            ? Array.Empty<string>()
            : attachmentsRaw.Split('|', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var attachments = new string[rawAttachments.Length];
        for (var i = 0; i < rawAttachments.Length; i++)
        {
            attachments[i] = context.RuntimeState.ResolveSafeEnginePath(rawAttachments[i], "Send Mail attachment");
        }

        if (string.IsNullOrWhiteSpace(from) || string.IsNullOrWhiteSpace(to))
        {
            return SsisTaskExecutionOutcome.Failure($"Send Mail Task '{context.Executable.ObjectName}' requires both From and To addresses.");
        }

        // An expression gives the number of the priority, the package its name.
        var rawPriority = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "Priority")?.Trim();
        MailPriority? parsedPriority = rawPriority?.ToLowerInvariant() switch
        {
            null or "" or "3" or "normal" => MailPriority.Normal,
            "1" or "high" => MailPriority.High,
            "5" or "low" => MailPriority.Low,
            _ => null,
        };
        if (parsedPriority is not { } priority)
        {
            return SsisTaskExecutionOutcome.Failure($"Send Mail Task '{context.Executable.ObjectName}' has unsupported priority '{rawPriority}'.");
        }

        var request = new SendMailMessageRequest(server, port, enableSsl, useWinAuth, from, to, cc, bcc, subject, body, attachments, priority);

        if (context.RuntimeState.Options.SendMailTransportOverride is not null)
        {
            await context.RuntimeState.Options.SendMailTransportOverride(request, cancellationToken).ConfigureAwait(false);
            return SsisTaskExecutionOutcome.Success();
        }

        using var message = new MailMessage();
        message.From = new MailAddress(request.From);
        foreach (var addr in SplitAddresses(request.To)) message.To.Add(addr);
        if (!string.IsNullOrWhiteSpace(request.Cc))
        {
            foreach (var addr in SplitAddresses(request.Cc)) message.CC.Add(addr);
        }
        if (!string.IsNullOrWhiteSpace(request.Bcc))
        {
            foreach (var addr in SplitAddresses(request.Bcc)) message.Bcc.Add(addr);
        }
        message.Subject = request.Subject;
        message.Body = request.Body;
        message.Priority = request.Priority;
        foreach (var path in request.Attachments)
        {
            message.Attachments.Add(new Attachment(path));
        }

        using var client = new SmtpClient(request.SmtpServer, request.Port)
        {
            EnableSsl = request.EnableSsl,
            UseDefaultCredentials = request.UseWindowsAuthentication,
        };
        await client.SendMailAsync(message, cancellationToken).ConfigureAwait(false);
        return SsisTaskExecutionOutcome.Success();
    }

    private static async Task<string> ResolveMessageBodyAsync(
        SsisTaskExecutionContext context,
        System.Xml.Linq.XElement mailEl,
        CancellationToken cancellationToken)
    {
        // An expression gives the number of the source type, the package its name.
        var sourceType = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "MessageSourceType")?.Trim() switch
        {
            null or "0" => "DirectInput",
            "1" => "FileConnection",
            "2" => "Variable",
            var name => name,
        };
        var source = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, mailEl, "MessageSource") ?? string.Empty;
        if (sourceType.Equals("Variable", StringComparison.OrdinalIgnoreCase))
        {
            return context.RuntimeState.GetVariableValue(context.Scope, source)?.ToString() ?? string.Empty;
        }
        if (sourceType.Equals("FileConnection", StringComparison.OrdinalIgnoreCase))
        {
            var fileConn = context.RuntimeState.Connections.Resolve(
                source,
                expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
            var safeBodyPath = context.RuntimeState.ResolveSafeEnginePath(
                fileConn.ConnectionString,
                $"Send Mail FileConnection '{fileConn.Name}'");
            return await File.ReadAllTextAsync(safeBodyPath, cancellationToken).ConfigureAwait(false);
        }
        return source;
    }

    internal static (string Server, int Port, bool EnableSsl, bool UseWindowsAuth) ParseSmtpConnection(ResolvedSsisConnection conn)
    {
        var server = string.Empty;
        var port = 25;
        var enableSsl = false;
        var useWinAuth = false;

        if (conn.RawObjectData is not null)
        {
            var inner = conn.RawObjectData.Descendants().FirstOrDefault(e => e.Name.LocalName.Contains("Smtp", StringComparison.OrdinalIgnoreCase));
            if (inner is not null)
            {
                server = TaskXmlHelper.GetAttr(inner, "SmtpServer") ?? server;
                if (int.TryParse(TaskXmlHelper.GetAttr(inner, "Port") ?? TaskXmlHelper.GetAttr(inner, "ServerPort"), out var xmlPort)) port = xmlPort;
                enableSsl = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(inner, "EnableSsl"));
                useWinAuth = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(inner, "UseWindowsAuthentication"));
            }
        }

        if (!string.IsNullOrWhiteSpace(conn.ConnectionString))
        {
            var pairs = SsisOleDbToSqlClientTranslator.ParseKeyValuePairs(conn.ConnectionString);
            if (pairs.Count > 0)
            {
                foreach (var (k, rawVal) in pairs)
                {
                    var v = SsisOleDbToSqlClientTranslator.UnquoteValue(rawVal.Trim());
                    if (k.Equals("SmtpServer", StringComparison.OrdinalIgnoreCase)) server = v;
                    else if ((k.Equals("Port", StringComparison.OrdinalIgnoreCase) || k.Equals("ServerPort", StringComparison.OrdinalIgnoreCase))
                        && int.TryParse(v, out var p)) port = p;
                    else if (k.Equals("EnableSsl", StringComparison.OrdinalIgnoreCase)) enableSsl = TaskXmlHelper.ParseBool(v);
                    else if (k.Equals("UseWindowsAuthentication", StringComparison.OrdinalIgnoreCase)) useWinAuth = TaskXmlHelper.ParseBool(v);
                }
            }
            else
            {
                server = conn.ConnectionString.Trim();
            }
        }

        return (server, port, enableSsl, useWinAuth);
    }

    private static IEnumerable<string> SplitAddresses(string raw) =>
        raw.Split([';', ','], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}
