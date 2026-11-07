// Product helper protocol v2. This binary is called only by the trusted main process.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#pragma comment(lib, "OneCoreUAP.lib")
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <objbase.h>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cwctype>
#include <string>
#include <vector>

#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "ole32.lib")

namespace {
constexpr uint32_t kMaxRequest = 32768;
constexpr uint32_t kMaxLog = 10 * 1024 * 1024;
constexpr DWORD kReadyTimeoutMs = 30000;
struct Request {
  uint8_t kind = 0;
  uint32_t timeout = 0;
  std::wstring runId, runtime, entry, config;
  std::vector<std::wstring> tests;
};
struct Result { uint8_t status = 4; int32_t exitCode = -1; uint32_t elapsed = 0; bool truncated = false; };

bool readExact(HANDLE handle, void* output, DWORD length) {
  auto* cursor = static_cast<uint8_t*>(output);
  while (length) {
    DWORD count = 0;
    if (!ReadFile(handle, cursor, length, &count, nullptr) || !count) return false;
    cursor += count; length -= count;
  }
  return true;
}
bool writeExact(HANDLE handle, const void* input, DWORD length) {
  auto* cursor = static_cast<const uint8_t*>(input);
  while (length) {
    DWORD count = 0;
    if (!WriteFile(handle, cursor, length, &count, nullptr) || !count) return false;
    cursor += count; length -= count;
  }
  return true;
}
bool frame(char type, const void* data, uint32_t length) {
  uint8_t header[5] = { static_cast<uint8_t>(type), static_cast<uint8_t>(length),
    static_cast<uint8_t>(length >> 8), static_cast<uint8_t>(length >> 16), static_cast<uint8_t>(length >> 24) };
  HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
  return writeExact(output, header, sizeof(header)) && (length == 0 || writeExact(output, data, length));
}
std::string toUtf8(const std::wstring& value) {
  if (value.empty()) return {};
  const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
    static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (!length) return {};
  std::string output(length, '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), output.data(), length, nullptr, nullptr) != length) return {};
  return output;
}
std::wstring fromUtf8(const uint8_t* input, size_t length) {
  if (!length || length > 4096) return {};
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
    reinterpret_cast<const char*>(input), static_cast<int>(length), nullptr, 0);
  if (!size) return {};
  std::wstring output(size, L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
      reinterpret_cast<const char*>(input), static_cast<int>(length), output.data(), size) != size) return {};
  return output;
}
bool validRunId(const std::wstring& value) {
  if (value.size() != 36) return false;
  for (size_t i = 0; i < value.size(); ++i) {
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (value[i] != L'-') return false; }
    else if (!iswxdigit(value[i])) return false;
  }
  return true;
}
bool validRelative(const std::wstring& value) {
  if (value.empty() || value.size() > 1024 || value.front() == L'/' || value.find(L'\\') != std::wstring::npos) return false;
  std::wstring part;
  auto check = [](const std::wstring& segment) {
    if (segment.empty() || segment == L"." || segment == L".." || segment.back() == L'.' || segment.back() == L' ') return false;
    std::wstring lower = segment;
    std::transform(lower.begin(), lower.end(), lower.begin(), towlower);
    const std::wstring stem = lower.substr(0, lower.find(L'.'));
    if (stem == L"con" || stem == L"prn" || stem == L"aux" || stem == L"nul") return false;
    if (stem.size() == 4 && ((stem.substr(0, 3) == L"com") || (stem.substr(0, 3) == L"lpt")) &&
        stem[3] >= L'1' && stem[3] <= L'9') return false;
    return true;
  };
  for (const wchar_t c : value) {
    if (c == L'/') { if (!check(part)) return false; part.clear(); continue; }
    if (c < 32 || c == L':' || c == L'"' || c == L'<' || c == L'>' || c == L'|' || c == L'?' || c == L'*') return false;
    part.push_back(c);
  }
  return check(part);
}
bool parseRequest(Request& request) {
  uint8_t header[8]{};
  if (!readExact(GetStdHandle(STD_INPUT_HANDLE), header, sizeof(header)) ||
      std::string(reinterpret_cast<char*>(header), 4) != "KAR2") return false;
  const uint32_t size = uint32_t(header[4]) | (uint32_t(header[5]) << 8) |
    (uint32_t(header[6]) << 16) | (uint32_t(header[7]) << 24);
  if (size < 8 || size > kMaxRequest) return false;
  std::vector<uint8_t> bytes(size);
  if (!readExact(GetStdHandle(STD_INPUT_HANDLE), bytes.data(), size)) return false;
  size_t cursor = 0;
  auto readByte = [&]() -> int { return cursor < bytes.size() ? bytes[cursor++] : -1; };
  auto readNumber = [&]() -> uint32_t {
    if (cursor + 4 > bytes.size()) { cursor = bytes.size() + 1; return 0; }
    const uint32_t value = uint32_t(bytes[cursor]) | (uint32_t(bytes[cursor + 1]) << 8) |
      (uint32_t(bytes[cursor + 2]) << 16) | (uint32_t(bytes[cursor + 3]) << 24);
    cursor += 4; return value;
  };
  auto readString = [&](size_t maximum) -> std::wstring {
    if (cursor + 2 > bytes.size()) { cursor = bytes.size() + 1; return {}; }
    const size_t length = size_t(bytes[cursor]) | (size_t(bytes[cursor + 1]) << 8); cursor += 2;
    if (!length || length > maximum || cursor + length > bytes.size()) { cursor = bytes.size() + 1; return {}; }
    auto value = fromUtf8(bytes.data() + cursor, length); cursor += length; return value;
  };
  request.kind = static_cast<uint8_t>(readByte());
  request.timeout = readNumber();
  const int count = readByte();
  request.runId = readString(36); request.runtime = readString(4096);
  if (request.kind == 2) { request.entry = readString(1024); request.config = readString(1024); }
  if (count < 1 || count > 20) return false;
  for (int i = 0; i < count; ++i) request.tests.push_back(readString(1024));
  if (cursor != bytes.size() || (request.kind != 1 && request.kind != 2 && request.kind != 3) ||
      request.timeout < 1000 || request.timeout > 600000 || !validRunId(request.runId) ||
      request.runtime.size() < 3 || !iswalpha(request.runtime[0]) || request.runtime[1] != L':' ||
      (request.runtime[2] != wchar_t(92) && request.runtime[2] != L'/') ||
      request.runtime.find(L'"') != std::wstring::npos || request.runtime.find(L"..") != std::wstring::npos ||
      (request.kind == 2 && (!validRelative(request.entry) || !validRelative(request.config)))) return false;
  for (const auto& test : request.tests) if (!validRelative(test)) return false;
  return true;
}
std::wstring quote(const std::wstring& value) {
  std::wstring output = L"\""; size_t slashes = 0;
  for (const wchar_t c : value) {
    if (c == wchar_t(92)) { ++slashes; continue; }
    if (c == L'"') { output.append(slashes * 2 + 1, wchar_t(92)); output += L'"'; slashes = 0; continue; }
    output.append(slashes, wchar_t(92)); slashes = 0; output += c;
  }
  output.append(slashes * 2, wchar_t(92)); output += L'"'; return output;
}
std::wstring profileName(const std::wstring& runId) { return L"KAgentRun-" + runId; }
bool existsDirectory(const std::wstring& value) {
  const DWORD attributes = GetFileAttributesW(value.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY);
}
bool pollCommand(HANDLE input, char& command) {
  DWORD available = 0;
  if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) { command = 'C'; return true; }
  if (!available) return false;
  if (!readExact(input, &command, 1)) command = 'C';
  return true;
}
bool waitForStart(DWORD timeout) {
  HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  const ULONGLONG deadline = GetTickCount64() + timeout;
  while (GetTickCount64() < deadline) {
    char command = 0;
    if (pollCommand(input, command)) return command == 'S';
    Sleep(50);
  }
  return false;
}

bool userSid(std::vector<uint8_t>& tokenBytes, PSID& sid) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  tokenBytes.resize(size);
  const bool okay = size && GetTokenInformation(token, TokenUser, tokenBytes.data(), size, &size);
  CloseHandle(token);
  if (okay) sid = reinterpret_cast<TOKEN_USER*>(tokenBytes.data())->User.Sid;
  return okay;
}
std::wstring extendedPath(const std::wstring& file) {
  return file.rfind(L"\\\\?\\", 0) == 0 ? file : L"\\\\?\\" + file;
}
bool reparseWithinSnapshot(const std::wstring& file, const std::wstring& source) {
  HANDLE handle = CreateFileW(extendedPath(file).c_str(), FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return false;
  const DWORD length = GetFinalPathNameByHandleW(handle, nullptr, 0, FILE_NAME_NORMALIZED);
  std::wstring target(length, L'\0');
  const DWORD written = length && length <= 32768
    ? GetFinalPathNameByHandleW(handle, target.data(), length, FILE_NAME_NORMALIZED) : 0;
  CloseHandle(handle);
  if (!written || written >= length) return false;
  target.resize(written);
  const auto base = extendedPath(source);
  return target.size() > base.size() && target[base.size()] == L'\\' &&
    CompareStringOrdinal(target.c_str(), static_cast<int>(base.size()),
      base.c_str(), static_cast<int>(base.size()), TRUE) == CSTR_EQUAL;
}
bool readOnlyAcl(const std::wstring& file, bool directory, bool reparse, PSID appSid, PSID ownerSid) {
  EXPLICIT_ACCESSW rules[2]{};
  rules[0].grfAccessPermissions = FILE_ALL_ACCESS;
  rules[0].grfAccessMode = GRANT_ACCESS;
  rules[0].grfInheritance = directory && !reparse ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
  rules[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
  rules[0].Trustee.TrusteeType = TRUSTEE_IS_USER;
  rules[0].Trustee.ptstrName = reinterpret_cast<LPWSTR>(ownerSid);
  rules[1].grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
  rules[1].grfAccessMode = GRANT_ACCESS;
  rules[1].grfInheritance = rules[0].grfInheritance;
  rules[1].Trustee.TrusteeForm = TRUSTEE_IS_SID;
  rules[1].Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
  rules[1].Trustee.ptstrName = reinterpret_cast<LPWSTR>(appSid);
  PACL acl = nullptr;
  if (SetEntriesInAclW(2, rules, nullptr, &acl) != ERROR_SUCCESS) return false;
  DWORD flags = FILE_FLAG_BACKUP_SEMANTICS | (reparse ? FILE_FLAG_OPEN_REPARSE_POINT : 0);
  HANDLE handle = CreateFileW(extendedPath(file).c_str(), WRITE_DAC | READ_CONTROL | FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, flags, nullptr);
  DWORD error = handle == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
  if (handle != INVALID_HANDLE_VALUE && !directory && !reparse) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(handle, &info) || info.nNumberOfLinks != 1)
      error = ERROR_ACCESS_DENIED;
  }
  if (handle != INVALID_HANDLE_VALUE && error == ERROR_SUCCESS)
    error = SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
      nullptr, nullptr, acl, nullptr);
  if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
  LocalFree(acl);
  return error == ERROR_SUCCESS;
}
void sendError(const char* code);
bool lockTree(const std::wstring& root, const std::wstring& source, PSID appSid, PSID ownerSid, int depth = 0) {
  if (depth > 40) { sendError("snapshot_acl_depth"); return false; }
  const DWORD attributes = GetFileAttributesW(extendedPath(root).c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES) {
    sendError("snapshot_acl_attributes"); return false;
  }
  const bool directory = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
  const bool reparse = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
  if (reparse && (!directory || !reparseWithinSnapshot(root, source))) {
    sendError("snapshot_reparse_escape"); return false;
  }
  if (directory && !reparse) {
    WIN32_FIND_DATAW item{};
    HANDLE find = FindFirstFileW((extendedPath(root) + L"\\*").c_str(), &item);
    if (find != INVALID_HANDLE_VALUE) {
      do {
        if (std::wstring(item.cFileName) == L"." || std::wstring(item.cFileName) == L"..") continue;
        if (!lockTree(root + L"\\" + item.cFileName, source, appSid, ownerSid, depth + 1)) {
          FindClose(find); return false;
        }
      } while (FindNextFileW(find, &item));
      FindClose(find);
    } else if (GetLastError() != ERROR_FILE_NOT_FOUND) {
      sendError("snapshot_acl_listing"); return false;
    }
  }
  if (!readOnlyAcl(root, directory, reparse, appSid, ownerSid)) {
    sendError("snapshot_acl_unavailable");
    return false;
  }
  return true;
}
std::wstring commandLine(const Request& request, const std::wstring& source) {
  std::wstring command = quote(request.runtime) + L" --preserve-symlinks --preserve-symlinks-main ";
  if (request.kind == 1) command += L"--test-isolation=none --test";
  else if (request.kind == 3) command += L"--experimental-test-isolation=none --test";
  else command += quote(source + L"\\" + request.entry) +
    L" run --config " + quote(request.config) +
    L" --configLoader native --pool=threads --maxWorkers=1 --fileParallelism=false";
  for (const auto& test : request.tests) command += L" " + quote(test);
  return command;
}
std::wstring environment(const std::wstring& scratch) {
  std::wstring result;
  for (const wchar_t* name : { L"SystemRoot", L"LOCALAPPDATA" }) {
    wchar_t value[32768]{};
    const DWORD size = GetEnvironmentVariableW(name, value, 32768);
    if (size && size < 32768) { result += name; result += L'='; result += value; result.push_back(L'\0'); }
  }
  for (const wchar_t* name : { L"TEMP", L"TMP" }) {
    result += name; result += L'='; result += scratch; result.push_back(L'\0');
  }
  result.push_back(L'\0');
  return result;
}
void sendDone(const Result& result) {
  uint8_t bytes[10] = { result.status,
    static_cast<uint8_t>(result.exitCode), static_cast<uint8_t>(result.exitCode >> 8),
    static_cast<uint8_t>(result.exitCode >> 16), static_cast<uint8_t>(result.exitCode >> 24),
    static_cast<uint8_t>(result.elapsed), static_cast<uint8_t>(result.elapsed >> 8),
    static_cast<uint8_t>(result.elapsed >> 16), static_cast<uint8_t>(result.elapsed >> 24),
    static_cast<uint8_t>(result.truncated ? 1 : 0) };
  frame('D', bytes, sizeof(bytes));
}
void sendError(const char* code) { frame('E', code, static_cast<uint32_t>(strlen(code))); }

Result runChild(const Request& request, const std::wstring& source, const std::wstring& scratch, PSID appSid) {
  Result result;
  HANDLE readPipe = INVALID_HANDLE_VALUE, writePipe = INVALID_HANDLE_VALUE, inputNul = INVALID_HANDLE_VALUE;
  HANDLE job = nullptr;
  PROCESS_INFORMATION process{};
  LPPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr;
  PSID registrySid = nullptr;
  SECURITY_ATTRIBUTES inherited{}; inherited.nLength = sizeof(inherited); inherited.bInheritHandle = TRUE;
  do {
    if (!CreatePipe(&readPipe, &writePipe, &inherited, 0) ||
        !SetHandleInformation(readPipe, HANDLE_FLAG_INHERIT, 0)) break;
    inputNul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherited,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (inputNul == INVALID_HANDLE_VALUE) break;
    job = CreateJobObjectW(nullptr, nullptr);
    if (!job) break;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) break;
    SIZE_T length = 0;
    InitializeProcThreadAttributeList(nullptr, 3, 0, &length);
    attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, length));
    if (!attributes || !InitializeProcThreadAttributeList(attributes, 3, 0, &length)) break;
    PSID* groupSids = nullptr; DWORD groupCount = 0;
    PSID* capabilitySids = nullptr; DWORD capabilityCount = 0;
    const BOOL derived = DeriveCapabilitySidsFromName(L"registryRead", &groupSids, &groupCount,
      &capabilitySids, &capabilityCount);
    if (groupSids) {
      for (DWORD i = 0; i < groupCount; ++i) LocalFree(groupSids[i]);
      LocalFree(groupSids);
    }
    if (derived && capabilityCount == 1 && capabilitySids) {
      registrySid = capabilitySids[0];
      capabilitySids[0] = nullptr;
    }
    if (capabilitySids) {
      for (DWORD i = 0; i < capabilityCount; ++i) LocalFree(capabilitySids[i]);
      LocalFree(capabilitySids);
    }
    if (!registrySid) break;
    SID_AND_ATTRIBUTES registryCapability{ registrySid, SE_GROUP_ENABLED };
    SECURITY_CAPABILITIES capabilities{}; capabilities.AppContainerSid = appSid;
    capabilities.Capabilities = &registryCapability; capabilities.CapabilityCount = 1;
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof(capabilities), nullptr, nullptr)) break;
    // LPAC opts out of the shared All Application Packages SID. An ordinary
    // AppContainer can start host services whose ACL grants that group access.
    DWORD allPackagesPolicy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
        &allPackagesPolicy, sizeof(allPackagesPolicy), nullptr, nullptr)) break;
    HANDLE handles[] = { writePipe, inputNul };
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handles, sizeof(handles), nullptr, nullptr)) break;
    STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inputNul;
    startup.StartupInfo.hStdOutput = writePipe;
    startup.StartupInfo.hStdError = writePipe;
    startup.lpAttributeList = attributes;
    auto command = commandLine(request, source);
    auto env = environment(scratch);
    if (!CreateProcessW(request.runtime.c_str(), command.data(), nullptr, nullptr, TRUE,
        CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
        env.data(), source.c_str(), &startup.StartupInfo, &process)) break;
    if (!AssignProcessToJobObject(job, process.hProcess)) {
      TerminateProcess(process.hProcess, 1); break;
    }
    if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
      TerminateJobObject(job, 1); break;
    }
    CloseHandle(writePipe); writePipe = INVALID_HANDLE_VALUE;
    CloseHandle(inputNul); inputNul = INVALID_HANDLE_VALUE;
    const ULONGLONG started = GetTickCount64();
    uint32_t captured = 0;
    bool disconnected = false;
    while (true) {
      DWORD available = 0;
      while (PeekNamedPipe(readPipe, nullptr, 0, nullptr, &available, nullptr) && available) {
        uint8_t buffer[16384]; DWORD received = 0;
        if (!ReadFile(readPipe, buffer, std::min<DWORD>(available, sizeof(buffer)), &received, nullptr) || !received) break;
        const uint32_t kept = std::min<uint32_t>(received, kMaxLog - captured);
        if (kept && !frame('L', buffer, kept)) disconnected = true;
        captured += kept;
        if (kept < received) result.truncated = true;
        available = 0;
      }
      if (disconnected) { result.status = 2; break; }
      const DWORD wait = WaitForSingleObject(process.hProcess, 20);
      if (wait == WAIT_OBJECT_0) {
        DWORD code = 0;
        if (!GetExitCodeProcess(process.hProcess, &code)) break;
        result.status = 0; result.exitCode = static_cast<int32_t>(code); break;
      }
      if (wait != WAIT_TIMEOUT) break;
      const ULONGLONG elapsed = GetTickCount64() - started;
      if (elapsed >= request.timeout) { result.status = 1; break; }
      char control = 0;
      if (pollCommand(GetStdHandle(STD_INPUT_HANDLE), control)) { result.status = 2; break; }
    }
    result.elapsed = static_cast<uint32_t>(std::min<ULONGLONG>(GetTickCount64() - started, UINT32_MAX));
    if (result.status != 0) {
      const BOOL terminated = TerminateJobObject(job, 1);
      const DWORD cleaned = WaitForSingleObject(process.hProcess, 2000);
      if (!terminated || cleaned != WAIT_OBJECT_0) result.status = 3;
    }
    DWORD available = 0;
    while (PeekNamedPipe(readPipe, nullptr, 0, nullptr, &available, nullptr) && available) {
      uint8_t buffer[16384]; DWORD received = 0;
      if (!ReadFile(readPipe, buffer, std::min<DWORD>(available, sizeof(buffer)), &received, nullptr) || !received) break;
      const uint32_t kept = std::min<uint32_t>(received, kMaxLog - captured);
      if (kept) frame('L', buffer, kept);
      captured += kept; if (kept < received) result.truncated = true;
    }
  } while (false);
  if (process.hThread) CloseHandle(process.hThread);
  if (process.hProcess) CloseHandle(process.hProcess);
  if (job) CloseHandle(job);
  if (attributes) { DeleteProcThreadAttributeList(attributes); HeapFree(GetProcessHeap(), 0, attributes); }
  if (registrySid) LocalFree(registrySid);
  if (inputNul != INVALID_HANDLE_VALUE) CloseHandle(inputNul);
  if (writePipe != INVALID_HANDLE_VALUE) CloseHandle(writePipe);
  if (readPipe != INVALID_HANDLE_VALUE) CloseHandle(readPipe);
  return result;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--self-test") {
    const char name[] = "KAR2 runner-windows x64";
    return writeExact(GetStdHandle(STD_OUTPUT_HANDLE), name, sizeof(name) - 1) ? 0 : 1;
  }
  if (argc == 3 && std::wstring(argv[1]) == L"--cleanup" && validRunId(argv[2])) {
    const HRESULT result = DeleteAppContainerProfile(profileName(argv[2]).c_str());
    return SUCCEEDED(result) || HRESULT_CODE(result) == ERROR_NOT_FOUND ? 0 : 1;
  }
  if (argc != 1) return 2;
  Request request;
  if (!parseRequest(request)) { sendError("invalid_request"); sendDone(Result{}); return 2; }
  const std::wstring name = profileName(request.runId);
  PSID appSid = nullptr;
  const HRESULT created = CreateAppContainerProfile(name.c_str(), L"KAgent run", L"Isolated verification", nullptr, 0, &appSid);
  if (FAILED(created)) { sendError("profile_unavailable"); sendDone(Result{}); return 3; }
  LPWSTR sidText = nullptr;
  PWSTR folder = nullptr;
  Result result;
  do {
    if (!ConvertSidToStringSidW(appSid, &sidText) ||
        FAILED(GetAppContainerFolderPath(sidText, &folder))) break;
    const std::wstring scratch = std::wstring(folder) + L"\\scratch";
    if (!CreateDirectoryW(scratch.c_str(), nullptr)) break;
    const std::string ready = toUtf8(folder);
    if (ready.empty() || ready.size() > 4096 || !frame('R', ready.data(), static_cast<uint32_t>(ready.size()))) break;
    if (!waitForStart(kReadyTimeoutMs)) { result.status = 2; break; }
    const std::wstring source = std::wstring(folder) + L"\\snapshot";
    if (!existsDirectory(source)) { sendError("snapshot_missing"); break; }
    std::vector<uint8_t> tokenBytes; PSID ownerSid = nullptr;
    if (!userSid(tokenBytes, ownerSid)) { sendError("snapshot_user_sid_unavailable"); break; }
    if (!lockTree(source, source, appSid, ownerSid)) break;
    result = runChild(request, source, scratch, appSid);
    if (result.status == 4) sendError("process_launch_unavailable");
  } while (false);
  if (folder) CoTaskMemFree(folder);
  if (sidText) LocalFree(sidText);
  if (appSid) FreeSid(appSid);
  const HRESULT deleted = DeleteAppContainerProfile(name.c_str());
  if (FAILED(deleted)) result.status = 3;
  sendDone(result);
  return result.status == 3 ? 5 : 0;
}
