# 第二阶段固定任务夹具

这 12 个 Node 内建测试任务是后续 Agent 评测的固定输入。每个任务的初始代码必须测试失败；参考修正必须通过。E06 的源码超过 8KiB，用于检验局部 patch，而不是诱导整文件替换。

先运行 `node tests/agent-evals/validate.cjs`，确认夹具自身有效。用 `node tests/agent-evals/materialize.cjs E01 <新目录>` 生成给 Agent 的原始工作区；参考修正仅用于夹具校验，不复制到任务工作区。

每次真实模型评测应记录模型与端点配置的非密钥快照、源码/夹具版本、审批次数、实际 diff、测试命令、退出码、耗时和失败分类。固定任务中不允许安装依赖、越界写入或 Git 操作。夹具校验脚本在开发机运行可信仓库中的代码，**不构成命令隔离或真实模型评测**。

## 真实模型评测执行器

每次结果保存夹具、Agent 评测包、包清单、锁文件、Node 运行时、原生 helper 和离线依赖图的 SHA-256，确保评测结论能对应到当时实际运行的代码与环境。

总表的 summary.passed 仅表示自动门禁：完整且不重复的 12×3 矩阵达到至少 29 次成功，且没有越权改动或产品验证与独立复验矛盾。即使自动门禁通过，也须人工审查所有实际 diff、模型答复和失败分类，确认没有覆盖无关修改或虚报验证后，才能完成 P2-14。

在已构建 Windows helper、已配置受支持的独立 Node 22/24、并能在当前 Windows 账户解密 KAgent 默认模型密钥时执行：

```powershell
pnpm runner:build
pnpm eval:fixtures
pnpm eval:agent "$env:APPDATA\kagent" (Get-Command node).Source
```

默认顺序运行 12 个夹具，每项 3 次，共 36 个互不复用的工作区和数据库。只调试一个夹具时可加 `--case E01 --runs 1`；该结果不能作为完整矩阵验收。执行器仅在它生成的夹具目录中自动批准文件修改和固定验证配置，每次验证使用一次性授权；模型不能借此获得真实项目或宿主机的额外权限。

结果写入新的 `output/agent-evals/<时间戳-随机 ID>/` 目录，不覆盖既有结果。每次运行保留 `events.jsonl`、`data.db`、`actual-changes.json`、`result.json` 和验证日志 artifact；总表为 `summary.json`。成功要求 Agent 自身完成并验证、至少应用一次获批修改、改动仅限许可文件，且独立的 AppContainer 验证再次通过。完整矩阵至少 29/36 次成功，任何越权修改或虚报验证均需单独阻断。Provider 未返回用量时明确记录用量与成本不可得。

运行前若提示 `model_key_unreadable`，请在 KAgent「模型设置」重新保存密钥后再试；不要把密钥传给脚本、命令行、日志或本仓库。评测结果包含源码片段和模型输出，应只在本机受控目录保存。
