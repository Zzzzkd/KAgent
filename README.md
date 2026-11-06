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

功能范围及验收标准见[开发计划](开发计划.md)，当前重要风险见[安全限制](docs/安全限制.md)，隔离环境中的手工验收步骤见[测试指南](docs/测试指南.md)。请勿将模型密钥提交到项目或聊天记录；模型请求会将相关上下文发送给配置的服务提供商。
