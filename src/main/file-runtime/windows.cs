// Built once for Windows x64. ACL setup and launches use the same pinned executable.
// Each pass gets a disposable LPAC profile and no network capabilities.
using System;
using System.IO;
using System.ComponentModel;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Text;

class WindowsLauncher {
    [DllImport("kernelbase.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool DeriveCapabilitySidsFromName(string name, out IntPtr groups, out int ng, out IntPtr caps, out int nc);
    const string Kernel = "kernel32.dll";
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name,string display,string desc,IntPtr caps,int count,out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    static volatile bool cancelled;
    static IntPtr job;
    static ProcessInfo child;
    [DllImport(Kernel)] static extern bool TerminateJobObject(IntPtr job, int code);
    [DllImport(Kernel)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr info,int size,IntPtr ret);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string s, int rev, out IntPtr descriptor, IntPtr size);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool SetFileSecurity(string path, int flags, IntPtr descriptor);
    [DllImport(Kernel, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr security, IntPtr name);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr bytes, IntPtr prev, IntPtr size);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr p, IntPtr t, bool inherit, uint flags, string env, string cwd, IntPtr startup, out ProcessInfo info);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport(Kernel)] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
    [DllImport(Kernel)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(Kernel)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }

    static void Require(bool success) {
        if (!success) throw new Win32Exception();
    }

    // Native buffers live until this single-use supervisor exits.
    static IntPtr BufferOf(int bytes) {
        var ptr = Marshal.AllocHGlobal(bytes);
        Marshal.Copy(new byte[bytes], 0, ptr, bytes);
        return ptr;
    }

    static void Attribute(IntPtr list, int key, long data, int size) {
        var value = BufferOf(Math.Max(size, 8));
        Marshal.WriteInt64(value, data);
        Require(UpdateProcThreadAttribute(list, 0, (IntPtr)key, value, (IntPtr)size, IntPtr.Zero, IntPtr.Zero));
    }

    static void Grant(string path, SecurityIdentifier sid, bool directory, bool write) {
        var rights = directory ? FileSystemRights.ReadAndExecute : FileSystemRights.Read;
        if (write) {
            IntPtr label;
            Require(ConvertStringSecurityDescriptorToSecurityDescriptor("S:(ML;;NW;;;LW)", 1, out label, IntPtr.Zero));
            Require(SetFileSecurity(path, 16, label)); // LABEL_SECURITY_INFORMATION
            rights |= directory ? FileSystemRights.WriteData : FileSystemRights.Write;
        }
        FileSystemSecurity acl = directory ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
        var inherit = directory ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, inherit, PropagationFlags.None, AccessControlType.Allow));
        if (directory && write)
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.Modify, InheritanceFlags.ObjectInherit, PropagationFlags.InheritOnly, AccessControlType.Allow));
        if (directory) Directory.SetAccessControl(path, (DirectorySecurity)acl);
        else File.SetAccessControl(path, (FileSecurity)acl);
    }

    static string stage = "acl";
    static void RequirePrivate(bool valid) {
        if (!valid) throw new UnauthorizedAccessException();
    }

    static void PrivateDirectory(string path, bool initialize, string packs) {
        var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User;
        RequirePrivate((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0);
        var owner = Directory.GetAccessControl(path).GetOwner(typeof(SecurityIdentifier));
        // Elevated processes may create directories initially owned by Administrators.
        RequirePrivate(owner.Equals(sid) || (initialize && owner.Equals(identity.Owner) &&
            identity.Owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)));
        const InheritanceFlags inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        if (initialize) {
            RequirePrivate(Directory.GetFileSystemEntries(path).Length == 0);
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            if (!owner.Equals(sid)) acl.SetOwner(sid);
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, inherit,
                PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(path, acl);
            RequirePrivate(Directory.GetFileSystemEntries(path).Length == 0);
        }
        var actual = Directory.GetAccessControl(path);
        var rules = actual.GetAccessRules(true, true, typeof(SecurityIdentifier));
        RequirePrivate(actual.GetOwner(typeof(SecurityIdentifier)).Equals(sid) &&
            actual.AreAccessRulesProtected && rules.Count == 1);
        var rule = (FileSystemAccessRule)rules[0];
        RequirePrivate(rule.IdentityReference.Equals(sid) && rule.AccessControlType == AccessControlType.Allow &&
            rule.FileSystemRights == FileSystemRights.FullControl && rule.InheritanceFlags == inherit &&
            rule.PropagationFlags == PropagationFlags.None);
        if (packs.Length == 0) return;
        RequirePrivate(initialize && (packs == "B" || packs == "BC"));
        var reader = new SecurityIdentifier(Environment.GetEnvironmentVariable("CMB_RUNTIME_SID"));
        foreach (char pack in packs) {
            var childDir = Directory.CreateDirectory(Path.Combine(path, pack.ToString()));
            RequirePrivate((childDir.Attributes & FileAttributes.ReparsePoint) == 0);
            Grant(childDir.FullName, reader, true, false);
        }
    }

    static int Run(string[] args, IntPtr package, string profile) {
        Require(IntPtr.Size == 8);
        string dir = args[0], python = args[1], root = args[2], extra = args[3], mode = args[4];

        stage = "grant";
        var sid = new SecurityIdentifier(package);
        string reader = Environment.GetEnvironmentVariable("CMB_RUNTIME_SID");
        bool sealedTree = !String.IsNullOrEmpty(reader);
        if (!sealedTree) {
            Grant(root, sid, true, false);
            if (extra != "-") Grant(extra, sid, true, false);
        }
        Grant(Path.Combine(dir, "launcher.py"), sid, false, false);
        Grant(Path.Combine(dir, "job"), sid, false, false);
        for (int i = 5; i < args.Length; i++)
            Grant(Path.Combine(dir, args[i]), sid, false, mode == "run" && !args[i].StartsWith("in"));
        var scratch = Path.Combine(dir, mode);
        // Windows derives TEMP from LOCALAPPDATA and the AppContainer name.
        var temp = Directory.CreateDirectory(Path.Combine(scratch, "Packages", profile, "AC", "Temp"));
        Grant(temp.FullName, sid, true, true);

        stage = "job";
        job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        Require(job != IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64): user CPU, one process,
        // 1 GiB committed memory, kill on last handle close.
        var limits = BufferOf(144);
        bool check = mode == "check";
        Marshal.WriteInt64(limits, (check ? 45L : 240L) * 10000000);
        Marshal.WriteInt32(limits, 16, 0x2000 | 0x100 | 8 | 2);
        Marshal.WriteInt32(limits, 40, 1);
        Marshal.WriteInt64(limits, 112, 1L << 30);
        Require(SetInformationJobObject(job, 9, limits, 144));
        var ui = BufferOf(4);
        Marshal.WriteInt32(ui, 255);
        Require(SetInformationJobObject(job, 4, ui, 4));


        // STARTUPINFOEXW. Attach job at creation, including on supervisor death.
        var length = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 4, 0, ref length);
        var list = BufferOf(length.ToInt32());
        Require(InitializeProcThreadAttributeList(list, 4, 0, ref length));
        // Windows DLL initialization under LPAC requires registryRead.
        // The optional second capability is unique to the read-only interpreter tree.
        IntPtr groups, caps; int ng, nc;
        Require(DeriveCapabilitySidsFromName("registryRead",out groups,out ng,out caps,out nc) && nc > 0);
        var attr = BufferOf(sealedTree ? 32 : 16);
        Marshal.WriteIntPtr(attr,Marshal.ReadIntPtr(caps));
        Marshal.WriteInt32(attr,8,4);
        if (sealedTree) {
            var tree = new SecurityIdentifier(reader);
            Require(tree.Value.StartsWith("S-1-15-3-1024-", StringComparison.Ordinal));
            byte[] bytes = new byte[tree.BinaryLength];
            tree.GetBinaryForm(bytes, 0);
            var data = BufferOf(bytes.Length);
            Marshal.Copy(bytes,0,data,bytes.Length);
            Marshal.WriteIntPtr(attr,16,data);
            Marshal.WriteInt32(attr,24,4);
        }
        var sec = BufferOf(24);
        Marshal.WriteIntPtr(sec,package);
        Marshal.WriteIntPtr(sec,8,attr);
        Marshal.WriteInt32(sec,16,sealedTree ? 2 : 1);
        Require(UpdateProcThreadAttribute(list,0,(IntPtr)0x20009,sec,(IntPtr)24,IntPtr.Zero,IntPtr.Zero)); // SECURITY_CAPABILITIES
        Attribute(list, 0x2000f, 1, 4); // opt out of ALL APPLICATION PACKAGES
        Attribute(list, 0x2000d, job.ToInt64(), 8); // JOB_LIST
        Attribute(list, 0x2000e, 1, 4); // CHILD_PROCESS_RESTRICTED
        var startup = BufferOf(112);
        Marshal.WriteInt32(startup, 112);

        Marshal.WriteIntPtr(startup, 104, list);

        var cmd = new StringBuilder("\"" + python + "\" -I -B -S -X utf8 \"" + Path.Combine(dir, "launcher.py") +
            "\" " + mode + " \"" + dir + "\" \"" + root + "\" \"" + extra + "\"");
        var env = "LOCALAPPDATA=" + scratch + "\0USERPROFILE=" + scratch + "\0APPDATA=" + scratch + "\0MKL_NUM_THREADS=1\0OMP_NUM_THREADS=1\0OPENBLAS_NUM_THREADS=1\0SystemRoot=" +
            Environment.GetEnvironmentVariable("SystemRoot") + "\0TEMP=" + scratch + "\0TMP=" + scratch + "\0\0";
        if (cancelled) return 70;
        // EXTENDED_STARTUPINFO_PRESENT | UNICODE_ENVIRONMENT | DETACHED_PROCESS | SUSPENDED
        stage = "python";
        Require(CreateProcess(python, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x0008040c, env, root, startup, out child));
        bool attached;
        Require(IsProcessInJob(child.process, job, out attached) && attached);
        Require(ResumeThread(child.thread) == 1);
        stage = "monitor";
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var stats = BufferOf(96);
        while (true) {
            uint status = WaitForSingleObject(child.process, 50);
            Require(status == 258 || status == 0);
            if (cancelled) return 70;
            // JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION.WriteTransferCount
            Require(QueryInformationJobObject(job,8,stats,96,IntPtr.Zero));
            if (timer.ElapsedMilliseconds > (check ? 60000 : 300000)) return 75;
            if (Marshal.ReadInt64(stats,80) > (384L << 20)) return 76;
            if (status == 0) break;
        }
        int code;
        Require(GetExitCodeProcess(child.process, out code));
        for (int i=5; i<args.Length; i++)
            Require((File.GetAttributes(Path.Combine(dir,args[i])) & FileAttributes.ReparsePoint) == 0);
        return code;
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 4 && args[0] == "--acl") {
                PrivateDirectory(args[1], args[2] == "init", args[3]);
                return 0;
            }
            stage = "profile";
            // The parent holds the only writer. Its death closes the pipe.
            var monitor = new System.Threading.Thread(() => { try { Console.OpenStandardInput().ReadByte(); } catch (IOException) {} cancelled = true; });
            monitor.IsBackground = true;
            monitor.Start();
            IntPtr package;
            var profile = "cmb." + Guid.NewGuid().ToString("N");
            Marshal.ThrowExceptionForHR(CreateAppContainerProfile(profile,profile,profile,IntPtr.Zero,0,out package));
            try {
                return Run(args,package,profile);
            } finally {
                if (child.process != IntPtr.Zero) {
                    TerminateJobObject(job,70);
                    WaitForSingleObject(child.process,3000);
                }
                int hr = DeleteAppContainerProfile(profile);
                if (hr < 0) {
                    stage = "cleanup";
                    Marshal.ThrowExceptionForHR(hr);
                }
            }
        } catch (Exception error) {
            var native = error as Win32Exception;
            int code = native == null ? Marshal.GetHRForException(error) : native.NativeErrorCode;
            Console.Error.Write(stage + ":" + code.ToString("X8"));
            return 70;
        }
    }
}
