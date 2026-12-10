using System.Text.Json;
using System.Text.Json.Nodes;

namespace Locus.DesktopSidecar;

/// <summary>
/// Request dispatch. One line in, one response object out; no request can take
/// the loop down — every failure becomes a response with an error code, because a
/// dead sidecar would look to the caller like "the editor has no dialogs".
///
/// <c>ping</c> answers on every platform (it is how the Node client checks the
/// protocol version and reports which host it is on); <c>list_dialogs</c> and
/// <c>click</c> answer <c>unsupported_platform</c> outside Windows, so a mixed
/// team still gets one deterministic answer instead of a P/Invoke failure.
/// </summary>
internal static class Handler
{
    internal static string HandleLine(string line) => Handle(line).ToJsonString();

    internal static JsonObject Handle(string line)
    {
        JsonNode? parsed;
        try
        {
            parsed = JsonNode.Parse(line);
        }
        catch (JsonException exception)
        {
            return Protocol.Failure(null, ErrorCodes.BadJson, $"the request line is not valid JSON: {exception.Message}");
        }

        if (parsed is not JsonObject request)
            return Protocol.Failure(null, ErrorCodes.InvalidRequest, "a request must be a JSON object with 'id' and 'method'.");

        JsonNode? id = Protocol.Echo(request["id"]);
        string? method = Protocol.ReadString(request["method"]);
        if (string.IsNullOrEmpty(method))
            return Protocol.Failure(id, ErrorCodes.InvalidRequest, "a request must carry a non-empty string 'method'.");

        JsonObject? parameters = request["params"] as JsonObject;
        return method switch
        {
            "ping" => Ping(id),
            "list_dialogs" => ListDialogs(id, parameters),
            "click" => Click(id, parameters),
            "reload_phase" => ReloadPhaseProbe(id, parameters),
            _ => Protocol.Failure(
                id,
                ErrorCodes.UnknownMethod,
                $"unknown method '{method}'; known methods are ping, list_dialogs, click and reload_phase."),
        };
    }

    private static JsonObject Ping(JsonNode? id) => Protocol.Success(id, new JsonObject
    {
        ["pong"] = true,
        ["protocolVersion"] = Protocol.Version,
        ["platform"] = PlatformName(),
        ["supported"] = OperatingSystem.IsWindows(),
        ["framework"] = Environment.Version.ToString(),
    });

    private static JsonObject ListDialogs(JsonNode? id, JsonObject? parameters)
    {
        if (!TryReadPid(parameters, out uint pid, out string? error))
            return Protocol.Failure(id, ErrorCodes.InvalidParams, error ?? "'pid' is invalid.");
        if (!OperatingSystem.IsWindows()) return UnsupportedPlatform(id);

        try
        {
            var dialogs = new JsonArray();
            foreach (DialogSnapshot snapshot in DialogWindows.List(pid))
            {
                dialogs.Add(new JsonObject
                {
                    ["dialogId"] = snapshot.DialogId,
                    ["hwnd"] = snapshot.Hwnd,
                    ["title"] = snapshot.Title,
                    ["message"] = snapshot.Message,
                    ["choices"] = ChoicesToJson(snapshot.Choices),
                    ["blocked"] = snapshot.Blocked,
                });
            }
            return Protocol.Success(id, new JsonObject { ["dialogs"] = dialogs });
        }
        catch (Exception exception)
        {
            return Protocol.Failure(id, ErrorCodes.InternalError, $"listing dialogs failed: {exception.Message}");
        }
    }

    private static JsonObject Click(JsonNode? id, JsonObject? parameters)    {
        if (!TryReadPid(parameters, out uint pid, out string? error))
            return Protocol.Failure(id, ErrorCodes.InvalidParams, error ?? "'pid' is invalid.");

        string? dialogId = Protocol.ReadString(parameters?["dialogId"]);
        if (string.IsNullOrEmpty(dialogId))
            return Protocol.Failure(id, ErrorCodes.InvalidParams, "'dialogId' is required and must be a non-empty string.");
        string? choiceId = Protocol.ReadString(parameters?["choiceId"]);
        if (string.IsNullOrEmpty(choiceId))
            return Protocol.Failure(id, ErrorCodes.InvalidParams, "'choiceId' is required and must be a non-empty string.");
        if (!OperatingSystem.IsWindows()) return UnsupportedPlatform(id);

        try
        {
            ClickOutcome outcome = DialogWindows.Click(pid, dialogId, choiceId);
            var result = new JsonObject
            {
                ["clicked"] = outcome.Clicked,
                ["status"] = outcome.Status,
            };
            if (!string.IsNullOrEmpty(outcome.Message)) result["message"] = outcome.Message;
            return Protocol.Success(id, result);
        }
        catch (Exception exception)
        {
            return Protocol.Failure(id, ErrorCodes.InternalError, $"clicking the dialog failed: {exception.Message}");
        }
    }

    /// <summary>
    /// <c>pid</c> is a positive 32-bit process id. A numeric string is accepted
    /// too: agents often pass ids as text, and rejecting that would be a worse
    /// experience than parsing it.
    /// </summary>
    private static bool TryReadPid(JsonObject? parameters, out uint pid, out string? error)
    {
        pid = 0;
        error = "'pid' is required and must be a positive process id.";
        JsonNode? node = parameters?["pid"];
        if (node is not JsonValue value) return false;

        long raw;
        if (value.TryGetValue(out long number))
            raw = number;
        else if (value.TryGetValue(out string? text) && long.TryParse(text, out long parsed))
            raw = parsed;
        else
            return false;

        if (raw <= 0 || raw > int.MaxValue)
        {
            error = $"'pid' must be a positive process id (got {value.ToJsonString()}).";
            return false;
        }
        pid = (uint)raw;
        error = null;
        return true;
    }

    private static JsonArray ChoicesToJson(List<DialogChoice> choices)
    {
        var array = new JsonArray();
        foreach (DialogChoice choice in choices)
        {
            array.Add(new JsonObject
            {
                ["id"] = choice.Id,
                ["label"] = choice.Label,
            });
        }
        return array;
    }

    /// <summary>
    /// `reload_phase`: read the main thread's instruction pointer and resolve
    /// the domain-reload sub-phase through the module's PDB. Windows only, and
    /// honest about a missing PDB (`in_engine` plus a note).
    /// </summary>
    private static JsonObject ReloadPhaseProbe(JsonNode? id, JsonObject? parameters)
    {
        if (!TryReadPid(parameters, out uint pid, out string? error))
            return Protocol.Failure(id, ErrorCodes.InvalidParams, error ?? "'pid' is invalid.");
        if (!OperatingSystem.IsWindows()) return UnsupportedPlatform(id);

        uint? mainThreadId = null;
        JsonNode? threadNode = parameters?["mainThreadId"];
        if (threadNode is JsonValue threadValue)
        {
            long raw = 0;
            bool parsed = false;
            if (threadValue.TryGetValue(out long number)) { raw = number; parsed = true; }
            else if (threadValue.TryGetValue(out string? text) && long.TryParse(text, out long fromText)) { raw = fromText; parsed = true; }
            if (!parsed || raw <= 0 || raw > int.MaxValue)
                return Protocol.Failure(id, ErrorCodes.InvalidParams, "'mainThreadId' must be a positive thread id when given.");
            mainThreadId = (uint)raw;
        }

        try
        {
            ReloadPhase.Outcome outcome = ReloadPhase.Probe(pid, mainThreadId);
            var result = new JsonObject
            {
                ["supported"] = outcome.Supported,
                ["phase"] = outcome.Phase,
                ["symbol"] = outcome.Symbol,
                ["module"] = outcome.Module,
                ["rip"] = outcome.Rip,
                ["threadId"] = outcome.ThreadId,
            };
            if (!string.IsNullOrEmpty(outcome.Note)) result["note"] = outcome.Note;
            return Protocol.Success(id, result);
        }
        catch (Exception exception)
        {
            return Protocol.Failure(id, ErrorCodes.InternalError, $"reload phase probe failed: {exception.Message}");
        }
    }

    private static JsonObject UnsupportedPlatform(JsonNode? id) => Protocol.Failure(
        id,
        ErrorCodes.UnsupportedPlatform,
        $"native dialog inspection only runs on Windows; this sidecar is running on {PlatformName()}.");

    private static string PlatformName()
    {
        if (OperatingSystem.IsWindows()) return "windows";
        if (OperatingSystem.IsMacOS()) return "macos";
        if (OperatingSystem.IsLinux()) return "linux";
        return "unknown";
    }
}
