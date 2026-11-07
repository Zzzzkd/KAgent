# KAgent

KAgent 是正在开发中的 Windows 桌面 Agent。当前原型已接入模型、工作区、聊天、文件工具和逐次修改审批，但尚未完成端到端、安全及安装验收；请勿在敏感或不可信工作区使用。

## 开发

需要独立的 Node.js 22（推荐 `.nvmrc` 中的 22.15.0）及 pnpm 10.34.5。不要使用 DSH Desktop 提供的 `node.cmd`：它实际运行 Electron，原生模块 ABI 与普通 Node.js 不同。在 PowerShell 中确认 `node -p "process.execPath"` 指向独立 `node.exe`，`node -p "process.versions.electron"` 输出 `undefined`，并确保独立 Node 所在目录在 PATH 中排在 DSH 的包装器之前。可用 Corepack 启用项目固定版本的 pnpm。Windows 从源码编译时还需要 Python 和 Visual Studio C++ 构建工具。

```powershell
pnpm install --frozen-lockfile
pnpm native:electron  # 供 Electron 开发运行
pnpm dev
```

本地 HTTPS 后端集成测试还需要 Python 3 和 `cryptography`；它使用临时证书及仅限本机的测试服务，不是 Electron 桌面端到端测试。

SQLite 原生模块使用的 Node ABI 与 Electron ABI 不同，切换运行环境需要重建：Node 单元测试前执行 `pnpm native:node`，然后 `pnpm test`；Electron 开发运行前执行 `pnpm native:electron`。打包使用 `pnpm dist:win`：打包钩子强制为目标 Electron 重建 SQLite，避免 Node 重建后遗留的 `.forge-meta` 使 electron-rebuild 错误跳过；随后使用打包后的 Electron 和应用文件加载原生绑定并执行内存数据库查询，失败则中止安装包生成。打包完成后不要再用旧产物替代通过验证的安装包；打包后如需运行 Node 测试，须再次执行 `pnpm native:node`。若 Windows 账户无法创建符号链接导致签名工具解压失败，可通过 `pnpm exec electron-builder --win nsis "--config.win.signAndEditExecutable=false"` 生成仅供测试的未签名安装包。未签名包不应用作正式发布。`pnpm build` 仅构建应用代码。

若只需运行测试、不想反复重建原生模块，可让 Electron 二进制以纯 Node 模式执行同一套 Vitest（ABI 133 与 `pnpm native:electron` 的产物一致，无需切换 ABI）：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& .\node_modules\.bin\electron.cmd .\node_modules\vitest\vitest.mjs run
Remove-Item Env:\ELECTRON_RUN_AS_NODE
```

Git Bash 下对应 `ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron ./node_modules/vitest/vitest.mjs run`。此方式不修改任何原生模块，跑完仍可直接启动 Electron 开发模式。

## 会话与工作区

侧边栏只有一个「＋ 新建会话」。新会话默认不绑定工作区：只能对话，不注册任何文件工具，也不会读取本地文件。需要读写文件时，在输入区顶部的「未绑定工作区」或左下角「＋」打开目录选择，由主进程弹出目录对话框并校验目录后一次性绑定，之后该会话才启用文件读取与逐次修改审批。顶栏只显示当前工作区与安全状态，不重复放操作按钮。

绑定是单向的：已绑定、已有工具或审批记录、或任务仍在运行时都不能再绑定或更换目录，需要新建会话。渲染进程只能指定会话 ID，不能向主进程提供目录路径。已有的「纯聊天会话」无需迁移，未绑定状态就是空的工作区路径。

## 模型配置

「模型设置」可添加多个命名配置（配置名称、HTTPS API 地址、模型名称、密钥），逐项测试连接、设为新会话默认或删除。每个会话在输入区左下角可单独选择配置；新建会话会记录当时的默认配置，之后更改默认不影响已有会话。

旧版单模型配置（`settings.json` + `secret.bin`）在首次启动时自动导入为第一项，密钥不会重新加密或迁移。多配置保存在 `model-profiles.json`，每个配置的密钥单独加密保存；更换 API 地址时必须重新输入或明确清除密钥，避免旧凭据被发往新地址。删除配置会同时清除其密钥文件并解绑引用它的会话。

功能范围及验收标准见[开发计划](开发计划.md)，当前重要风险见[安全限制](docs/安全限制.md)，隔离环境中的手工验收步骤见[测试指南](docs/测试指南.md)。请勿将模型密钥提交到项目或聊天记录；模型请求会将相关上下文发送给配置的服务提供商。

## 审查修复状态（2026-11-07）

本批修复了审批原文展开后的控件裁切、慢历史加载下的重复用户消息、终态提案与已删会话缓存残留，以及停止应答过早解除等待的问题。修改文件前会在应用数据目录保存并校验原件副本；备份失败或配额已满时停止修改，写入失败则保留供人工导出核对，操作见[恢复指南](docs/安全限制.md)。恢复副本含明文原件，不是自动回滚或断电事务。

模型整文件提案限制为 8192 UTF-8 字节，仍受 48,000 字节总上下文预算限制；底层 1MiB 校验不是大文件编辑能力。输入区显示接收内容的模型服务域名。界面重载会取消任务，已开始的写入须等待落定，不恢复活动流式任务。

验证：43 个测试文件 / 516 用例、32 项隔离与路径检查、类型检查和生产构建通过；两种窗口下的审批及慢历史竞态回归通过。性能入口 `pnpm perf:ui` 的环境配置见[测试指南](docs/测试指南.md)，结果包含源码哈希和环境信息，属于 mock renderer 基准。

当前仍是待验收原型。Electron 35.7.5 的升级、真实桌面 E2E、干净环境安装与故障恢复、Narrator 验收及 Windows CI 门禁仍列在开发计划中，不据此宣布可发布。
