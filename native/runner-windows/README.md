# Windows 受限执行原型

`probe.cpp` 是 P2-03 可行性探针：使用无额外能力的 AppContainer 令牌，挂起创建后将进程加入 kill-on-close Job，并显式限制继承句柄与环境变量。它接受开发者提供的测试夹具和路径，不能接到 Agent 工具或产品 IPC。

原型需要 MSVC Build Tools 与 Windows SDK。构建产物保存在被忽略的 `output/` 中。当前可复现步骤：先用 VS 的 `vcvars64.bat` 配置编译环境，编译 `probe.cpp` 到 `output/runner-probe.exe`；随后执行 `node tests/execution/run-probe.cjs`、`node tests/execution/run-node-test-probe.cjs` 与 `node tests/execution/run-cleanup-probe.cjs`。

固定 Vitest 离线导入与隔离夹具可另以 `KAGENT_PNPM_STORE_ROOT=<已填充的 pnpm v10 store>`、`KAGENT_APP_CONTAINER_PROBE=<output/runner-probe.exe 的绝对路径>` 运行 `pnpm exec vitest run tests/integration/pnpm-import.test.ts`。未设置环境变量时相应集成测试会跳过，不能算作隔离验证通过。该测试不会自动安装依赖。

这仍是原型门，当前结论与剩余限制见 [prototype-decision.md](prototype-decision.md)。这些是原型阶段尚未覆盖的项目；后文记录了产品 helper 的验证。远端 Windows CI 已通过目前的确定性门禁，但真实模型评测和最终安全审查未完成，模型命令工具默认保持关闭。

## 产品 helper（P2-09）

runner.cpp 是独立于研究探针的产品 helper；pnpm runner:build 使用 MSVC x64 静态运行库构建 output/runner-windows.exe，并生成 SHA-256 清单。dist:win 将二进制和清单放进安装包的 resources/runner/，afterPack 校验摘要并实际执行 --self-test。主进程适配层在 src/main/execution/windows-adapter.ts，内部验证配置、审批与记录已接通；生产启用仍受 P2-14/P2-15 门禁限制。

协议 KAR2 使用长度前缀请求与独立帧。helper 创建一次性 AppContainer profile，通知主进程私有路径；主进程拷贝已核验的快照后发启动字节。子进程以 LPAC（低权限 AppContainer）启动，退出 `All Application Packages` 的共享访问权限，仅添加固定 Node 初始化所需的 `registryRead` 能力；固定 Vitest 依赖副本避免解析 `localhost`，不增加网络能力。helper 对源快照递归设置只读 ACL，执行挂起创建的固定 Node 或 Vitest 配置，在恢复前挂入 kill-on-close Job，子进程 stdout/stderr 仅走日志帧；控制帧不能由测试输出伪造。日志保留上限 10 MiB，超时与取消均终止 Job 并核实进程结束。适配层在 helper 异常退出后调用受限 --cleanup 清理对应 UUID profile；helper 以独立进程组启动，在主进程异常消失时仍能观察控制管道断开并完成 Job/profile 清理。

设置 KAGENT_NATIVE_RUNNER=<helper 绝对路径> 后执行 pnpm exec vitest run tests/integration/windows-runner.test.ts，可验证只读源、scratch 写入、污染输出、超时、取消和 helper 被杀后的清理。再设置 KAGENT_PNPM_STORE_ROOT=<当前安装实际填充的 pnpm store 版本目录> 运行 tests/integration/pnpm-import.test.ts 可验证固定 Vitest 夹具。WMI 间接进程攻击还需先运行 `node tests/execution/build-wmi-probe.cjs`，再设置 `KAGENT_WMI_PROBE=<output/wmi-process-probe.exe 的绝对路径>`；父进程异常退出回归需先运行 `node tests/execution/build-abandon-verification.cjs`。这些测试入口只在开发和 CI 中使用，不进入安装包。打包副本也应以同样方式测试。未设置环境变量而跳过的用例不算通过。

2026-11-08 的门禁覆盖宿主文件、敏感环境变量、回环及非回环连接、直接子进程、WMI / SCM 间接启动、hardlink、越界 junction、输出洪水、超时、取消、helper 丢失及主进程异常退出。依赖图长路径通过扩展路径 Win32 API 处理，helper 在调整 ACL 前拒绝普通文件 hardlink。`2b9d79f` 的远端 Windows CI Run `42418388684` 中 Node 22/24 源码门禁各 17/17，Node 24 包内门禁 17/17，均无跳过；两作业、打包、静默安装 / 卸载均成功。旧版普通 AppContainer 在 Run `42417537704` 的 SCM 探针中双版本失败，不能将先前 16/16 视为已覆盖该边界。

服务控制攻击夹具先运行 `node tests/execution/build-scm-probe.cjs`，再将 `KAGENT_SCM_PROBE` 指向生成的二进制。测试在宿主创建并启动一次性服务作为阳性对照，再给该服务的 All Application Packages 组授予启动权限，确认 LPAC 受限进程不能借服务控制管理器启动它。宿主对照需要创建服务的管理员令牌；本机非提权运行可跳过，但 CI 必须显式运行且不能把跳过计为通过。服务和标记文件均在测试结束时清理。当前 CI 已在 Node 22/24 源码及 Node 24 包内完成这项探针。

此 helper 目前只覆盖受控 Node 22.15.0 / 24.18.0 与固定 Vitest 组合。更广的工具链、更多宿主路径、尚未覆盖的间接启动方式及真实模型质量评测仍属于 P2-14/P2-15；全部门禁通过前生产命令工具保持默认关闭，不能将本机或打包成功写成整阶段验收。
