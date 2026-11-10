# 内置工具运行时统一化 — 技术设计

> Spec: builtin-tool-runtime  
> 创建时间: 2026-11-09  
> 状态: T-001 至 T-011 已完成；T-012 回归与文档已执行，交互性能门禁未通过，保留进行中状态  
> 关联需求: requirements.md

## 架构决策

采用“内置能力注册化 + 统一执行器 + 运行级工具快照”的方案。`DesktopBackend` 只负责会话、模型、工作区、运行生命周期和宿主服务装配；工具定义移动到工具包；Agent Loop 只负责模型回合、上下文预算和调用顺序；授权、审计、取消与结果归一化由 `ToolExecutor` 统一完成。

本方案吸收 DeepSeekHarness 的插件化原则，但不直接引入动态插件加载。当前所有工具包都是编译进应用的受信任代码，后续若开放第三方插件，必须另行设计进程隔离和来源验证。

## 当前实施边界（2026-11-10）

- 桌面生产路径通过 `createBuiltinToolCatalog()` 注册三个工具包，生成每次运行独立、不可变的目录。纯聊天目录为空；验证工具要求可信 profile 和 verified 工具能力。
- `DesktopBackend` 只装配宿主：文件审批流程迁入 `app/tool-file-approval.ts`，复用 ChangeApprovalManager、恢复副本和 WriteLease；后端不再包含工具 Schema 或根据工具名分派权限、审批、审计的分支。
- 原生目录与旧 AgentTool 调用均通过 ToolExecutor。旧接口的名称兼容约定只留在 legacy-runtime.ts，未开放动态代码加载。
- ReadContext 只使用 contextRetention/contextFormat；RunCoordinator 依据 semantic 与 ToolFact 统计修改、验证和 stale。验证日志以受限 details 进入模型上下文，不进入审计。ToolFact 不包含日志正文。
- SQLite 当前为 v19：在现有 v18 之后新增迁移，以格式和长度约束替换 tool_calls.name 的硬编码枚举，保留 ID、排序、审批策略、unknown 和外键。模型原始未知名称统一审计为 unknown；可执行名称由注册表目录限定。
- SQLite 开始与结束事实分别把 tool_calls、run_tool_calls、RunEvent 写入同一事务；UI 通知只能在相应持久化之后发生。文件审批结果未知时，审批/文件变更先记 unknown，执行器负责结束工具审计。
- 已开始的写入等待真实结果；即使此时收到取消，执行器及运行摘要仍保留已知结果。未开始的后续工具不执行。批量参数全部校验后，再由 Loop 逐项推进，以便在上下文超限或验证停止规则触发时阻止后续调用。
- ToolCatalog 使用资源租约；运行在 finally 中先释放目录，再等待 registry.dispose()。所有工具均为编译进应用的受信任代码，此设计不构成第三方代码沙箱。
- 类型检查、构建与专项回归已通过；T-012 的全量结果和交付限制记录于 result.md。

## 目标架构

```mermaid
flowchart TB
  UI[React UI] --> IPC[受限 Preload / IPC]
  IPC --> APP[DesktopBackend\n会话与运行生命周期]
  APP --> BUILD[ToolComposition\n按会话创建运行快照]
  BUILD --> REG[ToolRegistry\n注册 / 去重 / 可见性]
  REG --> WPACK[WorkspaceToolPack]
  REG --> CPACK[FileChangeToolPack]
  REG --> VPACK[VerificationToolPack]
  APP --> LOOP[Agent Loop\n模型回合与上下文预算]
  LOOP --> EXEC[ToolExecutor\n校验 / 授权 / 执行 / 归一化]
  EXEC --> AUDIT[ToolAuditRecorder]
  EXEC --> GATE[ApprovalGate]
  EXEC --> HANDLER[Tool Handler]
  HANDLER --> WS[Workspace / Patch / Recovery]
  HANDLER --> VER[VerificationService]
  LOOP --> PROVIDER[Provider]
  AUDIT --> STORE[SQLite Run / Tool / Approval Facts]
  EXEC --> EVENTS[Durable RunEvent Sink]
  EVENTS --> UI
```

## 模块设计

### `src/main/tools/types.ts`

定义不依赖 `DesktopBackend` 的工具契约。第一阶段仍可使用现有 `ChatCompletionTool` 和 Zod，但由适配层集中转换。

```ts
export type ToolId = string;
export type ToolSource = 'builtin' | 'trusted_plugin';
export type ToolSemantic = 'workspace_read' | 'workspace_change' | 'verification' | 'generic';
export type ToolContextRetention = 'evictable_read' | 'durable_fact' | 'full';

export interface ToolRegistration<A = unknown> {
  id: ToolId;
  apiVersion: 1;
  source: ToolSource;
  semantic: ToolSemantic;
  permission: ToolPermission;
  schema: Pick<ZodType<A, ZodTypeDef, unknown>, 'safeParse'>;
  definition: ReadonlyToolDefinition;
  contextRetention: ToolContextRetention;
  contextFormat?: 'file_chunk' | 'result_list' | 'opaque';
  availability?: (context: ToolAvailabilityContext) => boolean | ToolAvailability;
  invoke(this: void, context: ToolInvocationContext, args: A): Promise<ToolResult>;
  dispose?: () => void | Promise<void>;
}
```

约束：

- `id` 以小写字母开头，后续只允许小写字母、数字和下划线，长度 1–64；注册表验证，模型不能创建工具。
- `permission` 是宿主元数据，不能从请求参数读取。
- `semantic` 和 `contextRetention` 替代 `ReadContext`、`RunCoordinator` 对工具名称的硬编码分支。
- `invoke` 只能访问 `ToolInvocationContext` 暴露的窄接口，不能拿到 `DesktopBackend`、Electron、原始 IPC 或数据库连接。
- 发给模型的 JSON Schema 属于 `definition`，受上述大小上限约束；Zod Schema 只暴露绑定后的 `safeParse` 入口。注册表不度量 Zod 对象内存。

### `src/main/tools/registry.ts`

`ToolRegistry` 负责注册、去重、快照和释放，不执行工具，也不做审批。

```ts
export interface ToolRegistry {
  register(tool: ToolRegistration): Disposable;
  registerPack(pack: ToolPack, context: ToolAvailabilityContext): Disposable;
  snapshot(context: ToolAvailabilityContext): ToolCatalog;
  dispose(): Promise<void>;
}

export interface ToolCatalog {
  readonly version: string;
  readonly tools: readonly CatalogTool[];
  get(id: string): CatalogTool | undefined;
  definitions(): ChatCompletionTool[];
  dispose(): void;
}
```

每次运行开始时创建不可变 `ToolCatalog`。运行过程中不能热插拔工具，避免模型已经看到的工具定义与实际执行集合不一致。当前纯聊天目录为空；三个工具包依据工作区和工具能力元数据筛选；验证工具额外要求可信 profile 和已验证的模型工具调用能力。

### `src/main/tools/executor.ts`

目标是让 `ToolExecutor` 成为唯一工具调用入口，接收一个已验证的 `ToolCatalog` 和一个运行级 `ToolHostContext`。桌面端使用原生目录入口，旧接口也经兼容适配器进入同一执行器。

执行流程固定为：

1. 按调用名称解析注册项；未知名称直接返回 `unknown_tool`。
2. 解析 JSON 并执行 Zod 校验；批量调用先全部校验，任一失败则整批不产生副作用。
3. 创建 `tool_calls` 与 `run_tool_calls` 开始事实；持久化成功后才能发布对应 UI 事件。
4. 根据静态 `permission` 检查宿主是否绑定了相应能力；写入或验证能力缺失时拒绝调用。能力准入不表示用户已经批准，`auto / ask / deny` 决策仍由随后使用的文件审批服务或 VerificationService 在完成提案/快照准备后作出。
5. 执行工具实现；所有异步操作检查 `AbortSignal`。
6. 将异常转换为固定的安全错误码和用户可见文案，不把 SDK、文件系统、路径、参数、凭据或模型输出中的敏感内容写入审计。
7. 持久化真实结束状态，区分 `succeeded`、`failed`、`cancelled`、`unknown`。
8. 返回 `ToolExecution`，包含 `result`、权威执行 `status`、序列化结果、工具元数据和可选 `fatalError`。终态审计或事件失败不会覆盖已经确认的成功，但必须停止后续调用。成功后输出无法序列化时，仍保留成功状态和合法业务事实；有副作用的工具在此情形也停止运行。Agent Loop 使用这个权威状态，不能只看 `result.ok`。

执行器不负责上下文字节预算，但负责把结果标记为“可整理只读结果”或“必须保留事实”。这样上下文层不需要再维护工具名称集合。

### `src/main/tools/host-context.ts`

宿主上下文按最小能力拆分：

```ts
export interface ToolInvocationContext {
  sessionId: string;
  runId: string;
  toolCallId: string;
  signal: AbortSignal;
  workspace?: WorkspaceHandle;
  approval: ApprovalGate;
  verification?: VerificationBridge;
}
```

`ToolHostContext` 持有审计和事件接口，只有执行器能访问。`forInvocation()` 校验工具来自本运行目录，按静态权限返回窄能力：文件提案通过 `ApprovalGate.proposeFileChange()` / `proposeFilePatch()`；验证通过绑定的 `VerificationBridge` 在服务内部冻结快照后审批。只读工具拿到拒绝写入的 gate，验证工具只可使用冻结的 profile 集合。所有能力强制使用当前运行的取消信号。工具不能调用 `respondToApproval`，不能直接写 SQLite，也不能读取密钥。

### 内置工具包

#### `src/main/tools/builtins/workspace.ts`

从 `DesktopBackend.sendMessage()` 移出的三个只读工具：

- `list_files`：`workspace_read`、`read`、`evictable_read`
- `read_file`：`workspace_read`、`read`、`evictable_read`
- `search_files`：`workspace_read`、`read`、`evictable_read`

读取工具直接调用现有 `listFiles`、`readFileChunk`、`searchFiles`，保留路径、链接、版本、大小、超时和信号限制。

#### `src/main/tools/builtins/changes.ts`

从 `DesktopBackend.sendMessage()` 移出的两个文件提案工具：

- `propose_file_change`：`workspace_change`、`file_write`、`durable_fact`
- `propose_file_patch`：`workspace_change`、`file_write`、`durable_fact`

修改工具分别调用 `ApprovalGate.proposeFileChange()` 和 `proposeFilePatch()`。宿主适配器 `app/tool-file-approval.ts` 准备不可变提案、处理三档审批并交给现有 `ChangeApprovalManager`；恢复副本、版本检查、写租约和实际写入继续由现有实现负责。工具包不复制这些安全逻辑。

#### `src/main/tools/builtins/verification.ts`

把 `run_verification` 从 `RunCoordinator` 中变成一个带 `verification` 语义的注册项。它只接收可信的 `profileId`，不接收命令、路径、环境变量或运行时路径。快照、profile digest、审批、隔离 runner、日志和 stale/unknown 判断继续由 `VerificationService` 完成。

验证服务在冻结快照后请求审批；审批和验证业务事实仍由现有服务持久化。`ToolExecutor` 统一记录工具开始、结束及其事件，避免在 `RunCoordinator` 中按名称分支。

## Agent Loop 改造

`runAgent()` 保留模型流式解析、批量调用原子校验、步数预算、上下文预算和取消传播，但不再直接持有 `AgentTool[]` 的执行分支。目标接口为：

```ts
interface AgentOptions {
  provider: Provider;
  messages: ChatCompletionMessageParam[];
  runtime?: { catalog: ToolCatalog; createHost(signal: AbortSignal): ToolHostContext };
  tools?: AgentTool[]; // 兼容调用方
  approveTool?: ApprovalCallback; // 兼容调用方
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}
```

`tools`、`approveTool` 的兼容适配器保留在 `legacy-runtime.ts`，供旧调用方使用；桌面生产入口已直接传入运行级 `runtime`。两条入口均使用同一个执行器。

`ReadContext` 接收 `contextRetention` 和 `contextFormat` 元数据；`run-coordinator.ts` 消费 `ToolSemantic` 与结构化 `ToolFact`，不再通过 `propose_file_patch`、`run_verification` 等字符串判断业务语义。

## 授权与审计设计

### 文件修改

统一执行器只负责协调，实际写入仍走现有流程：

```text
工具参数校验
  → Workspace / Patch 预演
  → 生成 proposalVersion
  → 创建 approval + file_change + tool facts
  → ask / smart / full 决策
  → approved 后调用 ChangeApprovalManager.approve
  → 记录真实结果
```

`smart` 仍只基于规范化相对路径、操作类型和字节数；不得读取模型描述、文件指令或正文来改变决策。`full` 只改变人工询问，不移除路径、恢复、链接、大小、写租约和审计约束。

### 验证执行

验证工具仍必须使用预注册 profile。审批前冻结源快照和配置 digest；批准后运行可信 helper；结束后核对源文件和运行时是否仍匹配。验证通过只代表对应 fingerprint 的快照通过，后续修改自动使其 stale。

### 取消和未知结果

- 等待审批时取消：不开始副作用，审批状态为 `cancelled`。
- 进入写入或验证后取消：等待操作落定；若结果可确认，记录真实结果；若无法确认，工具和审批均为 `unknown`。
- 任何已知成功不能被后来的窗口关闭或 AbortSignal 覆盖。
- 应用重启时仍使用现有恢复逻辑，把 `started` 工具标成 `unknown`。

## SQLite 兼容策略

已实现幂等 schema v19 迁移（当前 v18 上递增）：

1. 保留旧 `tool_calls` 数据和旧 ID。
2. 将 `name` 的数据库约束从硬编码工具名单改为长度和格式边界。
3. 生产审计适配器从当前 `ToolCatalog` 解析 canonical ID，再调用 `beginRuntimeTool()`；未知模型名称只记 `unknown`。低层存储接口校验 ID 格式。
4. `AuditToolCall.name` 改为受限 `ToolId` 字符串，渲染器对未知历史 ID 显示通用工具名称。
5. `run_tool_calls` 继续保存 permission、status、resultCode，保持现有恢复和查询接口。

这样新增一个受信任内置工具时不必再次修改 SQLite 的硬编码 CHECK；工具是否可执行仍由注册表决定，审计词汇仍由应用加载的注册项限定。迁移必须补充旧库升级、重复执行和旧记录保留测试。

`SqliteStore` 在低层做 ToolId 格式校验，运行时审计适配器强制通过当前目录解析 canonical ID。存储接口仅供受信任宿主调用，不接受模型直接传值。

## DesktopBackend 收缩后的职责

`DesktopBackend.sendMessage()` 只保留：

1. 校验会话和 requestId。
2. 解析模型 profile 和工作区。
3. 创建 run、AbortController、事件事实宿主。
4. 创建运行级 `ToolHostContext` 和 `ToolCatalog`。
5. 调用 `runCoordinatedAgent()`。
6. 持久化消息、运行摘要和最终任务状态。
7. 在关闭、窗口失联和任务停止时协调取消。

它不再声明工具 Schema，不再按工具名称判断权限，不再直接处理写提案，也不再维护只读工具名单。

## 文件影响

### 新增文件

| 文件 | 作用 |
|---|---|
| `src/main/tools/types.ts` | 工具注册、目录、宿主上下文和执行结果契约 |
| `src/main/tools/host-context.ts` | 宿主能力窄接口 |
| `src/main/tools/executor.ts` | 统一校验、授权、执行、审计和结果归一化 |
| `src/main/tools/audit.ts` | `ToolAuditRecorder` 与运行事实适配 |
| `src/main/tools/builtins/workspace.ts` | 三个工作区只读工具 |
| `src/main/tools/builtins/changes.ts` | 两个文件提案工具 |
| `src/main/tools/builtins/verification.ts` | 受控验证工具 |
| `src/main/tools/builtins/index.ts` | 内置工具包唯一装配入口 |
| `src/main/app/tool-file-approval.ts` | 文件提案、审批与写入宿主适配 |
| `src/main/tools/legacy-runtime.ts` | 旧 AgentTool 接口兼容适配 |
| `tests/unit/tools/registry.test.ts` | 注册、去重、可见性和快照测试 |
| `tests/unit/tools/executor.test.ts` | 执行流水线、取消、异常和审计顺序测试 |
| `tests/unit/tools/builtins.test.ts` | 内置工具包契约测试 |
| `tests/integration/tool-runtime.test.ts` | 真实 SQLite / backend / 审批闭环测试 |

### 修改文件

| 文件 | 变更 |
|---|---|
| `src/main/tools/registry.ts` | 从 `defineTool()` 工厂升级为注册表和兼容适配器 |
| `src/main/agent/loop.ts` | 使用 `ToolCatalog` + `ToolExecutor`，保留迁移适配期接口 |
| `src/main/agent/read-context.ts` | 从名称集合改为工具元数据策略 |
| `src/main/agent/run-coordinator.ts` | 从工具名分支改为语义和结构化事实 |
| `src/main/app/backend.ts` | 删除工具定义和逐工具审批分支，改为装配宿主上下文 |
| `src/main/storage/sqlite.ts` | 工具 ID 校验和 schema v19 迁移 |
| `src/shared/api.ts` | `AuditToolCall.name` 改为受限 ToolId 类型 |
| 既有 agent / permissions / integration tests | 迁移到新入口并补充等价性断言 |

## 迁移步骤

### 阶段 1：契约和兼容层

新增类型、注册表、工具目录和执行器骨架；`defineTool()` 保留为兼容函数。此阶段不改运行路径，只增加单元测试。

### 阶段 2：迁移只读工具

把三个工作区只读工具移入 `WorkspaceToolPack`，让 backend 通过 registry 获取工具。先保留旧 `runAgent` 入口，验证上下文裁剪和搜索/读取边界。

### 阶段 3：迁移文件修改工具

将两个文件提案工具改为宿主审批能力调用，移除 backend 中按工具名分派的审批代码。重点验证三档审批、冲突、恢复副本、部分写入和 unknown 结果。

### 阶段 4：迁移验证工具

把 `run_verification` 改成验证工具包，保留 VerificationService 的快照和 sandbox 逻辑。让运行摘要消费结构化 `ToolFact`，不再检查工具名称。

### 阶段 5：切换 Agent Loop 和删除旧分支

让 Agent Loop 只依赖 `ToolCatalog` 和 `ToolExecutor`，删除生产路径中的 `READ_ONLY_NAMES` 和工具名称白名单分支；旧审批回调只保留在兼容适配器。随后以 v19 迁移解除审计名称枚举。

### 阶段 6：交付门禁和文档

运行类型检查、全量 Vitest、真实 Electron runtime、构建和交付门禁；同步开发计划、测试指南和工具架构说明。真实桌面按钮验收与安装升级的本轮执行状态单独记录，不能用历史证据代替。当前结果见 result.md；交互性能门禁未通过，T-012 尚未关闭。

## 验收矩阵

| 类别 | 必须通过的验证 |
|---|---|
| 注册表 | ID 去重、快照不可变、纯聊天不可见工作区工具、释放顺序 |
| 执行器 | JSON/Schema 校验、整批原子校验、未知工具、错误码、结果序列化 |
| 审批 | ask/smart/full、挂起取消、审批版本、策略来源、敏感路径 |
| 写入 | 恢复副本、版本冲突、链接替换、部分写入、真实结果优先 |
| 上下文 | 只读结果裁剪、Unicode offset/version、写入事实不被裁剪、工具定义预算 |
| 验证 | profile 限定、快照、审批、隔离 runner、日志、stale/unknown |
| 持久化 | SQLite 升级、重复迁移、旧数据保留、启动恢复 unknown |
| 兼容 | 现有单元、集成、runtime、构建和交付门禁 |

## 技术取舍

- 不把所有工具逻辑塞进一个万能基类；工具包负责业务语义，执行器负责跨工具不变的安全流程。
- 不让插件直接获得数据库和 Electron 句柄；宿主能力使用窄接口注入。
- 不在这次改造中引入动态插件安装；否则安全边界、版本兼容和进程隔离会掩盖当前真正的收益。
- 不为了抽象而抽象 Provider；模型适配器只有在接入第二种协议时再进入同一套 Registry 思路。

