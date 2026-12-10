using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Locus.DesktopSidecar;

/// <summary>
/// Out-of-process domain-reload phase probe, ported from upstream
/// <c>unity_bridge/state_probe.rs</c> (tier T1).
///
/// The managed pipe dies during a domain reload, which is exactly when the phase
/// matters. This reads the editor's main-thread instruction pointer from outside
/// the process, resolves the containing module's PDB symbol, and maps a
/// <c>MonoManager::*</c> function to the reload sub-phase upstream reports.
///
/// Honest degradation: without the editor's PDB next to its executable (or in
/// the folders upstream searches) the symbol cannot be resolved. In that case the
/// answer is <c>in_engine</c>/<c>unknown</c> plus a note — never a guessed phase.
/// </summary>
internal static class ReloadPhase
{
    internal sealed record Outcome(
        bool Supported,
        string Phase,
        string? Symbol,
        string? Module,
        ulong Rip,
        uint ThreadId,
        string? Note);

    private const uint ProcessVmRead = 0x0010;
    private const uint ProcessQueryInformation = 0x0400;
    private const uint ThreadSuspendResume = 0x0002;
    private const uint ThreadGetContext = 0x0008;
    private const uint ThreadQueryInformation = 0x0040;
    private const uint ContextControl = 0x00100001;
    private const uint ContextInteger = 0x00100002;
    private const uint ContextFloatingPoint = 0x00100004;
    private const uint ContextFull = ContextControl | ContextInteger | ContextFloatingPoint;
    private const uint ListModulesAll = 0x0003;
    private const uint SymoptUndname = 0x0002;
    private const uint SymoptDeferredLoads = 0x0004;
    private const uint SymoptLoadLines = 0x0010;
    private const uint SymoptFailCriticalErrors = 0x0200;

    /// <summary>Upstream `RELOAD_SYMBOLS`, same names and phases.</summary>
    private static readonly (string Name, string Phase)[] ReloadSymbols =
    {
        ("MonoManagerProfiling::MonoUnityDomainUnload", "unloading"),
        ("MonoManagerProfiling::UnloadDomain", "unloading"),
        ("MonoManager::CreateAndSetChildDomain", "creating_domain"),
        ("MonoManager::LoadAllAssembliesAndSetupDomain", "loading_assemblies"),
        ("MonoManager::LoadAssemblies", "loading_assemblies"),
        ("MonoManager::SetupLoadedEditorAssemblies", "loading_assemblies"),
        ("MonoManager::FinalizeReload", "finalizing"),
        ("MonoManager::RebuildCommonMonoClasses", "finalizing"),
        ("MonoManager::BeginReloadAssembly", "reloading"),
        ("MonoManager::ReloadAssembly", "reloading"),
    };

    internal static Outcome Probe(uint pid, uint? mainThreadId)
    {
        if (!OperatingSystem.IsWindows())
        {
            return new Outcome(false, "unknown", null, null, 0, 0, "unsupported_platform");
        }

        IntPtr process = IntPtr.Zero;
        IntPtr thread = IntPtr.Zero;
        bool suspended = false;
        string? note = null;
        try
        {
            process = OpenProcess(ProcessVmRead | ProcessQueryInformation, false, pid);
            if (process == IntPtr.Zero)
            {
                return new Outcome(true, "unknown", null, null, 0, 0,
                    $"OpenProcess failed (Win32 error {Marshal.GetLastWin32Error()}); the editor may run elevated.");
            }

            uint threadId = mainThreadId is > 0 ? mainThreadId.Value : FindMainThread(pid);
            if (threadId == 0)
            {
                return new Outcome(true, "unknown", null, null, 0, 0, "the main thread id could not be resolved");
            }

            thread = OpenThread(ThreadSuspendResume | ThreadGetContext | ThreadQueryInformation, false, threadId);
            if (thread == IntPtr.Zero)
            {
                return new Outcome(true, "unknown", null, null, 0, threadId,
                    $"OpenThread failed (Win32 error {Marshal.GetLastWin32Error()}).");
            }

            uint previous = SuspendThread(thread);
            if (previous == 0xFFFFFFFF)
            {
                return new Outcome(true, "unknown", null, null, 0, threadId,
                    $"SuspendThread failed (Win32 error {Marshal.GetLastWin32Error()}).");
            }
            suspended = true;

            if (!TryReadInstructionPointer(thread, out ulong rip))
            {
                return new Outcome(true, "unknown", null, null, 0, threadId,
                    $"GetThreadContext failed (Win32 error {Marshal.GetLastWin32Error()}).");
            }

            (string? moduleName, ulong moduleBase, ulong moduleSize, string? modulePath) = DescribeModule(process, rip);
            if (moduleName is null)
            {
                return new Outcome(true, "not_reloading", null, null, rip, threadId,
                    "the instruction pointer is outside every loaded module");
            }

            string? symbol = ResolveSymbol(process, rip, modulePath, moduleBase, moduleSize, out string? symbolNote);
            if (symbol is null)
            {
                note = symbolNote ?? "the module's PDB was not found next to the executable, so no symbol name is available";
                return new Outcome(true, "in_engine", null, moduleName, rip, threadId, note);
            }

            string phase = "not_reloading";
            foreach ((string name, string candidate) in ReloadSymbols)
            {
                if (string.Equals(symbol, name, StringComparison.Ordinal))
                {
                    phase = candidate;
                    break;
                }
            }
            return new Outcome(true, phase, symbol, moduleName, rip, threadId, note);
        }
        catch (Exception exception)
        {
            return new Outcome(true, "unknown", null, null, 0, 0, $"reload phase probe failed: {exception.Message}");
        }
        finally
        {
            if (suspended && thread != IntPtr.Zero) ResumeThread(thread);
            if (thread != IntPtr.Zero) CloseHandle(thread);
            if (process != IntPtr.Zero) CloseHandle(process);
        }
    }

    /// <summary>
    /// The editor main thread is the oldest thread of the process. Toolhelp is
    /// used instead of <see cref="Process.Threads"/> because that property needs
    /// access the sidecar may not have, while Toolhelp works for any process the
    /// current user can open.
    /// </summary>
    private static uint FindMainThread(uint pid)
    {
        IntPtr snapshot = CreateToolhelp32Snapshot(0x00000004 /* TH32CS_SNAPTHREAD */, 0);
        if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return 0;
        try
        {
            var entry = new ThreadEntry { Size = (uint)Marshal.SizeOf<ThreadEntry>() };
            uint best = 0;
            if (!Thread32First(snapshot, ref entry)) return 0;
            do
            {
                if (entry.OwnerProcessId != pid) continue;
                if (best == 0 || entry.ThreadId < best) best = entry.ThreadId;
            } while (Thread32Next(snapshot, ref entry));
            return best;
        }
        finally
        {
            CloseHandle(snapshot);
        }
    }

    private static bool TryReadInstructionPointer(IntPtr thread, out ulong rip)
    {
        rip = 0;
        int size = Marshal.SizeOf<Context>();
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            var seed = new Context { ContextFlags = ContextFull };
            Marshal.StructureToPtr(seed, buffer, false);
            if (!GetThreadContext(thread, buffer)) return false;
            Context context = Marshal.PtrToStructure<Context>(buffer);
            rip = context.Rip;
            return rip != 0;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>Module containing `address`, with the name and on-disk path.</summary>
    private static (string? Name, ulong Base, ulong Size, string? Path) DescribeModule(IntPtr process, ulong address)
    {
        var modules = new IntPtr[1024];
        if (!EnumProcessModulesEx(process, modules, (uint)(modules.Length * IntPtr.Size), out uint needed, ListModulesAll))
        {
            return (null, 0, 0, null);
        }
        int count = (int)(needed / (uint)IntPtr.Size);
        for (int index = 0; index < count && index < modules.Length; index += 1)
        {
            var info = new ModuleInfo { Size = (uint)Marshal.SizeOf<ModuleInfo>() };
            if (!GetModuleInformation(process, modules[index], ref info, info.Size)) continue;
            ulong start = (ulong)info.BaseOfDll.ToInt64();
            ulong end = start + (ulong)info.SizeOfImage;
            if (address < start || address >= end) continue;
            var name = new StringBuilder(260);
            uint nameLength = GetModuleBaseNameW(process, modules[index], name, (uint)name.Capacity);
            var path = new StringBuilder(1024);
            uint pathLength = GetModuleFileNameExW(process, modules[index], path, (uint)path.Capacity);
            return (
                nameLength > 0 ? name.ToString() : null,
                start,
                (ulong)info.SizeOfImage,
                pathLength > 0 ? path.ToString() : null);
        }
        return (null, 0, 0, null);
    }

    /// <summary>
    /// Resolve `address` through dbghelp. The search path mirrors what upstream
    /// probes: next to the executable, its Editor/Data folders, and the module's
    /// own directory (where the shipped PDB lives).
    /// </summary>
    private static string? ResolveSymbol(
        IntPtr process,
        ulong address,
        string? modulePath,
        ulong moduleBase,
        ulong moduleSize,
        out string? note)
    {
        note = null;
        var search = new List<string>();
        string? directory = null;
        if (!string.IsNullOrEmpty(modulePath))
        {
            directory = Path.GetDirectoryName(modulePath);
        }
        if (!string.IsNullOrEmpty(directory))
        {
            search.Add(directory!);
            search.Add(Path.Combine(directory!, "Editor", "Data"));
            search.Add(Path.Combine(directory!, "Data"));
        }
        string searchPath = string.Join(";", search.Distinct());
        if (!SymInitializeW(process, searchPath, false))
        {
            note = $"SymInitialize failed (Win32 error {Marshal.GetLastWin32Error()})";
            return null;
        }

        try
        {
            SymSetOptions(SymoptUndname | SymoptDeferredLoads | SymoptLoadLines | SymoptFailCriticalErrors);
            if (!string.IsNullOrEmpty(modulePath))
            {
                SymLoadModuleExW(process, IntPtr.Zero, modulePath, null, moduleBase, (uint)moduleSize, IntPtr.Zero, 0);
            }

            const int nameCapacity = 512;
            int symbolSize = Marshal.SizeOf<SymbolInfo>() + nameCapacity * 2;
            IntPtr buffer = Marshal.AllocHGlobal(symbolSize);
            try
            {
                // Zero the whole record: dbghelp writes a variable-length name and
                // reads SizeOfStruct before anything else.
                for (int offset = 0; offset < symbolSize; offset += 8) Marshal.WriteInt64(buffer, offset, 0);
                var header = new SymbolInfo { SizeOfStruct = (uint)Marshal.SizeOf<SymbolInfo>(), MaxNameLen = nameCapacity };
                Marshal.StructureToPtr(header, buffer, false);
                if (!SymFromAddrW(process, address, out ulong displacement, buffer))
                {
                    note = $"no symbol for 0x{address:x} (Win32 error {Marshal.GetLastWin32Error()}); " +
                        "the Unity PDB was not found next to the editor executable";
                    return null;
                }
                SymbolInfo resolved = Marshal.PtrToStructure<SymbolInfo>(buffer);
                int nameOffset = Marshal.OffsetOf<SymbolInfo>(nameof(SymbolInfo.Name)).ToInt32();
                string? name = Marshal.PtrToStringUni(buffer + nameOffset, (int)Math.Max(0, Math.Min(resolved.NameLen, nameCapacity - 1)));
                _ = displacement;
                return string.IsNullOrEmpty(name) ? null : name;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        finally
        {
            SymCleanup(process);
        }
    }

    // ── Win32 / dbghelp ────────────────────────────────────────────────────

    [StructLayout(LayoutKind.Sequential)]
    private struct M128A
    {
        public ulong Low;
        public long High;
    }

    /// <summary>x64 CONTEXT, field order exactly as WinNT.h declares it.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct Context
    {
        public ulong P1Home, P2Home, P3Home, P4Home, P5Home, P6Home;
        public uint ContextFlags;
        public uint MxCsr;
        public ushort SegCs, SegDs, SegEs, SegFs, SegGs, SegSs;
        public uint EFlags;
        public ulong Dr0, Dr1, Dr2, Dr3, Dr6, Dr7;
        public ulong Rax, Rcx, Rdx, Rbx, Rsp, Rbp, Rsi, Rdi;
        public ulong R8, R9, R10, R11, R12, R13, R14, R15, Rip;
        public M128A Header0, Header1;
        public M128A Legacy0, Legacy1, Legacy2, Legacy3, Legacy4, Legacy5, Legacy6, Legacy7;
        public M128A Xmm0, Xmm1, Xmm2, Xmm3, Xmm4, Xmm5, Xmm6, Xmm7;
        public M128A Xmm8, Xmm9, Xmm10, Xmm11, Xmm12, Xmm13, Xmm14, Xmm15;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SymbolInfo
    {
        public uint SizeOfStruct;
        public uint TypeIndex;
        public ulong Reserved0;
        public ulong Reserved1;
        public uint Index;
        public uint Size;
        public ulong ModBase;
        public uint Flags;
        public ulong Value;
        public ulong Address;
        public uint Register;
        public uint Scope;
        public uint Tag;
        public uint NameLen;
        public uint MaxNameLen;
        public char Name;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ModuleInfo
    {
        public IntPtr BaseOfDll;
        public uint SizeOfImage;
        public IntPtr EntryPoint;
        public uint Size;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ThreadEntry
    {
        public uint Size;
        public uint Usage;
        public uint ThreadId;
        public uint OwnerProcessId;
        public int BasePriority;
        public int DeltaPriority;
        public uint Flags;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenThread(uint access, bool inherit, uint threadId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SuspendThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetThreadContext(IntPtr thread, IntPtr context);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Thread32First(IntPtr snapshot, ref ThreadEntry entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Thread32Next(IntPtr snapshot, ref ThreadEntry entry);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcessModulesEx(IntPtr process, [Out] IntPtr[] modules, uint size, out uint needed, uint filter);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool GetModuleInformation(IntPtr process, IntPtr module, ref ModuleInfo info, uint size);

    [DllImport("psapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetModuleBaseNameW(IntPtr process, IntPtr module, StringBuilder name, uint size);

    [DllImport("psapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetModuleFileNameExW(IntPtr process, IntPtr module, StringBuilder name, uint size);

    [DllImport("dbghelp.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SymInitializeW(IntPtr process, string? searchPath, bool invadeProcess);

    [DllImport("dbghelp.dll", SetLastError = true)]
    private static extern uint SymSetOptions(uint options);

    [DllImport("dbghelp.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern ulong SymLoadModuleExW(
        IntPtr process,
        IntPtr fileHandle,
        string? imageName,
        string? moduleName,
        ulong baseOfDll,
        uint dllSize,
        IntPtr data,
        uint flags);

    [DllImport("dbghelp.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SymFromAddrW(IntPtr process, ulong address, out ulong displacement, IntPtr symbol);

    [DllImport("dbghelp.dll", SetLastError = true)]
    private static extern bool SymCleanup(IntPtr process);
}
