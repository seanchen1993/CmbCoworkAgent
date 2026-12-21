// Never linked into the service. The test process must own a fresh hidden
// console. Refuse to type into an existing terminal or a shared console.
#include "child.hpp"

using namespace cmb;

static void enter(const wstring &line) {
  auto device = checked(CreateFileW(L"CONIN$", GENERIC_WRITE,
    FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr));
  for (wchar_t c : line + L"\r") {
    INPUT_RECORD record{};
    record.EventType = KEY_EVENT;
    auto &key = record.Event.KeyEvent;
    key.bKeyDown = TRUE;
    key.wRepeatCount = 1;
    key.uChar.UnicodeChar = c;
    key.wVirtualKeyCode = c == L'\r' ? VK_RETURN : (VkKeyScanW(c) & 0xff);
    DWORD count;
    require(WriteConsoleInputW(device.get(), &record, 1, &count) && count == 1);
    key.bKeyDown = FALSE;
    require(WriteConsoleInputW(device.get(), &record, 1, &count) && count == 1);
  }
}

int wmain(int argc, wchar_t** argv) {
  int step = 0;
  try {
    require(argc == 3);
    DWORD current[2];
    require(GetConsoleProcessList(current, 2) == 1 && current[0] == GetCurrentProcessId());
    require(SetConsoleCP(CP_UTF8) && SetConsoleOutputCP(CP_UTF8));
    Deadline timeout(20000);
    wstring root = argv[1];
    Child worker(Role::Worker, root + L"\\CmbAttachmentWorker.exe", argv[2]);
    Child ui(Role::Client, root + L"\\CmbAttachmentClient.exe", root);
    const auto binding = randomHex();
    step = 1;
    worker.send("{\"type\":\"peer\",\"binding\":\"" + binding +
      "\",\"sid\":\"S-1-5-21-101-202-303-1001\",\"session\":1}");
    step = 2;
    ui.send("{\"type\":\"ready\",\"binding\":\"" + binding + "\"}");
    auto exchange = [&](const string& prefix) {
      ++step;
      auto request = ui.receive();
      require(request.starts_with(prefix));
      worker.send(request);
      ++step;
      auto reply = worker.receive();
      require(reply.starts_with("{\"type\":\"reply\",\"ok\":true,"));
      ui.send(reply);
    };
    exchange("{\"type\":\"hello\",");
    enter(L"YES");
    exchange("{\"action\":\"catalog\",");
    exchange("{\"type\":\"confirm\",");
    enter(L"q");
    string goodbye = ui.receive();
    require(goodbye == "{\"type\":\"exit\"}");
    worker.send(goodbye);
    ui.finish();
    worker.finish();
    auto device = checked(CreateFileW(L"CONOUT$", GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr));
    wchar_t text[8192];
    DWORD count = 0;
    require(ReadConsoleOutputCharacterW(device.get(), text, 8192, {0,0}, &count) != FALSE);
    require(wstring(text, count).find(L"独立附件阅读任务") != wstring::npos);
    return 0;
  } catch (const Denied &error) {
    return step * 1000000 + error.diagnostic * 1000 + error.line;
  } catch (...) {
    return 1;
  }
}
