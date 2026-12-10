using System.Diagnostics;

namespace Locus.DesktopSidecar;

/// <summary>
/// Win32-only dialog discovery and invocation.
///
/// A window is a dialog when the editor's main window is disabled and this window
/// is modal on top of it (the owner chain reaches the main window), or when it is
/// an ownerless <c>#32770</c>: Safe Mode, scene-backup recovery and other startup
/// prompts appear before the editor window does and have no owner to disable.
/// A <c>#32770</c> that the editor still owns is only reported while the editor
/// itself is blocked — an enabled owner means the user can keep working, so
/// nothing is blocked.
/// </summary>
internal static class DialogWindows
{
    /// <summary>How long a click waits for its dialog to disappear (upstream uses 5s).</summary>
    internal const int DismissTimeoutMs = 5_000;

    private const int DismissPollMs = 25;
    private const string DialogClass = "#32770";
    private const string ButtonClass = "Button";
    private const string StaticClass = "Static";
    private const string EditClass = "Edit";

    /// <summary>Every dialog currently open for <paramref name="processId"/>, ordered by window handle.</summary>
    internal static List<DialogSnapshot> List(uint processId)
    {
        List<IntPtr> windows = NativeWindows.TopLevelWindows(processId);
        IntPtr main = ChooseMainWindow(windows);
        var snapshots = new List<DialogSnapshot>();
        foreach (IntPtr window in windows)
        {
            if (window == main) continue;
            DialogSnapshot? snapshot = Inspect(window, main);
            if (snapshot is not null) snapshots.Add(snapshot);
        }
        snapshots.Sort((left, right) => left.Hwnd.CompareTo(right.Hwnd));
        return snapshots;
    }

    /// <summary>
    /// Invoke one choice of one dialog, then wait for the dialog to close.
    ///
    /// The dialog is re-enumerated first because this runs in a fresh process: the
    /// caller's <c>dialogId</c> is the only state that survives from
    /// <c>list_dialogs</c>, so it must be validated against what is on screen now.
    /// </summary>
    internal static ClickOutcome Click(uint processId, string dialogId, string choiceId)
    {
        List<DialogSnapshot> dialogs = List(processId);
        DialogSnapshot? snapshot = dialogs.Find(dialog => string.Equals(dialog.DialogId, dialogId, StringComparison.Ordinal));
        if (snapshot is null)
        {
            DialogSnapshot? sameWindow = DialogRules.TryParseDialogHwnd(dialogId, out long expectedHwnd)
                ? dialogs.Find(dialog => dialog.Hwnd == expectedHwnd)
                : null;
            return ClickOutcome.Gone(
                sameWindow is not null
                    ? $"the dialog in window {expectedHwnd} changed since it was listed; call list_dialogs again for a fresh dialogId."
                    : $"no dialog matching '{dialogId}' is open for process {processId}; it may already have been handled manually.");
        }

        DialogChoice? choice = snapshot.Choices.Find(candidate => string.Equals(candidate.Id, choiceId, StringComparison.Ordinal));
        if (choice is null)
        {
            string available = string.Join(", ", snapshot.Choices.Select(candidate => candidate.Id));
            return ClickOutcome.ChoiceNotFound(
                $"dialog '{dialogId}' has no choice '{choiceId}'; available choices: {available}.");
        }

        var dialogHwnd = new IntPtr(snapshot.Hwnd);
        var choiceHwnd = new IntPtr(choice.Hwnd);
        if (!NativeWindows.Exists(dialogHwnd) || !NativeWindows.Visible(dialogHwnd) || !NativeWindows.Enabled(dialogHwnd))
            return ClickOutcome.Gone("the dialog closed before the choice could be invoked.");
        if (!NativeWindows.Exists(choiceHwnd))
            return ClickOutcome.Gone("the dialog button disappeared before it could be clicked; call list_dialogs again.");

        // SendMessage (not PostMessage): the button click must be executed by the
        // blocked UI thread before this process exits, and a synchronous send is
        // what guarantees that. The wait below only observes the outcome.
        NativeWindows.SendMessage(choiceHwnd, NativeWindows.BM_CLICK, IntPtr.Zero, IntPtr.Zero);

        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < DismissTimeoutMs)
        {
            if (!NativeWindows.Exists(dialogHwnd) || !NativeWindows.Visible(dialogHwnd))
            {
                return new ClickOutcome
                {
                    Clicked = true,
                    Status = "clicked",
                    Message = "the choice was invoked and the dialog closed.",
                };
            }
            Thread.Sleep(DismissPollMs);
        }

        return new ClickOutcome
        {
            Clicked = true,
            Status = "clicked",
            Message = $"the choice was invoked but the dialog window is still open after {DismissTimeoutMs} ms; it may need manual attention.",
        };
    }

    /// <summary>
    /// The editor's own window: the largest visible window without an owner, with
    /// a bonus for the Unity window class so a large splash or overlay cannot win
    /// on area alone. This is upstream's scoring rule.
    ///
    /// An ownerless <c>#32770</c> is never the main window: it is a startup prompt
    /// (Safe Mode, scene recovery) or a message box from a helper process, and
    /// making it the main window would hide it from the dialog scan below — the
    /// prompt would be skipped as "this is the main window".
    /// </summary>
    private static IntPtr ChooseMainWindow(List<IntPtr> windows)
    {
        IntPtr best = IntPtr.Zero;
        long bestScore = -1;
        foreach (IntPtr window in windows)
        {
            if (!NativeWindows.Visible(window)) continue;
            if (NativeWindows.Owner(window) != IntPtr.Zero) continue;
            if (IsOwnerlessDialog(window)) continue;
            (long width, long height) = NativeWindows.Size(window);
            bool unityClass = NativeWindows.ClassName(window).Contains("Unity", StringComparison.OrdinalIgnoreCase);
            long score = width * height + (unityClass ? 1_000_000_000L : 0L);
            if (score > bestScore)
            {
                bestScore = score;
                best = window;
            }
        }
        return best;
    }

    /// <summary>
    /// A visible, enabled, ownerless <c>#32770</c>: the shape of a startup prompt
    /// or of a message box shown by a process that has no editor window yet.
    /// </summary>
    private static bool IsOwnerlessDialog(IntPtr window) =>
        NativeWindows.Exists(window)
        && NativeWindows.Visible(window)
        && NativeWindows.Enabled(window)
        && string.Equals(NativeWindows.ClassName(window), DialogClass, StringComparison.Ordinal)
        && NativeWindows.Owner(window) == IntPtr.Zero;

    /// <summary>Snapshot one candidate window, or null when it is not a blocking dialog.</summary>
    private static DialogSnapshot? Inspect(IntPtr window, IntPtr main)
    {
        string className = NativeWindows.ClassName(window);
        bool ownerlessDialog = IsOwnerlessDialog(window);

        if (!ownerlessDialog)
        {
            // An owned window is only modal while its owner is disabled; an
            // enabled owner means the user can still use the editor.
            if (main == IntPtr.Zero) return null;
            if (NativeWindows.Enabled(main)) return null;
            if (!OwnerChainReaches(window, main)) return null;
        }

        string title = NativeWindows.WindowTitle(window);
        (string message, List<DialogChoice> choices, bool hasProgressControl) = SnapshotChildren(window, title);

        // A progress window is work in progress, not a question: never report it,
        // even though it carries a Cancel button. Unity may reuse a dialog window
        // while switching a prompt into progress, so this check runs per scan.
        if (DialogRules.IsProgressDialog(hasProgressControl, choices.Select(choice => choice.Label))) return null;
        if (choices.Count == 0) return null;

        for (int index = 0; index < choices.Count; index++) choices[index].Id = DialogRules.ChoiceId(index);
        string fingerprint = DialogRules.Fingerprint(title, message, className, choices.Select(choice => choice.Label));
        return new DialogSnapshot
        {
            DialogId = DialogRules.DialogId(window.ToInt64(), fingerprint),
            Hwnd = window.ToInt64(),
            Title = title,
            Message = message,
            Choices = choices,
            // Every dialog reported here keeps the editor's main thread inside a
            // modal message loop, which is exactly why the editor cannot answer.
            Blocked = ownerlessDialog || (main != IntPtr.Zero && !NativeWindows.Enabled(main)),
        };
    }

    /// <summary>
    /// Read the dialog body and its buttons.
    ///
    /// Only <c>Static</c>/<c>Edit</c> children count as body text and only
    /// <c>Button</c> children count as choices, because a dialog can hold other
    /// standard controls (combos, list boxes) whose text is not a question. The
    /// title can also appear as a Static child — message boxes duplicate it — so
    /// it is removed from the body, and consecutive duplicates are collapsed.
    /// </summary>
    private static (string Message, List<DialogChoice> Choices, bool HasProgressControl) SnapshotChildren(IntPtr dialog, string title)
    {
        var parts = new List<string>();
        var choices = new List<DialogChoice>();
        bool hasProgressControl = false;

        foreach (IntPtr child in NativeWindows.ChildWindows(dialog))
        {
            string className = NativeWindows.ClassName(child);
            if (DialogRules.IsProgressControlClass(className))
            {
                if (NativeWindows.Visible(child)) hasProgressControl = true;
                continue;
            }

            string text = NativeWindows.ControlText(child);
            if (text.Length == 0) continue;

            if (string.Equals(className, ButtonClass, StringComparison.OrdinalIgnoreCase))
                choices.Add(new DialogChoice { Label = text, Hwnd = child.ToInt64() });
            else if (string.Equals(className, StaticClass, StringComparison.OrdinalIgnoreCase)
                || string.Equals(className, EditClass, StringComparison.OrdinalIgnoreCase))
                parts.Add(text);
        }

        parts.RemoveAll(part => string.Equals(part, title, StringComparison.Ordinal));
        var deduped = new List<string>();
        foreach (string part in parts)
        {
            if (deduped.Count > 0 && string.Equals(deduped[^1], part, StringComparison.Ordinal)) continue;
            deduped.Add(part);
        }
        return (string.Join("\n", deduped), choices, hasProgressControl);
    }

    /// <summary>Walk the owner chain upward; a modal dialog is owned by the window it blocks.</summary>
    private static bool OwnerChainReaches(IntPtr window, IntPtr target)
    {
        IntPtr current = window;
        for (int depth = 0; depth < 16; depth++)
        {
            IntPtr owner = NativeWindows.Owner(current);
            if (owner == IntPtr.Zero) return false;
            if (owner == target) return true;
            current = owner;
        }
        return false;
    }
}
