#define CMB_PARSER_PROBE
#include "child.hpp"
#include "channel.hpp"
#include <cstdio>

using namespace cmb;

static int fixture() {
  auto request = readFrame(GetStdHandle(STD_INPUT_HANDLE));
  if (request == "hang") Sleep(10000);
  if (request == "sandbox") {
    auto self = token(GetCurrentProcess());
    require(number(self.get(), TokenIsAppContainer) == 1);
    // No other capabilities (including private/public network) can be present.
    auto caps = info(self.get(), TokenCapabilities);
    verifyCapabilities(reinterpret_cast<TOKEN_GROUPS*>(caps.data()));
    HANDLE denied = CreateFileW(L"private.probe", GENERIC_READ, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, 0, nullptr);
    require(denied == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED);
    denied = CreateFileW(L"private", FILE_LIST_DIRECTORY, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    require(denied == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED);
    denied = CreateFileW(L"write.probe", GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
    require(denied == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED);
    PROCESS_MITIGATION_CHILD_PROCESS_POLICY policy{};
    require(GetProcessMitigationPolicy(GetCurrentProcess(), ProcessChildProcessPolicy,
      &policy, sizeof(policy)) && policy.NoChildProcessCreation);
    STARTUPINFOW start{};
    start.cb = sizeof(start);
    PROCESS_INFORMATION created{};
    if (CreateProcessW(L".\\fixture.exe", nullptr, nullptr, nullptr, FALSE,
        CREATE_SUSPENDED, nullptr, nullptr, &start, &created)) {
      TerminateProcess(created.hProcess, ERROR_CANCELLED);
      CloseHandle(created.hThread);
      CloseHandle(created.hProcess);
      require(false);
    }
  } else require(request == "synthetic");
  require(!GetEnvironmentVariableW(L"CMB_TEST_SECRET", nullptr, 0));
  writeFrame(GetStdHandle(STD_OUTPUT_HANDLE), "{\"type\":\"parsed\",\"sample\":true}");
  return 0;
}

template <class F>
static void rejects(F test) {
  try { test(); }
  catch (const Denied&) { return; }
  throw Denied{ERROR_ASSERTION_FAILURE, __LINE__};
}

// This negative control never resumes: a regular AppContainer with the expected
// SID and capability must not satisfy the LPAC verifier.
static void rejectRegularContainer(const wchar_t *exe, const wchar_t *directory) {
  auto sid = parserSid();
  auto registry = registryRead();
  SID_AND_ATTRIBUTES read{registry.get(), SE_GROUP_ENABLED};
  TOKEN_GROUPS fake{};
  fake.GroupCount = 2;
  fake.Groups[0] = read;
  rejects([&] { verifyCapabilities(&fake); });
  fake.GroupCount = 1;
  fake.Groups[0].Sid = sid.get();
  rejects([&] { verifyCapabilities(&fake); });
  SECURITY_CAPABILITIES capabilities{sid.get(), &read, 1, 0};
  Attributes attrs(1);
  attrs.add(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capabilities);
  STARTUPINFOEXW start{};
  start.StartupInfo.cb = sizeof(start);
  start.lpAttributeList = attrs.list;
  PROCESS_INFORMATION created{};
  wstring env = L"LOCALAPPDATA=" + wstring(directory);
  env += L'\0';
  require(CreateProcessW(exe, nullptr, nullptr, nullptr, FALSE, CREATE_UNICODE_ENVIRONMENT |
    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, env.data(), directory,
    &start.StartupInfo, &created) != FALSE);
  Handle process(created.hProcess), thread(created.hThread);
  bool rejected = false;
  try { verifyParser(process.get(), sid.get()); } catch (const Denied&) { rejected = true; }
  require(TerminateProcess(process.get(), ERROR_CANCELLED) != FALSE);
  require(WaitForSingleObject(process.get(), 3000) == WAIT_OBJECT_0 && rejected);
}

int wmain(int argc, wchar_t** argv) {
  try {
    if (argc < 2) return fixture();
    if (wstring(argv[1]) == L"--approved-build") {
      checkRelease();
      return 0;
    }
    require(argc >= 3);
    parserName = argv[argc - 1];
    auto sid = parserSid();
    if (wstring(argv[1]) == L"--parser-sid") {
      wprintf(L"%s\n", sidString(sid.get()).c_str());
      return 0;
    }
    if (wstring(argv[1]) == L"--test-release") {
      require(argc == 5);
      require(runParser(argv[2], argv[3], "{}") == "{\"type\":\"error\"}");
      const auto result = runParser(argv[2], argv[3],
        R"({"type":"parse","operation":"be3cc91e-2f38-43e6-acbc-e53be996f983","sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","name":"test.txt","allowPdfTextLayer":false,"allowUncroppedSlides":false,"original":"YWJj"})");
      require(result.find("\"text\":\"abc\"") != string::npos);
      puts("LPAC SEA invalid request rejection and TXT parsing OK");
      for (int i = 0; i < 5; ++i) {
        const auto before = GetTickCount64();
        probeParser(argv[2], argv[3]);
        printf("LPAC SEA cold PNG to WebP %llu ms\n", GetTickCount64() - before);
      }
      return 0;
    }
    require(argc == 5);
    if constexpr (!release::approved) rejects([] { checkRelease(); });
    rejects([&] { auto invalid = lockImage(argv[1]); });
    auto currentSid = user(token(GetCurrentProcess()).get());
    auto suffix = randomHex();
    auto name = LR"(\\.\pipe\cmb-attachment-test-)" + wstring(suffix.begin(), suffix.end());
    auto pipe = serverPipe(name, currentSid, currentSid);
    rejects([&] { serverPipe(name, currentSid, currentSid); });
    auto client = clientPipe(name);
    connect(pipe.get());
    writeFrame(client.get(), "request");
    require(readFrame(pipe.get()) == "request");
    writeFrame(pipe.get(), "response");
    require(readFrame(client.get()) == "response");
    rejects([&] { Peer invalid(pipe.get(), false); });
    rejects([&] { Peer invalid(client.get(), true); });
    puts("blocked release, unsigned image, local IPC, exclusive pipe and peer rejection OK");
    require(SetEnvironmentVariableW(L"CMB_TEST_SECRET", L"synthetic") != FALSE);
    auto self = token(GetCurrentProcess());
    rejects([] { auto s = parserSid(); verifyParser(GetCurrentProcess(), s.get()); });
    string binding = randomHex();
    require(binding.size() == 64 && binding != randomHex());
    Handle reader;
    auto writer = anonymousPipe(reader, true);
    writeFrame(writer.get(), "synthetic");
    require(readFrame(reader.get()) == "synthetic");
    for (DWORD size : {0uL, frameLimit + 1}) {
      DWORD sent;
      require(WriteFile(writer.get(), &size, sizeof(size), &sent, nullptr) != FALSE);
      rejects([&] { readFrame(reader.get()); });
    }
    writer.reset();
    rejects([&] { readFrame(reader.get()); });
    puts("frame bounds, truncated input, challenge, token rejection OK");
    {
      Child worker(Role::Worker, argv[1], argv[2]);
      worker.send("synthetic");
      Deadline timeout(5000);
      require(worker.receive() == "{\"type\":\"parsed\",\"sample\":true}");
      worker.finish();
    }
    puts("worker job and scrubbed environment OK");
    {
      Child worker(Role::Worker, argv[3], argv[2]);
      string frame = "{\"message\":\"" + string(1024 * 1024, 'a') + "\xe6\x96\x87\"}";
      Deadline timeout(10000);
      worker.send(frame);
      require(worker.receive() == frame);
      worker.finish();
    }
    puts("Node SEA readSync/writeSync frame OK");
    {
      ULONGLONG start = GetTickCount64();
      Child worker(Role::Worker, argv[1], argv[2]);
      worker.send("hang");
      rejects([&] { Deadline timeout(200); worker.receive(); });
      require(GetTickCount64() < start + 2000);
    }
    puts("blocked read timeout OK");
    {
      auto revoked = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr));
      Child worker(Role::Worker, argv[1], argv[2]);
      worker.send("hang");
      Deadline timeout(5000, nullptr, nullptr, revoked.get(), worker.handle());
      require(SetEvent(revoked.get()) != FALSE);
      require(WaitForSingleObject(worker.handle(), 2000) == WAIT_OBJECT_0);
      DWORD code;
      require(GetExitCodeProcess(worker.handle(), &code) && code == ERROR_CANCELLED);
    }
    puts("revocation terminates active worker OK");
    try {
      rejectRegularContainer(argv[1], argv[2]);
      puts("ordinary container, wrong capability and extra capabilities rejected");
      require(GetFileAttributesW((wstring(argv[2]) + L"\\private.probe").c_str())
        != INVALID_FILE_ATTRIBUTES);
      Child parser(Role::Parser, argv[1], argv[2]);
      parser.send("sandbox");
      Deadline timeout(5000, nullptr, nullptr, nullptr, parser.handle());
      require(parser.receive() == "{\"type\":\"parsed\",\"sample\":true}");
      parser.finish();
    } catch (const Denied& denied) {
      if (denied.diagnostic != ERROR_FILE_NOT_FOUND ||
          GetFileAttributesW(argv[1]) == INVALID_FILE_ATTRIBUTES) throw;
      puts("BLOCKED: LPAC child setup failed with Win32 error 2");
      return 2;
    }
    require(runParser(argv[1], argv[2], "synthetic") ==
      "{\"type\":\"parsed\",\"sample\":true}");
    puts("LPAC parser, private file/directory denial, write and child process denial OK");
    {
      Child node(Role::Parser, argv[3], argv[2]);
      Deadline timeout(10000, nullptr, nullptr, nullptr, node.handle());
      node.send("synthetic");
      require(node.receive() == "synthetic");
      node.finish();
      puts("LPAC Node SEA startup and pipe echo OK");
    }
    ULONGLONG start = GetTickCount64();
    rejects([&] { runParser(argv[1], argv[2], "hang", nullptr, nullptr, 300); });
    require(GetTickCount64() < start + 3000);
    puts("parser timeout OK");
    return 0;
  } catch (Denied error) {
    fprintf(stderr, "host test rejected (Win32 last error %lu) line %d\n", error.diagnostic, error.line);
    return 1;
  }
}
