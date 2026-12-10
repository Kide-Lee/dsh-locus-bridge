using System.Text.Json;
using System.Text.Json.Nodes;

namespace Locus.DesktopSidecar;

/// <summary>
/// Error codes the NDJSON protocol can return. The Node client maps each one to
/// a recovery action, so they are part of the contract and must not drift:
/// <c>unsupported_platform</c> means "not Windows", <c>invalid_params</c> means
/// "the caller's arguments are wrong" (never a window-state problem), and the
/// rest mean "this sidecar build could not answer".
/// </summary>
internal static class ErrorCodes
{
    internal const string BadJson = "bad_json";
    internal const string InvalidRequest = "invalid_request";
    internal const string UnknownMethod = "unknown_method";
    internal const string InvalidParams = "invalid_params";
    internal const string UnsupportedPlatform = "unsupported_platform";
    internal const string InternalError = "internal_error";
}

/// <summary>
/// The response envelope: <c>{"id","ok":true,"result":{...}}</c> or
/// <c>{"id","ok":false,"error":{"code","message"}}</c>. One response per request,
/// one JSON object per line, both directions.
/// </summary>
internal static class Protocol
{
    /// <summary>
    /// Bumped whenever a request or response shape changes. The Node client reads
    /// it from <c>ping</c>; a stale assembly on disk then reports one clear
    /// version mismatch instead of silently wrong results.
    /// </summary>
    internal const int Version = 1;

    internal static JsonObject Success(JsonNode? id, JsonNode? result) => new()
    {
        ["id"] = Echo(id),
        ["ok"] = true,
        ["result"] = result ?? new JsonObject(),
    };

    internal static JsonObject Failure(JsonNode? id, string code, string message) => new()
    {
        ["id"] = Echo(id),
        ["ok"] = false,
        ["error"] = new JsonObject
        {
            ["code"] = code,
            ["message"] = message,
        },
    };

    /// <summary>
    /// Echo the request id verbatim. Only scalars are echoed: an id that is an
    /// object or array is not something a caller could correlate a response with,
    /// so it becomes null rather than a surprising nested copy.
    /// </summary>
    internal static JsonNode? Echo(JsonNode? id)
    {
        if (id is null) return null;
        return id.GetValueKind() switch
        {
            JsonValueKind.String or JsonValueKind.Number => id.DeepClone(),
            _ => null,
        };
    }

    /// <summary>Read a string member, tolerating a missing or non-string node.</summary>
    internal static string? ReadString(JsonNode? node)
    {
        if (node is not JsonValue value) return null;
        return value.TryGetValue<string>(out string? text) ? text : null;
    }
}
