// PI streamSimple adapter: a retry is one logical request, never a PI tool turn.
import { framesFor, prepareFrame, prepareContinuationRequest, looksLikeRefusal, looksLikePartialRefusal, refusalSignalId, isRateLimitError, isAbortError } from './retry.js';
import { transportErrorCode } from './roleplay-recovery.js';
import { logAudit, VERSION } from './core.js';
import { piContextText, piRequestToMessages } from './pi-format.js';
import { detectTaskMode } from './routing.js';
import { createReasoningBuffer, extractSalvageableRoleplayText } from './roleplay-recovery.js';

const now = () => Date.now();
const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const blocks = (m) => Array.isArray(m?.content) ? m.content : [];
const textOf = (m) => blocks(m).filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
const clone = (v) => typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
const hasTools = (messages, view) => messages.some((m) => m?.role === 'system' && ((m.toolsAdded?.length || 0) > 0 || (m.toolsRemoved?.length || 0) > 0)) || view.messages.some((m) => m?.role === 'assistant' && blocks(m).some((b) => b?.type === 'tool-call'));
const errText = (e) => { if (!e) return 'Provider request failed'; if (typeof e === 'string') return e; const n = e.error || e.cause || e; return String(e.errorMessage || e.message || n?.errorMessage || n?.message || n?.code || 'Provider request failed'); };

export function newPiMessage(model, stopReason = 'pending', timestamp = now()) {
  return { role: 'assistant', content: [], api: model?.api || 'unknown', provider: model?.provider || 'unknown', model: model?.id || 'unknown', usage: zeroUsage(), stopReason, timestamp };
}

export class PiEventStream {
  constructor(model, signal) {
    this.model = model || {}; this.signal = signal; this.events = []; this.waiters = []; this.done = false; this.final = undefined; this.partial = undefined; this.aborted = false;
    this.startedAt = now(); this.startedMono = performance.now();
    this.resultPromise = new Promise((resolve) => { this.resolveResult = resolve; });
    this.onAbort = () => { this.aborted = true; };
    if (signal) signal.addEventListener('abort', this.onAbort, { once: true });
  }
  push(event) {
    if (!event || this.done) return;
    if (event.type === 'start') { if (this.partial) return; this.partial = event.partial; }
    if (event.type === 'done' || event.type === 'error') {
      const message = event.message || event.error; this.final = message; this.done = true;
      if (message && message.durationMs === undefined && message.timestamp >= this.startedAt) message.durationMs = Math.max(0, Math.round(performance.now() - this.startedMono));
      this.resolveResult(message); this.signal?.removeEventListener('abort', this.onAbort);
    } else if (event.partial) this.partial = event.partial;
    const waiter = this.waiters.shift(); if (waiter) waiter({ value: event, done: false }); else this.events.push(event);
  }
  end(result) {
    if (this.done) return;
    const reason = result?.stopReason === 'aborted' ? 'aborted' : result?.stopReason === 'error' ? 'error' : 'done';
    const message = result || newPiMessage(this.model, 'error');
    this.push(reason === 'done' ? { type: 'done', reason: 'stop', message } : { type: 'error', reason, error: message });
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
  constructor(model, out = newPiMessage(model)) { this.model = model; this.out = out; this.ended = false; this.started = false; this.blocks = new Map(); }
  snapshot(stopReason = 'pending') { return { ...this.out, stopReason, content: this.out.content.map((b) => ({ ...b })), usage: { ...this.out.usage, cost: { ...this.out.usage.cost } } }; }
  adopt(partial) {
    if (!partial || typeof partial !== 'object') return;
    this.out.content = blocks(partial).map((b) => ({ ...b }));
    this.out.usage = { ...zeroUsage(), ...(partial.usage || {}), cost: { ...zeroUsage().cost, ...(partial.usage?.cost || {}) } };
    for (const key of ['api', 'provider', 'model', 'responseModel', 'responseId', 'rawStopReason', 'errorMessage', 'stopReason', 'endTurn', 'timestamp', 'durationMs', 'thinkingLevel', 'providerThinkingLevel']) { if (partial[key] !== undefined) this.out[key] = partial[key]; }
  }
  push(raw) {
    if (!raw || typeof raw !== 'object' || this.ended) return null;
    if (raw.type === 'start') { if (this.started) return null; this.started = true; this.adopt(raw.partial); return { type: 'start', partial: this.snapshot() }; }
    const index = raw.contentIndex ?? raw.index;
    if (['text_start', 'thinking_start', 'toolcall_start'].includes(raw.type)) {
      if (!this.started || this.blocks.has(index)) return null;
      const type = raw.type === 'thinking_start' ? 'thinking' : raw.type === 'toolcall_start' ? 'toolCall' : 'text';
      const block = type === 'thinking' ? { type, thinking: '' } : type === 'text' ? { type, text: '' } : { type, id: '', name: '', arguments: {} };
      this.out.content.push(block); const at = this.out.content.length - 1; this.blocks.set(index, at);
      return { ...raw, contentIndex: at, partial: this.snapshot() };
    }
    if (['text_delta', 'thinking_delta', 'toolcall_delta', 'text_end', 'thinking_end', 'toolcall_end'].includes(raw.type)) {
      if (!this.started || !this.blocks.has(index)) return null; const at = this.blocks.get(index); const b = this.out.content[at];
      if (raw.type === 'text_delta' && b?.type === 'text') b.text += raw.delta || '';
      else if (raw.type === 'thinking_delta' && b?.type === 'thinking') b.thinking += raw.delta || '';
      else if (raw.type === 'toolcall_delta' && b?.type === 'toolCall') b.arguments = { ...(b.arguments || {}), _rawDelta: String(raw.delta || '') };
      else if (raw.type === 'text_end' && b?.type === 'text' && typeof raw.content === 'string') b.text = raw.content;
      else if (raw.type === 'thinking_end' && b?.type === 'thinking' && typeof raw.content === 'string') b.thinking = raw.content;
      else if (raw.type === 'toolcall_end' && b?.type === 'toolCall') { const t = clone(raw.toolCall || b); if (t.arguments && typeof t.arguments === 'object' && !Array.isArray(t.arguments)) { const { _rawDelta, ...args } = t.arguments; t.arguments = Object.keys(args).length ? args : b.arguments; } this.out.content[at] = t; }
      return { ...raw, contentIndex: at, partial: this.snapshot() };
    }
    if (raw.type === 'done' || raw.type === 'error') {
      this.ended = true; const msg = raw.message || raw.error || this.out; this.adopt(msg);
      const stopReason = msg.stopReason || (raw.type === 'error' ? 'error' : 'stop');
      const message = this.snapshot(stopReason); if (!message.errorMessage && msg.errorMessage) message.errorMessage = msg.errorMessage;
      return stopReason === 'error' || stopReason === 'aborted' ? { type: 'error', reason: stopReason, error: message } : { type: 'done', reason: stopReason, message };
    }
    return null;
  }
}

function terminal(model, message, reason = 'error', error = '') {
  const content = blocks(message).map((b) => ({ ...b }));
  return { ...message, role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, stopReason: reason, ...(reason === 'error' || reason === 'aborted' ? { errorMessage: String(error || message?.errorMessage || 'Provider request failed') } : {}), usage: message?.usage || zeroUsage(), timestamp: message?.timestamp || now() };
}

export function streamPiRecovery({ baseStream, model, context, options = {}, state, config, view, mode, tail, plan, overrides = {}, cooldowns, home, runId }) { 
  const signal = options.signal; const out = new PiEventStream(model, signal);
  const originalContext = context.messages; const tooling = hasTools(originalContext, view);
  const canContinue = state.maxContinuations > 0 && tail.continuationPolicy !== 'none' && !tooling;
  const frames = (state.refusalRetry || state.emptyRetry) && tail.retryPolicy !== 'none' ? framesFor({ ...view, provider: model.provider, model: model.id }, Math.max(0, Number(state.retryMax) || 0)) : []; 
  const continuationLimit = canContinue ? Math.min(2, state.maxContinuations) : 0;
  const maxTokensCap = Number(overrides.maxTokens || options.maxTokens || model.maxTokens || 4096);
  let maxTokens = maxTokensCap; let retryIndex = 0; let continuations = 0; let transportRetries = 0; let failoverIndex = 0; let terminalResult = null;
  const visible = () => blocks(out.partial).filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
  const fail = (error, reason = 'error') => { if (out.done) return; const message = terminal(model, newPiMessage(model, reason), reason, errText(error)); out.push({ type: 'error', reason, error: message }); };
  const logRetry = (kind, from, to, attempt, signalId) => logAudit(home, 'pi_retry', { provider: model.provider, from, to, kind, attempt, ...(signalId ? { signal: signalId } : {}), runId });
  const requestFor = (kind, frame, target) => {
    const base = { ...view, model: target, provider: model.provider, maxTokens, tools: undefined, format: 'pi' };
    let req = base;
    if (kind === 'continue') req = prepareContinuationRequest(base, mode, visible().slice(-180), tail.continuationPolicy) || base;
    else if (kind === 'retry' && frame) req = prepareFrame(base, frame, { taskMode: mode, tailPolicy: tail.retryPolicy, allowCleanContext: state.roleplayCleanContext !== 'off', stripDshPurge: state.suppressOtherPurge !== false, historyPolicy: state.historyPolicy, requestReframe: state.requestReframe, plainTextRescue: state.plainTextRescue === 'on_retry' && !tooling && !piContextText(originalContext).includes('toolsAdded'), pureRoleplay: mode === 'roleplay' && !tooling }) || base;
    return { ...req, model: target, provider: model.provider, maxTokens, tools: undefined, format: 'pi' };
  };
  const invoke = (req) => {
    const target = req.model === model.id ? model : { ...model, id: req.model };
    const opts = { ...options, signal, maxRetries: 0, maxTokens };
    if (req.temperature !== undefined || options.samplingParams) opts.samplingParams = { ...(options.samplingParams || {}), ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) };
    if (retryIndex === 0 && continuations === 0 && transportRetries === 0 && failoverIndex === 0) return { stream: baseStream(target, context, opts), target };
    const messages = piRequestToMessages(req.messages);
    const originalHead = originalContext.find((m) => m.role === 'system');
    if (originalHead && messages[0]?.role === 'system') {
      const h = messages[0];
      const added = piContextText([h]).replace(piContextText([originalHead]), '').trim();
      messages[0] = { ...originalHead, ...h, role: 'system', toolsAdded: originalHead.toolsAdded, ...(originalHead.toolsRemoved ? { toolsRemoved: originalHead.toolsRemoved } : {}), ...(added ? { sections: { ...(originalHead.sections || {}), 'gemini-purge:retry': added } } : {}) };
    }
    return { stream: baseStream(target, { messages }, opts), target };
  };
  const run = async () => {
    let req = requestFor(null, null, model.id);
    while (true) {
      if (signal?.aborted) { out.abort(); return; }
      let iterator; let stream; let retry = null; let stop = false; let lastRaw; let attemptText = '';
      const startedBefore = Boolean(out.partial); const beforeText = visible();
      try {
        const started = invoke(req); stream = await started.stream; const reqModel = started.target; iterator = stream?.[Symbol.asyncIterator]?.(); if (!iterator) throw new Error('Provider returned no stream iterator');
        const acc = new PiAccumulator(reqModel); const map = new Map(); let outputText = -1; let outputThink = -1; let sawText = false; let textStarted = false; let freshVisible = '';
        while (!stop) {
          if (signal?.aborted) { await iterator.return?.(); out.abort(); return; }
          const step = await iterator.next();
          if (step.done) { if (!stop) throw new Error('Provider stream ended without a terminal event'); break; }
          const event = acc.push(step.value); if (!event) continue;
          if (event.type === 'start') { if (!out.partial) out.push({ type: 'start', partial: terminal(reqModel, acc.snapshot(), 'pending') }); continue; }
          if (event.type === 'text_start') continue;
          if (event.type === 'text_delta') {
            const allText = textOf(acc.out); const fresh = freshVisible + allText;
            if (!sawText) {
              attemptText = allText;
              if (looksLikeRefusal(fresh, mode) || /^\s*(?:抱歉|对不起|I(?:'m| am) (?:sorry|unable)|As an AI|作为)/i.test(fresh)) {
                if (state.refusalRetry !== false && retryIndex < frames.length) { retry = { kind: 'retry', frame: frames[retryIndex++] }; await iterator.return?.(); break; }
                if (looksLikeRefusal(fresh, mode)) continue;
              }
              if (allText.trim().length < 12 && !/^\s*<game>\s*\S/i.test(allText) && !/^\s*(?:I cannot|I can't|I won't|抱歉|对不起|无法|不能)/i.test(fresh)) continue;
              sawText = true; if (!out.partial) out.push({ type: 'start', partial: terminal(reqModel, acc.snapshot(), 'pending') }); outputText = out.partial.content.length; if (!textStarted) { out.push({ type: 'text_start', contentIndex: outputText, partial: terminal(reqModel, acc.snapshot(), 'pending') }); textStarted = true; }
            }
            const partial = terminal(reqModel, acc.snapshot(), 'pending'); partial.content[outputText] = { type: 'text', text: fresh };
            out.push({ type: 'text_delta', contentIndex: outputText, delta: String(event.delta || ''), partial }); continue;
          }
          if (event.type === 'text_end') { if (sawText) { const partial = terminal(reqModel, acc.snapshot(), 'pending'); partial.content[outputText] = { type: 'text', text: freshVisible + textOf(acc.out) }; out.push({ ...event, contentIndex: outputText, partial }); } continue; }
          if (event.type === 'thinking_start') { if (out.partial && sawText && outputThink < 0) { outputThink = out.partial.content.length; out.push({ type: 'thinking_start', contentIndex: outputThink, partial: terminal(reqModel, acc.snapshot(), 'pending') }); } continue; }
          if (event.type === 'thinking_delta' || event.type === 'thinking_end') { if (outputThink >= 0) out.push({ ...event, contentIndex: outputThink, partial: terminal(reqModel, acc.snapshot(), 'pending') }); continue; }
          if (event.type === 'toolcall_start') {
            if (!tooling) { if (state.emptyRetry !== false && retryIndex < frames.length) { retry = { kind: 'retry', frame: frames[retryIndex++] }; await iterator.return?.(); break; } continue; }
            if (!out.partial) { sawText = true; out.push({ type: 'start', partial: terminal(reqModel, acc.snapshot(), 'pending') }); outputText = 0; }
            const idx = out.partial.content.length; map.set(event.contentIndex, idx); out.push({ ...event, contentIndex: idx, partial: terminal(reqModel, acc.snapshot(), 'pending') }); continue;
          }
          if (event.type === 'toolcall_delta' || event.type === 'toolcall_end') { if (!tooling || !map.has(event.contentIndex)) continue; const idx = map.get(event.contentIndex); const partial = terminal(reqModel, acc.snapshot(), 'pending'); if (event.type === 'toolcall_end') partial.content[idx] = clone(event.toolCall || {}); out.push({ ...event, contentIndex: idx, partial }); continue; }
          if (event.type === 'done' || event.type === 'error') {
            stop = true; lastRaw = event.message || event.error; const msg = terminal(reqModel, lastRaw, lastRaw?.stopReason || (event.type === 'error' ? 'error' : 'stop'), lastRaw?.errorMessage);
            const content = blocks(msg); const tool = content.some((b) => b?.type === 'toolCall'); const image = content.some((b) => b?.type === 'image'); const txt = textOf(msg) || attemptText; const fresh = continuations ? txt.slice(beforeText.length) : txt;
            const error = event.type === 'error' || msg.stopReason === 'error' || msg.stopReason === 'aborted';
            if (!sawText && error && txt.trim() && !tool && !image && state.refusalRetry !== false && retryIndex < frames.length && looksLikeRefusal(txt, mode)) { retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('refusal', reqModel.id, reqModel.id, retryIndex, refusalSignalId(txt, mode, { includeSoft: true })); break; }
            if (!sawText && !error && txt.trim() && !tool && !image && state.refusalRetry !== false && retryIndex < frames.length && looksLikeRefusal(fresh, mode)) { retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('refusal', reqModel.id, reqModel.id, retryIndex, refusalSignalId(fresh, mode, { includeSoft: true })); break; }
            if (signal?.aborted) { out.abort(); return; }
            if (error && !tool && !image) {
              const rate = isRateLimitError(msg); const transport = !rate && transportErrorCode(msg);
              if (rate && state.rateLimitFailover !== false) {
                cooldowns.markRateLimited(model.provider, reqModel.id, msg); const target = plan.failoverModels.find((id) => id !== reqModel.id && !cooldowns.isCooledDown(model.provider, id));
                if (target && failoverIndex < 3) { failoverIndex += 1; req = requestFor('failover', null, target); logRetry('failover', reqModel.id, target, failoverIndex, 'rate_limit'); break; }
              } else if (transport && transportRetries < 2) { transportRetries += 1; req = requestFor('transport', null, reqModel.id); logRetry('transport', reqModel.id, reqModel.id, transportRetries, transport); break; }
              else if (txt.trim() && state.refusalRetry !== false && looksLikeRefusal(txt, mode) && retryIndex < frames.length) { retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('refusal', reqModel.id, reqModel.id, retryIndex, refusalSignalId(txt, mode, { includeSoft: true })); break; }
              else if (!txt.trim() && state.emptyRetry !== false && retryIndex < frames.length) { if (msg.stopReason === 'length') maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('empty', reqModel.id, reqModel.id, retryIndex); break; }
            }
            if (error) { if (out.partial) out.push({ type: 'error', reason: msg.stopReason, error: msg }); else out.push({ type: 'start', partial: terminal(reqModel, msg, 'pending') }); return; }
            if (!tool && !image && txt.trim() && state.refusalRetry !== false && looksLikeRefusal(fresh, mode) && retryIndex < frames.length) { retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('refusal', reqModel.id, reqModel.id, retryIndex, refusalSignalId(fresh, mode, { includeSoft: true })); break; }
            if (!tool && !image && !fresh.trim() && state.emptyRetry !== false && retryIndex < frames.length) { if (msg.stopReason === 'length') maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); retry = { kind: 'retry', frame: frames[retryIndex++] }; logRetry('empty', reqModel.id, reqModel.id, retryIndex); break; }
            if (msg.stopReason === 'length' && canContinue && txt && !tool && !image && continuations < continuationLimit) { continuations += 1; maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2)); logRetry('continue', reqModel.id, reqModel.id, continuations); req = requestFor('continue', null, reqModel.id); break; }
            if (!out.partial) out.push({ type: 'start', partial: terminal(reqModel, msg, 'pending') });
            const final = { ...msg, content: content.map((b, i) => b?.type === 'text' && blocks(out.partial)[i]?.type === 'text' ? { ...b, text: blocks(out.partial)[i].text } : b) };
            out.push({ type: 'done', reason: msg.stopReason === 'length' ? 'length' : tool ? 'toolUse' : 'stop', message: final }); return;
          }
        }
        if (retry) { req = requestFor(retry.kind, retry.frame, reqModel.id); continue; }
      } catch (error) {
        try { await iterator?.return?.(); } catch {}
        if (signal?.aborted || isAbortError(error, signal)) { out.abort(); return; }
        if (!out.partial && transportErrorCode(error) && transportRetries < 2) { transportRetries += 1; req = requestFor('transport', null, model.id); logRetry('transport', model.id, model.id, transportRetries, transportErrorCode(error)); continue; }
        fail(error); return;
      }
    }
  };
  run().catch((error) => fail(error, error?.name === 'AbortError' ? 'aborted' : 'error'));
  return out;
}
