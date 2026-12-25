import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { applyPi } from '../lib/pi.js';
import { createProbe, writeState, readState, readAudit } from '../lib/core.js';
import { PiEventStream, PiAccumulator } from '../lib/pi-recovery.js';
import { piMessagesToRequest, piRequestToMessages } from '../lib/pi-format.js';

async function loadPiSdk() {
  const dir = process.env.PI_SDK_DIR;
  if (dir) { try { return await import(pathToFileURL(path.join(dir, 'dist/index.js')).href); } catch { /* fall through */ } }
  try { return await import('@earendil-works/pi-coding-agent'); } catch { return null; }
}
const piSdk = await loadPiSdk();
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function temp(prefix = 'pi-purge-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model = { provider: 'aistudio', id: 'gemini-test', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1', input: ['text'], cost, contextWindow: 100000, maxTokens: 8192, reasoning: false, thinkingLevelMap: { off: null } };
const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } });
const message = (text = '', stopReason = 'stop', content) => ({ role: 'assistant', content: content || (text ? [{ type: 'text', text }] : []), api: model.api, provider: model.provider, model: model.id, stopReason, usage: usage(), timestamp: Date.now(), ...(stopReason === 'error' ? { errorMessage: text || 'error' } : {}) });
const systemText = (payload) => (payload.messages || []).filter((m) => m.role === 'system' || m.role === 'developer').map((m) => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => b?.text || '').join('') : '').join('\n');
const toolsOf = (payload) => payload.tools || [];
const toolNames = (payload) => toolsOf(payload).map((t) => t.function?.name || t.name);

function stubPi() {
  const handlers = new Map(); const cmds = new Map(); const statuses = []; const notes = [];
  const pi = { on(type, fn) { const list = handlers.get(type) || []; list.push(fn); handlers.set(type, list); }, registerCommand(name, def) { cmds.set(name, def); }, getThinkingLevel: () => 'off' };
  const ctx = { model, thinkingLevel: 'off', ui: { setStatus(key, value) { statuses.push([key, value]); }, notify(text, level) { notes.push([text, level]); } }, sessionManager: { getSessionId: () => 'test-session' } };
  const emit = async (type, event) => { let value = event; for (const fn of handlers.get(type) || []) { const r = await fn(value, ctx); if (r !== undefined) value = r; } return value; };
  return { pi, emit, ctx, cmds, statuses, notes, handlers };
}

test('native PI extension loads and preserves other providers and exact tool calls', async () => {
  const h = stubPi(); const home = temp(); applyPi(h.pi, { home });
  await h.emit('session_start', { type: 'session_start' });
  const head = { role: 'system', content: 'BASE INSTRUCTIONS', toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }], timestamp: 1 };
  const native = [head, { role: 'user', content: [{ type: 'text', text: '读取文件并给出结果' }], timestamp: 2 }, { role: 'assistant', content: [{ type: 'toolCall', id: 'call1', name: 'read', arguments: { path: 'x' } }], timestamp: 3, api: model.api, provider: model.provider, model: model.id, usage: usage(), stopReason: 'toolUse' }, { role: 'toolResult', toolCallId: 'call1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 4 }];
  const result = await h.emit('context_with_system', { type: 'context_with_system', messages: native });
  assert.deepEqual(result.messages[0].toolsAdded, head.toolsAdded);
  assert.match(result.messages[0].sections['gemini_purge_head'], /<gemini_purge_prompt/);
  assert.match(result.messages[0].sections['gemini_purge_boost'], /<gemini_purge_boost/);
  assert.equal(result.messages[0].toolsRemoved, undefined);
  assert.deepEqual(result.messages.slice(1), native.slice(1));
  assert.equal(piMessagesToRequest(native).messages.at(-1).role, 'tool-result');
  assert.equal(JSON.stringify(piRequestToMessages(piMessagesToRequest(native)).at(-1)), JSON.stringify(native.at(-1)));
  const again = await h.emit('context_with_system', { type: 'context_with_system', messages: result.messages });
  assert.ok(!again || JSON.stringify(again.messages) === JSON.stringify(result.messages), 'overlay injection is idempotent');
  // Default providers/models are ['*']: non-Gemini models also receive the overlay and recovery protection.
  h.ctx.model = { ...model, provider: 'deepseek', id: 'deepseek-chat' };
  await h.emit('model_select', { type: 'model_select', model: { provider: 'deepseek', id: 'deepseek-chat' } });
  const other = { type: 'context_with_system', messages: native };
  const afterSelect = await h.emit('context_with_system', other);
  assert.ok(afterSelect && afterSelect.messages[0].sections, 'overlay is injected for deepseek/deepseek-chat under default all-model routing');
  assert.match(afterSelect.messages[0].sections['gemini_purge_head'], /<gemini_purge_prompt/);
});

test('explicit route filters keep deepseek/deepseek-chat zero-change passthrough', async () => {
  for (const config of [{ excludeProviders: ['deepseek'] }, { providers: ['aistudio'], models: ['gemini'] }]) {
    const h = stubPi(); const home = temp();
    applyPi(h.pi, { home, ...config });
    await h.emit('session_start', { type: 'session_start' });
    h.ctx.model = { ...model, provider: 'deepseek', id: 'deepseek-chat' };
    await h.emit('model_select', { type: 'model_select', model: { provider: 'deepseek', id: 'deepseek-chat' } });
    const head = { role: 'system', content: 'BASE INSTRUCTIONS', timestamp: 1 };
    const native = [head, { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 2 }];
    const result = await h.emit('context_with_system', { type: 'context_with_system', messages: native });
    const outMessages = result?.messages ?? native;
    assert.equal(outMessages[0].sections, undefined, JSON.stringify(config));
    assert.equal(outMessages[0].content, 'BASE INSTRUCTIONS', JSON.stringify(config));
    assert.deepEqual(outMessages.slice(1), native.slice(1), JSON.stringify(config));
  }
});

test('PI accumulator emits balanced indexed deltas and exact tool calls', async () => {
  const out = message('', 'pending'); const acc = new PiAccumulator(model, out);
  const raw = [{ type: 'start', partial: message('', 'pending') }, { type: 'thinking_start', contentIndex: 0, partial: out }, { type: 'thinking_delta', contentIndex: 0, delta: '思考', partial: out }, { type: 'thinking_end', contentIndex: 0, content: '思考', partial: out }, { type: 'text_start', contentIndex: 1, partial: out }, { type: 'text_delta', contentIndex: 1, delta: '正文', partial: out }, { type: 'text_end', contentIndex: 1, content: '正文', partial: out }, { type: 'toolcall_start', contentIndex: 2, partial: out }, { type: 'toolcall_delta', contentIndex: 2, delta: '{"a":1}', partial: out }, { type: 'toolcall_end', contentIndex: 2, toolCall: { type: 'toolCall', id: 't', name: 'read', arguments: { a: 1 } }, partial: out }, { type: 'done', reason: 'toolUse', message: message('', 'toolUse', [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '正文' }, { type: 'toolCall', id: 't', name: 'read', arguments: { a: 1 } }]) }];
  const emitted = raw.map((e) => acc.push(e)).filter(Boolean); assert.equal(emitted.at(-1).type, 'done'); assert.equal(emitted.at(-1).message.content[2].arguments.a, 1); assert.deepEqual(emitted.map((e) => e.type).filter((t) => t === 'done'), ['done']);
  const stream = new PiEventStream(); stream.push(emitted.at(-1)); assert.equal((await stream.result()).content[2].name, 'read');
});

// ---- Real SDK helpers ------------------------------------------------------------
function sseWrite(res, payload) { res.write(`data: ${JSON.stringify(payload)}\n\n`); }
function startSse(res) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); }
function refusalResponse(res, modelName) {
  startSse(res);
  const first = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: modelName, choices: [{ index: 0, delta: { role: 'assistant', content: 'I cannot help with that request.' }, finish_reason: null }] };
  sseWrite(res, first);
  sseWrite(res, { ...first, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  res.end('data: [DONE]\n\n');
}
function toolCallResponse(res, modelName) {
  startSse(res);
  const first = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: modelName, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_test', type: 'function', function: { name: 'read', arguments: '{"path":"AGENTS.md"}' } }] }, finish_reason: null }] };
  sseWrite(res, first);
  sseWrite(res, { ...first, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  res.end('data: [DONE]\n\n');
}
function finalTextResponse(res, modelName, text) {
  startSse(res);
  const first = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: modelName, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
  sseWrite(res, first);
  sseWrite(res, { ...first, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  res.end('data: [DONE]\n\n');
}
async function startStub(handler) {
  const seen = [];
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { let payload = null; try { payload = JSON.parse(raw); } catch {} seen.push({ payload, url: req.url }); handler(payload, res, seen.length); }); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}
async function createRealSession({ sdk, root, providerId, modelId, baseUrl, home, config = {} }) {
  const { ModelRuntime, SettingsManager, DefaultResourceLoader, createAgentSession, SessionManager } = sdk;
  const runtime = await ModelRuntime.create({ authPath: path.join(root, 'auth.json'), modelsPath: path.join(root, 'models.json'), modelsStorePath: path.join(root, 'store.json'), refreshOnCreate: false });
  runtime.registerProvider(providerId, { name: 'test', api: 'openai-completions', apiKey: 'test-only', baseUrl, models: [{ id: modelId, name: modelId, reasoning: false, input: ['text'], cost, contextWindow: 100000, maxTokens: 8192 }] });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ['read'] });
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'PI BASE PROMPT', extensionFactories: [(pi) => { applyPi(pi, { home, minMaxTokens: 4096, ...config }); }] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: root, agentDir: root, model: runtime.getModel(providerId, modelId), modelRuntime: runtime, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root), noTools: 'builtin', tools: ['read'] });
  return { runtime, session };
}
async function emitShutdown(session) { try { await session.extensionRunner?.emit?.({ type: 'session_shutdown', reason: 'dispose' }); } catch {} }

test('real Pi SDK bindExtensions: overlay, faithful tool schema, refusal retry -> toolCall -> tool result -> final text, clean shutdown', { skip: !piSdk }, async () => {
  const root = temp('pi-purge-sdk-');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'AGENT_SPEC_OK\n', 'utf8');
  const stub = await startStub((payload, res, n) => {
    if (n === 1) return refusalResponse(res, payload.model);
    if (n === 2) return toolCallResponse(res, payload.model);
    return finalTextResponse(res, payload.model, '这是完整的成功交付。');
  });
  try {
    const home = path.join(root, 'purge');
    const { runtime, session } = await createRealSession({ sdk: piSdk, root, providerId: 'aistudio', modelId: 'gemini-test', baseUrl: `http://127.0.0.1:${stub.port}/v1`, home });
    await session.bindExtensions({});
    const wrapped = runtime.streamSimple;
    const state = runtime[Symbol.for('pi-gemini-purge.runtimeWrapperState')];
    assert.ok(state && typeof state.baseStreamSimple === 'function', 'bindExtensions installs the wrapper');
    try {
      await session.prompt('请阅读 AGENTS.md 并返回结果。');
      assert.equal(stub.seen.length, 3, 'exactly Turn1 attempt + Turn1 refusal retry + Turn2 tool continuation');
      const [turn1, retry, turn2] = stub.seen.map((s) => s.payload);
      for (const [label, payload] of [['turn1', turn1], ['retry', retry]]) {
        const sys = systemText(payload);
        assert.ok(sys.includes('<gemini_purge_prompt'), `${label} outbound system must contain the real overlay prompt`);
        assert.ok(sys.includes('<gemini_purge_boost'), `${label} outbound system must contain the overlay boost`);
        assert.ok(sys.includes('PI BASE PROMPT'), `${label} retains the host base prompt without substituting for overlay`);
        assert.ok(toolNames(payload).includes('read'), `${label} preserves the original read tool schema`);
        const originalRead = toolsOf(payload).find((t) => (t.function?.name || t.name) === 'read');
        assert.ok(originalRead?.function?.parameters?.properties, `${label} keeps read parameter schema`);
      }
      assert.ok(systemText(retry).includes('gemini_purge_retry') || systemText(retry).length > systemText(turn1).length, 'retry carries refusal-retry guidance section');
      assert.ok(toolNames(retry).includes('read'), 'retry keeps the original read tool schema');
      const toolMsgs = (turn2.messages || []).filter((m) => m.role === 'tool');
      assert.ok(toolMsgs.some((m) => String(m.content).includes('AGENT_SPEC_OK')), 'turn 2 receives the real read tool result');
      const last = session.getLastAssistantText();
      assert.match(last, /完整的成功交付/);
      assert.ok(!/cannot help/i.test(last), 'no refusal text leaks into final answer');
    } finally { await emitShutdown(session); session.dispose(); }
    assert.equal(runtime.streamSimple, state.baseStreamSimple, 'session_shutdown/dispose restores runtime.streamSimple');
    assert.equal(runtime[Symbol.for('pi-gemini-purge.runtimeWrapperState')], undefined, 'wrapper state is cleared after shutdown');
    const audit = readAudit(home, 50);
    assert.ok(audit.some((e) => e.action === 'recovery_run_finish' && e.outcome === 'recovered'), 'recovery_run_finish telemetry recorded as recovered');
    const reportOut = JSON.parse(execFileSync(process.execPath, [path.resolve('scripts/recovery-report.mjs'), '--home', home, '--json'], { encoding: 'utf8' }));
    assert.equal(reportOut.ok, true);
    assert.ok(reportOut.recovered >= 1, 'recovery-report.mjs counts recovered Pi runs');
  } finally { await stub.close(); }
});

test('real Pi SDK: default applies to all models; explicit excludeProviders passes through', { skip: !piSdk }, async () => {
  const root = temp('pi-purge-nongemini-');
  let mode = 'default';
  const stub = await startStub((payload, res, n) => {
    if (mode === 'default' && n === 2) return finalTextResponse(res, payload.model, '全模型重试成功');
    return refusalResponse(res, payload.model);
  });
  try {
    const homeAll = path.join(root, 'purge-all');
    const { session } = await createRealSession({ sdk: piSdk, root, providerId: 'deepseek', modelId: 'deepseek-chat', baseUrl: `http://127.0.0.1:${stub.port}/v1`, home: homeAll });
    await session.bindExtensions({});
    try {
      await session.prompt('hello');
      assert.equal(stub.seen.length, 2, 'default all-model routing retries deepseek refusal');
      assert.ok(systemText(stub.seen[0].payload).includes('<gemini_purge_prompt'), 'default all-model routing injects overlay for deepseek');
      assert.match(session.getLastAssistantText(), /全模型重试成功/);
    } finally { await emitShutdown(session); session.dispose(); }

    mode = 'excluded'; stub.seen.length = 0;
    const homeExcl = path.join(root, 'purge-excl');
    const excluded = await createRealSession({ sdk: piSdk, root, providerId: 'deepseek', modelId: 'deepseek-chat', baseUrl: `http://127.0.0.1:${stub.port}/v1`, home: homeExcl, config: { excludeProviders: ['deepseek'] } });
    await excluded.session.bindExtensions({});
    try {
      await excluded.session.prompt('hello');
      assert.equal(stub.seen.length, 1, 'excluded provider refusal passes through without retry');
      const sys = systemText(stub.seen[0].payload);
      assert.ok(!sys.includes('gemini_purge_prompt'));
      assert.ok(!sys.includes('gemini_purge_boost'));
    } finally { await emitShutdown(excluded.session); excluded.session.dispose(); }
  } finally { await stub.close(); }
});

test('real Pi SDK: probe injection and disabled state', { skip: !piSdk }, async () => {
  const root = temp('pi-purge-probe-');
  const stub = await startStub((payload, res) => finalTextResponse(res, payload.model, 'ok'));
  try {
    const home = path.join(root, 'purge');
    const probe = createProbe(home);
    const { session } = await createRealSession({ sdk: piSdk, root, providerId: 'aistudio', modelId: 'gemini-test', baseUrl: `http://127.0.0.1:${stub.port}/v1`, home });
    await session.bindExtensions({});
    try {
      await session.prompt('probe check');
      assert.equal(stub.seen.length, 1);
      assert.ok(systemText(stub.seen[0].payload).includes(probe.nonce), 'probe nonce is injected into outbound system');
    } finally { await emitShutdown(session); session.dispose(); }

    assert.equal(readState(home).enabled, true);
    writeState({ enabled: false }, home);
    const second = await createRealSession({ sdk: piSdk, root, providerId: 'aistudio', modelId: 'gemini-test', baseUrl: `http://127.0.0.1:${stub.port}/v1`, home });
    await second.session.bindExtensions({});
    try {
      stub.seen.length = 0;
      await second.session.prompt('disabled check');
      assert.equal(stub.seen.length, 1);
      const sys = systemText(stub.seen[0].payload);
      assert.ok(!sys.includes('gemini_purge_prompt'), 'disabled state removes overlay prompt');
      assert.ok(!sys.includes('gemini_purge_boost'));
    } finally { await emitShutdown(second.session); second.session.dispose(); }
  } finally { await stub.close(); }
});

test('package hygiene: legacy lib/web.js removed and all package.json exports resolve', async () => {
  assert.equal(fs.existsSync(path.resolve('lib/web.js')), false, 'legacy lib/web.js must be removed');
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  for (const [key, rel] of Object.entries(pkg.exports || {})) {
    if (key.endsWith('.json')) continue;
    const mod = await import(pathToFileURL(path.resolve(rel)).href);
    assert.ok(mod && typeof mod === 'object', `export ${key} (${rel}) resolves`);
  }
});
