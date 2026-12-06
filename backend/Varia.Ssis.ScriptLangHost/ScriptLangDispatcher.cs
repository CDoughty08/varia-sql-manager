using System.Text.Json;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Dispatches Protocol v2 <c>scriptLang.*</c> RPC methods to <see cref="ScriptLangWorkspaceEngine"/>.
/// Holds zero SQL, Entra, or BigQuery secrets.
/// </summary>
public sealed class ScriptLangDispatcher(ScriptLangWorkspaceEngine engine) : IDisposable
{
    public IReadOnlyList<string> Methods => ScriptLangMethodNames.All;

    public async Task<object> DispatchAsync(
        string method,
        JsonElement parameters,
        JsonSerializerOptions json,
        CancellationToken cancellationToken)
    {
        return method switch
        {
            ScriptLangMethodNames.Health => engine.GetHealth(),
            ScriptLangMethodNames.OpenSession => await engine.OpenSessionAsync(Deserialize<ScriptLangOpenSessionRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.UpdateDocument => await engine.UpdateDocumentAsync(Deserialize<ScriptLangUpdateDocumentRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.Diagnostics => await engine.GetDiagnosticsAsync(Deserialize<ScriptLangDiagnosticsRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.Complete => await engine.CompleteAsync(Deserialize<ScriptLangPositionRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.Hover => await engine.HoverAsync(Deserialize<ScriptLangPositionRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.Definition => await engine.GoToDefinitionAsync(Deserialize<ScriptLangPositionRequest>(parameters, json), cancellationToken).ConfigureAwait(false),
            ScriptLangMethodNames.CloseSession => engine.CloseSession(Deserialize<ScriptLangCloseSessionRequest>(parameters, json)),
            ScriptLangMethodNames.MigrateTierB => ScriptTierMigrator.Migrate(Deserialize<ScriptLangMigrateTierBRequest>(parameters, json), cancellationToken),
            _ => throw new ScriptLangException(ScriptLangErrorCodes.MethodNotFound, $"Unknown script language method '{method}'."),
        };
    }

    public void Dispose() => engine.Dispose();

    private static T Deserialize<T>(JsonElement parameters, JsonSerializerOptions json)
    {
        try
        {
            var value = parameters.Deserialize<T>(json);
            if (value is null)
            {
                throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "Invalid request parameters.");
            }
            return value;
        }
        catch (JsonException)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "Invalid request parameters.");
        }
    }
}
