using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class UnitLauncher
{
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
    const uint STARTF_USESTDHANDLES = 0x100;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint INFINITE = 0xFFFFFFFF;
    const int STD_OUTPUT_HANDLE = -11;
    const int STD_ERROR_HANDLE = -12;
    const uint HANDLE_FLAG_INHERIT = 1;
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint FILE_SHARE_READ_WRITE = 3;
    const uint OPEN_EXISTING = 3;

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic;
        public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attrs, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int which);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    static void Check(bool ok, string what)
    {
        if (!ok) throw new InvalidOperationException(what + " failed, win32 error " + Marshal.GetLastWin32Error());
    }

    const int START_FAILED = 70001;

    // Usage: unit-launcher.exe <errorFile>
    // Gate protocol on stdin, one base64 (UTF-8) value per line: the command line, the working directory, then one
    // NAME=value line per environment variable, ended by an empty line. End of input before the gate is complete means
    // the runner died: nothing is started and the launcher exits 0. A failure to start the agent writes the reason to
    // <errorFile> and exits with START_FAILED.
    public static int Main(string[] args)
    {
        string errorFile = args.Length > 0 ? args[0] : null;
        string commandLine, cwd;
        var env = new System.Collections.Generic.List<string>();
        try
        {
            var reader = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII);
            string first = reader.ReadLine();
            string second = first == null ? null : reader.ReadLine();
            if (first == null || second == null) return 0;
            commandLine = Decode(first);
            cwd = Decode(second);
            for (;;)
            {
                string line = reader.ReadLine();
                if (line == null) return 0;
                if (line.Length == 0) break;
                env.Add(Decode(line));
            }
        }
        catch (IOException)
        {
            return 0;
        }
        // Windows programs cannot start (node aborts in its random-number setup) without SystemRoot. libuv copies it from
        // the parent into any environment that lacks it; the launcher does the same so an agent starts like one spawned
        // by node.
        bool hasSystemRoot = false;
        foreach (var pair in env)
            if (pair.StartsWith("SystemRoot=", StringComparison.OrdinalIgnoreCase)) hasSystemRoot = true;
        if (!hasSystemRoot)
        {
            string root = Environment.GetEnvironmentVariable("SystemRoot");
            if (!string.IsNullOrEmpty(root)) env.Add("SystemRoot=" + root);
        }
        try
        {
            return Run(commandLine, cwd, env.ToArray());
        }
        catch (Exception e)
        {
            if (errorFile != null) File.WriteAllText(errorFile, e.Message);
            return START_FAILED;
        }
    }

    static string Decode(string line)
    {
        return Encoding.UTF8.GetString(Convert.FromBase64String(line));
    }

    // Creates an unnamed kill-on-close job, joins it, starts the agent inside it with the launcher's own stdout/stderr
    // and a closed stdin, waits for it and returns its exit code. The only handle of the job lives in this process:
    // when the launcher ends, however it ends, everything still in the job is killed with it.
    static int Run(string commandLine, string cwd, string[] envPairs)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero, "CreateJobObject");
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");
        Check(AssignProcessToJobObject(job, GetCurrentProcess()), "AssignProcessToJobObject");

        IntPtr stdout = GetStdHandle(STD_OUTPUT_HANDLE);
        IntPtr stderr = GetStdHandle(STD_ERROR_HANDLE);
        var sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = true;
        IntPtr nul = CreateFile("NUL", GENERIC_READ, FILE_SHARE_READ_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
        Check(nul != new IntPtr(-1), "open NUL");
        IntPtr sink = nul;
        // A standard output handle the runner did not give (none, or invalid) is replaced by a NUL that can be written.
        if (stdout == IntPtr.Zero || stdout == new IntPtr(-1) || stderr == IntPtr.Zero || stderr == new IntPtr(-1))
        {
            sink = CreateFile("NUL", GENERIC_WRITE, FILE_SHARE_READ_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
            Check(sink != new IntPtr(-1), "open NUL for output");
        }
        if (stdout == IntPtr.Zero || stdout == new IntPtr(-1)) stdout = sink;
        else Check(SetHandleInformation(stdout, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit stdout");
        if (stderr == IntPtr.Zero || stderr == new IntPtr(-1)) stderr = sink;
        else Check(SetHandleInformation(stderr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit stderr");

        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = nul;
        si.hStdOutput = stdout;
        si.hStdError = stderr;

        var block = new StringBuilder();
        foreach (var pair in envPairs) { block.Append(pair); block.Append('\0'); }
        block.Append('\0');
        IntPtr env = Marshal.StringToHGlobalUni(block.ToString());

        PROCESS_INFORMATION pi;
        bool started = CreateProcess(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env, cwd, ref si, out pi);
        int error = Marshal.GetLastWin32Error();
        Marshal.FreeHGlobal(env);
        CloseHandle(nul);
        if (!started) throw new InvalidOperationException("CreateProcess failed, win32 error " + error);
        CloseHandle(pi.hThread);
        WaitForSingleObject(pi.hProcess, INFINITE);
        uint code;
        Check(GetExitCodeProcess(pi.hProcess, out code), "GetExitCodeProcess");
        CloseHandle(pi.hProcess);
        return unchecked((int)code);
    }
}
