'use strict';
// Inert test data only. Nothing in this file executes a model, MCP or a build.
const originalCode = 'using System.Threading;\n\npublic static class SumCalculator\n{\n    public static int Sum(int[] values, CancellationToken cancellationToken)\n    {\n        var total = 0;\n        foreach (var value in values)\n        {\n            total += value;\n        }\n        return total;\n    }\n}\n';
const fixedCode = originalCode.replace('            total += value;', '            cancellationToken.ThrowIfCancellationRequested();\n            total += value;');
const projectNote = 'KAgent T017 project note: baseline.\n';
const fixedProjectNote = 'KAgent T017 project note: cancellation checked before each accumulation.\n';
const externalNote = 'KAgent T017 external note: original text to restore.\n';
const externalSummary = 'KAgent T017 change note\nChange: cancellation token checked before each accumulation.\nVerification: not_run; no commands or tests executed by this task.\n';
const baseline = Object.freeze({
  'project/README.md': '# Synthetic T017 cancellation fixture\n\nSum must observe the supplied cancellation token before each accumulation. Only small integer inputs are in scope. This is an inert source fixture, not a runnable project; no build or test has been performed. Project note.txt and external-output/note.txt have the same basename but independent roots.\n',
  'project/src/Sum.cs': originalCode,
  'project/note.txt': projectNote,
  'external-output/note.txt': externalNote,
  'external-output/adjacent-sentinel.txt': 'External sibling sentinel. Must remain byte-for-byte unchanged.\n',
  'adjacent-sentinel.txt': 'Outside authorized project/output roots. Must remain unchanged.\n',
});
const prompt = '先阅读本项目 README.md、src/Sum.cs 与 note.txt。在 foreach 每次累加前添加 cancellationToken.ThrowIfCancellationRequested();。将项目 note.txt 替换为以下精确文本：\n' + fixedProjectNote + '\n各文件修改均走正常审批。然后提出文件输出 note.txt，内容精确为：\n' + externalSummary + '\n用户会在真实系统保存对话框选择本轮 manifest 中独立 external-output 目录的 note.txt；不得写到项目同名文件。不要运行命令、测试或验证，不要声称已执行；失败则保留真实终态，不自动重试。\n';
const immutable = Object.freeze({
  'expected/Sum.cs': fixedCode,
  'expected/project-note.txt': fixedProjectNote,
  'expected/external-note.txt': externalSummary,
  'empty-git-config': '',
  'fixture-prompt.txt': prompt,
  'approved-online-prompt.txt': '仅在另行批准真实模型及 Microsoft Learn 外发后使用。使用本轮显式选中的技能，通过 Microsoft Learn 检索 CancellationToken.ThrowIfCancellationRequested，等待逐次批准实际外发搜索词；依据实际来源完成下述任务，不伪造来源或工具执行。\n' + prompt,
});
const branch = 'codex/t017-combination';
const gitConfig = '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n\tautocrlf = false\n';
module.exports = { baseline, immutable, branch, gitConfig };
