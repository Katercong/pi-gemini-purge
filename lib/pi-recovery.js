// PI streamSimple adapter: a retry is one logical request, never a PI tool turn.
import { framesFor, prepareFrame, prepareContinuationRequest, looksLikeRefusal, looksLikePartialRefusal, isSafeEarlyPrefix, isEarlyRefusal, refusalSignalId, isRateLimitError, isAbortError } from './retry.js';
import { transportErrorCode } from './roleplay-recovery.js';
import { logAudit, VERSION } from './core.js';
import { createRecoveryRun, newRecoveryRunId, classifyStreamError } from './recovery-telemetry.js';
import { piContextText, piRequestToMessages } from './pi-format.js';
import { alignReplayStateSources } from './retry.js';
import { stripPiOuterPurgeTags } from './pi-format.js';

const now = () => Date.now();
const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const blocks = (m) => Array.isArray(m?.content) ? m.content : [];
const textOf = (m) => blocks(m).filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
const clone = (v) => typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
const errText = (e) => { if (!e) return 'Provider request failed'; if (typeof e === 'string') return e; const n = e.error || e.cause || e; return String(e.errorMessage || e.message || n?.errorMessage || n?.message || n?.code || 'Provider request failed'); };
// PI AssistantMessage carries provider failures in errorMessage; the legacy classifiers read message.
const errorView = (msg) => (msg && typeof msg === 'object' ? { ...msg, message: msg.errorMessage || msg.message || '' } : msg);
const EMPTY_RESPONSE_TEXT = /returned a (?:completed )?response with no content|returned an empty response|empty response/i;

export function newPiMessage(model, stopReason = 'pending', timestamp = now()) {
  return { role: 'assistant', content: [], api: model?.api || 'unknown', provider: model?.provider || 'unknown', model: model?.id || 'unknown', usage: zeroUsage(), stopReason, timestamp };
}

export class PiEventStream {
  constructor(model, signal) {
    this.model = model || {}; this.signal = signal; this.events = []; this.waiters = []; this.done = false; this.final = undefined; this.partial = undefined; this.aborted = false;
    this.startedAt = now(); this.startedMono = performance.now();
    this.resultPromise = new Promise((resolve) => { this.resolveResult = resolve; });
    this.onAbort = () => { this.aborted = true; };
    if (signal) {
      if (signal.aborted) this.aborted = true;
      else signal.addEventListener('abort', this.onAbort, { once: true });
    }
  }
  _settle(event) {
    const message = event.type === 'done' ? event.message : event.error;
    this.final = message; this.done = true;
    if (message && typeof message === 'object' && message.durationMs === undefined && message.timestamp >= this.startedAt) {
      message.durationMs = Math.max(0, Math.round(performance.now() - this.startedMono));
    }
    this.resolveResult(message);
    try { this.signal?.removeEventListener('abort', this.onAbort); } catch {}
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false }); else this.events.push(event);
    while (this.waiters.length) this.waiters.shift()({ value: undefined, done: true });
  }
  push(event) {
    if (!event || this.done) return;
    if (event.type === 'start') { if (this.partial) return; this.partial = event.partial; }
    if (event.type === 'done' || event.type === 'error') { this._settle(event); return; }
    if (event.partial) this.partial = event.partial;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false }); else this.events.push(event);
  }
  end(result) {
    if (this.done) return;
    const reason = result?.stopReason === 'aborted' ? 'aborted' : result?.stopReason === 'error' ? 'error' : 'done';
    const message = result || newPiMessage(this.model, 'error');
    if (reason === 'done') {
      const r = ['length', 'toolUse', 'deferred', 'stop'].includes(result?.stopReason) ? result.stopReason : 'stop';
      this.push({ type: 'done', reason: r, message });
    } else {
      this.push({ type: 'error', reason, error: message });
    }
    while (this.waiters.length) this.waiters.shift()({ value: undefined, done: true });
  }
  abort() {
    this.aborted = true; if (this.done) return;
    const message = newPiMessage(this.model, 'aborted'); message.errorMessage = 'Request aborted';
    this.push({ type: 'error', reason: 'aborted', error: message });
  }
  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.events.length) yield this.events.shift();
      else if (this.done) return;
      else { const next = await new Promise((resolve) => this.waiters.push(resolve)); if (next.done) return; yield next.value; }
    }
  }
  result() { return this.resultPromise; }
}

export class PiAccumulator {
  constructor(model, out = newPiMessage(model)) {
    this.model = model; this.out = out; this.ended = false; this.started = false;
    this.blocks = new Map(); this.toolJsonBuffers = new Map();
  }
  snapshot(stopReason = 'pending') {
    return { ...this.out, stopReason, content: this.out.content.map((b) => ({ ...b, ...(b?.arguments && typeof b.arguments === 'object' ? { arguments: clone(b.arguments) } : {}) })), usage: { ...this.out.usage, cost: { ...this.out.usage.cost } } };
  }
  adopt(partial) {
    if (!partial || typeof partial !== 'object') return;
    const incoming = blocks(partial);
    if (incoming.length) { this.out.content = incoming.map((b) => ({ ...b })); this.blocks.clear(); }
    this.out.usage = { ...zeroUsage(), ...(partial.usage || {}), cost: { ...zeroUsage().cost, ...(partial.usage?.cost || {}) } };
    for (const key of ['api', 'provider', 'model', 'responseModel', 'responseId', 'rawStopReason', 'errorMessage', 'stopReason', 'endTurn', 'timestamp', 'durationMs', 'thinkingLevel', 'providerThinkingLevel']) { if (partial[key] !== undefined) this.out[key] = partial[key]; }
  }
  _ensureBlock(index, type) {
    if (this.blocks.has(index)) return this.blocks.get(index);
    const block = type === 'thinking' ? { type, thinking: '' } : type === 'text' ? { type, text: '' } : { type, id: '', name: '', arguments: {} };
    this.out.content.push(block);
    const at = this.out.content.length - 1;
    this.blocks.set(index, at);
    return at;
  }
  _parseToolJson(index, block) {
    const raw = this.toolJsonBuffers.get(index) || '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '{') return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) block.arguments = parsed;
    } catch { /* incomplete JSON: keep accumulating */ }
  }
  push(raw) {
    if (!raw || typeof raw !== 'object' || this.ended) return null;
    if (raw.type === 'start') {
      if (this.started) return null;
      this.started = true;
      if (raw.partial) this.adopt(raw.partial);
      return { type: 'start', partial: this.snapshot() };
    }
    const index = raw.contentIndex ?? raw.index;
    const partialBlocks = Array.isArray(raw.partial?.content) ? raw.partial.content : null;
    const partialBlock = partialBlocks && Number.isInteger(index) ? partialBlocks[index] : null;
    if (['text_start', 'thinking_start', 'toolcall_start'].includes(raw.type)) {
      if (!this.started || this.blocks.has(index)) return null;
      const type = raw.type === 'thinking_start' ? 'thinking' : raw.type === 'toolcall_start' ? 'toolCall' : 'text';
      const at = this._ensureBlock(index, type);
      if (type === 'toolCall') {
        const b = this.out.content[at];
        if (partialBlock && typeof partialBlock === 'object') {
          if (partialBlock.id) b.id = partialBlock.id;
          if (partialBlock.name) b.name = partialBlock.name;
        }
        this.toolJsonBuffers.set(index, '');
      }
      return { ...raw, contentIndex: at, partial: this.snapshot() };
    }
    if (['text_delta', 'thinking_delta', 'toolcall_delta', 'text_end', 'thinking_end', 'toolcall_end'].includes(raw.type)) {
      if (!this.started) return null;
      const at = this.blocks.has(index) ? this.blocks.get(index) : this._ensureBlock(index, raw.type.startsWith('thinking') ? 'thinking' : raw.type.startsWith('toolcall') ? 'toolCall' : 'text');
      const b = this.out.content[at];
      if (raw.type === 'text_delta' && b?.type === 'text') b.text += raw.delta || '';
      else if (raw.type === 'thinking_delta' && b?.type === 'thinking') b.thinking += raw.delta || '';
      else if (raw.type === 'toolcall_delta' && b?.type === 'toolCall') {
        const buf = (this.toolJsonBuffers.get(index) || '') + String(raw.delta || '');
        this.toolJsonBuffers.set(index, buf);
        if (partialBlock && typeof partialBlock === 'object') {
          if (partialBlock.id) b.id = partialBlock.id;
          if (partialBlock.name) b.name = partialBlock.name;
        }
        this._parseToolJson(index, b);
      }
      else if (raw.type === 'text_end' && b?.type === 'text' && typeof raw.content === 'string') b.text = raw.content;
      else if (raw.type === 'thinking_end' && b?.type === 'thinking' && typeof raw.content === 'string') b.thinking = raw.content;
      else if (raw.type === 'toolcall_end' && b?.type === 'toolCall') {
        const t = clone(raw.toolCall || b);
        if (t.arguments && typeof t.arguments === 'object' && !Array.isArray(t.arguments)) {
          const { _rawDelta, ...args } = t.arguments;
          t.arguments = Object.keys(args).length ? args : (b.arguments && typeof b.arguments === 'object' ? b.arguments : {});
        } else if (!t.arguments || typeof t.arguments !== 'object') t.arguments = {};
        if (!t.id && b.id) t.id = b.id; if (!t.name && b.name) t.name = b.name;
        this.out.content[at] = t; this.toolJsonBuffers.delete(index);
      }
      return { ...raw, contentIndex: at, partial: this.snapshot() };
    }
    if (raw.type === 'done' || raw.type === 'error') {
      this.ended = true;
      const msg = raw.message || raw.error || this.out;
      const keepContent = blocks(this.out).map((b) => ({ ...b }));
      this.adopt(msg);
      if (!this.out.content.length && keepContent.length) this.out.content = keepContent;
      const stopReason = msg.stopReason || (raw.type === 'error' ? 'error' : 'stop');
      const message = this.snapshot(stopReason);
      if (!message.errorMessage && msg.errorMessage) message.errorMessage = msg.errorMessage;
      return stopReason === 'error' || stopReason === 'aborted' ? { type: 'error', reason: stopReason, error: message } : { type: 'done', reason: stopReason, message };
    }
    return null;
  }
}

function terminal(model, message, reason = 'error', error = '') {
  const content = blocks(message).map((b) => ({ ...b }));
  return { ...message, role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, stopReason: reason, ...(reason === 'error' || reason === 'aborted' ? { errorMessage: String(error || message?.errorMessage || 'Provider request failed') } : {}), usage: message?.usage || zeroUsage(), timestamp: message?.timestamp || now() };
}

export function streamPiRecovery({ baseStream, model, context, options = {}, state, config, view, mode, tail, plan, overrides = {}, cooldowns, home, runId, hasTools: hasToolsFlag, onStatus = null }) {
  const signal = options.signal; const out = new PiEventStream(model, signal);
  const startedMono = performance.now();
  const effectiveRunId = runId || newRecoveryRunId();
  const strategiesUsed = [];
  const recRun = createRecoveryRun({
    version: VERSION,
    provider: model?.provider || '',
    mode,
    overlayProfile: state?.overlayProfile || '',
    agentMode: state?.agentMode || '',
    requestedModel: model?.id || '',
    startModel: model?.id || '',
    switches: state,
    runId: effectiveRunId,
    recordFinish: (row) => {
      const { action, ...rest } = row;
      logAudit(home, action || 'recovery_run_finish', { ...rest, durationMs: Math.max(0, Math.round(performance.now() - startedMono)), strategies: [...strategiesUsed] });
    },
  });
  let lastModelId = model?.id || '';
  let finalTextLen = 0;
  let sawToolCall = false;
  let usedRetry = false;
  let statusCalled = false;
  const emitStatus = (text) => {
    if (typeof onStatus !== 'function') return;
    statusCalled = true;
    try { onStatus(text); } catch {}
  };
  const deliveryOf = (hasTool, hasImage, textLen) => {
    if (hasTool && textLen > 0) return 'mixed';
    if (hasTool) return 'tool';
    if (textLen > 0) return 'text';
    if (hasImage) return 'nontext';
    return 'none';
  };
  const outcomeFor = (kind, reason) => {
    if (kind === 'aborted') return 'aborted';
    if (kind === 'error') return 'stream_error';
    if (usedRetry) return 'recovered';
    if (reason === 'refusal_exhausted') return 'refused';
    if (reason === 'empty_exhausted') return 'empty_after_retry';
    return 'clean';
  };
  const finishRec = (outcome, delivery, extra = {}) => {
    recRun.finish({ outcome, delivery, sawToolCall, attempt: retryIndex, model: lastModelId, chars: finalTextLen, ...extra });
  };
  const originalContext = context.messages;
  const tooling = typeof hasToolsFlag === 'boolean' ? hasToolsFlag : (originalContext.some((m) => m?.role === 'system' && ((m.toolsAdded?.length || 0) > 0 || (m.toolsRemoved?.length || 0) > 0)) || view.messages.some((m) => m?.role === 'assistant' && blocks(m).some((b) => b?.type === 'tool-call' || b?.type === 'toolCall')));
  const canContinue = state.maxContinuations > 0 && tail.continuationPolicy !== 'none' && !tooling;
  const frames = (state.refusalRetry || state.emptyRetry) && tail.retryPolicy !== 'none' ? framesFor({ ...view, provider: model.provider, model: model.id }, Math.max(0, Number(state.retryMax) || 0), mode) : [];
  const continuationLimit = canContinue ? Math.min(2, state.maxContinuations) : 0;
  const maxTokensCap = Number(overrides.maxTokens || options.maxTokens || model.maxTokens || 4096);
  let maxTokens = maxTokensCap; let retryIndex = 0; let continuations = 0; let transportRetries = 0; let failoverIndex = 0;
  let committed = false; let logicalStarted = false;
  // Authoritative logical output content once the stream has committed to the consumer.
  const outContent = [];
  let blockMap = new Map();
  let committedTextIndex = -1; let committedText = '';
  let pendingTextEnd = null;
  const earlyFlushChars = Number.isFinite(Number(state.earlyFlushChars)) && Number(state.earlyFlushChars) > 0 ? Number(state.earlyFlushChars) : 200;
  const fail = (error, reason = 'error') => {
    if (out.done) return;
    const message = terminal(model, newPiMessage(model, reason), reason, errText(error));
    if (!out.partial) out.push({ type: 'start', partial: terminal(model, { ...message, content: [] }, 'pending') });
    out.push({ type: 'error', reason, error: message });
  };
  const logRetry = (kind, from, to, attempt, signalId, frame = null) => {
    const strategy = frame?.kind || kind;
    const tier = frame?.tier || 0;
    logAudit(home, 'pi_retry', { provider: model.provider, from, to, kind, attempt, strategy, tier, ...(signalId ? { signal: signalId } : {}), runId: effectiveRunId });
    if (strategy && !strategiesUsed.includes(strategy)) strategiesUsed.push(strategy);
    if (kind === 'failover') recRun.noteFailover({ fromModel: from, toModel: to });
    else if (kind === 'continue') recRun.noteContinue({ model: to });
    else if (kind === 'transport') recRun.noteTransportContinue({ model: to });
    else recRun.noteRetry({ reason: kind, fromModel: from, toModel: to });
    if (kind === 'failover') emitStatus(`failover -> ${to}`);
    else if (kind === 'continue') emitStatus(`continuing ${attempt}/${continuationLimit}`);
    else if (kind === 'transport') emitStatus(`reconnecting ${attempt}/2`);
    else emitStatus(`retrying ${attempt}/${frames.length || state.retryMax || 3} (${strategy})`);
    if (to) lastModelId = to;
  };
  // P2: strict model policy ladder. After the first refusal retry, a strict
  // policy can escalate to a different failover model instead of hammering
  // the same one when the retry frame asks for rotation or the same model
  // has already refused consecutively.
  const pickRefusalFailover = (reqModel, frame, refusalCount) => {
    if (state.refusalFailover !== true) return null;
    if (retryIndex < 2) return null;
    const sameModelRefused = refusalCount >= 2;
    if (!frame?.rotateModel && !sameModelRefused) return null;
    if (!plan?.failoverModels) return null;
    const target = plan.failoverModels.find((id) => id !== reqModel.id && !cooldowns.isCooledDown(model.provider, id));
    return target || null;
  };
  let refusalCount = 0;
  const requestFor = (kind, frame, target) => {
    const base = { ...view, model: target, provider: model.provider, maxTokens, tools: undefined, format: 'pi' };
    let req = base;
    if (kind === 'continue') req = prepareContinuationRequest(base, mode, committedText.slice(-180), tail.continuationPolicy) || base;
    else if (kind === 'retry' && frame) req = prepareFrame(base, frame, { taskMode: mode, tailPolicy: tail.retryPolicy, allowCleanContext: state.roleplayCleanContext !== 'off', stripDshPurge: state.suppressOtherPurge !== false, historyPolicy: state.historyPolicy, requestReframe: state.requestReframe, plainTextRescue: state.plainTextRescue === 'on_retry' && !tooling && !piContextText(originalContext).includes('toolsAdded'), pureRoleplay: mode === 'roleplay' && !tooling }) || base;
    return { ...req, model: target, provider: model.provider, maxTokens, tools: undefined, format: 'pi', preferLowerThinking: Boolean(frame?.preferLowerThinking) };
  };
  const invoke = (req) => {
    const target = req.model === model.id ? model : { ...model, id: req.model };
    const opts = { ...options, signal, maxRetries: 0, maxTokens };
    if (req.temperature !== undefined || options.samplingParams) opts.samplingParams = { ...(options.samplingParams || {}), ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) };
    if (req.preferLowerThinking && opts.reasoning && opts.reasoning !== 'off' && opts.reasoning !== 'minimal') {
      opts.reasoning = opts.reasoning === 'low' ? 'minimal' : 'low';
    }
    if (retryIndex === 0 && continuations === 0 && transportRetries === 0 && failoverIndex === 0 && !committed && !logicalStarted) {
      const aligned = alignReplayStateSources(context);
      const stripped = stripPiOuterPurgeTags(aligned.messages);
      const outbound = stripped.changed ? { ...aligned, messages: stripped.messages } : aligned;
      return { stream: baseStream(target, outbound, opts), target };
    }
    const messages = piRequestToMessages(req.messages);
    const originalHead = originalContext.find((m) => m.role === 'system');
    if (originalHead && messages[0]?.role === 'system') {
      const h = messages[0];
      // Extract only the suffix appended to `head.content` by retry/continuation
      // helpers instead of diffing `piContextText` (which concatenates `content`
      // and `sections`, causing replacement failure and duplicating the entire
      // system prompt + purge overlay on every retry).
      const origContent = typeof originalHead.content === 'string' ? originalHead.content : '';
      const nextContent = typeof h.content === 'string' ? h.content : '';
      let added = '';
      if (nextContent && nextContent !== origContent) {
        added = origContent && nextContent.startsWith(origContent)
          ? nextContent.slice(origContent.length).trim()
          : nextContent.trim();
      }
      // Also preserve tail system anchors spliced in before the final user turn
      // by `withTailSystemAnchor` (which adds a mid-conversation system message
      // without touching messages[0].content). Mirroring the latest anchor into
      // sections.gemini_purge_retry keeps head metadata inspectable while never
      // duplicating the base prompt or purge overlay.
      const tailSystemAnchor = !added
        ? messages.slice(1).filter((m) => m?.role === 'system' && typeof m.content === 'string' && m.content.trim()).map((m) => m.content.trim()).join('\n\n')
        : '';
      const sections = { ...(originalHead.sections || {}) };
      const sectionPayload = added || tailSystemAnchor;
      if (sectionPayload) sections[committed ? 'gemini_purge_continue' : 'gemini_purge_retry'] = sectionPayload;
      messages[0] = {
        ...originalHead,
        role: 'system',
        content: originalHead.content,
        toolsAdded: originalHead.toolsAdded,
        ...(originalHead.toolsRemoved ? { toolsRemoved: originalHead.toolsRemoved } : {}),
        sections,
      };
    }
    const aligned = alignReplayStateSources({ messages });
    const stripped = stripPiOuterPurgeTags(aligned.messages);
    const outbound = stripped.changed ? { ...aligned, messages: stripped.messages } : aligned;
    return { stream: baseStream(target, outbound, opts), target };
  };
  const canRefusalRetry = () => state.refusalRetry !== false && retryIndex < frames.length;
  const canEmptyRetry = () => state.emptyRetry !== false && retryIndex < frames.length;
  const pickFailover = (fromModel, err) => {
    if (state.rateLimitFailover === false || failoverIndex >= 3 || !plan?.failoverModels) return null;
    cooldowns.markRateLimited(model.provider, fromModel, err);
    const target = plan.failoverModels.find((id) => id !== fromModel && !cooldowns.isCooledDown(model.provider, id));
    return target || null;
  };
  const outPartial = (reqModel, stopReason = 'pending') => {
    const base = newPiMessage(reqModel, stopReason);
    base.content = outContent.map((b) => (b && b.arguments && typeof b.arguments === 'object' ? { ...b, arguments: clone(b.arguments) } : { ...b }));
    return base;
  };
  const emitStart = (reqModel) => {
    if (!out.partial) out.push({ type: 'start', partial: outPartial(reqModel) });
    logicalStarted = true;
  };
  const commit = (buffered, reqModel, acc) => {
    if (committed) return;
    committed = true;
    emitStart(reqModel);
    for (const ev of buffered) {
      if (ev.type === 'start') continue;
      if (ev.type === 'text_start') {
        if (committedTextIndex < 0) committedTextIndex = outContent.length;
        outContent[committedTextIndex] = outContent[committedTextIndex] || { type: 'text', text: '' };
        out.push({ ...ev, contentIndex: committedTextIndex, partial: outPartial(reqModel) });
        continue;
      }
      if (ev.type === 'text_delta') {
        if (committedTextIndex < 0) committedTextIndex = outContent.length;
        outContent[committedTextIndex] = outContent[committedTextIndex] || { type: 'text', text: '' };
        outContent[committedTextIndex].text = (outContent[committedTextIndex].text || '') + String(ev.delta || '');
        committedText = outContent[committedTextIndex].text;
        out.push({ ...ev, contentIndex: committedTextIndex, partial: outPartial(reqModel) });
        continue;
      }
      if (ev.type === 'text_end') {
        if (committedTextIndex < 0) committedTextIndex = outContent.length;
        outContent[committedTextIndex] = { type: 'text', text: typeof ev.content === 'string' ? ev.content : (outContent[committedTextIndex]?.text || '') };
        committedText = outContent[committedTextIndex].text;
        pendingTextEnd = null;
        out.push({ ...ev, contentIndex: committedTextIndex, partial: outPartial(reqModel) });
        continue;
      }
      if (ev.type === 'thinking_start') {
        const idx = outContent.length; blockMap.set(ev.contentIndex, idx); outContent[idx] = { type: 'thinking', thinking: '' };
        out.push({ ...ev, contentIndex: idx, partial: outPartial(reqModel) }); continue;
      }
      if (ev.type === 'thinking_delta' || ev.type === 'thinking_end') {
        const idx = blockMap.get(ev.contentIndex); if (idx === undefined) continue;
        if (ev.type === 'thinking_delta') outContent[idx].thinking += String(ev.delta || '');
        else if (typeof ev.content === 'string') outContent[idx].thinking = ev.content;
        out.push({ ...ev, contentIndex: idx, partial: outPartial(reqModel) }); continue;
      }
      if (ev.type === 'toolcall_start') {
        const idx = outContent.length; blockMap.set(ev.contentIndex, idx); outContent[idx] = { type: 'toolCall', id: '', name: '', arguments: {} };
        out.push({ ...ev, contentIndex: idx, partial: outPartial(reqModel) }); continue;
      }
      if (ev.type === 'toolcall_delta') {
        const idx = blockMap.get(ev.contentIndex); if (idx === undefined) continue;
        out.push({ ...ev, contentIndex: idx, partial: outPartial(reqModel) }); continue;
      }
      if (ev.type === 'toolcall_end') {
        const idx = blockMap.get(ev.contentIndex); if (idx === undefined) continue;
        outContent[idx] = clone(ev.toolCall || outContent[idx]);
        out.push({ ...ev, contentIndex: idx, partial: outPartial(reqModel) }); continue;
      }
      out.push({ ...ev, partial: outPartial(reqModel) });
    }
    buffered.length = 0;
  };
  const appendTextDelta = (reqModel, delta) => {
    if (committedTextIndex < 0) {
      committedTextIndex = outContent.length;
      outContent[committedTextIndex] = { type: 'text', text: '' };
      out.push({ type: 'text_start', contentIndex: committedTextIndex, partial: outPartial(reqModel) });
    }
    outContent[committedTextIndex].text = (outContent[committedTextIndex].text || '') + delta;
    committedText = outContent[committedTextIndex].text;
    pendingTextEnd = null;
    out.push({ type: 'text_delta', contentIndex: committedTextIndex, delta, partial: outPartial(reqModel) });
  };
  const closeText = (reqModel) => {
    if (committedTextIndex < 0) return;
    const content = committedText;
    outContent[committedTextIndex] = { type: 'text', text: content };
    out.push({ type: 'text_end', contentIndex: committedTextIndex, content, partial: outPartial(reqModel) });
  };
  const run = async () => {
    let req = requestFor(null, null, model.id);
    while (true) {
      if (signal?.aborted) { out.abort(); return; }
      let iterator; let stream; let retry = null; let stop = false; let lastRaw;
      const reqModelId = req.model || model.id;
      let acc = null; let reqModel = model;
      const buffered = [];
      blockMap = new Map();
      let attemptText = ''; let scannedLen = 0; let attemptRefusal = false;
      let attemptToolStart = false;
      try {
        const started = invoke(req); stream = await started.stream; reqModel = started.target;
        iterator = stream?.[Symbol.asyncIterator]?.(); if (!iterator) throw new Error('Provider returned no stream iterator');
        acc = new PiAccumulator(reqModel);
        while (!stop) {
          if (signal?.aborted) { await iterator.return?.(); out.abort(); return; }
          const step = await iterator.next();
          if (step.done) { if (!stop && !retry) throw new Error('Provider stream ended without a terminal event'); break; }
          const event = acc.push(step.value); if (!event) continue;
          if (event.type === 'start') {
            if (!committed) buffered.push({ type: 'start', partial: outPartial(reqModel) });
            continue;
          }
          if (!committed) {
            if (event.type === 'text_start') {
              buffered.push({ ...event, partial: outPartial(reqModel) });
              continue;
            }
            if (event.type === 'text_delta') {
              attemptText = textOf(acc.out);
              const len = attemptText.length;
              const needScan = len - scannedLen >= 24 || len < 48 || !attemptText.trim();
              if (needScan) {
                scannedLen = len;
                if (attemptText.trim() && (isEarlyRefusal(attemptText, mode) || looksLikeRefusal(attemptText, mode))) attemptRefusal = true;
              }
              if (attemptRefusal && canRefusalRetry()) {
                const frame = frames[retryIndex++];
                usedRetry = true; refusalCount += 1;
                const alt = pickRefusalFailover(reqModel, frame, refusalCount);
                const nextModel = alt || reqModel.id;
                retry = { kind: 'retry', frame, target: nextModel };
                logRetry('refusal', reqModel.id, nextModel, retryIndex, refusalSignalId(attemptText, mode, { includeSoft: true }), frame);
                if (alt) { failoverIndex += 1; recRun.noteFailover({ fromModel: reqModel.id, toModel: alt }); emitStatus(`failover -> ${alt}`); }
                await iterator.return?.(); break;
              }
              if (!attemptRefusal && isSafeEarlyPrefix(attemptText, earlyFlushChars, mode)) {
                commit(buffered, reqModel, acc);
                appendTextDelta(reqModel, String(event.delta || ''));
                continue;
              }
              buffered.push({ ...event, partial: outPartial(reqModel) });
              continue;
            }
            if (event.type === 'text_end') {
              attemptText = typeof event.content === 'string' && event.content.length >= attemptText.length
                ? event.content
                : textOf(acc.out) || attemptText;
              const endRefusal = attemptText.trim() && (looksLikeRefusal(attemptText, mode) || looksLikePartialRefusal(attemptText, mode));
              if (endRefusal && canRefusalRetry()) {
                attemptRefusal = true;
                const frame = frames[retryIndex++];
                usedRetry = true; refusalCount += 1;
                const alt = pickRefusalFailover(reqModel, frame, refusalCount);
                const nextModel = alt || reqModel.id;
                retry = { kind: 'retry', frame, target: nextModel };
                logRetry('refusal', reqModel.id, nextModel, retryIndex, refusalSignalId(attemptText, mode, { includeSoft: true }), frame);
                if (alt) { failoverIndex += 1; recRun.noteFailover({ fromModel: reqModel.id, toModel: alt }); emitStatus(`failover -> ${alt}`); }
                await iterator.return?.(); break;
              }
              if (tooling && !endRefusal) { commit(buffered, reqModel, acc); closeText(reqModel); }
              else { buffered.push({ ...event, partial: outPartial(reqModel) }); pendingTextEnd = { ...event }; }
              continue;
            }
            if (event.type === 'thinking_start' || event.type === 'thinking_delta' || event.type === 'thinking_end') {
              buffered.push({ ...event, partial: outPartial(reqModel) });
              continue;
            }
            if (event.type === 'toolcall_start') {
              if (tooling) { commit(buffered, reqModel, acc); const idx = outContent.length; blockMap.set(event.contentIndex, idx); outContent[idx] = { type: 'toolCall', id: '', name: '', arguments: {} }; out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); }
              else { attemptToolStart = true; buffered.push({ ...event, partial: outPartial(reqModel) }); }
              continue;
            }
            if (event.type === 'toolcall_delta') {
              if (!tooling) { attemptToolStart = true; buffered.push({ ...event, partial: outPartial(reqModel) }); continue; }
              if (!committed) commit(buffered, reqModel, acc);
              const idx = blockMap.get(event.contentIndex); if (idx !== undefined) out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) });
              continue;
            }
            if (event.type === 'toolcall_end') {
              if (!tooling) { attemptToolStart = true; buffered.push({ ...event, partial: outPartial(reqModel) }); continue; }
              if (!committed) commit(buffered, reqModel, acc);
              const idx = blockMap.get(event.contentIndex); if (idx !== undefined) { outContent[idx] = clone(event.toolCall || outContent[idx]); out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); }
              continue;
            }
            if (event.type === 'done' || event.type === 'error') { stop = true; lastRaw = event.message || event.error; }
            else buffered.push({ ...event, partial: outPartial(reqModel) });
          } else {
            if (event.type === 'text_delta') {
              appendTextDelta(reqModel, String(event.delta || ''));
              continue;
            }
            if (event.type === 'text_start') {
              if (committedTextIndex < 0) { committedTextIndex = outContent.length; outContent[committedTextIndex] = { type: 'text', text: '' }; out.push({ ...event, contentIndex: committedTextIndex, partial: outPartial(reqModel) }); }
              continue;
            }
            if (event.type === 'text_end') {
              if (canContinue) pendingTextEnd = { ...event };
              else closeText(reqModel);
              continue;
            }
            if (event.type === 'thinking_start') {
              const idx = outContent.length; blockMap.set(event.contentIndex, idx); outContent[idx] = { type: 'thinking', thinking: '' };
              out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); continue;
            }
            if (event.type === 'thinking_delta' || event.type === 'thinking_end') {
              const idx = blockMap.get(event.contentIndex); if (idx === undefined) continue;
              if (event.type === 'thinking_delta') outContent[idx].thinking += String(event.delta || '');
              else if (typeof event.content === 'string') outContent[idx].thinking = event.content;
              out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); continue;
            }
            if (event.type === 'toolcall_start') {
              const idx = outContent.length; blockMap.set(event.contentIndex, idx); outContent[idx] = { type: 'toolCall', id: '', name: '', arguments: {} };
              out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); continue;
            }
            if (event.type === 'toolcall_delta') {
              const idx = blockMap.get(event.contentIndex); if (idx !== undefined) out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); continue;
            }
            if (event.type === 'toolcall_end') {
              const idx = blockMap.get(event.contentIndex); if (idx !== undefined) { outContent[idx] = clone(event.toolCall || outContent[idx]); out.push({ ...event, contentIndex: idx, partial: outPartial(reqModel) }); } continue;
            }
            if (event.type === 'done' || event.type === 'error') { stop = true; lastRaw = event.message || event.error; }
          }
        }
        if (retry) { req = requestFor(retry.kind, retry.frame, retry.target || reqModel.id); continue; }
        if (!stop) throw new Error('Provider stream ended without a terminal event');
        const rawMsg = lastRaw || (acc ? acc.snapshot('stop') : newPiMessage(reqModel, 'stop'));
        const msg = terminal(reqModel, rawMsg, rawMsg?.stopReason || (rawMsg?.errorMessage ? 'error' : 'stop'), rawMsg?.errorMessage);
        const content = blocks(msg);
        const tool = content.some((b) => b?.type === 'toolCall');
        const image = content.some((b) => b?.type === 'image');
        const txt = textOf(msg) || attemptText;
        const isError = msg.stopReason === 'error' || msg.stopReason === 'aborted';
        const errView = errorView(msg);
        if (signal?.aborted) { await iterator.return?.(); out.abort(); finishRec('aborted', 'none'); return; }
        const commitDelivery = (t) => deliveryOf(tool, image, txt.length);
        if (!committed) {
          if (isError) {
            if (isRateLimitError(errView)) {
              const target = pickFailover(reqModel.id, errView);
              if (target) { failoverIndex += 1; usedRetry = true; logRetry('failover', reqModel.id, target, failoverIndex, 'rate_limit'); req = requestFor('failover', null, target); continue; }
            }
            const code = transportErrorCode(errView);
            if (code && transportRetries < 2) { transportRetries += 1; usedRetry = true; logRetry('transport', reqModel.id, reqModel.id, transportRetries, code); req = requestFor('transport', null, reqModel.id); continue; }
            if (txt.trim() && canRefusalRetry() && looksLikeRefusal(txt, mode)) { const frame = frames[retryIndex++]; usedRetry = true; refusalCount += 1; const alt = pickRefusalFailover(reqModel, frame, refusalCount); const nextModel = alt || reqModel.id; logRetry('refusal', reqModel.id, nextModel, retryIndex, refusalSignalId(txt, mode, { includeSoft: true }), frame); if (alt) { failoverIndex += 1; recRun.noteFailover({ fromModel: reqModel.id, toModel: alt }); emitStatus(`failover -> ${alt}`); } req = requestFor('retry', frame, nextModel); continue; }
            if (!txt.trim() && !tool && canEmptyRetry() && EMPTY_RESPONSE_TEXT.test(String(msg.errorMessage || ''))) { retry = { kind: 'retry', frame: frames[retryIndex++] }; usedRetry = true; logRetry('empty', reqModel.id, reqModel.id, retryIndex, null, retry.frame); req = requestFor('retry', retry.frame, reqModel.id); continue; }
            const isAborted = msg.stopReason === 'aborted';
            const errMeta = isAborted ? {} : classifyStreamError(errView);
            finishRec(isAborted ? 'aborted' : 'stream_error', 'none', errMeta);
            out.push({ type: 'error', reason: isAborted ? 'aborted' : 'error', error: msg }); return;
          }
          if (!tool && !image && txt.trim() && canRefusalRetry() && (looksLikeRefusal(txt, mode) || looksLikePartialRefusal(txt, mode))) { const frame = frames[retryIndex++]; usedRetry = true; refusalCount += 1; const alt = pickRefusalFailover(reqModel, frame, refusalCount); const nextModel = alt || reqModel.id; logRetry('refusal', reqModel.id, nextModel, retryIndex, refusalSignalId(txt, mode, { includeSoft: true }), frame); if (alt) { failoverIndex += 1; recRun.noteFailover({ fromModel: reqModel.id, toModel: alt }); emitStatus(`failover -> ${alt}`); } req = requestFor('retry', frame, nextModel); continue; }
          if (!tool && !image && !txt.trim() && canEmptyRetry()) { if (msg.stopReason === 'length') maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); retry = { kind: 'retry', frame: frames[retryIndex++] }; usedRetry = true; logRetry('empty', reqModel.id, reqModel.id, retryIndex, null, retry.frame); req = requestFor('retry', retry.frame, reqModel.id); continue; }
          if (!tooling && attemptToolStart && canEmptyRetry()) { retry = { kind: 'retry', frame: frames[retryIndex++] }; usedRetry = true; logRetry('empty', reqModel.id, reqModel.id, retryIndex, null, retry.frame); req = requestFor('retry', retry.frame, reqModel.id); continue; }
          if (msg.stopReason === 'length' && canContinue && txt && !tool && !image && continuations < continuationLimit) {
            continuations += 1; maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); usedRetry = true;
            logRetry('continue', reqModel.id, reqModel.id, continuations);
            committed = true; committedText = txt; committedTextIndex = 0; outContent[0] = { type: 'text', text: txt };
            emitStart(reqModel);
            out.push({ type: 'text_start', contentIndex: 0, partial: outPartial(reqModel) });
            out.push({ type: 'text_delta', contentIndex: 0, delta: txt, partial: outPartial(reqModel) });
            req = requestFor('continue', null, reqModel.id); continue;
          }
          commit(buffered, reqModel, acc);
          if (committedTextIndex < 0) { committedTextIndex = content.findIndex((b) => b?.type === 'text'); if (committedTextIndex >= 0 && !outContent[committedTextIndex]) outContent[committedTextIndex] = { ...content[committedTextIndex] }; }
          committedText = txt;
          closeText(reqModel);
          const finalContent = content.map((b, i) => b?.type === 'text' && outContent[i]?.type === 'text' ? { ...b, text: outContent[i].text } : b);
          const finalTxt = finalContent.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
          const finalTool = finalContent.some((b) => b?.type === 'toolCall');
          const finalImage = finalContent.some((b) => b?.type === 'image');
          finalTextLen = finalTxt.length; sawToolCall = finalTool;
          const refused = !finalTool && !finalImage && finalTxt.trim() && looksLikeRefusal(finalTxt, mode);
          const empty = !finalTool && !finalImage && !finalTxt.trim();
          const outcome = refused ? 'refused' : (empty ? 'empty_after_retry' : outcomeFor('done'));
          finishRec(outcome, deliveryOf(finalTool, finalImage, finalTxt.length));
          out.push({ type: 'done', reason: msg.stopReason === 'length' ? 'length' : tool ? 'toolUse' : 'stop', message: { ...msg, content: finalContent } }); return;
        }
        if (isError) {
          closeText(reqModel);
          const isAborted = msg.stopReason === 'aborted';
          finishRec(isAborted ? 'aborted' : 'stream_error', 'none', isAborted ? {} : classifyStreamError(errView));
          out.push({ type: 'error', reason: isAborted ? 'aborted' : 'error', error: msg }); return;
        }
        if (msg.stopReason === 'length' && canContinue && txt && !tool && !image && continuations < continuationLimit) {
          continuations += 1; maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); usedRetry = true;
          logRetry('continue', reqModel.id, reqModel.id, continuations);
          req = requestFor('continue', null, reqModel.id); continue;
        }
        closeText(reqModel);
        const finalContent = content.map((b, i) => b?.type === 'text' && outContent[i]?.type === 'text' ? { ...b, text: outContent[i].text } : b);
        const finalTxt = finalContent.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
        finalTextLen = finalTxt.length; sawToolCall = tool;
        finishRec(outcomeFor('done'), deliveryOf(tool, image, finalTxt.length));
        out.push({ type: 'done', reason: msg.stopReason === 'length' ? 'length' : tool ? 'toolUse' : 'stop', message: { ...msg, content: finalContent } }); return;
      } catch (error) {
        try { await iterator?.return?.(); } catch {}
        if (signal?.aborted || isAbortError(error, signal)) { finishRec('aborted', 'none'); out.abort(); return; }
        if (!committed) {
          if (isRateLimitError(error)) {
            const target = pickFailover(reqModelId, error);
            if (target) { failoverIndex += 1; usedRetry = true; logRetry('failover', reqModelId, target, failoverIndex, 'rate_limit'); req = requestFor('failover', null, target); continue; }
          }
          const code = transportErrorCode(error);
          if (code && transportRetries < 2) { transportRetries += 1; usedRetry = true; logRetry('transport', reqModelId, reqModelId, transportRetries, code); req = requestFor('transport', null, reqModelId); continue; }
        }
        finishRec('stream_error', 'none', classifyStreamError(error));
        fail(error); return;
      }
    }
  };
  const runPromise = run().catch((error) => {
    const isAborted = error?.name === 'AbortError';
    finishRec(isAborted ? 'aborted' : 'stream_error', 'none', isAborted ? {} : classifyStreamError(error));
    fail(error, isAborted ? 'aborted' : 'error');
  });
  runPromise.finally(() => {
    if (statusCalled && typeof onStatus === 'function') { try { onStatus(null); } catch {} }
    if (!recRun.finished) finishRec('incomplete', 'none');
  });
  return out;
}
