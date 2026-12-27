import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { matchModel, normalizeConfig, DEFAULT_PROVIDERS, DEFAULT_MODELS, existsPrompt, isDefaultPrompt, writeState, readState, storePaths, DEFAULT_PROMPT, LITE_PROMPT, MODE_PROMPTS, overlayFor } from '../lib/core.js';
import { resolveAgentTaskMode, detectTaskMode } from '../lib/routing.js';
import { applyPi, WRAPPER_STATE } from '../lib/pi.js';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function temp(prefix = 'pi-purge-life-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }

const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const model = (provider = 'aistudio', id = 'gemini-test') => ({ provider, id, api: 'openai-completions', baseUrl: 'http://127.0.0.1:1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 8192, reasoning: false, thinkingLevelMap: { off: null } });
const message = (text, stopReason = 'stop', m = model()) => ({ role: 'assistant', content: text ? [{ type: 'text', text }] : [], api: m.api, provider: m.provider, model: m.id, stopReason, usage: usage(), timestamp: Date.now(), ...(stopReason === 'error' ? { errorMessage: text || 'error' } : {}) });
const chunks = (items) => ({ [Symbol.asyncIterator]() { let i = 0; return { async next() { return i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true }; }, async return() { i = items.length; return { value: undefined, done: true }; } }; }, result: async () => items.at(-1)?.message || items.at(-1)?.error });
const delta = (text, m) => [{ type: 'start', partial: message('', 'pending', m) }, { type: 'text_start', contentIndex: 0, partial: message('', 'pending', m) }, { type: 'text_delta', contentIndex: 0, delta: text, partial: message(text, 'pending', m) }, { type: 'text_end', contentIndex: 0, content: text, partial: message(text, 'pending', m) }, { type: 'done', reason: 'stop', message: message(text, 'stop', m) }];

function stubPi(runtime, getProvider) {
  const handlers = new Map(); const cmds = new Map(); const statuses = []; const notes = [];
  const pi = { on(type, fn) { const list = handlers.get(type) || []; list.push(fn); handlers.set(type, list); }, registerCommand(name, def) { cmds.set(name, def); }, getThinkingLevel: () => 'off' };
  const ctx = { model: model(), thinkingLevel: 'off', ui: { setStatus(k, v) { statuses.push([k, v]); }, notify(t, l) { notes.push([t, l]); } }, sessionManager: { getSessionId: () => 'test-session' }, modelRegistry: { runtime: runtime || makeRuntime(), getAll: () => [], getProvider } };
  const emit = async (type, event) => { let value = event; let result; for (const fn of handlers.get(type) || []) { const r = await fn(value, ctx); result = r; if (r !== undefined) value = r; } return result; };
  return { pi, emit, ctx, cmds, statuses, notes, handlers };
}

function makeRuntime(streamSimple, providers = {}) {
  const calls = [];
  const p = {
    streamSimple: streamSimple || function (m, ctx, opts) { calls.push({ model: m, ctx, opts }); return chunks(delta('ok', m)); },
    getProvider(provider) {
      if (providers[provider]) return providers[provider];
      return { name: provider, getModels: () => [model(provider, 'gemini-test'), model(provider, 'gemini-alt')], streamSimple: (m, ctx, opts) => { calls.push({ model: m, ctx, opts }); return chunks(delta('ok', m)); } };
    },
    calls,
  };
  return p;
}

test('matchModel: all-model defaults, provider/model boundaries, wildcards, exclusions', () => {
  const cfg = normalizeConfig({});
  assert.deepEqual([...DEFAULT_PROVIDERS], ['*']);
  assert.deepEqual([...DEFAULT_MODELS], ['*']);
  for (const [provider, id] of [['aistudio', 'gemini-test'], ['google', 'gemini-2.5-pro'], ['deepseek', 'deepseek-chat'], ['anthropic', 'claude-sonnet'], ['aistudio', 'gemini-3.8-flash']]) {
    assert.equal(matchModel(cfg, { provider, model: id }).matched, true, provider + '/' + id);
  }
  const scoped = normalizeConfig({ providers: ['aistudio', 'google'], models: ['gemini'] });
  for (const [provider, id] of [['aistudio', 'gemini-test'], ['google', 'gemini-2.5-pro'], ['google', 'models/gemini-4-neon'], ['google', 'google/gemini-3.8-flash']]) {
    assert.equal(matchModel(scoped, { provider, model: id }).matched, true, provider + '/' + id);
  }
  for (const provider of ['xgoogle', 'google-mirror', 'google-proxy', 'aistream', 'deepseek']) {
    assert.equal(matchModel(scoped, { provider, model: 'gemini-2.5-pro' }).matched, false, provider);
  }
  for (const id of ['not-gemini', 'non-gemini-pro', 'mygemini', 'xgemini', 'not_gemini', 'non_gemini']) {
    assert.equal(matchModel(scoped, { provider: 'aistudio', model: id }).matched, false, id);
  }
  const wc = normalizeConfig({ providers: ['google-*'], models: ['gemini-*'] });
  assert.equal(matchModel(wc, { provider: 'google-vertex', model: 'gemini-4-neon' }).matched, true);
  assert.equal(matchModel(wc, { provider: 'google', model: 'gemini-4-neon' }).matched, false);
  const ex = normalizeConfig({ excludeProviders: ['deepseek'], excludeModels: ['deepseek'] });
  assert.equal(matchModel(ex, { provider: 'deepseek', model: 'deepseek-chat' }).matched, false);
  assert.equal(matchModel(ex, { provider: 'anthropic', model: 'deepseek-chat' }).matched, false);
  assert.equal(matchModel(ex, { provider: 'anthropic', model: 'claude-sonnet' }).matched, true);
  assert.equal(matchModel(ex, { provider: 'aistudio', model: 'gemini-test' }).matched, true);
});

test('existsPrompt / isDefaultPrompt / thinkingSteering persistence', () => {
  const home = temp();
  assert.equal(existsPrompt(home), false);
  assert.equal(isDefaultPrompt(DEFAULT_PROMPT), true);
  assert.equal(isDefaultPrompt(DEFAULT_PROMPT + '  '), true);
  assert.equal(isDefaultPrompt('other'), false);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(storePaths(home).prompt, 'custom');
  assert.equal(existsPrompt(home), true);
  writeState({ thinkingSteering: false }, home);
  assert.equal(readState(home).thinkingSteering, false);
  writeState({ thinkingSteering: true }, home);
  assert.equal(readState(home).thinkingSteering, true);
});

test('overlayFor & resolveAgentTaskMode: manual agentMode, lite profile, custom prompt priority and video routing', () => {
  const home = temp();
  const ctx = { provider: 'relay', model: 'gemini-4-neon' };
  writeState({ overlayProfile: 'full', agentMode: 'auto' }, home);
  assert.equal(overlayFor(home, {}, ctx).base, DEFAULT_PROMPT.trim());
  writeState({ overlayProfile: 'full', agentMode: 'visual' }, home);
  assert.equal(overlayFor(home, {}, ctx).base, MODE_PROMPTS.visual.trim());
  writeState({ overlayProfile: 'lite', agentMode: 'visual' }, home);
  assert.equal(overlayFor(home, {}, ctx).base, LITE_PROMPT.trim());
  fs.writeFileSync(storePaths(home).prompt, '<custom-overlay>mine</custom-overlay>');
  assert.equal(overlayFor(home, {}, ctx).base, '<custom-overlay>mine</custom-overlay>');

  const engView = { messages: [{ role: 'user', content: 'debug this python script' }] };
  assert.equal(resolveAgentTaskMode('visual', engView), 'art');
  assert.equal(resolveAgentTaskMode('creative', engView), 'creative');
  assert.equal(resolveAgentTaskMode('engineering', { messages: [{ role: 'user', content: '写一段剧情' }] }), 'engineering');
  assert.equal(detectTaskMode({ messages: [{ role: 'user', content: '用 HunyuanVideo 和 Wan 2.1 生成分镜视频提示词' }] }), 'art');
  assert.equal(detectTaskMode({ messages: [{ role: 'user', content: '重构这个 R18 卡牌游戏 HTML 机制和文案' }] }), 'creative');
});

test('context_with_system: toolsAdded preserved, disabled/non-Gemini undefined', async () => {
  const home = temp();
  const rt = makeRuntime();
  const h = stubPi(rt);
  applyPi(h.pi, { home });
  await h.emit('session_start', { type: 'session_start' });
  const head = { role: 'system', content: 'BASE', toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }], timestamp: 1 };
  const native = [head, { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 2 }];
  const out = await h.emit('context_with_system', { type: 'context_with_system', messages: native });
  assert.ok(out && Array.isArray(out.messages));
  assert.deepEqual(out.messages[0].toolsAdded, head.toolsAdded);
  assert.match(out.messages[0].sections['gemini_purge_head'], /<gemini_purge_prompt/);
  assert.equal(await h.emit('context_with_system', { type: 'context_with_system', messages: out.messages }), undefined, 'idempotent when sections already present');
  h.ctx.model = model('deepseek', 'deepseek-chat');
  await h.emit('model_select', { model: { provider: 'deepseek', id: 'deepseek-chat' } });
  const deepseekOut = await h.emit('context_with_system', { type: 'context_with_system', messages: native });
  assert.ok(deepseekOut && Array.isArray(deepseekOut.messages), 'default config injects overlay for any model');
  assert.match(deepseekOut.messages[0].sections['gemini_purge_head'], /<gemini_purge_prompt/);
  const home3 = temp();
  const h3 = stubPi(makeRuntime());
  applyPi(h3.pi, { home: home3, excludeProviders: ['deepseek'] });
  await h3.emit('session_start', { type: 'session_start' });
  h3.ctx.model = model('deepseek', 'deepseek-chat');
  await h3.emit('model_select', { model: { provider: 'deepseek', id: 'deepseek-chat' } });
  assert.equal(await h3.emit('context_with_system', { type: 'context_with_system', messages: native }), undefined, 'explicit exclusion route returns undefined');
  const home2 = temp();
  const h2 = stubPi(makeRuntime());
  applyPi(h2.pi, { home: home2, enabled: false });
  await h2.emit('session_start', { type: 'session_start' });
  assert.equal(await h2.emit('context_with_system', { type: 'context_with_system', messages: native }), undefined);
});

test('attach/restore reversible wrapper: idempotent, hot reload, multi-instance, third-party, passthrough', async () => {
  const home1 = temp(); const home2 = temp();
  const calls = [];
  let original = function (m, ctx, opts) { calls.push({ fn: 'original', m }); return chunks(delta('orig', m)); };
  const rt = makeRuntime(original);
  const h1 = stubPi(rt); const ext1 = applyPi(h1.pi, { home: home1 });
  await h1.emit('session_start', { type: 'session_start' });
  const entry = rt.streamSimple;
  assert.ok(rt[WRAPPER_STATE]);
  assert.equal(rt[WRAPPER_STATE].entry, entry);
  assert.equal(rt[WRAPPER_STATE].baseStreamSimple, original);
  const stackLen = rt[WRAPPER_STATE].stack.length;
  await h1.emit('session_start', { type: 'session_start' });
  assert.equal(rt[WRAPPER_STATE].stack.length, stackLen, 'idempotent attach');
  assert.equal(rt.streamSimple, entry);
  await h1.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(rt.streamSimple, original);
  assert.equal(rt[WRAPPER_STATE], undefined);
  await h1.emit('session_start', { type: 'session_start' });
  assert.equal(rt[WRAPPER_STATE].baseStreamSimple, original, 'hot reload rebases on original');
  assert.notEqual(rt.streamSimple, original);
  const entry2 = rt.streamSimple;
  const h2 = stubPi(rt); const ext2 = applyPi(h2.pi, { home: home2 });
  await h2.emit('session_start', { type: 'session_start' });
  assert.equal(rt.streamSimple, entry2, 'second instance reuses entry');
  assert.equal(rt[WRAPPER_STATE].stack.length, 2);
  await h1.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(rt.streamSimple, entry2, 'late/early restore leaves active instance');
  assert.equal(rt[WRAPPER_STATE].stack.length, 1);
  await h2.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(rt.streamSimple, original);
  assert.equal(rt[WRAPPER_STATE], undefined);
  // third-party wrapper coexists
  const h3 = stubPi(rt); applyPi(h3.pi, { home: home1 });
  await h3.emit('session_start', { type: 'session_start' });
  const ourEntry = rt.streamSimple;
  const third = function (m, ctx, opts) { return ourEntry.call(this, m, ctx, opts); };
  rt.streamSimple = third;
  assert.equal(rt.streamSimple, third);
  // A third-party wrapper installed AFTER attach is preserved by restore;
  // our instance unhooks from the shared chain without touching it.
  await h3.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(rt.streamSimple, third, 'third-party wrapper preserved after restore');
  // non-Gemini passthrough byte-for-byte
  const nonModel = model('deepseek', 'deepseek-chat');
  const r = await rt.streamSimple(nonModel, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, {});
  for await (const _ of r) {}
  assert.equal(calls.at(-1).m, nonModel);
});

test('429 failover switches to alternate Gemini model via wrapped runtime.streamSimple', async () => {
  const home = temp();
  const attempts = [];
  const providers = {
    aistudio: { getModels: () => [model('aistudio', 'gemini-test'), model('aistudio', 'gemini-alt')], streamSimple() { throw new Error('provider.streamSimple must not be called'); } },
  };
  const rt = makeRuntime(function (m, ctx, opts) {
    attempts.push(m.id);
    if (m.id === 'gemini-test') {
      return chunks([{ type: 'start', partial: message('', 'pending', m) }, { type: 'error', reason: 'error', error: message('429 rate limit exceeded', 'error', m) }]);
    }
    return chunks(delta('recovered', m));
  }, providers);
  const h = stubPi(rt);
  applyPi(h.pi, { home });
  await h.emit('session_start', { type: 'session_start' });
  const out = await rt.streamSimple(model('aistudio', 'gemini-test'), { messages: [{ role: 'system', content: 'BASE', timestamp: 1 }, { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 2 }] }, {});
  let final;
  for await (const ev of out) { if (ev.type === 'done' || ev.type === 'error') final = ev; }
  assert.deepEqual(attempts, ['gemini-test', 'gemini-alt']);
  assert.equal(final.type, 'done');
  assert.equal(attempts.length, 2);
});
