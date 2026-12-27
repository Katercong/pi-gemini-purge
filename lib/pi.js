import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_NAME,
  VERSION,
  DEFAULT_PROMPT,
  normalizeConfig,
  normalizeState,
  readRawState,
  readState,
  readPrompt,
  existsPrompt,
  isDefaultPrompt,
  overlayFor,
  sectionText,
  recordAssembly,
  logAudit,
  effectiveMinMaxTokens,
  dataHome,
  matchModel,
} from './core.js';
import { piMessagesToRequest, piRequestToMessages, piContextText, withPiSystem, sanitizePiRequest, cloneValue } from './pi-format.js';
import { createModelCooldownTracker, resolveAgentTaskMode, planCandidateModels, stripAntiAuditPrefix } from './routing.js';
import { analyzeTurnTail } from './turn-tail.js';
import { applyRoleplayPreflight } from './rewrite.js';
import { streamPiRecovery } from './pi-recovery.js';
import { runManagement } from './pi-management.js';
import { checkForUpdates } from './updater.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WRAPPER_STATE = Symbol.for('pi-gemini-purge.runtimeWrapperState');

/** Coerce a provider/model catalogue entry to a model id string, dropping non-chat models. */
function availableModelIds(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    if (typeof item === 'string') { out.push(item); continue; }
    if (typeof item === 'object' && (item.type === 'image' || item.type === 'classifier')) continue;
    if (typeof item.id === 'string' && item.id) out.push(item.id);
  }
  return out;
}

function modelIdOf(item) {
  return typeof item === 'string' ? item : item?.id;
}

export function applyPi(pi, config = {}) {
  const cfg = normalizeConfig(config);
  const home = config.home || dataHome();
  const cooldowns = createModelCooldownTracker();
  const session = { model: undefined, thinkingLevel: 'off', id: '', status: '' };
  const token = Symbol('pi-gemini-purge.instance');
  let active = false;
  const notify = (ctx, text, level = 'info') => { try { ctx?.ui?.notify?.(text, level); } catch {} };
  const status = (ctx) => { try { ctx?.ui?.setStatus?.('gemini-purge', session.status); } catch {} };
  const requestState = () => { const raw = readRawState(home); return { state: normalizeState(raw), raw }; };
  const selected = (ctx) => session.model || ctx?.model;
  const selection = (ctx) => ({ modelSelection: { provider: selected(ctx)?.provider || '', model: selected(ctx)?.id || '' }, session: { id: session.id } });
  const refreshStatus = (ctx, _match = null) => {
    const state = readState(home);
    session.status = `${PACKAGE_NAME} ${state.enabled && cfg.enabled ? 'on' : 'off'}`;
    status(ctx);
  };

  // ---- Stream wrapper (installed on runtime, one per instance, reversible) ----
  const attached = new Map();

  const wrapStream = (baseStream, model, context, options = {}, ctx, registry, modelList = null) => {
    const { state, raw } = requestState();
    if (!cfg.enabled || !state.enabled || !matchModel(cfg, { provider: model.provider, model: model.id }).matched) return baseStream(model, context, options);
    const provider = ctx?.modelRegistry?.runtime?.getProvider?.(model.provider) || ctx?.getProvider?.(model.provider);
    const view = piMessagesToRequest(context.messages);
    const tail = analyzeTurnTail(view.messages); const mode = resolveAgentTaskMode(state.agentMode, view);
    const hasTools = context.messages.some((m) => m.role === 'system' && ((m.toolsAdded?.length || 0) > 0 || (m.toolsRemoved?.length || 0) > 0)) || view.messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool-call' || b?.type === 'toolCall'));
    const providerModels = provider?.getModels?.();
    const available = availableModelIds(
      Array.isArray(modelList) && modelList.length
        ? modelList
        : (providerModels || []).length
          ? providerModels
          : registry?.getAll?.().filter((item) => item.provider === model.provider),
    );
    const plan = planCandidateModels({ provider: model.provider, model: model.id, state, cfg, cooldowns, availableModels: available, strictCatalog: true });
    // Advertised Gemini-family models on this provider are valid 429 failover
    // targets even when they are not in the built-in gemini-4-* fallback list.
    for (const id of available) {
      if (!id || id === model.id || plan.failoverModels.includes(id)) continue;
      if (matchModel(cfg, { provider: model.provider, model: id }).matched) plan.failoverModels.push(id);
    }
    const overrides = {};
    const maxTokens = effectiveMinMaxTokens(state, raw, cfg);
    if (Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens > (Number(options.maxTokens) || 0)) overrides.maxTokens = maxTokens;
    const onStatus = (text) => {
      try {
        if (text) ctx?.ui?.setStatus?.('gemini-purge', `${PACKAGE_NAME} ${text}`);
        else refreshStatus(ctx);
      } catch {}
    };
    return streamPiRecovery({ baseStream, model, context, options, state, config: cfg, view, mode, tail, hasTools, plan, overrides, cooldowns, home, runId: session.id, onStatus });
  };

  /**
   * Idempotently install this instance's wrapper entry on runtime.streamSimple.
   * All instances share one runtime-level state tracked by WRAPPER_STATE so
   * restore() can unwind in any order without clobbering third-party wrappers.
   */
  const attach = (ctx) => {
    const registry = ctx?.modelRegistry;
    const runtime = registry?.runtime;
    const direct = ctx?.runtime && typeof ctx.runtime === 'object' ? ctx.runtime : null;
    if (!runtime && !direct) return false;
    const runtimes = [runtime, direct].filter((rt, i, arr) => rt && arr.indexOf(rt) === i);
    for (const rt of runtimes) attachRuntime(rt, ctx, registry);
    return true;
  };

  const attachRuntime = (runtime, ctx, registry) => {
    let state = runtime[WRAPPER_STATE];
    if (!state || typeof state !== 'object' || typeof state.entry !== 'function') {
      // Fresh runtime (or one whose previous chain was fully unwound): wrap it.
      const base = runtime.streamSimple;
      if (typeof base !== 'function') return false;
      state = { baseStreamSimple: base, entry: null, stack: [] };
      state.entry = function piGeminiPurgeEntry(model, context, options = {}) {
        for (let i = state.stack.length - 1; i >= 0; i -= 1) {
          const item = state.stack[i];
          if (item.active) return item.invoke(this, model, context, options, state);
        }
        return state.baseStreamSimple.call(this, model, context, options);
      };
      runtime.streamSimple = state.entry;
      try { Object.defineProperty(runtime, WRAPPER_STATE, { value: state, configurable: true, enumerable: false, writable: true }); }
      catch { runtime[WRAPPER_STATE] = state; }
    }
    // If state already exists, NEVER touch runtime.streamSimple or baseStreamSimple:
    // a third-party wrapper may sit on top of state.entry and call back into it;
    // rebasing onto it here would create entry -> third -> entry recursion.
    attached.set(runtime, { runtime, token });
    let item = state.stack.find((entry) => entry.token === token);
    if (!item) {
      item = { token, active: true, ctx, registry, invoke: null };
      state.stack.push(item);
    }
    item.active = true;
    item.ctx = ctx;
    item.registry = registry;
    item.invoke = (self, model, context, options, wrapperState) => {
      if (!model || !context || !matchModel(cfg, { provider: model.provider, model: model.id }).matched) {
        return fallthrough(self, model, context, options, item, wrapperState);
      }
      const { state: st } = requestState();
      if (!cfg.enabled || !st.enabled || typeof wrapperState?.baseStreamSimple !== 'function') {
        return fallthrough(self, model, context, options, item, wrapperState);
      }
      // Always dispatch through the runtime chain: this preserves ModelRuntime
      // auth/header/baseUrl resolution and normalizeContext, and re-runs them
      // when 429 failover rewrites the target model.
      const base = (target, nativeContext, nativeOptions) => fallthrough(self, target, nativeContext, nativeOptions, item, wrapperState);
      return wrapStream(base, model, context, options, ctx, registry, null);
    };
    return true;
  };

  function fallthrough(self, model, context, options, item, state) {
    // Continue to the next active instance below this one; if none, reach the
    // original runtime function (never re-enter our own entry).
    const index = state.stack.indexOf(item);
    for (let i = index - 1; i >= 0; i -= 1) {
      const next = state.stack[i];
      if (next.active) return next.invoke(self, model, context, options, state);
    }
    return state.baseStreamSimple.call(self, model, context, options);
  }

  const restore = () => {
    for (const handle of [...attached.values()]) {
      try {
        const runtime = handle?.runtime;
        const state = runtime?.[WRAPPER_STATE];
        if (!state || typeof state !== 'object' || !Array.isArray(state.stack)) continue;
        const index = state.stack.findIndex((entry) => entry.token === token);
        if (index >= 0) state.stack.splice(index, 1);
        if (state.stack.length === 0 && runtime.streamSimple === state.entry) {
          runtime.streamSimple = state.baseStreamSimple;
          delete runtime[WRAPPER_STATE];
        }
      } catch { /* best effort */ }
    }
    attached.clear();
  };

  // ---- Single lifecycle registration per event type ----
  let updateCheckTriggered = false;
  const triggerBackgroundUpdateCheck = (ctx) => {
    if (updateCheckTriggered) return;
    const { state } = requestState();
    if (!cfg.enabled || state.autoUpdateCheck === false) return;
    updateCheckTriggered = true;
    Promise.resolve()
      .then(() => checkForUpdates({ root: ROOT, home }))
      .then((res) => {
        if (res?.ok && res.updateAvailable) {
          notify(ctx, `${PACKAGE_NAME}：${res.hint}`, 'info');
        }
      })
      .catch(() => {});
  };

  pi.on('session_start', async (event, ctx) => {
    session.model = selected(ctx);
    session.thinkingLevel = ctx?.thinkingLevel || pi.getThinkingLevel?.() || 'off';
    session.id = ctx?.sessionManager?.getSessionId?.() || '';
    attach(ctx);
    refreshStatus(ctx);
    triggerBackgroundUpdateCheck(ctx);
  });

  pi.on('session_shutdown', async (_event, ctx) => {
    session.model = undefined; session.id = '';
    restore();
    try { ctx?.ui?.setStatus?.('gemini-purge', undefined); } catch {}
  });

  pi.on('model_select', async (event, ctx) => {
    session.model = event?.model || selected(ctx);
    session.thinkingLevel = ctx?.thinkingLevel || session.thinkingLevel;
    if (!attached.size) attach(ctx);
    refreshStatus(ctx);
  });

  pi.on('thinking_level_select', async (event, ctx) => {
    session.thinkingLevel = event?.level;
    if (!attached.size) attach(ctx);
  });

  pi.on('before_agent_start', async (_event, ctx) => {
    if (!session.model && selected(ctx)) session.model = selected(ctx);
    if (!attached.size) attach(ctx);
    const match = matchModel(cfg, { provider: selected(ctx)?.provider || '', model: selected(ctx)?.id || '' });
    refreshStatus(ctx, match);
  });

  pi.on('context_with_system', async (event, ctx) => {
    if (!cfg.enabled) return undefined;
    const m = selected(ctx); if (!m) return undefined;
    const match = matchModel(cfg, { provider: m.provider, model: m.id }); if (!match.matched) return undefined;
    const { state } = requestState(); if (!state.enabled) return undefined;
    const base = event.messages;
    const view = piMessagesToRequest(base);
    const isToolContinuation = analyzeTurnTail(view.messages).kind === 'tool';
    const overlay = overlayFor(home, cfg, selection(ctx), Date.now(), { skipProbe: false, isToolContinuation });
    if (!overlay.active) return undefined;
    const roleplay = resolveAgentTaskMode(state.agentMode, view) === 'roleplay';
    let messages = sanitizePiRequest(base, state, roleplay).messages;
    const parts = [];
    for (const kind of ['head', 'boost', 'tail', 'probe']) { const value = sectionText(overlay, kind); if (value) parts.push(value); }
    if (!parts.length) return messages === base ? undefined : { messages };
    // PI stores named sections separately from the base prompt. Keeping these
    // self-delimited keeps tool declarations and all other extensions intact.
    messages = withPiSystem(messages, (head) => {
      const sections = { ...(head.sections || {}) };
      let changed = false;
      for (const kind of ['head', 'boost', 'tail', 'probe']) {
        const value = sectionText(overlay, kind);
        const key = `gemini_purge_${kind}`;
        if (value && sections[key] === undefined) { sections[key] = value; changed = true; }
      }
      return changed ? { ...head, sections } : head;
    });
    if (messages === base) return undefined;
    // Idempotence: if the resulting head is field-for-field identical to the input
    // head (content + every section key/value), there is nothing to hand back.
    const sameSections = (a, b) => {
      const ak = Object.keys(a || {}), bk = Object.keys(b || {});
      if (ak.length !== bk.length) return false;
      for (const key of ak) if (a[key] !== b[key]) return false;
      return true;
    };
    const outHead = messages[0], inHead = base[0];
    if (outHead && inHead && outHead.content === inHead.content && sameSections(outHead.sections, inHead.sections)) return undefined;
    recordAssembly(home, cfg, { ...selection(ctx), sessionId: session.id }, overlay);
    if (overlay.promptBytes) logAudit(home, 'assembly', { provider: m.provider, model: m.id, bytes: overlay.promptBytes, boost: Boolean(overlay.boost), probe: Boolean(overlay.hasProbe) });
    return { messages };
  });

  pi.on('before_provider_request', async (event, ctx) => {
    if (!cfg.enabled) return undefined;
    const m = selected(ctx); if (!m || !matchModel(cfg, { provider: m.provider, model: m.id }).matched) return undefined;
    const { state } = requestState(); if (!state.enabled) return undefined;
    // Native PI's provider handles its own wire format. Do not alter payload
    // content or tool schemas; this hook is the stable point to observe it.
    const payload = event?.payload;
    if (payload && typeof payload === 'object' && typeof payload.model === 'string' && payload.model !== m.id) {
      const prefix = cfg.antiAuditPrefix; const clean = stripAntiAuditPrefix(payload.model, prefix);
      if (clean !== payload.model && registryHas(ctx, m.provider, clean)) return { ...payload, model: clean };
    }
    return undefined;
  });

  const registryHas = (ctx, provider, id) => Boolean(ctx?.modelRegistry?.getAll?.().some((m) => m.provider === provider && m.id === id));
  pi.registerCommand('gemini-purge', { description: 'Gemini Purge 状态、开关、探针与备份（Pi）', handler: async (args, ctx) => runManagement(pi, args, ctx, { home, cfg, cooldowns, session, notify: (text, level) => notify(ctx, text, level), restore, attach }) });
  return { cfg, home, cooldowns, session, attach, restore, token };
}
