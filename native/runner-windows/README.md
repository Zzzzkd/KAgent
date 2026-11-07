# Windows 受限执行原型

`probe.cpp` 是 P2-03 可行性探针：使用无额外能力的 AppContainer 令牌，挂起创建后将进程加入 kill-on-close Job，并显式限制继承句柄与环境变量。它接受开发者提供的测试夹具和路径，不能接到 Agent 工具或产品 IPC。

原型需要 MSVC Build Tools 与 Windows SDK。构建产物保存在被忽略的 `output/` 中。当前可复现步骤：先用 VS 的 `vcvars64.bat` 配置编译环境，编译 `probe.cpp` 到 `output/runner-probe.exe`；随后执行 `node tests/execution/run-probe.cjs`、`node tests/execution/run-node-test-probe.cjs` 与 `node tests/execution/run-cleanup-probe.cjs`。

固定 Vitest 离线导入与隔离夹具可另以 `KAGENT_PNPM_STORE_ROOT=<已填充的 pnpm v10 store>`、`KAGENT_APP_CONTAINER_PROBE=<output/runner-probe.exe 的绝对路径>` 运行 `pnpm exec vitest run tests/integration/pnpm-import.test.ts`。未设置环境变量时相应集成测试会跳过，不能算作隔离验证通过。该测试不会自动安装依赖。

这仍是原型门，当前结论与剩余限制见 [prototype-decision.md](prototype-decision.md)。这些是原型阶段尚未覆盖的项目；后文记录了产品 helper 的本机验证。远端 CI 与真实模型评测未完成前，模型命令工具保持关闭。

## 产品 helper（P2-09）

runner.cpp 是独立于研究探针的产品 helper；pnpm runner:build 使用 MSVC x64 静态运行库构建 output/runner-windows.exe，并生成 SHA-256 清单。dist:win 将二进制和清单放进安装包的 resources/runner/，afterPack 校验摘要并实际执行 --self-test。主进程适配层在 src/main/execution/windows-adapter.ts，内部验证配置、审批与记录已接通；生产启用仍受 P2-14/P2-15 门禁限制。

协议 KAR2 使用长度前缀请求与独立帧。helper 创建一次性 AppContainer profile，通知主进程私有路径；主进程拷贝已核验的快照后发启动字节。helper 对源快照递归设置只读 ACL，执行挂起创建的固定 Node 或 Vitest 配置，在恢复前挂入 kill-on-close Job，子进程 stdout/stderr 仅走日志帧；控制帧不能由测试输出伪造。日志保留上限 10 MiB，超时与取消均终止 Job 并核实进程结束。适配层在 helper 异常退出后调用受限 --cleanup 清理对应 UUID profile。

设置 KAGENT_NATIVE_RUNNER=<helper 绝对路径> 后执行 pnpm exec vitest run tests/integration/windows-runner.test.ts，可验证只读源、scratch 写入、污染输出、超时、取消和 helper 被杀后的清理。再设置 KAGENT_PNPM_STORE_ROOT=<当前安装实际填充的 pnpm store 版本目录> 运行 tests/integration/pnpm-import.test.ts 可验证固定 Vitest 夹具。打包副本也应以同样方式测试。未设置环境变量而跳过的用例不算通过。

2026-11-08 的本机补充门禁覆盖宿主文件、敏感环境变量、回环及非回环连接、子进程逃逸、宿主 hardlink、越界 junction 和 10 MiB 日志截断。依赖图中的长路径使用扩展路径 Win32 API，内部 junction 才可进入快照；helper 在调整 ACL 前拒绝普通文件 hardlink。KAR2 将 Node 22 的实验性单进程测试参数与 Node 24 的正式参数分开；Node 22.15.0 和 Node 24.18.0 下，源码 helper 与 NSIS 打包副本均分别有 14/14 项显式通过、0 跳过。本机结果不代替远端 CI；CI 已配置相同的 Node 22/24 矩阵，当前改动尚无远端结果。

此 helper 目前只覆盖受控 Node 22.15.0 / 24.18.0 与固定 Vitest 组合的本机验证。更广的工具链、更多宿主路径与间接启动攻击、远端 CI 和真实模型质量评测仍属于 P2-14/P2-15；全部门禁通过前命令工具保持关闭，不能将本机或打包成功写成整阶段验收。
