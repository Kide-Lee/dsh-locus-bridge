using System.Runtime.InteropServices;
using System.Text;

namespace Locus.DesktopSidecar;

/// <summary>
/// The whole Win32 surface this sidecar uses. Deliberately P/Invoke only — no UI
/// Automation, no COM, and no window-class knowledge beyond the standard control
/// classes — because the sidecar has to keep working while Unity's managed main
/// thread sits inside a modal message loop, where the editor cannot answer for
/// itself.
///
/// Text reads go through <c>WM_GETTEXT</c> rather than <c>GetWindowTextW</c>:
/// GetWindowText only returns another process's caption for windows that have
/// one, and it never returns child-control text at all, while the system
/// marshals WM_GETTEXT/WM_GETTEXTLENGTH into the owning process. That is the
/// difference between reading a button label and reading an empty string.
/// </summary>
internal static class NativeWindows
{
    internal const uint WM_GETTEXT = 0x000D;
    internal const uint WM_GETTEXTLENGTH = 0x000E;
    internal const uint BM_CLICK = 0x00F5;
    internal const uint GW_OWNER = 4;

    private const int ClassNameCapacity = 256;

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    internal delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        internal int Left;
        internal int Top;
        internal int Right;
        internal int Bottom;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetClassNameRaw(IntPtr hwnd, StringBuilder buffer, int maxCount);

    [DllImport("user32.dll", EntryPoint = "GetWindowTextW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowTextRaw(IntPtr hwnd, StringBuilder buffer, int maxCount);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetWindowTextLength(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowEnabled(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint command);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);

    [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr SendMessageRaw(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr SendMessageText(IntPtr hwnd, uint message, IntPtr wParam, StringBuilder lParam);

    /// <summary>Post a message to a window in this or another process (used for <c>BM_CLICK</c>).</summary>
    internal static void SendMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam) =>
        SendMessageRaw(hwnd, message, wParam, lParam);

    /// <summary>Every visible top-level window owned by <paramref name="processId"/>.</summary>
    internal static List<IntPtr> TopLevelWindows(uint processId)
    {
        var windows = new List<IntPtr>();
        EnumWindows((hwnd, _) =>
        {
            if (ProcessId(hwnd) == processId && Exists(hwnd) && Visible(hwnd)) windows.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    /// <summary>Every child window of <paramref name="parent"/>, in the order Windows enumerates them.</summary>
    internal static List<IntPtr> ChildWindows(IntPtr parent)
    {
        var children = new List<IntPtr>();
        if (parent == IntPtr.Zero) return children;
        EnumChildWindows(parent, (hwnd, _) =>
        {
            children.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return children;
    }

    internal static uint ProcessId(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return 0;
        GetWindowThreadProcessId(hwnd, out uint processId);
        return processId;
    }

    internal static string ClassName(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return string.Empty;
        var buffer = new StringBuilder(ClassNameCapacity);
        int copied = GetClassNameRaw(hwnd, buffer, buffer.Capacity);
        if (copied <= 0) return string.Empty;
        return buffer.ToString(0, Math.Min(copied, buffer.Length)).Trim();
    }

    internal static bool Exists(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindow(hwnd);

    internal static bool Visible(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindowVisible(hwnd);

    internal static bool Enabled(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindowEnabled(hwnd);

    internal static IntPtr Owner(IntPtr hwnd) => hwnd == IntPtr.Zero ? IntPtr.Zero : GetWindow(hwnd, GW_OWNER);

    internal static (long Width, long Height) Size(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !GetWindowRect(hwnd, out Rect rect)) return (0, 0);
        return (Math.Max(0, rect.Right - rect.Left), Math.Max(0, rect.Bottom - rect.Top));
    }

    /// <summary>
    /// Window caption. The cheap same-process read comes first because a
    /// titled window is answered by the window manager; an untitled window (a
    /// message box has no title bar) answers WM_GETTEXT instead, and that is the
    /// one that works across processes.
    /// </summary>
    internal static string WindowTitle(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return string.Empty;
        int length = Math.Max(0, GetWindowTextLength(hwnd));
        if (length > 0)
        {
            var buffer = new StringBuilder(length + 1);
            int copied = GetWindowTextRaw(hwnd, buffer, buffer.Capacity);
            if (copied > 0) return buffer.ToString(0, Math.Min(copied, buffer.Length)).Trim();
        }
        return ControlText(hwnd);
    }

    /// <summary>
    /// Control text through WM_GETTEXT/WM_GETTEXTLENGTH. Both messages are
    /// marshalled by the system into the owning process, which is the only way to
    /// read a button label or a Static body out of Unity's process.
    /// </summary>
    internal static string ControlText(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return string.Empty;
        long length = SendMessageRaw(hwnd, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero).ToInt64();
        if (length <= 0 || length > 0x100000) return string.Empty;
        var buffer = new StringBuilder((int)length + 2);
        long copied = SendMessageText(hwnd, WM_GETTEXT, buffer.Capacity, buffer).ToInt64();
        if (copied <= 0) return string.Empty;
        return buffer.ToString(0, (int)Math.Min(copied, buffer.Length)).Trim();
    }
}
