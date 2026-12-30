#pragma once
#include "native.hpp"
#include <thread>

namespace cmb {
// A watchdog also covers blocked synchronous writes and a stall part way through a
// frame. Keep cancelling until the request unwinds, including races with ReadFile.
class Deadline {
  Handle done = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  Handle caller = checked(OpenThread(THREAD_TERMINATE, FALSE, GetCurrentThreadId()));
  std::thread watcher;
public:
  Deadline(DWORD milliseconds, HANDLE cancel = nullptr, HANDLE peer = nullptr,
           HANDLE revoked = nullptr, HANDLE kill = nullptr)
    : watcher([=] {
      HANDLE wait[4] = {done.get()};
      DWORD count = 1;
      for (HANDLE event : {cancel, peer, revoked}) if (event) wait[count++] = event;
      if (WaitForMultipleObjects(count, wait, FALSE, milliseconds) == WAIT_OBJECT_0) return;
      // A worker can be in the middle of network I/O, independent of our pipe.
      if (kill) TerminateProcess(kill, ERROR_CANCELLED);
      do {
        CancelSynchronousIo(caller.get());
      } while (WaitForSingleObject(done.get(), 10) == WAIT_TIMEOUT);
    }) {}
  ~Deadline() {
    SetEvent(done.get());
    watcher.join();
  }
};

class Attributes {
  std::vector<BYTE> bytes;
public:
  LPPROC_THREAD_ATTRIBUTE_LIST list;
  explicit Attributes(DWORD count) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &size);
    require(size > 0);
    bytes.resize(size);
    list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
    require(InitializeProcThreadAttributeList(list, count, 0, &size) != FALSE);
  }
  ~Attributes() { DeleteProcThreadAttributeList(list); }
  template <typename T>
  void add(DWORD_PTR key, T& value) {
    require(UpdateProcThreadAttribute(
      list, 0, key, &value, sizeof(value), nullptr, nullptr) != FALSE);
  }
};

inline Handle anonymousPipe(Handle &parent, bool parentReads) {
  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE reader, writer;
  require(CreatePipe(&reader, &writer, &security, 0) != FALSE);
  parent.reset(parentReads ? reader : writer);
  Handle child(parentReads ? writer : reader);
  require(SetHandleInformation(parent.get(), HANDLE_FLAG_INHERIT, 0) != FALSE);
  return child;
}

// DeriveCapabilitySidsFromName(L"registryRead") on the supported Windows image.
// Node initializes Winsock even for a pipe-only SEA. Its system provider catalog
// requires this read capability. Do not grant a socket or filesystem capability.
inline Local registryRead() {
  PSID sid = nullptr;
  require(ConvertStringSidToSidW(
    L"S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-"
    L"3232135806-4053264122-3456934681", &sid) != FALSE);
  return Local(sid, LocalFree);
}

// Check an actual access decision, not just that CreateProcess accepted the attribute.
// "Everyone" grants the user half of the check. The package half must independently
// match the restricted-packages SID, but not the broad all-packages SID.
inline bool grantsPackageRead(HANDLE impersonation, const wchar_t *packageSid) {
  const wstring acl = wstring(L"O:SYG:SYD:(A;;0x1;;;WD)(A;;0x1;;;") + packageSid + L")";
  PSECURITY_DESCRIPTOR raw = nullptr;
  require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
    acl.c_str(), SDDL_REVISION_1, &raw, nullptr) != FALSE);
  Local descriptor(raw, LocalFree);
  GENERIC_MAPPING mapping{1, 2, 4, 7};
  PRIVILEGE_SET privileges{};
  DWORD size = sizeof(privileges), granted = 0;
  BOOL allowed = FALSE;
  require(AccessCheck(raw, impersonation, 1, &mapping, &privileges, &size,
    &granted, &allowed) != FALSE);
  return allowed != FALSE;
}

inline void verifyCapabilities(const TOKEN_GROUPS* groups) {
  require(groups->GroupCount == 1 && EqualSid(groups->Groups[0].Sid, registryRead().get()) &&
    (groups->Groups[0].Attributes & SE_GROUP_ENABLED));
}

inline void verifyParser(HANDLE process, PSID expected) {
  HANDLE handle;
  require(OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &handle) != FALSE);
  Handle t(handle);
  require(number(t.get(), TokenIsAppContainer) == 1);
  // Some supported Windows builds return ERROR_INVALID_PARAMETER for this class
  // even for a real LPAC. Never accept a false result or other query errors.
  DWORD lpac = 0, bytes = 0;
  if (GetTokenInformation(t.get(), TokenIsLessPrivilegedAppContainer, &lpac,
                          sizeof(lpac), &bytes)) {
    require(bytes == sizeof(lpac) && lpac == 1);
  } else {
    require(GetLastError() == ERROR_INVALID_PARAMETER);
  }
  auto sid = info(t.get(), TokenAppContainerSid);
  require(EqualSid(reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(
    sid.data())->TokenAppContainer, expected) != FALSE);
  auto caps = info(t.get(), TokenCapabilities);
  verifyCapabilities(reinterpret_cast<TOKEN_GROUPS*>(caps.data()));
  HANDLE copy;
  require(DuplicateToken(t.get(), SecurityIdentification, &copy) != FALSE);
  Handle impersonation(copy);
  require(grantsPackageRead(copy, L"S-1-15-2-2"));
  require(!grantsPackageRead(copy, L"S-1-15-2-1"));
}

enum class Role { Parser, Worker, Client };
class Child {
  Handle job = checked(CreateJobObjectW(nullptr, nullptr));
  Handle process, input, output;
public:
  Child(Role role, const wstring& exe, const wstring& directory) {
    const bool parser = role == Role::Parser;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
    limits.ProcessMemoryLimit = (parser ? 1024ull : 2048ull) * 1024 * 1024;
    require(SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
      &limits, sizeof(limits)) != FALSE);

    // Child receives just an anonymous read end and an anonymous write end.
    auto source = anonymousPipe(input, false);
    auto sink = anonymousPipe(output, true);
    HANDLE inherited[] = {source.get(), sink.get()};
    HANDLE assigned = job.get();
    DWORD noChildren = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    DWORD lpac = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    auto sid = parserSid();
    auto registry = registryRead();
    SID_AND_ATTRIBUTES readCatalog{registry.get(), SE_GROUP_ENABLED};
    SECURITY_CAPABILITIES capabilities{sid.get(), &readCatalog, 1, 0};
    Attributes attrs(parser ? 5 : 3);
    attrs.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited);
    attrs.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, assigned);
    attrs.add(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, noChildren);
    if (parser) {
      attrs.add(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capabilities);
      attrs.add(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, lpac);
    }

    STARTUPINFOEXW start{};
    start.StartupInfo.cb = sizeof(start);
    start.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    start.StartupInfo.hStdInput = source.get();
    start.StartupInfo.hStdOutput = sink.get();
    // stderr has no separate destination. Any unexpected diagnostic breaks framing.
    start.StartupInfo.hStdError = sink.get();
    start.lpAttributeList = attrs.list;

    // Do not inherit NODE_OPTIONS, NODE_PATH, PATH, proxies or any model secrets.
    wchar_t path[MAX_PATH];
    UINT n = GetSystemWindowsDirectoryW(path, MAX_PATH);
    require(n && n < MAX_PATH);
    const wstring root(path);
    // CreateProcess requires LOCALAPPDATA to prepare an AppContainer environment.
    // Use the locked, read-only parser directory. Never inherit the host profile.
    wstring env;
    if (parser) {
      env = L"LOCALAPPDATA=" + directory;
      env += L'\0';
    }
    env += L"NODE_NO_WARNINGS=1";
    env += L'\0';
    env += L"PATH=" + root + L"\\System32";
    env += L'\0';
    env += L"SystemRoot=" + root;
    env += L'\0';
    env += L"WINDIR=" + root;
    env += L'\0';
    wstring command = L"\"" + exe + L"\"";
    PROCESS_INFORMATION created{};
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
    if (role != Role::Client) flags |= DETACHED_PROCESS;
    require(CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, TRUE, flags,
      env.data(), directory.c_str(), &start.StartupInfo, &created) != FALSE);
    process.reset(created.hProcess);
    Handle thread(created.hThread);
    BOOL assignedOk = FALSE;
    require(IsProcessInJob(process.get(), job.get(), &assignedOk) && assignedOk);
    if (parser) verifyParser(process.get(), sid.get());
    require(ResumeThread(thread.get()) == 1);
  }
  ~Child() {
    job.reset();
    WaitForSingleObject(process.get(), 3000);
  }
  HANDLE handle() const { return process.get(); }
  void send(const string& request) { writeFrame(input.get(), request); }
  string receive() { return readFrame(output.get()); }
  void closeInput() { input.reset(); }
  void finish() {
    closeInput();
    DWORD code;
    require(WaitForSingleObject(process.get(), 3000) == WAIT_OBJECT_0 &&
      GetExitCodeProcess(process.get(), &code) && code == 0);
  }
};

inline string runParser(const wstring &exe, const wstring &cwd, const string &frame,
                        HANDLE stop = nullptr, HANDLE peer = nullptr, DWORD timeout = 15000) {
  ULONGLONG end = GetTickCount64() + timeout;
  Child child(Role::Parser, exe, cwd);
  auto now = GetTickCount64();
  require(now < end);
  Deadline deadline(static_cast<DWORD>(end - now), stop, peer, nullptr, child.handle());
  child.send(frame);
  child.closeInput();
  auto reply = child.receive();
  child.finish();
  require(GetTickCount64() < end && (reply.starts_with("{\"type\":\"parsed\",") ||
    reply == "{\"type\":\"error\"}"));
  return reply;
}

// Exercise a complete parser operation before accepting any private input. An
// error frame alone would also be produced by a parser with a broken decoder.
inline void probeParser(const wstring &exe, const wstring &cwd, HANDLE stop = nullptr) {
  // Synthetic 2 x 2 blue PNG. Require the RIFF header of the normalized WebP.
  constexpr char sample[] =
    R"({"type":"parse","operation":"be3cc91e-2f38-43e6-acbc-e53be996f983",)"
    R"("name":"probe.png","allowPdfTextLayer":false,"allowUncroppedSlides":false,)"
    R"("sha256":"843d86e3f50f6d7b8c9ab1afc75ca558b130465d10dc7cac40b63da4a864cba3",)"
    R"("original":"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD)"
    R"(6AG1e1JrAAAAD0lEQVR4nGNgYPgPRmAKABf2A/1+6zfzAAAAAElFTkSuQmCC"})";
  auto result = runParser(exe, cwd, sample, stop);
  require(result.find("\"webp\":\"UklGR") != string::npos);
}
} // namespace cmb
