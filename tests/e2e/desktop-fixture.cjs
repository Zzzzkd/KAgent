'use strict';

const outputFixture = Object.freeze({
  basename: 'note.txt',
  content: 'KAgent 文件输出验收\nUTF-8 内容：你好，桌面。\n',
});
const labels = require('./desktop-labels.json');
// These are inert synthetic configuration files, never execution inputs.
const sensitiveFixture = Object.freeze({
  basename: 'package.json',
  rejectedBasename: 'rejected/package.json',
  baseline: '{"name":"desktop-fixture","version":"1.0.0"}\n',
  content: '{"name":"desktop-fixture","version":"2.0.0"}\n',
});

function lastUserIndex(messages) {
  return messages.findLastIndex(message => message.role === 'user');
}

function currentTurnResults(messages) {
  return messages.slice(lastUserIndex(messages) + 1).filter(message => message.role === 'tool');
}

function outcomeText(results) {
  const latest = results.at(-1);
  return latest ? JSON.parse(latest.content) : null;
}

function buildToolCall(name, id, args) {
  return {
    tool_calls: [{ index: 0, id, type: 'function', function: {
      name,
      arguments: JSON.stringify(args),
    } }],
  };
}

/**
 * Produce one deterministic model fixture response without starting Electron.
 * The current turn is defined by the final user message, so old tool results
 * cannot short-circuit a later request in the same session.
 */
function buildFixtureResponse({ scenario, messages, tools = [], callNumber = 0 }) {
  const results = messages.filter(message => message.role === 'tool');
  const currentResults = currentTurnResults(messages);
  const availableToolNames = tools.map(tool => tool.function.name);
  const hasTools = availableToolNames.length > 0;
  const lastUser = lastUserIndex(messages);
  const request = typeof messages[lastUser]?.content === 'string' ? messages[lastUser].content : '';
  const finish = (delta, reason = 'stop', nextCallNumber = callNumber) => ({
    delta,
    reason,
    nextCallNumber,
    metrics: {
      results: results.length,
      currentTurnResults: currentResults.length,
      emittedToolNames: (delta.tool_calls || []).map(tool => tool.function.name),
      availableToolNames,
      finish: reason,
    },
  });
  const call = (name, prefix, args) => finish(buildToolCall(name, `${prefix}-${callNumber + 1}`, args), 'tool_calls', callNumber + 1);

  if (!hasTools) return finish({ content: '本机测试连接成功。' });

  if (scenario === 'file-output') {
    if (!availableToolNames.includes('propose_file_output')) throw Error('Output tool is unavailable');
    if (!currentResults.length) {
      return call('propose_file_output', 'output', { ...outputFixture, description: '本机样本：保存确定的 UTF-8 文本文件' });
    }
    return finish({ content: '本机文件输出测试已结束。实际工具结果：' + JSON.stringify(outcomeText(currentResults)) });
  }

  const specialChange = request === labels.sensitiveCreateRequest
    ? { path: sensitiveFixture.rejectedBasename, operation: 'create', content: sensitiveFixture.content, description: '本机样本：敏感路径创建必须逐次审批' }
    : request === labels.sensitiveModifyRequest
      ? { path: sensitiveFixture.basename, operation: 'modify', content: sensitiveFixture.content, description: '本机样本：敏感路径修改必须逐次审批' }
      : null;
  if (specialChange) {
    if (!currentResults.length) return call('propose_file_change', 'change', specialChange);
    return finish({ content: '本机测试已结束。实际工具结果：' + JSON.stringify(outcomeText(currentResults)) });
  }
  if (!currentResults.length) return call('read_file', 'read', { path: 'config.txt' });
  if (currentResults.length === 1) {
    return call('propose_file_change', 'change', {
      path: 'config.txt', operation: 'modify', content: 'port=8080\n', description: '本机样本：把端口从 3000 改为 8080',
    });
  }
  return finish({ content: '本机测试已结束。实际工具结果：' + JSON.stringify(outcomeText(currentResults)) });
}

module.exports = { buildFixtureResponse, outputFixture, sensitiveFixture };
