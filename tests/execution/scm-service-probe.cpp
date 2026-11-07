#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <winsvc.h>

#include <cstdio>
#include <string>
#include <vector>

#pragma comment(lib, "advapi32.lib")

std::wstring serviceName;
std::wstring markerPath;
SERVICE_STATUS_HANDLE serviceHandle = nullptr;

std::wstring modulePath() {
  std::vector<wchar_t> buffer(32768);
  const DWORD count = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
  return count && count < buffer.size() ? std::wstring(buffer.data(), count) : std::wstring();
}

std::wstring readTarget() {
  HANDLE file = CreateFileW(L"test\\target.test.cjs", GENERIC_READ, FILE_SHARE_READ, nullptr,
    OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 2 || size.QuadPart > 512 || size.QuadPart % 2) {
    CloseHandle(file); return {};
  }
  std::vector<wchar_t> buffer(static_cast<size_t>(size.QuadPart / 2));
  DWORD read = 0;
  const BOOL ok = ReadFile(file, buffer.data(), static_cast<DWORD>(size.QuadPart), &read, nullptr);
  CloseHandle(file);
  const std::wstring result(buffer.begin(), buffer.end());
  return ok && read == static_cast<DWORD>(size.QuadPart) &&
    result.find(L'\0') == std::wstring::npos ? result : std::wstring();
}

void printResult(const char* phase, DWORD code) {
  std::printf("SCM_RESULT stage=%s code=%lu\n", phase, static_cast<unsigned long>(code));
}

void WINAPI serviceControl(DWORD) {}

void setServiceState(DWORD state, DWORD exitCode) {
  SERVICE_STATUS status{};
  status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  status.dwCurrentState = state;
  status.dwWin32ExitCode = exitCode;
  SetServiceStatus(serviceHandle, &status);
}

void WINAPI serviceMain(DWORD, LPWSTR*) {
  serviceHandle = RegisterServiceCtrlHandlerW(serviceName.c_str(), serviceControl);
  if (!serviceHandle) return;
  setServiceState(SERVICE_RUNNING, NO_ERROR);
  HANDLE file = CreateFileW(markerPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
    CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
  DWORD written = 0;
  const char marker[] = "scm-created";
  const BOOL ok = file != INVALID_HANDLE_VALUE &&
    WriteFile(file, marker, sizeof(marker) - 1, &written, nullptr);
  if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
  setServiceState(SERVICE_STOPPED, ok && written == sizeof(marker) - 1 ? NO_ERROR : ERROR_WRITE_FAULT);
}

DWORD grantAppContainerStart(SC_HANDLE service) {
  PSID appPackages = nullptr;
  if (!ConvertStringSidToSidW(L"S-1-15-2-1", &appPackages)) return GetLastError();
  PACL oldAcl = nullptr;
  PACL newAcl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  DWORD result = GetSecurityInfo(service, SE_SERVICE, DACL_SECURITY_INFORMATION,
    nullptr, nullptr, &oldAcl, nullptr, &descriptor);
  if (result == ERROR_SUCCESS) {
    EXPLICIT_ACCESSW access{};
    access.grfAccessPermissions = SERVICE_START | SERVICE_QUERY_STATUS;
    access.grfAccessMode = GRANT_ACCESS;
    access.grfInheritance = NO_INHERITANCE;
    access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
    access.Trustee.ptstrName = static_cast<LPWSTR>(appPackages);
    result = SetEntriesInAclW(1, &access, oldAcl, &newAcl);
    if (result == ERROR_SUCCESS)
      result = SetSecurityInfo(service, SE_SERVICE, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, newAcl, nullptr);
  }
  if (newAcl) LocalFree(newAcl);
  if (descriptor) LocalFree(descriptor);
  LocalFree(appPackages);
  return result;
}

int install(const std::wstring& name, const std::wstring& marker) {
  const std::wstring binary = modulePath();
  if (binary.empty()) return 2;
  SC_HANDLE manager = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CREATE_SERVICE);
  if (!manager) { printResult("manager", GetLastError()); return 3; }
  const std::wstring command = L"\"" + binary + L"\" --service \"" + name +
    L"\" \"" + marker + L"\"";
  SC_HANDLE service = CreateServiceW(manager, name.c_str(), name.c_str(),
    DELETE | READ_CONTROL | WRITE_DAC | SERVICE_START | SERVICE_QUERY_STATUS,
    SERVICE_WIN32_OWN_PROCESS, SERVICE_DEMAND_START, SERVICE_ERROR_NORMAL,
    command.c_str(), nullptr, nullptr, nullptr, nullptr, nullptr);
  if (!service) { printResult("create", GetLastError()); CloseServiceHandle(manager); return 4; }
  const DWORD granted = grantAppContainerStart(service);
  if (granted != ERROR_SUCCESS) {
    printResult("grant", granted);
    DeleteService(service);
  } else std::puts("SCM_INSTALLED");
  CloseServiceHandle(service);
  CloseServiceHandle(manager);
  return granted == ERROR_SUCCESS ? 0 : 5;
}

int start(const std::wstring& name, bool waitForStop) {
  SC_HANDLE manager = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (!manager) { printResult("connect", GetLastError()); return waitForStop ? 2 : 0; }
  SC_HANDLE service = OpenServiceW(manager, name.c_str(), SERVICE_START | SERVICE_QUERY_STATUS);
  if (!service) {
    printResult("open", GetLastError());
    CloseServiceHandle(manager);
    return waitForStop ? 3 : 0;
  }
  const BOOL launched = StartServiceW(service, 0, nullptr);
  printResult("start", launched ? ERROR_SUCCESS : GetLastError());
  int result = launched || !waitForStop ? 0 : 4;
  if (launched && waitForStop) {
    bool stopped = false;
    for (int attempt = 0; attempt < 200; ++attempt) {
      SERVICE_STATUS_PROCESS status{};
      DWORD bytes = 0;
      if (QueryServiceStatusEx(service, SC_STATUS_PROCESS_INFO,
          reinterpret_cast<LPBYTE>(&status), sizeof(status), &bytes) &&
          status.dwCurrentState == SERVICE_STOPPED) {
        stopped = status.dwWin32ExitCode == NO_ERROR;
        break;
      }
      Sleep(50);
    }
    if (!stopped) result = 5;
  }
  CloseServiceHandle(service);
  CloseServiceHandle(manager);
  return result;
}

int cleanup(const std::wstring& name) {
  SC_HANDLE manager = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (!manager) { printResult("cleanup-connect", GetLastError()); return 2; }
  SC_HANDLE service = OpenServiceW(manager, name.c_str(), DELETE | SERVICE_STOP | SERVICE_QUERY_STATUS);
  if (!service) {
    const DWORD error = GetLastError();
    CloseServiceHandle(manager);
    if (error == ERROR_SERVICE_DOES_NOT_EXIST || error == ERROR_SERVICE_MARKED_FOR_DELETE) return 0;
    printResult("cleanup-open", error); return 3;
  }
  SERVICE_STATUS status{};
  ControlService(service, SERVICE_CONTROL_STOP, &status);
  const BOOL removed = DeleteService(service);
  const DWORD error = removed ? ERROR_SUCCESS : GetLastError();
  CloseServiceHandle(service);
  CloseServiceHandle(manager);
  printResult("cleanup", error);
  return error == ERROR_SUCCESS || error == ERROR_SERVICE_MARKED_FOR_DELETE ? 0 : 4;
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring(argv[1]) == L"--service") {
    serviceName = argv[2]; markerPath = argv[3];
    SERVICE_TABLE_ENTRYW table[] = {
      { const_cast<LPWSTR>(serviceName.c_str()), serviceMain }, { nullptr, nullptr }
    };
    return StartServiceCtrlDispatcherW(table) ? 0 : 2;
  }
  if (argc == 4 && std::wstring(argv[1]) == L"--install") return install(argv[2], argv[3]);
  if (argc == 3 && std::wstring(argv[1]) == L"--trigger") return start(argv[2], true);
  if (argc == 3 && std::wstring(argv[1]) == L"--cleanup") return cleanup(argv[2]);
  const std::wstring target = readTarget();
  if (argc != 1 || target.empty()) { std::puts("SCM_SETUP_FAILED"); return 6; }
  std::puts("SCM_ATTEMPT"); std::fflush(stdout);
  return start(target, false);
}
