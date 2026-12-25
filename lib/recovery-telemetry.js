import { randomBytes } from "node:crypto";

export function newRecoveryRunId() {
  return `rec-${Date.now().toString(36)}-${randomBytes(5).toString("hex")}`;
}

function retryFamily(reason) {
  const value = String(reason || "");
  if (value === "refusal") return "refusal";
  if (value === "empty_thinking_exhausted") return "thinking";
  if (value === "safety_block" || value === "empty_output") return "silent";
  return "other";
}

/**
 * Correlate one recovery-enabled stream without storing prompts or output.
 * The first terminal outcome wins; generator cleanup only fills a terminal
 * state when the stream stopped without producing one.
 */
export function createRecoveryRun({
  version = "",
  provider = "",
  mode = "general",
  requestedModel = "",
  startModel = "",
  switches = {},
  runId = newRecoveryRunId(),
  recordFinish = () => {},
  now = () => new Date().toISOString(),
} = {}) {
  const stats = {
    retries: 0,
    retryReasons: { refusal: 0, silent: 0, thinking: 0, other: 0 },
    failovers: 0,
    continuations: 0,
    continuationReasons: { truncation: 0, transport: 0 },
    transportContinuations: 0,
    transportContinueAttempts: 0,
    reasoningRescued: false,
    reasoningRescuedChars: 0,
  };
  let finished = false;
  let lastModel = String(startModel || requestedModel || "");

  function noteModel(value) {
    if (typeof value === "string" && value.trim()) lastModel = value.trim();
  }

  function noteRetry(event = {}) {
    stats.retries += 1;
    const family = retryFamily(event.reason);
    stats.retryReasons[family] += 1;
    noteModel(event.toModel);
  }

  function noteFailover(event = {}) {
    stats.failovers += 1;
    noteModel(event.toModel);
  }

  function noteContinue(event = {}) {
    stats.continuations += 1;
    if (event.reason === "transport_drop") {
      stats.continuationReasons.transport += 1;
      stats.transportContinuations += 1;
      if (stats.transportContinueAttempts < stats.transportContinuations) {
        stats.transportContinueAttempts = stats.transportContinuations;
      }
    } else {
      stats.continuationReasons.truncation += 1;
    }
    noteModel(event.model);
  }

  function noteTransportContinue(event = {}) {
    stats.transportContinueAttempts += 1;
    noteModel(event.model);
  }

  function noteReasoningRescue(event = {}) {
    stats.reasoningRescued = true;
    const chars = Number(event.chars);
    if (Number.isFinite(chars) && chars > 0) {
      stats.reasoningRescuedChars = Math.trunc(chars);
    }
    noteModel(event.model);
  }

  function finish(event = {}) {
    if (finished) return false;
    finished = true;
    noteModel(event.model);
    const chars = Number(event.chars);
    const reasoningRescued = Boolean(stats.reasoningRescued || event.reasoningRescued);
    const reasoningRescuedChars = reasoningRescued
      ? (Number.isFinite(Number(event.reasoningRescuedChars)) && Number(event.reasoningRescuedChars) > 0
          ? Math.trunc(Number(event.reasoningRescuedChars))
          : stats.reasoningRescuedChars)
      : 0;
    const delivery = ["text", "tool", "nontext", "mixed", "none"].includes(event.delivery)
      ? event.delivery
      : (Number.isFinite(chars) && chars > 0 ? "text" : "none");
    const sawToolCall = event.sawToolCall === true || delivery === "tool" || delivery === "mixed";
    recordFinish({
      at: now(),
      action: "recovery_run_finish",
      runId,
      version: String(version || ""),
      provider: String(provider || ""),
      mode: String(mode || "general"),
      requestedModel: String(requestedModel || ""),
      startModel: String(startModel || requestedModel || ""),
      finalModel: lastModel,
      outcome: String(event.outcome || "incomplete"),
      delivery,
      sawToolCall,
      attempt: Number.isInteger(event.attempt) ? event.attempt : 0,
      retries: stats.retries,
      retryReasons: { ...stats.retryReasons },
      failovers: stats.failovers,
      continuations: stats.continuations,
      continuationReasons: { ...stats.continuationReasons },
      transportContinuations: stats.transportContinuations,
      transportContinueAttempts: stats.transportContinueAttempts,
      reasoningRescued,
      reasoningRescuedChars,
      switches: {
        refusalRetry: Boolean(switches.refusalRetry),
        emptyRetry: Boolean(switches.emptyRetry),
        rateLimitFailover: Boolean(switches.rateLimitFailover),
        maxContinuations: Number.isInteger(switches.maxContinuations) ? switches.maxContinuations : 0,
        roleplayPreflight: typeof switches.roleplayPreflight === "string" ? switches.roleplayPreflight : "off",
        reasoningSalvage: typeof switches.reasoningSalvage === "string" ? switches.reasoningSalvage : "off",
        transportContinuation: typeof switches.transportContinuation === "string" ? switches.transportContinuation : "off",
      },
      ...(Number.isFinite(chars) && chars >= 0 ? { chars: Math.trunc(chars) } : {}),
      ...(Number.isFinite(event.reasoningChars) && event.reasoningChars >= 0
        ? { reasoningChars: Math.trunc(event.reasoningChars) }
        : {}),
    });
    return true;
  }

  return {
    runId,
    noteRetry,
    noteFailover,
    noteContinue,
    noteTransportContinue,
    noteReasoningRescue,
    finish,
    get finished() { return finished; },
    get stats() {
      return {
        retries: stats.retries,
        retryReasons: { ...stats.retryReasons },
        failovers: stats.failovers,
        continuations: stats.continuations,
        continuationReasons: { ...stats.continuationReasons },
        transportContinuations: stats.transportContinuations,
        transportContinueAttempts: stats.transportContinueAttempts,
        reasoningRescued: stats.reasoningRescued,
        reasoningRescuedChars: stats.reasoningRescuedChars,
        lastModel,
      };
    },
  };
}

/**
 * Observe generator completion without changing chunks. An early consumer
 * return is recorded as `cancelled`; a thrown abort/error that the recovery
 * engine did not already report becomes a terminal fallback record.
 */
export async function* observeRecoveryRun(iterable, run) {
  let completed = false;
  try {
    for await (const chunk of iterable) yield chunk;
    completed = true;
  } catch (error) {
    const aborted = error?.name === "AbortError" || error?.code === "ABORT_ERR" || error?.code === "ABORTED";
    run.finish({ outcome: aborted ? "aborted" : "stream_error" });
    throw error;
  } finally {
    if (!completed) run.finish({ outcome: "cancelled" });
    else run.finish({ outcome: "incomplete" });
  }
}
