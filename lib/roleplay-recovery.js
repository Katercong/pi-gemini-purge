// Pure, deterministic helpers for pure-roleplay delivery recovery:
//  1. Unified pure-roleplay delivery eligibility gate
//  2. Bounded in-memory reasoning buffer & high-confidence <game> extraction
//  3. Valid DSH StreamChunk synthesis for salvaged text
//  4. Transport-drop error classification for single-shot continuation

import { detectTaskMode, isPureRoleplayTurn } from "./routing.js";
import { analyzeTurnTail } from "./turn-tail.js";
import { hasToolHistory } from "./rewrite.js";

export const MAX_REASONING_BUFFER_CHARS = 65536;
export const MIN_SALVAGE_GAME_CHARS = 120;

const TRANSPORT_FINISH_CODES = new Set([
  "TRANSPORT",
  "TIMEOUT",
  "STREAM_CLOSED",
]);

const TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
  "TRANSPORT",
  "TIMEOUT",
  "STREAM_CLOSED",
]);

const NON_TRANSPORT_STATUSES = new Set([400, 401, 403, 404, 422, 429]);

const TRANSPORT_MESSAGE_RE = /\b(?:ECONNRESET|EPIPE|ECONNABORTED|ETIMEDOUT|UND_ERR_SOCKET|premature close|socket hang up|connection reset|stream closed|terminated|tls|ssl|network error|connection error|idle timeout|timed out)\b/i;

const RATE_LIMIT_CODES = new Set(["RATE_LIMIT", "QUOTA_EXCEEDED", "ACCOUNT_QUOTA_EXCEEDED"]);
const ABORT_CODES = new Set(["ABORT_ERR", "ABORTED"]);

/**
 * Unified gate for pure-roleplay delivery enhancements (preflight, reasoning
 * salvage, transport continuation). Auxiliary purposes, engineering/art turns,
 * reminder/tool tails, and tool-history conversations are strictly excluded.
 */
export function isPureRoleplayDeliveryEligible(options = {}, context = {}) {
  if (!options || typeof options !== "object") return false;
  if (typeof options.purpose === "string" && options.purpose.trim().length > 0) return false;
  if (options.purpose !== undefined && options.purpose !== null && options.purpose !== "") return false;
  if (hasToolHistory(options)) return false;

  const taskMode = context.taskMode || detectTaskMode(options);
  if (taskMode !== "roleplay") return false;

  const turnTail = context.turnTail || analyzeTurnTail(options.messages);
  if (turnTail.retryPolicy !== "full") return false;

  return isPureRoleplayTurn(options);
}

/**
 * Bounded in-memory buffer for reasoning-delta text. Never persisted or logged.
 */
export function createReasoningBuffer(maxChars = MAX_REASONING_BUFFER_CHARS) {
  const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_REASONING_BUFFER_CHARS;
  let text = "";
  let totalChars = 0;
  let truncated = false;

  return {
    append(chunkText) {
      const raw = String(chunkText || "");
      if (!raw) return;
      totalChars += raw.length;
      if (text.length >= cap) {
        truncated = true;
        return;
      }
      const remaining = cap - text.length;
      if (raw.length > remaining) {
        text += raw.slice(0, remaining);
        truncated = true;
      } else {
        text += raw;
      }
    },
    get text() { return text; },
    get chars() { return totalChars; },
    get truncated() { return truncated; },
  };
}

/**
 * Replace fenced code blocks and inline backticks with equal-length spaces so
 * XML tag matching ignores code examples while preserving exact string offsets.
 */
function maskCodeRegions(input) {
  return input.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => " ".repeat(match.length));
}

const GAME_BLOCK_RE = /<game(?:\s[^>]*)?>([\s\S]*?)<\/game>/gi;
const OPTIONAL_FOLLOW_RE = /^\s*(<(summary|options|comment)(?:\s[^>]*)?>[\s\S]*?<\/\2>)/i;

/**
 * Extract the last complete, high-confidence <game>...</game> block (plus any
 * immediately adjacent complete <summary>, <options>, <comment> blocks) from
 * reasoning text. Returns null if no complete block meets the length floor.
 */
export function extractSalvageableRoleplayText(reasoningText, options = {}) {
  const raw = String(reasoningText || "");
  if (!raw) return null;
  const minGameChars = Number.isInteger(options.minGameChars) && options.minGameChars > 0
    ? options.minGameChars
    : MIN_SALVAGE_GAME_CHARS;

  const masked = maskCodeRegions(raw);
  GAME_BLOCK_RE.lastIndex = 0;

  let best = null;
  let match;
  while ((match = GAME_BLOCK_RE.exec(masked)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const originalSlice = raw.slice(start, end);
    const innerMatch = originalSlice.match(/^<game(?:\s[^>]*)?>([\s\S]*?)<\/game>$/i);
    if (!innerMatch) continue;
    const innerVisible = innerMatch[1].replace(/\s+/g, "");
    if (innerVisible.length < minGameChars) continue;
    best = {
      start,
      end,
      gameChars: innerVisible.length,
    };
  }

  if (!best) return null;

  const parts = [raw.slice(best.start, best.end)];
  const tags = ["game"];
  let cursor = best.end;

  for (let i = 0; i < 6; i += 1) {
    const restMasked = masked.slice(cursor);
    const follow = OPTIONAL_FOLLOW_RE.exec(restMasked);
    if (!follow) break;
    const tagStart = cursor + follow[0].indexOf(follow[1]);
    const tagEnd = tagStart + follow[1].length;
    parts.push(raw.slice(tagStart, tagEnd));
    tags.push(follow[2].toLowerCase());
    cursor = tagEnd;
  }

  const text = parts.join("\n\n");
  return {
    text,
    gameChars: best.gameChars,
    totalChars: text.length,
    tags,
  };
}

/**
 * Build valid DSH text block chunks starting at `startIndex`.
 */
export function buildSalvageStreamChunks(text, options = {}) {
  const content = String(text || "");
  if (!content) return [];
  const index = Number.isInteger(options.startIndex) && options.startIndex >= 0 ? options.startIndex : 0;
  const chunkSize = Number.isInteger(options.chunkSize) && options.chunkSize > 0 ? options.chunkSize : 256;
  const chunks = [{ type: "block-start", index, blockType: "text" }];
  for (let offset = 0; offset < content.length; offset += chunkSize) {
    chunks.push({ type: "text-delta", index, text: content.slice(offset, offset + chunkSize) });
  }
  chunks.push({ type: "block-end", index, block: { type: "text", text: content } });
  return chunks;
}

/**
 * Build a clean stop finish chunk without replayState so adapter block
 * metadata counts never mismatch after reasoning salvage.
 */
export function buildSalvageFinishChunk() {
  return {
    type: "finish",
    reason: { kind: "stop" },
  };
}

function collectNodes(error) {
  const nodes = [];
  const seen = new Set();
  const queue = [error];
  while (queue.length && nodes.length < 12) {
    const node = queue.shift();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    nodes.push(node);
    for (const key of ["error", "cause", "failure", "reason", "data", "lastError", "response"]) {
      const child = node[key];
      if (child && typeof child === "object" && !seen.has(child)) queue.push(child);
    }
  }
  return nodes;
}

/**
 * Return a short, privacy-safe transport error code when the failure is a
 * retryable transport/socket/timeout drop, or "" otherwise.
 */
export function transportErrorCode(error, finishInfo = null) {
  if (finishInfo) {
    if (finishInfo.isAborted || finishInfo.isRateLimit || finishInfo.isSafetyBlock || finishInfo.isEmptyResponse) {
      return "";
    }
    if (NON_TRANSPORT_STATUSES.has(finishInfo.status)) return "";
    if (TRANSPORT_FINISH_CODES.has(finishInfo.code)) return finishInfo.code;
  }

  if (!error) return "";
  if (typeof error === "string") {
    const match = error.match(TRANSPORT_MESSAGE_RE);
    return match ? match[0].toUpperCase().replace(/\s+/g, "_") : "";
  }
  if (typeof error !== "object") return "";

  const nodes = collectNodes(error);
  for (const node of nodes) {
    if (node.name === "AbortError" || ABORT_CODES.has(node.code)) return "";
    if (RATE_LIMIT_CODES.has(node.code)) return "";
    const status = Number(node.status ?? node.statusCode);
    if (NON_TRANSPORT_STATUSES.has(status)) return "";
  }

  for (const node of nodes) {
    if (typeof node.code === "string") {
      if (TRANSPORT_ERROR_CODES.has(node.code)) return node.code;
      if (/^ERR_SSL_/i.test(node.code) || /^ERR_TLS_/i.test(node.code)) return node.code;
    }
  }

  for (const node of nodes) {
    if (typeof node.message === "string") {
      const match = node.message.match(TRANSPORT_MESSAGE_RE);
      if (match) return match[0].toUpperCase().replace(/\s+/g, "_");
    }
  }
  return "";
}

export function isTransportDropError(error, finishInfo = null) {
  return Boolean(transportErrorCode(error, finishInfo));
}
