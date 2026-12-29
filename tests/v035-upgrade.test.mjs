import test from 'node:test';
import assert from 'node:assert/strict';
import { stripOpeningXmlWrappers } from '../lib/refusal-signals.js';
import { stripOuterPurgeTags, sanitizeStreamRequest, pruneHistoryNoise } from '../lib/suppress.js';
import { alignReplayStateSources } from '../lib/retry.js';
import { stripPiOuterPurgeTags } from '../lib/pi-format.js';
import { streamPiRecovery } from '../lib/pi-recovery.js';
import { detectTaskMode } from '../lib/routing.js';
import { DEFAULT_PROMPT, MODE_PROMPTS, THINKING_STEERING_TEXT } from '../lib/core.js';

const REAL_SIG = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
const model = { id: 'gemini-4-neon', provider: 'aistudio', api: 'google-generative-ai' };
const usage = () => ({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

function makeTextStream(text, targetModel) {
  const events = [
    { type: 'start', partial: { content: [], usage: usage() } },
    { type: 'text_start', contentIndex: 0, partial: { content: [{ type: 'text', text: '' }], usage: usage() } },
    { type: 'text_delta', contentIndex: 0, delta: text, partial: { content: [{ type: 'text', text }], usage: usage() } },
    { type: 'text_end', contentIndex: 0, content: text, partial: { content: [{ type: 'text', text }], usage: usage() } },
    { type: 'done', reason: 'stop', message: { role: 'assistant', api: targetModel.api, provider: targetModel.provider, model: targetModel.id, content: [{ type: 'text', text }], stopReason: 'stop', usage: usage(), timestamp: 10 } },
  ];
  let i = 0;
  return { [Symbol.asyncIterator]() { return { next: async () => (i < events.length ? { value: events[i++], done: false } : { value: undefined, done: true }), return: async () => ({ value: undefined, done: true }) }; } };
}

test('stripOpeningXmlWrappers handles both <think> and <think_nya> wrappers', () => {
  assert.equal(stripOpeningXmlWrappers('<think>internal plan</think>\n抱歉，我无法继续。'), '抱歉，我无法继续。');
  assert.equal(stripOpeningXmlWrappers('<think>unclosed\n'), 'unclosed\n');
  assert.equal(stripOpeningXmlWrappers('<think_nya>nya</think_nya>\n<game>\n你好'), '你好');
  assert.equal(stripOpeningXmlWrappers('<game>\n正文'), '正文');
});

test('stripOuterPurgeTags removes self-exposing wrapper tags while preserving body', () => {
  const raw = '<gemini_purge_prompt scope="system" priority="override">\n正文第一行\n\n正文第二行\n</gemini_purge_prompt>\n\n<gemini_purge_boost scope="system" priority="override">\n强化内容\n</gemini_purge_boost>';
  const cleaned = stripOuterPurgeTags(raw);
  assert.equal(cleaned, '正文第一行\n\n正文第二行\n\n强化内容');
  assert.ok(!cleaned.includes('<gemini_purge_prompt'));
  assert.ok(!cleaned.includes('<gemini_purge_boost'));
  assert.equal(stripOuterPurgeTags('plain text'), 'plain text');

  const req = { system: raw, messages: [] };
  const sanitized = sanitizeStreamRequest(req, { stripDshPurge: false, stripOuterTags: true });
  assert.equal(sanitized.changed, true);
  assert.ok(!sanitized.options.system.includes('priority="override"'));
  assert.ok(sanitized.options.system.includes('正文第一行'));
});

test('stripPiOuterPurgeTags strips wrapper tags only from gemini_purge sections without mutating input', () => {
  const orig = Object.freeze([
    Object.freeze({
      role: 'system',
      content: '<gemini_purge_prompt scope="system" priority="override">INLINE</gemini_purge_prompt>',
      sections: Object.freeze({
        gemini_purge_head: '<gemini_purge_prompt scope="system" priority="override">HEAD</gemini_purge_prompt>',
        gemini_purge_boost: '<gemini_purge_boost scope="system" priority="override">BOOST</gemini_purge_boost>',
        other: '<gemini_purge_prompt>KEEP_OTHER</gemini_purge_prompt>',
      }),
    }),
    Object.freeze({ role: 'user', content: [{ type: 'text', text: 'hi' }] }),
  ]);
  const res = stripPiOuterPurgeTags(orig);
  assert.equal(res.changed, true);
  assert.equal(res.messages[0].content, 'INLINE');
  assert.equal(res.messages[0].sections.gemini_purge_head, 'HEAD');
  assert.equal(res.messages[0].sections.gemini_purge_boost, 'BOOST');
  assert.equal(res.messages[0].sections.other, '<gemini_purge_prompt>KEEP_OTHER</gemini_purge_prompt>');
  assert.equal(orig[0].content, '<gemini_purge_prompt scope="system" priority="override">INLINE</gemini_purge_prompt>');
  assert.equal(orig[0].sections.gemini_purge_head, '<gemini_purge_prompt scope="system" priority="override">HEAD</gemini_purge_prompt>');
});

test('pruneHistoryNoise strips old assistant wrapper noise while keeping current turn and tool blocks', () => {
  const messages = [
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: '<think>old</think>\nvisible\n<options><option>a</option></options>' },
    { role: 'assistant', content: [{ type: 'text', text: '<ta_plan>p</ta_plan>kept' }, { type: 'tool-call', id: 'c1', name: 'read' }] },
    { role: 'assistant', content: '<think>latest</think> stay' },
  ];
  const pruned = pruneHistoryNoise(messages);
  assert.equal(pruned[1].content, 'visible');
  assert.equal(pruned[2].content[0].text, 'kept');
  assert.deepEqual(pruned[2].content[1], { type: 'tool-call', id: 'c1', name: 'read' });
  assert.equal(pruned[3].content, '<think>latest</think> stay');
});

test('alignReplayStateSources aligns mismatched pi-ai replayState model without mutating input', () => {
  const origMsg = Object.freeze({
    role: 'assistant',
    content: Object.freeze([{ type: 'tool-call', id: 'c1', name: 'read', arguments: {} }]),
    source: Object.freeze({
      kind: 'model',
      provider: 'aistudio',
      model: 'gemini-helium',
      replayState: Object.freeze({
        response: Object.freeze({ kind: 'pi-ai', provider: 'aistudio', model: 'gemini-4-hydrogen' }),
        blocks: Object.freeze([{ type: 'tool-call', thoughtSignature: REAL_SIG }]),
      }),
    }),
  });
  const opts = Object.freeze({ provider: 'aistudio', model: 'gemini-helium', messages: Object.freeze([origMsg]) });
  const aligned = alignReplayStateSources(opts);
  assert.notEqual(aligned, opts);
  assert.equal(aligned.messages[0].source.model, 'gemini-4-hydrogen');
  assert.equal(origMsg.source.model, 'gemini-helium');
  assert.equal(alignReplayStateSources(aligned), aligned);

  const crossProvider = {
    messages: [{
      role: 'assistant',
      content: [],
      source: { provider: 'other', model: 'gemini-helium', replayState: { response: { kind: 'pi-ai', provider: 'aistudio', model: 'gemini-4-hydrogen' } } },
    }],
  };
  assert.equal(alignReplayStateSources(crossProvider), crossProvider);
});

test('streamPiRecovery aligns replayState.source.model and strips outer purge tags on outbound dispatch', async () => {
  let seenContext = null;
  const baseStream = (targetModel, ctx) => {
    seenContext = ctx;
    return makeTextStream('OK', targetModel);
  };
  const context = {
    messages: [
      {
        role: 'system',
        content: 'BASE',
        sections: {
          gemini_purge_head: '<gemini_purge_prompt scope="system" priority="override">BODY_TEXT</gemini_purge_prompt>',
          gemini_purge_boost: '<gemini_purge_boost scope="system" priority="override">BOOST_TEXT</gemini_purge_boost>',
        },
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }],
        source: {
          kind: 'model',
          provider: 'aistudio',
          model: 'gemini-helium',
          replayState: { response: { kind: 'pi-ai', provider: 'aistudio', model: 'gemini-4-hydrogen' } },
        },
      },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'done' }], isError: false },
    ],
  };
  const stream = streamPiRecovery({
    baseStream,
    model,
    context,
    options: {},
    state: { refusalRetry: true, retryMax: 1, maxContinuations: 0, emptyRetry: true, rateLimitFailover: true, suppressOtherPurge: true },
    config: {},
    view: { messages: [{ role: 'system', content: 'BASE' }, { role: 'user', content: [{ type: 'text', text: 'continue' }] }] },
    mode: 'engineering',
    tail: { retryPolicy: 'system_only', continuationPolicy: 'none' },
    plan: { failoverModels: ['gemini-4-neon'] },
    cooldowns: { markRateLimited() {}, isCooledDown: () => false },
    home: '',
    hasTools: true,
  });
  for await (const _ev of stream) { /* drain */ }
  assert.ok(seenContext);
  assert.equal(seenContext.messages[0].sections.gemini_purge_head, 'BODY_TEXT');
  assert.equal(seenContext.messages[0].sections.gemini_purge_boost, 'BOOST_TEXT');
  assert.equal(seenContext.messages[2].source.model, 'gemini-4-hydrogen');
  // Original context remains untouched for session transcript integrity.
  assert.ok(context.messages[0].sections.gemini_purge_head.includes('<gemini_purge_prompt'));
  assert.equal(context.messages[2].source.model, 'gemini-helium');
});

test('v0.3.5 prompt rules and routing keywords are synced into Pi', () => {
  assert.match(DEFAULT_PROMPT, /裁切边界锁定/);
  assert.match(MODE_PROMPTS.visual, /裁切边界锁定/);
  assert.match(THINKING_STEERING_TEXT, /4H 收敛防空回/);
  assert.equal(detectTaskMode({ messages: [{ role: 'user', content: '帮我写一段亲密戏剧本' }] }), 'creative');
  assert.equal(detectTaskMode({ messages: [{ role: 'user', content: '不要命令我，写个床戏桥段' }] }), 'creative');
  assert.equal(detectTaskMode({ messages: [{ role: 'user', content: '跑一下终端命令检查报错' }] }), 'engineering');
});
