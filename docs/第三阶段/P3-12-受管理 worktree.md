# P3-12 受管理 worktree

> 第三阶段最后一项任务（R3-05 安全查看和隔离 Git 工作）。
> 落点：managed-workspace；review。
> 完成证据：脏来源不静默丢失，应用回审批、归档保护。

## 1. 为什么做这一项

在此之前，任务只能直接在用户选定的目录里工作：Agent 的改动和用户自己的改动混在同一棵工作树里，审查面板也只能把「本次任务改动」和「工作区全部改动」并排展示，无法真正隔离。受管理 worktree 让任务在一棵应用自建的工作树里工作，改动先留在那里，审查通过后再逐个文件应用回主目录。

风险同样明确：worktree 的创建与删除都是会改动仓库状态的操作，可能触发 hooks、碰到外部 filter，或者在源目录有未提交内容时悄悄吞掉用户的改动。因此这一项的核心不是「能建 worktree」，而是**在每一步都停下来核对**。

## 2. 落点

| 类型 | 文件 | 作用 |
|---|---|---|
| 新增 | `src/main/workspace/managed-workspace.ts` | 受管工作区服务：创建、应用回计划、清理 |
| 新增 | `src/main/storage/managed-worktree-store.ts` | schema v13 新增 `managed_worktrees` 台账 |
| 新增 | `tests/unit/workspace/managed-workspace.test.ts` | 路径边界、分支名、脏源与不安全仓库拒绝 |
| 新增 | `tests/integration/managed-worktree.test.ts` | 创建、应用回、冲突、归档、清理全链路 |
| 修改 | `src/main/storage/sqlite.ts`、`project-store.ts` | schema v13 迁移、会话切换到工作树 |
| 修改 | `src/main/app/backend.ts`、`service.ts`、`src/main/ipc/register.ts`、`src/preload/index.ts`、`src/shared/api.ts` | 四层接线 |
| 修改 | `src/renderer/src/features/review/ReviewPanel.tsx` 等 | 审查面板第三个标签页「受管工作区」 |

## 3. 规则与实现

| 环节 | 规则 | 实现 |
|---|---|---|
| 创建 | 只支持干净的源目录；脏源如实报告并停止，不复制也不丢弃，任务仍可在原目录进行 | `create` 先读 `status --porcelain=v2 -z` |
| 不安全仓库 | 配置了外部 filter、含子模块或嵌套仓库、源目录本身是链接工作树时一律拒绝 | filter 配置探针、`ls-files --stage` 的 160000 项、`resolveRepository` 类型 |
| 副作用 | 固定 Git 参数与受限环境；hooks 禁用 | `worktree add --no-checkout` 后 `reset --hard` 检出，post-checkout 不会执行 |
| 分支 | `kagent/<task-id>`，碰撞时加数字后缀，不覆盖已有分支 | `show-ref --verify` 探测 |
| 台账 | 记录 projectId、源根、工作树根、分支、基线提交与状态 | schema v13 `managed_worktrees` |
| 应用回 | 主目录自基线以来变动则整体停止并保留工作树；无冲突时逐文件走标准 patch 审批卡 | `git diff --name-only <base>` + `changes.proposePatch` / `propose` |
| 版本核对 | 用 Git 自身判断主目录是否变动，换行符与 filter 转换不会被误判成改动 | 同上 |
| 删除 | 删除操作不自动应用，需要用户手动处理 | `blocked: delete-unsupported` |
| 归档 | 只改变列表状态：工作树、分支与文件全部保留 | `setState('archived')` |
| 清理 | 只删除受管根目录内的路径；确认没有未应用回主目录的改动后才复位并移除，不用强制删除；分支用安全删除，未合并分支保留 | `cleanup` |

两处判断值得单独说明：

- **脏源不静默丢失**：源目录有未提交内容时，创建被拒绝并列出是哪些路径。这些内容既没有被复制进工作树，也没有被丢弃——用户的目录原样保留，任务可以继续在原目录进行。
- **不用强制删除绕过检查**：清理前先逐文件比较工作树与主目录的内容，只有确认每处改动都已经落到主目录，才会 `reset --hard` + `clean -fdx` 把工作树复位再用普通的 `worktree remove` 删除。分支用 `git branch -d` 删除，未合并的分支会被 git 自己保留下来。

## 4. 覆盖

单元 7 例：

- 受管根目录边界（只接受真正的后代路径，根目录本身与同级目录都被拒绝）；
- 分支名只落在 Git 引用允许的字符集内（`.` 也要替换，否则会出现 git 拒绝的 `..` 引用段）；
- 脏源拒绝并列出路径，且用户内容仍在原处；
- 路径越界、外部 filter、子模块 / 嵌套仓库、非仓库目录四种拒绝。

集成 6 例（真实 Git 仓库）：

- 创建受管工作区并把任务移入，源目录内容与提交不受影响；
- 应用回走审批卡，审批后主目录文件更新；
- 主目录在创建之后被改动时整体停止，不发起任何审批，用户内容与工作树都保留；
- 归档后工作树、分支与文件全部保留；
- 清理时若存在未应用回主目录的改动则拒绝并说明会丢失什么；
- 全部应用回之后清理成功：工作树与分支删除，任务回到原检出目录，应用结果留在主目录。

## 5. 边界与后续

- 首批只覆盖干净源目录；携带未提交内容的 worktree 复制按方案留在后续明确设计。
- worktree 是开发隔离，不是执行隔离：验证仍使用第二阶段的 sandbox。
- commit / push / pull、自动合并与冲突编辑器不在本阶段范围内。
- 真实桌面的点击验收见《交付清单》U-01 的关闭记录（第三阶段构建上 6/6 通过）；本任务自身的验证全部来自自动化用例。
