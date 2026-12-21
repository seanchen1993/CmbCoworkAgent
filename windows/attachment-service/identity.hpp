#pragma once
#include "native.hpp"
#include <shlobj.h>
#include <wintrust.h>
#include <softpub.h>
#include <winsvc.h>
#include <wtsapi32.h>

namespace cmb {
// No environment variable, CLI switch or writable policy file enables a release.
// A managed build must bind the actual Authenticode leaf DER digest, exact signed
// child binaries and a separate, provisioned non-admin reader logon identity.
namespace release {
constexpr bool approved = false;
constexpr char signer[] = "";
constexpr char worker[] = "";
constexpr char parser[] = "";
constexpr char client[] = "";
constexpr char vips[] = "";
constexpr char vipsCpp[] = "";
constexpr char sharp[] = "";
constexpr wchar_t reader[] = L"";
}

constexpr wchar_t serviceName[] = L"CmbAttachmentReader";
constexpr wchar_t pipeName[] = LR"(\\.\pipe\CmbAttachmentReader.v2)";

inline wstring installPath() {
  wchar_t *path = nullptr;
  require(SHGetKnownFolderPath(FOLDERID_ProgramFilesX64, KF_FLAG_DEFAULT, nullptr, &path) == S_OK);
  wstring result(path);
  CoTaskMemFree(path);
  return result + L"\\CmbAttachmentReader";
}

inline wstring image(HANDLE process) {
  wchar_t path[MAX_PATH];
  DWORD size = MAX_PATH;
  require(QueryFullProcessImageNameW(process, 0, path, &size) != FALSE);
  return wstring(path, size);
}

inline void noRedirect(const wstring &path) {
  DWORD flags = GetFileAttributesW(path.c_str());
  require(flags != INVALID_FILE_ATTRIBUTES && !(flags & FILE_ATTRIBUTE_REPARSE_POINT));
}

inline string sha256(HANDLE file) {
  struct Hash {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE value = nullptr;
    ~Hash() {
      if (value) BCryptDestroyHash(value);
      if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    }
  } hash;
  require(BCryptOpenAlgorithmProvider(&hash.algorithm, BCRYPT_SHA256_ALGORITHM,
    nullptr, 0) == 0);
  require(BCryptCreateHash(hash.algorithm, &hash.value, nullptr, 0, nullptr, 0, 0) == 0);
  BYTE data[32768], digest[32];
  DWORD count;
  do {
    require(ReadFile(file, data, sizeof(data), &count, nullptr) != FALSE);
    require(BCryptHashData(hash.value, data, count, 0) == 0);
  } while (count);
  require(BCryptFinishHash(hash.value, digest, sizeof(digest), 0) == 0);
  return hex(digest, sizeof(digest));
}

// Pin the signer that WinVerifyTrust actually verified. Refuse stale/missing
// revocation evidence rather than fetching certificates during a reader session.
inline void verifyTrust(const wstring &path, HANDLE handle, const string &expected) {
  GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
  WINTRUST_FILE_INFO file{};
  file.cbStruct = sizeof(file);
  file.pcwszFilePath = path.c_str();
  file.hFile = handle;
  WINTRUST_DATA data{};
  data.cbStruct = sizeof(data);
  data.dwUIChoice = WTD_UI_NONE;
  data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
  data.dwUnionChoice = WTD_CHOICE_FILE;
  data.pFile = &file;
  data.dwStateAction = WTD_STATEACTION_VERIFY;
  data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT;
  BYTE digest[32];
  DWORD size = sizeof(digest);
  bool valid = false;
  if (WinVerifyTrust(static_cast<HWND>(INVALID_HANDLE_VALUE), &action, &data) == ERROR_SUCCESS) {
    auto provider = WTHelperProvDataFromStateData(data.hWVTStateData);
    auto signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
    auto leaf = signer ? WTHelperGetProvCertFromChain(signer, 0) : nullptr;
    valid = leaf && leaf->pCert && CertGetCertificateContextProperty(
      leaf->pCert, CERT_SHA256_HASH_PROP_ID, digest, &size) && size == sizeof(digest);
  }
  data.dwStateAction = WTD_STATEACTION_CLOSE;
  WinVerifyTrust(static_cast<HWND>(INVALID_HANDLE_VALUE), &action, &data);
  require(valid && hex(digest, sizeof(digest)) == expected);
}

inline Handle lockImage(const wstring &path, const char *digest = nullptr, bool executable = true) {
  noRedirect(path);
  auto handle = checked(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ,
    nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  BY_HANDLE_FILE_INFORMATION details;
  require(GetFileInformationByHandle(handle.get(), &details) && details.nNumberOfLinks == 1 &&
    !(details.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT));
  if (executable) verifyTrust(path, handle.get(), release::signer);
  else require(digest && strlen(digest) == 64);
  if (digest) {
    LARGE_INTEGER zero{};
    require(SetFilePointerEx(handle.get(), zero, nullptr, FILE_BEGIN) != FALSE);
    require(sha256(handle.get()) == digest);
  }
  return handle;
}

inline wstring serviceSid() {
  BYTE sid[SECURITY_MAX_SID_SIZE];
  wchar_t domain[256];
  DWORD size = sizeof(sid), count = 256;
  SID_NAME_USE use;
  require(LookupAccountNameW(nullptr, L"NT SERVICE\\CmbAttachmentReader", sid, &size,
    domain, &count, &use) != FALSE);
  return sidString(sid);
}

inline void checkRelease() {
  require(release::approved && strlen(release::signer) == 64 && strlen(release::parser) == 64 &&
    strlen(release::worker) == 64 && strlen(release::client) == 64 &&
    strlen(release::vips) == 64 && strlen(release::vipsCpp) == 64 &&
    strlen(release::sharp) == 64 && wstring(release::reader).starts_with(L"S-1-5-21-"));
}

inline DWORD verifyIdentity(HANDLE process, bool service) {
  require(WaitForSingleObject(process, 0) == WAIT_TIMEOUT);
  require(image(process) == installPath() + L"\\CmbAttachmentHost.exe");
  auto t = token(process);
  const DWORD session = number(t.get(), TokenSessionId);
  require(number(t.get(), TokenIsAppContainer) == 0);
  if (service) {
    require(session == 0 && user(t.get()) == serviceSid());
  } else {
    require(session && session != 0xffffffff && session == WTSGetActiveConsoleSessionId());
    require(number(t.get(), TokenElevation) == 0 && user(t.get()) == release::reader);
    wchar_t *data = nullptr;
    DWORD size = 0;
    require(WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session,
      WTSSessionInfoEx, &data, &size) != FALSE);
    std::unique_ptr<void, decltype(&WTSFreeMemory)> cleanup(data, WTSFreeMemory);
    require(size >= sizeof(WTSINFOEXW));
    auto details = reinterpret_cast<WTSINFOEXW*>(data);
    const auto &state = details->Data.WTSInfoExLevel1;
    require(details->Level == 1 && state.SessionId == session &&
      state.SessionState == WTSActive && state.SessionFlags == WTS_SESSIONSTATE_UNLOCK);
  }
  return session;
}

inline void verifyScm(DWORD pid) {
  using ScHandle = std::unique_ptr<std::remove_pointer_t<SC_HANDLE>, decltype(&CloseServiceHandle)>;
  ScHandle manager(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT), CloseServiceHandle);
  require(manager != nullptr);
  ScHandle service(OpenServiceW(manager.get(), serviceName, SERVICE_QUERY_STATUS), CloseServiceHandle);
  SERVICE_STATUS_PROCESS status{};
  DWORD count;
  require(service && QueryServiceStatusEx(service.get(), SC_STATUS_PROCESS_INFO,
    reinterpret_cast<BYTE*>(&status), sizeof(status), &count));
  require(status.dwCurrentState == SERVICE_RUNNING && status.dwProcessId == pid);
}

class Peer {
  HANDLE pipe;
  bool server;
  ULONG pid() const {
    ULONG value;
    require((server ? GetNamedPipeServerProcessId(pipe, &value) :
      GetNamedPipeClientProcessId(pipe, &value)) != FALSE);
    return value;
  }
public:
  Handle process;
  DWORD session;
  Peer(HANDLE channel, bool remoteIsServer) : pipe(channel), server(remoteIsServer),
    process(checked(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
      FALSE, pid()))), session(verifyIdentity(process.get(), server)) { recheck(); }
  void recheck() const {
    require(GetProcessId(process.get()) == pid() && verifyIdentity(process.get(), server) == session);
    require(verifyIdentity(GetCurrentProcess(), !server) != session);
    if (server) verifyScm(pid());
    else {
      ULONG clientSession;
      require(GetNamedPipeClientSessionId(pipe, &clientSession) && session == clientSession);
    }
  }
};
} // namespace cmb
