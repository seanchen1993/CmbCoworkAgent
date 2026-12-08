import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const FILE_ATTRIBUTE_ENCRYPTED = 0x4000
const unsupportedAttributes = FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_ENCRYPTED

export function unsupportedStorageAttribute(attributes: number): string | undefined {
  if (attributes & FILE_ATTRIBUTE_ENCRYPTED) return "EFS 加密"
  if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) return "Windows 重解析点"
  return undefined
}

// Windows PowerShell 5.1's Get-Item -Stream does not inspect directories. Enumerate
// NTFS streams on both kinds of entry, including with long and non-ASCII paths.
const inspectProgram = String.raw`
[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling',$false)
[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths',$false)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class StorageInspection {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StreamInfo {
    public long size;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 296)] public string name;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindFirstStreamW(string path, int level, out StreamInfo stream, int flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool FindNextStreamW(IntPtr handle, out StreamInfo stream);
  [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr handle);
  [StructLayout(LayoutKind.Sequential)]
  struct FileInfo {
    public uint attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME created, accessed, modified;
    public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, out FileInfo info);

  static bool HasStreams(string path) {
    StreamInfo stream;
    IntPtr handle = FindFirstStreamW(path, 0, out stream, 0);
    if (handle == new IntPtr(-1)) {
      int error = Marshal.GetLastWin32Error();
      if (error == 38) return false; // ERROR_HANDLE_EOF on directories without streams
      throw new Win32Exception(error);
    }
    try {
      do {
        if (stream.name != "::$DATA") return true;
      } while (FindNextStreamW(handle, out stream));
      int error = Marshal.GetLastWin32Error();
      if (error != 38) throw new Win32Exception(error);
      return false;
    } finally { FindClose(handle); }
  }

  static string Encode(string value) {
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
  }
  static string Inspect(string root, bool tree) {
    string trace = Environment.GetEnvironmentVariable("CMB_STORAGE_EXCLUDED_TRACE");
    var readOnly = new List<string>();
    var pending = new Stack<string>();
    pending.Push(root);
    while (pending.Count > 0) {
      string path = pending.Pop();
      var flags = File.GetAttributes(path);
      if (((int)flags & ${unsupportedAttributes}) != 0)
        return "A" + (int)flags + ":" + Encode(path.Substring(4));
      if (HasStreams(path)) return "S" + Encode(path.Substring(4));
      if (tree && (flags & (FileAttributes.Directory | FileAttributes.ReadOnly)) == FileAttributes.ReadOnly)
        readOnly.Add(Encode(path.Substring(root.Length + 1)));
      if (!tree || (flags & FileAttributes.Directory) == 0) continue;
      foreach (string entry in Directory.EnumerateFileSystemEntries(path)) {
        if (path == root) {
          string name = Path.GetFileName(entry);
          if (name.Equals("browser-native-host", StringComparison.OrdinalIgnoreCase) ||
              name.Equals(".cmb-storage-desktop-lease.sqlite", StringComparison.OrdinalIgnoreCase) ||
              name.Equals(".cmb-storage-desktop-lease.sqlite-shm", StringComparison.OrdinalIgnoreCase) ||
              name.Equals(".cmb-storage-desktop-lease.sqlite-wal", StringComparison.OrdinalIgnoreCase) ||
              name.Equals(".cmb-storage-desktop-lease.sqlite-journal", StringComparison.OrdinalIgnoreCase))
            continue;
        }
        if (entry.Substring(4).Equals(trace, StringComparison.OrdinalIgnoreCase)) continue;
        pending.Push(entry);
      }
    }
    return tree ? "L" + String.Join(",", readOnly) : "0";
  }
  public static void Run() {
    var held = new List<FileStream>();
    var releasing = new List<FileStream>();
    string line;
    try {
      while ((line = Console.ReadLine()) != null) {
        try {
          string value = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(1)));
          if (line[0] == 'H') {
            foreach (string path in value.Split('\0'))
              held.Add(File.Open(@"\\?\" + path, FileMode.Open, FileAccess.Read, FileShare.Read));
            Console.WriteLine("0");
          } else if (line[0] == 'D') {
            string[] fields = value.Split('\0');
            for (int i = 0; i < fields.Length; i += 2) {
              var handle = File.Open(@"\\?\" + fields[i], FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
              releasing.Add(handle);
              FileInfo info;
              if (!GetFileInformationByHandle(handle.SafeFileHandle, out info) ||
                  info.volume + ":" + (((ulong)info.indexHigh << 32) | info.indexLow) != fields[i+1])
                throw new IOException();
            }
            Console.WriteLine("0");
          } else if (line[0] == 'U') {
            foreach (var handle in releasing) handle.Dispose();
            releasing.Clear();
            Console.WriteLine("0");
          } else {
            Console.WriteLine(Inspect(@"\\?\" + value, line[0] == 'T'));
          }
        } catch { Console.WriteLine("E"); }
      }
    } finally {
      foreach (var handle in held) handle.Dispose();
      foreach (var handle in releasing) handle.Dispose();
    }
  }
}
'@
[StorageInspection]::Run()
`

type Check = { resolve: (answer: string) => void; reject: (error: Error) => void }
const failed = () => new Error("无法核对 Windows 文件属性和 NTFS 命名数据流，请检查文件权限后重试")

/** One native inspector per maintenance operation. Concurrent requests keep their FIFO
 * order on the pipe. Closing the pipe also exits the inspector if the desktop dies. */
export class WindowsStorageInspection {
  private process?: ChildProcessWithoutNullStreams
  private exited?: Promise<void>
  private readonly pending: Check[] = []
  private closed = false

  private start(): ChildProcessWithoutNullStreams {
    if (this.closed) throw failed()
    if (this.process) return this.process
    const powershell = join(
      process.env.SystemRoot || "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe"
    )
    const trace = process.env.CMB_COWORK_TRACES_DIR?.trim()
    const child = spawn(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(inspectProgram, "utf16le").toString("base64")
      ],
      {
        windowsHide: true,
        env: { ...process.env, CMB_STORAGE_EXCLUDED_TRACE: trace ? resolve(trace) : "" }
      }
    )
    this.process = child
    this.exited = new Promise((done) => child.once("close", () => done()))
    child.stderr.resume()
    child.on("error", () => this.close())
    child.stdin.on("error", () => this.close())
    child.on("close", () => this.close())
    createInterface({ input: child.stdout }).on("line", (line) => {
      this.pending.shift()?.resolve(line)
    })
    return child
  }

  private async request(
    value: string,
    operation: "T" | "F" | "H" | "D" | "U",
    signal?: AbortSignal
  ): Promise<string> {
    signal?.throwIfAborted()
    if (process.platform !== "win32") return operation === "T" ? "L" : "0"
    const child = this.start()
    const cancel = () => this.close()
    const timeout = setTimeout(cancel, 300_000)
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      return await new Promise<string>((resolveAnswer, reject) => {
        this.pending.push({ resolve: resolveAnswer, reject })
        child.stdin.write(operation + Buffer.from(value).toString("base64") + "\n")
      })
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", cancel)
      signal?.throwIfAborted()
    }
  }

  private issue(answer: string): string {
    if (answer.startsWith("S"))
      return "NTFS 命名数据流：" + Buffer.from(answer.slice(1), "base64").toString()
    const attributes = /^A(\d+):([A-Za-z0-9+/=]+)$/.exec(answer)
    if (attributes) {
      const issue = unsupportedStorageAttribute(Number(attributes[1]))
      if (issue) return issue + "：" + Buffer.from(attributes[2], "base64").toString()
    }
    throw failed()
  }

  async assertTree(root: string, signal?: AbortSignal): Promise<string[]> {
    const answer = await this.request(root, "T", signal)
    if (!answer.startsWith("L"))
      throw new Error("已保留原数据并暂停迁移，文件或目录含 " + this.issue(answer))
    if (answer.length === 1) return []
    return answer
      .slice(1)
      .split(",")
      .map((name) => Buffer.from(name, "base64").toString())
  }

  async mustPreserve(path: string, signal?: AbortSignal): Promise<boolean> {
    const answer = await this.request(path, "F", signal)
    return answer !== "0" && Boolean(this.issue(answer))
  }

  // Share-read denies both existing and new writers and prevents name replacement.
  // All batches stay open together until the routing transaction finishes.
  async holdFiles(root: string, files: ReadonlyArray<{ name: string }>, signal?: AbortSignal) {
    if (process.platform !== "win32") return
    for (let i = 0; i < files.length; i += 128) {
      const paths = files.slice(i, i + 128).map((file) => join(root, file.name))
      if ((await this.request(paths.join("\0"), "H", signal)) !== "0")
        throw new Error("无法锁定所选会话文件，请关闭正在写入这些文件的程序后重试")
    }
  }

  // Source cleanup is serial per inspector. Allow its own rename/unlink while denying
  // existing and new writers to each verified inode, including writers sharing delete.
  async withReleaseFiles<T>(
    files: ReadonlyArray<{ path: string; id: string }>,
    action: () => Promise<T>
  ): Promise<T> {
    if (process.platform !== "win32" || !files.length) return action()
    try {
      const fields = files.flatMap((file) => [file.path, file.id])
      if ((await this.request(fields.join("\0"), "D")) !== "0")
        throw new Error("旧源文件正在使用或身份已改变，已保留文件供稍后重试")
      return await action()
    } finally {
      if (!this.closed && (await this.request("", "U")) !== "0") await this.closeAndWait()
    }
  }

  assertActive(): void {
    if (this.closed || this.process?.exitCode != null || this.process?.signalCode != null)
      throw failed()
  }

  async closeAndWait(): Promise<void> {
    this.close()
    await this.exited
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.process?.stdin.end()
    this.process?.kill()
    for (const pending of this.pending.splice(0)) pending.reject(failed())
  }
}
