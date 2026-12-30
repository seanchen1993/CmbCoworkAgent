#pragma once
#include "identity.hpp"
#include <set>

namespace cmb {
enum class Area { Program, Parser, Vault };

inline void verifyAcl(const wstring& path, Area area) {
  noRedirect(path);
  PACL acl;
  PSID owner;
  PSECURITY_DESCRIPTOR raw;
  require(GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT,
    OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner,
    nullptr, &acl, nullptr, &raw) == ERROR_SUCCESS);
  Local cleanup(raw, LocalFree);
  require(acl != nullptr && owner != nullptr);
  const auto service = serviceSid();
  const auto package = sidString(parserSid().get());
  auto admin = [](PSID value) {
    return IsWellKnownSid(value, WinLocalSystemSid) ||
      IsWellKnownSid(value, WinBuiltinAdministratorsSid);
  };
  require(admin(owner));
  for (WORD i = 0; i < acl->AceCount; ++i) {
    void* rawAce;
    require(GetAce(acl, i, &rawAce) != FALSE);
    auto entry = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
    require(entry->Header.AceType == ACCESS_ALLOWED_ACE_TYPE);
    PSID sid = &entry->SidStart;
    if (admin(sid)) continue;
    const auto name = sidString(sid);
    if (area == Area::Vault) require(name == service);
    else {
      require(name == service || name == release::reader ||
        (area == Area::Parser && name == package));
      require(!(entry->Mask & ~(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)));
    }
  }
}

inline void exactContents(const wstring &path, std::set<wstring> expected) {
  WIN32_FIND_DATAW item;
  HANDLE scan = FindFirstFileW((path + L"\\*").c_str(), &item);
  require(scan != INVALID_HANDLE_VALUE);
  std::unique_ptr<void, decltype(&FindClose)> cleanup(scan, FindClose);
  do {
    const wstring name(item.cFileName);
    if (name != L"." && name != L"..") {
      require(!(item.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT));
      require(expected.erase(name) == 1);
    }
  } while (FindNextFileW(scan, &item));
  require(GetLastError() == ERROR_NO_MORE_FILES && expected.empty());
}

// Exact release manifests are part of the signed host. Native Node dependencies
// are pinned byte-for-byte, including unmodified upstream binaries without a PE
// signature. Keep file handles open to deny write/delete sharing while in use.
inline std::vector<Handle> lockPackage(const wstring &root) {
  const auto parser = root + L"\\Parser";
  verifyAcl(root, Area::Program);
  verifyAcl(root + L"\\Vault", Area::Vault);
  verifyAcl(root + L"\\Vault\\policy.json", Area::Vault);
  verifyAcl(parser, Area::Parser);
  exactContents(root, {L"CmbAttachmentHost.exe", L"CmbAttachmentClient.exe",
    L"CmbAttachmentWorker.exe", L"Parser", L"Vault"});
  exactContents(parser, {L"CmbAttachmentParser.exe", L"libvips-42.dll",
    L"libvips-cpp-8.17.3.dll", L"sharp-win32-x64.node"});
  std::vector<Handle> files;
  auto lock = [&](const wchar_t* relative, Area area, const char* digest, bool exe) {
    auto path = root + relative;
    verifyAcl(path, area);
    files.push_back(lockImage(path, digest, exe));
  };
  lock(L"\\CmbAttachmentHost.exe", Area::Program, nullptr, true);
  lock(L"\\CmbAttachmentClient.exe", Area::Program, release::client, true);
  lock(L"\\CmbAttachmentWorker.exe", Area::Program, release::worker, true);
  lock(L"\\Parser\\CmbAttachmentParser.exe", Area::Parser, release::parser, true);
  lock(L"\\Parser\\libvips-42.dll", Area::Parser, release::vips, false);
  lock(L"\\Parser\\libvips-cpp-8.17.3.dll", Area::Parser, release::vipsCpp, false);
  lock(L"\\Parser\\sharp-win32-x64.node", Area::Parser, release::sharp, false);
  return files;
}
} // namespace cmb
