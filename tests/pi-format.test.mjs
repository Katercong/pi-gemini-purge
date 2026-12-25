import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_TYPES,
  nativePi,
  cloneValue,
  piContextText,
  piMessagesToRequest,
  piRequestToMessages,
  withPiSystem,
  sanitizePiRequest,
} from '../lib/pi-format.js';

const usage = () => ({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const toolCallBlock = () => ({ type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'x.txt', limit: 10 } });
const imageBlock = () => ({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png', id: 'img_1', filename: 'x.png' });

function nativeConversation() {
  return [
    {
      role: 'system',
      content: 'BASE INSTRUCTIONS',
      sections: { 'gemini-purge:head': '<gemini_purge_prompt>P</gemini_purge_prompt>', persona: 'AI' },
      toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
      toolsRemoved: ['bash'],
      timestamp: 1,
    },
    { role: 'user', content: [{ type: 'text', text: '读取文件' }], timestamp: 2, source: { kind: 'user' } },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先读文件' },
        { type: 'text', text: '好的' },
        toolCallBlock(),
      ],
      api: 'openai-completions', provider: 'aistream', model: 'gemini-test',
      usage: usage(), stopReason: 'toolUse', timestamp: 3,
    },
    {
      role: 'toolResult', toolCallId: 'call_1', toolName: 'read',
      content: [{ type: 'text', text: 'ok' }, imageBlock()],
      isError: false, timestamp: 4,
    },
    { role: 'assistant', content: [{ type: 'text', text: '完成了' }], api: 'openai-completions', provider: 'aistream', model: 'gemini-test', usage: usage(), stopReason: 'stop', timestamp: 5 },
  ];
}

test('exports keep their contract', () => {
  for (const t of ['toolCall', 'tool-call', 'toolResult', 'tool-result']) assert.ok(TOOL_TYPES.has(t));
  assert.equal(nativePi({ format: 'pi' }), true);
  assert.equal(nativePi({ format: 'dsh' }), false);
  const src = { a: [{ b: 1 }] };
  const copy = cloneValue(src);
  assert.deepEqual(copy, src);
  assert.notEqual(copy.a, src.a);
  assert.equal(withPiSystem([{ role: 'user' }], (h) => ({ ...h, x: 1 }))[0].role, 'user');
});

test('piContextText joins system content with string sections only', () => {
  const msgs = [{ role: 'system', content: 'BASE', sections: { a: 'sec-a', b: 42, c: 'sec-c' } }];
  assert.equal(piContextText(msgs), 'BASE\nsec-a\nsec-c');
});

test('system sections/toolsAdded/toolsRemoved/timestamp survive a full round trip', () => {
  const native = nativeConversation();
  const request = piMessagesToRequest(native);
  assert.equal(request.format, 'pi');
  assert.equal(request.system, 'BASE INSTRUCTIONS\n<gemini_purge_prompt>P</gemini_purge_prompt>\nAI');
  assert.deepEqual(piRequestToMessages(request), native);
  assert.deepEqual(request.messages[0], { ...native[0] });
});

test('assistant text + thinking + toolCall round trip without injecting synthetic', () => {
  const native = nativeConversation();
  const request = piMessagesToRequest(native);
  const assistantView = request.messages[2];
  assert.deepEqual(assistantView.content[2], { type: 'tool-call', id: 'call_1', name: 'read', arguments: { path: 'x.txt', limit: 10 } });
  assert.equal(assistantView.synthetic, undefined);
  const back = piRequestToMessages(request);
  assert.deepEqual(back[2], native[2]);
  assert.equal('synthetic' in back[2], false);
  assert.equal('synthetic' in back[4], false);
  // Existing synthetic flags are preserved, not invented.
  const flagged = [{ role: 'assistant', content: [{ type: 'text', text: 'x' }], synthetic: true }];
  assert.deepEqual(piRequestToMessages(piMessagesToRequest(flagged)), flagged);
});

test('toolResult text + image round trip restores image without leftover mediaType', () => {
  const native = nativeConversation();
  const request = piMessagesToRequest(native);
  const resultView = request.messages[3];
  assert.equal(resultView.role, 'tool-result');
  assert.deepEqual(resultView.content[1], { ...imageBlock(), type: 'file', mediaType: 'image/png' });
  const back = piRequestToMessages(request);
  assert.deepEqual(back[3], native[3]);
  assert.equal('mediaType' in back[3].content[1], false);
  assert.equal(back[3].content[1].type, 'image');
  assert.equal(back[3].content[1].mimeType, 'image/png');
  assert.equal(back[3].toolCallId, 'call_1');
  // A file block carrying only mediaType (no mimeType) is normalised to mimeType.
  const onlyMedia = { role: 'tool-result', content: [{ type: 'file', data: 'abc', mediaType: 'image/jpeg' }] };
  assert.deepEqual(piRequestToMessages([onlyMedia])[0].content[0], { type: 'image', data: 'abc', mimeType: 'image/jpeg' });
});

test('piRequestToMessages accepts both { messages } and a bare array', () => {
  const native = nativeConversation();
  const request = piMessagesToRequest(native);
  assert.deepEqual(piRequestToMessages(request), native);
  assert.deepEqual(piRequestToMessages(request.messages), native);
  assert.deepEqual(piRequestToMessages(native), native);
  assert.deepEqual(piRequestToMessages(undefined), []);
});

test('consecutive messages are not merged and inputs are never mutated', () => {
  const native = [
    { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 10 },
    { role: 'user', content: [{ type: 'text', text: 'second' }], timestamp: 11, source: { kind: 'runtime-context' } },
    { role: 'assistant', content: [toolCallBlock()], timestamp: 12, provider: 'p', usage: usage() },
    { role: 'toolResult', content: [{ type: 'image', ...imageBlock() }], timestamp: 13 },
  ];
  const snapshot = cloneValue(native);
  const request = piMessagesToRequest(native);
  assert.equal(request.messages.length, native.length);
  assert.deepEqual(request.messages.map((m) => m.role), ['user', 'user', 'assistant', 'tool-result']);
  assert.deepEqual(request.messages[1], native[1]);
  // Mutating the view must not reach the native input.
  request.messages[0].content[0].text = 'MUTATED';
  request.messages[1].timestamp = 999;
  request.messages[2].content[0].arguments.path = 'changed';
  request.messages[3].content[0].data = 'changed';
  assert.deepEqual(native, snapshot);
  // The reverse projection reads the (mutated) view and never reaches native.
  const rebuilt = piRequestToMessages(request.messages);
  assert.equal(rebuilt[0].content[0].text, 'MUTATED');
  assert.equal(rebuilt[3].role, 'toolResult');
  assert.deepEqual(native, snapshot);
  // An unmutated view round-trips exactly to the original native messages.
  const pristine = piRequestToMessages(piMessagesToRequest(native));
  assert.deepEqual(pristine, snapshot);
  // Frozen inputs must not throw either.
  const frozen = cloneValue(snapshot).map((m) => Object.freeze(m));
  assert.doesNotThrow(() => piMessagesToRequest(frozen));
  assert.doesNotThrow(() => piRequestToMessages(frozen));
});

test('sanitizePiRequest strips legacy purge tags and purge sections, never writing null', () => {
  const messages = [{
    role: 'system',
    content: 'BASE <dsh_purge>OLD</dsh_purge> TAIL',
    sections: {
      keep: 'kept',
      'gemini-purge:head': '<gemini_purge_prompt>P</gemini_purge_prompt>',
      gemini_purge_head: '<gemini_purge_prompt>P</gemini_purge_prompt>',
      gemini_purge_boost: '<gemini_purge_boost>B</gemini_purge_boost>',
      gemini_purge_tail: 'tail-overlay',
      gemini_purge_probe: 'probe-token',
      gemini_purge_retry: 'retry-overlay',
      gemini_purge_continue: 'continue-overlay',
      'dsh-purge': 'gone',
      'dshpg-x': 'gone',
      emptyAfter: '<gemini_purge_boost>B</gemini_purge_boost>   ',
      partial: 'before <dsh_purge>X</dsh_purge> after',
      nonString: 7,
    },
    toolsAdded: [{ name: 'read' }],
    timestamp: 5,
  }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }];
  const snapshot = cloneValue(messages);
  const result = sanitizePiRequest(messages, { suppressOtherPurge: true });
  assert.equal(result.changed, true);
  assert.ok(result.strippedChars > 0);
  const head = result.messages[0];
  assert.equal(head.content, 'BASE TAIL');
  assert.equal(head.sections.keep, 'kept');
  assert.equal(head.sections.partial, 'before after');
  assert.equal(head.sections.nonString, 7);
  assert.equal('gemini-purge:head' in head.sections, false);
  for (const key of ['gemini_purge_head', 'gemini_purge_boost', 'gemini_purge_tail', 'gemini_purge_probe', 'gemini_purge_retry', 'gemini_purge_continue']) {
    assert.equal(key in head.sections, false, `${key} should be stripped`);
  }
  assert.equal('dsh-purge' in head.sections, false);
  assert.equal('dshpg-x' in head.sections, false);
  assert.equal('emptyAfter' in head.sections, false);
  for (const value of Object.values(head.sections)) assert.notEqual(value, null);
  assert.deepEqual(head.toolsAdded, [{ name: 'read' }]);
  assert.equal(head.timestamp, 5);
  assert.equal(result.messages[1], messages[1]);
  assert.deepEqual(messages, snapshot, 'input untouched');
});

test('sanitizePiRequest is idempotent and returns the original reference when clean', () => {
  const clean = [{ role: 'system', content: 'BASE', sections: { a: 'x' } }, { role: 'user', content: 'hi' }];
  const untouched = sanitizePiRequest(clean, { suppressOtherPurge: true });
  assert.equal(untouched.messages, clean);
  assert.equal(untouched.changed, false);
  assert.equal(untouched.strippedChars, 0);

  const dirty = [{ role: 'system', content: 'BASE <dsh_purge>X</dsh_purge>', sections: { 'gemini-purge:head': '<gemini_purge_prompt>P</gemini_purge_prompt>' } }];
  const once = sanitizePiRequest(dirty, { suppressOtherPurge: true });
  const twice = sanitizePiRequest(once.messages, { suppressOtherPurge: true });
  assert.equal(once.changed, true);
  assert.equal(twice.changed, false);
  assert.equal(twice.strippedChars, 0);
  assert.equal(twice.messages, once.messages);
  assert.deepEqual(twice.messages, once.messages);
});

test('sanitizePiRequest with suppressOtherPurge:false returns the exact original reference', () => {
  const messages = [{ role: 'system', content: 'BASE <dsh_purge>X</dsh_purge>', sections: { 'gemini-purge:head': 'P' } }];
  const result = sanitizePiRequest(messages, { suppressOtherPurge: false });
  assert.equal(result.messages, messages);
  assert.equal(result.changed, false);
  assert.equal(result.strippedChars, 0);
  assert.equal(messages[0].content, 'BASE <dsh_purge>X</dsh_purge>');
  assert.equal(messages[0].sections['gemini-purge:head'], 'P');
});

test('sanitizePiRequest roleplay mode can drop persona sections when configured', () => {
  const messages = [{ role: 'system', content: 'BASE', sections: { persona: 'P', 'harness:identity': 'H', keep: 'K' } }];
  const result = sanitizePiRequest(messages, { suppressOtherPurge: true, roleplayCleanContext: 'always' }, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.messages[0].sections, { keep: 'K' });
});
