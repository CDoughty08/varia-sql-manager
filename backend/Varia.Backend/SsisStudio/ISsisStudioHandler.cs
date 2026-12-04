using System.Text.Json;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Modular handler interface for the dedicated <c>ssisStudio</c> lane so parallel feature PRs
/// (2B expressions/params, 2C connections, 3B metadata, 4A-1 script staging, 5A deploy/import)
/// register independent handler classes without merge contention in <c>SqlService.cs</c>.
/// </summary>
internal interface ISsisStudioHandler
{
    string MethodName { get; }
    Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token);
}
