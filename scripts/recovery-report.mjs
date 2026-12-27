#!/usr/bin/env node
import path from "node:path";
import { dataHome, readAudit } from "../lib/core.js";

const args = process.argv.slice(2);
function option(name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const asJson = args.includes("--json");
const home = path.resolve(option("home", dataHome()));
const versionFilter = option("version");
const rawDays = Number(option("days", "0"));
const days = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 0;
const since = days > 0 ? Date.now() - days * 86400000 : 0;

const FAILED = new Set(["refused", "partial_refused", "empty_after_retry", "empty_output", "empty_thinking_exhausted", "stream_error", "retry_error"]);
const ABORTED = new Set(["aborted"]);
const CANCELLED = new Set(["cancelled"]);

const rows = readAudit(home, 100000).filter((row) => (
  row?.action === "recovery_run_finish" && typeof row.runId === "string" && row.runId.length > 0
));
const runs = rows.filter((row) => {
  if (versionFilter && row.version !== versionFilter) return false;
  const at = Date.parse(row.at || "");
  return Number.isFinite(at) && at >= since;
});

function emptyBucket() {
  return {
    total: 0,
    clean: 0,
    cleanText: 0,
    cleanTool: 0,
    cleanEmpty: 0,
    recovered: 0,
    failed: 0,
    aborted: 0,
    cancelled: 0,
    incomplete: 0,
    reasoningRescued: 0,
    transportContinueAttempts: 0,
    transportContinueSucceeded: 0,
  };
}

const outcomes = {};
const errorCodes = {};
const byMode = {};
const byModel = {};
const byProfile = {};
const byAgentMode = {};
const recoveredByTrigger = {
  refusal: 0,
  silent: 0,
  thinking: 0,
  failover: 0,
  continuation: 0,
  transportContinuation: 0,
  reasoningSalvage: 0,
};
let recoveryAttempted = 0;
const summary = emptyBucket();

for (const run of runs) {
  const outcome = String(run.outcome || "incomplete");
  outcomes[outcome] = (outcomes[outcome] || 0) + 1;
  if (outcome === "stream_error" || outcome === "retry_error") {
    const errKey = run.errorKind && run.errorCode && run.errorKind !== run.errorCode
      ? `${run.errorKind}:${run.errorCode}`
      : String(run.errorCode || run.errorKind || "legacy_unclassified");
    errorCodes[errKey] = (errorCodes[errKey] || 0) + 1;
  }
  const mode = String(run.mode || "unknown");
  const model = String(run.finalModel || run.startModel || run.requestedModel || "unknown");
  const profile = String(run.overlayProfile || "unknown");
  const agentMode = String(run.agentMode || "unknown");
  byMode[mode] ||= emptyBucket();
  byModel[model] ||= emptyBucket();
  byProfile[profile] ||= emptyBucket();
  byAgentMode[agentMode] ||= emptyBucket();
  const delivery = typeof run.delivery === "string"
    ? run.delivery
    : (run.sawToolCall ? "tool" : (Number(run.chars || 0) > 0 ? "text" : "none"));
  const rescued = run.reasoningRescued === true;
  const transportSucceeded = Number(run.transportContinuations || run.continuationReasons?.transport || 0);
  const transportAttempted = Math.max(transportSucceeded, Number(run.transportContinueAttempts || 0));
  for (const bucket of [summary, byMode[mode], byModel[model], byProfile[profile], byAgentMode[agentMode]]) {
    bucket.total += 1;
    if (outcome === "clean") {
      bucket.clean += 1;
      if (delivery === "text" || delivery === "mixed") bucket.cleanText += 1;
      else if (delivery === "tool") bucket.cleanTool += 1;
      else if (delivery === "none") bucket.cleanEmpty += 1;
    }
    else if (outcome === "recovered") bucket.recovered += 1;
    else if (FAILED.has(outcome)) bucket.failed += 1;
    else if (ABORTED.has(outcome)) bucket.aborted += 1;
    else if (CANCELLED.has(outcome)) bucket.cancelled += 1;
    else bucket.incomplete += 1;
    if (rescued) bucket.reasoningRescued += 1;
    if (transportAttempted > 0) bucket.transportContinueAttempts += transportAttempted;
    if (transportSucceeded > 0) bucket.transportContinueSucceeded += transportSucceeded;
  }
  const attempts = Number(run.retries || 0)
    + Number(run.failovers || 0)
    + Number(run.continuations || 0)
    + transportAttempted
    + (rescued ? 1 : 0);
  if (attempts > 0) recoveryAttempted += 1;
  if (outcome === "recovered") {
    const reasons = run.retryReasons || {};
    if (reasons.refusal > 0) recoveredByTrigger.refusal += 1;
    if (reasons.silent > 0) recoveredByTrigger.silent += 1;
    if (reasons.thinking > 0) recoveredByTrigger.thinking += 1;
    if (run.failovers > 0) recoveredByTrigger.failover += 1;
    if (run.continuations > 0) recoveredByTrigger.continuation += 1;
    if (transportSucceeded > 0) recoveredByTrigger.transportContinuation += 1;
    if (rescued) recoveredByTrigger.reasoningSalvage += 1;
  }
}

function percent(n) {
  return summary.total ? Number(((n / summary.total) * 100).toFixed(1)) : null;
}

const report = {
  ok: true,
  home,
  days: days || "all",
  version: versionFilter || "all",
  totalRuns: summary.total,
  recoveryAttempted,
  clean: summary.clean,
  cleanText: summary.cleanText,
  cleanTool: summary.cleanTool,
  cleanEmpty: summary.cleanEmpty,
  recovered: summary.recovered,
  failed: summary.failed,
  aborted: summary.aborted,
  cancelled: summary.cancelled,
  incomplete: summary.incomplete,
  reasoningRescued: summary.reasoningRescued,
  transportContinueAttempts: summary.transportContinueAttempts,
  transportContinueSucceeded: summary.transportContinueSucceeded,
  cleanRatePct: percent(summary.clean),
  cleanTextRatePct: percent(summary.cleanText),
  recoveryRatePct: percent(summary.recovered),
  effectiveVisibleRatePct: percent(summary.clean + summary.recovered),
  recoveredByTrigger,
  outcomes,
  errorCodes,
  byMode,
  byModel,
  byProfile,
  byAgentMode,
  note: "Only recovery_run_finish rows with runId-era telemetry are counted. Trigger buckets can overlap. A recovered run means visible output was recovered, not that an independent judge accepted its quality or compliance.",
};

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(`窗口：${days ? `最近 ${days} 天` : "全部"} · 版本：${versionFilter || "全部"} · 数据目录：${home}`);
  console.log(`有终态的运行 ${summary.total} · 一次成功 ${summary.clean}（${report.cleanRatePct ?? "—"}%，正文 ${summary.cleanText} / 工具 ${summary.cleanTool} / 空 ${summary.cleanEmpty}） · 恢复后可见 ${summary.recovered}（${report.recoveryRatePct ?? "—"}%） · 仍失败 ${summary.failed} · 中止 ${summary.aborted} · 取消 ${summary.cancelled} · 观测不完整 ${summary.incomplete}`);
  console.log(`思考救援 ${summary.reasoningRescued} 次 · 断流续写尝试 ${summary.transportContinueAttempts} / 成功 ${summary.transportContinueSucceeded}`);
  console.log(`触发过恢复动作的运行 ${recoveryAttempted}；救回运行的触发分布：`, JSON.stringify(recoveredByTrigger));
  console.log("终态分布：", JSON.stringify(outcomes));
  console.log(report.note);
}
