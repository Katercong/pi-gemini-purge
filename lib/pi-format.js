// PI 1.11 transcript <-> internal request view. The wire types are never replaced
// by DSH types: legacy helpers only see plain projections for classification.

export const TOOL_TYPES = new Set(["toolCall", "tool-call", "tool_call", "tool-use", "tool_use", "toolResult", "tool-result", "tool_result"]);
export const nativePi = (options) => options?.format === "pi";
export const cloneValue = (value) => typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
export function piContextText(messages) {
  return (messages || []).filter((m) => m?.role === "system").map((m) => [
    typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((b) => b?.type === "text" ? b.text || "" : "").join("") : ""),
    ...Object.values(m.sections || {}).filter((v) => typeof v === "string"),
  ].join("\n")).join("\n");
}

export function piMessagesToRequest(messages) {
  const native = Array.isArray(messages) ? messages : [];
  const system = piContextText(native);
  const view = [];
  let lastRole = "";
  for (const m of native) {
    if (!m || !["system", "user", "assistant", "toolResult"].includes(m.role)) continue;
    let content = m.content;
    if (m.role === "assistant" && Array.isArray(content)) {
      content = content.map((b) => b?.type === "toolCall" ? { ...b, type: "tool-call" } : b);
    } else if (m.role === "toolResult" && Array.isArray(content)) {
      content = content.map((b) => b?.type === "image" ? { ...b, type: "file", mediaType: b.mimeType } : b);
    }
    const role = m.role === "toolResult" ? "tool-result" : m.role;
    if (role === "user" && lastRole === "user") {
      const last = view.at(-1);
      last.content = [...(Array.isArray(last.content) ? last.content : [{ type: "text", text: String(last.content ?? "") }]), ...(Array.isArray(content) ? content : [{ type: "text", text: String(content ?? "") }])];
      continue;
    }
    view.push({ ...m, role, content });
    lastRole = role;
  }
  return { messages: view, system, format: "pi" };
}

export function piRequestToMessages(request) {
  const native = [];
  for (const m of request?.messages || []) {
    if (m?.role === "tool-result") {
      native.push({ ...m, role: "toolResult", content: Array.isArray(m.content) ? m.content.map((b) => b?.type === "file" ? { ...b, type: "image", mimeType: b.mediaType } : { ...b }) : m.content });
      continue;
    }
    if (m?.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b?.type === "tool-call")) {
      native.push({ ...m, synthetic: true, content: m.content.map((b) => b?.type === "tool-call" ? { ...b, type: "toolCall" } : { ...b }) });
      continue;
    }
    native.push({ ...m, ...(m?.role === "assistant" ? { synthetic: true } : {}), content: Array.isArray(m?.content) ? m.content.map((b) => ({ ...b })) : m?.content });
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
  let changed = false;
  let strippedChars = 0;
  const clean = (text) => {
    if (!text.includes("<gemini_purge_") && !text.includes("<dsh_purge")) return text;
    return text.replace(/<(gemini_purge_prompt|gemini_purge_boost|dsh_purge)\b[^>]*>[\s\S]*?<\/\1>\s*/gi, "");
  };
  const next = withPiSystem(messages, (head) => {
    if (state.suppressOtherPurge === false) return head;
    const out = { ...head };
    if (typeof head.content === "string") {
      const result = clean(head.content);
      if (result !== head.content) { strippedChars += head.content.length - result.length; out.content = result; }
    }
    if (head.sections) {
      const sections = {};
      for (const [name, value] of Object.entries(head.sections)) {
        if (/^(?:gemini-purge:|dsh-purge|dshpg-)/.test(name) || (roleplay && state.roleplayCleanContext === "always" && /^(?:harness:identity|persona|roleplay)/i.test(name))) { changed = true; strippedChars += typeof value === "string" ? value.length : 0; continue; }
        if (typeof value === "string") { const result = clean(value); if (result !== value) { strippedChars += value.length - result.length; sections[name] = result || null; continue; } }
        sections[name] = value;
      }
      out.sections = sections;
    }
    if (out.content === head.content && out.sections === head.sections) return head;
    changed = true;
    return out;
  });
  return { messages: next, changed, strippedChars };
}