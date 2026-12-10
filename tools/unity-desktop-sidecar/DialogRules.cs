using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Locus.DesktopSidecar;

/// <summary>
/// Platform-neutral rules ported from upstream Locus
/// (<c>Locus/src-tauri/src/unity_bridge/dialog.rs</c>): which control class is
/// structural evidence of running work, when a progress window must not be
/// offered as a decision, how a button label is compared, and how a dialog gets
/// an id that survives a re-enumeration in another process.
///
/// Deliberately free of Win32 calls so <c>--selftest</c> exercises it on any host.
/// </summary>
internal static class DialogRules
{
    /// <summary>Native progress bar class; its presence is evidence of running work.</summary>
    internal const string NativeProgressControlClass = "msctls_progress32";

    /// <summary>
    /// The only button labels a progress window may carry without being a
    /// decision. Mirrors upstream's list: such a window is interruptible, not a
    /// question, so it must never be reported as a blocking dialog.
    /// </summary>
    private static readonly string[] ProgressButtonLabels = { "cancel", "skip transcoding" };

    internal static bool IsProgressControlClass(string className) =>
        string.Equals(className, NativeProgressControlClass, StringComparison.OrdinalIgnoreCase);

    /// <summary>Buttons carry accelerator markers (<c>&amp;Cancel</c>); identity is the label without them.</summary>
    internal static string NormalizeButtonLabel(string label) => label.Replace("&", string.Empty).Trim();

    /// <summary>
    /// A progress control is structural evidence of running work, and its
    /// optional interrupt buttons are not a request for a decision. Titles alone
    /// are never evidence.
    ///
    /// An empty label set counts as a progress dialog, exactly like upstream's
    /// <c>labels.all(…)</c> over an empty iterator: a progress window with no
    /// buttons at all is still not a question.
    /// </summary>
    internal static bool IsProgressDialog(bool hasProgressControl, IEnumerable<string> labels)
    {
        if (!hasProgressControl) return false;
        foreach (string label in labels)
        {
            string normalized = NormalizeButtonLabel(label).ToLowerInvariant();
            if (!ProgressButtonLabels.Contains(normalized)) return false;
        }
        return true;
    }

    /// <summary>
    /// Content fingerprint: title, message, window class, and every button label,
    /// NUL-separated so that ("ab","c") and ("a","bc") differ. It is what makes
    /// "the same dialog" mean the same thing across two sidecar processes.
    /// </summary>
    internal static string Fingerprint(string title, string message, string className, IEnumerable<string> labels)
    {
        using IncrementalHash hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (string part in new[] { title, message, className })
        {
            hash.AppendData(Encoding.UTF8.GetBytes(part));
            hash.AppendData(new byte[] { 0 });
        }
        foreach (string label in labels)
        {
            hash.AppendData(Encoding.UTF8.GetBytes(label));
            hash.AppendData(new byte[] { 0 });
        }
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }

    /// <summary>
    /// <c>dialog-&lt;hwnd hex&gt;-&lt;fingerprint prefix&gt;</c>. The handle makes
    /// "this exact window" checkable; the fingerprint makes a dialog whose text
    /// changed a *different* dialog, so a stale click cannot land on a new
    /// question that happens to reuse the same window.
    /// </summary>
    internal static string DialogId(long hwnd, string fingerprint)
    {
        string prefix = fingerprint.Length >= 12 ? fingerprint[..12] : fingerprint.PadRight(12, '0');
        return $"dialog-{hwnd:x}-{prefix}";
    }

    /// <summary>Recover the window handle from a dialog id, for "why did it vanish" messages.</summary>
    internal static bool TryParseDialogHwnd(string? dialogId, out long hwnd)
    {
        hwnd = 0;
        const string prefix = "dialog-";
        if (string.IsNullOrEmpty(dialogId) || !dialogId.StartsWith(prefix, StringComparison.Ordinal)) return false;
        string rest = dialogId[prefix.Length..];
        int dash = rest.IndexOf('-');
        string handlePart = dash < 0 ? rest : rest[..dash];
        return long.TryParse(handlePart, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out hwnd);
    }

    /// <summary>Choice ids are positional, matching upstream's <c>choice-0</c>, <c>choice-1</c>, …</summary>
    internal static string ChoiceId(int index) => $"choice-{index}";
}
