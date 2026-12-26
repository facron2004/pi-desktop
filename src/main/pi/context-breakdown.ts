import { CONTEXT_BREAKDOWN_STATUS_KEY } from '@shared/types'

/**
 * Observe the provider payload at Pi's extension hook and publish only counts.
 * A later extension may still transform the payload. This extension never
 * changes the request or exposes its contents.
 */
export function contextBreakdownExtension(): string {
  const statusKey = JSON.stringify(CONTEXT_BREAKDOWN_STATUS_KEY)
  return `const STATUS_KEY = ${statusKey};

const SYSTEM_KEYS = new Set(["system", "systeminstruction", "system_instruction", "system_prompt", "instructions", "developer"]);
const TOOL_KEYS = new Set(["tools", "toolconfig", "tool_config", "tool_definitions", "functions", "functiondeclarations", "function_declarations"]);
const MESSAGE_KEYS = new Set(["messages", "contents", "input", "prompt", "conversation"]);
const MEDIA_KEYS = new Set(["data", "url", "uri", "bytes", "base64", "inline_data", "inlinedata", "image_url", "imageurl"]);

const MEDIA_RE = /image|audio|video/i;

function keyName(value) {
  return String(value).toLowerCase().replace(/[^a-z_]/g, "");
}

function measure(value, key = "", insideMedia = false) {
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let sum = 0;
    for (let i = 0; i < value.length; i += 1) sum += measure(value[i], key, insideMedia);
    return sum;
  }
  if (!value || typeof value !== "object") return 0;
  const rawKind = value.type || value.mimeType || value.mime_type;
  const media = insideMedia ||
    (key !== "" && MEDIA_RE.test(key)) ||
    (rawKind !== undefined && rawKind !== null && MEDIA_RE.test(String(rawKind)));
  let chars = 0;
  for (const name in value) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
    if (media && MEDIA_KEYS.has(keyName(name))) continue;
    chars += name.length + measure(value[name], name, media);
  }
  return chars;
}

function estimate(chars) {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

function collect(payload, skipMessageBodies = false) {
  const parts = { system: 0, tools: 0, messages: 0, hasSystem: false, hasTools: false, hasMessages: false };

  function addMessage(message) {
    const rawRole = message && (message.role || message.type);
    const role = typeof rawRole === "string" ? rawRole.toLowerCase() : "";
    if (role === "system" || role === "developer") {
      parts.hasSystem = true;
      parts.system += measure(message.content ?? message.parts ?? message.text ?? message);
    } else {
      parts.hasMessages = true;
      if (!skipMessageBodies) parts.messages += measure(message);
    }
  }

  function visit(value, key = "") {
    const name = keyName(key);
    if (SYSTEM_KEYS.has(name)) {
      parts.hasSystem = true;
      parts.system += measure(value, key);
      return;
    }
    if (TOOL_KEYS.has(name)) {
      parts.hasTools = true;
      parts.tools += measure(value, key);
      return;
    }
    if (MESSAGE_KEYS.has(name)) {
      parts.hasMessages = true;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) addMessage(value[i]);
      } else if (!skipMessageBodies) {
        parts.messages += measure(value, key);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) visit(value[i]);
    } else if (value && typeof value === "object") {
      for (const childKey in value) {
        if (Object.prototype.hasOwnProperty.call(value, childKey)) visit(value[childKey], childKey);
      }
    }
  }

  visit(payload);
  return parts;
}

export default function registerContextBreakdown(pi) {
  pi.on("before_provider_request", (event, ctx) => {
    try {
      const usage = ctx.getContextUsage();
      const total = typeof usage?.tokens === "number" && usage.tokens > 0 ? usage.tokens : null;
      // When Pi already knows total context tokens (every turn after the first),
      // conversationMessages is derived as \`total - systemPrompt - toolDefinitions\`,
      // so walking the full messages array would be discarded work.
      const parts = collect(event.payload, total !== null);
      if (!parts.hasSystem && !parts.hasTools && !parts.hasMessages) return;
      let systemPrompt = parts.hasSystem ? estimate(parts.system) : null;
      let toolDefinitions = parts.hasTools ? estimate(parts.tools) : null;
      const known = (systemPrompt ?? 0) + (toolDefinitions ?? 0);
      const scale = total !== null && known > total && known > 0 ? total / known : 1;
      if (systemPrompt !== null) systemPrompt = Math.round(systemPrompt * scale);
      if (toolDefinitions !== null) toolDefinitions = Math.round(toolDefinitions * scale);
      const knownRows = (systemPrompt ?? 0) + (toolDefinitions ?? 0);
      const conversationMessages = parts.hasMessages
        ? total === null ? estimate(parts.messages) : Math.max(0, total - knownRows)
        : null;
      // The reading this split belongs to. The panel may show a newer one, so
      // the rows travel with the number they add up to instead of claiming to
      // be that number themselves.
      const describedTotal = total ?? (
        (systemPrompt ?? 0) + (toolDefinitions ?? 0) + (conversationMessages ?? 0)
      );
      ctx.ui.setStatus(STATUS_KEY, JSON.stringify({
        systemPrompt,
        toolDefinitions,
        conversationMessages,
        total: describedTotal
      }));
    } catch (error) {
      console.error("[pi-desktop] context breakdown could not be read:", error);
    }
  });
}
`
}
