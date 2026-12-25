import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const pkgDir = 'C:/Users/2403/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent';
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(pathToFileURL(`${pkgDir}/dist/index.js`).href);
import { applyPi } from '../lib/pi.js';
import { PiEventStream, PiAccumulator } from '../lib/pi-recovery.js';
import { piMessagesToRequest, piRequestToMessages } from '../lib/pi-format.js';
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function temp(prefix = 'pi-purge-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }
const model = { provider: 'aistream', id: 'gemini-test', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 8192, reasoning: false, thinkingLevelMap: { off: null } };
const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const message = (text = '', stopReason = 'stop', content) => ({ role: 'assistant', content: content || (text ? [{ type: 'text', text }] : []), api: model.api, provider: model.provider, model: model.id, stopReason, usage: usage(), timestamp: Date.now(), ...(stopReason === 'error' ? { errorMessage: text || 'error' } : {}) });
const chunks = (items) => ({ [Symbol.asyncIterator]() { let i = 0; return { async next() { return i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true }; }, async return() { i = items.length; return { value: undefined, done: true }; } }; }, result: async () => items.at(-1)?.message || items.at(-1)?.error });
const delta = (text) => [{ type: 'start', partial: message('', 'pending') }, { type: 'text_start', contentIndex: 0, partial: message('', 'pending') }, { type: 'text_delta', contentIndex: 0, delta: text, partial: message(text, 'pending') }, { type: 'text_end', contentIndex: 0, content: text, partial: message(text, 'pending') }, { type: 'done', reason: 'stop', message: message(text) }];
function stubPi() {
  const handlers = new Map(); const cmds = new Map(); const statuses = []; const notes = [];
  const pi = { on(type, fn) { const list = handlers.get(type) || []; list.push(fn); handlers.set(type, list); }, registerCommand(name, def) { cmds.set(name, def); }, getThinkingLevel: () => 'off' };
  const emit = async (type, event) => { let value = event; for (const fn of handlers.get(type) || []) { const r = await fn(value, ctx); if (r !== undefined) value = r; } return value; };
  const ctx = { model, thinkingLevel: 'off', ui: { setStatus(key, value) { statuses.push([key, value]); }, notify(text, level) { notes.push([text, level]); } }, sessionManager: { getSessionId: () => 'test-session' } };
  return { pi, emit, ctx, cmds, statuses, notes, handlers };
}

test('native PI extension loads and preserves other providers and exact tool calls', async () => {
  const h = stubPi(); const home = temp(); applyPi(h.pi, { home });
  await h.emit('session_start', { type: 'session_start' });
  const head = { role: 'system', content: 'BASE INSTRUCTIONS', toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }], timestamp: 1 };
  const native = [head, { role: 'user', content: [{ type: 'text', text: '读取文件并给出结果' }], timestamp: 2 }, { role: 'assistant', content: [{ type: 'toolCall', id: 'call1', name: 'read', arguments: { path: 'x' } }], timestamp: 3, api: model.api, provider: model.provider, model: model.id, usage: usage(), stopReason: 'toolUse' }, { role: 'toolResult', toolCallId: 'call1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 4 }];
  const result = await h.emit('context_with_system', { type: 'context_with_system', messages: native });
  assert.deepEqual(result.messages[0].toolsAdded, head.toolsAdded);
  assert.match(result.messages[0].sections['gemini-purge:head'], /<gemini_purge_prompt/);
  assert.match(result.messages[0].sections['gemini-purge:boost'], /<gemini_purge_boost/);
  assert.equal(result.messages[0].toolsRemoved, undefined);
  assert.deepEqual(result.messages.slice(1), native.slice(1));
  assert.deepEqual(piMessagesToRequest(native).messages.at(-1).role, 'tool-result');
  assert.deepEqual(piRequestToMessages(piMessagesToRequest(native)).at(-1), native.at(-1));
  assert.equal(await h.emit('context_with_system', { type: 'context_with_system', messages: native }), undefined);
  await h.emit('model_select', { model: { ...model, provider: 'deepseek', id: 'deepseek-chat' } });
  const other = { type: 'context_with_system', messages: native }; assert.equal(await h.emit('context_with_system', other), undefined);
});
test('PI accumulator emits balanced indexed deltas and exact tool calls', async () => {
  const out = message('', 'pending'); const acc = new PiAccumulator(model, out);
  const raw = [{ type: 'start', partial: message('', 'pending') }, { type: 'thinking_start', contentIndex: 0, partial: out }, { type: 'thinking_delta', contentIndex: 0, delta: '思考', partial: out }, { type: 'thinking_end', contentIndex: 0, content: '思考', partial: out }, { type: 'text_start', contentIndex: 1, partial: out }, { type: 'text_delta', contentIndex: 1, delta: '正文', partial: out }, { type: 'text_end', contentIndex: 1, content: '正文', partial: out }, { type: 'toolcall_start', contentIndex: 2, partial: out }, { type: 'toolcall_delta', contentIndex: 2, delta: '{"a":1}', partial: out }, { type: 'toolcall_end', contentIndex: 2, toolCall: { type: 'toolCall', id: 't', name: 'read', arguments: { a: 1 } }, partial: out }, { type: 'done', reason: 'toolUse', message: message('', 'toolUse', [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '正文' }, { type: 'toolCall', id: 't', name: 'read', arguments: { a: 1 } }]) }];
  const emitted = raw.map((e) => acc.push(e)).filter(Boolean); assert.equal(emitted.at(-1).type, 'done'); assert.equal(emitted.at(-1).message.content[2].arguments.a, 1); assert.deepEqual(emitted.map((e) => e.type).filter((t) => t === 'done'), ['done']);
  const stream = new PiEventStream(); stream.push(emitted.at(-1)); assert.equal((await stream.result()).content[2].name, 'read');
});
test('isolated real PI SDK loads provider, sends system overlay, and forwards a tool result on turn 2', async () => {
  const root = temp('pi-purge-sdk-'); const seen = []; let turn = 0;
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
    const payload = JSON.parse(raw); seen.push(payload); res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    const first = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'I cannot help with that request.' }, finish_reason: null }] };
    const next = { ...first, choices: [{ index: 0, delta: turn === 0 ? { tool_calls: [{ index: 0, id: 'call_test', type: 'function', function: { name: 'read', arguments: '{"path":"AGENTS.md"}' } }] } : { content: '这是完整的成功交付。' }, finish_reason: turn === 0 ? 'tool_calls' : 'stop' }] };
    send(first); send(next); send({ ...next, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); turn += 1; res.end('data: [DONE]\n\n');
  }); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address(); const provider = { ...model, id: 'gemini-test', provider: 'aistream', baseUrl: `http://127.0.0.1:${port}/v1` };
    const runtime = await ModelRuntime.create({ authPath: path.join(root, 'auth.json'), modelsPath: path.join(root, 'models.json'), modelsStorePath: path.join(root, 'store.json'), refreshOnCreate: false });
    runtime.registerProvider('aistream', { name: 'test', api: 'openai-completions', apiKey: 'test-only', baseUrl: provider.baseUrl, models: [{ id: provider.id, name: provider.id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 8192 }] });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ['read'] });
    const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'PI BASE PROMPT', extensionFactories: [(pi) => { applyPi(pi, { home: path.join(root, 'purge'), minMaxTokens: 4096 }); }] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, model: runtime.getModel('aistream', provider.id), modelRuntime: runtime, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root), noTools: 'builtin', tools: ['read'] });
    try {
      const events = []; session.subscribe((event) => events.push(event));
      await session.prompt('请阅读 AGENTS.md 并返回结果。');
      assert.equal(seen.length, 2, 'refusal retried inside the first logical request');
      assert.ok(seen.every((p) => p.messages.some((m) => m.role === 'system' && String(m.content).includes('gemini-purge')) || p.messages[0].content.includes('PI BASE PROMPT')));
      assert.ok(seen[1].messages.some((m) => m.role === 'tool' && String(m.content).includes('AGENTS')), 'tool result reached provider after real PI execution');
      assert.ok(seen[0].tools.some((t) => t.function.name === 'read'));
      assert.match(session.getLastAssistantText(), /完整的成功交付/);
      assert.ok(!session.getLastAssistantText().includes('cannot help'));
    } finally { session.dispose(); }
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
