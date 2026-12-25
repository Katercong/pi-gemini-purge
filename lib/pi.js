import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_NAME, VERSION, normalizeConfig, normalizeState, readRawState, readState, readPrompt, overlayFor, sectionText, recordAssembly, logAudit, effectiveMinMaxTokens, dataHome } from './core.js';
import { piMessagesToRequest, piRequestToMessages, piContextText, withPiSystem, sanitizePiRequest, cloneValue } from './pi-format.js';
import { matchModel } from './core.js';
import { createModelCooldownTracker, detectTaskMode, planCandidateModels, stripAntiAuditPrefix } from './routing.js';
import { analyzeTurnTail } from './turn-tail.js';
import { applyRoleplayPreflight } from './rewrite.js';
import { streamPiRecovery } from './pi-recovery.js';
import { runManagement } from './pi-management.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function applyPi(pi, config = {}) {
  const cfg = normalizeConfig(config);
  const home = config.home || dataHome();
  const cooldowns = createModelCooldownTracker();
  const session = { model: undefined, thinkingLevel: 'off', id: '', status: '' };
  const notify = (ctx, text, level = 'info') => { try { ctx?.ui?.notify?.(text, level); } catch {} };
  const status = (ctx) => { try { ctx?.ui?.setStatus?.('gemini-purge', session.status); } catch {} };
  const requestState = (ctx) => { const raw = readRawState(home); return { state: normalizeState(raw), raw }; };
  const selected = (ctx) => ctx?.model || session.model;
  const selection = (ctx) => ({ modelSelection: { provider: selected(ctx)?.provider || '', model: selected(ctx)?.id || '' }, session: { id: session.id } });

  pi.on('session_start', async (_event, ctx) => {
    session.model = selected(ctx); session.thinkingLevel = ctx?.thinkingLevel || pi.getThinkingLevel?.() || 'off';
    session.id = ctx?.sessionManager?.getSessionId?.() || '';
    const state = readState(home);
    session.status = `${PACKAGE_NAME} ${state.enabled ? 'on' : 'off'}`; status(ctx);
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    session.model = undefined; session.id = '';
    try { ctx?.ui?.setStatus?.('gemini-purge', undefined); } catch {}
  });
  pi.on('model_select', async (event, ctx) => {
    session.model = event.model; session.thinkingLevel = ctx?.thinkingLevel || session.thinkingLevel;
    const state = readState(home);
    session.status = `${PACKAGE_NAME} ${state.enabled ? 'on' : 'off'}`; status(ctx);
  });
  pi.on('thinking_level_select', async (event) => { session.thinkingLevel = event.level; });
  pi.on('before_agent_start', async (_event, ctx) => {
    if (!session.model && selected(ctx)) session.model = selected(ctx);
    const raw = readRawState(home); const state = normalizeState(raw);
    const match = matchModel(cfg, selection(ctx));
    session.status = `${PACKAGE_NAME} ${state.enabled && cfg.enabled ? 'on' : 'off'}${match.matched ? ' · Gemini' : ''}`; status(ctx);
  });
  pi.on('context_with_system', async (event, ctx) => {
    if (!cfg.enabled) return;
    const m = selected(ctx); if (!m) return;
    const match = matchModel(cfg, selection(ctx)); if (!match.matched) return;
    const { state, raw } = requestState(ctx); if (!state.enabled) return;
    const base = event.messages;
    const view = piMessagesToRequest(base);
    const roleplay = detectTaskMode(view) === 'roleplay';
    let messages = sanitizePiRequest(base, state, roleplay).messages;
    const overlay = overlayFor(home, cfg, selection(ctx), Date.now(), { skipProbe: false });
    if (!overlay.active) return { messages };
    const parts = [];
    for (const kind of ['head', 'boost', 'tail', 'probe']) { const value = sectionText(overlay, kind); if (value) parts.push(value); }
    if (!parts.length) return messages === base ? undefined : { messages };
    // PI stores named sections separately from the base prompt. Keeping these
    // self-delimited keeps tool declarations and all other extensions intact.
    messages = withPiSystem(messages, (head) => {
      const sections = { ...(head.sections || {}) };
      for (const kind of ['head', 'boost', 'tail', 'probe']) { const value = sectionText(overlay, kind); if (value) sections[`gemini-purge:${kind}`] = value; }
      return { ...head, sections };
    });
    recordAssembly(home, cfg, { ...selection(ctx), sessionId: session.id }, overlay);
    if (overlay.promptBytes) logAudit(home, 'assembly', { provider: m.provider, model: m.id, bytes: overlay.promptBytes, boost: Boolean(overlay.boost), probe: Boolean(overlay.hasProbe) });
    return { messages };
  });

  // Wrap an already-registered extension provider (PI extension API exposes no
  // getter for it). Host-provided models retain their native adapter and are
  // wrapped by the existing before/after events or skipped, never copied.
  const attached = new Map();
  const attach = (ctx) => {
    const registry = ctx?.modelRegistry; const runtime = registry?.runtime;
    if (!runtime) return false;
    const oldStream = runtime.streamSimple; if (typeof oldStream !== 'function') return false;
    // PI's runtime may replace the wrapped function on refresh. Use an idempotent
    // runtime-owned wrapper, not the previous arbitrary closure.
    const existing = runtime.__piGeminiPurgeWrapper;
    if (existing) { attached.set('runtime', { runtime, original: oldStream }); return true; }
    runtime.streamSimple = function (model, context, options = {}) {
      if (!model || !context || !matchModel(cfg, { provider: model.provider, model: model.id }).matched) return oldStream.call(this, model, context, options);
      const provider = this.getProvider?.(model.provider);
      const state = requestState(ctx);
      if (!cfg.enabled || !state.state.enabled || !provider || typeof provider.streamSimple !== 'function') return oldStream.call(this, model, context, options);
      const available = provider.getModels?.().map((m) => m.id) || registry.getAll().filter((m) => m.provider === model.provider).map((m) => m.id);
      return wrapStream((target, nativeContext, nativeOptions) => oldStream.call(this, target, nativeContext, nativeOptions), model, context, options, ctx, registry, available);
    };
    runtime.__piGeminiPurgeWrapper = runtime.streamSimple;
    attached.set('runtime', { runtime, original: oldStream });
    return true;
  };
  const wrapStream = (baseStream, model, context, options = {}, ctx, registry, modelList = null) => {
    const { state, raw } = requestState(ctx);
    if (!cfg.enabled || !state.enabled || !matchModel(cfg, { provider: model.provider, model: model.id }).matched) return baseStream(model, context, options);
    const view = piMessagesToRequest(context.messages);
    const tail = analyzeTurnTail(view.messages); const mode = detectTaskMode(view);
    const hasTools = context.messages.some((m) => m.role === 'system' && ((m.toolsAdded?.length || 0) > 0 || (m.toolsRemoved?.length || 0) > 0)) || view.messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool-call'));
    const available = modelList ? modelList.map((m) => m.id) : registry.getAll().filter((item) => item.provider === model.provider && item.type !== 'image' && item.type !== 'classifier').map((item) => item.id);
    const plan = planCandidateModels({ provider: model.provider, model: model.id, state, cfg, cooldowns, availableModels: available, strictCatalog: true });
    const overrides = {};
    const maxTokens = effectiveMinMaxTokens(state, raw, cfg);
    if (Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens > (Number(options.maxTokens) || 0)) overrides.maxTokens = maxTokens;
    return streamPiRecovery({ baseStream, model, context, options, state, config: cfg, view, mode, tail, hasTools, plan, overrides, cooldowns, home, runId: session.id });
  };
  const restore = () => {
    for (const item of [...attached.values()].reverse()) {
      try {
        if (item.runtime && item.runtime.__piGeminiPurgeWrapper === item.runtime.streamSimple) item.runtime.streamSimple = item.original;
        else if (item.kind === 'runtime' && item.provider.streamSimple !== item.original) item.provider.streamSimple = item.original;
        else if (item.kind === 'extension' && item.registry.getRegisteredProviderConfig?.(item.id)?.streamSimple !== item.original.streamSimple) item.registry.registerProvider(item.id, item.original);
      } catch {}
    }
    attached.clear();
  };
  pi.on('session_start', async (_event, ctx) => { attach(ctx); });
  // Some hosts register extension providers after session_start; retry lazily on the first actual run.
  pi.on('before_agent_start', async (_event, ctx) => { if (!attached.size) attach(ctx); });
  pi.on('model_select', async (_event, ctx) => { if (!attached.size) attach(ctx); });
  pi.on('session_shutdown', async () => { restore(); });
  pi.on('before_provider_request', async (event, ctx) => {
    if (!cfg.enabled) return undefined;
    const m = selected(ctx); if (!m || !matchModel(cfg, { provider: m.provider, model: m.id }).matched) return undefined;
    const { state, raw } = requestState(ctx); if (!state.enabled) return undefined;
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
  return { cfg, home, cooldowns, session, attach, restore };
}