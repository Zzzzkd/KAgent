'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFixtureResponse, outputFixture, sensitiveFixture } = require('./desktop-fixture.cjs');
const labels = require('./desktop-labels.json');

const tools = [
  { function: { name: 'read_file' } },
  { function: { name: 'propose_file_change' } },
];

function toolResult(content) { return { role: 'tool', content: JSON.stringify(content) }; }

test('starts a fresh default flow after an earlier turn in the same session', () => {
  const response = buildFixtureResponse({
    scenario: 'default',
    tools,
    callNumber: 4,
    messages: [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: '' },
      toolResult({ old: true }),
      { role: 'user', content: '请把 config.txt 的端口从 3000 改为 8080' },
    ],
  });
  assert.equal(response.reason, 'tool_calls');
  assert.equal(response.metrics.results, 1);
  assert.equal(response.metrics.currentTurnResults, 0);
  assert.equal(response.delta.tool_calls[0].function.name, 'read_file');
  assert.equal(JSON.parse(response.delta.tool_calls[0].function.arguments).path, 'config.txt');
});

test('uses only current-turn results to propose and then finish a default flow', () => {
  const first = buildFixtureResponse({
    scenario: 'default', tools, callNumber: 0,
    messages: [{ role: 'user', content: 'request' }, toolResult({ content: 'port=3000' })],
  });
  assert.equal(first.metrics.currentTurnResults, 1);
  assert.equal(first.delta.tool_calls[0].function.name, 'propose_file_change');

  const second = buildFixtureResponse({
    scenario: 'default', tools, callNumber: 1,
    messages: [{ role: 'user', content: 'request' }, toolResult({ ok: true })],
  });
  assert.equal(second.metrics.currentTurnResults, 1);
  assert.equal(second.delta.tool_calls[0].function.name, 'propose_file_change');

  const final = buildFixtureResponse({
    scenario: 'default', tools, callNumber: 2,
    messages: [
      { role: 'user', content: 'old' }, toolResult({ old: true }),
      { role: 'user', content: 'request' }, toolResult({ ok: true }), toolResult({ ok: true }),
    ],
  });
  assert.equal(final.reason, 'stop');
  assert.equal(final.metrics.results, 3);
  assert.equal(final.metrics.currentTurnResults, 2);
  assert.match(final.delta.content, /实际工具结果/);
});

for (const [prompt, expectedPath, operation] of [
  [labels.sensitiveCreateRequest, sensitiveFixture.rejectedBasename, 'create'],
  [labels.sensitiveModifyRequest, sensitiveFixture.basename, 'modify'],
]) test(`proposes one sensitive ${operation} per current turn and stops after rejection`, () => {
  const messages = [{ role: 'user', content: labels.request }, toolResult({ ok: true }), toolResult({ ok: true }),
    { role: 'user', content: prompt }];
  const first = buildFixtureResponse({ scenario: 'default', tools, messages, callNumber: 10 });
  assert.equal(first.delta.tool_calls[0].function.name, 'propose_file_change');
  assert.equal(first.delta.tool_calls[0].id, 'change-11');
  const args = JSON.parse(first.delta.tool_calls[0].function.arguments);
  assert.equal(args.path, expectedPath);
  assert.equal(args.operation, operation);
  assert.equal(args.content, sensitiveFixture.content);
  messages.push(toolResult({ ok: false, error: { code: 'approval_rejected' } }));
  const completed = buildFixtureResponse({ scenario: 'default', tools, messages, callNumber: 11 });
  assert.equal(completed.reason, 'stop');
  assert.match(completed.delta.content, /approval_rejected/);
  assert.equal(completed.metrics.currentTurnResults, 1);
  assert.deepEqual(completed.metrics.emittedToolNames, []);
  assert.equal(completed.nextCallNumber, 11);
  // Rejected consent must not settle a new request either.
  messages.push({ role: 'user', content: prompt });
  const retry = buildFixtureResponse({ scenario: 'default', tools, messages, callNumber: 11 });
  assert.equal(retry.delta.tool_calls[0].id, 'change-12');
});

test('selects a sensitive case from only the current exact prompt', () => {
  const response = buildFixtureResponse({ scenario: 'default', tools, messages: [
    { role: 'user', content: labels.sensitiveModifyRequest }, toolResult({ ok: true }),
    { role: 'user', content: labels.request },
  ] });
  assert.equal(response.delta.tool_calls[0].function.name, 'read_file');
  assert.equal(JSON.parse(response.delta.tool_calls[0].function.arguments).path, 'config.txt');
});

test('file-output still begins another exact UTF-8 proposal after an earlier result', () => {
  const messages = [{ role: 'user', content: 'save' }, toolResult({ state: 'applied' }), { role: 'user', content: 'save again' }];
  const first = buildFixtureResponse({ scenario: 'file-output', tools: [{ function: { name: 'propose_file_output' } }], messages });
  assert.equal(first.delta.tool_calls[0].function.name, 'propose_file_output');
  const args = JSON.parse(first.delta.tool_calls[0].function.arguments);
  assert.equal(args.basename, outputFixture.basename);
  assert.equal(args.content, outputFixture.content);
  messages.push(toolResult({ state: 'rejected' }));
  const last = buildFixtureResponse({ scenario: 'file-output', tools: [{ function: { name: 'propose_file_output' } }], messages });
  assert.equal(last.reason, 'stop');
  assert.match(last.delta.content, /rejected/);
  assert.equal(last.metrics.currentTurnResults, 1);
});

test('connection checks never emit a write, and file-output requires its catalog tool', () => {
  const messages = [{ role: 'user', content: labels.sensitiveModifyRequest }];
  const probe = buildFixtureResponse({ scenario: 'default', messages });
  assert.equal(probe.reason, 'stop');
  assert.deepEqual(probe.metrics.emittedToolNames, []);
  assert.throws(() => buildFixtureResponse({ scenario: 'file-output', tools, messages }), /Output tool is unavailable/);
});
