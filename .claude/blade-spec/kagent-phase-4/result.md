# 第四阶段当前批次结果

> **2026-11-12 下午续验：仍为 15/18。** 技能新 run/停用/重新启用与运行中快照冻结已原生验证（三轮保存提案均取消、字节不变）；ask 普通文件已审批实际写入、敏感 `package.json` 拒绝后全目录字节不变且 binding 未 claim。smart 已切换但其后续写入动作未派发；full、额外目录与 MCP 原生操作未执行。官方 Computer Use 可观察窗口，但控件动作持续 `surface_replaced`/`action_sent=false`，不判产品缺陷也不计通过。用户已通过隔离组合窗口正式配置真实模型（助手未读取密钥）；六次文档任务与一次真实组合完成数均为 0。
>
> 验证侧收口：新增 test-only 跨根组合入口（真实目录/保存对话框、nonce/布局/链接守卫、ProgramData 透传）、每次 launch/resume 的独占 attempt 历史（legacy 只读保留、活/未核实进程拒绝、终态等两路日志关闭或失败后写入，含“子进程先退出后日志失败仍记 io-error”时序）、安装证据保留与逐次重试前进程守卫、统一 entry-guards 覆盖及防漏列回归。最终快照全量 **2084/2069/0/15**、入口 9 套件 197/197、attempt 链 19/19、安装合成 9/9、联合定向 10/10；中间批次与全部失败保留。生产 `src/`、17 项资源、候选安装包与 asar 摘要未变；性能/构建/隔离 Electron/schema22→23 安装证据沿用前一生产批次范围，未重测或重打包。完整事实与证据见[本轮报告](../../../output/phase4-finish-20261112T043758408Z-a921b5e7/report.md)与[接续断点](../../../docs/第四阶段/剩余工作与接续断点.md)。

> **2026-11-12 上午续验结论（历史批次）**：当前保存卡候选已完成schema22夹具→23隔离安装升级、备份/oracle、卸载及userData保留。当时源码全量2074项，2059通过/0失败/15跳过；首轮漏可信ProgramData的236失败已同源码同预算复验，原失败与15跳过均保留。固定三轮交互82/29/17、128/33/18、87/20/27ms、stream13.8ms16/16、900KB输入18.2/17.9ms及四视口通过；生产构建17资源匹配、隔离Electron13/13，无新包。详见[该批报告](../../../output/phase4-resume-20261112-mcode/report.md)。下文11-11结果为更早历史批次。

> 本轮收口的[证据关联](../../../output/phase4-resume-20261112-mcode/evidence-linkage-audit-final2.json)、[本地链接](../../../output/phase4-resume-20261112-mcode/documentation-link-audit-final2.json)和[独立语义复核](../../../output/phase4-resume-20261112-mcode/independent-review.json)单独记录；修复后关联13/13、语义PASS不等于阶段或人工技能验收。A-12范围歧义、spec JSON逗号及测试指南唯一既有LF已处理，原失败保留；[候选绑定consistency](../../../output/phase4-resume-20261112-mcode/consistency-candidate-bound/delivery-manifest.partial.json)仅为1项子门禁，五阻断不变。

> **2026-11-11 续验更正**：当前工作树已包含另一聊天的任务悬浮卡修复（1 个生产文件与 1 条回归测试）；旧“生产未变”结论只对应 S03 复验时点。当前源码已核对，新候选包 17 资源一致性通过；候选包的 v22→23 隔离安装升级、备份校验和卸载现已通过，专用 userData 保留；GUI / 真实模型验收仍未完成。阶段仍为 **15/18**，原生操作正在等待用户接手。来源、摘要和下一步见[续验报告](../../../output/phase4-native-continued/report.md)。

日期：2026-11-11。当前完成 15/18，数据库 schema 23。R7 / R9 v0.3 的批准事实已登记；本文件只同步实现、证据与剩余缺口，不修改条文或任务状态。T-010 / T-017 仍有原生窗口及真实任务未验，T-018 最终交付门禁正在收口。

| 范围 | 当前已实现与证据 |
|---|---|
| P4-02 / P4-03 | 统一权限、保护区、原目标身份、运行快照、一次审批 CAS、精确单文件输出与新授权恢复；旧目标保持 legacy_unresolved。schema 21 / 22 是各历史实施批次版本，当前为 23 |
| P4-04 | 会话额外目录只读 / 读写、降权 / 撤销 / 归档 / 重启失效、原目标读取与恢复、真实重叠项目统计；后端与选择服务 39/39。额外目录不扩大 Git / worktree / 验证根 |
| P4-05 | 受限技能受管导入、显式选择、预算和版本 / hash 快照；后端 5/5，manager / IPC / UI 另有定向通过。不执行脚本、不开放源目录，预览失败具有错误与重试终态 |
| P4-06 | schema 23 独立外部调用摘要、固定 Learn 客户端和三档逐次查询批准；存储升级回归 130/130、客户端 107/107、MCP 后端 12/12、宿主 41/41。测试层使用模拟网络，真实传输另列 |
| 生产 MCP 真实传输 | 11:43:50，当前 `LearnMcpClient` + 隔离 Electron `session.fetch` 完成 initialize、initialized、两次 tools/list 和单次 tools/call，4043ms，正常 TLS 校验。仅公开合成 query，未验证原生审批 / 模型编排 / 答案正确性 |
| 确定性组合后端 | `tests/integration/phase4-combination.test.ts`，11:51:51 开始，4/4、strict TypeScript 通过。ask / smart / full 各读主项目与额外只读目录同名文件、独立批准两次 MCP、保存隔离 Desktop 输出；拒绝路径零 query dispatch / 零用户文件改写。真实后端 / SQLite / 文件系统，模型 / MCP / 原生选择回调模拟；0 项目变更 / 0 验证并保持 unverified，不算真实组合任务 |
| 真实技能后端切片 | [固定四例单次执行](../../../output/phase4-skills/2026-11-11T10-04-50-529Z-743ad964-c4c2-481b-986e-e0de48a8a48d/summary.json)：3/4 自动检查通过，S01 / S02 / S04 经独立 agent 内容复核通过。S03 两文件读取成功后 `invalid_response` / 收到正文不完整，无持久化助手回答，不归因技能缺陷。每例两次成功 `read_file`，技能版本 / hash 与快照一致，unverified、0 副作用提案，受测输入及相邻哨兵字节不变；[机器审阅](../../../output/phase4-completion/skill-evidence-review.json)和[本轮报告](../../../output/phase4-completion/report.md)保留 `manualReviewRequired`，不称人工或 GUI 验收 |

首次生产网络尝试在 11:31:57 initialize 阶段 15013ms 超时，未发 query。原失败文件被后续 smoke 覆盖；`output/phase4-mcp/historical-network-attempts.json` 明确标注从已观察工具输出重建。后续 Node / Electron / PowerShell 与两个曾观测 DNS 地址均正常返回，短时差异原因未确证，不归因于代理 / IPv6 / TLS 或固定节点。

S03 已另做一次[单例观测复验](../../../output/phase4-skills/s03-observed-39e1af703b814f33b054d99dce62465e/summary.json)，1/1 自动检查通过：同一夹具、两次成功读取、完整持久化回答、0 副作用、输入和哨兵不变。[独立agent内容复核](../../../output/phase4-followup/s03-independent-review.json)通过，保留旧固定值已有上界的轻微措辞建议。两次 local fetch 均收到 DONE，结束原因为 tool_calls / stop；不据此推断原失败原因。四种用例现均有成功后端证据，原始四例批次仍为 3/4；技能 GUI 与人工验收继续保留。

S03 复验批次的[原生仅读尝试](../../../output/phase4-native-uia/ui-attempt.json)精确匹配 PID13600：关闭截图后 UIA 可读，点击返回 `coordinate input geometry is unavailable`，Tab 后焦点与内容未变。0 确认界面转换、0 请求 / 输出；自有进程已关闭、数据保留。按钮、目录选择、覆盖 / 恢复及技能导入 / 选择的真实 GUI、6 次文档任务及 1 个真实组合任务仍未验。

<a id="当前最终交付证据"></a>

## 历史交付与 S03 复验证据

上一交付批次生产源码指纹为 `c720486b87919bdf0bac80985330a9a73f196fa68d001eb2ae689c225864a6d6`；交付批次验证输入为 `3604084266bb566c193194fe8d873ef0c3937f3f4ff18828632e0416fe251d90`，见[交付快照](../../../output/phase4-final/source-closeout-host-final.json)。S03 复验批次仅改六个验收文件，该次验证输入为 `344cbafa36f7913ba7860bf903f8fd5a064c3e70ee4ffb20ed4d76559b40a0a8`，见[复验快照](../../../output/phase4-final/source-s03-followup-before.json)和[S03 时点核对](../../../output/phase4-followup/current-evidence.json)：该复验时生产与包不变。该次定向82/82、启动器9/9、eval类型检查通过，不与先前全量相加。性能和安装证据仍对应[交付批次报告](../../../output/phase4-closeout/report.md)，S03 后续见[复验报告](../../../output/phase4-followup/report.md)。

| 检查 | 上一交付 / S03 批次结果与精确证据 |
|---|---|
| 实际生产变更 | 非空历史使用按会话标识区分的宿主容器，连接页面前组装；display: contents 保持布局，末条间距保留尾部证据语义。1000 条消息与原控件保留 |
| 完整回归 | [上一交付批次全量](../../../output/phase4-closeout/vitest-host-bounded-workers.json)：2056 项、2041 通过、0 失败、15 环境跳过；maxWorkers=4，原全局15秒 / worktree20秒保持。首次全量 worktree 失败及隔离6/6结果保留 |
| 行为与类型 | 消息定向60/60和turn-changes通过；应用、permission、tool-runtime、runtime专项类型通过。新增复制反馈在流式更新中保留、跨会话清除回归 |
| 性能子门禁 | 固定三轮首屏/面板/输入 p95 为184/60/17、183/45/18、196/66/20ms，原200/200/50ms预算全部通过；原码固定三轮186/203/269ms仅1/3通过，全部原始样本保留。stream8.7ms、16/16、0历史长任务/页面错误/底部gap；响应式4/4 |
| 生产包 | [资源校验](../../../output/phase4-closeout/artifact-verification-host.json)17资源匹配；该历史安装包159830983字节，SHA-256 `844f9587c7a6f2b403e6372f4349fb62d4ffd7b5086db67a006467e191d868c9`；asar25213941字节，SHA-256 `0ac4ba8e2f73d494403d8049a9662112f24731cf6fd6b87cc1e055c3024ce979` |
| 实际安装升级 | [该批日志](../../../output/phase4-closeout/install-host-final.log)、[专用证据](../../../output/upgrade-1a022e94ec9a4642876b574c6c16efdd/evidence/)：v22→23、备份、数据oracle、卸载和专用userData保留通过 |
| 源码和证据对应 | [交付批次审计](../../../output/phase4-closeout/current-evidence.json)记录当次差异0；[复验审计](../../../output/phase4-followup/current-evidence.json)确认该复验时生产与包仍一致，验证输入仅六个验收文件变化。性能与回归到交付源码仅说明注释不同，不把注释修改描述为优化收益 |
| 补充门禁 | eval夹具、入口守卫、Node SQLite及consistency共4/4；仅部分命令记录，不称完整交付命令重新执行 |
| 原生窗口 | [S03 批次尝试](../../../output/phase4-native-uia/ui-attempt.json)：仅读成功，但点击geometry unavailable、Tab无确认转换，0请求/输出，自有进程关闭；先前截图超时保留 |
| 阶段状态 | 15/18；S03后端完整回答子缺口已补齐，T-010/T-017真实GUI、人工、6次文档任务、1次真实组合仍未验；T-018依赖T-017，保持in_progress |


## 保留的历史批次与失败

- 11:52:58 的 159822374 字节包与 `artifact-verification.json` 为修复前候选，安装包 / asar SHA-256 分别为 `94fbf654bb9d3c77ac2878cb64421ceb69d5183faed6281472cb604a8818cdf7` / `5fe838de49bd77bd28fdc192567247e59a4824419cb1f3f529255d95768033e5`。12:35 的 159823391 字节包、2007/1992/0/15 全量和 `output/upgrade-a84b33ce1ba448f1b0eda3a89e756f64/evidence/` 安装通过同样保留为历史批次，精确摘要见验收矩阵第 1.2 节。
- `extensions-full-final.json` 为 1926/0/15（通过 / 失败 / 跳过），后续仍有增量；`extensions-full-current.json` 的 32 个失败与 164/164 定向修正证据均保留。
- `vitest-first-attempt.json` 为 1983/1967/1/15（总数 / 通过 / 失败 / 跳过）：受管 worktree 场景 20 秒超时并清理 EPERM；修测试 teardown 等待及有限清理重试后，`vitest.json` 复跑为 1993/1978/0/15。该复跑属于空 OutputReceipts 修复前源码；maxWorkers=4、原用例 20 秒 / 全局 15 秒时限保持。
- `vitest-memo-final.json` 为 2014/1999/0/15；`vitest-current-final.json` 为 2040/2021/4/15，其中 3 个失败是该独立命令漏 `--testTimeout=15000` 后落回全局默认 5 秒，另 1 个为旧分组断言，不统称生产故障。`vitest-delivery-current.json` 为 2041/2020/6/15，5 个旧导航选择器断言后续仅修测试选择器；1 个 `pendingApproval` 内部 5 秒轮询失败后续改为审批事件 / 任务生命周期同步。上述中间结果不改写为通过，该历史批次最终全量单独保存在 `vitest-current-source.json`。
- `vitest-delivery-final.json` 的 2051/2036/0/15、`stream-delivery-final` 的 10ms 与 `interaction-delivery-final` 的 250/93/19ms 均保留为更早批次；后两组性能样本属于更早源码，不作为当前源码性能依据。
- 首次真实 v22→23 安装已产生迁移与备份，但 renderer autosave 改变草稿 revision / 时间导致严格 oracle 失败，正文未变；原尝试保留。oracle 后续改为当前库语义不变量与备份精确校验，49/49、strict / PowerShell AST 通过；之后各次实际安装通过按各自包记录，不抹去首轮失败。
- `stream-browser-not-selected.log` 记录默认浏览器文件不存在、未采样。旧 stream / after 结果保留 16.9ms / 18.5ms 失败及单次 14.4ms 样本；旧 interaction-after 至 after4 首屏为 302/211/212/207ms。这些均是各历史批次结果，不替代当前8.7ms流式与三轮交互通过。

当前仍为15/18：首屏性能已有三轮通过及包/安装证据；本轮S03单例1/1，后端完整回答缺口补齐，原3/4与原失败原因未定的事实保留。T-010/T-017原生、人工与其余真实任务未验，T-018仍依赖T-017。五项公开发布阻断和U-08/U-09继续保留。

当前实现见 [P4-04～06 实施记录](../../../docs/第四阶段/P4-04-06-实施记录.md)，精确证据与逐项缺口见 [A-01～A-14 矩阵](../../../docs/第四阶段/P4-07-验收证据矩阵.md)，历史收尾见 [P4-00 记录](../../../docs/第四阶段/P4-00-收尾记录.md)。实时状态与授权以 `tasks.json` / `spec.json` 为准；本轮生产变更、证据与任务子状态已同步。
