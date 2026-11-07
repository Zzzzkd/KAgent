// P2-03 research probe only. This executable is not connected to the agent.
// It deliberately launches only Node --version under AppContainer + Job.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <objbase.h>
#include <iostream>
#include <string>
#include <vector>

#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "ole32.lib")

static void report(const wchar_t* step, DWORD error) {
  std::wcerr << step << L" failed: " << error << std::endl;
}

int wmain(int argc, wchar_t** argv) {
  if (argc < 4 || (argc > 6 && argc != 7 && argc != 8 && argc != 9)) {
    std::wcerr << L"Usage: runner-probe.exe <absolute-node.exe> <cwd> <new-output-file> [env-names] [scratch] [node-test | node-hang | vitest | probe-script outside-file loopback-port]" << std::endl;
    return 2;
  }
  const std::wstring name = L"KAgentProbe-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
  PSID appSid = nullptr;
  const HRESULT profile = CreateAppContainerProfile(name.c_str(), L"KAgent probe", L"Temporary isolation probe", nullptr, 0, &appSid);
  if (FAILED(profile)) {
    report(L"CreateAppContainerProfile", HRESULT_CODE(profile));
    return 3;
  }
  LPWSTR sidText = nullptr;
  PWSTR profileFolder = nullptr;
  if (ConvertSidToStringSidW(appSid, &sidText)) {
    const HRESULT folderResult = GetAppContainerFolderPath(sidText, &profileFolder);
    if (SUCCEEDED(folderResult)) std::wcout << L"profile_folder=" << profileFolder << std::endl;
    else report(L"GetAppContainerFolderPath", HRESULT_CODE(folderResult));
  }
  int result = 1;
  HANDLE output = INVALID_HANDLE_VALUE;
  HANDLE input = INVALID_HANDLE_VALUE;
  HANDLE job = nullptr;
  PROCESS_INFORMATION process{};
  LPPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr;
  do {
    std::wstring processCwd = argv[2];
    std::wstring processScript = argc == 9 ? argv[6] : L"";
    std::wstring scratch = argc >= 6 ? argv[5] : L"";
    const bool vitest = argc == 8 && std::wstring(argv[6]) == L"vitest";
    if (argc == 9 || (argc == 7 && std::wstring(argv[6]) == L"node-test") || vitest) {
      if (!profileFolder) { std::wcerr << L"No AppContainer profile folder" << std::endl; break; }
      processCwd = std::wstring(profileFolder) + L"\\snapshot";
      scratch = std::wstring(profileFolder) + L"\\scratch";
      if ((!vitest && !CreateDirectoryW(processCwd.c_str(), nullptr)) || !CreateDirectoryW(scratch.c_str(), nullptr)) {
        report(L"Prepare profile snapshot", GetLastError());
        break;
      }
      if (vitest) {
        const std::wstring ready = std::wstring(profileFolder) + L"\\ready";
        bool prepared = false;
        for (int i = 0; i < 200; ++i) {
          if (GetFileAttributesW(ready.c_str()) != INVALID_FILE_ATTRIBUTES) { prepared = true; break; }
          Sleep(100);
        }
        const DWORD snapshotAttributes = GetFileAttributesW(processCwd.c_str());
        if (!prepared || snapshotAttributes == INVALID_FILE_ATTRIBUTES ||
            !(snapshotAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
          std::wcerr << L"Vitest probe snapshot unavailable" << std::endl; break;
        }
      } else if (argc == 9) {
        processScript = processCwd + L"\\probe-child.cjs";
        if (!CopyFileW(argv[6], processScript.c_str(), TRUE) ||
            !CopyFileW(argv[1], (processCwd + L"\\node.exe").c_str(), TRUE) ||
            !CopyFileW((std::wstring(argv[2]) + L"\\source.txt").c_str(),
              (processCwd + L"\\source.txt").c_str(), TRUE)) {
          report(L"Copy probe files", GetLastError()); break;
        }
      } else {
        const std::wstring src = processCwd + L"\\src";
        const std::wstring test = processCwd + L"\\test";
        if (!CreateDirectoryW(src.c_str(), nullptr) || !CreateDirectoryW(test.c_str(), nullptr) ||
            !CopyFileW((std::wstring(argv[2]) + L"\\src\\solution.cjs").c_str(), (src + L"\\solution.cjs").c_str(), TRUE) ||
            !CopyFileW((std::wstring(argv[2]) + L"\\test\\solution.test.cjs").c_str(), (test + L"\\solution.test.cjs").c_str(), TRUE)) {
          report(L"Copy test fixture", GetLastError()); break;
        }
      }
    }
    SECURITY_ATTRIBUTES inherit{};
    inherit.nLength = sizeof(inherit);
    inherit.bInheritHandle = TRUE;
    output = CreateFileW(argv[3], GENERIC_WRITE, 0, &inherit, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (output == INVALID_HANDLE_VALUE) { report(L"CreateFile(output)", GetLastError()); break; }
    input = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (input == INVALID_HANDLE_VALUE) { report(L"CreateFile(NUL)", GetLastError()); break; }

    job = CreateJobObjectW(nullptr, nullptr);
    if (!job) { report(L"CreateJobObject", GetLastError()); break; }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
      report(L"SetInformationJobObject", GetLastError()); break;
    }

    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
    attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
    if (!attributes || !InitializeProcThreadAttributeList(attributes, 2, 0, &bytes)) {
      report(L"InitializeProcThreadAttributeList", GetLastError()); break;
    }
    SECURITY_CAPABILITIES capabilities{};
    capabilities.AppContainerSid = appSid;
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
          &capabilities, sizeof(capabilities), nullptr, nullptr)) {
      report(L"UpdateProcThreadAttribute(security)", GetLastError()); break;
    }
    HANDLE handles[] = { output, input };
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          handles, sizeof(handles), nullptr, nullptr)) {
      report(L"UpdateProcThreadAttribute(handles)", GetLastError()); break;
    }
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input;
    startup.StartupInfo.hStdOutput = output;
    startup.StartupInfo.hStdError = output;
    startup.lpAttributeList = attributes;

    // Diagnostic allowlist. The first SystemRoot-only attempt returned 203;
    // narrow this list after the launch requirement is identified.
    std::wstring environment;
    const std::wstring chosen = argc >= 5 ? L";" + std::wstring(argv[4]) + L";" : L"";
    for (const wchar_t* envName : { L"SystemRoot", L"windir", L"TEMP", L"TMP", L"USERPROFILE",
                                 L"LOCALAPPDATA", L"APPDATA", L"HOMEDRIVE", L"HOMEPATH", L"PATH", L"ComSpec" }) {
      if (argc >= 5 && chosen.find(L";" + std::wstring(envName) + L";") == std::wstring::npos) continue;
      wchar_t value[32768]{};
      const DWORD length = GetEnvironmentVariableW(envName, value, 32768);
      if (length && length < 32768) {
        environment += envName;
        environment += L'=';
        // Windows appends Packages/<profile>/AC to LOCALAPPDATA for the child.
        // The full probe uses the host base so that the child resolves its own
        // private AppContainer folder; argc==6 retains the launch diagnostic.
        environment += ((argc == 6 && std::wstring(envName) == L"LOCALAPPDATA") ||
          (vitest && (std::wstring(envName) == L"TEMP" || std::wstring(envName) == L"TMP"))) ? scratch : value;
        environment.push_back(L'\0');
      }
    }
    if (vitest) { environment += L"NODE_DEBUG=child_process"; environment.push_back(L'\0'); }
    environment.push_back(L'\0');
    std::wstring command = L"\"" + std::wstring(argv[1]) + L"\" --version";
    if (argc == 9) {
      command = L"\"" + std::wstring(argv[1]) + L"\" --preserve-symlinks-main \"" + processScript + L"\" \"" +
        argv[7] + L"\" " + argv[8];
    }
    if (argc == 7 || vitest) {
      if (std::wstring(argv[6]) == L"node-test") {
        command = L"\"" + std::wstring(argv[1]) +
          L"\" --preserve-symlinks --preserve-symlinks-main --test-isolation=none --test test\\solution.test.cjs";
      } else if (std::wstring(argv[6]) == L"vitest") {
        command = L"\"" + std::wstring(argv[1]) + L"\" --preserve-symlinks --preserve-symlinks-main \"" +
          processCwd + L"\\" + argv[7] +
          L"\" run --config vitest.config.mjs --configLoader native --pool=threads --maxWorkers=1 --fileParallelism=false test\\simple.test.ts";
      } else if (std::wstring(argv[6]) == L"node-hang") {
        command = L"\"" + std::wstring(argv[1]) + L"\" -e \"setInterval(() => {}, 1000)\"";
      } else {
        std::wcerr << L"Unknown probe mode" << std::endl;
        break;
      }
    }
    if (!CreateProcessW(argv[1], command.data(), nullptr, nullptr, TRUE,
          CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
          environment.data(), processCwd.c_str(), &startup.StartupInfo, &process)) {
      report(L"CreateProcess(AppContainer)", GetLastError()); break;
    }
    if (!AssignProcessToJobObject(job, process.hProcess)) {
      report(L"AssignProcessToJobObject", GetLastError());
      TerminateProcess(process.hProcess, 1);
      break;
    }
    if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
      report(L"ResumeThread", GetLastError());
      TerminateJobObject(job, 1);
      break;
    }
    const DWORD wait = WaitForSingleObject(process.hProcess, vitest ? 10000 : 5000);
    if (wait != WAIT_OBJECT_0) {
      report(L"WaitForSingleObject", wait == WAIT_TIMEOUT ? WAIT_TIMEOUT : GetLastError());
      const BOOL terminated = TerminateJobObject(job, 1);
      const DWORD cleanup = WaitForSingleObject(process.hProcess, 2000);
      std::wcout << L"cleanup_confirmed=" << (terminated && cleanup == WAIT_OBJECT_0 ? 1 : 0) << std::endl;
      break;
    }
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(process.hProcess, &exitCode)) {
      report(L"GetExitCodeProcess", GetLastError()); break;
    }
    std::wcout << L"child_exit=" << exitCode << L" job_assigned=1 appcontainer=1" << std::endl;
    result = exitCode == 0 ? 0 : 4;
  } while (false);

  if (process.hThread) CloseHandle(process.hThread);
  if (process.hProcess) CloseHandle(process.hProcess);
  if (job) CloseHandle(job);
  if (attributes) { DeleteProcThreadAttributeList(attributes); HeapFree(GetProcessHeap(), 0, attributes); }
  if (input != INVALID_HANDLE_VALUE) CloseHandle(input);
  if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
  FreeSid(appSid);
  if (sidText) LocalFree(sidText);
  if (profileFolder) CoTaskMemFree(profileFolder);
  const HRESULT deleted = DeleteAppContainerProfile(name.c_str());
  if (FAILED(deleted)) report(L"DeleteAppContainerProfile", HRESULT_CODE(deleted));
  return result;
}
