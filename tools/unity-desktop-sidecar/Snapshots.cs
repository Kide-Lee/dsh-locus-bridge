namespace Locus.DesktopSidecar;

/// <summary>
/// One choice of a dialog: a native push button, its label, and the window
/// handle needed to invoke it later. Only <see cref="Id"/> and
/// <see cref="Label"/> cross the protocol; the handle stays internal because a
/// caller that could name a window could click anything in the editor.
/// </summary>
internal sealed class DialogChoice
{
    internal string Id { get; set; } = string.Empty;
    internal string Label { get; set; } = string.Empty;
    internal long Hwnd { get; set; }
}

/// <summary>
/// One reported dialog. <see cref="DialogId"/> is deterministic (handle plus a
/// content fingerprint) because every <c>click</c> call runs in a fresh sidecar
/// process and therefore has to re-enumerate: a random id would be unusable
/// across the two calls.
/// </summary>
internal sealed class DialogSnapshot
{
    internal string DialogId { get; set; } = string.Empty;
    internal long Hwnd { get; set; }
    internal string Title { get; set; } = string.Empty;
    internal string Message { get; set; } = string.Empty;
    internal List<DialogChoice> Choices { get; init; } = new();
    internal bool Blocked { get; set; }
}

/// <summary>
/// Result of a click attempt. The three statuses are the whole contract:
/// <c>clicked</c> (the button was invoked), <c>dialog_gone</c> (the dialog the
/// caller named is no longer open), and <c>choice_not_found</c> (the dialog is
/// open but has no such choice).
/// </summary>
internal sealed class ClickOutcome
{
    internal bool Clicked { get; init; }
    internal string Status { get; init; } = string.Empty;
    internal string? Message { get; init; }

    internal static ClickOutcome Gone(string message) =>
        new() { Clicked = false, Status = "dialog_gone", Message = message };

    internal static ClickOutcome ChoiceNotFound(string message) =>
        new() { Clicked = false, Status = "choice_not_found", Message = message };
}
