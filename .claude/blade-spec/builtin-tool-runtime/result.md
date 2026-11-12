# 内置工具运行时统一化 — 实施与验证报告

日期：2026-11-11 更新。T-001 至 T-012 全部完成；P4-00 已按原预算和新包完整门禁关闭 T-012。当前证据见文末“2026-11-11 收尾结论”；以下首次回归数据按原日期保留。公开发布仍受五项未验阻断约束。

## 已落地的结构

桌面生产路径为 `DesktopBackend → 运行级 ToolCatalog / ToolHostContext → Agent Loop → ToolExecutor → 工具包 / 宿主服务`。

| 模块 | 实际职责 |
|---|---|
| `src/main/tools/registry.ts` | 注册校验、重复 ID 拒绝、会话可见性、定义预算、不可变快照、资源释放 |
| `src/main/tools/executor.ts` | 整批参数预校验、逐项执行、授权、取消、审计、固定错误码、结果归一化 |
| `src/main/tools/host-context.ts` | 按工具权限提供受限工作区、审批和验证能力 |
| `src/main/tools/audit.ts` | 从当前目录解析 canonical ID，持久化工具事实后再发布事件 |
| `src/main/tools/builtins/index.ts` | 静态注册三个内置工具包，创建并释放运行级目录 |
| `src/main/tools/builtins/workspace.ts` | `list_files`、`read_file`、`search_files` |
| `src/main/tools/builtins/changes.ts` | `propose_file_change`、`propose_file_patch` |
| `src/main/tools/builtins/verification.ts` | `run_verification`，限定可信 profile，提供受限日志证据 |
| `src/main/app/tool-file-approval.ts` | 提案准备、三档审批、人工等待、真实写入和 unknown 处理 |
| `src/main/tools/legacy-runtime.ts` | 旧 AgentTool / approveTool 接口的兼容适配，同样经过执行器 |
| `src/shared/tool-id.ts` | 注册表和存储共享的工具 ID 格式约束 |

`DesktopBackend` 已移除工具 Schema 和按模型工具名分派权限、审批、审计的旧分支。`ReadContext` 使用 `contextRetention/contextFormat`；`RunCoordinator` 使用 `semantic/ToolFact`。兼容工具名称映射保留在兼容适配层。

增加复用现有宿主能力的内置工具时，定义注册项并加入工具包即可进入统一流水线；新增权限或宿主能力时，仍须显式扩展受限宿主接口和对应测试。本次没有动态下载、任意代码加载、热插拔或第三方插件沙箱。

## 保留的执行约束

- ask / smart / full、敏感路径、挂起审批取消、提案版本、路径 / 链接 / 大小限制、恢复副本和写租约继续复用现有实现。
- 整批调用先校验；Loop 逐项推进，预算超限、验证停止或审计异常后不会继续启动后续调用。
- 已开始的写入等待真实结果。取消不能覆盖已经确认的应用结果；无法确认的副作用记为 unknown，启动恢复继续沿用既有逻辑。
- 工具审计只保存受限 ID、权限、状态和结果码，不保存参数、路径、正文、原始异常或凭据。结构化业务事实与验证日志不属于审计字段。
- SQLite 从当前 v18 升到 v19：用长度 / 格式约束替换工具名枚举，保留历史 ID、审批策略、unknown、排序和外键；实际 v18 受限旧库升级及重复打开已验证。

## 验证结果（2026-11-10 首次回归）

以下数字属于 2026-11-10 首次整轮回归，包含当时的重构和已有工作区增量，不能解释为本次新增了 983 项测试；最新结果见文末。

| 验证 | 结果 | 证据 |
|---|---|---|
| `pnpm typecheck` | 通过 | 交付门禁报告 |
| 新增工具测试显式类型检查 | 通过 | `pnpm exec tsc --noEmit -p tests/tool-runtime.tsconfig.json` |
| 全量 Vitest | 983 项：968 通过、0 失败、15 跳过 | `output/builtin-tool-runtime-delivery/vitest.json` |
| 评测夹具及其类型检查 | 通过 | 交付门禁报告 |
| 隔离与入口守卫 | 通过 | 交付门禁报告 |
| Node SQLite 原生绑定探针 | 通过 | 交付门禁报告 |
| 真实 Electron 主进程 runtime | 成功；11 个进程场景及 2 项文件核对通过 | `output/runtime-1794283274014/results.json` |
| `pnpm build` | 通过，已生成生产 main / preload / renderer | 本轮命令输出 |
| 响应式四视口 | 通过，含搜索弹窗打开及明暗主题切换 | `output/responsive-2026-11-10/responsive-results.json` |
| 交互性能 | **未通过**：历史首屏 p95 278ms，门槛 200ms；面板切换 42ms / 200ms，输入 26ms / 50ms，页面错误 0 | `output/interaction-2026-11-10/interaction-results.json` |
| 安装升级 | 本轮跳过，未使用旧 dist 包代替本轮验证 | 门禁参数 `--skip installer-upgrade` |
| 真实桌面按钮操作 / 真实模型 | 本轮未执行 | runtime 和 mock renderer 不覆盖这些路径 |

交付门禁证据：`output/builtin-tool-runtime-delivery/delivery-manifest.partial.json`、`gate-report.partial.json` 和 `history/`。安装升级被跳过，因此输出为 partial；交互性能失败仍保留在清单中。

15 项跳过项分布于 `pnpm-import.test.ts`（2）、`verification-service.test.ts`（1）、`windows-runner.test.ts`（11）、`product-verification.test.ts`（1），涉及可选离线包 / 原生隔离 runner 环境。没有把跳过项计入通过数，也没有据此证明完整生产隔离验证可用。生产验证环境入口仍保持既有关闭状态。

## 本轮收尾修正

- 恢复零参数 `createSession()` 的 IPC 调用兼容。
- 将供应商弹窗现有颜色 / 阴影数值迁入语义 token；布局守卫检查两列及可收缩约束，适配现有 224px 设计。
- 为三个性能构建脚本补图片 / 字体 loader。
- 响应式驱动改为打开当前搜索弹窗；交互驱动等会话就绪后操作，并在工作区会话加载完整历史后测试审查面板和输入。
- 新增 `tests/tool-runtime.tsconfig.json`，覆盖生产 tsconfig 未包含的新工具测试；修正测试桩的 ToolResult 返回类型。

## T-012 首次未关闭的原因（历史）

交互性能的历史首屏仍超过既有 200ms 门槛，阈值未调整。

首次默认 Edge 136 测得 294ms；换回历史基线使用的 Chromium 156.0.8078.4 后仍为 278ms。另以相同 Chromium、相同夹具对照仓库 HEAD 渲染源码，首屏 p95 为 182ms。对照只在 `output/` 隔离目录构建，没有覆盖当前源码。

证据：`output/builtin-tool-runtime-diagnostics/baseline/history-results.json`；当前源码的 CPU 采样及逐次值在 `output/builtin-tool-runtime-diagnostics/`，采样轮 p95 为 289ms。对照表明当前渲染改动存在性能差异；该测试使用 mock bridge，不执行主进程工具运行时。尚未通过这个对照确定具体是哪一处界面改动导致超标。

后续关闭 T-012 必须处理或明确裁定这项性能回归，再按原阈值重跑 `interaction:ui` 和交付门禁。不能将当前报告写成“交付门禁全绿”。既有发布未验项仍以 `docs/第三阶段/未验项清单.json` 为准。

该报告随后随 `363ae0a` 提交，原“未提交”叙述不再适用。2026-11-11 收尾保留现有工作区增量，没有新增提交或推送；`docs/红线规范.md` 及基线未修改。

## 2026-11-11 收尾结论

P4-00 修复历史布局和流式重复计算，并用当前源码新生成的未签名包重新验收。完整交付门禁 9/9 通过；全量 Vitest 1219/1234 通过、0 失败、15 可选环境跳过。历史首屏 / 面板 / 输入 p95 为 109/42/16ms（原预算 200/200/50）；1000 历史流式 p95 16.0ms，符合原 16ms 预算，余量有限。

实际 v10 兼容与真实 v19→20 覆盖安装、旧事实及备份、安装内容摘要和卸载均通过；T-012 已关闭。真实 Electron 主进程、构建、类型、夹具、入口和原生模块结果也已对应当前源码核对。真实桌面三档按钮验收及真实模型未在本轮执行，五项公开发布阻断继续保留。

最新总记录：`docs/第四阶段/P4-00-收尾记录.md`；权威门禁：`output/phase4-preflight/delivery/delivery-manifest.json`；安装摘要：`output/phase4-preflight/installation-manifest.json`。早期失败与跳过证据保留为历史记录，不计作通过。
