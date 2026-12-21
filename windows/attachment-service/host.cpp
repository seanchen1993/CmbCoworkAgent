#include "channel.hpp"
#include "package.hpp"
#include "child.hpp"

namespace cmb {
constexpr DWORD sessionLimit = 10 * 60 * 1000;
constexpr char exitFrame[] = "{\"type\":\"exit\"}";
constexpr char errorFrame[] = "{\"type\":\"error\"}";
constexpr char readyPrefix[] = "{\"type\":\"ready\",\"binding\":\"";

Handle revoked;

void serve(HANDLE pipe, HANDLE stop) {
  require(ResetEvent(revoked.get()) != FALSE);
  Peer peer(pipe, false);
  const auto root = installPath();
  const auto worker = root + L"\\CmbAttachmentWorker.exe";
  const auto dir = root + L"\\Parser";
  const auto parser = dir + L"\\CmbAttachmentParser.exe";
  auto package = lockPackage(root);
  Child job(Role::Worker, worker, root + L"\\Vault");
  Deadline lifetime(sessionLimit, stop, peer.process.get(), revoked.get(), job.handle());
  peer.recheck();
  auto binding = randomHex();
  string sid;
  for (wchar_t c : wstring(release::reader)) {
    require(c == 'S' || c == '-' || (c >= '0' && c <= '9'));
    sid += static_cast<char>(c);
  }
  job.send("{\"type\":\"peer\",\"binding\":\"" + binding + "\",\"sid\":\"" +
    sid + "\",\"session\":" + std::to_string(peer.session) + "}");
  writeFrame(pipe, readyPrefix + binding + "\"}");
  for (;;) {
    string request = readFrame(pipe);
    peer.recheck();
    job.send(request);
    if (request == exitFrame) {
      job.finish();
      return;
    }
    string result = job.receive();
    peer.recheck();
    if (result.starts_with("{\"type\":\"parse\",")) {
      // Only the worker can initiate a parse. Never forward its source to the client.
      try {
        result = runParser(parser, dir, result, stop, peer.process.get());
      } catch (const Denied&) {
        result = errorFrame;
      }
      peer.recheck();
      job.send(result);
      result = job.receive();
    }
    require(result == errorFrame || result.starts_with("{\"type\":\"reply\","));
    peer.recheck();
    writeFrame(pipe, result);
  }
}

void client() {
  verifyIdentity(GetCurrentProcess(), false);
  const auto root = installPath();
  const auto exe = root + L"\\CmbAttachmentClient.exe";
  verifyAcl(root, Area::Program);
  verifyAcl(exe, Area::Program);
  auto lockedClient = lockImage(exe, release::client);
  mutualQueries(serviceSid());
  auto pipe = clientPipe(pipeName);
  Peer peer(pipe.get(), true);
  Deadline lifetime(sessionLimit, peer.process.get());
  string ready = readFrame(pipe.get());
  require(ready.starts_with(readyPrefix) && ready.size() == sizeof(readyPrefix) + 65);
  // Do not inherit a shell's console, its input queue or redirected stdio.
  FreeConsole();
  require(AllocConsole() && SetConsoleCP(CP_UTF8) && SetConsoleOutputCP(CP_UTF8));
  Child ui(Role::Client, exe, root);
  ui.send(ready);
  for (;;) {
    string request = ui.receive();
    peer.recheck();
    writeFrame(pipe.get(), request);
    if (request == exitFrame) {
      ui.finish();
      return;
    }
    Deadline abortOnClose(sessionLimit, ui.handle());
    auto reply = readFrame(pipe.get());
    peer.recheck();
    ui.send(reply);
  }
}

SERVICE_STATUS_HANDLE controller = nullptr;
Handle stopEvent;

void report(DWORD state, DWORD error = NO_ERROR) {
  SERVICE_STATUS status{};
  status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  status.dwCurrentState = state;
  status.dwControlsAccepted = state == SERVICE_RUNNING ?
    SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SESSIONCHANGE : 0;
  status.dwWin32ExitCode = error;
  if (state == SERVICE_STOP_PENDING) status.dwWaitHint = 10000;
  SetServiceStatus(controller, &status);
}
DWORD WINAPI control(DWORD code, DWORD, void*, void*) {
  if (code == SERVICE_CONTROL_STOP) {
    report(SERVICE_STOP_PENDING);
    SetEvent(stopEvent.get());
  } else if (code == SERVICE_CONTROL_SESSIONCHANGE) {
    // Invalidate even on lock/unlock cycles before the next protocol message.
    SetEvent(revoked.get());
  } else if (code != SERVICE_CONTROL_INTERROGATE) return ERROR_CALL_NOT_IMPLEMENTED;
  return NO_ERROR;
}

void WINAPI start(DWORD, wchar_t**) {
  controller = RegisterServiceCtrlHandlerExW(serviceName, control, nullptr);
  if (!controller) return;
  try {
    stopEvent = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    revoked = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    verifyIdentity(GetCurrentProcess(), true);
    // Check the service account's own AppContainer mapping and parser dependencies
    // before accepting work. No user material is needed for this protocol probe.
    {
      const auto root = installPath();
      auto package = lockPackage(root);
      const auto dir = root + L"\\Parser";
      probeParser(dir + L"\\CmbAttachmentParser.exe", dir, stopEvent.get());
    }
    mutualQueries(release::reader);
    auto pipe = serverPipe(pipeName, serviceSid(), release::reader);
    report(SERVICE_RUNNING);
    // One pipe instance, one exclusive worker and one DB writer. Keep the name
    // reserved across sessions and never reattach to a stale worker.
    while (WaitForSingleObject(stopEvent.get(), 0) == WAIT_TIMEOUT) {
      try {
        {
          Deadline interrupt(INFINITE, stopEvent.get());
          connect(pipe.get());
        }
        serve(pipe.get(), stopEvent.get());
      } catch (const Denied&) {
        // Drop the connection and its job, without logging the original.
      }
      DisconnectNamedPipe(pipe.get());
    }
    report(SERVICE_STOPPED);
  } catch (...) {
    report(SERVICE_STOPPED, ERROR_ACCESS_DENIED);
  }
}
} // namespace cmb

int wmain(int argc, wchar_t** argv) {
  using namespace cmb;
  try {
    checkRelease();
    require(SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) != FALSE);
    auto root = installPath();
    noRedirect(root);
    auto self = root + L"\\CmbAttachmentHost.exe";
    require(image(GetCurrentProcess()) == self);
    verifyAcl(self, Area::Program);
    auto locked = lockImage(self);
    if (argc == 2 && wstring(argv[1]) == L"--verify-package") {
      auto package = lockPackage(root);
    } else if (argc == 2 && wstring(argv[1]) == L"--client") {
      client();
    } else {
      require(argc == 1);
      SERVICE_TABLE_ENTRYW entries[] = {
        {const_cast<wchar_t*>(serviceName), start}, {nullptr, nullptr}
      };
      require(StartServiceCtrlDispatcherW(entries) != FALSE);
    }
    return 0;
  } catch (...) {
    return ERROR_ACCESS_DENIED;
  }
}
