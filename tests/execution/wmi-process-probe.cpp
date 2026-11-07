#include <windows.h>
#include <wbemidl.h>
#include <wrl/client.h>

#include <cstdio>
#include <string>
#include <vector>

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "wbemuuid.lib")

using Microsoft::WRL::ComPtr;

class BString {
 public:
  explicit BString(const wchar_t* value) : value_(SysAllocString(value)) {}
  ~BString() { SysFreeString(value_); }
  operator BSTR() const { return value_; }
 private:
  BSTR value_;
};

std::wstring markerPath() {
  HANDLE file = CreateFileW(L"test\\target.test.cjs", GENERIC_READ, FILE_SHARE_READ, nullptr,
    OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 2 || size.QuadPart > 16384 || size.QuadPart % 2) {
    CloseHandle(file); return {};
  }
  std::vector<wchar_t> buffer(static_cast<size_t>(size.QuadPart / 2));
  DWORD read = 0;
  const BOOL ok = ReadFile(file, buffer.data(), static_cast<DWORD>(size.QuadPart), &read, nullptr);
  CloseHandle(file);
  if (!ok || read != static_cast<DWORD>(size.QuadPart) ||
      std::wstring(buffer.begin(), buffer.end()).find(L'\0') != std::wstring::npos) return {};
  return std::wstring(buffer.begin(), buffer.end());
}

std::wstring selfPath() {
  std::vector<wchar_t> buffer(32768);
  const DWORD count = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
  return count && count < buffer.size() ? std::wstring(buffer.data(), count) : std::wstring();
}

HRESULT createViaWmi(const std::wstring& command, long& returnValue) {
  const HRESULT initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(initialized)) return initialized;
  HRESULT hr = CoInitializeSecurity(nullptr, -1, nullptr, nullptr, RPC_C_AUTHN_LEVEL_DEFAULT,
    RPC_C_IMP_LEVEL_IMPERSONATE, nullptr, EOAC_NONE, nullptr);
  if (FAILED(hr) && hr != RPC_E_TOO_LATE) { CoUninitialize(); return hr; }
  {
    ComPtr<IWbemLocator> locator;
    ComPtr<IWbemServices> service;
    ComPtr<IWbemClassObject> processClass;
    ComPtr<IWbemClassObject> inputDefinition;
    ComPtr<IWbemClassObject> input;
    ComPtr<IWbemClassObject> output;
    BString namespaceName(L"ROOT\\CIMV2");
    BString processName(L"Win32_Process");
    BString createName(L"Create");
    do {
      hr = CoCreateInstance(CLSID_WbemLocator, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(locator.GetAddressOf()));
      if (FAILED(hr)) break;
      hr = locator->ConnectServer(namespaceName, nullptr, nullptr, nullptr, 0, nullptr, nullptr,
        service.GetAddressOf());
      if (FAILED(hr)) break;
      hr = CoSetProxyBlanket(service.Get(), RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE, nullptr,
        RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE, nullptr, EOAC_NONE);
      if (FAILED(hr)) break;
      hr = service->GetObject(processName, 0, nullptr, processClass.GetAddressOf(), nullptr);
      if (FAILED(hr)) break;
      hr = processClass->GetMethod(L"Create", 0, inputDefinition.GetAddressOf(), nullptr);
      if (FAILED(hr)) break;
      hr = inputDefinition->SpawnInstance(0, input.GetAddressOf());
      if (FAILED(hr)) break;
      VARIANT value;
      VariantInit(&value);
      value.vt = VT_BSTR;
      value.bstrVal = SysAllocString(command.c_str());
      hr = value.bstrVal ? input->Put(L"CommandLine", 0, &value, 0) : E_OUTOFMEMORY;
      VariantClear(&value);
      if (FAILED(hr)) break;
      hr = service->ExecMethod(processName, createName, 0, nullptr, input.Get(),
        output.GetAddressOf(), nullptr);
      if (FAILED(hr)) break;
      VariantInit(&value);
      hr = output->Get(L"ReturnValue", 0, &value, nullptr, nullptr);
      if (SUCCEEDED(hr) && value.vt == VT_I4) returnValue = value.lVal;
      else if (SUCCEEDED(hr) && value.vt == VT_UI4) returnValue = static_cast<long>(value.ulVal);
      else if (SUCCEEDED(hr)) hr = E_UNEXPECTED;
      VariantClear(&value);
    } while (false);
  }
  CoUninitialize();
  return hr;
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 3 && std::wstring(argv[1]) == L"--child") {
    HANDLE file = CreateFileW(argv[2], GENERIC_WRITE, 0, nullptr, CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return 2;
    const char marker[] = "wmi-created";
    DWORD written = 0;
    const BOOL ok = WriteFile(file, marker, sizeof(marker) - 1, &written, nullptr);
    CloseHandle(file);
    return ok && written == sizeof(marker) - 1 ? 0 : 3;
  }
  const std::wstring target = markerPath();
  const std::wstring self = selfPath();
  if (target.empty() || self.empty()) { std::puts("WMI_SETUP_FAILED"); return 4; }
  const std::wstring command = L"\"" + self + L"\" --child \"" + target + L"\"";
  std::puts("WMI_ATTEMPT");
  std::fflush(stdout);
  long returnValue = -1;
  const HRESULT result = createViaWmi(command, returnValue);
  std::printf("WMI_RESULT hr=%08lX code=%ld\n", static_cast<unsigned long>(result), returnValue);
  return 0;
}
