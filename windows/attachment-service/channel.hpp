#pragma once
#include "identity.hpp"

namespace cmb {
// The two hosts run under different identities. Permit only liveness, image and
// token queries by the other principal, never memory, injection or handle duplication.
inline void grantQuery(HANDLE object, DWORD access, PSID sid) {
  PACL current = nullptr, updated = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  require(GetSecurityInfo(object, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION,
    nullptr, nullptr, &current, nullptr, &descriptor) == ERROR_SUCCESS);
  Local original(descriptor, LocalFree);
  require(current != nullptr);
  EXPLICIT_ACCESSW entry{};
  entry.grfAccessPermissions = access;
  entry.grfAccessMode = GRANT_ACCESS;
  BuildTrusteeWithSidW(&entry.Trustee, sid);
  require(SetEntriesInAclW(1, &entry, current, &updated) == ERROR_SUCCESS);
  Local replacement(updated, LocalFree);
  require(SetSecurityInfo(object, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION,
    nullptr, nullptr, updated, nullptr) == ERROR_SUCCESS);
}
inline void mutualQueries(const wstring &peerSid) {
  PSID sid;
  require(ConvertStringSidToSidW(peerSid.c_str(), &sid) != FALSE);
  Local memory(sid, LocalFree);
  HANDLE raw;
  require(OpenProcessToken(GetCurrentProcess(), READ_CONTROL | WRITE_DAC, &raw) != FALSE);
  Handle current(raw);
  grantQuery(current.get(), TOKEN_QUERY, sid);
  grantQuery(GetCurrentProcess(), PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, sid);
}

inline Handle serverPipe(const wstring &name, const wstring &owner, const wstring &client) {
  // No FILE_CREATE_PIPE_INSTANCE for clients (included in generic write).
  wstring acl = L"D:P(A;;GA;;;" + owner + L")(A;;0x00100003;;;" + client + L")";
  PSECURITY_DESCRIPTOR descriptor;
  require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
    acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr) != FALSE);
  Local data(descriptor, LocalFree);
  SECURITY_ATTRIBUTES sa{sizeof(sa), descriptor, FALSE};
  return checked(CreateNamedPipeW(name.c_str(),
    PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
    PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, &sa));
}

inline Handle clientPipe(const wstring &name) {
  return checked(CreateFileW(name.c_str(), FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE,
    0, nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
}

inline void connect(HANDLE pipe) {
  require(ConnectNamedPipe(pipe, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED);
}
} // namespace cmb
