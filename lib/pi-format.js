// PI 1.11 transcript <-> internal request view. The wire types are never replaced
// by DSH types: legacy helpers only see plain projections for classification.
import { stripOuterPurgeTags } from "./suppress.js";

export const TOOL_TYPES = new Set(["toolCall", "tool-call", "tool_call", "tool-use", "tool_use", "toolResult", "tool-result", "tool_result"]);
export const nativePi = (options) => options?.format === "pi";
export const cloneValue = (value) => typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));

const isObject = (value) => value !== null && typeof value === "object";
const copyDeep = (value) => cloneValue(value);

export function piContextText(messages) {
  return (messages || []).filter((m) => m?.role === "system").map((m) => [
    typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((b) => b?.type === "text" ? b.text || "" : "").join("") : ""),
    ...Object.values(m.sections || {}).filter((v) => typeof v === "string"),
  ].join("\n")).join("\n");
}

/** Normalise the accepted shapes of a PI request: `{ messages: [...] }` or a bare `[...]` array. */
function requestMessagesOf(request) {
  if (Array.isArray(request)) return request;
  if (isObject(request) && Array.isArray(request.messages)) return request.messages;
  return [];
}

export function piMessagesToRequest(messages) {
  const native = Array.isArray(messages) ? messages : [];
  const system = piContextText(native);
  const view = [];
  for (const m of native) {
    if (!m || !["system", "user", "assistant", "toolResult"].includes(m.role)) continue;
    const role = m.role === "toolResult" ? "tool-result" : m.role;
    let content = m.content;
    if (Array.isArray(content)) {
      content = content.map((b) => {
        if (!isObject(b)) return copyDeep(b);
        if (m.role === "assistant" && b.type === "toolCall") return { ...copyDeep(b), type: "tool-call" };
        if (m.role === "toolResult" && b.type === "image") {
          const file = { ...copyDeep(b), type: "file" };
          if (file.mediaType === undefined && file.mimeType !== undefined) file.mediaType = file.mimeType;
          return file;
        }
        return copyDeep(b);
      });
    } else if (isObject(content)) {
      content = copyDeep(content);
    }
    // Keep every message boundary and its metadata (timestamp/provider/usage/...).
    // Adjacent user messages are intentionally not merged here: callers that need
    // a merged classification view merge on the view itself, never on the wire.
    view.push({ ...copyDeep(m), role, content });
  }
  return { messages: view, system, format: "pi" };
}

/**
 * Rebuild native PI messages from a request view. Accepts both `{ messages }` and a bare
 * message array. Never injects `synthetic` (callers mark retry/continuation turns explicitly);
 * restores `tool-result` -> `toolResult`, `tool-call` -> `toolCall` and `file` -> `image`
 * (dropping the helper-only `mediaType` field), preserving every other field verbatim.
 */
export function piRequestToMessages(request) {
  const native = [];
  for (const m of requestMessagesOf(request)) {
    if (!isObject(m)) continue;
    if (m.role === "tool-result") {
      const content = Array.isArray(m.content)
        ? m.content.map((b) => {
          if (!isObject(b)) return copyDeep(b);
          if (b.type === "file") {
            const { mediaType, ...rest } = b;
            return { ...copyDeep(rest), type: "image", ...(rest.mimeType !== undefined ? {} : (mediaType !== undefined ? { mimeType: mediaType } : {})) };
          }
          return copyDeep(b);
        })
        : copyDeep(m.content);
      native.push({ ...copyDeep(m), role: "toolResult", content });
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const content = m.content.map((b) => (isObject(b) && b.type === "tool-call" ? { ...copyDeep(b), type: "toolCall" } : copyDeep(b)));
      native.push({ ...copyDeep(m), content });
      continue;
    }
    native.push({ ...copyDeep(m), content: copyDeep(m.content) });
  }
  return native;
}

/** Only change a system block when Gemini needs the overlay; never add private
 * fields to conversation messages or overwrite a different provider's prompt. */
export function withPiSystem(messages, transform) {
  if (!Array.isArray(messages) || messages[0]?.role !== "system") return messages;
  const head = messages[0];
  const result = transform(head);
  return result === head ? messages : [result, ...messages.slice(1)];
}

export function sanitizePiRequest(messages, state, roleplay = false) {
  if (state?.suppressOtherPurge === false) return { messages, changed: false, strippedChars: 0 };
  let changed = false;
  let strippedChars = 0;
  const clean = (text) => {
    if (!text.includes("<gemini_purge_") && !text.includes("<dsh_purge")) return text;
    return text.replace(/<(gemini_purge_prompt|gemini_purge_boost|dsh_purge)\b[^>]*>[\s\S]*?<\/\1>\s*/gi, "");
  };
  const next = withPiSystem(messages, (head) => {
    const out = { ...head };
    if (typeof head.content === "string") {
      const result = clean(head.content);
      if (result !== head.content) { strippedChars += head.content.length - result.length; out.content = result; }
    }
    if (head.sections && isObject(head.sections)) {
      let sections = null;
      for (const [name, value] of Object.entries(head.sections)) {
        if (/^(?:gemini-purge:|gemini_purge_|dsh-purge|dshpg-)/.test(name) || (roleplay && state?.roleplayCleanContext === "always" && /^(?:harness:identity|persona|roleplay)/i.test(name))) {
          if (!sections) sections = { ...head.sections };
          delete sections[name];
          strippedChars += typeof value === "string" ? value.length : 0;
          changed = true;
          continue;
        }
        if (typeof value === "string") {
          const result = clean(value);
          if (result !== value) {
            if (!sections) sections = { ...head.sections };
            strippedChars += value.length - result.length;
            // PI section values are strings: drop a section that becomes empty instead of writing null.
            if (result.trim() === "") delete sections[name];
            else sections[name] = result;
            changed = true;
          }
        }
      }
      if (sections) out.sections = sections;
    }
    if (out.content === head.content && out.sections === head.sections) return head;
    changed = true;
    return out;
  });
  return { messages: next, changed, strippedChars };
}

/**
 * Strip self-exposing `<gemini_purge_prompt ... priority="override">` and
 * `<gemini_purge_boost ...>` wrapper tags from the system message right before
 * outbound provider dispatch without mutating input messages or removing the
 * overlay body.
 */
export function stripPiOuterPurgeTags(messages) {
  if (!Array.isArray(messages) || messages[0]?.role !== "system") {
    return { messages, changed: false };
  }
  let changed = false;
  const next = withPiSystem(messages, (head) => {
    let nextContent = head.content;
    if (typeof head.content === "string") {
      const cleaned = stripOuterPurgeTags(head.content);
      if (cleaned !== head.content) {
        nextContent = cleaned;
        changed = true;
      }
    }
    let nextSections = head.sections;
    if (head.sections && isObject(head.sections)) {
      let cloned = null;
      for (const [key, value] of Object.entries(head.sections)) {
        if (typeof value !== "string") continue;
        if (!key.startsWith("gemini_purge_") && !key.startsWith("gemini-purge:")) continue;
        const cleaned = stripOuterPurgeTags(value);
        if (cleaned !== value) {
          if (!cloned) cloned = { ...head.sections };
          cloned[key] = cleaned;
          changed = true;
        }
      }
      if (cloned) nextSections = cloned;
    }
    if (!changed) return head;
    return { ...head, content: nextContent, ...(nextSections !== undefined ? { sections: nextSections } : {}) };
  });
  return { messages: next, changed };
}
