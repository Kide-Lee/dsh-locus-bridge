using System.Text.Json.Nodes;

namespace Locus.DesktopSidecar;

/// <summary>
/// In-process self-check (<c>dotnet UnityDesktopSidecar.dll --selftest</c>): the
/// response envelope, the argument validation, and the rules ported from
/// upstream — none of which need a desktop, a Unity editor or a real dialog
/// window. This is the only check that can run on a build machine, so CI and a
/// fresh checkout call it right after <c>dotnet build</c>.
/// </summary>
internal static class SelfTest
{
    internal static int Run()
    {
        Console.WriteLine("unity-desktop-sidecar selftest");
        int failures = 0;

        failures += Check("ping answers with the protocol version", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"1\",\"method\":\"ping\"}");
            Assert(JsonBool(response, "ok"), "ok must be true");
            Assert(JsonString(response["id"]) == "1", "the request id must be echoed as given");
            JsonNode? result = response["result"];
            Assert(result is JsonObject, "ping must return a result object");
            Assert(JsonString(result?["platform"]) == "windows" || JsonString(result?["platform"]) == "linux"
                || JsonString(result?["platform"]) == "macos", "ping must name the host platform");
            Assert(JsonInt(result?["protocolVersion"]) == Protocol.Version, "protocolVersion must match Protocol.Version");
            Assert(JsonBool(result?["pong"]), "pong must be true");
        });

        failures += Check("a numeric id is echoed as a number", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":7,\"method\":\"ping\"}");
            Assert(response["id"]?.ToJsonString() == "7", "a numeric id must stay a number");
        });

        failures += Check("malformed JSON becomes bad_json", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"1\",");
            Assert(!JsonBool(response, "ok"), "ok must be false");
            Assert(ErrorCode(response) == ErrorCodes.BadJson, "expected bad_json");
            Assert(response["id"] is null, "a malformed line has no usable id");
        });

        failures += Check("an unknown method becomes unknown_method", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"2\",\"method\":\"explode\"}");
            Assert(ErrorCode(response) == ErrorCodes.UnknownMethod, "expected unknown_method");
        });

        failures += Check("a request without a method becomes invalid_request", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"3\"}");
            Assert(ErrorCode(response) == ErrorCodes.InvalidRequest, "expected invalid_request");
        });

        failures += Check("a missing pid becomes invalid_params", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"4\",\"method\":\"list_dialogs\",\"params\":{}}");
            Assert(ErrorCode(response) == ErrorCodes.InvalidParams, "expected invalid_params");
        });

        failures += Check("a negative pid becomes invalid_params", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"5\",\"method\":\"click\",\"params\":{\"pid\":-1,\"dialogId\":\"d\",\"choiceId\":\"c\"}}");
            Assert(ErrorCode(response) == ErrorCodes.InvalidParams, "expected invalid_params");
        });

        failures += Check("click without a dialogId becomes invalid_params", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"6\",\"method\":\"click\",\"params\":{\"pid\":1}}");
            Assert(ErrorCode(response) == ErrorCodes.InvalidParams, "expected invalid_params");
        });

        failures += Check("a numeric string pid is accepted", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"7\",\"method\":\"list_dialogs\",\"params\":{\"pid\":\"4321\"}}");
            if (OperatingSystem.IsWindows())
                Assert(JsonBool(response, "ok"), "pid '4321' must be accepted on Windows");
            else
                Assert(ErrorCode(response) == ErrorCodes.UnsupportedPlatform, "expected unsupported_platform off Windows");
        });

        failures += Check("dialog methods report unsupported_platform off Windows", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"8\",\"method\":\"list_dialogs\",\"params\":{\"pid\":1}}");
            if (OperatingSystem.IsWindows())
            {
                // On Windows there is no wrong-platform answer to assert; the
                // query must simply succeed without finding a dialog for a pid
                // that cannot exist.
                Assert(JsonBool(response, "ok"), "a Windows scan of an unlikely pid must still answer ok");
                Assert(response["result"]?["dialogs"] is JsonArray, "dialogs must always be an array");
            }
            else
            {
                Assert(ErrorCode(response) == ErrorCodes.UnsupportedPlatform, "expected unsupported_platform");
            }
        });

        failures += Check("msctls_progress32 is recognised as a progress control", () =>
        {
            Assert(DialogRules.IsProgressControlClass("msctls_progress32"), "the native progress class must match");
            Assert(DialogRules.IsProgressControlClass("MSCTLS_PROGRESS32"), "the class match is case-insensitive");
            Assert(!DialogRules.IsProgressControlClass("Button"), "a Button is not a progress control");
        });

        failures += Check("a progress window with only interrupt buttons is not a dialog", () =>
        {
            Assert(DialogRules.IsProgressDialog(true, new[] { "Cancel" }), "Cancel-only progress must be filtered");
            Assert(DialogRules.IsProgressDialog(true, new[] { "&Cancel", "Skip transcoding" }), "the upstream label set must be filtered");
            Assert(DialogRules.IsProgressDialog(true, Array.Empty<string>()), "a bare progress bar must be filtered");
            Assert(!DialogRules.IsProgressDialog(true, new[] { "OK" }), "a decision button keeps the dialog visible");
            Assert(!DialogRules.IsProgressDialog(false, new[] { "Cancel" }), "titles and labels alone are not evidence");
        });

        failures += Check("button labels lose their accelerator markers", () =>
        {
            Assert(DialogRules.NormalizeButtonLabel("&Don't Save") == "Don't Save", "the ampersand must be dropped");
            Assert(DialogRules.NormalizeButtonLabel("  Save  ") == "Save", "the label must be trimmed");
        });

        failures += Check("dialog ids are deterministic and content-sensitive", () =>
        {
            string first = DialogRules.Fingerprint("Scene changed", "Reload it?", "#32770", new[] { "Save", "Cancel" });
            string second = DialogRules.Fingerprint("Scene changed", "Reload it?", "#32770", new[] { "Save", "Cancel" });
            string third = DialogRules.Fingerprint("Scene changed", "Reload it?", "#32770", new[] { "Save", "Don't Save" });
            Assert(first == second, "identical dialog content must produce the same fingerprint");
            Assert(first != third, "a different button set must produce a different fingerprint");

            string id = DialogRules.DialogId(0x1A2B, first);
            Assert(id.StartsWith("dialog-1a2b-", StringComparison.Ordinal), "the id must carry the window handle");
            Assert(DialogRules.TryParseDialogHwnd(id, out long hwnd), "the id must parse back");
            Assert(hwnd == 0x1A2B, "the parsed handle must match");
            Assert(!DialogRules.TryParseDialogHwnd("choice-0", out _), "a choice id is not a dialog id");
        });

        failures += Check("choice ids are positional", () =>
        {
            Assert(DialogRules.ChoiceId(0) == "choice-0", "the first choice is choice-0");
            Assert(DialogRules.ChoiceId(2) == "choice-2", "the third choice is choice-2");
        });

        failures += Check("reload_phase validates its pid like the dialog methods", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"11\",\"method\":\"reload_phase\",\"params\":{}}");
            Assert(ErrorCode(response) == ErrorCodes.InvalidParams, "a missing pid must be invalid_params");
        });

        failures += Check("reload_phase answers for an unreachable pid instead of failing", () =>
        {
            JsonObject response = Handler.Handle("{\"id\":\"12\",\"method\":\"reload_phase\",\"params\":{\"pid\":999999}}");
            if (!OperatingSystem.IsWindows())
            {
                Assert(ErrorCode(response) == ErrorCodes.UnsupportedPlatform, "expected unsupported_platform");
                return;
            }
            // Never probe our own process here: the probe suspends the target's
            // main thread, and the sidecar's own main thread is this test.
            Assert(JsonBool(response, "ok"), "an unreachable pid must answer ok with a note");
            Assert(response["result"]?["phase"] is JsonValue, "phase must always be a string");
            Assert(JsonString(response["result"]?["note"]) is { Length: > 0 }, "the failure must carry a note");
        });

        failures += Check("a response carries exactly id, ok and one of result/error", () =>
        {
            JsonObject ok = Handler.Handle("{\"id\":\"9\",\"method\":\"ping\"}");
            foreach (string key in ok.Select(pair => pair.Key))
                Assert(key is "id" or "ok" or "result", $"unexpected success key '{key}'");
            JsonObject bad = Handler.Handle("{\"id\":\"10\",\"method\":\"nope\"}");
            foreach (string key in bad.Select(pair => pair.Key))
                Assert(key is "id" or "ok" or "error", $"unexpected failure key '{key}'");
        });

        Console.WriteLine(failures == 0 ? "selftest: ok" : $"selftest: {failures} failure(s)");
        return failures == 0 ? 0 : 1;
    }

    private static int Check(string name, Action body)
    {
        try
        {
            body();
            Console.WriteLine($"  ok   {name}");
            return 0;
        }
        catch (Exception exception)
        {
            Console.WriteLine($"  FAIL {name}: {exception.Message}");
            return 1;
        }
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static bool JsonBool(JsonObject response, string key) => JsonBool(response[key]);

    private static bool JsonBool(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue(out bool flag) && flag;

    private static string? JsonString(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue(out string? text) ? text : null;

    private static int JsonInt(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue(out int number) ? number : int.MinValue;

    private static string? ErrorCode(JsonObject response) => JsonString(response["error"]?["code"]);
}
