using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Off-STA handler forwarding remote mouse/pointer/wheel/keyboard input into an active Tier 2A
/// RemoteWinFormsStreamSession while the STA thread is blocked in Form.ShowDialog().
/// Marked IsSensitiveRequest = true because keystrokes and textInput may carry credentials/passwords.
/// </summary>
internal sealed class WinFormsInputHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.winforms.input";
    public const int MaxTextChars = 4096;

    private readonly RemoteWinFormsSessionRegistry sessionRegistry;

    public WinFormsInputHandler(RemoteWinFormsSessionRegistry sessionRegistry)
    {
        this.sessionRegistry = sessionRegistry ?? throw new ArgumentNullException(nameof(sessionRegistry));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(
            parameters,
            "sessionId",
            "kind",
            "x",
            "y",
            "button",
            "deltaY",
            "keyCode",
            "text",
            "ctrl",
            "alt",
            "shift");

        context.Token.ThrowIfCancellationRequested();

        var sessionId = ParamValidation.RequireString(parameters, "sessionId", 1, WinFormsOpenHandler.MaxSessionIdChars);
        var kind = ParamValidation.RequireString(parameters, "kind", 5, 16);
        if (kind != "mouseMove" && kind != "mouseDown" && kind != "mouseUp" && kind != "doubleClick" && kind != "mouseWheel"
            && kind != "keyDown" && kind != "keyUp" && kind != "textInput")
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported input kind for the Windows SSIS editor.");
        }

        var x = ReadOptionalDouble(parameters, "x", 0.0, -32768.0, 32768.0);
        var y = ReadOptionalDouble(parameters, "y", 0.0, -32768.0, 32768.0);
        var button = ParamValidation.OptionalString(parameters, "button", 4, 8);
        if (button is not null && button != "left" && button != "right" && button != "middle")
            throw new RequestException("INVALID_PARAMS", "Parameter 'button' must be 'left', 'right', or 'middle'.");

        var deltaY = (int)ReadOptionalInt64(parameters, "deltaY", 0, -10000, 10000);
        var keyCode = (int)ReadOptionalInt64(parameters, "keyCode", 0, 0, 0xFFFF);
        var text = ParamValidation.OptionalString(parameters, "text", 0, MaxTextChars);
        var ctrl = ReadOptionalBool(parameters, "ctrl");
        var alt = ReadOptionalBool(parameters, "alt");
        var shift = ReadOptionalBool(parameters, "shift");

        var session = sessionRegistry.TryGet(sessionId);
        if (session is null)
        {
            return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["accepted"] = false,
                ["active"] = false
            });
        }

        var command = new RemoteWinFormsInputCommand(kind, x, y, button, deltaY, keyCode, text, ctrl, alt, shift);
        var accepted = session.ForwardInput(command, out var mapped);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["accepted"] = accepted,
            ["active"] = true,
            ["screenX"] = (long)mapped.ScreenX,
            ["screenY"] = (long)mapped.ScreenY
        });
    }

    private static double ReadOptionalDouble(IReadOnlyDictionary<string, object?> parameters, string key, double fallback, double min, double max)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null) return fallback;
        double value;
        if (raw is double d) value = d;
        else if (raw is float f) value = f;
        else if (raw is long l) value = l;
        else if (raw is int i) value = i;
        else throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be a number.");
        if (double.IsNaN(value) || double.IsInfinity(value) || value < min || value > max)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' is out of range.");
        return value;
    }

    private static long ReadOptionalInt64(IReadOnlyDictionary<string, object?> parameters, string key, long fallback, long min, long max)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null) return fallback;
        long value;
        if (raw is long l) value = l;
        else if (raw is int i) value = i;
        else throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be an integer.");
        if (value < min || value > max)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' is out of range.");
        return value;
    }

    private static bool ReadOptionalBool(IReadOnlyDictionary<string, object?> parameters, string key)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null) return false;
        if (raw is bool b) return b;
        throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be a boolean.");
    }
}

/// <summary>
/// Off-STA explicit clipboard bridge (`get` / `set`) for Tier 2A remote WinForms sessions.
/// Marked BOTH IsSensitiveRequest = true AND IsSensitiveResponse = true so clipboard contents
/// are wire-zeroed on both sides and never logged.
/// </summary>
internal sealed class WinFormsClipboardHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.winforms.clipboard";
    public const int MaxClipboardChars = 256 * 1024;

    private readonly RemoteWinFormsSessionRegistry sessionRegistry;
    private readonly Func<StaDispatcher?> staProvider;

    public WinFormsClipboardHandler(RemoteWinFormsSessionRegistry sessionRegistry, Func<StaDispatcher?> staProvider)
    {
        this.sessionRegistry = sessionRegistry ?? throw new ArgumentNullException(nameof(sessionRegistry));
        this.staProvider = staProvider ?? throw new ArgumentNullException(nameof(staProvider));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "sessionId", "action", "text");
        context.Token.ThrowIfCancellationRequested();

        var sessionId = ParamValidation.RequireString(parameters, "sessionId", 1, WinFormsOpenHandler.MaxSessionIdChars);
        var action = ParamValidation.RequireString(parameters, "action", 3, 3);
        if (action != "get" && action != "set")
            throw new RequestException("INVALID_PARAMS", "Parameter 'action' must be 'get' or 'set'.");

        var text = ParamValidation.OptionalString(parameters, "text", 0, MaxClipboardChars);
        if (action == "set" && text is null)
            throw new RequestException("INVALID_PARAMS", "Parameter 'text' is required when action is 'set'.");

        var session = sessionRegistry.TryGet(sessionId);
        if (session is null)
        {
            return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = false,
                ["active"] = false,
                ["action"] = action
            });
        }

        var sta = staProvider();
        if (action == "get")
        {
            var clip = session.ReadClipboard(sta) ?? string.Empty;
            var truncated = false;
            if (clip.Length > MaxClipboardChars)
            {
                clip = clip.Substring(0, MaxClipboardChars);
                truncated = true;
            }
            return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["active"] = true,
                ["action"] = "get",
                ["text"] = clip,
                ["truncated"] = truncated
            });
        }

        var written = session.WriteClipboard(sta, text!);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = written,
            ["active"] = true,
            ["action"] = "set"
        });
    }
}

/// <summary>
/// Off-STA viewport resize synchronization handler for Tier 2A remote WinForms sessions.
/// </summary>
internal sealed class WinFormsResizeHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.winforms.resize";

    private readonly RemoteWinFormsSessionRegistry sessionRegistry;

    public WinFormsResizeHandler(RemoteWinFormsSessionRegistry sessionRegistry)
    {
        this.sessionRegistry = sessionRegistry ?? throw new ArgumentNullException(nameof(sessionRegistry));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "sessionId", "width", "height");
        context.Token.ThrowIfCancellationRequested();

        var sessionId = ParamValidation.RequireString(parameters, "sessionId", 1, WinFormsOpenHandler.MaxSessionIdChars);
        var width = (int)ParamValidation.RequireInt64(parameters, "width", 320, 3840);
        var height = (int)ParamValidation.RequireInt64(parameters, "height", 240, 2160);

        var session = sessionRegistry.TryGet(sessionId);
        if (session is null)
        {
            return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["resized"] = false,
                ["active"] = false,
                ["width"] = (long)width,
                ["height"] = (long)height
            });
        }

        var ok = session.Resize(width, height, out var appliedW, out var appliedH);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["resized"] = ok,
            ["active"] = true,
            ["width"] = (long)appliedW,
            ["height"] = (long)appliedH
        });
    }
}
