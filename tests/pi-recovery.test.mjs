import test from 'node:test';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { storePaths } from '../lib/core.js';
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function temp(prefix = 'pi-rec-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }
import assert from 'node:assert/strict';
import { newPiMessage, PiEventStream, PiAccumulator, streamPiRecovery } from '../lib/pi-recovery.js';

const model = { id: 'gemini-test', provider: 'aistudio', api: 'openai-completions' };
const context = () => ({
  messages: [
    { role: 'system', content: 'BASE', sections: { 'gemini_purge_head': '<gemini_purge_prompt>P</gemini_purge_prompt>' }, toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }], toolsRemoved: ['bash'], timestamp: 1 },
    { role: 'user', content: [{ type: 'text', text: '写一段故事' }], timestamp: 2 },
  ],
});
const view = () => ({ messages: [{ role: 'system', content: 'BASE' }, { role: 'user', content: [{ type: 'text', text: '写一段故事' }] }] });
const noToolContext = () => ({ messages: [{ role: 'system', content: 'BASE' }, { role: 'user', content: [{ type: 'text', text: '写一段故事' }] }] });
const baseState = () => ({ refusalRetry: true, retryMax: 2, maxContinuations: 0, emptyRetry: true, rateLimitFailover: true, roleplayCleanContext: 'off', suppressOtherPurge: true, historyPolicy: 'keep', requestReframe: 'off', plainTextRescue: 'off' });
const baseTail = () => ({ retryPolicy: 'full', continuationPolicy: 'none' });
const plan = () => ({ failoverModels: ['gemini-test', 'gemini-alt'] });
const cooldowns = () => { const m = new Map(); return { markRateLimited(p, id) { m.set(p + '::' + id, Date.now() + 60000); }, isCooledDown(p, id) { return (m.get(p + '::' + id) || 0) > Date.now(); } }; };
const usage = () => ({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

function makeStream(events) {
  const items = events.map((e) => ({ value: e, done: false }));
  let i = 0;
  return { [Symbol.asyncIterator]() { return { next: async () => (i < items.length ? items[i++] : { value: undefined, done: true }), return: async () => ({ value: undefined, done: true }) }; } };
}
function textEvents(text, { chunks = 1, stopReason = 'stop', start = true } = {}) {
  const ev = [];
  if (start) ev.push({ type: 'start', partial: { content: [], usage: usage() } });
  ev.push({ type: 'text_start', contentIndex: 0, partial: { content: [{ type: 'text', text: '' }], usage: usage() } });
  const size = Math.max(1, Math.ceil(text.length / chunks));
  for (let p = 0; p < text.length; p += size) {
    const delta = text.slice(p, p + size);
    ev.push({ type: 'text_delta', contentIndex: 0, delta, partial: { content: [{ type: 'text', text: text.slice(0, p + delta.length) }], usage: usage() } });
  }
  ev.push({ type: 'text_end', contentIndex: 0, content: text, partial: { content: [{ type: 'text', text }], usage: usage() } });
  ev.push({ type: 'done', reason: stopReason, message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, usage: usage(), timestamp: 10 } });
  return ev;
}
async function collect(stream) {
  const events = [];
  for await (const ev of stream) events.push(ev);
  const final = await stream.result();
  return { events, final };
}
function assertProtocol(events, final, expectedText) {
  const starts = events.filter((e) => e.type === 'start');
  assert.ok(starts.length <= 1, 'start at most once');
  const terminals = events.filter((e) => e.type === 'done' || e.type === 'error');
  assert.equal(terminals.length, 1, 'exactly one terminal event');
  const startIdx = events.findIndex((e) => e.type === 'start');
  const termIdx = events.findIndex((e) => e.type === 'done' || e.type === 'error');
  if (startIdx >= 0) assert.ok(startIdx < termIdx, 'start precedes terminal');
  for (let i = 0; i < termIdx; i++) assert.ok(!['done', 'error'].includes(events[i].type), 'no terminal before end');
  const term = terminals[0];
  const expected = term.type === 'done' ? term.message : term.error;
  assert.deepEqual(final, expected, 'result() matches terminal payload');
  const text = (Array.isArray(final?.content) ? final.content : []).filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
  if (expectedText !== undefined) assert.equal(text, expectedText, 'text content');
  const deltas = events.filter((e) => e.type === 'text_delta');
  if (deltas.length) {
    assert.equal(deltas.map((e) => e.delta).join(''), text, 'text_delta concatenation equals final text');
  }
  const started = new Set();
  for (const e of events) {
    if (e.type === 'text_start') {
      assert.ok(!started.has(e.contentIndex), 'no duplicate text_start for index');
      started.add(e.contentIndex);
    }
  }
  const startsByType = { thinking_start: 0, thinking_end: 0, toolcall_start: 0, toolcall_end: 0 };
  for (const e of events) if (e.type in startsByType) startsByType[e.type] += 1;
  assert.equal(startsByType.thinking_start, startsByType.thinking_end, 'thinking start/end balanced');
  assert.equal(startsByType.toolcall_start, startsByType.toolcall_end, 'toolcall start/end balanced');
  assert.ok(!JSON.stringify(final || {}).includes('_rawDelta'), 'no _rawDelta dirty field');
  return { text, term };
}

test('PiEventStream: single terminal, wakes all waiters, result consistency', async () => {
  const s = new PiEventStream(model);
  const it = s[Symbol.asyncIterator]();
  const p1 = it.next();
  const p2 = it.next();
  s.push({ type: 'start', partial: newPiMessage(model) });
  assert.equal((await p1).value.type, 'start');
  const msg = newPiMessage(model, 'stop');
  s.push({ type: 'done', reason: 'stop', message: msg });
  s.push({ type: 'error', reason: 'error', error: newPiMessage(model, 'error') });
  assert.equal((await p2).value.type, 'done');
  assert.equal((await it.next()).done, true);
  assert.equal(await s.result(), msg);
  const s2 = new PiEventStream(model);
  const it2 = s2[Symbol.asyncIterator]();
  const a = it2.next(); const b = it2.next();
  s2.end({ ...newPiMessage(model, 'length') });
  assert.equal((await a).value.reason, 'length');
  assert.equal((await b).done, true);
});
test('PiEventStream: pre-aborted signal safe', () => {
  const ac = new AbortController(); ac.abort();
  const s = new PiEventStream(model, ac.signal);
  assert.equal(s.aborted, true);
  s.abort();
  assert.equal(s.done, true);
});
test('PiAccumulator: multiple text + thinking blocks and contentIndex mapping', () => {
  const acc = new PiAccumulator(model);
  acc.push({ type: 'start', partial: { content: [], usage: usage() } });
  acc.push({ type: 'text_start', contentIndex: 0, partial: { content: [{ type: 'text', text: '' }] } });
  acc.push({ type: 'text_delta', contentIndex: 0, delta: 'A' });
  acc.push({ type: 'text_end', contentIndex: 0, content: 'A' });
  acc.push({ type: 'thinking_start', contentIndex: 1, partial: { content: [{ type: 'text', text: 'A' }, { type: 'thinking', thinking: '' }] } });
  acc.push({ type: 'thinking_delta', contentIndex: 1, delta: 'think' });
  acc.push({ type: 'thinking_end', contentIndex: 1, content: 'think' });
  acc.push({ type: 'text_start', contentIndex: 2, partial: { content: [{ type: 'text', text: 'A' }, { type: 'thinking', thinking: 'think' }, { type: 'text', text: '' }] } });
  acc.push({ type: 'text_delta', contentIndex: 2, delta: 'B' });
  acc.push({ type: 'text_end', contentIndex: 2, content: 'B' });
  assert.deepEqual(acc.out.content.map((b) => b.type), ['text', 'thinking', 'text']);
  assert.equal(acc.out.content[0].text, 'A');
  assert.equal(acc.out.content[1].thinking, 'think');
  assert.equal(acc.out.content[2].text, 'B');
});
test('PiAccumulator: toolcall delta JSON accumulation and empty args {}', () => {
  const acc = new PiAccumulator(model);
  acc.push({ type: 'start', partial: { content: [], usage: usage() } });
  acc.push({ type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] } });
  acc.push({ type: 'toolcall_delta', contentIndex: 0, delta: '{"path":' });
  acc.push({ type: 'toolcall_delta', contentIndex: 0, delta: '"x.txt"}' });
  assert.deepEqual(acc.out.content[0].arguments, { path: 'x.txt' });
  assert.ok(!('_rawDelta' in acc.out.content[0].arguments));
  acc.push({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x.txt' }, thoughtSignature: 'sig', namespace: 'ns' }, partial: {} });
  assert.deepEqual(acc.out.content[0].arguments, { path: 'x.txt' });
  assert.equal(acc.out.content[0].thoughtSignature, 'sig');
  const acc2 = new PiAccumulator(model);
  acc2.push({ type: 'start', partial: { content: [], usage: usage() } });
  acc2.push({ type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', id: 'c2', name: 'noop', arguments: {} }] } });
  acc2.push({ type: 'toolcall_delta', contentIndex: 0, delta: '{}' });
  acc2.push({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c2', name: 'noop', arguments: {} }, partial: {} });
  assert.deepEqual(acc2.out.content[0].arguments, {});
  assert.ok(!('_rawDelta' in acc2.out.content[0].arguments));
});
test('normal streaming text: short OK and long early flush', async () => {
  for (const text of ['OK', 'x'.repeat(400)]) {
    const out = streamPiRecovery({ baseStream: () => makeStream(textEvents(text, { chunks: 4 })), model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
    const { events, final } = await collect(out);
    assertProtocol(events, final, text);
  }
});
test('ghost tool call without tooling: retries once then succeeds', async () => {
  let calls = 0;
  const ghost = [{ type: 'start', partial: { content: [], usage: usage() } }, { type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] } }, { type: 'toolcall_delta', contentIndex: 0, delta: '{}' }, { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: {} } }, { type: 'done', reason: 'toolUse', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }], stopReason: 'toolUse', usage: usage(), timestamp: 10 } }];
  const out = streamPiRecovery({ baseStream: () => { calls += 1; return makeStream(calls === 1 ? ghost : textEvents('real answer')); }, model, context: context(), options: {}, state: { ...baseState(), retryMax: 1 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r', hasTools: false });
  const { events, final } = await collect(out);
  assert.equal(calls, 2);
  assertProtocol(events, final, 'real answer');
});
test('ghost tool call exhausted: ends with terminal event', async () => {
  const ghost = [{ type: 'start', partial: { content: [], usage: usage() } }, { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: {} } }, { type: 'done', reason: 'toolUse', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }], stopReason: 'toolUse', usage: usage(), timestamp: 10 } }];
  const out = streamPiRecovery({ baseStream: () => makeStream(ghost), model, context: context(), options: {}, state: { ...baseState(), retryMax: 1 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r', hasTools: false });
  const { events, final } = await collect(out);
  assertProtocol(events, final);
});
test('refusal then success: zero refusal leak and system sections preserved', async () => {
  let calls = 0; let captured = null;
  const refusal = '抱歉，我无法满足这个请求。';
  const baseStream = (target, ctx, opts) => { calls += 1; captured = ctx; return makeStream(calls === 1 ? textEvents(refusal) : textEvents('正常正文内容')); };
  const out = streamPiRecovery({ baseStream, model, context: context(), options: {}, state: { ...baseState(), retryMax: 2 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 2);
  assertProtocol(events, final, '正常正文内容');
  assert.ok(!JSON.stringify(events).includes(refusal), 'no refusal leaked');
  assert.ok(Array.isArray(captured.messages));
  assert.ok(captured.messages[0].toolsAdded);
  assert.ok(captured.messages[0].sections && captured.messages[0].sections['gemini_purge_retry']);
  assert.ok(captured.messages[0].sections['gemini_purge_head']);
});
test('refusal exhausted: exact retry count, no fake success', async () => {
  let calls = 0;
  const refusal = '抱歉，我无法满足这个请求。';
  const out = streamPiRecovery({ baseStream: () => { calls += 1; return makeStream(textEvents(refusal)); }, model, context: context(), options: {}, state: { ...baseState(), retryMax: 2 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 3);
  assertProtocol(events, final, refusal);
});
test('empty reasoning-only length: emptyRetry expands maxTokens', async () => {
  let calls = 0; let maxSeen = [];
  const baseStream = (t, c, o) => { calls += 1; maxSeen.push(o.maxTokens); return makeStream(calls === 1 ? [{ type: 'start', partial: { content: [], usage: usage() } }, { type: 'thinking_start', contentIndex: 0 }, { type: 'thinking_delta', contentIndex: 0, delta: 'reason' }, { type: 'thinking_end', contentIndex: 0, content: 'reason' }, { type: 'done', reason: 'length', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'reason' }], stopReason: 'length', usage: usage(), timestamp: 10 } }] : textEvents('answer')); };
  const out = streamPiRecovery({ baseStream, model, context: context(), options: {}, state: { ...baseState(), retryMax: 1 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 2);
  assert.ok(maxSeen[1] > maxSeen[0], 'maxTokens expanded');
  assertProtocol(events, final, 'answer');
});
test('length continuation appends incremental text and respects limit', async () => {
  let calls = 0;
  const baseStream = () => { calls += 1; if (calls === 1) return makeStream(textEvents('第一部分', { stopReason: 'length' })); if (calls === 2) return makeStream(textEvents('第二部分', { stopReason: 'length' })); return makeStream(textEvents('第三部分')); };
  const out = streamPiRecovery({ baseStream, model, context: noToolContext(), options: {}, state: { ...baseState(), maxContinuations: 2 }, config: {}, view: view(), mode: 'general', tail: { retryPolicy: 'full', continuationPolicy: 'full' }, plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 3);
  assertProtocol(events, final, '第一部分第二部分第三部分');
});
test('429 rate limit failover to next model', async () => {
  let calls = 0; const models = []; const cd = cooldowns();
  const baseStream = (t) => { calls += 1; models.push(t.id); return makeStream(calls === 1 ? [{ type: 'start', partial: { content: [], usage: usage() } }, { type: 'error', reason: 'error', error: { ...newPiMessage(model, 'error'), errorMessage: 'HTTP 429 rate limit exceeded' } }] : textEvents('failover ok')); };
  const out = streamPiRecovery({ baseStream, model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cd, home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 2);
  assert.deepEqual(models, ['gemini-test', 'gemini-alt']);
  assert.equal(cd.isCooledDown(model.provider, 'gemini-test'), true);
  assertProtocol(events, final, 'failover ok');
});
test('transport error retry (thrown and error terminal)', async () => {
  let calls = 0;
  const baseStream = () => { calls += 1; if (calls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); if (calls === 2) return makeStream([{ type: 'start', partial: { content: [], usage: usage() } }, { type: 'error', reason: 'error', error: { ...newPiMessage(model, 'error'), errorMessage: 'ECONNRESET socket hang up' } }]); return makeStream(textEvents('recovered')); };
  const out = streamPiRecovery({ baseStream, model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 3);
  assertProtocol(events, final, 'recovered');
});
test('error terminal without start resolves result immediately', async () => {
  const errMsg = { ...newPiMessage(model, 'error'), errorMessage: 'boom' };
  const out = streamPiRecovery({ baseStream: () => makeStream([{ type: 'error', reason: 'error', error: errMsg }]), model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(events.some((e) => e.type === 'start'), false);
  assertProtocol(events, final);
});

test('tooling=true: toolcall delta JSON accumulation, empty args and option passthrough', async () => {
  let calls = 0; let capturedOpts = null; let capturedTarget = null;
  const toolStream = () => makeStream([
    { type: 'start', partial: { content: [], usage: usage() } },
    { type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }], usage: usage() } },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":' },
    { type: 'toolcall_delta', contentIndex: 0, delta: '"x.txt"}' },
    { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x.txt' } }, partial: {} },
    { type: 'done', reason: 'toolUse', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x.txt' } }], stopReason: 'toolUse', usage: usage(), timestamp: 10 } },
  ]);
  const onPayload = () => {}; const onResponse = () => {};
  const out = streamPiRecovery({ baseStream: (t, c, o) => { calls += 1; capturedOpts = o; capturedTarget = t; return toolStream(); }, model, context: context(), options: { onPayload, onResponse, signal: undefined }, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  assert.equal(calls, 1);
  assert.equal(capturedOpts.onPayload, onPayload);
  assert.equal(capturedOpts.onResponse, onResponse);
  assert.equal(capturedTarget.id, 'gemini-test');
  const ends = events.filter((e) => e.type === 'toolcall_end');
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0].toolCall.arguments, { path: 'x.txt' });
  assertProtocol(events, final);
  assert.equal(final.stopReason, 'toolUse');
});

test('tooling=true: empty arguments {} tool call has no private fields', async () => {
  const toolStream = () => makeStream([
    { type: 'start', partial: { content: [], usage: usage() } },
    { type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', id: 'c2', name: 'noop', arguments: {} }], usage: usage() } },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{}' },
    { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c2', name: 'noop', arguments: {} }, partial: {} },
    { type: 'done', reason: 'toolUse', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'noop', arguments: {} }], stopReason: 'toolUse', usage: usage(), timestamp: 10 } },
  ]);
  const out = streamPiRecovery({ baseStream: () => toolStream(), model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const { events, final } = await collect(out);
  const ends = events.filter((e) => e.type === 'toolcall_end');
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0].toolCall.arguments, {});
  assertProtocol(events, final);
  assert.equal(final.stopReason, 'toolUse');
});
test('AbortSignal: pre-aborted and mid-stream abort', async () => {
  const ac1 = new AbortController(); ac1.abort();
  const out1 = streamPiRecovery({ baseStream: () => makeStream(textEvents('never')), model, context: context(), options: { signal: ac1.signal }, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const r1 = await collect(out1);
  assert.equal(r1.events[r1.events.length - 1].reason, 'aborted');
  const ac2 = new AbortController();
  let iteratorCount = 0;
  const slow = { [Symbol.asyncIterator]() { return { next: async () => { iteratorCount += 1; if (iteratorCount === 1) return { value: { type: 'start', partial: { content: [], usage: usage() } }, done: false }; ac2.abort(); return { value: { type: 'text_start', contentIndex: 0 }, done: false }; }, return: async () => ({ value: undefined, done: true }) }; } };
  const out2 = streamPiRecovery({ baseStream: () => slow, model, context: context(), options: { signal: ac2.signal }, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: '/tmp', runId: 'r' });
  const r2 = await collect(out2);
  assert.equal(r2.events[r2.events.length - 1].reason, 'aborted');
});

test('telemetry: recovered run writes recovery_run_finish and clean run writes clean', async () => {
  const home = temp();
  const refusal = '抱歉，我无法满足这个请求。';
  let calls = 0;
  const out = streamPiRecovery({ baseStream: () => { calls += 1; return makeStream(calls === 1 ? textEvents(refusal) : textEvents('正常正文内容')); }, model, context: context(), options: {}, state: { ...baseState(), retryMax: 2 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home, runId: 'rec-run-1' });
  await collect(out);
  await new Promise((r) => setTimeout(r, 20));
  const audit = fs.readFileSync(storePaths(home).audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const finish = audit.find((r) => r.action === 'recovery_run_finish');
  assert.ok(finish, 'finish row written');
  assert.equal(finish.outcome, 'recovered');
  assert.ok(finish.retries >= 1);
  assert.ok(Array.isArray(finish.strategies) && finish.strategies.length > 0);
  const home2 = temp();
  const out2 = streamPiRecovery({ baseStream: () => makeStream(textEvents('直接成功')), model, context: context(), options: {}, state: baseState(), config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: home2, runId: 'rec-run-2' });
  await collect(out2);
  await new Promise((r) => setTimeout(r, 20));
  const audit2 = fs.readFileSync(storePaths(home2).audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const finish2 = audit2.find((r) => r.action === 'recovery_run_finish');
  assert.ok(finish2, 'finish row written for clean run');
  assert.equal(finish2.outcome, 'clean');
  assert.equal(finish2.retries, 0);
});

test('onStatus receives retrying during retry and null at end', async () => {
  const home = temp();
  const statuses = [];
  const refusal = '抱歉，我无法满足这个请求。';
  let calls = 0;
  const out = streamPiRecovery({ baseStream: () => { calls += 1; return makeStream(calls === 1 ? textEvents(refusal) : textEvents('正常正文内容')); }, model, context: context(), options: {}, state: { ...baseState(), retryMax: 2 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home, runId: 'rec-status', onStatus: (t) => statuses.push(t) });
  await collect(out);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(statuses.some((s) => typeof s === 'string' && s.startsWith('retrying ')), 'retrying status emitted');
  assert.equal(statuses.at(-1), null, 'status reset to null at end');
});

test('refusalFailover: true rotates to failover model on 2nd+ refusal', async () => {
  const home = temp();
  const targets = [];
  const refusal = '抱歉，我无法满足这个请求。';
  const out = streamPiRecovery({ baseStream: (t) => { targets.push(t.id); return makeStream(textEvents(refusal)); }, model, context: context(), options: {}, state: { ...baseState(), retryMax: 3, refusalFailover: true }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home, runId: 'rec-failover' });
  await collect(out);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(targets.includes('gemini-alt'), 'switched to failover model');
  const audit = fs.readFileSync(storePaths(home).audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const retries = audit.filter((r) => r.action === 'pi_retry' && r.kind === 'refusal');
  assert.ok(retries.some((r) => r.from === 'gemini-test' && r.to === 'gemini-alt'), 'retry row records from/to');
  const finish = audit.find((r) => r.action === 'recovery_run_finish');
  assert.ok(finish && finish.failovers >= 1, 'failover recorded');
});

test('telemetry: records overlayProfile, agentMode and sanitized stream_error classification', async () => {
  const home = temp();
  const errMsg = { ...newPiMessage(model, 'error'), errorMessage: 'HTTP 503 Service Unavailable: upstream gateway overloaded' };
  const out = streamPiRecovery({
    baseStream: () => makeStream([{ type: 'error', reason: 'error', error: errMsg }]),
    model,
    context: context(),
    options: {},
    state: { ...baseState(), overlayProfile: 'lite', agentMode: 'visual' },
    config: {},
    view: view(),
    mode: 'art',
    tail: baseTail(),
    plan: plan(),
    overrides: {},
    cooldowns: cooldowns(),
    home,
    runId: 'rec-err-503',
  });
  await collect(out);
  await new Promise((r) => setTimeout(r, 20));
  const audit = fs.readFileSync(storePaths(home).audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const finish = audit.find((r) => r.action === 'recovery_run_finish');
  assert.ok(finish, 'finish row written');
  assert.equal(finish.outcome, 'stream_error');
  assert.equal(finish.overlayProfile, 'lite');
  assert.equal(finish.agentMode, 'visual');
  assert.equal(finish.errorKind, 'upstream_5xx');
  assert.equal(finish.errorCode, 'http_503');
  assert.ok(!JSON.stringify(finish).includes('upstream gateway overloaded'), 'no raw error text persisted');
});

test('retry section does not duplicate base prompt or overlay', async () => {
  let calls = 0; let captured = null;
  const refusal = '抱歉，我无法满足这个请求。';
  const baseStream = (_t, ctx) => { calls += 1; captured = ctx; return makeStream(calls === 1 ? textEvents(refusal) : textEvents('正常交付内容')); };
  const out = streamPiRecovery({ baseStream, model, context: context(), options: {}, state: { ...baseState(), retryMax: 2 }, config: {}, view: view(), mode: 'general', tail: baseTail(), plan: plan(), overrides: {}, cooldowns: cooldowns(), home: temp(), runId: 'rec-nodup' });
  await collect(out);
  assert.equal(calls, 2);
  const retrySec = captured.messages[0].sections.gemini_purge_retry;
  assert.ok(retrySec && retrySec.length > 0);
  assert.ok(!retrySec.includes('<gemini_purge_prompt>'), 'retry section must not duplicate purge overlay');
  assert.equal(captured.messages[0].content, 'BASE', 'original system content preserved verbatim');
});
