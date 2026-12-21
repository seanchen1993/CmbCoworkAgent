#pragma once
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <userenv.h>
#include <bcrypt.h>
#include <array>
#include <source_location>
#include <memory>
#include <string>
#include <vector>

namespace cmb {
using std::wstring;
using std::string;

struct Denied { DWORD diagnostic; int line; };
inline void require(bool ok, std::source_location origin = std::source_location::current()) {
  if (!ok) throw Denied{GetLastError(), static_cast<int>(origin.line())};
}

// Never expose paths, payloads, authority material or system diagnostics to a peer.
struct Close {
  void operator()(HANDLE h) const { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
};
using Handle = std::unique_ptr<void, Close>;
inline Handle checked(HANDLE h) {
  require(h && h != INVALID_HANDLE_VALUE);
  return Handle(h);
}
using Local = std::unique_ptr<void, decltype(&LocalFree)>;

inline Handle token(HANDLE process) {
  HANDLE result;
  require(OpenProcessToken(process, TOKEN_QUERY, &result) != FALSE);
  return Handle(result);
}

inline std::vector<BYTE> info(HANDLE t, TOKEN_INFORMATION_CLASS type) {
  DWORD size = 0;
  GetTokenInformation(t, type, nullptr, 0, &size);
  require(size > 0 && size <= 65536);
  std::vector<BYTE> data(size);
  require(GetTokenInformation(t, type, data.data(), size, &size) != FALSE);
  return data;
}

inline DWORD number(HANDLE t, TOKEN_INFORMATION_CLASS type) {
  auto data = info(t, type);
  require(data.size() == sizeof(DWORD));
  return *reinterpret_cast<DWORD*>(data.data());
}

inline wstring sidString(PSID sid) {
  wchar_t *text = nullptr;
  require(ConvertSidToStringSidW(sid, &text) != FALSE);
  Local cleanup(text, LocalFree);
  return wstring(text);
}

inline wstring user(HANDLE t) {
  auto data = info(t, TokenUser);
  return sidString(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid);
}

#ifdef CMB_PARSER_PROBE
inline const wchar_t* parserName = nullptr;
#else
inline constexpr wchar_t parserName[] = L"Cmb.Attachment.Parser.v1";
#endif

inline auto parserSid() {
  // Services only use a pre-provisioned identity, never a caller-supplied profile.
  PSID result = nullptr;
  require(DeriveAppContainerSidFromAppContainerName(
    parserName, &result) == S_OK);
  return std::unique_ptr<void, decltype(&FreeSid)>(result, FreeSid);
}

inline string hex(const BYTE *data, size_t count) {
  const char digits[] = "0123456789abcdef";
  string text;
  for (size_t i = 0; i < count; ++i) {
    text.push_back(digits[data[i] >> 4]);
    text.push_back(digits[data[i] & 15]);
  }
  return text;
}

inline string randomHex() {
  BYTE raw[32];
  require(BCryptGenRandom(nullptr, raw, sizeof(raw), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0);
  return hex(raw, sizeof(raw));
}

constexpr DWORD frameLimit = 128 * 1024 * 1024;
inline void readAll(HANDLE h, char *data, DWORD size) {
  while (size) {
    DWORD got;
    require(ReadFile(h, data, size, &got, nullptr) && got);
    data += got;
    size -= got;
  }
}

inline string readFrame(HANDLE h) {
  DWORD size;
  readAll(h, reinterpret_cast<char*>(&size), sizeof(size));
  require(size && size <= frameLimit);
  string frame(size, '\0');
  readAll(h, frame.data(), size);
  return frame;
}

inline void writeFrame(HANDLE h, const string &frame) {
  require(!frame.empty() && frame.size() <= frameLimit);
  DWORD size = static_cast<DWORD>(frame.size()), sent;
  require(WriteFile(h, &size, sizeof(size), &sent, nullptr) && sent == sizeof(size));
  require(WriteFile(h, frame.data(), size, &sent, nullptr) && sent == size);
}
} // namespace cmb
